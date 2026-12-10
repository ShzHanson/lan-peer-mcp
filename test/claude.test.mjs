// M11 验收用例（PLAN §6.6「CLI 通道定稿」）：唤醒器第三条通道 `claude`。
//
// 覆盖九件事：spawn 形状（直接 spawn exe，不套 node 前缀）、成功解析（stderr 的
// unrecognized_model 是噪音，绝不参与判定）、--resume 续聊与 --name、异常收尾一律丢弃
// 会话（bad-output / 超时 / cancel 之后下一条任务不带 --resume）、白名单模型的 --model
// 映射（取 modelKey 第一个 "/" 之后的部分）、attempted 语义与 cli 一致、hasSession 视图、
// 被 Desktop 污染的 env（ANTHROPIC_* / CLAUDE_CODE_* / CLAUDE_CONFIG_DIR）在 claude 通道
// 整批剥掉（CONFIG_DIR 回填共享真目录）而 cli 通道照旧。
//
// 全部走假子进程（fakeChild），绝不真跑 claude。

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

/** claude 无头输出的一行 JSON（`claude -p X --output-format json` 的实测形状）。 */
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
 */
function runnerWithChildren({ spec = CLAUDE_SPEC, children = [] } = {}) {
  const calls = [];
  const queue = [...children];
  const spawnImpl = (command, args, options) => {
    const factory = queue.length > 0 ? queue.shift() : () => fakeChild({ stdout: claudeLine() });
    const child = factory();
    calls.push({ command, args, options, child });
    return child;
  };
  const runner = createWakeRunner({ spec, spawnImpl, log: () => {} });
  return { runner, calls };
}

function flagsOf(args) {
  return { indexOf: (flag) => args.indexOf(flag), value: (flag) => args[args.indexOf(flag) + 1] };
}

