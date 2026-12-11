// M11 验收用例（PLAN §6.6「CLI 通道定稿」+「P2：后台会话模式定稿」）：唤醒器第三条通道 `claude`。
//
// 既有覆盖（①-⑪，随 P2 分流调整形状断言、断言意图逐条保留）：spawn 形状（直接 spawn exe，
// 不套 node 前缀）、成功解析（stderr 的 unrecognized_model 是噪音，绝不参与判定）、--resume 续聊
// 与 --name、异常收尾一律丢弃会话（bad-output / 超时 / cancel 之后下一条任务重新 --bg 开新会话）、
// 白名单模型的 --model 映射（resume 路径；bg launcher 不挑模型）、attempted 语义、hasSession 视图、
// 被 Desktop 污染的 env（ANTHROPIC_* / CLAUDE_CODE_* / CLAUDE_CONFIG_DIR）在 claude 通道整批剥掉
// （CONFIG_DIR 剥除后不回填——设了就把配置根迁走）而 cli 通道照旧。
//
// P2 新增（bg ①-⑦）：首条任务走 `--bg` launcher + 轮询 `agents --json` + transcript 取回答 +
// `stop` 收尾；done 后第二条任务走 `-p --resume`；blocked / 超时 / cancel / 条目消失的收尾；
// workspace-untrusted 不记 attempted。
//
// 全部走假子进程（fakeChild），绝不真跑 claude。三类调用按 args[0] 区分：
// 含 `--bg` 是 launcher，`agents` 是轮询采样，`stop` 是收尾。

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  createWakeRunner,
  readWakeConfig,
  readWakeSpecFile,
  WAKE_CHANNEL_ENV,
  WAKE_CLI_ENV,
  WAKE_CWD_ENV,
  WAKE_DEPTH_ENV,
} from "../lib/wake-runner.mjs";

const CLAUDE_SPEC = {
  node: process.execPath,
  cli: "/fake/claude.exe",
  cwd: "/fake/workspace",
  channel: "claude",
  timeoutMs: 5000,
  env: {},
};

/** claude 无头输出的一行 JSON（`claude -p X --output-format json` 的实测形状，resume 路径）。 */
function claudeLine(overrides = {}) {
  return (
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "默认回复",
      session_id: "sess-c1",
      ...overrides,
    }) + "\n"
  );
}

/** `claude agents --json` 注册表的一帧。 */
function agentsFrame(entries) {
  return `${JSON.stringify(entries)}\n`;
}

/** `claude --bg` launcher 的 stdout：`backgrounded · <8位id>`（实测形状，中点分隔）。 */
function bgLine(shortId) {
  return `backgrounded · ${shortId}\n`;
}

/** transcript 里的一行 assistant；apiError=true 模拟 synthetic 错误（isApiErrorMessage）。 */
function assistantLine(text, { apiError = false } = {}) {
  const entry = { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } };
  if (apiError) entry.isApiErrorMessage = true;
  return entry;
}

