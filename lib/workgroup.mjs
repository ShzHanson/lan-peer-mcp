// Work group state under <stateDir>/wg.json (0600): leader or member view, one group per
// machine. Offline is computed from lastSeenAt against an injected clock, so the 2s/6s
// rule (PLAN §3.2) is testable without sleeping. Names may cross the protocol; paths never do.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ensureDir0700, writeJson0600 } from "./identity.mjs";
import { createResourceKey } from "./resource-token.mjs";
import { clampStageSummary } from "./summary.mjs";

export const WG_FILE_NAME = "wg.json";
export const HEARTBEAT_INTERVAL_MS = 2_000;
export const HEARTBEAT_TIMEOUT_MS = 6_000;
export const PROJECT_NAME_MAX_CHARS = 120;
export const STAGE_NAME_MAX_CHARS = 64;
// M5.2: wg.json remembers the last N closed stages ({index,name,closedAt,summaryText}, oldest
// first) so a member that was offline across SEVERAL closes catches up on all of them, not just
// the newest. The bound keeps wg.json finite; eviction drops the OLDEST close.
export const CLOSED_STAGES_MAX = 8;
// M10 三道闸（PLAN §6.4）之第 1/2 道：成员心跳广播的本机唤醒白名单（provider/model 字符串
// 数组）。存储侧统一清洗：最多 16 条、每条 trim 后截到 128 字符、空串与非字符串丢弃；
// 其余形状（含字段缺席）一律视为"未广播"，leader 跳过 wg_spawn 预检。
export const WAKE_MODELS_MAX_ENTRIES = 16;
export const WAKE_MODEL_KEY_MAX_CHARS = 128;

/** 心跳带来的 wakeModels → 清洗后的字符串数组；不是数组时返回 null（= 未广播，保持现状）。 */
export function normalizeWakeModels(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const text = entry.trim();
    if (text === "") continue;
    out.push(text.slice(0, WAKE_MODEL_KEY_MAX_CHARS));
    if (out.length >= WAKE_MODELS_MAX_ENTRIES) break;
  }
  return out;
}

export class WorkGroupError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "WorkGroupError";
    this.code = code;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/**
 * M6: "left" 是最硬的判定——它先于 pending 与在线判定，因此一个退出过的成员永远不会在
 * 心跳超时的候选里被重新算成 offline，也不会因为 lastSeenAt 恰好还没过期就显示 active。
 * 其余口径不变：未审批的成员永远是 pending；审批过但 6 秒没有心跳 → offline。
 */
export function memberStatus(member, nowMs) {
  if (!isObject(member)) return "offline";
  if (member.left === true) return "left";
  if (member.approved !== true) return "pending";
  if (typeof member.lastSeenAt !== "string" || member.lastSeenAt === "") return "offline";
  const seen = Date.parse(member.lastSeenAt);
  if (Number.isNaN(seen)) return "offline";
  return nowMs - seen <= HEARTBEAT_TIMEOUT_MS ? "active" : "offline";
}

function normalizeMember(peerId, value) {
  if (!isObject(value)) return null;
  // M10: a member that advertised its wake models keeps the cleaned list across the persist /
  // handover round trip; one that never did keeps the field absent (undefined = old client).
  const wakeModels = normalizeWakeModels(value.wakeModels);
  return {
    peerId,
    name: typeof value.name === "string" && value.name !== "" ? value.name : peerId,
    approved: value.approved === true,
    runId: typeof value.runId === "string" ? value.runId : null,
    joinedAt: typeof value.joinedAt === "string" ? value.joinedAt : null,
    lastSeenAt: typeof value.lastSeenAt === "string" && value.lastSeenAt !== "" ? value.lastSeenAt : null,
    // M6: a member that ran wg_leave stays in the table, marked — the row is history, not a gap.
    left: value.left === true,
    leftAt: typeof value.leftAt === "string" && value.leftAt !== "" ? value.leftAt : null,
    ...(wakeModels === null ? {} : { wakeModels }),
  };
}

function normalizeStage(value) {
  if (!isObject(value)) return null;
  if (!Number.isInteger(value.index) || value.index <= 0) return null;
  if (typeof value.name !== "string" || value.name === "") return null;
  return {
    index: value.index,
    name: value.name,
    setAt: typeof value.setAt === "string" ? value.setAt : null,
  };
}

/**
 * M5.1: one closed stage as remembered on the LEADER only. Members pick these up from their next
 * heartbeat (POST /v1/wg/heartbeat) after being offline during wg_stage_close.
 * The summary is stored clamped: wg.json never grows past STAGE_SUMMARY_MAX_BYTES of prose.
 */
