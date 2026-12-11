// M12 v2 伴生子包 dsh-bridge/lib/index.mjs 的验收用例：DSH 应用进程内的 cordis 插件，
// 在宿主 webServer 上挂 token 门控的 POST /api/lan-peer-mcp/inject → sessionController.create/prompt，
// 并把发现文件 bridge.json {url, token} 写进 config.stateDir 供唤醒器现读。
//
// 用例全部用 fake ctx（{get(name){...}, sessionController, webServer}）直接调 apply；b⑧ 用
// 真监听 127.0.0.1 随机端口的 node:http 服务器扮演宿主 webServer，走真实 req/res 形状 ——
// 绝不真跑任何外部进程、绝不碰真实 DSH 应用。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  apply,
  bridgeUrlOf,
  BRIDGE_INJECT_PATH,
  BRIDGE_STATE_FILE_NAME,
  createInjectHandler,
  DEFAULT_BRIDGE_STATE_DIR,
  resolveBridgeStateDir,
} from "../dsh-bridge/lib/index.mjs";

const TOKEN = "bridge-token-abcdef0123456789";
const SESSION_ID = "session-11112222-3333-4444-5555-666677778888";

/** 临时 stateDir + 标准插件 config。 */
function bridgeFixture({ token = TOKEN, stateDir = null } = {}) {
  const dir = stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-bridge-"));
  return {
    dir,
    stateFile: path.join(dir, BRIDGE_STATE_FILE_NAME),
    config: { token, stateDir: dir },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** fake sessionController：create/prompt 都记进 calls，形状断言用。 */
function fakeController({ createdSessionId = SESSION_ID, createImpl = null, promptImpl = null } = {}) {
  const calls = { create: [], prompt: [] };
  return {
    calls,
    create:
      createImpl ??
      (async (args) => {
        calls.create.push(args);
        return { sessionId: createdSessionId };
      }),
    prompt:
      promptImpl ??
      (async (request, signal) => {
        calls.prompt.push({ request, signal });
      }),
  };
}

/** fake webServer：register 收集路由（key = `<kind> <path>`），返回真 disposer。 */
function fakeWebServer({ getOrigin = null, port = undefined, protocol = undefined } = {}) {
  const routes = new Map();
  const server = {
    routes,
    register: (route) => {
      routes.set(`${route.kind} ${route.path}`, route.handler);
      return () => routes.delete(`${route.kind} ${route.path}`);
    },
  };
  if (getOrigin !== null) server.getOrigin = getOrigin;
  if (port !== undefined) server.port = port;
  if (protocol !== undefined) server.protocol = protocol;
  return server;
}

/**
 * fake ctx：默认走 ctx.get(name) 严格路径（老仓库 pickService 的第一优先）。
 * withGetter:false 时不给 get，服务挂在本对象属性上 —— 钉住「ctx[name] 兜底」那条取法。
 */
function fakeCtx({ sessionController, webServer, withGetter = true } = {}) {
  const services = { sessionController, webServer };
  if (!withGetter) {
    const ctx = { effect: null };
    for (const [name, value] of Object.entries(services)) {
      if (value !== undefined) ctx[name] = value;
    }
    return ctx;
  }
  return {
    get: (name, nonStrict = undefined) => {
      // 严格读：缺席返回 undefined（与 cordis 未注册服务的形状一致）；非严格读同值 —— fake 里
      // 两种读法没有区别，两种路径各有专门用例覆盖。
      const value = services[name];
      return value === undefined ? undefined : value;
    },
  };
}

/** fake req：Readable 承载 body，headers/method 直接挂属性（handler 只用这三样）。 */
function fakeReq({ method = "POST", headers = {}, body = null } = {}) {
  const req = new Readable({ read() {} });
  req.method = method;
  req.headers = headers;
  if (body !== null) req.push(typeof body === "string" ? body : JSON.stringify(body));
  req.push(null);
  return req;
}

/**
 * fake res：capture writeHead/end。handler 的返回 promise 宿主是不会等的（真实 webServer 同样
 * 不等），所以用 end 触发的 done promise 等响应真正写完 —— 每条路径（403/400/200/500）恰好 end 一次。
 */
function fakeRes() {
  let resolveDone = () => {};
  const res = {
    statusCode: null,
    headers: null,
    text: "",
    done: new Promise((resolve) => {
      resolveDone = resolve;
    }),
    writeHead(code, headers) {
      this.statusCode = code;
      this.headers = headers ?? null;
      return this;
    },
    end(text) {
      this.text = String(text ?? "");
      resolveDone();
    },
  };
  return res;
}

/** 挂好的 inject 路由 handler；没挂上返回 null。 */
function mountedHandler(webServer) {
  return webServer.routes.get(`exact ${BRIDGE_INJECT_PATH}`) ?? null;
}

async function callHandler(handler, req) {
  const res = fakeRes();
  handler(req, res);
  await res.done;
  return res;
}

const loopbackHeaders = (extra = {}) => ({ host: "127.0.0.1:3080", "x-bridge-token": TOKEN, ...extra });

// --- b① 配置门与诚实降级 ---

test("dsh-bridge b① token 缺失 → 不挂路由也不写发现文件；sessionController/webServer 缺席 → 插件照常起（不挂路由，bridge.json 的 url 是空串）", async () => {
  // —— token 没配：桥等于没装，诚实降级 ——
  const fxNoToken = bridgeFixture({ token: "   " });
  const webServer = fakeWebServer();
  try {
    await apply(fakeCtx({ webServer }), { stateDir: fxNoToken.dir });
    assert.equal(mountedHandler(webServer), null, "没有 token 就没有路由");
    assert.equal(fs.existsSync(fxNoToken.stateFile), false, "没有 token 就不写发现文件（写了就是谎话）");
  } finally {
    fxNoToken.cleanup();
  }

  // —— sessionController 缺席：路由不挂，但发现文件照写、url 留空串 ——
  const fxNoController = bridgeFixture();
  const webServer2 = fakeWebServer({ getOrigin: () => "http://127.0.0.1:3080" });
  try {
    await apply(fakeCtx({ webServer: webServer2 }), fxNoController.config);
    assert.equal(mountedHandler(webServer2), null, "sessionController 缺席 → 不挂路由");
    assert.deepEqual(JSON.parse(fs.readFileSync(fxNoController.stateFile, "utf8")), {
      url: "",
      token: TOKEN,
    }, "发现文件照写，url 空串（路由没挂，写了可用 url 就是谎话）");
  } finally {
    fxNoController.cleanup();
  }

  // —— webServer 缺席：同口径 ——
  const fxNoServer = bridgeFixture();
  try {
    await apply(fakeCtx({ sessionController: fakeController() }), fxNoServer.config);
    assert.deepEqual(JSON.parse(fs.readFileSync(fxNoServer.stateFile, "utf8")), { url: "", token: TOKEN });
  } finally {
    fxNoServer.cleanup();
  }

  // —— 服务都在：路由挂上、url 就绪 ——
  const fxFull = bridgeFixture();
  const webServer3 = fakeWebServer({ getOrigin: () => "http://127.0.0.1:3080" });
  try {
    await apply(fakeCtx({ sessionController: fakeController(), webServer: webServer3 }), fxFull.config);
    assert.notEqual(mountedHandler(webServer3), null, "两服务都在 → 挂 exact 路由");
    assert.deepEqual(JSON.parse(fs.readFileSync(fxFull.stateFile, "utf8")), {
      url: "http://127.0.0.1:3080" + BRIDGE_INJECT_PATH,
      token: TOKEN,
    });
  } finally {
    fxFull.cleanup();
  }
});

// --- b② 服务容错取法 ---

test("dsh-bridge b② 服务取法照老仓库：ctx.get(name) 严格路径生效；没有 get 时 ctx[name] 兜底同样生效", async () => {
  const fxGetter = bridgeFixture();
  const webServer1 = fakeWebServer({ getOrigin: () => "http://127.0.0.1:3080" });
  try {
    await apply(fakeCtx({ sessionController: fakeController(), webServer: webServer1 }), fxGetter.config);
    assert.notEqual(mountedHandler(webServer1), null, "ctx.get 路径：路由挂上");
  } finally {
    fxGetter.cleanup();
  }

  const fxProps = bridgeFixture();
  const webServer2 = fakeWebServer({ getOrigin: () => "http://127.0.0.1:3080" });
  try {
    // 没有 get：pickService 退到 ctx[name]（老仓库 resolveRunnerServices 的容错取法）。
    await apply(fakeCtx({ sessionController: fakeController(), webServer: webServer2, withGetter: false }), fxProps.config);
    assert.notEqual(mountedHandler(webServer2), null, "ctx[name] 兜底路径：路由同样挂上");
  } finally {
    fxProps.cleanup();
  }
});

// --- b③ 双道门 ---

test("dsh-bridge b③ 双道门：错 token / 非回环 Host / Host 缺失 / GET 方法 → 一律 403 纯文本，sessionController 不被碰", async () => {
  const fx = bridgeFixture();
  const controller = fakeController();
  const webServer = fakeWebServer({ getOrigin: () => "http://127.0.0.1:3080" });
  try {
    await apply(fakeCtx({ sessionController: controller, webServer }), fx.config);
    const handler = mountedHandler(webServer);
    assert.notEqual(handler, null);

    const forbidden = [
      ["错 token", loopbackHeaders({ "x-bridge-token": "wrong-token" })],
      ["非回环 Host", { host: "192.168.5.114:3080", "x-bridge-token": TOKEN }],
      ["Host 缺失", { "x-bridge-token": TOKEN }],
      ["GET 方法", loopbackHeaders()],
    ];
    for (const [label, headers] of forbidden) {
      const res = await callHandler(handler, fakeReq({ method: label === "GET 方法" ? "GET" : "POST", headers, body: { prompt: "你好" } }));
      assert.equal(res.statusCode, 403, `${label} → 403`);
      assert.match(res.headers["Content-Type"], /text\/plain/, `${label} → 纯文本`);
      assert.equal(res.text, "forbidden", `${label} → 403 纯文本`);
    }
    assert.equal(controller.calls.create.length, 0, "门没过：controller 一次都没被碰");
    assert.equal(controller.calls.prompt.length, 0, "门没过：controller 一次都没被碰");
  } finally {
    fx.cleanup();
  }
});

// --- b④ 注入形状（新建） ---

test("dsh-bridge b④ 新建注入：create({cwd}) → {sessionId} → prompt({requestId, sessionId, mode:'queue', clientTimeZone, content:[{type:'text',text}]}, signal)，prompt 原样透传，回 200 {ok:true, sessionId}", async () => {
  const fx = bridgeFixture();
  const controller = fakeController();
  const webServer = fakeWebServer({ getOrigin: () => "http://127.0.0.1:3080" });
  try {
    await apply(fakeCtx({ sessionController: controller, webServer }), fx.config);
    const res = await callHandler(mountedHandler(webServer), fakeReq({ headers: loopbackHeaders(), body: { prompt: "盘点库存" } }));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.text), { ok: true, sessionId: SESSION_ID });

    assert.equal(controller.calls.create.length, 1);
    assert.deepEqual(controller.calls.create[0], { cwd: undefined }, "create 形状照抄 runner-ctx：{cwd}，workspace 缺席即 undefined（服务端用默认工作区）");
    assert.equal(controller.calls.prompt.length, 1, "create 之后立即 prompt");
    const { request, signal } = controller.calls.prompt[0];
    assert.equal(request.sessionId, SESSION_ID, "prompt 打在 create 返回的 sessionId 上");
    assert.equal(request.mode, "queue");
    assert.equal(request.clientTimeZone, "Asia/Shanghai");
    assert.ok(typeof request.requestId === "string" && request.requestId.startsWith("lan-peer-mcp-bridge-"), "requestId 是本桥前缀的请求 id");
    assert.ok(Array.isArray(request.content) && request.content.length === 1, "prompt 原样透传：只有一个文本块，不追加契约（内容契约由调用方负责）");
    assert.deepEqual(request.content[0], { type: "text", text: "盘点库存" });
    assert.ok(signal instanceof AbortSignal, "直接进程内调用也带 AbortSignal（RPC 层形状）");
  } finally {
    fx.cleanup();
  }
});

