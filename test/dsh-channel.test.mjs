// M12 第五条唤醒通道 `dsh` 的验收用例（v2 原生继承）：向 DSH 桌面应用的伴生桥注入任务
// （不 spawn 任何子进程；伴生插件本体是 dsh-bridge/lib/index.mjs，它的用例在 test/dsh-bridge.test.mjs）。
//
// 覆盖（①-⑧）：配置门（channel dsh 缺 dshBridge.bridgeStateFile → wake.json 无效，唤醒关闭；
// cli/cwd 对该通道无意义；env 声明 dsh 按坏配置关闭）、注入形状（现读 bridge.json →
// POST <url> 带 x-bridge-token，body.prompt 含指令与 wg_tasks/wg_report 契约段、首条不带
// sessionId）、成功闭环（runtime 级：注入 → 桥受理 200 → wg_report 回执落账，leader 侧变
// reported）、续聊与现读（第二条任务带同一 sessionId，且 bridge.json 改写后打到新地址新 token）、
// 连接失败（fetch reject / bridge.json 缺失或半截 / 404 → bridge-unavailable retryable:true，
// 不记 attempted，丢弃旧会话 id；403 → bridge-forbidden 终局；500/ok:false → bridge-error 终局）、
// 超时（POST 永不返回 → wake-timeout 且保留 dshSessionId）、hasSession 视图（注入后 true，
// close 后 false）、打断（cancel → wake-cancelled 且 id 保留；迟到的受理仍记账）。
//
// wake-runner 级用例全部用注入 dshFetchImpl 的假伴生桥；③ 的 runtime 级闭环用真监听
// 127.0.0.1 随机端口的 node:http 假伴生桥 —— 绝不真跑任何外部进程、绝不碰真实 DSH 应用。
//
// 运期第三期 v2（PLAN §6.1「dsh 续聊态持久化」，用户立项「重启了 DSH 也能继续聊」）追加的
// 台账用例（台账 ①-⑪）：不配缝 = 旧行为钉死；配缝（内存桩 / 真实临时目录两法并用）= 组合键
// 续聊、模拟重启、换 workspace/permission 的分与合、bridge-unavailable 不清账、续聊被拒的
// clear+重建、钩子抛错不阻断、文件 0600/坏 JSON 视同空/超限淘汰最旧、workspace 路径不外泄。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  createWakeRunner,
  readWakeConfig,
  readWakeSpecFile,
  DSH_DEFAULT_PERMISSION,
  DSH_INJECT_RECEIPT,
  WAKE_CHANNEL_ENV,
  WAKE_CLI_ENV,
  WAKE_CWD_ENV,
  WAKE_DEPTH_ENV,
} from "../lib/wake-runner.mjs";
import { BRIDGE_INJECT_PATH } from "../dsh-bridge/lib/index.mjs";
import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import {
  createDshSessionLedger,
  createWgRuntime,
  DSH_SESSION_LEDGER_FILE_NAME,
  DSH_SESSION_LEDGER_MAX_RECORDS,
} from "../lib/wg-runtime.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const BRIDGE_TOKEN = "bridge-token-0123456789abcdef";
const FAKE_BRIDGE_URL = `http://127.0.0.1:2519${BRIDGE_INJECT_PATH}`;

/**
 * 临时目录 + 伴生桥发现文件 + dsh 通道 spec。bridge.json 由测试扮演伴生插件写出
 * （形状 = dsh-bridge 写盘的真实形状：{url, token}）。
 */
function bridgeFixture({ url = FAKE_BRIDGE_URL, token = BRIDGE_TOKEN } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-dsh-"));
  const bridgeStateFile = path.join(dir, "bridge.json");
  const writeBridge = (next = { url, token }) => fs.writeFileSync(bridgeStateFile, JSON.stringify(next), "utf8");
  writeBridge();
  const spec = {
    node: process.execPath,
    cli: "/fake/none.cjs", // dsh 通道不使用（无子进程）；留着以证明没被用上
    cwd: "/fake/workspace", // 同上
    channel: "dsh",
    timeoutMs: 5000,
    env: {},
    dshBridge: { bridgeStateFile },
  };
  return { dir, bridgeStateFile, writeBridge, spec, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/**
 * 假伴生桥（注入 dshFetchImpl）。每次调用记进 calls（body 已 JSON.parse），应答交给 handler。
 */
function fakeBridgeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const raw = typeof options.body === "string" && options.body !== "" ? options.body : null;
    const entry = {
      url: String(url),
      method: options.method ?? "GET",
      headers: { ...(options.headers ?? {}) },
      body: raw === null ? null : JSON.parse(raw),
    };
    calls.push(entry);
    return handler(entry, calls.length);
  };
  return { fetchImpl, calls };
}

/** 假伴生桥应答机：受理即回 {ok:true, sessionId}；测试可按拍改 status/body/throw。 */
function fakeBridge({ sessionId = "session-11112222-3333-4444-5555-666677778888" } = {}) {
  const script = { status: 200, payload: () => ({ ok: true, sessionId }) };
  const handler = () => new Response(JSON.stringify(script.payload()), { status: script.status, headers: { "content-type": "application/json" } });
  return { handler, script };
}

/** runner + 假伴生桥组装：假桥应答极快，pollMs 在 v2 已无轮询、随意给。 */
function runnerWithBridge({ spec, handler, pollMs = 5 } = {}) {
  const fake = fakeBridgeFetch(handler);
  const runner = createWakeRunner({ spec, dshFetchImpl: fake.fetchImpl, log: () => {}, pollMs });
  return { runner, calls: fake.calls };
}

// --- ③ 的 runtime 级脚手架（照抄原 M12 用例：真 peer server + 真 wg_runtime，全在本机回环） ---

