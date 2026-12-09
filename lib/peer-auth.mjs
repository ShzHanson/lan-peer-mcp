// Per-peer request signing: five-line canonical string + HMAC-SHA256, 60s clock
// window, 120s nonce replay cache (PLAN §3.2 / DESIGN §4 的三条门控的落地)。
// 来源：lan-peers client/protocol.mjs（canonical / sign / verifyRequest）——线格式逐字节
// 相同（METHOD \n path \n ts \n nonce \n sha256hex(rawBody)），这里重写成纯函数 +
// 可注入 now 的 nonce 表，测试不需要真等时钟。

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const MAX_SKEW_MS = 60_000;
export const NONCE_TTL_MS = 120_000;
export const MIN_NONCE_LEN = 8;

export const HEADER_PEER_ID = "x-peer-id";
export const HEADER_PEER_TS = "x-peer-ts";
export const HEADER_PEER_NONCE = "x-peer-nonce";
export const HEADER_PEER_SIGN = "x-peer-sign";

export const SIGNING_HEADERS = Object.freeze([
  HEADER_PEER_ID,
  HEADER_PEER_TS,
  HEADER_PEER_NONCE,
  HEADER_PEER_SIGN,
]);

/** sha256 hex of the raw body; a missing body hashes as the empty string. */
export function sha256Hex(body) {
  return createHash("sha256").update(body ?? Buffer.alloc(0)).digest("hex");
}

/** Canonical string: METHOD \n path(+query) \n ts \n nonce \n sha256hex(rawBody). */
export function canonical(method, reqPath, ts, nonce, body) {
  return [
    String(method).toUpperCase(),
    String(reqPath),
    String(ts),
    String(nonce),
    sha256Hex(body),
  ].join("\n");
}

/** HMAC-SHA256(secret, canonical) as base64url; the key is the secret's UTF-8 bytes. */
export function sign(secret, canonicalString) {
  return createHmac("sha256", Buffer.from(String(secret ?? ""), "utf8"))
    .update(String(canonicalString), "utf8")
    .digest("base64url");
}

export function newSecret() {
  return randomBytes(32).toString("base64url");
}

export function newNonce() {
  return randomBytes(16).toString("hex");
}

/** Constant-time signature comparison; a missing or empty side never matches. */
export function sameSignature(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** True when the stamp sits inside the ±60s window. */
export function withinClockWindow(ts, nowMs) {
  const stamp = Number(ts);
  if (!Number.isFinite(stamp)) return false;
  return Math.abs(nowMs - stamp) <= MAX_SKEW_MS;
}

/** Replay cache: a nonce seen in the last NONCE_TTL_MS is a replay. */
export function createNonceStore({ now = Date.now } = {}) {
  const seen = new Map();
  return {
    has(nonce) {
      const at = seen.get(String(nonce));
      return at !== undefined && now() - at <= NONCE_TTL_MS;
    },
    mark(nonce) {
      const stamp = now();
      seen.set(String(nonce), stamp);
      for (const [key, at] of seen) if (stamp - at > NONCE_TTL_MS) seen.delete(key);
    },
    size() {
      return seen.size;
    },
  };
}

/** Build the four signing headers for one outbound request. */
export function authHeaders({
  secret,
  senderId,
  method = "POST",
  path: reqPath,
  body,
  now = Date.now,
  nonce = newNonce(),
}) {
  const ts = now();
  return {
    ts,
    nonce,
    headers: {
      [HEADER_PEER_ID]: String(senderId),
      [HEADER_PEER_TS]: String(ts),
      [HEADER_PEER_NONCE]: nonce,
      [HEADER_PEER_SIGN]: sign(secret, canonical(method, reqPath, ts, nonce, body)),
    },
  };
}
