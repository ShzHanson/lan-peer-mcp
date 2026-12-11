// M9 验收用例（PLAN §6.3）：app-server 通道。
//
// 覆盖两半：
//   1. lib/zcode-app-server.mjs 这个 NDJSON 客户端本身 —— 帧配对、通知、服务端反向请求、超时、close；
//   2. lib/wake-runner.mjs 的 appserver 通道 —— 两个连续任务复用同一个 sessionId、回合失败不假装
//      成功、打断发 session/stop、超时收手、close 不留孤儿。
//
// 假子进程与真桩脚本都不联网、不花钱：协议帧是实测形状（见 scripts/m9-appserver-e2e.mjs 的真联调）。

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import {
  createWakeRunner,
  readWakeConfig,
  parseWakeModel,
  WAKE_ATTEMPT_LIMIT,
} from "../lib/wake-runner.mjs";
import {
  APPSERVER_ARGS,
  PROTOCOL,
  createAppServerClient,
} from "../lib/zcode-app-server.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];

function tempDir(label) {
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-m9-${label}-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* leftover tmp is harmless */
  }
}

const SPEC = {
  node: process.execPath,
  cli: "/fake/zcode.cjs",
  cwd: "/fake/workspace",
  channel: "appserver",
  model: { providerId: "deepseek", modelId: "deepseek-flash", options: { reasoningLevel: "high" } },
  timeoutMs: 5000,
  env: {},
};

/**
 * 一个假 app-server 子进程：stdin.write 收帧、stdout 是 EventEmitter。
 * frames 里留着客户端写过的每一帧，用例据此断言 create/send/stop 的次数。
 */
function fakeAppServer({ behavior = "ok", responseFor = (content, turn) => `收到:${content}#${turn}` } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const frames = [];
  const sessionId = "sess_fake_0001";
  let seq = 0;
  let turns = 0;
  const push = (frame) => child.stdout.emit("data", JSON.stringify(frame) + "\n");
  const reply = (id, result) => setImmediate(() => push({ id, result }));
  const event = (type, payload) => setImmediate(() => push({ method: PROTOCOL.sessionEvent, params: { sessionId, seq: ++seq, type, payload } }));

  child.frames = frames;
  child.sessionId = sessionId;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.emit("close", 0);
  };
  child.stdin = {
    write: (chunk) => {
      for (const line of String(chunk).split("\n")) {
        if (line.trim() === "") continue;
        const frame = JSON.parse(line);
        frames.push(frame);
        if (frame.method === undefined) continue;
        if (frame.method === PROTOCOL.sessionCreate) {
          reply(frame.id, { session: { sessionId }, projection: { sessionId: "unknown" } });
        } else if (frame.method === PROTOCOL.sessionSubscribe) {
          reply(frame.id, { sessionId, eventSeq: 0, events: [] });
        } else if (frame.method === PROTOCOL.sessionSetMode) {
          child.mode = frame.params.mode;
          reply(frame.id, { session: { sessionId, mode: frame.params.mode }, projection: { mode: frame.params.mode } });
        } else if (frame.method === PROTOCOL.sessionSend) {
          reply(frame.id, { accepted: true, sessionId });
          turns += 1;
          if (behavior === "ok") {
            event(PROTOCOL.turnCompleted, { response: responseFor(frame.params.content, turns), resultType: "success", tokenCount: 7, toolCallCount: 0 });
          } else if (behavior === "fail") {
            event(PROTOCOL.turnFailed, { error: { code: "invalid_model_request", message: "no model selected" }, turnPhase: "model_creation" });
          }
        } else if (frame.method === PROTOCOL.sessionStop) {
          reply(frame.id, { sessionId });
        } else {
          reply(frame.id, {});
        }
      }
      return true;
    },
    end: () => {},
  };
  // storage 就绪：让 whenReady 的宽限期立刻结束（否则每条用例白等 5 秒）。
  setImmediate(() => push({ method: PROTOCOL.storageState, params: { phase: "ready" } }));
  return child;
}

/** 一个跑在假子进程上的 runner：整轮只起"一个进程"，会话因此能活过两条任务。 */
function runnerWith(child, { spec = SPEC } = {}) {
  const runner = createWakeRunner({
    spec,
    clientFactory: (options) =>
      createAppServerClient({
        node: options.node,
        cli: options.cli,
        cwd: options.cwd,
        spawnImpl: () => child,
        log: () => {},
        onNotification: options.onNotification,
      }),
    log: () => {},
  });
  return { runner };
}