function tempDir(label) {
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-m12-${label}-${randomUUID()}`);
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

async function startNode({ label, wake = null, wakeIntervalMs = 0 } = {}) {
  const stateDir = tempDir(label);
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({ identity, stateDir, log: () => {}, wake, wakeIntervalMs });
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
  const created = await tool(a, "wg_create", { projectName: "M12 dsh 唤醒" });
  await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
  await tool(a, "wg_approve", { peerId: b.identity.instanceId });
}

/** 假伴生桥（runtime 级闭环用）：真监听 127.0.0.1 随机端口的 node:http 服务，双道门 + 受理应答。 */
function startFakeBridgeServer({ sessionId = "session-99990000-1111-2222-3333-444444444444", token = BRIDGE_TOKEN } = {}) {
  const calls = [];
  let down = false;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      let body = null;
      try {
        body = raw === "" ? null : JSON.parse(raw);
      } catch {
        body = null;
      }
      calls.push({ url: req.url, method: req.method, headers: req.headers, body });
      if (down) {
        res.destroy();
        return;
      }
      const host = String(req.headers.host ?? "");
      const loopback = /^127(\.\d{1,3}){3}/.test(host) || host.startsWith("localhost") || host.startsWith("[::1]");
      if (req.headers["x-bridge-token"] !== token || !loopback) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end("forbidden");
        return;
      }
      if (req.method === "POST" && req.url === BRIDGE_INJECT_PATH) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, sessionId }));
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
  });
  return { server, calls, sessionId, token, setDown: (value) => { down = value; } };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

// --- ① ---

test("dsh ① 配置门：channel dsh 缺 dshBridge / bridgeStateFile → wake.json 无效（唤醒关闭）；cli/cwd 对该通道无意义", async () => {
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-dsh-cfg-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const file = path.join(dir, "wake.json");
    const write = (content) => fs.writeFileSync(file, JSON.stringify(content), "utf8");

    write({ channel: "dsh" });
    assert.equal(readWakeSpecFile(file), null, "缺整个 dshBridge 块");
    write({ channel: "dsh", dshBridge: {} });
    assert.equal(readWakeSpecFile(file), null, "缺 bridgeStateFile");
    write({ channel: "dsh", dshBridge: { bridgeStateFile: "   " } });
    assert.equal(readWakeSpecFile(file), null, "空白 bridgeStateFile 等于缺");

    // 齐了就有效：cli/cwd 不要求（spec.cli 对该通道无意义），取值只去首尾空白。
    write({ channel: "dsh", dshBridge: { bridgeStateFile: " C:/Users/user/.dsh/lan-peer-mcp-bridge/bridge.json " } });
    const spec = readWakeSpecFile(file);
    assert.notEqual(spec, null, "bridgeStateFile 齐全 → 有效");
    assert.equal(spec.channel, "dsh");
    assert.equal(spec.cli, null, "cli 字段对 dsh 无意义，不要求存在");
    assert.equal(spec.cwd, null, "cwd 字段对 dsh 无意义，不要求存在");
    assert.equal(spec.dshBridge.bridgeStateFile, "C:/Users/user/.dsh/lan-peer-mcp-bridge/bridge.json");

    assert.equal(readWakeSpecFile(file, { [WAKE_DEPTH_ENV]: "1" }), null, "唤醒子进程里一律不认文件（既有口径）");

    // env 表达不了 dshBridge 段：env 声明 dsh 即配置无效（与 generic 同口径），返回 null。
    assert.equal(
      readWakeConfig({ [WAKE_CLI_ENV]: "/x/zcode.cjs", [WAKE_CWD_ENV]: "/ws", [WAKE_CHANNEL_ENV]: "dsh" }),
      null,
      "env 声明 dsh → 配置无效，唤醒关闭",
    );

    // 从文件起 runner：无效配置 = 唤醒关闭（保持现状）；换成有效配置当拍启用（热加载既有口径）。
    write({ channel: "dsh", dshBridge: {} });
    const runner = createWakeRunner({ spec: null, configFile: file, configReloadMs: 0, log: () => {} });
    try {
      assert.equal(runner.isEnabled(), false, "无效配置 → 唤醒关闭");
      assert.equal(
        (await runner.run({ taskId: "dsh1-a", instruction: "你好" })).code,
        "wake-disabled",
        "关闭状态下 run() 直接拒",
      );
      write({ channel: "dsh", dshBridge: { bridgeStateFile: "C:/Users/user/.dsh/lan-peer-mcp-bridge/bridge.json" } });
      assert.equal(runner.isEnabled(), true, "换成有效配置当拍启用");
      assert.equal(runner.stats().channel, "dsh");
    } finally {
      runner.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- ② ---

test("dsh ② 注入形状：现读 bridge.json → POST <url> 带 x-bridge-token，body.prompt 含指令与 wg_tasks/wg_report 契约，首条任务不带 sessionId", async () => {
  const fx = bridgeFixture();
  const sessionId = "session-11112222-3333-4444-5555-666677778888";
  const bridge = fakeBridge({ sessionId });
  const { runner, calls } = runnerWithBridge({ spec: fx.spec, handler: bridge.handler });
  try {
    assert.equal(runner.isEnabled(), true);
    assert.equal(runner.stats().channel, "dsh");
    const outcome = await runner.run({ taskId: "dsh2-a", instruction: "盘点库存" });
    assert.equal(outcome.ok, true, `${outcome.code} ${outcome.message ?? ""}`);
    assert.equal(outcome.sessionId, sessionId, "桥回的 sessionId 记入 runner");
    assert.equal(outcome.text, DSH_INJECT_RECEIPT, "受理即收尾：复命正文是受理回执（真实结论由注入的会话自行 wg_report）");

    assert.equal(calls.length, 1, "一次注入一次 POST：无 token 交换、无 create/prompt/list 链");
    const call = calls[0];
    assert.equal(call.url, FAKE_BRIDGE_URL, "url 现读自 bridge.json");
    assert.equal(call.method, "POST");
    assert.equal(call.headers["x-bridge-token"], BRIDGE_TOKEN, "token 现读自 bridge.json");
    assert.equal(call.headers["Content-Type"], "application/json");
    assert.deepEqual(Object.keys(call.body).sort(), ["permission", "prompt"], "首条任务没有会话 id：body 不带 sessionId 键；permission 缺省也带（默认完全权限）");
    assert.equal(call.body.permission, DSH_DEFAULT_PERMISSION, "wake.json 没配 permission → 注入 body 带默认完全权限档位名");
    assert.ok(call.body.prompt.startsWith("盘点库存"), "指令原文一个字不改，在 prompt 开头");
    assert.ok(call.body.prompt.includes("wg_tasks"), "契约告知：领取任务用 wg_tasks");
    assert.ok(call.body.prompt.includes("wg_report"), "契约告知：完成用 wg_report 复命");

    assert.ok(runner.has("dsh2-a"), "桥受理即记 attempted");
    assert.equal(runner.stats().hasSession, true);
    assert.equal(runner.stats().lastCode, "ok");
  } finally {
    runner.close();
    fx.cleanup();
  }
});

// --- ③ ---

test("dsh ③ 成功闭环（runtime 级）：真 HTTP 假伴生桥受理 → wg_report 回执落账 → leader 侧变 reported，桥侧看到契约 prompt", async () => {
  const fx = bridgeFixture({ url: `http://127.0.0.1:0${BRIDGE_INJECT_PATH}` }); // url 会被换成本次假桥的真实端口
  const fake = startFakeBridgeServer();
  await listen(fake.server);
  const url = `http://127.0.0.1:${fake.server.address().port}${BRIDGE_INJECT_PATH}`;
  fx.writeBridge({ url, token: BRIDGE_TOKEN });
  const spec = fx.spec;
  const a = await startNode({ label: "dsh-a" });
  const b = await startNode({ label: "dsh-b", wake: spec });
  try {
    await groupOf(a, b);
    assert.equal(b.wg.waking.stats().enabled, true);
    assert.equal(b.wg.waking.stats().channel, "dsh");
    assert.equal(b.wg.waking.stats().hasSession, false);

    const spawned = await tool(a, "wg_spawn", {
      peerId: b.identity.instanceId,
      title: "握手：盘点",
      instruction: "盘点库存",
    });
    assert.equal(spawned.delivered, true);

    const outcome = await b.wg.waking.tick();
    assert.equal(outcome.ok, true, `${outcome.code} ${outcome.message ?? ""}`);
    assert.equal(outcome.sessionId, fake.sessionId);
    assert.equal(outcome.text, DSH_INJECT_RECEIPT);
    assert.equal(outcome.report?.ok, true, "wg_report 受理回执落账成功");
    assert.equal(outcome.report?.task?.report?.text, DSH_INJECT_RECEIPT, "reportTask 收到受理回执");

    const leaderView = await tool(a, "wg_status");
    assert.equal(leaderView.tasks.byStatus.reported, 1, "leader 侧变 reported");
    assert.equal(leaderView.wake.enabled, false, "leader 没配唤醒，视图照常只报布尔");
    assert.equal(b.wg.waking.stats().hasSession, true, "会话 id 留着续聊");

    // 桥侧看到的注入形状：双头、契约段齐全。
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].method, "POST");
    assert.equal(fake.calls[0].url, BRIDGE_INJECT_PATH);
    assert.equal(fake.calls[0].headers["x-bridge-token"], BRIDGE_TOKEN);
    assert.ok(fake.calls[0].body.prompt.startsWith("盘点库存"));
    assert.ok(fake.calls[0].body.prompt.includes("wg_tasks") && fake.calls[0].body.prompt.includes("wg_report"));
  } finally {
    await a.close();
    await b.close();
    await closeServer(fake.server);
    fx.cleanup();
  }
});

// --- ④ ---

