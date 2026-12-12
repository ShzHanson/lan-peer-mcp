// 运期第四批 X 波（M13 收尾三个限制，都在组合层）的验收用例：
// ① 空槽认领锁：两个「进程」（同状态目录、注入 ownerPid/pidAlive）同时 wg_create → 落在两个
//    不同的槽（primary + g-1），两组都在；
// ② 两个「进程」同时 wg_join（两个第三方 leader 各发一枚码）→ 两个不同的槽，成员关系都完好；
// ③ wg_join 失败（endpoint 不可达）之后认领被释放 → 下一次取槽拿到的还是同一个槽；
// ④ 认领判定（登记表层）：别人的活认领被跳过（去下一个槽 / 新建）、持有者已死接管、时间戳
//    超过 TTL 接管、自己的认领复用、崩溃残留（pid 已死）不挡下一次建组；
// ⑤ 单进程单会话既有行为不变：一次成功的 wg_create 之后状态目录里没有 slot-claim.json 残留；
// ⑥ wg_report 不带 group：按 taskId 回落到任务所在的那个槽位，复命落在那组的 leader；
// ⑦ wg_tasks 不带 group：当前组没有欠复命任务、恰好另一个成员槽位有 → 回落到它；当前组自己
//    有 → 留在当前组；显式 group 优先；
// ⑧ wg_interrupt / wg_correct（leader 侧两组）不带 group：按 taskId 作用于任务所在的组；
// ⑨ 单组实例：回落规则不改变任何结果（对照）；
// ⑩ 次级槽位被 leader 解散之后：当前组原本是它的调用域里 wg_groups 的 lost / lastDisbanded
//    指向它（reason "disbanded"），别的调用域 lost 为 null；
// ⑪ 本机 wg_leave 退出之后：lost.reason === "left"，旧选择器的报文说明已退出；
// ⑫ 解散之后用 id / 组名 / 唯一前缀当选择器：仍 unknown-group，但报文说明已于某时刻解散；
// ⑬ 没丢过组两键为 null；陈年（旧格式）解散记录 + 槽位已被新组复用 → slotEmpty:false；
// ⑭ 全部空槽被别人的活认领占住、新建槽位也认领不到 → slot-busy（工具结果形状，码在词表里）。
// ⑮ wg_use 对「本实例解散的次级槽位组」：仍 unknown-group，报文说明已于某时刻解散（wg_use 的
//    group 是要切的目标，走不到 routeTool 的解析，报文在 protocol.mjs 自己拼）；
// ⑯ wg_use 对「本机退出的次级槽位组」：报文说明本机已退出；
// ⑰ wg_use 对从没丢过组的选择器：报文逐字保持原句；
// ⑱ 协议层（手造 context）：groups 视图没有 lostMatch（旧形状）时，wg_use 的报文仍是原句。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createInstance } from "../lib/instance.mjs";
import { createGroupRegistry, GROUPS_DIR_NAME, GroupRegistryError, SLOT_CLAIM_FILE_NAME } from "../lib/group-registry.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { TOOL_ERROR_CODES, callTool } from "../mcp/protocol.mjs";
import { WG_FILE_NAME } from "../lib/workgroup.mjs";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-fb-" + label + "-" + randomUUID());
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

/** 状态目录里还剩几份认领文件（含各槽位；测试断言「不留痕」用）。 */
function claimFiles(dir) {
  const out = [];
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === SLOT_CLAIM_FILE_NAME) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** 手写一份认领文件（模拟另一个会话进程的认领 / 进程崩溃的残留）。 */
function writeClaim(dir, { pid, at }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SLOT_CLAIM_FILE_NAME), JSON.stringify({ pid, at }), { encoding: "utf8" });
}

function readClaim(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, SLOT_CLAIM_FILE_NAME), "utf8"));
  } catch {
    return null;
  }
}

/** 手写一份在组的 wg.json（登记表层用例；与 test/multi-group.test.mjs ④b 同一形状）。 */
function writeLeaderWg(dir, { workGroupId, projectName }) {
  fs.writeFileSync(
    path.join(dir, WG_FILE_NAME),
    JSON.stringify({ version: 1, workGroupId, projectName, role: "leader", leader: {}, members: {} }),
  );
}

/** One full instance on an OS-assigned loopback port; the panel is off. */
function startNodeAt(stateDir) {
  const instance = createInstance({
    port: 0,
    host: "127.0.0.1",
    stateDir,
    panelPort: "off",
    log: () => {},
  });
  const identity = instance.status().identity;
  return { stateDir, instance, identity };
}

function startNode(label) {
  return startNodeAt(tempDir(label));
}

/**
 * 一个实例 = 一个「进程」。ownerPid / pidAlive 注入（livePids 集合）以区分同一测试进程里的
 * 多个「进程」——手法与 test/multi-process.test.mjs 相同；端口各自 OS 分配，互不冲突。
 */
function startShared(dir, ownerPid, livePids) {
  const instance = createInstance({
    port: 0,
    host: "127.0.0.1",
    stateDir: dir,
    panelPort: "off",
    log: () => {},
    ownerPid,
    pidAlive: (pid) => livePids.has(pid),
  });
  const identity = instance.status().identity;
  return { stateDir: dir, instance, identity };
}

async function toolRaw(node, name, args = {}, scope) {
  const result = await node.instance.callTool(name, args, scope);
  const text = result.content?.[0]?.text;
  return { result, text, payload: text === undefined ? null : JSON.parse(text), isError: result.isError === true };
}

async function tool(node, name, args = {}, scope) {
  return (await toolRaw(node, name, args, scope)).payload;
}

