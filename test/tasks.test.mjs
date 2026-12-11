// M3 任务流转闭环 + 三处 M2 加固的验收用例：
// 派工/取任务/复命/打断/修正，离线排队与上线补发，幂等复命，transport-unavailable，
// 以及"工具响应里不出现绝对路径"。

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { createChatStore } from "../lib/chat-store.mjs";
import { STATE_DIR_ENV, loadIdentity } from "../lib/identity.mjs";
import { TASKS_FILE_NAME } from "../lib/task-store.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { HEARTBEAT_TIMEOUT_MS, WG_FILE_NAME } from "../lib/workgroup.mjs";
import { HOST_ENV, PORT_ENV, createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");
const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];
const TOOL_ERROR_CODES = [
  "peer-unreachable",
  "peer-refused",
  "not-paired",
  "invalid-code",
  "transport-unavailable",
];

function tempStateDir(label) {
  return path.join(os.tmpdir(), `lan-peer-mcp-m3-${label}-${randomUUID()}`);
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

/** One MCP process = one peer server + one runtime, on an ephemeral loopback port. */
async function startNode({ label, clock = null } = {}) {
  const stateDir = tempStateDir(label);
  const now = clock ? () => clock.t : Date.now;
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({ identity, stateDir, now, log: () => {} });
  const peerServer = createPeerServer({
    identity,
    peerStore: wg.peerStore,
    pairCodeStore: wg.pairCodeStore,
    workGroupStore: wg.workGroup,
    taskStore: wg.taskStore,
    port: 0,
    host: "127.0.0.1",
    now,
    log: () => {},
  });
  const addr = await peerServer.listen();
  wg.setTransport({ listening: true, port: addr.port });
  // close() 读 node.peerServer 而不是闭包里的常量：用例可能重开一个同端口的 server（⑧）。
  const node = {
    stateDir,
    identity,
    wg,
    peerServer,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    ctx: { ...wg.context(), chatStore: createChatStore({ stateDir }) },
    close: async () => {
      wg.agent.stop();
      await node.peerServer.close();
      removeDir(stateDir);
    },
  };
  return node;
}

async function toolRaw(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return { result, text, payload: text === undefined ? null : JSON.parse(text) };
}

async function tool(node, name, args = {}) {
  return (await toolRaw(node, name, args)).payload;
}

async function groupOf(a, b, projectName = "M3 闭环") {
  const created = await tool(a, "wg_create", { projectName });
  const joined = await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
  const approved = await tool(a, "wg_approve", { peerId: b.identity.instanceId });
  return { created, joined, approved };
}

test("① 派工 → member wg_tasks 看得到 → wg_report → leader 侧 reported", async () => {
  const a = await startNode({ label: "spawn-a" });
  let b = null;
  try {
    b = await startNode({ label: "spawn-b" });
    await groupOf(a, b);

    const spawned = await tool(a, "wg_spawn", {
      peerId: b.identity.instanceId,
      title: "写登录页",
      instruction: "把登录页改成 React Hook Form，出一份 PR 草案。",
    });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.created, true);
    assert.equal(spawned.online, true, "刚入组并审批过的成员算在线");
    assert.equal(spawned.delivered, true, "在线时直接推到成员端");
    assert.equal(spawned.task.status, "assigned");
    assert.equal(spawned.task.attemptSeq, 1);
    assert.equal(spawned.task.assigneePeerId, b.identity.instanceId);
    assert.equal(spawned.task.title, "写登录页");
    const taskId = spawned.task.taskId;

    const queue = await tool(b, "wg_tasks");
    assert.equal(queue.ok, true);
    assert.equal(queue.role, "member");
    assert.equal(queue.synced, true);
    assert.equal(queue.count, 1);
    assert.equal(queue.tasks[0].taskId, taskId);
    assert.equal(queue.tasks[0].status, "assigned");
    assert.equal(queue.tasks[0].instruction, "把登录页改成 React Hook Form，出一份 PR 草案。");

    const reported = await tool(b, "wg_report", { taskId, text: "做完了，PR 在 drafts 里。" });
    assert.equal(reported.ok, true);
    assert.equal(reported.duplicate, false);
    assert.equal(reported.task.status, "reported");
    assert.equal(reported.task.report.text, "做完了，PR 在 drafts 里。");

    const statusA = await tool(a, "wg_status");
    assert.equal(statusA.tasks.total, 1);
    assert.equal(statusA.tasks.byStatus.reported, 1);
    assert.deepEqual(statusA.tasks.items[0].taskId, taskId);
    assert.equal(statusA.tasks.items[0].status, "reported");
    assert.equal(statusA.tasks.items[0].report.text, "做完了，PR 在 drafts 里。");

    const drained = await tool(b, "wg_tasks");
    assert.equal(drained.count, 0, "reported 之后成员待办空了");

    // 账本确实双写：leader 权威、member 镜像，两个文件各一份
    assert.equal(fs.existsSync(path.join(a.stateDir, TASKS_FILE_NAME)), true);
    const mirror = JSON.parse(fs.readFileSync(path.join(b.stateDir, TASKS_FILE_NAME), "utf8"));
    assert.equal(mirror.tasks[taskId].status, "reported");
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("② 离线派工记 pending（不判失败）；上线第一次心跳变 assigned，wg_tasks 取得到", async () => {
  const clock = { t: Date.now() };
  const a = await startNode({ label: "offline-a", clock });
  let b = null;
  try {
    b = await startNode({ label: "offline-b" });
    await groupOf(a, b);

    clock.t += HEARTBEAT_TIMEOUT_MS + 1;
    const offline = await tool(a, "wg_status");
    assert.equal(offline.workGroup.members[0].status, "offline", "6 秒没心跳即离线");

    const spawned = await tool(a, "wg_spawn", {
      peerId: b.identity.instanceId,
      title: "离线任务",
      instruction: "上线之后先做这个。",
    });
    assert.equal(spawned.ok, true, "成员离线不是派工失败");
    assert.equal(spawned.online, false);
    assert.equal(spawned.delivered, false);
    assert.equal(spawned.task.status, "pending", "离线期间只排队");
    const taskId = spawned.task.taskId;

    const leaderPending = await tool(a, "wg_status");
    assert.equal(leaderPending.tasks.byStatus.pending, 1);
    assert.equal(
      fs.existsSync(path.join(b.stateDir, TASKS_FILE_NAME)),
      false,
      "member 端镜像里此刻还什么都没有",
    );

    // 上线：第一次心跳就把补发的任务带回来
    const beat = await b.wg.agent.beat();
    assert.equal(beat.ok, true);
    assert.equal(beat.status, "active");
    assert.equal(beat.tasks.length, 1, "心跳回包带着补发的任务");
    assert.equal(beat.tasks[0].taskId, taskId);
    assert.equal(beat.tasks[0].status, "assigned");

    const afterBeat = await tool(a, "wg_status");
    assert.equal(afterBeat.tasks.byStatus.assigned, 1, "上线即 pending → assigned");
    assert.equal(afterBeat.tasks.byStatus.pending, undefined);

    const queue = await tool(b, "wg_tasks");
    assert.equal(queue.count, 1);
    assert.equal(queue.tasks[0].taskId, taskId);
    assert.equal(queue.tasks[0].status, "assigned");
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("③ wg_report 重复上报 → duplicate:true，leader 只记一次", async () => {
  const a = await startNode({ label: "dup-a" });
  let b = null;
  try {
    b = await startNode({ label: "dup-b" });
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "t", instruction: "i" });
    const taskId = spawned.task.taskId;

    const first = await tool(b, "wg_report", { taskId, text: "第一次复命" });
    assert.equal(first.ok, true);
    assert.equal(first.duplicate, false);
    const leaderFirst = (await tool(a, "wg_status")).tasks.items[0];

    const second = await tool(b, "wg_report", { taskId, text: "第一次复命（重发）" });
    assert.equal(second.ok, true);
    assert.equal(second.duplicate, true, "同一 (taskId, attemptSeq) 只认第一次");

    const leaderSecond = (await tool(a, "wg_status")).tasks.items[0];
    assert.equal(leaderSecond.updatedAt, leaderFirst.updatedAt, "重复上报不改 updatedAt");
    assert.equal(leaderSecond.report.at, leaderFirst.report.at, "重复上报不改 report.at");
    assert.equal(leaderSecond.report.text, "第一次复命", "重复上报不覆盖正文");
    assert.equal((await tool(a, "wg_status")).tasks.total, 1, "还是只有一条任务");

    const mirror = JSON.parse(fs.readFileSync(path.join(b.stateDir, TASKS_FILE_NAME), "utf8"));
    assert.deepEqual(Object.keys(mirror.tasks), [taskId], "member 镜像也只有一条");
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("④ wg_interrupt → member 侧状态 interrupted 且 wg_tasks 里可见", async () => {
  const a = await startNode({ label: "int-a" });
  let b = null;
  try {
    b = await startNode({ label: "int-b" });
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", {
      peerId: b.identity.instanceId,
      title: "改错方向的活",
      instruction: "把 Vite 换成 Webpack。",
    });
    const taskId = spawned.task.taskId;

    const interrupted = await tool(a, "wg_interrupt", { peerId: b.identity.instanceId, taskId, reason: "方向错了" });
    assert.equal(interrupted.ok, true);
    assert.equal(interrupted.delivered, true);
    assert.equal(interrupted.task.status, "interrupted");
    assert.equal(interrupted.task.interruptReason, "方向错了");

    const queue = await tool(b, "wg_tasks");
    assert.equal(queue.count, 1, "被打断的任务还在待办里，只是状态变了");
    assert.equal(queue.tasks[0].taskId, taskId);
    assert.equal(queue.tasks[0].status, "interrupted");
    assert.equal(queue.tasks[0].interruptReason, "方向错了");

    const mirror = JSON.parse(fs.readFileSync(path.join(b.stateDir, TASKS_FILE_NAME), "utf8"));
    assert.equal(mirror.tasks[taskId].status, "interrupted", "member 端镜像落了盘");
    assert.equal((await tool(a, "wg_status")).tasks.byStatus.interrupted, 1);
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("⑤ wg_correct → 追加 corrections、状态回 running、attemptSeq+1，且新尝试能正常复命", async () => {
  const a = await startNode({ label: "cor-a" });
  let b = null;
  try {
    b = await startNode({ label: "cor-b" });
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "t", instruction: "先做 A" });
    const taskId = spawned.task.taskId;
    await tool(a, "wg_interrupt", { peerId: b.identity.instanceId, taskId, reason: "停一下" });

    const corrected = await tool(a, "wg_correct", {
      peerId: b.identity.instanceId,
      taskId,
      instruction: "改成 B 方案，别碰 A。",
    });
    assert.equal(corrected.ok, true);
    assert.equal(corrected.delivered, true);
    assert.equal(corrected.task.status, "running", "被打断的任务被修正即恢复");
    assert.equal(corrected.task.attemptSeq, 2);
    assert.deepEqual(corrected.task.corrections.map((entry) => entry.text), ["改成 B 方案，别碰 A。"]);
    assert.equal(corrected.task.instruction, "先做 A", "原指令保留在历史里，改动在 corrections");

    const queue = await tool(b, "wg_tasks");
    assert.equal(queue.count, 1);
    assert.equal(queue.tasks[0].status, "running");
    assert.equal(queue.tasks[0].attemptSeq, 2);
    assert.equal(queue.tasks[0].corrections.length, 1);
    assert.equal(queue.tasks[0].corrections[0].text, "改成 B 方案，别碰 A。");

    const reported = await tool(b, "wg_report", { taskId, text: "按 B 方案做完了" });
    assert.equal(reported.ok, true);
    assert.equal(reported.duplicate, false, "新一次尝试的复命是新的，不是重复");
    assert.equal(reported.task.attemptSeq, 2);
    const statusA = await tool(a, "wg_status");
    assert.equal(statusA.tasks.items[0].status, "reported");
    assert.equal(statusA.tasks.items[0].report.text, "按 B 方案做完了");
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("⑥ 端口被占 → wg_create/wg_join/wg_invite 回 transport-unavailable，wg_status.transport 说明原因", async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const takenPort = blocker.address().port;
  const stateDir = tempStateDir("blocked");
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({ identity, stateDir, log: () => {} });
  const peerServer = createPeerServer({
    identity,
    peerStore: wg.peerStore,
    pairCodeStore: wg.pairCodeStore,
    workGroupStore: wg.workGroup,
    taskStore: wg.taskStore,
    port: takenPort,
    host: "127.0.0.1",
    log: () => {},
  });
  try {
    let failure = null;
    try {
      await peerServer.listen();
    } catch (err) {
      failure = err;
    }
    assert.ok(failure, "端口被占必须抛出来，不许静默");
    assert.equal(failure.code, "EADDRINUSE");
    wg.setTransport({ listening: false, port: takenPort, reason: failure.code });
    wg.workGroup.create({ projectName: "blocked", instanceId: identity.instanceId, name: identity.displayName });

    const node = { ctx: { ...wg.context(), chatStore: createChatStore({ stateDir }) } };
    const status = await tool(node, "wg_status");
    assert.deepEqual(status.transport, { listening: false, port: takenPort, reason: "EADDRINUSE" });

    for (const [name, args] of [
      ["wg_create", { projectName: "另一个组" }],
      ["wg_invite", { peerId: randomUUID() }],
      ["wg_join", { code: "123456", endpoint: "http://127.0.0.1:9" }],
    ]) {
      const { result, payload } = await toolRaw(node, name, args);
      assert.equal(result.isError, true, `${name} 必须看起来就是失败`);
      assert.equal(payload.ok, false);
      assert.equal(payload.code, "transport-unavailable", `${name} 的码`);
      assert.equal(TOOL_ERROR_CODES.includes(payload.code), true, "码必须来自固定词表");
      assert.equal(typeof payload.message, "string");
      assert.equal(payload.message.includes("not listening"), true);
    }

    // 视图型 wg_join（无参）不碰网络，不需要监听口
    const view = await tool(node, "wg_join");
    assert.equal(view.ok, true);
    assert.equal(view.joined, false);
    assert.equal(view.workGroup.role, "leader");

    // 监听正常时同一个 wg_create 不会报 transport-unavailable
    const healthy = await startNode({ label: "healthy" });
    try {
      const created = await tool(healthy, "wg_create", { projectName: "正常的组" });
      assert.equal(created.ok, true);
      assert.equal(created.workGroup.role, "leader");
    } finally {
      await healthy.close();
    }
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    removeDir(stateDir);
  }
});

test("⑥b 真 MCP 进程：端口被占时 stdio 面照常服务，wg_create 回 transport-unavailable", async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const takenPort = blocker.address().port;
  const stateDir = tempStateDir("blocked-stdio");
  try {
    const { code, stdout, stderr } = await replay(
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wg_status", arguments: {} } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wg_create", arguments: { projectName: "x" } } },
      ],
      stateDir,
      { [HOST_ENV]: "127.0.0.1", [PORT_ENV]: String(takenPort) },
    );
    assert.equal(code, 0);
    const frames = stdout
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      frames.map((frame) => frame.id),
      [1, 2, 3],
    );
    const status = JSON.parse(frames[1].result.content[0].text);
    assert.equal(status.transport.listening, false);
    assert.equal(status.transport.port, takenPort);
    assert.equal(status.transport.reason, "EADDRINUSE");
    assert.equal(frames[2].result.isError, true);
    assert.equal(JSON.parse(frames[2].result.content[0].text).code, "transport-unavailable");
    assert.equal(stderr.includes("peer transport unavailable"), true, "原因也要进 stderr 日志");
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    removeDir(stateDir);
  }
});

test("⑦ M3 工具响应里不出现绝对路径（沿用 M1/M2 的正则）", async () => {
  const a = await startNode({ label: "path-a" });
  let b = null;
  const texts = [];
  try {
    b = await startNode({ label: "path-b" });
    await groupOf(a, b);
    const spawned = await toolRaw(a, "wg_spawn", { peerId: b.identity.instanceId, title: "t", instruction: "i" });
    texts.push(spawned.text);
    const taskId = spawned.payload.task.taskId;
    for (const [node, name, args] of [
      [b, "wg_tasks", {}],
      [b, "wg_report", { taskId, text: "done" }],
      [a, "wg_interrupt", { peerId: b.identity.instanceId, taskId, reason: "看看" }],
      [a, "wg_correct", { peerId: b.identity.instanceId, taskId, instruction: "再改一次" }],
      [b, "wg_tasks", {}],
      [a, "wg_status", {}],
      [b, "wg_status", {}],
    ]) {
      const out = await toolRaw(node, name, args);
      assert.equal(out.result.error, undefined, `${name} 不该抛 JSON-RPC 错误`);
      texts.push(out.text);
    }
    for (const text of texts) {
      for (const pattern of NO_PATH) {
        assert.equal(pattern.test(text), false, `路径模式 ${pattern} 出现在响应里: ${text}`);
      }
      for (const forbidden of [a.stateDir, b.stateDir, os.tmpdir(), WG_FILE_NAME, TASKS_FILE_NAME]) {
        assert.equal(text.includes(forbidden), false, `${forbidden} 泄漏进工具响应`);
      }
    }
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("⑧ 复命送不到 → 回 peer-unreachable 并留本地草稿；leader 回来后 wg_tasks 重发，只记一次", async () => {
  const a = await startNode({ label: "resend-a" });
  let b = null;
  try {
    b = await startNode({ label: "resend-b" });
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "t", instruction: "i" });
    const taskId = spawned.task.taskId;
    await tool(b, "wg_tasks");

    // leader 端下线：复命送不出去
    await a.peerServer.close();
    const failed = await toolRaw(b, "wg_report", { taskId, text: "离线时写的复命" });
    assert.equal(failed.result.isError, true);
    assert.equal(failed.payload.code, "peer-unreachable");
    assert.equal(failed.payload.ok, false);
    const draft = JSON.parse(fs.readFileSync(path.join(b.stateDir, TASKS_FILE_NAME), "utf8"));
    assert.equal(draft.tasks[taskId].report.text, "离线时写的复命", "草稿落在本地镜像里");
    assert.equal(draft.tasks[taskId].reportSyncedAt, null, "没送达就是没送达");

    // leader 回来（同一个工作组的账本，同一个端口）
    const revived = createPeerServer({
      identity: a.identity,
      peerStore: a.wg.peerStore,
      pairCodeStore: a.wg.pairCodeStore,
      workGroupStore: a.wg.workGroup,
      taskStore: a.wg.taskStore,
      port: a.port,
      host: "127.0.0.1",
      log: () => {},
    });
    await revived.listen();
    a.peerServer = revived;

    const synced = await tool(b, "wg_tasks");
    assert.equal(synced.ok, true);
    assert.equal(synced.resent, 1, "上线后的第一次 wg_tasks 把没送达的复命补上");
    const leaderView = await tool(a, "wg_status");
    assert.equal(leaderView.tasks.items[0].status, "reported");
    assert.equal(leaderView.tasks.items[0].report.text, "离线时写的复命");
    assert.equal(leaderView.tasks.total, 1);

    const again = await tool(b, "wg_tasks");
    assert.equal(again.resent, 0, "已经送达的不再重发");
    assert.equal((await tool(a, "wg_status")).tasks.total, 1, "重发没有多出第二条任务");
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("⑩ correction 与在途复命竞态：越过草稿所属 attempt 后草稿不再重发，新 attempt 回到待办并照常复命", async () => {
  const a = await startNode({ label: "race-a" });
  let b = null;
  try {
    b = await startNode({ label: "race-b" });
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "t", instruction: "先做 A" });
    const taskId = spawned.task.taskId;
    await tool(b, "wg_tasks");

    // leader 下线：成员的复命送不出去，落成本地草稿（attempt 1）
    await a.peerServer.close();
    const failed = await toolRaw(b, "wg_report", { taskId, text: "A 方案做完了" });
    assert.equal(failed.payload.ok, false);
    assert.equal(failed.payload.code, "peer-unreachable");
    const draft = JSON.parse(fs.readFileSync(path.join(b.stateDir, TASKS_FILE_NAME), "utf8"));
    assert.equal(draft.tasks[taskId].reportSyncedAt, null, "草稿在本地等着重发");

    // leader 回来之前先修正：attempt 2 开启（成员此刻不可达，push 落空但不阻塞修正本身）
    const corrected = await tool(a, "wg_correct", { peerId: b.identity.instanceId, taskId, instruction: "改成 B 方案" });
    assert.equal(corrected.ok, true);
    assert.equal(corrected.task.attemptSeq, 2);

    // leader 回来（同一个工作组、同一个端口）
    const revived = createPeerServer({
      identity: a.identity,
      peerStore: a.wg.peerStore,
      pairCodeStore: a.wg.pairCodeStore,
      workGroupStore: a.wg.workGroup,
      taskStore: a.wg.taskStore,
      port: a.port,
      host: "127.0.0.1",
      log: () => {},
    });
    await revived.listen();
    a.peerServer = revived;

    // 上线第一次 wg_tasks：旧 attempt 的草稿重发必被 stale-attempt 拒绝，不许再发；
    // correction 打开的新 attempt 必须回到待办（纠正=重做），而不是被旧草稿钉在 reported 上。
    const synced = await tool(b, "wg_tasks");
    assert.equal(synced.ok, true);
    assert.equal(synced.resent, 0, "旧 attempt 的草稿重发必被拒，不许再发");
    assert.equal(synced.count, 1, "correction 让任务回到待办");
    assert.equal(synced.tasks[0].attemptSeq, 2);
    assert.equal(synced.tasks[0].status, "running");
    const mirror = JSON.parse(fs.readFileSync(path.join(b.stateDir, TASKS_FILE_NAME), "utf8"));
    assert.equal(mirror.tasks[taskId].report, null, "越过草稿所属 attempt 的 correction 丢掉注定 stale 的草稿");
    assert.equal(mirror.tasks[taskId].status, "running");

    // 成员按新 attempt 复命，leader 收下
    const reported = await tool(b, "wg_report", { taskId, text: "按 B 方案做完了" });
    assert.equal(reported.ok, true);
    assert.equal(reported.task.attemptSeq, 2);
    const leaderView = await tool(a, "wg_status");
    assert.equal(leaderView.tasks.items[0].status, "reported");
    assert.equal(leaderView.tasks.items[0].report.text, "按 B 方案做完了");

    // 再拉一轮：草稿没有还魂，待办也是空的
    const again = await tool(b, "wg_tasks");
    assert.equal(again.resent, 0);
    assert.equal(again.count, 0);
  } finally {
    if (b) await b.close();
    await a.close();
  }
});

test("⑨ wg_invite 的对外失败带稳定码：not-paired / peer-unreachable（不再是 -32603）", async () => {
  const a = await startNode({ label: "invite-code-a" });
  try {
    await tool(a, "wg_create", { projectName: "码表" });

    const notPaired = await toolRaw(a, "wg_invite", { peerId: randomUUID() });
    assert.equal(notPaired.result.isError, true, "MCP 层是 isError 的内容，不是抛 -32603");
    assert.equal(notPaired.result.error, undefined);
    assert.equal(notPaired.payload.ok, false);
    assert.equal(notPaired.payload.code, "not-paired");

    const deadPeerId = randomUUID();
    a.wg.peerStore.upsert({
      peerId: deadPeerId,
      name: "dead-peer",
      endpoint: "http://127.0.0.1:9",
      outboundSecret: "s".repeat(32),
      inboundSecret: "t".repeat(32),
    });
    const unreachable = await toolRaw(a, "wg_invite", { peerId: deadPeerId });
    assert.equal(unreachable.result.isError, true);
    assert.equal(unreachable.payload.code, "peer-unreachable");
    assert.equal(TOOL_ERROR_CODES.includes(unreachable.payload.code), true);
  } finally {
    await a.close();
  }
});

// --- helpers that need to live below the tests ---

function replay(requests, stateDir, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, [STATE_DIR_ENV]: stateDir, ...extraEnv },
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
