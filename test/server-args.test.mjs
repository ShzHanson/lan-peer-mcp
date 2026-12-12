// 运期第四批 A 波：MCP 入口支持命令行参数（同一个客户端挂第二个身份的配置面）。
// 两层各钉一半：
//   · parseServerArgs 纯函数 —— 写法（--x v / --x=v）、优先级无关、help、以及严格错误面
//     （未知选项 / 缺值 / 端口越界 / 非整数 / 多余位置参数），错误说明永不含文件系统路径；
//   · 真起进程 —— 命令行值生效（state.json 落进命令行给的目录、端口不是默认值）、命令行压过
//     环境变量、--help 与拼错选项时 stdout 一字不漏（stdout 只能是 JSON 帧）、拼错选项不建目录。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { INSTANCE_ID_PATTERN, STATE_DIR_ENV, STATE_FILE_NAME } from "../lib/identity.mjs";
import { PANEL_PORT_ENV } from "../lib/panel.mjs";
import { DEFAULT_PORT, HOST_ENV, PORT_ENV } from "../mcp/peer-server.mjs";
import { parseServerArgs } from "../mcp/server-args.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");

// 解析器把相对路径锚在 cwd 上、不展开 ~（与 resolveStateDir 对 env 的处理逐字一致），
// 所以期望值统一用 path.resolve 现算，不写死任何绝对路径。
test("parser: the four options in separate-value form", () => {
  assert.deepEqual(
    parseServerArgs(["--state-dir", "a", "--port", "7788", "--host", "127.0.0.1", "--panel-port", "7780"]),
    { stateDir: path.resolve("a"), port: 7788, host: "127.0.0.1", panelPort: 7780 },
  );
});

test("parser: the four options in attached --x=v form", () => {
  assert.deepEqual(
    parseServerArgs(["--state-dir=b", "--port=1234", "--host=localhost", "--panel-port=0"]),
    { stateDir: path.resolve("b"), port: 1234, host: "localhost", panelPort: 0 },
  );
});

test("parser: no arguments at all means every value is null", () => {
  assert.deepEqual(parseServerArgs([]), { stateDir: null, port: null, host: null, panelPort: null });
});

test("parser: flag order is irrelevant (presence only, no priority)", () => {
  const one = parseServerArgs(["--port=0", "--state-dir=c", "--host=h1", "--panel-port=off"]);
  const two = parseServerArgs(["--panel-port", "off", "--host", "h1", "--state-dir", "c", "--port", "0"]);
  assert.deepEqual(one, { stateDir: path.resolve("c"), port: 0, host: "h1", panelPort: "off" });
  assert.deepEqual(one, two);
});

test("parser: --port 0 is a value (OS-assigned), never mistaken for absent", () => {
  assert.equal(parseServerArgs(["--port", "0"]).port, 0);
  assert.equal(parseServerArgs(["--port=0"]).port, 0);
});

test("parser: --panel-port off is case-insensitive in both forms", () => {
  assert.equal(parseServerArgs(["--panel-port", "off"]).panelPort, "off");
  assert.equal(parseServerArgs(["--panel-port", "OFF"]).panelPort, "off");
  assert.equal(parseServerArgs(["--panel-port=Off"]).panelPort, "off");
});

test("parser: repeated option wins with the last value", () => {
  assert.equal(parseServerArgs(["--port", "1", "--port", "2"]).port, 2);
  assert.equal(parseServerArgs(["--host=a", "--host=b"]).host, "b");
});

test("parser: --state-dir trims and resolves like resolveStateDir does (no ~ expansion)", () => {
  assert.equal(parseServerArgs(["--state-dir", "  spaced  "]).stateDir, path.resolve("spaced"));
  // "~" stays literal: resolveStateDir never expanded it either (only the no-override default
  // lands under the home dir). Relative values anchor at cwd exactly like the env var.
  assert.equal(parseServerArgs(["--state-dir=~/x"]).stateDir, path.resolve("~/x"));
  assert.notEqual(parseServerArgs(["--state-dir=~/x"]).stateDir, path.join(os.homedir(), "x"));
});

