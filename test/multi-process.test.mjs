// M13 A1b（多进程补洞）的验收用例：一个进程里摆出「同一实例的多个进程」（共享状态目录 +
// 注入 ownerPid / pidAlive + 真实的端口冲突），逐洞覆盖：
// ① 拥有者定时重扫：别的"进程"入组的成员槽位，拥有者不调工具也能发现并起心跳；非拥有者始终不起；
// ② 同实例视图：非拥有者的 wg_status / ctx.self 报实例级事实（listening + 拥有者端口 + heldBy），
//    拥有者自己的形状与现状逐字一致（无 heldBy 键）；
// ③ 工具门放行：非拥有者里 wg_create / wg_invite_code 不再 transport-unavailable；
// ④ 陌生人占口：无标记 → 视图如实 EADDRINUSE、不接管（关掉占口者等 3 个重试周期仍不监听）；
// ⑤ 接管：拥有者活着时不抢；拥有者退出（pid 探活变死）后有界轮询内自己监听、跑起成员心跳、
//    标记换成自己的 ownerPid；
// ⑥ 面板同理：非拥有者的 wg_panel / ctx.panel.view() 报拥有者的端口与令牌（heldBy），拥有者
//    退出后接管面板；
// ⑦ close 清场：close() 之后重扫/接管定时器都不再动作（log 桩断言零新增）；
// ⑧ 标记损坏：坏 JSON 当作没有标记，视图回现状、不抛错、不接管；
// ⑨-⑪ 拥有者循环自愈 ensureOwnerLoops：wg_transfer_leader / wg_leave+再入组 / wg_disband+再以
//    成员入组之后，被 wg-runtime 停掉的槽位心跳立刻被拉回（结构性断言，调用返回后立即读）；
// ⑫ 对照：非拥有者进程里同样的动作之后，自己进程的 heartbeat 仍是 false（含一次真实的成功移交）。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createInstance, PANEL_OWNER_FILE_NAME, TRANSPORT_OWNER_FILE_NAME } from "../lib/instance.mjs";
import { WG_FILE_NAME } from "../lib/workgroup.mjs";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m13-mp-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

function readMark(dir, fileName) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, fileName), "utf8"));
  } catch {
    return null;
  }
}

async function toolRaw(node, name, args = {}, scope) {
  const result = await node.instance.callTool(name, args, scope);
  const text = result.content?.[0]?.text;
  return { result, text, payload: text === undefined ? null : JSON.parse(text), isError: result.isError === true };
}

async function tool(node, name, args = {}, scope) {
  return (await toolRaw(node, name, args, scope)).payload;
}

/** Poll until fn() is true or the deadline passes (timers run on real 50ms+ scales here). */
async function until(fn, timeoutMs = 5000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

/** tcp 占口者：返回 { server, port }；close() 释放端口。 */
function holdPort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

/**
 * 把一份合法的成员槽位 wg.json 手写进 <dir>/groups/<slot>/（模拟另一个进程/会话新建的槽位）。
 * leader.peerId 用本实例自己的 instanceId：peers 表里查无此人，心跳即使被错误地起了也只是
 * 空转、不碰网络 —— 断言全部靠 heartbeat 观测点，不依赖任何真实对端。
 */
function writeMemberSlot(dir, { workGroupId = randomUUID(), projectName = "手写槽", slot = "g-1", leaderPeerId }) {
  fs.mkdirSync(path.join(dir, "groups", slot), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "groups", slot, WG_FILE_NAME),
    JSON.stringify({
      version: 1,
      workGroupId,
      projectName,
      role: "member",
      leader: { instanceId: leaderPeerId, peerId: leaderPeerId, name: "leader", lastSeenAt: new Date().toISOString() },
      members: {},
      createdAt: new Date().toISOString(),
    }),
  );
  return workGroupId;
}

/**
 * 一个实例 = 一个"进程"。ownerPid / pidAlive 由调用方注入（livePids 集合）以区分同一测试
 * 进程里的多个"进程"；端口冲突仍是真实的（第二个实例绑同一个端口 → EADDRINUSE）。
 */
