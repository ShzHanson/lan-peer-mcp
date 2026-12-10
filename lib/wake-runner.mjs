// M8 · member-side wake runner（PLAN A2 修订 / §6.2，2026-12-09）。
//
// member 侧的 agent 不被自己客户端唤起就不会调 wg_tasks（A2），所以"任务到了没人干活"是 MCP 的
// 天花板而不是 bug。当客户端自带无头 CLI（ZCode 0.18+）时这条缝能补上：任务已投递、还没复命
// → 起一个子进程跑 `zcode -p <instruction> --json`，把它打印的 response 当复命正文交回调用方。
//
// M9（§6.3）加了第二条通道：`zcode app-server --stdio` 长驻会话客户端。会话归 server 管，
// 第一条任务 `session/create` 之后**复用同一个 sessionId**，所以第二条任务是在同一段对话里
// 接着说，而不是每条任务新开一个会话（`zcode -p` 的一次性正是 M9 要替换的东西）。
// 通道由 LAN_PEER_MCP_WAKE_CHANNEL 选，默认仍是 cli —— M8 的行为逐字不变。
//
// 三条边界必须守住（两条通道共用）：
//   1. 本进程 stdout 是 MCP 帧通道，唤醒器永不写它（子进程 stdout 只管道读取）；
//   2. 零依赖 —— 只用 node 内置模块；
//   3. 唤醒出来的子进程不得再唤醒（WAKE_DEPTH_ENV 防递归）。

import fs from "node:fs";
import path from "node:path";
import { spawn as spawnChild } from "node:child_process";

import { PROTOCOL, createAppServerClient } from "./zcode-app-server.mjs";

/** 唤醒出来的会话状态目录名：挂在成员自己的 stateDir 下，不往系统临时区撒垃圾。 */
export const WAKE_CHILD_STATE_DIR_NAME = "wake-child";

export const WAKE_CLI_ENV = "LAN_PEER_MCP_WAKE_CLI";
export const WAKE_NODE_ENV = "LAN_PEER_MCP_WAKE_NODE";
export const WAKE_CWD_ENV = "LAN_PEER_MCP_WAKE_CWD";
export const WAKE_TIMEOUT_ENV = "LAN_PEER_MCP_WAKE_TIMEOUT_MS";
export const WAKE_DEPTH_ENV = "LAN_PEER_MCP_WAKE_DEPTH";
/** M9: 通道选择。默认 cli，M8 行为不变。 */
export const WAKE_CHANNEL_ENV = "LAN_PEER_MCP_WAKE_CHANNEL";
/** 文件式配置（热加载）：<stateDir>/wake.json。客户端不肯把 env 传下来时，这是唯一可靠的路。 */
export const WAKE_CONFIG_FILE_NAME = "wake.json";
export const WAKE_FILE_ENV = "LAN_PEER_MCP_WAKE_FILE";
/** M9: app-server 通道的模型选择（"providerId/modelId"）。 */
export const WAKE_MODEL_ENV = "LAN_PEER_MCP_WAKE_MODEL";
/** M9: 该模型要求的 reasoningLevel（不支持的模型不需要它）。 */
export const WAKE_REASONING_ENV = "LAN_PEER_MCP_WAKE_REASONING";
/** M9: 个人 provider 配置（provider_config.json）；app-server 没有它就只有内置账号 provider。 */
export const WAKE_PROVIDER_CONFIG_ENV = "LAN_PEER_MCP_WAKE_PROVIDER_CONFIG";
/** appserver 通道的会话模式：不设就用客户端默认（build）。yolo 与 cli 通道的口径一致。 */
export const WAKE_MODE_ENV = "LAN_PEER_MCP_WAKE_MODE";
/** M10：可选模型白名单（逗号分隔 `provider/model[@reasoning]`，第一条为默认）。 */
export const WAKE_MODELS_ENV = "LAN_PEER_MCP_WAKE_MODELS";
export const WAKE_MODES = Object.freeze(["plan", "build", "edit", "yolo", "guarded", "auto"]);
export const DEFAULT_WAKE_CHANNEL = "cli";
export const WAKE_CHANNELS = Object.freeze(["cli", "appserver"]);
/** M9: 订阅会话事件的投递口径（实测可用的两值之一是它）。 */
export const WAKE_APPSERVER_DELIVERY_KIND = "desktop-continuous";
export const DEFAULT_WAKE_TIMEOUT_MS = 10 * 60 * 1000;
export const WAKE_REPORT_MAX_CHARS = 4000;
const STDOUT_KEEP_CHARS = 64 * 1024;
const STDERR_KEEP_CHARS = 2000;
const SESSION_STOP_TIMEOUT_MS = 5000;