// --- b⑤ 注入形状（续聊）与 400 ---

test("dsh-bridge b⑤ 续聊注入：body 带 sessionId → 不 create、prompt 用点名的 sessionId；prompt 缺失/空、sessionId 非字符串 → 400 {ok:false, error:'bad-request'}", async () => {
  const fx = bridgeFixture();
  const controller = fakeController();
  const webServer = fakeWebServer({ getOrigin: () => "http://127.0.0.1:3080" });
  try {
    await apply(fakeCtx({ sessionController: controller, webServer }), fx.config);
    const handler = mountedHandler(webServer);

    const res = await callHandler(
      handler,
      fakeReq({ headers: loopbackHeaders(), body: { prompt: "再问一句", sessionId: SESSION_ID } }),
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.text), { ok: true, sessionId: SESSION_ID }, "续聊回点名的 sessionId");
    assert.equal(controller.calls.create.length, 0, "续聊不再 create");
    assert.equal(controller.calls.prompt[0].request.sessionId, SESSION_ID);

    const badRequests = [
      ["prompt 缺失", { sessionId: SESSION_ID }],
      ["prompt 空", { prompt: "", sessionId: SESSION_ID }],
      ["prompt 非字符串", { prompt: 42 }],
      ["sessionId 非字符串", { prompt: "你好", sessionId: 7 }],
    ];
    for (const [label, body] of badRequests) {
      const resBad = await callHandler(handler, fakeReq({ headers: loopbackHeaders(), body }));
      assert.equal(resBad.statusCode, 400, `${label} → 400`);
      assert.deepEqual(JSON.parse(resBad.text), { ok: false, error: "bad-request" }, `${label} → 稳定 code`);
    }
    assert.equal(controller.calls.prompt.length, 1, "坏请求一个都没进 controller");

    // body 不是 JSON：同样 400。
    const resBadJson = await callHandler(handler, fakeReq({ headers: loopbackHeaders(), body: null, method: "POST" }));
    const reqNoBody = new Readable({ read() {} });
    reqNoBody.method = "POST";
    reqNoBody.headers = loopbackHeaders();
    reqNoBody.push("not-json{");
    reqNoBody.push(null);
    const resNotJson = await callHandler(handler, reqNoBody);
    assert.equal(resBadJson.statusCode, 400);
    assert.equal(resNotJson.statusCode, 400, "坏 JSON body → 400");
  } finally {
    fx.cleanup();
  }
});

