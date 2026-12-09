// M4 short-lived resource tokens (PLAN A1/A3): the leader signs, the provider verifies, the
// requester only carries it. The two members never pair and the provider never learns who is
// asking — the leader's HMAC over { v, resourceId, requesterPeerId, exp } IS the trust path.
// TTL 5 minutes, one-shot (the provider remembers the fingerprints it already served).
//
// Wire format (one flat string, no JSON container):
//   base64url(payload) "." base64url(HMAC-SHA256(resourceKey, base64url(payload)))
// The key travels in the /v1/wg/join grant (the v1 envelope already protects it), so a member
// can verify what the leader signed without any further setup.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const RESOURCE_TOKEN_TTL_MS = 5 * 60 * 1000;
export const RESOURCE_TOKEN_VERSION = 1;
// Two non-empty base64url halves joined by exactly one dot.
export const RESOURCE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{16,128}$/;

export function createResourceKey() {
  return randomBytes(32).toString("base64url");
}

function mac(key, message) {
  return createHmac("sha256", Buffer.from(String(key ?? ""), "utf8"))
    .update(String(message), "utf8")
    .digest("base64url");
}

function sameMac(left, right) {
  const a = Buffer.from(String(left ?? ""), "utf8");
  const b = Buffer.from(String(right ?? ""), "utf8");
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function bad(error = "bad-token") {
  return { ok: false, error };
}

/** Sign one token. Every field is required: a token never stands for "any resource". */
export function signResourceToken({ resourceKey, resourceId, requesterPeerId, exp }) {
  if (typeof resourceKey !== "string" || resourceKey === "") throw new TypeError("signing needs a resource key");
  if (typeof resourceId !== "string" || resourceId === "") throw new TypeError("a token needs a resourceId");
  if (typeof requesterPeerId !== "string" || requesterPeerId === "") {
    throw new TypeError("a token needs a requesterPeerId");
  }
  if (!Number.isFinite(exp)) throw new TypeError("a token needs a numeric exp");
  const payload = { v: RESOURCE_TOKEN_VERSION, resourceId, requesterPeerId, exp: Math.trunc(exp) };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${payloadB64}.${mac(resourceKey, payloadB64)}`;
}

/** Leader side: mint one token and the exp that goes with it. */
export function issueResourceToken({
  resourceKey,
  resourceId,
  requesterPeerId,
  now = Date.now,
  ttlMs = RESOURCE_TOKEN_TTL_MS,
}) {
  const exp = Math.trunc(now()) + ttlMs;
  return { token: signResourceToken({ resourceKey, resourceId, requesterPeerId, exp }), exp, ttlMs };
}

/**
 * Provider side check, in this order: signature → shape → v → exp → resourceId.
 * A token for resource B presented for resource A is bad-token, not token-expired, so a caller
 * never learns whether some other resource exists.
 */
export function verifyResourceToken({ resourceKey, token, resourceId, nowMs = Date.now() }) {
  if (typeof resourceKey !== "string" || resourceKey === "") return bad();
  if (typeof token !== "string" || !RESOURCE_TOKEN_PATTERN.test(token)) return bad();
  const [payloadB64, signature] = token.split(".");
  if (!sameMac(mac(resourceKey, payloadB64), signature)) return bad();
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return bad();
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return bad();
  if (payload.v !== RESOURCE_TOKEN_VERSION) return bad();
  if (!Number.isFinite(payload.exp)) return bad();
  if (!(payload.exp > nowMs)) return { ok: false, error: "token-expired", payload };
  if (typeof payload.resourceId !== "string" || payload.resourceId !== resourceId) return bad();
  if (typeof payload.requesterPeerId !== "string" || payload.requesterPeerId === "") return bad();
  return { ok: true, payload };
}

/** Never keep the token itself in memory: the fingerprint is enough to spot a replay. */
export function tokenFingerprint(token) {
  return createHash("sha256").update(String(token ?? ""), "utf8").digest("hex");
}

/**
 * One-shot bookkeeping for the provider: a token may be spent once. Entries are dropped past
 * their own exp, so the set stays bounded instead of growing for the life of the process.
 */
export function createTokenUseStore({ now = Date.now } = {}) {
  const used = new Map();

  function sweep(stamp) {
    for (const [key, exp] of used) if (!(exp > stamp)) used.delete(key);
    return used.size;
  }

  return {
    /** true = first use (now marked), false = this token was already spent. */
    claim(token, exp) {
      const stamp = now();
      sweep(stamp);
      const key = tokenFingerprint(token);
      if (used.has(key)) return false;
      used.set(key, Number.isFinite(exp) ? exp : stamp + RESOURCE_TOKEN_TTL_MS);
      return true;
    },
    has(token) {
      const key = tokenFingerprint(token);
      const exp = used.get(key);
      return exp !== undefined && exp > now();
    },
    size() {
      sweep(now());
      return used.size;
    },
  };
}
