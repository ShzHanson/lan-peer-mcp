// Provider side of M4: the files one machine is willing to hand out (PLAN A1/A3). Bytes live
// under <stateDir>/resources/<resourceId> (0600), metadata under <stateDir>/resources.json.
// Nothing here ever returns an absolute path — the tool face gets { resourceId, filename,
// bytes, sha256, ... } and the path stays inside this process.
//
// Limits (PLAN §6 M4 row): one file <= 20 MiB, at most 20 live resources per machine, TTL 24h.
// Expiry and removal delete the blob too, so a stale entry never keeps a copy of the bytes.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ensureDir0700, writeJson0600 } from "./identity.mjs";

export const RESOURCES_DIR_NAME = "resources";
export const RESOURCES_FILE_NAME = "resources.json";
export const DOWNLOADS_DIR_NAME = "downloads";
export const RESOURCE_MAX_BYTES = 20 * 1024 * 1024;
export const RESOURCE_MAX_PER_PEER = 20;
export const RESOURCE_TTL_MS = 24 * 60 * 60 * 1000;
export const RESOURCE_ID_PATTERN = /^[0-9a-zA-Z_-]{8,64}$/;
export const RESOURCE_SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const RESOURCE_FILENAME_MAX_CHARS = 120;

export class ResourceStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ResourceStoreError";
    this.code = code;
  }
}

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

/**
 * A resource filename is a bare basename or nothing: no separators, no "..", no control chars.
 * Checked on registration AND on read, so a hand-edited resources.json cannot smuggle a path in.
 */
export function assertSafeFilename(name) {
  if (typeof name !== "string" || name === "") {
    throw new ResourceStoreError("bad-filename", "a resource needs a file name");
  }
  if (name === "." || name === ".." || name.includes("..")) {
    throw new ResourceStoreError("bad-filename", "a resource filename must not contain '..'");
  }
  if (name.includes("/") || name.includes("\\")) {
    throw new ResourceStoreError("bad-filename", "a resource filename must be a bare basename, not a path");
  }
  if ([...name].length > RESOURCE_FILENAME_MAX_CHARS) {
    throw new ResourceStoreError("bad-filename", `a resource filename is limited to ${RESOURCE_FILENAME_MAX_CHARS} characters`);
  }
  if (/[\u0000-\u001f]/.test(name)) {
    throw new ResourceStoreError("bad-filename", "a resource filename must not contain control characters");
  }
  return name;
}

/** The only name a path may contribute: its basename, validated. */
export function safeFilenameForPath(sourcePath) {
  if (typeof sourcePath !== "string" || sourcePath.trim() === "") {
    throw new ResourceStoreError("bad-path", "wg_register_resource needs a 'path' to a local file");
  }
  return assertSafeFilename(path.basename(sourcePath.trim()));
}

function normalizeMeta(resourceId, value) {
  if (!isObject(value)) return null;
  if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) return null;
  let filename;
  try {
    filename = assertSafeFilename(value.filename);
  } catch {
    return null;
  }
  if (!Number.isInteger(value.bytes) || value.bytes < 0) return null;
  if (typeof value.sha256 !== "string" || !RESOURCE_SHA256_PATTERN.test(value.sha256)) return null;
  const registeredAt = stampOf(value.registeredAt);
  const expiresAt = stampOf(value.expiresAt);
  if (registeredAt === null || expiresAt === null) return null;
  const meta = {
    resourceId,
    filename,
    bytes: value.bytes,
    sha256: value.sha256,
    registeredAt: iso(registeredAt),
    expiresAt: iso(expiresAt),
  };
  // 撤销（PLAN §3.1 资源撤销）：行保留到原过期时点，所以 revoked 标记必须在读盘时活下来。
  // revoked:true 而没有合法 revokedAt 的行按损坏处理（与坏 sha256 同一口径），整行丢弃。
  if (value.revoked === true) {
    const revokedAt = stampOf(value.revokedAt);
    if (revokedAt === null) return null;
    meta.revoked = true;
    meta.revokedAt = iso(revokedAt);
    const syncedAt = value.revokeSyncedAt === null ? null : stampOf(value.revokeSyncedAt);
    meta.revokeSyncedAt = syncedAt === null ? null : iso(syncedAt);
  }
  return meta;
}

