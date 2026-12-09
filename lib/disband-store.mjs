// M6: the end of a work group's life. Two files, both private to this module's callers:
//   <stateDir>/disbanded/<workGroupId>.json — the leader's packed snapshot (wg.json + tasks.json +
//     resources-index.json) written BEFORE anything is cleared, so a disband is never a data loss;
//   <stateDir>/disbanded.json             — one line on every machine that was disbanded
//     ({ version, lastDisbanded: { workGroupId, at } }), kept beside the deleted wg.json so
//     wg_status can still answer "which group did this machine lose, and when".
// Paths never leave this module: the tool face reports counts and ids, never a file name.

import fs from "node:fs";
import path from "node:path";

import { ensureDir0700, writeJson0600 } from "./identity.mjs";

export const DISBANDED_DIR_NAME = "disbanded";
export const DISBANDED_FILE_NAME = "disbanded.json";

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** A workGroupId is a UUID, but it also arrives from a hand-edited wg.json: never trust it in a path. */
function safeName(workGroupId) {
  const text = String(workGroupId ?? "").replace(/[^0-9a-zA-Z._-]/g, "-").replace(/^\.+/, "");
  return text === "" ? "workgroup" : text.slice(0, 128);
}

function count(value) {
  if (Array.isArray(value)) return value.length;
  if (isObject(value)) return Object.keys(value).length;
  return 0;
}

export function createDisbandStore({ stateDir, now = Date.now } = {}) {
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("disband store needs a stateDir");
  }
  const dir = path.join(stateDir, DISBANDED_DIR_NAME);
  const recordFile = path.join(stateDir, DISBANDED_FILE_NAME);

  /**
   * Leader side: pack the three ledgers into one 0600 file named after the group, and report what
   * went in as counts (tasks / resources / members) — the descriptor is what travels, not the path.
   */
  function snapshot({ workGroupId, projectName = "", workGroup = null, tasks = [], resources = [], at = null } = {}) {
    const stamp = typeof at === "string" && at !== "" ? at : iso(now());
    const file = path.join(dir, `${safeName(workGroupId)}.json`);
    ensureDir0700(dir);
    writeJson0600(file, {
      version: 1,
      workGroupId: String(workGroupId ?? ""),
      projectName: typeof projectName === "string" ? projectName : "",
      disbandedAt: stamp,
      workGroup: isObject(workGroup) ? workGroup : null,
      tasks: Array.isArray(tasks) ? tasks : [],
      resources: Array.isArray(resources) ? resources : [],
    });
    return {
      workGroupId: String(workGroupId ?? ""),
      projectName: typeof projectName === "string" ? projectName : "",
      disbandedAt: stamp,
      tasks: count(tasks),
      resources: count(resources),
      members: isObject(workGroup?.members) ? count(workGroup.members) : 0,
    };
  }

  /** Every machine that lost a group keeps this one line: it outlives wg.json. */
  function record({ workGroupId, at = null } = {}) {
    const stamp = typeof at === "string" && at !== "" ? at : iso(now());
    const lastDisbanded = { workGroupId: String(workGroupId ?? ""), at: stamp };
    ensureDir0700(stateDir);
    writeJson0600(recordFile, { version: 1, lastDisbanded });
    return lastDisbanded;
  }

  /** wg_status reads this: null when this machine was never disbanded. */
  function last() {
    let raw;
    try {
      raw = fs.readFileSync(recordFile, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const record = parsed?.lastDisbanded;
    if (!isObject(record) || typeof record.workGroupId !== "string" || record.workGroupId === "") return null;
    return {
      workGroupId: record.workGroupId,
      at: typeof record.at === "string" && record.at !== "" ? record.at : null,
    };
  }

  /** The packed snapshot of one group, or null when this leader never disbanded that group. */
  function snapshotFile(workGroupId) {
    const file = path.join(dir, `${safeName(workGroupId)}.json`);
    return fs.existsSync(file) ? file : null;
  }

  return { dir, recordFile, snapshot, record, last, snapshotFile };
}
