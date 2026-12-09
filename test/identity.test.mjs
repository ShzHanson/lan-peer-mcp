import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  DEFAULT_STATE_DIR_NAME,
  INSTANCE_ID_PATTERN,
  STATE_DIR_ENV,
  STATE_FILE_NAME,
  loadIdentity,
  resolveStateDir,
} from "../lib/identity.mjs";

const isWindows = process.platform === "win32";

function tempStateDir(label) {
  return path.join(os.tmpdir(), `lan-peer-mcp-${label}-${randomUUID()}`);
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

test("resolveStateDir prefers LAN_PEER_MCP_STATE_DIR, else <homedir>/.lan-peer-mcp", () => {
  const home = path.join(os.tmpdir(), "home");
  const override = path.join(os.tmpdir(), "lan-peer-mcp-override");

  assert.equal(
    resolveStateDir({ env: { [STATE_DIR_ENV]: override }, homedir: () => home }),
    path.resolve(override),
  );
  assert.equal(resolveStateDir({ env: {}, homedir: () => home }), path.join(home, DEFAULT_STATE_DIR_NAME));
  assert.equal(
    resolveStateDir({ env: { [STATE_DIR_ENV]: "   " }, homedir: () => home }),
    path.join(home, DEFAULT_STATE_DIR_NAME),
  );
});

test("instanceId survives separate runs, runId differs per run", () => {
  const stateDir = tempStateDir("identity-stable");
  try {
    const firstRun = loadIdentity({ stateDir });
    const secondRun = loadIdentity({ stateDir });

    assert.match(firstRun.instanceId, INSTANCE_ID_PATTERN);
    assert.equal(secondRun.instanceId, firstRun.instanceId, "instanceId must never change across runs");
    assert.match(firstRun.runId, INSTANCE_ID_PATTERN);
    assert.match(secondRun.runId, INSTANCE_ID_PATTERN);
    assert.notEqual(secondRun.runId, firstRun.runId, "every run gets its own runId");
    assert.notEqual(firstRun.runId, firstRun.instanceId);

    const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE_NAME), "utf8"));
    assert.deepEqual(Object.keys(onDisk).sort(), ["createdAt", "displayName", "instanceId"]);
    assert.equal(onDisk.instanceId, firstRun.instanceId);
    assert.equal(onDisk.runId, undefined, "runId must never be persisted");
    assert.equal(onDisk.displayName, firstRun.displayName);
    assert.equal(Number.isNaN(Date.parse(onDisk.createdAt)), false);
    assert.equal(firstRun.stateDirExists, true);
  } finally {
    removeDir(stateDir);
  }
});

test(
  "state dir is 0700 and state.json is 0600",
  {
    skip: isWindows
      ? "Windows: fs.chmodSync does not enforce POSIX mode bits, so the mode assertion is skipped"
      : false,
  },
  () => {
    const stateDir = tempStateDir("identity-modes");
    try {
      loadIdentity({ stateDir });
      assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(stateDir, STATE_FILE_NAME)).mode & 0o777, 0o600);
    } finally {
      removeDir(stateDir);
    }
  },
);

test("a corrupt state.json is quarantined, never silently reused", () => {
  const stateDir = tempStateDir("identity-corrupt");
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, STATE_FILE_NAME), "{ not json\n");
    const identity = loadIdentity({ stateDir });

    assert.match(identity.instanceId, INSTANCE_ID_PATTERN);
    const quarantined = fs.readdirSync(stateDir).filter((name) => name.includes(".corrupt-"));
    assert.equal(quarantined.length, 1);
    const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE_NAME), "utf8"));
    assert.equal(onDisk.instanceId, identity.instanceId);
  } finally {
    removeDir(stateDir);
  }
});
