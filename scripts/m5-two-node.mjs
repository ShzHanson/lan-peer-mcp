#!/usr/bin/env node
// M5 双进程真联调（leader + 两个成员，三个真实的 `mcp/server.mjs` 进程，stdio JSON-RPC，
// 跨进程真实 HTTP）：
//   1. wg_summary 连续两次 → summaryText 逐字相同（确定性），并打印原文；
//   2. wg_stage_close → 快照落盘、archivedTasks 计数、两个成员逐个 delivered；
//   3. 在线成员侧 wg_status.lastStage 能看到阶段；
//   4. leader 自持资源：由成员取件并校验 sha256（修掉的 M4 边界①）。
// 本地路径由脚本自己打印（证据），工具输出里没有任何绝对路径。

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function startNode(label) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m5-node-" + label + "-"));
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      LAN_PEER_MCP_STATE_DIR: stateDir,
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
  const node = { label, stateDir, child, stderr, request };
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
const a = startNode("member-a");
const b = startNode("member-b");
try {
  for (const node of [leader, a, b]) {
    const init = await node.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    if (init.result?.protocolVersion !== "2025-11-25") throw new Error("initialize failed on " + node.label);
  }

  const created = await leader.call("wg_create", { projectName: "M5 收尾里程碑 · 双进程联调" });
  const leaderPort = (await leader.call("wg_status")).payload.transport.port;
  const leaderUrl = "http://127.0.0.1:" + leaderPort;
  console.log("leader pid=" + leader.child.pid + " port=" + leaderPort + " stateDir=" + leader.stateDir);
  console.log("member-a pid=" + a.child.pid + " stateDir=" + a.stateDir);
  console.log("member-b pid=" + b.child.pid + " stateDir=" + b.stateDir);

  await a.call("wg_join", { code: created.payload.pairCode.code, endpoint: leaderUrl });
  const code2 = (await leader.call("wg_create", { projectName: "M5 收尾里程碑 · 双进程联调" })).payload.pairCode.code;
  await b.call("wg_join", { code: code2, endpoint: leaderUrl });
  const aId = (await a.call("wg_status")).payload.identity.instanceId;
  const bId = (await b.call("wg_status")).payload.identity.instanceId;
  await leader.call("wg_approve", { peerId: aId });
  await leader.call("wg_approve", { peerId: bId });

  // 一段"真实开发"：派工 → 复命 → 修正 → 再派工
  await leader.call("wg_spawn", { peerId: aId, title: "写 wg_summary", instruction: "确定性清单，不调模型", taskId: "m5-summary" });
  await leader.call("wg_spawn", { peerId: bId, title: "写 wg_stage_close", instruction: "快照 + 广播", taskId: "m5-stage" });
  await a.call("wg_report", { taskId: "m5-summary", text: "完成：两次调用逐字相同" });
  await leader.call("wg_correct", { peerId: bId, taskId: "m5-stage", instruction: "广播要带 summaryText" });
  await leader.call("wg_spawn", { peerId: aId, title: "补文档", instruction: "README 工具表", taskId: "m5-docs" });

  // leader 自持资源（M4 边界① 修复后的路径）
  const payload = Buffer.concat([Buffer.from("M5 leader-owned\n"), Buffer.alloc(1024, 0x43)]);
  const source = path.join(os.tmpdir(), "m5-leader-owned-" + Date.now() + ".bin");
  fs.writeFileSync(source, payload);
  const expected = sha256(payload);
  await leader.call("wg_register_resource", { path: source });
  if (!fs.existsSync(source)) throw new Error("source vanished before registration finished");
  fs.unlinkSync(source);
  const catalog = await leader.call("wg_catalog");
  const ownId = catalog.payload.resources[0].resourceId;

  // ① wg_summary 两次 → 逐字相同
  const first = await leader.call("wg_summary");
  const second = await leader.call("wg_summary");
  show("leader: wg_summary summaryText（原文，脱敏：stateDir 从未出现）", first.payload.summaryText);
  console.log("\n两次 summaryText 逐字相同: " + (first.payload.summaryText === second.payload.summaryText));
  console.log("stats 两次相同           : " + (JSON.stringify(first.payload.stats) === JSON.stringify(second.payload.stats)));
  if (first.payload.summaryText !== second.payload.summaryText) throw new Error("wg_summary is not deterministic");

  // ② wg_stage_close
  const closed = await leader.call("wg_stage_close", { stageName: "阶段一", nextStage: "阶段二" });
  show("leader: wg_stage_close 返回值（原文）", closed.text);
  // 阶段名是给人看的（可以是中文），落盘的文件名是 slug 过的：<n>-<slug>.json。
  const stagesDir = path.join(leader.stateDir, "stages");
  const snapshotName = fs.readdirSync(stagesDir).sort()[0];
  const snapshot = JSON.parse(fs.readFileSync(path.join(stagesDir, snapshotName), "utf8"));
  console.log("快照文件                : stages/" + snapshotName);
  console.log("快照内容(index/name/archived/remaining): " + snapshot.index + " / " + snapshot.name + " / " + snapshot.archivedTasks + " / " + snapshot.remainingTasks);

  // ③ 成员侧 lastStage
  const aStatus = await a.call("wg_status");
  const bStatus = await b.call("wg_status");
  show("member-a: wg_status.workGroup.lastStage", aStatus.payload.workGroup.lastStage);
  show("member-b: wg_status.workGroup.lastStage", bStatus.payload.workGroup.lastStage);

  // ④ leader 自持资源由成员取件
  const fetched = await b.call("wg_request_resource", { resourceId: ownId });
  show("member-b: wg_request_resource（leader 自持资源）", fetched.text);
  const landed = path.join(b.stateDir, "downloads", ownId);
  const bBytes = fs.readFileSync(landed);
  const served = path.join(leader.stateDir, "resources", ownId);
  const lBytes = fs.readFileSync(served);
  console.log("\n--- 字节校验（本地证据，不是工具输出）---");
  console.log("期望 sha256     : " + expected);
  console.log("leader 提供方   : " + sha256(lBytes) + (sha256(lBytes) === expected ? "  ✔" : "  ✘"));
  console.log("member-b 落地   : " + sha256(bBytes) + (sha256(bBytes) === expected ? "  ✔" : "  ✘"));
  if (sha256(bBytes) !== expected) throw new Error("sha256 mismatch after leader-owned download");

  // ⑤ 收尾后摘要里出现 currentStage
  const afterClose = await leader.call("wg_summary");
  console.log("收尾后 stage 行         : " + afterClose.payload.summaryText.split("\n").find((line) => line.startsWith("stage: ")));
  console.log("收尾后任务行            : " + afterClose.payload.summaryText.split("\n").find((line) => line.startsWith("total=")));
  console.log("\nleader stderr 片段:");
  for (const line of leader.stderr.slice(0, 4)) console.log("  " + line);
  console.log("\nRESULT: OK");
} finally {
  await close(b);
  await close(a);
  await close(leader);
}