function readText(env, key) {
  const raw = env?.[key];
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}

/**
 * "providerId/modelId" → the modelSelection the app-server schema wants. Provider ids may contain
 * ':' (account:…) but never '/', so the first '/' is the separator. A malformed value yields null
 * (no selection) rather than a guess.
 */
/** `prov/model@high, prov/model2` → [{providerId, modelId, options?}]（坏条目直接丢掉）。 */
export function parseWakeModels(value) {
  if (typeof value !== "string" || value.trim() === "") return [];
  const out = [];
  for (const raw of value.split(",")) {
    const text = raw.trim();
    if (text === "") continue;
    const at = text.indexOf("@");
    const selection = parseWakeModel(at === -1 ? text : text.slice(0, at), at === -1 ? null : text.slice(at + 1));
    if (selection !== null) out.push(selection);
  }
  return out;
}

/** 规范化成 `provider/model`（白名单比较与对外展示都用这一种写法）。 */
export function modelKey(selection) {
  return selection && typeof selection.providerId === "string" && typeof selection.modelId === "string"
    ? `${selection.providerId}/${selection.modelId}`
    : null;
}

export function parseWakeModel(value, reasoningLevel = null) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const slash = text.indexOf("/");
  if (slash <= 0 || slash === text.length - 1) return null;
  const selection = { providerId: text.slice(0, slash).trim(), modelId: text.slice(slash + 1).trim() };
  if (selection.providerId === "" || selection.modelId === "") return null;
  if (typeof reasoningLevel === "string" && reasoningLevel.trim() !== "") {
    selection.options = { reasoningLevel: reasoningLevel.trim() };
  }
  return selection;
}

/**
 * Wake config from the environment, or null when the feature stays off.
 *
 * Off is the default on purpose: enabling it turns every delivered task into one model call.
 */
export function readWakeConfig(env = {}) {
  // 防递归优先于一切：唤醒出来的子进程里，这个变量是 1。
  if (readText(env, WAKE_DEPTH_ENV) === "1") return null;
  const cli = readText(env, WAKE_CLI_ENV);
  const cwd = readText(env, WAKE_CWD_ENV);
  if (cli === null || cwd === null) return null;
  const node = readText(env, WAKE_NODE_ENV) ?? process.execPath;
  const timeout = Number(readText(env, WAKE_TIMEOUT_ENV) ?? NaN);
  const rawChannel = readText(env, WAKE_CHANNEL_ENV);
  return {
    node,
    cli,
    cwd,
    // 未知取值退回默认通道：宁可走 M8 的老路，也不要因为一个拼错的开关就静默关掉唤醒。
    channel: WAKE_CHANNELS.includes(rawChannel) ? rawChannel : DEFAULT_WAKE_CHANNEL,
    // M10：白名单优先；只给了旧的单模型配置时，白名单就是那一条。
    models: parseWakeModels(readText(env, WAKE_MODELS_ENV)),
    model: parseWakeModel(readText(env, WAKE_MODEL_ENV), readText(env, WAKE_REASONING_ENV)),
    // 只对 app-server 通道有用：它没有这份文件就只剩内置账号 provider（实测 Registry 里查不到模型）。
    providerConfig: readText(env, WAKE_PROVIDER_CONFIG_ENV),
    mode: WAKE_MODES.includes((readText(env, WAKE_MODE_ENV) ?? "").toLowerCase())
      ? readText(env, WAKE_MODE_ENV).toLowerCase()
      : null,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? Math.round(timeout) : DEFAULT_WAKE_TIMEOUT_MS,
    // 子进程继承这份环境（含 PATH 之类），并被打上"不得再唤醒"的标记。
    env: { ...env, [WAKE_DEPTH_ENV]: "1" },
  };
}

