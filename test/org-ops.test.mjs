// M6 组织操作的验收用例：wg_leave（退出）/ wg_disband（解散）/ wg_transfer_leader（移交）。
// 覆盖：① 成员退出 → 本地归档 + 清除，leader 侧 status "left" 且不再进收尾候选；
// ② leader 解散 → 成员侧被清理且 disbanded.json 有记录、leader 侧快照文件存在；
// ③ 离线成员在解散时记 delivered:false 但解散成功；
// ④ 移交成功 → 新 leader 是 leader、旧 leader 降为 member、任务与资源随之一并过去；
// ⑤ 移交失败（对端不可达）→ 原状不变；⑥ 三个工具的角色错用被拒；⑦ 响应里不出现绝对路径。
// M11（PLAN §6.6）追加 wg_invite_code 的验收：⑧ leader 对既有组发码 → 全新未配对节点照旧
// wg_join 进 pending、approve 后 active；⑨ 非 leader / 无组节点被拒（口径同 wg_invite）；
// ⑩ 码一次性：同一枚码第二次 join 被 redeem 拒绝；⑪ 发新码作废旧码。

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createChatStore } from "../lib/chat-store.mjs";
import { DISBANDED_DIR_NAME, DISBANDED_FILE_NAME } from "../lib/disband-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { WG_FILE_NAME } from "../lib/workgroup.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];
const LEFT_ARCHIVE = /^wg\.left-.*\.json$/;

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m6-" + label + "-" + randomUUID());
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

function archives(stateDir, pattern) {
  try {
    return fs.readdirSync(stateDir).filter((name) => pattern.test(name)).sort();
  } catch {
    return [];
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
    disbandStore: wg.disbandStore,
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
    // ③/⑤：模拟"这个成员的 agent 已经关了"——端口不再应答，local 状态文件还在。
    stopServer: () => peerServer.close(),
    close: async () => {
      wg.agent.stop();
      await peerServer.close();
      removeDir(stateDir);
    },
  };
  return node;
}

async function toolRaw(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return { result, text, payload: text === undefined ? null : JSON.parse(text), isError: result.isError === true };
}

async function tool(node, name, args = {}) {
  return (await toolRaw(node, name, args)).payload;
}

