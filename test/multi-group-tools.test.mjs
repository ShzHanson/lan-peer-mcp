// M13 工具面多组（PLAN §6.7 第 2、4、5、7 条）的验收用例：
// group 入参只出现在钦定的 19 个工具上；wg_groups / wg_use 两个新工具（有 groups 视图与缺视图
// 两种形态）；wg_status 顶层仅在实例同时属于多个组时才追加 groups / current（单组——含还没
// 建组——的载荷与从前逐字一致，见末尾两条真实实例用例）；建组与重发码把 workGroupId 传给
// issue()；wg_join 对「已是成员」的组不再 join。手法同 protocol.test.mjs：手搓 context，直接调
// callTool；真实实例用例走 createInstance（同 multi-group.test.mjs 的起法）。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createInstance } from "../lib/instance.mjs";
import { TOOLS, TOOL_ERROR_CODES, callTool } from "../mcp/protocol.mjs";

// 与 mcp/protocol.mjs 的 GROUP_SCHEMA.description 逐字一致 —— 两边一起改才算改对了。
const GROUP_DESCRIPTION =
  "Optional — which work group of this instance to act on (full workGroupId, a unique prefix of it, or the group's unique project name); omit for the current group.";

const WITH_GROUP = [
  "wg_status",
  "wg_invite",
  "wg_invite_code",
  "wg_approve",
  "wg_spawn",
  "wg_interrupt",
  "wg_correct",
  "wg_tasks",
  "wg_report",
  "wg_register_resource",
  "wg_resources",
  "wg_catalog",
  "wg_request_resource",
  "wg_revoke_resource",
  "wg_summary",
  "wg_stage_close",
  "wg_leave",
  "wg_disband",
  "wg_transfer_leader",
];

const WITHOUT_GROUP = ["wg_groups", "wg_use", "wg_create", "wg_join", "wg_chat", "wg_panel"];

function payload(result) {
  assert.equal(result.isError, undefined);
  return JSON.parse(result.content[0].text);
}

function errorPayload(result) {
  assert.equal(result.isError, true);
  return JSON.parse(result.content[0].text);
}

/** The minimal identity/chat face every tool needs (same shape as protocol.test.mjs). */
function testContext(extra = {}) {
  return {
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
    ...extra,
  };
}

/** A groups view as lib/instance.mjs will provide it (PLAN §6.7 contract). */
function groupsView(extra = {}) {
  return {
    multi: true,
    current: "gw-cur-0001",
    list: () => [
      {
        group: "gw-cur-0001",
        name: "alpha",
        role: "leader",
        current: true,
        members: { active: 2, pending: 1, offline: 0 },
        tasks: { total: 3, byStatus: { pending: 2, done: 1 } },
      },
      {
        group: "gw-oth-0002",
        name: "beta",
        role: "member",
        current: false,
        members: { active: 1, pending: 0, offline: 1 },
        tasks: { total: 1, byStatus: { running: 1 } },
      },
    ],
    use: () => ({ ok: true, workGroupId: "gw-cur-0001" }),
    view: () => ({ workGroupId: "gw-cur-0001", projectName: "alpha", role: "leader", members: [] }),
    memberSlot: () => null,
    ...extra,
  };
}

// --- ① group 入参只出现在钦定的 19 个工具上 ---

test("M13: the optional group selector rides on exactly the 19 designated tools", () => {
  assert.equal(TOOLS.length, 25);
  for (const name of WITH_GROUP) {
    const schema = TOOLS.find((tool) => tool.name === name).inputSchema;
    assert.deepEqual(schema.properties.group, {
      type: "string",
      description: GROUP_DESCRIPTION,
    }, `${name} must advertise the optional group selector`);
    assert.equal(
      Array.isArray(schema.required) && schema.required.includes("group"),
      false,
      `${name} must not require group`,
    );
  }
  for (const name of WITHOUT_GROUP) {
    const schema = TOOLS.find((tool) => tool.name === name).inputSchema;
    if (name === "wg_use") continue; // wg_use 的 group 是它自己的必填入参，见下一条
    assert.equal(schema.properties?.group, undefined, `${name} must not advertise group`);
  }
  // 名单完备：19 + 6 = 25，谁都不多不少。
  assert.equal(WITH_GROUP.length, 19);
  assert.equal(WITHOUT_GROUP.length, 6);
  assert.equal(new Set([...WITH_GROUP, ...WITHOUT_GROUP]).size, 25);
});

