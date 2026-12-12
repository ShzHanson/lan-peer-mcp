// dsh-lan-peer-mcp · DSH native plugin entry (the second face of this package).
//
// Same core as the MCP stdio server: one instance from lib/instance.mjs (identity, chat log,
// work group runtime, peer HTTP server, heartbeat loop, tool dispatch). The difference is the
// transport in front of it — here each MCP tool becomes a DSH tool registered on ctx.tools,
// so the desktop app loads us as a plugin instead of spawning an MCP child process.
//
// Tool objects follow the shape dsh-lan-peers/lib/tools.mjs hands to ctx.tools.register:
//   { name, description, parameters, output: { schema, render }, execute }
// where parameters is the compiled JSON-Schema object (the subset DSH enforces:
// type/oneOf/properties/required/additionalProperties/items/enum/const + annotations) and
// execute(args) returns a plain JSON value that render turns into text content blocks.
//
// M13 · 调用方会话（静态读码结论，未做运行时验证；依据 @deepseek-ai/dsh-tools 0.2.2-rc.5）：
// DSH 以 tool.execute(exec.arguments, exec) 调用每个工具体（lib/pipeline.js:477），第二参 exec
// 是 ToolRunContext（普通对象，不是 cordis Context），exec.agent.id 即调用方会话 id（Agent.id:
// SessionId，registry 强制 agent.id === session.id）。活体 agent 上没有 sessionId 属性，但有
// session 可作备选（exec.agent.session.id 与 agent.id 同值）；exec 在工具体运行期间可读（冻结
// 发生在工具体跑完之后）。因此这里的 execute 是 (args, exec)：取到非空字符串会话 id →
// callTool(name, args, { session: <id> })，让 lib/instance.mjs 按 session:<id> 调用域记「当前组」；
// 取不到（工具在 agent 循环之外被调用、测试直接 execute(args)）→ 照旧只传两个参数。exec 只读
// 不写（它可能缺席、可能被冻结），会话 id 不写日志。
import os from "node:os";
import path from "node:path";

import { DEFAULT_HOST } from "../mcp/peer-server.mjs";
import { TOOLS } from "../mcp/protocol.mjs";
import { createInstance } from "./instance.mjs";
import { readWakeConfig } from "./wake-runner.mjs";

export const name = "lan-peer-mcp";
export const inject = ["tools"];

/** 7789, not 7788: an MCP stdio child may already hold the MCP face's default port. */
export const DEFAULT_DSH_PORT = 7789;
export const DEFAULT_DSH_STATE_DIR_NAME = ".lan-peer-mcp-dsh";

// The enforced DSH schema subset. MCP's inputSchema also carries pattern/maxLength, which the
// subset rejects; our own dispatch validates those limits anyway (with the same messages the
// MCP face produces), so they are dropped here rather than smuggled in.
const SCHEMA_KEYWORDS = new Set(["type", "oneOf", "properties", "required", "additionalProperties", "items", "enum", "const"]);
const ANNOTATION_KEYWORDS = new Set(["description", "title", "default", "examples"]);

function toDshSchemaNode(node) {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return {};
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (ANNOTATION_KEYWORDS.has(key)) {
      out[key] = value;
      continue;
    }
    if (!SCHEMA_KEYWORDS.has(key)) continue;
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const properties = {};
      for (const [propertyName, spec] of Object.entries(value)) properties[propertyName] = toDshSchemaNode(spec);
      out.properties = properties;
      continue;
    }
    if (key === "items") {
      out.items = toDshSchemaNode(value);
      continue;
    }
    if (key === "oneOf" && Array.isArray(value)) {
      out.oneOf = value.map(toDshSchemaNode);
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** MCP inputSchema to the object-rooted parameter schema ctx.tools.register expects. */
export function toDshParameterSchema(inputSchema) {
  const schema = inputSchema && typeof inputSchema === "object" && !Array.isArray(inputSchema) ? inputSchema : {};
  const source = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const properties = {};
  for (const [key, spec] of Object.entries(source)) properties[key] = toDshSchemaNode(spec);
  const out = { type: "object", properties };
  const required = Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === "string") : [];
  if (required.length > 0) out.required = required;
  return out;
}

function textOf(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  return blocks
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

async function withTimeout(promise, timeoutMs, toolName) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(toolName + " timed out after " + timeoutMs + "ms")), timeoutMs);
        timer?.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * 调用方会话 id（静态读码结论，未做运行时验证；依据 @deepseek-ai/dsh-tools 0.2.2-rc.5，
 * lib/pipeline.js:477 以 tool.execute(exec.arguments, exec) 调工具体）：首选 exec.agent.id，
 * 备选 exec.agent.session.id；必须是非空字符串才用。exec 可能缺席、可能被冻结，这里只读。
 * 返回 null = 没有可用会话 id，调用方按 M12 旧样走两参 callTool。
 */
function callerSessionId(exec) {
  const fromAgent = exec?.agent?.id;
  if (typeof fromAgent === "string" && fromAgent !== "") return fromAgent;
  const fromSession = exec?.agent?.session?.id;
  if (typeof fromSession === "string" && fromSession !== "") return fromSession;
  return null;
}