function startAt(dir, { port = 0, ownerPid = process.pid, pidAlive, slotScanMs, transportRetryMs, panelPort = "off", logLines = null } = {}) {
  const instance = createInstance({
    port,
    host: "127.0.0.1",
    stateDir: dir,
    panelPort,
    log: logLines ? (line) => logLines.push(String(line)) : () => {},
    ...(ownerPid !== process.pid ? { ownerPid } : {}),
    ...(pidAlive ? { pidAlive } : {}),
    ...(slotScanMs !== undefined ? { slotScanMs } : {}),
    ...(transportRetryMs !== undefined ? { transportRetryMs } : {}),
  });
  return { dir, instance, identity: instance.status().identity };
}

/**
 * 同实例双"进程"夹具：owner 真实监听（写标记），spectator 撞它的端口（EADDRINUSE）但通过
 * 标记 + pid 探活看见「实例级端点仍由同实例的另一进程服务」。
 */
function sharedDirFixture({ slotScanMs, transportRetryMs = 50, ownerPid = 41001, spectatorPid = 41002 } = {}) {
  const livePids = new Set([ownerPid, spectatorPid]);
  const pidAlive = (pid) => livePids.has(pid);
  const dir = tempDir("mp-shared");
  const owner = startAt(dir, { port: 0, ownerPid, pidAlive, slotScanMs, panelPort: "off" });
  return { dir, owner, ownerPid, spectatorPid, livePids, pidAlive, spectatorArgs: { port: 0, ownerPid: spectatorPid, pidAlive, transportRetryMs, panelPort: "off" } };
}

test("① 拥有者定时重扫：手写的成员槽位不调工具也被发现并起心跳；非拥有者始终不起", async () => {
  const { dir, owner, ownerPid, spectatorArgs, livePids } = sharedDirFixture({ slotScanMs: 50 });
  await tool(owner, "wg_status"); // ready：owner 已监听并写下持有者标记
  const ownerPort = owner.instance.status().transport.port;
  const spectator = startAt(dir, { ...spectatorArgs, port: ownerPort });
  try {
    const gX = writeMemberSlot(dir, { leaderPeerId: owner.identity.instanceId });

    // 拥有者：不调任何工具，50ms 一拍的重扫自己发现它并起循环
    const found = await until(() => {
      const row = owner.instance.groups.find((entry) => entry.key === "g-1");
      return row !== undefined && row.workGroupId === gX && row.heartbeat === true;
    });
    assert.equal(found, true, "the owner's rescan timer discovers the new member slot and runs its heartbeat");

    // 非拥有者：没有重扫定时器，不调工具就一直看不见
    assert.deepEqual(spectator.instance.groups, [], "the non-owner has no scan timer and stays undiscovered");

    // 一次工具调用让它发现，但心跳归属仍归拥有者
    await tool(spectator, "wg_status");
    const row = spectator.instance.groups.find((entry) => entry.key === "g-1");
    assert.ok(row, "the spectator discovers the slot on its next tool call");
    assert.equal(row.heartbeat, false, "the non-owner never runs the slot's heartbeat");
  } finally {
    livePids.delete(ownerPid);
    await owner.instance.close();
    await spectator.instance.close();
    removeDir(dir);
  }
});

test("② 同实例视图：非拥有者报 listening+拥有者端口+heldBy；拥有者自己的形状与现状逐字一致", async () => {
  const { dir, owner, ownerPid, spectatorArgs, livePids } = sharedDirFixture({});
  await tool(owner, "wg_status");
  const ownerPort = owner.instance.status().transport.port;
  const spectator = startAt(dir, { ...spectatorArgs, port: ownerPort });
  try {
    const seen = await tool(spectator, "wg_status");
    assert.deepEqual(
      seen.transport,
      { listening: true, port: ownerPort, reason: null, heldBy: "another-process" },
      "the instance-level endpoint view answers through the sibling's mark",
    );
    const mine = await tool(owner, "wg_status");
    assert.deepEqual(
      mine.transport,
      { listening: true, port: ownerPort, reason: null },
      "the owner's own transport shape is exactly the pre-A1b one (no heldBy key)",
    );
    // ctx.self 同源：面板/工具面拿到的是同一个实例级事实
    assert.deepEqual(spectator.instance.context().self, {
      listening: true,
      port: ownerPort,
      reason: null,
      heldBy: "another-process",
    });
  } finally {
    livePids.delete(ownerPid);
    await owner.instance.close();
    await spectator.instance.close();
    removeDir(dir);
  }
});

