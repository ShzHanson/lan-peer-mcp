#!/usr/bin/env node
// IO shell only: read stdin by LF framing, write JSON frames to stdout, log to stderr.
// The instance itself (identity, chat log, work group runtime, peer HTTP server on
// LAN_PEER_MCP_HOST / LAN_PEER_MCP_PORT, default 0.0.0.0:7788, heartbeat loop, tool dispatch)
// lives in ../lib/instance.mjs — the DSH plugin face (../lib/dsh-plugin.mjs) builds the same
// instance and registers the same tools, so this file is nothing but the MCP transport.
import {
  ERROR_CODES,
  InvalidParamsError,
  LineFramer,
  TOOLS,
  buildInitializeResult,
  decodeLine,
  encodeFrame,
  makeError,
  makeResult,
} from "./protocol.mjs";
import { DEFAULT_HOST, DEFAULT_PORT, HOST_ENV, PORT_ENV } from "./peer-server.mjs";
import { PANEL_DEFAULT_PORT, PANEL_PORT_ENV } from "../lib/panel.mjs";
import { createInstance } from "../lib/instance.mjs";
import { resolveStateDir } from "../lib/identity.mjs";
import { readWakeConfig } from "../lib/wake-runner.mjs";
import { HELP_TEXT, USAGE, parseServerArgs } from "./server-args.mjs";

const framer = new LineFramer();
let stdoutBroken = false;
let shuttingDown = false;

// stderr only. Paths, message bodies and keys never get here: lengths and ids at most.
function log(...parts) {
  process.stderr.write(`[lan-peer-mcp] ${parts.join(" ")}\n`);
}

function envPort() {
  const raw = process.env[PORT_ENV];
  return raw === undefined || String(raw).trim() === "" ? DEFAULT_PORT : Number(raw);
}

function envHost() {
  const raw = process.env[HOST_ENV];
  return raw === undefined || String(raw).trim() === "" ? DEFAULT_HOST : String(raw).trim();
}

// M7: LAN_PEER_MCP_PANEL_PORT — default 7780, 0 = OS-assigned, "off" = no panel at all.
// Anything unusable falls through to the instance, which logs one line and keeps the panel off.
function envPanelPort() {
  const raw = process.env[PANEL_PORT_ENV];
  const text = raw === undefined || String(raw).trim() === "" ? String(PANEL_DEFAULT_PORT) : String(raw).trim();
  return text.toLowerCase() === "off" ? "off" : Number(text);
}

// Command line beats environment beats default. ZCode-style clients pass `args` to the MCP
// child but never env vars, so --state-dir / --port / --host / --panel-port are the way to run
// a second identity (own state dir + own port) inside the same client. Strict: any parse doubt
// refuses to start — a mistyped --state-dir must not quietly become identity #1's next process.
// Usage text goes to stderr only: stdout is the MCP frame channel.
const cli = parseServerArgs(process.argv.slice(2));
if (cli.error) {
  process.stderr.write(`invalid arguments: ${cli.error}\n${USAGE}\n`);
  process.exit(2);
}
if (cli.help) {
  process.stderr.write(`${HELP_TEXT}\n`);
  process.exit(0);
}

const instance = createInstance({
  port: cli.port ?? envPort(),
  host: cli.host ?? envHost(),
  stateDir: cli.stateDir ?? resolveStateDir(),
  panelPort: cli.panelPort ?? envPanelPort(),
  // M8: LAN_PEER_MCP_WAKE_CLI + LAN_PEER_MCP_WAKE_CWD 同时给齐才启用，默认关闭。
  wake: readWakeConfig(process.env),
  log,
});

const startStatus = instance.status();
log(
  startStatus.identity
    ? `ready (M5 transport+workgroup+tasks+resources+summary), instanceId=${startStatus.identity.instanceId} runId=${startStatus.identity.runId}`
    : "ready (M5) without identity — tool calls will return an error",
);

function send(message) {
  if (!message || stdoutBroken) return;
  try {
    process.stdout.write(encodeFrame(message));
  } catch (err) {
    stdoutBroken = true;
    log("stdout write failed:", err?.message ?? String(err));
  }
}

// Caller mistakes keep the JSON-RPC error face; everything else is -32603.
function toolError(id, err) {
  if (err instanceof InvalidParamsError) {
    return makeError(id, ERROR_CODES.INVALID_PARAMS, err.message);
  }
  return makeError(id, ERROR_CODES.INTERNAL_ERROR, `Internal error: ${err?.message ?? String(err)}`);
}

/** The JSON-RPC shell. tools/call is the only method that reaches the instance. */
async function handleMessage(message) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    return makeError(null, ERROR_CODES.INVALID_REQUEST, "Invalid JSON-RPC message: expected an object");
  }
  if (!Object.prototype.hasOwnProperty.call(message, "id")) return null;

  const id = message.id;
  const method = message.method;
  if (typeof method !== "string") {
    return makeError(id, ERROR_CODES.INVALID_REQUEST, "Invalid JSON-RPC message: missing method");
  }

  switch (method) {
    case "initialize": {
      const params = message.params && typeof message.params === "object" ? message.params : {};
      instance.setProtocolVersion(params.protocolVersion);
      return makeResult(id, buildInitializeResult(params.protocolVersion));
    }
    case "ping":
      return makeResult(id, {});
    case "tools/list":
      return makeResult(id, { tools: TOOLS });
    case "tools/call": {
      const params = message.params && typeof message.params === "object" ? message.params : {};
      try {
        return makeResult(id, await instance.callTool(params.name, params.arguments));
      } catch (err) {
        return toolError(id, err);
      }
    }
    default:
      return makeError(id, ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

// One queue keeps frames in request order even though some tools go to the network.
let queue = Promise.resolve();

function handleLine(rawLine) {
  if (rawLine.trim() === "") return;

  let message;
  try {
    message = decodeLine(rawLine);
  } catch (err) {
    send(makeError(null, ERROR_CODES.PARSE_ERROR, `Parse error: ${err?.message ?? String(err)}`));
    return;
  }

  queue = queue.then(async () => {
    let response;
    try {
      response = await handleMessage(message);
    } catch (err) {
      const id = message && typeof message === "object" && "id" in message ? message.id : null;
      response = makeError(id, ERROR_CODES.INTERNAL_ERROR, `Internal error: ${err?.message ?? String(err)}`);
      log("handler error:", err?.stack ?? String(err));
    }
    send(response);
  });
}

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down on ${reason}`);
  await instance.close();
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  for (const line of framer.push(chunk)) handleLine(line);
});
process.stdin.on("end", () => {
  for (const line of framer.flush()) handleLine(line);
  queue.then(() => shutdown("stdin-end")).catch((err) => log("shutdown failed:", err?.message ?? String(err)));
});
process.stdin.on("error", (err) => {
  log("stdin error:", err?.message ?? String(err));
  process.exit(1);
});
process.stdout.on("error", (err) => {
  if (err?.code === "EPIPE") {
    stdoutBroken = true;
    process.exit(0);
  }
  log("stdout error:", err?.message ?? String(err));
  process.exit(1);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    shutdown(signal)
      .catch((err) => log("shutdown failed:", err?.message ?? String(err)))
      .finally(() => process.exit(0));
  });
}
