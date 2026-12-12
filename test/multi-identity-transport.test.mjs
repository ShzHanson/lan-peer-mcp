// M14-B（PLAN §6.9 设计 4/9/10）：传输层「一个实例多个身份」的验收用例。
// 背景：一个实例除了主身份还可以有别的身份，各自一张配对表、一个配对码存储（对端密钥都是
// 配对当场随机生成的 —— 同一个对端与本实例的两个身份各配对一次，两边的密钥互不相干）。
// 安全敏感点（设计第 9 条的三条安全用例在本文件里）：逐身份验签、失败的验签不污染 nonce
// 重放缓存、按已验签的身份找组包。
// 手造名册（identityRoster）：主身份 + 身份 2 各在自己的目录、各有自己的 createPeerStore /
// createPairCodeStore；真实的 createPeerServer（端口 0）+ 真实 HTTP。两个组槽位共用同一个
// workGroupId（一个实例的两个身份进了同一个组 —— M14 的核心场景），解析器按已验签的
// auth.identity 挑槽位；主身份的组包不带 identity（= 回落顶层身份，约定的另一半）。
// 覆盖：
// ① 逐身份验签：同一对端与两个身份各配对一次，各自的密钥只通向各自的身份；谁也不认的密钥
//    → bad-signature；名册不认识的对端 → unknown-peer；
// ② 失败的验签不污染 nonce 缓存（对照组证明重放保护没有被削弱）；
// ③ 按已验签身份找组包：解析器收到 auth.identity；/v1/pair 的找包收到 null；
// ④ 处理函数回组包身份：/v1/wg/join 的 instanceId/runId 是组包 identity 的；
// ⑤ 配对逐身份兑换：记录落在命中身份的表、另一张表仍空；码不带组回落顶层组不变；
// ⑥ 错码：全部身份都兑不了 → invalid-code，失败计数只记在顶层（主身份）那份；
// ⑦ 防自环：peerId 等于任何一个身份 → 400（码不烧）；
// ⑧ 旧签名对照：不传 identityRoster / groups 的服务器行为不变。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { loadIdentity } from "../lib/identity.mjs";
import { createPairCodeStore, createPeerStore, PAIR_CODE_MAX_FAILURES } from "../lib/pair-store.mjs";
import { createWorkGroupStore } from "../lib/workgroup.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { httpRequest } from "../lib/wg-client.mjs";
import { authHeaders, newNonce, newSecret } from "../lib/peer-auth.mjs";
import { ENC_HEADER, ENC_VERSION, decryptJson, encryptJson } from "../lib/wire-crypto.mjs";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m14t-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

/**
 * 手搭一个最小但真实的多身份实例：真实的 identity / peerStore / pairCodeStore / workGroupStore
 * 加真实的 createPeerServer（端口 0、真实 HTTP）。身份 2 的槽位以 member 身份加入主身份槽位
 * 的同一个组（joinAsMember，M14 核心场景：同一个 workGroupId 出现在两个槽位）；主身份的组包
 * 不带 identity（约定：没带 = 顶层身份），身份 2 的组包带。解析器照实记账，同一个 id 命中
 * 多个槽位时按 auth.identity 挑（这就是登记表解析器将来的职责）。
 */
