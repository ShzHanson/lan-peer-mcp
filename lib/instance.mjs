// One work group instance, shared by both faces of this package:
//   · mcp/server.mjs      — the MCP stdio adapter (JSON-RPC frames over stdin/stdout)
//   · lib/dsh-plugin.mjs  — the DSH native plugin (one ctx.tools.register per tool)
// Everything the two faces must agree on lives here: the identity, the local chat log, the work
// group slot registry (M13: one instance may belong to several groups, one wg runtime per
// slot), the peer HTTP server, the member heartbeat loops and the tool dispatch table.
//
// Nothing in this module reads process.env: the caller passes port/host/stateDir explicitly, so
// the MCP adapter keeps its frozen LAN_PEER_MCP_PORT / LAN_PEER_MCP_HOST / LAN_PEER_MCP_STATE_DIR
// contract while the DSH plugin reads its own config.
//
// M13（PLAN §6.7）：单个 wgRuntime 换成 lib/group-registry.mjs 的槽位登记表 —— primary 槽位
// 就是原来的平铺状态目录（现状路径逐字保留），其余槽位落 <root>/groups/g-<n>/。工具调用带
// 可选第三参 scope（{ session } → "session:<id>"，缺省 "default"）做调用域级「当前组」；
// args.group 是选择器（完整 id / 唯一前缀≥4 / 唯一组名 / 槽位键）。A2 之前 protocol.mjs 不
// 认识这些 —— 全部路由在本文件完成：选择器从 args 里剥掉再分发，protocol 看到的仍是它
// 认识的单组 context。
import { DEFAULT_HOST, DEFAULT_PORT, PORT_ENV, createPeerServer } from "../mcp/peer-server.mjs";
import { DEFAULT_PROTOCOL_VERSION, buildStatusPayload, callTool as dispatchTool } from "../mcp/protocol.mjs";
import { createChatStore } from "./chat-store.mjs";
import { createGroupRegistry } from "./group-registry.mjs";
import { loadIdentity, resolveStateDir } from "./identity.mjs";
import { PANEL_DEFAULT_PORT, PANEL_HOST, createPanelServer } from "./panel.mjs";
import { memberStatus } from "./workgroup.mjs";

