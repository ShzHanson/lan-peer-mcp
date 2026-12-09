// M5 human-facing summary (PLAN §4 wg_summary): a DETERMINISTIC text list built from this
// machine's state only — wg.json, tasks.json, resources-index.json and the member heartbeats
// already folded into wg.json. No model call, no clock read, no network: the same state must
// print byte-identical text, which is what the M5 acceptance case pins down.
//
// Everything that reaches the text is metadata. Task instruction / report bodies are NEVER
// copied here (they are counted, not quoted), so a summary cannot leak a body, a path or a
// token even by accident — see the NO_PATH case in test/summary.test.mjs.

export const SUMMARY_STATUS_ORDER = Object.freeze([
  "pending",
  "assigned",
  "running",
  "reported",
  "interrupted",
  "done",
]);

/** Bumped only if the text layout changes: it is part of what "same state, same text" means. */
export const SUMMARY_FORMAT_VERSION = 1;

function dash(value) {
  if (value === null || value === undefined) return "-";
  const text = String(value);
  return text === "" ? "-" : text;
}

function statusCounts(tasks) {
  const counts = {};
  for (const status of SUMMARY_STATUS_ORDER) counts[status] = 0;
  for (const task of tasks) {
    if (Object.hasOwn(counts, task.status)) counts[task.status] += 1;
  }
  return counts;
}

function countsLine(counts) {
  return SUMMARY_STATUS_ORDER.map((status) => status + "=" + counts[status]).join(" ");
}

