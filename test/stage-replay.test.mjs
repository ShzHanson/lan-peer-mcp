// M5.1 离线成员补收「上一阶段已关闭」的验收用例；M5.2 扩成有界数组后补收每一个错过的阶段。
// 通道：leader 把关闭的阶段记进 wg.json.closedStages（{index,name,closedAt,summaryText}，
// 保留最近 8 个、满则淘汰最老；旧格式单值 lastClosedStage 读入时无损迁移）→ 成员心跳带
// sinceStage → 回包 stages 数组带每一个成员没有的阶段（stage 字段保留为最新一个，旧客户端
// 口径不变）→ 成员逐条幂等落 stages.jsonl（每阶段最多一行）+ stages/<n>-<slug>.txt。
// 覆盖：① 离线 → 收尾 → 恢复心跳收到阶段（1 行 + lastStage）；② 幂等（再心跳两次仍 1 行）；
// ③ 已在线（已收到广播）后心跳 → stage:null；④ summaryText 超 4 KB 截断且带标注；
// ⑤ 老客户端不发 sinceStage（按 0 处理）也能收到；⑥ 离线期间连关两阶段 → 一次心跳补收两条；
// ⑦ 数组满 8 条淘汰最老；⑧ 旧格式单值 wg.json 无损迁移进数组。

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { STAGES_DIR_NAME, STAGES_LOG_FILE_NAME, slugFor } from "../lib/stage-store.mjs";
import { STAGE_SUMMARY_MAX_BYTES, STAGE_SUMMARY_TRUNCATION_MARK, clampStageSummary } from "../lib/summary.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { CLOSED_STAGES_MAX, createWorkGroupStore, WG_FILE_NAME } from "../lib/workgroup.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const isWindows = process.platform === "win32";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m51-" + label + "-" + randomUUID());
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

async function tool(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return text === undefined ? null : JSON.parse(text);
}