/** 真桩脚本：一个会说话的 app-server（协议形状照实测），记帧到 M9_STUB_LOG。 */
const STUB_SOURCE = String.raw`
import fs from "node:fs";
const logFile = process.env.M9_STUB_LOG;
const note = (line) => { if (logFile) fs.appendFileSync(logFile, line + "\n"); };
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const behavior = process.env.M9_STUB_BEHAVIOR || "ok";
let buf = "";
let sessionId = null;
let turns = 0;
setImmediate(() => write({ method: "startup/storageState", params: { phase: "ready" } }));
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim() === "") continue;
    const frame = JSON.parse(line);
    note(frame.method === undefined ? "response" : frame.method);
    if (frame.method === "session/create") {
      if (behavior === "nocreate") { write({ id: frame.id, error: { code: -32000, message: "no sessions for you" } }); continue; }
      sessionId = "sess_stub_0001";
      write({ id: frame.id, result: { session: { sessionId } } });
      continue;
    }
    if (frame.method === "session/subscribe") { write({ id: frame.id, result: { sessionId, eventSeq: 0, events: [] } }); continue; }
    if (frame.method === "session/send") {
      turns += 1;
      note("send:#" + turns + ":" + String(frame.params?.content ?? "").slice(0, 30) + ":model=" + JSON.stringify(frame.params?.modelSelection ?? null));
      write({ id: frame.id, result: { accepted: true, sessionId } });
      if (behavior === "silent") continue;
      if (behavior === "fail") {
        write({ method: "session/event", params: { sessionId, seq: turns, type: "turn.failed", payload: { error: { code: "invalid_model_request", message: "model config at D:\\secret\\models.cfg is not enabled" } } } });
        continue;
      }
      write({ method: "session/event", params: { sessionId, seq: turns, type: "turn.completed", payload: { response: "桩复命#" + turns, resultType: "success" } } });
      continue;
    }
    if (frame.method === "session/stop") { note("stop"); write({ id: frame.id, result: { sessionId } }); continue; }
    if (frame.id !== undefined) write({ id: frame.id, result: {} });
  }
});
process.stdin.on("end", () => process.exit(0));
`;

function writeStub(dir) {
  const file = path.join(dir, "fake-app-server.mjs");
  fs.writeFileSync(file, STUB_SOURCE, "utf8");
  return file;
}

async function startNode({ label, wake = null }) {
  const stateDir = tempDir(label);
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({ identity, stateDir, log: () => {}, wake, wakeIntervalMs: 0 });
  const peerServer = createPeerServer({
    identity,
    peerStore: wg.peerStore,
    pairCodeStore: wg.pairCodeStore,
    workGroupStore: wg.workGroup,
    taskStore: wg.taskStore,
    port: 0,
    host: "127.0.0.1",
    log: () => {},
  });
  const addr = await peerServer.listen();
  wg.setTransport({ listening: true, port: addr.port });
  return {
    stateDir,
    identity,
    wg,
    peerServer,
    url: `http://127.0.0.1:${addr.port}`,
    ctx: { ...wg.context(), chatStore: createChatStore({ stateDir }) },
    close: async () => {
      wg.waking.stop();
      wg.agent.stop();
      await peerServer.close();
      removeDir(stateDir);
    },
  };
}

async function tool(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return text === undefined ? null : JSON.parse(text);
}