test("parser: --help and -h return help in flag position", () => {
  assert.deepEqual(parseServerArgs(["--help"]), { help: true });
  assert.deepEqual(parseServerArgs(["-h"]), { help: true });
  assert.deepEqual(parseServerArgs(["--port", "1234", "-h"]), { help: true });
});

test("parser: strictness beats help — the first problem wins", () => {
  // A typo before --help is reported, not swallowed by the help screen.
  assert.ok(parseServerArgs(["--statedir", "x", "--help"]).error);
  // A flag-looking token is never a value: this is a missing value, not help, not a directory
  // literally named "--help".
  assert.match(parseServerArgs(["--state-dir", "--help"]).error, /requires a value/);
});

/** Every error must be short, match the expected shape, and never carry a filesystem path. */
function assertStrictError(result, pattern) {
  assert.equal(typeof result.error, "string");
  assert.ok(result.error.length > 0 && result.error.length <= 120, `error must stay short: ${result.error}`);
  assert.match(result.error, pattern);
  assert.equal(result.stateDir, undefined);
  assert.equal(/[A-Za-z]:[\\/]/.test(result.error), false, `error must not carry a path: ${result.error}`);
  assert.equal(result.error.includes("/"), false, `error must not carry a path: ${result.error}`);
}

test("parser errors: unknown options", () => {
  assertStrictError(parseServerArgs(["--statedir", "x"]), /unknown option/);
  assertStrictError(parseServerArgs(["--foo=bar"]), /unknown option/);
  assertStrictError(parseServerArgs(["-x"]), /unknown option/);
});

test("parser errors: missing values", () => {
  for (const argv of [
    ["--state-dir"],
    ["--port"],
    ["--host"],
    ["--panel-port"],
    ["--state-dir", "--port", "0"],
    ["--host", "--port=0"],
  ]) {
    assertStrictError(parseServerArgs(argv), /requires a value/);
  }
});

test("parser errors: empty values are refused, never silently defaulted", () => {
  assertStrictError(parseServerArgs(["--state-dir="]), /non-empty/);
  assertStrictError(parseServerArgs(["--state-dir", "   "]), /non-empty/);
  assertStrictError(parseServerArgs(["--host="]), /non-empty/);
});

test("parser errors: out-of-range ports", () => {
  assertStrictError(parseServerArgs(["--port", "65536"]), /between 0 and 65535/);
  assertStrictError(parseServerArgs(["--port=99999"]), /between 0 and 65535/);
  assertStrictError(parseServerArgs(["--panel-port", "70000"]), /between 0 and 65535/);
  assertStrictError(parseServerArgs(["--panel-port=-1"]), /between 0 and 65535/);
});

test("parser errors: non-integer ports", () => {
  for (const argv of [
    ["--port", "abc"],
    ["--port", "1.5"],
    ["--port=-1"],
    ["--port=1e3"],
    ["--port=0x10"],
    ["--panel-port", "soon"],
    ["--panel-port=1.5"],
  ]) {
    assertStrictError(parseServerArgs(argv), /must be/);
  }
});

test("parser errors: stray positional arguments", () => {
  assertStrictError(parseServerArgs(["extra"]), /unexpected positional/);
  assertStrictError(parseServerArgs(["--port", "0", "extra"]), /unexpected positional/);
});

// --- 真起进程 ---------------------------------------------------------------------------------------------

