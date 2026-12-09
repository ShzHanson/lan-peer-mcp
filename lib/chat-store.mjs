// Local work-group chat log: append-only jsonl under <stateDir>/wg-chat.jsonl.
// Bad lines are tolerated on read (skipped and counted). Message text never reaches stderr.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ensureDir0700 } from "./identity.mjs";

export const CHAT_FILE_NAME = "wg-chat.jsonl";
export const CHAT_MAX_TEXT_CHARS = 4000;

export class ChatStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ChatStoreError";
    this.code = code;
  }
}

export function charLength(text) {
  return [...text].length;
}

function isRecord(value) {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.ts === "string" &&
    value.ts.length > 0 &&
    typeof value.text === "string" &&
    Boolean(value.from) &&
    typeof value.from === "object" &&
    typeof value.from.instanceId === "string" &&
    typeof value.from.runId === "string"
  );
}

export function createChatStore({ stateDir } = {}) {
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new ChatStoreError("no-state-dir", "chat store needs a stateDir");
  }
  const file = path.join(stateDir, CHAT_FILE_NAME);

  function readAll() {
    ensureDir0700(stateDir);
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return { records: [], total: 0, lastAt: null, badLines: 0 };
      throw err;
    }
    const records = [];
    let badLines = 0;
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        badLines += 1;
        continue;
      }
      if (!isRecord(parsed)) {
        badLines += 1;
        continue;
      }
      records.push(parsed);
    }
    return {
      records,
      total: records.length,
      lastAt: records.length > 0 ? records[records.length - 1].ts : null,
      badLines,
    };
  }

  function stats() {
    const { total, lastAt, badLines } = readAll();
    return { total, lastAt, badLines };
  }

  function append({ text, from } = {}) {
    if (typeof text !== "string") {
      throw new ChatStoreError("bad-text", "wg_chat requires a string 'text' parameter");
    }
    if (text.trim() === "") {
      throw new ChatStoreError("empty-text", "wg_chat text must not be empty");
    }
    const length = charLength(text);
    if (length > CHAT_MAX_TEXT_CHARS) {
      throw new ChatStoreError(
        "text-too-long",
        `wg_chat text is ${length} characters; the limit is ${CHAT_MAX_TEXT_CHARS}`,
      );
    }
    if (
      !from ||
      typeof from !== "object" ||
      typeof from.instanceId !== "string" ||
      typeof from.runId !== "string"
    ) {
      throw new ChatStoreError("bad-from", "chat store needs { instanceId, runId } from the sender");
    }

    ensureDir0700(stateDir);
    const record = {
      id: randomUUID(),
      ts: new Date().toISOString(),
      from: { instanceId: from.instanceId, runId: from.runId },
      text,
    };
    const existed = fs.existsSync(file);
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    if (!existed) {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        /* Windows 不实现 POSIX 位：尽力而为 */
      }
    }
    const { total } = readAll();
    return { id: record.id, at: record.ts, total };
  }

  return { append, stats };
}
