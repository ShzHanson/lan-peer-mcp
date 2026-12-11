#!/usr/bin/env node
// M5.1 三进程真联调（leader + member-a + member-b，三个真实的 \`mcp/server.mjs\` 进程，
// stdio JSON-RPC，跨进程真实 HTTP）——离线成员补收「上一阶段已关闭」：
//   a. a/b 入组并审批；b 的进程随后退出（= 成员当时关着软件），leader 侧它变离线；
//   b. leader \`wg_stage_close\`：a 走在线广播（delivered:true），b 记 delivered:false，
//      阶段落在 leader 的 wg.json.closedStages（0.1.6 起为最近 8 个的有界数组，旧单值字段读入即迁移）；
//   c. b 用**同一个 stateDir** 重新拉起（= 成员恢复），它一启动就心跳，回包里带回阶段；
//   d. 打印 b 侧 wg_status.workGroup.lastStage、stages.jsonl 行数与原文、summaryText 落地文件，
//      并再等两轮心跳证明幂等（仍 1 行）。
// 本地路径由脚本自己打印（证据），工具输出里没有任何绝对路径。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startNode(label, stateDir = null) {
  const dir = stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m51-node-" + label + "-"));
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      LAN_PEER_MCP_STATE_DIR: dir,
      LAN_PEER_MCP_PORT: "0",
      LAN_PEER_MCP_HOST: "127.0.0.1",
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
  const node = { label, stateDir: dir, child, stderr, request };
  function request(method, params) {
    const id = nextId++;
    const frame = { jsonrpc: "2.0", id, method };
    if (params !== undefined) frame.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(label + ": timeout on " + method)), 30000);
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
    return {
      text: reply.result.content[0].text,
      payload: JSON.parse(reply.result.content[0].text),
      isError: reply.result.isError === true,
    };
  }
  node.call = call;
  return node;
}

async function stop(node, { keepState = false } = {}) {
  node.child.stdin.end();
  await new Promise((resolve) => node.child.on("close", resolve));
  if (!keepState) fs.rmSync(node.stateDir, { recursive: true, force: true });
}

