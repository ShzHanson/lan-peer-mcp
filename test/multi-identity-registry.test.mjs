// M14（PLAN §6.9 第 1–3、10–12 条）登记表层的验收用例：一个实例多个身份。只测登记表
// （直接 createGroupRegistry，不经工具面 —— identity: "new" 的工具入参是下一波接的）。覆盖：
// ① identity: "new"：认领一个无身份空槽并在槽位目录里生成新身份（与主身份不同），运行时以
//    它跑（identityOf），配对表/配对码存储是它自己的（与 shared.* 不是同一对象），issue 的
//    pair-code.json 落在槽位目录而不是根目录；
// ② 带自有身份的空槽两种模式都永不复用（手工放的身份也一样）；"new" 生成的身份保留后同样；
// ③ 回滚：keepIdentity:false 删掉刚生成的身份四件套、名册不再列它、认领文件没了、槽位可再取；
//    keepIdentity:true 保留；本来就有身份的槽位在 keepIdentity:false 下不受影响；
// ④ identity: "bogus" 抛 TypeError，什么都不认领（没有新槽位目录、没有认领文件）；
// ⑤ 名册：主身份恒第一（store 即 shared.*）；槽位身份按编号、不在组也列；不调用 sync() 手写
//    一份 state.json 后 identityRoster() 立即可见；isLocalInstanceId 对主/槽位身份 true；
// ⑥ 同一个组出现在两个槽位（M14 核心场景，只会来自两个身份）：current/setCurrent 按槽位各回
//    各的；resolve 带当前调用域回当前槽位、不带或别的域抛 ambiguous-group 且报文列出槽位键；
//    resolve("g-1") 照旧精确命中；byWorkGroupId 不带身份回第一个、带身份回那个身份的槽位；
//    sharedSlotKeyOf 对两个运行时各回各的槽位键，组 id 不同时回 null；
// ⑦ 各组 id 互不相同时一切照旧：resolve / current / setCurrent / byWorkGroupId 的现状语义。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createGroupRegistry, GROUPS_DIR_NAME, SLOT_CLAIM_FILE_NAME } from "../lib/group-registry.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { createWorkGroupStore, WG_FILE_NAME } from "../lib/workgroup.mjs";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m14-mi-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

function slotDir(dir, key) {
  return path.join(dir, GROUPS_DIR_NAME, key);
}

/** 在 <dir>/groups/<key>/ 里手工放一份身份（模拟别的进程/会话刚建的身份槽位）。 */
function handcraftSlotIdentity(dir, key) {
  const dir_ = slotDir(dir, key);
  fs.mkdirSync(dir_, { recursive: true });
  return loadIdentity({ stateDir: dir_ });
}

/** 以 member 角色往 stateDir 写一份合法的 wg.json（同一个组可写进多个槽位 —— 两个身份）。 */
function writeMemberWg(stateDir, { workGroupId, projectName, leaderPeerId }) {
  return createWorkGroupStore({ stateDir }).joinAsMember({
    workGroupId,
    projectName,
    leader: { instanceId: leaderPeerId, peerId: leaderPeerId, name: "leader" },
  }).workGroupId;
}

test("① identity:\"new\"：新槽位生成自有身份，运行时以它跑，store 各归各，pair-code.json 落槽位目录", () => {
  const dir = tempDir("new-identity");
  const identity = loadIdentity({ stateDir: dir });
  const registry = createGroupRegistry({ identity, stateDir: dir, log: () => {} });
  try {
    // primary 是主身份的家（带身份），identity: "new" 直接跳过它 —— 第一个候选是新槽 g-1。
    const slot = registry.acquireEmpty({ identity: "new" });
    assert.equal(slot.claimed, true);
    assert.equal(slot.freshIdentity, true, "identity: \"new\" marks the take as a fresh identity");
    assert.equal(slot.key, "g-1");

    const g1Dir = slotDir(dir, "g-1");
    assert.equal(fs.existsSync(path.join(g1Dir, "state.json")), true, "the slot dir now has its own state.json");
    const onDisk = JSON.parse(fs.readFileSync(path.join(g1Dir, "state.json"), "utf8"));
    assert.notEqual(onDisk.instanceId, identity.instanceId, "the slot identity differs from the primary identity");

    // 运行时以新身份运行；配对表/配对码存储是它自己的
    assert.equal(registry.identityOf(slot.runtime).instanceId, onDisk.instanceId);
    assert.notEqual(slot.runtime.peerStore, registry.shared.peerStore, "the slot has its own peer store");
    assert.notEqual(slot.runtime.pairCodeStore, registry.shared.pairCodeStore, "the slot has its own pair code store");
    // 对照：primary 仍以主身份与共享 store 运行
    assert.equal(registry.identityOf(registry.primary()).instanceId, identity.instanceId);
    assert.equal(registry.primary().peerStore, registry.shared.peerStore);

    // 签一枚码：活码记录落在槽位目录（该身份的目录），根目录不出现
    slot.runtime.pairCodeStore.issue();
    assert.equal(fs.existsSync(path.join(g1Dir, "pair-code.json")), true, "the live code lands in the slot dir");
    assert.equal(fs.existsSync(path.join(dir, "pair-code.json")), false, "the root dir stays clean");

    // 名册此刻两项：主身份 + 槽位身份，store 是同一份缓存
    const roster = registry.identityRoster();
    assert.equal(roster.length, 2);
    assert.equal(roster[1].primary, false);
    assert.equal(roster[1].identity.instanceId, onDisk.instanceId);
    assert.equal(roster[1].peerStore, slot.runtime.peerStore);
    assert.equal(roster[1].pairCodeStore, slot.runtime.pairCodeStore);
  } finally {
    registry.close();
    removeDir(dir);
  }
});

