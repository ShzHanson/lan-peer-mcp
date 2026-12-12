// M8 · member-side wake runner（PLAN A2 修订 / §6.2，2026-12-09）。
//
// member 侧的 agent 不被自己客户端唤起就不会调 wg_tasks（A2），所以"任务到了没人干活"是 MCP 的
// 天花板而不是 bug。当客户端自带无头 CLI（ZCode 0.18+）时这条缝能补上：任务已投递、还没复命
// → 起一个子进程跑 `zcode -p <instruction> --json`，把它打印的 response 当复命正文交回调用方。
//
// M9（§6.3）加了第二条通道：`zcode app-server --stdio` 长驻会话客户端。会话归 server 管，
// 第一条任务 `session/create` 之后**复用同一个 sessionId**，所以第二条任务是在同一段对话里
// 接着说，而不是每条任务新开一个会话（`zcode -p` 的一次性正是 M9 要替换的东西）。
// M11（§6.6）加了第三条通道 `claude`：直接 spawn 原生 claude.exe（无 node 入口）。P2 定稿后
// （PLAN §6.6「P2：后台会话模式定稿」）拆成两条路径，按 runner 手里的 claudeSessionId 分流：
//   A. 首条任务（无会话 id）：`claude --bg <instruction> --permission-prompts none --name <标题|taskId>`
//      起后台会话（只有它进的 Desktop 会话列表，stop 后弹「Import session」），从 stdout 提取
//      shortId，每 3s 轮询 `claude agents --json`，done 后从 transcript（~/.claude/projects）
//      取回答并 `claude stop`（不停 worker 驻留）；blocked/超时/打断也一律 stop 收尾。
//   B. 后续任务（有会话 id）：`claude -p <instruction> --output-format json --resume <id>` 续聊
//      （实测写同一条会话、Desktop 跟随显示），0.0.12 的行为逐字保留。
// 异常收尾（坏输出/超时/打断/条目消失）一律丢弃会话，下一条任务重新 --bg 开新会话（M10.1 同款）。
// 通道由 LAN_PEER_MCP_WAKE_CHANNEL 选，默认仍是 cli —— M8 的行为逐字不变。
//
// cli 通道的会话续聊（PLAN §6.2「cli 通道会话续聊」运期第二期定稿，2026-12-12）：wake.json cli 段
// 新增可选 "resume": true（**默认关**，不配 = M8 行为逐字不变）。开启后：首条任务照旧 `-p` 新会话，
// 成功收尾则把结果 JSON 里的 session id 存进 runner（续聊态，stats().hasSession 可见），后续任务
// 的 args 追加 `--resume <sessionId>`（旗标名以 zcode 0.18.x `--help`/`-p --help` 为准：
// `--resume <sessionId>  Resume a persisted session by sessionId (sess_...)`）。丢弃规则与 claude
// 通道同款：bad-output / 超时（子进程被杀，会话状态不可信）/ 打断（cancel）/ spawn 失败 → 丢弃
// 续聊态，下一条重新 `-p` 开新会话；correction 重跑属成功路径的延续，保留同一会话。
//
// 第四条通道 `generic`（PLAN §6.6「P2」之后）：配置驱动的通用无头 CLI 唤醒 —— 任意自带无头 CLI
// 的客户端都能被 wake.json 的 generic 块接上，首个消费者是 DSH 桌面版（Electron exe 以
// ELECTRON_RUN_AS_NODE=1 跑 asar 内 cli.js，`dsh headless "<任务>" --json` 输出 NDJSON，
// type:"final" 行带 text 与 reason）。spawn generic.command（直接 spawn，取代 spec.cli 的位置），
// args 里 {instruction}/{title} 占位符逐元素替换，stdout 按行取最后一条 type===resultType 的行
// 当复命正文。V1 不做会话续聊：每条任务一个新进程，sessionId 只随结果回给调用方，runner 不持有。
//
// 第五条通道 `dsh`（M12，v2 原生继承）：向 DSH 桌面应用的伴生桥注入任务 —— 不 spawn 任何子进程。
// DSH 应用进程内跑着本仓库的 cordis 伴生子包 dsh-bridge/（inject sessionController/webServer
// /permissionPresets/sessions，token 门控的 POST /api/lan-peer-mcp/inject → sessionController
// .create/prompt + 会话级权限），并把发现文件 bridge.json {url, token} 写在它自己的 stateDir。
// 本通道每次唤醒**现读**该文件（端口随 DSH 应用启动变化），POST /inject 把「指令 + wg_tasks/
// wg_report 契约」打进 DSH 会话（手握 dshSessionId 则续聊同一会话），受理即 ok 收尾：注入的
// 会话在 DSH 列表原生可见、自行干活并经协议 wg_report 落账。无进程可杀：超时/打断只是「放弃
// 等待」，dshSessionId 保留（下一条续聊同一会话）。
// 配置只走 wake.json（dshBridge.bridgeStateFile 必填，缺失唤醒关闭）；可选 workspace 与
// permission（2026-12-11 定稿）：非空的 workspace/permission 原样进注入 body（桥侧校验存在性、
// 按档位名设会话级权限），permission 缺省也带 —— 默认完全权限 danger-full-access（用户定：
// 注入的会话不许被权限挡住）；workspace 缺省不带键 = 宿主默认工作区。spec.cli/spec.cwd 对该通道
// 无意义；错误码：bridge-unavailable（companion 未随 DSH 起，retryable）、bridge-forbidden
// （token 错，终局）、bridge-error（桥明确拒绝，终局）。
//
// dsh 通道的会话台账缝（运期第三期 v2，PLAN §6.1「dsh 续聊态持久化」——用户立项「重启了 DSH
// 也能继续聊」）：createWakeRunner 可注入 dshSessionLedger（find/record/clear 三法；落盘实现
// 在 wg-runtime 的 <stateDir>/dsh-session-ledger.json，键 = (归一化 workspace, 生效 permission)）。
// 唤醒前按当前组合 find → 命中即续聊（sessionBefore）；受理成功 record；不配缝 = 既有单槽内存
// dshSessionId 语义逐字不变（含 bridge-unavailable 丢弃）。配缝后的差异：bridge-unavailable 不再
// 丢弃（DSH 盘上会话持久存在，正是跨重启续聊的依据）；续聊路径遭 bridge-error（桥应答了但拒绝，
// 会话可能真被删）→ clear 该组合 + 就地重建一次（新建路径同指令重注入），重建再败才终局。
// 缝调用一律吞异常 + log 一行 —— 台账是续聊的增益，永不阻断唤醒；workspace 路径只进台账本机
// 文件，永不进日志/响应。
//
// 三条边界必须守住（两条通道共用）：
//   1. 本进程 stdout 是 MCP 帧通道，唤醒器永不写它（子进程 stdout 只管道读取）；
//   2. 零依赖 —— 只用 node 内置模块；
//   3. 唤醒出来的子进程不得再唤醒（WAKE_DEPTH_ENV 防递归）。

import fs from "node:fs";
import os from "node:os";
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
export const WAKE_CHANNELS = Object.freeze(["cli", "appserver", "claude", "generic", "dsh"]);
/**
 * M10.1：起跑前失败（spawn / 建会话 / 订阅没成）的重试上限。之前是"一次失败永久作废"，
 * leader 那边只能看到任务永远停在 assigned。现在同一条任务最多白试这么多次，到顶就放弃
 * 并由调用方复命说清楚。回合真正开跑（可能烧 token）之后的失败不重试。
 */
export const WAKE_ATTEMPT_LIMIT = 3;
/**
 * M12 v2：dsh 通道注入受理后的复命正文（真实结论由被注入的会话自己 wg_report 落账；
 * 本回执只确认受理 —— 桥的 POST /inject 不回传回答正文）。
 */
export const DSH_INJECT_RECEIPT =
  "已注入 DSH 桌面会话：任务由该会话执行（会话在 DSH 列表原生可见），结论以该会话的后续输出为准。";
/**
 * dsh 通道注入 body 的默认权限档位：完全权限（2026-12-11 用户定稿 —— wake.json 没配
 * dshBridge.permission 时也带这个值）。dsh-bridge/lib/index.mjs 的 DEFAULT_PERMISSION_PRESET
 * 持有同一份值（伴生子包必须独立可加载，两文件互不 import，同步改动靠这条说明）。
 */