/** The instance's own peer URL, straight out of wg_status.transport (the wg_join endpoint). */
async function urlOf(node) {
  const status = await tool(node, "wg_status");
  assert.equal(status.transport.listening, true, "precondition: the peer transport is listening");
  return `http://127.0.0.1:${status.transport.port}`;
}

async function closeNodes(...nodes) {
  for (const node of nodes) {
    if (node) await node.instance.close();
  }
}

/** 收场：关全部节点 + 删全部状态目录（半途而废的夹具也要把监听口收干净）。 */
async function cleanup(rows) {
  await closeNodes(...rows.filter(Boolean));
  for (const row of rows) {
    if (row) removeDir(row.stateDir);
  }
}

/**
 * ⑥⑦ 的夹具：甲（la 领导）与乙（lb 领导）两个组，c 先后以成员身份入两边 —— c 的 primary
 * 在甲组、g-1 在乙组，两个都是成员槽位（wg_tasks 回落的门槛就是「多个成员槽位」）。
 */
async function memberOfTwoGroups() {
  const la = startNode("fb-la");
  const lb = startNode("fb-lb");
  const c = startNode("fb-c");
  try {
    const createdA = await tool(la, "wg_create", { projectName: "甲组" });
    assert.equal(createdA.ok, true);
    const gA = createdA.workGroup.workGroupId;
    const joinedA = await tool(c, "wg_join", { code: createdA.pairCode.code, endpoint: await urlOf(la) });
    assert.equal(joinedA.ok, true);
    await tool(la, "wg_approve", { peerId: c.identity.instanceId });
    const createdB = await tool(lb, "wg_create", { projectName: "乙组" });
    assert.equal(createdB.ok, true);
    const gB = createdB.workGroup.workGroupId;
    const joinedB = await tool(c, "wg_join", { code: createdB.pairCode.code, endpoint: await urlOf(lb) });
    assert.equal(joinedB.ok, true);
    await tool(lb, "wg_approve", { peerId: c.identity.instanceId });
    return { la, lb, c, gA, gB };
  } catch (err) {
    await cleanup([la, lb, c]).catch(() => {});
    throw err;
  }
}

/**
 * ⑧ 的夹具：a 一个实例领导两个组（primary 甲、g-1 乙），m 是两边的成员 —— 派工账本分属
 * a 的两个槽位，按 taskId 的回落就在这两份账本之间挑。
 */
async function leaderOfTwoGroups() {
  const a = startNode("fb-la2");
  const m = startNode("fb-m2");
  try {
    const createdA = await tool(a, "wg_create", { projectName: "甲组" });
    assert.equal(createdA.ok, true);
    const gA = createdA.workGroup.workGroupId;
    const joinedA = await tool(m, "wg_join", { code: createdA.pairCode.code, endpoint: await urlOf(a) });
    assert.equal(joinedA.ok, true);
    await tool(a, "wg_approve", { peerId: m.identity.instanceId });
    const createdB = await tool(a, "wg_create", { projectName: "乙组" });
    assert.equal(createdB.ok, true);
    const gB = createdB.workGroup.workGroupId;
    const joinedB = await tool(m, "wg_join", { code: createdB.pairCode.code, endpoint: await urlOf(a) });
    assert.equal(joinedB.ok, true);
    await tool(a, "wg_approve", { peerId: m.identity.instanceId });
    return { a, m, gA, gB };
  } catch (err) {
    await cleanup([a, m]).catch(() => {});
    throw err;
  }
}

/**
 * ⑩⑫ 的夹具（同 test/multi-group.test.mjs 的 twoGroups）：a 领导甲组（primary）+ 乙组成员
 * （g-1），b 反向 —— b 领导乙组，解散时 a 的默认调用域当前组正是乙组。
 */
async function twoGroupsCross() {
  const a = startNode("fb-lost-a");
  const b = startNode("fb-lost-b");
  try {
    const createdA = await tool(a, "wg_create", { projectName: "甲组" });
    assert.equal(createdA.ok, true);
    const gA = createdA.workGroup.workGroupId;
    const joinedA = await tool(b, "wg_join", { code: createdA.pairCode.code, endpoint: await urlOf(a) });
    assert.equal(joinedA.ok, true);
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });
    const createdB = await tool(b, "wg_create", { projectName: "乙组" });
    assert.equal(createdB.ok, true);
    const gB = createdB.workGroup.workGroupId;
    const joinedB = await tool(a, "wg_join", { code: createdB.pairCode.code, endpoint: await urlOf(b) });
    assert.equal(joinedB.ok, true);
    await tool(b, "wg_approve", { peerId: a.identity.instanceId });
    // a 的 default 域当前组 = wg_join 进去的乙组（PLAN §6.7 设计 3）
    assert.equal((await tool(a, "wg_status")).workGroup.workGroupId, gB);
    return { a, b, gA, gB, nameB: "乙组" };
  } catch (err) {
    await cleanup([a, b]).catch(() => {});
    throw err;
  }
}

