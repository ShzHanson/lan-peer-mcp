// Identity and state directory: one persisted instanceId, one ephemeral runId per process.
// The stateDir is process-local: it must never be sent over the MCP protocol (PLAN §7.6 路径永不过协议).

import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const STATE_DIR_ENV = "LAN_PEER_MCP_STATE_DIR";
export const STATE_FILE_NAME = "state.json";
export const DEFAULT_STATE_DIR_NAME = ".lan-peer-mcp";

// RFC 4122 shape, any version: we only promise "a UUID-shaped id that never changes".
export const INSTANCE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function resolveStateDir({ env = process.env, homedir = os.homedir } = {}) {
  const override = env?.[STATE_DIR_ENV];
  if (typeof override === "string" && override.trim() !== "") return path.resolve(override.trim());
  return path.join(homedir(), DEFAULT_STATE_DIR_NAME);
}

export function ensureDir0700(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* Windows 不实现 POSIX 位：尽力而为 */
  }
  return dir;
}

export function writeJson0600(file, value) {
  ensureDir0700(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      /* 同 dir：尽力而为 */
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* tmp 可能根本没建成 */
    }
    throw err;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* 同 dir：尽力而为 */
  }
}

function isValidState(value) {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.instanceId === "string" &&
    INSTANCE_ID_PATTERN.test(value.instanceId) &&
    typeof value.displayName === "string" &&
    value.displayName.length > 0 &&
    typeof value.createdAt === "string" &&
    value.createdAt.length > 0
  );
}

function freshState() {
  const instanceId = randomUUID();
  return {
    instanceId,
    displayName: `lan-peer-${instanceId.slice(0, 8)}`,
    createdAt: new Date().toISOString(),
  };
}

function readStateFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    if (isValidState(parsed)) return { state: parsed };
  } catch {
    /* 落到 corrupt */
  }
  return { corrupt: true };
}

/**
 * Load (or create on first run) the persisted identity and attach this process's runId.
 * The returned object is process-local: protocol code copies only instanceId/runId/displayName out of it.
 */
export function loadIdentity({ stateDir = resolveStateDir() } = {}) {
  ensureDir0700(stateDir);
  const file = path.join(stateDir, STATE_FILE_NAME);
  const loaded = readStateFile(file);

  let state = loaded.state ?? null;
  let created = false;
  if (!state) {
    if (loaded.corrupt) {
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch {
        /* 隔离失败也不阻塞：反正要写新的一份 */
      }
    }
    state = freshState();
    writeJson0600(file, state);
    created = true;
  }

  return Object.freeze({
    instanceId: state.instanceId,
    // 每次进程启动一个 runId = 「这一轮 MCP 进程 = 一个成员会话」；永不落盘。
    runId: randomUUID(),
    displayName: state.displayName,
    createdAt: state.createdAt,
    stateDir,
    stateDirExists: fs.existsSync(stateDir),
    stateFileCreated: created,
  });
}
