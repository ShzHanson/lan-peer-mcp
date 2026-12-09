// M8 · member-side wake runner（PLAN A2 修订 / §6.2，2026-12-09）。
//
// member 侧的 agent 不被自己客户端唤起就不会调 wg_tasks（A2），所以"任务到了没人干活"是 MCP 的
// 天花板而不是 bug。当客户端自带无头 CLI（ZCode 0.18+）时这条缝能补上：任务已投递、还没复命
// → 起一个子进程跑 `zcode -p <instruction> --json`，把它打印的 response 当复命正文交回调用方。
//
// 三条边界必须守住：
//   1. 本进程 stdout 是 MCP 帧通道，唤醒器永不写它（子进程 stdout 只管道读取）；
//   2. 零依赖 —— 只用 node:child_process；
//   3. 唤醒出来的子进程不得再唤醒（WAKE_DEPTH_ENV 防递归）。

import fs from "node:fs";
import path from "node:path";
import { spawn as spawnChild } from "node:child_process";

/** 唤醒出来的会话状态目录名：挂在成员自己的 stateDir 下，不往系统临时区撒垃圾。 */
export const WAKE_CHILD_STATE_DIR_NAME = "wake-child";

export const WAKE_CLI_ENV = "LAN_PEER_MCP_WAKE_CLI";
export const WAKE_NODE_ENV = "LAN_PEER_MCP_WAKE_NODE";
export const WAKE_CWD_ENV = "LAN_PEER_MCP_WAKE_CWD";
export const WAKE_TIMEOUT_ENV = "LAN_PEER_MCP_WAKE_TIMEOUT_MS";
export const WAKE_DEPTH_ENV = "LAN_PEER_MCP_WAKE_DEPTH";
export const DEFAULT_WAKE_TIMEOUT_MS = 10 * 60 * 1000;
export const WAKE_REPORT_MAX_CHARS = 4000;
const STDOUT_KEEP_CHARS = 64 * 1024;
const STDERR_KEEP_CHARS = 2000;

function readText(env, key) {
  const raw = env?.[key];
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}

/**
 * Wake config from the environment, or null when the feature stays off.
 *
 * Off is the default on purpose: enabling it turns every delivered task into one model call.
 */
export function readWakeConfig(env = {}) {
  // 防递归优先于一切：唤醒出来的子进程里，这个变量是 1。
  if (readText(env, WAKE_DEPTH_ENV) === "1") return null;
  const cli = readText(env, WAKE_CLI_ENV);
  const cwd = readText(env, WAKE_CWD_ENV);
  if (cli === null || cwd === null) return null;
  const node = readText(env, WAKE_NODE_ENV) ?? process.execPath;
  const timeout = Number(readText(env, WAKE_TIMEOUT_ENV) ?? NaN);
  return {
    node,
    cli,
    cwd,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? Math.round(timeout) : DEFAULT_WAKE_TIMEOUT_MS,
    // 子进程继承这份环境（含 PATH 之类），并被打上"不得再唤醒"的标记。
    env: { ...env, [WAKE_DEPTH_ENV]: "1" },
  };
}

/**
 * `<root>/resources/glm/zcode.cjs` → `<root>/resources/config/provider/zcode-builtin.json`.
 *
 * ZCode 的 CLI 找不到这份 provider 配置就直接拒跑（"无法定位 CLI ZCode Built-in Provider
 * Config"），所以由 CLI 路径推导而不额外加一个开关；不存在就原样返回 null。
 */
export function providerConfigPathFor(cliPath) {
  if (typeof cliPath !== "string" || cliPath === "") return null;
  try {
    const candidate = path.resolve(path.dirname(path.resolve(cliPath)), "..", "config", "provider", "zcode-builtin.json");
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * The CLI prints pretty-printed JSON (`--json`), so a line-by-line parse is not enough: pull the
 * last `"response": "…"` value out of whatever the child wrote.
 */
export function parseWakeResponse(stdout) {
  const text = String(stdout ?? "");
  const pattern = /"response"\s*:\s*"((?:[^"\\]|\\.)*)"/gu;
  let captured = null;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) captured = match[1];
  if (captured === null) return null;
  try {
    return JSON.parse('"' + captured + '"');
  } catch {
    return captured;
  }
}