test("① 认领锁：两个「进程」同时 wg_create → 落在两个不同的槽，两个组都在", async () => {
  const dir = tempDir("fb-race-create");
  const livePids = new Set([42001, 42002]);
  const pa = startShared(dir, 42001, livePids);
  const pb = startShared(dir, 42002, livePids);
  try {
    await tool(pa, "wg_status");
    await tool(pb, "wg_status");
    const [ra, rb] = await Promise.all([
      tool(pa, "wg_create", { projectName: "进程甲的组" }),
      tool(pb, "wg_create", { projectName: "进程乙的组" }),
    ]);
    assert.equal(ra.ok, true, "the first session's create succeeds");
    assert.equal(rb.ok, true, "the second session's create succeeds too — not the same slot");
    assert.notEqual(ra.workGroup.workGroupId, rb.workGroup.workGroupId);

    // 两个槽各有一份 wg.json：primary 一份、g-1 一份，组 id 与各自响应一一对应
    const primaryWg = readJson(path.join(dir, WG_FILE_NAME));
    const slotWg = readJson(path.join(dir, GROUPS_DIR_NAME, "g-1", WG_FILE_NAME));
    assert.deepEqual(
      new Set([primaryWg.workGroupId, slotWg.workGroupId]),
      new Set([ra.workGroup.workGroupId, rb.workGroup.workGroupId]),
      "the two creates landed in two different slots, one per group",
    );
    assert.deepEqual(
      new Set([primaryWg.projectName, slotWg.projectName]),
      new Set(["进程甲的组", "进程乙的组"]),
    );

    // 两个「进程」的视图都看见两个组；认领文件一个都不剩
    await tool(pa, "wg_status");
    await tool(pb, "wg_status");
    assert.deepEqual(
      pa.instance.groups.map((row) => row.key).sort(),
      ["g-1", "primary"],
    );
    assert.deepEqual(pb.instance.groups.map((row) => row.key).sort(), ["g-1", "primary"]);
    assert.deepEqual(claimFiles(dir), [], "no slot-claim.json survives two racing creates");
  } finally {
    livePids.delete(42001);
    livePids.delete(42002);
    await cleanup([pa, pb]);
  }
});

test("② 认领锁：两个「进程」同时 wg_join（两个第三方 leader 各发一枚码）→ 两个不同的槽，成员关系都完好", async () => {
  const l1 = startNode("fb-join-l1");
  const l2 = startNode("fb-join-l2");
  const dir = tempDir("fb-race-join");
  const livePids = new Set([43001, 43002]);
  const pa = startShared(dir, 43001, livePids);
  const pb = startShared(dir, 43002, livePids);
  try {
    const created1 = await tool(l1, "wg_create", { projectName: "第三方组一" });
    const created2 = await tool(l2, "wg_create", { projectName: "第三方组二" });
    assert.equal(created1.ok, true);
    assert.equal(created2.ok, true);
    const endpoint1 = await urlOf(l1);
    const endpoint2 = await urlOf(l2);

    const [r1, r2] = await Promise.all([
      tool(pa, "wg_join", { code: created1.pairCode.code, endpoint: endpoint1 }),
      tool(pb, "wg_join", { code: created2.pairCode.code, endpoint: endpoint2 }),
    ]);
    assert.equal(r1.ok, true, "the first session's join succeeds");
    assert.equal(r2.ok, true, "the second session's join succeeds too — not the same slot");
    assert.equal(r1.workGroup.workGroupId, created1.workGroup.workGroupId);
    assert.equal(r2.workGroup.workGroupId, created2.workGroup.workGroupId);
    assert.notEqual(r1.workGroup.workGroupId, r2.workGroup.workGroupId);

    // 两个槽各有一份成员 wg.json，分属两个组
    const primaryWg = readJson(path.join(dir, WG_FILE_NAME));
    const slotWg = readJson(path.join(dir, GROUPS_DIR_NAME, "g-1", WG_FILE_NAME));
    assert.deepEqual(
      new Set([primaryWg.workGroupId, slotWg.workGroupId]),
      new Set([created1.workGroup.workGroupId, created2.workGroup.workGroupId]),
    );
    for (const wg of [primaryWg, slotWg]) {
      assert.equal(wg.role, "member");
    }

    // 两个组成员关系都完好：各自 leader 的成员表里有这个身份、认领文件一个不剩
    await tool(l1, "wg_status");
    await tool(l2, "wg_status");
    const roster1 = await tool(l1, "wg_status", { group: created1.workGroup.workGroupId });
    assert.ok(
      roster1.workGroup.members.some((member) => member.peerId === pa.identity.instanceId),
      "the joined identity is on leader 1's member table",
    );
    const roster2 = await tool(l2, "wg_status", { group: created2.workGroup.workGroupId });
    assert.ok(
      roster2.workGroup.members.some((member) => member.peerId === pa.identity.instanceId),
      "the same identity is on leader 2's member table (same instanceId, two slots)",
    );
    assert.deepEqual(claimFiles(dir), []);
  } finally {
    livePids.delete(43001);
    livePids.delete(43002);
    await cleanup([l1, l2, pa, pb]);
  }
});

test("③ wg_join 失败之后认领被释放：下一次取槽拿到的还是同一个槽（primary）", async () => {
  const node = startNode("fb-join-fail");
  try {
    // endpoint 指到没人听的口：配对失败，槽位不该被钉死
    const failed = await toolRaw(node, "wg_join", { code: "000000", endpoint: "http://127.0.0.1:1" });
    assert.equal(failed.isError, true);
    assert.equal(failed.payload.ok, false);
    assert.deepEqual(node.instance.groups, [], "the failed join wrote no group state");
    assert.deepEqual(claimFiles(node.stateDir), [], "the failed join left no claim behind");

    // 下一次取槽还是 primary：新组落在根目录，而不是又开一个 g-1
    const created = await tool(node, "wg_create", { projectName: "回收同一槽" });
    assert.equal(created.ok, true);
    assert.equal(readJson(path.join(node.stateDir, WG_FILE_NAME)).workGroupId, created.workGroup.workGroupId);
    assert.equal(fs.existsSync(path.join(node.stateDir, GROUPS_DIR_NAME)), false, "no g-1 was created");
    assert.deepEqual(claimFiles(node.stateDir), []);
  } finally {
    await cleanup([node]);
  }
});