async function groupOf(a, b) {
  const created = await tool(a, "wg_create", { projectName: "M9 app-server" });
  await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
  await tool(a, "wg_approve", { peerId: b.identity.instanceId });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 有界轮询（并行负载加固，2026-12-11）：deadline 内每 stepMs 查一次 predicate，拿到 true 立即
 * 返回；截止后返回 false —— 调用方继续往下走，让原有断言按事实失败（不吞错、不放宽任何断言）。
 * 背景：真桩是 spawn 出来的 node 子进程，全量 178 个测试文件并行时冷启动可超 150ms，固定
 * sleep 后一次性读日志/读状态是盲等 —— ⑪ 曾连续 3 次因「帧还没落日志」挂掉。
 */
async function waitFor(predicate, { timeoutMs = 5000, stepMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let hit = false;
    try {
      hit = (await predicate()) === true;
    } catch {
      hit = false;
    }
    if (hit) return true;
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
}

/** 真桩的帧日志（可能尚未创建、也可能正在追加）：读不到按空处理；轮询与断言共用这一个容错读法。 */
function stubLogLines(logFile) {
  try {
    return fs.readFileSync(logFile, "utf8").split("\n").filter((line) => line !== "");
  } catch {
    return [];
  }
}

test("① 帧配对与通知：响应按 id 配对、通知交给回调、错误响应结构化返回而不抛", async () => {
  const child = fakeAppServer();
  const notifications = [];
  const client = createAppServerClient({
    node: SPEC.node,
    cli: SPEC.cli,
    cwd: SPEC.cwd,
    spawnImpl: () => child,
    log: () => {},
    onNotification: (method, params) => notifications.push({ method, params }),
  });
  assert.deepEqual(client.start(), { ok: true });
  assert.deepEqual(APPSERVER_ARGS, ["app-server", "--stdio"], "起进程用的是 app-server --stdio");

  const created = await client.request(PROTOCOL.sessionCreate, { workspace: { workspacePath: "/ws", workspaceKey: "/ws" } });
  assert.equal(created.ok, true);
  assert.equal(created.result.session.sessionId, "sess_fake_0001");

  const reply = await client.request(PROTOCOL.sessionSubscribe, { sessionId: child.sessionId, deliveryKind: "desktop-continuous" });
  assert.equal(reply.ok, true);

  child.stdout.emit("data", JSON.stringify({ method: PROTOCOL.sessionEvent, params: { sessionId: child.sessionId, seq: 1, type: PROTOCOL.turnCompleted, payload: { response: "x" } } }) + "\n");
  await sleep(10);
  assert.equal(notifications.length >= 1, true, "通知进了回调");
  assert.equal(notifications.at(-1).params.type, PROTOCOL.turnCompleted);

  const bad = await (async () => {
    const pendingPromise = client.request("session/nope", {});
    const frame = child.frames.at(-1);
    child.stdout.emit("data", JSON.stringify({ id: frame.id, error: { code: -32601, message: "Method not found: session/nope" } }) + "\n");
    return pendingPromise;
  })();
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "rpc-error");
  assert.equal(bad.remoteCode, -32601);
  assert.match(bad.message, /Method not found/u);
  client.close();
});

test("② 超时与 close：没人回答按 timeout 结束；close 之后请求是 closed，子进程被关", async () => {
  const child = fakeAppServer();
  // 一个只收不回的 app-server：这正是"服务端卡住"的样子。
  child.stdin = { write: () => true, end: () => {} };
  const client = createAppServerClient({
    node: SPEC.node,
    cli: SPEC.cli,
    cwd: SPEC.cwd,
    spawnImpl: () => child,
    log: () => {},
  });
  client.start();
  const silent = client.request("session/never-answers", {}, { timeoutMs: 30 });
  const timedOut = await silent;
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, "timeout");

  client.close();
  assert.equal(child.killed, true, "close 关掉子进程，不留孤儿");
  const afterClose = await client.request(PROTOCOL.sessionList ?? "session/list", {});
  assert.equal(afterClose.ok, false);
  assert.equal(afterClose.code, "closed");
});

test("③ 服务端反向请求：runtime prefs 与 reply language 自动答，未知方法回 -32601（不装死）", async () => {
  const child = fakeAppServer();
  const client = createAppServerClient({
    node: SPEC.node,
    cli: SPEC.cli,
    cwd: SPEC.cwd,
    spawnImpl: () => child,
    log: () => {},
  });
  client.start();
  // 实测：不答 session/requestRuntimePreferences，session/create 会以 -32022 超时失败。
  child.stdout.emit("data", JSON.stringify({ id: "server-1", method: PROTOCOL.requestRuntimePreferences, params: { sessionId: "s", scope: "runtime-materialization" } }) + "\n");
  child.stdout.emit("data", JSON.stringify({ id: "server-2", method: PROTOCOL.readReplyLanguage, params: { sessionId: "s" } }) + "\n");
  child.stdout.emit("data", JSON.stringify({ id: "server-3", method: "interaction/requestWhatever", params: {} }) + "\n");
  await sleep(20);

  const answers = child.frames.filter((frame) => frame.id !== undefined && frame.method === undefined);
  const prefs = answers.find((frame) => frame.id === "server-1");
  assert.equal(prefs.result.nativeSearchEnhancementsEnabled, false);
  assert.equal(typeof prefs.result.toolSearchMode, "string");
  assert.deepEqual(answers.find((frame) => frame.id === "server-2").result, { language: null });
  const unknown = answers.find((frame) => frame.id === "server-3");
  assert.equal(unknown.error.code, -32601, "不认识的服务端请求要明确回绝，绝不静默挂住");
  client.close();
});

