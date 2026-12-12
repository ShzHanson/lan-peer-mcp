// M13（PLAN §6.7）A1 核心组合层的验收用例：一个实例（一个状态目录、一个身份）同时属于多个
// 工作组，各组角色可以不同。覆盖：
// ① 用户的场景端到端：A 建 G1、B 入 G1 → B 建另开槽位的 G2、A 入 G2 —— 双方各在两组、角色
//    各异，B 的 primary 仍是 G1 成员（建组不再撞 workgroup-exists）；
// ② 第二次配对（密钥轮换）之后，A 仍能在 G1 给 B 派工并收到复命；
// ③ 跨组双向派工：各组的账本与队列互不串；
// ④ 选择器：完整 id / 唯一前缀 / 唯一组名三种命中，unknown-group / ambiguous-group 两个错
//    （工具面靠同名组，登记表层靠手造的共享前缀 id）；
// ⑤ 当前组：wg_create / wg_join 后新槽位成为该调用域的当前组；显式选择器不影响当前组；不同
//    调用域互不影响；context.groups.use 只切本域；
// ⑥ 槽位持久化：关闭后用同样的状态目录重建，组、角色、任务都还在；
// ⑦ 解散只作用于一个槽位：B 散 G2 → A 的那个槽位变空、当前组回落 G1、G1 领导地位不受影响，
//    lastDisbanded 按组过滤（G1 视图看不见 G2 的解散记录）；
// ⑧ wg_leave 同理只退出所指的组；
// ⑨ 配对码带组：leader 在非当前组里签发的码，/v1/pair 回的是那个组（实例 C 用码入组验证）；
// ⑩ 资源取用跨组仍正确：G1 里注册/取用不受 G2 存在影响，G2 目录里没有 G1 的资源；
// ⑪ 单组兼容：/state 响应形状与改动前逐字一致（键集精确相等），wg_status 旧键与语义不变；
// ⑫ 面板写端点接受 body.group 并按同一条规则路由。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createInstance } from "../lib/instance.mjs";
import { createGroupRegistry } from "../lib/group-registry.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { WG_FILE_NAME } from "../lib/workgroup.mjs";

const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];
const LEFT_ARCHIVE = /^wg\.left-.*\.json$/;

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m13-" + label + "-" + randomUUID());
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

function slotArchives(slotDir) {
  try {
    return fs.readdirSync(slotDir).filter((name) => LEFT_ARCHIVE.test(name));
  } catch {
    return [];
  }
}

/** One full instance on an OS-assigned loopback port; the panel is off unless asked for. */
function startNodeAt(stateDir, { panelPort = "off" } = {}) {
  const instance = createInstance({
    port: 0,
    host: "127.0.0.1",
    stateDir,
    panelPort,
    log: () => {},
  });
  // identity 是启动时同步装好的；失败时为 null（与 instance.status() 的口径一致）。
  const identity = instance.status().identity;
  return { stateDir, instance, identity };
}

function startNode(label, options = {}) {
  return startNodeAt(tempDir(label), options);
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

/**
 * The user's scenario, as a reusable fixture: A leads G1 with B as member, then B leads G2 with
 * A as member — the second pairing rotates the A↔B keys on purpose (PLAN §6.7 调查④).
 */
async function twoGroups({ nameA = "G1 组", nameB = "G2 组", panelA = "off" } = {}) {
  const a = startNode("mg-a", { panelPort: panelA });
  const b = startNode("mg-b");
  try {
    const created1 = await tool(a, "wg_create", { projectName: nameA });
    assert.equal(created1.ok, true);
    const g1 = created1.workGroup.workGroupId;
    const joined1 = await tool(b, "wg_join", { code: created1.pairCode.code, endpoint: await urlOf(a) });
    assert.equal(joined1.ok, true);
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });
    const created2 = await tool(b, "wg_create", { projectName: nameB });
    assert.equal(created2.ok, true, "a member of G1 can still lead G2 in another slot");
    const g2 = created2.workGroup.workGroupId;
    const joined2 = await tool(a, "wg_join", { code: created2.pairCode.code, endpoint: await urlOf(b) });
    assert.equal(joined2.ok, true, "the second pairing between A and B succeeds");
    await tool(b, "wg_approve", { peerId: a.identity.instanceId });
    return { a, b, g1, g2, nameA, nameB };
  } catch (err) {
    // 夹具半途而废也要收场，否则两个监听口把测试进程吊住不退。
    await closeNodes(a, b).catch(() => {});
    throw err;
  }
}

