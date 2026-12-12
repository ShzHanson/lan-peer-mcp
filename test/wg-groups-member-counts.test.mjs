// wg_groups / wg_status 顶层 groups 列表（groupsView.list()）的成员计数验收用例：
// ① leader 的组里有三种成员：已批准且刚「见过」→ active；已批准但 lastSeenAt 过了 6 s 判离线
//    阈值 → offline；未批准 → pending。该行 members 逐字 { active:1, pending:1, offline:1 }；
//    再建第二个组让 multi === true，wg_status 顶层的 groups 列表与 wg_groups 是同一份 list()，
//    同一行也是这个数。
// ② 成员角色的组（真实第二个实例入组）：成员眼里列表行成员表只有 leader 一行，按它自己的
//    status（status() 已算好的）计入，不再是 pending。
// ③ 回归对照（只注释，不做断言）：修复前 list() 把 status() 已经算好状态的成员视图行再喂一遍
//    memberStatus()，而视图行的形状是 { peerId, name, status, lastSeenAt, wakeModels? }，没有
//    approved 字段 —— memberStatus 的第一道判定 member.approved !== true 命中，每个成员都被判成
//    pending。同一个组会得到 { active:0, pending:3, offline:0 }；真机 0.2.0-alpha 上同一个组
//    wg_status.workGroup.members 是「1 active + 1 offline」、wg_groups 同一行却是
//    { active:0, pending:2, offline:0 }，就是它。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createInstance } from "../lib/instance.mjs";
import { createWorkGroupStore } from "../lib/workgroup.mjs";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-mc-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

/** One full instance on an OS-assigned loopback port; the panel is off. */
function startNode(label) {
  const stateDir = tempDir(label);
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

async function cleanup(...nodes) {
  for (const node of nodes) {
    if (node) await node.instance.close();
  }
  for (const node of nodes) {
    if (node) removeDir(node.stateDir);
  }
}

test("① leader 组里三种成员：active / offline / pending 各归各位（wg_groups 与 wg_status 顶层同一份）", async () => {
  const node = startNode("mc-leader");
  try {
    const created = await tool(node, "wg_create", { projectName: "计数组" });
    assert.equal(created.ok, true);
    const g = created.workGroup.workGroupId;
    // 槽位的 workGroup store（instance.context() 落当前组；wg_create 之后即本槽）——成员操作全走
    // store 的现成 API，不手改 wg.json。
    const wg = node.instance.context().workGroup;
    assert.equal(typeof wg.addMember, "function", "precondition: the slot exposes the workGroup store");

    // ① 已批准且刚「见过」→ active
    wg.addMember({ peerId: "peer-active-0001", name: "刚心跳的" });
    wg.approve("peer-active-0001");
    // ② 已批准，但 lastSeenAt 过了 6 s 判离线阈值 → offline。不等 6 秒：再开一个 store 实例、
    //    now 回拨 60 s，用 touch() 走 store 自己的写路径把这一位成员的 lastSeenAt 写到过去。
    wg.addMember({ peerId: "peer-stale-0002", name: "断了心跳的" });
    wg.approve("peer-stale-0002");
    const backdater = createWorkGroupStore({ stateDir: path.dirname(wg.file), now: () => Date.now() - 60_000 });
    const stale = backdater.touch("peer-stale-0002");
    assert.equal(stale?.peerId, "peer-stale-0002", "precondition: the backdating touch went through the store");
    assert.equal(Number.isNaN(new Date(stale.lastSeenAt).getTime()), false);
    // ③ 未批准 → pending（addMember 的戳新鲜也救不了它：approved 才是在线判定的前提）
    wg.addMember({ peerId: "peer-pending-0003", name: "没批准的" });

    // wg_groups 里该行的计数逐字：一个 active、一个 offline、一个 pending
    const row = (await tool(node, "wg_groups")).groups.find((entry) => entry.group === g);
    assert.deepEqual(
      row.members,
      { active: 1, pending: 1, offline: 1 },
      "the listing counts each member by the status status() already computed",
    );

    // 多组：第二个组让 multi === true，wg_status 顶层的 groups 是同一份 list() —— 同一行同数
    const created2 = await tool(node, "wg_create", { projectName: "计数的第二个组" });
    assert.equal(created2.ok, true);
    const status = await tool(node, "wg_status");
    assert.equal(Array.isArray(status.groups), true, "a multi-group instance carries the top-level groups list");
    const sameRow = status.groups.find((entry) => entry.group === g);
    assert.deepEqual(sameRow.members, { active: 1, pending: 1, offline: 1 });
    // 第二个组（leader、无成员）不虚报人数
    const secondRow = status.groups.find((entry) => entry.group === created2.workGroup.workGroupId);
    assert.deepEqual(secondRow.members, { active: 0, pending: 0, offline: 0 });
  } finally {
    await cleanup(node);
  }
});

test("② 成员角色的组：leader 一行按它自己的 status 计数，不再是 pending", async () => {
  // a 领导甲组，b 真实入组 —— b 的列表行是 member 角色，成员表里只有 leader 一行（status()
  // 的成员分支已经用 memberStatus 算好了那一行的 status 字段）。
  const a = startNode("mc-member-a");
  const b = startNode("mc-member-b");
  try {
    const created = await tool(a, "wg_create", { projectName: "甲组" });
    assert.equal(created.ok, true);
    const g = created.workGroup.workGroupId;
    const joined = await tool(b, "wg_join", { code: created.pairCode.code, endpoint: await urlOf(a) });
    assert.equal(joined.ok, true);
    await tool(a, "wg_approve", { peerId: b.identity.instanceId });

    const row = (await tool(b, "wg_groups")).groups.find((entry) => entry.group === g);
    assert.equal(row.role, "member", "precondition: b sees the joined group as a member");
    assert.deepEqual(
      row.members,
      { active: 1, pending: 0, offline: 0 },
      "the leader row counts by its own status (active), not pending",
    );
  } finally {
    await cleanup(a, b);
  }
});