test("④ 认领判定：别人的活认领跳过、死/超时接管、自己的复用、崩溃残留不挡路", () => {
  const NOW = Date.now();
  const iso = (ms) => new Date(ms).toISOString();

  // ④a 别人的活认领：跳过 g-1，新建 g-2
  const dirA = tempDir("fb-claim-live");
  const identityA = loadIdentity({ stateDir: dirA });
  writeLeaderWg(dirA, { workGroupId: "cccc1111-0000-4000-8000-000000000001", projectName: "占住 primary 的组" });
  writeClaim(path.join(dirA, GROUPS_DIR_NAME, "g-1"), { pid: 42222, at: iso(NOW) });
  const ra = createGroupRegistry({
    identity: identityA,
    stateDir: dirA,
    log: () => {},
    claimPid: 42111,
    pidAlive: (pid) => pid === 42222,
  });
  try {
    const slot = ra.acquireEmpty();
    assert.equal(slot.key, "g-2", "a live foreign claim on g-1 pushes the take to a brand-new slot");
    assert.equal(slot.claimed, true);
    assert.deepEqual(readClaim(path.join(dirA, GROUPS_DIR_NAME, "g-1")), { pid: 42222, at: iso(NOW) }, "the live claim is untouched");
    assert.equal(readClaim(path.join(dirA, GROUPS_DIR_NAME, "g-2"))?.pid, 42111, "the new slot carries our own claim");
    ra.releaseClaim(slot.key);
    assert.equal(readClaim(path.join(dirA, GROUPS_DIR_NAME, "g-2")), null, "releaseClaim removes our own claim");
  } finally {
    ra.close();
    removeDir(dirA);
  }

  // ④b 持有者进程已死 → 接管
  const dirB = tempDir("fb-claim-dead");
  const identityB = loadIdentity({ stateDir: dirB });
  writeLeaderWg(dirB, { workGroupId: "cccc2222-0000-4000-8000-000000000002", projectName: "占住 primary 的组" });
  writeClaim(path.join(dirB, GROUPS_DIR_NAME, "g-1"), { pid: 49999, at: iso(NOW) });
  const rb = createGroupRegistry({
    identity: identityB,
    stateDir: dirB,
    log: () => {},
    claimPid: 42111,
    pidAlive: (pid) => pid === 42222,
  });
  try {
    const slot = rb.acquireEmpty();
    assert.equal(slot.key, "g-1", "a dead holder's claim is taken over, not skipped");
    assert.equal(readClaim(path.join(dirB, GROUPS_DIR_NAME, "g-1"))?.pid, 42111);
    rb.releaseClaim(slot.key);
  } finally {
    rb.close();
    removeDir(dirB);
  }

  // ④c 时间戳超过 TTL（持有者还活着）→ 接管
  const dirC = tempDir("fb-claim-ttl");
  const identityC = loadIdentity({ stateDir: dirC });
  writeLeaderWg(dirC, { workGroupId: "cccc3333-0000-4000-8000-000000000003", projectName: "占住 primary 的组" });
  writeClaim(path.join(dirC, GROUPS_DIR_NAME, "g-1"), { pid: 42222, at: iso(NOW - 61000) });
  const rc = createGroupRegistry({
    identity: identityC,
    stateDir: dirC,
    log: () => {},
    claimPid: 42111,
    pidAlive: (pid) => pid === 42222,
    claimTtlMs: 60000,
  });
  try {
    const slot = rc.acquireEmpty();
    assert.equal(slot.key, "g-1", "an expired claim is taken over even while its holder lives");
    rc.releaseClaim(slot.key);
  } finally {
    rc.close();
    removeDir(dirC);
  }

  // ④d 认领文件里是自己的 pid → 视为自己的，直接复用
  const dirD = tempDir("fb-claim-own");
  const identityD = loadIdentity({ stateDir: dirD });
  writeLeaderWg(dirD, { workGroupId: "cccc4444-0000-4000-8000-000000000004", projectName: "占住 primary 的组" });
  writeClaim(path.join(dirD, GROUPS_DIR_NAME, "g-1"), { pid: 42111, at: iso(NOW) });
  const rd = createGroupRegistry({
    identity: identityD,
    stateDir: dirD,
    log: () => {},
    claimPid: 42111,
    pidAlive: (pid) => pid === 42222,
  });
  try {
    const slot = rd.acquireEmpty();
    assert.equal(slot.key, "g-1", "our own claim marks the slot as ours to reuse");
    rd.releaseClaim(slot.key);
    assert.equal(readClaim(path.join(dirD, GROUPS_DIR_NAME, "g-1")), null);
  } finally {
    rd.close();
    removeDir(dirD);
  }

  // ④e 崩溃残留：primary 槽位上一份 pid 已死的认领，不影响下一次建组
  const dirE = tempDir("fb-claim-crash");
  const identityE = loadIdentity({ stateDir: dirE });
  writeClaim(dirE, { pid: 49999, at: iso(NOW) });
  const re = createGroupRegistry({
    identity: identityE,
    stateDir: dirE,
    log: () => {},
    claimPid: 42111,
    pidAlive: (pid) => pid === 42222,
  });
  try {
    const slot = re.acquireEmpty();
    assert.equal(slot.key, "primary", "a crash-left claim on primary does not block the next create");
    assert.equal(readClaim(dirE)?.pid, 42111);
    re.releaseClaim(slot.key);
    assert.deepEqual(claimFiles(dirE), []);
  } finally {
    re.close();
    removeDir(dirE);
  }
});