function show(title, value) {
  console.log("\n--- " + title + " ---");
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

function stagesLog(stateDir) {
  const file = path.join(stateDir, "stages.jsonl");
  if (!fs.existsSync(file)) return null;
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

const leader = startNode("leader");
const a = startNode("member-a");
let b = startNode("member-b");
const bStateDir = b.stateDir;
try {
  for (const node of [leader, a, b]) {
    const init = await node.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    if (init.result?.protocolVersion !== "2025-11-25") throw new Error("initialize failed on " + node.label);
  }

  const created = await leader.call("wg_create", { projectName: "M5.1 离线成员补收阶段" });
  const leaderPort = (await leader.call("wg_status")).payload.transport.port;
  const leaderUrl = "http://127.0.0.1:" + leaderPort;
  console.log("leader   pid=" + leader.child.pid + " port=" + leaderPort + " stateDir=" + leader.stateDir);
  console.log("member-a pid=" + a.child.pid + " stateDir=" + a.stateDir);
  console.log("member-b pid=" + b.child.pid + " stateDir=" + b.stateDir);

  await a.call("wg_join", { code: created.payload.pairCode.code, endpoint: leaderUrl });
  const code2 = (await leader.call("wg_create", { projectName: "M5.1 离线成员补收阶段" })).payload.pairCode.code;
  await b.call("wg_join", { code: code2, endpoint: leaderUrl });
  const aId = (await a.call("wg_status")).payload.identity.instanceId;
  const bId = (await b.call("wg_status")).payload.identity.instanceId;
  await leader.call("wg_approve", { peerId: aId });
  await leader.call("wg_approve", { peerId: bId });
  await leader.call("wg_spawn", { peerId: aId, title: "写阶段补发", instruction: "挂在心跳回包上", taskId: "m51-a" });
  console.log("\n组内成员: a=" + aId + "  b=" + bId);

  // (a) b 关软件：进程退出（顺带发 wg/leave，leader 侧立即判离线），stateDir 保留。
  await stop(b, { keepState: true });
  b = null;
  const afterStop = await leader.call("wg_status");
  const bRow = afterStop.payload.workGroup.members.find((member) => member.peerId === bId);
  console.log("member-b 进程已退出 → leader 侧状态: " + bRow.status);

  // (b) leader 收尾：在线广播照旧发给 a，b 记 delivered:false，阶段留在 leader 上。
  const closed = await leader.call("wg_stage_close", { stageName: "阶段一", nextStage: "阶段二" });
  show("leader: wg_stage_close（原文）", closed.text);
  const wgState = JSON.parse(fs.readFileSync(path.join(leader.stateDir, "wg.json"), "utf8"));
  // 0.1.6 起 lastClosedStage 单值改为 closedStages 有界数组（最近 8 个）；旧状态文件仍可能带旧字段。
  const remembered = Array.isArray(wgState.closedStages)
    ? wgState.closedStages[wgState.closedStages.length - 1]
    : wgState.lastClosedStage;
  console.log(
    "leader wg.json closedStages(" + (Array.isArray(wgState.closedStages) ? wgState.closedStages.length : "旧单值") + "): 最新 index=" +
      remembered.index + " name=" + remembered.name +
      " closedAt=" + remembered.closedAt + " summaryBytes=" + Buffer.byteLength(remembered.summaryText, "utf8"),
  );
  console.log("member-b 此刻的 stages.jsonl: " + (stagesLog(bStateDir) === null ? "不存在（它什么都没收到）" : stagesLog(bStateDir)));

  // (c) b 恢复：同一 stateDir 重新拉起（同一 instanceId），启动即心跳，回包带回阶段。
  b = startNode("member-b", bStateDir);
  const initB = await b.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
  if (initB.result?.protocolVersion !== "2025-11-25") throw new Error("initialize failed on restarted member-b");
  console.log("member-b 重新拉起 pid=" + b.child.pid + " stateDir=" + b.stateDir + "（端口 0：新的监听端口，心跳走同一个 leader endpoint）");

  let lines = null;
  for (let attempt = 0; attempt < 40 && lines === null; attempt += 1) {
    await sleep(300);
    lines = stagesLog(bStateDir);
  }
  if (lines === null) throw new Error("member-b never replayed the closed stage");
  const bStatus = await b.call("wg_status");
  show("member-b: wg_status.workGroup.lastStage（补发后）", bStatus.payload.workGroup.lastStage);
  console.log("\n--- member-b: stages.jsonl 原文（" + lines.length + " 行）---");
  console.log(lines.join("\n"));
  const bStagesDir = path.join(bStateDir, "stages");
  const summaryNames = (fs.existsSync(bStagesDir) ? fs.readdirSync(bStagesDir) : [])
    .filter((name) => name.endsWith(".txt"))
    .sort();
  if (summaryNames.length !== 1) throw new Error("expected exactly one summary file, got " + summaryNames.length);
  const summaryFile = path.join(bStagesDir, summaryNames[0]);
  const summaryBytes = fs.readFileSync(summaryFile);
  console.log("\n--- member-b: stages/ 下的 summaryText 落地文件 ---");
  console.log("文件: stages/" + path.basename(summaryFile) + "  bytes=" + summaryBytes.length);
  console.log("内容与 leader 收尾那段逐字相同: " + (summaryBytes.toString("utf8") === remembered.summaryText));

  // (d) 幂等：再等两轮心跳（2s/次），行数必须仍是 1。
  const before = lines.length;
  await sleep(5000);
  const after = stagesLog(bStateDir) ?? [];
  console.log("\n再等两轮心跳后 stages.jsonl 行数: " + before + " → " + after.length + (after.length === before ? "（幂等 ✔）" : "（重复写入 ✘）"));
  const lastStageFinal = (await b.call("wg_status")).payload.workGroup.lastStage;
  console.log("member-b lastStage 仍然是: " + JSON.stringify(lastStageFinal));
  if (after.length !== before) throw new Error("replay is not idempotent");

  console.log("\nleader stderr 片段:");
  for (const line of leader.stderr.slice(0, 4)) console.log("  " + line);
  console.log("\nRESULT: OK");
} finally {
  if (b) await stop(b);
  await stop(a);
  await stop(leader);
  fs.rmSync(bStateDir, { recursive: true, force: true });
}