test("④ 坏行与分片：非 JSON 行被忽略，一帧分两块到达也能拼回来", async () => {
  const child = fakeAppServer();
  const client = createAppServerClient({
    node: SPEC.node,
    cli: SPEC.cli,
    cwd: SPEC.cwd,
    spawnImpl: () => child,
    log: () => {},
  });
  client.start();
  child.stdout.emit("data", "this is not json\n");
  const frame = JSON.stringify({ id: 7, result: { ok: 1 } }) + "\n";
  child.stdout.emit("data", frame.slice(0, 12));
  child.stdout.emit("data", frame.slice(12));
  const answered = await (async () => {
    const pending = client.request("session/split", {});
    const written = child.frames.at(-1);
    child.stdout.emit("data", JSON.stringify({ id: written.id, result: { split: true } }) + "\n");
    return pending;
  })();
  assert.equal(answered.ok, true);
  assert.equal(answered.result.split, true);
  client.close();
});

test("⑤ 通道开关：默认 cli，appserver 显式开，未知值退回默认；模型按 provider/model 解析", () => {
  const base = { LAN_PEER_MCP_WAKE_CLI: "/x/zcode.cjs", LAN_PEER_MCP_WAKE_CWD: "/ws" };
  assert.equal(readWakeConfig(base).channel, "cli", "没配通道就是 M8 的 cli");
  assert.equal(readWakeConfig({ ...base, LAN_PEER_MCP_WAKE_CHANNEL: "appserver" }).channel, "appserver");
  assert.equal(readWakeConfig({ ...base, LAN_PEER_MCP_WAKE_CHANNEL: "nonsense" }).channel, "cli", "拼错了退回默认而不是静默关掉");
  assert.equal(readWakeConfig({ ...base, LAN_PEER_MCP_WAKE_DEPTH: "1" }), null, "唤醒出来的会话不得再唤醒");

  assert.deepEqual(parseWakeModel("deepseek/deepseek-flash"), { providerId: "deepseek", modelId: "deepseek-flash" });
  assert.deepEqual(parseWakeModel("deepseek/deepseek-flash", "high"), {
    providerId: "deepseek",
    modelId: "deepseek-flash",
    options: { reasoningLevel: "high" },
  });
  assert.equal(parseWakeModel("no-slash"), null);
  assert.equal(parseWakeModel(""), null);
  assert.equal(parseWakeModel(undefined), null);

  const spec = readWakeConfig({ ...base, LAN_PEER_MCP_WAKE_PROVIDER_CONFIG: "/cfg/provider_config.json" });
  assert.equal(spec.providerConfig, "/cfg/provider_config.json", "个人 provider 配置原样带上（app-server 没有它就查不到模型）");
});

test("⑥ 两个连续任务复用同一个 sessionId：一条会话里两轮对话，两段复命各自落地", async () => {
  const child = fakeAppServer({ responseFor: (content, turn) => `第${turn}轮收到:${content}` });
  const { runner } = runnerWith(child);
  try {
    const first = await runner.run({ taskId: "t1", title: "一", instruction: "第一条指令" });
    assert.equal(first.ok, true);
    assert.equal(first.text, "第1轮收到:第一条指令");

    const second = await runner.run({ taskId: "t2", title: "二", instruction: "第二条指令" });
    assert.equal(second.ok, true);
    assert.equal(second.text, "第2轮收到:第二条指令");
    assert.equal(child.frames.filter((frame) => frame.method === PROTOCOL.sessionCreate).length, 1, "只建一次会话");
    const sends = child.frames.filter((frame) => frame.method === PROTOCOL.sessionSend);
    assert.equal(sends.length, 2);
    assert.equal(sends[0].params.sessionId, child.sessionId);
    assert.equal(sends[1].params.sessionId, child.sessionId, "第二条任务接着同一个会话说");
    assert.deepEqual(sends[1].params.modelSelection, SPEC.model, "模块选择跟着指令走（服务端没有它建不出模型）");
    assert.equal(runner.stats().hasSession, true);
    assert.equal(runner.stats().channel, "appserver");
  } finally {
    runner.close();
  }
});