test("dsh ④ 续聊与现读：第二条任务带同一 sessionId；bridge.json 改写（新地址新 token）后第二条打到新地址 —— 每次唤醒现读发现文件", async () => {
  const fx = bridgeFixture();
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0001";
  const bridge = fakeBridge({ sessionId });
  const { runner, calls } = runnerWithBridge({ spec: fx.spec, handler: bridge.handler });
  try {
    const first = await runner.run({ taskId: "dsh4-a", instruction: "第一条" });
    assert.equal(first.ok, true);
    assert.equal(first.sessionId, sessionId);
    assert.deepEqual(Object.keys(calls[0].body).sort(), ["permission", "prompt"], "第一条不带 sessionId；permission 缺省也带（默认完全权限）");

    // 端口随 DSH 应用重启变化：伴生插件 apply 时重写 bridge.json —— 测试扮演这次重写。
    const newUrl = `http://127.0.0.1:2520${BRIDGE_INJECT_PATH}`;
    const newToken = "bridge-token-renewed-9876";
    fx.writeBridge({ url: newUrl, token: newToken });

    const second = await runner.run({ taskId: "dsh4-b", instruction: "第二条" });
    assert.equal(second.ok, true, `${second.code} ${second.message ?? ""}`);
    assert.equal(second.sessionId, sessionId, "同一会话续聊");

    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, newUrl, "第二条打到重写后的新地址（现读，不是缓存）");
    assert.equal(calls[1].headers["x-bridge-token"], newToken, "token 也现读");
    assert.deepEqual(calls[1].body.sessionId, sessionId, "续聊把上次注入的会话 id 带回给桥");
    assert.ok(calls[1].body.prompt.startsWith("第二条"));
  } finally {
    runner.close();
    fx.cleanup();
  }
});

// --- ⑤ ---

test("dsh ⑤ 连接失败：fetch reject / 发现文件缺失或半截 / 404 → bridge-unavailable（retryable:true，不记 attempted，丢弃旧会话 id），应用开了就能跑；403 → bridge-forbidden 终局；500 → bridge-error 终局", async () => {
  // —— fetch reject（companion 未随 DSH 起）：可重试、不记 attempted、丢弃旧会话 id ——
  const fx = bridgeFixture();
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0002";
  const bridge = fakeBridge({ sessionId });
  let appDown = true;
  const { runner, calls } = runnerWithBridge({
    spec: fx.spec,
    handler: (entry, n) => {
      if (appDown) throw new TypeError("fetch failed");
      return bridge.handler(entry, n);
    },
  });
  try {
    const failed = await runner.run({ taskId: "dsh5-a", instruction: "你好" });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "bridge-unavailable");
    assert.equal(failed.retryable, true, "companion 起来就能跑：可重试");
    assert.equal(failed.final, false, "还在重试额度内，不算终局");
    assert.equal(runner.has("dsh5-a"), false, "指令没被受理：不记 attempted");
    assert.equal(runner.stats().hasSession, false);

    appDown = false;
    const ok = await runner.run({ taskId: "dsh5-a", instruction: "你好" });
    assert.equal(ok.ok, true, "companion 起来 → 同一条任务能跑");
    assert.equal(ok.sessionId, sessionId);
    assert.equal(runner.stats().hasSession, true);

    // 成功之后再断连：手里的会话 id 随连接类失败一起丢弃。
    appDown = true;
    const again = await runner.run({ taskId: "dsh5-x", instruction: "你好" });
    assert.equal(again.ok, false);
    assert.equal(again.code, "bridge-unavailable");
    assert.equal(runner.stats().hasSession, false, "连接类失败丢弃旧会话 id");
    assert.equal(runner.has("dsh5-x"), false, "仍未受理：不记 attempted");
    assert.equal(calls.length, 3, "三次 run 各打了一次 POST（断连在 handler 层，call 已记数）");
  } finally {
    runner.close();
    fx.cleanup();
  }

  // —— 发现文件缺失 / 半截 / 空 url / 无 token：同口径 retryable ——
  const fx2 = bridgeFixture();
  fs.rmSync(fx2.bridgeStateFile);
  const app2 = fakeBridge({});
  const second = runnerWithBridge({ spec: fx2.spec, handler: app2.handler });
  try {
    const missing = await second.runner.run({ taskId: "dsh5-c", instruction: "你好" });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "bridge-unavailable", "发现文件缺失按连接类失败收口");
    assert.equal(missing.retryable, true, "伴生插件起了（写出文件）就能跑");
    assert.equal(second.runner.stats().hasSession, false);
    assert.equal(second.runner.has("dsh5-c"), false, "未受理：不记 attempted");
    assert.equal(second.calls.length, 0, "读不到发现文件连 POST 都不发");

    fx2.writeBridge("{ half-written");
    const corrupt = await second.runner.run({ taskId: "dsh5-c", instruction: "你好" });
    assert.equal(corrupt.code, "bridge-unavailable", "半截 JSON 同口径");
    fx2.writeBridge({ url: "", token: BRIDGE_TOKEN });
    const noUrl = await second.runner.run({ taskId: "dsh5-c", instruction: "你好" });
    assert.equal(noUrl.code, "bridge-unavailable", "url 空串（监听未绑定/服务缺席）同口径");
    fx2.writeBridge({ url: "ftp://127.0.0.1:2519/x", token: BRIDGE_TOKEN });
    const badScheme = await second.runner.run({ taskId: "dsh5-c", instruction: "你好" });
    assert.equal(badScheme.code, "bridge-unavailable", "非 http(s) 的 url 同口径");
    fx2.writeBridge({ url: FAKE_BRIDGE_URL, token: "" });
    const noToken = await second.runner.run({ taskId: "dsh5-c", instruction: "你好" });
    assert.equal(noToken.code, "bridge-unavailable", "token 空（伴生没配好）同口径");
  } finally {
    second.runner.close();
    fx2.cleanup();
  }

  // —— 404（伴生插件没装/诚实降级，路由没挂）：同 unavailable 可重试 ——
  const fx3 = bridgeFixture();
  const third = runnerWithBridge({
    spec: fx3.spec,
    handler: () => new Response("not found", { status: 404 }),
  });
  try {
    const notFound = await third.runner.run({ taskId: "dsh5-d", instruction: "你好" });
    assert.equal(notFound.code, "bridge-unavailable", "404 = 路由没挂上，同 companion 未起");
    assert.equal(notFound.retryable, true);
    assert.equal(third.runner.has("dsh5-d"), false);
  } finally {
    third.runner.close();
    fx3.cleanup();
  }

  // —— 403（token 错）：bridge-forbidden 终局，accepted:false（leader 重派还能再跑） ——
  const fx4 = bridgeFixture();
  const fourth = runnerWithBridge({
    spec: fx4.spec,
    handler: () => new Response("forbidden", { status: 403, headers: { "content-type": "text/plain" } }),
  });
  try {
    const forbidden = await fourth.runner.run({ taskId: "dsh5-e", instruction: "你好" });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.code, "bridge-forbidden");
    assert.equal(forbidden.retryable, false, "token 错是终局：修 token 是运维动作，不是重试能解决的");
    assert.equal(forbidden.final, true);
    assert.equal(fourth.runner.has("dsh5-e"), false, "accepted:false：指令没被受理，不进 attempted（leader 重派还能再跑）");
  } finally {
    fourth.runner.close();
    fx4.cleanup();
  }

  // —— 500 {ok:false, error} 与 200 坏 body：bridge-error 终局 ——
  const fx5 = bridgeFixture();
  const fifth = runnerWithBridge({
    spec: fx5.spec,
    handler: (entry, n) =>
      n === 1
        ? new Response(JSON.stringify({ ok: false, error: "inject-failed" }), { status: 500, headers: { "content-type": "application/json" } })
        : new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
  });
  try {
    const serverError = await fifth.runner.run({ taskId: "dsh5-f", instruction: "你好" });
    assert.equal(serverError.code, "bridge-error");
    assert.ok(serverError.message.includes("inject-failed"), "错误明细带桥回的稳定 code");
    assert.equal(serverError.retryable, false, "桥明确拒绝/失败：终局");
    assert.equal(fifth.runner.has("dsh5-f"), false, "accepted:false：不进 attempted");

    const badBody = await fifth.runner.run({ taskId: "dsh5-g", instruction: "你好" });
    assert.equal(badBody.code, "bridge-error", "200 但 body 不是 ok:true → bridge-error");
    assert.ok(badBody.message.includes("http 200"));
    assert.equal(fifth.runner.stats().hasSession, false, "两次都没受理过，没有会话");
  } finally {
    fifth.runner.close();
    fx5.cleanup();
  }
});

// --- ⑥ ---