/** One DSH tool per MCP tool: same names, same parameters, same text payload. */
export function createDshTools(instance, options = {}) {
  if (!instance || typeof instance.callTool !== "function") throw new TypeError("dsh tools need a work group instance");
  const timeoutMs = resolveTimeout(options.timeoutMs);
  const log = typeof options.log === "function" ? options.log : () => {};
  return TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: toDshParameterSchema(tool.inputSchema),
    output: {
      schema: {
        type: "object",
        additionalProperties: true,
        properties: { text: { type: "string" } },
      },
      render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
    },
    async execute(args, exec) {
      // 调用方会话（取法与依据见文件头 M13 说明与 callerSessionId）：取到 → 第三参
      // { session: <id> }；取不到 → 与改动前逐字一致的两参调用。超时包装与日志不受影响。
      const sessionId = callerSessionId(exec);
      const call = sessionId === null
        ? instance.callTool(tool.name, args)
        : instance.callTool(tool.name, args, { session: sessionId });
      const result = timeoutMs > 0 ? await withTimeout(call, timeoutMs, tool.name) : await call;
      // The MCP face marks an error payload isError:true. The model still reads the very same
      // text, which carries the frozen code ({ ok:false, code, message }) - nothing is hidden.
      if (result?.isError === true) log("tool " + tool.name + " answered an error payload");
      return { text: textOf(result) };
    },
  }));
}

function homeDir() {
  try {
    return os.homedir();
  } catch {
    return ".";
  }
}

function resolveStateDir(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") return path.join(homeDir(), DEFAULT_DSH_STATE_DIR_NAME);
  if (text === "~") return homeDir();
  if (text.startsWith("~/") || text.startsWith("~" + path.sep)) return path.resolve(homeDir(), text.slice(2));
  return path.resolve(text);
}

function resolvePort(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_DSH_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_DSH_PORT;
}

/**
 * panelPort: an integer in [0..65535] (0 = the OS assigns, the M7 default), "off" (no panel at
 * all) — same semantics as the MCP face's LAN_PEER_MCP_PANEL_PORT. Missing falls back to 0
 * silently; an unusable value ALSO falls back to 0 but carries usable:false so apply() logs one
 * line about it — a bad config value must never block the plugin from starting.
 */
function resolvePanelPort(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return { value: 0, usable: true };
  if (raw === "off") return { value: "off", usable: true };
  const port = typeof raw === "boolean" ? Number.NaN : Number(raw);
  return Number.isInteger(port) && port >= 0 && port <= 65535
    ? { value: port, usable: true }
    : { value: 0, usable: false };
}

function resolveTimeout(raw) {
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

function makeLogger(ctx) {
  return (line) => {
    const text = String(line);
    try {
      if (typeof ctx?.logger?.info === "function") {
        ctx.logger.info(text);
        return;
      }
    } catch {
      /* logger is best effort */
    }
    try {
      process.stderr.write("[lan-peer-mcp] " + text + "\n");
    } catch {
      /* stderr may be gone; a lost line must never break the plugin */
    }
  };
}

/**
 * cordis entry. Never throws on a busy port: the instance keeps serving the tool face with
 * transport.listening=false (and wg_create/wg_invite/wg_join answering transport-unavailable),
 * exactly like the MCP face, so a lost port can never take the plugin - or DSH - down.
 * The third argument is a test seam only (cordis never passes it): overrides.createInstance
 * replaces the real instance factory so a test can observe exactly what apply() derived from
 * the config — panelPort included — without binding a single port.
 */
export async function apply(ctx, config = {}, overrides = {}) {
  const log = makeLogger(ctx);
  const port = resolvePort(config?.port);
  const host = typeof config?.host === "string" && config.host.trim() !== "" ? config.host.trim() : DEFAULT_HOST;
  const stateDir = resolveStateDir(config?.stateDir);
  const toolCallTimeoutMs = resolveTimeout(config?.toolCallTimeoutMs);

  // M7: panelPort 0 = the OS assigns the DSH panel's port, so it never collides with the ZCode
  // face's panel (default 7780); get the real address from wg_panel or the stderr log line.
  // config.panelPort may override it (number 0..65535 or "off"); an unusable value falls back
  // to the 0 default with one log line, never a throw.
  const panelPort = resolvePanelPort(config?.panelPort);
  if (!panelPort.usable) {
    log(
      "dsh plugin: panelPort=" + String(config?.panelPort)
        + " is not usable (number 0..65535, 0 = OS-assigned, \"off\" = disabled); using the default 0",
    );
  }

  // M8: same switch as the MCP face — the plugin never invents its own wake config.
  const wake = readWakeConfig(process.env);
  const createInstanceImpl = typeof overrides.createInstance === "function" ? overrides.createInstance : createInstance;
  const instance = createInstanceImpl({ port, host, stateDir, wake, log, panelPort: panelPort.value });
  const status = instance.status();
  log(
    "dsh plugin: port=" + port + " host=" + host
      + " identity=" + (status.identity ? "ready" : "missing")
      + " listening=" + status.transport.listening
      + " reason=" + status.transport.reason
      + " wake=" + status.wake.enabled,
  );

  let registered = 0;
  for (const tool of createDshTools(instance, { timeoutMs: toolCallTimeoutMs, log })) {
    ctx.tools.register(tool);
    registered += 1;
    log("registered tool " + tool.name);
  }
  log(registered + " tools registered");

  // cordis runs this disposer on plugin reload/unload: heartbeat timer, queue and socket all go.
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => instance.close());
  } else {
    log("no ctx.effect in this composition; nothing tears the peer server down on unload");
  }
}