test("⑦ 失败路径不假装成功：turn.failed 返回 {ok:false,code}，回调方据此不复命", async () => {
  const child = fakeAppServer({ behavior: "fail" });
  const { runner } = runnerWith(child);
  try {
    const outcome = await runner.run({ taskId: "t-fail", title: "失败", instruction: "干点什么" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "turn-failed");
    assert.match(outcome.message, /no model selected/u);
    assert.equal(runner.stats().lastCode, "turn-failed");
  } finally {
    runner.close();
  }
});

test("⑧ 打断与超时都发 session/stop：不复命，也不把会话留在半空中", async () => {
  const silent = fakeAppServer({ behavior: "silent" });
  const { runner } = runnerWith(silent);
  try {
    const pending = runner.run({ taskId: "t-cancel", title: "打断", instruction: "干很久" });
    // 等到会话建好（send 已经发出）再打断，才是"干活干到一半被叫停"的真实情形。
    for (let i = 0; i < 100 && !runner.stats().hasSession; i += 1) await sleep(10);
    assert.equal(runner.stats().hasSession, true);
    assert.deepEqual(runner.running(), ["t-cancel"]);
    assert.equal(runner.cancel("t-cancel"), true);
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "wake-cancelled");
    await sleep(20);
    assert.equal(silent.frames.filter((frame) => frame.method === PROTOCOL.sessionStop).length >= 1, true, "打断要发 session/stop");
  } finally {
    runner.close();
  }

  const slow = fakeAppServer({ behavior: "silent" });
  const { runner: slowRunner } = runnerWith(slow, {});
  const slowSpec = { ...SPEC, timeoutMs: 40 };
  const timedRunner = createWakeRunner({
    spec: slowSpec,
    clientFactory: (options) =>
      createAppServerClient({
        node: options.node,
        cli: options.cli,
        cwd: options.cwd,
        spawnImpl: () => slow,
        log: () => {},
        onNotification: options.onNotification,
      }),
    log: () => {},
  });
  try {
    const outcome = await timedRunner.run({ taskId: "t-slow", title: "超时", instruction: "干到超时" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "wake-timeout");
    await sleep(20);
    assert.equal(slow.frames.filter((frame) => frame.method === PROTOCOL.sessionStop).length >= 1, true, "超时也要收手");
  } finally {
    timedRunner.close();
    slowRunner.close();
  }
});

test("⑨ 真子进程真管道：桩 app-server 走 spawn，两个任务同会话，stdout 一个字节都不写本进程", async () => {
  const dir = tempDir("pipes");
  const stub = writeStub(dir);
  const stateDir = tempDir("pipes-state");
  const spec = { node: process.execPath, cli: stub, cwd: dir, channel: "appserver", timeoutMs: 20000, env: process.env };
  const runner = createWakeRunner({ spec, log: () => {} });
  const written = [];
  const original = process.stdout.write.bind(process.stdout);
  try {
    const first = await runner.run({ taskId: "real-1", title: "真跑一", instruction: "第一条" });
    const second = await runner.run({ taskId: "real-2", title: "真跑二", instruction: "第二条" });
    process.stdout.write = (chunk, ...rest) => {
      written.push(String(chunk));
      return true;
    };
    try {
      const third = await runner.run({ taskId: "real-3", title: "真跑三", instruction: "第三条" });
      assert.equal(third.ok, true);
      assert.equal(third.text, "桩复命#3");
    } finally {
      process.stdout.write = original;
    }
    assert.equal(first.ok, true);
    assert.equal(first.text, "桩复命#1");
    assert.equal(second.text, "桩复命#2", "同一会话的第三轮");
    assert.deepEqual(written, [], "唤醒器与子进程都不得写本进程 stdout（那是 MCP 帧通道）");
    assert.equal(runner.stats().hasSession, true);
  } finally {
    process.stdout.write = original;
    runner.close();
    removeDir(dir);
    removeDir(stateDir);
  }
});

test("⑩ 成员运行时：wg_status.wake 带通道名与会话存在性，且一个路径都不出现", async () => {
  const dir = tempDir("wg-stub");
  const stub = writeStub(dir);
  const logFile = path.join(dir, "frames.log");
  process.env.M9_STUB_LOG = logFile;
  const a = await startNode({ label: "wg-a" });
  const b = await startNode({
    label: "wg-b",
    wake: { node: process.execPath, cli: stub, cwd: dir, channel: "appserver", timeoutMs: 20000, env: process.env },
  });
  try {
    await groupOf(a, b);
    assert.equal(b.wg.waking.stats().channel, "appserver");
    const before = await tool(b, "wg_status");
    assert.equal(before.wake.channel, "appserver");
    assert.equal(before.wake.hasSession, false, "还没干活时没有会话");

    await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "第一条", instruction: "第一条" });
    const first = await b.wg.waking.tick();
    assert.equal(first.ok, true);
    assert.equal(first.report.ok, true);

    await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "第二条", instruction: "第二条" });
    const second = await b.wg.waking.tick();
    assert.equal(second.ok, true);
    assert.equal(second.text, "桩复命#2", "第二条任务复用同一个会话");

    const view = await tool(a, "wg_status");
    assert.equal(view.tasks.byStatus.reported, 2, "两条复命都落到 leader 账本");
    const memberView = await tool(b, "wg_status");
    assert.equal(memberView.wake.channel, "appserver");
    assert.equal(memberView.wake.hasSession, true);
    const raw = JSON.stringify(memberView);
    assert.equal(NO_PATH.some((re) => re.test(raw)), false, "视图里不得出现文件系统路径");
    assert.equal(raw.toLowerCase().includes(stub.toLowerCase()), false, "CLI/桩的路径也不出现");
    const wakeRaw = JSON.stringify(memberView.wake);
    assert.equal(wakeRaw.toLowerCase().includes(stub.toLowerCase()), false, "唤醒视图里没有 CLI 路径");
    assert.equal(wakeRaw.includes("桩复命"), false, "复命正文也不进 wg_status.wake");
    assert.equal(wakeRaw.includes("sess_stub"), false, "会话 id 只报存在性，不上屏");
  } finally {
    await a.close();
    await b.close();
    delete process.env.M9_STUB_LOG;
    removeDir(dir);
  }
});