const DEFAULT_SCOPE_KEY = "default";
// 这几个工具可能改掉槽位里的 wg.json（建组/入组/退组/解散/移交）：分发后再 sync 一次，
// 让登记表（与 instance.groups 视图）立刻反映「槽位生效/变空」。
const SLOT_MUTATING_TOOLS = new Set(["wg_create", "wg_join", "wg_leave", "wg_disband", "wg_transfer_leader"]);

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
 *   callTool: (name: string, args?: object, scope?: { session?: string }) => Promise<{ content: { type: string, text: string }[], isError?: boolean }>,
 *   status: () => { identity: null | { instanceId: string, runId: string, displayName: string },
 *                   transport: { listening: boolean, port: number | null, reason: string },
 *                   heartbeat: { running: boolean } },
 *   groups: Array<{ key: string, workGroupId: string, projectName: string, role: string, heartbeat: boolean }>,
 *   setProtocolVersion: (version: unknown) => string,
 *   context: (scope?: { session?: string }) => object | null,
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
  let registry = null;
  let peerServer = null;
  let currentProtocolVersion = protocolVersion;
  let closing = null;
  // M7: the local read-only panel. null handle = never started / lost the port; the view keeps
  // the honest reason so wg_panel can answer ok:false instead of pretending.
  let panel = null;
  let panelPortActual = null;
  let panelReason = null;
  let panelDisabled = false;
  // M13：传输视图快照 —— 后来才生效的槽位（另一会话进程建的 / 空槽新建的）用它接上同一条
  // listening/port/reason，而不是各自猜。
  let transportState = { listening: false, port: null, reason: "transport-not-started" };

  try {
    identity = loadIdentity({ stateDir });
    chatStore = createChatStore({ stateDir: identity.stateDir });
  } catch (err) {
    log("identity init failed, tool calls will return an error:", err?.message ?? String(err));
  }

  /** peer-server 的「组 store 包」：一个槽位运行时的组级 store 一袋子（实例级三件套走顶层）。 */
  function bagOf(runtime) {
    if (!runtime) return null;
    return {
      workGroupStore: runtime.workGroup,
      taskStore: runtime.taskStore,
      resourceStore: runtime.resourceStore,
      resourceIndex: runtime.resourceIndex,
      tokenUses: runtime.tokenUses,
      stageStore: runtime.stages,
    };
  }

  /**
   * 槽位后来才生效（onActivate）：传输视图所有进程都接；心跳循环与成员首拉**只有拥有传输
   * 端口**的进程做（PLAN §6.7 设计 11）—— ZCode 的现实是一会话一进程共目录，抢不到口的
   * 进程若也起循环，同一身份的两个进程就会同时心跳、同时拉任务、同时写任务账本。启动路径
   * 与此一致：监听成功的进程在 startTransport 里起全部运行时，失败的进程一个都不起。
   */
  function activateSlot(runtime) {
    if (!runtime) return;
    try {
      runtime.setTransport({ ...transportState });
    } catch (err) {
      log("slot transport view failed:", err?.message ?? String(err));
    }
    if (transportState.listening !== true) {
      log("slot heartbeat left to the process that owns the peer transport");
      return;
    }
    try {
      runtime.agent.start();
    } catch (err) {
      log("slot heartbeat start failed:", err?.message ?? String(err));
    }
    if (runtime.workGroup.raw()?.role === "member") {
      runtime.tasks
        .sync()
        .then((out) => log(`slot task sync ok=${out.ok} pulled=${out.pulled ?? 0} resent=${out.resent ?? 0}`))
        .catch((err) => log("slot task sync failed:", err?.message ?? String(err)));
    }
  }

  /** 槽位变回空槽（onDeactivate）：运行时已被登记表停掉，调用域回落由登记表兜底，这里只记一行。 */
  function deactivateSlot(runtime) {
    log("slot went empty; its group state is archived and scopes fall back");
    void runtime;
  }

  if (identity) {
    try {
      registry = createGroupRegistry({
        identity,
        stateDir: identity.stateDir,
        log,
        wake,
        ...(wakeSpawn ? { wakeSpawn } : {}),
        onActivate: activateSlot,
        onDeactivate: deactivateSlot,
      });
    } catch (err) {
      log("work group runtime init failed, work group tools will return an error:", err?.message ?? String(err));
    }
  }

  async function startTransport() {
    const primary = registry?.primary?.() ?? null;
    if (!primary) return;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      transportState = { listening: false, port: 0, reason: `${PORT_ENV} is not a usable port` };
      for (const runtime of registry.allRuntimes()) runtime.setTransport({ ...transportState });
      log(`${PORT_ENV} is not a usable port; peer transport stays down`);
      return;
    }
    try {
      peerServer = createPeerServer({
        identity,
        // 实例级三件套与 primary 的组级 store（旧「一袋子 store」签名逐字保留）……
        peerStore: primary.peerStore,
        pairCodeStore: primary.pairCodeStore,
        workGroupStore: primary.workGroup,
        taskStore: primary.taskStore,
        // M4: the provider half serves GET /v1/res/<id>; the leader half signs tokens.
        resourceStore: primary.resourceStore,
        resourceIndex: primary.resourceIndex,
        tokenUses: primary.tokenUses,
        // M5: the member half of a stage close lands here (POST /v1/wg/stage).
        stageStore: primary.stages,
        // M6: disband/handover. The member half of POST /v1/wg/disband keeps the one-line record.
        disbandStore: registry.shared.disbandStore,
        // M13（PLAN §6.7 设计 6）：加上按组解析器 —— 带 workGroupId 的线上路由先找到组再处理。
        groups: {
          byWorkGroupId: (id) => bagOf(registry.byWorkGroupId(id)),
          all: () => registry.all().map(bagOf),
        },
        port,
        host,
        log,
      });
      const addr = await peerServer.listen();
      transportState = { listening: true, port: addr.port, reason: null };
      for (const runtime of registry.allRuntimes()) runtime.setTransport({ ...transportState });
      log(`peer transport listening on ${host}:${addr.port}`);
    } catch (err) {
      peerServer = null;
      // EADDRINUSE 这类原因原样留在工具面：wg_status.transport.reason。
      transportState = { listening: false, port, reason: err?.code ?? err?.message ?? String(err) };
      for (const runtime of registry.allRuntimes()) runtime.setTransport({ ...transportState });
      log(`peer transport unavailable (${err?.code ?? err?.message ?? err}); outbound work group calls still work`);
      return;
    }
    for (const runtime of registry.allRuntimes()) {
      runtime.agent.start();
      // 上线即续上（PLAN §3.2 第 3 条）：成员槽位一活就拉一次队列并把没送达的复命补齐。
      if (runtime.workGroup.raw()?.role === "member") {
        runtime.tasks
          .sync()
          .then((out) => log(`startup task sync ok=${out.ok} pulled=${out.pulled ?? 0} resent=${out.resent ?? 0}`))
          .catch((err) => log("startup task sync failed:", err?.message ?? String(err)));
      }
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
   * M13：面板看哪个组。?group= 选择器（panel.mjs 尚未转发查询串，参数形参先备好 —— 见交付
   * 报告）→ 该组；否则 default 调用域的当前组；一个组都没有 → primary（现状：组外视图）。
   */
  function panelRuntime(panelQuery) {
    if (!registry) return null;
    const selector =
      typeof panelQuery?.group === "string" && panelQuery.group.trim() !== "" ? panelQuery.group.trim() : null;
    if (selector !== null) {
      let resolved = null;
      try {
        resolved = registry.resolve(selector);
      } catch {
        resolved = null; // 面板是只读视图：歧义也按「看当前组」处理，不把错误甩给浏览器
      }
      return resolved ?? registry.current(DEFAULT_SCOPE_KEY) ?? registry.primary();
    }
    return registry.current(DEFAULT_SCOPE_KEY) ?? registry.primary();
  }

  /**
   * M7: the /state payload. The group/member/task/wake view comes from the SAME builder the
   * wg_status tool uses (buildStatusPayload over the selected slot's context) — the panel and
   * the tool face cannot drift. stageTrail()/resourceLedger() add the two views wg_status does
   * not carry (stage history, resource rows), read from the same stores the tools read.
   * M13：实例同时在多个组里时追加 groups / current 两键；单组且未点名 group 时与现在的
   * 形状逐字一致。
   */
  function panelState(panelQuery) {
    const runtime = panelRuntime(panelQuery);
    if (!identity || !chatStore || !runtime) return { ok: false, reason: "unavailable" };
    const ctx = ctxFor(runtime, DEFAULT_SCOPE_KEY);
    const payload = {
      ...buildStatusPayload(ctx),
      stages: runtime.stageTrail(),
      resources: runtime.resourceLedger(),
    };
    if (registry.all().length > 1) {
      // 与 wg_groups / context.groups.list() 同一形状（group/name/role/current/members/tasks）
      payload.groups = ctx.groups.list();
      payload.current = ctx.groups.current;
    } else {
      // 单组（且未点名 group）时与现在的形状逐字一致：groups / current 两键不出现。
      delete payload.groups;
      delete payload.current;
    }
    return payload;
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
  // 复用不重写：四个动作全部经由与 MCP 工具面同一条 instance 路由（routedCall）—— 组选择、
  // 模型白名单预检、任务归属校验、解散清场全部继承，这里只做参数搬运和结果裁剪。工具面把
  // WorkGroupError / TaskStoreError 折进 InvalidParamsError 时带着稳定码前缀
  //（"<code>: <message>"，见 callerFault / toolApprove），面板按前缀取码原样透传，不吞不改；
  // 带 isError 的结构化错误（errorResult）码在 payload.code。M13：写端点 body.group 走同一条
  // 组路由（作用于所指的组，而不是当前组）。

  /** The tool-face stable code, when the error message carries the "<code>: <message>" prefix. */
  function panelErrorCode(err) {
    const match = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)+):\s/.exec(err instanceof Error ? err.message : String(err));
    return match ? match[1] : null;
  }

  /** One tool call through the SAME routed dispatcher the MCP face uses, reduced to { status, payload }. */
  async function panelAction(name, args, pick) {
    let result;
    try {
      result = await routedCall(name, args);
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

  /** 面板写体里的 group（非空字符串）随参数进同一条路由规则。 */
  function withGroupArg(body, args) {
    if (typeof body?.group === "string" && body.group.trim() !== "") args.group = body.group.trim();
    return args;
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
   * The write-face table the panel asks for on every POST. null unless the CURRENT group
   * (default scope) has this instance as its leader WITH a group: member role and the
   * group-less state keep the write face unmounted (the shell answers 403), and a disband
   * flips it off without a restart.
   */
  function panelActions() {
    const runtime = registry ? (registry.current(DEFAULT_SCOPE_KEY) ?? registry.primary()) : null;
    const state = runtime?.workGroup?.raw?.() ?? null;
    if (!state || state.role !== "leader") return null;
    return {
      projectName: state.projectName,
      approve: (body) =>
        panelAction("wg_approve", withGroupArg(body, { peerId: body?.peerId }), () => ({ ok: true, peerId: body?.peerId ?? null })),
      spawn: (body) =>
        panelAction("wg_spawn", withGroupArg(body, panelSpawnArgs(body)), (p) => ({
          ok: true,
          taskId: p.task?.taskId ?? null,
          status: p.task?.status ?? null,
        })),
      interrupt: (body) =>
        panelAction("wg_interrupt", withGroupArg(body, panelInterruptArgs(body)), (p) => ({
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
    if (!identity || !registry) {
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

  /**
   * M13 契约（与 A2 的工具面）：context().groups —— 本实例多组视图，字段名一字不差。
   * `current` 是读取时求值的 getter：同一个 ctx 先 use() 再读 current 拿到的是新值。
   */
  function groupsView(scopeKey) {
    return {
      get multi() {
        return registry.all().length > 1;
      },
      get current() {
        return registry.currentGroupId(scopeKey);
      },
      list() {
        const currentId = registry.currentGroupId(scopeKey);
        return registry.all().map((slotRuntime) => {
          const status = slotRuntime.workGroup.status();
          const members = { active: 0, pending: 0, offline: 0 };
          for (const member of status?.members ?? []) {
            const state = memberStatus(member, Date.now());
            if (state === "active" || state === "pending" || state === "offline") members[state] += 1;
            // left 等其余状态不计入三档（成员表是历史，不冒充在线人数）。
          }
          const summary = slotRuntime.tasks.summary();
          return {
            group: status?.workGroupId ?? null,
            name: status?.projectName ?? "",
            role: status?.role ?? null,
            current: status != null && status.workGroupId === currentId,
            members,
            tasks: { total: summary.total, byStatus: { ...summary.byStatus } },
          };
        });
      },
      use(selector) {
        try {
          const id = registry.setCurrent(scopeKey, selector);
          return id === null ? { ok: false, error: "unknown-group" } : { ok: true, workGroupId: id };
        } catch (err) {
          if (err?.code === "ambiguous-group") return { ok: false, error: "ambiguous-group" };
          throw err;
        }
      },
      view(selector) {
        let resolved = null;
        try {
          resolved = registry.resolve(selector);
        } catch {
          return null; // 歧义与找不到一样回 null；错误面由 use() 负责
        }
        if (!resolved) return null;
        const status = resolved.workGroup.status();
        if (!status) return null;
        // 与 wg_status 的 workGroup 视图同形：成员补 lastStage，末尾补按组过滤的 lastDisbanded。
        const view = { ...status };
        if (status.role === "member" && typeof resolved.stages?.last === "function") {
          view.lastStage = resolved.stages.last();
        }
        view.lastDisbanded = registry.disbandView(resolved).last();
        return view;
      },
      memberSlot(workGroupId) {
        if (typeof workGroupId !== "string" || workGroupId === "") return null;
        const slotRuntime = registry.byWorkGroupId(workGroupId);
        const state = slotRuntime?.workGroup.raw();
        if (!state || state.role !== "member") return null;
        return { workGroupId: state.workGroupId, projectName: state.projectName };
      },
    };
  }

  /**
   * 一个槽位的工具面 context：单组 context 原样（runtime.context()），再加两处组合层的缝 ——
   * lastDisbanded 按组过滤；配对码带上「签发它的组」（issue 时现读本槽位组 id：wg_create 是
   * 先建组后发码，码上的组就是刚建出来的那个；槽位没组时为 null，redeem 方按旧口径回落）。
   */
  function ctxFor(runtime, scopeKey = DEFAULT_SCOPE_KEY) {
    const ctx = {
      identity,
      chatStore,
      protocolVersion: currentProtocolVersion,
      log,
      panel: { view: panelView },
      ...runtime.context(),
    };
    ctx.disbandStore = registry.disbandView(runtime);
    ctx.pairCodeStore = {
      ...runtime.pairCodeStore,
      issue: (opts = {}) =>
        runtime.pairCodeStore.issue({
          ...opts,
          workGroupId: runtime.workGroup.raw()?.workGroupId ?? (typeof opts.workGroupId === "string" ? opts.workGroupId : null),
        }),
    };
    ctx.groups = groupsView(scopeKey);
    return ctx;
  }

  /** 与 mcp/protocol.mjs 的 errorResult 同形的工具结果错误（unknown-group / ambiguous-group）。 */
  function groupError(code, message) {
    return {
      content: [{ type: "text", text: JSON.stringify({ ok: false, code, message }, null, 2) }],
      isError: true,
    };
  }

  function scopeKeyOf(scope) {
    return scope && typeof scope === "object" && typeof scope.session === "string" && scope.session.trim() !== ""
      ? `session:${scope.session.trim()}`
      : DEFAULT_SCOPE_KEY;
  }

  function parseResultPayload(result) {
    try {
      return JSON.parse(result?.content?.[0]?.text ?? "");
    } catch {
      return null;
    }
  }

  /**
   * 一次工具调用的槽位路由（M13）：wg_create / wg_join 有自己的槽位语义（建组/入组走空槽，
   * 空的 primary 最优先 = 现状路径；当前组是本实例领导且同名 → 幂等回当前组）；其余工具
   * args.group 选择器优先，没有选择器落调用域当前组，最后 primary 兜底（组外视图 = 现状）。
   * 选择器成功解析后从 args 里剥掉 —— protocol.mjs 看到的入参与它认识的 schema 一致。
   */
  function routeTool(name, args, scopeKey) {
    const clean = { ...args };
    // wg_use 的 group 是它自己的参数（要切的目标），不是组选择器 —— 原样留给工具面。
    if (name !== "wg_use") delete clean.group;
    const primary = registry.primary();
    if (name === "wg_create") {
      const projectName = typeof args.projectName === "string" ? args.projectName.trim() : "";
      // 不在任何组（或参数明显不合法要交给工具面拒绝时）→ primary，现状路径一字不动。
      if (registry.all().length === 0 || projectName === "") return { args: clean, runtime: primary };
      const current = registry.current(scopeKey) ?? primary;
      const state = current.workGroup.raw();
      if (state && state.role === "leader" && state.projectName === projectName) {
        return { args: clean, runtime: current };
      }
      const slot = registry.acquireEmpty();
      return { args: clean, runtime: slot.runtime, slotKey: slot.key };
    }
    if (name === "wg_join") {
      // 无参 wg_join 只回报视图（不碰网络），不占槽；真正入组才取空槽。
      const acts = typeof args.code === "string" || (typeof args.endpoint === "string" && args.endpoint.trim() !== "");
      if (!acts) return { args: clean, runtime: registry.current(scopeKey) ?? primary };
      const slot = registry.acquireEmpty();
      return { args: clean, runtime: slot.runtime, slotKey: slot.key };
    }
    const selector = name !== "wg_use" && typeof args.group === "string" && args.group.trim() !== "" ? args.group.trim() : null;
    if (selector !== null) {
      let resolved = null;
      try {
        resolved = registry.resolve(selector);
      } catch (err) {
        if (err?.code === "ambiguous-group") {
          return { args: clean, error: groupError("ambiguous-group", err.message) };
        }
        throw err;
      }
      if (!resolved) {
        return { args: clean, error: groupError("unknown-group", `no group in this instance matches "${selector}"`) };
      }
      return { args: clean, runtime: resolved };
    }
    return { args: clean, runtime: registry.current(scopeKey) ?? primary };
  }

  /** 所有工具调用（MCP 面、DSH 面、面板写端点）共用的路由 + 派发 + 槽位重扫。 */
  async function routedCall(name, args, scope) {
    if (!registry) return await dispatchTool(name, args, context());
    const scopeKey = scopeKeyOf(scope);
    registry.sync();
    const routed = routeTool(name, args ?? {}, scopeKey);
    if (routed.error) return routed.error;
    let result;
    try {
      result = await dispatchTool(name, routed.args, ctxFor(routed.runtime, scopeKey));
    } finally {
      if (SLOT_MUTATING_TOOLS.has(name)) registry.sync();
    }
    // wg_create / wg_join 成功后新槽位成为该调用域的当前组（PLAN §6.7 设计 3）。
    if (routed.slotKey && result?.isError !== true && parseResultPayload(result)?.ok === true) {
      registry.setCurrent(scopeKey, routed.slotKey);
    }
    return result;
  }

  function context(scope) {
    if (!identity || !chatStore) return null;
    if (!registry) {
      return {
        identity,
        chatStore,
        protocolVersion: currentProtocolVersion,
        log,
        panel: { view: panelView },
      };
    }
    const scopeKey = scopeKeyOf(scope);
    return ctxFor(registry.current(scopeKey) ?? registry.primary(), scopeKey);
  }

  /** The MCP tool result shape ({ content, isError? }); throws the same errors the MCP face maps. */
  async function callTool(name, args, scope) {
    await ready;
    return await routedCall(name, args, scope);
  }

  function status() {
    const primaryRuntime = registry?.primary?.() ?? null;
    const self = primaryRuntime?.self ?? null;
    return {
      identity: identity
        ? { instanceId: identity.instanceId, runId: identity.runId, displayName: identity.displayName }
        : null,
      transport: {
        listening: self?.listening === true,
        port: self?.port ?? null,
        reason: typeof self?.reason === "string" && self.reason !== "" ? self.reason : "transport-not-started",
      },
      heartbeat: { running: primaryRuntime?.agent?.running === true },
      // M8：唤醒器的只读视图（布尔与计数，无路径、无正文）。
      wake: primaryRuntime?.waking?.stats?.() ?? { enabled: false, running: 0, attempted: 0, lastAt: null, lastCode: null },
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
      for (const runtime of registry ? registry.allRuntimes() : []) {
        try {
          runtime.agent.stop();
        } catch (err) {
          log("heartbeat stop failed:", err?.message ?? String(err));
        }
        // M8: the wake timer and any child it started go with the heartbeat.
        try {
          runtime.waking?.stop?.();
        } catch (err) {
          log("wake stop failed:", err?.message ?? String(err));
        }
        // 尽力而为：成员槽位退出时告诉 leader 一声，失败也无所谓，6 秒超时自会判离线。
        try {
          const left = await runtime.leaveOnce({ timeoutMs: 800 });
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
      // 登记表收场：全部运行时停掉（primary 的运行时对象留着，status() 还要读它的视图）。
      try {
        registry?.close();
      } catch (err) {
        log("registry close failed:", err?.message ?? String(err));
      }
      // The socket is gone, so the tool face must stop claiming a listener.
      try {
        registry?.primary()?.setTransport({ listening: false, reason: "closed" });
      } catch (err) {
        log("transport view reset failed:", err?.message ?? String(err));
      }
    })();
    return closing;
  }

  return {
    callTool,
    status,
    setProtocolVersion,
    context,
    close,
    // M13：只读的在组槽位视图（登记表 list()），供测试与面板用；不含任何路径。
    // 每行多带一个 heartbeat 布尔（PLAN §6.7 设计 11 的观测点）：该槽位的心跳循环是否在
    // **本进程**里跑着 —— 非拥有传输端口的进程恒为 false（心跳由拥有者负责）。
    get groups() {
      if (!registry) return [];
      return registry.list().map((row) => ({
        ...row,
        heartbeat: registry.byWorkGroupId(row.workGroupId)?.agent?.running === true,
      }));
    },
  };
}