test("dsh ⑥ 超时：POST 永不返回 → wake-timeout，保留 dshSessionId（下一条任务续聊同一会话）", async () => {
  const fx = bridgeFixture();
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0004";
  const bridge = fakeBridge({ sessionId });
  let hold = false;
  let releaseHeld = null;
  const { runner, calls } = runnerWithBridge({
    spec: { ...fx.spec, timeoutMs: 40 },
    handler: (entry, n) => {
      if (hold) {
        return new Promise((resolve) => {
          releaseHeld = () => resolve(bridge.handler(entry, n));
        });
      }
      return bridge.handler(entry, n);
    },
  });
  try {
    const first = await runner.run({ taskId: "dsh6-a", instruction: "第一条" });
    assert.equal(first.ok, true);
    assert.equal(first.sessionId, sessionId);

    hold = true;
    const outcome = await runner.run({ taskId: "dsh6-b", instruction: "干很久" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "wake-timeout");
    assert.equal(runner.stats().hasSession, true, "会话不归本进程管：超时只放弃等待，id 保留");

    // 注入的会话稍后受理：迟到的受理仍记账（这条任务不再跑，id 更新为桥回的同一个）。
    hold = false;
    releaseHeld?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(runner.has("dsh6-b"), true, "迟到的受理仍把任务记进 attempted（注入已送达）");

    // 第三条续聊同一会话：超时没丢会话。
    const third = await runner.run({ taskId: "dsh6-c", instruction: "再问一句" });
    assert.equal(third.ok, true);
    assert.deepEqual(calls[2].body.sessionId, sessionId, "超时没丢会话：下一条续聊同一会话");
  } finally {
    runner.close();
    fx.cleanup();
  }
});

// --- ⑦ ---

test("dsh ⑦ hasSession：注入成功后 true，close() 后 false（会话 id 丢弃，下一条任务重新发现并新建）", async () => {
  const fx = bridgeFixture();
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0005";
  const bridge = fakeBridge({ sessionId });
  const { runner } = runnerWithBridge({ spec: fx.spec, handler: bridge.handler });
  try {
    assert.equal(runner.stats().hasSession, false, "一开始没有会话");
    assert.equal((await runner.run({ taskId: "dsh7-a", instruction: "你好" })).ok, true);
    assert.equal(runner.stats().hasSession, true);
  } finally {
    runner.close();
    fx.cleanup();
    assert.equal(runner.stats().hasSession, false, "close() 之后没有会话");
  }

  const fx2 = bridgeFixture();
  const bridge2 = fakeBridge({ sessionId });
  const again = runnerWithBridge({ spec: fx2.spec, handler: bridge2.handler });
  try {
    assert.equal(again.runner.stats().hasSession, false);
    const outcome = await again.runner.run({ taskId: "dsh7-b", instruction: "你好" });
    assert.equal(outcome.ok, true, `${outcome.code} ${outcome.message ?? ""}`);
    assert.equal(outcome.sessionId, sessionId, "close 丢了 id：重新注入拿到桥回的会话 id");
    assert.equal(again.runner.stats().hasSession, true);
  } finally {
    again.runner.close();
    fx2.cleanup();
  }
});

/** 有界等待：等异步推进到某个状态（全是本进程内的 Promise 推进，最多 1 秒）。 */
async function waitFor(predicate, { tries = 200 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

// --- ⑧ ---

test("dsh ⑧ 打断：POST 在跑时 cancel → wake-cancelled 且 dshSessionId 保留（无进程可杀）；迟到的受理仍记账", async () => {
  const fx = bridgeFixture();
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0007";
  const bridge = fakeBridge({ sessionId });
  let hold = false;
  const held = [];
  const pending = runnerWithBridge({
    spec: { ...fx.spec, timeoutMs: 60000 },
    handler: (entry, n) => {
      if (hold) {
        return new Promise((resolve) => {
          held.push(() => resolve(bridge.handler(entry, n)));
        });
      }
      return bridge.handler(entry, n);
    },
  });
  try {
    // 先成功一条，让 runner 手里有一个会话 id。
    const first = await pending.runner.run({ taskId: "dsh8-a", instruction: "第一条" });
    assert.equal(first.ok, true);

    // 第二条 POST 挂起时被打断：放弃等待，会话 id 保留。
    hold = true;
    const running = pending.runner.run({ taskId: "dsh8-b", instruction: "干很久" });
    assert.equal(
      await waitFor(() => held.length === 1),
      true,
      "等第二条的 POST 挂进假桥",
    );
    assert.equal(pending.runner.cancel("dsh8-b"), true);
    const cancelled = await running;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.code, "wake-cancelled");
    assert.equal(pending.runner.stats().hasSession, true, "打断只放弃等待：注入的会话稍后仍可能完成并复命");
    assert.equal(pending.runner.has("dsh8-b"), true, "取消的任务被 run() 记账（不再被唤醒重挑）—— 既有 wrapper 口径");

    // 迟到的受理：会话 id 仍指向同一会话（注入已送达；桥回的就是发出去的那一个，id 不因迟到而变）。
    hold = false;
    held[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(pending.runner.stats().hasSession, true, "迟到的受理不改变会话 id");
  } finally {
    pending.runner.close();
    fx.cleanup();
  }
});

// --- ⑨ ---

test("dsh ⑨ 工作区与权限（2026-12-11 定稿）：wake.json dshBridge 带 workspace/permission → 注入 body 原样带它们（续聊同样带）；不带 → body 带默认 permission: 'danger-full-access' 且无 workspace 键", async () => {
  // —— 解析：非空字符串才收，缺席/空白 = null（不填默认值，默认值在使用侧补） ——
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-dsh-ws-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const file = path.join(dir, "wake.json");
    const write = (content) => fs.writeFileSync(file, JSON.stringify(content), "utf8");
    write({ channel: "dsh", dshBridge: { bridgeStateFile: "C:/x/bridge.json", workspace: " C:/ws/dsh ", permission: " workspace-write " } });
    const spec = readWakeSpecFile(file);
    assert.equal(spec.dshBridge.workspace, "C:/ws/dsh", "workspace 去首尾空白后原样保留");
    assert.equal(spec.dshBridge.permission, "workspace-write", "permission 去首尾空白后原样保留");
    write({ channel: "dsh", dshBridge: { bridgeStateFile: "C:/x/bridge.json", workspace: "   ", permission: "" } });
    const blank = readWakeSpecFile(file);
    assert.equal(blank.dshBridge.workspace, null, "空白 workspace 等于没配");
    assert.equal(blank.dshBridge.permission, null, "空白 permission 等于没配");
    write({ channel: "dsh", dshBridge: { bridgeStateFile: "C:/x/bridge.json" } });
    const bare = readWakeSpecFile(file);
    assert.equal(bare.dshBridge.workspace, null, "缺 workspace → null");
    assert.equal(bare.dshBridge.permission, null, "缺 permission → null");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // —— 注入：配了就原样进 body；续聊第二条同样带 ——
  const fx = bridgeFixture();
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0009";
  const bridge = fakeBridge({ sessionId });
  const wsSpec = {
    ...fx.spec,
    dshBridge: { bridgeStateFile: fx.spec.dshBridge.bridgeStateFile, workspace: "C:/ws/dsh-workspace", permission: "workspace-write" },
  };
  const withBoth = runnerWithBridge({ spec: wsSpec, handler: bridge.handler });
  try {
    const first = await withBoth.runner.run({ taskId: "dsh9-a", instruction: "第一条" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);
    assert.equal(withBoth.calls[0].body.workspace, "C:/ws/dsh-workspace", "workspace 原样进注入 body");
    assert.equal(withBoth.calls[0].body.permission, "workspace-write", "permission 原样进注入 body");

    const second = await withBoth.runner.run({ taskId: "dsh9-b", instruction: "第二条" });
    assert.equal(second.ok, true);
    assert.equal(withBoth.calls[1].body.sessionId, sessionId, "续聊语义不变：带同一 sessionId");
    assert.equal(withBoth.calls[1].body.workspace, "C:/ws/dsh-workspace", "续聊同样带 workspace");
    assert.equal(withBoth.calls[1].body.permission, "workspace-write", "续聊同样带 permission");
  } finally {
    withBoth.runner.close();
    fx.cleanup();
  }

  // —— 注入：没配 workspace/permission → body 带 permission 默认完全权限，workspace 键缺席 ——
  const fx2 = bridgeFixture();
  const bridge2 = fakeBridge({ sessionId });
  const bare = runnerWithBridge({ spec: fx2.spec, handler: bridge2.handler });
  try {
    const outcome = await bare.runner.run({ taskId: "dsh9-c", instruction: "你好" });
    assert.equal(outcome.ok, true, `${outcome.code} ${outcome.message ?? ""}`);
    assert.deepEqual(Object.keys(bare.calls[0].body).sort(), ["permission", "prompt"], "没配 workspace → body 无 workspace 键；permission 缺省也带");
    assert.equal(bare.calls[0].body.permission, "danger-full-access", "wake.json 没配 permission → 默认完全权限（用户定：注入的会话不许被权限挡住）");
    assert.equal(bare.calls[0].body.permission, DSH_DEFAULT_PERMISSION, "默认值与导出常量同一份");
  } finally {
    bare.runner.close();
    fx2.cleanup();
  }
});

// --- 运期第三期 v2：dsh 会话台账（PLAN §6.1「dsh 续聊态持久化」） ---------------------------
//
// 缝形状：dshSessionLedger = { find(ws, perm) → {sessionId}|null, record(ws, perm, sessionId), clear(ws, perm) }。
// ws = spec 的 workspace（null = 宿主默认；落盘键里以 "" 表示），perm = 生效档（配置值 ?? 默认完全权限）。

const isWindows = process.platform === "win32";

/** 内存台账桩（缝测试用）：键 = (workspace, permission)，每次调用记进 calls（workspace 原样透传）。 */
function memoryLedger() {
  const map = new Map();
  const calls = [];
  const key = (workspace, permission) => `${String(workspace ?? "")}\u0000${String(permission ?? "")}`;
  const ledger = {
    find: (workspace, permission) => {
      calls.push({ op: "find", workspace, permission });
      const hit = map.get(key(workspace, permission));
      return hit === undefined ? null : { sessionId: hit };
    },
    record: (workspace, permission, sessionId) => {
      calls.push({ op: "record", workspace, permission, sessionId });
      map.set(key(workspace, permission), sessionId);
    },
    clear: (workspace, permission) => {
      calls.push({ op: "clear", workspace, permission });
      map.delete(key(workspace, permission));
    },
  };
  return { ledger, map, calls, key };
}

/** 抛错台账桩：三个方法都炸（验证 runner 吞异常 + log 一行、唤醒照常）。 */
function throwingLedger() {
  return {
    find: () => {
      throw new Error("ledger boom");
    },
    record: () => {
      throw new Error("ledger boom");
    },
    clear: () => {
      throw new Error("ledger boom");
    },
  };
}

/** runner + 假伴生桥 + 可选台账缝组装。 */
function runnerWithBridgeAndLedger({ spec, handler, ledger = null, pollMs = 5, log = () => {} } = {}) {
  const fake = fakeBridgeFetch(handler);
  const runner = createWakeRunner({
    spec,
    dshFetchImpl: fake.fetchImpl,
    ...(ledger !== null ? { dshSessionLedger: ledger } : {}),
    log,
    pollMs,
  });
  return { runner, calls: fake.calls };
}

/** 应答式假桥：续聊（body 带 sessionId）原样回那个 id；新建回一个全新 id（真实桥的续聊语义）。 */
function echoBridge(prefix) {
  let fresh = 0;
  return (entry) => {
    const id =
      typeof entry.body?.sessionId === "string" && entry.body.sessionId !== ""
        ? entry.body.sessionId
        : `${prefix}-${(fresh += 1)}`;
    return new Response(JSON.stringify({ ok: true, sessionId: id }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

// --- 台账 ① ---

test("dsh 台账 ① 不配缝：两条任务与现状逐字一致 —— 续聊带 sessionId，bridge-unavailable 丢弃单槽会话（旧语义钉死）", async () => {
  const fx = bridgeFixture();
  const sessionId = "session-noseam-0001";
  const bridge = fakeBridge({ sessionId });
  let down = false;
  const { runner, calls } = runnerWithBridge({
    spec: fx.spec,
    handler: (entry, n) => {
      if (down) throw new TypeError("fetch failed");
      return bridge.handler(entry, n);
    },
  });
  try {
    const first = await runner.run({ taskId: "tl1-a", instruction: "第一条" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);
    assert.deepEqual(Object.keys(calls[0].body).sort(), ["permission", "prompt"], "首条新建：body 不带 sessionId");
    const second = await runner.run({ taskId: "tl1-b", instruction: "第二条" });
    assert.equal(second.ok, true);
    assert.equal(calls[1].body.sessionId, sessionId, "现状：第二条续聊单槽会话");

    down = true;
    const third = await runner.run({ taskId: "tl1-c", instruction: "第三条" });
    assert.equal(third.ok, false);
    assert.equal(third.code, "bridge-unavailable");
    assert.equal(runner.stats().hasSession, false, "现状：连接类失败丢弃单槽会话");

    down = false;
    const fourth = await runner.run({ taskId: "tl1-d", instruction: "第四条" });
    assert.equal(fourth.ok, true);
    assert.equal(calls[3].body.sessionId, undefined, "现状：丢弃后第四条新建（body 无 sessionId）");
    assert.equal(calls.length, 4);
  } finally {
    runner.close();
    fx.cleanup();
  }
});

// --- 台账 ② ---

test("dsh 台账 ② 配缝：首条新建并 record；同组合第二条续聊（body 带 sessionId）", async () => {
  const fx = bridgeFixture();
  const sessionId = "session-seam-0002";
  const bridge = fakeBridge({ sessionId });
  const mem = memoryLedger();
  const { runner, calls } = runnerWithBridgeAndLedger({ spec: fx.spec, handler: bridge.handler, ledger: mem.ledger });
  try {
    const first = await runner.run({ taskId: "tl2-a", instruction: "第一条" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);
    assert.deepEqual(Object.keys(calls[0].body).sort(), ["permission", "prompt"], "台账未命中 → 新建：body 不带 sessionId");
    assert.deepEqual(
      mem.calls[0],
      { op: "find", workspace: null, permission: DSH_DEFAULT_PERMISSION },
      "唤醒前按当前组合查台账（workspace 缺省 = null）",
    );
    assert.deepEqual(
      mem.calls[1],
      { op: "record", workspace: null, permission: DSH_DEFAULT_PERMISSION, sessionId },
      "受理成功 → record 落账",
    );

    const second = await runner.run({ taskId: "tl2-b", instruction: "第二条" });
    assert.equal(second.ok, true, `${second.code} ${second.message ?? ""}`);
    assert.equal(calls[1].body.sessionId, sessionId, "同组合第二条续聊：body 带台账里的 sessionId");
    assert.equal(second.sessionId, sessionId);
    assert.equal(runner.stats().hasSession, true);
  } finally {
    runner.close();
    fx.cleanup();
  }
});

// --- 台账 ③ ---

test("dsh 台账 ③ 模拟重启：runner A record 后，全新 runner B（同一 stateDir 真实台账文件）首条唤醒即续聊", async () => {
  const fx = bridgeFixture();
  const sessionId = "session-restart-0003";
  const bridge = fakeBridge({ sessionId });
  const stateDir = tempDir("ledger-restart");
  const ledgerA = createDshSessionLedger({ stateDir, now: () => 1000 });
  const { runner: runnerA, calls: callsA } = runnerWithBridgeAndLedger({ spec: fx.spec, handler: bridge.handler, ledger: ledgerA });
  try {
    const first = await runnerA.run({ taskId: "tl3-a", instruction: "重启前" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);
    assert.equal(callsA[0].body.sessionId, undefined, "A 首条：台账还空着 → 新建");
    assert.equal(first.sessionId, sessionId);

    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, DSH_SESSION_LEDGER_FILE_NAME), "utf8"));
    assert.deepEqual(
      raw,
      { version: 1, sessions: [{ triple: { workspace: "", permission: DSH_DEFAULT_PERMISSION }, sessionId, lastUsedAt: 1000 }] },
      "落盘形状：version 1 + 二元组合键（宿主默认 workspace 为空串）+ 会话 id + 时间戳",
    );

    // 全新 runner B：同一 stateDir（真实文件）、全新 ledger 实例 —— 内存里什么都没有。
    const ledgerB = createDshSessionLedger({ stateDir, now: () => 2000 });
    const { runner: runnerB, calls: callsB } = runnerWithBridgeAndLedger({ spec: fx.spec, handler: bridge.handler, ledger: ledgerB });
    try {
      const resumed = await runnerB.run({ taskId: "tl3-b", instruction: "重启后" });
      assert.equal(resumed.ok, true, `${resumed.code} ${resumed.message ?? ""}`);
      assert.equal(callsB[0].body.sessionId, sessionId, "重启后首条唤醒即续聊：body 带台账里的 sessionId");
      assert.equal(resumed.sessionId, sessionId);
    } finally {
      runnerB.close();
    }
  } finally {
    runnerA.close();
    fx.cleanup();
    removeDir(stateDir);
  }
});

// --- 台账 ④ ---

test("dsh 台账 ④ 换 workspace → 键不同新建会话、旧组合仍在台账；换回原 workspace → 续回旧 sessionId（杀手级）", async () => {
  const fx = bridgeFixture();
  const W1 = "C:/ws/alpha";
  const W2 = "C:/ws/beta";
  const stateDir = tempDir("ledger-ws");
  const spec = { ...fx.spec, dshBridge: { bridgeStateFile: fx.spec.dshBridge.bridgeStateFile, workspace: W1 } };
  const ledger = createDshSessionLedger({ stateDir, now: () => 5000 });
  const { runner, calls } = runnerWithBridgeAndLedger({ spec, handler: echoBridge("session-ws-fresh"), ledger });
  try {
    const first = await runner.run({ taskId: "tl4-a", instruction: "在 W1" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);
    const id1 = first.sessionId;
    assert.equal(calls[0].body.workspace, W1, "workspace 原样进注入 body");
    assert.equal(calls[0].body.sessionId, undefined, "W1 首条：新建");

    // 换工作区（热加载换 spec 的等效模拟）：键不同 → 新建。
    spec.dshBridge = { ...spec.dshBridge, workspace: W2 };
    const second = await runner.run({ taskId: "tl4-b", instruction: "在 W2" });
    assert.equal(second.ok, true);
    assert.equal(calls[1].body.sessionId, undefined, "换 workspace → 新建会话");
    const id2 = second.sessionId;
    assert.notEqual(id2, id1);

    // 旧组合仍在台账：文件里两条都在（workspace 请求值只留本机台账文件）。
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, DSH_SESSION_LEDGER_FILE_NAME), "utf8"));
    assert.equal(raw.sessions.length, 2);
    assert.deepEqual(raw.sessions.map((row) => row.triple.workspace).sort(), [W1, W2].sort(), "两个组合都在台账文件里");
    assert.deepEqual(raw.sessions.map((row) => row.sessionId).sort(), [id1, id2].sort());

    // 换回原 workspace：续回旧 sessionId。
    spec.dshBridge = { ...spec.dshBridge, workspace: W1 };
    const third = await runner.run({ taskId: "tl4-c", instruction: "回 W1" });
    assert.equal(third.ok, true, `${third.code} ${third.message ?? ""}`);
    assert.equal(calls[2].body.sessionId, id1, "杀手级：换回原 workspace 续回旧 sessionId");
    assert.equal(third.sessionId, id1);
  } finally {
    runner.close();
    fx.cleanup();
    removeDir(stateDir);
  }
});

// --- 台账 ⑤ ---

test("dsh 台账 ⑤ 换 permission → 键不同新建会话；换回原 permission → 续回旧 sessionId", async () => {
  const fx = bridgeFixture();
  const spec = { ...fx.spec, dshBridge: { bridgeStateFile: fx.spec.dshBridge.bridgeStateFile, permission: "workspace-write" } };
  const mem = memoryLedger();
  const { runner, calls } = runnerWithBridgeAndLedger({ spec, handler: echoBridge("session-perm-fresh"), ledger: mem.ledger });
  try {
    const first = await runner.run({ taskId: "tl5-a", instruction: "档位一" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);
    const id1 = first.sessionId;
    assert.equal(mem.calls[0].permission, "workspace-write", "台账键的 permission 段 = 生效档");

    spec.dshBridge = { ...spec.dshBridge, permission: "danger-full-access" };
    const second = await runner.run({ taskId: "tl5-b", instruction: "档位二" });
    assert.equal(second.ok, true);
    assert.equal(calls[1].body.sessionId, undefined, "换 permission → 键不同 → 新建会话");
    assert.notEqual(second.sessionId, id1);
    assert.equal(mem.map.size, 2, "两个组合都在台账");

    spec.dshBridge = { ...spec.dshBridge, permission: "workspace-write" };
    const third = await runner.run({ taskId: "tl5-c", instruction: "回档位一" });
    assert.equal(third.ok, true, `${third.code} ${third.message ?? ""}`);
    assert.equal(calls[2].body.sessionId, id1, "换回原 permission 续回旧 sessionId");
  } finally {
    runner.close();
    fx.cleanup();
  }
});

// --- 台账 ⑥ ---

test("dsh 台账 ⑥ bridge-unavailable：台账不清（新 runner 仍能续），有缝时也不再丢弃内存镜像", async () => {
  const fx = bridgeFixture();
  const sessionId = "session-seam-0006";
  const bridge = fakeBridge({ sessionId });
  const stateDir = tempDir("ledger-unavail");
  let down = false;
  const ledgerA = createDshSessionLedger({ stateDir, now: () => 7000 });
  const { runner, calls } = runnerWithBridgeAndLedger({
    spec: fx.spec,
    handler: (entry, n) => {
      if (down) throw new TypeError("fetch failed");
      return bridge.handler(entry, n);
    },
    ledger: ledgerA,
  });
  try {
    const first = await runner.run({ taskId: "tl6-a", instruction: "第一条" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);
    assert.equal(first.sessionId, sessionId);

    down = true;
    const failed = await runner.run({ taskId: "tl6-b", instruction: "第二条" });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "bridge-unavailable");
    assert.equal(failed.retryable, true);
    assert.equal(runner.stats().hasSession, true, "有缝：连接类失败不再丢弃会话（DSH 盘上会话持久存在）");
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, DSH_SESSION_LEDGER_FILE_NAME), "utf8"));
    assert.deepEqual(raw.sessions, [{ triple: { workspace: "", permission: DSH_DEFAULT_PERMISSION }, sessionId, lastUsedAt: 7000 }], "台账不清");
    assert.equal(calls.length, 2, "断连在 handler 层：POST 已发出");

    // 应用回来了：全新 runner（同一 stateDir、全新 ledger 实例）照样续回 —— 跨重启语义。
    down = false;
    const ledgerB = createDshSessionLedger({ stateDir, now: () => 7100 });
    const { runner: runnerB, calls: callsB } = runnerWithBridgeAndLedger({ spec: fx.spec, handler: bridge.handler, ledger: ledgerB });
    try {
      const resumed = await runnerB.run({ taskId: "tl6-c", instruction: "第三条" });
      assert.equal(resumed.ok, true, `${resumed.code} ${resumed.message ?? ""}`);
      assert.equal(callsB[0].body.sessionId, sessionId, "bridge-unavailable 不清台账：新 runner 仍能续");
    } finally {
      runnerB.close();
    }
  } finally {
    runner.close();
    fx.cleanup();
    removeDir(stateDir);
  }
});

// --- 台账 ⑦ ---

test("dsh 台账 ⑦ 续聊路径 bridge-error → clear + 就地重建一次（第二次 fetch body 无 sessionId）+ 成功受理 + record", async () => {
  const fx = bridgeFixture();
  const S1 = "session-seam-0007a";
  const S2 = "session-seam-0007b";
  const mem = memoryLedger();
  let n = 0;
  const { runner, calls } = runnerWithBridgeAndLedger({
    spec: fx.spec,
    handler: () => {
      n += 1;
      if (n === 1) return new Response(JSON.stringify({ ok: true, sessionId: S1 }), { status: 200, headers: { "content-type": "application/json" } });
      if (n === 2) return new Response(JSON.stringify({ ok: false, error: "session-missing" }), { status: 500, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ ok: true, sessionId: S2 }), { status: 200, headers: { "content-type": "application/json" } });
    },
    ledger: mem.ledger,
  });
  try {
    const first = await runner.run({ taskId: "tl7-a", instruction: "第一条" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);
    assert.equal(first.sessionId, S1);
    assert.equal(mem.map.get(mem.key(null, DSH_DEFAULT_PERMISSION)), S1);

    const second = await runner.run({ taskId: "tl7-b", instruction: "第二条" });
    assert.equal(second.ok, true, `${second.code} ${second.message ?? ""}`);
    assert.equal(second.sessionId, S2, "重建成功走既有 ok 回执路径");
    assert.equal(calls.length, 3, "一次续聊被拒 + 一次就地重建：共三次 POST");
    assert.equal(calls[1].body.sessionId, S1, "续聊带着台账里的会话 id 打过去");
    assert.equal(calls[2].body.sessionId, undefined, "重建走新建路径：第二次 fetch body 无 sessionId");
    assert.equal(calls[2].body.prompt, calls[1].body.prompt, "重建同指令重注入");

    // 台账先被 clear、重建受理后 record 新会话（重建拍不再查台账 —— 强制新建）。
    assert.deepEqual(mem.calls.map((entry) => entry.op), ["find", "record", "find", "clear", "record"], "调用序：find→record→find→clear→record");
    assert.equal(mem.map.get(mem.key(null, DSH_DEFAULT_PERMISSION)), S2, "台账里该组合指向重建后的新会话");
    assert.ok(runner.has("tl7-b"), "attempted 语义不变：最终受理成功才记");
    assert.equal(runner.stats().hasSession, true);
  } finally {
    runner.close();
    fx.cleanup();
  }
});

// --- 台账 ⑧ ---

test("dsh 台账 ⑧ 重建再败 → 终局 bridge-error（detail 取重建那次）；新建路径被拒照现状终局、不重建", async () => {
  const fx = bridgeFixture();
  const S1 = "session-seam-0008";
  const mem = memoryLedger();
  let n = 0;
  const { runner, calls } = runnerWithBridgeAndLedger({
    spec: fx.spec,
    handler: () => {
      n += 1;
      if (n === 1) return new Response(JSON.stringify({ ok: true, sessionId: S1 }), { status: 200, headers: { "content-type": "application/json" } });
      if (n === 2) return new Response(JSON.stringify({ ok: false, error: "session-missing" }), { status: 400, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ ok: false, error: "still-missing" }), { status: 400, headers: { "content-type": "application/json" } });
    },
    ledger: mem.ledger,
  });
  try {
    const first = await runner.run({ taskId: "tl8-a", instruction: "第一条" });
    assert.equal(first.ok, true);

    const second = await runner.run({ taskId: "tl8-b", instruction: "第二条" });
    assert.equal(second.ok, false);
    assert.equal(second.code, "bridge-error", "重建再败才终局");
    assert.ok(second.message.includes("still-missing"), `detail 取重建那次：${second.message}`);
    assert.equal(second.retryable, false);
    assert.equal(second.final, true);
    assert.equal(second.accepted, false);
    assert.equal(runner.has("tl8-b"), false, "accepted:false：指令没被受理，不进 attempted");
    assert.equal(calls.length, 3, "续聊被拒 + 重建一次，不再重试");
    assert.equal(mem.map.size, 0, "clear 之后没有再 record：该组合已清掉");
    assert.deepEqual(mem.calls.map((entry) => entry.op), ["find", "record", "find", "clear"]);
    assert.equal(runner.stats().hasSession, false, "旧会话已死，镜像同步清掉");
  } finally {
    runner.close();
    fx.cleanup();
  }

  // 新建路径遭 bridge-error：照现状终局、不重建（没有可清的续聊）。
  const fx2 = bridgeFixture();
  const mem2 = memoryLedger();
  let m = 0;
  const secondRunner = runnerWithBridgeAndLedger({
    spec: fx2.spec,
    handler: () => {
      m += 1;
      return new Response(JSON.stringify({ ok: false, error: `refused-${m}` }), { status: 400, headers: { "content-type": "application/json" } });
    },
    ledger: mem2.ledger,
  });
  try {
    const refused = await secondRunner.runner.run({ taskId: "tl8-c", instruction: "第一条" });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "bridge-error");
    assert.ok(refused.message.includes("refused-1"));
    assert.equal(secondRunner.calls.length, 1, "新建路径被拒不重建");
    assert.deepEqual(mem2.calls.map((entry) => entry.op), ["find"], "只有唤醒前的 find，无 clear/record");
  } finally {
    secondRunner.runner.close();
    fx2.cleanup();
  }
});

// --- 台账 ⑨ ---

test("dsh 台账 ⑨ 台账钩子抛错：异常吞掉 + log 一行，唤醒照常（台账永不阻断唤醒）", async () => {
  const fx = bridgeFixture();
  const sessionId = "session-seam-0009";
  const bridge = fakeBridge({ sessionId });
  const logs = [];
  const { runner, calls } = runnerWithBridgeAndLedger({
    spec: fx.spec,
    handler: bridge.handler,
    ledger: throwingLedger(),
    log: (line) => logs.push(line),
  });
  try {
    const first = await runner.run({ taskId: "tl9-a", instruction: "第一条" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);
    assert.equal(first.sessionId, sessionId, "唤醒照常受理");
    const findFailures = logs.filter((line) => line.includes("dsh session ledger find failed") && line.includes("ledger boom"));
    assert.ok(findFailures.length >= 1, `吞掉的异常有一行日志：${JSON.stringify(logs)}`);
    assert.ok(logs.some((line) => line.includes("dsh session ledger record failed")), "record 抛错同样吞掉 + log");

    const second = await runner.run({ taskId: "tl9-b", instruction: "第二条" });
    assert.equal(second.ok, true, "台账坏了不阻断下一条唤醒");
    assert.equal(calls[1].body.sessionId, undefined, "find 一直炸 → 每条都新建（宁可新建也不卡唤醒）");
  } finally {
    runner.close();
    fx.cleanup();
  }
});

// --- 台账 ⑩ ---

test("dsh 台账 ⑩ 台账文件：0600 落盘（非 Windows 断言 POSIX 位）、坏 JSON/半截/缺字段视同空台账、record 把坏文件修回来", async () => {
  const stateDir = tempDir("ledger-file");
  try {
    const ledger = createDshSessionLedger({ stateDir, now: () => 9000 });
    ledger.record("C:/ws/x", "perm-a", "sess-1");
    const file = path.join(stateDir, DSH_SESSION_LEDGER_FILE_NAME);
    if (!isWindows) assert.equal(fs.statSync(file).mode & 0o777, 0o600, "0600 原子写");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(file, "utf8")),
      { version: 1, sessions: [{ triple: { workspace: "C:/ws/x", permission: "perm-a" }, sessionId: "sess-1", lastUsedAt: 9000 }] },
    );

    // 坏 JSON / 半截 / 空 / 缺字段 / 坏条目：读侧一律视同空台账，绝不抛。
    for (const garbage of [
      "{ half-written",
      "",
      "not json at all",
      JSON.stringify({ version: 1 }),
      JSON.stringify({ version: 1, sessions: "nope" }),
      JSON.stringify({ version: 1, sessions: [{ sessionId: "no-triple" }] }),
    ]) {
      fs.writeFileSync(file, garbage, "utf8");
      const fresh = createDshSessionLedger({ stateDir, now: () => 9001 });
      assert.equal(fresh.find("C:/ws/x", "perm-a"), null, `视同空台账：${JSON.stringify(garbage.slice(0, 20))}`);
    }

    // 坏文件之后 record 照常工作（覆盖出一份好文件），find 随之可用。
    fs.writeFileSync(file, "{ half-written", "utf8");
    const repair = createDshSessionLedger({ stateDir, now: () => 9002 });
    repair.record("C:/ws/y", "perm-b", "sess-2");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(file, "utf8")).sessions,
      [{ triple: { workspace: "C:/ws/y", permission: "perm-b" }, sessionId: "sess-2", lastUsedAt: 9002 }],
    );
    assert.deepEqual(repair.find("C:/ws/y", "perm-b"), { sessionId: "sess-2" });
  } finally {
    removeDir(stateDir);
  }
});

