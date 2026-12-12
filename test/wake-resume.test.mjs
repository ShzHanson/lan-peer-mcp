// cli 通道会话续聊（PLAN §6.2 末尾「cli 通道会话续聊」运期第二期定稿，2026-12-12）：
// wake.json cli 段可选 "resume": true（默认关，不配 = M8 行为逐字不变）。开启后首条任务照旧
// -p 新会话，成功收尾把结果里的 session id 存进续聊态（stats().hasSession 可见），后续任务
// args 追加 --resume <sessionId>；丢弃规则与 claude 通道同款（bad-output / 超时 / 打断 /
// spawn 失败 → 丢弃，下一条重新 -p）；correction 重跑属成功路径延续（保留），wakeTick 收手
// 被越过的旧回合（cancel）则丢弃。
//
// 旗标名来源（真机 zcode 0.18.4，只查 help 文本、零 token）：
//   `zcode --help` 与 `zcode -p --help` 的 Options 段均有一行：
//     `--resume <sessionId>  Resume a persisted session by sessionId (sess_...)`
// 全部走假子进程（fakeChild），绝不真跑 zcode。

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
  parseWakeSessionId,
  readWakeConfig,
  readWakeSpecFile,
  WAKE_CLI_ENV,
  WAKE_CWD_ENV,
  WAKE_DEPTH_ENV,
} from "../lib/wake-runner.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

/**
 * 真实续聊旗标名（常量钉死）：本机 zcode 0.18.4 的 `--help` / `-p --help` 原文行
 * `--resume <sessionId>  Resume a persisted session by sessionId (sess_...)`。
 * 实现里追加的旗标必须逐字等于它（见测试 cli resume ⑥）。
 */
const ZCODE_RESUME_FLAG = "--resume";