async function startNode({ label } = {}) {
  const stateDir = tempDir(label);
  const identity = loadIdentity({ stateDir });
  const peerStore = createPeerStore({ stateDir });
  const pairCodeStore = createPairCodeStore({ stateDir });
  const storeA = createWorkGroupStore({ stateDir: path.join(stateDir, "slot-a") });
  storeA.create({ projectName: "甲组", instanceId: identity.instanceId });

  const dir2 = path.join(stateDir, "slot-identity-2");
  const identity2 = loadIdentity({ stateDir: dir2 });
  const peerStore2 = createPeerStore({ stateDir: dir2 });
  const pairCodeStore2 = createPairCodeStore({ stateDir: dir2 });
  const storeB = createWorkGroupStore({ stateDir: path.join(dir2, "slot-b") });
  storeB.joinAsMember({
    workGroupId: storeA.raw().workGroupId,
    projectName: "甲组",
    leader: { peerId: null, instanceId: identity.instanceId, name: "main" },
  });

  const bagA = { workGroupStore: storeA };
  const bagB = { workGroupStore: storeB, identity: identity2 };
  const resolverCalls = [];
  const groups = {
    byWorkGroupId: (id, auth) => {
      resolverCalls.push({ id, auth: auth ?? null, authInstanceId: auth?.identity?.instanceId ?? null });
      const matches = [];
      if (storeA.raw()?.workGroupId === id) matches.push(bagA);
      if (storeB.raw()?.workGroupId === id) matches.push(bagB);
      if (matches.length <= 1) return matches[0] ?? null;
      // 同一个 id 命中两个槽位：按已验签的身份挑（包没带 identity = 主身份的槽位）。
      const want = auth?.identity?.instanceId ?? identity.instanceId;
      return matches.find((bag) => (bag.identity?.instanceId ?? identity.instanceId) === want) ?? null;
    },
    all: () => [bagA, bagB],
  };

  const server = createPeerServer({
    identity,
    peerStore,
    pairCodeStore,
    workGroupStore: storeA,
    groups,
    identityRoster: () => [
      { identity, peerStore, pairCodeStore, primary: true },
      { identity: identity2, peerStore: peerStore2, pairCodeStore: pairCodeStore2, primary: false },
    ],
    port: 0,
    host: "127.0.0.1",
    log: () => {},
  });
  const addr = await server.listen();
  return {
    stateDir,
    identity,
    identity2,
    peerStore,
    peerStore2,
    pairCodeStore,
    pairCodeStore2,
    storeA,
    storeB,
    resolverCalls,
    idA: storeA.raw().workGroupId,
    url: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await server.close();
      removeDir(stateDir);
    },
  };
}

/** The pairing request an outsider sends, and its raw wire answer. */
async function postPair(node, { code, peerId = randomUUID(), peerName = "outsider-" + randomUUID().slice(0, 8), secret = newSecret() } = {}) {
  const res = await httpRequest({
    method: "POST",
    url: `${node.url}/v1/pair`,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: Buffer.from(JSON.stringify({ code, peerId, peerName, secret, port: 4321 }), "utf8"),
  });
  return { status: res.status, body: JSON.parse(res.text), peerId };
}

/** 对端 P 与第 `which` 个身份真实配对一次：码由那个身份的 pairCodeStore 签发，走真 /v1/pair。 */
async function pairPeer(node, which, { code, peerId = randomUUID(), peerName, secret } = {}) {
  const store = which === 2 ? node.pairCodeStore2 : node.pairCodeStore;
  const reply = await postPair(node, {
    code: code ?? store.issue().code,
    peerId,
    peerName,
    secret,
  });
  return { ...reply, which };
}

/** One hand-built signed request, so a test can break exactly one door at a time. */
async function signedHttp(node, { method = "POST", reqPath = "/v1/wg/join", body, secret, senderId, nonce } = {}) {
  const payload = Buffer.from(encryptJson(secret, body), "utf8");
  const auth = authHeaders({
    secret,
    senderId,
    method,
    path: reqPath,
    body: payload,
    now: () => Date.now(),
    nonce: nonce ?? newNonce(),
  });
  const res = await httpRequest({
    method,
    url: `${node.url}${reqPath}`,
    headers: { [ENC_HEADER]: ENC_VERSION, ...auth.headers, "content-type": "application/json; charset=utf-8" },
    body: payload,
  });
  const encrypted = res.headers[ENC_HEADER] === ENC_VERSION;
  return {
    status: res.status,
    body: encrypted ? decryptJson(secret, res.text) : JSON.parse(res.text),
  };
}

/** The /v1/wg/join body a leader-side machine sends: it declares its own instanceId as leader. */
function joinBody(node, leaderId) {
  return { workGroupId: node.idA, projectName: "甲组", leader: { instanceId: leaderId, name: "leader-P" } };
}

