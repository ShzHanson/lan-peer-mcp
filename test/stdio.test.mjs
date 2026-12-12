import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { STATE_DIR_ENV } from "../lib/identity.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");
// SERVER_VERSION 的单一来源是 package.json：钉单源关系而非旧字面量（升版只动 package.json）。
const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

function tempStateDir(label) {
  return path.join(os.tmpdir(), `lan-peer-mcp-stdio-${label}-${randomUUID()}`);
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

function replay(requests, stateDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      // Never touch the real ~/.lan-peer-mcp from a test run.
      env: { ...process.env, [STATE_DIR_ENV]: stateDir },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`stdio session timed out; stdout so far:\n${stdout}`));
    }, 15000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });

    for (const request of requests) child.stdin.write(JSON.stringify(request) + "\n");
    child.stdin.end();
  });
}

function parseFrames(stdout) {
  const rawLines = stdout.split("\n");
  const lines = rawLines.slice(0, -1); // trailing newline leaves one empty tail
  assert.equal(rawLines.at(-1), "", "stdout must end with a complete LF-terminated frame");
  for (const line of lines) {
    assert.equal(line.includes("\r"), false, `carriage return leaked into stdout: ${line}`);
    assert.ok(line.startsWith("{"), `non-JSON line on stdout: ${line}`);
    assert.ok(line.endsWith("}"), `non-JSON line on stdout: ${line}`);
  }
  return lines.map((line) => JSON.parse(line)); // throws if any line is not a frame
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "stdio-test", version: "0.0.0" },
  },
};

test("stdio handshake: initialize / initialized / tools/list / tools/call wg_status", async () => {
  const stateDir = tempStateDir("handshake");
  try {
    const { code, stdout, stderr } = await replay(
      [
        INITIALIZE,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wg_status", arguments: {} } },
      ],
      stateDir,
    );

    const frames = parseFrames(stdout);

    assert.equal(code, 0);
    assert.equal(frames.length, 3, "notification must not produce a frame");
    assert.deepEqual(
      frames.map((frame) => frame.id),
      [1, 2, 3],
    );
    for (const frame of frames) {
      assert.equal(frame.jsonrpc, "2.0");
      assert.equal(frame.error, undefined);
    }

    const [init, listed, called] = frames;
    assert.equal(init.result.protocolVersion, "2025-11-25");
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.equal(init.result.serverInfo.name, "lan-peer-mcp");
    assert.equal(init.result.serverInfo.version, PACKAGE_VERSION);

    assert.deepEqual(
      listed.result.tools.map((tool) => tool.name),
      [
        "wg_status",
        "wg_groups",
        "wg_use",
        "wg_chat",
        "wg_create",
        "wg_invite",
        "wg_invite_code",
        "wg_approve",
        "wg_join",
        "wg_spawn",
        "wg_interrupt",
        "wg_correct",
        "wg_tasks",
        "wg_report",
        "wg_register_resource",
        "wg_resources",
        "wg_request_resource",
        "wg_revoke_resource",
        "wg_catalog",
        "wg_summary",
        "wg_stage_close",
        "wg_leave",
        "wg_disband",
        "wg_transfer_leader",
        "wg_panel",
      ],
    );
    for (const tool of listed.result.tools) {
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(typeof tool.description, "string");
    }

    assert.equal(called.result.content[0].type, "text");
    assert.equal(JSON.parse(called.result.content[0].text).ok, true);

    assert.equal(stdout.trim().split("\n").length, 3);
    assert.equal(stderr.includes("ready"), true, "startup log belongs on stderr");
    assert.equal(stderr.includes('"jsonrpc"'), false, "no frames may leak onto stderr");
  } finally {
    removeDir(stateDir);
  }
});

