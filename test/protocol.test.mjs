import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  DEFAULT_PROTOCOL_VERSION,
  ERROR_CODES,
  LineFramer,
  SERVER_NAME,
  SERVER_VERSION,
  TOOLS,
  buildInitializeResult,
  callTool,
  decodeLine,
  encodeFrame,
  handleMessage,
  makeError,
  makeResult,
} from "../mcp/protocol.mjs";

// Fake tool context: the real one is built by mcp/server.mjs from lib/identity.mjs +
// lib/chat-store.mjs. stateDir is set to an absolute Windows path on purpose — the payload
// must never contain it.
function testContext() {
  const identity = {
    instanceId: "11111111-1111-4111-8111-111111111111",
    runId: "22222222-2222-4222-8222-222222222222",
    displayName: "tester",
    stateDir: "C:\\Users\\tester\\.lan-peer-mcp",
    stateDirExists: true,
  };
  const chatStore = {
    append: () => ({
      id: "00000000-0000-4000-8000-000000000001",
      at: "2026-01-01T00:00:00.000Z",
      total: 1,
    }),
    stats: () => ({ total: 1, lastAt: "2026-01-01T00:00:00.000Z", badLines: 0 }),
  };
  return { identity, chatStore, protocolVersion: "2025-11-25" };
}

test("encodeFrame emits exactly one LF-terminated line and round-trips", () => {
  const frame = encodeFrame({ jsonrpc: "2.0", id: 1, method: "ping" });
  assert.ok(frame.endsWith("\n"));
  assert.equal(frame.split("\n").length, 2);
  assert.equal(frame.includes("\r"), false);
  assert.deepEqual(decodeLine(frame.slice(0, -1)), { jsonrpc: "2.0", id: 1, method: "ping" });
});

test("decodeLine tolerates a trailing CR and rejects unparseable text", () => {
  assert.deepEqual(decodeLine('{"id":7}\r'), { id: 7 });
  assert.throws(() => decodeLine("{ not json"), SyntaxError);
  assert.throws(() => decodeLine(""), SyntaxError);
});

test("LineFramer splits chunks on LF across boundaries and flushes the tail", () => {
  const framer = new LineFramer();
  assert.deepEqual(framer.push('{"a":1}\n{"b"'), ['{"a":1}']);
  assert.deepEqual(framer.push(':2}\r\n{"c":3}'), ['{"b":2}']);
  assert.deepEqual(framer.flush(), ['{"c":3}']);
  assert.deepEqual(framer.flush(), []);
});

test("makeResult / makeError build JSON-RPC 2.0 envelopes", () => {
  assert.deepEqual(makeResult(3, { ok: true }), { jsonrpc: "2.0", id: 3, result: { ok: true } });
  assert.deepEqual(makeError(4, -32601, "nope"), {
    jsonrpc: "2.0",
    id: 4,
    error: { code: -32601, message: "nope" },
  });
  assert.equal(makeError(null, -32700, "bad").id, null);
});

test("buildInitializeResult echoes the requested version, else defaults", () => {
  const echoed = buildInitializeResult("2026-07-28");
  assert.equal(echoed.protocolVersion, "2026-07-28");
  assert.deepEqual(echoed.capabilities, { tools: {} });
  assert.deepEqual(echoed.serverInfo, { name: SERVER_NAME, version: SERVER_VERSION });

  assert.equal(buildInitializeResult(undefined).protocolVersion, DEFAULT_PROTOCOL_VERSION);
  assert.equal(buildInitializeResult("").protocolVersion, DEFAULT_PROTOCOL_VERSION);
  assert.equal(buildInitializeResult(42).protocolVersion, DEFAULT_PROTOCOL_VERSION);
});

test("SERVER_VERSION 单源：与 package.json 的 version 相等（升版只动 package.json）", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(SERVER_VERSION, pkg.version, "版本号单一来源：SERVER_VERSION 必须等于 package.json 的 version");
  assert.notEqual(SERVER_VERSION, "unknown", "本仓库内 package.json 永远可读，不允许落到 unknown 回退");
});

