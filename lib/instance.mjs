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
import { DEFAULT_PROTOCOL_VERSION, buildStatusPayload, callTool as dispatchTool } from "../mcp/protocol.mjs";
import { createChatStore } from "./chat-store.mjs";
import { loadIdentity, resolveStateDir } from "./identity.mjs";
import { PANEL_DEFAULT_PORT, PANEL_HOST, createPanelServer } from "./panel.mjs";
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
 * @param {number | "off"} [options.panelPort] M7 local Web panel port: default 7780 (LAN_PEER_MCP_PANEL_PORT),
 *        0 = let the OS pick, "off" = no panel at all (wg_panel answers reason:"disabled"). A lost
 *        panel port is never fatal: it logs one line and wg_panel answers ok:false. On a leader
 *        instance the panel also carries the M7 V2 write face (approve/spawn/interrupt/disband),
 *        wired to the same wg_* tool implementations the MCP face dispatches.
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
  panelPort = PANEL_DEFAULT_PORT,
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
  // M7: the local read-only panel. null handle = never started / lost the port; the view keeps
  // the honest reason so wg_panel can answer ok:false instead of pretending.
  let panel = null;
  let panelPortActual = null;
  let panelReason = null;
  let panelDisabled = false;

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

  // M7 panel port: a number in [0..65535] listens (0 = OS picks), "off" (or anything unusable)
  // disables. A misconfigured value logs once and disables — it must never break startup.
  function normalizePanelPort(raw) {
    if (raw === "off") return "off";
    if (Number.isInteger(raw) && raw >= 0 && raw <= 65535) return raw;
    log(`panel port is not usable (${PANEL_PORT_ENV}: default ${PANEL_DEFAULT_PORT}, 0 = auto, "off" = disabled); panel stays off`);
    return "off";
  }
  const panelSpec = normalizePanelPort(panelPort);

  /**
   * M7: the /state payload. The group/member/task/wake view comes from the SAME builder the
   * wg_status tool uses (buildStatusPayload over this instance's own context) — the panel and
   * the tool face cannot drift. stageTrail()/resourceLedger() add the two views wg_status does
   * not carry (stage history, resource rows), read from the same stores the tools read.
   */
  function panelState() {
    const ctx = context();
    if (!ctx || !wgRuntime) return { ok: false, reason: "unavailable" };
    return {
      ...buildStatusPayload(ctx),
      stages: wgRuntime.stageTrail(),
      resources: wgRuntime.resourceLedger(),
    };
  }

  /** The wg_panel view: listening (+ how to reach it), disabled, or the honest failure reason. */
  function panelView() {
    if (panelDisabled) return { ok: false, reason: "disabled" };
    if (panel !== null && panelPortActual !== null) {
      return { ok: true, listening: true, port: panelPortActual, urlPath: `/?token=${panel.token}` };
    }
    return { ok: false, reason: typeof panelReason === "string" ? panelReason : "unavailable" };
  }

  // --- M7 V2: the panel write face (PLAN §6.1 写操作定稿, 2026-12-12) ---
  // 复用不重写：四个动作全部经由 mcp/protocol.mjs 的 callTool —— MCP 工具面派发 wg_approve /
  // wg_spawn / wg_interrupt / wg_disband 的同一个入口 —— 模型白名单预检、任务归属校验、解散
  // 清场全部继承，这里只做参数搬运和结果裁剪。工具面把 WorkGroupError / TaskStoreError 折进
  // InvalidParamsError 时带着稳定码前缀（"<code>: <message>"，见 callerFault / toolApprove），
  // 面板按前缀取码原样透传，不吞不改；带 isError 的结构化错误（errorResult）码在 payload.code。

  /** The tool-face stable code, when the error message carries the "<code>: <message>" prefix. */
  function panelErrorCode(err) {
    const match = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)+):\s/.exec(err instanceof Error ? err.message : String(err));
    return match ? match[1] : null;
  }

  /** One tool call through the SAME dispatcher the MCP face uses, reduced to { status, payload }. */
  async function panelAction(name, args, pick) {
    let result;
    try {
      result = await dispatchTool(name, args, context());
    } catch (err) {
      const code = panelErrorCode(err);
      if (code) return { status: 200, payload: { ok: false, error: code } };
      // No stable code behind it (caller's own malformed input, JSON-RPC would say -32602).
      log(`panel ${name} rejected: ${err?.message ?? String(err)}`);
      return { status: 400, payload: { ok: false, error: "invalid-params" } };
    }
    let payload = null;
    try {
      payload = JSON.parse(result?.content?.[0]?.text ?? "");
    } catch {
      payload = null;
    }
    if (result?.isError !== true && payload && payload.ok === true) {
      return { status: 200, payload: pick(payload) };
    }
    const code = typeof payload?.code === "string" && payload.code !== "" ? payload.code : null;
    if (code) return { status: 200, payload: { ok: false, error: code } };
    log(`panel ${name} returned no usable payload`);
    return { status: 500, payload: { ok: false, error: "internal" } };
  }

  function panelSpawnArgs(body) {
    const args = { peerId: body?.peerId, title: body?.title, instruction: body?.instruction };
    if (typeof body?.model === "string" && body.model.trim() !== "") args.model = body.model;
    return args;
  }

  function panelInterruptArgs(body) {
    const args = { peerId: body?.peerId, taskId: body?.taskId };
    if (typeof body?.reason === "string" && body.reason !== "") args.reason = body.reason;
    return args;
  }

  /**
   * The write-face table the panel asks for on every POST. null unless this instance is
   * currently the leader WITH a group: member role and the group-less state keep the write
   * face unmounted (the shell answers 403), and a disband flips it off without a restart.
   */
  function panelActions() {
    const state = wgRuntime?.workGroup?.raw?.() ?? null;
    if (!state || state.role !== "leader") return null;
    return {
      projectName: state.projectName,
      approve: (body) =>
        panelAction("wg_approve", { peerId: body?.peerId }, () => ({ ok: true, peerId: body?.peerId ?? null })),
      spawn: (body) =>
        panelAction("wg_spawn", panelSpawnArgs(body), (p) => ({
          ok: true,
          taskId: p.task?.taskId ?? null,
          status: p.task?.status ?? null,
        })),
      interrupt: (body) =>
        panelAction("wg_interrupt", panelInterruptArgs(body), (p) => ({
          ok: true,
          taskId: p.task?.taskId ?? null,
          status: p.task?.status ?? null,
        })),
      disband: () =>
        panelAction("wg_disband", {}, (p) => ({ ok: true, disbanded: true, workGroupId: p.workGroupId ?? null })),
    };
  }

  /** M7: start the panel after the transport attempt has settled. Never throws, never rejects. */
  function startPanel() {
    if (panelSpec === "off") {
      panelDisabled = true;
      return Promise.resolve();
    }
    if (!identity || !wgRuntime) {
      panelReason = "unavailable";
      return Promise.resolve();
    }
    try {
      panel = createPanelServer({
        stateDir: identity.stateDir,
        host: PANEL_HOST,
        port: panelSpec,
        log,
        buildState: panelState,
        actions: panelActions,
      });
    } catch (err) {
      panel = null;
      panelReason = typeof err?.code === "string" ? err.code : "unavailable";
      log("panel init failed:", err?.message ?? String(err));
      return Promise.resolve();
    }
    return panel
      .listen()
      .then((addr) => {
        panelPortActual = addr.port;
      })
      .catch((err) => {
        panel = null;
        panelReason = typeof err?.code === "string" ? err.code : "unavailable";
        log(`panel unavailable (${panelReason}); wg_panel answers ok:false and the tool face is unaffected`);
      });
  }

  // Every tool call waits for the transport attempt to settle, so the first wg_status already
  // sees the honest listening/reason pair instead of "transport-not-started". The panel starts
  // right after the transport attempt (its fate is independent — a busy peer port must not take
  // the panel down, and a busy panel port must not take the tool face down).
  const ready = startTransport()
    .catch((err) => {
      log("peer transport start failed:", err?.message ?? String(err));
    })
    .then(startPanel);

  function context() {
    if (!identity || !chatStore) return null;
    return {
      identity,
      chatStore,
      protocolVersion: currentProtocolVersion,
      log,
      panel: { view: panelView },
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
      // M7: the panel socket goes with everything else; a failed close never blocks shutdown.
      if (panel) {
        try {
          await panel.close();
        } catch (err) {
          log("panel close failed:", err?.message ?? String(err));
        }
        panel = null;
        panelPortActual = null;
        panelReason = "closed";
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