/** 把 transcript 预写进 fake projects 根目录的一级子目录（实测存放形状 `<slug>/<sessionId>.jsonl`）。 */
function writeTranscript(root, sessionId, entries) {
  const dir = path.join(root, "D--fake-workspace");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${sessionId}.jsonl`),
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf8",
  );
}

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

/**
 * runner + spawn 记账。children 是一个**工厂**队列：第 n 次 spawn 调第 n 个工厂当场造一个
 * 假子进程（不能提前造 —— auto 子进程的 setImmediate 会赶在 spawn 之前就把 close 发掉）；
 * 队列空了就给一个默认成功的（用例只关心 spawn 形状时省事）。
 *
 * 每个 runner 都配一个 fake projects 根目录（mkdtemp），runner 里 claude 的 transcript 只读这里，
 * 绝不碰真实 ~/.claude；用例在 finally 里 cleanup()。
 */
function runnerWithChildren({ spec = CLAUDE_SPEC, children = [], pollMs = 5 } = {}) {
  const calls = [];
  const queue = [...children];
  const spawnImpl = (command, args, options) => {
    const factory = queue.length > 0 ? queue.shift() : () => fakeChild({ stdout: claudeLine() });
    const child = factory();
    calls.push({ command, args, options, child });
    return child;
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-claude-bg-"));
  const runner = createWakeRunner({ spec, spawnImpl, log: () => {}, claudeProjectsRoot: root, pollMs });
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { runner, calls, root, cleanup };
}

function flagsOf(args) {
  return { indexOf: (flag) => args.indexOf(flag), value: (flag) => args[args.indexOf(flag) + 1] };
}

let seedSeq = 0;
/**
 * 预置一段"已经成功收尾的 bg 会话"（配合队列里的 launcher → agents(done) → stop 三个工厂与
 * 预写好的 transcript），之后的第一条真任务就走 P2 的 resume 路径。
 */
async function expectSeedOk(runner) {
  seedSeq += 1;
  const outcome = await runner.run({ taskId: `seed-${seedSeq}`, instruction: "种子任务" });
  assert.equal(outcome.ok, true, `种子 bg 会话没起来：${outcome.code} ${outcome.message ?? ""}`);
  return outcome;
}

test("claude ① spawn 形状：首条任务走 --bg launcher（直接 spawn exe、--permission-prompts none、无标题退回 taskId），轮询与 stop 同 env 隔离、无 ZCODE_* 变量", async () => {
  const sessionId = "c1a2b3c4-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    spec: { ...CLAUDE_SPEC, providerConfig: "/fake/personal.json", stateDir: "/fake/state" },
    children: [
      () => fakeChild({ stdout: bgLine("c1a2b3c4") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "c1a2b3c4", state: "done", sessionId }]) }),
      () => fakeChild({}),
    ],
  });
  writeTranscript(root, sessionId, [assistantLine("bg 回答")]);
  try {
    assert.equal(runner.isEnabled(), true);
    assert.equal(runner.stats().channel, "claude");
    const outcome = await runner.run({ taskId: "c1-a", instruction: "你好" });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.text, "bg 回答");
    assert.equal(outcome.sessionId, sessionId);
    assert.equal(runner.stats().hasSession, true);

    assert.equal(calls.length, 3);
    assert.equal(calls[0].command, CLAUDE_SPEC.cli, "spawn 的第一个参数就是 spec.cli");
    assert.notEqual(calls[0].command, CLAUDE_SPEC.node, "claude.exe 是原生 PE，不套 spec.node 前缀");
    assert.deepEqual(calls[0].args.slice(0, 4), ["--bg", "你好", "--permission-prompts", "none"], "首条任务走 bg launcher，--permission-prompts none 照带");
    assert.equal(flagsOf(calls[0].args).value("--name"), "c1-a", "任务没有标题就退回 taskId");
    assert.equal(calls[0].args.includes("--resume"), false, "没有会话历史就不续聊");
    assert.equal(calls[0].args.includes("--model"), false, "bg launcher 不挑模型");
    assert.deepEqual(calls[0].options.stdio, ["ignore", "pipe", "pipe"], "stdout/stderr 只管道读取");
    assert.equal(calls[0].options.cwd, CLAUDE_SPEC.cwd);
    assert.equal(calls[0].options.env[WAKE_DEPTH_ENV], "1", "防递归标记照旧");
    assert.ok(String(calls[0].options.env.LAN_PEER_MCP_STATE_DIR).endsWith("wake-child"), "子进程用一次性身份目录");
    assert.equal(calls[0].options.env.LAN_PEER_MCP_PORT, "0", "子进程里那个实例用临时端口");
    assert.equal(calls[0].options.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, undefined, "claude 通道不设 ZCODE_* provider 变量");
    assert.equal(calls[0].options.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, undefined);

    assert.deepEqual(calls[1].args, ["agents", "--json"], "轮询 registry");
    assert.deepEqual(calls[1].options.stdio, ["ignore", "pipe", "pipe"]);
    assert.equal(calls[1].options.cwd, CLAUDE_SPEC.cwd);
    assert.equal(calls[1].options.env[WAKE_DEPTH_ENV], "1", "轮询子进程同样打上防递归标记");
    assert.deepEqual(calls[2].args, ["stop", "c1a2b3c4"], "done 之后必须 stop（worker 不停会驻留）");
    assert.deepEqual(calls[2].options.stdio, ["ignore", "pipe", "pipe"]);
  } finally {
    runner.close();
    cleanup();
  }

  // 通道枚举：白名单式校验，"claude" 进了枚举就两边（env 与 wake.json）都收；未知值仍退回默认。
  assert.equal(readWakeConfig({ [WAKE_CLI_ENV]: "/x/claude.exe", [WAKE_CWD_ENV]: "/ws", [WAKE_CHANNEL_ENV]: "claude" }).channel, "claude");
  assert.equal(readWakeConfig({ [WAKE_CLI_ENV]: "/x/claude.exe", [WAKE_CWD_ENV]: "/ws", [WAKE_CHANNEL_ENV]: "nope" }).channel, "cli", "未知通道退回默认");
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-m11-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const file = path.join(dir, "wake.json");
    fs.writeFileSync(file, JSON.stringify({ channel: "claude", cli: "/x/claude.exe", cwd: "/ws" }), "utf8");
    assert.equal(readWakeSpecFile(file).channel, "claude", "wake.json 也认 claude");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("claude ② 成功解析（resume 路径）：result/session_id/subtype 全对才算成功；stderr 的 unrecognized_model 与 stdout 杂音都不影响", async () => {
  const seedSession = "bbbb0001-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    children: [
      // 种子：先成功走完一轮 bg，让后面六条全部落在 resume 路径上（P2 分流）。
      () => fakeChild({ stdout: bgLine("bbbb0001") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "bbbb0001", state: "done", sessionId: seedSession }]) }),
      () => fakeChild({}),
      () => fakeChild({ stdout: claudeLine({ result: "回复正文", session_id: "sess-c1" }), stderr: 'Unrecognized model name "claude-haiku" [unrecognized_model]\n' }),
      // 杂音包着 JSON：整体 JSON.parse 失败，退而取最后一个平衡的 JSON 对象。
      () => fakeChild({ stdout: `提示：下面才是结果\n${claudeLine({ result: "带杂音也行", session_id: "sess-c2" })}尾部 junk {` }),
      () => fakeChild({ stdout: claudeLine({ subtype: "error_max_turns", result: "半截话" }) }),
      () => fakeChild({ stdout: claudeLine({ is_error: true, result: "出错了" }) }),
      () => fakeChild({ stdout: claudeLine({ result: "" }) }),
      () => fakeChild({ stdout: "totally not json" }),
    ],
  });
  writeTranscript(root, seedSession, [assistantLine("种子回答")]);
  try {
    await expectSeedOk(runner);

    const ok1 = await runner.run({ taskId: "c2-a", instruction: "你好" });
    assert.equal(ok1.ok, true);
    assert.equal(ok1.text, "回复正文");
    assert.equal(ok1.sessionId, "sess-c1", "session_id 回给调用方");
    assert.equal(runner.stats().hasSession, true);
    assert.equal(runner.stats().lastCode, "ok");

    const ok2 = await runner.run({ taskId: "c2-b", instruction: "继续" });
    assert.equal(ok2.ok, true, "stdout 前后的杂音与悬空 { 不影响提取");
    assert.equal(ok2.text, "带杂音也行");
    assert.equal(ok2.sessionId, "sess-c2");

    // 后四条失败发生在会话被丢弃之后 → 走 bg launcher：launcher 的 stdout 没有 shortId，
    // 一样按 bad-output 终局（判定口径一致：拿不到可信输出就不算成功）。
    for (const [name, taskId] of [
      ["subtype 不是 success", "c2-c"],
      ["is_error", "c2-d"],
      ["空 result", "c2-e"],
      ["不是 JSON", "c2-f"],
    ]) {
      const bad = await runner.run({ taskId, instruction: "你好" });
      assert.equal(bad.ok, false, `${name} → 失败`);
      assert.equal(bad.code, "bad-output");
    }
    assert.equal(calls.length, 9, "种子 3 次 + 六个被测回合");
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude ③ 续聊（resume 路径）：种子之后第二条任务带 --resume <上次 session_id>；task.title 非空才带 --name", async () => {
  const seedSession = "bbbb0002-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    children: [
      () => fakeChild({ stdout: bgLine("bbbb0002") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "bbbb0002", state: "done", sessionId: seedSession }]) }),
      () => fakeChild({}),
      () => fakeChild({ stdout: claudeLine({ session_id: "sess-c1" }) }),
      () => fakeChild({ stdout: claudeLine({ session_id: "sess-c1" }) }),
      () => fakeChild({ stdout: claudeLine({ session_id: "sess-c1" }) }),
    ],
  });
  writeTranscript(root, seedSession, [assistantLine("种子回答")]);
  try {
    await expectSeedOk(runner);
    await runner.run({ taskId: "c3-a", instruction: "第一条" });
    await runner.run({ taskId: "c3-b", title: "标题任务", instruction: "第二条" });
    await runner.run({ taskId: "c3-c", title: "   ", instruction: "第三条" });

    assert.equal(calls[0].args[0], "--bg", "第一条任务没有会话历史，走 bg launcher");
    assert.equal(calls[0].args.includes("--resume"), false, "没有会话历史就不续聊");
    assert.equal(calls[3].args[0], "-p", "种子之后第一条真任务走 resume 路径");
    assert.deepEqual(
      (() => {
        const i = calls[4].args.indexOf("--resume");
        return [calls[4].args[i], calls[4].args[i + 1]];
      })(),
      ["--resume", "sess-c1"],
      "第二条任务续上第一条的会话",
    );
    assert.equal(flagsOf(calls[4].args).value("--name"), "标题任务", "有标题就传 --name");
    const base = calls[4].args.indexOf("--permission-prompts");
    const model = calls[4].args.indexOf("--model");
    const resume = calls[4].args.indexOf("--resume");
    const name = calls[4].args.indexOf("--name");
    assert.ok(base > 0 && base < (model === -1 ? resume : model) && resume < name, "追加顺序：base → (--model) → --resume → --name");
    assert.equal(calls[5].args.includes("--name"), false, "空白标题不算非空");
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude ④ 异常收尾一律丢弃会话：bad-output / 超时 / cancel 之后，下一条任务重新 --bg 开新会话", async () => {
  // —— bad-output：成功一次 → 坏输出 → 下一条重新 bg
  {
    const sessionA = "cccc000a-1111-2222-3333-444444444444";
    const sessionB = "cccc000b-1111-2222-3333-444444444444";
    const { runner, calls, root, cleanup } = runnerWithChildren({
      children: [
        () => fakeChild({ stdout: bgLine("cccc000a") }),
        () => fakeChild({ stdout: agentsFrame([{ id: "cccc000a", state: "done", sessionId: sessionA }]) }),
        () => fakeChild({}),
        () => fakeChild({ stdout: claudeLine({ session_id: sessionA }) }),
        () => fakeChild({ stdout: "not json" }),
        () => fakeChild({ stdout: bgLine("cccc000b") }),
        () => fakeChild({ stdout: agentsFrame([{ id: "cccc000b", state: "done", sessionId: sessionB }]) }),
        () => fakeChild({}),
      ],
    });
    writeTranscript(root, sessionA, [assistantLine("第一条回答")]);
    writeTranscript(root, sessionB, [assistantLine("重开的回答")]);
    try {
      await expectSeedOk(runner);
      assert.equal((await runner.run({ taskId: "c4-a1", instruction: "你好" })).ok, true);
      assert.equal((await runner.run({ taskId: "c4-a2", instruction: "你好" })).code, "bad-output");
      assert.equal(runner.stats().hasSession, false, "坏输出把会话丢掉");
      const third = await runner.run({ taskId: "c4-a3", instruction: "你好" });
      assert.equal(third.ok, true);
      assert.equal(third.sessionId, sessionB, "新会话的新 id");
      assert.equal(calls[5].args[0], "--bg", "下一条任务重新 --bg 开新会话");
      assert.equal(calls[5].args.includes("--resume"), false);
      assert.equal(calls[7].args[0], "stop");
    } finally {
      runner.close();
      cleanup();
    }
  }

  // —— 超时：成功一次 → 子进程不吭声到超时 → 下一条重新 bg
  {
    const seedSession = "cccc000c-1111-2222-3333-444444444444";
    const nextSession = "cccc000d-1111-2222-3333-444444444444";
    const { runner, calls, root, cleanup } = runnerWithChildren({
      spec: { ...CLAUDE_SPEC, timeoutMs: 20 },
      children: [
        () => fakeChild({ stdout: bgLine("cccc000c") }),
        () => fakeChild({ stdout: agentsFrame([{ id: "cccc000c", state: "done", sessionId: seedSession }]) }),
        () => fakeChild({}),
        () => fakeChild({ stdout: claudeLine({ session_id: seedSession }) }),
        () => fakeChild({ auto: false }),
        () => fakeChild({ stdout: bgLine("cccc000d") }),
        () => fakeChild({ stdout: agentsFrame([{ id: "cccc000d", state: "done", sessionId: nextSession }]) }),
        () => fakeChild({}),
      ],
    });
    writeTranscript(root, seedSession, [assistantLine("第一条回答")]);
    writeTranscript(root, nextSession, [assistantLine("重开的回答")]);
    try {
      await expectSeedOk(runner);
      assert.equal((await runner.run({ taskId: "c4-b1", instruction: "你好" })).ok, true);
      assert.equal((await runner.run({ taskId: "c4-b2", instruction: "你好" })).code, "wake-timeout");
      assert.equal(runner.stats().hasSession, false, "超时把会话丢掉");
      assert.equal((await runner.run({ taskId: "c4-b3", instruction: "你好" })).ok, true);
      assert.equal(calls[5].args[0], "--bg", "下一条任务重新 --bg 开新会话");
      assert.equal(calls[5].args.includes("--resume"), false);
    } finally {
      runner.close();
      cleanup();
    }
  }

  // —— cancel：成功一次 → 在跑的任务被打断 → 下一条重新 bg
  {
    const seedSession = "cccc000e-1111-2222-3333-444444444444";
    const nextSession = "cccc000f-1111-2222-3333-444444444444";
    const { runner, calls, root, cleanup } = runnerWithChildren({
      children: [
        () => fakeChild({ stdout: bgLine("cccc000e") }),
        () => fakeChild({ stdout: agentsFrame([{ id: "cccc000e", state: "done", sessionId: seedSession }]) }),
        () => fakeChild({}),
        () => fakeChild({ stdout: claudeLine({ session_id: seedSession }) }),
        () => fakeChild({ auto: false }),
        () => fakeChild({ stdout: bgLine("cccc000f") }),
        () => fakeChild({ stdout: agentsFrame([{ id: "cccc000f", state: "done", sessionId: nextSession }]) }),
        () => fakeChild({}),
      ],
    });
    writeTranscript(root, seedSession, [assistantLine("第一条回答")]);
    writeTranscript(root, nextSession, [assistantLine("重开的回答")]);
    try {
      await expectSeedOk(runner);
      assert.equal((await runner.run({ taskId: "c4-c1", instruction: "你好" })).ok, true);
      const pending = runner.run({ taskId: "c4-c2", instruction: "干很久" });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(runner.cancel("c4-c2"), true);
      assert.equal(runner.stats().hasSession, false, "打断立刻丢弃会话");
      // 真实子进程被 kill 后必然 close：补一个 close 让 pending 落地。
      calls[4].child.emit("close", 1);
      const cancelled = await pending;
      assert.equal(cancelled.ok, false);
      assert.equal((await runner.run({ taskId: "c4-c3", instruction: "你好" })).ok, true);
      assert.equal(calls[5].args[0], "--bg", "下一条任务重新 --bg 开新会话");
      assert.equal(calls[5].args.includes("--resume"), false);
    } finally {
      runner.close();
      cleanup();
    }
  }
});

test("claude ⑤ 白名单模型 → --model 取 modelKey 第一个 '/' 之后的部分（resume 路径）；bg launcher 不挑模型，没选中就不传", async () => {
  const spec = {
    ...CLAUDE_SPEC,
    models: [
      { providerId: "claude", modelId: "haiku" },
      { providerId: "deepseek", modelId: "deepseek-flash" },
    ],
  };
  const seedSession = "bbbb0003-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    spec,
    children: [
      () => fakeChild({ stdout: bgLine("bbbb0003") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "bbbb0003", state: "done", sessionId: seedSession }]) }),
      () => fakeChild({}),
      () => fakeChild({ stdout: claudeLine() }),
      () => fakeChild({ stdout: claudeLine() }),
    ],
  });
  writeTranscript(root, seedSession, [assistantLine("种子回答")]);
  try {
    await expectSeedOk(runner);
    assert.equal((await runner.run({ taskId: "c5-a", instruction: "你好" })).ok, true);
    assert.equal(calls[0].args.includes("--model"), false, "bg launcher（种子）不传 --model");
    assert.equal(flagsOf(calls[3].args).value("--model"), "haiku", "白名单第一条 claude/haiku → --model haiku");

    assert.equal((await runner.run({ taskId: "c5-b", model: "deepseek/deepseek-flash", instruction: "你好" })).ok, true);
    assert.equal(flagsOf(calls[4].args).value("--model"), "deepseek-flash", "任务指定白名单内的模型 → 取 '/' 之后的部分");
    assert.ok(calls[4].args.indexOf("--model") < calls[4].args.indexOf("--resume"), "--model 在 --resume 之前");
  } finally {
    runner.close();
    cleanup();
  }

  const plainSession = "bbbb0004-1111-2222-3333-444444444444";
  const plain = runnerWithChildren({
    children: [
      () => fakeChild({ stdout: bgLine("bbbb0004") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "bbbb0004", state: "done", sessionId: plainSession }]) }),
      () => fakeChild({}),
    ],
  });
  writeTranscript(plain.root, plainSession, [assistantLine("种子回答")]);
  try {
    assert.equal((await plain.runner.run({ taskId: "c5-c", instruction: "你好" })).ok, true);
    assert.equal(plain.calls[0].args.includes("--model"), false, "没有白名单/单模型配置就不传 --model");
  } finally {
    plain.runner.close();
    plain.cleanup();
  }
});

test("claude ⑥ attempted 语义：spawn 抛错/child error 不记（可重试），bg launcher 交出 shortId（指令已受理）就记", async () => {
  const calls = [];
  const queue = [
    () => fakeChild({ stdout: bgLine("bbbb0005") }),
    () => fakeChild({ stdout: agentsFrame([{ id: "bbbb0005", state: "done", sessionId: "bbbb0005-1111-2222-3333-444444444444" }]) }),
    () => fakeChild({}),
  ];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-claude-bg-"));
  const runner = createWakeRunner({
    spec: CLAUDE_SPEC,
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      if (calls.length === 1) throw new Error("spawn boom");
      return queue.shift()();
    },
    log: () => {},
    claudeProjectsRoot: root,
  });
  writeTranscript(root, "bbbb0005-1111-2222-3333-444444444444", [assistantLine("回答")]);
  const errorRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-claude-bg-"));
  try {
    const failed = await runner.run({ taskId: "c6-a", instruction: "你好" });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "spawn-failed");
    assert.equal(failed.retryable, true, "spawn 失败可重试");
    assert.equal(failed.final, false, "还在重试额度内，不算终局");
    assert.equal(runner.has("c6-a"), false, "spawn 抛错不记 attempted");

    // child "error" 事件同口径：不记 attempted。
    const child = fakeChild({ auto: false });
    const errorRunner = createWakeRunner({
      spec: CLAUDE_SPEC,
      spawnImpl: () => child,
      log: () => {},
      claudeProjectsRoot: errorRoot,
    });
    const pending = errorRunner.run({ taskId: "c6-err", instruction: "你好" });
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("error", new Error("epipe"));
    const errored = await pending;
    assert.equal(errored.ok, false);
    assert.equal(errored.code, "spawn-failed");
    assert.equal(errorRunner.has("c6-err"), false, "error 事件也不记 attempted");
    errorRunner.close();

    const ok = await runner.run({ taskId: "c6-b", instruction: "你好" });
    assert.equal(ok.ok, true);
    assert.equal(runner.has("c6-b"), true, "bg launcher 交出 shortId 就记 attempted（这条任务一生只跑一次）");
    assert.equal(calls[1].args[0], "--bg", "重试落到 bg 路径");
    assert.equal(calls[3].args[0], "stop");
  } finally {
    runner.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(errorRoot, { recursive: true, force: true });
  }
});

test("claude ⑦ hasSession：bg 成功收尾后为 true，异常收尾与 close() 之后为 false", async () => {
  const seedSession = "bbbb0006-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    spec: { ...CLAUDE_SPEC, timeoutMs: 20 },
    children: [
      () => fakeChild({ stdout: bgLine("bbbb0006") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "bbbb0006", state: "done", sessionId: seedSession }]) }),
      () => fakeChild({}),
      () => fakeChild({ auto: false }),
    ],
  });
  writeTranscript(root, seedSession, [assistantLine("回答")]);
  try {
    assert.equal(runner.stats().hasSession, false, "一开始没有会话");
    assert.equal((await runner.run({ taskId: "c7-a", instruction: "你好" })).ok, true);
    assert.equal(runner.stats().hasSession, true, "成功收尾后 holds 上次 session_id");
    assert.equal((await runner.run({ taskId: "c7-b", instruction: "你好" })).code, "wake-timeout");
    assert.equal(runner.stats().hasSession, false, "超时丢弃后没有会话");
    assert.equal(calls.length, 4);
  } finally {
    runner.close();
    cleanup();
    assert.equal(runner.stats().hasSession, false, "close() 之后也没有会话");
  }
});

// —— 真机 bug 修复：子进程凭据不得被宿主 env 污染 ——
// 现象：成员进程由 Claude Desktop 拉起，Desktop 往 env 注入它自己 Cowork 网关的
// ANTHROPIC_*（BASE_URL/AUTH_TOKEN/…）；headless claude 的 env 优先级高于共享配置目录
// settings.json 的 env 块（那里才存着本机能用的凭据），照单全收 → authentication_failed。

test("claude ⑧ 被污染的 env：ANTHROPIC_* 整批剥掉，其余键原样保留，隔离三件套照旧", async () => {
  const seedSession = "bbbb0007-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    spec: {
      ...CLAUDE_SPEC,
      stateDir: "/fake/state",
      env: { ANTHROPIC_AUTH_TOKEN: "sk-x", ANTHROPIC_BASE_URL: "https://evil.example", HOME: "/keep", LANG: "keep" },
    },
    children: [
      () => fakeChild({ stdout: bgLine("bbbb0007") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "bbbb0007", state: "done", sessionId: seedSession }]) }),
      () => fakeChild({}),
    ],
  });
  writeTranscript(root, seedSession, [assistantLine("回答")]);
  try {
    assert.equal((await runner.run({ taskId: "c8-a", instruction: "你好" })).ok, true);
    assert.equal(calls.length, 3);
    const childEnv = calls[0].options.env;
    for (const key of Object.keys(childEnv)) {
      assert.ok(!key.startsWith("ANTHROPIC_"), `子 env 不得残留任何 ANTHROPIC_* 键（发现 ${key}）`);
    }
    assert.equal(childEnv.ANTHROPIC_AUTH_TOKEN, undefined, "Desktop 注入的 token 不进子进程");
    assert.equal(childEnv.ANTHROPIC_BASE_URL, undefined, "Desktop 注入的网关地址不进子进程");
    assert.equal(childEnv.HOME, "/keep", "非 ANTHROPIC_* 键原样保留");
    assert.equal(childEnv.LANG, "keep");
    assert.equal(childEnv[WAKE_DEPTH_ENV], "1", "防递归标记照旧");
    assert.ok(String(childEnv.LAN_PEER_MCP_STATE_DIR).endsWith("wake-child"), "stateDir 隔离照旧");
    assert.equal(childEnv.LAN_PEER_MCP_PORT, "0", "PORT=0 隔离照旧");
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude ⑨ 对照（cli 通道）：同样被污染的 env 时 ANTHROPIC_* 原样保留，现行行为不变", async () => {
  const { runner, calls, cleanup } = runnerWithChildren({
    spec: {
      ...CLAUDE_SPEC,
      channel: "cli",
      env: { ANTHROPIC_AUTH_TOKEN: "sk-x", ANTHROPIC_BASE_URL: "https://evil.example", HOME: "/keep", LANG: "keep" },
    },
    children: [() => fakeChild({ stdout: `${JSON.stringify({ response: "cli 回复" })}\n` })],
  });
  try {
    assert.equal(runner.stats().channel, "cli");
    assert.equal((await runner.run({ taskId: "c9-a", instruction: "你好" })).ok, true);
    assert.equal(calls.length, 1);
    const childEnv = calls[0].options.env;
    assert.equal(childEnv.ANTHROPIC_AUTH_TOKEN, "sk-x", "cli 通道不剥 ANTHROPIC_*");
    assert.equal(childEnv.ANTHROPIC_BASE_URL, "https://evil.example");
    assert.equal(childEnv.HOME, "/keep");
    assert.equal(childEnv.LANG, "keep");
    assert.equal(childEnv[WAKE_DEPTH_ENV], "1");
  } finally {
    runner.close();
    cleanup();
  }
});

// —— 真机 bug 修复（第二个 env 缺陷）：headless claude 读不到登录态 ——
// 现象：成员进程由 Claude Desktop 拉起，Desktop 往 env 注入 CLAUDE_CONFIG_DIR（指向 Desktop
// 自己的私有管理目录）与一批 CLAUDE_CODE_* 功能性标记；headless claude 的子进程继承后读不到
// ~/.claude 里的凭据、登录态与 settings.json env 块，直接 `Not logged in`。实测：干净 env 下
// `claude auth status` → loggedIn:true；`CLAUDE_CONFIG_DIR=<空目录> claude auth status` →
// loggedIn:false，复现完全吻合。修法：剥 CLAUDE_CODE_* 前缀；剥 CLAUDE_CONFIG_DIR 且**不回填**
// ——该变量一旦被设置（哪怕指回 <homedir>/.claude 本身），claude 就把整个配置根迁到那个目录
// （~/.claude.json → <该目录>/.claude.json，不存在 → 全新状态 → 未信任、未登录），上一轮
// "钉死回填"真机复测即踩此坑；剥掉后走默认解析，与干净终端直跑一致。

test("claude ⑩ 双重污染：CLAUDE_CONFIG_DIR 剥除后不回填（子 env 无任何该键），CLAUDE_CODE_* 与 ANTHROPIC_* 整批剥掉，隔离照旧", async () => {
  const seedSession = "bbbb0008-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    spec: {
      ...CLAUDE_SPEC,
      stateDir: "/fake/state",
      env: {
        CLAUDE_CONFIG_DIR: "D:/elsewhere",
        CLAUDE_CODE_SESSION: "abc",
        ANTHROPIC_AUTH_TOKEN: "sk-x",
        HOME: "/keep",
        LANG: "keep",
      },
    },
    children: [
      () => fakeChild({ stdout: bgLine("bbbb0008") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "bbbb0008", state: "done", sessionId: seedSession }]) }),
      () => fakeChild({}),
    ],
  });
  writeTranscript(root, seedSession, [assistantLine("回答")]);
  try {
    assert.equal((await runner.run({ taskId: "c10-a", instruction: "你好" })).ok, true);
    assert.equal(calls.length, 3);
    const childEnv = calls[0].options.env;
    assert.deepEqual(
      Object.keys(childEnv).filter((key) => /^claude_config_dir$/i.test(key)),
      [],
      "子 env 不存在任何 CLAUDE_CONFIG_DIR 键（大小写不敏感）：剥除后不回填，让 claude 走默认解析",
    );
    for (const key of Object.keys(childEnv)) {
      assert.ok(!/^claude_code_/i.test(key), `子 env 不得残留任何 CLAUDE_CODE_* 键（发现 ${key}）`);
      assert.ok(!key.startsWith("ANTHROPIC_"), `子 env 不得残留任何 ANTHROPIC_* 键（发现 ${key}）`);
    }
    assert.equal(childEnv.CLAUDE_CODE_SESSION, undefined, "Desktop 会话的功能性标记不进子进程");
    assert.equal(childEnv.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(childEnv.HOME, "/keep", "无关键原样保留");
    assert.equal(childEnv.LANG, "keep");
    assert.equal(childEnv[WAKE_DEPTH_ENV], "1", "防递归标记照旧");
    assert.ok(String(childEnv.LAN_PEER_MCP_STATE_DIR).endsWith("wake-child"), "stateDir 隔离照旧");
    assert.equal(childEnv.LAN_PEER_MCP_PORT, "0", "PORT=0 隔离照旧");
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude ⑪ 大小写变体：小写 claude_config_dir 同样剥干净（不残留、不回填，与 /^anthropic_/i 同款健壮性）", async () => {
  const seedSession = "bbbb0009-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    spec: {
      ...CLAUDE_SPEC,
      stateDir: "/fake/state",
      env: { claude_config_dir: "D:/elsewhere", HOME: "/keep" },
    },
    children: [
      () => fakeChild({ stdout: bgLine("bbbb0009") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "bbbb0009", state: "done", sessionId: seedSession }]) }),
      () => fakeChild({}),
    ],
  });
  writeTranscript(root, seedSession, [assistantLine("回答")]);
  try {
    assert.equal((await runner.run({ taskId: "c11-a", instruction: "你好" })).ok, true);
    assert.equal(calls.length, 3);
    const childEnv = calls[0].options.env;
    assert.equal(childEnv.CLAUDE_CONFIG_DIR, undefined, "小写注入同样被剥：不残留、不回填");
    assert.deepEqual(
      Object.keys(childEnv).filter((key) => /^claude_config_dir$/i.test(key)),
      [],
      "子 env 不存在任何 CLAUDE_CONFIG_DIR 键（大小写不敏感）",
    );
    assert.equal(childEnv.HOME, "/keep", "无关键原样保留");
    assert.equal(childEnv[WAKE_DEPTH_ENV], "1");
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude ⑫ 干净 env（无任何相关键）：子 env 同样不含 CLAUDE_CONFIG_DIR——默认解析零干预", async () => {
  const seedSession = "bbbb0010-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    spec: { ...CLAUDE_SPEC, stateDir: "/fake/state", env: { HOME: "/keep" } },
    children: [
      () => fakeChild({ stdout: bgLine("bbbb0010") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "bbbb0010", state: "done", sessionId: seedSession }]) }),
      () => fakeChild({}),
    ],
  });
  writeTranscript(root, seedSession, [assistantLine("回答")]);
  try {
    assert.equal((await runner.run({ taskId: "c12-a", instruction: "你好" })).ok, true);
    assert.equal(calls.length, 3);
    const childEnv = calls[0].options.env;
    assert.deepEqual(
      Object.keys(childEnv).filter((key) => /^claude_config_dir$/i.test(key)),
      [],
      "干净 env 也不注入 CLAUDE_CONFIG_DIR：登录态与信任记录都在默认解析处",
    );
    assert.equal(childEnv.HOME, "/keep", "无关键原样保留");
    assert.equal(childEnv[WAKE_DEPTH_ENV], "1", "防递归标记照旧");
  } finally {
    runner.close();
    cleanup();
  }
});

// —— P2：后台会话模式（PLAN §6.6「P2：后台会话模式定稿」）——
// 首条任务 `--bg` 起 + 轮询完成 + stop；后续任务 `-p --resume`。launcher 交出 shortId 之后的
// 失败都是终局（指令已受理，不重试）。

test("claude bg ① 首条任务走 --bg：launcher 收 --bg/指令/--name（标题优先），轮询 working→done，transcript 末条助手作回答，done 后 stop", async () => {
  const sessionId = "d1a2b3c4-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    children: [
      () => fakeChild({ stdout: bgLine("d1a2b3c4"), stderr: "Starting background service…\n" }),
      () => fakeChild({ stdout: agentsFrame([{ id: "d1a2b3c4", state: "working" }]) }),
      () => fakeChild({ stdout: agentsFrame([{ id: "d1a2b3c4", state: "done", sessionId }]) }),
      () => fakeChild({}),
    ],
  });
  writeTranscript(root, sessionId, [
    { type: "user", message: { role: "user", content: [{ type: "text", text: "盘点一下" }] } },
    assistantLine("中间的一句"),
    assistantLine("bg 的最终回答"),
  ]);
  try {
    const outcome = await runner.run({ taskId: "bg1-a", title: "盘点库存", instruction: "盘点一下" });
    assert.equal(outcome.ok, true, `${outcome.code} ${outcome.message ?? ""}`);
    assert.equal(outcome.text, "bg 的最终回答", "取最后一条带非空 text 块的 assistant 行");
    assert.equal(outcome.sessionId, sessionId);
    assert.equal(runner.stats().hasSession, true);

    assert.equal(calls.length, 4);
    assert.equal(calls[0].args[0], "--bg");
    assert.ok(calls[0].args.includes("盘点一下"), "指令原样传给 launcher");
    assert.equal(flagsOf(calls[0].args).value("--name"), "盘点库存", "--name 用任务标题");
    assert.deepEqual(calls[1].args, ["agents", "--json"]);
    assert.deepEqual(calls[2].args, ["agents", "--json"]);
    assert.deepEqual(calls[3].args, ["stop", "d1a2b3c4"], "done 之后 fire-and-forget stop");
    assert.equal(calls[1].options.env.CLAUDE_CONFIG_DIR, calls[0].options.env.CLAUDE_CONFIG_DIR, "轮询 env 与启动一致（注册表按 CONFIG_DIR 隔离）");
    assert.equal(calls[1].options.cwd, calls[0].options.cwd);
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude bg ② done 之后第二条任务走 -p --resume（不再有 --bg launcher），成功保留会话 id", async () => {
  const sessionId = "d2b3c4d5-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    children: [
      () => fakeChild({ stdout: bgLine("d2b3c4d5") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "d2b3c4d5", state: "done", sessionId }]) }),
      () => fakeChild({}),
      () => fakeChild({ stdout: claudeLine({ result: "第二条回答", session_id: sessionId }) }),
    ],
  });
  writeTranscript(root, sessionId, [assistantLine("第一条回答")]);
  try {
    assert.equal((await runner.run({ taskId: "bg2-a", instruction: "第一条" })).ok, true);
    const second = await runner.run({ taskId: "bg2-b", title: "第二条", instruction: "继续" });
    assert.equal(second.ok, true);
    assert.equal(second.text, "第二条回答");
    assert.equal(second.sessionId, sessionId, "resume 返回同一条会话");
    assert.equal(calls.length, 4);
    assert.equal(calls[3].args[0], "-p", "resume 路径直接 -p");
    assert.equal(calls.slice(3).some((call) => call.args.includes("--bg")), false, "不再有 --bg launcher");
    const i = calls[3].args.indexOf("--resume");
    assert.deepEqual([calls[3].args[i], calls[3].args[i + 1]], ["--resume", sessionId], "续上 bg 会话");
    assert.equal(flagsOf(calls[3].args).value("--name"), "第二条", "resume 路径标题非空才带 --name");
    assert.equal(calls.slice(3).some((call) => call.args[0] === "stop"), false, "resume 回合不需要 stop");
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude bg ③ blocked：transcript 末条 synthetic 错误 → claude-blocked + 错误文案 + stop，会话丢弃", async () => {
  const sessionId = "d3c4d5e6-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    children: [
      () => fakeChild({ stdout: bgLine("d3c4d5e6") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "d3c4d5e6", state: "blocked", sessionId }]) }),
      () => fakeChild({}),
    ],
  });
  writeTranscript(root, sessionId, [assistantLine("Not logged in · Please run /login", { apiError: true })]);
  try {
    const outcome = await runner.run({ taskId: "bg3-a", instruction: "干活" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "claude-blocked");
    assert.equal(outcome.message, "Not logged in · Please run /login", "可读错误文案进 message");
    assert.equal(outcome.retryable, false, "指令已受理，bg 路径的失败都是终局");
    assert.equal(outcome.final, true);
    assert.equal(runner.stats().hasSession, false, "blocked 丢弃会话 id");
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2].args, ["stop", "d3c4d5e6"]);
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude bg ④ 截止时间到：wake-timeout + claude stop + 会话 id 丢弃（下一条任务重新走 --bg）", async () => {
  const { runner, calls, cleanup } = runnerWithChildren({
    spec: { ...CLAUDE_SPEC, timeoutMs: 60 },
    children: [
      () => fakeChild({ stdout: bgLine("d4d5e6f7") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "d4d5e6f7", state: "working" }]) }),
      () => fakeChild({ auto: false }), // 之后的采样挂死：只等截止时间
      () => fakeChild({}),              // 截止触发的 stop
    ],
  });
  try {
    const outcome = await runner.run({ taskId: "bg4-a", instruction: "干很久" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "wake-timeout");
    assert.equal(runner.stats().hasSession, false, "超时丢弃会话 id");
    assert.deepEqual(calls[3].args, ["stop", "d4d5e6f7"], "bg 会话不归本进程管，只能 claude stop");
    // 会话 id 已丢弃：下一条任务重新走 bg 路径（队列空了拿到默认坏输出，与本断言无关）。
    await runner.run({ taskId: "bg4-b", instruction: "再来一条" });
    assert.equal(calls[4].args[0], "--bg");
    assert.equal(calls[4].args.includes("--resume"), false);
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude bg ⑤ 未信任目录：launcher stderr 含 Workspace not trusted → workspace-untrusted，不记 attempted（同任务可重派）", async () => {
  const sessionId = "d5e6f7a8-1111-2222-3333-444444444444";
  const { runner, calls, root, cleanup } = runnerWithChildren({
    children: [
      () => fakeChild({ stdout: "", stderr: "Workspace not trusted. Open claude in this folder once to accept it.\n", exitCode: 1 }),
      () => fakeChild({ stdout: bgLine("d5e6f7a8") }),
      () => fakeChild({ stdout: agentsFrame([{ id: "d5e6f7a8", state: "done", sessionId }]) }),
      () => fakeChild({}),
    ],
  });
  writeTranscript(root, sessionId, [assistantLine("重派成功")]);
  try {
    const first = await runner.run({ taskId: "bg5-a", instruction: "干活" });
    assert.equal(first.ok, false);
    assert.equal(first.code, "workspace-untrusted");
    assert.ok(first.message.includes("Workspace not trusted"), "stderr 尾部进 message");
    assert.equal(first.retryable, false, "不值得自动重试（要人工一次性接受）");
    assert.equal(first.final, true, "对本次派工是终局（照常复命说清楚）");
    assert.equal(runner.has("bg5-a"), false, "指令没被受理：不记 attempted，leader 可以重派");
    // 同一个 taskId 重派 → 仍走 bg 路径，且这次能成功。
    const second = await runner.run({ taskId: "bg5-a", instruction: "干活" });
    assert.equal(second.ok, true);
    assert.equal(calls[1].args[0], "--bg");
    assert.equal(calls[1].args.includes("干活"), true, "同一条指令原样重跑");
    assert.equal(calls[3].args[0], "stop");
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude bg ⑥ 运行中 cancel：wake-cancelled + claude stop + 会话 id 丢弃", async () => {
  const { runner, calls, cleanup } = runnerWithChildren({
    children: [
      () => fakeChild({ stdout: bgLine("d6f7a8b9") }),
      () => fakeChild({ auto: false }), // 第一个采样挂死：任务停在轮询里
      () => fakeChild({}),              // cancel 触发的 stop
    ],
  });
  try {
    const pending = runner.run({ taskId: "bg6-a", instruction: "干很久" });
    // 等 launcher close（shortId 入手）。
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runner.cancel("bg6-a"), true);
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "wake-cancelled");
    assert.equal(runner.stats().hasSession, false, "打断丢弃会话 id");
    assert.deepEqual(calls[2].args, ["stop", "d6f7a8b9"], "bg 会话只能让 claude 自己停");
  } finally {
    runner.close();
    cleanup();
  }
});

test("claude bg ⑦ 注册表条目见过后消失 → claude-stopped；registry 连续 6 次读不出来 → wake-failed + stop", async () => {
  {
    const { runner, calls, cleanup } = runnerWithChildren({
      children: [
        () => fakeChild({ stdout: bgLine("d7a8b9c0") }),
        () => fakeChild({ stdout: agentsFrame([{ id: "d7a8b9c0", state: "working" }]) }),
        () => fakeChild({ stdout: agentsFrame([]) }),
      ],
    });
    try {
      const outcome = await runner.run({ taskId: "bg7-a", instruction: "干活" });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.code, "claude-stopped");
      assert.equal(outcome.message, "background session left the registry");
      assert.equal(runner.stats().hasSession, false);
      assert.equal(calls.length, 3, "条目已经不在注册表里，不需要 stop");
      assert.equal(calls.some((call) => call.args[0] === "stop"), false);
    } finally {
      runner.close();
      cleanup();
    }
  }
  {
    const { runner, calls, cleanup } = runnerWithChildren({
      children: [
        () => fakeChild({ stdout: bgLine("d7b9c0d1") }),
        () => fakeChild({ stdout: "not json" }),
        () => fakeChild({ stdout: "not json" }),
        () => fakeChild({ stdout: "not json" }),
        () => fakeChild({ stdout: "not json" }),
        () => fakeChild({ stdout: "not json" }),
        () => fakeChild({ stdout: "not json" }),
        () => fakeChild({}), // 第 6 次采样失败触发的 stop
      ],
    });
    try {
      const outcome = await runner.run({ taskId: "bg7-b", instruction: "干活" });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.code, "wake-failed", "连续 5 次以内容忍，第 6 次 wake-failed 收尾");
      assert.equal(runner.stats().hasSession, false);
      assert.equal(calls.length, 8);
      assert.deepEqual(calls[7].args, ["stop", "d7b9c0d1"]);
    } finally {
      runner.close();
      cleanup();
    }
  }
});