test("⑪ 打断即收手（真桩）：leader 打断后成员发 session/stop，且这条任务不复命", async () => {
  const dir = tempDir("int");
  const stub = writeStub(dir);
  const logFile = path.join(dir, "frames.log");
  process.env.M9_STUB_LOG = logFile;
  process.env.M9_STUB_BEHAVIOR = "silent";
  const a = await startNode({ label: "int-a" });
  const b = await startNode({
    label: "int-b",
    wake: { node: process.execPath, cli: stub, cwd: dir, channel: "appserver", timeoutMs: 30000, env: process.env },
  });
  try {
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "会被打断", instruction: "干很久" });
    const pending = b.wg.waking.tick();
    // 等真桩真正到位（runner 手里已有会话 + 桩日志已见 send 帧）再打断 —— 原来的固定 sleep(150)
    // 是盲等：全量并行下 node 桩冷启动可超 150ms，cancel 会打在会话建起来之前，stopSession 看到
    // 没有 session 就直接收手，stop 帧永远发不出（真失败会被误判成时序抖动）。有界轮询到位才继续；
    // 5s 截止后仍没到位就放行，让下面的原断言按事实失败。
    await waitFor(
      () => b.wg.waking.stats().hasSession === true && stubLogLines(logFile).some((line) => line.startsWith("session/send")),
    );

    // leader 打断 → 成员本地镜像先记成 interrupted（推送路径同 M3），下一次 tick 收手。
    b.wg.taskStore.merge([{ ...spawned.task, status: "interrupted", interruptReason: "别做了" }]);
    await b.wg.waking.tick();
    const outcome = await pending;
    assert.equal(outcome.ok, false, "被打断的那次返回失败而不是正文");
    assert.equal(b.wg.waking.stats().running, 0);
    // stop 帧经子进程管道落进桩日志同样是异步事实：轮询到落盘为止（5s 截止），不再盲等 150ms。
    await waitFor(() => stubLogLines(logFile).includes("session/stop"));
    const logged = stubLogLines(logFile).join("\n");
    assert.equal(logged.includes("session/stop"), true, "打断要发 session/stop，不留孤儿");
    const leaderView = await tool(a, "wg_status");
    assert.equal(leaderView.tasks.byStatus.reported ?? 0, 0, "被打断的任务不该自己复命");
  } finally {
    await a.close();
    await b.close();
    delete process.env.M9_STUB_LOG;
    delete process.env.M9_STUB_BEHAVIOR;
    removeDir(dir);
  }
});

