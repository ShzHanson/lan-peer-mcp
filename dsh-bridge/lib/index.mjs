// lan-peer-mcp-dsh-bridge · DSH 应用进程内的伴生 cordis 插件（M12 v2 原生继承，PLAN §6.1 定稿）。
//
// 插件形状照抄老仓库 dsh-lan-peers/lib/index.js（那个仓库只读不改，本文件是独立子包、
// 不 import 母包任何代码 —— junction 进 DSH profile 后必须能单独加载）：
//   · `inject: ['sessionController', 'webServer', 'permissionPresets', 'sessions']`，服务缺席时
//     插件照常起（诚实降级，不挂路由），取法与老仓库 resolveRunnerServices 一致：
//     ctx.get(name) 严格读 → ctx.get(name, false) → ctx[name]；
//   · 在宿主 webServer 上挂一条 exact 路由 `POST /api/lan-peer-mcp/inject`，两道门
//     （回环 Host + x-bridge-token）都过才执行，否则 403 纯文本；
//   · 调 sessionController.create/prompt 注入会话 —— 两个调用的参数形状照抄老仓库
//     lib/runner-ctx.mjs（create({cwd}) → {sessionId}；prompt({requestId, sessionId, mode:'queue',
//     clientTimeZone, content:[{type:'text',text}]}, signal)）。prompt 的正文原样透传，
//     不追加任何契约块（内容契约由调用方负责 —— 唤醒器已把契约拼进指令）。
//   · 会话级权限（M12 v2 工作区与权限）：权限不是 create 的字段 —— 老仓库 runner-ctx.mjs 的
//     写法是创建后按 sessionId 从 sessions 服务取**活会话对象**，再 permissionPresets.set(对象,
//     档位名)。默认档位是完全权限 danger-full-access（出厂预设表只有 workspace-write /
//     danger-full-access 两个名字）；permissionPresets / sessions 缺席、会话对象取不到、set 抛错
//     → 跳过并 log 一行（诚实降级），注入照常成功，响应的 permissionApplied 如实反映。
//   · apply 时写 `<stateDir>/bridge.json`（0600）：{ url, token } 供唤醒器发现；url 是
//     webServer 的本机地址 + 挂载路径，端口从 webServer 读（getOrigin() → port getter），
//     读不到（监听未绑定）就留空串；第一条受理请求会用真实 Host 把它补上/校正。
//
// 铁律：所有 HTTP 响应不包含文件路径；零依赖（只用 node 内置）；不写 console.log
// （日志走 ctx.logger，缺席退 process.stderr，与 lib/dsh-plugin.mjs 同口径）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";

export const name = "lan-peer-mcp-bridge";
export const inject = ["sessionController", "webServer", "permissionPresets", "sessions"];

/** 唤醒器打的确切路由；与 lib/wake-runner.mjs 的 dsh 通道共用这份事实。 */
export const BRIDGE_INJECT_PATH = "/api/lan-peer-mcp/inject";
/**
 * 注入请求不带 permission 时的默认档位：完全权限（2026-12-11 用户定稿）。出厂预设表只有
 * workspace-write / danger-full-access 两个名字；lib/wake-runner.mjs 的 DSH_DEFAULT_PERMISSION
 * 持有同一份值（两个文件互不 import，同步改动靠这条说明，老仓库 ANSWER_CONTRACT 同款）。
 */
export const DEFAULT_PERMISSION_PRESET = "danger-full-access";
/** 发现文件名：唤醒器的 wake.json 里 dshBridge.bridgeStateFile 指向它。 */
export const BRIDGE_STATE_FILE_NAME = "bridge.json";
/** config.stateDir 缺席时的默认落点（老仓库 participantStateDir 的同款兜底取法）。 */
export const DEFAULT_BRIDGE_STATE_DIR = path.join(os.homedir(), ".dsh", "lan-peer-mcp-bridge");
/** 注入请求体的上限：指令 + 契约远用不满；超过按 bad-request 拒。 */
const BODY_MAX_BYTES = 1024 * 1024;

/**
 * 服务容错取法（照老仓库 lib/index.js resolveRunnerServices 的 pick）：
 * 严格读不到就退一步非严格读，再退 ctx[name]；取不到一律 null。
 */
