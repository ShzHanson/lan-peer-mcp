// HTTP transport for lan-peer-mcp (0.0.0.0:7788 by default; LAN_PEER_MCP_HOST /
// LAN_PEER_MCP_PORT override). No TLS: the gate is the pairing code plus per-peer request
// signatures plus the v1 envelope (see README).
// Unauthenticated: GET /v1/health, POST /v1/pair (guarded by the one-shot code + 429).
// Signed AND enveloped: /v1/wg/join, /v1/wg/heartbeat, /v1/wg/leave, GET /v1/wg/state,
// plus the M3 task routes: POST /v1/wg/tasks (member pulls), /v1/wg/report (member reports),
// /v1/wg/task (leader pushes one task record).
// A response to a signed call is encrypted under the same directional secret the caller
// signed with, so every reply on that path carries x-peer-enc: v1 too.
// M4 adds the resource plane (PLAN A1/A3): POST /v1/wg/resource (a member announces metadata),
// POST /v1/wg/resource-request (the leader hands out a 5-minute token) and GET /v1/res/<id>
// (the provider serves bytes). The last one carries NO peer signature on purpose — the
// requester and the provider never pair, so the leader's token is the only credential there.
// M5 adds POST /v1/wg/stage (the leader announces a closed stage; the member records it) and
// fixes the M4 boundary it reported: a leader-owned resource now answers with this server's own
// endpoint instead of "owner-unreachable".
// M5.1 appends the replay channel: the same heartbeat that says "I am alive" also carries
// sinceStage, and the reply carries the closed stage when the member is behind — so a member that
// was offline during wg_stage_close still receives that stage and its summary, once.
// M6 adds the two organisation endpoints a member serves: POST /v1/wg/disband (the leader ended the
// group: archive wg.json, forget it, remember which group it was) and POST /v1/wg/handover (the
// leader is handing this machine the authoritative state: tasks, resource catalog and resourceKey).
// /v1/wg/leave also grew its permanent form: reason "left" keeps the row with status "left".

import http from "node:http";

import {
  MIN_NONCE_LEN,
  SIGNING_HEADERS,
  canonical,
  createNonceStore,
  newSecret,
  sameSignature,
  sign,
  withinClockWindow,
} from "../lib/peer-auth.mjs";
import { PAIR_CODE_PATTERN, isValidPeerId } from "../lib/pair-store.mjs";
import { RESOURCE_ID_PATTERN, ResourceStoreError } from "../lib/resource-store.mjs";
import { createTokenUseStore, issueResourceToken, verifyResourceToken } from "../lib/resource-token.mjs";
import { TASK_REPORT_MAX_CHARS } from "../lib/task-store.mjs";
import { buildEndpoint } from "../lib/wg-client.mjs";
import { STAGE_SUMMARY_MAX_CHARS } from "../lib/stage-store.mjs";
import { WorkGroupError, memberStatus, PROJECT_NAME_MAX_CHARS, STAGE_NAME_MAX_CHARS } from "../lib/workgroup.mjs";
import { decryptJson, encryptJson, ENC_HEADER, ENC_VERSION } from "../lib/wire-crypto.mjs";
import { SERVER_NAME, SERVER_VERSION } from "./protocol.mjs";

export const DEFAULT_PORT = 7788;
export const PORT_ENV = "LAN_PEER_MCP_PORT";
// LAN-visible on purpose: peers on other machines must reach this port (README).
export const DEFAULT_HOST = "0.0.0.0";
export const HOST_ENV = "LAN_PEER_MCP_HOST";
export const CAPABILITIES = Object.freeze(["pair", "workgroup", "heartbeat"]);
// M6: a handover body carries the whole task ledger and resource catalog, so the cap had to grow
// past the old 64 KiB. It still bounds every route; /v1/pair is tighter via ROUTE_BODY_LIMITS
// below — a pairing body only ever carries code/peerId/peerName/secret/port, so 8 KiB is an
// order of magnitude of headroom for the one unauthenticated POST.
export const MAX_BODY_BYTES = 256 * 1024;
/** Per-route overrides on top of MAX_BODY_BYTES; every route not listed here keeps the default. */
export const ROUTE_BODY_LIMITS = Object.freeze({ "/v1/pair": 8 * 1024 });
export const RESOURCE_PATH_PREFIX = "/v1/res/";
export const PEER_NAME_MAX_CHARS = 64;

