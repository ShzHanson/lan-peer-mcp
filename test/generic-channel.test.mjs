// 第四条唤醒通道 `generic` 的验收用例：配置驱动的通用无头 CLI 唤醒（PLAN §6.6「P2」之后；
// 首个消费者：DSH 桌面版 —— Electron exe 以 ELECTRON_RUN_AS_NODE=1 跑 asar 内 cli.js，
// `dsh headless "<任务>" --json` 输出 NDJSON，type:"final" 行带 text 与 reason）。
//
// 覆盖（①-⑦）：配置门（channel generic 缺 command / 缺 args → wake.json 无效，唤醒关闭）、
// 启动形状（spawn 的是 generic.command 而非 spec.cli/spec.node 前缀，{instruction}/{title}
// 逐元素占位符替换 —— 整串含占位符也替换，env 合并 generic.env 且隔离三件套照旧）、NDJSON
// 解析（噪音行 + 多条事件行，最后一条 final 胜出；sessionId 只回给调用方，hasSession 恒 false）、
// generic-error（final.reason.kind==="error"）、bad-output（无 final 行 / final 无可用 text）、
// 超时与 cancel 的 kill 口径（与 cli 通道一致）、attempted 语义（spawn 抛错不记，close 记）。
//
// 全部走假子进程（fakeChild），绝不真跑任何外部 CLI。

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

const GENERIC_SPEC = {
  node: process.execPath,
  cli: "/fake/zcode.cjs", // generic 通道不使用（spawn 的是 generic.command）；留着以证明没被用上
  cwd: "/fake/workspace",
  channel: "generic",
  timeoutMs: 5000,
  env: {},
  generic: {
    command: "/fake/dsh.exe",
    args: ["headless", "{instruction}", "--json"],
    env: null,
    resultType: "final",
    textField: "text",
  },
};