function pickService(ctx, serviceName) {
  try {
    if (typeof ctx?.get === "function") {
      const strict = ctx.get(serviceName);
      if (strict !== undefined && strict !== null) return strict;
      return ctx.get(serviceName, false) ?? null;
    }
  } catch {}
  try {
    return ctx?.[serviceName] ?? null;
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname) {
  return (
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    /^127(\.\d{1,3}){3}$/.test(hostname)
  );
}

function hostHeader(req) {
  const raw = req && req.headers ? req.headers.host : undefined;
  return typeof raw === "string" ? raw.trim() : "";
}

/** 任意请求头的字符串视图（数组形态取第一个；没有就是空串）。 */
function headerOf(req, name) {
  const raw = req && req.headers ? req.headers[name] : undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" ? value.trim() : "";
}

/** Host 头必须是回环 authority。缺失不再是放行理由（那正是绕过门禁的形状，照老仓库）。 */
function hostIsLoopback(req) {
  const raw = hostHeader(req);
  if (raw === "") return false;
  let hostname;
  try {
    hostname = new URL(`http://${raw}`).hostname;
  } catch {
    return false;
  }
  return isLoopbackHostname(hostname);
}

/** token 比对用恒时比较（老仓库 admin token 同款思路）；任一侧为空一律 false。 */
function tokenMatches(expected, provided) {
  if (typeof expected !== "string" || expected === "" || typeof provided !== "string" || provided === "") {
    return false;
  }
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(provided, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 0600 JSON 写盘（照母包 lib/identity.mjs writeJson0600 的原子形状；子包自带一份）。 */
function writeJson0600(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(path.dirname(file), 0o700);
  } catch {
    /* Windows 不实现 POSIX 位：尽力而为 */
  }
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      /* 同 dir：尽力而为 */
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* tmp 可能根本没建成 */
    }
    throw err;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* 同 dir：尽力而为 */
  }
}

/** config.stateDir → 绝对目录（~ 展开；空/缺席退默认落点，老仓库 expandHome 同口径）。 */
export function resolveBridgeStateDir(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") return DEFAULT_BRIDGE_STATE_DIR;
  if (text === "~") return os.homedir();
  if (text.startsWith("~/") || text.startsWith("~" + path.sep)) return path.resolve(os.homedir(), text.slice(2));
  return path.resolve(text);
}

/**
 * webServer 的本机地址 + 挂载路径。端口从 webServer 服务读（DSH webServer 暴露
 * `getOrigin()`——绑定前抛错；`port` getter——绑定前 undefined），照老仓库「读 webServer 信息」
 * 的取法；两步都读不到（监听还没绑定）就把 url 留空串。
 */
export function bridgeUrlOf(webServer, injectPath = BRIDGE_INJECT_PATH) {
  try {
    const origin = webServer?.getOrigin?.();
    if (typeof origin === "string" && origin !== "") return origin + injectPath;
  } catch {
    /* 绑定前 getOrigin 抛错：退 port getter */
  }
  const port = Number(webServer?.port);
  if (Number.isInteger(port) && port > 0 && port <= 65535) return `http://127.0.0.1:${port}${injectPath}`;
  return "";
}

function expandHomeLike(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") return os.homedir();
  if (text === "~") return os.homedir();
  if (text.startsWith("~/") || text.startsWith("~" + path.sep)) return path.resolve(os.homedir(), text.slice(2));
  return path.resolve(text);
}

/** 读请求体（有界）：超限 reject（并断开读端），正常 resolve 文本。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_MAX_BYTES) {
        reject(new Error("body-too-large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** 响应写盘的兜底：客户端半路断开（超限 destroy、超时断连）时写响应会抛 —— 吞掉即可，
 * 唤醒侧对「没有应答」按连接失败如实重试。 */
function respond(res, status, headers, body) {
  try {
    res.writeHead(status, headers);
    res.end(body);
  } catch {
    /* 响应送不出去就算了 */
  }
}

