// M13 R2（解散记录按「槽位」归属）的验收用例。背景：disbanded.json 是实例级一行记录，M13
// 之前按记录的组 id 过滤视图 —— 但记录属于「槽位」而不是「组」：一台机器的 primary 槽位里
// 早先解散过一个组（旧格式记录，无槽位信息），后来又建了新组，旧代码照样显示那条记录，按组
// id 过滤的新代码却回 null —— 现网兼容检查抓到的正是这个。覆盖：
// ① 存储层：record 带 slot 写进文件、last() 形状保持 { workGroupId, at }、lastRecord() 读出
//    槽位；旧格式文件（无 slot）→ lastRecord().slot 为 null 且 last() 照常；
// ② 兼容：实例带着一份旧格式解散记录（组 X，无 slot）建了新组 Y（primary）→ wg_status 照旧
//    显示那条记录（修之前这条必须是红的 —— 它抓的就是现网那个缺陷）；
// ③ 成员侧解散落在次级槽位：B 散 G2（A 在 g-1）→ 双方的记录都带 slot:"g-1"，primary 视图为
//    null，空槽视图照旧显示（现状口径：空槽选择器解析不到，视图用解散前抓的槽位句柄看 ——
//    与 wg_status 读的是同一个 last()）；
// ④ leader 侧解散落在次级槽位：A 散自己的 G2（g-1）→ 同上；
// ⑤ 槽位复用：解散后新组落回 g-1 → 该槽位视图仍显示本槽位的那条记录，primary 不受影响；
// ⑥ 旧签名 createPeerServer（不传 groups）：成员侧解散照常记录，且记录没有 slot。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createInstance } from "../lib/instance.mjs";
import { createChatStore } from "../lib/chat-store.mjs";
import { createDisbandStore, DISBANDED_FILE_NAME } from "../lib/disband-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m13-r2-" + label + "-" + randomUUID());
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

/**
 * 用户场景的夹具（同 test/multi-group.test.mjs 的 twoGroups）：A 领 G1（primary）、B 入 G1，
 * B 领 G2（B 的 g-1 槽位）、A 入 G2 —— A 在 g-1 是成员。
 */
async function twoGroups() {
  const a = startNode("r2-a");
  const b = startNode("r2-b");
  try {
    const created1 = await tool(a, "wg_create", { projectName: "G1 组" });
    assert.equal(created1.ok, true);
    const g1 = created1.workGroup.workGroupId;
    const joined1 = await tool(b, "wg_join", { code: created1.pairCode.code, endpoint: await urlOf(a) });
    assert.equal(joined1.ok, true);
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });
    const created2 = await tool(b, "wg_create", { projectName: "G2 组" });
    assert.equal(created2.ok, true);
    const g2 = created2.workGroup.workGroupId;
    const joined2 = await tool(a, "wg_join", { code: created2.pairCode.code, endpoint: await urlOf(b) });
    assert.equal(joined2.ok, true);
    await tool(b, "wg_approve", { peerId: a.identity.instanceId });
    return { a, b, g1, g2 };
  } catch (err) {
    // 夹具半途而废也要收场，否则两个监听口把测试进程吊住不退。
    await closeNodes(a, b).catch(() => {});
    throw err;
  }
}

/** 变体夹具：A 同时领导 G1（primary）与 G2（g-1），B 是两边的成员。 */
async function twoGroupsLedByA() {
  const a = startNode("r2-la");
  const b = startNode("r2-lb");
  try {
    const created1 = await tool(a, "wg_create", { projectName: "G1 组" });
    assert.equal(created1.ok, true);
    const g1 = created1.workGroup.workGroupId;
    const joined1 = await tool(b, "wg_join", { code: created1.pairCode.code, endpoint: await urlOf(a) });
    assert.equal(joined1.ok, true);
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });
    const created2 = await tool(a, "wg_create", { projectName: "G2 组" });
    assert.equal(created2.ok, true, "A leads a second group in another slot");
    const g2 = created2.workGroup.workGroupId;
    const joined2 = await tool(b, "wg_join", { code: created2.pairCode.code, endpoint: await urlOf(a) });
    assert.equal(joined2.ok, true);
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });
    return { a, b, g1, g2 };
  } catch (err) {
    await closeNodes(a, b).catch(() => {});
    throw err;
  }
}