/** 通用无头 CLI 输出的一行 NDJSON（type:"final" 带正文与可选会话 id）。 */
function finalLine(overrides = {}) {
  return JSON.stringify({ type: "final", text: "默认回答", ...overrides }) + "\n";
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
 * runner + spawn 记账。children 是一个工厂队列：第 n 次 spawn 调第 n 个工厂当场造一个假子进程
 * （不能提前造 —— auto 子进程的 setImmediate 会赶在 spawn 之前就把 close 发掉）；队列空了就给
 * 一个默认成功的（用例只关心 spawn 形状时省事）。
 */
function runnerWithChildren({ spec = GENERIC_SPEC, children = [] } = {}) {
  const calls = [];
  const queue = [...children];
  const spawnImpl = (command, args, options) => {
    const factory = queue.length > 0 ? queue.shift() : () => fakeChild({ stdout: finalLine() });
    const child = factory();
    calls.push({ command, args, options, child });
    return child;
  };
  const runner = createWakeRunner({ spec, spawnImpl, log: () => {} });
  return { runner, calls, cleanup: () => runner.close() };
}

test("generic ① 配置门：channel generic 缺 command / 缺 args / args 不是全字符串数组 → wake.json 无效（唤醒关闭）", () => {
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-generic-cfg-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const file = path.join(dir, "wake.json");
    const write = (content) => fs.writeFileSync(file, JSON.stringify(content), "utf8");

    write({ channel: "generic", cwd: "/ws" });
    assert.equal(readWakeSpecFile(file), null, "缺整个 generic 块");
    write({ channel: "generic", cwd: "/ws", generic: { args: ["headless", "{instruction}"] } });
    assert.equal(readWakeSpecFile(file), null, "缺 command");
    write({ channel: "generic", cwd: "/ws", generic: { command: "/x/dsh.exe" } });
    assert.equal(readWakeSpecFile(file), null, "缺 args");
    write({ channel: "generic", cwd: "/ws", generic: { command: "/x/dsh.exe", args: [] } });
    assert.equal(readWakeSpecFile(file), null, "args 空数组");
    write({ channel: "generic", cwd: "/ws", generic: { command: "/x/dsh.exe", args: ["headless", 7] } });
    assert.equal(readWakeSpecFile(file), null, "args 元素非字符串");
    write({ channel: "generic", generic: { command: "/x/dsh.exe", args: ["{instruction}"] } });
    assert.equal(readWakeSpecFile(file), null, "cwd 照旧必填");

    // 齐了就有效：resultType/textField 用默认值，generic.env 可省略，cli 字段不要求（对 generic 无意义）。
    write({ channel: "generic", cwd: "/ws", generic: { command: " /x/dsh.exe ", args: ["headless", "{instruction}", "--json"] } });
    const spec = readWakeSpecFile(file);
    assert.notEqual(spec, null, "command + args + cwd 齐全 → 有效");
    assert.equal(spec.channel, "generic");
    assert.equal(spec.cli, null, "cli 字段对 generic 无意义，不要求存在");
    assert.equal(spec.generic.command, "/x/dsh.exe", "command 去首尾空白");
    assert.deepEqual(spec.generic.args, ["headless", "{instruction}", "--json"]);
    assert.equal(spec.generic.resultType, "final", "resultType 缺省 final");
    assert.equal(spec.generic.textField, "text", "textField 缺省 text");
    assert.equal(spec.generic.env, null, "generic.env 可省略");
    assert.equal(readWakeSpecFile(file, { [WAKE_DEPTH_ENV]: "1" }), null, "唤醒子进程里一律不认文件（既有口径）");

    // 从文件起 runner：无效配置 = 唤醒关闭；换成有效配置当拍启用（热加载既有口径）。
    write({ channel: "generic", cwd: "/ws" });
    const runner = createWakeRunner({ spec: null, configFile: file, configReloadMs: 0, log: () => {} });
    try {
      assert.equal(runner.isEnabled(), false, "无效配置 → 唤醒关闭");
      write({ channel: "generic", cwd: "/ws", generic: { command: "/x/dsh.exe", args: ["{instruction}"] } });
      assert.equal(runner.isEnabled(), true, "换成有效配置当拍启用");
      assert.equal(runner.stats().channel, "generic");
    } finally {
      runner.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // env 式配置表达不了 generic 的 command/args 数组：env 声明 generic 即配置无效 → null（唤醒关闭）。
  assert.equal(
    readWakeConfig({ [WAKE_CLI_ENV]: "/x/zcode.cjs", [WAKE_CWD_ENV]: "/ws", [WAKE_CHANNEL_ENV]: "generic" }),
    null,
    "env 通道给不出 generic.command/args → 无效",
  );
});

test("generic ② 启动形状：spawn 的是 generic.command（非 spec.cli/spec.node 前缀），{instruction}/{title} 逐元素替换（整串含占位符也替换），env 合并 generic.env 且隔离三件套照旧", async () => {
  const spec = {
    ...GENERIC_SPEC,
    stateDir: "/fake/state",
    env: { HOME: "/keep", DSH_TOKEN: "from-host" },
    generic: {
      command: "/fake/dsh.exe",
      args: ["--task={instruction}", "--name", "{title}", "--json"],
      env: { ELECTRON_RUN_AS_NODE: "1", DSH_TOKEN: "tok-1" },
      resultType: "final",
      textField: "text",
    },
  };
  const { runner, calls, cleanup } = runnerWithChildren({
    spec,
    children: [() => fakeChild({ stdout: finalLine({ text: "好" }) })],
  });
  try {
    assert.equal(runner.isEnabled(), true);
    assert.equal(runner.stats().channel, "generic");
    const outcome = await runner.run({ taskId: "g2-a", title: "盘点库存", instruction: "你好" });
    assert.equal(outcome.ok, true, `${outcome.code} ${outcome.message ?? ""}`);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "/fake/dsh.exe", "spawn 的第一个参数就是 generic.command");
    assert.notEqual(calls[0].command, spec.cli, "不是 spec.cli（cli 字段对 generic 无意义）");
    assert.notEqual(calls[0].command, spec.node, "也不套 spec.node 前缀（command 直接 spawn）");
    assert.deepEqual(
      calls[0].args,
      ["--task=你好", "--name", "盘点库存", "--json"],
      "{instruction} 与 {title} 逐元素替换；嵌在整串里的占位符同样替换",
    );
    assert.deepEqual(calls[0].options.stdio, ["ignore", "pipe", "pipe"], "stdout/stderr 只管道读取");
    assert.equal(calls[0].options.cwd, spec.cwd, "cwd 用 spec.cwd");
    const env = calls[0].options.env;
    assert.equal(env.ELECTRON_RUN_AS_NODE, "1", "generic.env 进了子进程 env");
    assert.equal(env.DSH_TOKEN, "tok-1", "generic.env 优先于宿主 env");
    assert.equal(env.HOME, "/keep", "宿主 env 其余键原样保留");
    assert.equal(env[WAKE_DEPTH_ENV], "1", "防递归标记照旧");
    assert.ok(String(env.LAN_PEER_MCP_STATE_DIR).endsWith("wake-child"), "stateDir 隔离照旧");
    assert.equal(env.LAN_PEER_MCP_PORT, "0", "PORT=0 隔离照旧");

    // 无标题：{title} 退回 taskId。
    await runner.run({ taskId: "g2-b", instruction: "再查一次" });
    assert.deepEqual(calls[1].args, ["--task=再查一次", "--name", "g2-b", "--json"], "无标题时 {title} 退回 taskId");
  } finally {
    cleanup();
  }
});

test("generic ③ NDJSON 解析：噪音行 + 多条事件行里取最后一条 final 的 text；sessionId 回给调用方但 hasSession 恒 false", async () => {
  const { runner, calls, cleanup } = runnerWithChildren({
    children: [
      () =>
        fakeChild({
          stdout: [
            "DSH headless 启动中…", // 非 JSON 前缀行：跳过，不因此失败
            JSON.stringify({ type: "system", text: "boot ok" }),
            JSON.stringify({ type: "final", text: "旧的回答", sessionId: "sess-old" }),
            JSON.stringify({ type: "turn", state: "working" }),
            JSON.stringify({ type: "final", text: "最终回答", sessionId: "sess-9" }),
            "尾部 junk{", // 坏行：跳过
            "",
          ].join("\n"),
        }),
    ],
  });
  try {
    const outcome = await runner.run({ taskId: "g3-a", instruction: "你好" });
    assert.equal(outcome.ok, true, `${outcome.code} ${outcome.message ?? ""}`);
    assert.equal(outcome.text, "最终回答", "最后一条 type===final 的行胜出");
    assert.equal(outcome.sessionId, "sess-9", "行里的 sessionId 回给调用方");
    assert.equal(runner.stats().hasSession, false, "generic 不持有会话：hasSession 恒 false（V1 不续聊）");
    assert.equal(runner.stats().lastCode, "ok");
    assert.equal(calls.length, 1);
  } finally {
    cleanup();
  }
});

test("generic ④ final.reason.kind==='error' → generic-error，message 取 reason.error.message，其次 code，再退默认文案", async () => {
  const { runner, calls, cleanup } = runnerWithChildren({
    children: [
      () =>
        fakeChild({
          stdout: [
            JSON.stringify({ type: "final", text: "不应该被采用的旧回答" }),
            JSON.stringify({ type: "final", reason: { kind: "error", error: { message: "模型未登录", code: "NOT_LOGGED_IN" } } }),
          ].join("\n"),
        }),
      () => fakeChild({ stdout: finalLine({ text: null, reason: { kind: "error", error: { code: "CONFIG_MISSING" } } }) }),
      () => fakeChild({ stdout: finalLine({ reason: { kind: "error" } }) }),
    ],
  });
  try {
    const first = await runner.run({ taskId: "g4-a", instruction: "你好" });
    assert.equal(first.ok, false);
    assert.equal(first.code, "generic-error");
    assert.equal(first.message, "模型未登录", "reason.error.message 进 message（最后一条 final 才算数）");

    const second = await runner.run({ taskId: "g4-b", instruction: "你好" });
    assert.equal(second.ok, false);
    assert.equal(second.code, "generic-error");
    assert.equal(second.message, "CONFIG_MISSING", "没有 message 时退 reason.error.code");

    const third = await runner.run({ taskId: "g4-c", instruction: "你好" });
    assert.equal(third.ok, false);
    assert.equal(third.code, "generic-error");
    assert.equal(third.message, "generic CLI reported an error", "什么都没有时用默认文案");
    assert.equal(calls.length, 3);
  } finally {
    cleanup();
  }
});

test("generic ⑤ bad-output：stdout 里没有 final 行 / final 行没有可用的 text（缺字段、空串、非字符串）都算坏输出", async () => {
  const { runner, calls, cleanup } = runnerWithChildren({
    children: [
      () => fakeChild({ stdout: `${JSON.stringify({ type: "turn", text: "事件不是结果" })}\nplain noise\n` }),
      () => fakeChild({ stdout: finalLine({ text: undefined }) }),
      () => fakeChild({ stdout: finalLine({ text: "" }) }),
      () => fakeChild({ stdout: finalLine({ text: 42 }) }),
      () => fakeChild({ stdout: "totally not json" }),
    ],
  });
  try {
    const cases = [
      ["没有 final 行", "g5-a"],
      ["final 缺 text", "g5-b"],
      ["final 空 text", "g5-c"],
      ["final text 非字符串", "g5-d"],
      ["整段不是 JSON", "g5-e"],
    ];
    for (const [name, taskId] of cases) {
      const bad = await runner.run({ taskId, instruction: "你好" });
      assert.equal(bad.ok, false, `${name} → 失败`);
      assert.equal(bad.code, "bad-output", `${name} → bad-output`);
    }
    assert.equal(calls.length, 5);
  } finally {
    cleanup();
  }
});

test("generic ⑥ 超时与 cancel 都 kill 子进程（与 cli 通道同口径）：wake-timeout / 被打断后的 close 落地为失败", async () => {
  {
    const { runner, calls, cleanup } = runnerWithChildren({
      spec: { ...GENERIC_SPEC, timeoutMs: 20 },
      children: [() => fakeChild({ auto: false })],
    });
    try {
      const outcome = await runner.run({ taskId: "g6-a", instruction: "干很久" });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.code, "wake-timeout");
      assert.equal(calls[0].child.killed, true, "超时把子进程杀掉");
    } finally {
      cleanup();
    }
  }
  {
    const { runner, calls, cleanup } = runnerWithChildren({
      children: [() => fakeChild({ auto: false })],
    });
    try {
      const pending = runner.run({ taskId: "g6-b", instruction: "干很久" });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(runner.cancel("g6-b"), true);
      assert.equal(calls[0].child.killed, true, "cancel 把子进程杀掉");
      // 真实子进程被 kill 后必然 close：补一个 close 让 pending 落地。
      calls[0].child.emit("close", 1);
      const cancelled = await pending;
      assert.equal(cancelled.ok, false);
      assert.equal(cancelled.code, "bad-output", "与 cli 通道一致：kill 之后的 close 按坏输出收尾");
      assert.equal(runner.stats().hasSession, false);
    } finally {
      cleanup();
    }
  }
});