test("③ 工具门放行：非拥有者进程里 wg_create / wg_invite_code 不再 transport-unavailable", async () => {
  const { dir, owner, ownerPid, spectatorArgs, livePids } = sharedDirFixture({});
  await tool(owner, "wg_status");
  const ownerPort = owner.instance.status().transport.port;
  const spectator = startAt(dir, { ...spectatorArgs, port: ownerPort });
  try {
    // 旧口径会在这里回结构化的 transport-unavailable；现在闸门按实例级事实放行
    await assert.rejects(
      Promise.resolve().then(() => spectator.instance.callTool("wg_invite_code", {})),
      /wg_invite_code is leader-only/,
      "the gate passed (the refusal is the leader-only check, not transport-unavailable)",
    );
    const created = await tool(spectator, "wg_create", { projectName: "旁观建组" });
    assert.equal(created.ok, true, "a non-owner session can create a group when a sibling serves the port");
    assert.equal(created.workGroup.role, "leader");
  } finally {
    livePids.delete(ownerPid);
    await owner.instance.close();
    await spectator.instance.close();
    removeDir(dir);
  }
});

test("④ 陌生人占口：无标记 → 如实 EADDRINUSE、不接管；占口者退场后也不动", async () => {
  const { server, port } = await holdPort();
  const dir = tempDir("mp-stranger");
  const stranger = startAt(dir, { port, transportRetryMs: 50, panelPort: "off" });
  try {
    await tool(stranger, "wg_status"); // ready：绑定失败
    const seen = await tool(stranger, "wg_status");
    assert.deepEqual(
      seen.transport,
      { listening: false, port, reason: "EADDRINUSE" },
      "no mark in the dir: the view is the honest pre-A1b one (no heldBy)",
    );
    const code = await toolRaw(stranger, "wg_invite_code");
    assert.equal(code.isError, true);
    assert.equal(code.payload.code, "transport-unavailable", "the gate still refuses without a sibling mark");

    // 没有标记 → 接管定时器从未起：占口者退场后等超过 3 个重试周期，仍然不监听
    await new Promise((resolve) => server.close(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(stranger.instance.status().transport.listening, false, "no takeover without a mark");
    assert.equal((await tool(stranger, "wg_status")).transport.reason, "EADDRINUSE");
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
    await stranger.instance.close();
    removeDir(dir);
  }
});

test("⑤ 接管：拥有者活着时不抢；退出后非拥有者自己监听、跑成员心跳、标记换成自己的 pid", async () => {
  const { dir, owner, ownerPid, spectatorArgs, livePids } = sharedDirFixture({ transportRetryMs: 50 });
  await tool(owner, "wg_status");
  const ownerPort = owner.instance.status().transport.port;
  const gX = writeMemberSlot(dir, { leaderPeerId: owner.identity.instanceId });
  const spectator = startAt(dir, { ...spectatorArgs, port: ownerPort });
  try {
    await tool(spectator, "wg_status"); // 发现 g-1（心跳 false，归拥有者）
    await new Promise((resolve) => setTimeout(resolve, 200)); // ≥ 3 个重试周期
    // 「还没接管」的观测点是 heldBy：实例级视图两阶段都是 listening（先 sibling 后自己）
    assert.equal(
      spectator.instance.context().self.heldBy,
      "another-process",
      "while the owner lives, the spectator keeps failing to bind and keeps the sibling view",
    );
    assert.equal(spectator.instance.status().heartbeat.running, false, "the non-owner runs no heartbeat loops yet");

    // 拥有者退场：端口释放 + pid 探活变死
    livePids.delete(ownerPid);
    await owner.instance.close();

    // 接管的观测点：视图切到「本进程自己在听」（heldBy 消失 + listening 为真）——
    // 拥有者刚死、重试拍还没到的那一瞬间 heldBy 也会消失，所以两个条件要同时看。
    const tookOver = await until(() => {
      const self = spectator.instance.context().self;
      return self.listening === true && self.heldBy === undefined;
    });
    assert.equal(tookOver, true, "the spectator takes the freed port within a bounded window");
    const seen = await tool(spectator, "wg_status");
    assert.deepEqual(seen.transport, { listening: true, port: seen.transport.port, reason: null }, "no heldBy after takeover");
    const row = await until(() => {
      const entry = spectator.instance.groups.find((item) => item.key === "g-1");
      return entry !== undefined && entry.heartbeat === true;
    });
    assert.equal(row, true, "the member slot's heartbeat loop now runs in the takeover process");
    const mark = readMark(dir, TRANSPORT_OWNER_FILE_NAME);
    assert.equal(mark?.pid, spectatorArgs.ownerPid, "the mark now names the takeover process");
  } finally {
    livePids.delete(spectatorArgs.ownerPid);
    await spectator.instance.close();
    await owner.instance.close();
    removeDir(dir);
  }
});

test("⑥ 面板：非拥有者报拥有者的端口与令牌（heldBy）；拥有者退出后接管面板", async () => {
  const dir = tempDir("mp-panel");
  const livePids = new Set([41001, 41002]);
  const pidAlive = (pid) => livePids.has(pid);
  const owner = startAt(dir, { port: 0, ownerPid: 41001, pidAlive, panelPort: 0 });
  await tool(owner, "wg_status");
  const ownerPanel = await tool(owner, "wg_panel");
  assert.equal(ownerPanel.ok, true);
  const spectator = startAt(dir, {
    port: owner.instance.status().transport.port,
    ownerPid: 41002,
    pidAlive,
    transportRetryMs: 50,
    panelPort: ownerPanel.port, // 面板端口也撞同一个真实端口 → EADDRINUSE
  });
  try {
    const view = spectator.instance.context().panel.view();
    assert.deepEqual(
      view,
      { ok: true, listening: true, port: ownerPanel.port, urlPath: ownerPanel.urlPath, heldBy: "another-process" },
      "the sibling panel view carries the owner's real port and token",
    );
    const viaTool = await tool(spectator, "wg_panel");
    assert.deepEqual(viaTool, { ok: true, listening: true, port: ownerPanel.port, urlPath: ownerPanel.urlPath });

    livePids.delete(41001);
    await owner.instance.close();

    // 接管后面板还是同一个端口（配置没变），换的是令牌：urlPath 变了、heldBy 消失了
    const tookOver = await until(async () => {
      const panel = await tool(spectator, "wg_panel");
      return panel.ok === true && panel.urlPath !== ownerPanel.urlPath;
    });
    assert.equal(tookOver, true, "the spectator takes over the panel after the owner is gone");
    const own = await tool(spectator, "wg_panel");
    assert.equal(own.port, ownerPanel.port, "the takeover keeps the panel on the same configured port");
    assert.equal(own.urlPath.startsWith("/?token="), true);
    const ownView = spectator.instance.context().panel.view();
    assert.equal(ownView.heldBy, undefined, "no heldBy once the panel is truly ours");
    assert.equal(ownView.port, own.port);
    assert.notEqual(ownView.urlPath, ownerPanel.urlPath, "the fresh panel minted its own token");
  } finally {
    await spectator.instance.close();
    await owner.instance.close();
    removeDir(dir);
  }
});

test("⑦ close 清场：close() 之后重扫/接管都不再动作（log 桩零新增），groups 视图回到空", async () => {
  const dir = tempDir("mp-close");
  const logLines = [];
  const owner = startAt(dir, { port: 0, ownerPid: 41001, slotScanMs: 50, pidAlive: (pid) => pid === 41001, logLines, panelPort: "off" });
  try {
    await tool(owner, "wg_status");
    await owner.instance.close();
    const linesAfterClose = logLines.length;
    assert.deepEqual(owner.instance.groups, [], "the closed registry exposes no slots");

    // close 之后再出现的新槽位：没有任何定时器会去发现它
    writeMemberSlot(dir, { leaderPeerId: owner.identity.instanceId });
    await new Promise((resolve) => setTimeout(resolve, 300)); // ≥ 5 个扫描周期
    assert.equal(logLines.length, linesAfterClose, "no rescan/takeover activity after close()");
    assert.deepEqual(owner.instance.groups, []);
  } finally {
    await owner.instance.close();
    removeDir(dir);
  }
});

test("⑧ 标记损坏：坏 JSON 当作没有标记 —— 视图回现状、不抛错、不接管", async () => {
  const { server, port } = await holdPort();
  const dir = tempDir("mp-corrupt");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, TRANSPORT_OWNER_FILE_NAME), "not-json{{{", { flag: "w" });
  const broken = startAt(dir, { port, transportRetryMs: 50, panelPort: "off" });
  try {
    await tool(broken, "wg_status");
    const seen = await tool(broken, "wg_status");
    assert.deepEqual(seen.transport, { listening: false, port, reason: "EADDRINUSE" }, "a corrupt mark is no mark");
    const code = await toolRaw(broken, "wg_invite_code");
    assert.equal(code.payload.code, "transport-unavailable");
    await new Promise((resolve) => server.close(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(broken.instance.status().transport.listening, false, "no takeover on a corrupt mark");
    assert.equal((await tool(broken, "wg_status")).transport.reason, "EADDRINUSE");
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
    await broken.instance.close();
    removeDir(dir);
  }
});

/** 两个独立实例（各自的状态目录、各自真实监听）：自愈用例的最小组件。 */
async function ownerAndMember({ leaderName = "自愈组" } = {}) {
  const a = startAt(tempDir("mp-heal-a"), { panelPort: "off" });
  const b = startAt(tempDir("mp-heal-b"), { panelPort: "off" });
  const created = await tool(a, "wg_create", { projectName: leaderName });
  await tool(b, "wg_join", { code: created.pairCode.code, endpoint: `http://127.0.0.1:${a.instance.status().transport.port}` });
  await tool(a, "wg_approve", { peerId: b.identity.instanceId });
  return { a, b, g1: created.workGroup.workGroupId };
}

test("⑨ 自愈·移交：wg_transfer_leader 之后旧 leader 降为成员，心跳立刻被拉回", async () => {
  const { a, b, g1 } = await ownerAndMember({ leaderName: "移交组" });
  try {
    const out = await tool(a, "wg_transfer_leader", { peerId: b.identity.instanceId });
    assert.equal(out.ok, true);
    // wg-runtime 的 demote 路径当场停了这条槽位的心跳；拥有者进程的 routedCall finally 立刻拉回
    const row = a.instance.groups.find((entry) => entry.workGroupId === g1);
    assert.ok(row, "the demoted slot is still an active group of this instance");
    assert.equal(row.heartbeat, true, "the demoted member slot keeps beating right after the handover");
  } finally {
    await a.instance.close();
    await b.instance.close();
    removeDir(a.dir);
    removeDir(b.dir);
  }
});

test("⑩ 自愈·退出再入组：wg_leave 之后再 wg_join，同一槽位的心跳重新跑起来", async () => {
  const { a, b } = await ownerAndMember({ leaderName: "再入组" });
  try {
    const left = await tool(b, "wg_leave");
    assert.equal(left.ok, true);
    assert.deepEqual(b.instance.groups, [], "the member slot is empty after the leave");

    const code = (await tool(a, "wg_invite_code")).pairCode;
    const joined = await tool(b, "wg_join", { code: code.code, endpoint: `http://127.0.0.1:${a.instance.status().transport.port}` });
    assert.equal(joined.ok, true, "the same process rejoins as a member");
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });
    const rows = b.instance.groups;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].role, "member");
    assert.equal(rows[0].heartbeat, true, "the reused slot runtime beats again after the rejoin");
  } finally {
    await a.instance.close();
    await b.instance.close();
    removeDir(a.dir);
    removeDir(b.dir);
  }
});