async function closeNodes(...nodes) {
  for (const node of nodes) {
    if (node) await node.instance.close();
  }
}

test("① 端到端：A 领 G1 + B 入 G1 → B 领 G2（另开槽位）+ A 入 G2，双方各在两组、角色各异", async () => {
  const { a, b, g1, g2, nameA, nameB } = await twoGroups();
  try {
    // A：primary 领导 G1，g-1 是 G2 成员（wg_join 后新槽位成为调用域的当前组）
    assert.deepEqual(
      a.instance.groups.map((entry) => [entry.key, entry.workGroupId, entry.role]),
      [
        ["primary", g1, "leader"],
        ["g-1", g2, "member"],
      ],
    );
    // B：primary 仍是 G1 成员，g-1 领导 G2
    assert.deepEqual(
      b.instance.groups.map((entry) => [entry.key, entry.workGroupId, entry.role]),
      [
        ["primary", g1, "member"],
        ["g-1", g2, "leader"],
      ],
    );

    // 槽位文件布局：B 的组级文件各归各位
    assert.equal(readJson(path.join(b.stateDir, WG_FILE_NAME)).workGroupId, g1, "B's primary slot stays in G1");
    assert.equal(readJson(path.join(b.stateDir, WG_FILE_NAME)).role, "member");
    const bSlot = readJson(path.join(b.stateDir, "groups", "g-1", WG_FILE_NAME));
    assert.equal(bSlot.workGroupId, g2);
    assert.equal(bSlot.projectName, nameB);
    assert.equal(bSlot.role, "leader");
    const aSlot = readJson(path.join(a.stateDir, "groups", "g-1", WG_FILE_NAME));
    assert.equal(aSlot.workGroupId, g2);
    assert.equal(aSlot.role, "member");

    // 双方角色在 wg_status 里如实分开（响应无路径）
    const aSeen = await tool(a, "wg_status", { group: g1 });
    assert.equal(aSeen.identity.role, "leader");
    const aSeen2 = await tool(a, "wg_status", { group: g2 });
    assert.equal(aSeen2.identity.role, "member");
    const bSeen2 = await tool(b, "wg_status", { group: g2 });
    assert.equal(bSeen2.identity.role, "leader");
    assert.equal(bSeen2.workGroup.projectName, nameB);
    const raw = await toolRaw(b, "wg_status", { group: g2 });
    for (const pattern of NO_PATH) {
      assert.equal(pattern.test(raw.text), false, "path shape leaked into wg_status");
    }
    assert.equal(raw.text.includes(b.stateDir), false, "stateDir leaked into wg_status");

    // 成员互认：G2 的成员表里有 A（pending → 已批 active 由心跳维持，这里只断言在册）
    const roster = await tool(b, "wg_status", { group: g2 });
    assert.equal(
      roster.workGroup.members.some((member) => member.peerId === a.identity.instanceId),
      true,
      "A is on G2's member table",
    );
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("② 再配对（密钥轮换）之后，A 仍能在 G1 里给 B 派工并收到 B 的复命", async () => {
  const { a, b, g1, g2 } = await twoGroups();
  try {
    assert.notEqual(g1, g2);
    // 关键点：A↔B 已经配对过两次，peers.json 的双向密钥都被轮换 —— 旧组的签名必须照常验过。
    const spawned = await tool(a, "wg_spawn", {
      peerId: b.identity.instanceId,
      title: "旧组里的活",
      instruction: "证明密钥轮换没有打断已存在的组。",
      taskId: "mg-old-group-task",
      group: g1,
    });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.delivered, true, "B is online in G1 and the push lands");

    const reported = await tool(b, "wg_report", { taskId: "mg-old-group-task", text: "做完了。", group: g1 });
    assert.equal(reported.ok, true);
    assert.equal(reported.task.status, "reported");

    const ledger = await tool(a, "wg_tasks", { group: g1 });
    const row = ledger.tasks.find((task) => task.taskId === "mg-old-group-task");
    assert.ok(row, "the report landed in G1's own ledger");
    assert.equal(row.status, "reported");
    assert.equal(row.report.text, "做完了。");
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("③ 跨组双向派工：A 在 G1 派给 B、B 在 G2 派给 A，复命各落各组，账本互不串", async () => {
  const { a, b, g1, g2 } = await twoGroups();
  try {
    const down = await tool(a, "wg_spawn", {
      peerId: b.identity.instanceId,
      title: "G1 的活",
      instruction: "向下派。",
      taskId: "mg-g1-task",
      group: g1,
    });
    assert.equal(down.delivered, true);
    const up = await tool(b, "wg_spawn", {
      peerId: a.identity.instanceId,
      title: "G2 的活",
      instruction: "向上派。",
      taskId: "mg-g2-task",
      group: g2,
    });
    assert.equal(up.delivered, true);

    // 派工先落队：A 的 G2 队列只有 G2 的活，B 的 G1 队列只有 G1 的活
    const aG2Queue = await tool(a, "wg_tasks", { group: g2 });
    assert.deepEqual(
      aG2Queue.tasks.map((task) => task.taskId),
      ["mg-g2-task"],
    );
    const bG1Queue = await tool(b, "wg_tasks", { group: g1 });
    assert.deepEqual(
      bG1Queue.tasks.map((task) => task.taskId),
      ["mg-g1-task"],
    );

    // 复命各回各组
    assert.equal((await tool(b, "wg_report", { taskId: "mg-g1-task", text: "G1 完", group: g1 })).ok, true);
    assert.equal((await tool(a, "wg_report", { taskId: "mg-g2-task", text: "G2 完", group: g2 })).ok, true);

    // leader 侧账本：G1 只有 G1 的（已复命），G2 只有 G2 的 —— 互不串
    const aG1 = await tool(a, "wg_tasks", { group: g1 });
    assert.deepEqual(
      aG1.tasks.map((task) => task.taskId),
      ["mg-g1-task"],
    );
    assert.equal(aG1.tasks[0].status, "reported");
    const bG2 = await tool(b, "wg_tasks", { group: g2 });
    assert.deepEqual(
      bG2.tasks.map((task) => task.taskId),
      ["mg-g2-task"],
    );
    assert.equal(bG2.tasks[0].status, "reported");
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("④ 选择器：完整 id / 唯一前缀 / 唯一组名命中；unknown-group；同名组 ambiguous-group", async () => {
  const { a, b, g1, g2, nameA } = await twoGroups();
  try {
    const prefix = g1.slice(0, 8);
    assert.ok(!g2.startsWith(prefix), "precondition: the 8-char prefix is unique between the two UUID groups");

    const byId = await tool(a, "wg_status", { group: g1 });
    assert.equal(byId.workGroup.workGroupId, g1);
    const byPrefix = await tool(a, "wg_status", { group: prefix });
    assert.equal(byPrefix.workGroup.workGroupId, g1);
    const byName = await tool(a, "wg_status", { group: nameA });
    assert.equal(byName.workGroup.workGroupId, g1);

    const unknown = await toolRaw(a, "wg_status", { group: "不存在的组" });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.payload.ok, false);
    assert.equal(unknown.payload.code, "unknown-group");
    const unknownPrefix = await toolRaw(a, "wg_status", { group: "zzzzzz" });
    assert.equal(unknownPrefix.payload.code, "unknown-group");

    // 同名组：A 对「G1 组」再建一个同名组（当前组是 G2，不是本实例领导的同名组 → 走空槽）
    const dup = await tool(a, "wg_create", { projectName: nameA });
    assert.equal(dup.ok, true);
    assert.notEqual(dup.workGroup.workGroupId, g1, "the duplicate name goes to a fresh slot, not the idempotent path");
    const ambiguous = await toolRaw(a, "wg_status", { group: nameA });
    assert.equal(ambiguous.isError, true);
    assert.equal(ambiguous.payload.code, "ambiguous-group");
    // 完整 id 仍能分清歧义的组名
    assert.equal((await tool(a, "wg_status", { group: g2 })).workGroup.workGroupId, g2);
    // 无辜的第三方不受影响
    assert.equal((await tool(b, "wg_status", { group: g2 })).workGroup.workGroupId, g2);
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("④b 登记表选择器：共享 id 前缀抛 ambiguous-group，槽位键与短前缀边界", async () => {
  const dir = tempDir("mg-registry");
  const identity = loadIdentity({ stateDir: dir });
  try {
    fs.mkdirSync(path.join(dir, "groups", "g-1"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, WG_FILE_NAME),
      JSON.stringify({ version: 1, workGroupId: "aaaa1111-0000-4000-8000-000000000001", projectName: "前缀甲", role: "leader", leader: {}, members: {} }),
    );
    fs.writeFileSync(
      path.join(dir, "groups", "g-1", WG_FILE_NAME),
      JSON.stringify({ version: 1, workGroupId: "aaaa2222-0000-4000-8000-000000000002", projectName: "前缀乙", role: "member", leader: {}, members: {} }),
    );
    const registry = createGroupRegistry({ identity, stateDir: dir, log: () => {} });
    try {
      assert.equal(registry.all().length, 2, "both crafted slots come up as active groups");
      assert.deepEqual(
        registry.list().map((entry) => entry.key),
        ["primary", "g-1"],
        "stable order: primary first, then slot n ascending",
      );
      assert.equal(registry.resolve("primary") !== null, true, "slot key resolves");
      assert.equal(
        registry.resolve("g-1").workGroup.raw().workGroupId.startsWith("aaaa2222"),
        true,
        "the other slot key resolves too",
      );
      assert.equal(
        registry.resolve("aaaa1111-0000-4000-8000-000000000001") !== null,
        true,
        "full id resolves",
      );
      assert.throws(
        () => registry.resolve("aaaa"),
        (err) => err.name === "GroupRegistryError" && err.code === "ambiguous-group",
        "a shared 4-char prefix is ambiguous",
      );
      assert.equal(registry.resolve("aaa"), null, "a prefix shorter than 4 never matches");
      assert.equal(registry.resolve("无此组"), null, "an unknown name is null, not a throw");
      assert.equal(
        registry.resolve("前缀乙").workGroup.raw().workGroupId.startsWith("aaaa2222"),
        true,
        "a unique project name resolves",
      );
    } finally {
      registry.close();
    }
  } finally {
    removeDir(dir);
  }
});

test("⑤ 当前组：建组/入组即设当前组；显式选择器不影响它；不同调用域互不影响；use 只切本域", async () => {
  const { a, b, g1, g2 } = await twoGroups();
  try {
    // A 的 default 域当前组 = wg_join 进去的 G2（g-1 槽位）
    assert.equal((await tool(a, "wg_status")).workGroup.workGroupId, g2);
    // 显式选择器只影响这一次调用
    assert.equal((await tool(a, "wg_status", { group: g1 })).workGroup.workGroupId, g1);
    assert.equal((await tool(a, "wg_status")).workGroup.workGroupId, g2, "the selector did not move the current group");

    // 另一个调用域从初始规则开始：primary 在组 → primary（G1），与 default 互不影响
    assert.equal((await tool(a, "wg_status", {}, { session: "s1" })).workGroup.workGroupId, g1);
    assert.equal((await tool(a, "wg_status")).workGroup.workGroupId, g2, "s1's view did not leak into default");

    // use() 只切本调用域：default 切回 G1，s1 保持在 G1（初始规则），default 的切换不波及 s1
    const used = a.instance.context().groups.use(g1);
    assert.deepEqual(used, { ok: true, workGroupId: g1 });
    assert.equal((await tool(a, "wg_status")).workGroup.workGroupId, g1);
    assert.equal((await tool(a, "wg_status", {}, { session: "s1" })).workGroup.workGroupId, g1);
    const s2 = await tool(a, "wg_status", {}, { session: "s2" });
    assert.equal(s2.workGroup.workGroupId, g1, "a fresh scope also starts at primary");

    // use 的错误面：unknown-group / ambiguous-group（B 这边两组同名即可造歧义）
    const bUsed = b.instance.context().groups.use("zzzzzz");
    assert.deepEqual(bUsed, { ok: false, error: "unknown-group" });
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("⑥ 槽位持久化：关闭后用同样的状态目录重建，组、角色、任务都还在", async () => {
  let { a, b, g1, g2 } = await twoGroups();
  try {
    await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "重启前的活", instruction: "留下来。", taskId: "mg-persist-g1", group: g1 });
    await tool(b, "wg_spawn", { peerId: a.identity.instanceId, title: "反方向的活", instruction: "也留下来。", taskId: "mg-persist-g2", group: g2 });

    const aDir = a.stateDir;
    const bDir = b.stateDir;
    await a.instance.close();
    await b.instance.close();

    // 同目录重建：身份不变（成员表里的 peerId 对得上），槽位从盘上扫回来
    a = startNodeAt(aDir);
    b = startNodeAt(bDir);
    assert.deepEqual(
      a.instance.groups.map((entry) => [entry.key, entry.workGroupId, entry.role]),
      [
        ["primary", g1, "leader"],
        ["g-1", g2, "member"],
      ],
    );
    assert.deepEqual(
      b.instance.groups.map((entry) => [entry.key, entry.workGroupId, entry.role]),
      [
        ["primary", g1, "member"],
        ["g-1", g2, "leader"],
      ],
    );
    // 账本：各组任务原地不动（成员端队列读的是本地镜像，不依赖重建后的端口）
    const ledger1 = await tool(a, "wg_tasks", { group: g1 });
    assert.ok(ledger1.tasks.some((task) => task.taskId === "mg-persist-g1"));
    const queue2 = await tool(a, "wg_tasks", { group: g2 });
    assert.ok(queue2.tasks.some((task) => task.taskId === "mg-persist-g2"), "A's G2 mirror survived the restart");
    const ledger2 = await tool(b, "wg_tasks", { group: g2 });
    assert.ok(ledger2.tasks.some((task) => task.taskId === "mg-persist-g2"));
  } finally {
    await closeNodes(a, b);
    removeDir(a?.stateDir);
    removeDir(b?.stateDir);
  }
});

test("⑦ 解散只作用于一个槽位：B 散 G2 → A 的槽位变空、当前组回落 G1，G1 视图不带 G2 的解散记录", async () => {
  const { a, b, g1, g2 } = await twoGroups();
  try {
    const out = await tool(b, "wg_disband");
    assert.equal(out.ok, true);
    assert.equal(out.workGroupId, g2, "B's current group is G2, so the disband hits that slot only");
    assert.equal(out.notified.length, 1);
    assert.equal(out.notified[0].peerId, a.identity.instanceId);
    assert.equal(out.notified[0].delivered, true, "the push reached A");

    // A：下一次调用前的 sync() 让槽位变空被看见；当前组从失效的 g-1 回落到 primary（G1）
    const seen = await tool(a, "wg_status");
    assert.equal(seen.workGroup.workGroupId, g1);
    assert.equal(seen.identity.role, "leader");
    assert.deepEqual(
      a.instance.groups.map((entry) => [entry.key, entry.workGroupId]),
      [["primary", g1]],
    );
    // 槽位目录：wg.json 没了，归档副本在槽位目录里（组级文件不撒出槽位）
    const g2SlotDir = path.join(a.stateDir, "groups", "g-1");
    assert.equal(fs.existsSync(path.join(g2SlotDir, WG_FILE_NAME)), false);
    assert.equal(slotArchives(g2SlotDir).length, 1, "the member archived its own copy inside the slot dir");
    // lastDisbanded 按组过滤：G1 的视图看不见 G2 的解散记录（记录本身在实例级，组 id 是 G2）
    assert.equal(seen.workGroup.lastDisbanded, null);

    // A 在 G1 的领导地位不受影响
    const spawned = await tool(a, "wg_spawn", {
      peerId: b.identity.instanceId,
      title: "解散后照常派工",
      instruction: "G1 还是 A 说了算。",
      group: g1,
    });
    assert.equal(spawned.ok, true);

    // B：也回到只在 G1（primary 成员）；leader 侧快照按组一文件落在根目录
    await tool(b, "wg_status");
    assert.deepEqual(
      b.instance.groups.map((entry) => [entry.key, entry.workGroupId]),
      [["primary", g1]],
    );
    assert.equal(fs.existsSync(path.join(b.stateDir, "disbanded", `${g2}.json`)), true, "the packed snapshot is per group");
    assert.equal(fs.existsSync(path.join(b.stateDir, "groups", "g-1", WG_FILE_NAME)), false);
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("⑧ wg_leave 同理只退出所指的组：A 退 G2，G1 与 G2 都各自完好", async () => {
  const { a, b, g1, g2 } = await twoGroups();
  try {
    const raw = await toolRaw(a, "wg_leave", { group: g2 });
    assert.equal(raw.isError, false);
    assert.equal(raw.payload.ok, true);
    assert.equal(raw.payload.left, true);
    assert.equal(raw.payload.workGroupId, g2);
    assert.equal(raw.payload.delivered, true);

    // A：只剩 G1，当前组回落
    await tool(a, "wg_status");
    assert.deepEqual(
      a.instance.groups.map((entry) => [entry.key, entry.workGroupId, entry.role]),
      [["primary", g1, "leader"]],
    );
    assert.equal((await tool(a, "wg_status")).workGroup.workGroupId, g1);
    const g2SlotDir = path.join(a.stateDir, "groups", "g-1");
    assert.equal(fs.existsSync(path.join(g2SlotDir, WG_FILE_NAME)), false);
    assert.equal(slotArchives(g2SlotDir).length, 1);

    // B 的 G2 完好：仍是 leader，A 的行是 left（不是被删掉）
    const seen = await tool(b, "wg_status", { group: g2 });
    assert.equal(seen.workGroup.role, "leader");
    const row = seen.workGroup.members.find((member) => member.peerId === a.identity.instanceId);
    assert.ok(row, "the member table keeps A's row");
    assert.equal(row.status, "left");
    // B 的 G1 也不受牵连
    const seen1 = await tool(b, "wg_status", { group: g1 });
    assert.equal(seen1.workGroup.role, "member");
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("⑨ 配对码带组：leader 在非当前组里签发的码，/v1/pair 回的是那个组（实例 C 入组验证）", async () => {
  const { a, b, g1, g2, nameB } = await twoGroups();
  let c = null;
  try {
    // B 把 default 域的当前组切到 G1（它是成员）—— 接下来签码的工具若不带 group 就只会对着 G1
    assert.deepEqual(b.instance.context().groups.use("primary"), { ok: true, workGroupId: g1 });
    const issued = await tool(b, "wg_invite_code", { group: g2 });
    assert.equal(issued.ok, true);
    assert.equal(issued.workGroup.workGroupId, g2, "the code was issued against the G2 slot");

    c = startNode("mg-c");
    const joined = await tool(c, "wg_join", { code: issued.pairCode.code, endpoint: await urlOf(b) });
    assert.equal(joined.ok, true);
    assert.equal(joined.workGroup.workGroupId, g2, "the redeem answered the group the code belongs to");
    assert.equal(joined.workGroup.projectName, nameB);

    const cSeen = await tool(c, "wg_status");
    assert.equal(cSeen.workGroup.workGroupId, g2);
    assert.equal(cSeen.identity.role, "member");
    assert.equal(cSeen.workGroup.members[0].peerId, b.identity.instanceId);

    const bSeen = await tool(b, "wg_status", { group: g2 });
    const row = bSeen.workGroup.members.find((member) => member.peerId === c.identity.instanceId);
    assert.ok(row, "C is on G2's member table");
    assert.equal(row.status, "pending", "a heartbeat does not approve anybody");
  } finally {
    await closeNodes(a, b, c);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
    if (c) removeDir(c.stateDir);
  }
});

test("⑩ 资源取用跨组仍正确：G1 里注册/取用不受 G2 存在影响，G2 的目录里没有它", async () => {
  const { a, b, g1, g2 } = await twoGroups();
  try {
    const source = path.join(os.tmpdir(), "m13-multi-group-" + randomUUID() + ".bin");
    fs.writeFileSync(source, Buffer.from("M13 跨组资源\n"));
    const registered = await tool(a, "wg_register_resource", { path: source, group: g1 });
    fs.rmSync(source, { force: true });
    assert.equal(registered.ok, true);
    assert.equal(registered.announced, true, "the leader records its own resource in G1's catalog");

    // B（G1 成员）照常走「问 leader → 拿令牌 → 向 owner 取字节 → 验哈希」
    const fetched = await tool(b, "wg_request_resource", { resourceId: registered.resourceId, group: g1 });
    assert.equal(fetched.ok, true);
    assert.equal(fetched.verified, true);
    assert.equal(fetched.sha256, registered.sha256);

    // G1 的目录里有、G2 的目录里没有
    const catalog1 = await tool(a, "wg_catalog", { group: g1 });
    assert.equal(catalog1.resources.some((entry) => entry.resourceId === registered.resourceId), true);
    const catalog2 = await tool(b, "wg_catalog", { group: g2 });
    assert.equal(catalog2.count, 0, "G2's catalog stays clean");
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("⑪ 单组兼容：/state 响应形状与改动前逐字一致（键集精确相等），wg_status 旧键语义不变", async () => {
  const node = startNode("mg-single", { panelPort: 0 });
  try {
    const created = await tool(node, "wg_create", { projectName: "单组" });
    assert.equal(created.ok, true);

    const view = await tool(node, "wg_panel");
    assert.equal(view.ok, true);
    const res = await fetch(`http://127.0.0.1:${view.port}/state?token=${view.urlPath.slice("/?token=".length)}`);
    assert.equal(res.status, 200);
    const state = JSON.parse(await res.text());
    assert.deepEqual(
      Object.keys(state).sort(),
      ["chat", "identity", "ok", "resources", "server", "stages", "stateDir", "tasks", "transport", "wake", "workGroup"],
      "single-group /state must not grow groups/current keys",
    );
    assert.equal(state.workGroup.projectName, "单组");

    // wg_status：旧键全在、语义不变（groups/current 是 A2 落地的 wg_status 追加键，不属于本波）
    const status = await tool(node, "wg_status");
    for (const key of ["ok", "identity", "server", "stateDir", "chat", "transport", "workGroup", "tasks", "wake"]) {
      assert.ok(key in status, "wg_status is missing the legacy key " + key);
    }
    assert.equal(status.ok, true);
    assert.equal(status.identity.role, "leader");
    assert.equal(status.workGroup.role, "leader");
    assert.equal(status.transport.listening, true);
    assert.equal(status.transport.reason, null);
    // stateDir 只带存在性视图，从不带路径
    assert.deepEqual(status.stateDir, { exists: true });
    assert.equal(/[\\/]/.test(JSON.stringify(status)), false, "no path shape in the payload");
  } finally {
    await closeNodes(node);
    removeDir(node.stateDir);
  }
});

test("⑫ 面板写端点接受 body.group 并按同一条规则路由；多组 /state 追加 groups/current", async () => {
  const { a, b, g1, g2, nameA, nameB } = await twoGroups({ panelA: 0 });
  try {
    // 把 A 的 default 当前组摆到 G1（它是领导），写面板才有挂载的动作表
    assert.deepEqual(a.instance.context().groups.use(g1), { ok: true, workGroupId: g1 });
    const view = await tool(a, "wg_panel");
    assert.equal(view.ok, true);
    const base = `http://127.0.0.1:${view.port}`;
    const token = view.urlPath.slice("/?token=".length);

    // 多组 /state：追加 groups（两行）与 current（A 的当前组 G1）
    const state = JSON.parse(await (await fetch(`${base}/state?token=${token}`)).text());
    assert.equal(Array.isArray(state.groups), true);
    assert.equal(state.groups.length, 2);
    assert.equal(state.current, g1);
    assert.deepEqual(
      state.groups.map((entry) => [entry.group, entry.role, entry.current]),
      [
        [g1, "leader", true],
        [g2, "member", false],
      ],
    );

    async function post(pathName, body) {
      const res = await fetch(`${base}${pathName}?token=${token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null; // 403 的纯文本体（写面未挂载）在这里保持 null
      }
      return { status: res.status, payload, text };
    }

    // 不带 group：作用于当前组（G1，领导）→ 正常建任务
    const plain = await post("/spawn", { peerId: b.identity.instanceId, title: "面板默认组", instruction: "落到 G1。" });
    assert.equal(plain.status, 200);
    assert.equal(plain.payload.ok, true);
    // 带 group 指到 A 只是成员的 G2：写面按所选组挂载（A1b 第 5 项的新语义）——该组不是
    // 本实例领导 → 壳层 403 forbidden，不再透传工具面的 not-leader
    const wrong = await post("/spawn", { peerId: b.identity.instanceId, title: "面板点名", instruction: "指到 G2。", group: nameB });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.text, "forbidden");
    // 带 group 命中 G1：照常成功（body.group 与缺省同组）
    const named = await post("/spawn", { peerId: b.identity.instanceId, title: "面板点名 G1", instruction: "也落到 G1。", group: nameA });
    assert.equal(named.status, 200);
    assert.equal(named.payload.ok, true);

    // 账本落点：两笔都在 G1，G2 一笔没有
    const ledger1 = await tool(a, "wg_tasks", { group: g1 });
    assert.equal(ledger1.count, 2);
    const queue2 = await tool(a, "wg_tasks", { group: g2 });
    assert.equal(queue2.count, 0);
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

/** 把一份合法的成员槽位 wg.json 手写进 <dir>/groups/g-1/（模拟另一进程/会话新建的槽位）。 */
function writeMemberSlot(dir, { workGroupId, projectName, leaderPeerId }) {
  fs.mkdirSync(path.join(dir, "groups", "g-1"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "groups", "g-1", WG_FILE_NAME),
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

test("⑬ 非拥有传输端口的进程：后来才出现的成员槽位不起心跳，传输视图如实为未监听（对照：拥有者起）", async () => {
  // ZCode 的现实（PLAN §6.7 调查①）：两个进程共用一个状态目录，只有一个抢到 peer 端口。
  const sharedDir = tempDir("mg-13-shared");
  const owner = startNodeAt(sharedDir);
  await tool(owner, "wg_status"); // 等 ready，拿到真实端口
  const port = owner.instance.status().transport.port;
  assert.equal(owner.instance.status().transport.listening, true);
  // 抢不到端口的进程：同目录、同端口
  const spectatorInstance = createInstance({
    port,
    host: "127.0.0.1",
    stateDir: sharedDir,
    panelPort: "off",
    log: () => {},
  });
  const spectator = { stateDir: sharedDir, instance: spectatorInstance, identity: spectatorInstance.status().identity };
  try {
    // 启动路径本身就不给失败者起循环
    assert.equal(spectator.instance.status().transport.listening, false);
    assert.deepEqual(spectator.instance.status().heartbeat, { running: false });

    // 共享目录里后来出现一个成员槽位（另一进程造的；leader.peerId 在空的 peers 表里查无此人，
    // 心跳即使被错误地起了也只是空转、不碰网络 —— 断言靠下面的 heartbeat 观测点）。
    const gX = writeMemberSlot(sharedDir, {
      workGroupId: randomUUID(),
      projectName: "旁观组",
      leaderPeerId: owner.identity.instanceId,
    });

    // 非拥有者：一次调用让 sync() 发现新槽位 —— 只接传输视图，不起循环、不做成员首拉
    const seen = await tool(spectator, "wg_status", { group: "g-1" });
    assert.equal(seen.workGroup.workGroupId, gX);
    assert.equal(seen.identity.role, "member");
    assert.equal(seen.transport.listening, false, "the new slot's transport view stays honest on the loser");
    const rows = spectator.instance.groups;
    assert.deepEqual(
      rows.map((row) => [row.key, row.workGroupId, row.heartbeat]),
      [["g-1", gX, false]],
      "the spectator process must not run the slot's heartbeat loop",
    );
    // 再触发一次也不翻面
    await tool(spectator, "wg_tasks", { group: "g-1" });
    assert.equal(spectator.instance.groups[0].heartbeat, false);

    // 对照：拥有端口的进程对同一个新槽位会启动心跳
    await tool(owner, "wg_status"); // 让 owner 的 sync() 也发现 g-1
    const ownerRows = owner.instance.groups;
    assert.deepEqual(
      ownerRows.map((row) => [row.key, row.heartbeat]),
      [["g-1", true]],
      "the transport-owning process does start the heartbeat for the same new slot",
    );
    const ownerSeen = await tool(owner, "wg_status", { group: "g-1" });
    assert.equal(ownerSeen.transport.listening, true);
  } finally {
    await closeNodes(owner, spectator);
    removeDir(sharedDir);
  }
});

test("⑭ 对照：拥有传输端口的进程对后来才出现的成员槽位启动心跳，视图为监听中", async () => {
  const dir = tempDir("mg-14-owner");
  const owner = startNodeAt(dir);
  try {
    await tool(owner, "wg_status"); // ready + 基线 sync（此刻还没有 g-1）
    assert.equal(owner.instance.status().transport.listening, true);
    assert.deepEqual(owner.instance.groups, [], "baseline: no group yet");

    const gX = writeMemberSlot(dir, {
      workGroupId: randomUUID(),
      projectName: "对照组",
      leaderPeerId: owner.identity.instanceId,
    });

    const seen = await tool(owner, "wg_status", { group: "g-1" });
    assert.equal(seen.workGroup.workGroupId, gX);
    assert.equal(seen.identity.role, "member");
    assert.equal(seen.transport.listening, true, "the owner's slot view reports the real listener");
    assert.deepEqual(
      owner.instance.groups.map((row) => [row.key, row.workGroupId, row.heartbeat]),
      [["g-1", gX, true]],
      "the owner runs the heartbeat for the slot it discovered after startup",
    );
  } finally {
    await closeNodes(owner);
    removeDir(dir);
  }
});