test("① 存储层：record 带 slot 写进文件；last() 形状保持 { workGroupId, at }；lastRecord() 读出槽位", () => {
  const dir = tempDir("r2-store");
  const plainDir = tempDir("r2-store-plain");
  try {
    const store = createDisbandStore({ stateDir: dir });
    const at = "2026-12-12T00:00:00.000Z";
    store.record({ workGroupId: "g2-id", at, slot: "g-1" });
    // 文件里的记录带槽位键
    const raw = readJson(path.join(dir, DISBANDED_FILE_NAME));
    assert.deepEqual(raw.lastDisbanded, { workGroupId: "g2-id", at, slot: "g-1" });
    // last() 是工具面报文用的形状：不能多出键
    const last = store.last();
    assert.deepEqual(last, { workGroupId: "g2-id", at });
    assert.equal(Object.hasOwn(last, "slot"), false);
    // lastRecord() 带上槽位
    assert.deepEqual(store.lastRecord(), { workGroupId: "g2-id", at, slot: "g-1" });

    // 不带 slot 的记录（旧签名调用方）不写这个键 —— 文件形状与旧代码逐字一致
    const plain = createDisbandStore({ stateDir: plainDir });
    plain.record({ workGroupId: "x-id", at });
    const rawPlain = readJson(path.join(plainDir, DISBANDED_FILE_NAME));
    assert.equal(Object.hasOwn(rawPlain.lastDisbanded, "slot"), false);
    assert.deepEqual(plain.lastRecord(), { workGroupId: "x-id", at, slot: null });
  } finally {
    removeDir(dir);
    removeDir(plainDir);
  }
});

test("①b 存储层：旧格式文件（无 slot）→ lastRecord().slot 为 null，last() 照常", () => {
  const dir = tempDir("r2-store-old");
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, DISBANDED_FILE_NAME),
      JSON.stringify({ version: 1, lastDisbanded: { workGroupId: "old-x", at: "2026-12-10T13:56:00.000Z" } }),
    );
    const store = createDisbandStore({ stateDir: dir });
    assert.deepEqual(store.lastRecord(), { workGroupId: "old-x", at: "2026-12-10T13:56:00.000Z", slot: null });
    assert.deepEqual(store.last(), { workGroupId: "old-x", at: "2026-12-10T13:56:00.000Z" });
  } finally {
    removeDir(dir);
  }
});

test("② 兼容：实例带着旧格式解散记录（组 X，无 slot）建了新组 Y → wg_status 照旧显示那条记录", async () => {
  // 现网实况（0.1.9 写下的记录）：这台机器的 primary 槽位早先解散过组 X，如今建了组 Y。
  // 记录没有槽位信息 = 视同 primary = 组 Y 所在的槽位，旧代码原样显示，新代码必须一样。
  const oldGroup = "3debd229-f7b1-454a-87d8-e0307422a17c";
  const oldAt = "2026-12-10T13:56:12.345Z";
  const dir = tempDir("r2-compat");
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, DISBANDED_FILE_NAME),
      JSON.stringify({ version: 1, lastDisbanded: { workGroupId: oldGroup, at: oldAt } }),
    );
    const node = startNodeAt(dir);
    try {
      const created = await tool(node, "wg_create", { projectName: "新组 Y" });
      assert.equal(created.ok, true);
      const status = await tool(node, "wg_status");
      assert.equal(status.workGroup.workGroupId, created.workGroup.workGroupId, "the new group is current");
      assert.deepEqual(status.workGroup.lastDisbanded, { workGroupId: oldGroup, at: oldAt });
    } finally {
      await closeNodes(node);
    }
  } finally {
    removeDir(dir);
  }
});