function normalizeLastClosedStage(value) {
  if (!isObject(value)) return null;
  if (!Number.isInteger(value.index) || value.index <= 0) return null;
  if (typeof value.name !== "string" || value.name === "") return null;
  return {
    index: value.index,
    name: value.name,
    closedAt: typeof value.closedAt === "string" && value.closedAt !== "" ? value.closedAt : null,
    summaryText: typeof value.summaryText === "string" ? clampStageSummary(value.summaryText) : null,
  };
}

/**
 * M5.2: the bounded closed-stage history. Accepts the new array shape and the M5.1 single-value
 * shape (lastClosedStage) so an old wg.json migrates losslessly: every well-formed remembered
 * stage lands in the list, one entry per index (the later occurrence wins), sorted by index and
 * capped at the newest CLOSED_STAGES_MAX entries.
 */
function normalizeClosedStages(list, legacySingle) {
  const byIndex = new Map();
  const candidates = [];
  if (Array.isArray(list)) candidates.push(...list);
  if (candidates.length === 0 && legacySingle !== undefined) candidates.push(legacySingle);
  for (const value of candidates) {
    const stage = normalizeLastClosedStage(value);
    if (stage) byIndex.set(stage.index, stage);
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index).slice(-CLOSED_STAGES_MAX);
}

