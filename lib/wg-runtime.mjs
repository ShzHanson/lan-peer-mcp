// M2 runtime assembly, shared by mcp/server.mjs and the tests: paired peers, pairing
// codes, work group state, the outbound transport, the member heartbeat agent and (M3) the
// task ledger. One injected clock for all stores, so the 2s/6s rule is testable.
//
// Who owns what (PLAN §3.2 任务双写): the leader's tasks.json is authoritative; the member's
// is a mirror. Anything the member cannot hand over right now comes back on its next
// wg_tasks / heartbeat, and the leader dedupes by (taskId, attemptSeq).

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

import * as wire from "./wg-client.mjs";
import { createHeartbeatAgent } from "./wg-agent.mjs";
import { createDisbandStore } from "./disband-store.mjs";
import { createPairCodeStore, createPeerStore } from "./pair-store.mjs";
import { createResourceIndex } from "./resource-index.mjs";
import { assertStageName, createStageStore } from "./stage-store.mjs";
import { buildStageSummary, buildSummary } from "./summary.mjs";
import { DOWNLOADS_DIR_NAME, createResourceStore } from "./resource-store.mjs";
import { createTokenUseStore } from "./resource-token.mjs";
import { TASK_LIST_LIMIT, TaskStoreError, createTaskStore } from "./task-store.mjs";
import { WAKE_ATTEMPT_LIMIT, WAKE_CONFIG_FILE_NAME, createWakeRunner, modelKey } from "./wake-runner.mjs";
import { HEARTBEAT_INTERVAL_MS, WorkGroupError, createWorkGroupStore, memberStatus } from "./workgroup.mjs";
import { ensureDir0700, writeJson0600 } from "./identity.mjs";

function iso(ms) {
  return new Date(ms).toISOString();
}

// M13 A3（PLAN §6.7 设计 8）：唤醒租约文件，落在本运行时的 stateDir（多组时即槽位目录），
// 内容 { pid, at }。导出常量供测试与后续观测面复用。
export const WAKE_LEASE_FILE_NAME = "wake-lease.json";

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 探活默认实现：signal 0 探测 —— ESRCH = 进程不在；EPERM = 在（只是没权限发信号）。 */
function defaultLeaseAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

