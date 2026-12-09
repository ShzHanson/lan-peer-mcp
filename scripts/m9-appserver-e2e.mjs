#!/usr/bin/env node
// M9 真联调：两个真实 `mcp/server.mjs` 进程 + 一个真实 ZCode app-server 会话。
//
//   leader(pip) ──wg_spawn(第一条)──► member(pip) ──session/create + session/send──► zcode app-server
//   leader(pip) ──wg_spawn(第二条)──► member(pip) ──session/send（同一个 sessionId）──► 同一个会话
//
// 与被测行为对应的三条：两个连续任务复用同一会话；两次复命都自动落地；全程无人干预。
//
// 用法：node scripts/m9-appserver-e2e.mjs
//   ZCODE_HOME                  ZCode 安装根，默认 D:\Software\Zcode
//   ZCODE_WAKE_CWD              会话工作目录，默认 %USERPROFILE%\.zcode\workspace\default
//   ZCODE_WAKE_TIMEOUT_MS       单次唤醒超时，默认 300000（真跑一条 prompt 通常 10~60 秒）
//   M9_MODEL                    providerId/modelId，默认 deepseek/deepseek-flash
//   M9_REASONING                reasoningLevel，默认 high（该模型必须要，否则 turn.failed）
//   M9_PROVIDER_CONFIG          个人 provider 配置，默认 %USERPROFILE%\.zcode\v2\provider_config.json
//
// 关于 provider 配置（实测，不是推测）：`zcode app-server --stdio` 只带内置账号 provider，
// 一条 provider_config.json 里 enabled:false 的 provider 在 Registry 里查不到模型，会话能建、
// 指令一发就是 turn.failed "Select a model before continuing"。所以本脚本读到的配置若把
// provider 全关着，会在临时目录里写一份 enabled:true 的副本给 app-server 用（绝不改 ~/.zcode）。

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
const MODEL = process.env.M9_MODEL || "deepseek/deepseek-flash";
const REASONING = process.env.M9_REASONING || "high";
const PROVIDER_CONFIG = process.env.M9_PROVIDER_CONFIG || path.join(os.homedir(), ".zcode", "v2", "provider_config.json");

if (!fs.existsSync(ZCODE_CLI)) {
  console.error("找不到 ZCode CLI：" + ZCODE_CLI + "（用 ZCODE_HOME 指定安装根）");
  process.exit(2);
}
if (!fs.existsSync(WAKE_CWD)) {
  console.error("找不到唤醒工作目录：" + WAKE_CWD + "（用 ZCODE_WAKE_CWD 指定）");
  process.exit(2);
}

/** app-server 只认"已启用"的 provider：读到的全关着就写一份临时副本（不改原文件）。 */
function providerConfigForWakeServer() {
  if (!fs.existsSync(PROVIDER_CONFIG)) {
    console.error("找不到个人 provider 配置：" + PROVIDER_CONFIG + "（用 M9_PROVIDER_CONFIG 指定）");
    process.exit(2);
  }
  const config = JSON.parse(fs.readFileSync(PROVIDER_CONFIG, "utf8"));
  const rules = config?.config?.providerConfigRules?.providerRules ?? [];
  const wanted = MODEL.split("/")[0];
  const target = rules.find((rule) => rule.providerId === wanted);
  if (!target) {
    console.error("provider 配置里没有 " + wanted + "（用 M9_MODEL / M9_PROVIDER_CONFIG 指定）");
    process.exit(2);
  }
  if (target.enabled === true) return { path: PROVIDER_CONFIG, madeCopy: false };
  target.enabled = true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m9-provider-"));
  const copy = path.join(dir, "provider_config.json");
  fs.writeFileSync(copy, JSON.stringify(config, null, 1), "utf8");
  return { path: copy, madeCopy: true, dir };
}

