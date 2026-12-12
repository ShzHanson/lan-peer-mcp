// M13（PLAN §6.7）：单实例多组的槽位（slot）登记表 —— 组合层多组的大脑。
//
// 一个实例 = 一份身份 + 一张配对表 + 一个传输端口 + N 个槽位；每个「在组」的槽位一个
// createWgRuntime（单组、经过实战的代码原样复用，不重写）。现有平铺状态目录就是 primary
// 槽位（零迁移）；其余槽位落 <stateDir>/groups/g-<n>/，各自有完整的组级文件（wg/tasks/
// resources/stages/downloads/wake.json/dsh 台账），实例级三件套（peers.json / 烧录哈希 /
// disbanded.json）经 shared 落在根目录。槽位里没有能解析的 wg.json 即为空槽：可被
// acquireEmpty() 复用（空槽优先于新建目录，空 primary 最优先），组被解散/退出后槽位变回
// 空槽 —— 所以「建组→解散→再建组」的旧流程仍走 primary，与今天逐字一致。
//
// 稳定顺序：primary 第一，其余按 n 升序。多进程（ZCode 一会话一进程共目录）靠 sync()：
// 每次工具调用前重扫各槽位 wg.json，新出现的在组槽位建运行时，消失的停掉并关闭 ——
// 另一个进程建/散的槽位，本进程下一次调用就能看到。
//
// 路径只在本模块与 instance.mjs 之间流动：list() 的只读视图不含任何路径。
//
// 运期第四批 X 波：空槽认领锁。wg_join 是「先取槽 → 网络入组 → 成功才落 wg.json」，中间几百
// 毫秒到几秒里另一个会话进程（ZCode 一会话一进程共目录）也来建组/入组，就会取到同一个槽，
// 后写的 wg.json 把先入的组覆盖掉。<槽位目录>/slot-claim.json { pid, at } 用独占创建（wx）当
// 锁：两个进程同时抢只有一个成功（另一个 EEXIST 换下一槽）。持有者 pid 探活为死、或时间戳
// 超过 TTL 的认领视为失效，可被下一次认领接管 —— 进程在认领与释放之间崩溃也不会把槽位钉死。
// 同一进程重复进入（认领文件里是自己的 pid）视为自己的，直接复用。

import fs from "node:fs";
import path from "node:path";

import { createDisbandStore } from "./disband-store.mjs";
import { ensureDir0700 } from "./identity.mjs";
import { createPairCodeStore, createPeerStore } from "./pair-store.mjs";
import { WAKE_CONFIG_FILE_NAME } from "./wake-runner.mjs";
import { WG_FILE_NAME } from "./workgroup.mjs";
import { createWgRuntime } from "./wg-runtime.mjs";

export const GROUPS_DIR_NAME = "groups";
export const PRIMARY_SLOT_KEY = "primary";
const SLOT_DIR_PATTERN = /^g-(\d+)$/;
// 选择器前缀匹配的最短长度（PLAN §6.7 设计 2）：完整 id / 唯一前缀≥4 / 唯一组名 / 槽位键。
export const GROUP_SELECTOR_MIN_PREFIX = 4;
// 空槽认领锁的文件名（导出给测试与排错；内容 { pid, at }，0600）。只在「取槽 → wg.json 落盘」
// 的窗口里存在：routedCall 的 finally 里成功/失败都释放，成功建组后不留痕。
export const SLOT_CLAIM_FILE_NAME = "slot-claim.json";
const DEFAULT_CLAIM_TTL_MS = 120000;
// 现有空槽全被占时，新建 g-<n> 目录再认领的尝试上限（两个进程同时新建也不会互相钉死）。
const MAX_NEW_SLOT_ATTEMPTS = 16;
// 「丢了的组」两处记录各留最近多少条（按组 id 一份、按调用域一份）。
const LOST_HISTORY_LIMIT = 16;
// 运期第三期 v2 的唤醒子进程身份目录名在 wake-runner 里以 WAKE_CHILD_STATE_DIR_NAME 私有；
// 这里不需要它 —— 槽位运行时把整个 stateDir 交给 wake spec，子目录名是 runner 的事。

export class GroupRegistryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "GroupRegistryError";
    this.code = code;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 认领锁的默认 pid 探活：ESRCH 视为死，EPERM 视为活（进程在但不归我们管），其它异常视为死。 */
