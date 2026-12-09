// M5 真人接口的验收用例：wg_summary（确定性清单，不调模型）+ wg_stage_close（阶段收尾）。
// 覆盖：① 同一状态两次调用逐字相等；② 摘要里没有路径 / 令牌 / 正文全文；
// ③ 收尾写出 <stateDir>/stages/<n>-<name>.json 且 archivedTasks 计数正确、任务进历史不删；
// ④ 广播：在线成员收到并能在 wg_status 里看到 lastStage，离线成员记 delivered:false 而收尾仍成功。

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { STAGES_DIR_NAME, STAGES_LOG_FILE_NAME, slugFor } from "../lib/stage-store.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { TASKS_FILE_NAME } from "../lib/task-store.mjs";
import { WG_FILE_NAME } from "../lib/workgroup.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m5-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

/** One MCP process = one peer server + one runtime (leader and member halves both wired). */
async function startNode({ label } = {}) {
  const stateDir = tempDir(label);
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({ identity, stateDir, log: () => {} });
  const peerServer = createPeerServer({
    identity,
    peerStore: wg.peerStore,
    pairCodeStore: wg.pairCodeStore,
    workGroupStore: wg.workGroup,
    taskStore: wg.taskStore,
    resourceStore: wg.resourceStore,
    resourceIndex: wg.resourceIndex,
    tokenUses: wg.tokenUses,
    stageStore: wg.stages,
    port: 0,
    host: "127.0.0.1",
    log: () => {},
  });
  const addr = await peerServer.listen();
  wg.setTransport({ listening: true, port: addr.port });
  const node = {
    stateDir,
    identity,
    wg,
    peerServer,
    port: addr.port,
    url: "http://127.0.0.1:" + addr.port,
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

/** leader + N members, each joining with its own one-shot pairing code, then approved. */
async function group(leader, members, projectName = "M5 收尾里程碑") {
  const created = await tool(leader, "wg_create", { projectName });
  let code = created.pairCode.code;
  for (const [index, member] of members.entries()) {
    if (index > 0) code = (await tool(leader, "wg_create", { projectName })).pairCode.code;
    const joined = await tool(member, "wg_join", { code, endpoint: leader.url });
    assert.equal(joined.ok, true, "member " + index + " joined the group");
    await tool(leader, "wg_approve", { peerId: member.identity.instanceId });
  }
  return created;
}

/** Backdate one member's lastSeenAt in the leader's wg.json: offline without waiting 6 seconds. */
function backdateMember(stateDir, peerId, at = "2020-01-01T00:00:00.000Z") {
  const file = path.join(stateDir, WG_FILE_NAME);
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  state.members[peerId].lastSeenAt = at;
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("① wg_summary 是确定性的：同一状态两次调用 → 逐字相同的文本与相同的 stats", async () => {
  const leader = await startNode({ label: "sum-leader" });
  const a = await startNode({ label: "sum-a" });
  const b = await startNode({ label: "sum-b" });
  try {
    await group(leader, [a, b]);
    const aId = a.identity.instanceId;
    const bId = b.identity.instanceId;

    // 一个有内容的账本：reported / running / done / pending 四种状态 + 两条资源。
    const reported = await tool(leader, "wg_spawn", {
      peerId: aId,
      title: "已经复命的活",
      instruction: "写用例",
      taskId: "task-rep",
    });
    await tool(a, "wg_report", { taskId: reported.task.taskId, text: "做完了" });
    await tool(leader, "wg_spawn", { peerId: aId, title: "被修正的活", instruction: "第一版", taskId: "task-run" });
    await tool(leader, "wg_correct", { peerId: aId, taskId: "task-run", instruction: "第二版" });
    const done = await tool(leader, "wg_spawn", {
      peerId: aId,
      title: "已结项的活",
      instruction: "收尾",
      taskId: "task-done",
    });
    leader.wg.taskStore.setStatus(done.task.taskId, "done");
    // b 已被降级为离线 → 派工记 pending（不判失败）
    backdateMember(leader.stateDir, bId);
    await tool(leader, "wg_spawn", { peerId: bId, title: "排队的活", instruction: "等上线", taskId: "task-pend" });

    const fileA = path.join(os.tmpdir(), "m5-sum-" + randomUUID() + ".bin");
    fs.writeFileSync(fileA, Buffer.alloc(1234, 0x42));
    try {
      await tool(leader, "wg_register_resource", { path: fileA });
    } finally {
      fs.unlinkSync(fileA);
    }

    const first = await tool(leader, "wg_summary");
    const second = await tool(leader, "wg_summary");
    assert.equal(first.ok, true);
    assert.equal(typeof first.summaryText, "string");
    // ① 的核心断言：同一状态 → 逐字相同（任何"现在几点"之类的自定义字段都会让它变红）
    assert.equal(first.summaryText, second.summaryText, "wg_summary must be deterministic");
    assert.deepEqual(first.stats, second.stats);

    // 内容顺序与数值：统计与文本来自同一次计算
    assert.deepEqual(first.stats.workGroup.currentStage, null);
    assert.equal(first.stats.workGroup.role, "leader");
    assert.equal(first.stats.members.length, 2);
    assert.equal(first.stats.pendingApprovals, 0);
    assert.deepEqual(first.stats.tasks.byStatus, {
      pending: 1,
      assigned: 0,
      running: 1,
      reported: 1,
      interrupted: 0,
      done: 1,
    });
    assert.equal(first.stats.tasks.total, 4);
    assert.equal(first.stats.tasks.archived, 0);
    assert.deepEqual(first.stats.resources, { count: 1, totalBytes: 1234 });
    assert.equal(first.stats.lastActivityAt === null, false);

    const lines = first.summaryText.split("\n");
    // 顺序固定：组头（5 行）→ 组级计数 → 成员段 → 任务段 → 资源段 → 最近活动
    assert.deepEqual(lines.slice(0, 7), [
      "== workgroup ==",
      "name: M5 收尾里程碑",
      "id: " + first.stats.workGroup.workGroupId,
      "role: leader",
      "stage: -",
      "members: 2  pendingApprovals: 0",
      "== members ==",
    ]);
    assert.equal(
      lines[7],
      "- " + a.identity.displayName + " (" + aId + "): active lastSeenAt=" + first.stats.members[0].lastSeenAt,
    );
    assert.equal(lines.at(-2), "== last activity ==");
    assert.match(first.summaryText, /^total=4 pending=1 assigned=0 running=1 reported=1 interrupted=0 done=1 archived=0$/m);
    assert.match(first.summaryText, /^count=1 totalBytes=1234$/m);
    assert.match(first.summaryText, /^at=\d{4}-\d{2}-\d{2}T/m);
    // 每人 breakdown：按成员表顺序，每行都带六个状态
    const aRow = first.stats.tasks.byMember.find((row) => row.peerId === aId);
    assert.deepEqual(aRow, {
      peerId: aId,
      name: a.identity.displayName,
      total: 3,
      pending: 0,
      assigned: 0,
      running: 1,
      reported: 1,
      interrupted: 0,
      done: 1,
    });
    const bRow = first.stats.tasks.byMember.find((row) => row.peerId === bId);
    assert.equal(bRow.pending, 1);

    // member 侧调用是调用方错误（-32602），不是 -32603
    await assert.rejects(
      Promise.resolve().then(() => callTool("wg_summary", {}, a.ctx)),
      /leader-only/,
    );
  } finally {
    await b.close();
    await a.close();
    await leader.close();
  }
});

test("② 摘要里没有路径、没有令牌、没有正文全文（沿用既有 NO_PATH 正则）", async () => {
  const leader = await startNode({ label: "sum-body" });
  const a = await startNode({ label: "sum-body-a" });
  try {
    await group(leader, [a], "M5 无泄漏");
    const body = "M5-SUMMARY-INSTRUCTION-" + "b".repeat(300);
    await tool(leader, "wg_spawn", { peerId: a.identity.instanceId, title: "长指令", instruction: body });

    const { result, text, payload } = await toolRaw(leader, "wg_summary");
    assert.equal(payload.ok, true);
    // 摘要正文 + 结构化副本；tool 的原文是 JSON，字符串里的转义反斜杠不算"路径"，所以
    // 反斜杠只在自己的文本面上查。
    const blob = payload.summaryText + "\n" + JSON.stringify(payload.stats);
    for (const pattern of NO_PATH) {
      assert.equal(pattern.test(text), false, "path pattern " + pattern + " leaked into the raw payload");
    }
    for (const pattern of NO_PATH) {
      assert.equal(pattern.test(blob), false, "path pattern " + pattern + " leaked: " + blob);
    }
    for (const forbidden of [leader.stateDir, a.stateDir, os.tmpdir(), WG_FILE_NAME, TASKS_FILE_NAME, "\\"]) {
      assert.equal(blob.includes(forbidden), false, forbidden + " leaked into wg_summary");
    }
    // 正文全文永不出现（只计长度/计数）
    assert.equal(blob.includes(body), false, "the instruction body leaked into wg_summary");
    assert.equal(blob.includes("M5-SUMMARY-INSTRUCTION"), false);
    // leader 的令牌签名密钥也不许出门
    const resourceKey = leader.wg.workGroup.raw().resourceKey;
    assert.equal(typeof resourceKey, "string");
    assert.equal(blob.includes(resourceKey), false, "the resource-token key leaked into wg_summary");
    assert.equal(blob.toLowerCase().includes("bearer"), false);
    assert.equal(result.isError === true, false);
  } finally {
    await a.close();
    await leader.close();
  }
});

test("③ wg_stage_close 写出快照、archivedTasks 计数正确、任务进历史而不删", async () => {
  const leader = await startNode({ label: "stage-leader" });
  const a = await startNode({ label: "stage-a" });
  try {
    await group(leader, [a], "M5 阶段收尾");
    const aId = a.identity.instanceId;
    const reported = await tool(leader, "wg_spawn", { peerId: aId, title: "复命过的", instruction: "x", taskId: "s-rep" });
    await tool(a, "wg_report", { taskId: reported.task.taskId, text: "好了" });
    const done = await tool(leader, "wg_spawn", { peerId: aId, title: "结项的", instruction: "x", taskId: "s-done" });
    leader.wg.taskStore.setStatus(done.task.taskId, "done");
    await tool(leader, "wg_spawn", { peerId: aId, title: "在跑的", instruction: "x", taskId: "s-run" });
    await tool(leader, "wg_spawn", { peerId: aId, title: "刚派的", instruction: "x", taskId: "s-assigned" });

    const closed = await tool(leader, "wg_stage_close", { stageName: "phase-1", nextStage: "phase-2" });
    assert.equal(closed.ok, true);
    assert.deepEqual(closed.stage, { index: 1, name: "phase-1", archivedTasks: 2, remainingTasks: 2 });
    assert.deepEqual(closed.archivedTaskIds, ["s-done", "s-rep"]);
    assert.deepEqual(closed.currentStage.name, "phase-2");
    assert.equal(closed.currentStage.index, 2);

    // 快照落盘：stages/1-phase-1.json，内容与返回值同源
    const snapshotFile = path.join(leader.stateDir, STAGES_DIR_NAME, "1-" + slugFor("phase-1") + ".json");
    assert.equal(fs.existsSync(snapshotFile), true, "the stage snapshot must exist");
    const snapshot = readJson(snapshotFile);
    assert.equal(snapshot.index, 1);
    assert.equal(snapshot.name, "phase-1");
    assert.equal(snapshot.archivedTasks, 2);
    assert.equal(snapshot.remainingTasks, 2);
    assert.deepEqual(snapshot.archivedTaskIds, ["s-done", "s-rep"]);
    assert.equal(snapshot.nextStage, "phase-2");
    assert.equal(snapshot.summaryText, closed.summaryText);
    if (process.platform !== "win32") assert.equal(fs.statSync(snapshotFile).mode & 0o777, 0o600);

    // 进历史 ≠ 删掉：四条任务都还在账本里，只有两条被标记 archived
    const ledger = readJson(path.join(leader.stateDir, TASKS_FILE_NAME));
    assert.deepEqual(Object.keys(ledger.tasks).sort(), ["s-assigned", "s-done", "s-rep", "s-run"]);
    assert.equal(ledger.tasks["s-rep"].archived, true);
    assert.equal(ledger.tasks["s-done"].archived, true);
    assert.equal(ledger.tasks["s-run"].archived, false);
    assert.equal(ledger.tasks["s-assigned"].archived, false);

    // leader 侧的 wg_tasks 视图也不再把历史任务当成在办
    const leaderQueue = await tool(leader, "wg_tasks");
    assert.equal(leaderQueue.tasks.some((task) => task.taskId === "s-rep"), false, "archived 的活不再出现在活动队列里");
    assert.equal(leaderQueue.tasks.some((task) => task.taskId === "s-run"), true);

    // 摘要跟着变：currentStage 出现，计数只剩活动任务
    const summary = await tool(leader, "wg_summary");
    assert.deepEqual(summary.stats.workGroup.currentStage, { index: 2, name: "phase-2" });
    assert.match(summary.summaryText, /^stage: 2-phase-2$/m);
    assert.equal(summary.stats.tasks.total, 2);
    assert.equal(summary.stats.tasks.archived, 2);

    // n 自增：第二次收尾写 2-<name>.json，且不给 nextStage 时组里没有"当前阶段"
    const again = await tool(leader, "wg_stage_close", { stageName: "phase-2" });
    assert.deepEqual(again.stage, { index: 2, name: "phase-2", archivedTasks: 0, remainingTasks: 2 });
    assert.equal(again.currentStage, null);
    assert.equal(fs.existsSync(path.join(leader.stateDir, STAGES_DIR_NAME, "2-" + slugFor("phase-2") + ".json")), true);
    assert.deepEqual((await tool(leader, "wg_summary")).stats.workGroup.currentStage, null);
    assert.equal(again.summaryText.includes("next: -"), true);
  } finally {
    await a.close();
    await leader.close();
  }
});

test("④ 收尾广播：在线成员收到并能看到 lastStage，离线成员记 delivered:false 而收尾仍成功", async () => {
  const leader = await startNode({ label: "stage-bc-leader" });
  const online = await startNode({ label: "stage-bc-online" });
  const offline = await startNode({ label: "stage-bc-offline" });
  try {
    await group(leader, [online, offline], "M5 阶段广播");
    // 离线成员的判据是 leader 侧心跳超时：直接把它上次心跳改到很久以前，不睡 6 秒。
    backdateMember(leader.stateDir, offline.identity.instanceId);

    const closed = await tool(leader, "wg_stage_close", { stageName: "阶段一", nextStage: "阶段二" });
    assert.equal(closed.ok, true, "一个成员送不到不阻断收尾");
    assert.equal(closed.delivered, 1);
    assert.equal(closed.delivery.length, 2);
    const onlineRow = closed.delivery.find((row) => row.peerId === online.identity.instanceId);
    const offlineRow = closed.delivery.find((row) => row.peerId === offline.identity.instanceId);
    assert.equal(onlineRow.delivered, true);
    assert.equal(onlineRow.online, true);
    assert.equal(offlineRow.delivered, false);
    assert.equal(offlineRow.online, false);
    assert.equal(offlineRow.code, "offline");

    // 在线成员侧：stages.jsonl 落盘，且 wg_status 里看得到 lastStage
    const logFile = path.join(online.stateDir, STAGES_LOG_FILE_NAME);
    assert.equal(fs.existsSync(logFile), true, "the member must record the announcement");
    const lines = fs.readFileSync(logFile, "utf8").trim().split("\n").filter((line) => line.trim() !== "");
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0]);
    assert.equal(record.index, 1);
    assert.equal(record.name, "阶段一");
    assert.equal(record.summaryText, closed.summaryText);
    const onlineStatus = await tool(online, "wg_status");
    assert.deepEqual(onlineStatus.workGroup.lastStage, {
      index: 1,
      name: "阶段一",
      at: record.at,
      workGroupId: record.workGroupId,
    });
    // 离线成员什么都没收到
    assert.equal(fs.existsSync(path.join(offline.stateDir, STAGES_LOG_FILE_NAME)), false);
    assert.equal((await tool(offline, "wg_status")).workGroup.lastStage, null);

    // member 侧调用 wg_stage_close 是调用方错误
    await assert.rejects(
      Promise.resolve().then(() => callTool("wg_stage_close", { stageName: "x" }, online.ctx)),
      /leader-only/,
    );
    await assert.rejects(
      Promise.resolve().then(() => callTool("wg_stage_close", {}, leader.ctx)),
      /stageName/,
    );
  } finally {
    await offline.close();
    await online.close();
    await leader.close();
  }
});
