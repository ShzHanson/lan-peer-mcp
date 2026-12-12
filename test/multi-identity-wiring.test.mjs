// M14 A2（PLAN §6.9 第 2/3/5/6/7 条与第 10 条的工具面）：组合层与工具面的「一个实例多个
// 身份」接线验收。登记表（multi-identity-registry）与传输层（multi-identity-transport）已各自
// 验过，本文件钉的是把它们接起来之后的端到端行为：
// ① identity: "new" 全链路（工具面）：主身份先在 primary 建组 → 再以 identity: "new" 建组 ——
//    新槽位目录生成新身份，返回体回显新身份，wg_groups 两行各带各的身份（槽位行 primary:false），
//    当前组已切到新组（wg_status 的 identity 是新身份）；别的实例拿返回的码入组 —— 码在新身份
//    的配对码存储里兑换成功（逐身份兑换走真传输），盘上槽位目录有 state.json / peers.json；
// ② 失败回滚（PLAN §6.9 设计 11，硬性要求）：identity: "new" 的入组失败（错码）→ 刚生成的
//    身份四件套被回滚、认领文件不剩、槽位恢复成无身份空槽，普通 wg_create 仍落回同一个槽位；
//    对照组：identity: "new" 入组成功时身份文件保留；
// ③ 同组双身份入组：L 领导 G，A 的主身份入 G、再以 identity: "new" 入同一个 G —— 两次都
//    joined:true（成员判定按身份，不误判 already），L 眼里 G 有两个成员（A 的两个身份），
//    A 的 wg_groups 两行同组名、各带各的身份；
// ④ wg_groups 行带身份：真实链路并入 ①③；fallback 路径（无 groups 视图的手造 context 经
//    dispatchTool）行带 identity（ctx.identity 缺 displayName 时按实现口径不加该键）；
// ⑤ 唤醒提示的槽位键变体：multiGroup true 且 sharedSlotKey 返回非空 → 提示句改为槽位键版；
//    sharedSlotKey 返回 null / 缺省 → 原句逐字（M13 现状）。裸 createWgRuntime，不依赖 instance；
// ⑥ 面板：多组切换块的按钮行带所选组的身份名（转义），行没带 identity 时与 M13 的 HTML 逐字
//    一致；单组页面照旧没有切换块。

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { GROUPS_DIR_NAME, SLOT_CLAIM_FILE_NAME } from "../lib/group-registry.mjs";
import { loadIdentity, writeJson0600 } from "../lib/identity.mjs";
import { createPanelServer } from "../lib/panel.mjs";
import { TASKS_FILE_NAME } from "../lib/task-store.mjs";
import { PEERS_FILE_NAME, PAIR_CODE_FILE_NAME } from "../lib/pair-store.mjs";
import { WG_FILE_NAME } from "../lib/workgroup.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { createInstance } from "../lib/instance.mjs";
import { callTool as dispatchTool } from "../mcp/protocol.mjs";

const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];
// M13 原句（多组但本组单槽）与 M14 槽位键变体（同组多槽）各自的提示行前缀。
const HINT_LINE_M13 =
  "【多组提示】本实例同时属于多个工作组。调用 wg_tasks 领取任务、调用 wg_report 复命时，必须带上 group 参数，值为本任务所在组的 workGroupId：";
const HINT_LINE_M14 =
  "【多组提示】本实例同时属于多个工作组，且本组在本机有多个身份。调用 wg_tasks 领取任务、调用 wg_report 复命时，必须带上 group 参数，值为本任务所在槽位的槽位键：";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m14w-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* leftover tmp is harmless */
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** 可能还没人配对过的 peers.json：读不到按空表处理（没有记录本身就是要点）。 */
function readPeers(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return { peers: {} };
    throw err;
  }
}

function slotDir(dir, key) {
  return path.join(dir, GROUPS_DIR_NAME, key);
}