test("⑤ 单进程单会话既有行为不变：成功的 wg_create 之后状态目录里没有 slot-claim.json 残留", async () => {
  const node = startNode("fb-no-residue");
  try {
    const first = await tool(node, "wg_create", { projectName: "第一组" });
    assert.equal(first.ok, true);
    assert.deepEqual(
      node.instance.groups.map((row) => [row.key, row.role]),
      [["primary", "leader"]],
      "the first group still lands in primary exactly as before",
    );
    assert.deepEqual(claimFiles(node.stateDir), [], "no claim file survives a successful create in primary");

    const second = await tool(node, "wg_create", { projectName: "第二组" });
    assert.equal(second.ok, true);
    assert.deepEqual(
      node.instance.groups.map((row) => row.key).sort(),
      ["g-1", "primary"],
      "the second group still opens a second slot exactly as before",
    );
    assert.deepEqual(claimFiles(node.stateDir), [], "no claim file survives in either slot");
  } finally {
    await cleanup([node]);
  }
});

test("⑥ wg_report 不带 group：按 taskId 回落到任务所在的槽位，复命落在那组的 leader", async () => {
  const { la, lb, c, gA, gB } = await memberOfTwoGroups();
  try {
    const spawned = await tool(lb, "wg_spawn", {
      peerId: c.identity.instanceId,
      title: "乙组的活",
      instruction: "只入乙组的账本。",
      taskId: "fb-rep-b",
      group: gB,
    });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.delivered, true, "precondition: the push landed in c's g-1 mirror");

    // 当前组 = 甲组的调用域（s1 的初始规则：primary 在组 → primary）里不带 group 复命
    assert.equal((await tool(c, "wg_status", {}, { session: "s1" })).workGroup.workGroupId, gA);
    const reported = await tool(c, "wg_report", { taskId: "fb-rep-b", text: "乙组完工。" }, { session: "s1" });
    assert.equal(reported.ok, true, "the report routed to the group that actually holds the task");
    assert.equal(reported.task.status, "reported");

    const ledgerB = await tool(lb, "wg_tasks", { group: gB });
    const row = ledgerB.tasks.find((task) => task.taskId === "fb-rep-b");
    assert.ok(row, "the report landed in 乙组's leader ledger");
    assert.equal(row.status, "reported");
    assert.equal(row.report.text, "乙组完工。");
    const ledgerA = await tool(la, "wg_tasks", { group: gA });
    assert.equal(ledgerA.count, 0, "nothing leaked into 甲组's ledger");
  } finally {
    await cleanup([la, lb, c]);
  }
});

test("⑦ wg_tasks 不带 group：欠复命回落到那个成员槽位；当前组有欠复命仍留当前组；显式 group 优先", async () => {
  const { la, lb, c, gA, gB } = await memberOfTwoGroups();
  try {
    // 乙组派工（c 的 g-1 镜像有了欠复命的活），甲组还没有
    const spawnedB = await tool(lb, "wg_spawn", {
      peerId: c.identity.instanceId,
      title: "乙组的活",
      instruction: "先做这个。",
      taskId: "fb-q-b",
      group: gB,
    });
    assert.equal(spawnedB.delivered, true);

    // 当前组 = 甲组（s1）没有欠复命 → 恰好另一个成员槽位（g-1）有 → 回落到它
    const queued = await tool(c, "wg_tasks", {}, { session: "s1" });
    assert.equal(queued.count, 1);
    assert.equal(queued.tasks[0].taskId, "fb-q-b");
    assert.equal(queued.tasks[0].workGroupId, gB, "the fallback answered with the other slot's queue");

    // 甲组也派工之后：当前组自己就有欠复命 → 留在当前组
    const spawnedA = await tool(la, "wg_spawn", {
      peerId: c.identity.instanceId,
      title: "甲组的活",
      instruction: "也做这个。",
      taskId: "fb-q-a",
      group: gA,
    });
    assert.equal(spawnedA.delivered, true);
    const queuedA = await tool(c, "wg_tasks", {}, { session: "s1" });
    assert.equal(queuedA.count, 1);
    assert.equal(queuedA.tasks[0].workGroupId, gA, "the current group's own owing keeps the call there");

    // 显式 group 永远优先
    const explicitB = await tool(c, "wg_tasks", { group: gB }, { session: "s1" });
    assert.equal(explicitB.tasks[0].workGroupId, gB);
    const explicitA = await tool(c, "wg_tasks", { group: gA }, { session: "s1" });
    assert.equal(explicitA.tasks[0].workGroupId, gA);

    // default 域的当前组是乙组（wg_join 设置的）：它自己有欠复命 → 照旧留在乙组
    const queuedDefault = await tool(c, "wg_tasks");
    assert.equal(queuedDefault.tasks[0].workGroupId, gB);
  } finally {
    await cleanup([la, lb, c]);
  }
});

test("⑧ wg_interrupt / wg_correct（leader 侧两组）不带 group：按 taskId 作用于任务所在的组", async () => {
  const { a, m, gA, gB } = await leaderOfTwoGroups();
  try {
    const spawnedA = await tool(a, "wg_spawn", {
      peerId: m.identity.instanceId,
      title: "甲的活",
      instruction: "甲组做。",
      taskId: "fb-ctl-a",
      group: gA,
    });
    const spawnedB = await tool(a, "wg_spawn", {
      peerId: m.identity.instanceId,
      title: "乙的活",
      instruction: "乙组做。",
      taskId: "fb-ctl-b",
      group: gB,
    });
    assert.equal(spawnedA.delivered, true);
    assert.equal(spawnedB.delivered, true);

    // 不带 group 的打断：落在 taskId 所在的乙组账本
    const interrupted = await tool(a, "wg_interrupt", { peerId: m.identity.instanceId, taskId: "fb-ctl-b" });
    assert.equal(interrupted.ok, true);
    assert.equal(interrupted.task.status, "interrupted");
    const ledgerB = await tool(a, "wg_tasks", { group: gB });
    assert.equal(ledgerB.tasks.find((task) => task.taskId === "fb-ctl-b")?.status, "interrupted");
    const ledgerA = await tool(a, "wg_tasks", { group: gA });
    assert.equal(ledgerA.tasks.find((task) => task.taskId === "fb-ctl-a")?.status, "assigned", "甲组's task untouched");

    // 不带 group 的改指令：落在 taskId 所在的甲组账本，回合推进到 2
    const corrected = await tool(a, "wg_correct", {
      peerId: m.identity.instanceId,
      taskId: "fb-ctl-a",
      instruction: "按新口径重做。",
    });
    assert.equal(corrected.ok, true);
    assert.equal(corrected.task.attemptSeq, 2);
    const ledgerA2 = await tool(a, "wg_tasks", { group: gA });
    assert.equal(ledgerA2.tasks.find((task) => task.taskId === "fb-ctl-a")?.attemptSeq, 2);
    const ledgerB2 = await tool(a, "wg_tasks", { group: gB });
    assert.equal(ledgerB2.tasks.find((task) => task.taskId === "fb-ctl-b")?.attemptSeq, 1, "乙组's task untouched");
  } finally {
    await cleanup([a, m]);
  }
});