test("② 带自有身份的空槽两种模式都跳过：手工放的身份、\"new\" 生成后保留的身份都一样", () => {
  const dir = tempDir("never-reuse");
  const identity = loadIdentity({ stateDir: dir });
  // primary 在组（普通建组路径可用的空槽只剩次级槽位）
  createWorkGroupStore({ stateDir: dir }).create({
    projectName: "占住 primary 的组",
    instanceId: identity.instanceId,
    name: "me",
  });
  const handcrafted = handcraftSlotIdentity(dir, "g-1");
  const registry = createGroupRegistry({ identity, stateDir: dir, log: () => {} });
  try {
    // 普通模式跳过带身份的 g-1 → 新建 g-2
    const plain = registry.acquireEmpty();
    assert.equal(plain.key, "g-2", "the plain take skips the slot that carries its own identity");
    registry.releaseClaim(plain.key);

    // identity: "new" 同样跳过 g-1 → g-2（此时 g-2 是无身份空槽）
    const fresh = registry.acquireEmpty({ identity: "new" });
    assert.equal(fresh.key, "g-2");
    assert.equal(fresh.freshIdentity, true);
    // 保留身份地释放：g-2 从此也是带自有身份的空槽
    registry.releaseClaim(fresh.key, { keepIdentity: true });
    assert.equal(fs.existsSync(path.join(slotDir(dir, "g-2"), "state.json")), true);

    // 普通模式：g-1、g-2 都带身份 → 只能新建 g-3
    const plainAgain = registry.acquireEmpty();
    assert.equal(plainAgain.key, "g-3", "an identity kept via keepIdentity:true is never reused either");
    registry.releaseClaim(plainAgain.key);

    // identity: "new"：同样跳过 g-1/g-2，g-3 是剩下的无身份空槽
    const freshAgain = registry.acquireEmpty({ identity: "new" });
    assert.equal(freshAgain.key, "g-3", "identity:\"new\" skips both identity slots too");
    assert.equal(freshAgain.freshIdentity, true);
    const freshAgainId = registry.identityOf(freshAgain.runtime).instanceId;
    assert.notEqual(freshAgainId, identity.instanceId, "the take runs on a fresh identity, not the primary one");
    assert.notEqual(freshAgainId, handcrafted.instanceId, "the pre-existing identity of g-1 was never adopted");
  } finally {
    registry.close();
    removeDir(dir);
  }
});