test("③ 成员侧解散落在次级槽位：B 散 G2 → 双方记录带 slot g-1，primary 视图 null，空槽视图照旧显示", async () => {
  const { a, b, g1, g2 } = await twoGroups();
  try {
    // 解散前抓一份 g-1 槽位的上下文：解散后槽位变空、选择器解析不到（现状口径），空槽视图
    // 要靠这份句柄看 —— 它的 disbandStore.last() 与 wg_status 读的是同一个函数。
    const g2SlotCtx = a.instance.context();
    assert.equal(g2SlotCtx.workGroup.raw().workGroupId, g2, "precondition: A's context handle is the G2 slot");

    const out = await tool(b, "wg_disband");
    assert.equal(out.ok, true);
    assert.equal(out.workGroupId, g2);

    // 双方的实例级记录都盖上「出自哪个槽位」：A 是成员槽位 g-1，B 是领导槽位 g-1
    const recA = readJson(path.join(a.stateDir, DISBANDED_FILE_NAME)).lastDisbanded;
    assert.equal(recA.workGroupId, g2);
    assert.equal(recA.slot, "g-1");
    const recB = readJson(path.join(b.stateDir, DISBANDED_FILE_NAME)).lastDisbanded;
    assert.equal(recB.workGroupId, g2);
    assert.equal(recB.slot, "g-1");

    // A 的 primary 视图（G1 领导）：别的槽位的解散记录看不见
    const seen = await tool(a, "wg_status");
    assert.equal(seen.workGroup.workGroupId, g1);
    assert.equal(seen.workGroup.lastDisbanded, null);
    // B 的 primary 视图（G1 成员）同样看不见
    const bSeen = await tool(b, "wg_status");
    assert.equal(bSeen.workGroup.workGroupId, g1);
    assert.equal(bSeen.workGroup.lastDisbanded, null);

    // 空槽选择器解析不到（现状口径，钉住）
    const empty = await toolRaw(a, "wg_status", { group: "g-1" });
    assert.equal(empty.payload.code, "unknown-group");
    // 空槽照旧显示：解散前抓的槽位句柄仍答这条记录（记录归属槽位，不归属组 id）
    assert.deepEqual(g2SlotCtx.disbandStore.last(), { workGroupId: g2, at: recA.at });
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("④ leader 侧解散落在次级槽位：A 散自己的 G2（g-1）→ 记录带 slot g-1，primary 视图 null", async () => {
  const { a, b, g1, g2 } = await twoGroupsLedByA();
  try {
    const g2SlotCtx = a.instance.context();
    assert.equal(g2SlotCtx.workGroup.raw().workGroupId, g2, "precondition: A's current group is G2 in g-1");

    const out = await tool(a, "wg_disband", { group: "g-1" });
    assert.equal(out.ok, true);
    assert.equal(out.workGroupId, g2);

    // leader 侧记录出自 g-1 槽位；成员侧（B）同样
    const recA = readJson(path.join(a.stateDir, DISBANDED_FILE_NAME)).lastDisbanded;
    assert.equal(recA.workGroupId, g2);
    assert.equal(recA.slot, "g-1");
    const recB = readJson(path.join(b.stateDir, DISBANDED_FILE_NAME)).lastDisbanded;
    assert.equal(recB.workGroupId, g2);
    assert.equal(recB.slot, "g-1");

    // A 的 primary（G1 领导）视图不受牵连
    const seen = await tool(a, "wg_status");
    assert.equal(seen.workGroup.workGroupId, g1);
    assert.equal(seen.workGroup.lastDisbanded, null);
    // 空槽照旧显示
    assert.deepEqual(g2SlotCtx.disbandStore.last(), { workGroupId: g2, at: recA.at });
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("⑤ 槽位复用：解散后新组落回 g-1 → 该槽位视图仍显示本槽位的解散记录，primary 不受影响", async () => {
  const { a, b, g1, g2 } = await twoGroupsLedByA();
  try {
    const out = await tool(a, "wg_disband", { group: "g-1" });
    assert.equal(out.ok, true);
    const rec = readJson(path.join(a.stateDir, DISBANDED_FILE_NAME)).lastDisbanded;
    assert.equal(rec.slot, "g-1");

    // 空槽优先于新建目录：新组落回 g-1
    const created = await tool(a, "wg_create", { projectName: "G3 复用组" });
    assert.equal(created.ok, true);
    const g3 = created.workGroup.workGroupId;
    assert.notEqual(g3, g2);
    assert.deepEqual(
      a.instance.groups.map((row) => [row.key, row.workGroupId]),
      [
        ["primary", g1],
        ["g-1", g3],
      ],
      "the new group reused the emptied g-1 slot",
    );

    // g-1 的视图：本槽位的解散记录照旧显示（归属看槽位，不看组 id）
    const seen = await tool(a, "wg_status", { group: "g-1" });
    assert.equal(seen.workGroup.workGroupId, g3);
    assert.deepEqual(seen.workGroup.lastDisbanded, { workGroupId: g2, at: rec.at });
    // primary 的视图不受影响
    const primary = await tool(a, "wg_status", { group: "primary" });
    assert.equal(primary.workGroup.workGroupId, g1);
    assert.equal(primary.workGroup.lastDisbanded, null);
  } finally {
    await closeNodes(a, b);
    removeDir(a.stateDir);
    removeDir(b.stateDir);
  }
});

test("⑥ 旧签名 createPeerServer（不传 groups）：成员侧解散照常记录，且记录没有 slot", async () => {
  // org-ops 式的最小夹具：运行时自建的 disbandStore 走顶层参数，member 侧解散写盘必须与旧
  // 代码逐字一致（不写 slot 键），lastRecord 把缺失读成 null。
  const leaderDir = tempDir("r2-legacy-leader");
  const memberDir = tempDir("r2-legacy-member");
  const nodes = [];
  try {
    for (const [label, stateDir] of [
      ["leader", leaderDir],
      ["member", memberDir],
    ]) {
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
        disbandStore: wg.disbandStore,
        port: 0,
        host: "127.0.0.1",
        log: () => {},
      });
      const addr = await peerServer.listen();
      wg.setTransport({ listening: true, port: addr.port });
      nodes.push({
        label,
        stateDir,
        wg,
        peerServer,
        identity,
        url: "http://127.0.0.1:" + addr.port,
        ctx: { ...wg.context(), chatStore: createChatStore({ stateDir }) },
      });
    }
    const [leader, member] = nodes;
    const created = await Promise.resolve(callTool("wg_create", { projectName: "旧签名组" }, leader.ctx));
    const payload = JSON.parse(created.content[0].text);
    assert.equal(payload.ok, true);
    const groupId = payload.workGroup.workGroupId;
    const joined = await Promise.resolve(callTool("wg_join", { code: payload.pairCode.code, endpoint: leader.url }, member.ctx));
    assert.equal(JSON.parse(joined.content[0].text).ok, true);
    await Promise.resolve(callTool("wg_approve", { peerId: member.identity.instanceId }, leader.ctx));

    const disbanded = await Promise.resolve(callTool("wg_disband", {}, leader.ctx));
    assert.equal(JSON.parse(disbanded.content[0].text).ok, true);

    // 成员侧：解散照常记录，文件里没有 slot 键
    const raw = readJson(path.join(memberDir, DISBANDED_FILE_NAME)).lastDisbanded;
    assert.equal(raw.workGroupId, groupId);
    assert.equal(Object.hasOwn(raw, "slot"), false);
    // lastRecord 把缺失的槽位读成 null；last() 的形状照旧
    assert.deepEqual(member.wg.disbandStore.lastRecord(), { workGroupId: groupId, at: raw.at, slot: null });
    assert.deepEqual(member.wg.disbandStore.last(), { workGroupId: groupId, at: raw.at });
    // leader 侧（旧签名下运行时自建 store）同样没有 slot
    assert.equal(leader.wg.disbandStore.lastRecord().slot, null);
  } finally {
    for (const node of nodes) {
      node.wg.agent.stop();
      await node.peerServer.close();
      removeDir(node.stateDir);
    }
  }
});