test("claude ① spawn 形状：直接 spawn exe（不带 node 前缀），基础 flags 齐全，env 隔离照旧、无 ZCODE_* 变量", async () => {
  const { runner, calls } = runnerWithChildren({
    spec: { ...CLAUDE_SPEC, providerConfig: "/fake/personal.json", stateDir: "/fake/state" },
  });
  try {
    assert.equal(runner.isEnabled(), true);
    assert.equal(runner.stats().channel, "claude");
    const outcome = await runner.run({ taskId: "c1-a", instruction: "你好" });
    assert.equal(outcome.ok, true);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, CLAUDE_SPEC.cli, "spawn 的第一个参数就是 spec.cli");
    assert.notEqual(calls[0].command, CLAUDE_SPEC.node, "claude.exe 是原生 PE，不套 spec.node 前缀");
    assert.deepEqual(calls[0].args.slice(0, 6), ["-p", "你好", "--output-format", "json", "--permission-prompts", "none"]);
    assert.equal(calls[0].args.includes("--resume"), false, "没有会话历史就不续聊");
    assert.equal(calls[0].args.includes("--name"), false, "任务没有标题就不传 --name");
    assert.deepEqual(calls[0].options.stdio, ["ignore", "pipe", "pipe"], "stdout/stderr 只管道读取");
    assert.equal(calls[0].options.cwd, CLAUDE_SPEC.cwd);
    assert.equal(calls[0].options.env[WAKE_DEPTH_ENV], "1", "防递归标记照旧");
    assert.ok(String(calls[0].options.env.LAN_PEER_MCP_STATE_DIR).endsWith("wake-child"), "子进程用一次性身份目录");
    assert.equal(calls[0].options.env.LAN_PEER_MCP_PORT, "0", "子进程里那个实例用临时端口");
    assert.equal(calls[0].options.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, undefined, "claude 通道不设 ZCODE_* provider 变量");
    assert.equal(calls[0].options.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, undefined);
  } finally {
    runner.close();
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

test("claude ② 成功解析：result/session_id/subtype 全对才算成功；stderr 的 unrecognized_model 与 stdout 杂音都不影响", async () => {
  const { runner, calls } = runnerWithChildren({
    children: [
      () => fakeChild({ stdout: claudeLine({ result: "回复正文", session_id: "sess-c1" }), stderr: 'Unrecognized model name "claude-haiku" [unrecognized_model]\n' }),
      // 杂音包着 JSON：整体 JSON.parse 失败，退而取最后一个平衡的 JSON 对象。
      () => fakeChild({ stdout: `提示：下面才是结果\n${claudeLine({ result: "带杂音也行", session_id: "sess-c2" })}尾部 junk {` }),
      () => fakeChild({ stdout: claudeLine({ subtype: "error_max_turns", result: "半截话" }) }),
      () => fakeChild({ stdout: claudeLine({ is_error: true, result: "出错了" }) }),
      () => fakeChild({ stdout: claudeLine({ result: "" }) }),
      () => fakeChild({ stdout: "totally not json" }),
    ],
  });
  try {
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
    assert.equal(calls.length, 6);
  } finally {
    runner.close();
  }
});

test("claude ③ 续聊：第二次任务带 --resume <上次 session_id>；task.title 非空才带 --name", async () => {
  const { runner, calls } = runnerWithChildren({
    children: [
      () => fakeChild({ stdout: claudeLine({ session_id: "sess-c1" }) }),
      () => fakeChild({ stdout: claudeLine({ session_id: "sess-c1" }) }),
      () => fakeChild({ stdout: claudeLine({ session_id: "sess-c1" }) }),
    ],
  });
  try {
    await runner.run({ taskId: "c3-a", instruction: "第一条" });
    await runner.run({ taskId: "c3-b", title: "标题任务", instruction: "第二条" });
    await runner.run({ taskId: "c3-c", title: "   ", instruction: "第三条" });

    assert.equal(calls[0].args.includes("--resume"), false, "第一条任务没有会话历史");
    assert.deepEqual(
      (() => {
        const i = calls[1].args.indexOf("--resume");
        return [calls[1].args[i], calls[1].args[i + 1]];
      })(),
      ["--resume", "sess-c1"],
      "第二条任务续上第一条的会话",
    );
    assert.equal(flagsOf(calls[1].args).value("--name"), "标题任务", "有标题就传 --name");
    const base = calls[1].args.indexOf("--permission-prompts");
    const model = calls[1].args.indexOf("--model");
    const resume = calls[1].args.indexOf("--resume");
    const name = calls[1].args.indexOf("--name");
    assert.ok(base > 0 && base < (model === -1 ? resume : model) && resume < name, "追加顺序：base → (--model) → --resume → --name");
    assert.equal(calls[2].args.includes("--name"), false, "空白标题不算非空");
  } finally {
    runner.close();
  }
});

test("claude ④ 异常收尾一律丢弃会话：bad-output / 超时 / cancel 之后，下一次任务不带 --resume", async () => {
  // —— bad-output：成功一次 → 坏输出 → 下一次不带 --resume
  {
    const { runner, calls } = runnerWithChildren({
      children: [() => fakeChild({ stdout: claudeLine({ session_id: "sess-bad" }) }), () => fakeChild({ stdout: "not json" }), () => fakeChild({ stdout: claudeLine() })],
    });
    try {
      assert.equal((await runner.run({ taskId: "c4-a1", instruction: "你好" })).ok, true);
      assert.equal((await runner.run({ taskId: "c4-a2", instruction: "你好" })).code, "bad-output");
      assert.equal(runner.stats().hasSession, false, "坏输出把会话丢掉");
      assert.equal((await runner.run({ taskId: "c4-a3", instruction: "你好" })).ok, true);
      assert.equal(calls[2].args.includes("--resume"), false, "下一条任务开新会话");
    } finally {
      runner.close();
    }
  }

  // —— 超时：成功一次 → 子进程不吭声到超时 → 下一次不带 --resume
  {
    const { runner, calls } = runnerWithChildren({
      spec: { ...CLAUDE_SPEC, timeoutMs: 20 },
      children: [() => fakeChild({ stdout: claudeLine({ session_id: "sess-to" }) }), () => fakeChild({ auto: false }), () => fakeChild({ stdout: claudeLine() })],
    });
    try {
      assert.equal((await runner.run({ taskId: "c4-b1", instruction: "你好" })).ok, true);
      assert.equal((await runner.run({ taskId: "c4-b2", instruction: "你好" })).code, "wake-timeout");
      assert.equal(runner.stats().hasSession, false, "超时把会话丢掉");
      assert.equal((await runner.run({ taskId: "c4-b3", instruction: "你好" })).ok, true);
      assert.equal(calls[2].args.includes("--resume"), false);
    } finally {
      runner.close();
    }
  }

  // —— cancel：成功一次 → 在跑的任务被打断 → 下一次不带 --resume
  {
    const { runner, calls } = runnerWithChildren({
      children: [() => fakeChild({ stdout: claudeLine({ session_id: "sess-cancel" }) }), () => fakeChild({ auto: false }), () => fakeChild({ stdout: claudeLine() })],
    });
    try {
      assert.equal((await runner.run({ taskId: "c4-c1", instruction: "你好" })).ok, true);
      const pending = runner.run({ taskId: "c4-c2", instruction: "干很久" });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(runner.cancel("c4-c2"), true);
      assert.equal(runner.stats().hasSession, false, "打断立刻丢弃会话");
      // 真实子进程被 kill 后必然 close：补一个 close 让 pending 落地。
      calls[1].child.emit("close", 1);
      const cancelled = await pending;
      assert.equal(cancelled.ok, false);
      assert.equal((await runner.run({ taskId: "c4-c3", instruction: "你好" })).ok, true);
      assert.equal(calls[2].args.includes("--resume"), false);
    } finally {
      runner.close();
    }
  }
});

test("claude ⑤ 白名单模型 → --model 取 modelKey 第一个 '/' 之后的部分；没选中就不传", async () => {
  const spec = {
    ...CLAUDE_SPEC,
    models: [
      { providerId: "claude", modelId: "haiku" },
      { providerId: "deepseek", modelId: "deepseek-flash" },
    ],
  };
  const { runner, calls } = runnerWithChildren({
    spec,
    children: [() => fakeChild({ stdout: claudeLine() }), () => fakeChild({ stdout: claudeLine() })],
  });
  try {
    assert.equal((await runner.run({ taskId: "c5-a", instruction: "你好" })).ok, true);
    assert.equal(flagsOf(calls[0].args).value("--model"), "haiku", "白名单第一条 claude/haiku → --model haiku");

    assert.equal((await runner.run({ taskId: "c5-b", model: "deepseek/deepseek-flash", instruction: "你好" })).ok, true);
    assert.equal(flagsOf(calls[1].args).value("--model"), "deepseek-flash", "任务指定白名单内的模型 → 取 '/' 之后的部分");
    assert.ok(calls[1].args.indexOf("--model") < calls[1].args.indexOf("--resume"), "--model 在 --resume 之前");
  } finally {
    runner.close();
  }

  const plain = runnerWithChildren({});
  try {
    assert.equal((await plain.runner.run({ taskId: "c5-c", instruction: "你好" })).ok, true);
    assert.equal(plain.calls[0].args.includes("--model"), false, "没有白名单/单模型配置就不传 --model");
  } finally {
    plain.runner.close();
  }
});

test("claude ⑥ attempted 语义与 cli 一致：spawn 抛错不记（可重试），正常跑完记", async () => {
  const calls = [];
  const runner = createWakeRunner({
    spec: CLAUDE_SPEC,
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      if (calls.length === 1) throw new Error("spawn boom");
      return fakeChild({ stdout: claudeLine({ session_id: "sess-c1" }) });
    },
    log: () => {},
  });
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
    assert.equal(runner.has("c6-b"), true, "正常跑完记 attempted（这条任务一生只跑一次）");
  } finally {
    runner.close();
  }
});