export function createResourceStore({ stateDir, now = Date.now } = {}) {
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("resource store needs a stateDir");
  }
  const dir = path.join(stateDir, RESOURCES_DIR_NAME);
  const file = path.join(stateDir, RESOURCES_FILE_NAME);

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
      const meta = normalizeMeta(resourceId, value);
      if (meta) out[resourceId] = meta;
    }
    return out;
  }

  function writeAll(resources) {
    ensureDir0700(stateDir);
    writeJson0600(file, { version: 1, resources });
    return resources;
  }

  function blobPath(resourceId) {
    return path.join(dir, resourceId);
  }

  function dropBlob(resourceId) {
    try {
      fs.unlinkSync(blobPath(resourceId));
    } catch {
      /* already gone is fine */
    }
  }

  /** Expired entries lose the metadata AND the bytes; returns how many went away. */
  function sweep() {
    const all = readAll();
    const stamp = now();
    let removed = 0;
    for (const [resourceId, meta] of Object.entries(all)) {
      const expiresAt = stampOf(meta.expiresAt);
      if (expiresAt !== null && expiresAt <= stamp) {
        dropBlob(resourceId);
        delete all[resourceId];
        removed += 1;
      }
    }
    if (removed > 0) writeAll(all);
    return removed;
  }

  function get(resourceId) {
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) return null;
    const all = readAll();
    const meta = all[resourceId];
    if (!meta) return null;
    const expiresAt = stampOf(meta.expiresAt);
    if (expiresAt === null || expiresAt <= now()) {
      dropBlob(resourceId);
      delete all[resourceId];
      writeAll(all);
      return null;
    }
    return meta;
  }

  /** Register one local file: copy its bytes in, keep only the basename. */
  function register({ sourcePath } = {}) {
    const filename = safeFilenameForPath(sourcePath);
    const resolved = path.resolve(String(sourcePath).trim());
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch (err) {
      throw new ResourceStoreError("bad-path", `cannot read that path (${err?.code ?? "error"})`);
    }
    if (!stat.isFile()) throw new ResourceStoreError("bad-path", "register a regular file, not a directory");
    if (stat.size > RESOURCE_MAX_BYTES) {
      throw new ResourceStoreError(
        "resource-too-large",
        `resources are limited to ${RESOURCE_MAX_BYTES} bytes (this file is ${stat.size})`,
      );
    }
    sweep();
    const all = readAll();
    if (Object.keys(all).length >= RESOURCE_MAX_PER_PEER) {
      throw new ResourceStoreError(
        "resource-quota",
        `this machine already holds ${RESOURCE_MAX_PER_PEER} resources; remove one first`,
      );
    }
    let buffer;
    try {
      buffer = fs.readFileSync(resolved);
    } catch (err) {
      throw new ResourceStoreError("bad-path", `cannot read that path (${err?.code ?? "error"})`);
    }
    const resourceId = randomUUID();
    const stamp = now();
    const meta = {
      resourceId,
      filename,
      bytes: buffer.length,
      sha256: createHash("sha256").update(buffer).digest("hex"),
      registeredAt: iso(stamp),
      expiresAt: iso(stamp + RESOURCE_TTL_MS),
    };
    ensureDir0700(stateDir);
    ensureDir0700(dir);
    try {
      fs.writeFileSync(blobPath(resourceId), buffer, { mode: 0o600 });
      try {
        fs.chmodSync(blobPath(resourceId), 0o600);
      } catch {
        /* Windows keeps no POSIX bits: best effort */
      }
    } catch (err) {
      dropBlob(resourceId);
      throw err;
    }
    all[resourceId] = meta;
    writeAll(all);
    return meta;
  }

  /** Bytes + metadata in one shot; a missing blob counts as already removed. */
  function read(resourceId) {
    const meta = get(resourceId);
    if (!meta) return null;
    let bytes;
    try {
      bytes = fs.readFileSync(blobPath(resourceId));
    } catch {
      // A revoked row has no bytes by design: the row itself survives until its normal expiry
      // (audit trail, and it may still owe an unacknowledged revocation notice).
      if (meta.revoked === true) return null;
      remove(resourceId);
      return null;
    }
    return { meta, bytes };
  }

  function list() {
    sweep();
    return Object.values(readAll())
      .sort((a, b) => String(a.registeredAt).localeCompare(String(b.registeredAt)))
      .map((meta) => ({ ...meta }));
  }

  function remove(resourceId) {
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) return false;
    const all = readAll();
    if (!all[resourceId]) {
      dropBlob(resourceId);
      return false;
    }
    delete all[resourceId];
    writeAll(all);
    dropBlob(resourceId);
    return true;
  }

  /**
   * 撤销（PLAN §3.1 资源撤销）：owner 收回自己的资源。字节当场删；行打上
   * { revoked:true, revokedAt, revokeSyncedAt:null } 留到原过期时点照常惰性清理 —— 行留着的
   * 两个理由：审计（撤了什么时候发生）与补发（revokeSyncedAt:null = leader 还没确认收到）。
   * 幂等：重复撤销保留第一个 revokedAt，只在 alreadyRevoked 里如实报告。
   */
  function revoke(resourceId) {
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) return null;
    const all = readAll();
    const meta = all[resourceId];
    if (!meta) {
      dropBlob(resourceId);
      return null;
    }
    if (meta.revoked === true) {
      return { ...meta, alreadyRevoked: true };
    }
    dropBlob(resourceId);
    const stamped = { ...meta, revoked: true, revokedAt: iso(now()), revokeSyncedAt: null };
    all[resourceId] = stamped;
    writeAll(all);
    return { ...stamped, alreadyRevoked: false };
  }

  /** 撤销告知的发件箱：leader 没确认过的（revokeSyncedAt === null），过期清理照常先走。 */
  function pendingRevocations() {
    sweep();
    return Object.values(readAll())
      .filter((meta) => meta.revoked === true && meta.revokeSyncedAt === null)
      .sort((a, b) => String(a.revokedAt).localeCompare(String(b.revokedAt)))
      .map((meta) => ({ resourceId: meta.resourceId, revokedAt: meta.revokedAt }));
  }

  /** leader 的 ok 回执落账；重复落账无害（幂等），未撤销的行不能被标成已同步。 */
  function markRevocationSynced(resourceId) {
    if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) return false;
    const all = readAll();
    const meta = all[resourceId];
    if (!meta || meta.revoked !== true) return false;
    if (meta.revokeSyncedAt !== null) return true;
    all[resourceId] = { ...meta, revokeSyncedAt: iso(now()) };
    writeAll(all);
    return true;
  }

  return {
    file,
    dir,
    blobPath,
    register,
    get,
    read,
    list,
    remove,
    revoke,
    pendingRevocations,
    markRevocationSynced,
    sweep,
    count() {
      sweep();
      return Object.keys(readAll()).length;
    },
  };
}