/**
 * 注入路由的 handler。调用形状以老仓库 lib/runner-ctx.mjs 为准：
 *   续聊：sessionController.prompt({ requestId, sessionId, mode:'queue', clientTimeZone, content:[{type:'text',text}] }, signal)
 *   新建：sessionController.create({ cwd }) → { sessionId }，再 prompt（同上）
 * prompt 正文原样透传（不追加契约块）；所有失败响应只带稳定 code，不带 message 与路径。
 *
 * body：{ prompt, sessionId?, workspace?, permission? }。
 *   workspace —— 非空时先 fs.existsSync 校验：不存在 → 400 workspace-not-found（不注入）；
 *     存在 → create 的 cwd 用它（~ 展开与 config 级 workspace 同款，宿主 sandbox 也要绝对路径）；
 *     未提供 → cwd 键整个省略（宿主用自己的默认工作区；config.workspace 仍是兜底 —— 既有配置面不变）。
 *   permission —— 未提供默认完全权限（DEFAULT_PERMISSION_PRESET）；create 拿到 sessionId 后按
 *     老仓库 runner-ctx.mjs 的写法：sessions.get(sessionId) 取活会话对象 →
 *     permissionPresets.set(对象, 档位名)，且**先设权限再 prompt**（先跑再改等于用错的档位跑一轮）。
 *     permissionPresets / sessions 缺席、会话对象取不到、set 抛错 → 跳过并 log 一行，注入照常成功。
 * 成功响应：{ ok:true, sessionId, permissionApplied } —— permissionApplied 只反映权限设置是否
 * 真的执行了（续聊路径不设权限，恒 false）。
 */