test("⑨ 单组实例：回落规则不改变任何结果（对照）", async () => {
  const { la, lb, c, gA, gB } = await memberOfTwoGroups();
  try {
    // 拆掉乙组这一侧：c 退出乙组，只剩甲组一个成员槽位（单组实例的对照状态）
    const left = await tool(c, "wg_leave", { group: gB });
    assert.equal(left.ok, true);
    assert.deepEqual(c.instance.groups.map((row) => row.key), ["primary"]);

    const spawned = await tool(la, "wg_spawn", {
      peerId: c.identity.instanceId,
      title: "单组的活",
      instruction: "照旧。",
      taskId: "fb-single",
      group: gA,
    });
    assert.equal(spawned.delivered, true);

    const queued = await tool(c, "wg_tasks");
    assert.equal(queued.count, 1);
    assert.equal(queued.tasks[0].workGroupId, gA, "wg_tasks without group answers the one group as before");
    const reported = await tool(c, "wg_report", { taskId: "fb-single", text: "照旧完工。" });
    assert.equal(reported.ok, true, "wg_report without group answers the one group as before");
    assert.equal(reported.task.status, "reported");
    const ledger = await tool(la, "wg_tasks", { group: gA });
    assert.equal(ledger.tasks.find((task) => task.taskId === "fb-single")?.status, "reported");
  } finally {
    await cleanup([la, lb, c]);
  }
});

test("⑩ 解散次级槽位：当前组原本是它的调用域里 lost 指向它（disbanded），别的调用域 lost 为 null", async () => {
  const { a, b, gA, gB, nameB } = await twoGroupsCross();
  try {
    const out = await tool(b, "wg_disband");
    assert.equal(out.ok, true);
    assert.equal(out.workGroupId, gB);
    assert.equal(out.notified[0].delivered, true, "precondition: the disband reached a");

    // a 的 default 域当前组原本是乙组 → lost 记录它
    const seen = await tool(a, "wg_groups");
    assert.equal(seen.lost.workGroupId, gB);
    assert.equal(seen.lost.projectName, nameB);
    assert.equal(seen.lost.reason, "disbanded");
    // 时刻取自实例级解散记录（成员侧 POST 写下的那一条）
    const record = readJson(path.join(a.stateDir, "disbanded.json")).lastDisbanded;
    assert.equal(seen.lost.at, record.at);
    assert.equal(seen.lastDisbanded.workGroupId, gB);
    assert.equal(seen.lastDisbanded.at, record.at);
    assert.equal(seen.lastDisbanded.slot, "g-1");
    assert.equal(seen.lastDisbanded.slotEmpty, true);

    // 当前组是甲组的调用域（s1 从没指向过乙组）→ lost 为 null
    const otherScope = await tool(a, "wg_groups", {}, { session: "s1" });
    assert.equal(otherScope.lost, null, "a scope that never pointed at 乙组 lost nothing");
    assert.equal(a.instance.context({ session: "s1" }).groups.lost, null);
    // default 域的 context 契约与 wg_groups 载荷同源
    assert.equal(a.instance.context().groups.lost.workGroupId, gB);
    assert.deepEqual(a.instance.context().groups.lastDisbanded(), seen.lastDisbanded);
  } finally {
    await cleanup([a, b]);
  }
});

test("⑪ 本机 wg_leave 退出之后：lost.reason === \"left\"，旧选择器的报文说明已退出", async () => {
  const { a, b, gA, gB } = await twoGroupsCross();
  try {
    const left = await tool(a, "wg_leave", { group: gB });
    assert.equal(left.ok, true);
    assert.equal(left.left, true);

    const seen = await tool(a, "wg_groups");
    assert.equal(seen.lost.workGroupId, gB);
    assert.equal(seen.lost.reason, "left", "a leave is a left, not a disband");
    assert.equal(typeof seen.lost.at, "string");
    assert.equal(Number.isNaN(new Date(seen.lost.at).getTime()), false, "lost.at is a real timestamp");
    // 本机从没解散过组：实例级解散记录不存在 → lastDisbanded 为 null
    assert.equal(seen.lastDisbanded, null);

    // 旧选择器：仍是 unknown-group，报文说明是「这台机器退出了那个组」
    const stale = await toolRaw(a, "wg_status", { group: gB });
    assert.equal(stale.isError, true);
    assert.equal(stale.payload.code, "unknown-group");
    assert.match(stale.payload.message, /^no group in this instance matches /);
    assert.match(stale.payload.message, /: this machine left that group at /);
  } finally {
    await cleanup([a, b]);
  }
});

