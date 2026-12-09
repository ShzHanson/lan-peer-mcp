#!/usr/bin/env node
// M6 三进程真联调（leader + member-a + member-b，三个真实的 `mcp/server.mjs` 进程，stdio JSON-RPC，
// 跨进程真实 HTTP）：
//   1. 建组 → a、b 分别入组并审批；
//   2. a 调 wg_leave（退出）→ 本地归档 + 清除，leader 侧 a 变 "left"；
//   3. leader 调 wg_transfer_leader(b) → b 变 leader（任务与资源一并过去），leader 降为 member；
//   4. 新 leader b 调 wg_disband（解散）→ 旧 leader 收到并本地清理，a 因为已退出不再被通知。
// 本地路径由脚本自己打印（证据），工具输出里没有任何绝对路径。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");

function startNode(label) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m6-node-" + label + "-"));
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

function listing(dir, pattern) {
  try {
    return fs.readdirSync(dir).filter((name) => pattern.test(name));
  } catch {
    return [];
  }
}

const leader = startNode("leader");
const a = startNode("member-a");
const b = startNode("member-b");
try {
  for (const node of [leader, a, b]) {
    const init = await node.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    if (init.result?.protocolVersion !== "2025-11-25") throw new Error("initialize failed on " + node.label);
  }

  // ① 建组 + 两个成员入组
  const created = await leader.call("wg_create", { projectName: "M6 组织操作 · 三进程联调" });
  const workGroupId = created.payload.workGroup.workGroupId;
  const leaderPort = (await leader.call("wg_status")).payload.transport.port;
  const leaderUrl = "http://127.0.0.1:" + leaderPort;
  console.log("leader  pid=" + leader.child.pid + " port=" + leaderPort + " stateDir=" + leader.stateDir);
  console.log("member-a pid=" + a.child.pid + " stateDir=" + a.stateDir);
  console.log("member-b pid=" + b.child.pid + " stateDir=" + b.stateDir);
  console.log("workGroupId=" + workGroupId);

  const joinedA = await a.call("wg_join", { code: created.payload.pairCode.code, endpoint: leaderUrl });
  const code2 = (await leader.call("wg_create", { projectName: "M6 组织操作 · 三进程联调" })).payload.pairCode.code;
  const joinedB = await b.call("wg_join", { code: code2, endpoint: leaderUrl });
  const aId = (await a.call("wg_status")).payload.identity.instanceId;
  const bId = (await b.call("wg_status")).payload.identity.instanceId;
  const leaderId = (await leader.call("wg_status")).payload.identity.instanceId;
  await leader.call("wg_approve", { peerId: aId });
  await leader.call("wg_approve", { peerId: bId });
  show("member-a wg_join", joinedA.text);
  show("member-b wg_join", { ok: joinedB.payload.ok, workGroupId: joinedB.payload.workGroup.workGroupId, role: joinedB.payload.workGroup.role });

  // 一段真实的工作：一件任务 + 一个 leader 自持资源
  await leader.call("wg_spawn", { peerId: aId, title: "写 M6", instruction: "三个组织操作", taskId: "m6-org" });
  const source = path.join(os.tmpdir(), "m6-org-owned-" + Date.now() + ".txt");
  fs.writeFileSync(source, "M6 leader-owned resource\n");
  const registered = await leader.call("wg_register_resource", { path: source });
  fs.rmSync(source, { force: true });

  // ② member-a 退出
  show("member-a wg_leave 返回值（原文）", (await a.call("wg_leave")).text);
  show("leader wg_status.workGroup.members（a 应为 left）", (await leader.call("wg_status")).payload.workGroup.members);
  console.log("member-a 本地 wg.json 还在吗 : " + fs.existsSync(path.join(a.stateDir, "wg.json")));
  console.log("member-a 的归档文件         : " + listing(a.stateDir, /^wg\.left-.*\.json$/).join(", "));

  // ③ 移交 leader 给 member-b
  show("leader wg_transfer_leader(b) 返回值（原文）", (await leader.call("wg_transfer_leader", { peerId: bId })).text);
  const bStatus = await b.call("wg_status");
  show("member-b wg_status.workGroup（role 应为 leader）", bStatus.payload.workGroup);
  show("member-b wg_catalog（旧 leader 登记的资源应随组过来）", (await b.call("wg_catalog")).payload);
  show("member-b wg_tasks（任务应随组过来）", (await b.call("wg_tasks")).payload.tasks.map((task) => ({ taskId: task.taskId, status: task.status })));
  const leaderStatusAfter = await leader.call("wg_status");
  show("旧 leader wg_status.workGroup（role 应为 member）", leaderStatusAfter.payload.workGroup);

  // ④ 新 leader 解散
  show("member-b wg_disband 返回值（原文）", (await b.call("wg_disband")).text);
  console.log("\n--- 本地证据（脚本自己打印，不在工具输出里）---");
  console.log("leader 快照文件             : " + listing(path.join(b.stateDir, "disbanded"), /.*\.json$/).join(", ") + " (在 member-b 的 stateDir/disbanded 下)");
  console.log("旧 leader 本地 wg.json 还在吗: " + fs.existsSync(path.join(leader.stateDir, "wg.json")));
  console.log("旧 leader 的归档文件        : " + listing(leader.stateDir, /^wg\.left-.*\.json$/).join(", "));
  console.log("旧 leader 的 disbanded.json : " + fs.readFileSync(path.join(leader.stateDir, "disbanded.json"), "utf8").trim());
  const finalLeader = await leader.call("wg_status");
  show("旧 leader 解散后的 wg_status.workGroup", finalLeader.payload.workGroup);
  show("新 leader（已解散）wg_status.workGroup", (await b.call("wg_status")).payload.workGroup);

  console.log("\nmember-b stderr 片段:");
  for (const line of b.stderr.slice(0, 6)) console.log("  " + line);
  console.log("\nRESULT: OK");
} finally {
  await close(b);
  await close(a);
  await close(leader);
}