test("⑫ 关掉成员运行时 = 关掉 app-server 子进程：没有孤儿", async () => {
  const child = fakeAppServer();
  const { runner } = runnerWith(child);
  await runner.run({ taskId: "t-close", title: "起子进程", instruction: "你好" });
  assert.equal(child.killed, false);
  runner.close();
  assert.equal(child.killed, true, "waking.stop() 之后子进程必须已经关掉");
  assert.equal(runner.stats().hasSession, false, "会话随之作废");
  assert.equal(runner.stats().running, 0);
});

test("⑬ 会话模式：配了 LAN_PEER_MCP_WAKE_MODE 才发 session/setMode，同一会话只发一次", async () => {
  const withMode = fakeAppServer();
  const runner = createWakeRunner({ spec: { ...SPEC, mode: "yolo" }, spawnImpl: () => withMode, log: () => {} });
  try {
    assert.equal((await runner.run({ taskId: "t-1", title: "a", instruction: "一" })).ok, true);
    assert.equal((await runner.run({ taskId: "t-2", title: "b", instruction: "二" })).ok, true);
    const modeFrames = withMode.frames.filter((f) => f.method === PROTOCOL.sessionSetMode);
    assert.equal(modeFrames.length, 1, "同一会话只设一次模式");
    assert.equal(modeFrames[0].params.mode, "yolo");
    assert.equal(withMode.mode, "yolo");
  } finally {
    runner.close();
  }

  // 没配就不发：M8/M9 的默认行为一字不改。
  const plain = fakeAppServer();
  const plainRunner = createWakeRunner({ spec: { ...SPEC }, spawnImpl: () => plain, log: () => {} });
  try {
    await plainRunner.run({ taskId: "t-3", title: "c", instruction: "三" });
    assert.equal(plain.frames.filter((f) => f.method === PROTOCOL.sessionSetMode).length, 0);
  } finally {
    plainRunner.close();
  }

  const base = { LAN_PEER_MCP_WAKE_CLI: "/fake/zcode.cjs", LAN_PEER_MCP_WAKE_CWD: "/fake/workspace", LAN_PEER_MCP_WAKE_CHANNEL: "appserver" };
  assert.equal(readWakeConfig({ ...base, LAN_PEER_MCP_WAKE_MODE: "YOLO" }).mode, "yolo", "大小写归一");
  assert.equal(readWakeConfig({ ...base, LAN_PEER_MCP_WAKE_MODE: "nonsense" }).mode, null, "不认识的值当没配");
  assert.equal(readWakeConfig({ ...base }).mode, null, "默认不设模式");
});

test("⑭ 终局失败也复命：turn.failed 变成 wake-failed 报给 leader，路径被脱敏", async () => {
  const dir = tempDir("fail");
  const stub = writeStub(dir);
  const logFile = path.join(dir, "frames.log");
  process.env.M9_STUB_LOG = logFile;
  process.env.M9_STUB_BEHAVIOR = "fail";
  const a = await startNode({ label: "fail-a" });
  const b = await startNode({
    label: "fail-b",
    wake: { node: process.execPath, cli: stub, cwd: dir, channel: "appserver", timeoutMs: 20000, env: process.env },
  });
  try {
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "会失败", instruction: "你好" });
    const outcome = await b.wg.waking.tick();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "turn-failed");
    assert.equal(outcome.final, true, "回合失败是终局，不再重试");
    const view = await tool(a, "wg_status");
    assert.equal(view.tasks.byStatus.reported, 1, "终局失败也有一条复命，不许沉默");
    const ledger = a.wg.taskStore.get(spawned.task.taskId);
    assert.match(ledger.report.text, /wake-failed：turn-failed/);
    assert.match(ledger.report.text, /«path»/, "错误消息里的绝对路径要换成 «path»");
    assert.equal(NO_PATH.some((re) => re.test(ledger.report.text)), false, "失败复命里不得出现文件系统路径");
  } finally {
    await a.close();
    await b.close();
    delete process.env.M9_STUB_LOG;
    delete process.env.M9_STUB_BEHAVIOR;
    removeDir(dir);
  }
});