test("⑫ 解散之后用 id / 组名 / 唯一前缀当选择器：仍 unknown-group，报文说明已解散", async () => {
  const { a, b, gA, gB, nameB } = await twoGroupsCross();
  try {
    const out = await tool(b, "wg_disband");
    assert.equal(out.ok, true);
    const record = readJson(path.join(a.stateDir, "disbanded.json")).lastDisbanded;

    for (const selector of [gB, nameB, gB.slice(0, 8)]) {
      const raw = await toolRaw(a, "wg_status", { group: selector });
      assert.equal(raw.isError, true, `selector ${selector} still resolves to nothing`);
      assert.equal(raw.payload.code, "unknown-group", "the code stays unknown-group");
      assert.equal(
        raw.payload.message,
        `no group in this instance matches "${selector}": that group was disbanded at ${record.at}`,
        "the message explains which group went away and when",
      );
    }
    // 没丢过的选择器：报文保持原样，不带解释
    const unknown = await toolRaw(a, "wg_status", { group: "zzzzzz" });
    assert.equal(unknown.payload.code, "unknown-group");
    assert.equal(unknown.payload.message, 'no group in this instance matches "zzzzzz"');
    // 甲组不受影响
    assert.equal((await tool(a, "wg_status", { group: gA })).workGroup.workGroupId, gA);
  } finally {
    await cleanup([a, b]);
  }
});

test("⑬ 没丢过组两键为 null；陈年解散记录 + 槽位已被新组复用 → slotEmpty:false", async () => {
  const node = startNode("fb-lost-clean");
  try {
    const bare = await tool(node, "wg_groups");
    assert.equal(bare.lost, null);
    assert.equal(bare.lastDisbanded, null);
    assert.equal(node.instance.context().groups.lost, null);
    assert.equal(node.instance.context().groups.lastDisbanded(), null);

    // 陈年（旧格式，无 slot）解散记录 + primary 已被新组复用
    fs.writeFileSync(
      path.join(node.stateDir, "disbanded.json"),
      JSON.stringify({ version: 1, lastDisbanded: { workGroupId: "aaaa1111-0000-4000-8000-000000000099", at: "2026-01-01T00:00:00.000Z" } }),
    );
    const created = await tool(node, "wg_create", { projectName: "复用 primary 的新组" });
    assert.equal(created.ok, true);
    const seen = await tool(node, "wg_groups");
    assert.deepEqual(seen.lastDisbanded, {
      workGroupId: "aaaa1111-0000-4000-8000-000000000099",
      at: "2026-01-01T00:00:00.000Z",
      slot: "primary",
      slotEmpty: false,
    });
    assert.equal(seen.lost, null, "a record from before this process started is not a lost group");
  } finally {
    await cleanup([node]);
  }
});

test("⑭ 全部空槽被别人的活认领占住、新建槽位也认领不到 → slot-busy（工具结果形状）", async () => {
  assert.equal(TOOL_ERROR_CODES.includes("slot-busy"), true, "the frozen code list carries slot-busy");
  const dir = tempDir("fb-slot-busy");
  const livePids = new Set([44222]);
  const node = startShared(dir, 44111, livePids);
  try {
    // primary 被一份别人的活认领占住（持有者 pid 探活为活）；把新建槽位的认领写全部堵死
    writeClaim(node.stateDir, { pid: 44222, at: new Date().toISOString() });
    const originalWrite = fs.writeFileSync;
    fs.writeFileSync = (file, data, options) => {
      const text = typeof file === "string" ? file : String(file);
      if (text.endsWith(SLOT_CLAIM_FILE_NAME) && text.includes(`${GROUPS_DIR_NAME}${path.sep}g-`)) {
        const err = new Error("blocked by the test");
        err.code = "EEXIST";
        throw err;
      }
      return originalWrite(file, data, options);
    };
    let raw;
    try {
      raw = await toolRaw(node, "wg_create", { projectName: "抢不到槽的组" });
    } finally {
      fs.writeFileSync = originalWrite;
    }
    assert.equal(raw.isError, true);
    assert.equal(raw.payload.ok, false);
    assert.equal(raw.payload.code, "slot-busy", "the busy-slot refusal travels as a tool-result error, not -32603");
    assert.equal(typeof raw.payload.message, "string");
    assert.deepEqual(node.instance.groups, [], "nothing was created");
  } finally {
    livePids.delete(44222);
    await cleanup([node]);
  }
});

// 登记表级的 slot-busy：同一堵法在 acquireEmpty 上直接抛 GroupRegistryError（routeTool 的上游）。
test("⑭b 登记表级：acquireEmpty 认领不到任何槽时抛 slot-busy 的 GroupRegistryError", () => {
  const dir = tempDir("fb-slot-busy-registry");
  const identity = loadIdentity({ stateDir: dir });
  writeClaim(dir, { pid: 44222, at: new Date().toISOString() });
  const originalWrite = fs.writeFileSync;
  fs.writeFileSync = (file, data, options) => {
    const text = typeof file === "string" ? file : String(file);
    if (text.endsWith(SLOT_CLAIM_FILE_NAME) && text.includes(`${GROUPS_DIR_NAME}${path.sep}g-`)) {
      const err = new Error("blocked by the test");
      err.code = "EEXIST";
      throw err;
    }
    return originalWrite(file, data, options);
  };
  const registry = createGroupRegistry({
    identity,
    stateDir: dir,
    log: () => {},
    claimPid: 44111,
    pidAlive: (pid) => pid === 44222,
  });
  try {
    assert.throws(
      () => registry.acquireEmpty(),
      (err) => err instanceof GroupRegistryError && err.code === "slot-busy",
    );
  } finally {
    fs.writeFileSync = originalWrite;
    registry.close();
    removeDir(dir);
  }
});

