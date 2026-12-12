// Outbound wire client: plaintext /v1/pair plus the four signed+enveloped work group
// calls. One request = one direction: the caller signs AND decrypts the response with
// the same directional secret (my outbound = the peer's inbound).

import http from "node:http";

import { decryptJson, encryptJson, ENC_HEADER, ENC_VERSION } from "./wire-crypto.mjs";
import { authHeaders } from "./peer-auth.mjs";
import { RESOURCE_MAX_BYTES } from "./resource-store.mjs";

export const DEFAULT_TIMEOUT_MS = 4_000;

export class WireError extends Error {
  constructor(message, { status = 0, code = null } = {}) {
    super(message);
    this.name = "WireError";
    this.status = status;
    this.code = code;
  }
}

function normalizeEndpoint(endpoint) {
  if (typeof endpoint !== "string" || endpoint.trim() === "") {
    throw new WireError("no endpoint for this peer; pair it or pass endpoint=http://host:port");
  }
  return endpoint.trim().replace(/\/+$/, "");
}

export function buildEndpoint({ endpoint, address, port } = {}) {
  if (typeof endpoint === "string" && endpoint.trim() !== "") return endpoint.trim().replace(/\/+$/, "");
  if (typeof address === "string" && address !== "" && Number.isFinite(port)) {
    // M6.1: IPv6 字面量必须加方括号，否则 `http://::1:7788` 连 new URL() 都过不了 ——
    // 而 Windows 上 localhost 常解析到 ::1，于是 leader 记下 ::1 之后所有推送会静默失效。
    // 回环统一折成 127.0.0.1：同机两端用 v4 最稳，也避免 http://[::1]:port 在某些栈上不走代理。
    let host = address;
    if (host === "::1" || host === "0:0:0:0:0:0:0:1") host = "127.0.0.1";
    else if (host.includes(":")) host = `[${host}]`;
    return `http://${host}:${port}`;
  }
  return null;
}

export function httpRequest({ method = "POST", url, headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new WireError("endpoint is not a valid URL"));
      return;
    }
    if (parsed.protocol !== "http:") {
      reject(new WireError(`unsupported endpoint protocol: ${parsed.protocol}`));
      return;
    }
    const payload = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
    const req = http.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 80,
        method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: { ...headers, "content-length": payload.length },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", (err) => reject(new WireError(err?.message ?? String(err))));
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new WireError(`request timed out after ${timeoutMs}ms`)));
    req.on("error", (err) => reject(err instanceof WireError ? err : new WireError(err?.message ?? String(err))));
    if (payload.length > 0) req.write(payload);
    req.end();
  });
}