/** leader + N members, each joining with its own one-shot pairing code, then approved. */
async function group(leader, members, projectName = "M5.1 阶段补发") {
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

function stageLines(node) {
  const file = path.join(node.stateDir, STAGES_LOG_FILE_NAME);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

function summaryFile(node, index, name) {
  return path.join(node.stateDir, STAGES_DIR_NAME, index + "-" + slugFor(name) + ".txt");
}

/** M5.2: the leader's remembered closed stages, oldest first; [] when none. */
function leaderClosedStages(stateDir) {
  const raw = JSON.parse(fs.readFileSync(path.join(stateDir, WG_FILE_NAME), "utf8"));
  return Array.isArray(raw.closedStages) ? raw.closedStages : [];
}

test("① 成员离线 → leader 收尾 → 成员恢复心跳：收到 stage、stages.jsonl 一行、lastStage 正确", async () => {
  const leader = await startNode({ label: "replay-1-leader" });
  const a = await startNode({ label: "replay-1-a" });
  try {
    await group(leader, [a]);
    backdateMember(leader.stateDir, a.identity.instanceId);

    const closed = await tool(leader, "wg_stage_close", { stageName: "阶段一", nextStage: "阶段二" });
    assert.equal(closed.ok, true);
    assert.equal(closed.delivery.length, 1);
    assert.equal(closed.delivery[0].delivered, false, "离线成员此刻收不到广播");
    assert.equal(closed.delivery[0].code, "offline");
    assert.equal(stageLines(a).length, 0, "离线期间成员什么都没收到");

    // leader 侧把这次关闭记进有界数组（目前正好一条）
    const remembered = leaderClosedStages(leader.stateDir);
    assert.equal(remembered.length, 1);
    assert.deepEqual(Object.keys(remembered[0]).sort(), ["closedAt", "index", "name", "summaryText"]);
    assert.equal(remembered[0].index, 1);
    assert.equal(remembered[0].name, "阶段一");
    assert.equal(remembered[0].summaryText, closed.summaryText);

    // 成员恢复：一次真实心跳（agent.beat = 生产路径：带 sinceStage、回包落盘）
    const beat = await a.wg.agent.beat();
    assert.equal(beat.ok, true);
    assert.equal(beat.stage.index, 1);
    assert.equal(beat.stage.name, "阶段一");
    assert.equal(beat.stage.summaryText, closed.summaryText, "补发的就是收尾返回的那一段");
    assert.equal(beat.replay.appended, true);

    // ① stages.jsonl 正好一行，且不落 summaryText
    const lines = stageLines(a);
    assert.equal(lines.length, 1);
    assert.deepEqual(Object.keys(lines[0]).sort(), ["closedAt", "index", "name"]);
    assert.equal(lines[0].index, 1);
    assert.equal(lines[0].name, "阶段一");
    assert.equal(lines[0].closedAt, beat.stage.closedAt);
    assert.equal("summaryText" in lines[0], false, "行里只有索引与时间，正文落到 .txt");

    // ① 同目录的 <n>-<slug>.txt 存 summaryText（0600，Windows 无 POSIX 位）
    const file = summaryFile(a, 1, "阶段一");
    assert.equal(fs.existsSync(file), true, "summaryText 必须落盘");
    assert.equal(fs.readFileSync(file, "utf8"), closed.summaryText);
    if (!isWindows) assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    // ① wg_status.workGroup.lastStage 更新为该阶段
    const status = await tool(a, "wg_status");
    assert.deepEqual(status.workGroup.lastStage, {
      index: 1,
      name: "阶段一",
      at: beat.stage.closedAt,
      workGroupId: null,
    });
  } finally {
    await a.close();
    await leader.close();
  }
});

test("② 幂等：同一阶段再心跳两次 → stages.jsonl 仍一行，.txt 不被覆盖", async () => {
  const leader = await startNode({ label: "replay-2-leader" });
  const a = await startNode({ label: "replay-2-a" });
  try {
    await group(leader, [a]);
    backdateMember(leader.stateDir, a.identity.instanceId);
    await tool(leader, "wg_stage_close", { stageName: "阶段一", nextStage: "阶段二" });

    const first = await a.wg.agent.beat();
    assert.equal(first.replay.appended, true);
    assert.equal(stageLines(a).length, 1);

    // 第一次的正文被改写成哨兵：任何"再写一遍"的补发都会把它改回去。
    const file = summaryFile(a, 1, "阶段一");
    fs.writeFileSync(file, "SENTINEL", { mode: 0o600 });

    const second = await a.wg.agent.beat();
    const third = await a.wg.agent.beat();
    assert.equal(second.stage, null, "成员已经追上（sinceStage=1），不再下发");
    assert.equal(third.stage, null);
    assert.equal(stageLines(a).length, 1, "同一阶段只写一行");
    assert.equal(fs.readFileSync(file, "utf8"), "SENTINEL", "已存在的 .txt 不覆盖");
    assert.equal((await tool(a, "wg_status")).workGroup.lastStage.index, 1);
  } finally {
    await a.close();
    await leader.close();
  }
});

test("③ 已在线（已收到广播）后心跳 → stage:null，不重复下发", async () => {
  const leader = await startNode({ label: "replay-3-leader" });
  const a = await startNode({ label: "replay-3-a" });
  try {
    await group(leader, [a]);
    const closed = await tool(leader, "wg_stage_close", { stageName: "阶段一", nextStage: "阶段二" });
    assert.equal(closed.delivery[0].delivered, true, "在线成员照旧走广播通道");
    assert.equal(stageLines(a).length, 1);

    const beat = await a.wg.agent.beat();
    assert.equal(beat.ok, true);
    assert.equal(beat.stage, null, "成员已持有该阶段，心跳不再补发");
    assert.equal(stageLines(a).length, 1);
    assert.equal((await tool(a, "wg_status")).workGroup.lastStage.index, 1);
  } finally {
    await a.close();
    await leader.close();
  }
});

test("④ summaryText 超 4 KB 被截断、末尾带标注，磁盘与补发都是截断后的那份", async () => {
  // ④a 纯函数边界：字节计量、不切断 UTF-8 序列
  const exact = "x".repeat(STAGE_SUMMARY_MAX_BYTES);
  assert.equal(clampStageSummary(exact), exact, "正好 4 KB 不动");
  const tooLong = "x".repeat(STAGE_SUMMARY_MAX_BYTES + 1);
  const clamped = clampStageSummary(tooLong);
  assert.equal(Buffer.byteLength(clamped, "utf8") <= STAGE_SUMMARY_MAX_BYTES, true);
  assert.equal(clamped.endsWith(STAGE_SUMMARY_TRUNCATION_MARK), true);
  const chinese = clampStageSummary("阶".repeat(2000)); // 6000 字节
  assert.equal(chinese.endsWith(STAGE_SUMMARY_TRUNCATION_MARK), true);
  assert.equal(Buffer.byteLength(chinese, "utf8") <= STAGE_SUMMARY_MAX_BYTES, true);
  assert.equal(chinese.includes("\uFFFD"), false, "截断不许切断一个码点");

  const leader = await startNode({ label: "replay-4-leader" });
  const a = await startNode({ label: "replay-4-a" });
  try {
    await group(leader, [a]);
    // ④b 存储侧：leader 记下的那份（wg.json）已经是截断后的
    const huge = "L".repeat(6000);
    const stored = leader.wg.workGroup.setLastClosedStage({
      index: 7,
      name: "超大阶段",
      closedAt: new Date().toISOString(),
      summaryText: huge,
    });
    assert.equal(Buffer.byteLength(stored.summaryText, "utf8") <= STAGE_SUMMARY_MAX_BYTES, true);
    assert.equal(stored.summaryText.endsWith(STAGE_SUMMARY_TRUNCATION_MARK), true);
    const remembered = leaderClosedStages(leader.stateDir);
    assert.equal(remembered[remembered.length - 1].summaryText, stored.summaryText);
    assert.equal(remembered[remembered.length - 1].summaryText.includes(huge), false);

    // ④c 补发侧：成员收到的、以及它落盘的 .txt，都是截断后的同一份
    const beat = await a.wg.agent.beat();
    assert.equal(beat.stage.index, 7);
    assert.equal(beat.stage.summaryText, stored.summaryText);
    assert.equal(Buffer.byteLength(beat.stage.summaryText, "utf8") <= STAGE_SUMMARY_MAX_BYTES, true);
    const file = summaryFile(a, 7, "超大阶段");
    assert.equal(fs.readFileSync(file, "utf8"), stored.summaryText);
    assert.equal(stageLines(a).length, 1);
  } finally {
    await a.close();
    await leader.close();
  }
});

test("⑤ 兼容老客户端：心跳不带 sinceStage（按 0 处理）也能收到上一阶段", async () => {
  const leader = await startNode({ label: "replay-5-leader" });
  const a = await startNode({ label: "replay-5-a" });
  try {
    await group(leader, [a]);
    backdateMember(leader.stateDir, a.identity.instanceId);
    const closed = await tool(leader, "wg_stage_close", { stageName: "阶段一" });
    assert.equal(closed.delivery[0].delivered, false);

    // 一条 M5.1 之前的心跳报文：只有 workGroupId + runId，没有 sinceStage。
    const view = a.wg.workGroup.raw();
    const peer = a.wg.peerFor(a.wg.peerStore.get(view.leader.peerId));
    const legacy = await a.wg.transport.heartbeat({
      peer,
      body: { workGroupId: view.workGroupId, runId: a.identity.runId },
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.reply.ok, true);
    assert.equal(legacy.reply.stage.index, 1, "缺 sinceStage = 0 = 落后，仍然补发");
    assert.equal(legacy.reply.stage.name, "阶段一");
    assert.equal(legacy.reply.stage.summaryText, closed.summaryText);

    // 老客户端拿到之后自己落盘也幂等（第二次心跳已带上 sinceStage=1）
    a.wg.stages.replay({
      index: legacy.reply.stage.index,
      name: legacy.reply.stage.name,
      closedAt: legacy.reply.stage.closedAt,
      summaryText: legacy.reply.stage.summaryText,
    });
    const beat = await a.wg.agent.beat();
    assert.equal(beat.stage, null);
    assert.equal(stageLines(a).length, 1);
  } finally {
    await a.close();
    await leader.close();
  }
});

test("⑥ 离线期间连关两阶段：一次心跳补收两条（stages 数组），stage 仍是最新一条，随后不再重发", async () => {
  const leader = await startNode({ label: "replay-6-leader" });
  const a = await startNode({ label: "replay-6-a" });
  try {
    await group(leader, [a]);
    backdateMember(leader.stateDir, a.identity.instanceId);

    const first = await tool(leader, "wg_stage_close", { stageName: "阶段一", nextStage: "阶段二" });
    const second = await tool(leader, "wg_stage_close", { stageName: "阶段二", nextStage: "阶段三" });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.delivery[0].delivered, false);
    assert.equal(second.delivery[0].delivered, false);
    assert.deepEqual(leaderClosedStages(leader.stateDir).map((entry) => entry.index), [1, 2]);

    // 离线成员回来：一拍补收全部错过的阶段
    const beat = await a.wg.agent.beat();
    assert.equal(beat.ok, true);
    assert.equal(beat.stages.length, 2, "补收数组里是每一个错过的阶段");
    assert.deepEqual(beat.stages.map((entry) => entry.index), [1, 2], "数组按阶段先后排序");
    assert.equal(beat.stages[0].name, "阶段一");
    assert.equal(beat.stages[0].summaryText, first.summaryText);
    assert.equal(beat.stages[1].name, "阶段二");
    assert.equal(beat.stages[1].summaryText, second.summaryText);
    assert.equal(beat.stage.index, 2, "stage 字段保持旧口径：最新一条");
    assert.equal(beat.replays.length, 2);
    assert.equal(beat.replays.every((entry) => entry.appended === true), true);
    assert.equal(beat.replay.appended, true, "replay 仍指最后一条，M5.1 口径不变");

    // 两条都幂等落盘：两行、两份正文
    const lines = stageLines(a);
    assert.equal(lines.length, 2);
    assert.deepEqual(lines.map((line) => line.index), [1, 2]);
    assert.equal(fs.readFileSync(summaryFile(a, 1, "阶段一"), "utf8"), first.summaryText);
    assert.equal(fs.readFileSync(summaryFile(a, 2, "阶段二"), "utf8"), second.summaryText);
    assert.equal((await tool(a, "wg_status")).workGroup.lastStage.index, 2);

    // 追上之后不再重发
    const next = await a.wg.agent.beat();
    assert.equal(next.stage, null);
    assert.equal(next.stages.length, 0);
    assert.equal(stageLines(a).length, 2, "已补收的阶段不再写第二行");
  } finally {
    await a.close();
    await leader.close();
  }
});

test("⑦ 记忆有界：关到第 9 个开始淘汰最老；同 index 重收原地替换不增行", async () => {
  const stateDir = tempDir("replay-7-store");
  try {
    const store = createWorkGroupStore({ stateDir });
    store.create({ projectName: "M5.2 有界", instanceId: "leader-12345678", name: "leader" });
    for (let index = 1; index <= CLOSED_STAGES_MAX + 2; index += 1) {
      store.setLastClosedStage({ index, name: `阶段${index}`, closedAt: "2026-01-01T00:00:00.000Z", summaryText: `s${index}` });
    }
    let stages = store.raw().closedStages;
    assert.equal(stages.length, CLOSED_STAGES_MAX, "只保留最近 8 个");
    assert.deepEqual(
      stages.map((entry) => entry.index),
      [3, 4, 5, 6, 7, 8, 9, 10],
      "最老的 1、2 被淘汰",
    );
    assert.equal(stages[stages.length - 1].summaryText, "s10");

    // 同一个 index 再次收尾：原地替换，不新增、不越界
    store.setLastClosedStage({ index: 10, name: "阶段十改", closedAt: "2026-01-02T00:00:00.000Z", summaryText: "s10-v2" });
    stages = store.raw().closedStages;
    assert.equal(stages.length, CLOSED_STAGES_MAX);
    assert.deepEqual(stages.map((entry) => entry.index), [3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(stages[stages.length - 1].name, "阶段十改");
    assert.equal(stages[stages.length - 1].summaryText, "s10-v2");
  } finally {
    removeDir(stateDir);
  }
});

test("⑧ 线上兼容：旧格式单值 lastClosedStage 的 wg.json 读入即迁移，下次写入落成数组", async () => {
  const stateDir = tempDir("replay-8-migrate");
  try {
    // 手工放一份 M5.1 旧格式的 leader wg.json（单值 lastClosedStage，无 closedStages）
    const legacy = {
      version: 1,
      workGroupId: "legacy-workgroup-id",
      projectName: "M5.1 旧格式",
      role: "leader",
      leader: { instanceId: "leader-12345678", name: "leader", peerId: null, lastSeenAt: "2026-01-01T00:00:00.000Z" },
      members: {},
      createdAt: "2026-01-01T00:00:00.000Z",
      lastClosedStage: {
        index: 4,
        name: "旧阶段",
        closedAt: "2026-01-01T09:30:00.000Z",
        summaryText: "== stage closed ==\n旧格式的那份正文",
      },
    };
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, WG_FILE_NAME), JSON.stringify(legacy, null, 2) + "\n", { mode: 0o600 });

    const store = createWorkGroupStore({ stateDir });
    const migrated = store.raw();
    assert.equal(Array.isArray(migrated.closedStages), true, "读入即迁移成数组");
    assert.equal(migrated.closedStages.length, 1);
    assert.deepEqual(migrated.closedStages[0], legacy.lastClosedStage, "单值无损进数组（字段原样保留）");
    assert.equal("lastClosedStage" in migrated, false, "内存视图不再带旧字段");

    // 下一次写入：文件里落的是数组，旧字段消失
    store.setLastClosedStage({ index: 5, name: "新阶段", closedAt: "2026-01-02T00:00:00.000Z", summaryText: "新正文" });
    const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, WG_FILE_NAME), "utf8"));
    assert.equal("lastClosedStage" in onDisk, false);
    assert.deepEqual(
      onDisk.closedStages.map((entry) => entry.index),
      [4, 5],
      "迁移进来的旧条目没有被丢掉",
    );
    assert.equal(onDisk.closedStages[0].summaryText, legacy.lastClosedStage.summaryText);
  } finally {
    removeDir(stateDir);
  }
});