/**
 * `<root>/resources/glm/zcode.cjs` → `<root>/resources/config/provider/zcode-builtin.json`.
 *
 * ZCode 的 CLI 找不到这份 provider 配置就直接拒跑（"无法定位 CLI ZCode Built-in Provider
 * Config"），所以由 CLI 路径推导而不额外加一个开关；不存在就原样返回 null。
 */
/**
 * Wake config from `wake.json`, or null when the file is missing/unreadable/incomplete.
 *
 * ZCode 实测不给子进程传 `mcp.servers[...].env`（进程 18:56 起来、晚于配置改动，仍按默认值跑），
 * 所以"配在客户端里"这条路对它不成立。改成成员自己读文件，还顺带解决了"改一次配置要重启一次"。
 */
export function readWakeSpecFile(filePath, env = process.env) {
  if (typeof filePath !== "string" || filePath === "") return null;
  if (readText(env, WAKE_DEPTH_ENV) === "1") return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const cli = typeof raw.cli === "string" && raw.cli.trim() !== "" ? raw.cli.trim() : null;
    const cwd = typeof raw.cwd === "string" && raw.cwd.trim() !== "" ? raw.cwd.trim() : null;
    if (cli === null || cwd === null) return null;
    const channel = WAKE_CHANNELS.includes(raw.channel) ? raw.channel : DEFAULT_WAKE_CHANNEL;
    const rawMode = typeof raw.mode === "string" ? raw.mode.toLowerCase() : "";
    const timeout = Number(raw.timeoutMs);
    const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? Math.round(timeout) : DEFAULT_WAKE_TIMEOUT_MS;
    return {
      node: typeof raw.node === "string" && raw.node.trim() !== "" ? raw.node.trim() : process.execPath,
      cli,
      cwd,
      channel,
      mode: WAKE_MODES.includes(rawMode) ? rawMode : null,
      // M10：wake.json 的 models 是白名单（第一条为默认）；旧字段 model/reasoning 仍兼容。
      models: Array.isArray(raw.models)
        ? raw.models
            .map((entry) =>
              entry && typeof entry === "object"
                ? parseWakeModel(
                    typeof entry.model === "string" ? `${String(entry.provider ?? "")}/${entry.model}` : null,
                    typeof entry.reasoning === "string" ? entry.reasoning : null,
                  )
                : null,
            )
            .filter((entry) => entry !== null)
        : [],
      model: parseWakeModel(typeof raw.model === "string" ? raw.model : null, typeof raw.reasoning === "string" ? raw.reasoning : null),
      providerConfig: typeof raw.providerConfig === "string" && raw.providerConfig.trim() !== "" ? raw.providerConfig.trim() : null,
      timeoutMs,
      env: { ...env, [WAKE_DEPTH_ENV]: "1" },
    };
  } catch {
    return null;
  }
}

export function providerConfigPathFor(cliPath) {
  if (typeof cliPath !== "string" || cliPath === "") return null;
  try {
    const candidate = path.resolve(path.dirname(path.resolve(cliPath)), "..", "config", "provider", "zcode-builtin.json");
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * The CLI prints pretty-printed JSON (`--json`), so a line-by-line parse is not enough: pull the
 * last `"response": "…"` value out of whatever the child wrote.
 */
export function parseWakeResponse(stdout) {
  const text = String(stdout ?? "");
  const pattern = /"response"\s*:\s*"((?:[^"\\]|\\.)*)"/gu;
  let captured = null;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) captured = match[1];
  if (captured === null) return null;
  try {
    return JSON.parse('"' + captured + '"');
  } catch {
    return captured;
  }
}

/** The turn's failure text, kept short enough to be a log line (never a stack trace). */
function turnFailureMessage(payload) {
  const error = payload && typeof payload === "object" ? payload.error : null;
  if (error && typeof error === "object") {
    const code = typeof error.code === "string" ? error.code : null;
    const message = typeof error.message === "string" ? error.message : null;
    if (message !== null && code !== null) return `${code}: ${message}`;
    if (message !== null) return message;
  }
  return "the turn failed";
}

