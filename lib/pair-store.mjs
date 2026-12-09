// Pairing state under <stateDir>: one peers.json (0600), one record per paired peer.
// Secrets never cross the MCP protocol — wg_status reports names only.
// The 6-digit pairing code is process-local on purpose (进程内一次性，PLAN §7.6).

import { randomInt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ensureDir0700, writeJson0600 } from "./identity.mjs";

export const PEERS_FILE_NAME = "peers.json";
export const PAIR_CODE_TTL_MS = 10 * 60_000;
export const PAIR_CODE_PATTERN = /^[0-9]{6}$/;
export const PAIR_CODE_MAX_FAILURES = 10;
export const PAIR_CODE_FAILURE_WINDOW_MS = 60_000;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isValidPeerId(value) {
  return typeof value === "string" && /^[0-9a-zA-Z._:-]{8,128}$/.test(value);
}

function normalizeRecord(value) {
  if (!isObject(value)) return null;
  if (!isValidPeerId(value.peerId)) return null;
  return {
    peerId: value.peerId,
    name: typeof value.name === "string" && value.name !== "" ? value.name : value.peerId,
    endpoint: typeof value.endpoint === "string" && value.endpoint !== "" ? value.endpoint : null,
    address: typeof value.address === "string" && value.address !== "" ? value.address : null,
    port: Number.isFinite(value.port) ? value.port : null,
    // inboundSecret = 对方签给我用的 key（我来验签）；outboundSecret = 我签给对方用的 key。
    inboundSecret: typeof value.inboundSecret === "string" ? value.inboundSecret : null,
    outboundSecret: typeof value.outboundSecret === "string" ? value.outboundSecret : null,
    pairedAt: typeof value.pairedAt === "string" && value.pairedAt !== "" ? value.pairedAt : null,
  };
}

export function createPeerStore({ stateDir, now = Date.now } = {}) {
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("peer store needs a stateDir");
  }
  const file = path.join(stateDir, PEERS_FILE_NAME);

  function readAll() {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return {};
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch {
        /* 隔离失败也不阻塞：反正要重建 */
      }
      return {};
    }
    const peers = isObject(parsed?.peers) ? parsed.peers : {};
    const out = {};
    for (const [peerId, value] of Object.entries(peers)) {
      const record = normalizeRecord({ ...value, peerId });
      if (record) out[peerId] = record;
    }
    return out;
  }

  function writeAll(peers) {
    writeJson0600(file, { version: 1, peers });
  }

  function list() {
    return Object.values(readAll()).sort((a, b) => String(a.pairedAt).localeCompare(String(b.pairedAt)));
  }

  function get(peerId) {
    if (typeof peerId !== "string") return null;
    return readAll()[peerId] ?? null;
  }

  function upsert(record) {
    if (!isObject(record) || !isValidPeerId(record.peerId)) {
      throw new TypeError("peer record needs a valid peerId");
    }
    const peers = readAll();
    const previous = peers[record.peerId] ?? {};
    const merged = normalizeRecord({
      ...previous,
      ...record,
      peerId: record.peerId,
      pairedAt: record.pairedAt ?? previous.pairedAt ?? new Date(now()).toISOString(),
    });
    peers[record.peerId] = merged;
    writeAll(peers);
    return merged;
  }

  return { file, list, get, upsert };
}

/**
 * One-shot 6-digit pairing codes, in process memory only. A code is minted by the
 * machine that will verify it (wg_create), handed over out of band, and burned on
 * first successful redeem. Repeated wrong codes trip a 429 on the wire.
 */
export function createPairCodeStore({ now = Date.now, ttlMs = PAIR_CODE_TTL_MS } = {}) {
  let current = null;
  const failures = [];

  function pruneFailures() {
    const stamp = now();
    while (failures.length > 0 && stamp - failures[0] > PAIR_CODE_FAILURE_WINDOW_MS) failures.shift();
  }

  function issue({ ttl = ttlMs } = {}) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    current = { code, issuedAt: now(), expiresAt: now() + ttl, used: false };
    return { code: current.code, expiresAt: new Date(current.expiresAt).toISOString() };
  }

  function peek() {
    if (!current) return null;
    return {
      expiresAt: new Date(current.expiresAt).toISOString(),
      used: current.used,
      live: !current.used && now() <= current.expiresAt,
    };
  }

  function rateLimited() {
    pruneFailures();
    return failures.length >= PAIR_CODE_MAX_FAILURES;
  }

  function recordFailure() {
    failures.push(now());
    pruneFailures();
    return failures.length;
  }

  /** { ok: true } only once per code, inside its TTL. */
  function redeem(code) {
    if (typeof code !== "string" || !PAIR_CODE_PATTERN.test(code)) return { ok: false, reason: "mismatch" };
    if (!current) return { ok: false, reason: "no-code" };
    if (current.used) return { ok: false, reason: "used" };
    if (now() > current.expiresAt) return { ok: false, reason: "expired" };
    if (code !== current.code) return { ok: false, reason: "mismatch" };
    current.used = true;
    return { ok: true };
  }

  return { issue, peek, redeem, rateLimited, recordFailure, get ttlMs() { return ttlMs; } };
}