// --- b⑥ controller 失败 → 500 稳定 code，路径不过线 ---

test("dsh-bridge b⑥ controller 抛错 / create 不回 sessionId → 500 {ok:false, error:'inject-failed'}，响应体不含 message 与路径", async () => {
  const fx = bridgeFixture();
  const boom = fakeController({ createImpl: async () => { throw new Error("workspace D:/secret missing"); } });
  const webServer = fakeWebServer({ getOrigin: () => "http://127.0.0.1:3080" });
  try {
    await apply(fakeCtx({ sessionController: boom, webServer }), fx.config);
    const res = await callHandler(mountedHandler(webServer), fakeReq({ headers: loopbackHeaders(), body: { prompt: "你好" } }));
    assert.equal(res.statusCode, 500);
    assert.deepEqual(JSON.parse(res.text), { ok: false, error: "inject-failed" }, "只回稳定 code");
    assert.ok(!res.text.includes("D:"), "路径绝不过线");

    // create 回了个空 sessionId：同样 500。
    const noId = fakeController({ createdSessionId: "" });
    const webServer2 = fakeWebServer({ getOrigin: () => "http://127.0.0.1:3080" });
    await apply(fakeCtx({ sessionController: noId, webServer: webServer2 }), fx.config);
    const res2 = await callHandler(mountedHandler(webServer2), fakeReq({ headers: loopbackHeaders(), body: { prompt: "你好" } }));
    assert.equal(res2.statusCode, 500);
    assert.deepEqual(JSON.parse(res2.text), { ok: false, error: "inject-failed" });
  } finally {
    fx.cleanup();
  }
});

