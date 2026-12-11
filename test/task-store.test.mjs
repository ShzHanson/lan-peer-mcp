import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createTaskStore, TASKS_FILE_NAME, TASK_LIST_LIMIT } from "../lib/task-store.mjs";

const isWindows = process.platform === "win32";

function tempStateDir(label) {
  return path.join(os.tmpdir(), `lan-peer-mcp-tasks-${label}-${randomUUID()}`);
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

test("tasks.json: one record per task, 0600, exactly the M3 field list", () => {
  const stateDir = tempStateDir("shape");
  try {
    const store = createTaskStore({ stateDir, now: () => 1_780_000_000_000 });
    const { task, created } = store.create({
      workGroupId: "wg-1",
      assigneePeerId: "peer-1",
      title: "写 M3",
      instruction: "把任务流转做出来",
    });
    assert.equal(created, true);
    assert.match(task.taskId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(Object.keys(task), [
      "taskId",
      "workGroupId",
      "assigneePeerId",
      "title",
      "instruction",
      "status",
      "attemptSeq",
      "createdAt",
      "updatedAt",
      "report",
      "reportedAtSeq",
      "corrections",
      "reportSyncedAt",
      "interruptReason",
      // M5 wg_stage_close folds finished work into history by flagging it, never by deleting.
      "archived",
      // M10：leader 可以指定模型（provider/model），成员按自己的白名单复核 —— 契约里多出这一列。
      "model",
    ]);
    assert.equal(task.status, "assigned");
    assert.equal(task.attemptSeq, 1);
    assert.equal(task.report, null);
    assert.deepEqual(task.corrections, []);

    const file = path.join(stateDir, TASKS_FILE_NAME);
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(stored.version, 1);
    assert.deepEqual(Object.keys(stored.tasks), [task.taskId]);
    if (!isWindows) assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    // 同一个 taskId 是同一件事：不产生第二份
    const again = store.create({
      workGroupId: "wg-1",
      assigneePeerId: "peer-1",
      title: "写 M3（重复派发）",
      instruction: "改指令要走 wg_correct",
      taskId: task.taskId,
    });
    assert.equal(again.created, false);
    assert.equal(again.task.title, "写 M3");
    assert.equal(store.list().length, 1);
    assert.throws(() => store.create({ workGroupId: "wg-1", assigneePeerId: "p", title: "  ", instruction: "x" }), /title/);
    assert.throws(
      () => store.create({ workGroupId: "wg-1", assigneePeerId: "p", title: "t", instruction: "x", taskId: "!" }),
      /taskId/,
    );
  } finally {
    removeDir(stateDir);
  }
});

test("queue: pending/reported 不进队列，interrupted 进，最多 20 条", () => {
  const stateDir = tempStateDir("queue");
  try {
    const store = createTaskStore({ stateDir, now: () => 1_780_000_000_000 });
    const pending = store.create({
      workGroupId: "wg",
      assigneePeerId: "peer-1",
      title: "挂着",
      instruction: "x",
      status: "pending",
    });
    assert.deepEqual(store.queue("peer-1"), [], "pending 还没送达，不是成员的待办");

    store.promotePending("peer-1");
    assert.equal(store.get(pending.task.taskId).status, "assigned");
    assert.equal(store.queue("peer-1").length, 1);

    store.recordReport(pending.task.taskId, { attemptSeq: 1, text: "done" });
    assert.deepEqual(store.queue("peer-1"), [], "reported 之后不再出现在待办里");

    store.addCorrection(pending.task.taskId, { text: "再来一次" });
    assert.equal(store.queue("peer-1").length, 1, "修正打开了新的一次尝试，任务回到待办");

    for (let i = 0; i < 25; i += 1) {
      store.create({ workGroupId: "wg", assigneePeerId: "peer-2", title: `t${i}`, instruction: "x" });
    }
    assert.equal(store.queue("peer-2").length, TASK_LIST_LIMIT, "最多 20 条");
    assert.equal(store.queue("peer-2").length, 20);
    assert.equal(store.queue("peer-2")[0].title, "t0", "最老的先给");
  } finally {
    removeDir(stateDir);
  }
});

test("recordReport: (taskId, attemptSeq) 幂等；迟到的旧 attempt 被拒", () => {
  const stateDir = tempStateDir("idem");
  try {
    let clock = 1_780_000_000_000;
    const store = createTaskStore({ stateDir, now: () => clock });
    const { task } = store.create({ workGroupId: "wg", assigneePeerId: "peer-1", title: "t", instruction: "i" });

    const first = store.recordReport(task.taskId, { attemptSeq: 1, text: "第一次" });
    assert.equal(first.duplicate, false);
    assert.equal(first.task.status, "reported");
    assert.equal(first.task.report.text, "第一次");
    const firstAt = first.task.report.at;

    clock += 60_000;
    const second = store.recordReport(task.taskId, { attemptSeq: 1, text: "第二次（应被忽略）" });
    assert.equal(second.duplicate, true, "同一 (taskId, attemptSeq) 只认第一次");
    assert.equal(store.get(task.taskId).report.text, "第一次");
    assert.equal(store.get(task.taskId).report.at, firstAt, "重复上报不重写时间戳");

    store.addCorrection(task.taskId, { text: "改成 B" });
    assert.equal(store.get(task.taskId).attemptSeq, 2);
    assert.throws(
      () => store.recordReport(task.taskId, { attemptSeq: 1, text: "迟到的旧尝试" }),
      /attempt/,
      "旧 attempt 不许覆盖新 attempt",
    );
    const third = store.recordReport(task.taskId, { attemptSeq: 2, text: "第二次尝试交付" });
    assert.equal(third.duplicate, false);
    assert.equal(store.get(task.taskId).report.text, "第二次尝试交付");
    assert.throws(() => store.recordReport("no-such-task", { attemptSeq: 1, text: "x" }), /no task/);
    assert.throws(() => store.recordReport(task.taskId, { attemptSeq: 2, text: "x".repeat(4001) }), /4000/);
  } finally {
    removeDir(stateDir);
  }
});

test("corrections / interrupt 状态机 + merge 让 leader 记录覆盖镜像、保住没送达的复命", () => {
  const stateDir = tempStateDir("merge");
  try {
    const store = createTaskStore({ stateDir, now: () => 1_780_000_000_000 });
    const { task } = store.create({
      workGroupId: "wg",
      assigneePeerId: "peer-1",
      title: "t",
      instruction: "i",
      status: "assigned",
    });

    const interrupted = store.interrupt(task.taskId, { reason: "方向错了" });
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.interruptReason, "方向错了");

    const corrected = store.addCorrection(task.taskId, { text: "改走 B 方案" });
    assert.equal(corrected.status, "running");
    assert.equal(corrected.attemptSeq, 2);
    assert.deepEqual(corrected.corrections.map((entry) => entry.text), ["改走 B 方案"]);
    assert.equal(corrected.interruptReason, null, "修正即恢复，旧的中断理由清掉");

    // 成员侧：先落一份没送出去的复命草稿
    store.setReport(task.taskId, { attemptSeq: 2, text: "我先记下来", syncedAt: null });
    assert.deepEqual(store.pendingSync("peer-1").map((row) => row.taskId), [task.taskId]);
    assert.equal(store.get(task.taskId).reportSyncedAt, null);

    // leader 推来的记录里没有 report → 本地草稿必须活着，等下一次重发
    const merged = store.merge([
      {
        taskId: task.taskId,
        workGroupId: "wg",
        assigneePeerId: "peer-1",
        title: "t",
        instruction: "i",
        status: "running",
        attemptSeq: 2,
        createdAt: task.createdAt,
        updatedAt: "2026-01-01T00:00:00.000Z",
        report: null,
        corrections: [{ at: "2026-01-01T00:00:00.000Z", text: "改走 B 方案" }],
      },
    ]);
    assert.equal(merged.merged, 1);
    const afterMerge = store.get(task.taskId);
    assert.equal(afterMerge.report.text, "我先记下来", "没送达的复命不能被 leader 的空值冲掉");
    assert.equal(afterMerge.reportSyncedAt, null);

    store.markReportSynced(task.taskId, "2026-01-02T00:00:00.000Z");
    assert.deepEqual(store.pendingSync("peer-1"), []);

    // leader 推来的记录说 reported → 镜像跟着走，且视为已送达
    store.merge([
      {
        taskId: task.taskId,
        workGroupId: "wg",
        assigneePeerId: "peer-1",
        title: "t",
        instruction: "i",
        status: "reported",
        attemptSeq: 2,
        createdAt: task.createdAt,
        updatedAt: "2026-01-03T00:00:00.000Z",
        report: { at: "2026-01-03T00:00:00.000Z", text: "leader 说收到了" },
      },
    ]);
    const final = store.get(task.taskId);
    assert.equal(final.status, "reported");
    assert.equal(final.report.text, "leader 说收到了");
    assert.equal(typeof final.reportSyncedAt, "string");
  } finally {
    removeDir(stateDir);
  }
});

test("merge 的草稿保护只属于草稿所属的 attempt：leader 推进越过即丢弃，未越过照旧保护", () => {
  const stateDir = tempStateDir("merge-draft-round");
  try {
    let clock = 1_780_000_000_000;
    const store = createTaskStore({ stateDir, now: () => clock });
    const { task } = store.create({
      workGroupId: "wg",
      assigneePeerId: "peer-1",
      title: "t",
      instruction: "i",
      status: "assigned",
    });
    const push = (attemptSeq, status) =>
      store.merge([
        {
          taskId: task.taskId,
          workGroupId: "wg",
          assigneePeerId: "peer-1",
          title: "t",
          instruction: "i",
          status,
          attemptSeq,
          createdAt: task.createdAt,
          updatedAt: "2026-01-01T00:00:00.000Z",
          report: null,
        },
      ]);
    const draft = (attemptSeq) => {
      store.setReport(task.taskId, { attemptSeq, text: "没送达的复命", syncedAt: null });
    };

    // 草稿属于 attempt 1，leader 也还在 attempt 1 → 照旧保护（重发路径负责送达）
    draft(1);
    push(1, "assigned");
    let row = store.get(task.taskId);
    assert.equal(row.report.text, "没送达的复命", "同 attempt 的草稿不被 leader 的空值冲掉");
    assert.equal(row.status, "reported", "保草稿时保持本地已复命的状态");
    assert.equal(row.reportSyncedAt, null);
    assert.deepEqual(store.pendingSync("peer-1").map((entry) => entry.taskId), [task.taskId]);

    // leader 修正推进到 attempt 2 → attempt 1 的草稿重发注定 stale-attempt：丢弃，任务回 running
    push(2, "running");
    row = store.get(task.taskId);
    assert.equal(row.report, null, "越过草稿所属 attempt 的 correction 丢掉注定 stale 的草稿");
    assert.equal(row.reportedAtSeq, null);
    assert.equal(row.reportSyncedAt, null);
    assert.equal(row.status, "running", "新回合回到待办（纠正=重做）");
    assert.deepEqual(store.pendingSync("peer-1"), [], "不再有无望的重发欠账");

    // 新回合的草稿配新回合的推进：保护边界跟着 attemptSeq 走，不认任务一生
    clock += 60_000;
    draft(2);
    push(2, "running");
    row = store.get(task.taskId);
    assert.equal(row.report.text, "没送达的复命", "attempt 2 的草稿在 attempt 2 内照旧保护");
    push(3, "running");
    row = store.get(task.taskId);
    assert.equal(row.report, null, "attempt 3 一开，attempt 2 的草稿同样让位");
    assert.equal(row.status, "running");
  } finally {
    removeDir(stateDir);
  }
});

test("tasks.json 坏行被隔离，账本从空开始而不是抛错", () => {
  const stateDir = tempStateDir("corrupt");
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, TASKS_FILE_NAME);
    fs.writeFileSync(file, "{ not json", "utf8");
    const store = createTaskStore({ stateDir });
    assert.deepEqual(store.list(), []);
    assert.equal(fs.readdirSync(stateDir).some((name) => name.includes(".corrupt-")), true, "坏文件被改名隔离");
    store.create({ workGroupId: "wg", assigneePeerId: "p", title: "t", instruction: "i" });
    assert.equal(store.list().length, 1, "隔离之后账本还能继续用");
  } finally {
    removeDir(stateDir);
  }
});