test("claude ⑦ hasSession：claude 会话在手为 true，异常收尾与 close() 之后为 false", async () => {
  const { runner, calls } = runnerWithChildren({
    spec: { ...CLAUDE_SPEC, timeoutMs: 20 },
    children: [() => fakeChild({ stdout: claudeLine({ session_id: "sess-h" }) }), () => fakeChild({ auto: false })],
  });
  try {
    assert.equal(runner.stats().hasSession, false, "一开始没有会话");
    assert.equal((await runner.run({ taskId: "c7-a", instruction: "你好" })).ok, true);
    assert.equal(runner.stats().hasSession, true, "成功收尾后 holds 上次 session_id");
    assert.equal((await runner.run({ taskId: "c7-b", instruction: "你好" })).code, "wake-timeout");
    assert.equal(runner.stats().hasSession, false, "超时丢弃后没有会话");
    assert.equal(calls.length, 2);
  } finally {
    runner.close();
    assert.equal(runner.stats().hasSession, false, "close() 之后也没有会话");
  }
});

// —— 真机 bug 修复：子进程凭据不得被宿主 env 污染 ——
// 现象：成员进程由 Claude Desktop 拉起，Desktop 往 env 注入它自己 Cowork 网关的
// ANTHROPIC_*（BASE_URL/AUTH_TOKEN/…）；headless claude 的 env 优先级高于共享配置目录
// settings.json 的 env 块（那里才存着本机能用的凭据），照单全收 → authentication_failed。

