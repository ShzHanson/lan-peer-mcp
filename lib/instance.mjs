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
//
// M13 A1b（多进程补洞）：ZCode 的现实是一会话一进程、全部共用同一个状态目录 ——
//   · 传输/面板端口只属于抢到的那个进程；标记文件（只写不删）记录「这个端口上一次由本实例
//     的某个进程持有」，是否还活着靠 pid 探活。端点事实是**实例级**的：只要同实例还有活着的
//     持有者，工具面/面板就照常可用（heldBy:"another-process"），transportGate 不再误伤
//     非拥有者会话；
//   · 拥有者进程定时重扫槽位（别的会话进程 wg_join 进来的成员槽位不靠工具调用来发现）；
//   · 持有者退出后，撞过它的端口的同实例进程按标记接管（传输与面板各自独立）；
//   · 心跳归属不变：只有本进程真的持有端口时才起循环（activateSlot 闸门）。
//
// M14（PLAN §6.9）：一个实例多个身份的组合层接线 —— 组包带上所属身份（bagOf）、身份名册
// 每次请求现取交给传输层（identityRoster）、wg_create / wg_join 认识 identity: "new"（取无
// 身份空槽生成新身份；这次调用没建成组就在 finally 里回滚），组列表每行带身份（wg_groups /
// wg_status 与面板同源）。
import fs from "node:fs";
import path from "node:path";

import { DEFAULT_HOST, DEFAULT_PORT, PORT_ENV, createPeerServer } from "../mcp/peer-server.mjs";
// M14：InvalidParamsError 也从协议面引入 —— claimSlot 把「identity 模式不合法」的 TypeError
// 折成调用方自己的错（JSON-RPC 面答 -32602），不能让它落成 -32603 内部错误。
import {
  DEFAULT_PROTOCOL_VERSION,
  InvalidParamsError,
  buildStatusPayload,
  callTool as dispatchTool,
} from "../mcp/protocol.mjs";
import { createChatStore } from "./chat-store.mjs";
import { createGroupRegistry, GroupRegistryError } from "./group-registry.mjs";
import { loadIdentity, resolveStateDir, writeJson0600 } from "./identity.mjs";
import { PANEL_DEFAULT_PORT, PANEL_HOST, PANEL_TOKEN_FILE_NAME, createPanelServer } from "./panel.mjs";
import { memberStatus } from "./workgroup.mjs";

const DEFAULT_SCOPE_KEY = "default";
// 这几个工具可能改掉槽位里的 wg.json（建组/入组/退组/解散/移交）：分发后再 sync 一次，
// 让登记表（与 instance.groups 视图）立刻反映「槽位生效/变空」。
const SLOT_MUTATING_TOOLS = new Set(["wg_create", "wg_join", "wg_leave", "wg_disband", "wg_transfer_leader"]);

// M13 A1b：同实例多进程的两个「谁持有端口」标记。只写不删：进程崩溃时没人来得及删，
// 语义是「这个端口上一次由本实例的某个进程持有」，是否还活着靠 pid 探活（writeJson0600 原子写）。
export const TRANSPORT_OWNER_FILE_NAME = "transport-owner.json";
export const PANEL_OWNER_FILE_NAME = "panel-owner.json";
// 同实例的另一个进程持有端点时，实例级视图带的记号（协议面可据此说明「谁在服务」）。
const HELD_BY_SIBLING = "another-process";

/** 默认的 pid 探活：ESRCH 视为死，EPERM 视为活（进程在但不归我们管），其它异常视为死。 */
function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * 读一份持有者标记，只做形状收敛：没有文件 / 坏 JSON / 缺字段 / pid·port 不是正整数 → null
 * （＝当作没有标记，调用方按现状口径走）。活不活着由调用方决定：实例级视图要探活，
 * 接管定时器只看「有没有一个同实例进程曾经持有过这个端口」。
 */