/**
 * Serial wake runner. One attempt at a time, one attempt per taskId, cancel stops the work.
 *
 * channel `cli`       — one child per task (`zcode -p …`), M8 behaviour, unchanged.
 * channel `appserver` — one long-lived `zcode app-server --stdio` child; each task is a turn in
 *                        the same session, so task 2 continues the conversation of task 1.
 *
 * @param {object} [options]
 * @param {null | { node: string, cli: string, cwd: string, channel?: string, model?: object,
 *                  providerConfig?: string, timeoutMs: number, env: object }} [options.spec]
 * @param {Function} [options.spawnImpl] injected for tests; defaults to node:child_process spawn.
 * @param {Function} [options.clientFactory] injected for tests; defaults to createAppServerClient.
 * @param {(line: string) => void} [options.log]
 * @param {() => number} [options.now]
 */
export function createWakeRunner({
  spec: initialSpec = null,
  configFile = null,
  configReloadMs = 1000,
  spawnImpl = spawnChild,
  clientFactory = createAppServerClient,
  log = () => {},
  now = Date.now,
} = {}) {
  let spec = initialSpec;
  // 文件式配置的 mtime 缓存：热加载靠它，每次 stat 一下就够了。
  let fileMtime = null;
  let fileCheckedAt = 0;

  /**
   * `wake.json` 变了就换掉当前 spec。读不到/不合法就保持现状 —— 一次手抖的编辑不该把唤醒关掉。
   */
  function refreshSpec() {
    if (typeof configFile !== "string" || configFile === "") return;
    const stamp = now();
    if (stamp - fileCheckedAt < configReloadMs) return;
    fileCheckedAt = stamp;
    try {
      const stat = fs.statSync(configFile);
      if (fileMtime !== null && stat.mtimeMs === fileMtime) return;
      // 注意：这里必须看**本进程**的 env。spec.env 里带着 WAKE_DEPTH=1（给子进程用的），
      // 拿它来判断会把自己锁死 —— 第一次加载之后热加载永远是 null。
      const parsed = readWakeSpecFile(configFile, process.env);
      if (parsed !== null) {
        spec = parsed;
        fileMtime = stat.mtimeMs;
      }
    } catch {
      /* 文件还没写/已被删：保持当前 spec */
    }
  }

  function isEnabled() {
    refreshSpec();
    return Boolean(spec && typeof spec.cli === "string" && typeof spec.cwd === "string");
  }

  function currentChannel() {
    refreshSpec();
    return spec?.channel === "appserver" ? "appserver" : DEFAULT_WAKE_CHANNEL;
  }

  /** M10：本机允许被唤醒使用的模型。旧口径（只有 model）也当成一条白名单。 */
  function allowedModels() {
    refreshSpec();
    if (Array.isArray(spec?.models) && spec.models.length > 0) return spec.models;
    return spec?.model && typeof spec.model === "object" ? [spec.model] : [];
  }

  /**
   * 这一条任务该用哪个模型：任务指定的必须在白名单里；没指定就用白名单第一条。
   * 返回 {ok:false} 时调用方**不许唤醒**（并且要把拒绝说出去，不能装死）。
   */
  function selectionFor(task) {
    const list = allowedModels();
    const requested = typeof task?.model === "string" && task.model.trim() !== "" ? task.model.trim() : null;
    if (requested !== null) {
      const hit = list.find((entry) => modelKey(entry) === requested);
      if (!hit) return { ok: false, code: "model-not-allowed", requested, allowed: list.map(modelKey) };
      return { ok: true, selection: hit };
    }
    if (list.length > 0) return { ok: true, selection: list[0] };
    return { ok: true, selection: null };
  }
  const inflight = new Map();
  const attempted = new Set();
  let lastAt = null;
  let lastCode = null;

  // app-server 通道的状态：一个进程、一个会话、一个正在等的回合。
  let client = null;
  let sessionId = null;
  let currentTurn = null;

  function instructionFor(task) {
    return typeof task.instruction === "string" && task.instruction.trim() !== ""
      ? task.instruction
      : String(task.title ?? "");
  }

  function timeoutFor() {
    return Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : DEFAULT_WAKE_TIMEOUT_MS;
  }

  function argsFor(instruction) {
    return [spec.cli, "-p", instruction, "--surface", "desktop", "--json", "--cwd", spec.cwd];
  }

  function envFor() {
    const base = spec.env && typeof spec.env === "object" ? spec.env : process.env;
    const provider = providerConfigPathFor(spec.cli);
    const env = { ...base, [WAKE_DEPTH_ENV]: "1" };
    // 隔离双开：唤醒出来的会话里，客户端会照自己的 MCP 配置再起一个 lan-peer-mcp。若它沿用
    // 成员的身份目录，就会以同一个 instanceId 去拉同一个任务。给它一套一次性身份 + 临时端口，
    // 那个实例于是没有组、也接不到活，真正的复命只走本进程。
    if (typeof spec.stateDir === "string" && spec.stateDir !== "") {
      env.LAN_PEER_MCP_STATE_DIR = path.join(spec.stateDir, WAKE_CHILD_STATE_DIR_NAME);
      env.LAN_PEER_MCP_PORT = "0";
    }
    if (provider !== null) {
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = provider;
      env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE = provider;
    }
    // app-server 只有内置账号 provider；个人 provider（真正能跑模型的那些）要靠这份文件登记。
    if (typeof spec.providerConfig === "string" && spec.providerConfig !== "") {
      env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = spec.providerConfig;
    }
    return env;
  }

  function settle({ taskId, outcome, timer }) {
    if (timer !== null) clearTimeout(timer);
    inflight.delete(taskId);
    lastAt = now();
    lastCode = outcome.ok ? "ok" : outcome.code;
    return outcome;
  }

  // --- channel: cli (M8, unchanged) ---

  function startCliTask(task) {
    const taskId = task.taskId;
    attempted.add(taskId);
    const instruction = instructionFor(task);
    const timeoutMs = timeoutFor();

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        resolve(settle({ taskId, outcome, timer }));
      };

      let child = null;
      try {
        child = spawnImpl(spec.node, argsFor(instruction), {
          cwd: spec.cwd,
          env: envFor(),
          // stdin 关掉：CLI 收到 EOF 就自然收尾；stdout/stderr 只管道读取，绝不继承到我们这边。
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err) });
        return;
      }

      inflight.set(taskId, {
        channel: currentChannel(),
        kill: () => {
          try {
            child.kill();
          } catch {
            /* already gone */
          }
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk) => {
        stdout = (stdout + String(chunk)).slice(-STDOUT_KEEP_CHARS);
      });
      child.stderr?.on("data", (chunk) => {
        stderr = (stderr + String(chunk)).slice(-STDERR_KEEP_CHARS);
      });
      child.on("error", (err) => finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err) }));
      child.on("close", (code) => {
        const text = parseWakeResponse(stdout);
        if (text === null) {
          const detail = stderr.trim() === "" ? "" : `: ${stderr.trim().slice(-300)}`;
          finish({ ok: false, code: "bad-output", message: `exit ${code}${detail}` });
          return;
        }
        finish({ ok: true, text: text.slice(0, WAKE_REPORT_MAX_CHARS) });
      });

      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        finish({ ok: false, code: "wake-timeout" });
      }, timeoutMs);
      if (typeof timer?.unref === "function") timer.unref();
    });
  }

  // --- channel: appserver (M9) ---

  /** Turn end arrives as a notification; one turn at a time, so the current turn is the target. */
  function handleNotification(method, params) {
    if (method !== PROTOCOL.sessionEvent) return;
    const event = params && typeof params === "object" ? params : {};
    const turn = currentTurn;
    if (turn === null) return;
    if (typeof event.sessionId === "string" && typeof sessionId === "string" && event.sessionId !== sessionId) return;
    if (event.type === PROTOCOL.turnFailed) {
      turn.finish({ ok: false, code: "turn-failed", message: turnFailureMessage(event.payload) });
      return;
    }
    if (event.type !== PROTOCOL.turnCompleted) return;
    const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
    const resultType = typeof payload.resultType === "string" ? payload.resultType : "success";
    if (resultType !== "success") {
      turn.finish({
        ok: false,
        code: resultType === "cancelled" ? "wake-cancelled" : "turn-failed",
        message: `the turn ended with ${resultType}`,
      });
      return;
    }
    const text = typeof payload.response === "string" ? payload.response.trim() : "";
    if (text === "") {
      turn.finish({ ok: false, code: "bad-output", message: "the turn ended without any assistant text" });
      return;
    }
    turn.finish({ ok: true, text: text.slice(0, WAKE_REPORT_MAX_CHARS) });
  }

  /** One log line of the child's own stderr — the only place ZCode says why it refused. */
  function logStderrTail() {
    if (client === null || typeof client.stderrText !== "function") return;
    const tail = String(client.stderrText()).trim().split("\n").slice(-2).join(" | ");
    if (tail !== "") log(`app-server stderr: ${tail.slice(-300)}`);
  }

  /** Lazy start of the one app-server child plus the one session every task reuses. */
  async function ensureSession() {
    if (client === null) {
      const created = clientFactory({
        node: spec.node,
        cli: spec.cli,
        cwd: spec.cwd,
        env: envFor(),
        log,
        onNotification: handleNotification,
        spawnImpl,
      });
      const started = created.start();
      if (started?.ok !== true) {
        return { ok: false, code: started?.code === "spawn-failed" ? "spawn-failed" : "appserver-unavailable", message: started?.message ?? null };
      }
      client = created;
      // storage 就绪是个宽限期，不是闸门：等不到就让下一个请求自己去回答。
      if (typeof client.whenReady === "function") await client.whenReady(5000);
    }
    if (typeof sessionId === "string" && sessionId !== "") return { ok: true };

    const timeoutMs = timeoutFor();
    // 实测：workspace 是对象（传 directory 会被 zod 判掉），workspaceKey 与路径同值；会话本身
    // 不带模型 —— 模型是每一轮指令自己带上来的（见 startAppServerTask 的 modelSelection）。
    const params = { workspace: { workspacePath: spec.cwd, workspaceKey: spec.cwd } };
    const created = await client.request(PROTOCOL.sessionCreate, params, { timeoutMs });
    if (created.ok !== true) {
      log(`app-server session/create failed: ${created.code} ${created.message ?? ""}`.trim());
      logStderrTail();
      return { ok: false, code: created.code === "timeout" ? "wake-timeout" : "session-create-failed", message: created.message ?? null };
    }
    const id = created.result?.session?.sessionId ?? created.result?.sessionId ?? null;
    if (typeof id !== "string" || id === "") {
      return { ok: false, code: "session-create-failed", message: "app-server returned no sessionId" };
    }
    sessionId = id;
    // 没有订阅就看不见回合结束事件 —— 那比失败更糟（会一直等到超时），所以订阅失败就当这次失败。
    const subscribed = await client.request(
      PROTOCOL.sessionSubscribe,
      { sessionId, deliveryKind: WAKE_APPSERVER_DELIVERY_KIND },
      { timeoutMs },
    );
    if (subscribed.ok !== true) {
      dropSession("subscribe failed");
      logStderrTail();
      return { ok: false, code: "session-subscribe-failed", message: subscribed.message ?? null };
    }
    // 会话模式：yolo 下不产生权限询问，和 cli 通道（--prompt 默认 yolo）口径一致。
    // 设不上不算这次唤醒失败 —— 文本任务照样能跑完，只是需要工具时会看到"被拒"。
    if (typeof spec.mode === "string" && spec.mode !== "") {
      const applied = await client.request(PROTOCOL.sessionSetMode, { sessionId, mode: spec.mode }, { timeoutMs });
      if (applied.ok !== true) {
        log(`app-server session/setMode(${spec.mode}) failed: ${applied.code} ${applied.message ?? ""}`.trim());
      }
    }
    // 运维可见（stderr），工具面不可见：wg_status.wake 只报"有没有会话"。
    log(`app-server session ready id=${id} (channel=${currentChannel()})`);
    return { ok: true };
  }

  /**
   * app-server 进程没了/不认账时，把 client 与 sessionId 一起丢掉。
   *
   * 不丢的后果实测过：client 还指着已死的子进程，后续每条任务都在"一发就 closed"上瞬间失败，
   * 而 taskId 又被记成已尝试 —— 看起来就是"再也不唤醒了"。
   */
  function dropSession(reason) {
    if (client !== null || sessionId !== null) log(`wake: dropping app-server session (${reason})`);
    try {
      client?.close?.();
    } catch {
      /* already gone */
    }
    client = null;
    sessionId = null;
    currentTurn = null;
  }

  /** Best effort, never throws: stop the running turn so nothing keeps running on the server. */
  async function stopSession(reason) {
    if (client === null || typeof sessionId !== "string") return { ok: false, code: "no-session" };
    log(`wake ${reason}: stopping the app-server session`);
    const stopped = await client.request(PROTOCOL.sessionStop, { sessionId }, { timeoutMs: SESSION_STOP_TIMEOUT_MS });
    // 停不下来就把会话丢掉：下一次重新开一个，好过在一个来路不明的会话上继续发指令。
    if (stopped.ok !== true) sessionId = null;
    return stopped;
  }

  function startAppServerTask(task) {
    const taskId = task.taskId;
    attempted.add(taskId);
    const instruction = instructionFor(task);
    const timeoutMs = timeoutFor();

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        currentTurn = null;
        resolve(settle({ taskId, outcome, timer }));
      };

      inflight.set(taskId, {
        channel: currentChannel(),
        kill: () => {
          void stopSession("cancelled");
          finish({ ok: false, code: "wake-cancelled" });
        },
      });

      const run = async () => {
        const prepared = await ensureSession();
        if (prepared.ok !== true) {
          finish({ ok: false, code: prepared.code, message: prepared.message ?? null });
          return;
        }
        if (settled) return;
        currentTurn = { taskId, finish };
        const sendParams = { sessionId, content: instruction };
        // 模型选择跟着指令走：没有它，服务端建不出模型（turn.failed CONFIGURATION_ERROR）。
        // M10：模型来自任务指定的那一条（已在 selectionFor 里过白名单），没指定才是白名单第一条。
    const picked = selectionFor(task);
    const selection = picked.ok === true ? picked.selection : null;
    if (selection && typeof selection === "object") sendParams.modelSelection = selection;
        const sent = await client.request(PROTOCOL.sessionSend, sendParams, { timeoutMs });
        if (sent.ok !== true) {
          // 传输层挂了（closed/timeout）就把会话丢掉，下一次重新开；rpc-error 是业务拒绝，留着会话。
          if (sent.code === "closed" || sent.code === "timeout") dropSession(`session/send ${sent.code}`);
          finish({
            ok: false,
            code: sent.code === "timeout" ? "wake-timeout" : "session-send-failed",
            message: sent.message ?? null,
          });
          return;
        }
        if (settled) return;
        timer = setTimeout(() => {
          void stopSession("timeout");
          finish({ ok: false, code: "wake-timeout" });
        }, timeoutMs);
        if (typeof timer?.unref === "function") timer.unref();
      };
      run().catch((err) => finish({ ok: false, code: "wake-failed", message: err?.message ?? String(err) }));
    });
  }

  function cancel(taskId) {
    const entry = inflight.get(taskId);
    if (!entry) return false;
    try {
      entry.kill();
    } catch {
      /* already gone */
    }
    inflight.delete(taskId);
    log(`wake cancelled for task ${taskId}`);
    return true;
  }

  return {
    /** 动态：`wake.json` 改了就当拍生效，不需要客户端重启。 */
    get enabled() {
      return isEnabled();
    },
    isEnabled,
    selectionFor,
    allowedModels,
    get channel() {
      return currentChannel();
    },
    /** 这个 taskId 这辈子是否已经尝试过（避免同一个任务反复烧 token）。 */
    has: (taskId) => attempted.has(taskId),
    running: () => Array.from(inflight.keys()),
    /**
     * 只读视图：布尔与计数，外加通道名与"手上有没有会话"。会话 id、路径、正文永不出现在这里。
     */
    stats: () => ({
      enabled: isEnabled(),
      channel: currentChannel(),
      // M10：只给 provider/model 字符串，路径/密钥/正文永不出现。
      models: allowedModels().map(modelKey).filter((key) => key !== null),
      running: inflight.size,
      attempted: attempted.size,
      lastAt,
      lastCode,
      hasSession: typeof sessionId === "string" && sessionId !== "",
    }),
    run: (task) => {
      if (!isEnabled()) return Promise.resolve({ ok: false, code: "wake-disabled" });
      return currentChannel() === "appserver" ? startAppServerTask(task) : startCliTask(task);
    },
    cancel,
    close: () => {
      for (const taskId of Array.from(inflight.keys())) cancel(taskId);
      // M9: app-server 的子进程随成员运行时一起走，不留孤儿。
      if (client !== null) {
        try {
          client.close();
        } catch (err) {
          log(`app-server close failed: ${err?.message ?? String(err)}`);
        }
        client = null;
      }
      sessionId = null;
      currentTurn = null;
    },
  };
}
