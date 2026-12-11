// M12 · DSH 桌面应用回环 runner —— 第五条唤醒通道 `dsh` 的执行端。
//
// 从 D:\DS-Harness\lan-peers\lib\runner-dsh.mjs 拷贝改编（那个仓库只读不改；wire-crypto 同款
// 先例：允许从 lan-peers 拷贝已被真机验证的源码）。保留它真机验证过的行为：
//   · token **按请求读盘**（DSH 每次 start 都会换 token，缓存必拿过期凭据打 401）；
//   · mintCookie 的 `/?token=` 交换与 401 后重铸一次；
//   · 会话 running/idle 判定、空答复 450ms 宽限窗（写序抖动吸不掉会把真答复判成空）；
//   · 错误形状（`DSH <method> failed: <code> <message>`）；
//   · 注入式 fetchImpl / now / log。
// 裁掉与 LAN 对端协议相关的部分 —— 本通道只打本机回环 API：per-request 的
// workspace/permission/preset/model 点名核对、sessionState/permissionReport/selectModel、
// 以及 /v1/answer 长轮询语义都不要了；只需要「创建会话或续用 → 注入 prompt（含答复契约）→
// 轮询至完成 → 取最终 assistant 正文」最小闭环。
import fs from "node:fs";

const REQUEST_TIMEOUT_MS = 20_000;

/**
 * 空答复的宽限窗：会话 running 翻成 false 的那一刻，最后一条助手消息可能还差一次
 * 投影写入才出现在 turnOutline 里（写序抖动）。所以「停下 + 没正文」先当一个**观察**，
 * 窗口内继续回 running 让调用方接着轮询，窗口过了才是真的「跑完没答案」。
 * 450ms = 3 × 服务端 150ms 的轮询节奏：足够吸掉一次写序抖动，又不至于把一次真的空答复拖成超时。
 */
const EMPTY_REPLY_GRACE_MS = 450;

/**
 * 投影行的**线形状**（读真机 projection 缓存得到，从 lan-peers 的 runner-ctx.mjs 抄来）：
 * 每一行都是 `{ ver, seq, val }`，真值一律在 val 里；历代客户端快照还有一层 `{ currentValue }`。
 * 「值」和「这一行的语义」是两件事：先剥已知包装层，再按语义读 `.turns`。
 */
const PROJECTION_WRAPPERS = ["val", "currentValue"];

/** @returns {*} 剥掉所有已知包装层后的值；认不出来的形状原样返回，由调用方按语义判空 */
function unwrapProjection(row) {
  let value = row;
  // 上限只为防自引用/病态嵌套，不表达「已知深度」
  for (let depth = 0; depth < 8; depth += 1) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) break;
    const key = PROJECTION_WRAPPERS.find((candidate) => candidate in value);
    if (key === undefined) break;
    value = value[key];
  }
  return value;
}

/**
 * turnOutline 的轮次数组。认清：裸数组 / `{turns}` / `{val:{turns}}` / `{currentValue:{turns}}` /
 * `{val:[...]}` / `{currentValue:[...]}`。认不出来的形状仍然当「没有这一轮」（保持 running 语义，不猜）。
 */
function turnOutlineTurns(row) {
  const value = unwrapProjection(row);
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.turns)) return value.turns;
  return [];
}

/**
 * @param {object} [options]
 * @param {string} [options.baseUrl] DSH 回环 API 基址（默认 3080 端口；尾部 "/" 会被剥掉）。
 * @param {string} [options.tokenFile] 每次请求都读的 token 文件。
 * @param {string} [options.workspace] session/create 的 cwd；不给（undefined）时请求里就不带这个键，
 *   服务端用它自己的 config.workspace —— 与 runner-dsh 构造参数 workspace 的既有口径一致。
 * @param {() => number} [options.now] 注入式时钟（空答复宽限窗计时用）。
 * @param {(line: string) => void} [options.log]
 * @param {Function} [options.fetchImpl] 注入式 fetch；真机一律用全局 fetch（本文件不依赖其它网络栈）。
 */
