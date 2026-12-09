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
 * pending 优先于在线判定：未审批的成员永远是 pending；审批过但 6 秒没有心跳 → offline。
 */
export function memberStatus(member, nowMs) {
  if (!isObject(member)) return "offline";
  if (member.approved !== true) return "pending";
  if (typeof member.lastSeenAt !== "string" || member.lastSeenAt === "") return "offline";
  const seen = Date.parse(member.lastSeenAt);
  if (Number.isNaN(seen)) return "offline";
  return nowMs - seen <= HEARTBEAT_TIMEOUT_MS ? "active" : "offline";
}

function normalizeMember(peerId, value) {
  if (!isObject(value)) return null;
  return {
    peerId,
    name: typeof value.name === "string" && value.name !== "" ? value.name : peerId,
    approved: value.approved === true,
    runId: typeof value.runId === "string" ? value.runId : null,
    joinedAt: typeof value.joinedAt === "string" ? value.joinedAt : null,
    lastSeenAt: typeof value.lastSeenAt === "string" && value.lastSeenAt !== "" ? value.lastSeenAt : null,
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
 * M5.1: the stage that was closed last, remembered on the LEADER only. It is what a member that
 * was offline during wg_stage_close picks up from its next heartbeat (POST /v1/wg/heartbeat).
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
    // Only present once a leader closed a stage: a member's wg.json keeps its exact old shape.
    const lastClosedStage = normalizeLastClosedStage(parsed.lastClosedStage);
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
      ...(lastClosedStage === null ? {} : { lastClosedStage }),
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

  function touch(peerId, { runId } = {}) {
    const state = requireLeader();
    const member = state.members[peerId];
    if (!member) return null;
    member.lastSeenAt = iso(now());
    if (typeof runId === "string" && runId !== "") member.runId = runId;
    write(state);
    return member;
  }

  function leave(peerId) {
    const state = requireLeader();
    const member = state.members[peerId];
    if (!member) return null;
    member.lastSeenAt = null;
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
   * M5.1: remember the stage that was just closed, summary included, so an offline member can
   * still receive it (idempotently, keyed by index) when it comes back.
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
    state.lastClosedStage = next;
    write(state);
    return next;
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
    touchLeader,
    setCurrentStage,
    setLastClosedStage,
  };
}