export const DSH_DEFAULT_PERMISSION = "danger-full-access";
/** M9: 订阅会话事件的投递口径（实测可用的两值之一是它）。 */
export const WAKE_APPSERVER_DELIVERY_KIND = "desktop-continuous";
export const DEFAULT_WAKE_TIMEOUT_MS = 10 * 60 * 1000;
export const WAKE_REPORT_MAX_CHARS = 4000;
const STDOUT_KEEP_CHARS = 64 * 1024;
const STDERR_KEEP_CHARS = 2000;
const SESSION_STOP_TIMEOUT_MS = 5000;
/** M11 P2：bg 会话的轮询间隔（`claude agents --json` 单次 ~0.6s，3s 足够宽）。 */
export const CLAUDE_BG_POLL_MS = 3000;
/** M11 P2：registry 采样失败的容忍度——连续这么多次以内继续等，再超出就 wake-failed 收尾。 */
const CLAUDE_BG_SAMPLE_FAIL_LIMIT = 5;
/** M11 P2：launcher stdout 里的后台会话短 id（实测 `backgrounded · <8位id>`，中点分隔）。 */
const CLAUDE_BG_SHORT_ID_PATTERN = /backgrounded\s*[·•\u00B7]\s*([0-9a-fA-F]{8})/;
/** M11 P2：transcript 可能仍在写入，读失败等一小拍再试一次。 */
const CLAUDE_TRANSCRIPT_RETRY_DELAY_MS = 100;
/** M11 P2：transcript 直拼未命中时的兜底遍历目录数上限（防御异常大的 projects 树）。 */
const CLAUDE_TRANSCRIPT_WALK_LIMIT = 200;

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
  // 未知取值退回默认通道：宁可走 M8 的老路，也不要因为一个拼错的开关就静默关掉唤醒。
  const channel = WAKE_CHANNELS.includes(rawChannel) ? rawChannel : DEFAULT_WAKE_CHANNEL;
  // generic 通道的 command/args 数组与 dsh 通道的 dshBridge 段都只能配在 wake.json 里（env 表达不了）：
  // env 声明这两个通道即配置无效，按"配置坏了关闭唤醒"的口径返回 null，而不是留下一个永远起不来的半截 spec。
  if (channel === "generic" || channel === "dsh") return null;
  return {
    node,
    cli,
    cwd,
    channel,
    generic: null,
    dshBridge: null,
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
    // 通道先定，再按通道校验必填项（未知取值退回默认通道：宁可走 M8 的老路，也不静默关掉唤醒）。
    const channel = WAKE_CHANNELS.includes(raw.channel) ? raw.channel : DEFAULT_WAKE_CHANNEL;
    const rawMode = typeof raw.mode === "string" ? raw.mode.toLowerCase() : "";
    const timeout = Number(raw.timeoutMs);
    const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? Math.round(timeout) : DEFAULT_WAKE_TIMEOUT_MS;
    // generic 通道：generic.command 与非空 generic.args（元素全为字符串）必须存在，cwd 照旧必填，
    // cli 字段对它无意义（不要求）。缺一门就视为 wake.json 无效（返回 null，唤醒关闭）。
    let generic = null;
    let dshBridge = null;
    if (channel === "generic") {
      const section = raw.generic !== null && typeof raw.generic === "object" && !Array.isArray(raw.generic) ? raw.generic : null;
      const command = section !== null && typeof section.command === "string" && section.command.trim() !== "" ? section.command.trim() : null;
      const args =
        section !== null &&
        Array.isArray(section.args) &&
        section.args.length > 0 &&
        section.args.every((entry) => typeof entry === "string")
          ? section.args
          : null;
      if (command === null || args === null || cwd === null) return null;
      generic = {
        command,
        args,
        env: section.env !== null && typeof section.env === "object" && !Array.isArray(section.env) ? { ...section.env } : null,
        resultType: typeof section.resultType === "string" && section.resultType.trim() !== "" ? section.resultType.trim() : "final",
        textField: typeof section.textField === "string" && section.textField.trim() !== "" ? section.textField.trim() : "text",
      };
    } else if (channel === "dsh") {
      // dsh 通道（M12 v2）：dshBridge.bridgeStateFile 必填（伴生桥的发现文件 bridge.json，
      // 里面有 {url, token}，url 的端口随 DSH 应用启动变化所以必须每请求现读）；缺了就视为
      // wake.json 无效（返回 null，唤醒关闭——"配置坏了保持现状"口径）；cli/cwd 字段对它无意义
      // （不要求）。
      const section = raw.dshBridge !== null && typeof raw.dshBridge === "object" && !Array.isArray(raw.dshBridge) ? raw.dshBridge : null;
      const bridgeStateFile =
        section !== null && typeof section.bridgeStateFile === "string" && section.bridgeStateFile.trim() !== ""
          ? section.bridgeStateFile.trim()
          : null;
      if (bridgeStateFile === null) return null;
      // 可选 workspace / permission（2026-12-11 定稿）：非空字符串才带上（缺席/空白 = 不带键，
      // 桥按自己的默认工作区与默认完全权限档处理）；permission 的默认值在使用侧补
      // （DSH_DEFAULT_PERMISSION），不在解析侧填 —— spec 里 null 就是"没配"。
      const workspace = typeof section.workspace === "string" && section.workspace.trim() !== "" ? section.workspace.trim() : null;
      const permission = typeof section.permission === "string" && section.permission.trim() !== "" ? section.permission.trim() : null;
      dshBridge = { bridgeStateFile, workspace, permission };
    } else if (cli === null || cwd === null) {
      return null;
    }
    return {
      node: typeof raw.node === "string" && raw.node.trim() !== "" ? raw.node.trim() : process.execPath,
      cli,
      cwd,
      channel,
      generic,
      dshBridge,
      mode: WAKE_MODES.includes(rawMode) ? rawMode : null,
      // 会话续聊（PLAN §6.2 运期第二期定稿，默认关）：wake.json cli 段可选 "resume": true。
      // 只有 cli 通道读它；其余通道配了也不生效。缺席/非 true 都是无 —— 不配 = M8 行为逐字不变。
      resume: raw.resume === true,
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

/**
 * cli 通道（`--json`）结果里的 session id：与 parseWakeResponse 同一套提取手法 —— pretty JSON
 * 不按行解析，正则取**最后一个** `"sessionId": "…"` 值再反转义。会话续聊（wake.json cli 段
 * `resume: true`）用它记下上一成功回合的会话；字段缺席/空串 → null（调用方保持无会话态，
 * 下一条照旧 `-p` 开新会话，不猜）。
 */
export function parseWakeSessionId(stdout) {
  const text = String(stdout ?? "");
  const pattern = /"sessionId"\s*:\s*"((?:[^"\\]|\\.)*)"/gu;
  let captured = null;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) captured = match[1];
  if (captured === null) return null;
  try {
    const parsed = JSON.parse('"' + captured + '"');
    return typeof parsed === "string" && parsed !== "" ? parsed : null;
  } catch {
    return captured;
  }
}

/** `{ "a": "}" }` → the index of the `}` that closes the `{` at `start`, or -1. Strings are skipped. */
function balancedJsonEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Whole-string JSON.parse first; on failure the last balanced `{...}` that still parses wins
 * (same tolerance idea as parseWakeResponse). Only objects count — claude's result line is one.
 */
function lastBalancedJsonObject(text) {
  try {
    const direct = JSON.parse(text);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) return direct;
  } catch {
    /* fall through to the balanced-brace scan */
  }
  let last = null;
  for (let i = text.indexOf("{"); i !== -1; i = text.indexOf("{", i + 1)) {
    const end = balancedJsonEnd(text, i);
    if (end === -1) continue;
    try {
      const parsed = JSON.parse(text.slice(i, end + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) last = parsed;
    } catch {
      /* not JSON, keep looking */
    }
  }
  return last;
}

/**
 * claude 无头输出（`claude -p X --output-format json`）→ `{ ok:true, text, sessionId }` 或
 * `{ ok:false, reason }`。stderr 永不参与判定（实测恒有一行 unrecognized_model 告警，是噪音）。
 */
function parseClaudeOutput(stdout) {
  const parsed = lastBalancedJsonObject(String(stdout ?? ""));
  if (parsed === null) return { ok: false, reason: "stdout was not a JSON object" };
  if (parsed.subtype !== "success") {
    return { ok: false, reason: `subtype is ${typeof parsed.subtype === "string" ? parsed.subtype : "missing"}` };
  }
  if (parsed.is_error === true) return { ok: false, reason: "is_error" };
  const result = parsed.result;
  if (typeof result !== "string" || result === "") return { ok: false, reason: "result is empty or missing" };
  const sessionId = typeof parsed.session_id === "string" && parsed.session_id !== "" ? parsed.session_id : null;
  return { ok: true, text: result, sessionId };
}