// --- ⑮⑯⑰⑱ wg_use 的丢组提示（不经过 routeTool，报文在 protocol.mjs 的 toolUse 自己拼）---

// ⑮ 的夹具：a 自己领导两个组（primary 甲、g-1 乙）——「次级槽位的组被本实例解散」要求解散人
// 就是 a 自己（解散记录落在 a 的状态目录里，reason 才是 disbanded）。
test("⑮ wg_use 对「本实例解散的次级槽位组」：仍 unknown-group，报文说明已于某时刻解散", async () => {
  const { a, m, gA, gB } = await leaderOfTwoGroups();
  try {
    const out = await tool(a, "wg_disband", { group: gB });
    assert.equal(out.ok, true);
    assert.equal(out.workGroupId, gB);
    // 时刻取自 a 自己写下的实例级解散记录（recordLostGroup 对 disbanded 用记录里的时刻）
    const record = readJson(path.join(a.stateDir, "disbanded.json")).lastDisbanded;
    assert.equal(record.workGroupId, gB, "precondition: a's own disband record is on file");

    // wg_use 的旧选择器：错误码不变，报文带上与 routeTool 同口径的原因（wg_use 自己的单引号前缀）
    const raw = await toolRaw(a, "wg_use", { group: gB });
    assert.equal(raw.isError, true);
    assert.equal(raw.payload.code, "unknown-group", "the code stays unknown-group");
    assert.equal(
      raw.payload.message,
      `no work group of this instance matches '${gB}': that group was disbanded at ${record.at}`,
      "wg_use's own message face explains which group went away and when",
    );
    // 甲组不受影响：wg_use 照常切过去
    const alive = await tool(a, "wg_use", { group: gA });
    assert.equal(alive.ok, true);
    assert.equal(alive.current, gA);
  } finally {
    await cleanup([a, m]);
  }
});

test("⑯ wg_use 对「本机退出的次级槽位组」：仍 unknown-group，报文说明本机已退出", async () => {
  const { a, b, gB } = await twoGroupsCross();
  try {
    const left = await tool(a, "wg_leave", { group: gB });
    assert.equal(left.ok, true);
    assert.equal(left.left, true);

    const seen = await tool(a, "wg_groups");
    assert.equal(seen.lost.reason, "left", "precondition: a leave is a left, not a disband");
    const raw = await toolRaw(a, "wg_use", { group: gB });
    assert.equal(raw.isError, true);
    assert.equal(raw.payload.code, "unknown-group", "the code stays unknown-group");
    assert.equal(
      raw.payload.message,
      `no work group of this instance matches '${gB}': this machine left that group at ${seen.lost.at}`,
      "the message explains that this machine left, with the recorded moment",
    );
  } finally {
    await cleanup([a, b]);
  }
});

test("⑰ wg_use 对从没丢过组的选择器：报文逐字保持原句", async () => {
  const node = startNode("fb-use-clean");
  try {
    const created = await tool(node, "wg_create", { projectName: "只有这一个组" });
    assert.equal(created.ok, true);
    const raw = await toolRaw(node, "wg_use", { group: "zzzzzzzz" });
    assert.equal(raw.isError, true);
    assert.equal(raw.payload.code, "unknown-group");
    assert.equal(
      raw.payload.message,
      "no work group of this instance matches 'zzzzzzzz'",
      "without any lost group the message stays verbatim",
    );
  } finally {
    await cleanup([node]);
  }
});

// ⑱ 协议层（手造 context，手法同 test/multi-group-tools.test.mjs 的 wg_use 用例，但写在这里）：
// groups 视图没有 lostMatch（旧形状）时报文逐字保持原句 —— 视图形状的演进不碰旧上下文。
test("⑱ 协议层：groups 视图没有 lostMatch 时，wg_use 的 unknown-group 报文仍是原句", () => {
  const ctx = {
    identity: {
      instanceId: "11111111-1111-4111-8111-111111111111",
      runId: "22222222-2222-4222-8222-222222222222",
      displayName: "tester",
      stateDirExists: true,
    },
    chatStore: {
      append: () => ({ id: "0", at: "2026-01-01T00:00:00.000Z", total: 1 }),
      stats: () => ({ total: 1, lastAt: "2026-01-01T00:00:00.000Z", badLines: 0 }),
    },
    groups: {
      multi: true,
      current: "gw-cur-0001",
      list: () => [],
      use: () => ({ ok: false, error: "unknown-group" }),
      view: () => null,
      memberSlot: () => null,
    },
  };
  const raw = callTool("wg_use", { group: "gw-gone-0009" }, ctx);
  assert.equal(raw.isError, true);
  const out = JSON.parse(raw.content[0].text);
  assert.equal(out.ok, false);
  assert.equal(out.code, "unknown-group", "the code stays unknown-group");
  assert.equal(
    out.message,
    "no work group of this instance matches 'gw-gone-0009'",
    "a view without lostMatch keeps the verbatim message",
  );
  // 同一形状的视图回 ambiguous-group：报文也逐字保持原句（这条路径没被改动）
  const ambiguous = { ...ctx, groups: { ...ctx.groups, use: () => ({ ok: false, error: "ambiguous-group" }) } };
  const rawAmbiguous = callTool("wg_use", { group: "gw" }, ambiguous);
  assert.equal(rawAmbiguous.isError, true);
  const outAmbiguous = JSON.parse(rawAmbiguous.content[0].text);
  assert.equal(outAmbiguous.code, "ambiguous-group");
  assert.equal(
    outAmbiguous.message,
    "more than one work group of this instance matches 'gw'; pass the full workGroupId",
  );
});