test("③ releaseClaim 回滚：keepIdentity:false 删掉刚生成的身份且槽位可再取；true 保留；本有身份的槽位不受影响", () => {
  const dir = tempDir("rollback");
  const identity = loadIdentity({ stateDir: dir });
  // primary 在组：普通取槽的第一个空槽候选才是次级槽位（可断言 g-1 被再次取到）
  createWorkGroupStore({ stateDir: dir }).create({
    projectName: "占住 primary 的组",
    instanceId: identity.instanceId,
    name: "me",
  });
  const registry = createGroupRegistry({ identity, stateDir: dir, log: () => {} });
  try {
    // ③a keepIdentity:false：身份四件套删除、名册只剩主身份、认领没了、槽位可再取
    const slot = registry.acquireEmpty({ identity: "new" });
    assert.equal(slot.key, "g-1");
    const g1Dir = slotDir(dir, "g-1");
    assert.equal(fs.existsSync(path.join(g1Dir, "state.json")), true);
    registry.releaseClaim(slot.key, { keepIdentity: false });
    assert.equal(fs.existsSync(path.join(g1Dir, "state.json")), false, "the fresh identity file is rolled back");
    assert.equal(fs.existsSync(path.join(g1Dir, "peers.json")), false);
    assert.equal(fs.existsSync(path.join(g1Dir, SLOT_CLAIM_FILE_NAME)), false, "no claim file left behind");
    assert.deepEqual(
      registry.identityRoster().map((row) => row.primary),
      [true],
      "the roster no longer lists the rolled-back identity",
    );
    const again = registry.acquireEmpty();
    assert.equal(again.key, "g-1", "the slot is a plain empty slot again and can be retaken");
    assert.equal(again.freshIdentity, undefined);
    registry.releaseClaim(again.key);

    // ③b keepIdentity:true：身份文件保留，名册仍列它
    const kept = registry.acquireEmpty({ identity: "new" });
    assert.equal(kept.key, "g-1");
    registry.releaseClaim(kept.key, { keepIdentity: true });
    assert.equal(fs.existsSync(path.join(g1Dir, "state.json")), true, "keepIdentity:true keeps the identity file");
    assert.equal(fs.existsSync(path.join(g1Dir, SLOT_CLAIM_FILE_NAME)), false);
    assert.equal(registry.identityRoster().length, 2, "the kept identity stays on the roster");
  } finally {
    registry.close();
    removeDir(dir);
  }

  // ③c 本来就有身份的槽位（freshIdentityId 无值）在 keepIdentity:false 下不受影响
  const dir2 = tempDir("rollback-foreign");
  const identity2 = loadIdentity({ stateDir: dir2 });
  const foreign = handcraftSlotIdentity(dir2, "g-1");
  // 手工放一份自己 pid 的认领文件：releaseClaim 会删它（认领是自己的），但身份绝不能动
  fs.writeFileSync(
    path.join(slotDir(dir2, "g-1"), SLOT_CLAIM_FILE_NAME),
    JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
  );
  const registry2 = createGroupRegistry({ identity: identity2, stateDir: dir2, log: () => {} });
  try {
    registry2.releaseClaim("g-1", { keepIdentity: false });
    assert.equal(fs.existsSync(path.join(slotDir(dir2, "g-1"), SLOT_CLAIM_FILE_NAME)), false, "our own claim is still released");
    assert.equal(fs.existsSync(path.join(slotDir(dir2, "g-1"), "state.json")), true, "the pre-existing identity is untouched");
    const roster = registry2.identityRoster();
    assert.equal(roster.length, 2, "the pre-existing identity stays on the roster");
    assert.equal(roster[1].identity.instanceId, foreign.instanceId);
  } finally {
    registry2.close();
    removeDir(dir2);
  }
});

test("④ identity:\"bogus\" 抛 TypeError，什么都不认领", () => {
  const dir = tempDir("bogus");
  const identity = loadIdentity({ stateDir: dir });
  const registry = createGroupRegistry({ identity, stateDir: dir, log: () => {} });
  try {
    assert.throws(
      () => registry.acquireEmpty({ identity: "bogus" }),
      TypeError,
      "any identity value other than \"new\" is rejected up front",
    );
    assert.equal(fs.existsSync(path.join(dir, GROUPS_DIR_NAME)), false, "no slot dir was created");
    assert.equal(fs.existsSync(path.join(dir, SLOT_CLAIM_FILE_NAME)), false, "no claim file anywhere");
    // 证明没有消耗任何槽：之后的 identity: "new" 仍拿到第一个新槽 g-1
    const slot = registry.acquireEmpty({ identity: "new" });
    assert.equal(slot.key, "g-1");
  } finally {
    registry.close();
    removeDir(dir);
  }
});