test("① 逐身份验签：同一对端与两个身份各配对一次，各自的密钥只通向各自的身份", async () => {
  const node = await startNode({ label: "per-identity" });
  try {
    const peerId = randomUUID();
    const p1 = await pairPeer(node, 1, { peerId });
    const p2 = await pairPeer(node, 2, { peerId });
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    assert.notEqual(p1.body.secret, p2.body.secret, "两个身份各自新生成的 inboundSecret 互不相干");
    assert.notEqual(
      node.peerStore.get(peerId).inboundSecret,
      node.peerStore2.get(peerId).inboundSecret,
      "同一个对端在两张配对表里各有一份独立记录",
    );

    const leaderId = randomUUID();
    // 身份 1 的密钥签的 join → 200，按身份 1（主身份、名册第一项）的槽位处理
    const join1 = await signedHttp(node, { body: joinBody(node, leaderId), secret: p1.body.secret, senderId: peerId });
    assert.equal(join1.status, 200);
    assert.equal(join1.body.ok, true);
    assert.equal(join1.body.instanceId, node.identity.instanceId);
    assert.equal(join1.body.runId, node.identity.runId);
    assert.equal(node.storeA.raw().members[peerId] !== undefined, true, "成员记在身份 1 槽位的组上");
    assert.deepEqual(node.storeB.raw().members, {}, "身份 2 的槽位没有被身份 1 的请求碰到");

    // 身份 2 的密钥签同一个组 → 也通过，但按身份 2 的槽位处理（响应回身份 2）
    const join2 = await signedHttp(node, { body: joinBody(node, leaderId), secret: p2.body.secret, senderId: peerId });
    assert.equal(join2.status, 200);
    assert.equal(join2.body.ok, true);
    assert.equal(join2.body.instanceId, node.identity2.instanceId);
    assert.equal(join2.body.runId, node.identity2.runId);
    assert.deepEqual(node.storeB.raw().members, {}, "身份 2 的槽位是 member，成员表照旧为空");

    // 一个谁也不认的密钥 → bad-signature（两张表都有 P 的记录，所以不是 unknown-peer）
    const stranger = await signedHttp(node, { body: joinBody(node, leaderId), secret: newSecret(), senderId: peerId });
    assert.equal(stranger.status, 401);
    assert.equal(stranger.body.error, "bad-signature");

    // 名册里没有任何一张表认识的对端 → unknown-peer
    const unknown = await signedHttp(node, { body: joinBody(node, leaderId), secret: p1.body.secret, senderId: randomUUID() });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error, "unknown-peer");
  } finally {
    await node.close();
  }
});

test("② 失败的验签不污染 nonce 缓存：错密钥用过的 nonce 换正确密钥仍可用；重放保护本身不被削弱", async () => {
  const node = await startNode({ label: "nonce-hygiene" });
  try {
    const peerId = randomUUID();
    const p1 = await pairPeer(node, 1, { peerId });
    const p2 = await pairPeer(node, 2, { peerId });
    const beat = { workGroupId: node.idA };

    // 用一个谁也不认的密钥 + nonce N 发一次 → 401 bad-signature
    const n = newNonce();
    const bad = await signedHttp(node, { reqPath: "/v1/wg/heartbeat", body: beat, secret: newSecret(), senderId: peerId, nonce: n });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error, "bad-signature");

    // 紧接着用正确密钥（身份 2 的）+ 同一个 nonce N → 不是 replay，按身份 2 处理成功
    const good = await signedHttp(node, { reqPath: "/v1/wg/heartbeat", body: beat, secret: p2.body.secret, senderId: peerId, nonce: n });
    assert.equal(good.status, 200);
    assert.notEqual(good.body.error, "replay", "失败的验签尝试不得登记 nonce");

    // 对照组：正确密钥把 nonce M 发两次，第二次是 replay —— 重放保护没有被削弱
    const m = newNonce();
    const first = await signedHttp(node, { reqPath: "/v1/wg/heartbeat", body: beat, secret: p1.body.secret, senderId: peerId, nonce: m });
    assert.equal(first.status, 200);
    const replay = await signedHttp(node, { reqPath: "/v1/wg/heartbeat", body: beat, secret: p1.body.secret, senderId: peerId, nonce: m });
    assert.equal(replay.status, 401);
    assert.equal(replay.body.error, "replay");
  } finally {
    await node.close();
  }
});