test("⑮ 起跑前失败重试到上限：会话建不起来白试三次，然后放弃并复命", async () => {
  const dir = tempDir("nocreate");
  const stub = writeStub(dir);
  const logFile = path.join(dir, "frames.log");
  process.env.M9_STUB_LOG = logFile;
  process.env.M9_STUB_BEHAVIOR = "nocreate";
  const a = await startNode({ label: "nc-a" });
  const b = await startNode({
    label: "nc-b",
    wake: { node: process.execPath, cli: stub, cwd: dir, channel: "appserver", timeoutMs: 20000, env: process.env },
  });
  try {
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "建不起来", instruction: "你好" });
    const first = await b.wg.waking.tick();
    assert.equal(first.ok, false);
    assert.equal(first.code, "session-create-failed");
    assert.equal(first.final, false, "第一次失败还在重试额度内，不吵 leader");
    assert.equal((await tool(a, "wg_status")).tasks.byStatus.reported ?? 0, 0);
    await b.wg.waking.tick();
    const last = await b.wg.waking.tick();
    assert.equal(last.ok, false);
    assert.equal(last.final, true, "重试到上限就放弃");
    const view = await tool(a, "wg_status");
    assert.equal(view.tasks.byStatus.reported, 1, "放弃时要说清楚");
    const ledger = a.wg.taskStore.get(spawned.task.taskId);
    assert.match(ledger.report.text, /wake-failed：session-create-failed/);
    const creates = fs.readFileSync(logFile, "utf8").split("\n").filter((line) => line === "session/create").length;
    assert.equal(creates, WAKE_ATTEMPT_LIMIT, "每次 tick 一次尝试，共三次");
    assert.equal(b.wg.waking.stats().attempted, 0, "回合从没真正开跑，attempted 不该记它");
    assert.equal(await b.wg.waking.tick(), null, "到上限的任务不再被挑中");
  } finally {
    await a.close();
    await b.close();
    delete process.env.M9_STUB_LOG;
    delete process.env.M9_STUB_BEHAVIOR;
    removeDir(dir);
  }
});

test("⑯ 打断之后开全新会话：旧回合的事件没有机会漂进下一条任务", async () => {
  const dir = tempDir("fresh");
  const stub = writeStub(dir);
  const logFile = path.join(dir, "frames.log");
  process.env.M9_STUB_LOG = logFile;
  process.env.M9_STUB_BEHAVIOR = "silent";
  const a = await startNode({ label: "fresh-a" });
  const b = await startNode({
    label: "fresh-b",
    wake: { node: process.execPath, cli: stub, cwd: dir, channel: "appserver", timeoutMs: 30000, env: process.env },
  });
  try {
    await groupOf(a, b);
    const first = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "会被打断", instruction: "干很久" });
    const pending = b.wg.waking.tick();
    // 同 ⑪ 的加固：等真桩到位（会话在手 + send 已落桩日志）再打断，替代固定 sleep(150) 的盲等
    // （并行负载下桩冷启动可超 150ms；曾出现过整条用例被 30s 的 session/create 超时拖挂）。
    await waitFor(
      () => b.wg.waking.stats().hasSession === true && stubLogLines(logFile).some((line) => line.startsWith("session/send")),
    );
    b.wg.taskStore.merge([{ ...first.task, status: "interrupted", interruptReason: "别做了" }]);
    await b.wg.waking.tick();
    assert.equal((await pending).code, "wake-cancelled");

    // 新任务必须落在一条**全新**的会话上（旧会话已 stop+drop），而不是旧会话里接着说。
    process.env.M9_STUB_BEHAVIOR = "ok";
    await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "第二条", instruction: "第二条" });
    const second = await b.wg.waking.tick();
    assert.equal(second.ok, true, "新任务在全新会话上正常复命");
    // 打断路径的 stop 帧是 cancel 时异步发出的（fire-and-forget，不挡 cancel 的返回）：新会话
    // 可能先于旧帧落日志复命完 —— 轮询到 stop 落盘再读（5s 截止），不靠运气。
    await waitFor(() => stubLogLines(logFile).includes("session/stop"));
    const lines = stubLogLines(logFile);
    assert.equal(lines.filter((line) => line === "session/create").length, 2, "打断后要开第二条会话");
    assert.equal(lines.includes("session/stop"), true, "旧会话被 stop 过，不留服务端孤儿回合");
    const view = await tool(a, "wg_status");
    assert.equal(view.tasks.byStatus.reported, 1, "被打断的不复命，第二条正常复命");
  } finally {
    await a.close();
    await b.close();
    delete process.env.M9_STUB_LOG;
    delete process.env.M9_STUB_BEHAVIOR;
    removeDir(dir);
  }
});
