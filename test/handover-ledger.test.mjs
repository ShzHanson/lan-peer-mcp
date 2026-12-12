// 运期第四批 Z 的验收用例（wg_transfer_leader 的账本收敛 + 「欠复命」判定的可复用访问器）：
// ① 移交成功 → 旧 leader 降为成员后，本地 tasks.json 裁剪成成员镜像：只留自己名下的行
//    （本机的行不论状态都保留），wg_tasks / wg_status 不再把别人的行露出来或数进来；
//    新 leader 的账本仍是移交带来的全量；旧 leader 做一次成员侧同步后，镜像与新 leader
//    那边「属于它的任务」一致；
// ② 对照：移交失败（继承人不可达）→ 旧 leader 的账本一字不动（字节级相等）；
// ③ owingTasks()：不同状态 × attemptSeq 组合的任务，恰好返回欠复命的那些；调用前后
//    tasks.json 字节不变（证明只读：不唤醒、不改状态、不产生副作用）；
// ④ 单一事实源：wakeTick 挑的活就是 owingTasks() 的队头，复命之后该行从 owing 里消失。

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { TASKS_FILE_NAME } from "../lib/task-store.mjs";
import { WG_FILE_NAME } from "../lib/workgroup.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-z4-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** 本机账本的行表（tasks.json 的 tasks 字段）。 */
function readTasks(stateDir) {
  return readJson(path.join(stateDir, TASKS_FILE_NAME)).tasks;
}

function tasksFile(stateDir) {
  return path.join(stateDir, TASKS_FILE_NAME);
}

/** 唤醒用假子进程：stdout/stderr 都是 EventEmitter，close 由用例决定何时发。 */
function fakeChild({ stdout = "" } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  setImmediate(() => {
    if (child.killed) return;
    if (stdout !== "") child.stdout.emit("data", stdout);
    child.emit("close", 0);
  });
  return child;
}

const WAKE_SPEC = {
  node: process.execPath,
  cli: "/fake/zcode.cjs",
  cwd: "/fake/workspace",
  timeoutMs: 5000,
  env: {},
};

/** One MCP process = one peer server + one runtime（leader 与成员两半都接好）。 */
async function startNode({ label, wake = null, wakeSpawn = null } = {}) {
  const stateDir = tempDir(label);
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({ identity, stateDir, log: () => {}, wake, ...(wakeSpawn ? { wakeSpawn } : {}) });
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
    disbandStore: wg.disbandStore,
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
    url: "http://127.0.0.1:" + addr.port,
    ctx: { ...wg.context(), chatStore: createChatStore({ stateDir }) },
    // 模拟「这个节点的 agent 已经关了」：端口不再应答，本地状态文件还在。
    stopServer: () => peerServer.close(),
    close: async () => {
      wg.waking.stop();
      wg.agent.stop();
      await peerServer.close();
      removeDir(stateDir);
    },
  };
  return node;
}

async function tool(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return text === undefined ? null : JSON.parse(text);
}

async function toolRaw(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return { result, text, payload: text === undefined ? null : JSON.parse(text), isError: result.isError === true };
}

