// M14-C（PLAN §6.9）端到端集成验收：进程内多实例（真实 HTTP、真实传输），覆盖设计验收主线
// 「同一个实例的两个身份进同一个组」。登记表（multi-identity-registry）、传输层
// （multi-identity-transport）、接线（multi-identity-wiring）各自单波用例之上，本文件按组合层
// 全接线的口径钉端到端行为：
//   ① 主线：L 领导 G；A 的主身份入 G；A 再以 identity:"new"（第二枚码逐次签发逐次用）入同一个
//      G —— L 的 wg_status 恰两个成员行（A 的两个 peerId），审批后等两行真实心跳在线；A 的
//      wg_groups 两行同名组、各带各的身份；两个槽位目录各有 state.json；
//   ② 两条队列：L 给两个身份各派一条任务 → 两个槽位按槽位键各领各的（wg_tasks { group: 槽位键 }），
//      各自复命 → L 侧两条都 reported；不带选择器的 wg_tasks 落调用域当前槽位；
//   ③ 身份回显与槽位键选择器：wg_status 顶层 identity 是所选槽位的身份；wg_use { group:"g-1" }
//      把调用域切到身份 2 的槽位（显式组 id 选择器的裁决单独钉在 ⑦）；
//   ④ 重启保留：close() 后同状态目录重建 → wg_groups 仍两行、两个身份原样，盘上身份文件在；
//   ⑤ 回滚与复用（接线波失败路径的端到端口径）：坏码 identity:"new" → 报错后槽位无身份文件、
//      无认领残留；普通 wg_create 落回同一槽位、以主身份跑；
//   ⑥⑦ PLAN §6.9 设计 10 的两条钉子（同组两槽的寻址语义）。现状与设计不一致，断言照设计写、
//      不在本文件里弱化 —— 红即缺陷，由主 agent 裁决修复：
//      ⑥ wg_groups 每行的 current 按槽位比，不按组 id 比（现状：同组两槽两行都 current:true）；
//      ⑦ 选择器命中两个槽位时其中一个是调用域当前槽位 → 用它（现状：routeTool 的显式选择器
//         不传调用域，同组两槽恒 ambiguous-group）。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { GROUPS_DIR_NAME, SLOT_CLAIM_FILE_NAME } from "../lib/group-registry.mjs";
import { PEERS_FILE_NAME, PAIR_CODE_FILE_NAME } from "../lib/pair-store.mjs";
import { WG_FILE_NAME } from "../lib/workgroup.mjs";
import { createInstance } from "../lib/instance.mjs";

const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m14e-" + label + "-" + randomUUID());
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

/** One full instance on an OS-assigned loopback port; the panel is off. */
function startNodeAt(stateDir) {
  const instance = createInstance({ port: 0, host: "127.0.0.1", stateDir, panelPort: "off", log: () => {} });
  // identity 是启动时同步装好的；失败时为 null（与 instance.status() 的口径一致）。
  const identity = instance.status().identity;
  return { stateDir, instance, identity };
}

function startNode(label) {
  return startNodeAt(tempDir(label));
}

async function toolRaw(node, name, args = {}) {
  const result = await node.instance.callTool(name, args);
  const text = result.content?.[0]?.text;
  return { result, text, payload: text === undefined ? null : JSON.parse(text), isError: result.isError === true };
}

