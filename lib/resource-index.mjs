// Leader side of M4 (PLAN A1/A3 + §3.1): the ledger of "who owns which resource", used to
// answer wg_catalog and to decide whether a token may be signed at all. It holds metadata only
// — never bytes, never a path, never a token. Paths are not even representable here.

import fs from "node:fs";
import path from "node:path";

import { ensureDir0700, writeJson0600 } from "./identity.mjs";
import {
  RESOURCE_ID_PATTERN,
  RESOURCE_SHA256_PATTERN,
  ResourceStoreError,
  assertSafeFilename,
} from "./resource-store.mjs";

export const RESOURCES_INDEX_FILE_NAME = "resources-index.json";

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function stampOf(value) {
  if (typeof value !== "string" || value === "") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function normalize(resourceId, value) {
  if (!isObject(value)) return null;
  if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) return null;
  if (typeof value.ownerPeerId !== "string" || value.ownerPeerId === "") return null;
  let filename;
  try {
    filename = assertSafeFilename(value.filename);
  } catch {
    return null;
  }
  if (!Number.isInteger(value.bytes) || value.bytes < 0) return null;
  if (typeof value.sha256 !== "string" || !RESOURCE_SHA256_PATTERN.test(value.sha256)) return null;
  const expiresAt = stampOf(value.expiresAt);
  if (expiresAt === null) return null;
  const reportedAt = stampOf(value.reportedAt);
  const entry = {
    resourceId,
    ownerPeerId: value.ownerPeerId,
    filename,
    bytes: value.bytes,
    sha256: value.sha256,
    expiresAt: iso(expiresAt),
    reportedAt: iso(reportedAt ?? expiresAt),
  };
  // 撤销标记随条目走（wg_catalog 可见、disband 快照与 handover 带走）；有标记无时间戳按损坏行丢弃。
  if (value.revoked === true) {
    const revokedAt = stampOf(value.revokedAt);
    if (revokedAt === null) return null;
    entry.revoked = true;
    entry.revokedAt = iso(revokedAt);
  }
  return entry;
}

export function createResourceIndex({ stateDir, now = Date.now } = {}) {
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("resource index needs a stateDir");
  }
  const file = path.join(stateDir, RESOURCES_INDEX_FILE_NAME);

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
        /* quarantine is best effort: we rebuild anyway */
      }
      return {};
    }
    const source = isObject(parsed?.resources) ? parsed.resources : {};
    const out = {};
    for (const [resourceId, value] of Object.entries(source)) {
      const entry = normalize(resourceId, value);
      if (entry) out[resourceId] = entry;
    }
    return out;
  }

  function writeAll(resources) {
    ensureDir0700(stateDir);
    writeJson0600(file, { version: 1, resources });
    return resources;
  }

  function sweep() {
    const all = readAll();
    const stamp = now();
    let removed = 0;
    for (const [resourceId, entry] of Object.entries(all)) {
      const expiresAt = stampOf(entry.expiresAt);
      if (expiresAt !== null && expiresAt <= stamp) {
        delete all[resourceId];
        removed += 1;
      }
    }
    if (removed > 0) writeAll(all);
    return removed;
  }

  /** ownerPeerId comes from the authenticated peer, never from a body the caller controls. */
  function upsert({ ownerPeerId, resourceId, filename, bytes, sha256, expiresAt } = {}) {
    assertSafeFilename(filename);
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) {
      throw new ResourceStoreError("bad-resource", "a resource needs a resourceId");
    }
    if (typeof ownerPeerId !== "string" || ownerPeerId === "") {
      throw new ResourceStoreError("bad-resource", "a resource needs an ownerPeerId");
    }
    if (!Number.isInteger(bytes) || bytes < 0) {
      throw new ResourceStoreError("bad-resource", "a resource needs a byte count");
    }
    if (typeof sha256 !== "string" || !RESOURCE_SHA256_PATTERN.test(sha256)) {
      throw new ResourceStoreError("bad-resource", "a resource needs its sha256");
    }
    const expires = stampOf(expiresAt);
    if (expires === null) throw new ResourceStoreError("bad-resource", "a resource needs an expiry");
    sweep();
    const all = readAll();
    all[resourceId] = {
      resourceId,
      ownerPeerId,
      filename,
      bytes,
      sha256,
      expiresAt: iso(expires),
      reportedAt: iso(now()),
    };
    writeAll(all);
    return all[resourceId];
  }

  function get(resourceId) {
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) return null;
    const entry = readAll()[resourceId];
    if (!entry) return null;
    const expiresAt = stampOf(entry.expiresAt);
    if (expiresAt === null || expiresAt <= now()) {
      remove(resourceId);
      return null;
    }
    return entry;
  }

  function list() {
    sweep();
    return Object.values(readAll())
      .sort((a, b) => String(a.expiresAt).localeCompare(String(b.expiresAt)))
      .map((entry) => ({
        resourceId: entry.resourceId,
        ownerPeerId: entry.ownerPeerId,
        filename: entry.filename,
        bytes: entry.bytes,
        sha256: entry.sha256,
        expiresAt: entry.expiresAt,
        // 只有撤销过的条目带这两个字段：未撤销条目保持原有六字段形状（wg_catalog 的消费方按
        // 字段缺席判断「还能取」）。
        ...(entry.revoked === true ? { revoked: true, revokedAt: entry.revokedAt } : {}),
      }));
  }

  /**
   * 撤销（PLAN §3.1 资源撤销，leader 侧）：owner 告知后停发这个 id 的取用令牌。行保留到原
   * 过期时点照常惰性清理 —— wg_catalog 里它仍列出（带 revoked:true，透明可审计）。幂等：
   * 重复告知保留第一个 revokedAt 并以 duplicate:true 如实回答，补发的通知无害。
   */
  function markRevoked({ resourceId, revokedAt } = {}) {
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) {
      throw new ResourceStoreError("bad-resource", "a revocation needs a resourceId");
    }
    const stamp = stampOf(revokedAt);
    if (stamp === null) throw new ResourceStoreError("bad-resource", "a revocation needs a revokedAt");
    sweep();
    const all = readAll();
    const entry = all[resourceId];
    if (!entry) return null;
    if (entry.revoked === true) {
      return { ...entry, duplicate: true };
    }
    const stamped = { ...entry, revoked: true, revokedAt: iso(stamp), reportedAt: iso(now()) };
    all[resourceId] = stamped;
    writeAll(all);
    return { ...stamped, duplicate: false };
  }

  /**
   * M6 (wg_transfer_leader): the catalog changes hands with the group. The entries keep their
   * ownerPeerId (the member that really holds the bytes) — the new leader only becomes the one
   * that signs tokens for them, which is why the handover also carries the resourceKey.
   */
  function adopt(entries) {
    const next = {};
    const list = Array.isArray(entries) ? entries : [];
    for (const value of list) {
      const entry = isObject(value) ? normalize(value.resourceId, value) : null;
      if (entry) next[entry.resourceId] = entry;
    }
    writeAll(next);
    return { adopted: Object.keys(next).length };
  }

  /** M6 (wg_disband): the packaged snapshot holds the catalog; the leader drops its copy. */
  function clear() {
    writeAll({});
    return true;
  }

  function remove(resourceId) {
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) return false;
    const all = readAll();
    if (!all[resourceId]) return false;
    delete all[resourceId];
    writeAll(all);
    return true;
  }

  return { file, upsert, get, list, markRevoked, adopt, clear, remove, sweep, count: () => Object.keys(readAll()).length };
}