export function createInjectHandler({
  sessionController,
  token,
  webServer,
  workspace,
  stateDir,
  permissionPresets = null,
  sessions = null,
  log = () => {},
}) {
  const writeState = (url) => writeJson0600(path.join(stateDir, BRIDGE_STATE_FILE_NAME), { url, token });

  /** 受理成功后把发现文件的 url 校正成本次请求的真实 authority（只在变化时写盘；尽力而为）。 */
  const refreshUrlFrom = (req) => {
    try {
      const host = hostHeader(req);
      if (host === "" || !hostIsLoopback(req)) return;
      let protocol = "http:";
      try {
        if (typeof webServer?.protocol === "string" && webServer.protocol !== "") protocol = webServer.protocol;
      } catch {}
      const url = `${protocol}//${host}${BRIDGE_INJECT_PATH}`;
      const file = path.join(stateDir, BRIDGE_STATE_FILE_NAME);
      let current = null;
      try {
        current = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        current = null;
      }
      if (current === null || typeof current !== "object" || current.url !== url) writeState(url);
    } catch (err) {
      log(`bridge.json refresh failed: ${err?.message ?? err}`);
    }
  };

  const promptShape = (sessionId, prompt) => ({
    requestId: `lan-peer-mcp-bridge-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    sessionId,
    mode: "queue",
    clientTimeZone: "Asia/Shanghai",
    content: [{ type: "text", text: String(prompt) }],
  });

  /**
   * 会话级权限写入口（老仓库 runner-ctx.mjs 的 liveSession + permissionPresets.set 同款）：
   * permissionPresets.set/current 收的是会话对象，不是 id，所以先按 sessionId 从 sessions
   * 取活会话对象。任何一环拿不到/抛错 → 跳过并 log 一行（诚实降级），绝不影响注入应答。
   * @returns {boolean} 权限设置是否真的执行了（响应 permissionApplied 只反映这一件事）。
   */
  const applyPermission = async (sessionId, permission) => {
    if (permissionPresets === null || typeof permissionPresets.set !== "function") {
      log(`permission skipped: permissionPresets absent (wanted ${permission})`);
      return false;
    }
    let session = null;
    if (sessions !== null && typeof sessions.get === "function") {
      try {
        session = sessions.get(sessionId) ?? null;
      } catch {
        session = null;
      }
    } else {
      log("permission skipped: sessions absent");
    }
    if (session === null) {
      log(`permission skipped: live session not found for the created id (wanted ${permission})`);
      return false;
    }
    try {
      await permissionPresets.set(session, permission);
      return true;
    } catch (err) {
      log(`permission skipped: preset set failed: ${err?.message ?? err}`);
      return false;
    }
  };

  return async function handleInject(req, res) {
    // 两道门（回环 Host + token）都过才执行，否则 403 纯文本 —— 不区分是哪一道没过。
    if (req.method !== "POST" || !hostIsLoopback(req) || !tokenMatches(token, headerOf(req, "x-bridge-token"))) {
      respond(res, 403, { "Content-Type": "text/plain; charset=utf-8" }, "forbidden");
      return;
    }
    let body = null;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      body = null;
    }
    const prompt = body !== null && typeof body === "object" && typeof body.prompt === "string" ? body.prompt : null;
    const rawSessionId = body !== null && typeof body === "object" && body.sessionId !== undefined ? body.sessionId : undefined;
    const wanted = typeof rawSessionId === "string" && rawSessionId.trim() !== "" ? rawSessionId.trim() : null;
    // workspace/permission：非空字符串才生效（"非空时"口径 —— 空白串等于没给）；给了非字符串
    // 的坏值才与 sessionId 坏值同口径 → bad-request。
    const rawWorkspace = body !== null && typeof body === "object" && body.workspace !== undefined ? body.workspace : undefined;
    const wantedWorkspace = typeof rawWorkspace === "string" && rawWorkspace.trim() !== "" ? expandHomeLike(rawWorkspace.trim()) : null;
    const rawPermission = body !== null && typeof body === "object" && body.permission !== undefined ? body.permission : undefined;
    const wantedPermission = typeof rawPermission === "string" && rawPermission.trim() !== "" ? rawPermission.trim() : null;
    if (
      prompt === null ||
      prompt === "" ||
      (rawSessionId !== undefined && wanted === null) ||
      (rawWorkspace !== undefined && typeof rawWorkspace !== "string") ||
      (rawPermission !== undefined && typeof rawPermission !== "string")
    ) {
      respond(res, 400, { "Content-Type": "application/json; charset=utf-8" }, JSON.stringify({ ok: false, error: "bad-request" }));
      return;
    }
    // workspace 给了就必须存在：不存在 → 400 workspace-not-found，一个服务都不碰（不注入）。
    if (wantedWorkspace !== null && !fs.existsSync(wantedWorkspace)) {
      respond(res, 400, { "Content-Type": "application/json; charset=utf-8" }, JSON.stringify({ ok: false, error: "workspace-not-found" }));
      return;
    }
    // 未点名 → 默认完全权限（2026-12-11 用户定稿：注入的会话默认 danger-full-access）。
    const permission = wantedPermission ?? DEFAULT_PERMISSION_PRESET;
    // create 的 cwd：请求 workspace 优先，config 级 workspace 兜底（既有配置面不变）；
    // 都没有 → cwd 键整个省略（宿主用自己的默认工作区）。
    const createCwd = wantedWorkspace !== null ? wantedWorkspace : workspace;

    const run = async () => {
      if (wanted !== null) {
        // The RPC layer always supplies an AbortSignal; the service dereferences it,
        // so a direct in-process call must pass one too（老仓库 promptSession 的取法）。
        await sessionController.prompt(promptShape(wanted, prompt), new AbortController().signal);
        // 续聊不设权限：权限是新建会话时一次性写进去的（permissionApplied 恒 false）。
        return { sessionId: wanted, permissionApplied: false };
      }
      const created = await sessionController.create(createCwd === undefined ? {} : { cwd: createCwd });
      const sessionId = created?.sessionId;
      if (typeof sessionId !== "string" || sessionId === "") {
        throw new Error("sessionController.create returned no sessionId");
      }
      // 先设权限再 prompt（老仓库铁律：先写再跑，顺序不能倒 —— 先跑等于用错的档位跑了一轮）。
      const permissionApplied = await applyPermission(sessionId, permission);
      await sessionController.prompt(promptShape(sessionId, prompt), new AbortController().signal);
      return { sessionId, permissionApplied };
    };

    run().then(
      ({ sessionId, permissionApplied }) => {
        refreshUrlFrom(req);
        respond(
          res,
          200,
          { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
          JSON.stringify({ ok: true, sessionId, permissionApplied }),
        );
      },
      (err) => {
        // 详情只进日志（本机 stderr/宿主 logger），响应只带稳定 code —— 路径不过线。
        log(`inject failed: ${err?.message ?? err}`);
        respond(res, 500, { "Content-Type": "application/json; charset=utf-8" }, JSON.stringify({ ok: false, error: "inject-failed" }));
      },
    );
  };
}

/**
 * cordis entry. 服务缺席照常起（诚实降级，不挂路由），路由注册失败也照常起 ——
 * 伴生包出任何问题都不能把 DSH 应用带塌（老仓库 apply 的同一条底线）。
 *
 * @param config - 来自 profile patch insert 的 config：`{ token, stateDir, workspace? }`
 *   （token 必配 —— 缺了桥等于没装，诚实降级；stateDir 缺席退 ~/.dsh/lan-peer-mcp-bridge；
 *   workspace 可选 —— sessionController.create 的 cwd 兜底，请求体点名 workspace 时以请求为准，
 *   两处都缺席由宿主用自己的默认工作区。）
 */
export async function apply(ctx, config = {}) {
  const log = (line) => {
    const text = String(line);
    try {
      if (typeof ctx?.logger?.info === "function") {
        ctx.logger.info(text);
        return;
      }
    } catch {}
    try {
      process.stderr.write("[lan-peer-mcp-bridge] " + text + "\n");
    } catch {
      /* stderr may be gone; a lost line must never break the plugin */
    }
  };

  const token = typeof config?.token === "string" ? config.token.trim() : "";
  const stateDir = resolveBridgeStateDir(config?.stateDir);
  // workspace 可选：缺席（或空白）时 cwd 键就是 undefined —— create 请求里不带它，
  // 宿主用自己的默认工作区（老仓库 `cwd: statedWorkspace ?? workspace` 的同款口径）。
  const workspaceRaw = typeof config?.workspace === "string" ? config.workspace.trim() : "";
  const workspace = workspaceRaw === "" ? undefined : expandHomeLike(workspaceRaw);

  const sessionController = pickService(ctx, "sessionController");
  const webServer = pickService(ctx, "webServer");
  // 权限两服务（老仓库 resolveRunnerServices 的名字与容错取法）：缺席时权限设置跳过（诚实降级），
  // 不影响路由挂载 —— 用户可能没挂权限预设包，插件必须照常起。
  const permissionPresets = pickService(ctx, "permissionPresets");
  const sessions = pickService(ctx, "sessions");
  log(
    `services: sessionController=${sessionController ? typeof sessionController : "absent"} webServer=${
      webServer ? typeof webServer : "absent"
    } permissionPresets=${permissionPresets ? typeof permissionPresets : "absent"} sessions=${sessions ? typeof sessions : "absent"}`,
  );

  // token 没配：门永远过不了。不挂路由也不写发现文件 —— 写了就是谎话。
  if (token === "") {
    log("config.token is missing; bridge disabled (no route, no bridge.json)");
    return;
  }

  const disposers = [];
  const controllerUsable =
    sessionController !== null &&
    typeof sessionController === "object" &&
    typeof sessionController.create === "function" &&
    typeof sessionController.prompt === "function";
  const serverUsable = webServer !== null && typeof webServer === "object" && typeof webServer.register === "function";

  // 发现文件：apply 时就写（端口随 DSH 应用启动变化，唤醒器每次唤醒还会现读一遍）。
  // url 两处留空串都算诚实：监听未绑定（getOrigin 抛错且 port getter 还没值），或服务缺席
  // 路由根本没挂 —— 空串让唤醒器按「companion 未随 DSH 起」如实重试，而不是打到一个 404 上。
  // 第一条受理请求会用真实 Host 把空 url 补上。
  const initialUrl = controllerUsable && serverUsable ? bridgeUrlOf(webServer) : "";
  try {
    writeJson0600(path.join(stateDir, BRIDGE_STATE_FILE_NAME), { url: initialUrl, token });
    log(`bridge.json written (url ${initialUrl === "" ? "empty: listener not bound or services absent" : "ready"})`);
  } catch (err) {
    log(`bridge.json write failed: ${err?.message ?? err}`);
  }

  if (!controllerUsable || !serverUsable) {
    // 诚实降级：缺席的项照实说，插件照常起，只是没有注入路由。
    log(
      `inject route not mounted (sessionController=${controllerUsable ? "present" : "absent"} webServer=${
        serverUsable ? "present" : "absent"
      })`,
    );
  } else {
    try {
      const handler = createInjectHandler({ sessionController, token, webServer, workspace, stateDir, permissionPresets, sessions, log });
      // webServer.register 返回去挂路由的 disposer（cordis 卸载/重载时由 ctx.effect 执行）。
      disposers.push(webServer.register({ kind: "exact", path: BRIDGE_INJECT_PATH, handler }));
      log(`inject route registered: POST ${BRIDGE_INJECT_PATH}`);
    } catch (err) {
      log(`inject route registration failed: ${err?.message ?? err}`);
    }
  }

  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* already gone */
        }
      }
    });
  }
  // cordis treats a plugin's return value as an effect; returning anything is rejected.
}
