// M12 第五条唤醒通道 `dsh` 的验收用例：向 DSH 桌面应用的回环 API 注入会话完成任务
// （不 spawn 任何子进程；执行端 lib/dsh-app-runner.mjs 从 lan-peers 的 runner-dsh.mjs 拷贝改编）。
//
// 覆盖（①-⑦）：配置门（channel dsh 缺 dshApp.baseUrl / tokenFile → wake.json 无效，唤醒关闭；
// cli/cwd 对该通道无意义；env 声明 dsh 按坏配置关闭）、注入形状（token 从文件读并 trim、
// GET /?token= 换 cookie、POST /api/<method> 带 Cookie、prompt 含 instruction 与
// wg_tasks/wg_report 契约段）、成功闭环（runtime 级：注入 → 会话运行→完成 → 最终正文「收到」→
// wg_report 复命，leader 侧变 reported）、续聊（第二条任务复用同一 sessionId，不再 create）、
// 连接失败（fetch reject / token 缺失 → dsh-app-unavailable retryable:true，不记 attempted，
// 丢弃旧会话 id）、超时（一直 running → wake-timeout 且保留 dshSessionId）、hasSession 视图
// （注入后 true，close 后 false 且 runner 单例丢弃）。
//
// wake-runner 级用例全部用注入 dshFetchImpl 的假回环 API；③ 的 runtime 级闭环用真监听
// 127.0.0.1 随机端口的 node:http 假 DSH 应用 —— 绝不真跑任何外部进程、绝不碰真实 DSH 应用。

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
  WAKE_CHANNEL_ENV,
  WAKE_CLI_ENV,
  WAKE_CWD_ENV,
  WAKE_DEPTH_ENV,
} from "../lib/wake-runner.mjs";
import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const DSH_BASE = "http://127.0.0.1:2519";
const DSH_COOKIE = "dsh_sid=st=fake0123456789";

/** 临时目录 + token 文件 + dsh 通道 spec。token 里故意带首尾空白：readToken 必须 trim。 */
function dshFixture({ baseUrl = DSH_BASE, workspace = "D:/DS-Harness" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-dsh-"));
  const tokenFile = path.join(dir, "dsh-web.token");
  fs.writeFileSync(tokenFile, " fake-dsh-token \n", "utf8");
  const spec = {
    node: process.execPath,
    cli: "/fake/none.cjs", // dsh 通道不使用（无子进程）；留着以证明没被用上
    cwd: "/fake/workspace", // 同上
    channel: "dsh",
    timeoutMs: 5000,
    env: {},
    dshApp: { baseUrl, tokenFile, workspace },
  };
  return { dir, tokenFile, spec, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** 回环 RPC 的标准应答：`{ result: { ok: true, value } }`。cookie 非 undefined 时带 set-cookie 头。 */
function dshValue(value, { cookie } = {}) {
  const headers = { "content-type": "application/json" };
  if (cookie !== undefined) headers["set-cookie"] = cookie;
  return new Response(JSON.stringify({ type: "server-response", result: { ok: true, value } }), { status: 200, headers });
}

/**
 * 假回环 API（注入 dshFetchImpl）。每次调用记进 calls（body 已 JSON.parse），应答交给 handler。
 */
function fakeDshFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const raw = typeof options.body === "string" && options.body !== "" ? options.body : null;
    const entry = {
      url: String(url),
      method: options.method ?? "GET",
      headers: { ...(options.headers ?? {}) },
      redirect: options.redirect,
      body: raw === null ? null : JSON.parse(raw),
    };
    calls.push(entry);
    return handler(entry, calls.length);
  };
  return { fetchImpl, calls };
}

/**
 * 假 DSH 应答机：token 交换发 cookie；session/create 发固定 sessionId；session/prompt 收下即回；
 * session/list 按 script.frames 逐拍应答（用完重复最后一拍）。script 供用例中途改脚本。
 */
function fakeDshApp({ sessionId = "session-11112222-3333-4444-5555-666677778888", frames = [], onCreate = null, onPrompt = null } = {}) {
  const script = { frames };
  let listCalls = 0;
  const handler = (entry) => {
    if (!entry.url.includes("/api/")) return dshValue({}, { cookie: DSH_COOKIE });
    const method = entry.url.slice(entry.url.indexOf("/api/") + 5);
    if (method === "session/create") {
      onCreate?.(entry);
      return dshValue({ sessionId });
    }
    if (method === "session/prompt") {
      onPrompt?.(entry);
      return dshValue({});
    }
    if (method === "session/list") {
      const frame = script.frames[Math.min(listCalls, script.frames.length - 1)];
      listCalls += 1;
      return dshValue(frame);
    }
    return dshValue({});
  };
  return { handler, script };
}

/** session/list 的一帧：还在跑。 */
const runningFrame = (sessionId) => ({ items: [{ sessionId, running: true, projections: { values: {} } }] });

/** session/list 的一帧：已停下，最后一条助手正文是 reply（turnOutline 的 {ver,seq,val} 线形状）。 */
const doneFrame = (sessionId, reply) => ({
  items: [
    {
      sessionId,
      running: false,
      projections: { values: { turnOutline: { ver: 2, seq: 7, val: { turns: [{ turn: 1, prompt: "盘点库存", response: reply }] } } } },
    },
  ],
});

/** runner + 假回环 API 组装：pollMs 给毫秒级（生产 3000ms 是 claude/dsh 共用的轮询节奏）。 */
function runnerWithDsh({ spec, handler, pollMs = 5 } = {}) {
  const fake = fakeDshFetch(handler);
  const runner = createWakeRunner({ spec, dshFetchImpl: fake.fetchImpl, log: () => {}, pollMs });
  return { runner, calls: fake.calls };
}

// --- ③ 的 runtime 级脚手架（照抄 wake.test.mjs：真 peer server + 真 wg_runtime，全在本机回环） ---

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

/** 假 DSH 应用（runtime 级闭环用）：真监听 127.0.0.1 随机端口的 node:http 服务。 */
function startFakeDshApp({ sessionId = "session-99990000-1111-2222-3333-444444444444" } = {}) {
  const calls = [];
  let listCalls = 0;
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
      const reply = (value) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ result: { ok: true, value } }));
      };
      if (typeof req.url === "string" && req.url.startsWith("/?token=")) {
        res.writeHead(200, { "content-type": "application/json", "set-cookie": `${DSH_COOKIE}; Path=/` });
        res.end("{}");
        return;
      }
      if (req.url === "/api/session/create") {
        reply({ sessionId });
        return;
      }
      if (req.url === "/api/session/prompt") {
        reply({});
        return;
      }
      if (req.url === "/api/session/list") {
        listCalls += 1;
        reply(listCalls === 1 ? runningFrame(sessionId) : doneFrame(sessionId, "收到"));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: { ok: false, error: { code: 404, message: "not found" } } }));
    });
  });
  return { server, calls, sessionId };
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