async function tool(node, name, args = {}) {
  return (await toolRaw(node, name, args)).payload;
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 有界轮询：每 250ms 试一次条件，最长 maxMs；条件里抛的错按「这一拍还不满足」处理。 */
async function waitUntil(label, fn, { maxMs = 15_000, stepMs = 250 } = {}) {
  const started = Date.now();
  for (;;) {
    let value = null;
    try {
      value = await fn();
    } catch {
      value = null;
    }
    if (value) return value;
    if (Date.now() - started >= maxMs) throw new Error(label + "：有界轮询超时（" + Math.round(maxMs / 1000) + " s）");
    await sleep(stepMs);
  }
}

/** leader 眼里的成员行：peerId / status / lastSeenAt。 */
function memberRow(statusPayload, peerId) {
  return (statusPayload?.workGroup?.members ?? []).find((member) => member.peerId === peerId) ?? null;
}

/** ISO-8601 同格式字符串按字典序即时间序：lastSeenAt 严格晚于时刻 t 才算「t 之后来过一拍」。 */
function isNewer(iso, t) {
  return typeof iso === "string" && typeof t === "string" && iso > t;
}

/**
 * 主线夹具：L 领导 G；A 的主身份先入 G，再以 identity:"new" 拿第二枚码（逐次签发逐次用）入
 * 同一个 G；两个身份都被 L 审批，且 L 眼里两行都等到了审批之后的真实心跳（审批会把成员行盖成
 * 「刚见过」，所以只认严格晚于审批时刻的 lastSeenAt —— 盖章做不了这个假）。
 */
async function dualIdentityFixture() {
  const l = startNode("mi2e-l");
  const a = startNode("mi2e-a");
  try {
    const created = await tool(l, "wg_create", { projectName: "同组双身份" });
    assert.equal(created.ok, true);
    const g = created.workGroup.workGroupId;
    const endpoint = await urlOf(l);

    // 第一枚码：A 的主身份入 G
    const first = await tool(a, "wg_join", { code: created.pairCode.code, endpoint });
    assert.equal(first.ok, true);
    assert.equal(first.joined, true, "主身份真实入组");
    assert.equal(first.identity.instanceId, a.identity.instanceId);
    await tool(l, "wg_approve", { peerId: a.identity.instanceId });

    // 第二枚码：A 以 identity:"new" 再入同一个 G —— 成员判定按身份，不回 already
    const code2 = await tool(l, "wg_invite_code", {});
    assert.equal(code2.ok, true);
    const second = await tool(a, "wg_join", { code: code2.pairCode.code, endpoint, identity: "new" });
    assert.equal(second.ok, true);
    assert.equal(second.joined, true, 'identity:"new" 真实入组，不是 already');
    const id2 = second.identity.instanceId;
    assert.notEqual(id2, a.identity.instanceId, "第二次入组用新身份");
    await tool(l, "wg_approve", { peerId: id2 });

    const approvedAt = new Date().toISOString();
    await waitUntil("L 眼里 A 的两个身份都在线", async () => {
      const status = await tool(l, "wg_status");
      const r1 = memberRow(status, a.identity.instanceId);
      const r2 = memberRow(status, id2);
      return r1?.status === "active" &&
        isNewer(r1.lastSeenAt, approvedAt) &&
        r2?.status === "active" &&
        isNewer(r2.lastSeenAt, approvedAt)
        ? { r1, r2 }
        : null;
    });
    return { l, a, g, id2 };
  } catch (err) {
    // 夹具半途而废也要收场，否则监听口把测试进程吊住不退。
    await closeNodes(l, a).catch(() => {});
    removeDir(l.stateDir);
    removeDir(a.stateDir);
    throw err;
  }
}

test("① 主线：L 领导 G，A 主身份与 identity:\"new\" 先后入同一个 G —— L 眼里恰两个成员行、wg_groups 两行带身份、两槽位各有 state.json", async () => {
  const { l, a, g, id2 } = await dualIdentityFixture();
  try {
    // L 眼里 G 恰两个成员行：A 的两个身份（两个不同 peerId），都批成在线
    const lSeen = await tool(l, "wg_status");
    assert.equal(lSeen.workGroup.workGroupId, g);
    const peerIds = lSeen.workGroup.members.map((member) => member.peerId);
    assert.equal(peerIds.length, 2, "成员表恰两行：" + JSON.stringify(peerIds));
    assert.ok(peerIds.includes(a.identity.instanceId), "主身份在成员表里");
    assert.ok(peerIds.includes(id2), "新身份也在成员表里");
    assert.equal(new Set(peerIds).size, 2, "两个成员行是两个不同的身份");
    for (const row of lSeen.workGroup.members) {
      assert.equal(row.status, "active", "两个成员行都在线（夹具等过审批后的真实心跳）");
    }

    // A 的 wg_groups：两行同组名同组 id，各带各的身份（主身份行 primary:true、新身份行 false）
    const raw = await toolRaw(a, "wg_groups");
    assert.equal(raw.isError, false);
    assert.deepEqual(
      raw.payload.groups.map((row) => [row.group, row.name, row.role, row.identity?.instanceId, row.identity?.primary]),
      [
        [g, "同组双身份", "member", a.identity.instanceId, true],
        [g, "同组双身份", "member", id2, false],
      ],
    );
    for (const pattern of NO_PATH) {
      assert.equal(pattern.test(raw.text), false, "path shape leaked into wg_groups");
    }

    // 两个槽位目录各有 state.json：根（primary）是主身份，g-1 是身份 2
    assert.equal(readJson(path.join(a.stateDir, "state.json")).instanceId, a.identity.instanceId);
    const slotState = readJson(path.join(a.stateDir, GROUPS_DIR_NAME, "g-1", "state.json"));
    assert.equal(slotState.instanceId, id2, "身份 2 的 state.json 落在它自己的槽位目录");
  } finally {
    await closeNodes(l, a);
    removeDir(l.stateDir);
    removeDir(a.stateDir);
  }
});

test("② 两条队列：L 给两个身份各派一条任务，两个槽位按槽位键各领各的、各自复命，L 侧两条都 reported", async () => {
  const { l, a, g, id2 } = await dualIdentityFixture();
  try {
    const id1 = a.identity.instanceId;
    const down1 = await tool(l, "wg_spawn", {
      peerId: id1,
      taskId: "mi2e-q-main",
      title: "主身份的活",
      instruction: "落主身份槽位的队列。",
      group: g,
    });
    assert.equal(down1.ok, true);
    assert.equal(down1.delivered, true, "身份 1 在线，推送落地");
    const down2 = await tool(l, "wg_spawn", {
      peerId: id2,
      taskId: "mi2e-q-new",
      title: "身份 2 的活",
      instruction: "落身份 2 槽位的队列。",
      group: g,
    });
    assert.equal(down2.ok, true);
    assert.equal(down2.delivered, true, "身份 2 在线，推送落地");

    // 两个槽位各领各的：按槽位键取队列（同组两槽，槽位键永远唯一）
    const q1 = await tool(a, "wg_tasks", { group: "primary" });
    assert.deepEqual(q1.tasks.map((task) => task.taskId), ["mi2e-q-main"], "主身份槽位只见自己的那条");
    const q2 = await tool(a, "wg_tasks", { group: "g-1" });
    assert.deepEqual(q2.tasks.map((task) => task.taskId), ["mi2e-q-new"], "身份 2 槽位只见自己的那条");
    // 不带选择器：落调用域当前槽位（第二次 join 后是 g-1）
    const qPlain = await tool(a, "wg_tasks");
    assert.deepEqual(qPlain.tasks.map((task) => task.taskId), ["mi2e-q-new"], "无选择器落当前槽位（g-1）");

    // 各自复命（group 用槽位键，落各自的运行时）
    const rep1 = await tool(a, "wg_report", { taskId: "mi2e-q-main", text: "主身份复命。", group: "primary" });
    assert.equal(rep1.ok, true);
    const rep2 = await tool(a, "wg_report", { taskId: "mi2e-q-new", text: "身份 2 复命。", group: "g-1" });
    assert.equal(rep2.ok, true);

    // L 侧账本：两条都 reported
    const ledger = await tool(l, "wg_tasks", { group: g });
    const rows = Object.fromEntries(ledger.tasks.map((task) => [task.taskId, task.status]));
    assert.equal(rows["mi2e-q-main"], "reported", "身份 1 的任务已复命");
    assert.equal(rows["mi2e-q-new"], "reported", "身份 2 的任务已复命");
  } finally {
    await closeNodes(l, a);
    removeDir(l.stateDir);
    removeDir(a.stateDir);
  }
});

test("③ 身份回显与槽位键选择器：wg_status 顶层 identity 随所选槽位；wg_use 把调用域切到身份 2 的槽位", async () => {
  const { l, a, g, id2 } = await dualIdentityFixture();
  try {
    const id1 = a.identity.instanceId;
    // 第二次 join 成功后，default 调用域的当前槽位已是身份 2 的槽位 —— 顶层 identity 是身份 2
    const plain = await tool(a, "wg_status");
    assert.equal(plain.workGroup.workGroupId, g);
    assert.equal(plain.identity.instanceId, id2, "当前槽位是身份 2 的槽位");
    // 槽位键精确命中各槽位（同组两槽下槽位键永远唯一）
    const seen2 = await tool(a, "wg_status", { group: "g-1" });
    assert.equal(seen2.identity.instanceId, id2);
    assert.equal(seen2.identity.role, "member");
    const seen1 = await tool(a, "wg_status", { group: "primary" });
    assert.equal(seen1.identity.instanceId, id1);
    // wg_use 把调用域明确切到身份 2 的槽位
    const used = await tool(a, "wg_use", { group: "g-1" });
    assert.equal(used.ok, true);
    assert.equal(used.current, g);
    const after = await tool(a, "wg_status");
    assert.equal(after.identity.instanceId, id2, "use 之后顶层 identity 仍是身份 2");
    // 显式组 id 选择器的裁决（设计 10：当前槽位优先）单独钉在 ⑦，这里不重复。
  } finally {
    await closeNodes(l, a);
    removeDir(l.stateDir);
    removeDir(a.stateDir);
  }
});

test("④ 重启保留：close() 后同状态目录重建，wg_groups 仍两行、两个身份原样，盘上身份文件在", async () => {
  let { l, a, g, id2 } = await dualIdentityFixture();
  let aDir = null;
  try {
    const id1 = a.identity.instanceId;
    aDir = a.stateDir;
    await a.instance.close();

    // 同目录重建：两个身份从盘上原样回来
    a = startNodeAt(aDir);
    const groups = await tool(a, "wg_groups");
    assert.deepEqual(
      groups.groups.map((row) => [row.group, row.role, row.identity?.instanceId, row.identity?.primary]),
      [
        [g, "member", id1, true],
        [g, "member", id2, false],
      ],
    );
    // 盘上：两个身份文件原地都在，instanceId 与重启前一致
    assert.equal(readJson(path.join(aDir, "state.json")).instanceId, id1);
    assert.equal(readJson(path.join(aDir, GROUPS_DIR_NAME, "g-1", "state.json")).instanceId, id2);
  } finally {
    await closeNodes(l, a);
    removeDir(l.stateDir);
    if (aDir) removeDir(aDir);
  }
});

test("⑤ 回滚与复用：坏码 identity:\"new\" → 身份回滚、无认领残留；普通 wg_create 落回同一槽位、以主身份跑", async () => {
  const leader = startNode("mi2e-rb-l");
  const a = startNode("mi2e-rb-a");
  try {
    // A 的 primary 先占住（失败认领才会落到次级槽位 g-1）；L 提供真实的配对对端
    assert.equal((await tool(a, "wg_create", { projectName: "占位组" })).ok, true);
    const createdL = await tool(leader, "wg_create", { projectName: "对端组" });
    assert.equal(createdL.ok, true);
    const endpoint = await urlOf(leader);

    // 错码 + identity:"new"：配对打到真实 leader 上被拒（invalid-code），isError 而不是内部错误
    const failed = await toolRaw(a, "wg_join", { code: "000000", endpoint, identity: "new" });
    assert.equal(failed.isError, true);
    assert.equal(failed.payload.ok, false);
    assert.equal(failed.payload.code, "invalid-code");

    // 刚生成的身份被回滚：槽位目录没有身份文件、没有认领残留、槽位不在册
    const g1Dir = path.join(a.stateDir, GROUPS_DIR_NAME, "g-1");
    assert.equal(fs.existsSync(path.join(g1Dir, "state.json")), false, "fresh identity file is rolled back");
    assert.equal(fs.existsSync(path.join(g1Dir, PAIR_CODE_FILE_NAME)), false);
    assert.equal(fs.existsSync(path.join(g1Dir, PEERS_FILE_NAME)), false);
    assert.equal(fs.existsSync(path.join(g1Dir, SLOT_CLAIM_FILE_NAME)), false, "no claim left behind");
    assert.equal(fs.existsSync(path.join(a.stateDir, SLOT_CLAIM_FILE_NAME)), false, "no claim on the root either");
    assert.deepEqual(
      a.instance.groups.map((row) => row.key),
      ["primary"],
      "the rolled-back slot is not an active group",
    );

    // 普通 wg_create 落回同一个槽位（g-1 恢复成无身份空槽），以主身份跑
    const recycled = await tool(a, "wg_create", { projectName: "回收槽" });
    assert.equal(recycled.ok, true);
    const slotWg = readJson(path.join(g1Dir, WG_FILE_NAME));
    assert.equal(slotWg.workGroupId, recycled.workGroup.workGroupId);
    assert.equal(slotWg.role, "leader");
    assert.equal(fs.existsSync(path.join(g1Dir, "state.json")), false, "the recycled slot runs as the primary identity");
  } finally {
    await closeNodes(leader, a);
    removeDir(leader.stateDir);
    removeDir(a.stateDir);
  }
});

test("⑥ 设计 10：同组两槽时 wg_groups 每行的 current 按槽位比 —— 当前槽位行 true、另一行 false", async () => {
  const { l, a, id2 } = await dualIdentityFixture();
  try {
    // default 调用域的当前槽位是 g-1（第二次 join 后）：按设计只有 g-1 那一行标 current
    const groups = await tool(a, "wg_groups");
    assert.deepEqual(
      groups.groups.map((row) => [row.identity?.primary, row.current]),
      [
        [true, false],
        [false, true],
      ],
      "PLAN §6.9 设计 10：「wg_groups 每行的 current 按槽位比，不按组 id 比」——同组两槽两行都标 current:true 与设计不符",
    );
  } finally {
    await closeNodes(l, a);
    removeDir(l.stateDir);
    removeDir(a.stateDir);
  }
});

test("⑦ 设计 10：同组两槽时显式组 id 选择器按调用域当前槽位裁决 —— wg_use 到身份 2 后组 id 落身份 2 的槽位", async () => {
  const { l, a, g, id2 } = await dualIdentityFixture();
  try {
    // 先把调用域明确切到身份 2 的槽位（wg_use 走 setCurrent，带调用域，槽位键精确命中）
    const used = await tool(a, "wg_use", { group: "g-1" });
    assert.equal(used.ok, true);
    // 设计 10：「选择器命中多个槽位（完整 id / 前缀 / 组名）：其中一个是本调用域的当前槽位 → 用它」
    // 现状：routeTool 的显式选择器不传调用域，同组两槽恒 ambiguous-group —— 与设计不一致，
    // 断言照设计写（红即缺陷，由主 agent 裁决，不在测试里弱化）。
    const byId = await toolRaw(a, "wg_status", { group: g });
    assert.equal(byId.isError, false, "组 id 选择器不该歧义：" + byId.text);
    assert.equal(byId.payload.workGroup.workGroupId, g);
    assert.equal(byId.payload.identity.instanceId, id2, "组 id 应落在调用域当前槽位（身份 2）");
  } finally {
    await closeNodes(l, a);
    removeDir(l.stateDir);
    removeDir(a.stateDir);
  }
});
