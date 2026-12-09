#!/usr/bin/env node
// IO shell only: read stdin by LF framing, write JSON frames to stdout, log to stderr.
// M2 adds the wire side: one HTTP peer server (LAN_PEER_MCP_HOST / LAN_PEER_MCP_PORT,
// default 0.0.0.0:7788) plus the member heartbeat loop. Losing the port (another instance
// already bound it) is not fatal: the stdio tool面 still serves, wg_status says
// transport.listening=false with the reason, and wg_create/wg_join/wg_invite answer
// transport-unavailable instead of pretending to work.
import {
  DEFAULT_PROTOCOL_VERSION,
  ERROR_CODES,
  LineFramer,
  decodeLine,
  encodeFrame,
  handleMessage,
  makeError,
} from "./protocol.mjs";
import { DEFAULT_HOST, DEFAULT_PORT, HOST_ENV, PORT_ENV, createPeerServer } from "./peer-server.mjs";
import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";

const framer = new LineFramer();
let stdoutBroken = false;
let protocolVersion = DEFAULT_PROTOCOL_VERSION;
let identity = null;
let chatStore = null;
let wgRuntime = null;
let peerServer = null;
let shuttingDown = false;

// stderr only. Paths, message bodies and keys never get here: lengths and ids at most.
function log(...parts) {
  process.stderr.write(`[lan-peer-mcp] ${parts.join(" ")}\n`);
}

try {
  identity = loadIdentity();
  chatStore = createChatStore({ stateDir: identity.stateDir });
} catch (err) {
  log("identity init failed, tool calls will return an error:", err?.message ?? String(err));
}

if (identity) {
  try {
    wgRuntime = createWgRuntime({ identity, stateDir: identity.stateDir, log });
  } catch (err) {
    log("work group runtime init failed, work group tools will return an error:", err?.message ?? String(err));
  }
}

async function startTransport() {
  if (!wgRuntime) return;
  const rawPort = process.env[PORT_ENV];
  const port = rawPort === undefined || String(rawPort).trim() === "" ? DEFAULT_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    wgRuntime.setTransport({ listening: false, port: 0, reason: `${PORT_ENV} is not a usable port` });
    log(`${PORT_ENV} is not a usable port; peer transport stays down`);
    return;
  }
  const rawHost = process.env[HOST_ENV];
  const host = rawHost === undefined || String(rawHost).trim() === "" ? DEFAULT_HOST : String(rawHost).trim();
  try {
    peerServer = createPeerServer({
      identity,
      peerStore: wgRuntime.peerStore,
      pairCodeStore: wgRuntime.pairCodeStore,
      workGroupStore: wgRuntime.workGroup,
      taskStore: wgRuntime.taskStore,
      // M4: the provider half serves GET /v1/res/<id>; the leader half signs tokens.
      resourceStore: wgRuntime.resourceStore,
      resourceIndex: wgRuntime.resourceIndex,
      tokenUses: wgRuntime.tokenUses,
      // M5: the member half of a stage close lands here (POST /v1/wg/stage).
      stageStore: wgRuntime.stages,
      // M6: disband/handover. The member half of POST /v1/wg/disband keeps the one-line record.
      disbandStore: wgRuntime.disbandStore,
      port,
      host,
      log,
    });
    const addr = await peerServer.listen();
    wgRuntime.setTransport({ listening: true, port: addr.port, reason: null });
    log(`peer transport listening on ${host}:${addr.port}`);
  } catch (err) {
    peerServer = null;
    // EADDRINUSE 这类原因原样留在工具面：wg_status.transport.reason。
    wgRuntime.setTransport({ listening: false, port, reason: err?.code ?? err?.message ?? String(err) });
    log(`peer transport unavailable (${err?.code ?? err?.message ?? err}); outbound work group calls still work`);
    return;
  }
  wgRuntime.agent.start();
  // 上线即续上（PLAN §3.2 第 3 条）：成员进程一活就拉一次队列并把没送达的复命补齐。
  if (wgRuntime.workGroup.raw()?.role === "member") {
    wgRuntime.tasks
      .sync()
      .then((out) => log(`startup task sync ok=${out.ok} pulled=${out.pulled ?? 0} resent=${out.resent ?? 0}`))
      .catch((err) => log("startup task sync failed:", err?.message ?? String(err)));
  }
}

const transportReady = startTransport().catch((err) => {
  log("peer transport start failed:", err?.message ?? String(err));
});

function context() {
  if (!identity || !chatStore) return null;
  return {
    identity,
    chatStore,
    protocolVersion,
    log,
    ...(wgRuntime ? wgRuntime.context() : {}),
  };
}

function send(message) {
  if (!message || stdoutBroken) return;
  try {
    process.stdout.write(encodeFrame(message));
  } catch (err) {
    stdoutBroken = true;
    log("stdout write failed:", err?.message ?? String(err));
  }
}

// One queue keeps frames in request order even though two tools go to the network.
let queue = transportReady;

function handleLine(rawLine) {
  if (rawLine.trim() === "") return;

  let message;
  try {
    message = decodeLine(rawLine);
  } catch (err) {
    send(makeError(null, ERROR_CODES.PARSE_ERROR, `Parse error: ${err?.message ?? String(err)}`));
    return;
  }

  if (
    message &&
    typeof message === "object" &&
    message.method === "initialize" &&
    typeof message.params?.protocolVersion === "string" &&
    message.params.protocolVersion.length > 0
  ) {
    protocolVersion = message.params.protocolVersion;
  }

  queue = queue.then(async () => {
    let response;
    try {
      response = await handleMessage(message, context());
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
  if (wgRuntime) {
    wgRuntime.agent.stop();
    // 尽力而为：成员退出时告诉 leader 一声，失败也无所谓，6 秒超时自会判离线。
    try {
      const left = await wgRuntime.leaveOnce({ timeoutMs: 800 });
      if (left && left.status === 200) log(`wg/leave sent on ${reason}`);
    } catch (err) {
      log("wg/leave failed:", err?.message ?? String(err));
    }
  }
  if (peerServer) {
    try {
      await peerServer.close();
    } catch (err) {
      log("peer server close failed:", err?.message ?? String(err));
    }
  }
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

log(
  identity
    ? `ready (M5 transport+workgroup+tasks+resources+summary), instanceId=${identity.instanceId} runId=${identity.runId}`
    : "ready (M5) without identity — tool calls will return an error",
);
