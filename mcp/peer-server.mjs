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
  // M6: the member half of a disband (one record per group this machine lost). M13 R2：顶层这份
  // 是实例级的 disbanded.json 本身（= 不带槽位键的旧口径）；组包里带的是该槽位的包装。
  disbandStore = null,
  // M13（PLAN §6.7 设计 6）：多组解析器 { byWorkGroupId(id) → 组 store 包 | null, all() → 包[] }，
  // 包 = { workGroupStore, taskStore, resourceStore, resourceIndex, tokenUses, stageStore,
  // disbandStore }（M14 起包还可以带 identity）。peerStore / pairCodeStore 是实例级共享，照旧
  // 走顶层参数。不传时内部包成「只有一个组」的解析器，13 个旧测试文件的「一袋子 store」签名
  // 逐字兼容。
  groups = null,
  // M14（PLAN §6.9 设计 4）：身份名册 —— 一个函数，每次请求现取（调用方可能随时多出一个身份，
  // 不缓存），回 [{ identity, peerStore, pairCodeStore, primary }]。入站鉴权在名册每张配对表
  // 上各试一次验签、配对在名册每个配对码存储上各兑一次；不传（旧签名）= 只有顶层这一个身份。
  identityRoster = null,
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

  // M13：顶层 store 包成默认组包（旧签名 = 唯一的组；多组时它通常就是 primary 槽位）。
  // R2：disbandStore 也在包里 —— 旧签名下就是顶层那份本身，成员侧解散的行为逐字不变。
  const defaultBag = {
    workGroupStore,
    taskStore,
    resourceStore,
    resourceIndex,
    tokenUses: uses,
    stageStore,
    disbandStore,
  };

  /**
   * M14（PLAN §6.9 设计 4）：身份名册。identityRoster 是调用方给的函数，形状不对的项直接滤掉；
   * 没传或滤完为空 → 顶层这一套（同一个对象引用）。旧签名下全程只有这一项，所有判定与
   * 现在逐字一致。
   */
  function rosterEntries() {
    if (typeof identityRoster === "function") {
      const list = identityRoster();
      if (Array.isArray(list)) {
        const entries = list.filter(
          (entry) =>
            isObject(entry)
            && isObject(entry.identity)
            && typeof entry.identity.instanceId === "string"
            && Boolean(entry.peerStore)
            && Boolean(entry.pairCodeStore),
        );
        if (entries.length > 0) return entries;
      }
    }
    return [{ identity, peerStore, pairCodeStore, primary: true }];
  }

  /** M14：组包所属的身份（包没带 identity = 顶层身份；pair 兑换没有包时回落命中项的身份）。 */
  function bagIdentity(g, fallback = identity) {
    return isObject(g?.identity) && typeof g.identity.instanceId === "string" ? g.identity : fallback;
  }

  /** M14：某身份的配对表 = 名册里 instanceId 相同那项的；找不到回落顶层（主身份的那份）。 */
  function peerStoreFor(instanceId) {
    const hit = rosterEntries().find((entry) => entry.identity.instanceId === instanceId);
    return hit ? hit.peerStore : peerStore;
  }

  /** 本机此刻的全部组包（稳定顺序，由解析器决定）。旧签名：有组就是这一个，没组就是空。 */
  function allBags() {
    if (groups) {
      const list = typeof groups.all === "function" ? groups.all() : [];
      return Array.isArray(list) ? list.filter((bag) => isObject(bag)) : [];
    }
    return workGroupStore.raw() ? [defaultBag] : [];
  }

  /**
   * 按 id 找组包；旧签名下只有顶层那个组能命中，找不到回 null（路由层回 workgroup-mismatch）。
   * M14（PLAN §6.9 设计 10）：第二个参数把已验签的鉴权结果交给解析器 —— 同一个组出现在多个
   * 身份的槽位时，解析器据 auth.identity 挑出属于那个身份的槽位，leader 发给身份 B 的任务
   * 不会落进身份 A 的槽位。旧解析器只收一个参数，多传的被忽略，照常工作；配对路径没有
   * 已验签身份，传 null（与旧口径相同）。
   */
  function bagById(id, auth = null) {
    if (groups) {
      if (typeof id !== "string" || id === "") return null;
      const bag = typeof groups.byWorkGroupId === "function" ? groups.byWorkGroupId(id, auth) : null;
      return isObject(bag) ? bag : null;
    }
    const state = workGroupStore.raw();
    return state && state.workGroupId === id ? defaultBag : null;
  }

  /**
   * M13：带 workGroupId 的路由先按 body.workGroupId 找组。id 在场但找不到组 → 现状口径的
   * workgroup-mismatch；id 缺席（旧客户端写法）→ 默认组包，handler 里原有的校验原样生效
   * （heartbeat 依旧 400 bad-request，其余依旧按顶层组比对出 mismatch）。
   */
  function bagForBody(res, auth, body) {
    // 旧签名（无 groups 解析器）不做任何拦截：handler 拿默认组包自己判定，逐字兼容。
    if (!groups) return defaultBag;
    const id = body?.workGroupId;
    if (typeof id === "string" && id !== "") {
      const bag = bagById(id, auth);
      if (!bag) {
        send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
        return null;
      }
      return bag;
    }
    return defaultBag;
  }

  function headersOf(req) {
    return req.headers ?? {};
  }

  /**
   * Presence → clock → replay → unknown-peer → signature, in that order.
   * M14（PLAN §6.9 设计 4/9）：x-peer-id 在名册里每个身份的配对表各查一次，按名册顺序逐个用
   * 该记录的 inboundSecret 验签，第一个通过者胜出 —— 这个请求从此「是」那个身份的（组包寻址
   * 与处理函数都跟着它走）。全部表都没有有效记录 → unknown-peer；有记录但都没通过 →
   * bad-signature。失败的验签尝试不留任何副作用：nonce 只在成功后登记、配对表只读；
   * canonical 串只算一次（纯函数，提前算与拿到记录后再算没有行为差异）。
   */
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
    const canonicalString = canonical(req.method, req.url, ts, nonce, rawBody);
    let anyRecord = false;
    let verified = null;
    for (const entry of rosterEntries()) {
      const record = entry.peerStore.get(peerId);
      if (!record || typeof record.inboundSecret !== "string" || record.inboundSecret === "") continue;
      anyRecord = true;
      if (sameSignature(sign(record.inboundSecret, canonicalString), signature)) {
        verified = { entry, record };
        break;
      }
    }
    if (!verified) return { ok: false, status: 401, error: anyRecord ? "bad-signature" : "unknown-peer" };
    nonces.mark(nonce);
    return {
      ok: true,
      peerId,
      record: verified.record,
      secret: verified.record.inboundSecret,
      identity: verified.entry.identity,
      peerStore: verified.entry.peerStore,
    };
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
    // M14 防自环：peerId 等于名册里任何一个身份都拒绝（旧签名名册只有顶层一项，判定逐字不变）。
    const roster = rosterEntries();
    if (!isValidPeerId(peerId) || roster.some((entry) => entry.identity.instanceId === peerId)) {
      return send(res, 400, { ok: false, error: "bad-request" });
    }
    if (typeof peerName !== "string" || peerName === "" || [...peerName].length > PEER_NAME_MAX_CHARS) {
      return send(res, 400, { ok: false, error: "bad-request" });
    }
    if (typeof secret !== "string" || secret.length < 16 || secret.length > 512) {
      return send(res, 400, { ok: false, error: "bad-request" });
    }
    // 限流计数始终用顶层（主身份）那份：猜码的代价不随身份个数翻倍。
    if (pairCodeStore.rateLimited()) return send(res, 429, { ok: false, error: "rate-limited" });
    // M14 逐身份兑换：任何一个回 ok 即命中并停下。redeem 的失败（mismatch/used/expired/no-code）
    // 都没有烧码副作用，逐个试是安全的；别的身份有活码但不匹配时回的是 mismatch，不能当成
    // 最终失败就停。全部失败才记一次失败（记在顶层那份）并拒绝。
    let hit = null;
    let redeemed = null;
    for (const entry of roster) {
      const attempt = entry.pairCodeStore.redeem(code);
      if (attempt.ok) {
        hit = entry;
        redeemed = attempt;
        break;
      }
    }
    if (!hit) {
      pairCodeStore.recordFailure();
      return send(res, 401, { ok: false, error: "invalid-code" });
    }

    // M13（PLAN §6.7 调查④）：响应回「配对码所属的组」；码没带组（旧调用方）时回落到顶层
    // 工作组 —— 旧口径逐字不变，多组时也只是把「唯一那个组」换成了「码上写的那个组」。
    // 这一步找包不带鉴权（配对接口没有已验签身份），与旧口径相同传 null。
    const codeHasGroup = typeof redeemed.workGroupId === "string" && redeemed.workGroupId !== "";
    const codeBag = codeHasGroup ? bagById(redeemed.workGroupId, null) : null;
    // 码上写了组、但那个组已经不在了（签码之后该组解散 / 本机退出了）→ 直接拒绝且不写配对表：
    // 一枚为已消失的组签发的码，不能把来方引到本实例此刻的另一个组。码在这一步已被 redeem
    // 烧掉（防重放），正好；码没带组的旧口径照旧回落。
    if (codeHasGroup && !codeBag) {
      return send(res, 401, { ok: false, error: "invalid-code" });
    }

    // M14：新对端记录写进命中身份的配对表、响应回命中身份 —— 码所属的组包带 identity 时以
    // 它为准（同一个身份签的码、同一个身份的组），包没带身份（如顶层组包）就回落命中项。
    const who = bagIdentity(codeBag, hit.identity);
    const inboundSecret = newSecret();
    const peerPort = Number.isFinite(body.port) ? body.port : null;
    peerStoreFor(who.instanceId).upsert({
      peerId,
      name: peerName,
      address: remoteAddress(req),
      port: peerPort,
      outboundSecret: secret, // 对方签给我用的 key 的对偶：我用它签给对方
      inboundSecret, // 我新生成、对方签给我用的 key
      pairedAt: new Date(now()).toISOString(),
    });
    const group = codeBag ? codeBag.workGroupStore.status() : workGroupStore.status();
    return send(res, 200, {
      ok: true,
      secret: inboundSecret,
      instanceId: who.instanceId,
      name: who.displayName ?? SERVER_NAME,
      version,
      workGroupId: group?.workGroupId ?? null,
      projectName: group?.projectName ?? null,
    });
  }

  function wgJoin(res, auth, body, g) {
    // M14：本机在这次加入里以「组包所属身份」说话（包没带 identity = 顶层身份）。
    const who = bagIdentity(g);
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
    const state = g.workGroupStore.raw();
    if (state && state.role === "leader") {
      if (state.workGroupId !== workGroupId) {
        return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
      }
      const member = g.workGroupStore.addMember({ peerId: auth.peerId, name: auth.record.name });
      return send(
        res,
        200,
        {
          ok: true,
          instanceId: who.instanceId,
          runId: who.runId,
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
    const joined = g.workGroupStore.joinAsMember({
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
        instanceId: who.instanceId,
        runId: who.runId,
        workGroupId: joined.workGroupId,
        status: "member",
        role: "member",
      },
      auth.secret,
    );
  }

  /** The leader's queue for one member: promoting pending → assigned IS the delivery. */
  function deliverable(peerId, g) {
    if (!g.taskStore) return [];
    g.taskStore.promotePending(peerId);
    return g.taskStore.queue(peerId);
  }

  function wgHeartbeat(res, auth, body, g) {
    if (typeof body.workGroupId !== "string") {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    const state = g.workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    // M10 闸 ①：心跳体可带 wakeModels（成员本机白名单，provider/model 字符串数组）——校验
    // 与清洗在 workGroupStore.touch 里做；字段缺席（旧客户端口径）时成员表保持现状。
    const member = g.workGroupStore.touch(auth.peerId, { runId: body.runId, wakeModels: body.wakeModels });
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
        tasks: deliverable(auth.peerId, g),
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
  function wgTasks(res, auth, body, g) {
    const state = g.workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    g.workGroupStore.touch(auth.peerId, { runId: body.runId });
    return send(
      res,
      200,
      { ok: true, workGroupId: state.workGroupId, tasks: deliverable(auth.peerId, g) },
      auth.secret,
    );
  }

  /** Member reports. The leader is authoritative and dedupes on (taskId, attemptSeq). */
  function wgReport(res, auth, body, g) {
    const state = g.workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    if (!g.taskStore) return send(res, 200, { ok: false, error: "no-task-ledger" }, auth.secret);
    const { taskId, attemptSeq, text } = body;
    if (typeof taskId !== "string" || typeof text !== "string" || [...text].length > TASK_REPORT_MAX_CHARS) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    const task = g.taskStore.get(taskId);
    if (!task || task.assigneePeerId !== auth.peerId) {
      return send(res, 200, { ok: false, error: "unknown-task" }, auth.secret);
    }
    let result;
    try {
      result = g.taskStore.recordReport(taskId, { attemptSeq, text });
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
  function wgTask(res, auth, body, g) {
    const state = g.workGroupStore.raw();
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
    if (!g.taskStore) return send(res, 200, { ok: false, error: "no-task-ledger" }, auth.secret);
    const merged = g.taskStore.merge([task]);
    const stored = g.taskStore.get(task.taskId);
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
  function wgResource(res, auth, body, g) {
    const state = g.workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    if (!g.resourceIndex) return send(res, 200, { ok: false, error: "no-resource-ledger" }, auth.secret);
    const resource = isObject(body.resource) ? body.resource : null;
    if (!resource) return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    let entry;
    try {
      entry = g.resourceIndex.upsert({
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
    g.workGroupStore.touch(auth.peerId, { runId: body.runId });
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
  function wgResourceRevoke(res, auth, body, g) {
    const state = g.workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    if (!state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    if (!g.resourceIndex) return send(res, 200, { ok: false, error: "no-resource-ledger" }, auth.secret);
    const resourceId = body.resourceId;
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    const revokedAt = typeof body.revokedAt === "string" ? body.revokedAt : "";
    if (Number.isNaN(Date.parse(revokedAt))) {
      return send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
    }
    const entry = g.resourceIndex.get(resourceId);
    if (!entry) return send(res, 200, { ok: false, error: "unknown-resource" }, auth.secret);
    if (entry.ownerPeerId !== auth.peerId) {
      return send(res, 200, { ok: false, error: "not-owner" }, auth.secret);
    }
    const marked = g.resourceIndex.markRevoked({ resourceId, revokedAt });
    g.workGroupStore.touch(auth.peerId, { runId: body.runId });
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
  function wgResourceRequest(req, res, auth, body, g) {
    const state = g.workGroupStore.raw();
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
    if (!g.resourceIndex) return send(res, 200, { ok: false, error: "no-resource-ledger" }, auth.secret);
    const entry = g.resourceIndex.get(resourceId);
    if (!entry) return send(res, 200, { ok: false, error: "unknown-resource" }, auth.secret);
    if (entry.revoked === true) {
      // 停发取用令牌（PLAN §3.1 资源撤销）：撤销过的 id 不再签 token，请求方拿到稳定的
      // resource-revoked（区别于 unknown-resource —— 「曾经有，被撤了」是诚实的信息）。
      return send(res, 200, { ok: false, error: "resource-revoked" }, auth.secret);
    }
    if (typeof state.resourceKey !== "string" || state.resourceKey === "") {
      return send(res, 200, { ok: false, error: "no-resource-key" }, auth.secret);
    }
    // M14：「资源是不是本机自己登记的」「查谁的配对表」都按组包所属身份算 —— 同一个对端
    // 在多个身份的配对表里各有各的地址/密钥，查错表会把请求发给不可达的旧记录。
    const who = bagIdentity(g);
    let endpoint;
    if (entry.ownerPeerId === who.instanceId) {
      // Leader-owned resource: no peer record exists for ourselves, so hand out our own port.
      endpoint = selfEndpoint(req);
    } else {
      const record = peerStoreFor(who.instanceId).get(entry.ownerPeerId);
      endpoint = record ? buildEndpoint(record) : null;
    }
    if (!endpoint) return send(res, 200, { ok: false, error: "owner-unreachable" }, auth.secret);
    const issued = issueResourceToken({ resourceKey: state.resourceKey, resourceId, requesterPeerId: auth.peerId, now });
    g.workGroupStore.touch(auth.peerId, { runId: body.runId });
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
    // M13：逐组找这个资源，用它所在组的 resourceKey 验签（令牌是各组 leader 各自签发的）。
    // 旧签名只有一个组，循环一遍就回到与原来逐字相同的判定顺序。
    const candidates = allBags();
    let firstFailure = null;
    for (const g of candidates.length > 0 ? candidates : [defaultBag]) {
      const state = g.workGroupStore.raw();
      const resourceKey = typeof state?.resourceKey === "string" ? state.resourceKey : "";
      const checked = verifyResourceToken({ resourceKey, token, resourceId, nowMs: now() });
      if (!checked.ok) {
        if (firstFailure === null) firstFailure = { status: 401, error: checked.error };
        continue;
      }
      if (!g.resourceStore) {
        if (firstFailure === null) firstFailure = { status: 404, error: "not-found" };
        continue;
      }
      const found = g.resourceStore.read(resourceId);
      if (!found) {
        if (firstFailure === null) firstFailure = { status: 404, error: "not-found" };
        continue;
      }
      if (!g.tokenUses.claim(token, checked.payload.exp)) return send(res, 409, { ok: false, error: "token-reused" });
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(found.bytes.length),
        "x-res-sha256": found.meta.sha256,
        "cache-control": "no-store",
      });
      res.end(found.bytes);
      return;
    }
    if (firstFailure) return send(res, firstFailure.status, { ok: false, error: firstFailure.error });
    return send(res, 404, { ok: false, error: "not-found" });
  }

  /**
   * M5: leader → member, "stage N is closed". The member appends it to its own stages.jsonl
   * (wg_status.workGroup.lastStage reads the last line). Append-only: a repeated announcement is
   * a new line, never an overwrite, so the member keeps the whole stage trail.
   */
  function wgStage(req, res, auth, body, g) {
    const state = g.workGroupStore.raw();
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
    if (!g.stageStore) return send(res, 200, { ok: false, error: "no-stage-store" }, auth.secret);
    const stored = g.stageStore.append({
      index: stage.index,
      name,
      workGroupId: state.workGroupId,
      summaryText,
    });
    g.workGroupStore.touchLeader();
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
  function wgLeave(res, auth, body, g) {
    const state = g.workGroupStore.raw();
    if (!state || state.role !== "leader") {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    const permanent = body?.reason === "left";
    const member = g.workGroupStore.leave(auth.peerId, { permanent });
    if (!member) return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    return send(
      res,
      200,
      { ok: true, status: memberStatus(member, now()), left: member.left === true, workGroupId: state.workGroupId },
      auth.secret,
    );
  }

  /**
   * M13：leave 的组包不在带 id 路由表里，单独一个找法 —— 请求体带 workGroupId 就只作用于
   * 那个组（找不到回 workgroup-mismatch）；不带则在「该 peer 是成员」的组里找（旧客户端只
   * 可能在一个组里，命中顺序即槽位稳定顺序），一个都没有 → 默认组包按现状口径回答。
   */
  function bagForLeave(res, auth, body) {
    const id = body?.workGroupId;
    if (typeof id === "string" && id !== "") {
      const bag = bagById(id, auth);
      if (!bag) {
        send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
        return null;
      }
      return bag;
    }
    for (const bag of allBags()) {
      const state = bag.workGroupStore.raw();
      if (state && state.role === "leader" && state.members[auth.peerId]) return bag;
    }
    return defaultBag;
  }

  /** M6 (member half): the leader ended the group. Archive wg.json, forget it, keep the one line. */
  function wgDisband(res, auth, body, g) {
    const state = g.workGroupStore.raw();
    if (!state || state.role !== "member") {
      return send(res, 200, { ok: false, error: "not-member" }, auth.secret);
    }
    if (state.leader?.peerId !== auth.peerId) {
      return send(res, 200, { ok: false, error: "not-leader" }, auth.secret);
    }
    if (state.workGroupId !== body.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    // R2：记录走该槽位的那份包装（写盘盖上槽位键）；旧签名的组包里就是顶层这份，逐字不变。
    const disbands = g.disbandStore ?? disbandStore;
    if (!disbands) return send(res, 200, { ok: false, error: "no-disband-store" }, auth.secret);
    const at = new Date(now()).toISOString();
    // 和 wg_leave 同样的本地动作：先留副本，再忘掉这个组；然后记一行"哪个组没了"。
    const archived = g.workGroupStore.archiveAndClear();
    disbands.record({ workGroupId: state.workGroupId, at });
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
  function wgHandover(res, auth, body, g) {
    const state = g.workGroupStore.raw();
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
    // M14：「自己」按组包所属身份算 —— 接管的是那个身份的槽位，成员表里挂的是它的 instanceId。
    const who = bagIdentity(g);
    const members = { ...body.members };
    delete members[who.instanceId];
    let adopted;
    try {
      adopted = g.workGroupStore.adoptLeadership({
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
    const tasks = g.taskStore ? g.taskStore.adopt(body.tasks) : { adopted: 0 };
    const resources = g.resourceIndex ? g.resourceIndex.adopt(body.resources) : { adopted: 0 };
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

  function wgState(res, auth, query, g) {
    const state = g.workGroupStore.raw();
    if (!state) return send(res, 200, { ok: false, error: "no-workgroup" }, auth.secret);
    if (state.role === "leader" && !state.members[auth.peerId]) {
      return send(res, 200, { ok: false, error: "not-a-member" }, auth.secret);
    }
    if (query.workGroupId && query.workGroupId !== state.workGroupId) {
      return send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
    }
    return send(res, 200, { ok: true, workGroup: g.workGroupStore.status() }, auth.secret);
  }

  /**
   * M13：/v1/wg/state 的组包。带 ?workGroupId= → 该组（找不到回 mismatch）；不带 → 恰好一个
   * 组时照旧用那个组，本机同时在多个组里 → 400 bad-request（必须点名要哪个组），没有组时
   * 默认组包按现状口径答 no-workgroup。旧签名全程只有 defaultBag，行为逐字不变。
   */
  function bagForState(res, auth, query) {
    const id = query?.workGroupId;
    if (typeof id === "string" && id !== "") {
      const bag = bagById(id, auth);
      if (!bag) {
        send(res, 200, { ok: false, error: "workgroup-mismatch" }, auth.secret);
        return null;
      }
      return bag;
    }
    const bags = allBags();
    if (bags.length === 1) return bags[0];
    if (bags.length > 1) {
      send(res, 400, { ok: false, error: "bad-request" }, auth.secret);
      return null;
    }
    return defaultBag;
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
      case "/v1/wg/join": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgJoin(res, auth, opened.body, g);
      }
      case "/v1/wg/heartbeat": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgHeartbeat(res, auth, opened.body, g);
      }
      case "/v1/wg/leave": {
        const g = bagForLeave(res, auth, opened.body);
        return g === null ? undefined : wgLeave(res, auth, opened.body, g);
      }
      case "/v1/wg/tasks": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgTasks(res, auth, opened.body, g);
      }
      case "/v1/wg/report": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgReport(res, auth, opened.body, g);
      }
      case "/v1/wg/task": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgTask(res, auth, opened.body, g);
      }
      case "/v1/wg/resource": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgResource(res, auth, opened.body, g);
      }
      case "/v1/wg/resource-request": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgResourceRequest(req, res, auth, opened.body, g);
      }
      case "/v1/wg/resource-revoke": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgResourceRevoke(res, auth, opened.body, g);
      }
      case "/v1/wg/stage": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgStage(req, res, auth, opened.body, g);
      }
      case "/v1/wg/disband": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgDisband(res, auth, opened.body, g);
      }
      case "/v1/wg/handover": {
        const g = bagForBody(res, auth, opened.body);
        return g === null ? undefined : wgHandover(res, auth, opened.body, g);
      }
      case "/v1/wg/state": {
        const g = bagForState(res, auth, Object.fromEntries(url.searchParams));
        return g === null ? undefined : wgState(res, auth, Object.fromEntries(url.searchParams), g);
      }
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
