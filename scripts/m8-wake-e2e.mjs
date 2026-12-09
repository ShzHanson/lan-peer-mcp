#!/usr/bin/env node
// M8 真联调：两个真实 `mcp/server.mjs` 进程 + 一个真实 ZCode CLI。
//
//   leader(pip) ──wg_spawn("你好")──► member(pip) ──spawn──► zcode -p "你好" --json
//                                                        ◄── { sessionId, response }
//   leader 侧看到 reported：无人干预，握手完成。
//
// 与被测行为对应的三条：任务到达 → 自动唤醒 → 自动复命；期间没有任何人敲字。
//
// 用法：node scripts/m8-wake-e2e.mjs
//   ZCODE_HOME      ZCode 安装根，默认 D:\Software\Zcode
//   ZCODE_WAKE_CWD  唤起的会话工作目录，默认 %USERPROFILE%\.zcode\workspace\default
//   ZCODE_WAKE_TIMEOUT_MS  默认 300000（真跑一条 prompt 通常 10~40 秒）

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");
const ZCODE_HOME = process.env.ZCODE_HOME || "D:\\Software\\Zcode";
const ZCODE_CLI = path.join(ZCODE_HOME, "resources", "glm", "zcode.cjs");
const WAKE_CWD = process.env.ZCODE_WAKE_CWD || path.join(os.homedir(), ".zcode", "workspace", "default");
const WAKE_TIMEOUT_MS = process.env.ZCODE_WAKE_TIMEOUT_MS || "300000";

if (!fs.existsSync(ZCODE_CLI)) {
  console.error("找不到 ZCode CLI：" + ZCODE_CLI + "（用 ZCODE_HOME 指定安装根）");
  process.exit(2);
}
if (!fs.existsSync(WAKE_CWD)) {
  console.error("找不到唤醒工作目录：" + WAKE_CWD + "（用 ZCODE_WAKE_CWD 指定）");
  process.exit(2);
}

function startNode(label, extraEnv = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m8-" + label + "-"));
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      LAN_PEER_MCP_STATE_DIR: stateDir,
      LAN_PEER_MCP_PORT: "0",
      LAN_PEER_MCP_HOST: "127.0.0.1",
      ...extraEnv,
    },
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const stderr = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    for (const line of chunk.split("\n")) if (line.trim() !== "") stderr.push(line);
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (line.trim() === "") continue;
      const frame = JSON.parse(line);
      const waiter = pending.get(frame.id);
      if (waiter) {
        pending.delete(frame.id);
        waiter(frame);
      }
    }
  });
  function request(method, params) {
    const id = nextId++;
    const frame = { jsonrpc: "2.0", id, method };
    if (params !== undefined) frame.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(label + ": timeout on " + method)), 60000);
      pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      child.stdin.write(JSON.stringify(frame) + "\n");
    });
  }
  async function call(name, args = {}) {
    const reply = await request("tools/call", { name, arguments: args });
    if (reply.error) throw new Error(label + " " + name + ": " + JSON.stringify(reply.error));
    return { text: reply.result.content[0].text, payload: JSON.parse(reply.result.content[0].text) };
  }
  return { label, stateDir, child, stderr, request, call };
}

async function close(node) {
  node.child.stdin.end();
  await new Promise((resolve) => node.child.on("close", resolve));
  fs.rmSync(node.stateDir, { recursive: true, force: true });
}

function show(title, value) {
  console.log("\n--- " + title + " ---");
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

const leader = startNode("leader");
const member = startNode("member", {
  LAN_PEER_MCP_WAKE_CLI: ZCODE_CLI,
  LAN_PEER_MCP_WAKE_CWD: WAKE_CWD,
  LAN_PEER_MCP_WAKE_TIMEOUT_MS: WAKE_TIMEOUT_MS,
});

try {
  for (const node of [leader, member]) {
    const init = await node.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    if (init.result?.protocolVersion !== "2025-11-25") throw new Error("initialize failed on " + node.label);
  }

  const created = await leader.call("wg_create", { projectName: "M8 唤醒联调" });
  const leaderPort = (await leader.call("wg_status")).payload.transport.port;
  const leaderUrl = "http://127.0.0.1:" + leaderPort;
  console.log("leader pid=" + leader.child.pid + " port=" + leaderPort + " stateDir=" + leader.stateDir);
  console.log("member pid=" + member.child.pid + " stateDir=" + member.stateDir);
  console.log("wake    cli=" + ZCODE_CLI);
  console.log("wake    cwd=" + WAKE_CWD);

  await member.call("wg_join", { code: created.payload.pairCode.code, endpoint: leaderUrl });
  const memberId = (await member.call("wg_status")).payload.identity.instanceId;
  await leader.call("wg_approve", { peerId: memberId });

  const memberWake = (await member.call("wg_status")).payload.wake;
  show("member: wg_status.wake（启用状态，无路径）", memberWake);
  if (memberWake.enabled !== true) throw new Error("member 侧唤醒器没启用，检查 LAN_PEER_MCP_WAKE_* 环境变量");

  const started = Date.now();
  const spawned = await leader.call("wg_spawn", {
    peerId: memberId,
    title: "M8 握手：你好",
    instruction: "你好",
  });
  show("leader: wg_spawn（派工，此刻 no one is typing anywhere）", { delivered: spawned.payload.delivered, status: spawned.payload.task.status });

  let view = null;
  const deadline = started + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    const status = await leader.call("wg_status");
    view = status.payload;
    if ((view.tasks.byStatus.reported ?? 0) > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  const elapsed = Math.round((Date.now() - started) / 1000);
  show("leader: wg_status.tasks（最终）", view.tasks.byStatus);
  const task = view.tasks.items[0];
  console.log("\n--- 结论 ---");
  console.log("复命状态   : " + task.status + (task.status === "reported" ? "  ✔" : "  ✘"));
  console.log("耗时       : " + elapsed + " s（含一条真实模型调用）");
  console.log("复命正文   : " + String(task.report?.text ?? "(空)").slice(0, 300));
  show("member: wg_status.wake（跑完之后）", (await member.call("wg_status")).payload.wake);

  const wakeLogs = member.stderr.filter((line) => line.includes("wake"));
  console.log("\n--- member stderr 里与 wake 有关的行（日志只走 stderr）---");
  console.log(wakeLogs.length === 0 ? "(无)" : wakeLogs.slice(-8).join("\n"));

  if (task.status !== "reported") process.exitCode = 1;
} finally {
  await close(leader);
  await close(member);
}