test("stdio resilience: bad line, unknown tool, wg_chat stored, ping", async () => {
  const stateDir = tempStateDir("resilience");
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, [STATE_DIR_ENV]: stateDir },
  });
  try {
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    const closed = new Promise((resolve) => child.on("close", resolve));

    child.stdin.write("{ this is not json\n");
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "wg_nope" } }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "wg_chat", arguments: { text: "hi" } },
      }) + "\n",
    );
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 13, method: "wg_missing" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 14, method: "ping" }) + "\n");
    child.stdin.end();

    assert.equal(await closed, 0);
    const frames = parseFrames(stdout);
    assert.deepEqual(
      frames.map((frame) => frame.id),
      [null, 11, 12, 13, 14],
    );
    assert.equal(frames[0].error.code, -32700);
    assert.equal(frames[1].error.code, -32602);

    const stored = JSON.parse(frames[2].result.content[0].text);
    assert.deepEqual(Object.keys(stored).sort(), ["at", "id", "ok", "stored", "total"]);
    assert.equal(stored.ok, true);
    assert.equal(stored.stored, true);
    assert.equal(stored.total, 1);
    assert.equal(Number.isNaN(Date.parse(stored.at)), false);

    assert.equal(frames[3].error.code, -32601);
    assert.deepEqual(frames[4].result, {});
  } finally {
    removeDir(stateDir);
  }
});

test("M1 stdio: two runs share instanceId, differ by runId, and wg_status carries no path", async () => {
  const stateDir = tempStateDir("identity");
  try {
    const requests = [
      INITIALIZE,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wg_status", arguments: {} } },
    ];
    const first = parseFrames((await replay(requests, stateDir)).stdout);
    const second = parseFrames((await replay(requests, stateDir)).stdout);

    const textA = first[1].result.content[0].text;
    const textB = second[1].result.content[0].text;
    const statusA = JSON.parse(textA);
    const statusB = JSON.parse(textB);

    assert.equal(statusA.ok, true);
    assert.equal(statusA.identity.instanceId, statusB.identity.instanceId, "instanceId is per install");
    assert.notEqual(statusA.identity.runId, statusB.identity.runId, "runId is per process");
    assert.equal(statusA.identity.role, "unassigned");
    assert.equal(statusA.identity.workGroupId, null);
    assert.equal(typeof statusA.identity.displayName, "string");
    assert.ok(statusA.identity.displayName.length > 0);
    assert.deepEqual(statusA.server, {
      name: "lan-peer-mcp",
      version: PACKAGE_VERSION,
      protocolVersion: "2025-11-25",
    });
    assert.deepEqual(statusA.stateDir, { exists: true });
    assert.deepEqual(statusA.chat, { total: 0, lastAt: null });

    for (const text of [textA, textB]) {
      assert.equal(/^[A-Z]:\\/m.test(text), false, `absolute path leaked: ${text}`);
      assert.equal(text.includes(stateDir), false, "stateDir must not cross the protocol");
      assert.equal(text.includes(os.tmpdir()), false, "tmp dir must not cross the protocol");
    }
  } finally {
    removeDir(stateDir);
  }
});

test("M1 stdio: wg_chat lands locally, over-long text is refused, text never reaches stderr", async () => {
  const stateDir = tempStateDir("chat");
  try {
    const text = `hello 工作组 ${randomUUID()}`;
    const tooLong = "x".repeat(4001);
    const requests = [
      INITIALIZE,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wg_chat", arguments: { text } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wg_status", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "wg_chat", arguments: { text: tooLong } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "wg_status", arguments: {} } },
    ];
    const { stdout, stderr } = await replay(requests, stateDir);
    const frames = parseFrames(stdout);

    assert.deepEqual(
      frames.map((frame) => frame.id),
      [1, 2, 3, 4, 5],
    );

    const stored = JSON.parse(frames[1].result.content[0].text);
    assert.deepEqual(Object.keys(stored).sort(), ["at", "id", "ok", "stored", "total"]);
    assert.equal(stored.stored, true);
    assert.equal(stored.total, 1);

    const before = JSON.parse(frames[2].result.content[0].text);
    assert.deepEqual(before.chat, { total: 1, lastAt: stored.at });

    assert.equal(frames[3].error.code, -32602);
    assert.match(frames[3].error.message, /4000/);

    const after = JSON.parse(frames[4].result.content[0].text);
    assert.deepEqual(after.chat, { total: 1, lastAt: stored.at }, "a refused message must not be stored");

    assert.equal(stderr.includes(text), false, "message body must never reach stderr");
    assert.equal(stderr.includes(tooLong.slice(0, 32)), false);
    assert.equal(stderr.includes("chars="), true, "stderr may log the length, not the body");
  } finally {
    removeDir(stateDir);
  }
});