test("③ 按已验签身份找组包：解析器收到的 auth.identity 是验签胜出的身份；/v1/pair 的找包收到 null", async () => {
  const node = await startNode({ label: "resolver-auth" });
  try {
    const peerId = randomUUID();
    const p1 = await pairPeer(node, 1, { peerId });
    const p2 = await pairPeer(node, 2, { peerId });
    node.resolverCalls.length = 0; // 配对码不带组，找包没有发生过；保险清零

    // 同一个 workGroupId：以身份 2 鉴权发心跳 → 解析器拿到身份 2
    await signedHttp(node, { reqPath: "/v1/wg/heartbeat", body: { workGroupId: node.idA }, secret: p2.body.secret, senderId: peerId });
    assert.equal(node.resolverCalls.length, 1);
    assert.equal(node.resolverCalls[0].id, node.idA);
    assert.equal(typeof node.resolverCalls[0].auth, "object", "鉴权请求把 auth 交给了解析器");
    assert.equal(node.resolverCalls[0].authInstanceId, node.identity2.instanceId);

    // 以身份 1 鉴权发同一个组 id → 解析器拿到身份 1
    await signedHttp(node, { reqPath: "/v1/wg/heartbeat", body: { workGroupId: node.idA }, secret: p1.body.secret, senderId: peerId });
    assert.equal(node.resolverCalls[1].authInstanceId, node.identity.instanceId);

    // /v1/pair 里那次找包（码带组时）没有鉴权 → 第二个参数是 null
    const codeA = node.pairCodeStore.issue({ workGroupId: node.idA });
    const paired = await postPair(node, { code: codeA.code });
    assert.equal(paired.status, 200);
    assert.equal(node.resolverCalls.at(-1).id, node.idA);
    assert.equal(node.resolverCalls.at(-1).auth, null, "配对路径的找包不带已验签身份");
  } finally {
    await node.close();
  }
});

test("④ 处理函数回组包身份：/v1/wg/join 的 instanceId/runId 是组包 identity 的，不是顶层身份的", async () => {
  const node = await startNode({ label: "handler-identity" });
  try {
    const peerId = randomUUID();
    const p1 = await pairPeer(node, 1, { peerId });
    const p2 = await pairPeer(node, 2, { peerId });
    const leaderId = randomUUID();

    const join2 = await signedHttp(node, { body: joinBody(node, leaderId), secret: p2.body.secret, senderId: peerId });
    assert.equal(join2.status, 200);
    assert.equal(join2.body.instanceId, node.identity2.instanceId);
    assert.equal(join2.body.runId, node.identity2.runId);
    // 落进的是身份 2 的槽位：顶层（主身份）槽位的成员表没有动；身份 2 的组还是同一个
    assert.equal(node.storeA.raw().members[peerId], undefined);
    assert.equal(node.storeB.raw().workGroupId, node.idA, "joinAsMember 幂等，没有另立新组");

    const join1 = await signedHttp(node, { body: joinBody(node, leaderId), secret: p1.body.secret, senderId: peerId });
    assert.equal(join1.body.instanceId, node.identity.instanceId);
    assert.equal(join1.body.runId, node.identity.runId);
    assert.equal(node.storeA.raw().members[peerId] !== undefined, true);
  } finally {
    await node.close();
  }
});

test("⑤ 配对逐身份兑换：身份 2 的码 → 200 回身份 2、记录落身份 2 的表、身份 1 的表仍空；码不带组回落顶层组不变", async () => {
  const node = await startNode({ label: "pair-per-identity" });
  try {
    const outsider = randomUUID();
    const offered = newSecret();
    const p = await pairPeer(node, 2, { peerId: outsider, secret: offered });
    assert.equal(p.status, 200);
    assert.equal(p.body.ok, true);
    assert.equal(p.body.instanceId, node.identity2.instanceId);
    assert.equal(p.body.name, node.identity2.displayName);
    const rec2 = node.peerStore2.get(outsider);
    assert.equal(rec2.outboundSecret, offered, "对端递来的 secret 存为命中身份的 outboundSecret");
    assert.equal(rec2.inboundSecret, p.body.secret, "命中身份新生成的 inboundSecret 随响应交回");
    assert.equal(node.peerStore.get(outsider), null, "身份 1 的配对表仍为空");
    assert.equal(node.peerStore.list().length, 0);

    // 身份 2 的码不带组：回落顶层组（旧口径不变），身份仍是命中项
    const q = await pairPeer(node, 2, { peerId: randomUUID() });
    assert.equal(q.status, 200);
    assert.equal(q.body.workGroupId, node.idA);
    assert.equal(q.body.projectName, "甲组");
    assert.equal(q.body.instanceId, node.identity2.instanceId);
    assert.equal(node.peerStore2.get(q.peerId) !== null, true);
    assert.equal(node.peerStore.get(q.peerId), null);

    // 主身份的码照旧：记录落顶层表、响应回主身份
    const r = await pairPeer(node, 1, { peerId: randomUUID() });
    assert.equal(r.status, 200);
    assert.equal(r.body.instanceId, node.identity.instanceId);
    assert.equal(node.peerStore.get(r.peerId) !== null, true);
    assert.equal(node.peerStore2.get(r.peerId), null);
  } finally {
    await node.close();
  }
});