export function createWgRuntime({
  identity,
  stateDir,
  port = null,
  now = Date.now,
  log = () => {},
  transport = wire,
  intervalMs = HEARTBEAT_INTERVAL_MS,
  setIntervalImpl,
  clearIntervalImpl,
  // M8: member 侧唤醒（PLAN §6.2）。null = 关闭，行为与 M8 之前逐字相同。
  wake = null,
  wakeIntervalMs = 5000,
  wakeSpawn = null,
  // 文件式唤醒配置（热加载）；默认 <stateDir>/wake.json。客户端不传 env 时这是唯一可靠的路。
  wakeFile = null,
  wakeReloadMs = undefined,
  // M13（PLAN §6.7 设计 5）：实例级共享 store（peer 表 / 配对码 / 解散台账）。给了哪个就用
  // 哪个 —— 多组时它们建在根状态目录、全体槽位共用；没给的照旧从自己的 stateDir 建，
  // 不传 shared 的旧用法（13 个测试文件直调 createWgRuntime）行为与文件布局逐字不变。
  shared = {},
  // M13 A3（PLAN §6.7 设计 8）：唤醒租约。ZCode 一会话一进程共目录的现实下，多个服务进程会
  // 各建一个运行时读到同一份 tasks.json —— 没有租约就会重复唤醒、重复烧 token。全部可注入
  // （测试受控），默认值即生产行为：探活用 signal 0，5s 续期，30s 视为失效可接管。
  leasePid = process.pid,
  leaseAlive = defaultLeaseAlive,
  leaseRenewMs = 5000,
  leaseStaleMs = 30000,
  // M13 A3（PLAN §6.7 设计 9）：多组判定（返回 boolean；登记表传 () => all().length > 1）。
  // 缺省 null = 当作 false —— 单组实例的唤醒指令逐字不变。
  multiGroup = null,
  // M14（PLAN §6.9 设计 10）：本槽位的「同组另一槽位」判定（返回槽位键字符串或 null；登记表
  // 侧应传 () => sharedSlotKeyOf(runtime)，见 effectiveWakeInstruction 的说明）。缺省 null =
  // 现状 —— 多组但本组单槽时提示逐字保持原句。
  sharedSlotKey = null,
} = {}) {
  if (!identity || typeof identity.instanceId !== "string") {
    throw new TypeError("wg runtime needs an identity");
  }
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("wg runtime needs a stateDir");
  }

  const peerStore = shared.peerStore ?? createPeerStore({ stateDir, now });
  // M5.2: the pairing code burn persists in this stateDir — a leader restart keeps refusing
  // codes that were redeemed before the restart (burned-tokens.json, hashes only).
  const pairCodeStore = shared.pairCodeStore ?? createPairCodeStore({ stateDir, now });
  const workGroupStore = createWorkGroupStore({ stateDir, now });
  const taskStore = createTaskStore({ stateDir, now });
  // M4 (PLAN A1/A3): the provider half (bytes it is willing to hand out), the leader half (who
  // owns what), and the one-shot bookkeeping for the tokens this machine has already served.
  const resourceStore = createResourceStore({ stateDir, now });
  const resourceIndex = createResourceIndex({ stateDir, now });
  const tokenUses = createTokenUseStore({ now });
  // M5: stage snapshots (leader) and the stage trail a member keeps from /v1/wg/stage.
  const stageStore = createStageStore({ stateDir, now });
  // M6: the packed snapshot a leader leaves behind (disbanded/<id>.json) and the one-line record
  // every disbanded machine keeps (disbanded.json), which is what wg_status.lastDisbanded reads.
  // M13：disbanded.json 是实例级状态（每台机器最后一行），多组时经 shared 共用同一份。
  const disbandStore = shared.disbandStore ?? createDisbandStore({ stateDir, now });
  const downloadsDir = path.join(stateDir, DOWNLOADS_DIR_NAME);
  // listening/reason are the工具面 view of the peer transport: set by mcp/server.mjs as soon as
  // the port is won or lost, so wg_status can say "down, and why" instead of failing silently.
  const self = {
    port: Number.isFinite(port) ? port : null,
    listening: false,
    reason: "transport-not-started",
  };

  function setTransport({ listening, port: actualPort = null, reason = null } = {}) {
    self.listening = listening === true;
    if (Number.isFinite(actualPort)) self.port = actualPort;
    self.reason = typeof reason === "string" && reason !== "" ? reason : null;
    return { listening: self.listening, port: self.port, reason: self.reason };
  }

  function peerFor(record) {
    return { peerId: record.peerId, outboundSecret: record.outboundSecret, endpoint: wire.buildEndpoint(record) };
  }

  const ctxTransport = {
    pair: (options) => transport.pairWithPeer({ ...options, port: self.port }),
    join: ({ peer, body, timeoutMs }) => transport.sendWgJoin(peer, body, { senderId: identity.instanceId, timeoutMs }),
    heartbeat: ({ peer, body, timeoutMs }) =>
      transport.sendWgHeartbeat(peer, body, { senderId: identity.instanceId, timeoutMs }),
    leave: ({ peer, body, timeoutMs }) => transport.sendWgLeave(peer, body, { senderId: identity.instanceId, timeoutMs }),
    tasks: ({ peer, body, timeoutMs }) =>
      transport.fetchWgTasks(peer, body, { senderId: identity.instanceId, timeoutMs }),
    report: ({ peer, body, timeoutMs }) =>
      transport.sendWgReport(peer, body, { senderId: identity.instanceId, timeoutMs }),
    pushTask: ({ peer, body, timeoutMs }) =>
      transport.pushWgTask(peer, body, { senderId: identity.instanceId, timeoutMs }),
    state: ({ peer, workGroupId, timeoutMs }) =>
      transport.fetchWgState(peer, { senderId: identity.instanceId, workGroupId, timeoutMs }),
    pushStage: ({ peer, body, timeoutMs }) =>
      transport.pushWgStage(peer, body, { senderId: identity.instanceId, timeoutMs }),
    disband: ({ peer, body, timeoutMs }) =>
      transport.pushWgDisband(peer, body, { senderId: identity.instanceId, timeoutMs }),
    handover: ({ peer, body, timeoutMs }) =>
      transport.pushWgHandover(peer, body, { senderId: identity.instanceId, timeoutMs }),
    resourceAnnounce: ({ peer, body, timeoutMs }) =>
      transport.announceWgResource(peer, body, { senderId: identity.instanceId, timeoutMs }),
    resourceRequest: ({ peer, body, timeoutMs }) =>
      transport.requestWgResource(peer, body, { senderId: identity.instanceId, timeoutMs }),
    resourceRevoke: ({ peer, body, timeoutMs }) =>
      transport.revokeWgResource(peer, body, { senderId: identity.instanceId, timeoutMs }),
    fetchResourceBytes: (options) => transport.fetchResourceBytes(options),
  };

  function memberPeer() {
    const view = workGroupStore.raw();
    if (!view || view.role !== "member" || typeof view.leader?.peerId !== "string") return null;
    const record = peerStore.get(view.leader.peerId);
    if (!record) return null;
    return { view, peer: peerFor(record) };
  }

  // --- task flow (M3) ---

  function leaderState(label) {
    const state = workGroupStore.raw();
    if (!state) throw new WorkGroupError("no-workgroup", "this machine has no work group yet");
    if (state.role !== "leader") throw new WorkGroupError("not-leader", `${label} is leader-only`);
    return state;
  }

  function memberRecord(state, peerId) {
    const member = state.members[peerId];
    if (!member) throw new WorkGroupError("unknown-member", `no member ${String(peerId)} in this work group`);
    return member;
  }

  /** One push attempt. A member that cannot be reached is not a failure: the task stays queued. */
  async function pushTaskToMember(peerId, task) {
    const record = peerStore.get(peerId);
    if (!record) return { ok: false, code: "not-paired", message: `peer ${peerId} is not paired` };
    const peer = peerFor(record);
    if (!peer.endpoint) {
      return { ok: false, code: "peer-unreachable", message: "no reachable endpoint for that peer; pass nothing — it pulls on reconnect" };
    }
    try {
      const { status, reply } = await ctxTransport.pushTask({
        peer,
        body: { workGroupId: task.workGroupId, task },
      });
      if (status === 200 && reply?.ok === true) return { ok: true, code: null, message: null };
      const code = reply?.error === "invalid-code" ? "invalid-code" : "peer-refused";
      return { ok: false, code, message: `peer answered ${reply?.error ?? `status ${status}`}` };
    } catch (err) {
      return { ok: false, code: "peer-unreachable", message: err?.message ?? String(err) };
    }
  }

  async function spawnTask({ peerId, title, instruction, taskId, model }) {
    const state = leaderState("wg_spawn");
    const member = memberRecord(state, peerId);
    // M10 闸 ②（leader 预检，PLAN §6.4）：任务显式指定模型且该成员**已广播**白名单时，模型
    // 不在其中就当场拒绝 —— 不建任务，账本不新增记录。白名单未广播过（undefined，旧客户端
    // 口径）则跳过预检，行为与现状逐字相同；第三道闸（成员唤醒时复核）照旧兜底。
    const requestedModel = typeof model === "string" && model.trim() !== "" ? model.trim() : null;
    if (requestedModel !== null && Array.isArray(member.wakeModels) && !member.wakeModels.includes(requestedModel)) {
      const allowed = [...member.wakeModels];
      // 错误口径跟随 wrong-assignee：TaskStoreError → callerFault → -32602，allowed 随错误对象
      // 带给调用方（正文里也列出来，MCP 面看得到）。
      const refusal = new TaskStoreError(
        "model-not-allowed",
        `member ${peerId} does not take ${requestedModel}; advertised wake models: ${
          allowed.length > 0 ? allowed.join(", ") : "(none)"
        }`,
      );
      refusal.allowed = allowed;
      throw refusal;
    }
    const online = memberStatus(member, now()) === "active";
    const created = taskStore.create({
      workGroupId: state.workGroupId,
      assigneePeerId: peerId,
      title,
      instruction,
      taskId,
      model: typeof model === "string" && model.trim() !== "" ? model.trim() : null,
      // 离线只排队，绝不判失败（PLAN §3.2 第 2 条）。
      status: online ? "assigned" : "pending",
    });
    let delivery = { ok: false, code: null, message: null, attempted: false };
    if (online) {
      delivery = { ...(await pushTaskToMember(peerId, created.task)), attempted: true };
      // 推不出去就退回 pending：让下一次上线心跳替它送达，而不是留一个"已派发"的假象。
      if (!delivery.ok) taskStore.setStatus(created.task.taskId, "pending");
    }
    return { task: taskStore.get(created.task.taskId), created: created.created, online, delivery };
  }

  async function interruptTask({ peerId, taskId, reason }) {
    const state = leaderState("wg_interrupt");
    memberRecord(state, peerId);
    const existing = taskStore.requireTask(taskId);
    if (existing.assigneePeerId !== peerId) {
      throw new TaskStoreError("wrong-assignee", `task ${taskId} is not assigned to that member`);
    }
    const task = taskStore.interrupt(taskId, { reason });
    const delivery = { ...(await pushTaskToMember(peerId, task)), attempted: true };
    return { task: taskStore.get(taskId), delivery };
  }

  async function correctTask({ peerId, taskId, instruction }) {
    const state = leaderState("wg_correct");
    memberRecord(state, peerId);
    const existing = taskStore.requireTask(taskId);
    if (existing.assigneePeerId !== peerId) {
      throw new TaskStoreError("wrong-assignee", `task ${taskId} is not assigned to that member`);
    }
    const task = taskStore.addCorrection(taskId, { text: instruction });
    const delivery = { ...(await pushTaskToMember(peerId, task)), attempted: true };
    return { task: taskStore.get(taskId), delivery };
  }

  async function reportTask({ taskId, text }) {
    const view = workGroupStore.raw();
    if (!view) throw new WorkGroupError("no-workgroup", "this machine has no work group yet");
    if (view.role !== "member") {
      throw new WorkGroupError("not-member", "wg_report is member-side: a leader never reports to itself");
    }
    const target = memberPeer();
    if (!target) throw new WorkGroupError("no-leader", "this machine has no paired leader to report to");
    const task = taskStore.requireTask(taskId);
    const attemptSeq = task.attemptSeq;
    try {
      const { status, reply } = await ctxTransport.report({
        peer: target.peer,
        body: { workGroupId: view.workGroupId, taskId, attemptSeq, text },
      });
      if (status === 200 && reply?.ok === true) {
        taskStore.setReport(taskId, { attemptSeq, text, syncedAt: iso(now()) });
        return { ok: true, duplicate: reply.duplicate === true, task: taskStore.get(taskId) };
      }
      return {
        ok: false,
        code: "peer-refused",
        message: `leader answered ${reply?.error ?? `status ${status}`}`,
        task: taskStore.get(taskId),
      };
    } catch (err) {
      // 送不到就先落本地草稿：下一次 wg_tasks 会重发，leader 侧按 (taskId, attemptSeq) 去重。
      try {
        taskStore.setReport(taskId, { attemptSeq, text, syncedAt: null });
      } catch {
        /* 草稿写不进去也不影响这次错误上报 */
      }
      return { ok: false, code: "peer-unreachable", message: err?.message ?? String(err), task: taskStore.get(taskId) };
    }
  }

  async function resendReports(peer, view) {
    let resent = 0;
    for (const task of taskStore.pendingSync(identity.instanceId)) {
      try {
        const { status, reply } = await ctxTransport.report({
          peer,
          body: {
            workGroupId: view.workGroupId,
            taskId: task.taskId,
            attemptSeq: task.reportedAtSeq ?? task.attemptSeq,
            text: task.report.text,
          },
        });
        if (status === 200 && reply?.ok === true) {
          taskStore.markReportSynced(task.taskId);
          resent += 1;
        }
      } catch (err) {
        log(`task resend failed: ${err?.message ?? String(err)}`);
        break;
      }
    }
    return resent;
  }

  /**
   * The report outbox's resource twin (PLAN §3.1 资源撤销): revocation notices the leader never
   * acknowledged ride the same pull that flushes reports. The leader dedupes (first revokedAt
   * wins), so a resend after a lost ack only marks the entry once.
   */
  async function resendRevocations(peer, view) {
    let resent = 0;
    for (const entry of resourceStore.pendingRevocations()) {
      try {
        const { status, reply } = await ctxTransport.resourceRevoke({
          peer,
          body: { workGroupId: view.workGroupId, runId: identity.runId, resourceId: entry.resourceId, revokedAt: entry.revokedAt },
        });
        if (status === 200 && reply?.ok === true) {
          resourceStore.markRevocationSynced(entry.resourceId);
          resent += 1;
        }
      } catch (err) {
        log(`revocation resend failed: ${err?.message ?? String(err)}`);
        break;
      }
    }
    return resent;
  }

  /** Member: pull my queue from the leader and flush reports it never acked. */
  async function syncTasks() {
    const view = workGroupStore.raw();
    if (!view) throw new WorkGroupError("no-workgroup", "this machine has no work group yet");
    if (view.role !== "member") return { ok: true, role: "leader", pulled: 0, resent: 0, revokes: 0 };
    const target = memberPeer();
    if (!target) {
      return { ok: false, role: "member", code: "not-paired", message: "no paired leader record on this machine", pulled: 0, resent: 0, revokes: 0 };
    }
    let pulled = 0;
    try {
      const { status, reply } = await ctxTransport.tasks({
        peer: target.peer,
        body: { workGroupId: view.workGroupId, runId: identity.runId },
      });
      if (status !== 200 || reply?.ok !== true) {
        return {
          ok: false,
          role: "member",
          code: "peer-refused",
          message: `leader answered ${reply?.error ?? `status ${status}`}`,
          pulled: 0,
          resent: 0,
          revokes: 0,
        };
      }
      pulled = taskStore.merge(reply.tasks ?? []).merged;
      workGroupStore.touchLeader();
    } catch (err) {
      return { ok: false, role: "member", code: "peer-unreachable", message: err?.message ?? String(err), pulled: 0, resent: 0, revokes: 0 };
    }
    const resent = await resendReports(target.peer, view);
    const revokes = await resendRevocations(target.peer, view);
    return { ok: true, role: "member", pulled, resent, revokes };
  }

  /** wg_tasks payload: a member's own queue, or (leader) the ledger view of what it handed out. */
  function localQueue({ limit = TASK_LIST_LIMIT } = {}) {
    const view = workGroupStore.raw();
    if (!view) return [];
    if (view.role === "member") return taskStore.queue(identity.instanceId, { limit });
    return taskStore
      .list()
      // A closed stage's work is history: it must not reappear as if it were still active.
      .filter((task) => task.status !== "done" && task.archived !== true)
      .slice(0, limit);
  }

  function taskSummary({ limit = TASK_LIST_LIMIT } = {}) {
    const all = taskStore.list();
    const byStatus = {};
    for (const task of all) byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
    return { total: all.length, byStatus, items: all.slice(0, limit) };
  }

  // --- M6: organisation ops (leave / disband / transfer) ---

  function deliveryOf({ ok, code, message, attempted }) {
    return { ok, code, message, attempted };
  }

  /**
   * M6 (member side, wg_leave). Tell the leader this machine is leaving for good, then forget the
   * group locally: <stateDir>/wg.left-<ts>.json keeps the copy, wg.json goes away. A leader that
   * cannot be reached is reported as delivered:false and never blocks the local exit — the whole
   * point of wg_leave is that this machine stops being a member whatever the network does.
   */
  async function leaveWorkGroup() {
    const view = workGroupStore.raw();
    if (!view) throw new WorkGroupError("no-workgroup", "this machine has no work group yet");
    if (view.role !== "member") {
      throw new WorkGroupError("not-member", "wg_leave is member-side: a leader ends the group with wg_disband");
    }
    let delivery = deliveryOf({ ok: false, code: null, message: null, attempted: false });
    const target = memberPeer();
    if (!target) {
      delivery = deliveryOf({
        ok: false,
        code: "not-paired",
        message: "no paired leader record on this machine; left locally only",
        attempted: false,
      });
    } else {
      try {
        const { status, reply } = await ctxTransport.leave({
          peer: target.peer,
          // reason:"left" is what tells the leader this is a permanent exit, not the shutdown beacon.
          body: { workGroupId: view.workGroupId, runId: identity.runId, reason: "left" },
          timeoutMs: 4000,
        });
        if (status === 200 && reply?.ok === true) {
          delivery = deliveryOf({ ok: true, code: null, message: null, attempted: true });
        } else {
          delivery = deliveryOf({
            ok: false,
            code: "peer-refused",
            message: `leader answered ${reply?.error ?? `status ${status}`}`,
            attempted: true,
          });
        }
      } catch (err) {
        delivery = deliveryOf({ ok: false, code: "peer-unreachable", message: err?.message ?? String(err), attempted: true });
      }
    }
    const archived = workGroupStore.archiveAndClear();
    agent.stop();
    log(`wg_leave workGroupId=${view.workGroupId} delivered=${delivery.ok} archived=${archived.archived}`);
    return {
      workGroupId: view.workGroupId,
      delivered: delivery.ok === true,
      delivery,
      archived: archived.archived === true,
    };
  }

  /**
   * M6 (leader side, wg_disband). Pack the three ledgers into one snapshot first, tell every member
   * that is still here (status !== "left"), then drop this machine's group state. A member that
   * cannot be reached is reported as delivered:false and never blocks the disband: the group is
   * over either way, and the snapshot is what makes that reversible.
   */
  async function disbandGroup({ reason = "disbanded" } = {}) {
    const state = leaderState("wg_disband");
    const snapshot = disbandStore.snapshot({
      workGroupId: state.workGroupId,
      projectName: state.projectName,
      workGroup: state,
      tasks: taskStore.list(),
      resources: resourceIndex.list(),
    });

    const notified = [];
    for (const member of Object.values(state.members)) {
      // A leader is never its own member, and a member that already left is not a recipient.
      if (member.peerId === identity.instanceId) continue;
      if (memberStatus(member, now()) === "left") continue;
      const entry = { peerId: member.peerId, delivered: false, code: null };
      notified.push(entry);
      const record = peerStore.get(member.peerId);
      if (!record) {
        entry.code = "not-paired";
        continue;
      }
      const peer = peerFor(record);
      if (!peer.endpoint) {
        entry.code = "peer-unreachable";
        continue;
      }
      try {
        const { status, reply } = await ctxTransport.disband({
          peer,
          body: { workGroupId: state.workGroupId, reason },
          timeoutMs: 4000,
        });
        if (status === 200 && reply?.ok === true) entry.delivered = true;
        else entry.code = reply?.error === "no-disband-store" ? "peer-refused" : "peer-refused";
      } catch (err) {
        entry.code = "peer-unreachable";
        entry.message = err?.message ?? String(err);
      }
    }

    const at = iso(now());
    disbandStore.record({ workGroupId: state.workGroupId, at });
    // 快照已经装下了这三份账本，所以这里只删不留；identity 与 peers 表不属组状态，不动。
    workGroupStore.clear();
    taskStore.clear();
    resourceIndex.clear();
    agent.stop();
    log(
      `wg_disband workGroupId=${state.workGroupId} tasks=${snapshot.tasks} resources=${snapshot.resources} notified=${notified.filter((entry) => entry.delivered).length}/${notified.length}`,
    );
    return { workGroupId: state.workGroupId, snapshot, notified };
  }

  /**
   * M6 (leader side, wg_transfer_leader). Hand the authoritative state to one active member: full
   * tasks, full resource catalog, and the resourceKey the tokens are signed with. Only after the
   * peer answers accepted:true does this machine step down — a refusal or an unreachable peer
   * leaves the group exactly as it was (this machine is still the leader, nothing was rewritten).
   */
  async function transferLeader({ peerId } = {}) {
    const state = leaderState("wg_transfer_leader");
    if (typeof peerId !== "string" || peerId === "") {
      throw new WorkGroupError("bad-peer", "wg_transfer_leader needs a string 'peerId'");
    }
    const member = memberRecord(state, peerId);
    if (member.left === true) {
      throw new WorkGroupError("member-left", `member ${peerId} already left this work group`);
    }
    if (memberStatus(member, now()) !== "active") {
      throw new WorkGroupError(
        "member-not-active",
        `member ${peerId} is not active right now; approve it and wait for a heartbeat`,
      );
    }
    const record = peerStore.get(peerId);
    if (!record) return { ok: false, code: "not-paired", message: `peer ${peerId} is not paired` };
    const peer = peerFor(record);
    if (!peer.endpoint) {
      return { ok: false, code: "peer-unreachable", message: "no reachable endpoint for that peer" };
    }
    if (typeof state.resourceKey !== "string" || state.resourceKey === "") {
      return { ok: false, code: "peer-refused", message: "this leader holds no resourceKey to hand over" };
    }

    const stamp = iso(now());
    const members = {};
    for (const entry of Object.values(state.members)) {
      members[entry.peerId] = {
        peerId: entry.peerId,
        name: entry.name,
        approved: entry.approved === true,
        lastSeenAt: entry.lastSeenAt,
        joinedAt: entry.joinedAt,
        runId: entry.runId ?? null,
        left: entry.left === true,
        leftAt: entry.leftAt ?? null,
        // M10：广播过的白名单跟着成员表走（接管侧 normalizeMember 会再清洗一遍），新 leader
        // 不用等下一拍心跳才知道能点什么；从未广播过的成员保持缺省。
        ...(Array.isArray(entry.wakeModels) ? { wakeModels: entry.wakeModels } : {}),
      };
    }
    // 「在成员表里把自己标 active」：旧 leader 从此刻起是普通成员，而它刚刚证明了自己在线。
    members[identity.instanceId] = {
      peerId: identity.instanceId,
      name: identity.displayName,
      approved: true,
      lastSeenAt: stamp,
      joinedAt: state.createdAt,
      runId: identity.runId,
      left: false,
      leftAt: null,
    };

    const body = {
      workGroupId: state.workGroupId,
      projectName: state.projectName,
      currentStage: state.currentStage ?? null,
      members,
      // 全量：新 leader 立刻拥有权威账本，而不是等成员下次心跳慢慢补。
      tasks: taskStore.list(),
      resources: resourceIndex.list(),
      // 少了它，旧的资源令牌在新 leader 那里验不过：这不是可选字段。
      resourceKey: state.resourceKey,
    };

    let status = 0;
    let reply = null;
    try {
      const sent = await ctxTransport.handover({ peer, body });
      status = sent.status;
      reply = sent.reply;
    } catch (err) {
      // 不可达 = 原状不动：这台机器还是 leader，wg.json 一行没改。
      return { ok: false, code: "peer-unreachable", message: err?.message ?? String(err) };
    }
    if (status !== 200 || reply?.ok !== true || reply.accepted !== true) {
      return {
        ok: false,
        code: "peer-refused",
        message: `peer answered ${reply?.error ?? `status ${status}`}`,
      };
    }

    const demoted = workGroupStore.demoteToMember({ leaderPeerId: peerId, leaderName: member.name });
    // 运期第四批 Z：整本账刚才已随移交交给新 leader（body.tasks），本机降为成员 —— 本地账本
    // 收敛成成员镜像，只留自己名下的行。成员侧 wg_tasks / 唤醒挑活 / 复命补发都按 assigneePeerId
    // 过滤，读不到别人的行；但 wg_status.tasks 的计数与条目读整本账（tasks.summary），陈旧的
    // 「分派给别人」的行会顶着自己名下的数，本机 tasks.json 也还顶着一本与新 leader 权威账
    // 双头的「权威账」。sync 用的 merge 只增改不删，收敛不了，只能在这里裁剪。
    taskStore.retainOwned(identity.instanceId);
    // 这里不停心跳：移交后旧 leader 降为成员，必须继续心跳，否则新 leader 六秒后就把它当
    // 离线。循环的起停归实例层管（启动 / 槽位生效时起），这里只改角色 —— tick 对非成员本就空转。
    log(
      `wg_transfer_leader newLeader=${peerId} tasks=${body.tasks.length} resources=${body.resources.length} key=handed over`,
    );
    return {
      ok: true,
      newLeader: { peerId, name: member.name },
      handedOver: { tasks: body.tasks.length, resources: body.resources.length },
      workGroup: workGroupStore.status(),
      role: demoted.role,
    };
  }

  const org = {
    leave: leaveWorkGroup,
    disband: disbandGroup,
    transfer: transferLeader,
  };

  const tasks = {
    store: taskStore,
    spawn: spawnTask,
    interrupt: interruptTask,
    correct: correctTask,
    report: reportTask,
    sync: syncTasks,
    queue: localQueue,
    summary: taskSummary,
  };

  // --- resource plane (M4, PLAN A1/A3) ---

  function resourceView(meta) {
    return {
      resourceId: meta.resourceId,
      filename: meta.filename,
      bytes: meta.bytes,
      sha256: meta.sha256,
      registeredAt: meta.registeredAt,
      expiresAt: meta.expiresAt,
      // 撤销过的条目如实带标记（wg_resources 同样透明）；未撤销条目不带该字段。
      ...(meta.revoked === true ? { revoked: true, revokedAt: meta.revokedAt } : {}),
    };
  }

  /**
   * Provider side. The bytes stay on this machine; the leader learns metadata only (PLAN A1:
   * leader 只传接口 + 参数). A machine with no group keeps the resource locally and says
   * announced:false rather than pretending the leader knows about it.
   */
  async function registerResource({ sourcePath } = {}) {
    const meta = resourceStore.register({ sourcePath });
    const shared = {
      resourceId: meta.resourceId,
      filename: meta.filename,
      bytes: meta.bytes,
      sha256: meta.sha256,
      expiresAt: meta.expiresAt,
    };
    const view = workGroupStore.raw();
    if (!view) {
      return {
        meta,
        announced: false,
        announce: { attempted: false, code: null, message: "this machine has no work group yet" },
      };
    }
    if (view.role === "leader") {
      // The leader owns the ledger, so its own resources need no wire round trip. Since M5 the
      // leader is also a valid provider: /v1/wg/resource-request answers with this server's own
      // endpoint (the M4 boundary ① fix), so a member can fetch a leader-owned file directly.
      resourceIndex.upsert({ ownerPeerId: identity.instanceId, ...shared });
      return {
        meta,
        announced: true,
        announce: {
          attempted: false,
          code: null,
          message: "recorded in this leader's own ledger; members fetch it from this machine's endpoint",
        },
      };
    }
    const target = memberPeer();
    if (!target) {
      return {
        meta,
        announced: false,
        announce: { attempted: false, code: "not-paired", message: "no paired leader record on this machine" },
      };
    }
    try {
      const { status, reply } = await ctxTransport.resourceAnnounce({
        peer: target.peer,
        body: { workGroupId: view.workGroupId, runId: identity.runId, resource: shared },
      });
      if (status === 200 && reply?.ok === true) {
        workGroupStore.touchLeader();
        return { meta, announced: true, announce: { attempted: true, code: null, message: null } };
      }
      return {
        meta,
        announced: false,
        announce: {
          attempted: true,
          code: "peer-refused",
          message: `leader answered ${reply?.error ?? `status ${status}`}`,
        },
      };
    } catch (err) {
      return {
        meta,
        announced: false,
        announce: { attempted: true, code: "peer-unreachable", message: err?.message ?? String(err) },
      };
    }
  }

  /**
   * Provider side revocation (PLAN §3.1 资源撤销): the owner takes a resource back. The bytes go
   * NOW, the row stays flagged until its normal expiry (audit trail + re-notice source), and the
   * leader learns it over the same wire the announce used. Only the owner can revoke: an id that
   * is not in this machine's own ledger never causes a local mutation — the leader's owner check
   * decides between not-owner and not-found, and a refused notice is never queued. The reply
   * mirrors registerResource's shape ({ ok, delivered, delivery }) so the tool face stays honest:
   * delivered:false means the notice is waiting in the outbox for the next pull.
   */
  async function revokeResource({ resourceId } = {}) {
    const view = workGroupStore.raw();
    if (!view) {
      // No group: this machine's own ledger is the whole truth. A local hit revokes locally (the
      // notice has nowhere to go, exactly like an unannounced registration), a miss is a miss.
      const outcome = resourceStore.revoke(resourceId);
      if (!outcome) {
        return { ok: false, code: "resource-not-found", message: "this machine has no resource with that id" };
      }
      return {
        ok: true,
        meta: outcome,
        delivered: false,
        delivery: { attempted: false, code: null, message: "this machine has no work group yet" },
      };
    }
    if (view.role === "leader") {
      const outcome = resourceStore.revoke(resourceId);
      if (outcome) {
        const marked = resourceIndex.markRevoked({ resourceId, revokedAt: outcome.revokedAt });
        return {
          ok: true,
          meta: outcome,
          delivered: true,
          delivery: {
            attempted: false,
            code: null,
            message: marked?.duplicate === true ? "the catalog already carried this revocation" : "recorded in this leader's own catalog",
          },
          ...(marked?.duplicate === true ? { duplicate: true } : {}),
        };
      }
      // Leader-side honesty (PLAN 边界): it never force-revokes bytes it does not hold. The
      // catalog decides between "someone else's" and "nobody's" without touching anything.
      const entry = resourceIndex.get(resourceId);
      if (entry) {
        return {
          ok: false,
          code: "not-owner",
          message: "that resource is owned by another member; only the owner can revoke it",
        };
      }
      return { ok: false, code: "resource-not-found", message: "the catalog does not have that resource" };
    }
    const target = memberPeer();
    if (!target) {
      return { ok: false, code: "not-paired", message: "no paired leader record on this machine" };
    }
    const outcome = resourceStore.revoke(resourceId);
    if (outcome) {
      // Mine: bytes already gone, row flagged with revokeSyncedAt:null. An unreachable or
      // refusing leader leaves the notice in the outbox; the next pull re-sends it.
      try {
        const { status, reply } = await ctxTransport.resourceRevoke({
          peer: target.peer,
          body: { workGroupId: view.workGroupId, runId: identity.runId, resourceId, revokedAt: outcome.revokedAt },
        });
        if (status === 200 && reply?.ok === true) {
          resourceStore.markRevocationSynced(resourceId);
          workGroupStore.touchLeader();
          return {
            ok: true,
            meta: outcome,
            delivered: true,
            delivery: { attempted: true, code: null, message: null },
            ...(reply.duplicate === true ? { duplicate: true } : {}),
          };
        }
        return {
          ok: true,
          meta: outcome,
          delivered: false,
          delivery: { attempted: true, code: "peer-refused", message: `leader answered ${reply?.error ?? `status ${status}`}` },
        };
      } catch (err) {
        return {
          ok: true,
          meta: outcome,
          delivered: false,
          delivery: { attempted: true, code: "peer-unreachable", message: err?.message ?? String(err) },
        };
      }
    }
    // Not mine: nothing to revoke locally, so ask the leader anyway — its catalog can name the
    // truth (not-owner vs not-found). Nothing is mutated and nothing is queued on this path.
    try {
      const { status, reply } = await ctxTransport.resourceRevoke({
        peer: target.peer,
        body: { workGroupId: view.workGroupId, runId: identity.runId, resourceId, revokedAt: iso(now()) },
      });
      if (status === 200 && reply?.ok === true) {
        // Stale-catalog edge: the leader still lists this machine as the owner but the local
        // ledger already lost the row. The revocation stands remotely; report it as such.
        return {
          ok: true,
          meta: null,
          delivered: true,
          delivery: { attempted: true, code: null, message: "the leader's catalog carried this machine as the owner; the revocation stands remotely" },
        };
      }
      if (status === 200 && reply?.error === "not-owner") {
        return {
          ok: false,
          code: "not-owner",
          message: "that resource is owned by another member; only the owner can revoke it",
        };
      }
      if (status === 200 && reply?.error === "unknown-resource") {
        return { ok: false, code: "resource-not-found", message: "the leader's catalog does not have that resource" };
      }
      return {
        ok: false,
        code: "peer-refused",
        message: `leader answered ${reply?.error ?? `status ${status}`}`,
      };
    } catch (err) {
      return {
        ok: false,
        code: "peer-unreachable",
        message: `the leader could not be asked whether that resource is this machine's own (${err?.message ?? String(err)})`,
      };
    }
  }

  /** Provider refusal → the frozen tool vocabulary. */
  function fetchRefusal(status, error) {
    if (status === 409 || error === "token-reused") {
      return { code: "token-reused", message: "that token was already spent; ask the leader for another one" };
    }
    if (status === 401) {
      if (error === "token-expired") {
        return { code: "token-expired", message: "the leader's token expired (5 minute TTL); request it again" };
      }
      return { code: "bad-token", message: `the provider rejected the token (${error ?? "bad-token"})` };
    }
    if (status === 404) return { code: "resource-not-found", message: "that resource is gone on the provider" };
    return { code: "peer-refused", message: `provider answered status ${status}` };
  }

  /**
   * Requester side: ask the leader, then fetch the bytes from the owner myself (the leader never
   * sees them), verify against the registered sha256, and only then keep the file.
   */
  async function requestResource({ resourceId } = {}) {
    const view = workGroupStore.raw();
    if (!view) throw new WorkGroupError("no-workgroup", "this machine has no work group yet");
    if (view.role !== "member") {
      throw new WorkGroupError("not-member", "wg_request_resource is member-side: ask the leader, then fetch");
    }
    const leader = memberPeer();
    if (!leader) throw new WorkGroupError("no-leader", "this machine has no paired leader to ask");

    let issued;
    try {
      const { status, reply } = await ctxTransport.resourceRequest({
        peer: leader.peer,
        body: { workGroupId: view.workGroupId, runId: identity.runId, resourceId },
      });
      if (status !== 200 || reply?.ok !== true) {
        if (reply?.error === "unknown-resource") {
          return { ok: false, code: "resource-not-found", message: "the leader's catalog does not have that resource" };
        }
        if (reply?.error === "resource-revoked") {
          // 原样透传（沿用既有错误码透传路径）：「曾经有，被撤了」是诚实的信息，区别于 not-found。
          return { ok: false, code: "resource-revoked", message: "that resource was revoked by its owner" };
        }
        if (reply?.error === "owner-unreachable") {
          return {
            ok: false,
            code: "peer-unreachable",
            message:
              "the owner has no reachable endpoint (the peer is unpaired or has no known address)",
          };
        }
        return { ok: false, code: "peer-refused", message: `leader answered ${reply?.error ?? `status ${status}`}` };
      }
      issued = reply;
    } catch (err) {
      return { ok: false, code: "peer-unreachable", message: err?.message ?? String(err) };
    }
    workGroupStore.touchLeader();

    let fetched;
    try {
      fetched = await ctxTransport.fetchResourceBytes({
        endpoint: issued.endpoint,
        resourceId,
        token: issued.token,
      });
    } catch (err) {
      return { ok: false, code: "peer-unreachable", message: err?.message ?? String(err) };
    }
    if (fetched.status !== 200) {
      const refusal = fetchRefusal(fetched.status, fetched.error);
      return { ok: false, code: refusal.code, message: refusal.message };
    }

    // The leader's ledger is authoritative: bytes that do not hash to the registered value are
    // not the content that was authorized, whatever the provider claims in x-res-sha256.
    const digest = createHash("sha256").update(fetched.body).digest("hex");
    const headerDigest =
      typeof fetched.headers?.["x-res-sha256"] === "string" ? fetched.headers["x-res-sha256"] : null;
    const wrongBytes = Number.isInteger(issued.bytes) && issued.bytes !== fetched.body.length;
    if (fetched.truncated === true || wrongBytes || digest !== issued.sha256 || (headerDigest !== null && headerDigest !== digest)) {
      return { ok: false, code: "resource-corrupt", message: "the bytes did not match the registered sha256" };
    }

    ensureDir0700(downloadsDir);
    const destination = path.join(downloadsDir, resourceId);
    const staging = `${destination}.part-${process.pid}`;
    try {
      fs.writeFileSync(staging, fetched.body, { mode: 0o600 });
      try {
        fs.chmodSync(staging, 0o600);
      } catch {
        /* Windows keeps no POSIX bits: best effort */
      }
      fs.renameSync(staging, destination);
    } catch (err) {
      try {
        fs.unlinkSync(staging);
      } catch {
        /* nothing to clean up */
      }
      throw err;
    }
    return { ok: true, resourceId, bytes: fetched.body.length, sha256: digest, verified: true };
  }

  function listResources() {
    return resourceStore.list().map(resourceView);
  }

  /** Leader-only: what exists in this group, metadata only (no path, no token). */
  function catalogResources() {
    const view = workGroupStore.raw();
    if (!view) throw new WorkGroupError("no-workgroup", "this machine has no work group yet");
    if (view.role !== "leader") throw new WorkGroupError("not-leader", "wg_catalog is leader-only");
    return resourceIndex.list();
  }

  const resources = {
    store: resourceStore,
    index: resourceIndex,
    tokenUses,
    register: registerResource,
    request: requestResource,
    revoke: revokeResource,
    list: listResources,
    catalog: catalogResources,
  };

  // --- M5: the human-facing plane (PLAN §4 wg_summary + 阶段收尾) ---

  /**
   * Leader-only progress summary. Deterministic by construction: it reads wg.json / tasks.json /
   * resources-index.json and the heartbeats already folded into wg.json, calls no model, and
   * reads no clock of its own — the same state prints the same text (test ① of M5 pins it).
   */
  function leaderSummary() {
    const view = workGroupStore.status();
    if (!view) throw new WorkGroupError("no-workgroup", "this machine has no work group yet");
    if (view.role !== "leader") throw new WorkGroupError("not-leader", "wg_summary is leader-only");
    // One walk, two faces: summaryText and stats come out of the same buildSummary call.
    return buildSummary({
      view,
      raw: workGroupStore.raw(),
      tasks: taskStore.list(),
      resources: resourceIndex.list(),
    });
  }

  /**
   * Leader-only stage close: snapshot the stage, fold finished work into history
   * (archived:true — the ledger keeps it, the active counts drop it), remember the next stage,
   * and announce the close to every online member. A member that cannot be reached is reported
   * in delivery[] and never blocks the close (PLAN §3.2: 送不到 ≠ 失败).
   */
  async function closeStage({ stageName, nextStage = null } = {}) {
    const state = leaderState("wg_stage_close");
    const cleanName = assertStageName(stageName, "wg_stage_close 'stageName'");
    const cleanNext = nextStage === null || nextStage === undefined
      ? null
      : assertStageName(nextStage, "wg_stage_close 'nextStage'");

    const archivedTaskIds = taskStore.archiveSettled();
    const remainingTasks = taskStore.list().filter((task) => task.archived !== true).length;
    const index = stageStore.nextIndex();
    const stage = { index, name: cleanName, archivedTasks: archivedTaskIds.length, remainingTasks };
    // Same string to the members and to the leader: built once, before the broadcast.
    const draftSummary = buildStageSummary({
      index,
      name: cleanName,
      nextStage: cleanNext,
      archivedTasks: archivedTaskIds.length,
      remainingTasks,
    });
    // M5.1: remember the close on the leader. wg.json holds the clamped copy (4 KB cap), so the
    // string the leader returns is the string a late member later receives — never a longer one.
    const remembered = workGroupStore.setLastClosedStage({
      index,
      name: cleanName,
      closedAt: iso(now()),
      summaryText: draftSummary,
    });
    const summaryText = remembered.summaryText ?? draftSummary;

    const delivery = [];
    for (const member of Object.values(state.members)) {
      const entry = { peerId: member.peerId, name: member.name, online: false, delivered: false, code: null };
      delivery.push(entry);
      if (member.left === true) {
        // M6: a member that left is not a delivery candidate at all (not offline, not pending).
        entry.code = "left";
        continue;
      }
      if (memberStatus(member, now()) !== "active") {
        // Offline is expected (D3): the member learns the stage on its next pull, not now.
        entry.code = "offline";
        continue;
      }
      entry.online = true;
      const record = peerStore.get(member.peerId);
      if (!record) {
        entry.code = "not-paired";
        continue;
      }
      const peer = peerFor(record);
      if (!peer.endpoint) {
        entry.code = "peer-unreachable";
        continue;
      }
      try {
        const { status, reply } = await ctxTransport.pushStage({
          peer,
          body: { workGroupId: state.workGroupId, stage: { index, name: cleanName }, summaryText },
          timeoutMs: 4000,
        });
        if (status === 200 && reply?.ok === true) {
          entry.delivered = true;
        } else {
          entry.code = "peer-refused";
        }
      } catch (err) {
        entry.code = "peer-unreachable";
        entry.message = err?.message ?? String(err);
      }
    }

    // nextStage names the stage that opens now; without one the group has no open stage ("-").
    const currentStage =
      cleanNext === null ? null : { index: index + 1, name: cleanNext, setAt: iso(now()) };
    workGroupStore.setCurrentStage(currentStage);
    stageStore.snapshot({
      name: cleanName,
      index,
      data: {
        closedAt: iso(now()),
        workGroupId: state.workGroupId,
        projectName: state.projectName,
        nextStage: cleanNext,
        archivedTasks: archivedTaskIds.length,
        archivedTaskIds,
        remainingTasks,
        summaryText,
      },
    });

    log(
      `wg_stage_close stage=${index} archived=${archivedTaskIds.length} remaining=${remainingTasks} delivered=${delivery.filter((entry) => entry.delivered).length}/${delivery.length}`,
    );
    return { stage, nextStage: cleanNext, currentStage, archivedTaskIds, summaryText, delivery };
  }

  /**
   * M5.1 (member side): land a stage the leader replayed. Idempotent by index — stages.jsonl grows
   * by at most one line per stage however many heartbeats repeat it — and wg_status.lastStage
   * follows automatically because it reads that same trail.
   */
  function applyReplayedStage(stage) {
    if (!isObject(stage) || !Number.isInteger(stage.index) || stage.index <= 0) {
      return { appended: false, index: null, reason: "bad-stage" };
    }
    if (typeof stage.name !== "string" || stage.name === "") {
      return { appended: false, index: stage.index, reason: "bad-stage" };
    }
    try {
      return stageStore.replay({
        index: stage.index,
        name: stage.name,
        closedAt: typeof stage.closedAt === "string" ? stage.closedAt : null,
        summaryText: typeof stage.summaryText === "string" ? stage.summaryText : null,
      });
    } catch (err) {
      // A stage we cannot store must not stop the heartbeat: the next beat replays it again.
      log(`stage replay failed: ${err?.message ?? String(err)}`);
      return { appended: false, index: stage.index, reason: "store-failed" };
    }
  }

  const agent = createHeartbeatAgent({
    intervalMs,
    setIntervalImpl,
    clearIntervalImpl,
    log,
    send: async () => {
      const target = memberPeer();
      if (!target) return { skipped: "not-a-member" };
      const { status, reply } = await ctxTransport.heartbeat({
        peer: target.peer,
        body: {
          workGroupId: target.view.workGroupId,
          runId: identity.runId,
          // M5.1: the highest stage this machine already holds, so the leader only replays what
          // is missing (0 when it holds none, which is also what an old client implies).
          sinceStage: stageStore.maxIndex(),
          // M10 闸 ①（PLAN §6.4）：唤醒开启时随心跳广播本机白名单（provider/model 字符串数组，
          // leader 据此做 wg_spawn 预检）；唤醒关闭时整个字段缺席 —— 旧客户端口径，leader 视为
          // "未知，跳过预检"。
          ...(wakeRunner.isEnabled()
            ? { wakeModels: wakeRunner.allowedModels().map(modelKey).filter((key) => key !== null) }
            : {}),
        },
      });
      // 心跳也是「上线即续上」的入口：leader 把 pending 补发，随回包一起落到本地镜像。
      if (status === 200 && reply?.ok === true) {
        workGroupStore.touchLeader();
        if (Array.isArray(reply.tasks) && reply.tasks.length > 0) taskStore.merge(reply.tasks);
        // 心跳是热加载的触发点：wake.json 后来才出现时，下一次心跳就会把唤醒接上（不必重启客户端）。
        void wakeTick();
        // M5.2 补收：回包的 stages 数组带着离线期间错过的每一个关闭阶段（旧 leader 只有单值
        // stage 字段 → 原样回退）。逐条幂等落 stages.jsonl（同一 index 永远只写一行）。
        const announced =
          Array.isArray(reply.stages) && reply.stages.length > 0
            ? reply.stages
            : isObject(reply.stage)
              ? [reply.stage]
              : [];
        const replays = [];
        for (const stage of announced) replays.push(applyReplayedStage(stage));
        if (replays.length > 0) {
          // replay 保留 M5.1 的单值口径（最后一条的落盘结果），replays 给多条补收的完整账。
          return { ...reply, replay: replays[replays.length - 1], replays };
        }
      }
      return reply ?? { skipped: `status-${status}` };
    },
  });

  // --- M8: member-side wake (PLAN A2 修订 / §6.2) -------------------------------------------
  //
  // 这条通道只在"成员客户端自带无头 CLI"时才有意义：任务已投递但还没复命 → 起子进程跑一条
  // prompt → 把它的 response 当复命发回去。串行、每任务一次、被打断就杀进程。
  const wakeConfigFile = typeof wakeFile === "string" && wakeFile !== "" ? wakeFile : path.join(stateDir, WAKE_CONFIG_FILE_NAME);
  // 运期第三期 v2（PLAN §6.1「dsh 续聊态持久化」）：dsh 会话台账缝 —— 每个运行时都带（leader
  // 侧实例同构；构造零 IO，只有 dsh 通道真的唤醒了才会碰盘）。台账是续聊的增益不是命脉：
  // 任何读写失败只 log 一行，主流程照常。
  const dshSessionLedger = createDshSessionLedger({ stateDir, now, log });
  const wakeRunner = createWakeRunner({
    // stateDir 只用于给子进程换一套一次性身份（防双开），不会出现在任何工具输出里。
    spec: wake ? { ...wake, stateDir } : null,
    stateDir,
    configFile: wakeConfigFile,
    ...(typeof wakeReloadMs === "number" ? { configReloadMs: wakeReloadMs } : {}),
    dshSessionLedger,
    log,
    now,
    ...(wakeSpawn ? { spawnImpl: wakeSpawn } : {}),
  });

  const WAKE_REASON_MAX_CHARS = 200;
  /** 失败原因里不许带文件系统路径（协议铁律）：绝对路径形状一律换成 «path» 再截短。 */
  function scrubReason(text) {
    return String(text ?? "")
      .replace(/\b[A-Za-z]:\\[^\s"'»]*/gu, "«path»")
      .replace(/\b[A-Za-z]:\/(?!\/)[^\s"'»]*/gu, "«path»")
      .replace(/\/(?:Users|home|tmp|var|etc|private)[^\s"'»]*/gu, "«path»")
      .slice(0, WAKE_REASON_MAX_CHARS);
  }

  // --- M13 A3: 唤醒租约（PLAN §6.7 设计 8）-----------------------------------------------
  //
  // 每个槽位目录（= 同一个成员）同一时刻只有一个进程当唤醒者。挂点在 wakeTick 挑出活之后、
  // 真正开跑之前 —— 空闲拍零 IO。租约是增益不是命脉：它的任何 IO 失败都吞掉并放行，绝不能
  // 反过来挡住唤醒。fs 错误的 message 里带路径，所以日志只记 err.code（协议铁律：路径不上屏）。
  const leaseFile = path.join(stateDir, WAKE_LEASE_FILE_NAME);
  let lastLeaseLog = null; // 同一条消息只记第一行：租约判定最多每拍一次，不许刷屏。

  function leaseLogOnce(message) {
    if (lastLeaseLog === message) return;
    lastLeaseLog = message;
    log(message);
  }

  /**
   * 拿住（或接管）本槽位的唤醒租约；返回 false = 这一拍让给别人。判定顺序：读不到 / 真正读
   * 错误放行 / 损坏（不是合法 JSON）与形状不对 = 无租约；自己的租约永不让路（到期续期，
   * 续期前后都要认主）；别人的活租约让路；持有者进程死了或时间戳过了 stale 线就接管 ——
   * 写入自己的并**回读确认**（两个进程同时抢时，后写的覆盖先写的，回读能分出胜负）。
   */
  function holdWakeLease() {
    let lease = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(leaseFile, "utf8"));
      if (isObject(parsed) && Number.isFinite(parsed.pid) && Number.isFinite(parsed.at)) {
        lease = { pid: parsed.pid, at: parsed.at };
      }
    } catch (err) {
      if (err?.code !== undefined && err.code !== "ENOENT") {
        // EACCES / EISDIR 这类带 code 的真读错误：租约是增益，照旧放行。
        leaseLogOnce(`wake lease unreadable (${err?.code ?? "error"}); waking anyway`);
        return true;
      }
      // ENOENT = 没有租约；无 code 的解析错 = 文件在但不是合法 JSON —— 都按无租约往下走
      // 接管：损坏的租约不能等于「所有进程都放行」（那等于没有租约，会重复唤醒）。
    }

    const stamp = now();
    if (lease !== null && lease.pid === leasePid) {
      // 自己的租约：到期续期。续期要「认主」：首读与重写之间，持有者可能已因时间戳过期被
      // 别的进程接管；无条件重写会把接管者的租约盖掉，两个进程就各唤醒同一条任务一次。
      if (stamp - lease.at >= leaseRenewMs) {
        try {
          const current = JSON.parse(fs.readFileSync(leaseFile, "utf8"));
          if (!(isObject(current) && Number.isFinite(current.pid) && current.pid === leasePid)) {
            // 已被接管：这一拍让路（同一拍再读到的还是接管者的）。
            leaseLogOnce("another process holds the wake lease");
            return false;
          }
        } catch {
          // 认主这一次读不了（刚被释放 / 瞬时抖动）：当作还是自己的，交给重写后的回读定夺。
        }
        try {
          writeJson0600(leaseFile, { pid: leasePid, at: now() });
          const confirm = JSON.parse(fs.readFileSync(leaseFile, "utf8"));
          if (!(isObject(confirm) && Number.isFinite(confirm.pid) && confirm.pid === leasePid)) {
            // 重写又被抢了先：盘上是别人的 → 这一拍让路。
            leaseLogOnce("another process holds the wake lease");
            return false;
          }
        } catch (err) {
          // 续期写 / 回读失败（半截盘、权限……）：租约是增益，IO 失败不能挡唤醒。
          leaseLogOnce(`wake lease renew failed (${err?.code ?? "error"})`);
        }
      }
      return true;
    }
    if (lease !== null && leaseAlive(lease.pid) && stamp - lease.at <= leaseStaleMs) {
      // 别人的活租约：这一拍不唤醒。这是稳定状态，只记第一次，不要每拍刷。
      leaseLogOnce("another process holds the wake lease");
      return false;
    }
    // 无租约 / 租约失效（持有者死了或时间戳过期）：接管。
    if (lease !== null) leaseLogOnce("took over a stale wake lease");
    try {
      writeJson0600(leaseFile, { pid: leasePid, at: now() });
      const confirm = JSON.parse(fs.readFileSync(leaseFile, "utf8"));
      const won = isObject(confirm) && Number.isFinite(confirm.pid) && confirm.pid === leasePid;
      if (!won) leaseLogOnce("another process holds the wake lease");
      return won;
    } catch (err) {
      // 写失败（半截盘、权限……）：租约不挡唤醒，照常干活。
      leaseLogOnce(`wake lease write failed (${err?.code ?? "error"}); waking anyway`);
      return true;
    }
  }

  /** close() 路径：是自己的租约就删掉文件（尽力而为）；别人的不动。 */
  function releaseWakeLease() {
    try {
      const parsed = JSON.parse(fs.readFileSync(leaseFile, "utf8"));
      if (isObject(parsed) && Number.isFinite(parsed.pid) && parsed.pid === leasePid) {
        fs.unlinkSync(leaseFile);
      }
    } catch {
      /* 没有租约 / 读不了 / 删不了都不影响关停 */
    }
  }

  // 回合计账（本进程内存，按 attemptSeq 一回合一份）：
  // runner 内部的 attempted/failures 是"这条任务一生只跑一次"的记账，跨不了回合也清不掉
  //（wake-runner 不暴露重置口）—— wg_correct 推进 attemptSeq = 新回合，必须允许重做，
  // 所以回合级别的记账由调用方这层做。口径沿用 M10.1：回合真正开跑才算开跑；
  // 起跑前失败（token 没烧）在同一回合内重试，最多 WAKE_ATTEMPT_LIMIT 次。
  const wakeTriedSeq = new Map(); // taskId → 最近一次挑中的 attemptSeq（收手判断用）
  const wakeOpenedSeq = new Map(); // taskId → 已真正开跑过的 attemptSeq（一回合只跑一次）
  const wakePreStart = new Map(); // taskId → { seq, count }（起跑前失败计数）

  /** correction 不改 instruction、只追加 corrections：唤醒子进程的指令要带上追加的部分，重做才真的是按纠正做。 */
  function effectiveWakeInstruction(task) {
    const base =
      typeof task.instruction === "string" && task.instruction.trim() !== ""
        ? task.instruction
        : String(task.title ?? "");
    const lines = Array.isArray(task.corrections)
      ? task.corrections.map((entry) => (entry && typeof entry.text === "string" ? entry.text : "")).filter((text) => text !== "")
      : [];
    const text = lines.length === 0 ? base : `${base}\n${lines.join("\n")}`;
    // M13 A3（PLAN §6.7 设计 9）：实例同时属于多个工作组时，指令末尾（前空一行）追加组提示 ——
    // 各通道的指令都从这里拼出（dsh 通道的契约文本包在它外面），这一行就覆盖了全部通道。
    // 只有一个组时逐字不变（既有用例钉了指令形状）；组 id 以任务自带为准，缺了回退本槽位的组。
    // M14（PLAN §6.9 设计 10）：同一组在本实例占两个槽位（两个身份）时，workGroupId 不再唯一
    // 指向一个队列 —— 提示改成让被唤醒的 agent 用**槽位键**当 group（sharedSlotKey() 的返回
    // 值），否则它可能去拉另一个身份的队列。本组单槽时逐字保持原句；sharedSlotKey 缺省 null
    // （登记表侧未接线）时行为与 M13 现状一致。
    if (typeof multiGroup === "function" && multiGroup() === true) {
      const twinKey = typeof sharedSlotKey === "function" ? sharedSlotKey() : null;
      if (typeof twinKey === "string" && twinKey !== "") {
        return `${text}\n\n【多组提示】本实例同时属于多个工作组，且本组在本机有多个身份。调用 wg_tasks 领取任务、调用 wg_report 复命时，必须带上 group 参数，值为本任务所在槽位的槽位键：${twinKey}。`;
      }
      const groupId =
        typeof task?.workGroupId === "string" && task.workGroupId !== ""
          ? task.workGroupId
          : (workGroupStore.raw()?.workGroupId ?? "");
      return `${text}\n\n【多组提示】本实例同时属于多个工作组。调用 wg_tasks 领取任务、调用 wg_report 复命时，必须带上 group 参数，值为本任务所在组的 workGroupId：${groupId}。`;
    }
    return text;
  }

  /** 当前 attempt 已复命（草稿也算——重发路径负责送达）：复命判断跟着 attemptSeq 走，而不是跟着 report 走。 */
  function reportSettledForAttempt(task) {
    return task.report !== null && task.reportedAtSeq === task.attemptSeq;
  }

  /**
   * 「欠复命」判定（单一事实源）：本机名下、当前 attempt 还欠一次复命的任务行 —— 状态还在
   * 开放集合里且不是 interrupted、复命没跟上当前 attemptSeq（含 correction 推进后的新回合）。
   * 只读访问器：不唤醒、不写盘、不碰任何回合记账 —— wakeTick 在这之上再叠「这一回合开跑过
   * 没有 / 起跑前失败次数」的进程内判断。挂在 runtime 上（runtime.owingTasks()）是给路由层
   * 复用同一个判定（多成员槽位回落），不是给 tick 之外的人改状态。
   */
  function owingTasks() {
    return taskStore.queue(identity.instanceId).filter((task) => {
      if (task.status === "interrupted") return false;
      return !reportSettledForAttempt(task);
    });
  }

  /**
   * 一次唤醒尝试。串行锁是 runner 的 in-flight 表（spawn 同步完成，所以下一拍一定看得见），
   * **不能**在等子进程的地方持锁 —— 那样"打断即杀进程"就永远轮不到执行。
   *
   * 返回 null：没活干 / 已有会话在跑；否则返回那一次唤醒的结果（可 await，也可不管）。
   */
  function wakeTick() {
    if (!wakeRunner.isEnabled()) return null;
    const view = workGroupStore.raw();
    if (!view || view.role !== "member") return null;

    // 1) 先收手：在跑的会话若已被复命或被打断，立刻杀子进程，不等它自己结束；
    //    在跑的会话若属于已被 correction 推进越过的旧回合，也一并收手 —— 新回合重跑。
    for (const taskId of wakeRunner.running()) {
      const task = taskStore.get(taskId);
      const tried = wakeTriedSeq.get(taskId);
      const staleRound = tried !== undefined && task !== null && tried !== task.attemptSeq;
      if (!task || task.status === "interrupted" || reportSettledForAttempt(task) || staleRound) {
        wakeRunner.cancel(taskId);
      }
    }
    if (wakeRunner.running().length > 0) return null;

    // 2) 再挑一个当前回合还欠复命的活：账本口径（状态 / attemptSeq / 是否已复命）由
    //    owingTasks() 统一给；这里再叠回合记账 —— 这一回合没开跑过（correction 换回合后
    //    允许重做）、起跑前失败没到上限。
    const next = owingTasks().find((task) => {
      if (wakeOpenedSeq.get(task.taskId) === task.attemptSeq) return false;
      const preStart = wakePreStart.get(task.taskId);
      if (preStart && preStart.seq === task.attemptSeq && preStart.count >= WAKE_ATTEMPT_LIMIT) return false;
      return true;
    });
    if (!next) return null;
    // 2.5) 唤醒租约（M13 A3）：真有活要干才碰租约文件 —— 空闲拍零 IO。被别人的活租约挡住
    //      时直接收手，与「没有活干」同形（return null）；跑不跑由拿到租约的那个进程说了算。
    if (!holdWakeLease()) return null;
    wakeTriedSeq.set(next.taskId, next.attemptSeq);

    // 3) 模型白名单（M10）：任务指定的模型不在本机白名单里就**不唤醒**，但必须说出去 ——
    //    悄悄不动会让 leader 以为对方在干活。
    const picked = wakeRunner.selectionFor(next);
    if (picked.ok !== true) {
      const allowed = picked.allowed.length > 0 ? picked.allowed.join(", ") : "(本机未配置任何可选模型)";
      log(`wake refused task ${next.taskId}: model-not-allowed (${picked.requested})`);
      void reportTask({
        taskId: next.taskId,
        text: `model-not-allowed：本机不接受 ${picked.requested}。可选模型：${allowed}。任务未执行。`,
      }).catch(() => {});
      return picked;
    }

    // 4) 起子进程；指令带 corrections（correction 只追加不改原文）；它跑完才复命
    //    （送不到由 reportTask 落本地草稿，下一次 wg_tasks 重发）。
    return wakeRunner
      .run({ ...next, instruction: effectiveWakeInstruction(next) })
      .then(async (outcome) => {
        if (outcome.retryable === true) {
          // M10.1：起跑前失败（token 没烧）在同一回合内重试，最多 WAKE_ATTEMPT_LIMIT 次。
          // 计数归计数，记账后照常走下面的共同路径 —— retryable 且 final:true 的那次要复命。
          const prior = wakePreStart.get(next.taskId);
          const count = prior && prior.seq === next.attemptSeq ? prior.count + 1 : 1;
          wakePreStart.set(next.taskId, { seq: next.attemptSeq, count });
        } else if (outcome.accepted !== false) {
          // 回合真正开跑过了（workspace-untrusted 这类"指令没被受理"不算，同回合还允许重试）
          wakeOpenedSeq.set(next.taskId, next.attemptSeq);
        }
        if (!outcome.ok) {
          log(`wake did not finish task ${next.taskId}: ${outcome.code}${outcome.final === false ? " (retrying)" : ""}`);
          // M10.1：终局失败也必须复命 —— 沉默的失败会让 leader 看着任务永远停在 assigned，
          // 然后只能靠打断收场（2026-12-10 11:35–11:41 两次实测都是这么挂的）。
          // 打断（wake-cancelled）不用说；当前 attempt 已经复命/已被打断的不说。
          if (outcome.final !== false && outcome.code !== "wake-cancelled") {
            const fresh = taskStore.get(next.taskId);
            if (fresh && !reportSettledForAttempt(fresh) && fresh.status !== "interrupted") {
              const text = `wake-failed：${outcome.code}${outcome.message ? `：${scrubReason(outcome.message)}` : ""}。任务未完成。`;
              const reported = await reportTask({ taskId: next.taskId, text }).catch((err) => {
                log(`wake failure report failed: ${err?.message ?? String(err)}`);
                return null;
              });
              return { ...outcome, report: reported };
            }
          }
          return outcome;
        }
        const reported = await reportTask({ taskId: next.taskId, text: outcome.text }).catch((err) => {
          log(`wake report failed: ${err?.message ?? String(err)}`);
          return null;
        });
        return { ...outcome, report: reported };
      });
  }

  const wakeTimer =
    wakeRunner.isEnabled() && Number.isFinite(wakeIntervalMs) && wakeIntervalMs > 0
      ? (setIntervalImpl ?? setInterval)(() => {
          void wakeTick();
        }, wakeIntervalMs)
      : null;
  if (typeof wakeTimer?.unref === "function") wakeTimer.unref();

  /** Timer plus any running child: called from instance.close(), never throws. */
  function stopWake() {
    try {
      if (wakeTimer !== null) (clearIntervalImpl ?? clearInterval)(wakeTimer);
    } catch {
      /* a lost timer must not block shutdown */
    }
    // M13 A3：自己的租约随停释放；别人的不动（它还在用）。
    releaseWakeLease();
    wakeRunner.close();
  }

  const wakingView = {
    stats: () => wakeRunner.stats(),
    tick: wakeTick,
    stop: stopWake,
  };

  // --- M7: read-only views for the local panel (lib/panel.mjs) ------------------------------
  //
  // wg_status's own builder (buildStatusPayload in mcp/protocol.mjs) carries members / tasks /
  // wake but not the stage trail or the resource rows; the panel's UI wants those too. Both
  // views are pure reads of the same stores the tools use, metadata only — no path, no token,
  // and no cropping beyond what the tool face already applies per role.

  /**
   * Stage history (index / name / closedAt), oldest first. A member reads its stages.jsonl
   * trail (append + replay rows); a leader (or a machine between groups) reads its snapshot
   * files under <stateDir>/stages/. File paths stay inside this module — only the three
   * fields travel.
   */
  function stageTrail() {
    const view = workGroupStore.raw();
    if (view?.role === "member") {
      return stageStore.records().map((record) => ({
        index: record.index,
        name: record.name,
        closedAt:
          typeof record.closedAt === "string" && record.closedAt !== ""
            ? record.closedAt
            : typeof record.at === "string"
              ? record.at
              : null,
      }));
    }
    return stageStore.snapshotFiles().map((entry) => {
      try {
        const parsed = JSON.parse(fs.readFileSync(entry.file, "utf8"));
        return {
          index: entry.index,
          name: typeof parsed?.name === "string" ? parsed.name : null,
          closedAt: typeof parsed?.closedAt === "string" ? parsed.closedAt : null,
        };
      } catch {
        return { index: entry.index, name: null, closedAt: null };
      }
    });
  }

  /**
   * Resource rows, same split as the tool face: a leader sees the group catalog (wg_catalog's
   * source), everyone else sees its own registrations (wg_resources' source). Metadata only.
   */
  function resourceLedger() {
    const view = workGroupStore.raw();
    if (view?.role === "leader") return resourceIndex.list();
    return resourceStore.list().map(resourceView);
  }

  /** Best-effort exit beacon: leader falls back to the 6s timeout if this never lands. */
  async function leaveOnce({ timeoutMs = 800 } = {}) {
    const target = memberPeer();
    if (!target) return { skipped: "not-a-member" };
    try {
      const { status, reply } = await ctxTransport.leave({
        peer: target.peer,
        body: { workGroupId: target.view.workGroupId, runId: identity.runId },
        timeoutMs,
      });
      return { status, reply };
    } catch (err) {
      log(`wg/leave failed: ${err?.message ?? String(err)}`);
      return { skipped: "failed" };
    }
  }

  function context() {
    return {
      identity,
      workGroup: workGroupStore,
      peerStore,
      pairCodeStore,
      transport: ctxTransport,
      taskStore,
      tasks,
      owingTasks,
      resourceStore,
      resourceIndex,
      resources,
      stages: stageStore,
      disbandStore,
      summary: leaderSummary,
      stageClose: closeStage,
      org,
      self,
      waking: wakingView,
      now,
      log,
    };
  }

  return {
    peerStore,
    pairCodeStore,
    workGroup: workGroupStore,
    taskStore,
    tasks,
    owingTasks,
    resourceStore,
    resourceIndex,
    tokenUses,
    resources,
    stages: stageStore,
    disbandStore,
    summary: leaderSummary,
    stageClose: closeStage,
    org,
    leaveWorkGroup,
    disbandGroup,
    transferLeader,
    transport: ctxTransport,
    agent,
    self,
    setTransport,
    leaveOnce,
    stageTrail,
    resourceLedger,
    context,
    peerFor,
    waking: wakingView,
  };
}

// --- 运期第三期 v2：dsh 会话台账（<stateDir>/dsh-session-ledger.json，PLAN §6.1「dsh 续聊态
// --- 持久化」——用户立项「重启了 DSH 也能继续聊」） ----------------------------------------
//
// 「哪个 (workspace, permission) 组合可以续哪个 DSH 会话」的落盘账本。借鉴老插件
// lan-peers/lib/session-ledger.mjs（P2a，只读参考）的结构与三条铁律，键从五元退化为二元：
//   ① 组合键存**请求值**不反推生效值 —— workspace/permission 原样落账（permission 的生效档
//      由注入侧补齐后才进来，这里不推）；
//   ② 绝不存正文：没有 prompt，没有 reply，只有身份与时间戳；
//   ③ workspace 是本机路径 —— **只留在本机台账文件里**：读侧（find 的返回值）只有 sessionId，
//      日志与工具响应永不出现 workspace（调用方拿不到，就没有「顺手打进日志」的地方）。
// 工程口径同源：0600 原子写（identity.mjs 的 writeJson0600：tmp+rename+chmod，失败清 tmp）+
// **写后回读校验**（读不回来的写 = 失败，log 一行不抛）+ 坏 JSON/半截/缺字段视同空台账绝不抛 +
// 条数上限（50）超限淘汰 lastUsedAt 最旧。台账是增益不是命脉：任何读写失败只记一行日志。

export const DSH_SESSION_LEDGER_FILE_NAME = "dsh-session-ledger.json";
export const DSH_SESSION_LEDGER_MAX_RECORDS = 50;

/** workspace 键归一化：宿主默认（null/空白）→ ""；其余 path.resolve + toLowerCase（仅用于键比较，原始路径不外泄）。 */
function dshLedgerWorkspaceKey(workspace) {
  const raw = workspace === null || workspace === undefined ? "" : String(workspace);
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  try {
    return path.resolve(trimmed).toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

/** 台账一条记录的收敛（只做类型收敛，一个键都不推）：缺 sessionId / triple 的不算记录。 */
function dshLedgerEntry(input) {
  if (!isObject(input)) return null;
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (sessionId === "") return null;
  const triple = isObject(input.triple) ? input.triple : null;
  if (triple === null) return null;
  const lastUsedAt = Number(input.lastUsedAt);
  return {
    triple: {
      workspace: typeof triple.workspace === "string" ? triple.workspace : "",
      permission: typeof triple.permission === "string" ? triple.permission : "",
    },
    sessionId,
    lastUsedAt: Number.isFinite(lastUsedAt) ? lastUsedAt : 0,
  };
}

/**
 * dsh 会话台账（成员侧落盘，缝形状 = wake-runner 的 dshSessionLedger 注入契约）。
 * 构造零 IO：只有 find/record/clear 真被调用才碰盘 —— leader 侧同构实例因此无副作用。
 */
export function createDshSessionLedger({ stateDir, now = Date.now, log = () => {} } = {}) {
  const file = path.join(stateDir, DSH_SESSION_LEDGER_FILE_NAME);

  /** 读侧：读不到 / 读不懂（坏 JSON、半截、缺字段、坏条目）一律视同空台账，绝不抛。 */
  function loadRows() {
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return [];
    }
    const rows =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.sessions)
        ? parsed.sessions
        : [];
    return rows.map(dshLedgerEntry).filter(Boolean);
  }

  function sameKey(row, workspaceKey, permission) {
    return dshLedgerWorkspaceKey(row.triple.workspace) === workspaceKey && row.triple.permission === permission;
  }

  /** 写侧：0600 原子写（tmp+rename+chmod，失败清 tmp）。失败 log 一行不抛，回 false。 */
  function storeRows(rows) {
    try {
      writeJson0600(file, { version: 1, sessions: rows });
      return true;
    } catch (err) {
      log(`dsh session ledger store failed: ${err?.message ?? String(err)}`);
      return false;
    }
  }

  return {
    /** 命中即续聊：只交回 {sessionId}（workspace 永不出读侧）；未命中/读失败 → null。 */
    find(workspace, permission) {
      try {
        const workspaceKey = dshLedgerWorkspaceKey(workspace);
        const wanted = String(permission ?? "");
        let best = null;
        for (const row of loadRows()) {
          if (!sameKey(row, workspaceKey, wanted)) continue;
          if (best === null || row.lastUsedAt > best.lastUsedAt) best = row;
        }
        return best === null ? null : { sessionId: best.sessionId };
      } catch (err) {
        log(`dsh session ledger find failed: ${err?.message ?? String(err)}`);
        return null;
      }
    },

    /** 受理成功落一条（同组合覆盖旧条，不追加）：0600 原子写 + 写后回读校验；失败只 log 不抛。 */
    record(workspace, permission, sessionId) {
      try {
        const id = typeof sessionId === "string" ? sessionId.trim() : "";
        if (id === "") return;
        const workspaceKey = dshLedgerWorkspaceKey(workspace);
        const wanted = String(permission ?? "");
        const rows = loadRows().filter((row) => !sameKey(row, workspaceKey, wanted));
        const fresh = {
          triple: {
            // 组合键存请求值：workspace 原样留本机文件（读侧/日志/响应永不带回它）。
            workspace: workspace === null || workspace === undefined ? "" : String(workspace).trim(),
            permission: wanted,
          },
          sessionId: id,
          lastUsedAt: Number(now()),
        };
        rows.push(fresh);
        // 条数上限：超限淘汰 lastUsedAt 最旧（刚写进来的这条例外 —— 它不能被当场判死）。
        let kept = rows;
        if (rows.length > DSH_SESSION_LEDGER_MAX_RECORDS) {
          const rest = rows
            .filter((row) => !sameKey(row, workspaceKey, wanted))
            .sort((left, right) => right.lastUsedAt - left.lastUsedAt)
            .slice(0, DSH_SESSION_LEDGER_MAX_RECORDS - 1);
          kept = [fresh, ...rest];
        }
        if (!storeRows(kept)) return;
        // 写后回读校验（老插件的先例）：读不回来的写 = 失败 —— 否则就是「重启后能续聊」这句谎。
        const landed = loadRows().find((row) => sameKey(row, workspaceKey, wanted));
        if (landed === undefined || landed.sessionId !== id) {
          log("dsh session ledger store unverified: the last write could not be read back");
        }
      } catch (err) {
        log(`dsh session ledger record failed: ${err?.message ?? String(err)}`);
      }
    },

    /** 续聊被拒（会话可能真被删）：清该组合。本来就没有这条时不写盘；失败只 log 不抛。 */
    clear(workspace, permission) {
      try {
        const workspaceKey = dshLedgerWorkspaceKey(workspace);
        const wanted = String(permission ?? "");
        const rows = loadRows();
        const rest = rows.filter((row) => !sameKey(row, workspaceKey, wanted));
        if (rest.length === rows.length) return;
        storeRows(rest);
      } catch (err) {
        log(`dsh session ledger clear failed: ${err?.message ?? String(err)}`);
      }
    },
  };
}