test("dsh 台账 ⑩ 条数上限 50：超限淘汰 lastUsedAt 最旧；同组合重复 record 是覆盖不是追加", async () => {
  const stateDir = tempDir("ledger-cap");
  try {
    let clock = 0;
    const ledger = createDshSessionLedger({ stateDir, now: () => (clock += 1) });
    for (let i = 0; i <= DSH_SESSION_LEDGER_MAX_RECORDS; i += 1) {
      ledger.record(`C:/ws/cap-${i}`, "perm", `sess-${i}`);
    }
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, DSH_SESSION_LEDGER_FILE_NAME), "utf8"));
    assert.equal(raw.sessions.length, DSH_SESSION_LEDGER_MAX_RECORDS, "51 条写入 → 留 50 条");
    assert.equal(ledger.find("C:/ws/cap-0", "perm"), null, "最旧的一条被淘汰");
    assert.deepEqual(ledger.find("C:/ws/cap-1", "perm"), { sessionId: "sess-1" });
    assert.deepEqual(
      ledger.find(`C:/ws/cap-${DSH_SESSION_LEDGER_MAX_RECORDS}`, "perm"),
      { sessionId: `sess-${DSH_SESSION_LEDGER_MAX_RECORDS}` },
      "最新的一条在",
    );
    ledger.record("C:/ws/cap-1", "perm", "sess-1-b");
    assert.deepEqual(ledger.find("C:/ws/cap-1", "perm"), { sessionId: "sess-1-b" }, "同组合覆盖");
    const again = JSON.parse(fs.readFileSync(path.join(stateDir, DSH_SESSION_LEDGER_FILE_NAME), "utf8"));
    assert.equal(again.sessions.length, DSH_SESSION_LEDGER_MAX_RECORDS, "覆盖不涨条数");
  } finally {
    removeDir(stateDir);
  }
});