test("⑪ 自愈·解散再以成员入组：wg_disband 停掉的心跳在复用的 primary 槽位上重新跑起来", async () => {
  // 顺序照缺陷原样：B 先在 primary 当 leader、解散，然后以成员身份入另一个组 —— 入组复用
  // 那个被停掉心跳的 primary 运行时（primary 槽位永不拆除），自愈负责把它拉回来。
  const a = startAt(tempDir("mp-heal-da"), { panelPort: "off" });
  const b = startAt(tempDir("mp-heal-db"), { panelPort: "off" });
  try {
    const mine = await tool(b, "wg_create", { projectName: "我自己的组" });
    assert.equal(mine.ok, true, "B leads its own group in primary first");
    const created = await tool(a, "wg_create", { projectName: "别人的组" });
    const joined = await tool(b, "wg_join", { code: created.pairCode.code, endpoint: `http://127.0.0.1:${a.instance.status().transport.port}` });
    assert.equal(joined.ok, true, "B joins A's group into its g-1 slot");
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });

    const out = await tool(b, "wg_disband", { group: "primary" });
    assert.equal(out.ok, true, "B disbands its own primary-held group");
    const after = b.instance.groups;
    assert.equal(after.length, 1, "only the member slot remains");
    assert.equal(after[0].key, "g-1");

    const third = await tool(a, "wg_create", { projectName: "第三个组" });
    const join3 = await tool(b, "wg_join", { code: third.pairCode.code, endpoint: `http://127.0.0.1:${a.instance.status().transport.port}` });
    assert.equal(join3.ok, true);
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });

    const rows = b.instance.groups;
    assert.equal(rows.length, 2);
    const reused = rows.find((row) => row.key === "primary");
    assert.ok(reused, "the emptied primary slot was reused for the new membership");
    assert.equal(reused.projectName, "第三个组");
    assert.equal(reused.heartbeat, true, "the stopped slot heartbeat is restarted by the self-heal");
    const kept = rows.find((row) => row.key === "g-1");
    assert.equal(kept?.heartbeat, true);
  } finally {
    await a.instance.close();
    await b.instance.close();
    removeDir(a.dir);
    removeDir(b.dir);
  }
});