function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * 槽位登记表。
 *
 * @param {object} options
 * @param {object} options.identity 实例身份（loadIdentity 的产物，含 stateDir）。
 * @param {string} options.stateDir 根状态目录（primary 槽位 = 它本身）。
 * @param {(...parts: any[]) => void} [options.log] 注入的 logger；不收路径、不收正文。
 * @param {null | object} [options.wake] env 式唤醒 spec —— 只有 primary 槽位接（现状口径）。
 * @param {null | function} [options.wakeSpawn] 同上，primary 专属。
 * @param {(runtime: object) => void} [options.onActivate] 槽位后来才生效时（运行时刚建好）。
 * @param {(runtime: object) => void} [options.onDeactivate] 在组槽位变回空槽时（运行时已停）。
 * @param {number} [options.claimPid] 空槽认领锁写进文件的 pid（默认 process.pid）。测试注入用，
 *        把「同一实例的多个进程」摆进一个进程里（与 instance 的 ownerPid 同源）。
 * @param {(pid: number) => boolean} [options.pidAlive] 认领持有者的 pid 探活（默认
 *        process.kill(pid,0)：ESRCH 视为死、EPERM 视为活、其它异常视为死）。测试注入用。
 * @param {number} [options.claimTtlMs] 认领时间戳超过该毫秒数视为失效（默认 120000）。
 */