// 工具表在 M6 扩到二十个（M5 的十七条 + wg_leave / wg_disband / wg_transfer_leader），M11 又加了
// wg_invite_code（PLAN §6.6，对既有组重发一次性配对码），M7 再加 wg_panel（PLAN §6.1，本地只读
// Web 看板的取址工具），M13 加 wg_groups / wg_use（PLAN §6.7 单实例多组的工具面），断言仍是
// **精确相等**，只是列表随里程碑增长：新增工具必须显式写进这里，不会被 "包含" 之类的宽松比较放过。
test("TOOLS is the exact tool table: twenty-five named tools with object inputSchema", () => {
  assert.ok(Array.isArray(TOOLS));
  assert.deepEqual(
    TOOLS.map((tool) => tool.name),
    [
      "wg_status",
      "wg_groups",
      "wg_use",
      "wg_chat",
      "wg_create",
      "wg_invite",
      "wg_invite_code",
      "wg_approve",
      "wg_join",
      "wg_spawn",
      "wg_interrupt",
      "wg_correct",
      "wg_tasks",
      "wg_report",
      "wg_register_resource",
      "wg_resources",
      "wg_request_resource",
      "wg_revoke_resource",
      "wg_catalog",
      "wg_summary",
      "wg_stage_close",
      "wg_leave",
      "wg_disband",
      "wg_transfer_leader",
      "wg_panel",
    ],
  );
  assert.equal(new Set(TOOLS.map((tool) => tool.name)).size, TOOLS.length);
  for (const tool of TOOLS) {
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.description.length > 0);
    assert.equal(tool.inputSchema.type, "object");
  }
  const chat = TOOLS.find((tool) => tool.name === "wg_chat");
  assert.deepEqual(chat.inputSchema.required, ["text"]);
  assert.equal(chat.inputSchema.properties.text.type, "string");
  assert.deepEqual(TOOLS.find((tool) => tool.name === "wg_status").inputSchema.required, undefined);
});

test("callTool: wg_status returns the real identity as JSON text, without any path", () => {
  const ctx = testContext();
  const result = callTool("wg_status", {}, ctx);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  const text = result.content[0].text;
  const payload = JSON.parse(text);
  assert.equal(payload.ok, true);
  assert.equal(payload.identity.role, "unassigned");
  assert.equal(payload.identity.workGroupId, null);
  assert.equal(payload.identity.instanceId, ctx.identity.instanceId);
  assert.equal(payload.identity.runId, ctx.identity.runId);
  assert.equal(payload.identity.displayName, "tester");
  assert.equal(payload.server.name, SERVER_NAME);
  assert.equal(payload.server.protocolVersion, "2025-11-25");
  assert.deepEqual(payload.stateDir, { exists: true });
  assert.deepEqual(payload.chat, { total: 1, lastAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(/^[A-Z]:\\/m.test(text), false, "an absolute path leaked into wg_status");
  assert.equal(text.includes("C:\\Users"), false);
  assert.equal(text.includes(ctx.identity.stateDir), false);
  assert.throws(() => callTool("wg_status", {}, null), /identity runtime is not initialized/);
});

test("callTool: wg_chat stores the text locally, rejects a missing text", () => {
  const ctx = testContext();
  const stored = JSON.parse(callTool("wg_chat", { text: "hello 工作组" }, ctx).content[0].text);
  assert.deepEqual(stored, {
    ok: true,
    stored: true,
    id: "00000000-0000-4000-8000-000000000001",
    at: "2026-01-01T00:00:00.000Z",
    total: 1,
  });
  assert.throws(() => callTool("wg_chat", {}, ctx), /text/);
  assert.throws(() => callTool("wg_chat", { text: 5 }, ctx), /text/);
});

test("handleMessage: initialize / ping / tools/list", () => {
  const init = handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {} },
  });
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, "2025-11-25");

  assert.deepEqual(handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" }), {
    jsonrpc: "2.0",
    id: 2,
    result: {},
  });

  const listed = handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), [
    "wg_status",
    "wg_groups",
    "wg_use",
    "wg_chat",
    "wg_create",
    "wg_invite",
    "wg_invite_code",
    "wg_approve",
    "wg_join",
    "wg_spawn",
    "wg_interrupt",
    "wg_correct",
    "wg_tasks",
    "wg_report",
    "wg_register_resource",
    "wg_resources",
    "wg_request_resource",
    "wg_revoke_resource",
    "wg_catalog",
    "wg_summary",
    "wg_stage_close",
    "wg_leave",
    "wg_disband",
    "wg_transfer_leader",
    "wg_panel",
  ]);
});

test("handleMessage: tools/call dispatch and -32602 for an unknown tool", () => {
  const ok = handleMessage(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "wg_status", arguments: {} },
    },
    testContext(),
  );
  assert.equal(JSON.parse(ok.result.content[0].text).ok, true);

  const unknown = handleMessage({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "wg_nope", arguments: {} },
  });
  assert.equal(unknown.error.code, ERROR_CODES.INVALID_PARAMS);
  assert.equal(unknown.error.code, -32602);
  assert.equal(unknown.id, 6);
});

test("handleMessage: notifications get no response, unknown methods get -32601", () => {
  assert.equal(handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal(handleMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} }), null);

  const unknown = handleMessage({ jsonrpc: "2.0", id: 9, method: "wg/teleport" });
  assert.equal(unknown.error.code, ERROR_CODES.METHOD_NOT_FOUND);
  assert.equal(unknown.error.code, -32601);

  const notObject = handleMessage([1, 2, 3]);
  assert.equal(notObject.error.code, ERROR_CODES.INVALID_REQUEST);
});