// --- b⑦ url 发现与刷新 ---

test("dsh-bridge b⑦ url 发现：getOrigin() 优先；getOrigin 抛错退 port getter；两者皆无留空串；受理请求用真实 Host 把空 url 补上", async () => {
  // —— getOrigin 可读 ——
  assert.equal(bridgeUrlOf({ getOrigin: () => "https://127.0.0.1:3443" }), "https://127.0.0.1:3443" + BRIDGE_INJECT_PATH);
  // —— getOrigin 抛错（绑定前），port getter 可读 ——
  assert.equal(
    bridgeUrlOf({ getOrigin: () => { throw new Error("origin read before the listener bound a port"); }, port: 3080 }),
    "http://127.0.0.1:3080" + BRIDGE_INJECT_PATH,
  );
  // —— 两者皆无（未绑定）：空串 ——
  assert.equal(bridgeUrlOf({}), "");
  assert.equal(bridgeUrlOf(null), "");

  // —— apply 时未绑定（url 空串），第一条受理请求用真实 Host 补上 ——
  const fx = bridgeFixture();
  const controller = fakeController();
  const webServer = fakeWebServer(); // 没有 getOrigin 也没有 port：apply 时读不到端口
  try {
    await apply(fakeCtx({ sessionController: controller, webServer }), fx.config);
    assert.equal(JSON.parse(fs.readFileSync(fx.stateFile, "utf8")).url, "", "apply 时读不到端口：url 留空串");
    await callHandler(mountedHandler(webServer), fakeReq({ headers: loopbackHeaders(), body: { prompt: "你好" } }));
    assert.deepEqual(JSON.parse(fs.readFileSync(fx.stateFile, "utf8")), {
      url: "http://127.0.0.1:3080" + BRIDGE_INJECT_PATH,
      token: TOKEN,
    }, "受理请求用真实 Host 把 url 补上（token 原样保留）");
  } finally {
    fx.cleanup();
  }
});