/**
 * Serial wake runner. One child at a time, one attempt per taskId, cancel kills the child.
 *
 * @param {object} [options]
 * @param {null | { node: string, cli: string, cwd: string, timeoutMs: number, env: object }} [options.spec]
 * @param {Function} [options.spawnImpl] injected for tests; defaults to node:child_process spawn.
 * @param {(line: string) => void} [options.log]
 * @param {() => number} [options.now]
 */
export function createWakeRunner({ spec = null, spawnImpl = spawnChild, log = () => {}, now = Date.now } = {}) {
  const enabled = Boolean(spec && typeof spec.cli === "string" && typeof spec.cwd === "string");
  const inflight = new Map();
  const attempted = new Set();
  let lastAt = null;
  let lastCode = null;

  function argsFor(instruction) {
    return [spec.cli, "-p", instruction, "--surface", "desktop", "--json", "--cwd", spec.cwd];
  }

  function envFor() {
    const base = spec.env && typeof spec.env === "object" ? spec.env : process.env;
    const provider = providerConfigPathFor(spec.cli);
    const env = { ...base, [WAKE_DEPTH_ENV]: "1" };
    // 隔离双开：唤醒出来的会话里，客户端会照自己的 MCP 配置再起一个 lan-peer-mcp。若它沿用
    // 成员的身份目录，就会以同一个 instanceId 去拉同一个任务。给它一套一次性身份 + 临时端口，
    // 那个实例于是没有组、也接不到活，真正的复命只走本进程。
    if (typeof spec.stateDir === "string" && spec.stateDir !== "") {
      env.LAN_PEER_MCP_STATE_DIR = path.join(spec.stateDir, WAKE_CHILD_STATE_DIR_NAME);
      env.LAN_PEER_MCP_PORT = "0";
    }
    if (provider !== null) {
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = provider;
      env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE = provider;
    }
    return env;
  }

  function start(task) {
    const taskId = task.taskId;
    attempted.add(taskId);
    const instruction =
      typeof task.instruction === "string" && task.instruction.trim() !== ""
        ? task.instruction
        : String(task.title ?? "");
    const timeoutMs = Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : DEFAULT_WAKE_TIMEOUT_MS;

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        inflight.delete(taskId);
        lastAt = now();
        lastCode = outcome.ok ? "ok" : outcome.code;
        resolve(outcome);
      };

      let child = null;
      try {
        child = spawnImpl(spec.node, argsFor(instruction), {
          cwd: spec.cwd,
          env: envFor(),
          // stdin 关掉：CLI 收到 EOF 就自然收尾；stdout/stderr 只管道读取，绝不继承到我们这边。
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err) });
        return;
      }

      inflight.set(taskId, child);
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk) => {
        stdout = (stdout + String(chunk)).slice(-STDOUT_KEEP_CHARS);
      });
      child.stderr?.on("data", (chunk) => {
        stderr = (stderr + String(chunk)).slice(-STDERR_KEEP_CHARS);
      });
      child.on("error", (err) => finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err) }));
      child.on("close", (code) => {
        const text = parseWakeResponse(stdout);
        if (text === null) {
          const detail = stderr.trim() === "" ? "" : `: ${stderr.trim().slice(-300)}`;
          finish({ ok: false, code: "bad-output", message: `exit ${code}${detail}` });
          return;
        }
        finish({ ok: true, text: text.slice(0, WAKE_REPORT_MAX_CHARS) });
      });

      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        finish({ ok: false, code: "wake-timeout" });
      }, timeoutMs);
      if (typeof timer?.unref === "function") timer.unref();
    });
  }

  function cancel(taskId) {
    const child = inflight.get(taskId);
    if (!child) return false;
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    inflight.delete(taskId);
    log(`wake cancelled for task ${taskId}`);
    return true;
  }

  return {
    enabled,
    /** 这个 taskId 这辈子是否已经尝试过（避免同一个任务反复烧 token）。 */
    has: (taskId) => attempted.has(taskId),
    running: () => Array.from(inflight.keys()),
    stats: () => ({ enabled, running: inflight.size, attempted: attempted.size, lastAt, lastCode }),
    run: (task) => (enabled ? start(task) : Promise.resolve({ ok: false, code: "wake-disabled" })),
    cancel,
    close: () => {
      for (const taskId of Array.from(inflight.keys())) cancel(taskId);
    },
  };
}