function parseJsonOrNull(text) {
  if (typeof text !== "string" || text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Plaintext health probe (GET /v1/health, no auth). */
export async function fetchHealth(endpoint, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const res = await httpRequest({ method: "GET", url: `${normalizeEndpoint(endpoint)}/v1/health`, timeoutMs });
  return { status: res.status, body: parseJsonOrNull(res.text) };
}

/**
 * POST /v1/pair — the only unauthenticated write. The code authenticates the pairing;
 * `secret` is the key the responder will use to sign toward me, and the reply carries
 * the key I will use to sign toward the responder.
 */
export async function pairWithPeer({
  endpoint,
  code,
  peerId,
  peerName,
  secret,
  port = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const body = { code, peerId, peerName, secret };
  if (Number.isFinite(port)) body.port = port;
  const res = await httpRequest({
    method: "POST",
    url: `${normalizeEndpoint(endpoint)}/v1/pair`,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: Buffer.from(JSON.stringify(body), "utf8"),
    timeoutMs,
  });
  const parsed = parseJsonOrNull(res.text);
  if (res.status !== 200 || !parsed || parsed.ok !== true) {
    throw new WireError(`pairing refused (${parsed?.error ?? "no-error-field"})`, {
      status: res.status,
      code: parsed?.error ?? null,
    });
  }
  return parsed;
}

/** One signed (+ optionally enveloped) call. */
export async function signedCall({
  peer,
  senderId,
  method = "POST",
  path: reqPath,
  query = null,
  body,
  encrypt = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const secret = peer?.outboundSecret;
  if (typeof secret !== "string" || secret === "") {
    throw new WireError("peer record has no outbound secret; pair again");
  }
  if (typeof senderId !== "string" || senderId === "") {
    throw new WireError("signed calls need this machine's instanceId as the sender id");
  }
  const fullPath = query ? `${reqPath}?${new URLSearchParams(query).toString()}` : reqPath;
  const headers = {};
  let payload;
  if (encrypt) {
    headers[ENC_HEADER] = ENC_VERSION;
    payload = Buffer.from(encryptJson(secret, body ?? {}), "utf8");
  } else {
    payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
  }
  const auth = authHeaders({ secret, senderId, method, path: fullPath, body: payload });
  const res = await httpRequest({
    method,
    url: `${normalizeEndpoint(peer.endpoint)}${fullPath}`,
    headers: { ...headers, ...auth.headers, "content-type": "application/json; charset=utf-8" },
    body: payload,
    timeoutMs,
  });
  const enc = res.headers[ENC_HEADER];
  let parsed;
  if (enc === ENC_VERSION) {
    try {
      parsed = decryptJson(secret, res.text);
    } catch {
      throw new WireError(`response envelope is undecryptable (status ${res.status})`, { status: res.status });
    }
  } else {
    parsed = parseJsonOrNull(res.text);
  }
  return { status: res.status, headers: res.headers, body: parsed };
}

export async function sendWgJoin(peer, body, { senderId, timeoutMs } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/join", body, timeoutMs });
  return { ...res, reply: res.body };
}

export async function sendWgHeartbeat(peer, body, { senderId, timeoutMs } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/heartbeat", body, timeoutMs });
  return { ...res, reply: res.body };
}

export async function sendWgLeave(peer, body, { senderId, timeoutMs = 800 } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/leave", body, timeoutMs });
  return { ...res, reply: res.body };
}

/** Member → leader: "what do I owe you?" Also the moment pending work is promoted to assigned. */
export async function fetchWgTasks(peer, body, { senderId, timeoutMs } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/tasks", body, timeoutMs });
  return { ...res, reply: res.body };
}

/** Member → leader: one report, idempotent on (taskId, attemptSeq). */
export async function sendWgReport(peer, body, { senderId, timeoutMs } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/report", body, timeoutMs });
  return { ...res, reply: res.body };
}

/** Leader → member: push one task record (spawn / interrupt / correct) into the member's mirror. */
export async function pushWgTask(peer, body, { senderId, timeoutMs } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/task", body, timeoutMs });
  return { ...res, reply: res.body };
}

// --- M4 resource plane (PLAN A1/A3) ---

export const RESOURCE_DOWNLOAD_TIMEOUT_MS = 30_000;

/**
 * Bare GET /v1/res/<id> carrying the leader's short token. Deliberately unauthenticated as a
 * peer call: the requester and the provider never pair (PLAN A3), so the token IS the credential.
 * Resolves with raw bytes; the caller verifies sha256 before it trusts them.
 */
export function fetchResourceBytes({ endpoint, resourceId, token, timeoutMs = RESOURCE_DOWNLOAD_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof token !== "string" || token === "") {
      reject(new WireError("a resource fetch needs a token; ask the leader with wg_request_resource"));
      return;
    }
    let parsed;
    try {
      parsed = new URL(`${normalizeEndpoint(endpoint)}/v1/res/${encodeURIComponent(String(resourceId ?? ""))}`);
    } catch {
      reject(new WireError("endpoint is not a valid URL"));
      return;
    }
    if (parsed.protocol !== "http:") {
      reject(new WireError(`unsupported endpoint protocol: ${parsed.protocol}`));
      return;
    }
    const req = http.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 80,
        method: "GET",
        path: `${parsed.pathname}${parsed.search}`,
        headers: { authorization: `Bearer ${token}`, "cache-control": "no-store" },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          // A resource is capped at 20 MiB by the provider; anything bigger than the cap is not
          // ours to buffer, so keep the head and let the caller see it as corrupt.
          if (size <= RESOURCE_MAX_BYTES) chunks.push(chunk);
        });
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers ?? {},
            body,
            truncated: size > RESOURCE_MAX_BYTES,
            error: parseJsonOrNull(body.toString("utf8"))?.error ?? null,
          });
        });
        res.on("error", (err) => reject(new WireError(err?.message ?? String(err))));
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new WireError(`request timed out after ${timeoutMs}ms`)));
    req.on("error", (err) => reject(err instanceof WireError ? err : new WireError(err?.message ?? String(err))));
    req.end();
  });
}

/** Member → leader: "somebody may fetch this resource of mine" (metadata only, never bytes). */
export async function announceWgResource(peer, body, { senderId, timeoutMs } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/resource", body, timeoutMs });
  return { ...res, reply: res.body };
}

/** Member → leader: "may I fetch this resource?" — the reply carries endpoint + token + exp. */
export async function requestWgResource(peer, body, { senderId, timeoutMs } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/resource-request", body, timeoutMs });
  return { ...res, reply: res.body };
}

/**
 * Member → leader: "I took that resource of mine back" (PLAN §3.1 资源撤销). Same wire as the
 * announce: signed peer call, metadata only — resourceId and the owner's own revokedAt, never
 * bytes. Idempotent by construction on the leader: a resend after a lost ack is harmless.
 */
export async function revokeWgResource(peer, body, { senderId, timeoutMs } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/resource-revoke", body, timeoutMs });
  return { ...res, reply: res.body };
}

// --- M5 stage plane ---

/** Leader → member: "stage N closed"; the member records it in stages.jsonl and shows lastStage. */
export async function pushWgStage(peer, body, { senderId, timeoutMs } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/stage", body, timeoutMs });
  return { ...res, reply: res.body };
}

// --- M6 organisation ops ---

/** Leader → member: "this group is dissolved" (signed + enveloped, like every write route). */
export async function pushWgDisband(peer, body, { senderId, timeoutMs } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/disband", body, timeoutMs });
  return { ...res, reply: res.body };
}

/**
 * Leader → member: hand the authoritative state over (full tasks + full resource catalog + the
 * resourceKey the tokens are signed with). The receiver answers accepted:true or refuses; a slow
 * desk on a busy LAN gets more than the default 4s because this is the whole ledger on the wire.
 */
export async function pushWgHandover(peer, body, { senderId, timeoutMs = 15_000 } = {}) {
  const res = await signedCall({ peer, senderId, path: "/v1/wg/handover", body, timeoutMs });
  return { ...res, reply: res.body };
}

export async function fetchWgState(peer, { senderId, workGroupId, timeoutMs } = {}) {
  const res = await signedCall({
    peer,
    senderId,
    method: "GET",
    path: "/v1/wg/state",
    query: { workGroupId: String(workGroupId ?? "") },
    body: undefined,
    timeoutMs,
  });
  return { ...res, reply: res.body };
}