test("⑤ identityRoster：主身份恒第一；槽位身份按编号、不在组也列；手写 state.json 立即可见；isLocalInstanceId", () => {
  const dir = tempDir("roster");
  const identity = loadIdentity({ stateDir: dir });
  const registry = createGroupRegistry({ identity, stateDir: dir, log: () => {} });
  try {
    // 基线：只有主身份
    assert.deepEqual(registry.identityRoster().map((row) => row.primary), [true]);
    const first = registry.identityRoster()[0];
    assert.equal(first.identity.instanceId, identity.instanceId);
    assert.equal(first.peerStore, registry.shared.peerStore, "the primary row carries the shared stores");
    assert.equal(first.pairCodeStore, registry.shared.pairCodeStore);

    // identity: "new" 造出 g-1 的身份（这个槽位不在组 —— 照样要列）
    const slot = registry.acquireEmpty({ identity: "new" });
    assert.equal(slot.key, "g-1");
    registry.releaseClaim(slot.key, { keepIdentity: true });
    const g1Id = registry.identityOf(slot.runtime).instanceId;

    // 不调用 sync()：直接往新槽位目录手写一份身份（别的进程刚建的），名册立刻看得见
    const g2Identity = handcraftSlotIdentity(dir, "g-2");
    const roster = registry.identityRoster();
    assert.deepEqual(
      roster.map((row) => [row.primary, row.identity.instanceId]),
      [
        [true, identity.instanceId],
        [false, g1Id],
        [false, g2Identity.instanceId],
      ],
      "stable order: primary first, then slots by n ascending, in-group or not",
    );
    assert.notEqual(roster[1].peerStore, roster[2].peerStore, "each identity carries its own stores");

    // isLocalInstanceId：主身份、两个槽位身份都 true；陌生人 false
    assert.equal(registry.isLocalInstanceId(identity.instanceId), true);
    assert.equal(registry.isLocalInstanceId(g1Id), true);
    assert.equal(registry.isLocalInstanceId(g2Identity.instanceId), true);
    assert.equal(registry.isLocalInstanceId(randomUUID()), false);
    assert.equal(registry.isLocalInstanceId(""), false);
    assert.equal(registry.isLocalInstanceId(null), false);
  } finally {
    registry.close();
    removeDir(dir);
  }
});

test("⑥ 同一个组在两个槽位：current/setCurrent 按槽位各回各的；resolve 歧义列槽位键；byWorkGroupId 带身份；sharedSlotKeyOf", () => {
  const dir = tempDir("same-group");
  const identity = loadIdentity({ stateDir: dir });
  const groupId = randomUUID();
  const leaderPeerId = randomUUID();
  const joinArgs = { workGroupId: groupId, projectName: "同组双身份", leaderPeerId };
  writeMemberWg(dir, joinArgs);
  // g-1 槽位带自有身份 —— 同组两槽只会来自两个身份
  const slotIdentity = handcraftSlotIdentity(dir, "g-1");
  writeMemberWg(slotDir(dir, "g-1"), joinArgs);

  const registry = createGroupRegistry({ identity, stateDir: dir, log: () => {} });
  try {
    const primaryRuntime = registry.primary();
    const g1Runtime = registry.resolve("g-1");
    assert.notEqual(primaryRuntime, g1Runtime);
    assert.equal(registry.all().length, 2, "both slots come up as active members of the same group");

    // 两个调用域分别 setCurrent 到 primary 与 g-1：各回各的运行时、组 id 相同
    assert.equal(registry.setCurrent("scopeA", "primary"), groupId);
    assert.equal(registry.setCurrent("scopeB", "g-1"), groupId);
    assert.equal(registry.current("scopeA"), primaryRuntime);
    assert.equal(registry.current("scopeB"), g1Runtime);
    assert.equal(registry.currentGroupId("scopeA"), groupId);
    assert.equal(registry.currentGroupId("scopeB"), groupId, "both scopes sit in the same group id");

    // resolve 带调用域：当前槽位在命中列表里 → 回它
    assert.equal(registry.resolve(groupId, "scopeA"), primaryRuntime);
    assert.equal(registry.resolve(groupId, "scopeB"), g1Runtime);
    // 不带 / 别的域：歧义，报文同时列出两个槽位键
    for (const scope of [undefined, null, "scopeC"]) {
      assert.throws(
        () => registry.resolve(groupId, scope),
        (err) =>
          err.name === "GroupRegistryError" &&
          err.code === "ambiguous-group" &&
          err.message.includes("primary") &&
          err.message.includes("g-1"),
        `the ambiguous message names both slots (scope: ${String(scope)})`,
      );
    }
    // 槽位键匹配照旧精确命中
    assert.equal(registry.resolve("g-1"), g1Runtime);
    assert.equal(registry.resolve("primary"), primaryRuntime);

    // byWorkGroupId：不带身份回第一个（primary）；带身份各回各的
    assert.equal(registry.byWorkGroupId(groupId), primaryRuntime);
    assert.equal(registry.byWorkGroupId(groupId, identity.instanceId), primaryRuntime);
    assert.equal(registry.byWorkGroupId(groupId, slotIdentity.instanceId), g1Runtime);
    assert.equal(registry.byWorkGroupId(groupId, randomUUID()), null);

    // sharedSlotKeyOf：同组两槽各回各的槽位键
    assert.equal(registry.sharedSlotKeyOf(primaryRuntime), "primary");
    assert.equal(registry.sharedSlotKeyOf(g1Runtime), "g-1");
  } finally {
    registry.close();
    removeDir(dir);
  }

  // 对照：两个槽位的组 id 不同 → sharedSlotKeyOf 回 null
  const dir2 = tempDir("same-group-control");
  const identity2 = loadIdentity({ stateDir: dir2 });
  const gA = randomUUID();
  const gB = randomUUID();
  const leader2 = randomUUID();
  writeMemberWg(dir2, { workGroupId: gA, projectName: "对照组甲", leaderPeerId: leader2 });
  fs.mkdirSync(slotDir(dir2, "g-1"), { recursive: true });
  writeMemberWg(slotDir(dir2, "g-1"), { workGroupId: gB, projectName: "对照组乙", leaderPeerId: leader2 });
  const registry2 = createGroupRegistry({ identity: identity2, stateDir: dir2, log: () => {} });
  try {
    assert.equal(registry2.sharedSlotKeyOf(registry2.primary()), null, "no twin slot when the group ids differ");
    assert.equal(registry2.sharedSlotKeyOf(registry2.resolve("g-1")), null);
    assert.equal(registry2.resolve(gA), registry2.primary(), "distinct ids stay unambiguous");
  } finally {
    registry2.close();
    removeDir(dir2);
  }
});

