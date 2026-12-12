// Pairing state under <stateDir>: one peers.json (0600), one record per paired peer, and (M5.2)
// one burned-tokens.json (0600) with the sha256 of every pairing code this machine already
// redeemed. Secrets never cross the MCP protocol — wg_status reports names only, and the burned
// file keeps hashes only, never the code itself.
// M5.2: the 6-digit code's "used" flag stays process-local, but the BURN is durable: after a
// leader restart the file still refuses a replay of a code burned before the restart. The file
// is group-independent state (it guards against replay, not group membership), so disband/leave
// never touches it. Expired entries are swept lazily on every read and write.

import { randomInt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ensureDir0700, writeJson0600 } from "./identity.mjs";
import { tokenFingerprint } from "./resource-token.mjs";

export const PEERS_FILE_NAME = "peers.json";
export const BURNED_TOKENS_FILE_NAME = "burned-tokens.json";
export const PAIR_CODE_TTL_MS = 10 * 60_000;
export const PAIR_CODE_PATTERN = /^[0-9]{6}$/;
export const PAIR_CODE_MAX_FAILURES = 10;
export const PAIR_CODE_FAILURE_WINDOW_MS = 60_000;
// issue() 最多换这么多次，避开"重生即已烧"的码（1M 空间里连撞 N 次的概率忽略不计，纯兜底）。
export const PAIR_CODE_MINT_MAX_ATTEMPTS = 8;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function iso(ms) {
  return new Date(ms).toISOString();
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
 * One-shot 6-digit pairing codes. A code is minted by the machine that will verify it
 * (wg_create), handed over out of band, and burned on first successful redeem. Repeated wrong
 * codes trip a 429 on the wire.
 *
 * M5.2: the burn is durable. Every redeem that succeeds writes {tokenHash, burnedAt, expiresAt}
 * into <stateDir>/burned-tokens.json (0600, tmp+rename atomic write, hashes only — never the
 * code), at the SAME judgment point that sets the in-memory "used" flag. A redeem consults that
 * file too, so a code burned before a leader restart cannot be redeemed again within its TTL
 * even though the process forgot it. Expired entries are swept lazily on every read and write;
 * a file whose entries are all gone is rewritten with an empty tokens array. The file is
 * replay protection, not group state: disband/leave never touches it.
 */
export function createPairCodeStore({
  now = Date.now,
  ttlMs = PAIR_CODE_TTL_MS,
  stateDir,
  mint = () => String(randomInt(0, 1_000_000)).padStart(6, "0"),
} = {}) {
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("pair code store needs a stateDir (the burned codes persist there)");
  }
  const burnedFile = path.join(stateDir, BURNED_TOKENS_FILE_NAME);
  let current = null;
  const failures = [];

  function pruneFailures() {
    const stamp = now();
    while (failures.length > 0 && stamp - failures[0] > PAIR_CODE_FAILURE_WINDOW_MS) failures.shift();
  }

  /** Disk half of the burned set: read + lazy sweep. Expired/corrupt entries silently drop out. */
  function readBurned() {
    let raw;
    try {
      raw = fs.readFileSync(burnedFile, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return { tokens: [], changed: false };
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      try {
        fs.renameSync(burnedFile, `${burnedFile}.corrupt-${Date.now()}`);
      } catch {
        /* 隔离失败也不阻塞：烧录集合按空重建 */
      }
      return { tokens: [], changed: true };
    }
    const list = Array.isArray(parsed?.tokens) ? parsed.tokens : [];
    const stamp = now();
    const tokens = [];
    let changed = !Array.isArray(parsed?.tokens);
    for (const value of list) {
      if (!isObject(value) || typeof value.tokenHash !== "string" || value.tokenHash === "") {
        changed = true;
        continue;
      }
      const exp = typeof value.expiresAt === "number" ? value.expiresAt : Date.parse(value.expiresAt);
      if (!Number.isFinite(exp) || !(exp > stamp)) {
        changed = true; // 惰性清理：过期条目读写时顺手删除
        continue;
      }
      tokens.push({
        tokenHash: value.tokenHash,
        burnedAt: typeof value.burnedAt === "string" ? value.burnedAt : null,
        expiresAt: value.expiresAt,
      });
    }
    return { tokens, changed };
  }

  function writeBurned(tokens) {
    writeJson0600(burnedFile, { version: 1, tokens });
  }

  /** true when this exact code's burn is still on record (its TTL has not passed). */
  function burnedOnDisk(code) {
    const { tokens, changed } = readBurned();
    if (changed) writeBurned(tokens);
    const hash = tokenFingerprint(code);
    return tokens.some((entry) => entry.tokenHash === hash);
  }

  /** The burn itself: hash only, at the same judgment point that flips the in-memory flag. */
  function recordBurn(code, expiresAtMs) {
    const { tokens } = readBurned();
    const hash = tokenFingerprint(code);
    if (!tokens.some((entry) => entry.tokenHash === hash)) {
      tokens.push({ tokenHash: hash, burnedAt: iso(now()), expiresAt: iso(expiresAtMs) });
    }
    writeBurned(tokens);
  }

  function issue({ ttl = ttlMs, workGroupId = null } = {}) {
    // M13（PLAN §6.7 设计 5）：一个实例同时只有一个活码（沿用现状），但码带上「签发它的组」，
    // redeem 时原样交回 —— /v1/pair 响应据此回码所属的组，而不是唯一的那个组。组 id 只在
    // 内存里（现状码本来就只在内存）；落盘的仍然只有烧录哈希。
    const groupId = typeof workGroupId === "string" && workGroupId !== "" ? workGroupId : null;
    // M5.2: a code whose burn is already on record would be born burned — re-mint until clean.
    for (let attempt = 0; attempt < PAIR_CODE_MINT_MAX_ATTEMPTS; attempt += 1) {
      const code = mint();
      current = { code, issuedAt: now(), expiresAt: now() + ttl, used: false, workGroupId: groupId };
      if (!burnedOnDisk(code)) break;
    }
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

  /** { ok: true } only once per code, inside its TTL — and only if the disk has no burn for it. */
  function redeem(code) {
    if (typeof code !== "string" || !PAIR_CODE_PATTERN.test(code)) return { ok: false, reason: "mismatch" };
    // 先查内存（口径与 M5.1 一致）；内存放行与否，盘上的烧录记录都握有否决权（M5.2 防重放）。
    if (!current) {
      // 重启后 current 归零：盘上的烧录记录是这进程仅存的记忆。
      return burnedOnDisk(code) ? { ok: false, reason: "used" } : { ok: false, reason: "no-code" };
    }
    if (current.used) return { ok: false, reason: "used" };
    if (now() > current.expiresAt) return { ok: false, reason: "expired" };
    if (code !== current.code) {
      // 不是手里的活码：撞上盘里某条未过期的烧录记录（重启后重发同码）也算重放。
      return burnedOnDisk(code) ? { ok: false, reason: "used" } : { ok: false, reason: "mismatch" };
    }
    if (burnedOnDisk(code)) return { ok: false, reason: "used" };
    // 首兑烧录：持久化与判定钩在同一个点，面板/工具层没有第二份判定。
    recordBurn(code, current.expiresAt);
    current.used = true;
    // M13：成功时交回码所属的组（issue 没带组就回 null，调用方按旧口径回落）。
    return { ok: true, workGroupId: current.workGroupId ?? null };
  }

  return { issue, peek, redeem, rateLimited, recordFailure, get ttlMs() { return ttlMs; } };
}