test("generic ⑦ attempted 语义（与 cli 通道一致）：spawn 抛错 / child error 不记（可重试），正常 close 记", async () => {
  const calls = [];
  let spawnCount = 0;
  const runner = createWakeRunner({
    spec: GENERIC_SPEC,
    spawnImpl: (command, args, options) => {
      spawnCount += 1;
      calls.push({ command, args, options });
      if (spawnCount === 1) throw new Error("spawn boom");
      return fakeChild({ stdout: finalLine({ text: "回答" }) });
    },
    log: () => {},
  });
  try {
    const failed = await runner.run({ taskId: "g7-a", instruction: "你好" });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "spawn-failed");
    assert.equal(failed.retryable, true, "spawn 失败可重试");
    assert.equal(failed.final, false, "还在重试额度内，不算终局");
    assert.equal(runner.has("g7-a"), false, "spawn 抛错不记 attempted");

    const ok = await runner.run({ taskId: "g7-a", instruction: "你好" });
    assert.equal(ok.ok, true);
    assert.equal(runner.has("g7-a"), true, "正常 close 记 attempted（这条任务一生只跑一次）");

    // child "error" 事件同口径：不记 attempted。
    const child = fakeChild({ auto: false });
    const errorRunner = createWakeRunner({ spec: GENERIC_SPEC, spawnImpl: () => child, log: () => {} });
    try {
      const pending = errorRunner.run({ taskId: "g7-err", instruction: "你好" });
      await new Promise((resolve) => setImmediate(resolve));
      child.emit("error", new Error("epipe"));
      const errored = await pending;
      assert.equal(errored.ok, false);
      assert.equal(errored.code, "spawn-failed");
      assert.equal(errorRunner.has("g7-err"), false, "error 事件也不记 attempted");
    } finally {
      errorRunner.close();
    }
  } finally {
    runner.close();
  }
});
