// M8 成员侧唤醒器的验收用例（PLAN A2 修订 / §6.2）：
// 默认关闭、到达即唤醒并自动复命、每任务只跑一次、打断杀子进程、超时收手、递归护栏、
// stdout 保持纯净（那是 MCP 帧通道）、以及 wg_status 只暴露布尔与计数。
//
// 这里的"客户端 CLI"一律用假子进程或一个真 node 桩脚本，不联网、不花钱。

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
  readWakeSpecFile,
  WAKE_CLI_ENV,
  WAKE_CWD_ENV,
  WAKE_DEPTH_ENV,
  parseWakeResponse,
  providerConfigPathFor,
  readWakeConfig,
} from "../lib/wake-runner.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];

function tempDir(label) {
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-m8-${label}-${randomUUID()}`);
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

const WAKE_SPEC = {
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

async function startNode({ label, wake = null, wakeSpawn = null, wakeIntervalMs = 0 } = {}) {
  const stateDir = tempDir(label);
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({
    identity,
    stateDir,
    log: () => {},
    wake,
    wakeIntervalMs,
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
  const node = {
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
  return node;
}

async function tool(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return text === undefined ? null : JSON.parse(text);
}

async function groupOf(a, b) {
  const created = await tool(a, "wg_create", { projectName: "M8 唤醒" });
  await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
  await tool(a, "wg_approve", { peerId: b.identity.instanceId });
}

test("① 默认关闭：没配 wake 时唤醒器不启用，任务原地等 agent 来取", async () => {
  const a = await startNode({ label: "off-a" });
  const b = await startNode({ label: "off-b" });
  try {
    await groupOf(a, b);
    assert.equal(b.wg.waking.stats().enabled, false);
    assert.equal(await b.wg.waking.tick(), null);

    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "没人叫就等", instruction: "你好" });
    assert.equal(spawned.delivered, true);
    assert.equal((await b.wg.waking.tick()), null, "关闭时 tick 什么都不做");

    const leaderView = await tool(a, "wg_status");
    assert.equal(leaderView.tasks.byStatus.assigned, 1, "派工照旧落在 assigned，等 member 自己来取");
    assert.equal(leaderView.wake.enabled, false);
  } finally {
    await a.close();
    await b.close();
  }
});

test("② 任务到达即唤醒：起子进程 → 取 response → 自动复命，leader 侧变 reported", async () => {
  let spawnedArgs = null;
  let spawnedEnv = null;
  const spawnStub = (command, args, options) => {
    spawnedArgs = { command, args, options };
    spawnedEnv = options.env;
    return fakeChild({
      stdout: JSON.stringify({ sessionId: "sess_x", response: "收到，已接手", usage: { inputTokens: 1 } }, null, 2) + "\n",
    });
  };
  const a = await startNode({ label: "on-a" });
  const b = await startNode({ label: "on-b", wake: WAKE_SPEC, wakeSpawn: spawnStub });
  try {
    await groupOf(a, b);
    assert.equal(b.wg.waking.stats().enabled, true);

    const spawned = await tool(a, "wg_spawn", {
      peerId: b.identity.instanceId,
      title: "握手：你好",
      instruction: "你好",
    });
    assert.equal(spawned.delivered, true);

    const outcome = await b.wg.waking.tick();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.text, "收到，已接手");

    assert.equal(spawnedArgs.args[2], "你好", "-p 后面就是任务指令");
    assert.deepEqual(spawnedArgs.args.slice(3), ["--surface", "desktop", "--json", "--cwd", "/fake/workspace"]);
    assert.equal(spawnedEnv[WAKE_DEPTH_ENV], "1", "唤醒出来的子进程带防递归标记");
    assert.equal(spawnedArgs.options.stdio[0], "ignore", "stdin 关掉，CLI 靠 EOF 收尾");
    // 防双开：子进程里那个 lan-peer-mcp 不得沿用成员的组身份。
    assert.notEqual(spawnedEnv.LAN_PEER_MCP_STATE_DIR, process.env.LAN_PEER_MCP_STATE_DIR);
    assert.ok(String(spawnedEnv.LAN_PEER_MCP_STATE_DIR).endsWith("wake-child"), "子进程用一次性身份目录");
    assert.equal(spawnedEnv.LAN_PEER_MCP_PORT, "0", "子进程里那个实例用临时端口，不抢 7788");

    const leaderView = await tool(a, "wg_status");
    assert.equal(leaderView.tasks.byStatus.reported, 1, "复命自动落到 leader 账本");
    assert.equal(leaderView.tasks.items[0].report.text, "收到，已接手");
    assert.equal(b.wg.waking.stats().lastCode, "ok");
  } finally {
    await a.close();
    await b.close();
  }
});

test("③ 每个任务一生只跑一次：第二次 tick 不再起子进程", async () => {
  let calls = 0;
  const spawnStub = () => {
    calls += 1;
    return fakeChild({ stdout: '{"response":"好"}' });
  };
  const a = await startNode({ label: "once-a" });
  const b = await startNode({ label: "once-b", wake: WAKE_SPEC, wakeSpawn: spawnStub });
  try {
    await groupOf(a, b);
    await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "一次性", instruction: "你好" });
    await b.wg.waking.tick();
    await b.wg.waking.tick();
    await b.wg.waking.tick();
    assert.equal(calls, 1, "同一个 taskId 不会反复烧 token");
  } finally {
    await a.close();
    await b.close();
  }
});

test("④ 唤醒途中任务被打断：杀子进程，不复命", async () => {
  let child = null;
  const spawnStub = () => {
    child = fakeChild({ auto: false }); // 永远不 close：模拟一个还在跑的会话
    return child;
  };
  const a = await startNode({ label: "INT-a" });
  const b = await startNode({ label: "INT-b", wake: WAKE_SPEC, wakeSpawn: spawnStub });
  try {
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "会被打断", instruction: "干很久" });
    const pending = b.wg.waking.tick();
    await new Promise((resolve) => setImmediate(resolve));

    // leader 打断 → 成员侧本地镜像先记成 interrupted（推送路径同 M3），下一次 tick 收手。
    b.wg.taskStore.merge([{ ...spawned.task, status: "interrupted", interruptReason: "别做了" }]);
    await b.wg.waking.tick();

    assert.equal(child.killed, true, "子进程被杀，不留孤儿");
    assert.equal(b.wg.waking.stats().running, 0);
    const leaderView = await tool(a, "wg_status");
    assert.equal(leaderView.tasks.byStatus.reported ?? 0, 0, "被打断的任务不该自己复命");

    child.emit("close", 1);
    assert.equal((await pending).ok, false, "被杀掉的那次返回失败而不是正文");
  } finally {
    await a.close();
    await b.close();
  }
});

test("⑤ 超时收手：子进程不返回时按 wake-timeout 结束，并复命 wake-failed 说清楚", async () => {
  const spawnStub = () => fakeChild({ auto: false });
  const a = await startNode({ label: "TO-a" });
  const b = await startNode({ label: "TO-b", wake: { ...WAKE_SPEC, timeoutMs: 20 }, wakeSpawn: spawnStub });
  try {
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "超时", instruction: "你好" });
    const outcome = await b.wg.waking.tick();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "wake-timeout");
    // M10.1：失败不许沉默 —— leader 看到的是一条 wake-failed 复命，而不是任务永远停在 assigned。
    const leaderView = await tool(a, "wg_status");
    assert.equal(leaderView.tasks.byStatus.reported ?? 0, 1, "终局失败要复命说清楚");
    const ledger = a.wg.taskStore.get(spawned.task.taskId);
    assert.match(ledger.report.text, /wake-failed：wake-timeout/);
    assert.equal(NO_PATH.some((re) => re.test(ledger.report.text)), false, "失败复命里不得出现路径");
  } finally {
    await a.close();
    await b.close();
  }
});

test("⑥ 定时器自己会跑：wakeIntervalMs 到点自动唤醒并复命，stop() 之后不再动", async () => {
  const spawnStub = () => fakeChild({ stdout: '{"response":"定时器醒了"}' });
  const a = await startNode({ label: "tmr-a" });
  const b = await startNode({ label: "tmr-b", wake: WAKE_SPEC, wakeSpawn: spawnStub, wakeIntervalMs: 20 });
  try {
    await groupOf(a, b);
    await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "定时", instruction: "你好" });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const view = await tool(a, "wg_status");
      if (view.tasks.byStatus.reported === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const view = await tool(a, "wg_status");
    assert.equal(view.tasks.byStatus.reported, 1, "定时器拉起了子进程并完成复命");
    b.wg.waking.stop();
  } finally {
    await a.close();
    await b.close();
  }
});

test("⑦ 真子进程：解析 stdout 里的 JSON，且一个字节都不写本进程 stdout", async () => {
  const dir = tempDir("real");
  const stub = path.join(dir, "fake-cli.mjs");
  fs.writeFileSync(
    stub,
    'process.stdout.write(JSON.stringify({ sessionId: "sess_real", response: "来自真子进程" }, null, 2) + "\\n");\n',
    "utf8",
  );
  const a = await startNode({ label: "real-a" });
  const b = await startNode({
    label: "real-b",
    wake: { node: process.execPath, cli: stub, cwd: dir, timeoutMs: 20000, env: process.env },
  });
  try {
    await groupOf(a, b);
    await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "真跑一次", instruction: "你好" });

    const written = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...rest) => {
      written.push(String(chunk));
      return true;
    };
    let outcome = null;
    try {
      outcome = await b.wg.waking.tick();
    } finally {
      process.stdout.write = original;
    }

    assert.equal(outcome.ok, true);
    assert.equal(outcome.text, "来自真子进程");
    assert.deepEqual(written, [], "唤醒器与子进程都不得写本进程 stdout（那是 MCP 帧通道）");

    const view = await tool(a, "wg_status");
    assert.equal(view.tasks.items[0].report.text, "来自真子进程");
  } finally {
    await a.close();
    await b.close();
    removeDir(dir);
  }
});

test("⑧ 坏输出与递归护栏：拿不到 response 不算成功，depth=1 直接禁用", async () => {
  const a = await startNode({ label: "bad-a" });
  const b = await startNode({ label: "bad-b", wake: WAKE_SPEC, wakeSpawn: () => fakeChild({ stdout: "not json at all\n" }) });
  try {
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "坏输出", instruction: "你好" });
    const outcome = await b.wg.waking.tick();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "bad-output");
    // M10.1：坏输出是终局失败，要复命 wake-failed；不是悄悄把任务留在 assigned。
    assert.equal((await tool(a, "wg_status")).tasks.byStatus.reported ?? 0, 1, "坏输出也要复命说清楚");
    const ledger = a.wg.taskStore.get(spawned.task.taskId);
    assert.match(ledger.report.text, /wake-failed：bad-output/);
  } finally {
    await a.close();
    await b.close();
  }

  assert.equal(readWakeConfig({ [WAKE_CLI_ENV]: "/x/zcode.cjs", [WAKE_CWD_ENV]: "/ws" }).cli, "/x/zcode.cjs");
  assert.equal(
    readWakeConfig({ [WAKE_CLI_ENV]: "/x/zcode.cjs", [WAKE_CWD_ENV]: "/ws", [WAKE_DEPTH_ENV]: "1" }),
    null,
    "唤醒出来的会话不得再唤醒",
  );
  assert.equal(readWakeConfig({ [WAKE_CLI_ENV]: "/x/zcode.cjs" }), null, "缺 cwd 不启用");
  assert.equal(readWakeConfig({}), null);
});

test("⑨ 解析与路径推导：pretty JSON 也能取到 response；provider 配置由 CLI 路径推导", () => {
  assert.equal(parseWakeResponse('{\n  "sessionId": "s",\n  "response": "收到"\n}'), "收到");
  assert.equal(parseWakeResponse('line1\n{"response":"a"}\n{"response":"b"}'), "b", "取最后一个");
  assert.equal(parseWakeResponse("no json"), null);
  assert.equal(parseWakeResponse('{"response":"带\\\"引号\\\"的"'), '带"引号"的');

  const root = tempDir("provider");
  const providerDir = path.join(root, "resources", "config", "provider");
  fs.mkdirSync(providerDir, { recursive: true });
  const providerFile = path.join(providerDir, "zcode-builtin.json");
  fs.writeFileSync(providerFile, "{}", "utf8");
  const cliDir = path.join(root, "resources", "glm");
  fs.mkdirSync(cliDir, { recursive: true });
  const cli = path.join(cliDir, "zcode.cjs");
  fs.writeFileSync(cli, "// stub", "utf8");

  assert.equal(providerConfigPathFor(cli), providerFile);
  assert.equal(providerConfigPathFor(path.join(root, "nowhere", "zcode.cjs")), null);
  removeDir(root);
});

test("⑩ wg_status 的 wake 视图只有布尔与计数：不出现任何路径", async () => {
  const a = await startNode({ label: "view-a" });
  const b = await startNode({ label: "view-b", wake: WAKE_SPEC, wakeSpawn: () => fakeChild({ stdout: '{"response":"ok"}' }) });
  try {
    await groupOf(a, b);
    const memberView = await tool(b, "wg_status");
    assert.equal(memberView.wake.enabled, true);
    assert.equal(typeof memberView.wake.running, "number");
    assert.equal(typeof memberView.wake.attempted, "number");
    const raw = JSON.stringify(memberView);
    assert.equal(NO_PATH.some((re) => re.test(raw)), false, "视图里不得出现文件系统路径");
    assert.equal(raw.includes("/fake/zcode.cjs"), false, "CLI 路径也不出现");
  } finally {
    await a.close();
    await b.close();
  }
});

test("⑪ 文件式配置：wake.json 存在即启用，改文件热生效（不需要重启客户端）", async () => {
  const dir = tempDir("wakefile");
  const file = path.join(dir, "wake.json");
  const runner = createWakeRunner({ spec: null, configFile: file, configReloadMs: 0, log: () => {} });
  try {
    assert.equal(runner.isEnabled(), false, "没有文件就是关着");
    fs.writeFileSync(file, JSON.stringify({ channel: "cli", cli: "/fake/zcode.cjs", cwd: "/fake/ws" }), "utf8");
    assert.equal(runner.isEnabled(), true, "写上文件就当拍启用");
    assert.equal(runner.stats().channel, "cli");
    // mtime 的粒度足够粗：两次写之间留一点，才验证得了"改文件"这件事本身。
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(file, JSON.stringify({ channel: "appserver", cli: "/fake/zcode.cjs", cwd: "/fake/ws", mode: "yolo" }), "utf8");
    assert.equal(runner.stats().channel, "appserver", "改文件后通道热切换");
    fs.writeFileSync(file, "{ 这不是 JSON", "utf8");
    assert.equal(runner.isEnabled(), true, "坏文件保持现状，不把唤醒关掉");
    assert.equal(runner.stats().channel, "appserver");
  } finally {
    runner.close();
    removeDir(dir);
  }

  fs.mkdirSync(dir, { recursive: true }); // finally 里刚删过，给后半段重新建
  assert.equal(readWakeSpecFile(path.join(dir, "missing.json")), null);
  const good = path.join(dir, "good.json");
  fs.writeFileSync(good, JSON.stringify({ cli: "/x/zcode.cjs", cwd: "/ws", channel: "nonsense", mode: "YOLO", timeoutMs: 1234, model: "p/m", reasoning: "high" }), "utf8");
  const spec = readWakeSpecFile(good);
  assert.equal(spec.channel, "cli", "未知通道退回默认");
  assert.equal(spec.mode, "yolo", "模式大小写归一");
  assert.equal(spec.timeoutMs, 1234);
  assert.deepEqual(spec.model, { providerId: "p", modelId: "m", options: { reasoningLevel: "high" } });
  assert.equal(readWakeSpecFile(good, { LAN_PEER_MCP_WAKE_DEPTH: "1" }), null, "唤醒子进程里一律不认文件");
  removeDir(dir);
});

test("⑫ 可选模型白名单（M10）：能选 provider 也能选模型，白名单外一律拒绝", async () => {
  const dir = tempDir("allowlist");
  const file = path.join(dir, "wake.json");
  fs.writeFileSync(file, JSON.stringify({
    channel: "appserver", cli: "/fake/zcode.cjs", cwd: "/fake/ws",
    models: [
      { provider: "bigmodel-api", model: "GLM-5.4", reasoning: "high" },
      { provider: "deepseek", model: "deepseek-flash" },
    ],
  }), "utf8");
  const runner = createWakeRunner({ spec: null, configFile: file, configReloadMs: 0, log: () => {} });
  try {
    assert.deepEqual(runner.stats().models, ["bigmodel-api/GLM-5.4", "deepseek/deepseek-flash"], "白名单只暴露 provider/model");
    // 不指定 → 白名单第一条
    assert.deepEqual(runner.selectionFor({ taskId: "t1" }).selection, {
      providerId: "bigmodel-api", modelId: "GLM-5.4", options: { reasoningLevel: "high" },
    });
    // 指定且在白名单里 → 用指定那条
    assert.equal(runner.selectionFor({ taskId: "t2", model: "deepseek/deepseek-flash" }).selection.providerId, "deepseek");
    // 指定但不在白名单 → 拒绝，并给出可选清单
    const refused = runner.selectionFor({ taskId: "t3", model: "bigmodel-api/GLM-5.3" });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "model-not-allowed");
    assert.deepEqual(refused.allowed, ["bigmodel-api/GLM-5.4", "deepseek/deepseek-flash"]);
    // 白名单为空时保持旧口径（不指定模型 = 用通道默认）
    await new Promise((resolve) => setTimeout(resolve, 20)); // mtime 粒度，见 ⑪
    fs.writeFileSync(file, JSON.stringify({ channel: "cli", cli: "/fake/zcode.cjs", cwd: "/fake/ws" }), "utf8");
    assert.equal(runner.selectionFor({ taskId: "t4" }).selection, null);
    assert.deepEqual(runner.stats().models, []);
  } finally {
    runner.close();
    removeDir(dir);
  }
});

test("⑭ wg_correct 之后：新 attempt 自动重做，corrections 进入唤醒指令，复命落到 attempt 2", async () => {
  const prompts = [];
  const spawnStub = (command, args) => {
    prompts.push(args[2]);
    return fakeChild({ stdout: JSON.stringify({ response: `done:${prompts.length}` }) });
  };
  const a = await startNode({ label: "cor-wake-a" });
  const b = await startNode({ label: "cor-wake-b", wake: WAKE_SPEC, wakeSpawn: spawnStub });
  try {
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "t", instruction: "先做 A" });
    const taskId = spawned.task.taskId;

    const first = await b.wg.waking.tick();
    assert.equal(first.ok, true);
    assert.deepEqual(prompts, ["先做 A"], "第一回合跑原指令");
    assert.equal((await tool(a, "wg_status")).tasks.items[0].status, "reported");

    // 修正：attemptSeq 1→2，任务重开 running（push 即时送达成员镜像）
    const corrected = await tool(a, "wg_correct", { peerId: b.identity.instanceId, taskId, instruction: "改成 B 方案" });
    assert.equal(corrected.ok, true);
    assert.equal(corrected.delivered, true);

    // 纠正=重做：下一拍唤醒必须跑新回合，且 corrections 要进指令（否则重做跑的还是老任务）
    const second = await b.wg.waking.tick();
    assert.equal(second.ok, true, "correction 推进 attemptSeq 后任务要自动重做，不能拿旧复命挡住新回合");
    assert.deepEqual(prompts, ["先做 A", "先做 A\n改成 B 方案"], "重做的唤醒指令带着 corrections");
    const ledger = a.wg.taskStore.get(taskId);
    assert.equal(ledger.status, "reported");
    assert.equal(ledger.attemptSeq, 2);
    assert.equal(ledger.report.text, "done:2", "复命记在新 attempt 上");

    // 已复命的新回合不再重跑
    await b.wg.waking.tick();
    assert.equal(prompts.length, 2, "同一回合只跑一次");
  } finally {
    await a.close();
    await b.close();
  }
});

test("⑮ 唤醒途中被 wg_correct：旧回合的会话被收手，新回合带 corrections 重跑", async () => {
  const prompts = [];
  let firstChild = null;
  const spawnStub = (command, args) => {
    prompts.push(args[2]);
    if (prompts.length === 1) {
      // 旧回合：永不自行结束，模拟还在跑的会话
      firstChild = fakeChild({ auto: false });
      return firstChild;
    }
    return fakeChild({ stdout: JSON.stringify({ response: `done:${prompts.length}` }) });
  };
  const a = await startNode({ label: "cor-run-a" });
  const b = await startNode({ label: "cor-run-b", wake: WAKE_SPEC, wakeSpawn: spawnStub });
  try {
    await groupOf(a, b);
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "t", instruction: "先做 A" });
    const taskId = spawned.task.taskId;
    const first = b.wg.waking.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(firstChild.killed, false, "第一回合正在跑");

    // 跑动窗口里修正：attempt 2 开了，旧回合的会话不该继续烧
    const corrected = await tool(a, "wg_correct", { peerId: b.identity.instanceId, taskId, instruction: "改成 B 方案" });
    assert.equal(corrected.delivered, true);

    const second = await b.wg.waking.tick();
    assert.equal(firstChild.killed, true, "旧回合的会话被收手");
    assert.equal(second.ok, true, "同一拍接着起新回合");
    assert.deepEqual(prompts, ["先做 A", "先做 A\n改成 B 方案"]);
    const ledger = a.wg.taskStore.get(taskId);
    assert.equal(ledger.attemptSeq, 2);
    assert.equal(ledger.report.text, "done:2", "只有新回合复命，旧回合被取消的不冒名顶替");
    // 收手的假子进程自己不 close：手动收尾。cli 通道 kill 后按 close 结算（同测试 ④ 的口径），
    // 旧回合以失败收场且不复命 —— 复命只属于跑完的新回合。
    firstChild.emit("close", 1);
    assert.equal((await first).ok, false);
  } finally {
    await a.close();
    await b.close();
  }
});

test("⑬ 热加载保留 stateDir：wake.json 改动重建 spec 后，子进程身份隔离不丢", async () => {
  const dir = tempDir("statedir");
  const file = path.join(dir, "wake.json");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const seen = [];
  const runner = createWakeRunner({
    spec: null,
    configFile: file,
    stateDir,
    configReloadMs: 0,
    spawnImpl: (cmd, args, opts) => {
      seen.push(opts);
      return fakeChild({ stdout: '{"response":"好"}' });
    },
    log: () => {},
  });
  try {
    fs.writeFileSync(file, JSON.stringify({ channel: "cli", cli: "/fake/zcode.cjs", cwd: "/fake/ws" }), "utf8");
    assert.equal(runner.isEnabled(), true);
    assert.equal((await runner.run({ taskId: "t-iso-1", title: "隔离", instruction: "你好" })).ok, true);
    assert.equal(seen[0]?.env?.LAN_PEER_MCP_STATE_DIR, path.join(stateDir, "wake-child"), "子进程拿一次性身份目录");
    assert.equal(seen[0]?.env?.LAN_PEER_MCP_PORT, "0", "子进程拿临时端口");
    // 热加载（mtime 变化）会用文件内容整个重建 spec —— stateDir 必须带回去，否则隔离静默失效。
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(file, JSON.stringify({ channel: "cli", cli: "/fake/zcode.cjs", cwd: "/fake/ws2" }), "utf8");
    assert.equal((await runner.run({ taskId: "t-iso-2", title: "隔离二", instruction: "你好" })).ok, true);
    assert.equal(seen[1]?.cwd, "/fake/ws2", "热加载确实生效（换到了新 cwd）");
    assert.equal(seen[1]?.env?.LAN_PEER_MCP_STATE_DIR, path.join(stateDir, "wake-child"), "热加载后隔离仍在");
    assert.equal(seen[1]?.env?.LAN_PEER_MCP_PORT, "0");
  } finally {
    runner.close();
    removeDir(dir);
  }
});