function readOwnerMark(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const pid = Number(parsed?.pid);
    const port = Number(parsed?.port);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0) return null;
    return { pid, port, at: typeof parsed.at === "string" ? parsed.at : null };
  } catch {
    return null;
  }
}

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
 * @param {number} [options.slotScanMs] M13 A1b：拥有传输端口的进程定时重扫槽位的间隔（默认 3000；
 *        非 >0 的值 = 关闭重扫）。别的会话进程建/入的组不靠本进程的工具调用来发现。非拥有者
 *        进程不起这个定时器。
 * @param {number} [options.transportRetryMs] M13 A1b：端口/面板被同实例的另一进程持有、且那个
 *        进程退出后的接管重试间隔（默认 5000）。没有标记文件（陌生人占口）时不起定时器。
 * @param {number} [options.ownerPid] M13 A1b：写入持有者标记的 pid（默认 process.pid）。测试
 *        注入用，把「同一实例的多个进程」摆进一个进程里。
 * @param {(pid: number) => boolean} [options.pidAlive] M13 A1b：pid 探活（默认 process.kill(pid,0)：
 *        ESRCH 视为死、EPERM 视为活、其它异常视为死）。测试注入用。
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
  slotScanMs = 3000,
  transportRetryMs = 5000,
  ownerPid = process.pid,
  pidAlive = defaultPidAlive,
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
  // M13 A1b：**本进程**是否持有端口（循环归属只看它），以及实例级端点视图的去重缓存。
  let slotScanTimer = null;
  let transportRetryTimer = null;
  let takeoverInFlight = false;
  let takeoverRun = null;
  let appliedEndpointView = "";

  try {
    identity = loadIdentity({ stateDir });
    chatStore = createChatStore({ stateDir: identity.stateDir });
  } catch (err) {
    log("identity init failed, tool calls will return an error:", err?.message ?? String(err));
  }

  /**
   * peer-server 的「组 store 包」：一个槽位运行时的组级 store 一袋子。M13 R2：disbandStore
   * 也进包 —— 是该槽位的那份包装（解散写盘盖上槽位键），写的是实例级那份 disbanded.json；
   * peerStore / pairCodeStore 才是真正的实例级共享，照旧走顶层。
   */
  function bagOf(runtime) {
    if (!runtime) return null;
    return {
      workGroupStore: runtime.workGroup,
      taskStore: runtime.taskStore,
      resourceStore: runtime.resourceStore,
      resourceIndex: runtime.resourceIndex,
      tokenUses: runtime.tokenUses,
      stageStore: runtime.stages,
      disbandStore: registry.disbandStoreOf(runtime),
      // M14（PLAN §6.9 设计 4）：组包带上所属身份 —— 传输层按「组包所属身份」说话（join 响应的
      // instanceId/runId、资源 owner 判定、移交时摘自己那一行）。identityOf 对本登记表的运行时
      // 恒有值；null 时 peer-server 按约定回落顶层身份，不影响旧签名。
      identity: registry.identityOf(runtime),
    };
  }

  // --- M13 A1b：实例级端点视图与持有者标记 ----------------------------------------------

  const transportOwnerFile = () => path.join(identity.stateDir, TRANSPORT_OWNER_FILE_NAME);
  const panelOwnerFile = () => path.join(identity.stateDir, PANEL_OWNER_FILE_NAME);

  /**
   * 实例级端点视图：本进程在听 → 现状；否则同实例还有活着的持有者（标记 + pid 探活）→
   * 照常可用并标 heldBy；都没有 → 现状的 listening:false。transportGate / wg_status / 面板
   * 由此按「这个身份有没有人在服务」回答，而不是按「我这个进程抢没抢到口」。标记每次现读
   * （工具调用前、面板每拍、接管每拍都会走到这里，小文件同步读的代价可忽略）。
   */
  function endpointView() {
    if (transportState.listening === true) {
      return { listening: true, port: transportState.port, reason: null };
    }
    const mark = readOwnerMark(transportOwnerFile());
    if (mark && mark.pid !== ownerPid && pidAlive(mark.pid)) {
      return { listening: true, port: mark.port, reason: null, heldBy: HELD_BY_SIBLING };
    }
    return { ...transportState };
  }

  /** 把实例级视图推给全部运行时（有变化才推）：transportGate / wg_status 的事实源在这里刷新。 */
  function pushEndpointView(force = false) {
    const view = endpointView();
    const key = JSON.stringify(view);
    if (!force && key === appliedEndpointView) return;
    appliedEndpointView = key;
    for (const runtime of registry ? registry.allRuntimes() : []) {
      try {
        runtime.setTransport({ ...view });
      } catch (err) {
        log("slot transport view failed:", err?.message ?? String(err));
      }
    }
  }

  /** 拥有者的槽位重扫定时器：别的会话进程建/入的组不靠本进程的工具调用来发现（洞 a）。 */
  function startSlotScanTimer() {
    if (slotScanTimer !== null || !(Number.isFinite(slotScanMs) && slotScanMs > 0)) return;
    slotScanTimer = setInterval(() => {
      try {
        registry.sync();
        // 重扫发现的新成员槽位连同自愈一起兜：任何被 wg_leave / disband / transfer 停掉的
        // 循环在下一拍（最迟 3 秒）都会被拉回来。
        ensureOwnerLoops();
      } catch (err) {
        log("slot rescan failed:", err?.message ?? String(err));
      }
    }, slotScanMs);
    slotScanTimer?.unref?.();
  }

  function stopTimers() {
    try {
      if (slotScanTimer !== null) clearInterval(slotScanTimer);
    } catch {
      /* a lost timer must not block shutdown */
    }
    slotScanTimer = null;
    try {
      if (transportRetryTimer !== null) clearInterval(transportRetryTimer);
    } catch {
      /* 同上 */
    }
    transportRetryTimer = null;
  }

  /**
   * 拥有者的循环自愈（M13 A1b）：wg_leave / wg_disband / wg_transfer_leader 都会停掉槽位的
   * 心跳（wg-runtime 的既有语义：退出/解散/移交当场收手），而 agent.start 幂等、tick 对
   * 非成员本来就是空转 —— 所以拥有者进程在这些动作之后把在组槽位的循环拉回来即可：移交
   * 后旧 leader 还是成员要继续心跳、退出/解散后再入组要重新心跳。非拥有者进程不调用
   * （它没有循环可起，循环由拥有者负责）。wg-runtime 里退出与解散两处 agent.stop() 不动；
   * 移交那处不停心跳（旧 leader 降为成员后必须继续心跳）。
   */
  function ensureOwnerLoops() {
    if (transportState.listening !== true) return;
    for (const runtime of registry ? registry.all() : []) {
      try {
        if (runtime.agent.running !== true) runtime.agent.start();
      } catch (err) {
        log("slot heartbeat restart failed:", err?.message ?? String(err));
      }
    }
  }

  /**
   * 接管定时器（洞 c）：只在「撞过同实例另一进程的端口且标记在」时起拍。每一拍先重读标记，
   * 拥有者死了端口就空出来 → 本进程重绑（成功 = 全部运行时起循环 + 标记换成自己）。拥有者
   * 还活着时绑定继续失败，安静地等下一拍；陌生人占口（无标记）从头就不起定时器，行为与
   * 现状逐字一致。
   */
  function takeoverTick() {
    if (takeoverInFlight) return;
    if (closing !== null) {
      stopTimers();
      return;
    }
    takeoverInFlight = true;
    const run = (async () => {
      let stillWanted = false;
      pushEndpointView();
      if (transportState.listening !== true && transportState.reason === "EADDRINUSE" && readOwnerMark(transportOwnerFile()) !== null) {
        stillWanted = true;
        await startTransport({ quiet: true });
        if (transportState.listening === true) {
          log("peer transport taken over; the process that held the port is gone");
          startSlotScanTimer();
          ensureOwnerLoops();
        }
      }
      if (panel === null && !panelDisabled && panelReason === "EADDRINUSE" && readOwnerMark(panelOwnerFile()) !== null) {
        stillWanted = true;
        await startPanel({ quiet: true });
        if (panel !== null && panelPortActual !== null) {
          log("panel taken over; the process that held it is gone");
        }
      }
      if (!stillWanted) stopTimers();
    })();
    // close() 会等这一拍落定再拆传输/面板，避免「拍子里刚绑上的端口没人收」的竞态。
    takeoverRun = run;
    run
      .catch((err) => {
        log("takeover tick failed:", err?.message ?? String(err));
      })
      .finally(() => {
        takeoverInFlight = false;
        if (takeoverRun === run) takeoverRun = null;
      });
  }

  function startTakeoverWatch() {
    if (transportRetryTimer !== null) return;
    const transportCandidate =
      transportState.listening !== true &&
      transportState.reason === "EADDRINUSE" &&
      readOwnerMark(transportOwnerFile()) !== null;
    const panelCandidate =
      panel === null && !panelDisabled && panelReason === "EADDRINUSE" && readOwnerMark(panelOwnerFile()) !== null;
    if (!transportCandidate && !panelCandidate) return; // 陌生人占口 / 正常单进程：现状逐字
    transportRetryTimer = setInterval(() => {
      takeoverTick();
    }, Number.isFinite(transportRetryMs) && transportRetryMs > 0 ? transportRetryMs : 5000);
    transportRetryTimer?.unref?.();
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
      runtime.setTransport(endpointView());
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
        // 运期第四批 X 波：空槽认领锁与「多进程」共用同一对注入 —— ownerPid 写进认领文件，
        // pidAlive 判持有者死活。测试把「同一实例的多个进程」摆进一个进程里时两者一起换。
        claimPid: ownerPid,
        pidAlive,
      });
    } catch (err) {
      log("work group runtime init failed, work group tools will return an error:", err?.message ?? String(err));
    }
  }

  /**
   * 本进程尝试持有 peer 端口。quiet = 接管重试拍专用：绑定失败不再刷日志（原因已经在
   * wg_status.transport.reason 里），启动路径保持原样的一条失败日志。
   */
  async function startTransport({ quiet = false } = {}) {
    const primary = registry?.primary?.() ?? null;
    if (!primary) return;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      transportState = { listening: false, port: 0, reason: `${PORT_ENV} is not a usable port` };
      pushEndpointView(true);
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
        // M14（PLAN §6.9 设计 10）：带鉴权结果的请求把已验签身份一起交给解析器 —— 同一个组在
        // 本实例占两个槽位（两个身份）时，按身份挑出属于那个身份的槽位；auth 为 null（配对
        // 路径）或没带身份时回现状口径（第一个命中）。
        groups: {
          byWorkGroupId: (id, auth) => bagOf(registry.byWorkGroupId(id, auth?.identity?.instanceId ?? null)),
          all: () => registry.all().map(bagOf),
        },
        // M14（PLAN §6.9 设计 3/4/12）：身份名册交给传输层 —— 逐身份验签、配对逐身份兑换。
        // 每次请求现取（登记表那边先重扫槽位再读身份文件），别的进程刚建的身份槽位立刻可见。
        identityRoster: () => registry.identityRoster(),
        port,
        host,
        log,
      });
      const addr = await peerServer.listen();
      transportState = { listening: true, port: addr.port, reason: null };
      // M13 A1b：端口现在由本进程持有——落一份只写不删的标记（同实例的其它进程据此知道
      // 「有人服务、谁死了可以接管」）。写失败只记一行，不影响监听本身。
      try {
        writeJson0600(transportOwnerFile(), {
          pid: ownerPid,
          port: addr.port,
          at: new Date().toISOString(),
        });
      } catch (err) {
        log("transport owner mark write failed:", err?.message ?? String(err));
      }
      pushEndpointView(true);
      log(`peer transport listening on ${host}:${addr.port}`);
    } catch (err) {
      peerServer = null;
      // EADDRINUSE 这类原因原样留在工具面：wg_status.transport.reason。
      transportState = { listening: false, port, reason: err?.code ?? err?.message ?? String(err) };
      pushEndpointView(true);
      if (!quiet) {
        log(`peer transport unavailable (${err?.code ?? err?.message ?? err}); outbound work group calls still work`);
      }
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
    // 拥有者定时重扫（洞 a）：别的会话进程 wg_join 进来的成员槽位不靠本进程的工具调用来发现。
    startSlotScanTimer();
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
    pushEndpointView(); // 面板每 3 秒轮询一次：实例级端点视图在这里顺带刷新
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

  /**
   * The wg_panel view: listening (+ how to reach it), disabled, or the honest failure reason.
   * M13 A1b：本进程没有面板、但同实例的另一进程活着持有（标记 + pid 探活 + 它写下的
   * panel-token）→ 照常给出可用视图并标 heldBy —— 面板是实例级事实，与端点同理。
   */
  function panelView() {
    if (panelDisabled) return { ok: false, reason: "disabled" };
    if (panel !== null && panelPortActual !== null) {
      return { ok: true, listening: true, port: panelPortActual, urlPath: `/?token=${panel.token}` };
    }
    const mark = readOwnerMark(panelOwnerFile());
    if (mark && mark.pid !== ownerPid && pidAlive(mark.pid)) {
      const token = readPanelToken();
      if (token !== null) {
        return { ok: true, listening: true, port: mark.port, urlPath: `/?token=${token}`, heldBy: HELD_BY_SIBLING };
      }
    }
    return { ok: false, reason: typeof panelReason === "string" ? panelReason : "unavailable" };
  }

  /** 同实例另一进程持有的面板令牌：<stateDir>/panel-token 首行非空才认（读不到 = null）。 */
  function readPanelToken() {
    try {
      const firstLine = String(fs.readFileSync(path.join(identity.stateDir, PANEL_TOKEN_FILE_NAME), "utf8").split("\n", 1)[0] ?? "").trim();
      return firstLine === "" ? null : firstLine;
    } catch {
      return null;
    }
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
   * The write-face table the panel asks for on every POST. The panel shell passes an optional
   * group selector (non-empty string or null) — null / absent means the calling scope's current
   * group. null table (member role on that group, group-less) keeps the write face unmounted
   * (the shell answers 403), and a disband flips it off without a restart. M13 A1b：四个动作
   * 都随 body.group 进同一条组路由（disband 原来不带，现在也带上）。
   */
  function panelActions(selector) {
    const runtime = panelRuntime({ group: selector });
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
      disband: (body) =>
        panelAction("wg_disband", withGroupArg(body, {}), (p) => ({ ok: true, disbanded: true, workGroupId: p.workGroupId ?? null })),
    };
  }

  /** M7: start the panel after the transport attempt has settled. Never throws, never rejects. */
  function startPanel({ quiet = false } = {}) {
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
        // M13 A1b：面板也是「同实例多进程」的实例级事实 —— 落一份只写不删的持有者标记。
        try {
          writeJson0600(panelOwnerFile(), {
            pid: ownerPid,
            port: addr.port,
            at: new Date().toISOString(),
          });
        } catch (err) {
          log("panel owner mark write failed:", err?.message ?? String(err));
        }
      })
      .catch((err) => {
        panel = null;
        panelReason = typeof err?.code === "string" ? err.code : "unavailable";
        // quiet = 接管重试拍：失败不刷日志（原因已经在 wg_panel 的 reason 里）。
        if (!quiet) {
          log(`panel unavailable (${panelReason}); wg_panel answers ok:false and the tool face is unaffected`);
        }
      });
  }

  // Every tool call waits for the transport attempt to settle, so the first wg_status already
  // sees the honest listening/reason pair instead of "transport-not-started". The panel starts
  // right after the transport attempt (its fate is independent — a busy peer port must not take
  // the panel down, and a busy panel port must not take the tool face down). A1b：都落定后再
  // 看一眼 —— 撞了同实例另一进程的端口且标记在，就起接管定时器（洞 c）；陌生人占口不起。
  const ready = startTransport()
    .catch((err) => {
      log("peer transport start failed:", err?.message ?? String(err));
    })
    .then(startPanel)
    .then(() => {
      startTakeoverWatch();
    });

  /**
   * M13 契约（与 A2 的工具面）：context().groups —— 本实例多组视图，字段名一字不差。
   * `current` 是读取时求值的 getter：同一个 ctx 先 use() 再读 current 拿到的是新值。
   * 运期第四批 X 波追加 `lost`（本调用域最近丢的组，getter 同 current 口径）与
   * `lastDisbanded()`（实例级最近一次解散记录 + 该槽位现在是否为空）—— 次级槽位被解散/
   * 退出之后，当前组悄悄回落，工具面靠这两处看见「刚刚哪个组没了」。再追加
   * `lostMatch(selector)`（按选择器查丢失记录）：wg_use 不经过 routeTool 的选择器解析，
   * 它的 unknown-group 报文靠这个入口与 routeTool 同口径说明原因。
   */
  function groupsView(scopeKey) {
    // M14：运行时 → 槽位键（list() 按槽位比 current 的依据；登记表没暴露逐运行时的键读取，
    // 这里从两份稳定列表对出来 —— all() 与 list() 同序，都是槽位稳定顺序）。
    const slotKeyOfRuntime = (runtime) => {
      const runtimes = registry.all();
      const keys = registry.list().map((row) => row.key);
      const index = runtimes.indexOf(runtime);
      return index >= 0 ? (keys[index] ?? null) : null;
    };
    return {
      get multi() {
        return registry.all().length > 1;
      },
      get current() {
        return registry.currentGroupId(scopeKey);
      },
      get lost() {
        return registry.lostOf(scopeKey);
      },
      // 丢组提示（wg_use 侧）：wg_use 在 protocol.mjs 里直接调 use(selector)，走不到 routeTool
      // 的 unknownGroupMessage —— 报文拼原因时经这个只读入口问登记表，口径与 routeTool 一致。
      lostMatch(selector) {
        return registry.lostMatch(selector);
      },
      lastDisbanded() {
        return registry.lastDisbandedView();
      },
      list() {
        // M14（PLAN §6.9 设计 10）：current 按槽位键比、不按组 id 比 —— 同一组的两个身份各占
        // 一个槽位，只有调用域当前所在的那一行标 current（组 id 会两行全中）。
        const currentSlot = registry.currentSlotKey(scopeKey);
        return registry.all().map((slotRuntime) => {
          const status = slotRuntime.workGroup.status();
          const members = { active: 0, pending: 0, offline: 0 };
          for (const member of status?.members ?? []) {
            // status() 的成员行已经是算好状态的视图行（status 字段，且不带 approved）——把视图行
            // 再喂一遍 memberStatus 会因 approved 缺失把全员判成 pending（真机上 wg_groups 的
            // active 恒为 0 的缺陷）。行上有现成 status 就直接用，没有才重算；口径与
            // protocol.mjs 的 fallbackMemberCounts 一致。
            const state = typeof member?.status === "string" ? member.status : memberStatus(member, Date.now());
            if (state === "active" || state === "pending" || state === "offline") members[state] += 1;
            // left 等其余状态不计入三档（成员表是历史，不冒充在线人数）。
          }
          const summary = slotRuntime.tasks.summary();
          // M14（PLAN §6.9 设计 5）：每行带上该槽位以哪个身份运行（wg_groups / wg_status 顶层
          // 列表同一份）。primary 按「是不是主身份」比，不按槽位比 —— M13 式普通次级槽位也以
          // 主身份运行，同样标 true；只有带自有身份的槽位标 false。
          const slotIdentity = registry.identityOf(slotRuntime);
          const slotKey = slotKeyOfRuntime(slotRuntime);
          return {
            group: status?.workGroupId ?? null,
            name: status?.projectName ?? "",
            role: status?.role ?? null,
            current: slotKey !== null && slotKey === currentSlot,
            ...(slotIdentity
              ? {
                  identity: {
                    instanceId: slotIdentity.instanceId,
                    name: slotIdentity.displayName,
                    primary: slotIdentity.instanceId === identity.instanceId,
                  },
                }
              : {}),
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
        // 与 wg_status 的 workGroup 视图同形：成员补 lastStage，末尾补按槽位归属的 lastDisbanded。
        const view = { ...status };
        if (status.role === "member" && typeof resolved.stages?.last === "function") {
          view.lastStage = resolved.stages.last();
        }
        view.lastDisbanded = registry.disbandView(resolved).last();
        return view;
      },
      /**
       * M14：第二参是「以哪个身份问」—— 同一个组在本实例占两个槽位（两个身份）时，按身份
       * 挑出属于那个身份的槽位再判成员。wg_join 的「已是成员」判定靠它：主身份已是成员、
       * 身份 2 再入同一个组不能被误判成 already。不传回现状口径（第一个命中）。
       */
      memberSlot(workGroupId, instanceId = null) {
        if (typeof workGroupId !== "string" || workGroupId === "") return null;
        const slotRuntime = registry.byWorkGroupId(workGroupId, instanceId);
        const state = slotRuntime?.workGroup.raw();
        if (!state || state.role !== "member") return null;
        return { workGroupId: state.workGroupId, projectName: state.projectName };
      },
    };
  }

  /**
   * 一个槽位的工具面 context：单组 context 原样（runtime.context()），再加两处组合层的缝 ——
   * lastDisbanded 按槽位归属过滤；配对码带上「签发它的组」（issue 时现读本槽位组 id：wg_create 是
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
    // M13 A1b：ctx.self 用**实例级**端点视图覆盖 —— runtime.self 经 wg-runtime 的
    // setTransport 只装 listening/port/reason（那个文件另有并行改造，不动它），而
    // transportGate 与 transportView 要按「这个身份有没有人在服务（含 heldBy）」回答。
    ctx.self = endpointView();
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
   * 取一个空槽并把 slot-busy 折成工具结果形状的错误（GroupRegistryError 带稳定码 —— 认领锁
   * 把所有空槽占满、新建槽位也认领不到时抛出）。M14：identityMode 非 null 时原样交给
   * acquireEmpty（"new" = 认领无身份空槽并生成新身份）；登记表对其它非空值抛 TypeError ——
   * 那是调用方自己的错，按 InvalidParamsError 的既有口径折成 -32602（照 protocol.mjs 的
   * callerFault 写法），绝不能让裸 TypeError 泄成 -32603 内部错误。其余异常原样上抛，按
   * 内部错误走。
   */
  function claimSlot(clean, identityMode = null) {
    try {
      const slot = identityMode === null ? registry.acquireEmpty() : registry.acquireEmpty({ identity: identityMode });
      return {
        args: clean,
        runtime: slot.runtime,
        slotKey: slot.key,
        claimed: slot.claimed === true,
        // identity: "new" 认领刚生成身份时为 true —— routedCall 的 finally 据此决定失败时
        // 要不要把身份回滚掉（keepIdentity:false）。
        freshIdentity: slot.freshIdentity === true,
      };
    } catch (err) {
      if (err instanceof GroupRegistryError) {
        return { args: clean, error: groupError(err.code, err.message) };
      }
      if (err instanceof TypeError) {
        throw new InvalidParamsError(err.message);
      }
      throw err;
    }
  }

  /**
   * unknown-group 的报文：选择器命中一条「丢了的组」记录时说明那个组怎么了（解散/退出的
   * 时刻），错误码不变 —— 唤醒的会话拿着旧 group 选择器来调工具时，报文直接给出可行动的
   * 原因，而不是一句找不到。
   */
  function unknownGroupMessage(selector) {
    const lost = registry.lostMatch(selector);
    if (!lost) return `no group in this instance matches "${selector}"`;
    return lost.reason === "disbanded"
      ? `no group in this instance matches "${selector}": that group was disbanded at ${lost.at}`
      : `no group in this instance matches "${selector}": this machine left that group at ${lost.at}`;
  }

  /**
   * 一次工具调用的槽位路由（M13）：wg_create / wg_join 有自己的槽位语义（建组/入组一律走
   * acquireEmpty() 过认领锁 —— 它把空着的 primary 排在第一个，所以「实例不在任何组」的
   * primary 也受保护；projectName 为空不占槽，交给工具面拒绝；当前组是本实例领导且同名 →
   * 幂等回当前组）；其余工具 args.group 选择器优先，没有选择器落调用域当前组，最后 primary
   * 兜底（组外视图 = 现状）。选择器成功解析后从 args 里剥掉 —— protocol.mjs 看到的入参与它
   * 认识的 schema 一致。
   *
   * 运期第四批 X 波：不带 group 的确定性回落（只在多组实例上启用，单组路径逐字不变）——
   * 被唤醒的会话常常忘了带 group：wg_report / wg_correct / wg_interrupt 带着非空 taskId 时，
   * 恰好只有一个在组槽位的账本里有它 → 路由到那个槽位（即使它不是当前组）；wg_tasks 在当前
   * 槽位没有欠复命任务、而恰好只有一个别的成员槽位有 → 路由到那个槽位。哪都没有 / 有歧义 /
   * 读不到 → 照旧走当前组，让工具面给出既有的错误，绝不猜。
   */
  function routeTool(name, args, scopeKey) {
    const clean = { ...args };
    // wg_use 的 group 是它自己的参数（要切的目标），不是组选择器 —— 原样留给工具面。
    if (name !== "wg_use") delete clean.group;
    // M14：identity 是 wg_create / wg_join 的模式入参（"new"），路由在它剥掉之后才分发 ——
    // protocol.mjs 的 inputSchema 才能保持 additionalProperties:false。只这两个工具认识它。
    if (name === "wg_create" || name === "wg_join") delete clean.identity;
    const identityMode =
      (name === "wg_create" || name === "wg_join") && args.identity !== null && args.identity !== undefined
        ? args.identity
        : null;
    const primary = registry.primary();
    if (name === "wg_create") {
      const projectName = typeof args.projectName === "string" ? args.projectName.trim() : "";
      // 参数明显不合法（要交给工具面拒绝）→ primary，不占槽。
      if (projectName === "") return { args: clean, runtime: primary };
      const current = registry.current(scopeKey) ?? primary;
      const state = current.workGroup.raw();
      // M14：identity: "new" 是调用方明说要「新身份建新组」—— 不走幂等捷径（那会把入参
      // 悄悄丢掉、以主身份回当前组）；显式给了身份模式就按模式取槽（非法值由 claimSlot 折错）。
      if (
        identityMode === null &&
        state &&
        state.role === "leader" &&
        state.projectName === projectName
      ) {
        return { args: clean, runtime: current };
      }
      return claimSlot(clean, identityMode);
    }
    if (name === "wg_join") {
      // 无参 wg_join 只回报视图（不碰网络），不占槽；真正入组才取空槽（过认领锁）。
      const acts = typeof args.code === "string" || (typeof args.endpoint === "string" && args.endpoint.trim() !== "");
      if (!acts) return { args: clean, runtime: registry.current(scopeKey) ?? primary };
      return claimSlot(clean, identityMode);
    }
    const selector = name !== "wg_use" && typeof args.group === "string" && args.group.trim() !== "" ? args.group.trim() : null;
    if (selector !== null) {
      let resolved = null;
      try {
        // M14（PLAN §6.9 设计 10）：带上调用域 —— 同一个组的组 id 在两个身份槽位里出现时，
        // 「当前槽位优先」的裁决要用 scopeKey；不带就恒报歧义。
        resolved = registry.resolve(selector, scopeKey);
      } catch (err) {
        if (err?.code === "ambiguous-group") {
          return { args: clean, error: groupError("ambiguous-group", err.message) };
        }
        throw err;
      }
      if (!resolved) {
        return { args: clean, error: groupError("unknown-group", unknownGroupMessage(selector)) };
      }
      return { args: clean, runtime: resolved };
    }
    if (registry.all().length > 1) {
      if (name === "wg_report" || name === "wg_correct" || name === "wg_interrupt") {
        const taskId = typeof args.taskId === "string" && args.taskId.trim() !== "" ? args.taskId.trim() : null;
        if (taskId !== null) {
          const runtime = registry.findByTaskId(taskId);
          if (runtime) return { args: clean, runtime };
        }
      }
      if (name === "wg_tasks") {
        const runtime = registry.owingFallbackTarget(scopeKey);
        if (runtime) return { args: clean, runtime };
      }
    }
    return { args: clean, runtime: registry.current(scopeKey) ?? primary };
  }

  /** 所有工具调用（MCP 面、DSH 面、面板写端点）共用的路由 + 派发 + 槽位重扫。 */
  async function routedCall(name, args, scope) {
    if (!registry) return await dispatchTool(name, args, context());
    const scopeKey = scopeKeyOf(scope);
    registry.sync();
    // M13 A1b：每次工具调用前刷新实例级端点视图（同实例的持有者可能刚死/刚接管）。
    pushEndpointView();
    const routed = routeTool(name, args ?? {}, scopeKey);
    if (routed.error) return routed.error;
    let result;
    try {
      result = await dispatchTool(name, routed.args, ctxFor(routed.runtime, scopeKey));
    } finally {
      if (SLOT_MUTATING_TOOLS.has(name)) registry.sync();
      // 认领释放（运期第四批 X 波）：成功时 wg.json 已经落盘（槽位不再空），失败/抛错时槽位
      // 保持空 —— 两种情况都不该留认领文件；进程在这之间崩溃则靠 pid 探活 / TTL 失效接管。
      // M14（PLAN §6.9 设计 11）：identity: "new" 的认领还要区分成败 —— 这次调用没有建成组
      // （isError 或载荷 ok !== true，含 dispatchTool 抛错）→ keepIdentity:false 把刚生成的
      // 身份回滚掉，不留闲置身份；建成了组（身份属于它）或普通取槽 → 缺省口径（身份照旧保留）。
      if (routed.claimed) {
        const built = result?.isError !== true && parseResultPayload(result)?.ok === true;
        const rollbackIdentity = routed.freshIdentity === true && !built;
        registry.releaseClaim(routed.slotKey, rollbackIdentity ? { keepIdentity: false } : {});
      }
      // 循环自愈：wg_leave / wg_disband / wg_transfer_leader 当场停掉的心跳，拥有者进程
      // 在这一拍立刻拉回来（非拥有者不调用 —— 循环归拥有者）。
      if (transportState.listening === true) ensureOwnerLoops();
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
      // M13 A1b：先把两个实例级定时器摘掉（重扫 / 接管重试），避免收场途中再触发任何动作；
      // takeoverTick 的入口也会看到 closing 不为 null 而自行收手。已在飞的那一拍要等完 ——
      // 它可能刚绑上端口，不等完就会出现「没人收的监听口」。
      stopTimers();
      await ready;
      if (takeoverRun) {
        try {
          await takeoverRun;
        } catch {
          /* the tick already logged its own failure */
        }
      }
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
      // The socket is gone, so the tool face must stop claiming a listener. M13 A1b：本进程的
      // 传输状态也要一并归零 —— ctx.self 是 endpointView() 的现读结果，transportState 不归零
      // 的话 close 之后的 wg_status 还会报「在监听」。
      transportState = { listening: false, port: transportState.port, reason: "closed" };
      appliedEndpointView = "";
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
