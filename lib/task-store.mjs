// Task ledger under <stateDir>/tasks.json (0600): authoritative on the leader, a local
// mirror on the member (PLAN §3.2 任务双写). Idempotency key = (taskId, attemptSeq):
// the same pair reported twice only counts once, so a lost ack is safe to resend.
//
// Fields per task: taskId / workGroupId / assigneePeerId / title / instruction / status /
// attemptSeq / createdAt / updatedAt / report {at,text}|null / corrections [{at,text}].
// Three extra bookkeeping fields ride along and never leave this machine's own view:
//   reportedAtSeq  — which attempt the stored report belongs to (the dedupe key)
//   reportSyncedAt — member side: null means "the leader has not acked this report yet"
//   interruptReason — the optional reason handed to wg_interrupt

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ensureDir0700, writeJson0600 } from "./identity.mjs";

export const TASKS_FILE_NAME = "tasks.json";
export const TASK_LIST_LIMIT = 20;
export const TASK_ID_PATTERN = /^[0-9a-zA-Z._:-]{4,128}$/;
export const TASK_TITLE_MAX_CHARS = 200;
export const TASK_INSTRUCTION_MAX_CHARS = 4000;
export const TASK_MODEL_MAX_CHARS = 200;
export const TASK_REPORT_MAX_CHARS = 4000;

export const TASK_STATUSES = Object.freeze([
  "pending",
  "assigned",
  "running",
  "reported",
  "interrupted",
  "done",
]);

/** What a member still owes work on (wg_tasks). */
export const OPEN_STATUSES = Object.freeze(["assigned", "running", "interrupted"]);

/** Finished work: what a stage close folds into history. */
export const SETTLED_STATUSES = Object.freeze(["reported", "done"]);

export class TaskStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TaskStoreError";
    this.code = code;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function textOf(value, max) {
  if (typeof value !== "string") return null;
  const chars = [...value];
  if (chars.length > max) return null;
  return value;
}

function normalizeTask(taskId, value) {
  if (!isObject(value)) return null;
  if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) return null;
  const stamp = typeof value.updatedAt === "string" && value.updatedAt !== "" ? value.updatedAt : iso(0);
  const report =
    isObject(value.report) && typeof value.report.text === "string"
      ? { at: typeof value.report.at === "string" ? value.report.at : null, text: value.report.text }
      : null;
  const corrections = Array.isArray(value.corrections)
    ? value.corrections
        .filter((entry) => isObject(entry) && typeof entry.text === "string")
        .map((entry) => ({ at: typeof entry.at === "string" ? entry.at : null, text: entry.text }))
    : [];
  return {
    taskId,
    workGroupId: typeof value.workGroupId === "string" ? value.workGroupId : "",
    assigneePeerId: typeof value.assigneePeerId === "string" ? value.assigneePeerId : "",
    title: typeof value.title === "string" ? value.title : "",
    instruction: typeof value.instruction === "string" ? value.instruction : "",
    status: TASK_STATUSES.includes(value.status) ? value.status : "pending",
    attemptSeq: Number.isInteger(value.attemptSeq) && value.attemptSeq > 0 ? value.attemptSeq : 1,
    createdAt: typeof value.createdAt === "string" && value.createdAt !== "" ? value.createdAt : stamp,
    updatedAt: stamp,
    report,
    reportedAtSeq: report !== null && Number.isInteger(value.reportedAtSeq) ? value.reportedAtSeq : null,
    corrections,
    reportSyncedAt: typeof value.reportSyncedAt === "string" ? value.reportSyncedAt : null,
    interruptReason: typeof value.interruptReason === "string" ? value.interruptReason : null,
    // M5: wg_stage_close moves done/reported work into history by flagging it, not by deleting
    // it — the ledger keeps the trail, the active view stops counting it.
    archived: value.archived === true,
    // M10: 读盘时要保住这一列，否则成员重启后白名单校验就没有依据了。
    model: typeof value.model === "string" && value.model.trim() !== "" ? value.model.trim().slice(0, TASK_MODEL_MAX_CHARS) : null,
  };
}