test("M13: wg_use's group is its own required argument, not the optional selector", () => {
  const schema = TOOLS.find((tool) => tool.name === "wg_use").inputSchema;
  assert.deepEqual(schema.required, ["group"]);
  assert.equal(schema.properties.group.type, "string");
  assert.notEqual(schema.properties.group.description, GROUP_DESCRIPTION);
});

// --- ② wg_groups：有视图走视图，缺视图回落单组 ---

test("wg_groups answers from the groups view when the composition layer provides one", () => {
  const ctx = testContext({ groups: groupsView() });
  const out = payload(callTool("wg_groups", {}, ctx));
  assert.deepEqual(out, {
    ok: true,
    current: "gw-cur-0001",
    multi: true,
    groups: ctx.groups.list(),
  });
});

test("wg_groups falls back to the single group with best-effort counts, never throwing", () => {
  const ctx = testContext({
    workGroup: {
      status: () => ({
        workGroupId: "gw-one-0001",
        projectName: "only",
        role: "leader",
        members: [
          { peerId: "a", name: "a", status: "active", lastSeenAt: "2026-01-01T00:00:00.000Z" },
          { peerId: "b", name: "b", status: "active", lastSeenAt: "2026-01-01T00:00:00.000Z" },
          { peerId: "c", name: "c", status: "pending", lastSeenAt: null },
          { peerId: "d", name: "d", status: "offline", lastSeenAt: "2025-01-01T00:00:00.000Z" },
          { peerId: "e", name: "e", status: "left", lastSeenAt: "2025-01-01T00:00:00.000Z" },
        ],
      }),
    },
    tasks: { summary: () => ({ total: 7, byStatus: { done: 7 }, items: [] }) },
  });
  const out = payload(callTool("wg_groups", {}, ctx));
  // M14（PLAN §6.9 设计 5）：行追加 identity —— fallback 路径与多组路径同一口径，
  // 手造 context 的 identity 齐全时带上（纯增量，行为断言不变）。
  assert.deepEqual(out, {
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
        members: { active: 2, pending: 1, offline: 1 },
        tasks: { total: 7, byStatus: { done: 7 } },
      },
    ],
  });
});

test("wg_groups not in a group falls back to an empty listing, and without a task runtime reads zeros", () => {
  const none = payload(callTool("wg_groups", {}, testContext({ workGroup: { status: () => null } })));
  assert.deepEqual(none, { ok: true, current: null, multi: false, groups: [] });

  const bare = payload(
    callTool(
      "wg_groups",
      {},
      testContext({
        workGroup: {
          status: () => ({ workGroupId: "gw-one-0001", projectName: "only", role: "member", members: [] }),
        },
      }),
    ),
  );
  assert.deepEqual(bare, {
    ok: true,
    current: "gw-one-0001",
    multi: false,
    groups: [
      {
        group: "gw-one-0001",
        name: "only",
        role: "member",
        current: true,
        identity: { instanceId: "11111111-1111-4111-8111-111111111111", name: "tester", primary: true },
        members: { active: 0, pending: 0, offline: 0 },
        tasks: { total: 0, byStatus: {} },
      },
    ],
  });
});

// --- ③ wg_use：视图路径与单组回落路径 ---