/** 白名单选中项 → claude 的 `--model` 值：modelKey 第一个 "/" 之后的部分（`claude/haiku` → `haiku`）。 */
function claudeModelId(selection) {
  const key = modelKey(selection);
  if (typeof key !== "string") return null;
  const slash = key.indexOf("/");
  return slash > 0 && slash < key.length - 1 ? key.slice(slash + 1) : null;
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
 * M11 P2：在 projects 根目录下定位 `<sessionId>.jsonl`（sessionId 首段=shortId，零依赖直接读文件）。
 * 先按一级子目录直拼（实测的存放形状），全没命中再做有界遍历兜底。目录不存在/找不到 → null。
 */
function findClaudeTranscriptFile(projectsRoot, sessionId) {
  const fileName = `${sessionId}.jsonl`;
  let entries;
  try {
    entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const direct = path.join(projectsRoot, entry.name, fileName);
    try {
      fs.statSync(direct);
      return direct;
    } catch {
      dirs.push(path.join(projectsRoot, entry.name));
    }
  }
  const stack = dirs;
  let visited = 0;
  while (stack.length > 0 && visited < CLAUDE_TRANSCRIPT_WALK_LIMIT) {
    const dir = stack.shift();
    visited += 1;
    let sub;
    try {
      sub = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of sub) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name === fileName) return full;
    }
  }
  return null;
}

/**
 * transcript 逐行扫：取最后一条 type==="assistant" 且带非空 text 块的 `text`。
 * 该条若带 isApiErrorMessage===true 或有 error 字段 → isError（synthetic 错误文案，必须按失败处理，
 * 不能当回答 —— 实测如 "Not logged in · Please run /login"）。
 */
function parseClaudeTranscript(raw) {
  let text = null;
  let isError = false;
  for (const line of String(raw).split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue; // 半行/写坏的一行跳过
    }
    if (!entry || typeof entry !== "object" || entry.type !== "assistant") continue;
    const message = entry.message && typeof entry.message === "object" ? entry.message : null;
    const blocks =
      message !== null && Array.isArray(message.content)
        ? message.content
        : Array.isArray(entry.content)
          ? entry.content
          : [];
    const joined = blocks
      .map((block) => (block && typeof block === "object" && block.type === "text" && typeof block.text === "string" ? block.text : ""))
      .filter((part) => part.trim() !== "")
      .join("\n");
    if (joined.trim() === "") continue;
    text = joined;
    isError = entry.isApiErrorMessage === true || entry.error != null || (message !== null && message.error != null);
  }
  return text === null ? { found: false } : { found: true, text, isError };
}

/**
 * M11 P2：done/blocked 的回答与错误文案都从 transcript 取。文件可能仍在写入：读失败等一小拍
 * 重试一次；目录不存在/找不到文件按 not found 处理（调用方按 bad-output 收尾）。
 */
async function readClaudeTranscriptAnswer(projectsRoot, sessionId) {
  const file = findClaudeTranscriptFile(projectsRoot, sessionId);
  if (file === null) return { found: false };
  let raw = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      raw = fs.readFileSync(file, "utf8");
      break;
    } catch {
      if (attempt === 0) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, CLAUDE_TRANSCRIPT_RETRY_DELAY_MS);
          if (typeof t?.unref === "function") t.unref();
        });
      }
    }
  }
  if (raw === null) return { found: false };
  return parseClaudeTranscript(raw);
}

/**
 * generic 通道的无头输出解析（close 后）：stdout 按行 JSON.parse（坏行/非 JSON 前缀行跳过，
 * 不因此失败），取**最后一条** `type === resultType`（默认 "final"）的行：
 *   - 该行 reason 为对象且 reason.kind === "error" → 失败（generic-error，message 取
 *     reason.error.message，其次 reason.error.code，再退默认文案）；
 *   - 否则取 line[textField]（默认 "text"）的非空字符串当回答（sessionId 随行回给调用方）；
 *   - 一条匹配行都没有 / text 空或缺 → bad-output。
 */