function stampOf(value) {
  if (typeof value !== "string" || value === "") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Newest timestamp the state itself carries. Never "now": a clock read would break determinism. */
function lastActivityOf({ members, raw, tasks }) {
  const candidates = [];
  for (const member of members) candidates.push(stampOf(member.lastSeenAt));
  candidates.push(stampOf(raw?.leader?.lastSeenAt));
  candidates.push(stampOf(raw?.currentStage?.setAt));
  for (const task of tasks) candidates.push(stampOf(task.updatedAt));
  let newest = null;
  for (const value of candidates) {
    if (value === null) continue;
    if (newest === null || value > newest) newest = value;
  }
  return newest === null ? null : new Date(newest).toISOString();
}

/**
 * One computation → both faces: summaryText (what a human reads) and stats (the same numbers,
 * structured). They are built in this function together on purpose: two separate walks could
 * disagree, and then the human summary would be lying about the ledger.
 */
export function buildSummary({ view, raw = null, tasks = [], resources = [] } = {}) {
  const members = (view?.members ?? []).map((member) => ({
    peerId: member.peerId,
    name: member.name,
    status: member.status,
    lastSeenAt: member.lastSeenAt ?? null,
  }));

  const active = tasks.filter((task) => task.archived !== true);
  const archived = tasks.length - active.length;
  const byStatus = statusCounts(active);

  // Leader's own view: one row per member (joinedAt order, as in wg.json), plus any assignee
  // the member table no longer holds — sorted by peerId so the text never depends on map order.
  const known = new Map(members.map((member) => [member.peerId, member.name]));
  const extra = [...new Set(active.map((task) => task.assigneePeerId))]
    .filter((peerId) => !known.has(peerId))
    .sort((a, b) => String(a).localeCompare(String(b)));
  const assignees = [
    ...members.map((member) => ({ peerId: member.peerId, name: member.name })),
    ...extra.map((peerId) => ({ peerId, name: null })),
  ];
  const byMember = assignees.map((entry) => {
    const mine = active.filter((task) => task.assigneePeerId === entry.peerId);
    return {
      peerId: entry.peerId,
      name: entry.name,
      total: mine.length,
      ...statusCounts(mine),
    };
  });

  const resourceCount = resources.length;
  const resourceBytes = resources.reduce(
    (sum, entry) => sum + (Number.isInteger(entry.bytes) ? entry.bytes : 0),
    0,
  );
  const pendingApprovals = members.filter((member) => member.status === "pending").length;
  const currentStage = raw?.currentStage
    ? { index: raw.currentStage.index, name: raw.currentStage.name }
    : null;
  const lastActivityAt = lastActivityOf({ members, raw, tasks: active });

  const stats = {
    formatVersion: SUMMARY_FORMAT_VERSION,
    workGroup: {
      workGroupId: view?.workGroupId ?? null,
      projectName: view?.projectName ?? null,
      role: view?.role ?? null,
      currentStage,
    },
    memberCount: members.length,
    members,
    pendingApprovals,
    tasks: {
      total: active.length,
      archived,
      byStatus,
      byMember,
    },
    resources: { count: resourceCount, totalBytes: resourceBytes },
    lastActivityAt,
  };

  const lines = [];
  lines.push("== workgroup ==");
  lines.push("name: " + dash(stats.workGroup.projectName));
  lines.push("id: " + dash(stats.workGroup.workGroupId));
  lines.push("role: " + dash(stats.workGroup.role));
  lines.push(
    "stage: " +
      (currentStage === null ? "-" : currentStage.index + "-" + dash(currentStage.name)),
  );
  // The three group-level numbers a human wants at a glance, in a fixed order.
  lines.push("members: " + stats.memberCount + "  pendingApprovals: " + pendingApprovals);
  lines.push("== members ==");
  if (members.length === 0) lines.push("-");
  for (const member of members) {
    lines.push(
      "- " + dash(member.name) + " (" + dash(member.peerId) + "): " + dash(member.status) +
        " lastSeenAt=" + dash(member.lastSeenAt),
    );
  }
  lines.push("== tasks ==");
  lines.push("total=" + stats.tasks.total + " " + countsLine(byStatus) + " archived=" + archived);
  if (byMember.length === 0) lines.push("-");
  for (const row of byMember) {
    lines.push(
      "- " + dash(row.name) + " (" + dash(row.peerId) + "): total=" + row.total + " " + countsLine(row),
    );
  }
  lines.push("== resources ==");
  lines.push("count=" + resourceCount + " totalBytes=" + resourceBytes);
  lines.push("== last activity ==");
  lines.push("at=" + dash(lastActivityAt));

  return { summaryText: lines.join("\n"), stats };
}

/** M5.1: a closed stage's summary is remembered on the leader and replayed to late members. */
export const STAGE_SUMMARY_MAX_BYTES = 4 * 1024;
export const STAGE_SUMMARY_TRUNCATION_MARK = "…(truncated)";

/**
 * Keep a remembered stage summary inside its byte budget. Byte-based on purpose: the number is a
 * storage limit, not a display limit, so a Chinese stage name costs what it costs on disk. The
 * cut never splits a UTF-8 sequence (a half code point would decode as U+FFFD on the other side).
 */
export function clampStageSummary(text, maxBytes = STAGE_SUMMARY_MAX_BYTES) {
  const source = typeof text === "string" ? text : "";
  if (Buffer.byteLength(source, "utf8") <= maxBytes) return source;
  const mark = STAGE_SUMMARY_TRUNCATION_MARK;
  const room = Math.max(0, maxBytes - Buffer.byteLength(mark, "utf8"));
  const buffer = Buffer.from(source, "utf8");
  let cut = Math.min(room, buffer.length);
  // Walk back to a code point boundary: continuation bytes are 0b10xxxxxx.
  while (cut > 0 && (buffer[cut] & 0xc0) === 0x80) cut -= 1;
  return buffer.subarray(0, cut).toString("utf8") + mark;
}

/**
 * Stage-close summary (wg_stage_close): one string, built once from the stage facts. The same
 * string is pushed to every member and returned to the leader, so the two can never differ.
 * Per-member delivery lives in the tool payload (delivery[]), not here: the text is written
 * before the broadcast and must stay byte-identical to what the members received.
 */
export function buildStageSummary({
  index,
  name,
  nextStage = null,
  archivedTasks = 0,
  remainingTasks = 0,
} = {}) {
  const lines = [];
  lines.push("== stage closed ==");
  lines.push("stage: " + dash(index) + "-" + dash(name));
  lines.push("next: " + dash(nextStage));
  lines.push("archivedTasks: " + archivedTasks + "  remainingTasks: " + remainingTasks);
  return lines.join("\n");
}