test("wg_use switches the calling scope's current group through the groups view", () => {
  const useCalls = [];
  const ctx = testContext({
    groups: groupsView({
      use: (selector) => {
        useCalls.push(selector);
        return { ok: true, workGroupId: "gw-oth-0002" };
      },
      view: () => ({ workGroupId: "gw-oth-0002", projectName: "beta", role: "member", members: [] }),
    }),
  });
  const out = payload(callTool("wg_use", { group: "gw-oth-0002" }, ctx));
  assert.deepEqual(useCalls, ["gw-oth-0002"]);
  assert.deepEqual(out, {
    ok: true,
    current: "gw-oth-0002",
    workGroup: { workGroupId: "gw-oth-0002", projectName: "beta", role: "member", members: [] },
  });
});

test("wg_use surfaces unknown-group and ambiguous-group as structured errors", () => {
  const ctx = testContext({
    groups: groupsView({ use: () => ({ ok: false, error: "unknown-group" }) }),
  });
  let out = errorPayload(callTool("wg_use", { group: "nope" }, ctx));
  assert.equal(out.ok, false);
  assert.equal(out.code, "unknown-group");

  const ambiguous = testContext({
    groups: groupsView({ use: () => ({ ok: false, error: "ambiguous-group" }) }),
  });
  out = errorPayload(callTool("wg_use", { group: "gw" }, ambiguous));
  assert.equal(out.ok, false);
  assert.equal(out.code, "ambiguous-group");
});

test("wg_use without a view matches the one group by full id, unique prefix or name", () => {
  const base = {
    workGroup: {
      status: () => ({ workGroupId: "gw-solo-0001", projectName: "solo", role: "member", members: [] }),
    },
  };
  for (const selector of ["gw-solo-0001", "gw-solo", "gw-s", "solo"]) {
    const out = payload(callTool("wg_use", { group: selector }, testContext({ ...base })));
    assert.deepEqual(out, {
      ok: true,
      current: "gw-solo-0001",
      workGroup: { workGroupId: "gw-solo-0001", projectName: "solo", role: "member", members: [] },
    });
  }
});

test("wg_use without a view answers unknown-group for a non-matching selector and rejects a missing one", () => {
  const ctx = testContext({
    workGroup: {
      status: () => ({ workGroupId: "gw-solo-0001", projectName: "solo", role: "member", members: [] }),
    },
  });
  for (const selector of ["gw-solo-9999", "zzzz", "gw-x", "other-name"]) {
    const out = errorPayload(callTool("wg_use", { group: selector }, ctx));
    assert.equal(out.code, "unknown-group");
  }
  assert.throws(() => callTool("wg_use", {}, ctx), /group/);
  assert.throws(() => callTool("wg_use", { group: "" }, ctx), /group/);
});

// --- ④ wg_status：有视图才追加 groups / current，缺视图逐字不变 ---