function parseGenericOutput(stdout, generic) {
  const resultType = typeof generic?.resultType === "string" && generic.resultType !== "" ? generic.resultType : "final";
  const textField = typeof generic?.textField === "string" && generic.textField !== "" ? generic.textField : "text";
  let matched = null;
  for (const line of String(stdout ?? "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue; // 非 JSON 前缀行/半行：跳过即可
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (entry.type !== resultType) continue;
    matched = entry;
  }
  if (matched === null) return { ok: false, code: "bad-output", message: `stdout had no "${resultType}" line` };
  const reason = matched.reason;
  if (reason !== null && typeof reason === "object" && reason.kind === "error") {
    const error = reason.error !== null && typeof reason.error === "object" ? reason.error : null;
    const message =
      error !== null && error.message != null
        ? String(error.message)
        : error !== null && error.code != null
          ? String(error.code)
          : "generic CLI reported an error";
    return { ok: false, code: "generic-error", message };
  }
  const text = matched[textField];
  if (typeof text !== "string" || text === "") {
    return { ok: false, code: "bad-output", message: `the "${resultType}" line has no "${textField}" text` };
  }
  const sessionId = typeof matched.sessionId === "string" && matched.sessionId !== "" ? matched.sessionId : null;
  return { ok: true, text, sessionId };
}

/**
 * Serial wake runner. One attempt at a time, one attempt per taskId, cancel stops the work.
 *
 * channel `cli`       — one child per task (`zcode -p …`), M8 behaviour, unchanged unless the
 *                        wake.json cli section opts into session resume (`resume: true`, default
 *                        off): the first task still opens a fresh `-p` session, and once a task
 *                        finishes successfully its sessionId is kept so later tasks append
 *                        `--resume <sessionId>` (same discard rules as the claude channel).
 * channel `appserver` — one long-lived `zcode app-server --stdio` child; each task is a turn in
 *                        the same session, so task 2 continues the conversation of task 1.
 * channel `generic`   — one child per task driven by spec.generic (command + args with
 *                        {instruction}/{title} placeholders); NDJSON result line → report.
 * channel `dsh`       — no child at all: tasks are injected into the local DSH desktop app through
 *                        the in-process companion bridge (dsh-bridge/) by POSTing to the url in its
 *                        bridge.json discovery file; the session is the app's and natively visible,
 *                        so dshSessionId survives timeout/cancel. With a dshSessionLedger seam the
 *                        resume handle comes from the ledger per (workspace, permission) instead of
 *                        the in-memory slot (member-side restart keeps the conversation).
 *
 * @param {object} [options]
 * @param {null | { node: string, cli: string, cwd: string, channel?: string, generic?: object,
 *                  dshBridge?: object, model?: object, providerConfig?: string, resume?: boolean,
 *                  timeoutMs: number, env: object }} [options.spec]
 * @param {Function} [options.spawnImpl] injected for tests; defaults to node:child_process spawn.
 * @param {Function} [options.clientFactory] injected for tests; defaults to createAppServerClient.
 * @param {Function} [options.dshFetchImpl] injected for tests (dsh channel); defaults to global fetch.
 * @param {null | { find: (workspace: string|null, permission: string) => {sessionId: string}|null,
 *                  record: (workspace: string|null, permission: string, sessionId: string) => void,
 *                  clear: (workspace: string|null, permission: string) => void }} [options.dshSessionLedger]
 *        dsh 通道的会话台账缝（运期第三期 v2，见文件头「dsh 通道的会话台账缝」）。三法齐备才认作
 *        缝；不配 = dsh 通道维持既有单槽内存语义逐字不变。钩子允许抛错：异常吞掉 + log 一行。
 * @param {(line: string) => void} [options.log]
 * @param {() => number} [options.now]
 * @param {string} [options.claudeProjectsRoot] injected for tests; defaults to <homedir>/.claude/projects.
 * @param {number} [options.pollMs] injected for tests; defaults to CLAUDE_BG_POLL_MS.
 */
export function createWakeRunner({
  spec: initialSpec = null,
  configFile = null,
  stateDir = null,
  configReloadMs = 1000,
  spawnImpl = spawnChild,
  clientFactory = createAppServerClient,
  // M12：dsh 通道的 fetch 注入点（测试用假回环 API；生产不传即用全局 fetch）。
  dshFetchImpl = null,
  // 运期第三期 v2：dsh 会话台账缝（find/record/clear 三法齐备才认；不配 = 既有单槽内存语义
  // 逐字不变）。钩子允许抛错：异常吞掉 + log 一行，台账永不阻断唤醒。落盘实现由 wg-runtime
  // 传入（<stateDir>/dsh-session-ledger.json），leader 侧同构实例 —— wake 关闭时零 IO。
  dshSessionLedger = null,
  log = () => {},
  now = Date.now,
  // M11 P2：claude transcript 的 projects 根目录。生产默认 <homedir>/.claude/projects（共享真配置），
  // 测试注入 mkdtemp 目录——否则单测就得碰真实 ~/.claude。
  claudeProjectsRoot = null,
  // M11 P2：bg 轮询间隔，生产 3000ms；测试给毫秒级，不然一条用例要等好几个 3 秒。
  pollMs = CLAUDE_BG_POLL_MS,
} = {}) {
  let spec = initialSpec;
  // stateDir 是"成员本机"的属性，不随 wake.json 的改动而变：热加载重建 spec 时必须带回去，
  // 否则子进程身份隔离（wake-child + 临时端口）会静默失效 —— M10 实测过的坑。
  const specStateDir = stateDir ?? (initialSpec && typeof initialSpec.stateDir === "string" ? initialSpec.stateDir : null);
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
        spec = { ...parsed, ...(specStateDir !== null ? { stateDir: specStateDir } : {}) };
        fileMtime = stat.mtimeMs;
      }
    } catch {
      /* 文件还没写/已被删：保持当前 spec */
    }
  }

  function isEnabled() {
    refreshSpec();
    if (!spec) return false;
    // dsh 通道认 dshBridge.bridgeStateFile（spec.cli/spec.cwd 对它无意义；热加载后的
    // spec 一定过了 readWakeSpecFile 的通道校验，这里再兜一次底防直接构造的坏 spec）。
    if (currentChannel() === "dsh") {
      const bridge = spec.dshBridge;
      return Boolean(bridge !== null && typeof bridge === "object" && typeof bridge.bridgeStateFile === "string" && bridge.bridgeStateFile !== "");
    }
    if (typeof spec.cwd !== "string") return false;
    // generic 通道认 generic.command + generic.args，不认 spec.cli（cli 字段对它无意义）。
    if (currentChannel() === "generic") {
      const generic = spec.generic;
      return Boolean(
        generic &&
          typeof generic.command === "string" &&
          generic.command !== "" &&
          Array.isArray(generic.args) &&
          generic.args.length > 0,
      );
    }
    return typeof spec.cli === "string";
  }

  function currentChannel() {
    refreshSpec();
    // spec 里的 channel 已经在 readWakeConfig/readWakeSpecFile 过过白名单；这里再兜一次底，
    // 直接构造的 spec 拼错通道时退回默认（宁可走老路，也不静默关掉唤醒）。
    return WAKE_CHANNELS.includes(spec?.channel) ? spec.channel : DEFAULT_WAKE_CHANNEL;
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
  // M10.1：attempted = "这条任务不会再跑"（回合真正开跑过，或起跑前失败重试到上限）。
  // failures 只数起跑前的失败（spawn/建会话/订阅），到 WAKE_ATTEMPT_LIMIT 就进 attempted。
  const attempted = new Set();
  const failures = new Map();
  let lastAt = null;
  let lastCode = null;

  // app-server 通道的状态：一个进程、一个会话、一个正在等的回合。
  let client = null;
  let sessionId = null;
  let currentTurn = null;
  // claude 通道的状态：只有上次成功收尾的 session_id 才留在这里续聊（--resume）；
  // 异常收尾（坏输出/超时/打断）一律置 null，下一条任务开新会话（M10.1 同款语义）。
  let claudeSessionId = null;
  // cli 通道的续聊态（wake.json cli 段 resume:true 才启用，默认关）：只有成功收尾的回合才把
  // 结果里的 session id 留在这里（后续任务 --resume 用）；丢弃规则与 claude 通道同款 ——
  // 坏输出/超时/打断/spawn 失败一律置 null，下一条任务重新 -p 开新会话。correction 重跑属
  // 成功路径的延续：上一回合成功收尾则续聊态在，新回合带 --resume 重跑同一会话。
  let cliSessionId = null;
  // dsh 通道的状态：上次注入成功的会话 id（M12 v2：不再有 runner 单例 —— 桥的地址/凭据在
  // bridge.json 里，每次唤醒现读）。会话归 DSH 应用管（本进程无进程可杀），连接类失败丢弃 id，
  // 超时/打断/受理后的失败保留（注入的会话稍后仍可能完成并复命）。
  // 配了台账缝时这个单槽降级为 stats().hasSession 的镜像（真正的续聊手柄每拍从台账 find 取）。
  let dshSessionId = null;
  // 运期第三期 v2：台账缝。三法齐备才认作缝（容忍半截注入对象 —— 宁可走旧内存语义也不在
  // 唤醒路径上炸）。不配 = startDshTask 的行为与 M12 v2 现状逐字相同。
  const dshLedger =
    dshSessionLedger !== null &&
    typeof dshSessionLedger === "object" &&
    typeof dshSessionLedger.find === "function" &&
    typeof dshSessionLedger.record === "function" &&
    typeof dshSessionLedger.clear === "function"
      ? dshSessionLedger
      : null;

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
    // claude.exe 不认任何 ZCODE_* 变量（无意义）；ZCode 的两条通道照旧。
    const claude = currentChannel() === "claude";
    const provider = claude ? null : providerConfigPathFor(spec.cli);
    const env = { ...base, [WAKE_DEPTH_ENV]: "1" };
    // claude 通道剥两类前缀 + 一个整键，剥完**不回填**（其余通道逐字不动）：
    //   1. 剥 ANTHROPIC_*：成员进程由 Claude Desktop 拉起时，env 里是 Desktop 注入的自己 Cowork
    //      网关凭据（BASE_URL/AUTH_TOKEN/…），而 headless claude 的 env 优先级高于共享配置目录
    //      settings.json 的 env 块（那里才存着本机能用的凭据）——不剥就会拿着 Desktop 的会话
    //      凭据去打网关 → authentication_failed。剥掉后 claude 回落 settings.json。
    //   2. 剥 CLAUDE_CODE_*：Desktop 会话注入的功能性标记，子进程是全新 headless 会话，不该继承。
    //   3. 剥 CLAUDE_CONFIG_DIR 且**不回填**：该变量一旦被设置（哪怕指回 <homedir>/.claude 本身），
    //      claude 就把整个配置根迁到那个目录——配置文件从 ~/.claude.json 变成 <该目录>/.claude.json
    //      （那里没有 → 全新状态 → 目录未信任、未登录；上一轮"钉死回填 <homedir>/.claude"真机
    //      复测即踩此坑）。不设才走默认解析：~/.claude.json（有登录态、有 D:/DS-Harness 的信任
    //      记录）+ ~/.claude/settings.json 的 env 块（有网关凭据），与干净终端直跑完全一致。
    // 前缀/键名匹配不分大小写（Windows 的 env 键大小写不敏感）。
    if (claude) {
      for (const key of Object.keys(env)) {
        if (/^anthropic_/i.test(key) || /^claude_code_/i.test(key) || /^claude_config_dir$/i.test(key)) delete env[key];
      }
    }
    // 隔离双开：唤醒出来的会话里，客户端会照自己的 MCP 配置再起一个 lan-peer-mcp。若它沿用
    // 成员的身份目录，就会以同一个 instanceId 去拉同一个任务。给它一套一次性身份 + 临时端口，
    // 那个实例于是没有组、也接不到活，真正的复命只走本进程。claude 子进程实测也会按
    // ~/.claude.json 的 MCP 配置拉起内层实例，这层护栏对它同样生效。
    if (typeof spec.stateDir === "string" && spec.stateDir !== "") {
      env.LAN_PEER_MCP_STATE_DIR = path.join(spec.stateDir, WAKE_CHILD_STATE_DIR_NAME);
      env.LAN_PEER_MCP_PORT = "0";
    }
    if (provider !== null) {
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = provider;
      env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE = provider;
    }
    // app-server 只有内置账号 provider；个人 provider（真正能跑模型的那些）要靠这份文件登记。
    if (!claude && typeof spec.providerConfig === "string" && spec.providerConfig !== "") {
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

  // --- channel: cli (M8；resume:true 时叠加会话续聊，见 PLAN §6.2 运期第二期定稿) ---

  function startCliTask(task) {
    const taskId = task.taskId;
    const instruction = instructionFor(task);
    const timeoutMs = timeoutFor();
    // 续聊开关只在起跑这刻读一次（热加载换 spec 不改已经在跑的这回合）。默认关：spec.resume
    // 不是 true 时，下面所有分支要么不执行、要么置一个恒为 null 的值 —— M8 行为逐字不变。
    const resumeOn = spec.resume === true;

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        resolve(settle({ taskId, outcome, timer }));
      };

      // 丢弃规则（与 claude 通道同款）：只有成功收尾才保留续聊态。bad-output / 超时（子进程
      // 被杀，会话状态不可信）/ 打断（cancel，走 inflight.kill）/ spawn 失败一律丢弃，下一条
      // 任务重新 -p 开新会话；correction 重跑属成功路径的延续，续聊态不受影响。
      let killed = false;
      const dropCliSession = () => {
        cliSessionId = null;
      };

      // 续聊态在手才追加 --resume <sessionId>（旗标名来自 zcode 0.18.x 的 --help/-p --help）；
      // 没配 resume、或上一回合没有成功收尾，args 与 M8 现状逐字一致。
      const args = argsFor(instruction);
      if (resumeOn && typeof cliSessionId === "string" && cliSessionId !== "") args.push("--resume", cliSessionId);

      let child = null;
      try {
        child = spawnImpl(spec.node, args, {
          cwd: spec.cwd,
          env: envFor(),
          // stdin 关掉：CLI 收到 EOF 就自然收尾；stdout/stderr 只管道读取，绝不继承到我们这边。
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        // 起跑前失败：token 没烧，允许重试（上限见 WAKE_ATTEMPT_LIMIT）；续聊态一并丢弃。
        dropCliSession();
        finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err), retryable: true });
        return;
      }

      inflight.set(taskId, {
        channel: currentChannel(),
        kill: () => {
          // 打断（cancel / wakeTick 收手旧回合）：kill 之后迟到的 close 不许把会话复活回来，
          // 续聊态先丢（与 claude 续聊路径的 killed 语义一致）。
          killed = true;
          dropCliSession();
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
      child.on("error", (err) => {
        // spawn 失败（异步 ENOENT 等）：同一丢弃口径。killed 的回合例外 —— 它在 kill 时已经
        // 丢过了，迟到的 error 不许冲掉之后新回合刚存下的续聊态。
        if (!killed) dropCliSession();
        finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err), retryable: true });
      });
      child.on("close", (code) => {
        // 子进程真的跑过了：这条任务从此不会再跑（无论结果好坏）。
        attempted.add(taskId);
        const text = parseWakeResponse(stdout);
        if (text === null) {
          // 坏输出：会话状态不可信，续聊态丢弃。被杀的回合在 kill 时已丢过，迟到的 close
          // 不许再动共享的续聊态（旧回合的坏收尾不得冲掉新回合刚存下的会话）。
          if (!killed) dropCliSession();
          const detail = stderr.trim() === "" ? "" : `: ${stderr.trim().slice(-300)}`;
          finish({ ok: false, code: "bad-output", message: `exit ${code}${detail}` });
          return;
        }
        // 成功收尾：记下本回合的 session id 供下一条续聊；killed 之后迟到的 close 不许复活会话。
        if (resumeOn && !killed) {
          const nextId = parseWakeSessionId(stdout);
          if (nextId !== null) cliSessionId = nextId;
        }
        finish({ ok: true, text: text.slice(0, WAKE_REPORT_MAX_CHARS) });
      });

      timer = setTimeout(() => {
        attempted.add(taskId);
        // 超时：子进程被杀，会话状态不可信 —— 续聊态一并丢弃（killed 挡住迟到的 close）。
        killed = true;
        dropCliSession();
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

  // --- channel: generic（配置驱动的通用无头 CLI，PLAN §6.6「P2」之后） ---

  /**
   * generic.args 的占位符替换：{instruction} → 任务指令，{title} → 任务标题（无标题退回 taskId）。
   * 每个数组元素逐个做整串替换（占位符嵌在更长一段里同样生效），不带占位符的元素原样保留。
   */
  function genericArgsFor(instruction, task) {
    const args = Array.isArray(spec.generic?.args) ? spec.generic.args : [];
    const title = typeof task.title === "string" && task.title.trim() !== "" ? task.title : String(task.taskId ?? "");
    return args.map((arg) => String(arg).split("{instruction}").join(instruction).split("{title}").join(title));
  }

  /**
   * generic 通道：每条任务一个新进程（V1 不做会话续聊，sessionId 只随结果回给调用方）。
   * 启动/attempted/超时/cancel 口径与 cli 通道一致：spawn generic.command（直接 spawn，不套
   * spec.node 前缀），env = envFor() 再浅合并 generic.env（后者优先），stdio 只管道累积；
   * spawn 抛错不记 attempted（可重试），close 记。
   */
  function startGenericTask(task) {
    const taskId = task.taskId;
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
      const generic = spec.generic && typeof spec.generic === "object" ? spec.generic : {};
      const genericEnv = generic.env && typeof generic.env === "object" ? generic.env : {};
      try {
        child = spawnImpl(generic.command, genericArgsFor(instruction, task), {
          cwd: spec.cwd,
          env: { ...envFor(), ...genericEnv },
          // stdin 关掉：CLI 收到 EOF 就自然收尾；stdout/stderr 只管道读取，绝不继承到我们这边。
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        // 起跑前失败：token 没烧，允许重试（上限见 WAKE_ATTEMPT_LIMIT）。
        finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err), retryable: true });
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
      child.on("error", (err) => finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err), retryable: true }));
      child.on("close", (code) => {
        // 子进程真的跑过了：这条任务从此不会再跑（无论结果好坏）——与 cli 通道同口径。
        attempted.add(taskId);
        const parsed = parseGenericOutput(stdout, generic);
        if (parsed.ok !== true) {
          if (parsed.code === "generic-error") {
            finish({ ok: false, code: "generic-error", message: parsed.message });
            return;
          }
          const detail = stderr.trim() === "" ? "" : `: ${stderr.trim().slice(-300)}`;
          finish({ ok: false, code: "bad-output", message: `exit ${code}${detail}: ${parsed.message}` });
          return;
        }
        finish({ ok: true, text: parsed.text.slice(0, WAKE_REPORT_MAX_CHARS), sessionId: parsed.sessionId });
      });

      timer = setTimeout(() => {
        attempted.add(taskId);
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

  // --- channel: claude (M11, PLAN §6.6「CLI 通道定稿」+「P2：后台会话模式定稿」) ---

  /** transcript 根目录：测试可注入，生产默认 <homedir>/.claude/projects（与真机共享一套 transcript）。 */
  function claudeProjectsRootFor() {
    return typeof claudeProjectsRoot === "string" && claudeProjectsRoot !== ""
      ? claudeProjectsRoot
      : path.join(os.homedir(), ".claude", "projects");
  }

  /**
   * claude.exe 续聊回合（P2 的 B 路径）的命令行。基础 flags 之后按定稿顺序可选追加：
   * `--model`（白名单选中时，取 modelKey 第一个 "/" 之后的部分）、
   * `--resume`（runner 手里还留着上次成功收尾的 session_id 时）、
   * `--name`（任务标题非空时，列表可读性）。
   */
  function claudeArgsFor(instruction, task) {
    const args = ["-p", instruction, "--output-format", "json", "--permission-prompts", "none"];
    const picked = selectionFor(task);
    const selection = picked.ok === true ? picked.selection : null;
    const modelId = claudeModelId(selection);
    if (modelId !== null) args.push("--model", modelId);
    if (typeof claudeSessionId === "string" && claudeSessionId !== "") args.push("--resume", claudeSessionId);
    if (typeof task.title === "string" && task.title.trim() !== "") args.push("--name", task.title);
    return args;
  }

  /** bg 启动器（P2 的 A 路径）的 `--name` 值：任务标题非空用标题，否则退回 taskId（列表总要可读）。 */
  function claudeBgNameFor(task) {
    return typeof task.title === "string" && task.title.trim() !== "" ? task.title : String(task.taskId ?? "");
  }

  /**
   * fire-and-forget 的 `claude stop <shortId>`（P2：bg 会话不是本进程的 child，停不掉就只能请
   * claude 自己停；实测幂等，done/working 都适用）。输出只丢弃，失败只记日志 —— 不改变本次收尾。
   */
  function claudeStop(shortId, why) {
    try {
      const child = spawnImpl(spec.cli, ["stop", shortId], {
        cwd: spec.cwd,
        env: envFor(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.on("error", (err) => log(`claude stop(${why}) failed: ${err?.message ?? String(err)}`));
    } catch (err) {
      log(`claude stop(${why}) failed: ${err?.message ?? String(err)}`);
    }
  }

  /** P2 分流：手里有上次成功收尾的 session_id → 续聊（B 路径）；没有 → bg 起会话（A 路径）。 */
  function startClaudeTask(task) {
    return typeof claudeSessionId === "string" && claudeSessionId !== "" ? startClaudeResumeTask(task) : startClaudeBgTask(task);
  }

  /** B 路径（0.0.12 现状，逐字保留）：`-p --resume --output-format json`，parseClaudeOutput 判定。 */
  function startClaudeResumeTask(task) {
    const taskId = task.taskId;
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
        // claude.exe 是原生 PE（366MB，无 node 入口）：直接 spawn spec.cli，不套 spec.node 前缀。
        child = spawnImpl(spec.cli, claudeArgsFor(instruction, task), {
          cwd: spec.cwd,
          env: envFor(),
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        // 起跑前失败：token 没烧，允许重试（上限见 WAKE_ATTEMPT_LIMIT）。
        finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err), retryable: true });
        return;
      }

      // kill（cancel/超时）之后迟到的 close 不许把会话复活回来。
      let killed = false;
      inflight.set(taskId, {
        channel: currentChannel(),
        kill: () => {
          killed = true;
          // 异常收尾一律丢弃会话：下一条任务开新会话，旧回合的输出无处可漂。
          claudeSessionId = null;
          try {
            child.kill();
          } catch {
            /* already gone */
          }
        },
      });
      let stdout = "";
      // stderr 只累积成日志候选，绝不参与成败判定（实测恒有一行 unrecognized_model 告警）。
      let stderr = "";
      child.stdout?.on("data", (chunk) => {
        stdout = (stdout + String(chunk)).slice(-STDOUT_KEEP_CHARS);
      });
      child.stderr?.on("data", (chunk) => {
        stderr = (stderr + String(chunk)).slice(-STDERR_KEEP_CHARS);
      });
      child.on("error", (err) => finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err), retryable: true }));
      child.on("close", (code) => {
        // 子进程真的跑过了：这条任务从此不会再跑（无论结果好坏）。
        attempted.add(taskId);
        const parsed = parseClaudeOutput(stdout);
        if (parsed.ok !== true) {
          claudeSessionId = null;
          if (stderr.trim() !== "") log(`claude stderr: ${stderr.trim().slice(-300)}`);
          finish({ ok: false, code: "bad-output", message: `exit ${code}: ${parsed.reason}` });
          return;
        }
        if (!killed) claudeSessionId = parsed.sessionId;
        finish({ ok: true, text: parsed.text.slice(0, WAKE_REPORT_MAX_CHARS), sessionId: parsed.sessionId });
      });

      timer = setTimeout(() => {
        attempted.add(taskId);
        killed = true;
        claudeSessionId = null;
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

  /**
   * A 路径（P2）：`--bg` 起后台会话 → 从 stdout 提取 shortId → 每 pollMs 轮询
   * `claude agents --json` → done 后从 transcript 取回答并 `claude stop`。
   * launcher 交出 shortId 之后的失败都是终局（指令已受理，token 可能已烧，不重试）；
   * 唯独 launcher 自己没受理指令（workspace-untrusted）不进 attempted，leader 可以重派。
   */
  function startClaudeBgTask(task) {
    const taskId = task.taskId;
    const instruction = instructionFor(task);
    const timeoutMs = timeoutFor();
    const name = claudeBgNameFor(task);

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
        // claude.exe 是原生 PE：直接 spawn spec.cli。--permission-prompts none 两条路径都带；
        // --dangerously-skip-permissions 绝不使用（有未接受的免责声明门槛）。
        child = spawnImpl(spec.cli, ["--bg", instruction, "--permission-prompts", "none", "--name", name], {
          cwd: spec.cwd,
          env: envFor(),
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        // 起跑前失败：token 没烧，允许重试（上限见 WAKE_ATTEMPT_LIMIT）。
        finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err), retryable: true });
        return;
      }

      // bg 会话不是本进程的 child（launcher 一退出句柄就没了），cancel/超时不能 child.kill，
      // 只能让 claude 自己 stop —— kill 语义见 inflight 与下面的截止定时器。
      let shortId = null;
      inflight.set(taskId, {
        channel: currentChannel(),
        kill: () => {
          if (shortId !== null) claudeStop(shortId, "cancelled");
          // 异常收尾一律丢弃会话：下一条任务重新 --bg 开新会话。
          claudeSessionId = null;
          finish({ ok: false, code: "wake-cancelled" });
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
      child.on("error", (err) => finish({ ok: false, code: "spawn-failed", message: err?.message ?? String(err), retryable: true }));
      child.on("close", () => {
        const match = CLAUDE_BG_SHORT_ID_PATTERN.exec(stdout);
        if (match === null) {
          // 指令没被受理。未信任 cwd 需人工一次性接受：不记 attempted（连 run() 的终局记账都不进，
          // 见 run() 里的 accepted 标记），由 leader 决定要不要重派；其余按坏输出终局。
          if (/workspace not trusted/i.test(stderr)) {
            finish({ ok: false, code: "workspace-untrusted", message: stderr.trim().slice(-300), retryable: false, accepted: false });
            return;
          }
          if (stderr.trim() !== "") log(`claude bg stderr: ${stderr.trim().slice(-300)}`);
          finish({ ok: false, code: "bad-output", message: "launcher did not report a background session id", retryable: false });
          return;
        }
        // launcher 交出 shortId：指令已受理，token 从此可能开烧 —— 这条任务一生只跑一次。
        attempted.add(taskId);
        shortId = match[1];
        poll();
      });

      // 截止时间从 spawn 起算。bg 会话不归本进程管：到点也只能 claude stop。
      timer = setTimeout(() => {
        if (shortId !== null) claudeStop(shortId, "timeout");
        claudeSessionId = null;
        finish({ ok: false, code: "wake-timeout" });
      }, timeoutMs);
      if (typeof timer?.unref === "function") timer.unref();

      // ---- 轮询（P2）：按 id===shortId 在 `claude agents --json` 里找条目。env 与启动一致
      // ----（注册表按 CLAUDE_CONFIG_DIR 隔离），stdio 只管道读取。
      let seen = false;
      let sampleFailures = 0;

      const schedulePoll = () => {
        if (settled) return;
        const t = setTimeout(poll, pollMs);
        if (typeof t?.unref === "function") t.unref();
      };

      const sampleFailed = () => {
        // JSON 解不开/不是数组：容忍连续 5 次，再超出按 wake-failed 收尾并 stop。
        sampleFailures += 1;
        if (sampleFailures > CLAUDE_BG_SAMPLE_FAIL_LIMIT) {
          if (shortId !== null) claudeStop(shortId, "registry-unreadable");
          claudeSessionId = null;
          finish({
            ok: false,
            code: "wake-failed",
            message: `claude agents registry unreadable ${CLAUDE_BG_SAMPLE_FAIL_LIMIT + 1} times in a row`,
          });
          return;
        }
        schedulePoll();
      };

      const settleDone = async (entry) => {
        const sessionId = typeof entry.sessionId === "string" && entry.sessionId !== "" ? entry.sessionId : null;
        if (sessionId === null) {
          // 注册表说了 done 却没给 sessionId：transcript 无从找起，按坏输出收尾（会话仍活着，stop 掉）。
          if (shortId !== null) claudeStop(shortId, "done-without-session-id");
          claudeSessionId = null;
          finish({ ok: false, code: "bad-output", message: "registry entry reported done without a sessionId", retryable: false });
          return;
        }
        const answer = await readClaudeTranscriptAnswer(claudeProjectsRootFor(), sessionId);
        if (settled) return;
        if (answer.found !== true) {
          if (shortId !== null) claudeStop(shortId, "transcript-missing");
          claudeSessionId = null;
          finish({ ok: false, code: "bad-output", message: "the background session finished but its transcript could not be read", retryable: false });
          return;
        }
        if (answer.isError === true) {
          // done 状态但 transcript 末条助手是 synthetic 错误（如 Not logged in）：按失败收尾，不能当回答。
          if (shortId !== null) claudeStop(shortId, "synthetic-error");
          claudeSessionId = null;
          finish({ ok: false, code: "claude-blocked", message: answer.text, retryable: false });
          return;
        }
        claudeSessionId = sessionId;
        finish({ ok: true, text: answer.text.slice(0, WAKE_REPORT_MAX_CHARS), sessionId });
        // 复命之后才 stop：worker 不停会驻留（实测）；stop 的成败不影响本次结果。
        if (shortId !== null) claudeStop(shortId, "done");
      };

      const settleBlocked = async (entry) => {
        const sessionId = typeof entry.sessionId === "string" && entry.sessionId !== "" ? entry.sessionId : null;
        const answer = sessionId === null ? { found: false } : await readClaudeTranscriptAnswer(claudeProjectsRootFor(), sessionId);
        if (settled) return;
        if (shortId !== null) claudeStop(shortId, "blocked");
        claudeSessionId = null;
        finish({
          ok: false,
          code: "claude-blocked",
          message: answer.found === true ? answer.text : "background session is blocked (no readable error text)",
          retryable: false,
        });
      };

      function poll() {
        if (settled) return;
        let counted = false;
        let out = "";
        let pollChild = null;
        try {
          pollChild = spawnImpl(spec.cli, ["agents", "--json"], {
            cwd: spec.cwd,
            env: envFor(),
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (err) {
          log(`claude agents spawn failed: ${err?.message ?? String(err)}`);
          sampleFailed();
          return;
        }
        pollChild.stdout?.on("data", (chunk) => {
          out = (out + String(chunk)).slice(-STDOUT_KEEP_CHARS);
        });
        const onSample = () => {
          if (counted) return;
          counted = true;
          let entries = null;
          try {
            const parsed = JSON.parse(out);
            if (Array.isArray(parsed)) entries = parsed;
          } catch {
            /* 不是 JSON */
          }
          if (entries === null) {
            sampleFailed();
            return;
          }
          sampleFailures = 0;
          const entry = entries.find((item) => item && typeof item === "object" && item.id === shortId);
          if (entry === undefined) {
            if (seen) {
              // 见过之后又消失 = 会话已被停掉（默认列表只含存活会话）：失败收尾，id 丢弃。
              claudeSessionId = null;
              finish({ ok: false, code: "claude-stopped", message: "background session left the registry" });
              return;
            }
            // 从未见过：注册有 ~1.5s 延迟，继续等。
            schedulePoll();
            return;
          }
          seen = true;
          const state = typeof entry.state === "string" ? entry.state : "";
          if (state === "done") {
            void settleDone(entry).catch((err) => finish({ ok: false, code: "wake-failed", message: err?.message ?? String(err) }));
            return;
          }
          if (state === "blocked") {
            void settleBlocked(entry).catch((err) => finish({ ok: false, code: "wake-failed", message: err?.message ?? String(err) }));
            return;
          }
          // working（以及未知状态）：继续轮询。
          schedulePoll();
        };
        pollChild.on("error", onSample);
        pollChild.on("close", onSample);
      }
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
    // 客户端活着但子进程已经死了：先把死会话丢掉，让下面的建会话路径接手。
    // 不丢的后果 M10 实测过：每条任务都在"一发就 closed"上瞬间失败。
    if (client !== null && typeof client.stats === "function" && client.stats().closed === true) {
      dropSession("app-server died");
    }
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

  /**
   * 尽力而为地停掉服务端还在跑的回合，然后关掉这条会话。
   *
   * 次序有三条讲究：
   *   1. **同步**把 client/sessionId 让位（置空）—— 下一拍绝不能在一个"回合刚被叫停"的
   *      会话上继续发指令，旧回合的事件也不许漂进新回合（M10 实测的两个会话/串行护栏窗口）；
   *   2. stop 帧发给"临终的 client"，等它回话（≤5s）再 close —— 立刻 kill 会把还没被
   *      读走的 stop 帧一起带走（Windows 管道竞态，真桩实测）；
   *   3. 等待期间串行闸门是开着的，但 ensureSession 只会建全新 client/session，碰不到临终的那个。
   */
  function stopSession(reason) {
    if (client === null || typeof sessionId !== "string") return Promise.resolve({ ok: false, code: "no-session" });
    const doomedClient = client;
    const doomedSession = sessionId;
    client = null;
    sessionId = null;
    currentTurn = null;
    log(`wake ${reason}: stopping the app-server session`);
    return doomedClient
      .request(PROTOCOL.sessionStop, { sessionId: doomedSession }, { timeoutMs: SESSION_STOP_TIMEOUT_MS })
      .catch(() => {})
      .finally(() => {
        try {
          doomedClient.close();
        } catch {
          /* already gone */
        }
      });
  }

  function startAppServerTask(task) {
    const taskId = task.taskId;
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
          // 起跑前失败（起进程/建会话/订阅）：token 没烧，允许重试（上限见 WAKE_ATTEMPT_LIMIT）。
          finish({ ok: false, code: prepared.code, message: prepared.message ?? null, retryable: true });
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
        // 发送前一刻才记 attempted：从这一步起指令可能已经送达服务端，重跑有烧两次 token 的风险。
        attempted.add(taskId);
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

  // --- channel: dsh (M12 v2 原生继承) ---

  /**
   * 答复契约（注入侧）：任务指令一个字不改，契约段追加在指令之后 —— 告知模型走协议领取与复命，
   * 并把结论写进最后一条消息。M12 v2 起注入即收尾（桥不回传回答正文），结论由被注入的会话
   * 自己经协议 wg_report 落账 —— 这段契约就是为它写的；文案与 v1 逐字一致。
   */
  function dshPromptFor(instruction) {
    return [
      String(instruction),
      "【工作组任务 · 领取与复命契约】这条指令来自工作组任务板：先用 wg_tasks 领取你的任务清单，完成后用 wg_report 复命（带上 taskId 与结论）。",
      "你的最后一条消息的正文会作为这次唤醒的回执被读回：结果与结论都写在最后一条消息里，不要以提问或「我这就去做」收尾。",
    ].join("\n");
  }

  /**
   * 每次唤醒**现读**伴生桥的发现文件（DSH 应用端口随启动变化，缓存必拿旧端口）：
   * JSON `{url, token}`，url 必须是 http(s) 地址、token 非空。读不到/半截/坏形状 ——
   * 一律按「companion 未随 DSH 起」收口（bridge-unavailable）。
   */
  function readBridgeState() {
    const file = spec.dshBridge && typeof spec.dshBridge.bridgeStateFile === "string" ? spec.dshBridge.bridgeStateFile : "";
    if (file === "") return { ok: false };
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return { ok: false };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
    const url = typeof parsed.url === "string" ? parsed.url.trim() : "";
    const token = typeof parsed.token === "string" ? parsed.token : "";
    if (!/^https?:\/\//i.test(url) || token === "") return { ok: false };
    return { ok: true, url, token };
  }

  /**
   * dsh 通道：向本机 DSH 桌面应用的伴生桥注入一条任务。
   *
   * 流程：现读 bridge.json → POST <url>（头带 x-bridge-token，body {prompt: 指令+契约,
   * sessionId: 续聊手柄若有, workspace: wake.json dshBridge.workspace 若配,
   * permission: 配的档位名或缺省完全权限}）→ 200/202 且 ok:true 即受理：记 attempted、
   * 记会话手柄、finish ok（真实结论由被注入的会话自己 wg_report）。失败映射：
   *   · 读不到发现文件 / 连接失败 / 404（路由没挂上）→ bridge-unavailable（retryable:true，
   *     companion 未随 DSH 起；不记 attempted；无缝时丢弃旧会话 id —— 起跑都没起来，旧会话不
   *     值得信；有缝时台账与镜像都不动 —— DSH 盘上会话持久存在，这正是跨重启续聊的依据）；
   *   · 403 → bridge-forbidden（token 错，终局；accepted:false —— 指令没被受理，leader 重派
   *     还能再跑）；
   *   · 其余应答（400/5xx/坏 JSON/ok:false）→ bridge-error（终局；accepted:false 同上）。
   *     有缝且被拒的是续聊路径（sessionBefore 在手）：先 clear 该组合再就地重建一次 —— 新建
   *     路径（workspace 同样适用）同指令重注入，重建成功走 ok 回执路径并 record，重建再败才
   *     终局（detail 取重建那次）；新建路径遭 bridge-error 照现状终局、不重建。
   * 会话不归本进程管，无 kill：超时/取消只是 finish 放弃等待，台账不动（注入是否已送达未知，
   * 按「任务一生只跑一次」记账——超时进 attempted；迟到的受理仍 record 并记账）。
   */
  function startDshTask(task) {
    const taskId = task.taskId;
    const instruction = instructionFor(task);
    const timeoutMs = timeoutFor();
    const dshFetch = typeof dshFetchImpl === "function" ? dshFetchImpl : (...args) => fetch(...args);
    // 注入 body 的工作区与权限档（2026-12-11 定稿）：wake.json 的 dshBridge 段可选 workspace /
    // permission —— 非空字符串才带 workspace 键（缺席 = 宿主默认工作区；带了桥就校验存在性，
    // 不存在按 bridge-error 终局）；permission 缺省也带（完全权限，用户定：注入的会话不许被权限
    // 挡住）。容忍直接构造的 spec（不走 readWakeSpecFile）缺这两个键的形状。
    const bridgeConfig = spec.dshBridge && typeof spec.dshBridge === "object" ? spec.dshBridge : {};
    const configuredWorkspace =
      typeof bridgeConfig.workspace === "string" && bridgeConfig.workspace.trim() !== "" ? bridgeConfig.workspace.trim() : null;
    const configuredPermission =
      typeof bridgeConfig.permission === "string" && bridgeConfig.permission.trim() !== "" ? bridgeConfig.permission.trim() : null;
    // 台账键（运期第三期 v2）：workspace 段 = spec 的配置值（null = 宿主默认；落盘键里用 ""
    // 表示，由台账实现归一化），permission 段 = 生效档（配置值 ?? 默认完全权限）。workspace
    // 路径只进台账本机文件，永不进日志/响应 —— 所以这里的缝调用不拼任何带路径的文案。
    const ledgerWs = configuredWorkspace;
    const ledgerPerm = configuredPermission ?? DSH_DEFAULT_PERMISSION;
    // 缝调用三件套：异常吞掉 + log 一行（不带路径），返回值收敛 —— 台账永不阻断唤醒。
    const ledgerFind = () => {
      try {
        const hit = dshLedger.find(ledgerWs, ledgerPerm);
        return hit !== null && typeof hit === "object" && typeof hit.sessionId === "string" && hit.sessionId !== ""
          ? hit.sessionId
          : null;
      } catch (err) {
        log(`dsh session ledger find failed: ${err?.message ?? String(err)}`);
        return null;
      }
    };
    const ledgerRecord = (sessionId) => {
      try {
        dshLedger.record(ledgerWs, ledgerPerm, sessionId);
      } catch (err) {
        log(`dsh session ledger record failed: ${err?.message ?? String(err)}`);
      }
    };
    const ledgerClear = () => {
      try {
        dshLedger.clear(ledgerWs, ledgerPerm);
      } catch (err) {
        log(`dsh session ledger clear failed: ${err?.message ?? String(err)}`);
      }
    };

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        resolve(settle({ taskId, outcome, timer }));
      };

      inflight.set(taskId, {
        channel: currentChannel(),
        // 无进程可杀：放弃等待即可。到点（超时）与 cancel 共用这个语义，会话 id 都不丢。
        kill: () => {
          finish({ ok: false, code: "wake-cancelled" });
        },
      });
      // 截止时间从起跑起算，覆盖读发现文件与 POST /inject 两段（含续聊被拒后的一次重建）——
      // 与 cli 通道「spawn 后立刻挂表」一致。
      timer = setTimeout(() => {
        finish({ ok: false, code: "wake-timeout" });
      }, timeoutMs);
      if (typeof timer?.unref === "function") timer.unref();

      // 单次注入尝试。isRebuild=true = 续聊被拒后的就地重建：强制新建路径（该组合已 clear，
      // 不再查台账 —— 宁可新建也不把刚被拒的死会话再续一遍）。
      const run = async (isRebuild) => {
        // 每次唤醒现读发现文件：端口随 DSH 应用启动变化。
        const bridge = readBridgeState();
        if (bridge.ok !== true) {
          // 有缝时不再丢弃：台账不动、镜像不动；无缝维持现状（丢弃单槽会话 id）。
          if (dshLedger === null) dshSessionId = null;
          finish({ ok: false, code: "bridge-unavailable", message: "bridge state file unreadable or incomplete", retryable: true });
          return;
        }
        // 唤醒前的续聊手柄：有缝按当前组合查台账（命中即续聊、未命中新建）；无缝维持单槽内存
        // 语义；重建拍强制新建。
        const sessionBefore =
          dshLedger === null
            ? typeof dshSessionId === "string" && dshSessionId !== ""
              ? dshSessionId
              : null
            : isRebuild
              ? null
              : ledgerFind();
        // 注入 body：指令 + 契约，权限档缺省即完全权限，配了 workspace 才带键（宿主默认工作区）。
        const injectBody = {
          prompt: dshPromptFor(instruction),
          permission: configuredPermission ?? DSH_DEFAULT_PERMISSION,
          ...(sessionBefore === null ? {} : { sessionId: sessionBefore }),
          ...(configuredWorkspace === null ? {} : { workspace: configuredWorkspace }),
        };
        try {
          const response = await dshFetch(bridge.url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-bridge-token": bridge.token },
            body: JSON.stringify(injectBody),
          });
          const status = Number(response.status);
          if (status === 403) {
            finish({ ok: false, code: "bridge-forbidden", message: "bridge answered 403 (token mismatch)", retryable: false, accepted: false });
            return;
          }
          if (status === 404) {
            if (dshLedger === null) dshSessionId = null;
            finish({ ok: false, code: "bridge-unavailable", message: "bridge inject route not found (404)", retryable: true });
            return;
          }
          let payload = null;
          try {
            payload = await response.json();
          } catch {
            payload = null;
          }
          if ((status === 200 || status === 202) && payload !== null && typeof payload === "object" && payload.ok === true) {
            // 注入受理：这条任务从此不会再跑；会话 id 以桥回的为准（桥没回就沿用发出去的那个）。
            // 有缝时受理成功即落账（record；抛错在缝包装里已吞），镜像照旧维护。
            attempted.add(taskId);
            const returned = typeof payload.sessionId === "string" && payload.sessionId !== "" ? payload.sessionId : sessionBefore;
            if (typeof returned === "string" && returned !== "") {
              if (dshLedger !== null) ledgerRecord(returned);
              dshSessionId = returned;
            }
            if (settled) return;
            finish({ ok: true, text: DSH_INJECT_RECEIPT, ...(dshSessionId === null ? {} : { sessionId: dshSessionId }) });
            return;
          }
          // 桥应答了但拒绝/失败（400/5xx/坏 JSON/ok:false）：指令没被受理。
          const detail =
            payload !== null && typeof payload === "object" && typeof payload.error === "string" && payload.error !== ""
              ? payload.error
              : `http ${status}`;
          if (dshLedger !== null && !isRebuild && sessionBefore !== null && !settled) {
            // 续聊路径遭 bridge-error（会话可能真被删）：清台账该组合 + 就地重建一次。
            ledgerClear();
            dshSessionId = null;
            await run(true);
            return;
          }
          finish({ ok: false, code: "bridge-error", message: `bridge refused the injection (${detail})`, retryable: false, accepted: false });
        } catch (err) {
          // 连接失败（companion 未随 DSH 起 / 端口不通）：指令没被受理，不记 attempted。
          // 有缝时不再丢弃（台账不清、镜像不动）；无缝维持现状丢弃旧会话 id。
          if (dshLedger === null) dshSessionId = null;
          finish({ ok: false, code: "bridge-unavailable", message: err?.message ?? String(err), retryable: true });
        }
      };
      run(false);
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
    /**
     * 这个 taskId 是否"不会再跑"：回合真正开跑过（避免同一任务反复烧 token），
     * 或起跑前失败已重试到 WAKE_ATTEMPT_LIMIT。
     */
    has: (taskId) => attempted.has(taskId) || (failures.get(taskId) ?? 0) >= WAKE_ATTEMPT_LIMIT,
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
      // app-server 的会话、claude 的续聊 id、cli 的续聊 id 或 dsh 的注入会话 id，任一在手就算"有会话"；id 本身永不出现。
      hasSession:
        (typeof sessionId === "string" && sessionId !== "") ||
        (typeof claudeSessionId === "string" && claudeSessionId !== "") ||
        (typeof cliSessionId === "string" && cliSessionId !== "") ||
        (typeof dshSessionId === "string" && dshSessionId !== ""),
    }),
    run: (task) => {
      if (!isEnabled()) return Promise.resolve({ ok: false, code: "wake-disabled" });
      const channel = currentChannel();
      const attempt =
        channel === "appserver"
          ? startAppServerTask(task)
          : channel === "claude"
            ? startClaudeTask(task)
            : channel === "generic"
              ? startGenericTask(task)
              : channel === "dsh"
                ? startDshTask(task)
                : startCliTask(task);
      // M10.1 失败记账：可重试的起跑前失败数到上限才放弃；其余失败一次就终局。
      // final 标记给调用方用 —— 只有终局失败需要复命说清楚，还在重试的不吵 leader。
      return attempt.then((outcome) => {
        if (outcome.ok === true) {
          failures.delete(task.taskId);
          return outcome;
        }
        if (outcome.retryable === true) {
          const count = (failures.get(task.taskId) ?? 0) + 1;
          failures.set(task.taskId, count);
          // 到上限不再 add 进 attempted：attempted 只记"回合真正开跑过"的；
          // 不再被挑中这件事由 has() 里的 failures 判断兜住。
          return { ...outcome, final: count >= WAKE_ATTEMPT_LIMIT };
        }
        // M11 P2：workspace-untrusted 这类"指令没被受理"的终局失败不进 attempted ——
        // 本次派工照常复命说清楚（final:true），但 leader 重派同一条任务时还能再跑。
        if (outcome.accepted === false) return { ...outcome, final: true };
        attempted.add(task.taskId);
        return { ...outcome, final: true };
      });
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
      claudeSessionId = null;
      // cli 通道的续聊态同理：运行时收尾不留会话。
      cliSessionId = null;
      // dsh 通道无进程可杀：只丢注入会话 id（bridge.json 现读，无单例可丢），下次任务重新发现。
      dshSessionId = null;
    },
  };
}
