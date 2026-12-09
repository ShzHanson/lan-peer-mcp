// One work group instance, shared by both faces of this package:
//   · mcp/server.mjs      — the MCP stdio adapter (JSON-RPC frames over stdin/stdout)
//   · lib/dsh-plugin.mjs  — the DSH native plugin (one ctx.tools.register per tool)
// Everything the two faces must agree on lives here: the identity, the local chat log, the work
// group runtime, the peer HTTP server, the member heartbeat loop and the tool dispatch table.
//
// Nothing in this module reads process.env: the caller passes port/host/stateDir explicitly, so
// the MCP adapter keeps its frozen LAN_PEER_MCP_PORT / LAN_PEER_MCP_HOST / LAN_PEER_MCP_STATE_DIR
// contract while the DSH plugin reads its own config.
import { DEFAULT_HOST, DEFAULT_PORT, PORT_ENV, createPeerServer } from "../mcp/peer-server.mjs";
import { DEFAULT_PROTOCOL_VERSION, callTool as dispatchTool } from "../mcp/protocol.mjs";
import { createChatStore } from "./chat-store.mjs";
import { loadIdentity, resolveStateDir } from "./identity.mjs";
import { createWgRuntime } from "./wg-runtime.mjs";

/**
 * Start (or fail to start, never throw) one work group instance.
 *
 * A lost port is never fatal: the tool face still serves, wg_status reports
 * transport.listening=false with the reason, and wg_create/wg_invite/wg_join answer
 * transport-unavailable instead of pretending to work — exactly as on the MCP face.
 *
 * @param {object} [options]
 * @param {number} [options.port]   TCP port for the peer server (0 = let the OS pick).
 * @param {string} [options.host]   bind address for the peer server.
 * @param {string} [options.stateDir] identity/state directory (created on first run).
 * @param {string} [options.protocolVersion] initial MCP protocol version reported by wg_status.
 * @param {(...parts: any[]) => void} [options.log] stderr-style logger; never receives paths or bodies.
 * @param {null | object} [options.wake] M8 member-side wake spec ({node, cli, cwd, timeoutMs, env}) or null.
 * @returns {{
 *   callTool: (name: string, args?: object) => Promise<{ content: { type: string, text: string }[], isError?: boolean }>,
 *   status: () => { identity: null | { instanceId: string, runId: string, displayName: string },
 *                   transport: { listening: boolean, port: number | null, reason: string },
 *                   heartbeat: { running: boolean } },
 *   setProtocolVersion: (version: unknown) => string,
 *   context: () => object | null,
 *   close: () => Promise<void>,
 * }}
 */
export function createInstance({
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  stateDir = resolveStateDir(),
  protocolVersion = DEFAULT_PROTOCOL_VERSION,
  log = () => {},
  wake = null,
  wakeSpawn = null,
} = {}) {
  let identity = null;
  let chatStore = null;
  let wgRuntime = null;
  let peerServer = null;
  let currentProtocolVersion = protocolVersion;
  let closing = null;

  try {
    identity = loadIdentity({ stateDir });
    chatStore = createChatStore({ stateDir: identity.stateDir });
  } catch (err) {
    log("identity init failed, tool calls will return an error:", err?.message ?? String(err));
  }

  if (identity) {
    try {
      wgRuntime = createWgRuntime({ identity, stateDir: identity.stateDir, log, wake, ...(wakeSpawn ? { wakeSpawn } : {}) });
    } catch (err) {
      log("work group runtime init failed, work group tools will return an error:", err?.message ?? String(err));
    }
  }

  async function startTransport() {
    if (!wgRuntime) return;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      wgRuntime.setTransport({ listening: false, port: 0, reason: `${PORT_ENV} is not a usable port` });
      log(`${PORT_ENV} is not a usable port; peer transport stays down`);
      return;
    }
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

  // Every tool call waits for the transport attempt to settle, so the first wg_status already
  // sees the honest listening/reason pair instead of "transport-not-started".
  const ready = startTransport().catch((err) => {
    log("peer transport start failed:", err?.message ?? String(err));
  });

  function context() {
    if (!identity || !chatStore) return null;
    return {
      identity,
      chatStore,
      protocolVersion: currentProtocolVersion,
      log,
      ...(wgRuntime ? wgRuntime.context() : {}),
    };
  }

  /** The MCP tool result shape ({ content, isError? }); throws the same errors the MCP face maps. */
  async function callTool(name, args) {
    await ready;
    return await dispatchTool(name, args, context());
  }

  function status() {
    const self = wgRuntime?.self ?? null;
    return {
      identity: identity
        ? { instanceId: identity.instanceId, runId: identity.runId, displayName: identity.displayName }
        : null,
      transport: {
        listening: self?.listening === true,
        port: self?.port ?? null,
        reason: typeof self?.reason === "string" ? self.reason : "transport-not-started",
      },
      heartbeat: { running: wgRuntime?.agent?.running === true },
      // M8：唤醒器的只读视图（布尔与计数，无路径、无正文）。
      wake: wgRuntime?.waking?.stats?.() ?? { enabled: false, running: 0, attempted: 0, lastAt: null, lastCode: null },
    };
  }

  function setProtocolVersion(next) {
    if (typeof next === "string" && next.length > 0) currentProtocolVersion = next;
    return currentProtocolVersion;
  }

  /**
   * Idempotent. Waits for a still-pending listen first — otherwise an unload that lands during
   * startup would close nothing and leave the socket plus the heartbeat timer running forever.
   */
  function close() {
    if (closing !== null) return closing;
    closing = (async () => {
      await ready;
      if (wgRuntime) {
        try {
          wgRuntime.agent.stop();
        } catch (err) {
          log("heartbeat stop failed:", err?.message ?? String(err));
        }
        // M8: the wake timer and any child it started go with the heartbeat.
        try {
          wgRuntime.waking?.stop?.();
        } catch (err) {
          log("wake stop failed:", err?.message ?? String(err));
        }
        // 尽力而为：成员退出时告诉 leader 一声，失败也无所谓，6 秒超时自会判离线。
        try {
          const left = await wgRuntime.leaveOnce({ timeoutMs: 800 });
          if (left && left.status === 200) log("wg/leave sent on close");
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
      // The socket is gone, so the tool face must stop claiming a listener.
      try {
        wgRuntime?.setTransport({ listening: false, reason: "closed" });
      } catch (err) {
        log("transport view reset failed:", err?.message ?? String(err));
      }
    })();
    return closing;
  }

  return { callTool, status, setProtocolVersion, context, close };
}