test("⑦ 各组 id 互不相同时一切照旧：resolve/current/setCurrent/byWorkGroupId 的现状语义", () => {
  const dir = tempDir("distinct-groups");
  const identity = loadIdentity({ stateDir: dir });
  // primary 领导 G1；g-1 是 G2 的成员（都以主身份运行）
  const g1 = createWorkGroupStore({ stateDir: dir }).create({
    projectName: "甲组",
    instanceId: identity.instanceId,
    name: "me",
  }).workGroupId;
  fs.mkdirSync(slotDir(dir, "g-1"), { recursive: true });
  const g2 = writeMemberWg(slotDir(dir, "g-1"), { workGroupId: randomUUID(), projectName: "乙组", leaderPeerId: randomUUID() });
  assert.ok(!g2.startsWith(g1.slice(0, 8)), "precondition: the 8-char prefix is unique between the two ids");

  const registry = createGroupRegistry({ identity, stateDir: dir, log: () => {} });
  try {
    const primaryRuntime = registry.primary();
    const g1Runtime = registry.resolve("g-1");

    // 选择器：完整 id / 唯一前缀 / 唯一组名 / 槽位键
    assert.equal(registry.resolve(g1), primaryRuntime);
    assert.equal(registry.resolve(g1.slice(0, 8)), primaryRuntime);
    assert.equal(registry.resolve("乙组"), g1Runtime);
    assert.equal(registry.resolve("g-1"), g1Runtime);

    // 当前组：切到 g-1 回 g-1，另一个调用域初始规则回 primary
    assert.equal(registry.setCurrent("sA", "g-1"), g2);
    assert.equal(registry.current("sA"), g1Runtime);
    assert.equal(registry.currentGroupId("sA"), g2);
    assert.equal(registry.current("sB"), primaryRuntime);

    // byWorkGroupId：不带身份照旧；带主身份同样命中（两个槽位都以主身份运行）
    assert.equal(registry.byWorkGroupId(g1), primaryRuntime);
    assert.equal(registry.byWorkGroupId(g2), g1Runtime);
    assert.equal(registry.byWorkGroupId(g1, identity.instanceId), primaryRuntime);
    assert.equal(registry.byWorkGroupId(g2, identity.instanceId), g1Runtime);

    // 记着的槽位变空后回落：g-1 的 wg.json 拿掉，sync 后 sA 回 primary（初始规则）
    fs.rmSync(path.join(slotDir(dir, "g-1"), WG_FILE_NAME));
    registry.sync();
    assert.equal(registry.current("sA"), primaryRuntime, "a vanished slot falls back to the initial rule");
    assert.equal(registry.resolve("g-1"), null, "the emptied slot no longer resolves");
  } finally {
    registry.close();
    removeDir(dir);
  }
});