test("⑫ 对照：非拥有者进程里 wg_leave / 成功的 wg_transfer_leader 之后，自己进程的心跳仍是 false", async () => {
  const { dir, owner, spectatorArgs, livePids } = sharedDirFixture({});
  await tool(owner, "wg_status");
  const ownerPort = owner.instance.status().transport.port;
  const spectator = startAt(dir, { ...spectatorArgs, port: ownerPort });
  // 第三个节点：真实加入旁观组、真实接管领导权
  const third = startAt(tempDir("mp-heal-third"), { panelPort: "off" });
  try {
    // 非拥有者建组（③ 的放行），拿码让第三个节点入组 —— 配对/入组都落在拥有者的端口上
    const created = await tool(spectator, "wg_create", { projectName: "旁观领导组" });
    assert.equal(created.ok, true);
    // 先让拥有者重扫一遍发现新组：C 的配对要由拥有者的服务应答「码属于哪个组」
    await tool(owner, "wg_status");
    const joined = await tool(third, "wg_join", { code: created.pairCode.code, endpoint: `http://127.0.0.1:${ownerPort}` });
    assert.equal(joined.ok, true);
    await tool(spectator, "wg_approve", { peerId: third.identity.instanceId });

    // 等第三个节点的心跳把它抬成 active（真实 2s 心跳，走拥有者的端口）
    const active = await until(async () => {
      const seen = await tool(spectator, "wg_status");
      const row = seen.workGroup.members.find((member) => member.peerId === third.identity.instanceId);
      return row?.status === "active";
    });
    assert.equal(active, true, "precondition: the member is active through the owner's port");

    // 成功的移交：wg-runtime 的 demote 当场停掉这条槽位的心跳
    const out = await tool(spectator, "wg_transfer_leader", { peerId: third.identity.instanceId });
    assert.equal(out.ok, true);
    const row = spectator.instance.groups.find((entry) => entry.projectName === "旁观领导组");
    assert.ok(row);
    assert.equal(row.role, "member");
    assert.equal(row.heartbeat, false, "the non-owner does not run the loop even after its own transfer");
    // 循环归拥有者：同一槽位在拥有者进程里跳着
    await tool(owner, "wg_status");
    const ownerRow = owner.instance.groups.find((entry) => entry.projectName === "旁观领导组");
    assert.equal(ownerRow?.heartbeat, true, "the transport owner serves the demoted slot's heartbeat");

    // wg_leave 对照：本地退出照常，重新手写槽位被发现后心跳仍归拥有者
    const left = await tool(spectator, "wg_leave", { group: created.workGroup.workGroupId });
    assert.equal(left.ok, true);
    assert.equal(left.delivered, true);
    writeMemberSlot(dir, { projectName: "再写一个", leaderPeerId: owner.identity.instanceId });
    await tool(spectator, "wg_status");
    const again = spectator.instance.groups.find((entry) => entry.projectName === "再写一个");
    assert.ok(again, "the spectator rediscovers the rewritten slot");
    assert.equal(again.heartbeat, false, "still no heartbeat loop in the non-owner");
    await tool(owner, "wg_status");
    assert.equal(
      owner.instance.groups.find((entry) => entry.projectName === "再写一个")?.heartbeat,
      true,
      "the owner runs that one too",
    );
  } finally {
    await closeAll(spectator, third, owner);
    removeDir(dir);
    removeDir(third.dir);
  }
});

async function closeAll(...nodes) {
  for (const node of nodes) {
    if (node) await node.instance.close();
  }
}