export function createGroupRegistry({
  identity,
  stateDir,
  log = () => {},
  wake = null,
  wakeSpawn = null,
  onActivate = null,
  onDeactivate = null,
  claimPid = process.pid,
  pidAlive = defaultPidAlive,
  claimTtlMs = DEFAULT_CLAIM_TTL_MS,
} = {}) {
  if (!identity || typeof identity.instanceId !== "string") {
    throw new TypeError("group registry needs an identity");
  }
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("group registry needs a stateDir");
  }

  // 实例级三件套，建在根状态目录，全体槽位共用（配对表/烧录哈希/解散台账都不属组状态）。
  const shared = {
    peerStore: createPeerStore({ stateDir }),
    pairCodeStore: createPairCodeStore({ stateDir }),
    disbandStore: createDisbandStore({ stateDir }),
  };

  // key → { key, n, dir, groupId, projectName, role, runtime }；groupId/projectName/role 是
  // sync() 扫描时的缓存（wg.json 一次读出），运行时缺席即空槽。
  const slotMap = new Map();
  // 调用域键（"default" 或 "session:<id>"）→ 该域当前组的 workGroupId。槽位失效时清掉，
  // current() 的初始规则兜底回落。
  const scopes = new Map();
  // 运期第四批 X 波：「丢了的组」两处有界记录（各留最近 LOST_HISTORY_LIMIT 条）——
  //   lostByGroup  workGroupId → { workGroupId, projectName, at, reason }（按组查，unknown-group
  //                的报文说明与 wg_groups 的匹配用）；
  //   lostByScope  scopeKey → 同上（凡是当前组正好是它的调用域，各记一条；context().groups.lost）。
  // Map.set 对已存在的键不换位置，所以重丢同一组时先 delete 再 set，让插入序保持「旧→新」。
  const lostByGroup = new Map();
  const lostByScope = new Map();

  /** 重扫槽位目录形状：primary 恒在；groups/ 下只认 g-<数字> 目录。只增删表项，不碰运行时。 */
  function scanSlots() {
    if (!slotMap.has(PRIMARY_SLOT_KEY)) {
      slotMap.set(PRIMARY_SLOT_KEY, { key: PRIMARY_SLOT_KEY, n: 0, dir: stateDir, groupId: null, projectName: null, role: null, runtime: null });
    }
    const groupsDir = path.join(stateDir, GROUPS_DIR_NAME);
    let dirents = [];
    try {
      dirents = fs.readdirSync(groupsDir, { withFileTypes: true });
    } catch {
      /* groups 目录还没出现：只有 primary */
    }
    const seen = new Set([PRIMARY_SLOT_KEY]);
    const numbered = [];
    for (const dirent of dirents) {
      const match = SLOT_DIR_PATTERN.exec(dirent.name);
      if (match && dirent.isDirectory()) numbered.push({ n: Number(match[1]), name: dirent.name });
    }
    numbered.sort((a, b) => a.n - b.n);
    for (const slot of numbered) {
      seen.add(slot.name);
      if (!slotMap.has(slot.name)) {
        slotMap.set(slot.name, {
          key: slot.name,
          n: slot.n,
          dir: path.join(groupsDir, slot.name),
          groupId: null,
          projectName: null,
          role: null,
          runtime: null,
        });
      }
    }
    // 目录整个消失的罕见情形：先停掉那里的运行时再把表项摘掉，绝不留一个悬空计时器。
    for (const [key, entry] of [...slotMap.entries()]) {
      if (!seen.has(key)) {
        detach(entry, { drop: true });
        slotMap.delete(key);
      }
    }
  }

  function slotsInOrder() {
    return [...slotMap.values()].sort((a, b) => {
      if (a.key === PRIMARY_SLOT_KEY) return -1;
      if (b.key === PRIMARY_SLOT_KEY) return 1;
      return a.n - b.n;
    });
  }

  /** 「有能解析的 wg.json」= 在组；读不到/解析失败按空槽处理（store 自己的隔离逻辑不受影响）。 */
  function readSlotState(entry) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(entry.dir, WG_FILE_NAME), "utf8"));
      if (isObject(parsed) && typeof parsed.workGroupId === "string" && parsed.workGroupId !== "") {
        return {
          active: true,
          groupId: parsed.workGroupId,
          projectName: typeof parsed.projectName === "string" ? parsed.projectName : "",
          role: parsed.role === "leader" || parsed.role === "member" ? parsed.role : null,
        };
      }
    } catch {
      /* ENOENT / 半截 JSON：空槽 */
    }
    return { active: false, groupId: null, projectName: null, role: null };
  }

  function activeEntries() {
    return slotsInOrder().filter((entry) => entry.groupId !== null && entry.runtime);
  }

  /**
   * M13 R2：解散记录带「出自哪个槽位」—— 每个槽位一份包装，record 时盖上本槽位键；
   * snapshot/last/lastRecord 等其余方法原样透传（文件就是实例级那一份）。
   */
  function slotDisbandStore(entry) {
    return {
      ...shared.disbandStore,
      record: (args = {}) => shared.disbandStore.record({ ...args, slot: entry.key }),
    };
  }

  function buildRuntime(entry) {
    const isPrimary = entry.key === PRIMARY_SLOT_KEY;
    // 唤醒按槽位（PLAN §6.7 设计 8）：primary 沿用实例的 env 式 spec 与默认 wakeFile（根目录
    // wake.json，与现状逐字一致）；其余槽位不接 env 式 spec，wakeFile 在槽位生效时决定 ——
    // 槽位目录下有 wake.json 用槽位的，否则继承根目录那份。唤醒租约是 A3 的事，这里不碰。
    let wakeFile = null;
    if (!isPrimary) {
      const slotWake = path.join(entry.dir, WAKE_CONFIG_FILE_NAME);
      wakeFile = fs.existsSync(slotWake) ? slotWake : path.join(stateDir, WAKE_CONFIG_FILE_NAME);
    }
    entry.disbandStore = slotDisbandStore(entry);
    const runtime = createWgRuntime({
      identity,
      stateDir: entry.dir,
      log,
      // R2：shared 里的 disbandStore 换成本槽位的包装 —— wg-runtime 的解散写盘自然盖上槽位
      // 键，那个文件不用动。
      shared: { ...shared, disbandStore: entry.disbandStore },
      // M13 A3（PLAN §6.7 设计 9）：唤醒契约带组。延迟求值 —— primary 的运行时在登记表构造
      // 期就建，此刻还不能数「几个组」，所以用闭包在**调用时点**（唤醒 tick）取在组运行时数。
      multiGroup: () => all().length > 1,
      ...(isPrimary && wake ? { wake } : {}),
      ...(isPrimary && wakeSpawn ? { wakeSpawn } : {}),
      ...(wakeFile ? { wakeFile } : {}),
    });
    entry.runtime = runtime;
    return runtime;
  }

  /** 停一个运行时并清掉指向它的调用域；drop=true 连表项里的引用一起摘（primary 永不 drop）。 */
  function detach(entry, { drop = false } = {}) {
    const runtime = entry.runtime;
    if (!runtime) return;
    entry.runtime = null;
    const groupId = entry.groupId;
    entry.groupId = null;
    entry.projectName = null;
    entry.role = null;
    for (const [scopeKey, wanted] of [...scopes.entries()]) {
      if (wanted === groupId) scopes.delete(scopeKey);
    }
    try {
      runtime.agent?.stop?.();
    } catch (err) {
      log("slot heartbeat stop failed:", err?.message ?? String(err));
    }
    try {
      runtime.waking?.stop?.();
    } catch (err) {
      log("slot wake stop failed:", err?.message ?? String(err));
    }
    if (drop) log(`slot ${entry.key} went away`);
  }

  /**
   * 运期第四批 X 波：槽位从「在组」变回「空」（本进程先前见过它在组）时记一条「丢了的组」。
   * 必须在 entry.groupId 被清掉、scopes 被 detach 清掉**之前**调用 —— 组名从槽位缓存读，「哪些
   * 调用域的当前组正好是它」从 scopes 的记忆里读。reason 的口径：实例级解散记录（disbanded.json
   * 只存最后一条）的组 id 与它相同 → "disbanded"；否则 → "left"（wg_leave 只归档 wg.left-*.json，
   * 不写解散记录）。at：有解散记录用记录里的时刻（那是解散真正发生的时刻），退出用发现时刻。
   */
  function recordLostGroup(entry) {
    const workGroupId = entry.groupId;
    const record = shared.disbandStore.lastRecord();
    const reason = record !== null && record.workGroupId === workGroupId ? "disbanded" : "left";
    const lost = {
      workGroupId,
      projectName: typeof entry.projectName === "string" ? entry.projectName : "",
      at: reason === "disbanded" && typeof record.at === "string" && record.at !== "" ? record.at : new Date().toISOString(),
      reason,
    };
    lostByGroup.delete(workGroupId);
    lostByGroup.set(workGroupId, lost);
    while (lostByGroup.size > LOST_HISTORY_LIMIT) lostByGroup.delete(lostByGroup.keys().next().value);
    for (const [scopeKey, wanted] of [...scopes.entries()]) {
      if (wanted !== workGroupId) continue;
      lostByScope.delete(scopeKey);
      lostByScope.set(scopeKey, lost);
    }
    while (lostByScope.size > LOST_HISTORY_LIMIT) lostByScope.delete(lostByScope.keys().next().value);
    log(`slot ${entry.key} lost its group (${reason})`);
  }

  /** 扫描 → 重建：新在组的建运行时（回调 onActivate），变空的停掉并关闭（回调 onDeactivate）。 */
  function sync() {
    scanSlots();
    const activated = [];
    const deactivated = [];
    for (const entry of slotsInOrder()) {
      const state = readSlotState(entry);
      const isPrimary = entry.key === PRIMARY_SLOT_KEY;
      if (state.active) {
        entry.groupId = state.groupId;
        entry.projectName = state.projectName;
        entry.role = state.role;
        if (!entry.runtime) {
          buildRuntime(entry);
          activated.push(entry);
        }
      } else {
        // 本进程先前见过它在组、现在空了：先记「丢了的组」再清状态（见 recordLostGroup 的次序
        // 说明）。进程重启后第一次扫描不会误报 —— 那时 groupId 还没被见过，本来就是 null。
        if (entry.groupId !== null) recordLostGroup(entry);
        entry.groupId = null;
        entry.projectName = null;
        entry.role = null;
        if (entry.runtime && !isPrimary) {
          // 非 primary 槽位变回空槽：停掉并关闭；primary 的运行时留着 —— 工具面还要它回答
          // no-workgroup / lastDisbanded（现状：实例没组时 wg_status 照常工作）。
          deactivated.push(entry);
          detach(entry);
        }
      }
    }
    // 先收后放：实例侧先给消失的槽位收场，再把新槽位接上传输视图与心跳。
    for (const entry of deactivated) fireOnDeactivate(entry);
    for (const entry of activated) fireOnActivate(entry);
    return { activated: activated.map((entry) => entry.runtime), deactivated: deactivated.map((entry) => entry.runtime) };
  }

  function fireOnActivate(entry) {
    if (typeof onActivate !== "function") return;
    try {
      onActivate(entry.runtime);
    } catch (err) {
      log("slot activate callback failed:", err?.message ?? String(err));
    }
  }

  function fireOnDeactivate(entry) {
    if (typeof onDeactivate !== "function") return;
    try {
      onDeactivate(entry.runtime);
    } catch (err) {
      log("slot deactivate callback failed:", err?.message ?? String(err));
    }
  }

  // 构造即扫一遍：primary 的运行时无条件先建（没有组也要有运行时，与现状一致），其余在组
  // 槽位（进程重启后盘上已有的）也建好 —— 但这里不回调：传输视图与心跳由 instance 的
  // startTransport 统一接，保持「先 listen 再 start」的现状次序。
  scanSlots();
  for (const entry of slotsInOrder()) {
    const state = readSlotState(entry);
    entry.groupId = state.groupId;
    entry.projectName = state.projectName;
    entry.role = state.role;
    if ((state.active || entry.key === PRIMARY_SLOT_KEY) && !entry.runtime) buildRuntime(entry);
  }

  /** primary 的运行时永在：组龄为零的实例也要能回答 wg_status（现状口径）。 */
  function primary() {
    return slotMap.get(PRIMARY_SLOT_KEY)?.runtime ?? null;
  }

  /** 在组运行时数组（稳定顺序：primary 在组时排第一，其余按 n 升序）。 */
  function all() {
    return activeEntries().map((entry) => entry.runtime);
  }

  /** primary 恒在 + 其余在组运行时：传输广播与 close 用。 */
  function allRuntimes() {
    const me = primary();
    const rest = all().filter((runtime) => runtime !== me);
    return me ? [me, ...rest] : rest;
  }

  function byWorkGroupId(id) {
    if (typeof id !== "string" || id === "") return null;
    const entry = activeEntries().find((candidate) => candidate.groupId === id);
    return entry?.runtime ?? null;
  }

  /** 在组槽位的只读视图（无路径）：{ key, workGroupId, projectName, role }，稳定顺序。 */
  function list() {
    return activeEntries().map((entry) => ({
      key: entry.key,
      workGroupId: entry.groupId,
      projectName: entry.projectName,
      role: entry.role,
    }));
  }

  /**
   * 选择器 → 运行时：槽位键 → 完整 id → 唯一组名 → 唯一前缀（≥4 字符）。歧义抛
   * GroupRegistryError("ambiguous-group")，找不到回 null。
   */
  function resolve(selector) {
    if (typeof selector !== "string") return null;
    const text = selector.trim();
    if (text === "") return null;
    const entries = activeEntries();
    const byKey = entries.find((entry) => entry.key === text);
    if (byKey) return byKey.runtime;
    const byId = entries.find((entry) => entry.groupId === text);
    if (byId) return byId.runtime;
    const byName = entries.filter((entry) => entry.projectName === text);
    if (byName.length > 1) {
      throw new GroupRegistryError("ambiguous-group", `group selector "${text}" matches ${byName.length} groups by name`);
    }
    if (byName.length === 1) return byName[0].runtime;
    if (text.length >= GROUP_SELECTOR_MIN_PREFIX) {
      const byPrefix = entries.filter((entry) => typeof entry.groupId === "string" && entry.groupId.startsWith(text));
      if (byPrefix.length > 1) {
        throw new GroupRegistryError("ambiguous-group", `group selector "${text}" matches ${byPrefix.length} group ids`);
      }
      if (byPrefix.length === 1) return byPrefix[0].runtime;
    }
    return null;
  }

  /**
   * 调用域的当前组运行时：记住的组还在 → 它；否则初始规则 —— primary 在组用 primary，否则
   * 编号最小的在组槽位（activeEntries 的第一位就是），一个组都没有 → null。
   */
  function current(scopeKey) {
    const wanted = scopes.get(scopeKey);
    if (wanted !== undefined) {
      const entry = activeEntries().find((candidate) => candidate.groupId === wanted);
      if (entry) return entry.runtime;
      scopes.delete(scopeKey);
    }
    const entries = activeEntries();
    return entries.length > 0 ? entries[0].runtime : null;
  }

  function currentGroupId(scopeKey) {
    return current(scopeKey)?.workGroup?.raw?.()?.workGroupId ?? null;
  }

  /** 把调用域的当前组指到 selector 解析出的槽位；成功回该组 id，找不到回 null，歧义照抛。 */
  function setCurrent(scopeKey, selector) {
    const entry = activeEntries().find((candidate) => candidate.runtime === resolve(selector));
    if (!entry) return null;
    scopes.set(scopeKey, entry.groupId);
    return entry.groupId;
  }

  // --- 运期第四批 X 波：空槽认领锁 --------------------------------------------------------

  /**
   * 读一份认领文件；没有 / 坏 JSON / 半截 / 缺字段 / pid 不是正整数 / at 解析不了 → null
   * （＝当作没有认领，调用方按可接管处理）。形状同 instance 的 readOwnerMark 口径。
   */
  function readClaim(dir) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, SLOT_CLAIM_FILE_NAME), "utf8"));
      const pid = Number(parsed?.pid);
      const at = typeof parsed?.at === "string" ? parsed.at : null;
      const atMs = at === null ? NaN : Date.parse(at);
      if (!Number.isInteger(pid) || pid <= 0 || Number.isNaN(atMs)) return null;
      return { pid, at, atMs };
    } catch {
      return null;
    }
  }

  /**
   * 认领文件的三态判定：别人的活认领 → "alive"（这个槽别人正在用，跳过）；持有者 pid 已死、
   * 时间戳超过 TTL、或文件根本不是一份有效认领 → "stale"（可接管）；pid 是自己的 → "own"
   * （同一进程重复进入：视为自己的，直接复用）。
   */
  function claimState(claim, nowMs) {
    if (claim === null) return "stale";
    if (claim.pid === claimPid) return "own";
    if (!pidAlive(claim.pid)) return "stale";
    if (nowMs - claim.atMs > claimTtlMs) return "stale";
    return "alive";
  }

  /**
   * 独占认领一个候选槽位（entry 只用到 dir）。失效/自己的旧认领先尽力删掉再独占创建；创建
   * 得到 EEXIST（刚好被人抢先）或写不进去 → false，调用方看下一个槽。两个进程同时抢同一个
   * 槽时，wx flag 保证只有一个成功 —— 这就是锁本身。
   */
  function tryClaim(dir) {
    const claimFile = path.join(dir, SLOT_CLAIM_FILE_NAME);
    const existing = claimState(readClaim(dir), Date.now());
    if (existing !== "alive") {
      try {
        fs.rmSync(claimFile, { force: true });
      } catch (err) {
        log("stale slot claim remove failed:", err?.message ?? String(err));
      }
    } else {
      return false;
    }
    try {
      fs.writeFileSync(claimFile, JSON.stringify({ pid: claimPid, at: new Date().toISOString() }), {
        flag: "wx",
        mode: 0o600,
      });
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        // 抢占失败不等同锁竞争：写不进去（权限/盘满）这个槽也用不了，看下一个，最后统一报 slot-busy。
        log("slot claim write failed:", err?.message ?? String(err));
      }
      return false;
    }
  }

  /** 释放本进程在某槽位的认领：认领文件是自己的（pid 相同）才删，尽力而为。 */
  function releaseClaim(key) {
    const entry = slotMap.get(key);
    const dir = entry?.dir ?? null;
    if (dir === null) return;
    const claim = readClaim(dir);
    if (claim === null || claim.pid !== claimPid) return;
    try {
      fs.rmSync(path.join(dir, SLOT_CLAIM_FILE_NAME), { force: true });
    } catch (err) {
      log("slot claim release failed:", err?.message ?? String(err));
    }
  }

  /**
   * 取一个空槽：空槽优先于新建目录，空 primary 最优先（与槽位稳定顺序一致，所以顺序遍历
   * 就是优先级）。每个候选槽先过认领锁（见模块头注释）：在组的跳过，别人的活认领跳过，
   * 失效/自己的认领接管，独占创建失败（刚被抢先）看下一个。现有空槽都认领不到 → 新建
   * groups/g-<最大 n + 1..16> 逐个再认领；全部失败 → 抛 GroupRegistryError("slot-busy")，
   * routeTool 把它折成工具结果形状的错误。返回 { key, runtime, claimed: true } —— 运行时
   * 当场建好并回调 onActivate，wg_create / wg_join 的分发立刻有 context 可用；认领由
   * routedCall 的 finally 释放（成功时 wg.json 已经在，失败时槽位保持空，都不该留认领文件）。
   */
  function acquireEmpty() {
    scanSlots();
    for (const entry of slotsInOrder()) {
      const state = readSlotState(entry);
      if (state.active) continue;
      if (!tryClaim(entry.dir)) continue;
      entry.groupId = null;
      entry.projectName = null;
      entry.role = null;
      if (!entry.runtime) {
        buildRuntime(entry);
        fireOnActivate(entry);
      }
      return { key: entry.key, runtime: entry.runtime, claimed: true };
    }
    const groupsDir = path.join(stateDir, GROUPS_DIR_NAME);
    let maxN = 0;
    for (const entry of slotMap.values()) {
      if (entry.key !== PRIMARY_SLOT_KEY && Number.isInteger(entry.n) && entry.n > maxN) maxN = entry.n;
    }
    for (let attempt = 1; attempt <= MAX_NEW_SLOT_ATTEMPTS; attempt += 1) {
      const key = `g-${maxN + attempt}`;
      const dir = path.join(groupsDir, key);
      ensureDir0700(dir);
      if (!tryClaim(dir)) continue;
      const entry = { key, n: maxN + attempt, dir, groupId: null, projectName: null, role: null, runtime: null };
      slotMap.set(key, entry);
      buildRuntime(entry);
      fireOnActivate(entry);
      log(`slot ${key} created for a new group`);
      return { key, runtime: entry.runtime, claimed: true };
    }
    throw new GroupRegistryError(
      "slot-busy",
      "every empty slot is claimed by a live session and no new slot could be claimed; retry shortly",
    );
  }

  /**
   * 运期第四批 X 波：按 task id 找槽 —— 恰好只有一个在组槽位的任务账本里有这个 id → 那个槽的
   * 运行时；哪都没有或有歧义 → null（调用方照旧走当前组，让工具面给出既有的错误）。读的是
   * 各槽位自己的 tasks.json（本机镜像/账本），同步小文件，代价可忽略。
   */
  function findByTaskId(taskId) {
    if (typeof taskId !== "string" || taskId.trim() === "") return null;
    const id = taskId.trim();
    const hits = [];
    for (const entry of activeEntries()) {
      let found = false;
      try {
        found = typeof entry.runtime?.taskStore?.get === "function" && entry.runtime.taskStore.get(id) !== null;
      } catch (err) {
        log("slot task lookup failed:", err?.message ?? String(err));
      }
      if (found) hits.push(entry.runtime);
    }
    return hits.length === 1 ? hits[0] : null;
  }

  /**
   * wg_tasks 的确定性回落：本实例有多个成员槽位、当前槽位没有欠复命的任务、而恰好只有一个
   * 别的成员槽位有 → 那个槽位的运行时；否则 null（照旧留在当前组，不猜）。「欠复命」读
   * runtime.owingTasks()（wg-runtime 的单一事实源访问器）；按 typeof 防御性调用，拿不到或
   * 不是数组 → 当作读不到（不回落），绝不当作「没有欠复命」。
   */
  function owingFallbackTarget(scopeKey) {
    const entries = activeEntries();
    const memberEntries = entries.filter((entry) => entry.role === "member" && entry.runtime);
    if (memberEntries.length < 2) return null;
    const currentRuntime = current(scopeKey);
    const readOwing = (entry) => {
      try {
        if (typeof entry.runtime?.owingTasks !== "function") return null;
        const rows = entry.runtime.owingTasks();
        return Array.isArray(rows) ? rows : null;
      } catch (err) {
        log("slot owing lookup failed:", err?.message ?? String(err));
        return null;
      }
    };
    const currentEntry = entries.find((entry) => entry.runtime === currentRuntime) ?? null;
    const currentOwing = currentEntry === null ? null : readOwing(currentEntry);
    // 当前槽位自己就有欠复命的任务 → 留在当前组；读不到 → 不回落。
    if (!Array.isArray(currentOwing) || currentOwing.length > 0) return null;
    const candidates = memberEntries.filter(
      (entry) => entry !== currentEntry && (readOwing(entry) ?? []).length > 0,
    );
    return candidates.length === 1 ? candidates[0].runtime : null;
  }

  /** 本调用域最近丢的组（context().groups.lost 的源）；没丢过 → null。 */
  function lostOf(scopeKey) {
    return lostByScope.get(scopeKey) ?? null;
  }

  /**
   * 选择器是否命中一个「丢了的组」：完整 id / ≥4 字符的 id 前缀 / 组名（与在组选择器同一套
   * 匹配规则，只是查的是丢失记录）。命中回最新的那条，没命中回 null —— unknown-group 的
   * 报文据此说明「那个组怎么了」，错误码不变。
   */
  function lostMatch(selector) {
    if (typeof selector !== "string" || selector.trim() === "") return null;
    const text = selector.trim();
    const newestFirst = [...lostByGroup.values()].reverse();
    return (
      newestFirst.find(
        (lost) =>
          lost.workGroupId === text ||
          (text.length >= GROUP_SELECTOR_MIN_PREFIX && lost.workGroupId.startsWith(text)) ||
          (lost.projectName !== "" && lost.projectName === text),
      ) ?? null
    );
  }

  /**
   * 实例级最近一次解散记录（context().groups.lastDisbanded() 的源）：disbanded.json 的最后一条
   * 加上「该槽位现在是否为空」。旧格式记录没有 slot，与视图层同一口径视同 primary。不含路径。
   */
  function lastDisbandedView() {
    const record = shared.disbandStore.lastRecord();
    if (record === null) return null;
    const key = typeof record.slot === "string" && record.slot !== "" ? record.slot : PRIMARY_SLOT_KEY;
    const entry = slotMap.get(key);
    let slotEmpty = true;
    if (entry) {
      try {
        slotEmpty = !readSlotState(entry).active;
      } catch {
        slotEmpty = true;
      }
    }
    return { workGroupId: record.workGroupId, at: record.at, slot: key, slotEmpty };
  }


  function entryOfRuntime(runtime) {
    if (!runtime) return null;
    for (const entry of slotMap.values()) {
      if (entry.runtime === runtime) return entry;
    }
    return null;
  }

  /** R2：该槽位的那份 disbandStore 包装（组包用）；运行时不在册时回落实例级那一份。 */
  function disbandStoreOf(runtime) {
    const entry = entryOfRuntime(runtime);
    return entry?.disbandStore ?? shared.disbandStore;
  }

  /**
   * disbandStore 的按槽位视图：一条解散记录属于它当时所在的槽位，本槽位的视图只显示本槽位的
   * 记录。R2 之前按记录的组 id 过滤 —— 但记录属于槽位而不是组：primary 槽位早先解散的组与
   * 现在的组不是同一个 id，旧代码照样显示那条记录，按组 id 过滤会把单组实例的兼容弄破
   * （scripts/m13-compat-check.mjs 抓到的正是这个）。M13 之前的记录没有槽位信息 —— 那时只有
   * 唯一的状态目录，一律视同 primary。空槽（本槽位当前没有组可对）照旧原样交回：解散后
   * wg_status 还要能答。last 的形状保持 { workGroupId, at } 逐字不变（工具面报文不许多出键）。
   */
  function disbandView(runtime) {
    const entry = entryOfRuntime(runtime);
    return {
      ...shared.disbandStore,
      last: () => {
        const rec = shared.disbandStore.lastRecord();
        if (!rec) return null;
        const record = { workGroupId: rec.workGroupId, at: rec.at };
        const groupId = entry?.groupId ?? null;
        if (!groupId) return record;
        const owner = rec.slot ?? PRIMARY_SLOT_KEY;
        return owner === entry.key ? record : null;
      },
    };
  }

  /**
   * 关登记表：每个运行时停心跳与唤醒，非 primary 槽位整个摘除，作用域清空；primary 的运行
   * 时对象留着（instance.close() 之后 status() 还要读它的 self/agent 视图）。
   */
  function close() {
    for (const entry of slotsInOrder()) {
      if (!entry.runtime) continue;
      if (entry.key === PRIMARY_SLOT_KEY) {
        entry.groupId = null;
        entry.projectName = null;
        entry.role = null;
        try {
          entry.runtime.agent?.stop?.();
        } catch (err) {
          log("slot heartbeat stop failed:", err?.message ?? String(err));
        }
        try {
          entry.runtime.waking?.stop?.();
        } catch (err) {
          log("slot wake stop failed:", err?.message ?? String(err));
        }
      } else {
        detach(entry, { drop: true });
      }
    }
    scopes.clear();
  }

  return {
    shared,
    primary,
    all,
    allRuntimes,
    byWorkGroupId,
    list,
    resolve,
    current,
    currentGroupId,
    setCurrent,
    acquireEmpty,
    releaseClaim,
    findByTaskId,
    owingFallbackTarget,
    lostOf,
    lostMatch,
    lastDisbandedView,
    sync,
    disbandStoreOf,
    disbandView,
    close,
  };
}