export function createWorkGroupStore({ stateDir, now = Date.now } = {}) {
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("work group store needs a stateDir");
  }
  const file = path.join(stateDir, WG_FILE_NAME);

  function read() {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch {
        /* 隔离失败也不阻塞：反正要重建 */
      }
      return null;
    }
    if (!isObject(parsed) || typeof parsed.workGroupId !== "string") return null;
    // M5.2: the closed-stage history (new array shape; a single lastClosedStage migrates in).
    // Only present once a leader closed a stage: a member's wg.json keeps its exact old shape.
    const closedStages = normalizeClosedStages(parsed.closedStages, parsed.lastClosedStage);
    const members = {};
    if (isObject(parsed.members)) {
      for (const [peerId, value] of Object.entries(parsed.members)) {
        const member = normalizeMember(peerId, value);
        if (member) members[peerId] = member;
      }
    }
    return {
      version: 1,
      workGroupId: parsed.workGroupId,
      projectName: typeof parsed.projectName === "string" ? parsed.projectName : "",
      role: parsed.role === "leader" || parsed.role === "member" ? parsed.role : null,
      leader: isObject(parsed.leader) ? parsed.leader : {},
      // M5: the stage the group is currently in (written by wg_stage_close with nextStage).
      currentStage: normalizeStage(parsed.currentStage),
      ...(closedStages.length === 0 ? {} : { closedStages }),
      // M4: the leader's HMAC key for resource tokens. It MUST NOT ride along in status().
      resourceKey: typeof parsed.resourceKey === "string" && parsed.resourceKey !== "" ? parsed.resourceKey : null,
      members,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : iso(now()),
    };
  }

  function write(state) {
    ensureDir0700(stateDir);
    writeJson0600(file, state);
    return state;
  }

  function raw() {
    return read();
  }

  function create({ projectName, instanceId, name } = {}) {
    const existing = read();
    if (existing) {
      if (existing.role === "leader" && existing.projectName === projectName) return existing;
      throw new WorkGroupError(
        "workgroup-exists",
        "this machine already belongs to a work group; M2 keeps one group per machine",
      );
    }
    const stamp = iso(now());
    return write({
      version: 1,
      workGroupId: randomUUID(),
      projectName: String(projectName ?? ""),
      role: "leader",
      // M4 (PLAN A3): the leader is the trust root for resource tokens; the key is born with the group.
      resourceKey: createResourceKey(),
      leader: { instanceId: instanceId ?? null, name: name ?? null, peerId: null, lastSeenAt: stamp },
      members: {},
      createdAt: stamp,
    });
  }

  function joinAsMember({ workGroupId, projectName, leader, resourceKey } = {}) {
    const existing = read();
    if (existing) {
      if (existing.role === "member" && existing.workGroupId === workGroupId) return existing;
      throw new WorkGroupError(
        "workgroup-mismatch",
        "this machine already belongs to a different work group",
      );
    }
    const stamp = iso(now());
    return write({
      version: 1,
      workGroupId,
      projectName: String(projectName ?? ""),
      role: "member",
      // The member only ever holds a verify copy; signing stays on the leader.
      resourceKey: typeof resourceKey === "string" && resourceKey !== "" ? resourceKey : null,
      leader: {
        instanceId: typeof leader?.instanceId === "string" ? leader.instanceId : null,
        peerId: typeof leader?.peerId === "string" ? leader.peerId : null,
        name: typeof leader?.name === "string" ? leader.name : null,
        lastSeenAt: stamp,
      },
      members: {},
      createdAt: stamp,
    });
  }

  function requireLeader() {
    const state = read();
    if (!state) throw new WorkGroupError("no-workgroup", "this machine has no work group yet");
    if (state.role !== "leader") {
      throw new WorkGroupError("not-leader", "only the leader can manage members");
    }
    return state;
  }

  function addMember({ peerId, name } = {}) {
    if (typeof peerId !== "string" || peerId === "") {
      throw new WorkGroupError("bad-peer", "a member needs a peerId");
    }
    const state = requireLeader();
    const previous = state.members[peerId];
    const stamp = iso(now());
    state.members[peerId] = {
      peerId,
      name: typeof name === "string" && name !== "" ? name : previous?.name ?? peerId,
      approved: previous?.approved === true,
      runId: previous?.runId ?? null,
      joinedAt: previous?.joinedAt ?? stamp,
      lastSeenAt: stamp,
    };
    write(state);
    return state.members[peerId];
  }

  function approve(peerId) {
    const state = requireLeader();
    const member = state.members[peerId];
    if (!member) throw new WorkGroupError("unknown-member", `no member ${String(peerId)} in this work group`);
    member.approved = true;
    // 审批即「刚刚见过」：否则刚批准的成员会先显示 offline，直到下一次心跳到达。
    if (typeof member.lastSeenAt !== "string") member.lastSeenAt = iso(now());
    write(state);
    return member;
  }

  function touch(peerId, { runId, wakeModels } = {}) {
    const state = requireLeader();
    const member = state.members[peerId];
    if (!member) return null;
    // M6: 退出过的成员不再被心跳复活 —— 让它回到 active 等于把 left 判据抹掉。
    if (member.left === true) return null;
    member.lastSeenAt = iso(now());
    if (typeof runId === "string" && runId !== "") member.runId = runId;
    // M10 闸 ①：心跳带 wakeModels（含空数组）就按清洗结果覆盖；字段缺席（旧客户端 / 唤醒
    // 关闭）= 未知，保持现状，leader 预检时据此跳过。清洗在 normalizeWakeModels 里做。
    const cleanWake = normalizeWakeModels(wakeModels);
    if (cleanWake !== null) member.wakeModels = cleanWake;
    write(state);
    return member;
  }

  /**
   * M6 splits the two exits the wire always had:
   *   permanent:false (the shutdown beacon, no reason) — this process is going away; offline is
   *     exactly what the 6s heartbeat timeout would have said, and the member can come back;
   *   permanent:true (wg_leave with reason:"left") — this machine has left the group for good, so
   *     the row stays in the table with status "left".
   */
  function leave(peerId, { permanent = false } = {}) {
    const state = requireLeader();
    const member = state.members[peerId];
    if (!member) return null;
    member.lastSeenAt = null;
    if (permanent) {
      member.left = true;
      member.leftAt = iso(now());
    }
    write(state);
    return member;
  }

  /**
   * M5: remember which stage the group is in. null means "nothing opened yet" (the stage that was
   * just closed had no successor named), which is exactly what wg_summary prints as "-".
   */
  function setCurrentStage(stage) {
    const state = requireLeader();
    const next = normalizeStage(stage);
    if (next === null && !(stage === null || stage === undefined)) {
      throw new WorkGroupError("bad-stage", "a stage needs an index and a name");
    }
    state.currentStage = next;
    write(state);
    return next;
  }

  /**
   * M5.1/M5.2: remember the stage that was just closed, summary included, so an offline member
   * can still receive it (idempotently, keyed by index) when it comes back. The memory is a
   * bounded list: appending past CLOSED_STAGES_MAX evicts the OLDEST close, and re-closing an
   * index that is already remembered replaces that entry in place.
   */
  function setLastClosedStage(stage) {
    const state = requireLeader();
    const next = normalizeLastClosedStage({
      index: stage?.index,
      name: stage?.name,
      closedAt: typeof stage?.closedAt === "string" && stage.closedAt !== "" ? stage.closedAt : iso(now()),
      summaryText: stage?.summaryText,
    });
    if (next === null) {
      throw new WorkGroupError("bad-stage", "a closed stage needs an index and a name");
    }
    const list = Array.isArray(state.closedStages) ? state.closedStages.filter((entry) => entry.index !== next.index) : [];
    list.push(next);
    state.closedStages = list.slice(-CLOSED_STAGES_MAX);
    write(state);
    return next;
  }

  /**
   * M6 (member side, wg_leave / disband): copy wg.json to <stateDir>/<prefix>-<ts>.json, then drop
   * this machine's group state. The identity (state.json) and the pairing table (peers.json) are
   * NOT group state and are deliberately left alone. Returns the archive path for logging only —
   * it never travels over the protocol.
   */
  function archiveAndClear({ prefix = "wg.left" } = {}) {
    const state = read();
    if (!state) return { archived: false, file: null };
    const stamp = iso(now()).replace(/[:.]/g, "-");
    const target = path.join(stateDir, `${prefix}-${stamp}.json`);
    ensureDir0700(stateDir);
    writeJson0600(target, state);
    fs.unlinkSync(file);
    return { archived: true, file: target };
  }

  /** M6 (leader disband): the packed snapshot already holds the state, so this is only the drop. */
  function clear() {
    try {
      fs.unlinkSync(file);
      return true;
    } catch (err) {
      if (err?.code === "ENOENT") return false;
      throw err;
    }
  }

  /**
   * M6 (the receiving half of wg_transfer_leader): become the leader of this group from what the
   * old leader handed over. The resourceKey is mandatory — without it the tokens the old leader
   * already issued no longer verify here, so a half-handover is refused instead of half-adopted.
   * The caller's own row is dropped before this runs: a leader is never a member of itself.
   */
  function adoptLeadership({ workGroupId, projectName = "", resourceKey, currentStage = null, members = {} } = {}) {
    if (typeof workGroupId !== "string" || workGroupId === "") {
      throw new WorkGroupError("bad-handover", "a handover needs a workGroupId");
    }
    if (typeof resourceKey !== "string" || resourceKey === "") {
      throw new WorkGroupError("no-resource-key", "a handover must carry the group's resourceKey");
    }
    const stamp = iso(now());
    const table = {};
    for (const [peerId, value] of Object.entries(isObject(members) ? members : {})) {
      const member = normalizeMember(peerId, value);
      if (member) table[peerId] = member;
    }
    return write({
      version: 1,
      workGroupId,
      projectName: typeof projectName === "string" ? projectName : "",
      role: "leader",
      resourceKey,
      leader: { instanceId: null, name: null, peerId: null, lastSeenAt: stamp },
      currentStage: normalizeStage(currentStage),
      members: table,
      createdAt: stamp,
    });
  }

  /**
   * M6 (the sending half): the old leader steps down into a plain member of the machine it just
   * promoted. Same shape as a joined member's wg.json, so nothing downstream needs a special case.
   */
  function demoteToMember({ leaderPeerId, leaderName = null } = {}) {
    const state = read();
    if (!state) throw new WorkGroupError("no-workgroup", "this machine has no work group yet");
    if (typeof leaderPeerId !== "string" || leaderPeerId === "") {
      throw new WorkGroupError("bad-peer", "stepping down needs the new leader's peerId");
    }
    const stamp = iso(now());
    return write({
      version: 1,
      workGroupId: state.workGroupId,
      projectName: state.projectName,
      role: "member",
      resourceKey: state.resourceKey,
      leader: { instanceId: leaderPeerId, peerId: leaderPeerId, name: leaderName, lastSeenAt: stamp },
      members: {},
      createdAt: state.createdAt,
    });
  }

  function touchLeader() {
    const state = read();
    if (!state || state.role !== "member") return null;
    state.leader.lastSeenAt = iso(now());
    write(state);
    return state;
  }

  /** Public view: workGroupId / projectName / role / members[{peerId,name,status,lastSeenAt}]. */
  function status() {
    const state = read();
    if (!state) return null;
    const stamp = now();
    const members =
      state.role === "member"
        ? state.leader?.peerId
          ? [
              {
                peerId: state.leader.peerId,
                name: typeof state.leader.name === "string" ? state.leader.name : state.leader.peerId,
                status: memberStatus({ approved: true, lastSeenAt: state.leader.lastSeenAt }, stamp),
                lastSeenAt: state.leader.lastSeenAt ?? null,
              },
            ]
          : []
        : Object.values(state.members)
            .sort((a, b) => String(a.joinedAt).localeCompare(String(b.joinedAt)))
            .map((member) => ({
              peerId: member.peerId,
              name: member.name,
              status: memberStatus(member, stamp),
              lastSeenAt: member.lastSeenAt,
              // M10：广播过白名单的成员带上 wakeModels；从未广播的保持缺省（undefined）。
              ...(Array.isArray(member.wakeModels) ? { wakeModels: member.wakeModels } : {}),
            }));
    return {
      workGroupId: state.workGroupId,
      projectName: state.projectName,
      role: state.role,
      members,
    };
  }

  return {
    file,
    raw,
    status,
    create,
    joinAsMember,
    addMember,
    approve,
    touch,
    leave,
    archiveAndClear,
    clear,
    adoptLeadership,
    demoteToMember,
    touchLeader,
    setCurrentStage,
    setLastClosedStage,
  };
}