test("dsh ① 配置门：channel dsh 缺 dshApp.baseUrl / tokenFile / 整个 dshApp → wake.json 无效（唤醒关闭）；cli/cwd 对该通道无意义", async () => {
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-dsh-cfg-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const file = path.join(dir, "wake.json");
    const write = (content) => fs.writeFileSync(file, JSON.stringify(content), "utf8");

    write({ channel: "dsh" });
    assert.equal(readWakeSpecFile(file), null, "缺整个 dshApp 块");
    write({ channel: "dsh", dshApp: { tokenFile: "C:/x/token" } });
    assert.equal(readWakeSpecFile(file), null, "缺 baseUrl");
    write({ channel: "dsh", dshApp: { baseUrl: DSH_BASE } });
    assert.equal(readWakeSpecFile(file), null, "缺 tokenFile");
    write({ channel: "dsh", dshApp: { baseUrl: "   ", tokenFile: "C:/x/token" } });
    assert.equal(readWakeSpecFile(file), null, "空白 baseUrl 等于缺");

    // 齐了就有效：cli/cwd 不要求（spec.cli 对该通道无意义），workspace 可选，取值只去首尾空白。
    write({ channel: "dsh", dshApp: { baseUrl: ` ${DSH_BASE}/ `, tokenFile: " C:/x/token " } });
    const spec = readWakeSpecFile(file);
    assert.notEqual(spec, null, "baseUrl + tokenFile 齐全 → 有效");
    assert.equal(spec.channel, "dsh");
    assert.equal(spec.cli, null, "cli 字段对 dsh 无意义，不要求存在");
    assert.equal(spec.cwd, null, "cwd 字段对 dsh 无意义，不要求存在");
    assert.equal(spec.dshApp.baseUrl, `${DSH_BASE}/`, "解析层只去首尾空白；尾部 / 由 runner 自己剥（④ 验证）");
    assert.equal(spec.dshApp.tokenFile, "C:/x/token");
    assert.equal(spec.dshApp.workspace, undefined, "workspace 可省略");
    write({ channel: "dsh", dshApp: { baseUrl: DSH_BASE, tokenFile: "C:/x/token", workspace: " D:/DS-Harness " } });
    assert.equal(readWakeSpecFile(file).dshApp.workspace, "D:/DS-Harness", "workspace 给了就去空白后保留");
    assert.equal(readWakeSpecFile(file, { [WAKE_DEPTH_ENV]: "1" }), null, "唤醒子进程里一律不认文件（既有口径）");

    // env 表达不了 dshApp 段：env 声明 dsh 即配置无效（与 generic 同口径），返回 null。
    assert.equal(
      readWakeConfig({ [WAKE_CLI_ENV]: "/x/zcode.cjs", [WAKE_CWD_ENV]: "/ws", [WAKE_CHANNEL_ENV]: "dsh" }),
      null,
      "env 声明 dsh → 配置无效，唤醒关闭",
    );

    // 从文件起 runner：无效配置 = 唤醒关闭（保持现状）；换成有效配置当拍启用（热加载既有口径）。
    write({ channel: "dsh", dshApp: { baseUrl: DSH_BASE } });
    const runner = createWakeRunner({ spec: null, configFile: file, configReloadMs: 0, log: () => {} });
    try {
      assert.equal(runner.isEnabled(), false, "无效配置 → 唤醒关闭");
      assert.equal(
        (await runner.run({ taskId: "dsh1-a", instruction: "你好" })).code,
        "wake-disabled",
        "关闭状态下 run() 直接拒",
      );
      write({ channel: "dsh", dshApp: { baseUrl: DSH_BASE, tokenFile: "C:/x/token" } });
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

test("dsh ② 注入形状：token 从文件读并 trim、GET /?token= 换 cookie、POST /api/<method> 带 Cookie，prompt 含 instruction 与 wg_tasks/wg_report 契约", async () => {
  const fx = dshFixture();
  const sessionId = "session-11112222-3333-4444-5555-666677778888";
  const app = fakeDshApp({ sessionId, frames: [runningFrame(sessionId), doneFrame(sessionId, "收到")] });
  const { runner, calls } = runnerWithDsh({ spec: fx.spec, handler: app.handler });
  try {
    assert.equal(runner.isEnabled(), true);
    assert.equal(runner.stats().channel, "dsh");
    const outcome = await runner.run({ taskId: "dsh2-a", instruction: "盘点库存" });
    assert.equal(outcome.ok, true, `${outcome.code} ${outcome.message ?? ""}`);
    assert.equal(outcome.text, "收到", "最终 assistant 正文原样回给调用方");
    assert.equal(outcome.sessionId, sessionId);

    assert.equal(calls.length, 5, "token 交换 + create + prompt + 两次 list（一次 running、一次 done）");
    assert.equal(calls[0].method, "GET", "先做 token 交换");
    assert.equal(calls[0].url, `${DSH_BASE}/?token=fake-dsh-token`, "token 从文件读出、trim 后进查询串（runner-dsh 同形状）");
    assert.equal(calls[0].redirect, "manual", "token 交换禁跟随重定向");

    assert.equal(calls[1].url, `${DSH_BASE}/api/session/create`);
    assert.equal(calls[1].method, "POST");
    assert.equal(calls[1].headers.Cookie, DSH_COOKIE, "鉴权带交换来的 cookie");
    assert.equal(calls[1].headers["Content-Type"], "application/json");
    assert.equal(calls[1].body.type, "client-request");
    assert.ok(typeof calls[1].body.rpcId === "string" && calls[1].body.rpcId.startsWith("lan-peer-mcp-"), "rpcId 是本仓库前缀的请求 id");
    assert.equal(calls[1].body.method, "session/create");
    assert.deepEqual(calls[1].body.payload.args, { request: { cwd: "D:/DS-Harness" } }, "workspace 进 session/create 的 cwd");

    assert.equal(calls[2].url, `${DSH_BASE}/api/session/prompt`);
    assert.equal(calls[2].body.method, "session/prompt");
    assert.equal(calls[2].headers.Cookie, DSH_COOKIE);
    const request = calls[2].body.payload.args.request;
    assert.equal(request.sessionId, sessionId);
    assert.equal(request.mode, "queue");
    assert.ok(Array.isArray(request.content) && request.content.length === 2, "指令正文 + 答复契约两个文本块");
    assert.ok(request.content[0].text.startsWith("盘点库存"), "指令原文一个字不改，在第一个文本块开头");
    assert.ok(request.content[0].text.includes("wg_tasks"), "契约告知：领取任务用 wg_tasks");
    assert.ok(request.content[0].text.includes("wg_report"), "契约告知：完成用 wg_report 复命");
    assert.ok(request.content[1].text.includes("答复契约"), "第二个文本块是 runner 的答复契约（结论写在最后一条消息）");

    assert.equal(calls[3].url, `${DSH_BASE}/api/session/list`, "轮询 session/list");
    assert.equal(calls[4].url, `${DSH_BASE}/api/session/list`);
    assert.ok(runner.has("dsh2-a"), "runner 接受任务（会话开跑）即记 attempted");
    assert.equal(runner.stats().hasSession, true);
    assert.equal(runner.stats().lastCode, "ok");
  } finally {
    runner.close();
    fx.cleanup();
  }
});

// --- ③ ---

test("dsh ③ 成功闭环（runtime 级）：注入 → 会话运行→完成 → 最终正文「收到」→ wg_report 复命，leader 侧变 reported", async () => {
  const fx = dshFixture({ baseUrl: "http://127.0.0.1:0" }); // baseUrl 会被换成本次假应用的真实端口
  const fake = startFakeDshApp();
  await listen(fake.server);
  const baseUrl = `http://127.0.0.1:${fake.server.address().port}`;
  fx.spec.dshApp.baseUrl = baseUrl;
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
    assert.equal(outcome.text, "收到", "最终 assistant 正文就是复命正文");
    assert.equal(outcome.sessionId, fake.sessionId);
    assert.equal(outcome.report?.ok, true, "wg_report 复命成功");
    assert.equal(outcome.report?.task?.report?.text, "收到", "reportTask 收到「收到」");

    const leaderView = await tool(a, "wg_status");
    assert.equal(leaderView.tasks.byStatus.reported, 1, "leader 侧变 reported");
    assert.equal(leaderView.wake.enabled, false, "leader 没配唤醒，视图照常只报布尔");
    assert.equal(b.wg.waking.stats().hasSession, true, "会话 id 留着续聊");

    // 注入形状照旧成立：先 token 交换，再 create/prompt/list；prompt 正文带契约段。
    assert.equal(fake.calls[0].method, "GET");
    assert.ok(fake.calls[0].url.startsWith("/?token=fake-dsh-token"));
    assert.equal(fake.calls[1].url, "/api/session/create");
    const promptCall = fake.calls.find((entry) => entry.url === "/api/session/prompt");
    const blocks = promptCall.body.payload.args.request.content;
    assert.ok(blocks[0].text.startsWith("盘点库存"));
    assert.ok(blocks[0].text.includes("wg_tasks") && blocks[0].text.includes("wg_report"));
  } finally {
    await a.close();
    await b.close();
    await closeServer(fake.server);
    fx.cleanup();
  }
});

// --- ④ ---

test("dsh ④ 续聊：第二条任务复用同一会话（不再 session/create，prompt 带同一 sessionId；baseUrl 尾部 / 由 runner 剥掉）", async () => {
  const fx = dshFixture({ baseUrl: `${DSH_BASE}/` }); // 故意带尾部斜杠：runner 必须自己剥
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0001";
  const app = fakeDshApp({ sessionId, frames: [runningFrame(sessionId), doneFrame(sessionId, "第一条回答")] });
  const { runner, calls } = runnerWithDsh({ spec: fx.spec, handler: app.handler });
  try {
    const first = await runner.run({ taskId: "dsh4-a", instruction: "第一条" });
    assert.equal(first.ok, true);
    assert.equal(first.sessionId, sessionId);

    app.script.frames = [doneFrame(sessionId, "第二条回答")];
    const second = await runner.run({ taskId: "dsh4-b", instruction: "第二条" });
    assert.equal(second.ok, true, `${second.code} ${second.message ?? ""}`);
    assert.equal(second.text, "第二条回答");
    assert.equal(second.sessionId, sessionId, "同一会话续聊");

    const creates = calls.filter((entry) => entry.url === `${DSH_BASE}/api/session/create`);
    assert.equal(creates.length, 1, "只有第一条任务建过会话");
    const prompts = calls.filter((entry) => entry.url === `${DSH_BASE}/api/session/prompt`);
    assert.equal(prompts.length, 2);
    assert.deepEqual(
      prompts.map((entry) => entry.body.payload.args.request.sessionId),
      [sessionId, sessionId],
      "两条任务的 prompt 都打在同一 sessionId 上",
    );
  } finally {
    runner.close();
    fx.cleanup();
  }
});

// --- ⑤ ---

test("dsh ⑤ 连接失败：fetch reject → dsh-app-unavailable（retryable:true，不记 attempted，丢弃旧会话 id），应用开了就能跑；token 缺失同口径", async () => {
  // —— fetch reject（DSH 应用没开）：可重试、不记 attempted ——
  const fx = dshFixture();
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0002";
  const app = fakeDshApp({ sessionId, frames: [runningFrame(sessionId), doneFrame(sessionId, "应用开起来之后的回答")] });
  let appDown = true;
  const { runner, calls } = runnerWithDsh({
    spec: fx.spec,
    handler: (entry, n) => {
      if (appDown) throw new TypeError("fetch failed");
      return app.handler(entry, n);
    },
  });
  try {
    const failed = await runner.run({ taskId: "dsh5-a", instruction: "你好" });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "dsh-app-unavailable");
    assert.equal(failed.retryable, true, "应用开了就能跑：可重试");
    assert.equal(failed.final, false, "还在重试额度内，不算终局");
    assert.equal(runner.has("dsh5-a"), false, "指令没被受理：不记 attempted");
    assert.equal(runner.stats().hasSession, false);

    appDown = false;
    const ok = await runner.run({ taskId: "dsh5-a", instruction: "你好" });
    assert.equal(ok.ok, true, "应用开了 → 同一条任务能跑");
    assert.equal(ok.text, "应用开起来之后的回答");
    assert.equal(runner.stats().hasSession, true);
    assert.equal(
      calls.filter((entry) => entry.url === `${DSH_BASE}/api/session/create`).length,
      1,
      "第一次失败没留下任何半截会话：成功的只有中间这一条 create",
    );

    // 成功之后再断连：手里的会话 id 随连接类失败一起丢弃（ask 的续用失败会先回退 create，一样 throw）。
    appDown = true;
    const again = await runner.run({ taskId: "dsh5-x", instruction: "你好" });
    assert.equal(again.ok, false);
    assert.equal(again.code, "dsh-app-unavailable");
    assert.equal(runner.stats().hasSession, false, "连接类失败丢弃旧会话 id");
    assert.equal(runner.has("dsh5-x"), false, "仍未受理：不记 attempted");
  } finally {
    runner.close();
    fx.cleanup();
  }

  // —— token 缺失（干净 runner，第一拍 mintCookie 就读不到 token 文件）：同口径 retryable ——
  const fx2 = dshFixture();
  fs.rmSync(fx2.tokenFile);
  const app2 = fakeDshApp({});
  const second = runnerWithDsh({ spec: fx2.spec, handler: app2.handler });
  try {
    const noToken = await second.runner.run({ taskId: "dsh5-c", instruction: "你好" });
    assert.equal(noToken.ok, false);
    assert.equal(noToken.code, "dsh-app-unavailable", "token 缺失按连接类失败收口");
    assert.equal(noToken.retryable, true, "token 回来（应用重新 start）就能跑");
    assert.ok(noToken.message.includes("no DSH session token"), "错误形状与 runner-dsh 逐字一致");
    assert.equal(second.runner.stats().hasSession, false);
    assert.equal(second.runner.has("dsh5-c"), false, "未受理：不记 attempted");
    assert.equal(second.calls.length, 0, "读不到 token 连 token 交换都不发");
  } finally {
    second.runner.close();
    fx2.cleanup();
  }
});

// --- ⑥ ---

test("dsh ⑥ 超时：runner 一直 running → wake-timeout，保留 dshSessionId（下一条任务续聊同一会话）", async () => {
  const fx = dshFixture();
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0004";
  const spec = { ...fx.spec, timeoutMs: 40 };
  const app = fakeDshApp({ sessionId, frames: [runningFrame(sessionId)] }); // 永远 running
  const { runner, calls } = runnerWithDsh({ spec, handler: app.handler });
  try {
    const outcome = await runner.run({ taskId: "dsh6-a", instruction: "干很久" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "wake-timeout");
    assert.equal(runner.stats().hasSession, true, "会话不归本进程管：超时只放弃等待，id 保留");

    // 注入的会话稍后完成：第二条任务续聊同一会话，拿到迟到但真实的结果。
    app.script.frames = [doneFrame(sessionId, "迟到的回答")];
    const second = await runner.run({ taskId: "dsh6-b", instruction: "再问一句" });
    assert.equal(second.ok, true, `${second.code} ${second.message ?? ""}`);
    assert.equal(second.text, "迟到的回答");
    assert.equal(second.sessionId, sessionId);
    assert.equal(calls.filter((entry) => entry.url.includes("/api/session/create")).length, 1, "超时没丢会话：第二条不再 create");
  } finally {
    runner.close();
    fx.cleanup();
  }
});

/** 有界等待：等异步 ask/poll 推进到某个状态（全是本进程内的 Promise 推进，最多 1 秒）。 */
async function waitFor(predicate, { tries = 200 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

// --- ⑦ ---

test("dsh ⑦ hasSession：注入成功后 true，close() 后 false（runner 单例一并丢弃，下一条任务重新建会话）", async () => {
  const fx = dshFixture();
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0005";
  const app = fakeDshApp({ sessionId, frames: [runningFrame(sessionId), doneFrame(sessionId, "回答")] });
  const { runner, calls } = runnerWithDsh({ spec: fx.spec, handler: app.handler });
  try {
    assert.equal(runner.stats().hasSession, false, "一开始没有会话");
    assert.equal((await runner.run({ taskId: "dsh7-a", instruction: "你好" })).ok, true);
    assert.equal(runner.stats().hasSession, true);
  } finally {
    runner.close();
    fx.cleanup();
    assert.equal(runner.stats().hasSession, false, "close() 之后没有会话");
  }

  const fx2 = dshFixture();
  const app2 = fakeDshApp({ sessionId, frames: [runningFrame(sessionId), doneFrame(sessionId, "重建后的回答")] });
  const again = runnerWithDsh({ spec: fx2.spec, handler: app2.handler });
  try {
    assert.equal(again.runner.stats().hasSession, false);
    const outcome = await again.runner.run({ taskId: "dsh7-b", instruction: "你好" });
    assert.equal(outcome.ok, true, `${outcome.code} ${outcome.message ?? ""}`);
    assert.equal(outcome.text, "重建后的回答");
    assert.equal(again.calls.filter((entry) => entry.url.includes("/api/session/create")).length, 1, "close 丢了单例：重新懒创建并走 create");
    assert.equal(again.runner.stats().hasSession, true);
  } finally {
    again.runner.close();
    fx2.cleanup();
  }
});

// --- ⑧ ---

test("dsh ⑧ 受理后的失败与打断：poll 报 session-not-found → dsh-error（终局、保留会话 id）；cancel → wake-cancelled 且 id 保留（无进程可杀）", async () => {
  // —— 受理后的失败：会话中途被删 → dsh-error retryable:false，id 保留 ——
  const fx = dshFixture();
  const sessionId = "session-aaaabbba-cccc-dddd-eeee-ffffffff0006";
  const app = fakeDshApp({ sessionId, frames: [runningFrame(sessionId), { items: [] }] });
  const { runner } = runnerWithDsh({ spec: fx.spec, handler: app.handler });
  try {
    const outcome = await runner.run({ taskId: "dsh8-a", instruction: "干活" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "dsh-error", "错误形状按受理后失败映射 dsh-error");
    assert.equal(outcome.message, "session-not-found");
    assert.equal(outcome.retryable, false, "任务已受理（token 可能已烧）：终局，不重试");
    assert.equal(outcome.final, true);
    assert.equal(runner.has("dsh8-a"), true);
    assert.equal(runner.stats().hasSession, true, "受理后的失败保留会话 id（注入的会话可能稍后仍完成并复命）");
  } finally {
    runner.close();
    fx.cleanup();
  }

  // —— cancel：一直 running 的会话在跑时被打断 → wake-cancelled，dshSessionId 保留 ——
  const fx2 = dshFixture();
  const sessionId2 = "session-aaaabbba-cccc-dddd-eeee-ffffffff0007";
  const app2 = fakeDshApp({ sessionId: sessionId2, frames: [runningFrame(sessionId2)] });
  const pending = runnerWithDsh({ spec: { ...fx2.spec, timeoutMs: 60000 }, handler: app2.handler });
  try {
    const running = pending.runner.run({ taskId: "dsh8-b", instruction: "干很久" });
    assert.equal(
      await waitFor(() => pending.runner.stats().hasSession === true),
      true,
      "等 ask 受领（会话 id 落进 runner）",
    );
    assert.equal(pending.runner.cancel("dsh8-b"), true);
    const cancelled = await running;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.code, "wake-cancelled");
    assert.equal(pending.runner.stats().hasSession, true, "打断只放弃等待：注入的会话稍后仍可能完成并复命");
  } finally {
    pending.runner.close();
    fx2.cleanup();
  }
});
