import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { CHAT_FILE_NAME, CHAT_MAX_TEXT_CHARS, createChatStore } from "../lib/chat-store.mjs";

const SENDER = Object.freeze({
  instanceId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
});

function tempStateDir(label) {
  return path.join(os.tmpdir(), `lan-peer-mcp-${label}-${randomUUID()}`);
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

function readLines(stateDir) {
  return fs
    .readFileSync(path.join(stateDir, CHAT_FILE_NAME), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
}

test("append writes one jsonl record and reports id/at/total", () => {
  const stateDir = tempStateDir("chat-append");
  try {
    const store = createChatStore({ stateDir });
    const stored = store.append({ text: "hello 工作组", from: SENDER });

    assert.equal(stored.total, 1);
    assert.equal(Number.isNaN(Date.parse(stored.at)), false);

    const lines = readLines(stateDir);
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0]);
    assert.deepEqual(Object.keys(record).sort(), ["from", "id", "text", "ts"]);
    assert.equal(record.id, stored.id);
    assert.equal(record.ts, stored.at);
    assert.equal(record.text, "hello 工作组");
    assert.deepEqual(record.from, SENDER);

    const second = store.append({ text: "second", from: SENDER });
    assert.equal(second.total, 2);
    assert.equal(readLines(stateDir).length, 2);
  } finally {
    removeDir(stateDir);
  }
});

test("text over the 4000-character limit is rejected and nothing is written", () => {
  const stateDir = tempStateDir("chat-too-long");
  try {
    const store = createChatStore({ stateDir });
    const tooLong = "a".repeat(CHAT_MAX_TEXT_CHARS + 1);

    assert.throws(() => store.append({ text: tooLong, from: SENDER }), /limit is 4000/);
    assert.equal(fs.existsSync(path.join(stateDir, CHAT_FILE_NAME)), false);
    assert.equal(store.stats().total, 0);
    assert.throws(() => store.append({ text: "   ", from: SENDER }), /empty/);
    assert.throws(() => store.append({ text: 5, from: SENDER }), /text/);
  } finally {
    removeDir(stateDir);
  }
});

test("exactly 4000 characters is accepted", () => {
  const stateDir = tempStateDir("chat-limit-ok");
  try {
    const store = createChatStore({ stateDir });
    const exact = "a".repeat(CHAT_MAX_TEXT_CHARS);
    const stored = store.append({ text: exact, from: SENDER });
    assert.equal(stored.total, 1);
    assert.equal(JSON.parse(readLines(stateDir)[0]).text, exact);
  } finally {
    removeDir(stateDir);
  }
});

test("bad lines are skipped and counted, good records survive", () => {
  const stateDir = tempStateDir("chat-bad-lines");
  try {
    const store = createChatStore({ stateDir });
    store.append({ text: "one", from: SENDER });
    const two = store.append({ text: "two", from: SENDER });

    fs.appendFileSync(path.join(stateDir, CHAT_FILE_NAME), "{ not json at all\n");
    fs.appendFileSync(path.join(stateDir, CHAT_FILE_NAME), `${JSON.stringify({ id: "only-an-id" })}\n`);
    fs.appendFileSync(path.join(stateDir, CHAT_FILE_NAME), "\n");

    const stats = store.stats();
    assert.equal(stats.total, 2);
    assert.equal(stats.badLines, 2);
    assert.equal(stats.lastAt, two.at);

    const after = store.append({ text: "three", from: SENDER });
    assert.equal(after.total, 3);
  } finally {
    removeDir(stateDir);
  }
});

test("stats on a fresh store is empty, and lastAt follows the newest record", () => {
  const stateDir = tempStateDir("chat-stats");
  try {
    const store = createChatStore({ stateDir });
    assert.deepEqual(store.stats(), { total: 0, lastAt: null, badLines: 0 });

    const first = store.append({ text: "one", from: SENDER });
    assert.equal(store.stats().lastAt, first.at);
    const second = store.append({ text: "two", from: SENDER });
    assert.deepEqual(store.stats(), { total: 2, lastAt: second.at, badLines: 0 });
  } finally {
    removeDir(stateDir);
  }
});