/** leader + N 个成员：各自用一次性码入组，逐个 approve。 */
async function groupOf(leader, members, projectName = "Z 运期第四批") {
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

/** 移交后「属于 peer 的任务」投影：账本里 assignee 是 peer 的行，取能对上的字段按 id 排。 */
function rowsFor(tasks, peerId) {
  return Object.values(tasks)
    .filter((task) => task.assigneePeerId === peerId)
    .map((task) => ({ id: task.taskId, status: task.status, seq: task.attemptSeq, title: task.title }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

test("① 移交后旧 leader 的账本收敛成成员镜像：只留自己名下的行，wg_tasks / wg_status 不再带别人的活", async () => {
  const leader = await startNode({ label: "z4-conv-leader" });
  const heir = await startNode({ label: "z4-conv-heir" });
  const other = await startNode({ label: "z4-conv-other" });
  try {
    const created = await groupOf(leader, [heir, other]);
    const workGroupId = created.workGroup.workGroupId;

    // leader 给两位成员各派一件活（在线即直投，双方镜像都有行）
    const toHeir = await tool(leader, "wg_spawn", {
      peerId: heir.identity.instanceId,
      title: "给继承人的活",
      instruction: "移交前派出去",
      taskId: "z4-conv-to-heir",
    });
    assert.equal(toHeir.delivered, true);
    const toOther = await tool(leader, "wg_spawn", {
      peerId: other.identity.instanceId,
      title: "给另一位成员的活",
      instruction: "移交前派出去",
      taskId: "z4-conv-to-other",
    });
    assert.equal(toOther.delivered, true);
    // 本机自己的行（不论状态都该保留）：leader 曾经是成员时留下的 reported 行，直种进账本。
    leader.wg.taskStore.create({
      workGroupId,
      assigneePeerId: leader.identity.instanceId,
      title: "本机自己的活",
      instruction: "移交前就归本机",
      taskId: "z4-conv-self",
      status: "reported",
    });
    assert.deepEqual(Object.keys(readTasks(leader.stateDir)).sort(), [
      "z4-conv-self",
      "z4-conv-to-heir",
      "z4-conv-to-other",
    ], "precondition: the old leader holds the whole ledger");

    const out = await toolRaw(leader, "wg_transfer_leader", { peerId: heir.identity.instanceId });
    assert.equal(out.isError, false);
    assert.equal(out.payload.ok, true);
    assert.deepEqual(out.payload.handedOver, { tasks: 3, resources: 0 });

    // 核心：旧 leader 的 tasks.json 只剩 assignee 是自己的行（这里恰好有一行，且 reported 也保留）
    const mirror = readTasks(leader.stateDir);
    assert.deepEqual(Object.keys(mirror), ["z4-conv-self"]);
    assert.equal(mirror["z4-conv-self"].assigneePeerId, leader.identity.instanceId);
    assert.equal(mirror["z4-conv-self"].status, "reported");

    // 工具面：旧 leader 的 wg_tasks（成员侧）看不到别人的任务；wg_status.tasks 的计数也
    // 只数镜像（收敛前整本账会把 3 行全数进去）
    const queue = await tool(leader, "wg_tasks");
    assert.equal(queue.role, "member");
    assert.equal(queue.count, 0, "a reported row owes nothing, and nobody else's rows are left to show");
    assert.deepEqual(queue.tasks, []);
    const status = await tool(leader, "wg_status");
    assert.equal(status.tasks.total, 1, "wg_status counts the mirror, not the handed-over ledger");
    assert.equal(status.tasks.items.some((task) => task.taskId.includes("to-heir")), false);
    assert.equal(status.tasks.items.some((task) => task.taskId.includes("to-other")), false);

    // 新 leader 的账本仍是移交带来的全量（三行、归属不变）
    const heirTasks = readTasks(heir.stateDir);
    assert.deepEqual(Object.keys(heirTasks).sort(), ["z4-conv-self", "z4-conv-to-heir", "z4-conv-to-other"]);
    assert.equal(heirTasks["z4-conv-to-heir"].assigneePeerId, heir.identity.instanceId);
    assert.equal(heirTasks["z4-conv-to-other"].assigneePeerId, other.identity.instanceId);
    assert.equal(heirTasks["z4-conv-self"].assigneePeerId, leader.identity.instanceId);

    // 新 leader 上任后给旧 leader 派一件新活（在线直投，旧 leader 镜像先经 push 收到），
    // 再让旧 leader 做一次成员侧同步：镜像与新 leader 那边「属于它的任务」一致。
    const after = await tool(heir, "wg_spawn", {
      peerId: leader.identity.instanceId,
      title: "新 leader 派给旧 leader 的活",
      instruction: "降级之后照常接活",
      taskId: "z4-conv-after",
    });
    assert.equal(after.delivered, true, "the demoted leader is an active member of the new leader");
    const pulled = await tool(leader, "wg_tasks");
    assert.equal(pulled.synced, true);
    assert.equal(pulled.pulled, 1, "the pull upserts the task the new leader queued for it");
    assert.deepEqual(
      pulled.tasks.map((task) => task.taskId),
      ["z4-conv-after"],
      "the queue shows only the open task of its own",
    );
    const mirrorAfter = readTasks(leader.stateDir);
    assert.deepEqual(Object.keys(mirrorAfter).sort(), ["z4-conv-after", "z4-conv-self"]);
    for (const key of Object.keys(mirrorAfter)) {
      assert.equal(mirrorAfter[key].assigneePeerId, leader.identity.instanceId, "the mirror keeps only its own rows");
    }
    assert.deepEqual(rowsFor(mirrorAfter, leader.identity.instanceId), rowsFor(readTasks(heir.stateDir), leader.identity.instanceId));
  } finally {
    await other.close();
    await heir.close();
    await leader.close();
  }
});

test("② 对照：移交失败（继承人不可达）时旧 leader 的账本一字不动", async () => {
  const leader = await startNode({ label: "z4-fail-leader" });
  const heir = await startNode({ label: "z4-fail-heir" });
  try {
    await groupOf(leader, [heir], "Z 移交失败");
    const spawned = await tool(leader, "wg_spawn", {
      peerId: heir.identity.instanceId,
      title: "送不出去的移交前工作",
      instruction: "账本该原样留着",
      taskId: "z4-fail-keep",
    });
    assert.equal(spawned.delivered, true);
    const before = fs.readFileSync(tasksFile(leader.stateDir));

    await heir.stopServer();
    const out = await toolRaw(leader, "wg_transfer_leader", { peerId: heir.identity.instanceId });
    assert.equal(out.isError, true);
    assert.equal(out.payload.ok, false);
    assert.equal(out.payload.code, "peer-unreachable");

    // 账本字节级相等：失败路径一个字都不写
    assert.equal(fs.readFileSync(tasksFile(leader.stateDir)).equals(before), true, "the ledger is byte-identical");
    const tasks = readTasks(leader.stateDir);
    assert.equal(tasks["z4-fail-keep"].assigneePeerId, heir.identity.instanceId);
    assert.equal(tasks["z4-fail-keep"].status, "assigned");
    // 角色也原封不动：这台机器还是 leader
    assert.equal(readJson(path.join(leader.stateDir, WG_FILE_NAME)).role, "leader");
  } finally {
    await heir.close();
    await leader.close();
  }
});

test("③ owingTasks()：状态 × attemptSeq 组合恰好返回欠复命的行，且只读（前后 tasks.json 字节不变）", async () => {
  const leader = await startNode({ label: "z4-owe-leader" });
  const member = await startNode({ label: "z4-owe-member" });
  try {
    await groupOf(leader, [member], "Z 欠复命");
    // 访问器挂在 runtime 返回对象上，路由层从 context() 里拿到的也是同一个引用
    assert.equal(typeof member.wg.owingTasks, "function");
    assert.equal(member.ctx.owingTasks, member.wg.owingTasks);
    assert.equal(Array.isArray(member.wg.owingTasks()), true);

    // 五件活按序派给成员（在线直投，成员镜像各有 assigned 行）
    for (const id of ["z4-owe-assigned", "z4-owe-running", "z4-owe-interrupted", "z4-owe-reported", "z4-owe-corrected"]) {
      const spawned = await tool(leader, "wg_spawn", {
        peerId: member.identity.instanceId,
        title: id,
        instruction: "状态组合矩阵的一格",
        taskId: id,
      });
      assert.equal(spawned.delivered, true);
    }
    const store = member.wg.taskStore;
    // assigned：原样（欠）
    // running：进行中（欠）
    store.setStatus("z4-owe-running", "running");
    // interrupted：被打断 = 收手令（不欠）
    store.setStatus("z4-owe-interrupted", "interrupted");
    // reported：当前 attempt 已复命（不欠）
    store.setReport("z4-owe-reported", { attemptSeq: 1, text: "做完了" });
    // corrected：wg_correct 推进到 attempt 2，旧复命跟不上新回合（欠）
    store.setReport("z4-owe-corrected", { attemptSeq: 1, text: "第一回合交了" });
    store.addCorrection("z4-owe-corrected", { text: "按纠正重做" });
    // pending / done 两格直种进镜像（pending 是「排队未投」的形状，done 是「已收尾」的形状）：
    // 访问器读的就是这份账本，这两格钉住「不在开放集合里的状态不算欠」。
    store.create({
      workGroupId: readJson(path.join(member.stateDir, WG_FILE_NAME)).workGroupId,
      assigneePeerId: member.identity.instanceId,
      title: "z4-owe-pending",
      instruction: "排队未投",
      taskId: "z4-owe-pending",
      status: "pending",
    });
    store.create({
      workGroupId: readJson(path.join(member.stateDir, WG_FILE_NAME)).workGroupId,
      assigneePeerId: member.identity.instanceId,
      title: "z4-owe-done",
      instruction: "已收尾",
      taskId: "z4-owe-done",
      status: "done",
    });

    const before = fs.readFileSync(tasksFile(member.stateDir));
    const owed = member.wg.owingTasks();
    const again = member.wg.owingTasks();
    assert.deepEqual(
      again.map((task) => task.taskId),
      owed.map((task) => task.taskId),
      "two reads agree",
    );
    assert.deepEqual(
      owed.map((task) => task.taskId),
      ["z4-owe-assigned", "z4-owe-running", "z4-owe-corrected"],
      "exactly the rows that still owe a report for their current attempt, oldest first",
    );
    const corrected = owed.find((task) => task.taskId === "z4-owe-corrected");
    assert.equal(corrected.attemptSeq, 2, "the correction opened attempt 2");
    assert.equal(corrected.report.text, "第一回合交了", "the stale report answers attempt 1, not the current one");
    // 只读：调用前后账本文件一个字节都没动（不唤醒、不改状态、不产生副作用）
    assert.equal(fs.readFileSync(tasksFile(member.stateDir)).equals(before), true, "tasks.json is byte-identical");
  } finally {
    await member.close();
    await leader.close();
  }
});

test("④ 单一事实源：wakeTick 挑的活就是 owingTasks() 的队头，复命后该行从 owing 里消失", async () => {
  const picked = [];
  const spawnStub = (_command, args) => {
    picked.push(args[2]);
    return fakeChild({ stdout: '{"response":"第一件做完了"}' });
  };
  const leader = await startNode({ label: "z4-tick-leader" });
  const member = await startNode({ label: "z4-tick-member", wake: WAKE_SPEC, wakeSpawn: spawnStub });
  try {
    await groupOf(leader, [member], "Z 同源");
    for (const [id, instruction] of [
      ["z4-tick-first", "先做这件-欠复命"],
      ["z4-tick-second", "后做这件-欠复命"],
    ]) {
      const spawned = await tool(leader, "wg_spawn", {
        peerId: member.identity.instanceId,
        title: id,
        instruction,
        taskId: id,
      });
      assert.equal(spawned.delivered, true);
    }

    const owed = member.wg.owingTasks();
    assert.deepEqual(owed.map((task) => task.taskId), ["z4-tick-first", "z4-tick-second"]);
    const outcome = await member.wg.waking.tick();
    assert.equal(outcome.ok, true);
    assert.deepEqual(picked, [owed[0].instruction], "the tick runs the head of owingTasks, verbatim");

    // 复命落账（leader 侧 reported；成员镜像 report 跟上当前 attempt）后，该行不再欠
    const leaderView = await tool(leader, "wg_status");
    assert.equal(leaderView.tasks.byStatus.reported, 1);
    assert.deepEqual(
      member.wg.owingTasks().map((task) => task.taskId),
      ["z4-tick-second"],
    );
  } finally {
    await member.close();
    await leader.close();
  }
});