test("⑥ 错码：两个身份都兑不了 → invalid-code、两张表都没有新记录，失败计数记在顶层（主身份）那份", async () => {
  const node = await startNode({ label: "pair-wrong-code" });
  try {
    // 身份 2 手里有一枚活码：错码兑它回的是 mismatch，不能当成最终失败就停 ——
    // 逐身份试完所有名册项都失败才算失败。
    node.pairCodeStore2.issue();
    for (let i = 0; i < PAIR_CODE_MAX_FAILURES; i += 1) {
      const r = await postPair(node, { code: "000000" });
      assert.equal(r.status, 401);
      assert.equal(r.body.error, "invalid-code");
    }
    assert.equal(node.peerStore.list().length, 0, "错码不写顶层表");
    assert.equal(node.peerStore2.list().length, 0, "错码也不写身份 2 的表");

    // 失败计数只记在顶层那份：下一次尝试即使拿着身份 2 的活码也被 429 挡下
    const limited = await pairPeer(node, 2, { peerId: randomUUID() });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error, "rate-limited");
    assert.equal(node.pairCodeStore.rateLimited(), true, "失败记在顶层（主身份）那份上");
    assert.equal(node.pairCodeStore2.rateLimited(), false, "身份 2 的那份从没被记失败");
  } finally {
    await node.close();
  }
});

test("⑦ 防自环：peerId 等于任何一个身份 → 400 bad-request（判定在兑换之前，码不烧）", async () => {
  const node = await startNode({ label: "pair-self-loop" });
  try {
    const code = node.pairCodeStore.issue().code;
    const against2 = await postPair(node, { code, peerId: node.identity2.instanceId });
    assert.equal(against2.status, 400);
    assert.equal(against2.body.error, "bad-request");
    const against1 = await postPair(node, { code, peerId: node.identity.instanceId });
    assert.equal(against1.status, 400, "等于主身份时原本就 400，行为不变");
    // 自环在形状校验阶段就拒绝（早于兑换）：同一枚码没有被烧，还能正常配对
    const ok = await postPair(node, { code, peerId: randomUUID() });
    assert.equal(ok.status, 200);
    assert.equal(node.peerStore.get(ok.peerId) !== null, true);
  } finally {
    await node.close();
  }
});

test("⑧ 旧签名对照：不传 identityRoster / groups 的服务器行为不变", async () => {
  const stateDir = tempDir("legacy");
  let server = null;
  try {
    const identity = loadIdentity({ stateDir });
    const peerStore = createPeerStore({ stateDir });
    const pairCodeStore = createPairCodeStore({ stateDir });
    const workGroupStore = createWorkGroupStore({ stateDir: path.join(stateDir, "slot") });
    workGroupStore.create({ projectName: "旧组", instanceId: identity.instanceId });
    server = createPeerServer({
      identity,
      peerStore,
      pairCodeStore,
      workGroupStore,
      port: 0,
      host: "127.0.0.1",
      log: () => {},
    });
    const addr = await server.listen();
    const node = { url: `http://127.0.0.1:${addr.port}`, identity, peerStore, pairCodeStore, idA: workGroupStore.raw().workGroupId };

    const p = await pairPeer(node, 1, { peerId: randomUUID() });
    assert.equal(p.status, 200);
    assert.equal(p.body.instanceId, identity.instanceId);
    assert.equal(p.body.workGroupId, node.idA);

    const beat = { workGroupId: node.idA };
    const good = await signedHttp(node, { reqPath: "/v1/wg/heartbeat", body: beat, secret: p.body.secret, senderId: p.peerId });
    assert.equal(good.status, 200);
    const bad = await signedHttp(node, { reqPath: "/v1/wg/heartbeat", body: beat, secret: newSecret(), senderId: p.peerId });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error, "bad-signature");
    const unknown = await signedHttp(node, { reqPath: "/v1/wg/heartbeat", body: beat, secret: p.body.secret, senderId: randomUUID() });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error, "unknown-peer");
    const self = await postPair(node, { code: pairCodeStore.issue().code, peerId: identity.instanceId });
    assert.equal(self.status, 400, "防自环仍只比顶层身份");
  } finally {
    if (server) await server.close();
    removeDir(stateDir);
  }
});
