import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { createPeerServer, CAPABILITIES, MAX_BODY_BYTES, ROUTE_BODY_LIMITS } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";
import { ENC_HEADER, ENC_VERSION, decryptJson, encryptJson } from "../lib/wire-crypto.mjs";
import { authHeaders, newNonce, newSecret } from "../lib/peer-auth.mjs";
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  WG_FILE_NAME,
  createWorkGroupStore,
  memberStatus,
} from "../lib/workgroup.mjs";
import { createHeartbeatAgent } from "../lib/wg-agent.mjs";
import { fetchHealth, httpRequest, pairWithPeer, WireError } from "../lib/wg-client.mjs";
import { PAIR_CODE_TTL_MS, PEERS_FILE_NAME } from "../lib/pair-store.mjs";
import { TASK_REPORT_MAX_CHARS } from "../lib/task-store.mjs";
import {
  deriveWrapKey,
  generateKeyPair,
  unwrapSecret,
  wrapSecret,
} from "../lib/pairing-ecdh.mjs";

const isWindows = process.platform === "win32";
const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];

function tempStateDir(label) {
  return path.join(os.tmpdir(), `lan-peer-mcp-${label}-${randomUUID()}`);
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

/** One MCP process = one peer server + one runtime, on an ephemeral port. */
async function startNode({ label, clock = null } = {}) {
  const stateDir = tempStateDir(label);
  const now = clock ? () => clock.t : Date.now;
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({ identity, stateDir, now, log: () => {} });
  const peerServer = createPeerServer({
    identity,
    peerStore: wg.peerStore,
    pairCodeStore: wg.pairCodeStore,
    workGroupStore: wg.workGroup,
    taskStore: wg.taskStore,
    port: 0,
    now,
    log: () => {},
  });
  const addr = await peerServer.listen();
  // M3: the tool face reads listening/port/reason off the runtime, so a node that really listens
  // must say so; otherwise wg_create/wg_join/wg_invite would be gated as transport-unavailable.
  wg.setTransport({ listening: true, port: addr.port });
  const node = {
    stateDir,
    identity,
    wg,
    peerServer,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    ctx: { ...wg.context(), chatStore: createChatStore({ stateDir }) },
    close: async () => {
      wg.agent.stop();
      await peerServer.close();
      removeDir(stateDir);
    },
  };
  return node;
}

async function tool(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  return JSON.parse(result.content[0].text);
}

/** One hand-built signed request, so a test can break exactly one door at a time. */
async function signedHttp(
  node,
  {
    method = "POST",
    reqPath = "/v1/wg/heartbeat",
    body = { workGroupId: "00000000-0000-4000-8000-000000000000" },
    secret,
    senderId,
    tsOffsetMs = 0,
    omit = [],
    encrypt = true,
    nonce,
  } = {},
) {
  const payload = encrypt
    ? Buffer.from(encryptJson(secret, body), "utf8")
    : Buffer.from(JSON.stringify(body), "utf8");
  const headers = encrypt ? { [ENC_HEADER]: ENC_VERSION } : {};
  const auth = authHeaders({
    secret,
    senderId,
    method,
    path: reqPath,
    body: payload,
    now: () => Date.now() + tsOffsetMs,
    nonce: nonce ?? newNonce(),
  });
  for (const name of omit) delete auth.headers[name];
  const res = await httpRequest({
    method,
    url: `${node.url}${reqPath}`,
    headers: { ...headers, ...auth.headers, "content-type": "application/json; charset=utf-8" },
    body: payload,
  });
  const encrypted = res.headers[ENC_HEADER] === ENC_VERSION;
  return {
    status: res.status,
    body: encrypted ? decryptJson(secret, res.text) : JSON.parse(res.text),
  };
}

/** Pair a fresh "member" identity with `leader` and return what that member must store. */
async function pairMember(leader, member, { code } = {}) {
  const memberSecret = newSecret();
  const pairing = await pairWithPeer({
    endpoint: leader.url,
    code: code ?? leader.ctx.pairCodeStore.issue().code,
    peerId: member.identity.instanceId,
    peerName: member.identity.displayName,
    secret: memberSecret,
    port: member.port,
  });
  member.ctx.peerStore.upsert({
    peerId: pairing.instanceId,
    name: pairing.name,
    endpoint: leader.url,
    inboundSecret: memberSecret,
    outboundSecret: pairing.secret,
  });
  return { pairing, memberSecret, signSecret: pairing.secret };
}

test("GET /v1/health answers unauthenticated with capability and paired peers only", async () => {
  const a = await startNode({ label: "health" });
  try {
    const res = await fetchHealth(a.url);
    assert.equal(res.status, 200);
    const body = res.body;
    assert.equal(body.name, "lan-peer-mcp");
    assert.equal(body.instanceId, a.identity.instanceId);
    assert.equal(typeof body.version, "string");
    assert.deepEqual(body.capability, [...CAPABILITIES]);
    assert.deepEqual(body.capability, ["pair", "workgroup", "heartbeat"]);
    assert.deepEqual(body.peers, []);
    assert.equal(JSON.stringify(body).includes(a.stateDir), false, "health must not carry a path");
  } finally {
    await a.close();
  }
});

test("① pairing works once; the same code is then invalid-code and nothing else stored", async () => {
  const a = await startNode({ label: "pair-once" });
  let b = null;
  try {
    b = await startNode({ label: "pair-once-b" });
    const { code } = a.ctx.pairCodeStore.issue();
    assert.match(code, /^[0-9]{6}$/);
    assert.equal(PAIR_CODE_TTL_MS, 10 * 60_000);

    const secretB = newSecret();
    const reply = await pairWithPeer({
      endpoint: a.url,
      code,
      peerId: b.identity.instanceId,
      peerName: "member-b",
      secret: secretB,
      port: b.port,
    });
    assert.equal(reply.ok, true);
    assert.equal(reply.instanceId, a.identity.instanceId);
    assert.equal(typeof reply.secret, "string");
    assert.ok(reply.secret.length >= 16);
    assert.equal(reply.workGroupId, null, "a leader without a group advertises no workGroupId");

    const record = a.ctx.peerStore.get(b.identity.instanceId);
    assert.equal(record.outboundSecret, secretB, "the request secret is what A signs toward B with");
    assert.equal(record.inboundSecret, reply.secret, "the reply secret is what A verifies B with");
    assert.equal(record.address, "127.0.0.1");
    assert.equal(record.port, b.port);

    const stored = JSON.parse(fs.readFileSync(path.join(a.stateDir, PEERS_FILE_NAME), "utf8"));
    assert.deepEqual(Object.keys(stored.peers), [b.identity.instanceId]);

    await assert.rejects(
      pairWithPeer({
        endpoint: a.url,
        code,
        peerId: randomUUID(),
        peerName: "replay",
        secret: newSecret(),
        port: 1,
      }),
      (err) => err.status === 401 && err.code === "invalid-code",
    );
    await assert.rejects(
      pairWithPeer({
        endpoint: a.url,
        code: "999999",
        peerId: randomUUID(),
        peerName: "wrong",
        secret: newSecret(),
        port: 1,
      }),
      (err) => err.status === 401 && err.code === "invalid-code",
    );
    assert.deepEqual(
      a.ctx.peerStore.list().map((peer) => peer.peerId),
      [b.identity.instanceId],
      "a refused code stores nothing",
    );
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("pairing: bad-request shapes and a 429 once wrong codes pile up", async () => {
  const a = await startNode({ label: "pair-guard" });
  try {
    const post = (body) =>
      httpRequest({
        method: "POST",
        url: `${a.url}/v1/pair`,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: Buffer.from(JSON.stringify(body), "utf8"),
      });

    const noCode = await post({ peerId: randomUUID(), peerName: "x", secret: newSecret() });
    assert.equal(noCode.status, 400);
    const selfPair = await post({
      code: a.ctx.pairCodeStore.issue().code,
      peerId: a.identity.instanceId,
      peerName: "itself",
      secret: newSecret(),
    });
    assert.equal(selfPair.status, 400, "a machine must not pair with itself");
    const badBody = await post({ nope: true });
    assert.equal(badBody.status, 400);

    const { code } = a.ctx.pairCodeStore.issue();
    for (let i = 0; i < 10; i += 1) {
      const res = await post({ code: "000000", peerId: randomUUID(), peerName: "brute", secret: newSecret() });
      assert.equal(res.status, 401);
    }
    const limited = await post({ code, peerId: randomUUID(), peerName: "brute", secret: newSecret() });
    assert.equal(limited.status, 429);
    assert.equal(JSON.parse(limited.text).error, "rate-limited");
  } finally {
    await a.close();
  }
});

test("/v1/pair body cap: a body just under 8 KiB still pairs (the padding field is ignored)", async () => {
  const a = await startNode({ label: "pair-cap-under" });
  try {
    // The 定稿 numbers themselves: the wg routes keep the 256 KiB default, only /v1/pair is tight.
    assert.equal(MAX_BODY_BYTES, 256 * 1024);
    assert.deepEqual(ROUTE_BODY_LIMITS, { "/v1/pair": 8 * 1024 });

    const body = {
      code: a.ctx.pairCodeStore.issue().code,
      peerId: randomUUID(),
      peerName: "padded-member",
      secret: newSecret(),
      port: 1,
    };
    // Pad right up to (but not including) the 8 KiB route cap: an oversized-but-legal pair body
    // must still pair, so the tightening cannot bite a real pairing (code/endpoint/name only).
    const base = Buffer.byteLength(JSON.stringify(body), "utf8");
    body.pad = "x".repeat(ROUTE_BODY_LIMITS["/v1/pair"] - base - 64);
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    assert.ok(payload.length > 8 * 1024 - 128, "the probe body really rides just under the cap");
    assert.ok(payload.length < ROUTE_BODY_LIMITS["/v1/pair"], "and stays under it");

    const res = await httpRequest({
      method: "POST",
      url: `${a.url}/v1/pair`,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: payload,
    });
    assert.equal(res.status, 200);
    const reply = JSON.parse(res.text);
    assert.equal(reply.ok, true);
    assert.equal(typeof reply.secret, "string");
    assert.ok(a.ctx.peerStore.get(body.peerId) !== null, "the padded pair stored the peer record");
  } finally {
    await a.close();
  }
});

test("/v1/pair body cap: a body over 8 KiB is dropped with the over-limit face and burns no code", async () => {
  const a = await startNode({ label: "pair-cap-over" });
  try {
    const code = a.ctx.pairCodeStore.issue().code;
    const peerId = randomUUID();
    const payload = Buffer.from(
      JSON.stringify({ code, peerId, peerName: "too-big", secret: newSecret(), pad: "x".repeat(9000) }),
      "utf8",
    );
    assert.ok(payload.length > ROUTE_BODY_LIMITS["/v1/pair"], "over the pair cap");
    assert.ok(payload.length < MAX_BODY_BYTES, "but far under the 256 KiB default");

    // The over-limit face is connection-level: the server drops the socket mid-body, so no HTTP
    // reply of any kind arrives — exactly what a >MAX_BODY_BYTES body has always gotten anywhere.
    await assert.rejects(
      httpRequest({
        method: "POST",
        url: `${a.url}/v1/pair`,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: payload,
      }),
      (err) =>
        err instanceof WireError
          && err.status === 0
          && /hang up|reset|ECONNRESET|EPIPE/i.test(err.message),
      "an over-cap pair body must be refused at the body gate with no HTTP response",
    );
    assert.equal(a.ctx.peerStore.get(peerId), null, "the oversized attempt stored nothing");

    // Nothing was burned either: the same code still pairs with a normal body (so the body gate
    // sits before the pair handler — no rate-limit failure, no one-shot code wasted).
    const retry = await httpRequest({
      method: "POST",
      url: `${a.url}/v1/pair`,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: Buffer.from(
        JSON.stringify({ code, peerId, peerName: "retry-ok", secret: newSecret(), port: 1 }),
        "utf8",
      ),
    });
    assert.equal(retry.status, 200);
    assert.equal(JSON.parse(retry.text).ok, true);
  } finally {
    await a.close();
  }
});

test("/v1/pair body cap is pair-only: a ~16 KiB legal report body still rides the 256 KiB default", async () => {
  const a = await startNode({ label: "cap-report-a" });
  let b = null;
  try {
    b = await startNode({ label: "cap-report-b" });
    const created = await tool(a, "wg_create", { projectName: "cap-report" });
    const joined = await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });

    // wg_join already paired: the member signs with the outbound secret of its leader record.
    const leaderRecord = b.ctx.peerStore.get(a.identity.instanceId);
    assert.ok(leaderRecord, "wg_join stored the leader peer record on the member");

    // A legal report at the 4000-char limit: 4000 CJK code points ≈ 12 KB of UTF-8, so the
    // enveloped wire body lands around 16 KiB — past where a pair body would already be dead.
    const text = "报".repeat(TASK_REPORT_MAX_CHARS);
    const payloadBytes = Buffer.byteLength(JSON.stringify({ workGroupId: joined.workGroup.workGroupId, taskId: "no-such-task", attemptSeq: 1, text }), "utf8");
    assert.ok(payloadBytes > ROUTE_BODY_LIMITS["/v1/pair"], `the plain body (${payloadBytes}B) is over the pair cap`);
    const res = await signedHttp(a, {
      reqPath: "/v1/wg/report",
      body: { workGroupId: joined.workGroup.workGroupId, taskId: "no-such-task", attemptSeq: 1, text },
      secret: leaderRecord.outboundSecret,
      senderId: b.identity.instanceId,
    });
    assert.equal(res.status, 200, "the ~16 KiB report body passed the body gate");
    assert.equal(res.body.error, "unknown-task", "the leader fully parsed it and hit the handler");
    assert.notEqual(res.body.error, "bad-request", "it was not mangled by the transport");
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("②③④ signed endpoints: bad-signature / clock-skew / encryption-required", async () => {
  const a = await startNode({ label: "auth" });
  let b = null;
  try {
    b = await startNode({ label: "auth-b" });
    const { signSecret } = await pairMember(a, b);
    const senderId = b.identity.instanceId;

    const missingSign = await signedHttp(a, { secret: signSecret, senderId, omit: ["x-peer-sign"] });
    assert.equal(missingSign.status, 401);
    assert.equal(missingSign.body.error, "bad-signature");

    const wrongSecret = await signedHttp(a, { secret: newSecret(), senderId });
    assert.equal(wrongSecret.status, 401);
    assert.equal(wrongSecret.body.error, "bad-signature");

    const skew = await signedHttp(a, { secret: signSecret, senderId, tsOffsetMs: -5 * 60_000 });
    assert.equal(skew.status, 401);
    assert.equal(skew.body.error, "clock-skew");
    const skewFuture = await signedHttp(a, { secret: signSecret, senderId, tsOffsetMs: 5 * 60_000 });
    assert.equal(skewFuture.body.error, "clock-skew");

    const noEnvelope = await signedHttp(a, { secret: signSecret, senderId, encrypt: false });
    assert.equal(noEnvelope.status, 400);
    assert.equal(noEnvelope.body.error, "encryption-required");

    const tampered = await httpRequest({
      method: "POST",
      url: `${a.url}/v1/wg/heartbeat`,
      headers: {
        [ENC_HEADER]: ENC_VERSION,
        ...authHeaders({
          secret: signSecret,
          senderId,
          method: "POST",
          path: "/v1/wg/heartbeat",
          body: Buffer.from("AAAA", "utf8"),
        }).headers,
      },
      body: Buffer.from("AAAA", "utf8"),
    });
    assert.equal(tampered.status, 400);
    assert.equal(JSON.parse(tampered.text).error, "bad-encryption");

    const unknown = await signedHttp(a, { secret: signSecret, senderId: randomUUID() });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error, "unknown-peer");

    const nonce = newNonce();
    const first = await signedHttp(a, { secret: signSecret, senderId, nonce });
    assert.equal(first.status, 200);
    const replay = await signedHttp(a, { secret: signSecret, senderId, nonce });
    assert.equal(replay.status, 401);
    assert.equal(replay.body.error, "replay");
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("requireEncryption:false is the only way a plain body is accepted", async () => {
  const stateDir = tempStateDir("plain");
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({ identity, stateDir, log: () => {} });
  const server = createPeerServer({
    identity,
    peerStore: wg.peerStore,
    pairCodeStore: wg.pairCodeStore,
    workGroupStore: wg.workGroup,
    taskStore: wg.taskStore,
    port: 0,
    requireEncryption: false,
    log: () => {},
  });
  const addr = await server.listen();
  wg.setTransport({ listening: true, port: addr.port });
  const node = { stateDir, identity, wg, port: addr.port, url: `http://127.0.0.1:${addr.port}` };
  try {
    const { code } = wg.pairCodeStore.issue();
    const secret = newSecret();
    const reply = await pairWithPeer({
      endpoint: node.url,
      code,
      peerId: randomUUID(),
      peerName: "plain-peer",
      secret,
      port: 1,
    });
    const res = await signedHttp(node, { secret: reply.secret, senderId: wg.peerStore.list()[0].peerId, encrypt: false });
    assert.equal(res.status, 200, "with requireEncryption off the plain body reaches the handler");
    assert.equal(res.body.error, "not-leader", "this node has no work group, so the handler answers not-leader");
  } finally {
    await server.close();
    removeDir(stateDir);
  }
});

test("⑤a wg_create + wg_invite: the member accepts the join and both sides share workGroupId", async () => {
  const a = await startNode({ label: "wg-a" });
  let b = null;
  try {
    b = await startNode({ label: "wg-b" });
    const created = await tool(a, "wg_create", { projectName: "M2 联调" });
    assert.equal(created.ok, true);
    assert.equal(created.workGroup.role, "leader");
    assert.match(created.workGroup.workGroupId, /^[0-9a-f-]{36}$/);
    assert.equal(created.workGroup.members.length, 0);
    assert.match(created.pairCode.code, /^[0-9]{6}$/);

    // 对方必须先配对（M2 没有未配对的邀请），配对码来自 wg_create。
    await pairMember(a, b, { code: created.pairCode.code });

    const invited = await tool(a, "wg_invite", { peerId: b.identity.instanceId });
    assert.equal(invited.ok, true);
    assert.equal(invited.invited, true);
    assert.equal(invited.member.status, "pending", "an invited member waits for wg_approve");

    const statusA = await tool(a, "wg_status");
    const statusB = await tool(b, "wg_status");
    assert.equal(statusA.workGroup.workGroupId, created.workGroup.workGroupId);
    assert.equal(statusB.workGroup.workGroupId, created.workGroup.workGroupId, "member side got the same workGroupId");
    assert.equal(statusA.identity.role, "leader");
    assert.equal(statusB.identity.role, "member");
    assert.equal(statusA.workGroup.members.length, 1);
    assert.equal(statusA.workGroup.members[0].peerId, b.identity.instanceId);
    assert.equal(statusA.workGroup.members[0].name, b.identity.displayName, "member names may travel");
    assert.equal(statusB.workGroup.members[0].peerId, a.identity.instanceId);

    const approved = await tool(a, "wg_approve", { peerId: b.identity.instanceId });
    assert.equal(approved.member.status, "active", "approval flips pending to active immediately");
    const statusAgain = await tool(a, "wg_status");
    assert.equal(statusAgain.workGroup.members[0].status, "active");

    // M4 added resourceKey to wg.json (the leader's verify/sign key, PLAN A3): the shape
    // assertion stays exact, it just grew the one field the milestone introduced.
    const memberState = JSON.parse(fs.readFileSync(path.join(b.stateDir, WG_FILE_NAME), "utf8"));
    assert.deepEqual(Object.keys(memberState).sort(), [
      "createdAt",
      "leader",
      "members",
      "projectName",
      "resourceKey",
      "role",
      "version",
      "workGroupId",
    ]);
    assert.equal(typeof memberState.resourceKey, "string", "the join grant carried the resource key");
    assert.equal(
      memberState.resourceKey,
      JSON.parse(fs.readFileSync(path.join(a.stateDir, WG_FILE_NAME), "utf8")).resourceKey,
      "both sides hold the same key",
    );
    if (!isWindows) {
      assert.equal(fs.statSync(path.join(a.stateDir, WG_FILE_NAME)).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(a.stateDir, PEERS_FILE_NAME)).mode & 0o777, 0o600);
    }
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("⑤b wg_join(code, endpoint) pairs and joins in one call, then wg_join reports the view", async () => {
  const a = await startNode({ label: "join-a" });
  let b = null;
  try {
    b = await startNode({ label: "join-b" });
    const created = await tool(a, "wg_create", { projectName: "join-by-code" });
    const joined = await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
    assert.equal(joined.ok, true);
    assert.equal(joined.joined, true);
    assert.equal(joined.workGroup.workGroupId, created.workGroup.workGroupId);
    assert.equal(joined.workGroup.role, "member");
    assert.equal(joined.leader.peerId, a.identity.instanceId);

    // 已配对的成员：再调一次 wg_join（无参）只回报视图，不重来一遍配对。
    const view = await tool(b, "wg_join");
    assert.equal(view.joined, false);
    assert.equal(view.workGroup.workGroupId, created.workGroup.workGroupId);

    const statusA = await tool(a, "wg_status");
    assert.equal(statusA.workGroup.workGroupId, created.workGroup.workGroupId);
    assert.equal(statusA.workGroup.members[0].peerId, b.identity.instanceId);

    // 同一枚码不能再用第二次
    const c = await startNode({ label: "join-c" });
    try {
      const reused = await tool(c, "wg_join", { code: created.pairCode.code, endpoint: a.url });
      assert.equal(reused.ok, false);
      assert.equal(reused.code, "invalid-code");
      await assert.rejects(tool(c, "wg_join"), /not in a work group yet/);
    } finally {
      await c.close();
    }
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("⑥ heartbeat 2s / offline 6s: active → offline on an injected clock, no real sleep", async () => {
  assert.equal(HEARTBEAT_INTERVAL_MS, 2_000);
  assert.equal(HEARTBEAT_TIMEOUT_MS, 6_000);

  // 纯时钟：pending 优先，approve 后立即 active，6 秒后 offline。
  const stateDir = tempStateDir("wg-clock");
  let fake = 1_780_000_000_000;
  const store = createWorkGroupStore({ stateDir, now: () => fake });
  try {
    store.create({ projectName: "clock", instanceId: "leader-id", name: "leader" });
    const member = store.addMember({ peerId: "peer-1", name: "member-1" });
    assert.equal(memberStatus(member, fake), "pending");
    const approved = store.approve("peer-1");
    assert.equal(memberStatus(approved, fake), "active");
    fake += HEARTBEAT_TIMEOUT_MS;
    assert.equal(store.status().members[0].status, "active", "exactly 6s is still active");
    fake += 1;
    assert.equal(store.status().members[0].status, "offline", "6s + 1ms is offline");
    assert.equal(store.status().members[0].lastSeenAt !== null, true, "lastSeenAt still travels");
  } finally {
    removeDir(stateDir);
  }

  // 真线上再走一遍：成员心跳把 leader 侧刷成 active，时钟推 6 秒后变 offline。
  const clock = { t: Date.now() };
  const a = await startNode({ label: "hb-a", clock });
  let b = null;
  try {
    b = await startNode({ label: "hb-b" });
    const created = await tool(a, "wg_create", { projectName: "heartbeat" });
    await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });

    const active = await tool(a, "wg_status");
    assert.equal(active.workGroup.members[0].status, "active");

    clock.t += HEARTBEAT_TIMEOUT_MS + 1;
    const offline = await tool(a, "wg_status");
    assert.equal(offline.workGroup.members[0].status, "offline", "6 秒没有心跳即离线");

    const beat = await b.wg.agent.beat();
    assert.equal(beat.ok, true);
    assert.equal(beat.status, "active", "one heartbeat brings the member back");
    const back = await tool(a, "wg_status");
    assert.equal(back.workGroup.members[0].status, "active");

    // 退出时尽力发一次 leave：leader 立刻把它标成 offline，不用等超时。
    const left = await b.wg.leaveOnce();
    assert.equal(left.reply.ok, true);
    const afterLeave = await tool(a, "wg_status");
    assert.equal(afterLeave.workGroup.members[0].status, "offline");
    assert.equal(afterLeave.workGroup.members[0].lastSeenAt, null);
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("⑥b the heartbeat agent fires every 2000ms and never overlaps itself", async () => {
  const scheduled = [];
  let sends = 0;
  const agent = createHeartbeatAgent({
    intervalMs: 2000,
    send: async () => {
      sends += 1;
      return { ok: true };
    },
    setIntervalImpl: (fn, ms) => {
      scheduled.push({ fn, ms });
      return { unref() {} };
    },
    clearIntervalImpl: () => {},
  });
  assert.equal(agent.intervalMs, 2000);
  assert.equal(agent.start(), true);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 2000, "2 秒一次，不是 5 秒也不是 1 秒");
  assert.equal(agent.running, true);
  await scheduled[0].fn();
  assert.equal(sends, 1);

  let resolveSend;
  const slow = createHeartbeatAgent({
    send: () => new Promise((resolve) => (resolveSend = resolve)),
  });
  const firstBeat = slow.beat();
  assert.deepEqual(await slow.beat(), { skipped: "in-flight" }, "a slow beat must not stack");
  resolveSend({ ok: true });
  await firstBeat;
  assert.equal(agent.stop(), true);
  assert.equal(agent.running, false);
});

test("⑦ wg_status never leaks a path, even once a group with members exists", async () => {
  const a = await startNode({ label: "path-a" });
  let b = null;
  try {
    b = await startNode({ label: "path-b" });
    const created = await tool(a, "wg_create", { projectName: "no-paths" });
    await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });

    for (const node of [a, b]) {
      const result = await Promise.resolve(callTool("wg_status", {}, node.ctx));
      const text = result.content[0].text;
      for (const pattern of NO_PATH) {
        assert.equal(pattern.test(text), false, `path pattern ${pattern} leaked: ${text}`);
      }
      for (const forbidden of [node.stateDir, os.tmpdir(), WG_FILE_NAME, PEERS_FILE_NAME, "\\"]) {
        assert.equal(text.includes(forbidden), false, `${forbidden} leaked into wg_status`);
      }
      const payload = JSON.parse(text);
      assert.equal(payload.workGroup.role === "leader" || payload.workGroup.role === "member", true);
      assert.equal(typeof payload.workGroup.members[0].name, "string");
      assert.deepEqual(Object.keys(payload.workGroup.members[0]).sort(), [
        "lastSeenAt",
        "name",
        "peerId",
        "status",
      ]);
    }
    // 状态确实落在 stateDir 下（只是路径本身不过协议）
    assert.equal(fs.existsSync(path.join(a.stateDir, WG_FILE_NAME)), true);
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("the copied crypto modules still round-trip (verbatim copy stays wired)", async () => {
  // wire-crypto v1 envelope
  const secret = newSecret();
  const wire = encryptJson(secret, { hello: "工作组" });
  assert.deepEqual(decryptJson(secret, wire), { hello: "工作组" });
  assert.throws(() => decryptJson(newSecret(), wire));

  // pairing-ecdh（本里程碑只做明文配对，但搬来的 ECDH 面必须可用）
  const alice = generateKeyPair();
  const bob = generateKeyPair();
  const aliceKey = deriveWrapKey(alice.privateKey, bob.publicKeyB64url);
  const bobKey = deriveWrapKey(bob.privateKey, alice.publicKeyB64url);
  assert.deepEqual(aliceKey, bobKey, "both sides derive the same wrap key");
  const wrapped = wrapSecret(aliceKey, { secret: "abc" });
  assert.deepEqual(unwrapSecret(bobKey, wrapped), { secret: "abc" });
  assert.throws(() => unwrapSecret(deriveWrapKey(generateKeyPair().privateKey, alice.publicKeyB64url), wrapped));
});

test("M6.1 buildEndpoint: IPv6 字面量加方括号，回环折成 127.0.0.1（否则推送会静默失效）", async () => {
  const { buildEndpoint } = await import("../lib/wg-client.mjs");
  assert.equal(buildEndpoint({ address: "::1", port: 7788 }), "http://127.0.0.1:7788");
  assert.equal(buildEndpoint({ address: "0:0:0:0:0:0:0:1", port: 7788 }), "http://127.0.0.1:7788");
  assert.equal(buildEndpoint({ address: "fe80::1", port: 7788 }), "http://[fe80::1]:7788");
  assert.equal(buildEndpoint({ address: "127.0.0.1", port: 7788 }), "http://127.0.0.1:7788");
  for (const address of ["::1", "fe80::1"]) {
    assert.doesNotThrow(() => new URL(buildEndpoint({ address, port: 7788 })));
  }
});