/** leader + N members, each joining with its own one-shot pairing code, then approved. */
async function group(leader, members, projectName = "M6 组织操作") {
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

/** 一个 leader 自持资源（同时也让 disband 的快照里有东西可装）。 */
async function registerFile(node, name) {
  const source = path.join(os.tmpdir(), "m6-" + name + "-" + Date.now() + ".bin");
  fs.writeFileSync(source, Buffer.from("M6 " + name + "\n"));
  const registered = await tool(node, "wg_register_resource", { path: source });
  fs.rmSync(source, { force: true });
  return registered;
}

test("① 成员 wg_leave：本地 wg.json 归档后清除，leader 侧该成员 status \"left\"", async () => {
  const leader = await startNode({ label: "leave-leader" });
  const member = await startNode({ label: "leave-member" });
  try {
    const created = await group(leader, [member]);
    const workGroupId = created.workGroup.workGroupId;
    assert.equal(fs.existsSync(path.join(member.stateDir, WG_FILE_NAME)), true, "precondition: the member has a group");

    const left = await toolRaw(member, "wg_leave");
    assert.equal(left.isError, false);
    assert.equal(left.payload.ok, true);
    assert.equal(left.payload.left, true);
    assert.equal(left.payload.workGroupId, workGroupId);
    assert.equal(left.payload.delivered, true, "the leader was reachable, so the exit was reported");
    assert.equal(left.payload.archived, true);

    // 本地：wg.json 没了，归档文件在，内容还是那份成员视图
    assert.equal(fs.existsSync(path.join(member.stateDir, WG_FILE_NAME)), false, "wg.json is gone");
    const files = archives(member.stateDir, LEFT_ARCHIVE);
    assert.equal(files.length, 1, "exactly one wg.left-<ts>.json");
    const archived = readJson(path.join(member.stateDir, files[0]));
    assert.equal(archived.workGroupId, workGroupId);
    assert.equal(archived.role, "member");
    assert.equal(typeof archived.leader.peerId, "string");
    // instanceId（state.json）与 peers 表不属组状态，必须留着
    assert.equal(fs.existsSync(path.join(member.stateDir, "state.json")), true);
    assert.equal(fs.existsSync(path.join(member.stateDir, "peers.json")), true);

    // 再来一次：已经没有组了
    await assert.rejects(
      Promise.resolve().then(() => callTool("wg_leave", {}, member.ctx)),
      /no-workgroup/,
    );

    // leader 侧：成员行保留，状态是 left（不是 offline），心跳不会把它复活
    const seen = await tool(leader, "wg_status");
    assert.equal(seen.workGroup.members.length, 1, "the member table keeps the row");
    assert.equal(seen.workGroup.members[0].peerId, member.identity.instanceId);
    assert.equal(seen.workGroup.members[0].status, "left");
    const wgFile = readJson(path.join(leader.stateDir, WG_FILE_NAME));
    assert.equal(wgFile.members[member.identity.instanceId].left, true);
    assert.equal(typeof wgFile.members[member.identity.instanceId].leftAt, "string");

    // 「从心跳超时的 candidate 里移除」：收尾广播不再把它当候选，也不会算成 offline
    const closed = await tool(leader, "wg_stage_close", { stageName: "阶段一" });
    const row = closed.delivery.find((entry) => entry.peerId === member.identity.instanceId);
    assert.equal(row.code, "left");
    assert.equal(row.delivered, false);
  } finally {
    await member.close();
    await leader.close();
  }
});

test("② leader wg_disband：快照落盘、成员侧被清理且 disbanded.json 有记录", async () => {
  const leader = await startNode({ label: "disband-leader" });
  const one = await startNode({ label: "disband-one" });
  const two = await startNode({ label: "disband-two" });
  try {
    const created = await group(leader, [one, two], "M6 解散");
    const workGroupId = created.workGroup.workGroupId;
    await tool(leader, "wg_spawn", {
      peerId: one.identity.instanceId,
      title: "被解散前的一件事",
      instruction: "写快照",
      taskId: "m6-disband-task",
    });
    await registerFile(leader, "disband");

    const raw = await toolRaw(leader, "wg_disband");
    assert.equal(raw.isError, false);
    const out = raw.payload;
    assert.equal(out.ok, true);
    assert.equal(out.disbanded, true);
    assert.equal(out.workGroupId, workGroupId);
    assert.equal(out.notified.length, 2, "both members are still in the group");
    assert.deepEqual(
      out.notified.map((entry) => entry.delivered),
      [true, true],
    );
    assert.equal(out.snapshot.workGroupId, workGroupId);
    assert.equal(out.snapshot.tasks, 1, "the snapshot counts what went in");
    assert.equal(out.snapshot.resources, 1);
    assert.equal(out.snapshot.members, 2);

    // leader 侧快照文件（路径只在本地，不在响应里）
    const snapshotFile = path.join(leader.stateDir, DISBANDED_DIR_NAME, workGroupId + ".json");
    assert.equal(fs.existsSync(snapshotFile), true, "the packed snapshot exists");
    const snapshot = readJson(snapshotFile);
    assert.equal(snapshot.workGroupId, workGroupId);
    assert.equal(snapshot.workGroup.role, "leader");
    assert.equal(snapshot.tasks.length, 1);
    assert.equal(snapshot.tasks[0].taskId, "m6-disband-task");
    assert.equal(snapshot.resources.length, 1);
    assert.equal(fs.existsSync(path.join(leader.stateDir, WG_FILE_NAME)), false, "the leader forgot the group");

    for (const member of [one, two]) {
      // 成员侧：归档 + 清除 + 一行 lastDisbanded
      assert.equal(fs.existsSync(path.join(member.stateDir, WG_FILE_NAME)), false, "member wg.json is gone");
      assert.equal(archives(member.stateDir, LEFT_ARCHIVE).length, 1, "member archived its own copy");
      const record = readJson(path.join(member.stateDir, DISBANDED_FILE_NAME));
      assert.equal(record.lastDisbanded.workGroupId, workGroupId);
      assert.equal(typeof record.lastDisbanded.at, "string");
      const status = await tool(member, "wg_status");
      assert.deepEqual(status.workGroup.lastDisbanded, record.lastDisbanded, "wg_status shows the disband");
      assert.equal(status.workGroup.workGroupId, workGroupId);
      assert.equal(status.workGroup.role, null, "there is no group left to have a role in");
      assert.deepEqual(status.workGroup.members, []);
    }

    const leaderStatus = await tool(leader, "wg_status");
    assert.deepEqual(leaderStatus.workGroup.lastDisbanded.workGroupId, workGroupId);
    assert.equal(leaderStatus.identity.role, "unassigned");
  } finally {
    await two.close();
    await one.close();
    await leader.close();
  }
});

test("③ 离线成员：disband 记 delivered:false，但解散照样成功", async () => {
  const leader = await startNode({ label: "offline-leader" });
  const online = await startNode({ label: "offline-online" });
  const gone = await startNode({ label: "offline-gone" });
  try {
    const created = await group(leader, [online, gone], "M6 离线解散");
    const workGroupId = created.workGroup.workGroupId;
    // 这个成员的 agent 已经关了：端口不通，leader 侧仍是 active（6 秒内）。
    await gone.stopServer();

    const out = await tool(leader, "wg_disband");
    assert.equal(out.ok, true, "送不到不阻断解散");
    assert.equal(out.disbanded, true);
    const offlineRow = out.notified.find((entry) => entry.peerId === gone.identity.instanceId);
    assert.equal(offlineRow.delivered, false);
    assert.equal(offlineRow.code, "peer-unreachable");
    const onlineRow = out.notified.find((entry) => entry.peerId === online.identity.instanceId);
    assert.equal(onlineRow.delivered, true);

    // 解散本身照样落盘、照样清本地
    assert.equal(fs.existsSync(path.join(leader.stateDir, DISBANDED_DIR_NAME, workGroupId + ".json")), true);
    assert.equal(fs.existsSync(path.join(leader.stateDir, WG_FILE_NAME)), false);
    assert.equal(readJson(path.join(leader.stateDir, DISBANDED_FILE_NAME)).lastDisbanded.workGroupId, workGroupId);
    // 收不到的那位保留着原来的 wg.json（它离线，没人能替它清）
    assert.equal(fs.existsSync(path.join(gone.stateDir, WG_FILE_NAME)), true);
  } finally {
    await gone.close();
    await online.close();
    await leader.close();
  }
});

test("④ wg_transfer_leader 成功：新 leader 上任，任务与资源一并过去，旧 leader 降为 member", async () => {
  const leader = await startNode({ label: "transfer-leader" });
  const heir = await startNode({ label: "transfer-heir" });
  try {
    const created = await group(leader, [heir], "M6 移交");
    const workGroupId = created.workGroup.workGroupId;
    const resource = await registerFile(leader, "transfer");
    await tool(leader, "wg_spawn", {
      peerId: heir.identity.instanceId,
      title: "移交前的工作",
      instruction: "跟着组一起走",
      taskId: "m6-transfer-task",
    });
    const oldKey = readJson(path.join(leader.stateDir, WG_FILE_NAME)).resourceKey;

    const out = await toolRaw(leader, "wg_transfer_leader", { peerId: heir.identity.instanceId });
    assert.equal(out.isError, false);
    assert.equal(out.payload.ok, true);
    assert.equal(out.payload.transferred, true);
    assert.deepEqual(out.payload.newLeader, { peerId: heir.identity.instanceId, name: heir.identity.displayName });
    assert.deepEqual(out.payload.handedOver, { tasks: 1, resources: 1 });

    // 新 leader 侧：身份、账本、编目、密钥都到位
    const heirStatus = await tool(heir, "wg_status");
    assert.equal(heirStatus.workGroup.role, "leader");
    assert.equal(heirStatus.identity.role, "leader");
    assert.equal(heirStatus.workGroup.workGroupId, workGroupId);
    const heirWg = readJson(path.join(heir.stateDir, WG_FILE_NAME));
    assert.equal(heirWg.role, "leader");
    assert.equal(heirWg.resourceKey, oldKey, "the resource key travelled with the group");
    // 旧 leader 在成员表里被标成 active
    const selfRow = heirStatus.workGroup.members.find((entry) => entry.peerId === leader.identity.instanceId);
    assert.equal(selfRow.status, "active");
    assert.equal(
      heirStatus.workGroup.members.some((entry) => entry.peerId === heir.identity.instanceId),
      false,
      "a leader is not a member of itself",
    );

    const catalog = await tool(heir, "wg_catalog");
    assert.equal(catalog.count, 1, "the catalog came over");
    assert.equal(catalog.resources[0].resourceId, resource.resourceId);
    assert.equal(catalog.resources[0].ownerPeerId, leader.identity.instanceId, "the owner did not change");

    const queue = await tool(heir, "wg_tasks");
    assert.equal(queue.role, "leader");
    assert.deepEqual(
      queue.tasks.map((task) => task.taskId),
      ["m6-transfer-task"],
      "the task ledger came over",
    );
    const summary = await tool(heir, "wg_summary");
    assert.equal(summary.stats.tasks.total, 1);

    // 旧 leader 侧：降级为 member，leader.peerId 指向新 leader
    const oldStatus = await tool(leader, "wg_status");
    assert.equal(oldStatus.workGroup.role, "member");
    assert.equal(oldStatus.identity.role, "member");
    assert.equal(oldStatus.workGroup.members[0].peerId, heir.identity.instanceId);
    const oldWg = readJson(path.join(leader.stateDir, WG_FILE_NAME));
    assert.equal(oldWg.role, "member");
    assert.equal(oldWg.leader.peerId, heir.identity.instanceId);
    assert.equal(oldWg.workGroupId, workGroupId);
    assert.equal(oldWg.resourceKey, oldKey);

    // 降级之后，leader-only 的工具就不再对它开放
    await assert.rejects(Promise.resolve().then(() => callTool("wg_summary", {}, leader.ctx)), /leader-only/);
  } finally {
    await heir.close();
    await leader.close();
  }
});

test("⑤ 移交失败（对端不可达）：原状不变，旧 leader 仍是 leader", async () => {
  const leader = await startNode({ label: "transfer-fail-leader" });
  const heir = await startNode({ label: "transfer-fail-heir" });
  try {
    await group(leader, [heir], "M6 移交失败");
    await heir.stopServer();

    const out = await toolRaw(leader, "wg_transfer_leader", { peerId: heir.identity.instanceId });
    assert.equal(out.isError, true);
    assert.equal(out.payload.ok, false);
    assert.equal(out.payload.code, "peer-unreachable");
    assert.equal(typeof out.payload.message, "string");

    const status = await tool(leader, "wg_status");
    assert.equal(status.workGroup.role, "leader", "nothing changed hands");
    const wgFile = readJson(path.join(leader.stateDir, WG_FILE_NAME));
    assert.equal(wgFile.role, "leader");
    assert.equal(wgFile.leader.peerId, null);
    // 对端也一字未改（它根本没收到）
    const heirWg = readJson(path.join(heir.stateDir, WG_FILE_NAME));
    assert.equal(heirWg.role, "member");
    assert.equal(heirWg.leader.peerId, leader.identity.instanceId);
  } finally {
    await heir.close();
    await leader.close();
  }
});

test("⑥ 角色错用被拒：member 不能 disband / transfer，leader 不能 leave", async () => {
  const leader = await startNode({ label: "role-leader" });
  const member = await startNode({ label: "role-member" });
  try {
    await group(leader, [member], "M6 角色");
    await assert.rejects(Promise.resolve().then(() => callTool("wg_disband", {}, member.ctx)), /not-leader/);
    await assert.rejects(
      Promise.resolve().then(() =>
        callTool("wg_transfer_leader", { peerId: leader.identity.instanceId }, member.ctx),
      ),
      /not-leader/,
    );
    await assert.rejects(Promise.resolve().then(() => callTool("wg_leave", {}, leader.ctx)), /not-member/);

    // 移交的另外两种调用方错误：没有这个成员 / 成员不在线
    await assert.rejects(
      Promise.resolve().then(() => callTool("wg_transfer_leader", { peerId: randomUUID() }, leader.ctx)),
      /unknown-member/,
    );
    await assert.rejects(
      Promise.resolve().then(() => callTool("wg_transfer_leader", {}, leader.ctx)),
      /peerId/,
    );
    // 成员表里还在但已经过期 → member-not-active（把 lastSeenAt 改到很久以前，不睡 6 秒）
    const file = path.join(leader.stateDir, WG_FILE_NAME);
    const state = readJson(file);
    state.members[member.identity.instanceId].lastSeenAt = "2020-01-01T00:00:00.000Z";
    fs.writeFileSync(file, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    await assert.rejects(
      Promise.resolve().then(() =>
        callTool("wg_transfer_leader", { peerId: member.identity.instanceId }, leader.ctx),
      ),
      /member-not-active/,
    );
  } finally {
    await member.close();
    await leader.close();
  }
});

test("⑦ 三个新工具的响应里不出现绝对路径、也不出现 stateDir", async () => {
  const leader = await startNode({ label: "path-leader" });
  const heir = await startNode({ label: "path-heir" });
  const other = await startNode({ label: "path-other" });
  try {
    await group(leader, [heir, other], "M6 路径");
    const responses = [];
    // transfer（leader → heir）
    responses.push(await toolRaw(leader, "wg_transfer_leader", { peerId: heir.identity.instanceId }));
    // 新 leader 上 disband
    responses.push(await toolRaw(heir, "wg_disband"));
    // 另一个没有被通知到的成员自己走人
    responses.push(await toolRaw(other, "wg_leave"));

    for (const [index, response] of responses.entries()) {
      const text = response.result.content[0].text;
      assert.equal(response.isError, false, "response " + index + " succeeded");
      for (const pattern of NO_PATH) {
        assert.equal(pattern.test(text), false, "path pattern " + pattern + " leaked: " + text);
      }
      for (const node of [leader, heir, other]) {
        assert.equal(text.includes(node.stateDir), false, "stateDir leaked into response " + index);
      }
      assert.equal(text.includes("\\"), false, "no backslash path in response " + index);
      assert.equal(text.includes("wg.left-"), false, "no archive file name in response " + index);
      assert.equal(text.includes(DISBANDED_DIR_NAME + "/"), false, "no snapshot path in response " + index);
    }
  } finally {
    await other.close();
    await heir.close();
    await leader.close();
  }
});

test("⑧ wg_invite_code：leader 对既有组发码，全新未配对节点 wg_join 进 pending，approve 后 active", async () => {
  const leader = await startNode({ label: "code-leader" });
  const first = await startNode({ label: "code-first" });
  const fresh = await startNode({ label: "code-fresh" });
  try {
    const created = await group(leader, [first], "M11 发码");
    const workGroupId = created.workGroup.workGroupId;

    const raw = await toolRaw(leader, "wg_invite_code");
    assert.equal(raw.isError, false);
    assert.deepEqual(Object.keys(raw.payload).sort(), ["ok", "pairCode", "workGroup"], "same shape as wg_create");
    assert.equal(raw.payload.ok, true);
    assert.equal(raw.payload.workGroup.workGroupId, workGroupId);
    const { code, expiresAt } = raw.payload.pairCode;
    assert.match(code, /^[0-9]{6}$/);
    const ttlMs = new Date(expiresAt).getTime() - Date.now();
    assert.ok(ttlMs > 9 * 60_000 && ttlMs <= 11 * 60_000, "the code expires in about 10 minutes, got " + ttlMs);
    for (const pattern of NO_PATH) {
      assert.equal(pattern.test(raw.text), false, "path pattern " + pattern + " leaked: " + raw.text);
    }
    assert.equal(raw.text.includes(leader.stateDir), false, "stateDir leaked into the invite code response");
    assert.equal(raw.text.includes("\\"), false, "no backslash path in the invite code response");

    // 全新（从未配对）的第三个节点拿着这枚码走既有 wg_join 流程
    const joined = await tool(fresh, "wg_join", { code, endpoint: leader.url });
    assert.equal(joined.ok, true, "the unpaired node paired and joined with the reissued code");
    assert.equal(joined.leader.peerId, leader.identity.instanceId);

    const seen = await tool(leader, "wg_status");
    const row = seen.workGroup.members.find((entry) => entry.peerId === fresh.identity.instanceId);
    assert.equal(row.status, "pending", "a heartbeat does not approve anybody");

    const approved = await tool(leader, "wg_approve", { peerId: fresh.identity.instanceId });
    assert.equal(approved.ok, true);
    assert.equal(approved.member.peerId, fresh.identity.instanceId);
    const after = await tool(leader, "wg_status");
    const approvedRow = after.workGroup.members.find((entry) => entry.peerId === fresh.identity.instanceId);
    assert.equal(approvedRow.status, "active");
  } finally {
    await fresh.close();
    await first.close();
    await leader.close();
  }
});

test("⑨ wg_invite_code 是 leader-only：成员与无组节点都被拒（口径同 wg_invite）", async () => {
  const leader = await startNode({ label: "code-role-leader" });
  const member = await startNode({ label: "code-role-member" });
  const outsider = await startNode({ label: "code-role-outsider" });
  try {
    await group(leader, [member], "M11 角色");
    await assert.rejects(
      Promise.resolve().then(() => callTool("wg_invite_code", {}, member.ctx)),
      /wg_invite_code is leader-only/,
    );
    await assert.rejects(
      Promise.resolve().then(() => callTool("wg_invite_code", {}, outsider.ctx)),
      /wg_invite_code is leader-only/,
    );
    // 口径对照：wg_invite 对同一个成员说同样性质的话（leader-only 一族）
    await assert.rejects(
      Promise.resolve().then(() =>
        callTool("wg_invite", { peerId: leader.identity.instanceId }, member.ctx),
      ),
      /wg_invite is leader-only/,
    );
    // leader 自己照常可发（兜住「上面的拒绝不是把工具弄坏了」）
    const issued = await tool(leader, "wg_invite_code");
    assert.equal(issued.ok, true);
    assert.match(issued.pairCode.code, /^[0-9]{6}$/);
  } finally {
    await outsider.close();
    await member.close();
    await leader.close();
  }
});

test("⑩ 码一次性：同一枚码第二次 wg_join 被 redeem 拒绝（invalid-code）", async () => {
  const leader = await startNode({ label: "once-leader" });
  const first = await startNode({ label: "once-first" });
  const second = await startNode({ label: "once-second" });
  try {
    await group(leader, [], "M11 一次性");
    const issued = await tool(leader, "wg_invite_code");
    const { code } = issued.pairCode;

    const joined = await tool(first, "wg_join", { code, endpoint: leader.url });
    assert.equal(joined.ok, true, "the first redeem burns the code");

    const replay = await toolRaw(second, "wg_join", { code, endpoint: leader.url });
    assert.equal(replay.isError, true);
    assert.equal(replay.payload.ok, false);
    assert.equal(replay.payload.code, "invalid-code", "the burned code no longer redeems");

    // 第一位不受波折影响：仍在 pending 等人批；第二位从未进过成员表
    const seen = await tool(leader, "wg_status");
    const row = seen.workGroup.members.find((entry) => entry.peerId === first.identity.instanceId);
    assert.equal(row.status, "pending");
    assert.equal(seen.workGroup.members.some((entry) => entry.peerId === second.identity.instanceId), false);
  } finally {
    await second.close();
    await first.close();
    await leader.close();
  }
});

test("⑪ 发新码作废旧码：issue 两次，旧码 join 失败、新码成功", async () => {
  const leader = await startNode({ label: "retire-leader" });
  const stale = await startNode({ label: "retire-stale" });
  const fresh = await startNode({ label: "retire-fresh" });
  try {
    await group(leader, [], "M11 作废");
    const first = await tool(leader, "wg_invite_code");
    const second = await tool(leader, "wg_invite_code");
    assert.notEqual(first.pairCode.code, second.pairCode.code, "a fresh mint hands out a new code");

    const retired = await toolRaw(stale, "wg_join", { code: first.pairCode.code, endpoint: leader.url });
    assert.equal(retired.isError, true);
    assert.equal(retired.payload.ok, false);
    assert.equal(retired.payload.code, "invalid-code", "the retired code no longer redeems");

    const joined = await tool(fresh, "wg_join", { code: second.pairCode.code, endpoint: leader.url });
    assert.equal(joined.ok, true, "the newest code is the only live one");
    const seen = await tool(leader, "wg_status");
    assert.equal(seen.workGroup.members.some((entry) => entry.peerId === fresh.identity.instanceId), true);
    assert.equal(seen.workGroup.members.some((entry) => entry.peerId === stale.identity.instanceId), false);
  } finally {
    await fresh.close();
    await stale.close();
    await leader.close();
  }
});

// M13 R 修：wg_transfer_leader 之后旧 leader 降为成员，但心跳循环必须继续跑 —— 循环的起停
// 归实例层管，运行时移交路径里不该 stop。曾经移交后调了 agent.stop()：旧 leader 降级即哑掉，
// 新 leader 六秒后就把它当 offline。
test("⑫ 移交后旧 leader 仍是活成员：心跳循环继续跑，新 leader 眼里它保持在线", async () => {
  const leader = await startNode({ label: "transfer-alive-leader" });
  const heir = await startNode({ label: "transfer-alive-heir" });
  try {
    await group(leader, [heir], "M13 移交保活");
    // 夹具不自动起心跳循环；按实例的真实启动方式显式起（拥有传输端口的进程给运行时起循环，
    // 见 lib/instance.mjs 的 activateSlot）。移交前循环必须在跑，移交后才谈得上「没停」。
    leader.wg.agent.start();
    heir.wg.agent.start();
    assert.equal(leader.wg.agent.running, true, "precondition: the old leader's heartbeat loop is running");

    const out = await toolRaw(leader, "wg_transfer_leader", { peerId: heir.identity.instanceId });
    assert.equal(out.isError, false);
    assert.equal(out.payload.ok, true);
    assert.equal(leader.wg.workGroup.raw()?.role, "member", "the old leader was demoted to member");

    // 核心：循环没有被移交停掉（agent.running === true）。
    assert.equal(leader.wg.agent.running, true, "the heartbeat loop keeps running after the handover");

    // 终验：等旧 leader 降级后的下一拍真心跳落到新 leader 的账上（成员表 lastSeenAt 前进），
    // 且状态是 active 而不是 offline。
    const initialSeen = (await tool(heir, "wg_status")).workGroup.members.find(
      (entry) => entry.peerId === leader.identity.instanceId,
    )?.lastSeenAt;
    assert.equal(typeof initialSeen, "string", "precondition: the handover wrote the old leader into the member table");
    const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let beat = null;
    for (let waited = 0; waited < 15000 && beat === null; waited += 200) {
      await sleepMs(200);
      const row = (await tool(heir, "wg_status")).workGroup.members.find(
        (entry) => entry.peerId === leader.identity.instanceId,
      );
      if (row && row.lastSeenAt !== initialSeen) beat = row;
    }
    assert.notEqual(beat, null, "the demoted leader's heartbeat landed on the new leader's ledger");
    assert.equal(beat.status, "active", "the new leader sees the old leader online, not offline");
  } finally {
    await heir.close();
    await leader.close();
  }
});