export function createTaskStore({ stateDir, now = Date.now } = {}) {
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("task store needs a stateDir");
  }
  const file = path.join(stateDir, TASKS_FILE_NAME);

  function readAll() {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return {};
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
      return {};
    }
    const source = isObject(parsed?.tasks) ? parsed.tasks : {};
    const out = {};
    for (const [taskId, value] of Object.entries(source)) {
      const task = normalizeTask(taskId, value);
      if (task) out[taskId] = task;
    }
    return out;
  }

  function writeAll(tasks) {
    ensureDir0700(stateDir);
    writeJson0600(file, { version: 1, tasks });
    return tasks;
  }

  function list() {
    return Object.values(readAll()).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  function get(taskId) {
    if (typeof taskId !== "string") return null;
    return readAll()[taskId] ?? null;
  }

  function create({ workGroupId, assigneePeerId, title, instruction, taskId, status, model } = {}) {
    const cleanTitle = textOf(title, TASK_TITLE_MAX_CHARS);
    if (cleanTitle === null || cleanTitle.trim() === "") {
      throw new TaskStoreError("bad-title", `a task needs a title of at most ${TASK_TITLE_MAX_CHARS} characters`);
    }
    const cleanInstruction = textOf(instruction, TASK_INSTRUCTION_MAX_CHARS);
    if (cleanInstruction === null) {
      throw new TaskStoreError(
        "bad-instruction",
        `an instruction is limited to ${TASK_INSTRUCTION_MAX_CHARS} characters`,
      );
    }
    const id = taskId === undefined || taskId === null || taskId === "" ? randomUUID() : String(taskId);
    if (!TASK_ID_PATTERN.test(id)) {
      throw new TaskStoreError("bad-task-id", "taskId must be 4-128 characters of [0-9a-zA-Z._:-]");
    }
    const tasks = readAll();
    // 同一个 taskId 就是同一件事：重发不产生第二份，改指令走 wg_correct。
    if (tasks[id]) return { task: tasks[id], created: false };
    const stamp = iso(now());
    // M10：leader 指定的模型（`provider/model`），只存字符串；成员侧按自己的白名单复核。
    const cleanModel = typeof model === "string" && model.trim() !== "" ? model.trim().slice(0, TASK_MODEL_MAX_CHARS) : null;
    const task = {
      taskId: id,
      workGroupId: String(workGroupId ?? ""),
      assigneePeerId: String(assigneePeerId ?? ""),
      title: cleanTitle.trim(),
      instruction: cleanInstruction,
      status: TASK_STATUSES.includes(status) ? status : "assigned",
      attemptSeq: 1,
      createdAt: stamp,
      updatedAt: stamp,
      report: null,
      reportedAtSeq: null,
      corrections: [],
      reportSyncedAt: null,
      interruptReason: null,
      archived: false,
      // M10：放在最后，旧的字段顺序不被这个新列打乱。
      model: cleanModel,
    };
    tasks[id] = task;
    writeAll(tasks);
    return { task, created: true };
  }

  function requireTask(taskId) {
    const task = get(taskId);
    if (!task) throw new TaskStoreError("unknown-task", `no task ${String(taskId)} in the ledger`);
    return task;
  }

  function mutate(taskId, change) {
    const tasks = readAll();
    const task = tasks[taskId];
    if (!task) throw new TaskStoreError("unknown-task", `no task ${String(taskId)} in the ledger`);
    change(task);
    task.updatedAt = iso(now());
    tasks[taskId] = task;
    writeAll(tasks);
    return task;
  }

  function setStatus(taskId, status) {
    if (!TASK_STATUSES.includes(status)) throw new TaskStoreError("bad-status", `unknown status ${status}`);
    return mutate(taskId, (task) => {
      task.status = status;
    });
  }

  function listFor(peerId, { statuses = null, limit = null } = {}) {
    const rows = Object.values(readAll())
      .filter((task) => task.assigneePeerId === peerId)
      .filter((task) => (statuses === null ? true : statuses.includes(task.status)))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return limit === null ? rows : rows.slice(0, limit);
  }

  /** The member's own queue: open tasks that still owe a report for their current attempt. */
  function queue(peerId, { limit = TASK_LIST_LIMIT } = {}) {
    return listFor(peerId, { statuses: OPEN_STATUSES, limit })
      .filter((task) => !(task.report !== null && task.reportedAtSeq === task.attemptSeq));
  }

  /** pending → assigned: the moment a member proves it is online, its queued work is delivered. */
  function promotePending(peerId) {
    const tasks = readAll();
    const stamp = iso(now());
    const promoted = [];
    for (const task of Object.values(tasks)) {
      if (task.assigneePeerId !== peerId || task.status !== "pending") continue;
      task.status = "assigned";
      task.updatedAt = stamp;
      promoted.push(task.taskId);
    }
    if (promoted.length > 0) writeAll(tasks);
    return promoted;
  }

  /**
   * Leader side, authoritative. Same (taskId, attemptSeq) twice → duplicate, nothing rewritten.
   * An older attempt arriving late is refused instead of overwriting a newer attempt.
   */
  function recordReport(taskId, { attemptSeq, text } = {}) {
    const clean = textOf(text, TASK_REPORT_MAX_CHARS);
    if (clean === null) {
      throw new TaskStoreError("bad-report", `a report is limited to ${TASK_REPORT_MAX_CHARS} characters`);
    }
    const tasks = readAll();
    const task = tasks[taskId];
    if (!task) throw new TaskStoreError("unknown-task", `no task ${String(taskId)} in the ledger`);
    const seq = Number.isInteger(attemptSeq) && attemptSeq > 0 ? attemptSeq : task.attemptSeq;
    // 顺序有意义：先判"这份复命回答的是哪一次尝试"，再判重复。
    // 任务被 wg_correct 推进到第 2 次后，迟到的第 1 次复命是"过期"，不是"重复"——
    // 让成员知道该重读指令，而不是把它当成"已经上报过了"。
    if (seq !== task.attemptSeq) {
      throw new TaskStoreError(
        "stale-attempt",
        `task ${taskId} is on attempt ${task.attemptSeq}, not ${seq}`,
      );
    }
    if (task.report !== null && task.reportedAtSeq === seq) return { duplicate: true, task };
    const stamp = iso(now());
    task.report = { at: stamp, text: clean };
    task.reportedAtSeq = seq;
    task.status = "reported";
    task.updatedAt = stamp;
    tasks[taskId] = task;
    writeAll(tasks);
    return { duplicate: false, task };
  }

  /** Member side mirror write: no dedupe (the leader owns that verdict), syncedAt null = resend later. */
  function setReport(taskId, { attemptSeq, text, syncedAt = null } = {}) {
    const clean = textOf(text, TASK_REPORT_MAX_CHARS);
    if (clean === null) {
      throw new TaskStoreError("bad-report", `a report is limited to ${TASK_REPORT_MAX_CHARS} characters`);
    }
    return mutate(taskId, (task) => {
      task.report = { at: iso(now()), text: clean };
      task.reportedAtSeq = Number.isInteger(attemptSeq) && attemptSeq > 0 ? attemptSeq : task.attemptSeq;
      task.status = "reported";
      task.reportSyncedAt = typeof syncedAt === "string" ? syncedAt : null;
    });
  }

  function markReportSynced(taskId, at = iso(now())) {
    return mutate(taskId, (task) => {
      task.reportSyncedAt = at;
    });
  }

  /** Reports the member still owes the leader (offline at report time, or a lost ack). */
  function pendingSync(peerId = null) {
    return Object.values(readAll()).filter(
      (task) =>
        task.report !== null &&
        task.reportSyncedAt === null &&
        (peerId === null || task.assigneePeerId === peerId),
    );
  }

  /** A correction opens a new attempt: the previous report no longer answers for the task. */
  function addCorrection(taskId, { text } = {}) {
    const clean = textOf(text, TASK_INSTRUCTION_MAX_CHARS);
    if (clean === null) {
      throw new TaskStoreError(
        "bad-instruction",
        `an instruction is limited to ${TASK_INSTRUCTION_MAX_CHARS} characters`,
      );
    }
    return mutate(taskId, (task) => {
      task.corrections.push({ at: iso(now()), text: clean });
      task.attemptSeq += 1;
      task.status = "running";
      task.interruptReason = null;
    });
  }

  function interrupt(taskId, { reason = null } = {}) {
    return mutate(taskId, (task) => {
      task.status = "interrupted";
      task.interruptReason = typeof reason === "string" && reason !== "" ? reason : null;
    });
  }

  /**
   * M5 stage close, leader side: settle the finished work. "reported" and "done" are history;
   * everything else (pending / assigned / running / interrupted) stays in the active ledger.
   * One write, ids sorted, so the count a stage snapshot records is reproducible.
   */
  function archiveSettled({ statuses = SETTLED_STATUSES } = {}) {
    const tasks = readAll();
    const stamp = iso(now());
    const archivedIds = [];
    for (const task of Object.values(tasks)) {
      if (task.archived === true) continue;
      if (!statuses.includes(task.status)) continue;
      task.archived = true;
      task.updatedAt = stamp;
      archivedIds.push(task.taskId);
    }
    if (archivedIds.length > 0) writeAll(tasks);
    return archivedIds.sort((a, b) => a.localeCompare(b));
  }

  /**
   * Merge leader-pushed records into this machine's mirror. The leader is authoritative for
   * status / instruction / corrections / attemptSeq; a locally written report that the leader
   * has not acked yet survives, so the resend path still knows what to send.
   */
  function merge(records) {
    if (!Array.isArray(records)) return { merged: 0, created: 0 };
    const tasks = readAll();
    const stamp = iso(now());
    let merged = 0;
    let created = 0;
    for (const value of records) {
      if (!isObject(value) || typeof value.taskId !== "string") continue;
      const incoming = normalizeTask(value.taskId, value);
      if (!incoming) continue;
      const previous = tasks[value.taskId];
      if (!previous) {
        tasks[value.taskId] = {
          ...incoming,
          reportSyncedAt: incoming.report === null ? null : stamp,
        };
        created += 1;
        merged += 1;
        continue;
      }
      const next = { ...incoming };
      if (incoming.report === null && previous.report !== null) {
        // 本地草稿所属的 attempt 已被 leader 推进越过（wg_correct 之后）：这份草稿重发注定
        // 被 stale-attempt 拒绝，留着只会无限重发、还把任务钉在 reported 上（进不了队列，
        // 新 attempt 永不复命）。丢弃草稿，让 leader 的状态（running）生效，新回合照常重做。
        const draftSeq =
          Number.isInteger(previous.reportedAtSeq) && previous.reportedAtSeq > 0
            ? previous.reportedAtSeq
            : previous.attemptSeq;
        if (Number.isInteger(incoming.attemptSeq) && incoming.attemptSeq > draftSeq) {
          next.report = null;
          next.reportedAtSeq = null;
          next.reportSyncedAt = null;
        } else {
          next.report = previous.report;
          next.reportedAtSeq = previous.reportedAtSeq;
          next.reportSyncedAt = previous.reportSyncedAt;
          next.status = previous.status;
        }
      } else {
        next.reportSyncedAt = incoming.report === null ? null : stamp;
      }
      tasks[value.taskId] = next;
      merged += 1;
    }
    if (merged > 0) writeAll(tasks);
    return { merged, created };
  }

  /**
   * M6 (wg_transfer_leader): the ledger changes hands. The new leader takes the old leader's tasks
   * verbatim — full records, not a merge — because from that moment they are the authoritative copy.
   * Records that do not normalize are dropped, never written half-formed.
   */
  function adopt(records) {
    const next = {};
    if (Array.isArray(records)) {
      for (const value of records) {
        if (!isObject(value) || typeof value.taskId !== "string") continue;
        const task = normalizeTask(value.taskId, value);
        if (task) next[value.taskId] = task;
      }
    }
    writeAll(next);
    return { adopted: Object.keys(next).length };
  }

  /**
   * 运期第四批 Z（wg_transfer_leader 收尾）：移交后旧 leader 降为成员，本地账本收敛成成员镜像
   * —— 只留 assigneePeerId 等于 peerId 的行。整本账刚刚已随移交交给新 leader（handover body 的
   * tasks），删掉的行不丢数据；一条都不用删时就不写盘（与 merge 同款省 IO）。merge 只增改不删、
   * clear 又一刀全清，都当不了这个裁剪，所以单给一个方法。
   */
  function retainOwned(peerId) {
    const tasks = readAll();
    const removed = Object.keys(tasks).filter((taskId) => tasks[taskId].assigneePeerId !== peerId);
    if (removed.length === 0) return { kept: Object.keys(tasks).length, removed };
    const next = {};
    for (const [taskId, task] of Object.entries(tasks)) {
      if (task.assigneePeerId === peerId) next[taskId] = task;
    }
    writeAll(next);
    return { kept: Object.keys(next).length, removed };
  }

  /** M6 (wg_disband): the snapshot already holds the ledger, so the leader drops its own copy. */
  function clear() {
    writeAll({});
    return true;
  }

  return {
    file,
    list,
    get,
    adopt,
    retainOwned,
    clear,
    create,
    requireTask,
    setStatus,
    listFor,
    queue,
    promotePending,
    recordReport,
    setReport,
    markReportSynced,
    pendingSync,
    addCorrection,
    interrupt,
    archiveSettled,
    merge,
  };
}
