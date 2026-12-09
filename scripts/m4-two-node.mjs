#!/usr/bin/env node
// M4 双进程（这里是三个：leader + 两个成员）真联调。每个节点都是一个真实的
// `mcp/server.mjs` 进程，走 stdio JSON-RPC，跨进程走真实 HTTP：
//   A 登记一个真实文件 → leader 只回接口 + 令牌 → B 自己 GET 到 A 的 /v1/res/<id>
//   → B 落到自己的 downloads/<id> → sha256 与 A 的登记值一致。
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
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m4-node-" + label + "-"));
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
    return { text: reply.result.content[0].text, payload: JSON.parse(reply.result.content[0].text), isError: reply.result.isError === true };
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
const a = startNode("owner-a");
const b = startNode("requester-b");
try {
  for (const node of [leader, a, b]) {
    const init = await node.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    if (init.result?.protocolVersion !== "2025-11-25") throw new Error("initialize failed on " + node.label);
  }

  const created = await leader.call("wg_create", { projectName: "M4 双进程联调" });
  const leaderPort = (await leader.call("wg_status")).payload.transport.port;
  const leaderUrl = "http://127.0.0.1:" + leaderPort;
  console.log("leader pid=" + leader.child.pid + " port=" + leaderPort + " stateDir=" + leader.stateDir);
  console.log("owner  pid=" + a.child.pid + " stateDir=" + a.stateDir);
  console.log("asker  pid=" + b.child.pid + " stateDir=" + b.stateDir);

  const joinedA = await a.call("wg_join", { code: created.payload.pairCode.code, endpoint: leaderUrl });
  const code2 = await leader.call("wg_create", { projectName: "M4 双进程联调" });
  const joinedB = await b.call("wg_join", { code: code2.payload.pairCode.code, endpoint: leaderUrl });
  const aId = (await a.call("wg_status")).payload.identity.instanceId;
  const bId = (await b.call("wg_status")).payload.identity.instanceId;
  await leader.call("wg_approve", { peerId: aId });
  await leader.call("wg_approve", { peerId: bId });
  console.log("joined: A=" + joinedA.payload.joined + " B=" + joinedB.payload.joined);
  console.log("approved: ownerPeerId=" + aId + " requesterPeerId=" + bId);

  // A 登记一个真实文件（2048 字节随机 + 尾巴）
  const payload = Buffer.concat([Buffer.from("M4 real integration\n"), Buffer.alloc(2048, 0x41)]);
  const source = path.join(os.tmpdir(), "m4-demo-source-" + Date.now() + ".bin");
  fs.writeFileSync(source, payload);
  const expected = sha256(payload);
  show("A: wg_register_resource（原文）", (await a.call("wg_register_resource", { path: source })).text);

  const catalog = await leader.call("wg_catalog");
  const resourceId = catalog.payload.resources[0].resourceId;
  show("leader: wg_catalog（原文，注意无路径/无令牌）", catalog.text);

  show("B: wg_request_resource（原文）", (await b.call("wg_request_resource", { resourceId })).text);

  const downloaded = path.join(b.stateDir, "downloads", resourceId);
  const served = path.join(a.stateDir, "resources", resourceId);
  const bBytes = fs.readFileSync(downloaded);
  const aBytes = fs.readFileSync(served);
  console.log("\n--- B 侧校验（本地证据，不是工具输出）---");
  console.log("B 落地文件      : downloads/" + resourceId + "  bytes=" + bBytes.length);
  console.log("期望 sha256     : " + expected);
  console.log("A 提供方 sha256 : " + sha256(aBytes) + (sha256(aBytes) === expected ? "  ✔" : "  ✘"));
  console.log("B 落地 sha256   : " + sha256(bBytes) + (sha256(bBytes) === expected ? "  ✔" : "  ✘"));
  console.log("字节数一致      : " + (bBytes.length === payload.length && aBytes.length === payload.length));
  if (sha256(bBytes) !== expected) throw new Error("sha256 mismatch after download");

  // 再取一次：leader 会签发一枚新令牌，所以仍然成功 —— 一次性约束只针对同一把令牌
  // （同一把重放的 409 token-reused 由 test/resources.test.mjs ⑤ 直连证明）。
  const again = await b.call("wg_request_resource", { resourceId });
  console.log("\n--- 再取一次：新令牌 → 仍然成功（一次性只约束同一把令牌）---");
  console.log("再次取件 ok=" + again.payload.ok + " verified=" + again.payload.verified);
  console.log("\nA 进程 stderr 片段:");
  for (const line of a.stderr.slice(0, 4)) console.log("  " + line);
  console.log("\nRESULT: OK");
} finally {
  await close(b);
  await close(a);
  await close(leader);
}
