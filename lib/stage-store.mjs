// M5 stage bookkeeping. Leader side: one snapshot per closed stage under
// <stateDir>/stages/<n>-<name>.json (0600, n increments), which is the group's history.
// Member side: one appended line per stage announcement in <stateDir>/stages.jsonl, which is
// what wg_status.lastStage reads. Paths stay inside this module: the tool face reports the
// index and the name, never a file.
//
// M5.1: a member that was offline during wg_stage_close learns the stage from its heartbeat
// instead (POST /v1/wg/heartbeat carries it back). That path is append-once by index — the same
// heartbeat repeating must never grow the trail — and the summary text is kept in a sibling
// <stateDir>/stages/<n>-<slug>.txt so the line stays one short row.
//
// The stage name is human text (a Chinese stage name is fine); only the FILE name is slugged,
// because a name with a separator or ".." must never become part of a path.

import fs from "node:fs";
import path from "node:path";

import { ensureDir0700, writeJson0600 } from "./identity.mjs";
import { STAGE_NAME_MAX_CHARS } from "./workgroup.mjs";

export const STAGES_DIR_NAME = "stages";
export const STAGES_LOG_FILE_NAME = "stages.jsonl";
export const STAGE_SUMMARY_MAX_CHARS = 8_000;
export const SNAPSHOT_PATTERN = /^(\d+)-([0-9a-zA-Z._-]*)\.json$/;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** File-name form of a stage name: printable ASCII kept, everything else folded to "-". */
export function slugFor(name) {
  const slug = String(name ?? "")
    .replace(/[^0-9a-zA-Z._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.-]+|[.-]+$/g, "");
  return slug === "" ? "stage" : slug.slice(0, STAGE_NAME_MAX_CHARS);
}

export function assertStageName(name, label = "stage name") {
  if (typeof name !== "string" || name.trim() === "") {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  if ([...name].length > STAGE_NAME_MAX_CHARS) {
    throw new TypeError(`${label} is limited to ${STAGE_NAME_MAX_CHARS} characters`);
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new TypeError(`${label} must not contain control characters`);
  }
  return name.trim();
}

export function createStageStore({ stateDir, now = Date.now } = {}) {
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("stage store needs a stateDir");
  }
  const dir = path.join(stateDir, STAGES_DIR_NAME);
  const logFile = path.join(stateDir, STAGES_LOG_FILE_NAME);

  function snapshotFiles() {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (err?.code === "ENOENT") return [];
      throw err;
    }
    const out = [];
    for (const entry of names) {
      const match = SNAPSHOT_PATTERN.exec(entry);
      if (!match) continue;
      const index = Number(match[1]);
      if (!Number.isInteger(index) || index <= 0) continue;
      out.push({ index, file: path.join(dir, entry) });
    }
    return out.sort((a, b) => a.index - b.index);
  }

  /** n increments: the next snapshot never overwrites an earlier stage. */
  function nextIndex() {
    const fromDisk = snapshotFiles().reduce((max, entry) => (entry.index > max ? entry.index : max), 0);
    const fromLog = last()?.index ?? 0;
    return Math.max(fromDisk, fromLog) + 1;
  }

  function snapshot({ name, index = null, data } = {}) {
    const clean = assertStageName(name);
    const at = Number.isInteger(index) && index > 0 ? index : nextIndex();
    const file = path.join(dir, `${at}-${slugFor(clean)}.json`);
    ensureDir0700(dir);
    writeJson0600(file, {
      version: 1,
      index: at,
      name: clean,
      ...(isObject(data) ? data : {}),
    });
    return { index: at, name: clean, file };
  }

  /** Member side: the leader announced a stage. Append-only, one line per announcement. */
  function append(record = {}) {
    ensureDir0700(stateDir);
    const line = `${JSON.stringify({ at: iso(now()), ...record })}\n`;
    fs.appendFileSync(logFile, line, { mode: 0o600 });
    try {
      fs.chmodSync(logFile, 0o600);
    } catch {
      /* Windows keeps no POSIX bits */
    }
    return record;
  }

  /** Every well-formed announcement, oldest first; a corrupt line is skipped, never fatal. */
  function records() {
    let raw;
    try {
      raw = fs.readFileSync(logFile, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return [];
      throw err;
    }
    const out = [];
    for (const line of raw.split("\n")) {
      const text = line.trim();
      if (text === "") continue;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      if (!isObject(parsed) || !Number.isInteger(parsed.index) || typeof parsed.name !== "string") continue;
      out.push(parsed);
    }
    return out;
  }

  /** Last well-formed announcement; a corrupt line is skipped instead of failing the view. */
  function last() {
    const all = records();
    if (all.length === 0) return null;
    const parsed = all[all.length - 1];
    return {
      index: parsed.index,
      name: parsed.name,
      // A replayed stage carries closedAt instead of at: either is "when this stage closed".
      at:
        typeof parsed.at === "string"
          ? parsed.at
          : typeof parsed.closedAt === "string"
            ? parsed.closedAt
            : null,
      workGroupId: typeof parsed.workGroupId === "string" ? parsed.workGroupId : null,
    };
  }

  /** M5.1: the member's highest known stage index — what a heartbeat sends as sinceStage. */
  function maxIndex() {
    return records().reduce((max, record) => (record.index > max ? record.index : max), 0);
  }

  function has(index) {
    return records().some((record) => record.index === index);
  }

  /**
   * M5.1 (member side): a stage the leader replayed on a heartbeat. Idempotent by index — the
   * second, third and hundredth heartbeat after the same close write nothing — and the summary
   * lands in <stateDir>/stages/<n>-<slug>.txt (0600) so stages.jsonl stays one short row per stage.
   */
  function replay({ index, name, closedAt = null, summaryText = null } = {}) {
    if (!Number.isInteger(index) || index <= 0) {
      throw new TypeError("a replayed stage needs a positive index");
    }
    const clean = assertStageName(name, "stage name");
    if (has(index)) return { appended: false, index, summaryFile: null };
    ensureDir0700(stateDir);
    const record = {
      index,
      name: clean,
      closedAt: typeof closedAt === "string" && closedAt !== "" ? closedAt : null,
    };
    fs.appendFileSync(logFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(logFile, 0o600);
    } catch {
      /* Windows keeps no POSIX bits */
    }
    let summaryFile = null;
    if (typeof summaryText === "string" && summaryText !== "") {
      ensureDir0700(dir);
      const file = path.join(dir, `${index}-${slugFor(clean)}.txt`);
      try {
        // "wx": an existing file is left alone — the first summary that landed wins.
        fs.writeFileSync(file, summaryText, { mode: 0o600, flag: "wx" });
        try {
          fs.chmodSync(file, 0o600);
        } catch {
          /* Windows keeps no POSIX bits */
        }
        summaryFile = file;
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
      }
    }
    return { appended: true, index, summaryFile };
  }

  function count() {
    return snapshotFiles().length;
  }

  return { dir, logFile, nextIndex, snapshot, append, replay, records, last, maxIndex, has, count, snapshotFiles };
}