export function createDshAppRunner({
  baseUrl = "http://127.0.0.1:3080",
  tokenFile = "/run/dsh-web.token",
  workspace,
  now = Date.now,
  log = () => {},
  fetchImpl = fetch,
} = {}) {
  let cookie = null;
  const base = String(baseUrl).replace(/\/$/, "");

  /** sessionId → 第一次看到「已停下但正文为空」的时刻；真答复或重新提问都会清掉它 */
  const emptyReplySince = new Map();

  function readToken() {
    try {
      const value = fs.readFileSync(tokenFile, "utf8").trim();
      return value || null;
    } catch {
      return null;
    }
  }

  async function mintCookie() {
    const token = readToken();
    if (!token) throw new Error(`no DSH session token in ${tokenFile}`);
    const res = await fetchImpl(`${base}/?token=${encodeURIComponent(token)}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const setCookie = res.headers.getSetCookie?.() ?? [];
    const raw = setCookie[0] || res.headers.get("set-cookie") || "";
    const value = raw.split(";")[0];
    if (!value) throw new Error(`token exchange returned no cookie (HTTP ${res.status})`);
    cookie = value;
    return cookie;
  }

  async function rpc(method, args) {
    if (!cookie) await mintCookie();
    const body = JSON.stringify({
      type: "client-request",
      rpcId: `lan-peer-mcp-${now()}-${Math.random().toString(36).slice(2, 8)}`,
      method,
      payload: { args },
    });
    const send = async () => {
      const res = await fetchImpl(`${base}/api/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.status === 401) {
        cookie = null;
        await mintCookie();
        return fetchImpl(`${base}/api/${method}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      }
      return res;
    };
    const res = await send();
    const json = await res.json();
    if (!res.ok || json?.result?.ok === false) {
      const err = json?.result?.error;
      throw new Error(`DSH ${method} failed: ${err?.code || res.status} ${err?.message || ""}`.trim());
    }
    return json.result.value;
  }

  /**
   * 答复契约：poll 读回来的是本会话**最后一条助手消息的正文**（turnOutline 的 last.response，
   * 原样回传），而对端模型并不知道这件事 —— 它很容易用一句「好的，我这就去做」收尾，那句话
   * 于是成了答复（甚至是空答复）。所以每一轮都把契约作为**第二个文本块**附在提问后面：
   * 提问正文一个字都不改（调用方原文照收），契约在问句之后，离生成最近。
   */
  const ANSWER_CONTRACT = [
    "【对端提问 · 答复契约】你最后一条消息的正文会原样返回给提问方，作为这次提问的答复。",
    "结果、结论、改动清单都写在这条消息里，不要以提问或「我这就去做」收尾。",
    "如果需要中途澄清，也请在这条消息里给出你已完成的判断与当前可用结论。",
  ].join("\n");

  /** 往一个已有会话里发一轮（新建与续聊共用；续聊失败时调用方回退新建） */
  async function promptSession(sessionId, prompt) {
    // 重新提问 = 新的等待起点：清掉这个会话上残留的空答复计时，新的一轮自己重新计时
    emptyReplySince.delete(sessionId);
    await rpc("session/prompt", {
      request: {
        requestId: `lan-peer-mcp-${now()}-${Math.random().toString(36).slice(2, 10)}`,
        sessionId,
        mode: "queue",
        clientTimeZone: "Asia/Shanghai",
        content: [
          { type: "text", text: String(prompt) },
          { type: "text", text: ANSWER_CONTRACT },
        ],
      },
    });
  }

  /**
   * session/list 只回摘要行（真机 itemKeys 里没有 turnOutline），投影真值在另一支 RPC 上：
   * `session/projections` → `null | { asOfSeq, values }`，其中 values.turnOutline 就是
   * {ver,seq,val:{turns}}。null / RPC 失败一律当「还没读到」：不崩，也绝不凭它猜一个 done。
   * @returns {Array} 轮次数组；读不到一律 []
   */
  async function projectionTurns(sessionId) {
    let exact;
    try {
      exact = await rpc("session/projections", { request: { sessionId } });
    } catch {
      log(`poll projections failed session=${String(sessionId ?? "").slice(-8)}`);
      return [];
    }
    return turnOutlineTurns(exact?.values?.turnOutline);
  }

  return {
    /**
     * 给了 sessionId 就在既有会话上继续；会话已失效（被删/过期）时回退新建 —— 不猜原因，
     * 与 runner-dsh 的既有契约一致。没给 sessionId 则直接新建。
     * @returns {{sessionId: string, reused: boolean}} reused = 是否续用了点名的那条会话
     */
    async ask(prompt, options = {}) {
      const wanted = typeof options?.sessionId === "string" ? options.sessionId.trim() : "";
      if (wanted !== "") {
        try {
          await promptSession(wanted, prompt);
          return { sessionId: wanted, reused: true };
        } catch {
          // 会话被删/过期/不属于本机：不猜原因，一律回退新建（runner-dsh 的契约行为）
        }
      }
      const created = await rpc("session/create", {
        // workspace 为 undefined 时 JSON 序列化丢掉 cwd 键，服务端用自己的 config.workspace
        request: { cwd: workspace },
      });
      const sessionId = created?.sessionId;
      if (typeof sessionId !== "string" || sessionId === "") {
        throw new Error("DSH session/create returned no sessionId");
      }
      await promptSession(sessionId, prompt);
      return { sessionId, reused: false };
    },

    async poll(sessionId) {
      const listed = await rpc("session/list", { _request: {} });
      const item = (listed?.items || []).find((entry) => entry.sessionId === sessionId);
      if (!item) return { status: "error", error: "session-not-found" };
      // 节流闸门：跑着的这一轮一次投影追问都不发；只有「已停下 + 列表里读不到轮次」才追问
      if (item.running) return { status: "running" };
      let outline = turnOutlineTurns(item.projections?.values?.turnOutline);
      if (outline.length === 0) outline = await projectionTurns(sessionId);
      const last = outline[outline.length - 1];
      if (!last) return { status: "running" };
      const reply = typeof last.response === "string" ? last.response : "";
      if (reply.trim() !== "") {
        // 真答复到了：清掉宽限记录，否则同一会话的下一次提问会继承旧计时
        emptyReplySince.delete(sessionId);
        return { status: "done", reply };
      }
      // 会话停下、正文为空：先给一个宽限窗（见 EMPTY_REPLY_GRACE_MS），窗内仍算 running。
      // 窗外仍为空才是「跑完了没答案」——显式失败，调用方才能把它和「还在跑」分开。
      const seenAt = emptyReplySince.get(sessionId);
      const observedAt = typeof seenAt === "number" ? seenAt : now();
      if (typeof seenAt !== "number") emptyReplySince.set(sessionId, observedAt);
      if (now() - observedAt < EMPTY_REPLY_GRACE_MS) return { status: "running" };
      return { status: "error", error: "empty-reply", sessionId };
    },
  };
}