function tempDir(label) {
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-m8-resume-${label}-${randomUUID()}`);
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

const BASE_SPEC = {
  node: process.execPath,
  cli: "/fake/zcode.cjs",
  cwd: "/fake/workspace",
  timeoutMs: 5000,
  env: {},
};

/** 一个假子进程：stdout/stderr 都是 EventEmitter，close 由用例决定何时发。 */
function fakeChild({ stdout = "", stderr = "", exitCode = 0, auto = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  if (auto) {
    setImmediate(() => {
      if (child.killed) return;
      if (stdout !== "") child.stdout.emit("data", stdout);
      if (stderr !== "") child.stderr.emit("data", stderr);
      child.emit("close", exitCode);
    });
  }
  return child;
}

/** zcode `--json` 的实测输出形状（pretty JSON，带 sessionId 字段）。 */
function cliLine(sessionId, response = "默认回复") {
  return JSON.stringify({ sessionId, response, usage: { inputTokens: 1 } }, null, 2) + "\n";
}

/** runner + 记账 spawn 桩：children 依次出队（缺了就出默认成功的会话行）。 */
function runnerWithChildren({ resume = false, spec, children = [] } = {}) {
  const calls = [];
  const queue = [...children];
  const runner = createWakeRunner({
    spec: { ...BASE_SPEC, ...(spec ?? {}), ...(resume === true ? { resume: true } : {}) },
    spawnImpl: (command, args, options) => {
      const call = { command, args, options, child: null };
      calls.push(call);
      const next = queue.shift();
      const child = typeof next === "function" ? next() : fakeChild({ stdout: cliLine("sess-default") });
      call.child = child;
      return child;
    },
    log: () => {},
  });
  return {
    runner,
    calls,
    cleanup: () => runner.close(),
  };
}

// --- runner 级用例 ---------------------------------------------------------

test("cli resume ① 默认关：不配 resume 时两条任务的 args 与 M8 现状逐字一致，输出里带 sessionId 也不进续聊态", async () => {
  // wake.json 没有 resume 字段 → spec.resume === false；env 配置（readWakeConfig）同样没有续聊。
  const dir = tempDir("resume-off");
  const file = path.join(dir, "wake.json");
  fs.writeFileSync(file, JSON.stringify({ channel: "cli", cli: "/fake/zcode.cjs", cwd: "/fake/ws" }), "utf8");
  const parsed = readWakeSpecFile(file);
  assert.equal(parsed.resume, false, "wake.json 不配 resume = 默认关");
  const envSpec = readWakeConfig({ [WAKE_CLI_ENV]: "/fake/zcode.cjs", [WAKE_CWD_ENV]: "/fake/ws" });
  assert.notEqual(envSpec, null);
  assert.notEqual(envSpec.resume, true, "env 配置路径没有续聊开关（只走 wake.json）");
  removeDir(dir);

  const { runner, calls, cleanup } = runnerWithChildren({
    children: [() => fakeChild({ stdout: cliLine("sess_1") }), () => fakeChild({ stdout: cliLine("sess_2") })],
  });
  try {
    assert.equal(runner.stats().hasSession, false);
    const first = await runner.run({ taskId: "off-a", title: "第一条", instruction: "你好" });
    assert.equal(first.ok, true);
    const second = await runner.run({ taskId: "off-b", title: "第二条", instruction: "再干一件" });
    assert.equal(second.ok, true);

    // 旧行为逐字钉死：spawnImpl(command=spec.node, args=argsFor(instruction)) —— args 的 M8 形状
    // 原封不动（args[0] 是 spec.cli），两条任务完全一致，没有 --resume。
    assert.deepEqual(calls[0].args, ["/fake/zcode.cjs", "-p", "你好", "--surface", "desktop", "--json", "--cwd", "/fake/workspace"]);
    assert.deepEqual(calls[1].args, [
      "/fake/zcode.cjs",
      "-p",
      "再干一件",
      "--surface",
      "desktop",
      "--json",
      "--cwd",
      "/fake/workspace",
    ]);
    // 输出里明明带着 sessionId，默认关也不许存续聊态。
    assert.equal(runner.stats().hasSession, false, "默认关：成功收尾也不存续聊态");
    assert.equal(runner.stats().channel, "cli");
  } finally {
    cleanup();
  }
});

test("cli resume ② 开启：首条照旧 -p 新会话、成功存 id（hasSession 可见）、第二条带 --resume、再成功滚动更新", async () => {
  const dir = tempDir("resume-on");
  const file = path.join(dir, "wake.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ channel: "cli", cli: "/fake/zcode.cjs", cwd: "/fake/ws", resume: true }),
    "utf8",
  );
  const parsed = readWakeSpecFile(file);
  assert.equal(parsed.resume, true, "wake.json cli 段 resume:true 解析成 spec.resume");
  removeDir(dir);

  const { runner, calls, cleanup } = runnerWithChildren({
    resume: true,
    children: [() => fakeChild({ stdout: cliLine("sess_1") }), () => fakeChild({ stdout: cliLine("sess_2") })],
  });
  try {
    assert.equal(runner.stats().hasSession, false, "还没跑过第一条，没有续聊态");

    const first = await runner.run({ taskId: "on-a", title: "第一条", instruction: "你好" });
    assert.equal(first.ok, true);
    assert.equal(calls[0].args.includes(ZCODE_RESUME_FLAG), false, "首条任务没有会话历史，照旧 -p 新会话");
    assert.deepEqual(
      calls[0].args,
      ["/fake/zcode.cjs", "-p", "你好", "--surface", "desktop", "--json", "--cwd", "/fake/workspace"],
      "首条的基线 args 与 M8 一致",
    );
    assert.equal(runner.stats().hasSession, true, "成功收尾后 holds 结果里的 session id");

    const second = await runner.run({ taskId: "on-b", instruction: "接着上一条" });
    assert.equal(second.ok, true);
    // 续聊旗标追加在基线 args 之后，值正是上一成功回合的 session id。
    assert.deepEqual(calls[1].args.slice(0, 8), [
      "/fake/zcode.cjs",
      "-p",
      "接着上一条",
      "--surface",
      "desktop",
      "--json",
      "--cwd",
      "/fake/workspace",
    ]);
    assert.deepEqual(calls[1].args.slice(8), [ZCODE_RESUME_FLAG, "sess_1"], "第二条带 --resume <上一回合 session id>");

    const third = await runner.run({ taskId: "on-c", instruction: "再接着" });
    assert.equal(third.ok, true);
    assert.deepEqual(calls[2].args.slice(8), [ZCODE_RESUME_FLAG, "sess_2"], "sess_2 成功收尾后续聊态滚动更新");
    assert.equal(runner.stats().hasSession, true);
  } finally {
    cleanup();
  }
});

test("cli resume ③ bad-output 丢弃续聊态：下一条重新 -p 新会话，之后成功又重新存上", async () => {
  const { runner, calls, cleanup } = runnerWithChildren({
    resume: true,
    children: [
      () => fakeChild({ stdout: cliLine("sess_1") }),
      () => fakeChild({ stdout: "这不是 JSON\n", exitCode: 1 }),
      () => fakeChild({ stdout: cliLine("sess_3") }),
      () => fakeChild({ stdout: cliLine("sess_4") }),
    ],
  });
  try {
    assert.equal((await runner.run({ taskId: "bo-a", instruction: "第一条" })).ok, true);
    assert.equal(runner.stats().hasSession, true);

    const bad = await runner.run({ taskId: "bo-b", instruction: "第二条" });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "bad-output");
    assert.equal(runner.stats().hasSession, false, "坏输出把续聊态丢掉");

    const third = await runner.run({ taskId: "bo-c", instruction: "第三条" });
    assert.equal(third.ok, true);
    assert.equal(calls[2].args.includes(ZCODE_RESUME_FLAG), false, "丢弃后下一条重新 -p 开新会话");
    assert.equal(runner.stats().hasSession, true, "新会话成功收尾又重新存上");

    const fourth = await runner.run({ taskId: "bo-d", instruction: "第四条" });
    assert.equal(fourth.ok, true);
    assert.deepEqual(calls[3].args.slice(8), [ZCODE_RESUME_FLAG, "sess_3"], "续上的是重新开出的会话");
  } finally {
    cleanup();
  }
});

test("cli resume ④ 超时丢弃续聊态：wake-timeout 杀子进程，迟到的 close 也不许把会话复活回来", async () => {
  const hungChildren = [];
  const { runner, calls, cleanup } = runnerWithChildren({
    resume: true,
    spec: { timeoutMs: 30 },
    children: [
      () => fakeChild({ stdout: cliLine("sess_1") }),
      // 挂着不结束：等 wake-timeout 收手。
      () => {
        const child = fakeChild({ auto: false, stdout: cliLine("迟到的回答") });
        hungChildren.push(child);
        return child;
      },
      () => fakeChild({ stdout: cliLine("sess_3") }),
    ],
  });
  try {
    assert.equal((await runner.run({ taskId: "to-a", instruction: "第一条" })).ok, true);
    assert.equal(runner.stats().hasSession, true);

    const timedOut = await runner.run({ taskId: "to-b", instruction: "第二条" });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.code, "wake-timeout");
    assert.equal(hungChildren[0].killed, true, "超时的子进程被杀");
    assert.equal(runner.stats().hasSession, false, "超时丢弃续聊态");

    // 迟到的 close（子进程被杀前其实答完了）：不许复活会话 —— killed 挡住。
    hungChildren[0].stdout.emit("data", cliLine("迟到的回答"));
    hungChildren[0].emit("close", 0);
    assert.equal(runner.stats().hasSession, false, "kill 之后迟到的 close 不许把会话复活回来");

    const third = await runner.run({ taskId: "to-c", instruction: "第三条" });
    assert.equal(third.ok, true);
    assert.equal(calls[2].args.includes(ZCODE_RESUME_FLAG), false, "丢弃后下一条重新 -p 开新会话");
  } finally {
    cleanup();
  }
});

test("cli resume ⑤ 打断（cancel）丢弃续聊态：kill 语义与 claude 通道一致，迟到的 close 不复活", async () => {
  const hungChildren = [];
  const { runner, calls, cleanup } = runnerWithChildren({
    resume: true,
    children: [
      () => fakeChild({ stdout: cliLine("sess_1") }),
      () => {
        const child = fakeChild({ auto: false });
        hungChildren.push(child);
        return child;
      },
      () => fakeChild({ stdout: cliLine("sess_3") }),
    ],
  });
  try {
    assert.equal((await runner.run({ taskId: "cx-a", instruction: "第一条" })).ok, true);
    assert.equal(runner.stats().hasSession, true);

    const running = runner.run({ taskId: "cx-b", instruction: "第二条" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(runner.running(), ["cx-b"]);
    assert.deepEqual(calls[1].args.slice(8), [ZCODE_RESUME_FLAG, "sess_1"], "在跑的第二条确实续在 sess_1 上");
    assert.equal(runner.cancel("cx-b"), true);
    assert.equal(hungChildren[0].killed, true);
    assert.equal(runner.stats().hasSession, false, "打断立刻丢弃续聊态");

    // kill 之后子进程的 close 才到，带着完整回答也不许复活会话。
    hungChildren[0].stdout.emit("data", cliLine("sess_late"));
    hungChildren[0].emit("close", 0);
    await running;
    assert.equal(runner.stats().hasSession, false);

    const third = await runner.run({ taskId: "cx-c", instruction: "第三条" });
    assert.equal(third.ok, true);
    assert.equal(calls[2].args.includes(ZCODE_RESUME_FLAG), false, "打断后下一条重新 -p 开新会话");
  } finally {
    cleanup();
  }
});

test("cli resume ⑥ 旗标名与实现一致：实现追加的续聊旗标逐字等于本机 zcode help 的 --resume", async () => {
  // 常量来源（只查 help 文本，零 token）：zcode 0.18.4 `--help` / `-p --help` 原文行
  // `--resume <sessionId>  Resume a persisted session by sessionId (sess_...)`
  assert.equal(ZCODE_RESUME_FLAG, "--resume");
  const { runner, calls, cleanup } = runnerWithChildren({
    resume: true,
    children: [() => fakeChild({ stdout: cliLine("sess_seed") }), () => fakeChild({ stdout: cliLine("sess_next") })],
  });
  try {
    assert.equal((await runner.run({ taskId: "flag-a", instruction: "种子" })).ok, true);
    assert.equal((await runner.run({ taskId: "flag-b", instruction: "续聊" })).ok, true);
    const resumeArgs = calls[1].args.filter((arg) => typeof arg === "string" && /^--r/i.test(arg));
    assert.deepEqual(resumeArgs, [ZCODE_RESUME_FLAG], "实现只追加这一个 --r 开头的旗标，名字与 help 逐字一致");
    const at = calls[1].args.indexOf(ZCODE_RESUME_FLAG);
    assert.notEqual(at, -1);
    assert.equal(calls[1].args[at + 1], "sess_seed", "旗标后面跟的是上一回合的 session id（help：sess_... 形状）");
    // parseWakeSessionId 与 parseWakeResponse 同一套手法：pretty JSON、取最后一个、缺席 null。
    assert.equal(parseWakeSessionId(cliLine("sess_pretty")), "sess_pretty");
    assert.equal(parseWakeSessionId('前缀噪音 {"sessionId":"a"}\n{"sessionId":"b"}'), "b", "取最后一个");
    assert.equal(parseWakeSessionId("no session field here"), null);
    assert.equal(parseWakeSessionId('{"sessionId":""}'), null, "空串不算会话");
  } finally {
    cleanup();
  }
});

test("cli resume ⑦ spawn 失败丢弃续聊态：spawn-failed（同步抛错与异步 error 事件）之后下一条重新 -p", async () => {
  const calls = [];
  let throwNext = false;
  let errorNext = false;
  const runner = createWakeRunner({
    spec: { ...BASE_SPEC, resume: true },
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      if (throwNext) throw new Error("模拟 spawn 抛错");
      const child = fakeChild({ stdout: cliLine(`sess_${calls.length}`), auto: !errorNext });
      if (errorNext) setImmediate(() => child.emit("error", new Error("ENOENT: 模拟异步 spawn 失败")));
      errorNext = false;
      return child;
    },
    log: () => {},
  });
  try {
    assert.equal((await runner.run({ taskId: "sf-a", instruction: "第一条" })).ok, true);
    assert.equal(runner.stats().hasSession, true);

    throwNext = true;
    const failed = await runner.run({ taskId: "sf-b", instruction: "第二条" });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "spawn-failed");
    assert.equal(failed.retryable, true, "起跑前失败可重试（上限见 WAKE_ATTEMPT_LIMIT）");
    assert.equal(runner.stats().hasSession, false, "spawn 失败丢弃续聊态");
    throwNext = false;

    const third = await runner.run({ taskId: "sf-c", instruction: "第三条" });
    assert.equal(third.ok, true);
    assert.equal(calls[2].args.includes(ZCODE_RESUME_FLAG), false, "spawn 失败后下一条重新 -p 开新会话");
    assert.equal(runner.stats().hasSession, true, "重新开出的会话成功收尾，续聊态回来了");

    errorNext = true;
    const asyncFailed = await runner.run({ taskId: "sf-d", instruction: "第四条" });
    assert.equal(asyncFailed.ok, false);
    assert.equal(asyncFailed.code, "spawn-failed", "异步 error 事件同口径");
    assert.equal(runner.stats().hasSession, false, "异步 spawn 失败同样丢弃续聊态");

    const fifth = await runner.run({ taskId: "sf-e", instruction: "第五条" });
    assert.equal(fifth.ok, true);
    assert.equal(calls[4].args.includes(ZCODE_RESUME_FLAG), false, "再次从新会话开始");
  } finally {
    runner.close();
  }
});

// --- wg-runtime 集成用例（wakeTick 回合计账 × correction） -------------------

async function startNode({ label, wake = null, wakeSpawn = null } = {}) {
  const stateDir = tempDir(label);
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({
    identity,
    stateDir,
    log: () => {},
    wake,
    wakeIntervalMs: 0,
    ...(wakeSpawn ? { wakeSpawn } : {}),
  });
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
  const created = await tool(a, "wg_create", { projectName: "cli 续聊" });
  await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
  await tool(a, "wg_approve", { peerId: b.identity.instanceId });
}

const RESUME_WAKE_SPEC = { ...BASE_SPEC, resume: true };

test("cli resume ⑧ correction 重跑（成功路径延续）：上一回合成功收尾，新回合带 --resume 重跑同一会话", async () => {
  const calls = [];
  const spawnStub = (command, args, options) => {
    const child = fakeChild({ stdout: cliLine(`sess_${calls.length + 1}`) });
    calls.push({ command, args, options, child });
    return child;
  };
  const a = await startNode({ label: "resume-cor-a" });
  const b = await startNode({ label: "resume-cor-b", wake: RESUME_WAKE_SPEC, wakeSpawn: spawnStub });
  try {
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "t", instruction: "先做 A" });
    const taskId = spawned.task.taskId;

    const first = await b.wg.waking.tick();
    assert.equal(first.ok, true);
    assert.equal(calls[0].args.includes(ZCODE_RESUME_FLAG), false, "第一回合照旧 -p 新会话");
    assert.equal(b.wg.waking.stats().hasSession, true, "成功收尾，续聊态在");

    // 修正：attemptSeq 1→2。correction 属成功路径的延续 —— 续聊态必须还在。
    const corrected = await tool(a, "wg_correct", { peerId: b.identity.instanceId, taskId, instruction: "改成 B 方案" });
    assert.equal(corrected.ok, true);

    const second = await b.wg.waking.tick();
    assert.equal(second.ok, true, "correction 推进 attemptSeq 后新回合自动重做");
    assert.deepEqual(calls[1].args.slice(8), [ZCODE_RESUME_FLAG, "sess_1"], "新回合带 --resume 重跑同一会话");
    const ledger = a.wg.taskStore.get(taskId);
    assert.equal(ledger.status, "reported");
    assert.equal(ledger.attemptSeq, 2);
    assert.equal(b.wg.waking.stats().hasSession, true, "新回合又成功收尾，续聊态滚动到 sess_2");
  } finally {
    await a.close();
    await b.close();
  }
});

test("cli resume ⑨ wakeTick 收手被越过的旧回合：cancel 语义丢弃续聊态，新回合重新 -p 开新会话", async () => {
  const calls = [];
  const children = [];
  const spawnStub = (command, args, options) => {
    // 第二回合（续聊中的旧回合）与第三回合（收手后的新回合）都挂着不结束：收手与丢弃要
    // 在两回合之间被现场观察到；其余照常成功。
    const child =
      calls.length === 1 || calls.length === 2
        ? fakeChild({ auto: false })
        : fakeChild({ stdout: cliLine(`sess_${calls.length + 1}`) });
    children.push(child);
    calls.push({ command, args, options, child });
    return child;
  };
  const a = await startNode({ label: "resume-cut-a" });
  const b = await startNode({ label: "resume-cut-b", wake: RESUME_WAKE_SPEC, wakeSpawn: spawnStub });
  try {
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "t", instruction: "先做 A" });
    const taskId = spawned.task.taskId;
    assert.equal((await b.wg.waking.tick()).ok, true, "第一回合成功，续聊态 sess_1 在");

    // correction 1：attemptSeq 1→2，第二回合续聊 sess_1，挂着不结束。
    const corrected1 = await tool(a, "wg_correct", { peerId: b.identity.instanceId, taskId, instruction: "改成 B 方案" });
    assert.equal(corrected1.ok, true);
    const pending = b.wg.waking.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(children[1].killed, false, "第二回合正在跑");
    assert.deepEqual(calls[1].args.slice(8), [ZCODE_RESUME_FLAG, "sess_1"], "第二回合续在 sess_1 上");

    // 跑动窗口里 correction 2：旧回合（attempt 2）被越过，wakeTick 收手（cancel）→ 续聊态丢弃。
    const corrected2 = await tool(a, "wg_correct", { peerId: b.identity.instanceId, taskId, instruction: "再改成 C 方案" });
    assert.equal(corrected2.ok, true);
    const third = b.wg.waking.tick(); // 收手旧回合，接着起第三回合（挂着不结束）
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(children[1].killed, true, "被越过的旧回合被收手");
    assert.equal(children[2].killed, false, "新回合同一拍起跑");
    assert.equal(calls[2].args.includes(ZCODE_RESUME_FLAG), false, "收手（cancel）丢弃续聊态：新回合重新 -p 开新会话");
    assert.equal(b.wg.waking.stats().hasSession, false, "cancel 丢弃 sess_1，此刻没有可信会话");

    // 第三回合收尾成功：存下重新开出的 sess_3。
    children[2].stdout.emit("data", cliLine("sess_3"));
    children[2].emit("close", 0);
    assert.equal((await third).ok, true);
    assert.equal(b.wg.waking.stats().hasSession, true, "新回合成功收尾，可信会话是重新开出的 sess_3");

    // 收手的假子进程自己不 close：手动收尾。旧回合以坏输出收场，且既不复活、
    // 也不冲掉新回合（attempt 3）刚成功存下的续聊态。
    children[1].emit("close", 1);
    assert.equal(await Promise.resolve(pending).then((outcome) => outcome.ok), false, "被收手的旧回合不复命");
    assert.equal(b.wg.waking.stats().hasSession, true, "迟到的 close 不冲掉新回合刚存下的续聊态");
    const ledger = a.wg.taskStore.get(taskId);
    assert.equal(ledger.report.text, "默认回复", "复命只属于跑完的新回合");
    assert.equal(ledger.attemptSeq, 3);
  } finally {
    await a.close();
    await b.close();
  }
});