/** 全实例状态目录里还剩多少认领文件（成功/失败的调用都不该留）。 */
function claimFiles(dir) {
  const out = [];
  if (fs.existsSync(path.join(dir, SLOT_CLAIM_FILE_NAME))) out.push("primary");
  const groupsDir = path.join(dir, GROUPS_DIR_NAME);
  let entries = [];
  try {
    entries = fs.readdirSync(groupsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const dirent of entries) {
    if (dirent.isDirectory() && fs.existsSync(path.join(groupsDir, dirent.name, SLOT_CLAIM_FILE_NAME))) {
      out.push(dirent.name);
    }
  }
  return out;
}

/** One full instance on an OS-assigned loopback port; the panel is off unless asked for. */
function startNode(label) {
  const stateDir = tempDir(label);
  const instance = createInstance({ port: 0, host: "127.0.0.1", stateDir, panelPort: "off", log: () => {} });
  return { stateDir, instance, identity: instance.status().identity };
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

test("① identity:\"new\" 全链路：新身份建组、返回体回显新身份、wg_groups 行带身份、当前组切到新组、码在新身份的存储里兑换", async () => {
  const a = startNode("wire-create-a");
  let b = null;
  try {
    // 主身份先在 primary 建组当 leader
    const created1 = await tool(a, "wg_create", { projectName: "甲组" });
    assert.equal(created1.ok, true);
    assert.equal(created1.identity.instanceId, a.identity.instanceId, "主身份建组回显主身份");
    const g1 = created1.workGroup.workGroupId;

    // identity: "new" 再建一个组：认领无身份空槽、生成新身份、以新身份当 leader
    const created2 = await tool(a, "wg_create", { projectName: "乙组", identity: "new" });
    assert.equal(created2.ok, true);
    assert.equal(created2.workGroup.role, "leader");
    const g2 = created2.workGroup.workGroupId;
    assert.notEqual(g2, g1);
    assert.equal(typeof created2.identity?.instanceId, "string", "返回体带身份回显");
    assert.notEqual(created2.identity.instanceId, a.identity.instanceId, "identity: \"new\" 的建组回显新身份");
    assert.notEqual(created2.identity.name, undefined);

    // 盘上：新槽位目录有自己的身份四件套之一 state.json，instanceId 与主身份不同
    const g1DirName = "g-1";
    const onDisk = readJson(path.join(slotDir(a.stateDir, g1DirName), "state.json"));
    assert.equal(onDisk.instanceId, created2.identity.instanceId, "槽位目录里的身份就是回显的那个");

    // wg_groups 两行、各带各的身份；主身份行 primary:true、新身份行 primary:false
    const groups = await tool(a, "wg_groups");
    assert.deepEqual(
      groups.groups.map((row) => [row.group, row.role, row.identity?.instanceId, row.identity?.primary]),
      [
        [g1, "leader", a.identity.instanceId, true],
        [g2, "leader", created2.identity.instanceId, false],
      ],
    );

    // 当前组已切到新组：不带选择器的 wg_status 以新身份说话
    const seen = await tool(a, "wg_status");
    assert.equal(seen.workGroup.workGroupId, g2);
    assert.equal(seen.identity.instanceId, created2.identity.instanceId);
    assert.equal(seen.identity.role, "leader");

    // 别的实例拿返回的码入组：码逐身份兑换，命中新身份（响应回新身份的 instanceId）
    b = startNode("wire-create-b");
    const joined = await tool(b, "wg_join", { code: created2.pairCode.code, endpoint: await urlOf(a) });
    assert.equal(joined.ok, true);
    assert.equal(joined.workGroup.workGroupId, g2);
    assert.equal(joined.leader.peerId, created2.identity.instanceId, "成员眼里领导是新身份");
    await tool(a, "wg_approve", { peerId: b.identity.instanceId, group: g2 });

    // 成员记录落在新身份自己的配对表里（槽位目录的 peers.json），根目录的表没有 B
    assert.equal(fs.existsSync(path.join(slotDir(a.stateDir, g1DirName), PEERS_FILE_NAME)), true);
    const slotPeers = readPeers(path.join(slotDir(a.stateDir, g1DirName), PEERS_FILE_NAME));
    assert.ok(slotPeers.peers[b.identity.instanceId], "B 的配对记录在新身份的表里");
    const rootPeers = readPeers(path.join(a.stateDir, PEERS_FILE_NAME));
    assert.equal(rootPeers.peers[b.identity.instanceId], undefined, "主身份的表没被这次入组碰到");

    // 返回体不带路径
    const raw = await toolRaw(a, "wg_create", { projectName: "丙组", identity: "new" });
    assert.equal(raw.isError, false);
    for (const pattern of NO_PATH) {
      assert.equal(pattern.test(raw.text), false, "path shape leaked into wg_create");
    }
    assert.equal(raw.text.includes(a.stateDir), false, "stateDir leaked into wg_create");
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    if (b) removeDir(b.stateDir);
  }
});

test("② 失败回滚：identity:\"new\" 入组失败 → 身份回滚、无认领残留、普通建组落回同一槽位；对照组成功时身份保留", async () => {
  const leader = startNode("wire-rollback-l");
  const a = startNode("wire-rollback-a");
  try {
    // A 的 primary 先占住（普通取槽才会落去 g-1）；L 领导对照组用的组
    assert.equal((await tool(a, "wg_create", { projectName: "占位组" })).ok, true);
    const createdL = await tool(leader, "wg_create", { projectName: "对照领导组" });
    assert.equal(createdL.ok, true);
    const endpoint = await urlOf(leader);

    // 错码 + identity: "new"：配对打到真实 leader 上被拒（invalid-code），isError 而不是内部错误
    const failed = await toolRaw(a, "wg_join", { code: "000000", endpoint, identity: "new" });
    assert.equal(failed.isError, true);
    assert.equal(failed.payload.ok, false);
    assert.equal(failed.payload.code, "invalid-code");

    // 刚生成的身份被回滚：槽位目录没有身份文件、没有认领残留、槽位不在册
    const g1Dir = slotDir(a.stateDir, "g-1");
    assert.equal(fs.existsSync(path.join(g1Dir, "state.json")), false, "fresh identity file is rolled back");
    assert.equal(fs.existsSync(path.join(g1Dir, PAIR_CODE_FILE_NAME)), false);
    assert.equal(fs.existsSync(path.join(g1Dir, PEERS_FILE_NAME)), false);
    assert.deepEqual(claimFiles(a.stateDir), [], "the failed join left no claim behind");
    assert.deepEqual(
      a.instance.groups.map((row) => [row.key, row.workGroupId]),
      [["primary", a.instance.groups[0].workGroupId]],
      "the rolled-back slot is not an active group",
    );
    assert.equal(a.instance.groups.length, 1, "only the primary slot remains");

    // 普通 wg_create 仍落回同一个槽位（g-1 恢复成了无身份空槽）
    const recycled = await tool(a, "wg_create", { projectName: "回收槽" });
    assert.equal(recycled.ok, true);
    const slotWg = readJson(path.join(g1Dir, WG_FILE_NAME));
    assert.equal(slotWg.workGroupId, recycled.workGroup.workGroupId);
    assert.equal(slotWg.role, "leader");
    assert.equal(fs.existsSync(path.join(g1Dir, "state.json")), false, "the recycled slot runs as the primary identity");
    assert.deepEqual(claimFiles(a.stateDir), []);

    // 对照组：identity: "new" 且入组成功 → 身份文件保留（L 原来的码还没被烧过，直接用）
    const kept = await toolRaw(a, "wg_join", { code: createdL.pairCode.code, endpoint, identity: "new" });
    assert.equal(kept.isError, false);
    assert.equal(kept.payload.ok, true);
    assert.equal(kept.payload.joined, true);
    assert.notEqual(kept.payload.identity.instanceId, a.identity.instanceId);
    const g2Dir = slotDir(a.stateDir, "g-2");
    assert.equal(fs.existsSync(path.join(g2Dir, "state.json")), true, "a successful join keeps the fresh identity");
    assert.equal(readJson(path.join(g2Dir, "state.json")).instanceId, kept.payload.identity.instanceId);
    assert.deepEqual(claimFiles(a.stateDir), [], "成功后也不留认领文件");
    // 在册视图：三个槽位（primary + g-1 + g-2 的成员槽）
    assert.deepEqual(
      a.instance.groups.map((row) => row.key),
      ["primary", "g-1", "g-2"],
    );
  } finally {
    await closeNodes(leader, a);
    removeDir(leader.stateDir);
    removeDir(a.stateDir);
  }
});

test("③ 同组双身份入组：两次都真入组（不误判 already），L 眼里两个成员，A 的 wg_groups 两行同组名各带各的身份", async () => {
  const l = startNode("wire-dual-l");
  const a = startNode("wire-dual-a");
  try {
    const created = await tool(l, "wg_create", { projectName: "双身份组" });
    assert.equal(created.ok, true);
    const g = created.workGroup.workGroupId;
    const endpoint = await urlOf(l);

    // A 的主身份入 G
    const first = await toolRaw(a, "wg_join", { code: created.pairCode.code, endpoint });
    assert.equal(first.isError, false);
    assert.equal(first.payload.joined, true, "主身份真实入组");
    assert.equal(first.payload.identity.instanceId, a.identity.instanceId);
    await tool(l, "wg_approve", { peerId: a.identity.instanceId });

    // A 再拿第二枚码以 identity: "new" 入同一个 G —— 成员判定按身份，不回 already
    const code2 = await tool(l, "wg_invite_code");
    assert.equal(code2.ok, true);
    const second = await toolRaw(a, "wg_join", { code: code2.pairCode.code, endpoint, identity: "new" });
    assert.equal(second.isError, false);
    assert.equal(second.payload.ok, true);
    assert.equal(second.payload.joined, true, "identity: \"new\" 真实入组，不是 already");
    assert.equal(second.payload.already, undefined);
    assert.notEqual(second.payload.identity.instanceId, a.identity.instanceId, "第二次入组用新身份");
    await tool(l, "wg_approve", { peerId: second.payload.identity.instanceId });

    // L 眼里 G 有两个成员：A 的两个身份（两个不同 peerId），都批成 active
    const lSeen = await tool(l, "wg_status", { group: g });
    const peerIds = lSeen.workGroup.members.map((member) => member.peerId);
    assert.deepEqual(peerIds.length, 2);
    assert.ok(peerIds.includes(a.identity.instanceId), "主身份在成员表里");
    assert.ok(peerIds.includes(second.payload.identity.instanceId), "新身份也在成员表里");
    assert.equal(new Set(peerIds).size, 2, "两个成员行是两个不同的身份");

    // A 的 wg_groups：两行同组名同组 id，各带各的身份（主身份行 primary:true、新身份行 false）
    const aGroups = await tool(a, "wg_groups");
    assert.deepEqual(
      aGroups.groups.map((row) => [row.group, row.name, row.role, row.identity?.instanceId, row.identity?.primary]),
      [
        [g, "双身份组", "member", a.identity.instanceId, true],
        [g, "双身份组", "member", second.payload.identity.instanceId, false],
      ],
    );
    // 当前组已切到新身份的槽位
    const aSeen = await tool(a, "wg_status");
    assert.equal(aSeen.workGroup.workGroupId, g);
    assert.equal(aSeen.identity.instanceId, second.payload.identity.instanceId);
  } finally {
    await closeNodes(l, a);
    removeDir(l.stateDir);
    removeDir(a.stateDir);
  }
});

test("④ wg_groups fallback 路径：无 groups 视图的手造 context 行带 identity；identity 缺 displayName 不加该键", () => {
  // 手造 context 走 dispatchTool（与 multi-group-tools.test.mjs 同一手法）。
  const base = {
    workGroup: {
      status: () => ({ workGroupId: "gw-one-0001", projectName: "only", role: "leader", members: [] }),
    },
  };
  const full = JSON.parse(
    dispatchTool("wg_groups", {}, {
      identity: { instanceId: "11111111-1111-4111-8111-111111111111", displayName: "tester" },
      ...base,
    }).content[0].text,
  );
  assert.deepEqual(full, {
    ok: true,
    current: "gw-one-0001",
    multi: false,
    groups: [
      {
        group: "gw-one-0001",
        name: "only",
        role: "leader",
        current: true,
        identity: { instanceId: "11111111-1111-4111-8111-111111111111", name: "tester", primary: true },
        members: { active: 0, pending: 0, offline: 0 },
        tasks: { total: 0, byStatus: {} },
      },
    ],
  });

  // identity 缺 displayName（老形状的手造 context）：行不带 identity 键，形状照旧
  const partial = JSON.parse(
    dispatchTool("wg_groups", {}, { identity: { instanceId: "22222222-2222-4222-8222-222222222222" }, ...base })
      .content[0].text,
  );
  assert.equal(partial.groups[0].identity, undefined, "没有身份名就不加 identity 键");
});

// --- ⑤ 唤醒提示的槽位键变体（裸 createWgRuntime，不依赖 instance） -------------------------

const WAKE_SPEC = {
  node: process.execPath,
  cli: "/fake/zcode.cjs",
  cwd: "/fake/workspace",
  timeoutMs: 5000,
  env: {},
};

/** 一个假子进程（同 wake-lease 的手法）：stdout/stderr 都是 EventEmitter，close 立即发。 */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  setImmediate(() => {
    if (child.killed) return;
    child.stdout.emit("data", JSON.stringify({ sessionId: "sess_wire", response: "答" }) + "\n");
    child.emit("close", 0);
  });
  return child;
}

/** 起子进程记账桩：args[2] 就是 cli 通道的指令。 */
function spawnRecorder() {
  const calls = [];
  const spawnStub = (command, args, options) => {
    const child = fakeChild();
    calls.push({ command, args, options, child });
    return child;
  };
  return { calls, spawnStub };
}

/** 造一个成员镜像状态目录（同 wake-lease 的 seedMemberDir）：成员 wg.json + 一条欠复命任务。 */
function seedMemberDir(dir, { groupId = "group-lease-a", taskId = "task-lease-1", instruction = "干活" } = {}) {
  const identity = loadIdentity({ stateDir: dir });
  writeJson0600(path.join(dir, WG_FILE_NAME), {
    version: 1,
    workGroupId: groupId,
    projectName: "租约甲",
    role: "member",
    leader: { peerId: "leader-remote" },
    members: {},
  });
  const stamp = "2026-12-12T00:00:00.000Z";
  writeJson0600(path.join(dir, TASKS_FILE_NAME), {
    version: 1,
    tasks: {
      [taskId]: {
        taskId,
        workGroupId: groupId,
        assigneePeerId: identity.instanceId,
        title: "租约任务",
        instruction,
        status: "assigned",
        attemptSeq: 1,
        createdAt: stamp,
        updatedAt: stamp,
        report: null,
        reportedAtSeq: null,
        corrections: [],
        reportSyncedAt: null,
        interruptReason: null,
        archived: false,
        model: null,
      },
    },
  });
  return identity;
}

/** 裸运行时（无传输、无定时器）：multiGroup / sharedSlotKey 全部可注入。 */
function runtimeAt(dir, { wakeSpawn, multiGroup, sharedSlotKey } = {}) {
  return createWgRuntime({
    identity: loadIdentity({ stateDir: dir }),
    stateDir: dir,
    log: () => {},
    wake: WAKE_SPEC,
    wakeIntervalMs: 0,
    ...(wakeSpawn ? { wakeSpawn } : {}),
    ...(multiGroup !== undefined ? { multiGroup } : {}),
    ...(sharedSlotKey !== undefined ? { sharedSlotKey } : {}),
  });
}

test("⑤ 唤醒提示：multiGroup true 且本组多槽 → 槽位键版提示（含槽位键）；sharedSlotKey null / 缺省 → M13 原句逐字", async () => {
  const instruction = "你好";

  // a) sharedSlotKey 返回槽位键 → 槽位键版提示，值就是那个键
  {
    const dir = tempDir("hint-slot-key");
    seedMemberDir(dir, { instruction });
    const rec = spawnRecorder();
    const rt = runtimeAt(dir, { wakeSpawn: rec.spawnStub, multiGroup: () => true, sharedSlotKey: () => "g-1" });
    try {
      const outcome = await rt.waking.tick();
      assert.equal(outcome.ok, true);
      assert.equal(
        rec.calls[0].args[2],
        `${instruction}\n\n${HINT_LINE_M14}g-1。`,
        "同组多槽的提示改为槽位键版且带槽位键",
      );
    } finally {
      rt.waking.stop();
      removeDir(dir);
    }
  }
  // b) multiGroup true 但 sharedSlotKey 返回 null（本组单槽）→ M13 原句逐字
  {
    const dir = tempDir("hint-slot-null");
    seedMemberDir(dir, { instruction });
    const rec = spawnRecorder();
    const rt = runtimeAt(dir, { wakeSpawn: rec.spawnStub, multiGroup: () => true, sharedSlotKey: () => null });
    try {
      const outcome = await rt.waking.tick();
      assert.equal(outcome.ok, true);
      assert.equal(
        rec.calls[0].args[2],
        `${instruction}\n\n${HINT_LINE_M13}group-lease-a。`,
        "本组单槽的提示逐字保持 M13 原句",
      );
    } finally {
      rt.waking.stop();
      removeDir(dir);
    }
  }
  // c) 缺省（不传 sharedSlotKey，登记表侧未接线的现状）→ M13 原句逐字
  {
    const dir = tempDir("hint-slot-absent");
    seedMemberDir(dir, { instruction });
    const rec = spawnRecorder();
    const rt = runtimeAt(dir, { wakeSpawn: rec.spawnStub, multiGroup: () => true });
    try {
      const outcome = await rt.waking.tick();
      assert.equal(outcome.ok, true);
      assert.equal(
        rec.calls[0].args[2],
        `${instruction}\n\n${HINT_LINE_M13}group-lease-a。`,
        "缺省 sharedSlotKey 与现状逐字一致",
      );
    } finally {
      rt.waking.stop();
      removeDir(dir);
    }
  }
});

// --- ⑥ 面板：组切换块带所选组的身份名 -------------------------------------------------------

test("⑥ 面板：多组切换块行带身份名（转义）；行没带 identity 时与 M13 的按钮 HTML 逐字一致；单组页面照旧", async () => {
  const stateDir = tempDir("wire-panel");
  let state = null; // buildState 每次现读，各阶段换形状
  const panel = createPanelServer({
    stateDir,
    host: "127.0.0.1",
    port: 0,
    log: () => {},
    buildState: () => state,
  });
  try {
    const { port } = await panel.listen();
    const base = "http://127.0.0.1:" + port;
    const page = async (query = "") => await (await fetch(`${base}/?token=${panel.token}${query}`)).text();
    const tabsOf = (html) => html.match(/<button type="button" class="group-tab[^"]*"[^>]*>[\s\S]*?<\/button>/g) ?? [];

    // 多组、行带 identity：按钮 = 组名 + 身份标注 + 角色标注
    state = {
      ok: true,
      identity: { role: "leader", instanceId: "0123456789abcdef" },
      workGroup: { projectName: "甲组", members: [] },
      tasks: { items: [], byStatus: {} },
      groups: [
        { group: "primary", name: "甲组", role: "leader", current: true, identity: { instanceId: "id-1", name: "主身份A", primary: true } },
        { group: "g-1", name: "乙组", role: "member", current: false, identity: { instanceId: "id-2", name: "身份B", primary: false } },
      ],
      current: "primary",
    };
    let html = await page();
    let tabs = tabsOf(html);
    assert.equal(tabs.length, 2);
    assert.ok(
      tabs[0].includes("甲组<span class=\"group-tab-role\">主身份A</span><span class=\"group-tab-role\">leader</span>"),
      "按钮行带所选组的身份名",
    );
    assert.ok(tabs[1].includes('class="group-tab-role">身份B<'), "第二行的身份名也进按钮");
    assert.ok(tabs[0].includes("主身份A") && !tabs[0].includes("身份B"), "各枚按钮带各行的身份名");

    // 行没带 identity（M13 形状的载荷）：按钮与 M13 的 HTML 逐字一致（组名 + 角色，无身份标注）
    state = {
      ok: true,
      identity: { role: "leader", instanceId: "0123456789abcdef" },
      workGroup: { projectName: "甲组", members: [] },
      tasks: { items: [], byStatus: {} },
      groups: [
        { group: "primary", name: "甲组", role: "leader", current: true },
        { group: "g-1", name: "乙组", role: "member", current: false },
      ],
      current: "primary",
    };
    html = await page();
    tabs = tabsOf(html);
    assert.equal(tabs.length, 2);
    assert.ok(
      tabs[0].includes("甲组<span class=\"group-tab-role\">leader</span>") && !tabs[0].includes("group-tab-role\"></span><span"),
      "行没带 identity 时按钮保持 M13 形状",
    );
    assert.equal(tabs[0].includes("主身份A"), false);

    // 身份名是外部字符串：进 HTML 的只有转义后的文本
    state.groups[1].identity = { instanceId: "id-2", name: "乙<script>alert(1)</script>", primary: false };
    html = await page();
    assert.ok(html.includes("乙&lt;script&gt;alert(1)&lt;/script&gt;"), "身份名以转义后的文本出现");
    assert.equal(html.includes("<script>alert(1)</script>"), false, "身份名原文不得进页面");

    // 单组页面照旧：没有任何切换标记
    state = {
      ok: true,
      identity: { role: "leader", instanceId: "0123456789abcdef" },
      workGroup: { projectName: "甲组", members: [] },
      tasks: { items: [], byStatus: {} },
    };
    html = await page();
    assert.equal(html.includes("group-tab"), false, "单组页面不出现任何组切换标记");
  } finally {
    await panel.close();
    removeDir(stateDir);
  }
});