function startNode(label, extraEnv = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m9-" + label + "-"));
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
    for (const line of String(chunk).split("\n")) if (line.trim() !== "") stderr.push(line);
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

async function waitForReported(leader, startedAt, expected, timeoutMs = 5 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  let view = null;
  while (Date.now() < deadline) {
    view = (await leader.call("wg_status")).payload;
    if ((view.tasks.byStatus.reported ?? 0) >= expected) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return { view, elapsedMs: Date.now() - startedAt };
}

const provider = providerConfigForWakeServer();
const leader = startNode("leader");
const member = startNode("member", {
  LAN_PEER_MCP_WAKE_CLI: ZCODE_CLI,
  LAN_PEER_MCP_WAKE_CWD: WAKE_CWD,
  LAN_PEER_MCP_WAKE_CHANNEL: "appserver",
  LAN_PEER_MCP_WAKE_TIMEOUT_MS: WAKE_TIMEOUT_MS,
  LAN_PEER_MCP_WAKE_MODEL: MODEL,
  LAN_PEER_MCP_WAKE_REASONING: REASONING,
  LAN_PEER_MCP_WAKE_PROVIDER_CONFIG: provider.path,
});

try {
  for (const node of [leader, member]) {
    const init = await node.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    if (init.result?.protocolVersion !== "2025-11-25") throw new Error("initialize failed on " + node.label);
  }

  const created = await leader.call("wg_create", { projectName: "M9 app-server 联调" });
  const leaderPort = (await leader.call("wg_status")).payload.transport.port;
  const leaderUrl = "http://127.0.0.1:" + leaderPort;
  console.log("leader pid=" + leader.child.pid + " port=" + leaderPort);
  console.log("member pid=" + member.child.pid);
  console.log("wake    channel=appserver cli=" + ZCODE_CLI);
  console.log("wake    cwd=" + WAKE_CWD + "  model=" + MODEL + "  reasoning=" + REASONING);
  console.log("wake    provider_config=" + provider.path + (provider.madeCopy ? "（临时副本：原文件里该 provider 是关闭的）" : ""));

  await member.call("wg_join", { code: created.payload.pairCode.code, endpoint: leaderUrl });
  const memberId = (await member.call("wg_status")).payload.identity.instanceId;
  await leader.call("wg_approve", { peerId: memberId });

  const memberWake = (await member.call("wg_status")).payload.wake;
  show("member: wg_status.wake（启用状态，无路径）", memberWake);
  if (memberWake.enabled !== true) throw new Error("member 侧唤醒器没启用，检查 LAN_PEER_MCP_WAKE_* 环境变量");
  if (memberWake.channel !== "appserver") throw new Error("通道不是 appserver：" + String(memberWake.channel));

  // ---- 第一条任务 ----
  const firstStarted = Date.now();
  const first = await leader.call("wg_spawn", {
    peerId: memberId,
    title: "M9 第一轮：记住一个数字",
    instruction: "记住这个数字：417。只回复两个字：收到",
  });
  show("leader: wg_spawn 第一条（此刻没有任何人在敲字）", { delivered: first.payload.delivered, status: first.payload.task.status });
  const firstDone = await waitForReported(leader, firstStarted, 1);
  const firstTask = firstDone.view.tasks.items.find((task) => task.taskId === first.payload.task.taskId);
  show("leader: 第一轮复命", {
    status: firstTask?.status,
    elapsedSeconds: Math.round(firstDone.elapsedMs / 1000),
    report: String(firstTask?.report?.text ?? "(空)").slice(0, 200),
  });

  // ---- 第二条任务：同一个会话里接着说 ----
  const secondStarted = Date.now();
  const second = await leader.call("wg_spawn", {
    peerId: memberId,
    title: "M9 第二轮：接着聊",
    instruction: "我刚才让你记住的数字是多少？只回复那个数字",
  });
  show("leader: wg_spawn 第二条（同一会话的第二轮）", { delivered: second.payload.delivered, status: second.payload.task.status });
  const secondDone = await waitForReported(leader, secondStarted, 2);
  const secondTask = secondDone.view.tasks.items.find((task) => task.taskId === second.payload.task.taskId);
  show("leader: 第二轮复命", {
    status: secondTask?.status,
    elapsedSeconds: Math.round(secondDone.elapsedMs / 1000),
    report: String(secondTask?.report?.text ?? "(空)").slice(0, 200),
  });

  // ---- 会话复用证据：成员 stderr 只该有一条 session ready ----
  const readyLines = member.stderr.filter((line) => line.includes("app-server session ready"));
  const sessionIds = readyLines.map((line) => (/id=(\S+)/u.exec(line) ?? [])[1]).filter(Boolean);
  const wakeView = (await member.call("wg_status")).payload.wake;
  show("member: wg_status.wake（两轮之后）", wakeView);
  console.log("\n--- 会话复用 ---");
  console.log("session/create 次数 : " + readyLines.length + (readyLines.length === 1 ? "  ✔ 只建了一次会话" : "  ✘"));
  console.log("sessionId           : " + (sessionIds[0] ?? "(未知)"));
  console.log("hasSession          : " + String(wakeView.hasSession));

  console.log("\n--- 结论 ---");
  const ok =
    firstTask?.status === "reported" &&
    secondTask?.status === "reported" &&
    readyLines.length === 1 &&
    String(firstTask?.report?.text ?? "") !== "";
  console.log("两轮复命     : " + String(firstTask?.status) + " / " + String(secondTask?.status) + (ok ? "  ✔" : "  ✘"));
  console.log("第一轮正文   : " + String(firstTask?.report?.text ?? "(空)").slice(0, 120));
  console.log("第二轮正文   : " + String(secondTask?.report?.text ?? "(空)").slice(0, 120));
  console.log("同一会话     : " + (readyLines.length === 1 ? "是 ✔" : "否 ✘"));
  console.log("耗时         : " + Math.round(firstDone.elapsedMs / 1000) + "s + " + Math.round(secondDone.elapsedMs / 1000) + "s");

  const interesting = member.stderr.filter((line) => line.includes("app-server") || line.includes("wake"));
  console.log("\n--- member stderr 里与 wake/app-server 有关的行 ---");
  console.log(interesting.length === 0 ? "(无)" : interesting.slice(-10).join("\n"));

  if (!ok) process.exitCode = 1;
} finally {
  await close(leader);
  await close(member);
  if (provider.madeCopy && provider.dir) fs.rmSync(provider.dir, { recursive: true, force: true });
}