test("claude ⑧ 被污染的 env：ANTHROPIC_* 整批剥掉，其余键原样保留，隔离三件套照旧", async () => {
  const { runner, calls } = runnerWithChildren({
    spec: {
      ...CLAUDE_SPEC,
      stateDir: "/fake/state",
      env: { ANTHROPIC_AUTH_TOKEN: "sk-x", ANTHROPIC_BASE_URL: "https://evil.example", HOME: "/keep", LANG: "keep" },
    },
  });
  try {
    assert.equal((await runner.run({ taskId: "c8-a", instruction: "你好" })).ok, true);
    assert.equal(calls.length, 1);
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
  }
});

test("claude ⑨ 对照（cli 通道）：同样被污染的 env 时 ANTHROPIC_* 原样保留，现行行为不变", async () => {
  const { runner, calls } = runnerWithChildren({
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
  }
});

// —— 真机 bug 修复（第二个 env 缺陷）：headless claude 读不到登录态 ——
// 现象：成员进程由 Claude Desktop 拉起，Desktop 往 env 注入 CLAUDE_CONFIG_DIR（指向 Desktop
// 自己的私有管理目录）与一批 CLAUDE_CODE_* 功能性标记；headless claude 的子进程继承后读不到
// ~/.claude 里的凭据、登录态与 settings.json env 块，直接 `Not logged in`。实测：干净 env 下
// `claude auth status` → loggedIn:true；`CLAUDE_CONFIG_DIR=<空目录> claude auth status` →
// loggedIn:false，复现完全吻合。修法：剥 CLAUDE_CODE_* 前缀；剥 CLAUDE_CONFIG_DIR 后显式回填
// <homedir>/.claude，凭据与登录态永远从共享真配置目录读。

test("claude ⑩ 双重污染：CLAUDE_CONFIG_DIR 回填 homedir/.claude，CLAUDE_CODE_* 与 ANTHROPIC_* 整批剥掉，隔离照旧", async () => {
  const { runner, calls } = runnerWithChildren({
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
  });
  try {
    assert.equal((await runner.run({ taskId: "c10-a", instruction: "你好" })).ok, true);
    assert.equal(calls.length, 1);
    const childEnv = calls[0].options.env;
    assert.equal(
      childEnv.CLAUDE_CONFIG_DIR,
      path.join(os.homedir(), ".claude"),
      "Desktop 注入的私有目录被剥掉，回填为共享真配置目录",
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
  }
});

test("claude ⑪ 大小写变体：小写 claude_config_dir 同样剥掉并回填（与 /^anthropic_/i 同款健壮性）", async () => {
  const { runner, calls } = runnerWithChildren({
    spec: {
      ...CLAUDE_SPEC,
      stateDir: "/fake/state",
      env: { claude_config_dir: "D:/elsewhere", HOME: "/keep" },
    },
  });
  try {
    assert.equal((await runner.run({ taskId: "c11-a", instruction: "你好" })).ok, true);
    assert.equal(calls.length, 1);
    const childEnv = calls[0].options.env;
    assert.equal(childEnv.CLAUDE_CONFIG_DIR, path.join(os.homedir(), ".claude"), "小写注入同样被剥，回填共享真配置目录");
    assert.deepEqual(
      Object.keys(childEnv).filter((key) => /^claude_config_dir$/i.test(key)),
      ["CLAUDE_CONFIG_DIR"],
      "只剩回填的规范键，大小写变体不残留",
    );
    assert.equal(childEnv.HOME, "/keep", "无关键原样保留");
    assert.equal(childEnv[WAKE_DEPTH_ENV], "1");
  } finally {
    runner.close();
  }
});