test("wg_status appends groups and current only when the groups view exists", () => {
  const ctx = testContext({ groups: groupsView() });
  const out = payload(callTool("wg_status", {}, ctx));
  assert.equal(out.current, "gw-cur-0001");
  assert.deepEqual(out.groups, ctx.groups.list());

  const bare = payload(callTool("wg_status", {}, testContext()));
  assert.equal(Object.prototype.hasOwnProperty.call(bare, "groups"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(bare, "current"), false);
});

// --- ⑤ 建组 / 重发码：配对码带上它所属的组 ---

function leaderContext(pairCodeStore) {
  return testContext({
    workGroup: {
      create: ({ projectName }) => ({ workGroupId: "gw-new-0001", projectName, role: "leader", members: [] }),
      raw: () => ({ workGroupId: "gw-live-0001", projectName: "live", role: "leader", members: [] }),
      status: () => ({ workGroupId: "gw-new-0001", projectName: "fresh", role: "leader", members: [] }),
    },
    peerStore: { get: () => null },
    transport: {},
    self: { listening: true, port: 7000, reason: null },
    pairCodeStore,
  });
}

test("wg_create issues the pairing code bound to the group it just created", () => {
  const issueCalls = [];
  const ctx = leaderContext({ issue: (arg) => { issueCalls.push(arg); return { code: "123456", expiresAt: "2026-01-01T00:10:00.000Z" }; } });
  const out = payload(callTool("wg_create", { projectName: "fresh" }, ctx));
  assert.equal(out.ok, true);
  assert.deepEqual(issueCalls, [{ workGroupId: "gw-new-0001" }]);
});

test("wg_invite_code issues the pairing code bound to the current leader group", () => {
  const issueCalls = [];
  const ctx = leaderContext({ issue: (arg) => { issueCalls.push(arg); return { code: "654321", expiresAt: "2026-01-01T00:10:00.000Z" }; } });
  const out = payload(callTool("wg_invite_code", {}, ctx));
  assert.equal(out.ok, true);
  assert.deepEqual(issueCalls, [{ workGroupId: "gw-live-0001" }]);
});

// --- ⑥ wg_join：已是成员的组不再 join；缺视图照旧 join ---

function joinContext({ withGroups, joinCalls, joinAsMemberCalls }) {
  const ctx = testContext({
    workGroup: {
      status: () => ({ workGroupId: "gw-already-999", projectName: "proj", role: "member", members: [] }),
      raw: () => null,
      joinAsMember: (input) => {
        joinAsMemberCalls.push(input);
        return { workGroupId: input.workGroupId, projectName: input.projectName, role: "member" };
      },
    },
    peerStore: { upsert: (record) => ({ peerId: record.peerId, outboundSecret: record.outboundSecret }) },
    transport: {
      pair: async () => ({
        secret: "leader-secret",
        instanceId: "leader-1",
        name: "leader",
        workGroupId: "gw-already-999",
        projectName: "proj",
      }),
      join: async (request) => {
        joinCalls.push(request);
        return { status: 200, reply: { ok: true, workGroupId: "gw-already-999", resourceKey: "rk" } };
      },
    },
    self: { listening: true, port: 7000, reason: null },
  });
  if (withGroups) {
    ctx.groups = groupsView({
      current: "gw-cur-0001",
      memberSlot: (id) => (id === "gw-already-999" ? { workGroupId: "gw-already-999", projectName: "proj" } : null),
    });
  }
  return ctx;
}

test("wg_join skips /v1/wg/join and the slot when this instance already belongs to that group", async () => {
  const joinCalls = [];
  const joinAsMemberCalls = [];
  const useCalls = [];
  const ctx = joinContext({ withGroups: true, joinCalls, joinAsMemberCalls });
  ctx.groups.use = (selector) => {
    useCalls.push(selector);
    return { ok: true, workGroupId: selector };
  };
  const out = payload(await callTool("wg_join", { code: "654321", endpoint: "http://leader:7000" }, ctx));
  assert.deepEqual(out, {
    ok: true,
    joined: false,
    already: true,
    workGroup: { workGroupId: "gw-already-999", projectName: "proj", role: "member" },
  });
  assert.deepEqual(joinCalls, [], "/v1/wg/join must not fire for a group this instance already belongs to");
  assert.deepEqual(joinAsMemberCalls, [], "no slot must be written for an existing membership");
  assert.deepEqual(useCalls, ["gw-already-999"], "the current group must flip to the joined slot");
});

test("wg_join joins as usual when there is no groups view (single-group instance)", async () => {
  const joinCalls = [];
  const joinAsMemberCalls = [];
  const ctx = joinContext({ withGroups: false, joinCalls, joinAsMemberCalls });
  const out = payload(await callTool("wg_join", { code: "654321", endpoint: "http://leader:7000" }, ctx));
  assert.equal(out.ok, true);
  assert.equal(out.joined, true);
  assert.equal(out.already, undefined);
  assert.equal(joinCalls.length, 1);
  assert.deepEqual(joinAsMemberCalls, [
    {
      workGroupId: "gw-already-999",
      projectName: "proj",
      leader: { peerId: "leader-1", instanceId: "leader-1", name: "leader" },
      resourceKey: "rk",
    },
  ]);
});

// --- ⑦ 错误码词表 ---

test("TOOL_ERROR_CODES carries the two multi-group codes and no duplicates", () => {
  assert.equal(TOOL_ERROR_CODES.includes("unknown-group"), true);
  assert.equal(TOOL_ERROR_CODES.includes("ambiguous-group"), true);
  assert.equal(TOOL_ERROR_CODES.length, new Set(TOOL_ERROR_CODES).size);
  assert.equal(Object.isFrozen(TOOL_ERROR_CODES), true);
});

// --- ⑧ 真实实例：wg_status 的 groups / current 仅当实例同时在多个组时出现 ---
// （PLAN §6.7 第 7 条 + 兼容性硬约束：wg_status 是每个 agent 都会调的工具，单组实例——
//   含还没建组——的载荷不做计划外的形状变化。手搓 context 钉不了 multi 这个 getter 的
//   组合层语义，所以这两条用 createInstance 起真实例。）

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m13-tools-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

/** One full instance on an OS-assigned loopback port, panel off (same start as multi-group.test.mjs). */
function startNode(label) {
  const stateDir = tempDir(label);
  return { stateDir, instance: createInstance({ port: 0, host: "127.0.0.1", stateDir, panelPort: "off", log: () => {} }) };
}

test("wg_status on a real instance carries no groups/current keys while it is in one group or none", async () => {
  const { stateDir, instance } = startNode("single");
  try {
    // 还没建组：载荷里没有 groups / current 两键
    const none = payload(await instance.callTool("wg_status", {}));
    assert.equal(Object.prototype.hasOwnProperty.call(none, "groups"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(none, "current"), false);

    // 单组（primary 槽位）：仍然没有这两键，旧键全在
    const created = payload(await instance.callTool("wg_create", { projectName: "only-one" }));
    assert.equal(created.ok, true);
    const single = payload(await instance.callTool("wg_status", {}));
    assert.equal(single.ok, true);
    assert.equal(single.workGroup.workGroupId, created.workGroup.workGroupId);
    assert.equal(single.identity.role, "leader");
    assert.equal(Object.prototype.hasOwnProperty.call(single, "groups"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(single, "current"), false);
  } finally {
    await instance.close();
    removeDir(stateDir);
  }
});

test("wg_status grows groups and current once a real instance belongs to two groups", async () => {
  const { stateDir, instance } = startNode("double");
  try {
    const first = payload(await instance.callTool("wg_create", { projectName: "alpha" }));
    assert.equal(first.ok, true);
    // 第二次建组走空槽：实例此刻才同时属于两个组
    const second = payload(await instance.callTool("wg_create", { projectName: "beta" }));
    assert.equal(second.ok, true);
    assert.notEqual(second.workGroup.workGroupId, first.workGroup.workGroupId);

    const status = payload(await instance.callTool("wg_status", {}));
    assert.equal(Object.prototype.hasOwnProperty.call(status, "groups"), true);
    assert.equal(Object.prototype.hasOwnProperty.call(status, "current"), true);
    assert.equal(status.groups.length, 2);
    // current 是调用域的当前组：wg_create 成功后新槽位成为当前组（PLAN §6.7 设计 3/5）
    assert.equal(status.current, second.workGroup.workGroupId);
    assert.deepEqual(
      status.groups.map((row) => [row.group, row.name, row.role, row.current]),
      [
        [first.workGroup.workGroupId, "alpha", "leader", false],
        [second.workGroup.workGroupId, "beta", "leader", true],
      ],
    );
  } finally {
    await instance.close();
    removeDir(stateDir);
  }
});