function send(res, status, payload, secret = null) {
  const headers = { "cache-control": "no-store" };
  let text;
  if (typeof secret === "string" && secret !== "") {
    text = encryptJson(secret, payload);
    headers[ENC_HEADER] = ENC_VERSION;
    headers["content-type"] = "text/plain; charset=utf-8";
  } else {
    text = JSON.stringify(payload);
    headers["content-type"] = "application/json; charset=utf-8";
  }
  res.writeHead(status, headers);
  res.end(text);
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("body-too-large"), { code: "body-too-large" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function jsonObject(buffer) {
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString("utf8"));
  } catch {
    return null;
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
}

function remoteAddress(req) {
  const raw = req.socket?.remoteAddress ?? "";
  return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
}

function localAddress(req) {
  const raw = req.socket?.localAddress ?? "";
  const text = raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  if (text === "::1" || text === "localhost") return "127.0.0.1";
  if (text === "" || text === "::") return null;
  return text;
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function createPeerServer({
  identity,
  version = SERVER_VERSION,
  peerStore,
  pairCodeStore,
  workGroupStore,
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  taskStore = null,
  resourceStore = null,
  resourceIndex = null,
  tokenUses = null,
  stageStore = null,
  // M6: the member half of a disband (one record per group this machine lost).
  disbandStore = null,
  now = Date.now,
  requireEncryption = true,
  log = () => {},
} = {}) {
  if (!identity || typeof identity.instanceId !== "string") throw new TypeError("peer server needs an identity");
  if (!peerStore || !pairCodeStore || !workGroupStore) {
    throw new TypeError("peer server needs peer, pair-code and work-group stores");
  }

  const nonces = createNonceStore({ now });
  // One-shot bookkeeping for served resource tokens; bounded by their own exp.
  const uses = tokenUses ?? createTokenUseStore({ now });

  function headersOf(req) {
    return req.headers ?? {};
  }

  /** Presence → clock → replay → unknown-peer → signature, in that order. */
  function authenticate(req, rawBody) {
    const headers = headersOf(req);
    const peerId = headers["x-peer-id"];
    const tsRaw = headers["x-peer-ts"];
    const nonce = headers["x-peer-nonce"];
    const signature = headers["x-peer-sign"];
    for (const name of SIGNING_HEADERS) {
      if (typeof headers[name] !== "string" || headers[name] === "") {
        return { ok: false, status: 401, error: "bad-signature" };
      }
    }
    const ts = Number(tsRaw);
    if (!Number.isFinite(ts)) return { ok: false, status: 401, error: "bad-signature" };
    if (!withinClockWindow(ts, now())) return { ok: false, status: 401, error: "clock-skew" };
    if (String(nonce).length < MIN_NONCE_LEN) return { ok: false, status: 401, error: "bad-signature" };
    if (nonces.has(nonce)) return { ok: false, status: 401, error: "replay" };
    const record = peerStore.get(peerId);
    if (!record || typeof record.inboundSecret !== "string" || record.inboundSecret === "") {
      return { ok: false, status: 401, error: "unknown-peer" };
    }
    const expected = sign(
      record.inboundSecret,
      canonical(req.method, req.url, ts, nonce, rawBody),
    );
    if (!sameSignature(expected, signature)) return { ok: false, status: 401, error: "bad-signature" };
    nonces.mark(nonce);
    return { ok: true, peerId, record, secret: record.inboundSecret };
  }

  /** v1 envelope is mandatory on the work group endpoints unless requireEncryption is off. */
  function openEnvelope(req, rawBody, auth) {
    const enc = headersOf(req)[ENC_HEADER];
    if (enc === undefined || enc === "") {
      if (requireEncryption) return { ok: false, status: 400, error: "encryption-required" };
      const body = jsonObject(rawBody);
      return body ? { ok: true, body } : { ok: false, status: 400, error: "bad-request" };
    }
    if (String(enc).toLowerCase() !== ENC_VERSION) return { ok: false, status: 400, error: "bad-encryption" };
    try {
      const body = decryptJson(auth.secret, rawBody.toString("utf8"));
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { ok: false, status: 400, error: "bad-request" };
      }
      return { ok: true, body };
    } catch {
      return { ok: false, status: 400, error: "bad-encryption" };
    }
  }

  /**
   * This server's own reachable endpoint (M5, the fix for the M4 boundary ①): the leader is not
   * its own peer, so a member asking for a leader-owned resource has no peer record to read an
   * address from. The socket's local address is exactly the address that member just reached,
   * which beats a configured 0.0.0.0; a concrete LAN_PEER_MCP_HOST is the next best, loopback last.
   */
  function selfEndpoint(req) {
    const info = server.address();
    const actualPort = info && typeof info === "object" ? info.port : port;
    const configured = typeof host === "string" && host !== "" && host !== "0.0.0.0" && host !== "::" ? host : null;
    const address = localAddress(req) ?? configured ?? "127.0.0.1";
    return `http://${address}:${actualPort}`;
  }

  function health(res) {
    send(res, 200, {
      name: SERVER_NAME,
      instanceId: identity.instanceId,
      version,
      capability: [...CAPABILITIES],
      peers: peerStore.list().map((record) => ({ peerId: record.peerId, name: record.name })),
    });
  }

  function pair(req, res, rawBody) {
    const body = jsonObject(rawBody);
    if (!body) return send(res, 400, { ok: false, error: "bad-request" });
    const { code, peerId, peerName, secret } = body;
    if (typeof code !== "string" || !PAIR_CODE_PATTERN.test(code)) {
      return send(res, 400, { ok: false, error: "bad-request" });
    }
    if (!isValidPeerId(peerId) || peerId === identity.instanceId) {
      return send(res, 400, { ok: false, error: "bad-request" });
    }
    if (typeof peerName !== "string" || peerName === "" || [...peerName].length > PEER_NAME_MAX_CHARS) {
      return send(res, 400, { ok: false, error: "bad-request" });
    }
    if (typeof secret !== "string" || secret.length < 16 || secret.length > 512) {
      return send(res, 400, { ok: false, error: "bad-request" });
    }
    if (pairCodeStore.rateLimited()) return send(res, 429, { ok: false, error: "rate-limited" });
    const redeemed = pairCodeStore.redeem(code);
    if (!redeemed.ok) {
      pairCodeStore.recordFailure();
      return send(res, 401, { ok: false, error: "invalid-code" });
    }

    const inboundSecret = newSecret();
    const peerPort = Number.isFinite(body.port) ? body.port : null;
    peerStore.upsert({
      peerId,
      name: peerName,
      address: remoteAddress(req),
      port: peerPort,
      outboundSecret: secret, // 对方签给我用的 key 的对偶：我用它签给对方
      inboundSecret, // 我新生成、对方签给我用的 key
      pairedAt: new Date(now()).toISOString(),
    });
    const group = workGroupStore.status();
    return send(res, 200, {
      ok: true,
      secret: inboundSecret,
      instanceId: identity.instanceId,
      name: identity.displayName ?? SERVER_NAME,
      version,
      workGroupId: group?.workGroupId ?? null,
      projectName: group?.projectName ?? null,
    });
  }

  function wgJoin(res, auth, body) {
    const { workGroupId, projectName, leader } = body;
    if (typeof workGroupId !== "string" || workGroupId === "") {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    if (typeof projectName !== "string" || [...projectName].length > PROJECT_NAME_MAX_CHARS) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    if (!leader || typeof leader !== "object" || typeof leader.instanceId !== "string") {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    const state = workGroupStore.raw();
    if (state && state.role === "leader") {
      if (state.workGroupId !== workGroupId) {
        return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
      }
      const member = workGroupStore.addMember({ peerId: auth.peerId, name: auth.record.name });
      return send(
        res,
        200,
        {
          ok: true,
          instanceId: identity.instanceId,
          runId: identity.runId,
          workGroupId: state.workGroupId,
          // M4: the grant carries the leader's resource-token key. The v1 envelope already
          // protects it, so it travels as-is rather than under a second layer.
          resourceKey: typeof state.resourceKey === "string" ? state.resourceKey : null,
          status: memberStatus(member, now()),
        },
        auth.secret,
      );
    }
    if (state && state.role === "member" && state.workGroupId !== workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    // role 未定（没有组）或被邀请进同一个组 → 被邀请即入组（M2 的唯一 member 入组路径）
    const joined = workGroupStore.joinAsMember({
      workGroupId,
      projectName,
      leader: { peerId: auth.peerId, instanceId: leader.instanceId, name: leader.name },
      // Set by wg_invite: an invited machine gets the leader's key in the same enveloped call.
      resourceKey: typeof body.resourceKey === "string" ? body.resourceKey : null,
    });
    return send(
      res,
      200,
      {
        ok: true,
        instanceId: identity.instanceId,
        runId: identity.runId,
        workGroupId: joined.workGroupId,
        status: "member",
        role: "member",
      },
      auth.secret,
    );
  }

  /** The leader's queue for one member: promoting pending → assigned IS the delivery. */
  function deliverable(peerId) {
    if (!taskStore) return [];
    taskStore.promotePending(peerId);
    return taskStore.queue(peerId);
  }

  function wgHeartbeat(res, auth, body) {
    if (typeof body.workGroupId !== "string") {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    const state = workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    // M10 闸 ①：心跳体可带 wakeModels（成员本机白名单，provider/model 字符串数组）——校验
    // 与清洗在 workGroupStore.touch 里做；字段缺席（旧客户端口径）时成员表保持现状。
    const member = workGroupStore.touch(auth.peerId, { runId: body.runId, wakeModels: body.wakeModels });
    if (!member) return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    // 心跳即"上线"：重启后的第一次心跳就把离线期间排队的任务补发（PLAN §3.2 第 3 条）。
    const replay = replayableStages(state, body.sinceStage);
    return send(
      res,
      200,
      {
        ok: true,
        status: memberStatus(member, now()),
        lastSeenAt: member.lastSeenAt,
        tasks: deliverable(auth.peerId),
        // M5.1/M5.2: the stage plane rides the same beat. A member that missed wg_stage_close says
        // which stage it already holds (sinceStage, 0 when it has never seen one — that is also
        // the old-client default) and gets every closed stage it is missing back exactly once.
        // `stages` carries ALL missing stages oldest-first (M5.2); `stage` stays the single
        // newest one so an old client that only reads that field keeps its exact old behavior.
        stage: replay.stage,
        stages: replay.stages,
      },
      auth.secret,
    );
  }

  /**
   * M5.2: every remembered closed stage the caller has not held yet, oldest first. A member that
   * already has stage N (it was online for the broadcast, or a previous heartbeat replayed it)
   * sends sinceStage=N and gets nothing — the replay never repeats for nothing; that sinceStage
   * echo IS the per-(member, stage) delivery record, same mechanism as M5.1.
   */
  function replayableStages(state, sinceStage) {
    const closed = Array.isArray(state?.closedStages) ? state.closedStages : [];
    const known = Number.isInteger(sinceStage) && sinceStage > 0 ? sinceStage : 0;
    const missing = closed
      .filter((stage) => isObject(stage) && Number.isInteger(stage.index) && stage.index > known)
      .sort((a, b) => a.index - b.index)
      .map((stage) => ({
        index: stage.index,
        name: stage.name,
        closedAt: typeof stage.closedAt === "string" ? stage.closedAt : null,
        summaryText: typeof stage.summaryText === "string" ? stage.summaryText : null,
      }));
    return {
      stages: missing,
      stage: missing.length > 0 ? missing[missing.length - 1] : null,
    };
  }

  /** Member pulls its own queue. Same promotion as a heartbeat, without waiting for the next beat. */
  function wgTasks(res, auth, body) {
    const state = workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    workGroupStore.touch(auth.peerId, { runId: body.runId });
    return send(
      res,
      200,
      { ok: true, workGroupId: state.workGroupId, tasks: deliverable(auth.peerId) },
      auth.secret,
    );
  }

  /** Member reports. The leader is authoritative and dedupes on (taskId, attemptSeq). */
  function wgReport(res, auth, body) {
    const state = workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    if (!taskStore) return send(res, 200, { ok: false, error: "no-task-ledger" }, auth.secret);
    const { taskId, attemptSeq, text } = body;
    if (typeof taskId !== "string" || typeof text !== "string" || [...text].length > TASK_REPORT_MAX_CHARS) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    const task = taskStore.get(taskId);
    if (!task || task.assigneePeerId !== auth.peerId) {
      return send(res, 200, { ok: false, error: "unknown-task" }, auth.secret);
    }
    let result;
    try {
      result = taskStore.recordReport(taskId, { attemptSeq, text });
    } catch (err) {
      if (err?.code === "stale-attempt") {
        return send(
          res,
          200,
          { ok: false, error: "stale-attempt", attemptSeq: task.attemptSeq },
          auth.secret,
        );
      }
      throw err;
    }
    return send(
      res,
      200,
      {
        ok: true,
        duplicate: result.duplicate === true,
        taskId,
        attemptSeq: result.task.attemptSeq,
        status: result.task.status,
        task: result.task,
      },
      auth.secret,
    );
  }

  /** Leader pushes one task record into this member's mirror (spawn / interrupt / correct). */
  function wgTask(res, auth, body) {
    const state = workGroupStore.raw();
    if (!state || state.role !== "member") {
      return send(res, 200, { ok: false, error: "not-member" }, auth.secret);
    }
    if (state.leader?.peerId !== auth.peerId) {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    const task = body.task;
    if (!isObject(task) || typeof task.taskId !== "string") {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    if (task.workGroupId !== state.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!taskStore) return send(res, 200, { ok: false, error: "no-task-ledger" }, auth.secret);
    const merged = taskStore.merge([task]);
    const stored = taskStore.get(task.taskId);
    return send(
      res,
      200,
      {
        ok: true,
        merged: merged.merged > 0,
        taskId: task.taskId,
        status: stored?.status ?? null,
        attemptSeq: stored?.attemptSeq ?? null,
      },
      auth.secret,
    );
  }

  /** Member → leader: "this resource of mine exists". Metadata only: bytes never leave the owner. */
  function wgResource(res, auth, body) {
    const state = workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    if (!resourceIndex) return send(res, 200, { ok: false, error: "no-resource-ledger" }, auth.secret);
    const resource = isObject(body.resource) ? body.resource : null;
    if (!resource) return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    let entry;
    try {
      entry = resourceIndex.upsert({
        // The owner is the authenticated caller, never a field the caller can set.
        ownerPeerId: auth.peerId,
        resourceId: resource.resourceId,
        filename: resource.filename,
        bytes: resource.bytes,
        sha256: resource.sha256,
        expiresAt: resource.expiresAt,
      });
    } catch (err) {
      if (err instanceof ResourceStoreError) return send(res, 400, { ok: false, error: "bad-resource" }, auth.secret);
      throw err;
    }
    workGroupStore.touch(auth.peerId, { runId: body.runId });
    return send(
      res,
      200,
      { ok: true, resourceId: entry.resourceId, filename: entry.filename, expiresAt: entry.expiresAt },
      auth.secret,
    );
  }

  /**
   * Member → leader: "I took that resource of mine back" (PLAN §3.1 资源撤销). Mirrors
   * /v1/wg/resource: the owner is the authenticated caller, never a body field. Idempotent: a
   * repeated notice keeps the FIRST revokedAt and answers duplicate:true, so the resend after a
   * lost ack only ever marks the entry once. A non-owner gets a stable refusal and the catalog
   * row is untouched — the leader never force-revokes bytes it does not hold.
   */
  function wgResourceRevoke(res, auth, body) {
    const state = workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    if (!resourceIndex) return send(res, 200, { ok: false, error: "no-resource-ledger" }, auth.secret);
    const resourceId = body.resourceId;
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    const revokedAt = typeof body.revokedAt === "string" ? body.revokedAt : "";
    if (Number.isNaN(Date.parse(revokedAt))) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    const entry = resourceIndex.get(resourceId);
    if (!entry) return send(res, 200, { ok: false, error: "unknown-resource" }, auth.secret);
    if (entry.ownerPeerId !== auth.peerId) {
      return send(res, 200, { ok: false, error: "not-owner" }, auth.secret);
    }
    const marked = resourceIndex.markRevoked({ resourceId, revokedAt });
    workGroupStore.touch(auth.peerId, { runId: body.runId });
    return send(
      res,
      200,
      { ok: true, resourceId, revoked: true, revokedAt: marked?.revokedAt ?? null, duplicate: marked?.duplicate === true },
      auth.secret,
    );
  }

  /**
   * Member → leader: "may I fetch this resource?" The leader checks its ledger (does it exist,
   * who owns it, is that owner reachable) and answers with endpoint + token + exp. The leader
   * moves no bytes: this reply IS the whole A1 relay.
   */
  function wgResourceRequest(req, res, auth, body) {
    const state = workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    const resourceId = body.resourceId;
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    if (!resourceIndex) return send(res, 200, { ok: false, error: "no-resource-ledger" }, auth.secret);
    const entry = resourceIndex.get(resourceId);
    if (!entry) return send(res, 200, { ok: false, error: "unknown-resource" }, auth.secret);
    if (entry.revoked === true) {
      // 停发取用令牌（PLAN §3.1 资源撤销）：撤销过的 id 不再签 token，请求方拿到稳定的
      // resource-revoked（区别于 unknown-resource —— 「曾经有，被撤了」是诚实的信息）。
      return send(res, 200, { ok: false, error: "resource-revoked" }, auth.secret);
    }
    if (typeof state.resourceKey !== "string" || state.resourceKey === "") {
      return send(res, 200, { ok: false, error: "no-resource-key" }, auth.secret);
    }
    let endpoint;
    if (entry.ownerPeerId === identity.instanceId) {
      // Leader-owned resource: no peer record exists for ourselves, so hand out our own port.
      endpoint = selfEndpoint(req);
    } else {
      const record = peerStore.get(entry.ownerPeerId);
      endpoint = record ? buildEndpoint(record) : null;
    }
    if (!endpoint) return send(res, 200, { ok: false, error: "owner-unreachable" }, auth.secret);
    const issued = issueResourceToken({ resourceKey: state.resourceKey, resourceId, requesterPeerId: auth.peerId, now });
    workGroupStore.touch(auth.peerId, { runId: body.runId });
    return send(
      res,
      200,
      {
        ok: true,
        resourceId,
        endpoint,
        token: issued.token,
        exp: issued.exp,
        ttlMs: issued.ttlMs,
        filename: entry.filename,
        bytes: entry.bytes,
        sha256: entry.sha256,
      },
      auth.secret,
    );
  }

  /**
   * GET /v1/res/<id>. No peer signature by design (PLAN A3): the requester and the provider
   * never pair, so the leader's token is the credential. Order: token presence → signature →
   * exp → resourceId → one-shot → bytes.
   */
  function serveResource(req, res, url) {
    const prefix = RESOURCE_PATH_PREFIX;
    let resourceId;
    try {
      resourceId = decodeURIComponent(url.pathname.slice(prefix.length));
    } catch {
      return send(res, 404, { ok: false, error: "not-found" });
    }
    if (!RESOURCE_ID_PATTERN.test(resourceId)) return send(res, 404, { ok: false, error: "not-found" });
    const rawAuth = headersOf(req).authorization;
    if (typeof rawAuth !== "string" || rawAuth.trim() === "") {
      return send(res, 401, { ok: false, error: "missing-token" });
    }
    const match = /^Bearer[ ]+(.+)$/i.exec(rawAuth.trim());
    if (!match) return send(res, 401, { ok: false, error: "bad-token" });
    const token = match[1].trim();
    const state = workGroupStore.raw();
    const resourceKey = typeof state?.resourceKey === "string" ? state.resourceKey : "";
    const checked = verifyResourceToken({ resourceKey, token, resourceId, nowMs: now() });
    if (!checked.ok) return send(res, 401, { ok: false, error: checked.error });
    if (!resourceStore) return send(res, 404, { ok: false, error: "not-found" });
    const found = resourceStore.read(resourceId);
    if (!found) return send(res, 404, { ok: false, error: "not-found" });
    if (!uses.claim(token, checked.payload.exp)) return send(res, 409, { ok: false, error: "token-reused" });
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(found.bytes.length),
      "x-res-sha256": found.meta.sha256,
      "cache-control": "no-store",
    });
    res.end(found.bytes);
  }

  /**
   * M5: leader → member, "stage N is closed". The member appends it to its own stages.jsonl
   * (wg_status.workGroup.lastStage reads the last line). Append-only: a repeated announcement is
   * a new line, never an overwrite, so the member keeps the whole stage trail.
   */
  function wgStage(req, res, auth, body) {
    const state = workGroupStore.raw();
    if (!state || state.role !== "member") {
      return send(res, 200, { ok: false, error: "not-member" }, auth.secret);
    }
    if (state.leader?.peerId !== auth.peerId) {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    const stage = isObject(body.stage) ? body.stage : null;
    const name = typeof stage?.name === "string" ? stage.name : "";
    if (!stage || !Number.isInteger(stage.index) || stage.index <= 0 || name === "" || [...name].length > STAGE_NAME_MAX_CHARS) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    const summaryText = typeof body.summaryText === "string" ? body.summaryText : null;
    if (summaryText !== null && summaryText.length > STAGE_SUMMARY_MAX_CHARS) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    if (!stageStore) return send(res, 200, { ok: false, error: "no-stage-store" }, auth.secret);
    const stored = stageStore.append({
      index: stage.index,
      name,
      workGroupId: state.workGroupId,
      summaryText,
    });
    workGroupStore.touchLeader();
    return send(
      res,
      200,
      { ok: true, stageIndex: stage.index, name, at: stored?.at ?? null },
      auth.secret,
    );
  }

  /**
   * M6: two exits share this route. The shutdown beacon (server.mjs shutdown, no reason) is the old
   * face — the member goes offline and may come back. The wg_leave tool sends reason:"left", which
   * is a permanent exit: the row stays, the status becomes "left", and no heartbeat can revive it.
   */
  function wgLeave(res, auth, body) {
    const state = workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    const permanent = body?.reason === "left";
    const member = workGroupStore.leave(auth.peerId, { permanent });
    if (!member) return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    return send(
      res,
      200,
      { ok: true, status: memberStatus(member, now()), left: member.left === true, workGroupId: state.workGroupId },
      auth.secret,
    );
  }

  /** M6 (member half): the leader ended the group. Archive wg.json, forget it, keep the one line. */
  function wgDisband(res, auth, body) {
    const state = workGroupStore.raw();
    if (!state || state.role !== "member") {
      return send(res, 200, { ok: false, error: "not-member" }, auth.secret);
    }
    if (state.leader?.peerId !== auth.peerId) {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!disbandStore) return send(res, 200, { ok: false, error: "no-disband-store" }, auth.secret);
    const at = new Date(now()).toISOString();
    // 和 wg_leave 同样的本地动作：先留副本，再忘掉这个组；然后记一行"哪个组没了"。
    const archived = workGroupStore.archiveAndClear();
    disbandStore.record({ workGroupId: state.workGroupId, at });
    return send(
      res,
      200,
      { ok: true, disbanded: true, workGroupId: state.workGroupId, archived: archived.archived === true, at },
      auth.secret,
    );
  }

  /**
   * M6 (member half of wg_transfer_leader): this machine becomes the leader of the group. The
   * resourceKey is checked first — without it the tokens the old leader already issued would no
   * longer verify here, so a half handover is refused outright instead of half adopted.
   */
  function wgHandover(res, auth, body) {
    const state = workGroupStore.raw();
    if (!state || state.role !== "member") {
      return send(res, 200, { ok: false, error: "not-member" }, auth.secret);
    }
    if (state.leader?.peerId !== auth.peerId) {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (typeof body.resourceKey !== "string" || body.resourceKey === "") {
      return send(res, 400, { ok: false, error: "no-resource-key" }, auth.secret);
    }
    if (!isObject(body.members) || !Array.isArray(body.tasks) || !Array.isArray(body.resources)) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    // 自己是新 leader：leader 从来不是自己的成员，所以自己那一行在接管前就摘掉。
    const members = { ...body.members };
    delete members[identity.instanceId];
    let adopted;
    try {
      adopted = workGroupStore.adoptLeadership({
        workGroupId: state.workGroupId,
        projectName: body.projectName,
        resourceKey: body.resourceKey,
        currentStage: isObject(body.currentStage) ? body.currentStage : null,
        members,
      });
    } catch (err) {
      if (err instanceof WorkGroupError) return send(res, 400, { ok: false, error: err.code }, auth.secret);
      throw err;
    }
    const tasks = taskStore ? taskStore.adopt(body.tasks) : { adopted: 0 };
    const resources = resourceIndex ? resourceIndex.adopt(body.resources) : { adopted: 0 };
    log(
      `wg/handover accepted workGroupId=${adopted.workGroupId} members=${Object.keys(members).length} tasks=${tasks.adopted} resources=${resources.adopted}`,
    );
    return send(
      res,
      200,
      {
        ok: true,
        accepted: true,
        workGroupId: adopted.workGroupId,
        tasks: tasks.adopted,
        resources: resources.adopted,
      },
      auth.secret,
    );
  }

  function wgState(res, auth, query) {
    const state = workGroupStore.raw();
    if (!state) return send(res, 200, { ok: false, error: "no-workgroup" }, auth.secret);
    if (state.role === "leader" && !state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    if (query.workGroupId && query.workGroupId !== state.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    return send(res, 200, { ok: true, workGroup: workGroupStore.status() }, auth.secret);
  }

  async function route(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "GET" && url.pathname === "/v1/health") return health(res);
    // The one unauthenticated GET that carries real bytes: the token is its only door.
    if (method === "GET" && url.pathname.startsWith(RESOURCE_PATH_PREFIX)) return serveResource(req, res, url);
    if (method === "GET" && url.pathname !== "/v1/wg/state") {
      return send(res, 404, { ok: false, error: "not-found" });
    }
    if (method !== "GET" && method !== "POST") return send(res, 405, { ok: false, error: "method-not-allowed" });
    const POST_ROUTES = [
      "/v1/pair",
      "/v1/wg/join",
      "/v1/wg/heartbeat",
      "/v1/wg/leave",
      "/v1/wg/tasks",
      "/v1/wg/report",
      "/v1/wg/task",
      "/v1/wg/resource",
      "/v1/wg/resource-request",
      "/v1/wg/resource-revoke",
      "/v1/wg/stage",
      "/v1/wg/disband",
      "/v1/wg/handover",
    ];
    if (method === "POST" && !POST_ROUTES.includes(url.pathname)) {
      return send(res, 404, { ok: false, error: "not-found" });
    }

    let rawBody;
    try {
      // Route → cap lookup first, the default for everything the table does not name; the
      // over-limit face (and the 413 mapping below) is the exact same code either way.
      rawBody = await readBody(req, ROUTE_BODY_LIMITS[url.pathname] ?? MAX_BODY_BYTES);
    } catch (err) {
      return send(res, err?.code === "body-too-large" ? 413 : 400, { ok: false, error: "bad-request" });
    }

    if (url.pathname === "/v1/pair") {
      if (method !== "POST") return send(res, 405, { ok: false, error: "method-not-allowed" });
      return pair(req, res, rawBody);
    }

    const auth = authenticate(req, rawBody);
    if (!auth.ok) return send(res, auth.status, { ok: false, error: auth.error });
    const opened = openEnvelope(req, rawBody, auth);
    if (!opened.ok) return send(res, opened.status, { ok: false, error: opened.error });

    switch (url.pathname) {
      case "/v1/wg/join":
        return wgJoin(res, auth, opened.body);
      case "/v1/wg/heartbeat":
        return wgHeartbeat(res, auth, opened.body);
      case "/v1/wg/leave":
        return wgLeave(res, auth, opened.body);
      case "/v1/wg/tasks":
        return wgTasks(res, auth, opened.body);
      case "/v1/wg/report":
        return wgReport(res, auth, opened.body);
      case "/v1/wg/task":
        return wgTask(res, auth, opened.body);
      case "/v1/wg/resource":
        return wgResource(res, auth, opened.body);
      case "/v1/wg/resource-request":
        return wgResourceRequest(req, res, auth, opened.body);
      case "/v1/wg/resource-revoke":
        return wgResourceRevoke(res, auth, opened.body);
      case "/v1/wg/stage":
        return wgStage(req, res, auth, opened.body);
      case "/v1/wg/disband":
        return wgDisband(res, auth, opened.body);
      case "/v1/wg/handover":
        return wgHandover(res, auth, opened.body);
      case "/v1/wg/state":
        return wgState(res, auth, Object.fromEntries(url.searchParams));
      default:
        return send(res, 404, { ok: false, error: "not-found" }, auth.secret);
    }
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      log(`peer-server request failed: ${err?.message ?? String(err)}`);
      if (!res.headersSent) send(res, 500, { ok: false, error: "internal" });
      else res.end();
    });
  });

  function address() {
    const info = server.address();
    const actualPort = info && typeof info === "object" ? info.port : port;
    return { port: actualPort, url: `http://127.0.0.1:${actualPort}` };
  }

  function listen() {
    return new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once("error", onError);
      server.listen(port, host, () => {
        server.removeListener("error", onError);
        resolve(address());
      });
    });
  }

  function close() {
    return new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return {
    server,
    listen,
    close,
    address,
    get listening() {
      return server.listening;
    },
  };
}