test("dsh 台账 ⑩ workspace 原始路径不出现在任何日志与响应（只留本机台账文件）", async () => {
  const fx = bridgeFixture();
  const W1 = "C:/ws/secret-workspace";
  const stateDir = tempDir("ledger-leak");
  const spec = { ...fx.spec, dshBridge: { bridgeStateFile: fx.spec.dshBridge.bridgeStateFile, workspace: W1 } };
  const bridge = fakeBridge({ sessionId: "session-seam-0010" });
  const logs = [];
  const ledger = createDshSessionLedger({ stateDir, now: () => 11000 });
  const { runner } = runnerWithBridgeAndLedger({ spec, handler: bridge.handler, ledger, log: (line) => logs.push(line) });
  try {
    const first = await runner.run({ taskId: "tl10-a", instruction: "第一条" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);
    const second = await runner.run({ taskId: "tl10-b", instruction: "第二条" });
    assert.equal(second.ok, true);

    // 读侧形状只有 sessionId：find 交回的东西里没有 workspace。
    assert.deepEqual(ledger.find(W1, DSH_DEFAULT_PERMISSION), { sessionId: "session-seam-0010" });

    for (const haystack of [logs.join("\n"), JSON.stringify(first), JSON.stringify(second), JSON.stringify(runner.stats()), DSH_INJECT_RECEIPT]) {
      assert.ok(!haystack.includes(W1), `workspace 路径不得外泄：${haystack.slice(0, 200)}`);
      assert.ok(!haystack.toLowerCase().includes("c:/ws/secret"), "大小写变体同样不得出现");
    }
    // 对照：路径只留在本机台账文件里（这正是「只留本机文件」的落点）。
    assert.ok(
      fs.readFileSync(path.join(stateDir, DSH_SESSION_LEDGER_FILE_NAME), "utf8").includes(W1),
      "台账文件本身存请求值（本机文件，非日志非响应）",
    );
  } finally {
    runner.close();
    fx.cleanup();
    removeDir(stateDir);
  }
});

// --- 台账 ⑪ ---

test("dsh 台账 ⑪ 超时与打断不动台账：超时后新 runner 照样续回，打断全程无 clear", async () => {
  // —— 超时（真实台账文件）：只放弃等待，台账不动 ——
  const fx = bridgeFixture();
  const sessionId = "session-seam-0011";
  const bridge = fakeBridge({ sessionId });
  const stateDir = tempDir("ledger-timeout");
  let hold = false;
  let releaseHeld = null;
  const ledgerA = createDshSessionLedger({ stateDir, now: () => 12000 });
  const { runner } = runnerWithBridgeAndLedger({
    spec: { ...fx.spec, timeoutMs: 40 },
    handler: (entry, n) => {
      if (hold) {
        return new Promise((resolve) => {
          releaseHeld = () => resolve(bridge.handler(entry, n));
        });
      }
      return bridge.handler(entry, n);
    },
    ledger: ledgerA,
  });
  try {
    const first = await runner.run({ taskId: "tl11-a", instruction: "第一条" });
    assert.equal(first.ok, true, `${first.code} ${first.message ?? ""}`);

    hold = true;
    const timed = await runner.run({ taskId: "tl11-b", instruction: "干很久" });
    assert.equal(timed.ok, false);
    assert.equal(timed.code, "wake-timeout");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(stateDir, DSH_SESSION_LEDGER_FILE_NAME), "utf8")).sessions,
      [{ triple: { workspace: "", permission: DSH_DEFAULT_PERMISSION }, sessionId, lastUsedAt: 12000 }],
      "超时不动台账",
    );

    hold = false;
    releaseHeld?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const ledgerB = createDshSessionLedger({ stateDir, now: () => 12100 });
    const { runner: runnerB, calls: callsB } = runnerWithBridgeAndLedger({ spec: fx.spec, handler: bridge.handler, ledger: ledgerB });
    try {
      const resumed = await runnerB.run({ taskId: "tl11-c", instruction: "再问一句" });
      assert.equal(resumed.ok, true, `${resumed.code} ${resumed.message ?? ""}`);
      assert.equal(callsB[0].body.sessionId, sessionId, "超时没清台账：新 runner 仍能续回同一会话");
    } finally {
      runnerB.close();
    }
  } finally {
    runner.close();
    fx.cleanup();
    removeDir(stateDir);
  }

  // —— 打断（内存桩）：cancel 不触发 clear ——
  const fx2 = bridgeFixture();
  const mem = memoryLedger();
  const bridge2 = fakeBridge({ sessionId });
  let hold2 = false;
  const held2 = [];
  const pending = runnerWithBridgeAndLedger({
    spec: { ...fx2.spec, timeoutMs: 60000 },
    handler: (entry, n) => {
      if (hold2) {
        return new Promise((resolve) => {
          held2.push(() => resolve(bridge2.handler(entry, n)));
        });
      }
      return bridge2.handler(entry, n);
    },
    ledger: mem.ledger,
  });
  try {
    const first = await pending.runner.run({ taskId: "tl11-d", instruction: "第一条" });
    assert.equal(first.ok, true);
    hold2 = true;
    const running = pending.runner.run({ taskId: "tl11-e", instruction: "干很久" });
    assert.equal(await waitFor(() => held2.length === 1), true, "等第二条的 POST 挂进假桥");
    assert.equal(pending.runner.cancel("tl11-e"), true);
    const cancelled = await running;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.code, "wake-cancelled");
    assert.equal(mem.map.get(mem.key(null, DSH_DEFAULT_PERMISSION)), sessionId, "打断不动台账");
    assert.ok(!mem.calls.some((entry) => entry.op === "clear"), "全程没有 clear 调用");
  } finally {
    pending.runner.close();
    fx2.cleanup();
  }
});