/** Same technique as stdio.test.mjs: spawn the server, feed LF-terminated frames, collect all three pipes. */
function replay({ args, env = {}, requests = [] }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, ...args], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server session timed out; stdout so far:\n${stdout}\nstderr so far:\n${stderr}`));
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

/** stdout may only ever carry complete LF-terminated JSON frames. */
function parseFrames(stdout) {
  const rawLines = stdout.split("\n");
  const lines = rawLines.slice(0, -1); // trailing newline leaves one empty tail
  assert.equal(rawLines.at(-1), "", "stdout must end with a complete LF-terminated frame");
  for (const line of lines) {
    assert.equal(line.includes("\r"), false, `carriage return leaked into stdout: ${line}`);
    assert.ok(line.startsWith("{"), `non-JSON line on stdout: ${line}`);
    assert.ok(line.endsWith("}"), `non-JSON line on stdout: ${line}`);
  }
  return lines.map((line) => JSON.parse(line));
}

function tempStateDir(label) {
  return path.join(os.tmpdir(), `lan-peer-mcp-server-args-${label}-${randomUUID()}`);
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "server-args-test", version: "0.0.0" },
  },
};

// 四个 env 全部清空（空串 = 各读取处的「没给」），证明这一场完全由命令行驱动。
const CLEAR_ENV = {
  [STATE_DIR_ENV]: "",
  [PORT_ENV]: "",
  [HOST_ENV]: "",
  [PANEL_PORT_ENV]: "",
};

test("process: --state-dir/--port 0/--panel-port off boots a full instance from the command line", async () => {
  const stateDir = tempStateDir("boot");
  try {
    const { code, stdout, stderr } = await replay({
      args: ["--state-dir", stateDir, "--port", "0", "--panel-port", "off"],
      env: CLEAR_ENV,
      requests: [
        INITIALIZE,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wg_status", arguments: {} } },
      ],
    });
    const frames = parseFrames(stdout);

    assert.equal(code, 0);
    assert.deepEqual(
      frames.map((frame) => frame.id),
      [1, 2],
    );
    for (const frame of frames) {
      assert.equal(frame.jsonrpc, "2.0");
      assert.equal(frame.error, undefined);
    }

    const status = JSON.parse(frames[1].result.content[0].text);
    assert.equal(status.ok, true);
    assert.match(status.identity.instanceId, INSTANCE_ID_PATTERN, "the CLI state dir carries a fresh identity");
    assert.equal(status.transport.listening, true);
    assert.equal(Number.isInteger(status.transport.port), true);
    assert.ok(status.transport.port > 0);
    assert.notEqual(status.transport.port, DEFAULT_PORT, "--port 0 must not fall back to the default port");

    assert.equal(fs.existsSync(path.join(stateDir, STATE_FILE_NAME)), true, "state.json lands in the CLI dir");

    assert.equal(stderr.includes("ready"), true, "startup log still belongs on stderr");
    assert.equal(stderr.includes('"jsonrpc"'), false, "no frames may leak onto stderr");
  } finally {
    removeDir(stateDir);
  }
});

test("process: command line beats the environment on the port", async () => {
  const stateDir = tempStateDir("override");
  const envPort = DEFAULT_PORT + 11;
  try {
    const { code, stdout } = await replay({
      args: ["--state-dir", stateDir, "--port", "0", "--panel-port", "off"],
      env: { [PORT_ENV]: String(envPort) },
      requests: [
        INITIALIZE,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wg_status", arguments: {} } },
      ],
    });
    const frames = parseFrames(stdout);

    assert.equal(code, 0);
    const status = JSON.parse(frames[1].result.content[0].text);
    assert.equal(status.transport.listening, true);
    assert.notEqual(status.transport.port, envPort, "CLI --port 0 must win over LAN_PEER_MCP_PORT");
    assert.notEqual(status.transport.port, DEFAULT_PORT);
  } finally {
    removeDir(stateDir);
  }
});

test("process: --help exits 0, stdout stays empty, usage lands on stderr", async () => {
  const { code, stdout, stderr } = await replay({ args: ["--help"], env: CLEAR_ENV });
  assert.equal(code, 0);
  assert.equal(stdout, "", "stdout is the MCP frame channel: --help must never write to it");
  assert.equal(stderr.includes("Usage:"), true);
  assert.equal(stderr.includes("--state-dir"), true);
  assert.equal(stderr.includes("--panel-port"), true);
});

test("process: a misspelled option exits 2, keeps stdout empty and creates no state dir", async () => {
  // The value is a path that must NOT come into existence anywhere.
  const absent = tempStateDir("absent");
  const { code, stdout, stderr } = await replay({ args: ["--statedir", absent], env: CLEAR_ENV });
  try {
    assert.equal(code, 2);
    assert.equal(stdout, "", "stdout is the MCP frame channel: an argument error must never write to it");
    assert.equal(stderr.includes("invalid arguments"), true);
    assert.equal(stderr.includes("Usage:"), true);
    assert.equal(fs.existsSync(absent), false, "the misspelled option's value must never be created");
    assert.equal(fs.existsSync(path.join(absent, STATE_FILE_NAME)), false);
  } finally {
    removeDir(absent);
  }
});