// --- b⑧ 卸载（ctx.effect）与真实 HTTP 端到端 ---

test("dsh-bridge b⑧ ctx.effect 卸载路由；真 HTTP 端到端：node:http 宿主 + apply → 真 POST /inject 走完整门禁与注入", async () => {
  // —— ctx.effect 卸载 ——
  const fx = bridgeFixture();
  let disposerEffect = null;
  const webServer = fakeWebServer({ getOrigin: () => "http://127.0.0.1:3080" });
  const ctxWithEffect = fakeCtx({ sessionController: fakeController(), webServer });
  ctxWithEffect.effect = (fn) => {
    disposerEffect = fn();
  };
  try {
    await apply(ctxWithEffect, fx.config);
    assert.notEqual(mountedHandler(webServer), null);
    assert.equal(typeof disposerEffect, "function", "cordis 卸载钩子已登记");
    disposerEffect();
    assert.equal(mountedHandler(webServer), null, "卸载后路由摘除");
  } finally {
    fx.cleanup();
  }

  // —— 真 HTTP 端到端（本机回环随机端口）——
  const fxReal = bridgeFixture();
  const controller = fakeController();
  const routesServer = fakeWebServer(); // getOrigin 在 listen 之后再补
  const listenServer = http.createServer((req, res) => {
    // 宿主 webServer 的最小形状：exact 路由分发（真实 req/res 形状 —— headers 小写化、Host 头）。
    const handler = mountedHandler(routesServer);
    if (typeof handler === "function" && req.url === BRIDGE_INJECT_PATH) {
      void handler(req, res);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  await new Promise((resolve, reject) => {
    listenServer.once("error", reject);
    listenServer.listen(0, "127.0.0.1", () => {
      listenServer.removeListener("error", reject);
      resolve();
    });
  });
  const origin = `http://127.0.0.1:${listenServer.address().port}`;
  routesServer.getOrigin = () => origin;
  try {
    await apply(fakeCtx({ sessionController: controller, webServer: routesServer }), fxReal.config);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(fxReal.stateFile, "utf8")),
      { url: origin + BRIDGE_INJECT_PATH, token: TOKEN },
      "发现文件的 url 指向本次真监听的端口",
    );

    const ok = await fetch(origin + BRIDGE_INJECT_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bridge-token": TOKEN },
      body: JSON.stringify({ prompt: "端到端盘点" }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, sessionId: SESSION_ID });
    assert.equal(controller.calls.prompt.length, 1);
    assert.equal(controller.calls.prompt[0].request.content[0].text, "端到端盘点");

    const denied = await fetch(origin + BRIDGE_INJECT_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bridge-token": "nope" },
      body: JSON.stringify({ prompt: "你好" }),
    });
    assert.equal(denied.status, 403);
    assert.equal(await denied.text(), "forbidden");
    assert.equal(controller.calls.prompt.length, 1, "错 token 真实链路同样被门挡住");
  } finally {
    await new Promise((resolve) => {
      listenServer.closeIdleConnections?.();
      listenServer.closeAllConnections?.();
      listenServer.close(() => resolve());
    });
    fxReal.cleanup();
  }
});

// --- b⑨ resolveBridgeStateDir（~ 展开与默认落点） ---

test("dsh-bridge b⑨ resolveBridgeStateDir：空/缺席退 ~/.dsh/lan-peer-mcp-bridge；~ 展开 home；普通路径 resolve 成绝对", () => {
  assert.equal(resolveBridgeStateDir(""), DEFAULT_BRIDGE_STATE_DIR);
  assert.equal(resolveBridgeStateDir(undefined), DEFAULT_BRIDGE_STATE_DIR);
  assert.equal(resolveBridgeStateDir("~"), os.homedir());
  const home = os.homedir();
  assert.equal(resolveBridgeStateDir("~/dsh-bridge"), path.resolve(home, "dsh-bridge"));
  assert.equal(resolveBridgeStateDir("relative/dir"), path.resolve("relative/dir"));
  assert.equal(resolveBridgeStateDir("C:/x/y"), path.resolve("C:/x/y"));
  assert.ok(DEFAULT_BRIDGE_STATE_DIR.endsWith(path.join(".dsh", "lan-peer-mcp-bridge")), "默认落点在 ~/.dsh/lan-peer-mcp-bridge");
});
