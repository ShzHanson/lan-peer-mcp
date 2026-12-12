#!/usr/bin/env node
// M13 真实多进程端到端验收（全部是真实的 `mcp/server.mjs` 子进程，stdio JSON-RPC，跨进程真实 HTTP）。
//
//   第一段（两个节点，各自独立状态目录，互为 leader / member）：
//     1  A 建 G1                          2  B 入 G1 + A 审批
//     3  leader 侧 wg_groups 看成员计数（成员在线的那一行 active ≥ 1）
//     4  B 建 G2（第二个槽位）            5  A 入 G2 + B 审批
//     6  双向派工与复命（G1 与 G2 各一轮）
//     7  wg_use / wg_status 的当前组语义
//     8  两节点都重启 → 槽位仍在、角色不变、两个组都答得出
//     9  B 解散 G2 → A 有界轮询到只剩 1 个组、lastDisbanded 在
//     10 G1 移交 A→B，超过离线阈值（≥9 s）后旧 leader A 仍是 B 眼里的在线成员
//   第二段（ZCode 式：A 的状态目录被两个进程共用，固定端口 P）：
//     11 A2 绑不上 P → wg_status 报 heldBy:"another-process"（A1 自己没有这个键）
//     12 B 建 G3 → A2 wg_join（经实例级视图过闸）→ B 审批 → A1 定时重扫发现新槽位并起心跳
//     13 A1 建 G4 → A2 跨进程签发配对码 → C 兑码落在 A1 → 审批后 C 在线
//     14 kill A1（崩溃，不优雅关闭）→ A2 接管端口 → B/C 眼里 A 仍在线（心跳由 A2 续上）
//
// 与被测行为对应的时间常量（真实进程里改不了，全部等待都是有界轮询，不猜时序）：
//   心跳 2 s ｜ leader 侧 6 s 判离线 ｜ 拥有者重扫槽位 3 s ｜ 端口接管重试 5 s。
//
// 输出纪律：配对码、密钥、令牌一律不打明文（只打长度与 ******）；状态目录用临时目录，
// 结束时删除；任何一步失败立刻停（finally 收干净全部子进程），退出码 1。
// 本脚本是命令行脚本，console.log 随便用 —— 只有 MCP 服务器进程不行（stdout 是帧通道），
// 各 server 的日志照旧走各自 stderr（只在失败时摘几行做诊断）。

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");

const POLL_STEP_MS = 500;
const POLL_MAX_MS = 20_000;
// 第 9 步必须压过「leader 侧 6 秒没心跳判离线」的阈值才算数：至少等 9 秒。
const OFFLINE_THRESHOLD_PROOF_MS = 9_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 临时借一个系统端口给探针，关掉再把这个端口号交给真实节点用。 */
function pickPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function tempStateDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m13-" + label + "-"));
}

function maskCode(code) {
  return typeof code === "string" && code.length > 0 ? "******（" + code.length + " 位）" : "(无)";
}

/** 把真实 server.mjs 起成一个 stdio JSON-RPC 子进程。port=0 时稍后从 wg_status 读回实际端口。 */
function startNode({ label, stateDir, port, host = "127.0.0.1" }, registry) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      LAN_PEER_MCP_STATE_DIR: stateDir,
      LAN_PEER_MCP_PORT: String(port),
      LAN_PEER_MCP_HOST: host,
      LAN_PEER_MCP_PANEL_PORT: "off",
    },
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const stderr = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    for (const line of chunk.split("\n")) if (line.trim() !== "") stderr.push(line);
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (line.trim() === "") continue;
      const frame = JSON.parse(line);
      const waiter = pending.get(frame.id);
      if (waiter) {
        pending.delete(frame.id);
        waiter(frame);
      }
    }
  });
  function request(method, params) {
    const id = nextId++;
    const frame = { jsonrpc: "2.0", id, method };
    if (params !== undefined) frame.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(label + ": timeout on " + method)), 30000);
      pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      child.stdin.write(JSON.stringify(frame) + "\n");
    });
  }
  async function call(name, args = {}) {
    const reply = await request("tools/call", { name, arguments: args });
    if (reply.error) throw new Error(label + " " + name + ": " + JSON.stringify(reply.error));
    return {
      text: reply.result.content[0].text,
      payload: JSON.parse(reply.result.content[0].text),
      isError: reply.result.isError === true,
    };
  }
  /** 优雅停：stdin 收尾（server 会走完 instance.close()），再等进程退出；兜底硬杀不留孤儿。 */
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    await Promise.race([
      new Promise((resolve) => child.once("close", resolve)),
      sleep(15000).then(() => {
        child.kill("SIGKILL");
        return new Promise((resolve) => child.once("close", resolve));
      }),
    ]);
  }
  /** 硬杀（模拟崩溃，不优雅关闭——收不到任何 wg/leave 与本地收场）。 */
  async function kill() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("close", resolve));
  }
  const node = { label, stateDir, port, child, stderr, request, call, stop, kill };
  if (registry) registry.push(node);
  return node;
}

async function initialize(node) {
  const init = await node.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
  if (init.result?.protocolVersion !== "2025-11-25") throw new Error("initialize failed on " + node.label);
  node.request("notifications/initialized").catch(() => {});
  return node;
}

/** 有界轮询：每 500ms 试一次条件，最长 maxMs；条件里抛的错按「这一拍还不满足」处理。 */
async function waitUntil(label, fn, { maxMs = POLL_MAX_MS, stepMs = POLL_STEP_MS } = {}) {
  const started = Date.now();
  for (;;) {
    let value = null;
    try {
      value = await fn();
    } catch {
      value = null;
    }
    if (value) return { elapsedMs: Date.now() - started, value };
    if (Date.now() - started >= maxMs) {
      throw new Error(label + "：有界轮询超时（" + Math.round(maxMs / 1000) + " s）");
    }
    await sleep(stepMs);
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
  return true;
}

function seconds(ms) {
  return (ms / 1000).toFixed(1) + " s";
}

let stepNo = 0;
async function step(description, fn) {
  const n = ++stepNo;
  const started = Date.now();
  try {
    const note = (await fn()) || "";
    console.log(`✔ 第 ${n} 步 ${description}${note ? " —— " + note : ""}（${seconds(Date.now() - started)}）`);
  } catch (err) {
    console.log(`✘ 第 ${n} 步 ${description}（${err?.message ?? String(err)}）`);
    throw err;
  }
}

/** leader 眼里的成员行：peerId / status / lastSeenAt；成员眼里则只有 leader 一行。 */
function memberRow(statusPayload, peerId) {
  const members = statusPayload?.workGroup?.members ?? [];
  return members.find((member) => member.peerId === peerId) ?? null;
}

/** ISO-8601 同格式字符串按字典序即时间序：lastSeenAt 严格晚于时刻 t 才算「t 之后来过一拍」。 */
function isNewer(iso, t) {
  return typeof iso === "string" && typeof t === "string" && iso > t;
}

async function groupsOf(node) {
  return (await node.call("wg_groups")).payload.groups;
}

// ---------------------------------------------------------------------------------------------

const live = []; // 所有起过的子进程，finally 里一个不漏地收
const stateDirs = [];

function makeNode(label, port) {
  const stateDir = tempStateDir(label);
  stateDirs.push(stateDir);
  return startNode({ label, stateDir, port }, live);
}

try {
  console.log("M13 多组多会话端到端（真实子进程 + 真实 HTTP，全部有界轮询）");
  console.log("server: " + SERVER);

  // ====== 第一段：两个节点互为 leader / member（A、B 各自独立状态目录） ======
  const portA = await pickPort();
  const portB = await pickPort();
  let a = makeNode("a", portA);
  let b = makeNode("b", portB);
  // 重启与第二段都要「同状态目录」：目录从第一次启动起就钉死，后面只换进程。
  const stateDirA = a.stateDir;
  const stateDirB = b.stateDir;
  await initialize(a);
  await initialize(b);
  let endpointA = "http://127.0.0.1:" + portA;
  let endpointB = "http://127.0.0.1:" + portB;
  console.log("A pid=" + a.child.pid + " port=" + portA + " stateDir=" + a.stateDir);
  console.log("B pid=" + b.child.pid + " port=" + portB + " stateDir=" + b.stateDir);

  let g1 = null;
  let g2 = null;
  let aId = (await a.call("wg_status")).payload.identity.instanceId;
  let bId = (await b.call("wg_status")).payload.identity.instanceId;

  await step("A 建 G1（workGroupId + 一次性配对码；端口 0 由系统分配）", async () => {
    const created = await a.call("wg_create", { projectName: "G1" });
    expect(created.payload.ok === true, "wg_create 不 ok");
    g1 = created.payload.workGroup.workGroupId;
    const status = await a.call("wg_status");
    expect(status.payload.transport.listening === true, "A 的传输没在监听");
    expect(status.payload.transport.port === portA, "实际端口与探针端口不符：" + status.payload.transport.port);
    endpointA = "http://127.0.0.1:" + status.payload.transport.port;
    const code = created.payload.pairCode?.code;
    expect(/^\d{6}$/.test(String(code)), "配对码不是 6 位数字");
    return "G1=" + g1 + "，配对码 " + maskCode(code) + "，endpoint=" + endpointA;
  });

  await step("B 拿码入 G1 + A 审批 B", async () => {
    const created = await a.call("wg_create", { projectName: "G1" });
    // 同名幂等：回的还是 G1 自己，码换了一枚新的（一次性码用一枚烧一枚）。
    expect(created.payload.workGroup.workGroupId === g1, "同名建组没有幂等回 G1");
    const code = created.payload.pairCode.code;
    const joined = await b.call("wg_join", { code, endpoint: endpointA });
    expect(joined.payload.ok === true && joined.payload.joined === true, "B 入组失败：" + joined.text);
    expect(joined.payload.workGroup.workGroupId === g1, "B 落槽的组不是 G1");
    const approvedAt = new Date().toISOString();
    await a.call("wg_approve", { peerId: bId });
    // 审批会把成员行盖成「刚见过」（approve 的 lastSeenAt 戳）；只认严格晚于审批时刻的
    // lastSeenAt —— 那必然是审批之后落地的一拍真实心跳，盖章做不了这个假。
    const seen = await waitUntil("A 眼里 B 上线", async () => {
      const row = memberRow((await a.call("wg_status")).payload, bId);
      return row?.status === "active" && isNewer(row.lastSeenAt, approvedAt) ? row : null;
    });
    return "B 槽位=primary，首拍真实心跳等待 " + seconds(seen.elapsedMs);
  });

  await step("leader 侧 wg_groups 看成员计数（成员在线的那一行 active ≥ 1）", async () => {
    // 成员行的 status 是 status() 已经算好的视图行：wg_groups 的计数要按行上现成的 status 走，
    // 不能把视图行再喂一遍 memberStatus（那会把全员判成 pending）。B 刚在上一步验过 active。
    const groups = await groupsOf(a);
    const g1row = groups.find((row) => row.group === g1);
    expect(g1row, "A 的 wg_groups 里没有 G1 那一行");
    expect(g1row.members.active >= 1, "G1 行的 members.active 不是 ≥ 1：" + JSON.stringify(g1row.members));
    return "G1 行 members=" + JSON.stringify(g1row.members);
  });

  await step("B 建 G2（第二个槽位；wg_groups 报 2 个组）", async () => {
    const created = await b.call("wg_create", { projectName: "G2" });
    expect(created.payload.ok === true, "B 的第二次建组不 ok");
    g2 = created.payload.workGroup.workGroupId;
    expect(g2 !== g1, "G2 与 G1 撞 id");
    const groups = await groupsOf(b);
    expect(groups.length === 2, "B 的 wg_groups 不是 2 个组：" + JSON.stringify(groups));
    const g1row = groups.find((row) => row.group === g1);
    const g2row = groups.find((row) => row.group === g2);
    expect(g1row?.role === "member", "G1 里 B 的角色不是 member");
    expect(g2row?.role === "leader", "G2 里 B 的角色不是 leader");
    expect((await b.call("wg_status")).payload.current === g2, "建组后 B 的当前组不是 G2");
    return "G2=" + g2 + "（落空槽，B 现在两个组）";
  });

  await step("A 拿 G2 的码入组（A 的第二个槽位）+ B 审批", async () => {
    const code = (await b.call("wg_invite_code", { group: g2 })).payload.pairCode.code;
    const joined = await a.call("wg_join", { code, endpoint: endpointB });
    expect(joined.payload.ok === true && joined.payload.joined === true, "A 入 G2 失败：" + joined.text);
    expect(joined.payload.workGroup.workGroupId === g2, "A 落槽的组不是 G2");
    const approvedAt = new Date().toISOString();
    await b.call("wg_approve", { peerId: aId, group: g2 });
    const groups = await groupsOf(a);
    expect(groups.length === 2, "A 的 wg_groups 不是 2 个组");
    expect(groups.find((row) => row.group === g1)?.role === "leader", "G1 里 A 的角色不是 leader");
    expect(groups.find((row) => row.group === g2)?.role === "member", "G2 里 A 的角色不是 member");
    const seen = await waitUntil("B 眼里 A 在 G2 上线", async () => {
      const row = memberRow((await b.call("wg_status", { group: g2 })).payload, aId);
      return row?.status === "active" && isNewer(row.lastSeenAt, approvedAt) ? row : null;
    });
    return "A 落 groups/g-1 空槽，首拍真实心跳等待 " + seconds(seen.elapsedMs);
  });

  await step("双向派工与复命（G1：A→B；G2：B→A）", async () => {
    const spawnG1 = await a.call("wg_spawn", {
      peerId: bId,
      title: "M13 G1 派工",
      instruction: "第一段第 5 步：G1 方向的复命回路",
      taskId: "m13-g1-t1",
      group: g1,
    });
    expect(spawnG1.payload.ok === true, "G1 派工失败：" + spawnG1.text);
    const pulledByB = await b.call("wg_tasks", { group: g1 });
    expect(pulledByB.payload.tasks.some((task) => task.taskId === "m13-g1-t1"), "B 的 G1 队列里没有任务");
    const reportG1 = await b.call("wg_report", { taskId: "m13-g1-t1", text: "G1 方向复命", group: g1 });
    expect(reportG1.payload.ok === true, "B 的 G1 复命失败：" + reportG1.text);
    const ledgerG1 = await a.call("wg_tasks", { group: g1 });
    const g1task = ledgerG1.payload.tasks.find((task) => task.taskId === "m13-g1-t1");
    expect(g1task?.status === "reported", "A 的 G1 账本里任务不是 reported：" + String(g1task?.status));

    const spawnG2 = await b.call("wg_spawn", {
      peerId: aId,
      title: "M13 G2 派工",
      instruction: "第一段第 5 步：G2 方向的复命回路",
      taskId: "m13-g2-t1",
      group: g2,
    });
    expect(spawnG2.payload.ok === true, "G2 派工失败：" + spawnG2.text);
    const pulledByA = await a.call("wg_tasks", { group: g2 });
    expect(pulledByA.payload.tasks.some((task) => task.taskId === "m13-g2-t1"), "A 的 G2 队列里没有任务");
    const reportG2 = await a.call("wg_report", { taskId: "m13-g2-t1", text: "G2 方向复命", group: g2 });
    expect(reportG2.payload.ok === true, "A 的 G2 复命失败：" + reportG2.text);
    const ledgerG2 = await b.call("wg_tasks", { group: g2 });
    const g2task = ledgerG2.payload.tasks.find((task) => task.taskId === "m13-g2-t1");
    expect(g2task?.status === "reported", "B 的 G2 账本里任务不是 reported：" + String(g2task?.status));
    return "两个方向都是 spawn → 对方 wg_tasks 看到 → wg_report → 本方账本 reported";
  });

  await step("wg_use 切当前组；wg_status 的 current 与带 group 的定点视图", async () => {
    const used = await a.call("wg_use", { group: g1 });
    expect(used.payload.ok === true && used.payload.current === g1, "wg_use 没切到 G1");
    const plain = await a.call("wg_status");
    expect(plain.payload.current === g1, "wg_status 的 current 不是 G1：" + String(plain.payload.current));
    const pointed = await a.call("wg_status", { group: g2 });
    expect(pointed.payload.workGroup.workGroupId === g2, "带 group 的 wg_status 没答 G2");
    expect(pointed.payload.workGroup.role === "member", "A 在 G2 里不是 member");
    return "同进程里 current=" + plain.payload.current + "，group:" + g2 + " 视图照答";
  });

  await step("A、B 都重启（同状态目录、同端口配置）→ 槽位仍在、角色不变", async () => {
    await a.stop();
    await b.stop();
    a = startNode({ label: "a-restart", stateDir: stateDirA, port: portA }, live);
    b = startNode({ label: "b-restart", stateDir: stateDirB, port: portB }, live);
    await initialize(a);
    await initialize(b);
    endpointA = "http://127.0.0.1:" + portA;
    endpointB = "http://127.0.0.1:" + portB;
    for (const [node, leaderOf, memberOf] of [
      [a, g1, g2], // A：G1 的 leader（primary），G2 的成员（g-1）
      [b, g2, g1], // B：G2 的 leader（g-1），G1 的成员（primary）
    ]) {
      const groups = await groupsOf(node);
      expect(groups.length === 2, node.label + " 重启后不是 2 个组：" + JSON.stringify(groups));
      expect(groups.find((row) => row.group === leaderOf)?.role === "leader", node.label + " 的 leader 角色丢了");
      expect(groups.find((row) => row.group === memberOf)?.role === "member", node.label + " 的 member 角色丢了");
      for (const groupId of [g1, g2]) {
        const status = await node.call("wg_status", { group: groupId });
        expect(status.payload.workGroup?.workGroupId === groupId, node.label + " 答不出组 " + groupId);
      }
    }
    const seen = await waitUntil("重启后双向心跳恢复", async () => {
      // 视图口径：G1 里 A 是 leader（成员行只有 B），G2 里 B 是 leader（成员行只有 A）；
      // A 自己的 G2 成员视图里那一行是 leader B —— 三行都 active 才算双向心跳都回来了。
      const bInG1 = memberRow((await a.call("wg_status", { group: g1 })).payload, bId);
      const bAsLeaderInG2 = memberRow((await a.call("wg_status", { group: g2 })).payload, bId);
      const aInG2 = memberRow((await b.call("wg_status", { group: g2 })).payload, aId);
      return bInG1?.status === "active" && bAsLeaderInG2?.status === "active" && aInG2?.status === "active"
        ? { bInG1, aInG2 }
        : null;
    });
    return "两个组的槽位与角色都在，心跳恢复等待 " + seconds(seen.elapsedMs);
  });

  await step("B 解散 G2 → A 有界轮询到只剩 1 个组，lastDisbanded 在", async () => {
    const disbanded = await b.call("wg_disband", { group: g2 });
    expect(disbanded.payload.ok === true && disbanded.payload.disbanded === true, "解散 G2 失败：" + disbanded.text);
    expect(disbanded.payload.workGroupId === g2, "解散返回的组 id 不是 G2");
    const bGroups = await groupsOf(b);
    expect(bGroups.length === 1 && bGroups[0].group === g1, "B 解散后不是单组");
    const aWait = await waitUntil("A 收到解散通知", async () => {
      const groups = await groupsOf(a);
      return groups.length === 1 && groups[0].group === g1 ? groups : null;
    });
    const aStatus = await a.call("wg_status");
    expect(aStatus.payload.workGroup.workGroupId === g1, "A 的当前视图不是 G1");
    // 单组实例零迁移：workGroup.lastDisbanded 键照旧在（按组过滤后这里为 null —— G1 的视图
    // 看不见 G2 的解散记录，PLAN §6.7 设计 7，test/multi-group.test.mjs 钉过）。G2 的记录
    // 本身在实例级 disbanded.json，脚本本地取证（不打工具输出的主意）。
    expect(Object.hasOwn(aStatus.payload.workGroup, "lastDisbanded"), "A 的 wg_status 里没有 lastDisbanded 键");
    const record = JSON.parse(fs.readFileSync(path.join(stateDirA, "disbanded.json"), "utf8"));
    expect(record.lastDisbanded?.workGroupId === g2, "A 的解散记录不是 G2：" + JSON.stringify(record.lastDisbanded));
    return "A 剩 1 组（等待 " + seconds(aWait.elapsedMs) + "），A 的 disbanded.json 记了 G2";
  });

  await step("G1 移交 A→B；超过离线阈值后旧 leader A 仍是 B 眼里的在线成员", async () => {
    const transfer = await a.call("wg_transfer_leader", { peerId: bId, group: g1 });
    expect(transfer.payload.ok === true && transfer.payload.transferred === true, "移交失败：" + transfer.text);
    const started = Date.now();
    const seen = await waitUntil(
      "旧 leader 在阈值后仍在线",
      async () => {
        if (Date.now() - started < OFFLINE_THRESHOLD_PROOF_MS) return null; // 没过 6 s 阈值不算数
        const row = memberRow((await b.call("wg_status", { group: g1 })).payload, aId);
        return row?.status === "active" ? row : null;
      },
      { maxMs: POLL_MAX_MS + OFFLINE_THRESHOLD_PROOF_MS },
    );
    const roles = await groupsOf(a);
    expect(roles.find((row) => row.group === g1)?.role === "member", "移交后 A 不是 G1 的 member");
    expect((await groupsOf(b)).find((row) => row.group === g1)?.role === "leader", "移交后 B 不是 G1 的 leader");
    return "静默 " + seconds(seen.elapsedMs) + " 后 A 的行仍是 active（阈值 6 s，若心跳断了这里必 offline）";
  });

  // ====== 第二段：ZCode 式多进程（A 的状态目录被两个进程共用） ======
  console.log("\n第二段：ZCode 式多进程（同状态目录抢同一个固定端口）");
  await a.stop(); // 第一段的 A 进程让位；状态目录与身份留给下面的两个进程共用

  const portP = await pickPort();
  let a1 = startNode({ label: "a1", stateDir: stateDirA, port: portP }, live);
  await initialize(a1);
  endpointA = "http://127.0.0.1:" + portP; // A 实例的端点事实换到了新的持有进程/端口上
  const a1Status = await a1.call("wg_status");
  expect(a1Status.payload.transport.listening === true && a1Status.payload.transport.port === portP,
    "A1 没抢到端口 P：" + JSON.stringify(a1Status.payload.transport));

  let a2 = null;
  let g3 = null;
  let g4 = null;
  let c = null;
  let cId = null;
  await step("A2 同状态目录同端口 → 绑不上；视图报 heldBy:\"another-process\"", async () => {
    a2 = startNode({ label: "a2", stateDir: stateDirA, port: portP }, live);
    await initialize(a2);
    const view = await waitUntil("A2 的实例级传输视图", async () => {
      const transport = (await a2.call("wg_status")).payload.transport;
      return transport.listening === true && transport.heldBy === "another-process" && transport.port === portP
        ? transport
        : null;
    });
    const a1Transport = (await a1.call("wg_status")).payload.transport;
    expect(a1Transport.listening === true && a1Transport.port === portP, "A1 的视图异常");
    expect(!("heldBy" in a1Transport), "A1 自己不该带 heldBy 键");
    return "A2 listening=true port=" + view.value.port + " heldBy=" + view.value.heldBy + "（A1 无此键）";
  });

  await step("B 建 G3 → A2 入组（闸门按实例级视图放行）→ B 审批 → A1 定时重扫自己发现并起心跳", async () => {
    const created = await b.call("wg_create", { projectName: "G3" });
    expect(created.payload.ok === true, "B 建 G3 失败：" + created.text);
    g3 = created.payload.workGroup.workGroupId;
    const code = created.payload.pairCode.code;
    expect((await groupsOf(b)).length === 2, "B 的组数不是 2（G1 + 新空槽上的 G3）");
    const joined = await a2.call("wg_join", { code, endpoint: endpointB });
    expect(joined.payload.ok === true && joined.payload.joined === true, "A2 入 G3 失败：" + joined.text);
    expect(joined.payload.workGroup.workGroupId === g3, "A2 落槽的组不是 G3");
    const approvedAt = new Date().toISOString();
    await b.call("wg_approve", { peerId: aId, group: g3 });
    // A2 从这里起不再调任何工具：A 的身份在 G3 的心跳只能来自持有端口的 A1 —— 它要靠
    // 定时重扫（3 s）发现这个不是自己建的新槽位并起心跳（2 s 一拍）。审批会顺手把成员行
    // 盖成「刚见过」（approve 的 lastSeenAt 戳），所以只认严格晚于审批时刻的 lastSeenAt
    // —— 那必然是审批之后落地的一拍真实心跳，盖章做不了这个假。
    const seen = await waitUntil("B 眼里 A 在 G3 上线（全程不调 A2）", async () => {
      const row = memberRow((await b.call("wg_status", { group: g3 })).payload, aId);
      return row?.status === "active" && isNewer(row.lastSeenAt, approvedAt) ? row : null;
    });
    return "G3=" + g3 + "，配对码 " + maskCode(code) + "；A1 重扫+首拍真实心跳等待 " + seconds(seen.elapsedMs);
  });

  await step("A1 建 G4 → A2 跨进程签发配对码 → C 兑码落在 A1 → 审批后 C 在线", async () => {
    const created = await a1.call("wg_create", { projectName: "G4" });
    expect(created.payload.ok === true, "A1 建 G4 失败：" + created.text);
    g4 = created.payload.workGroup.workGroupId;
    const groups = await groupsOf(a1);
    expect(groups.length === 3, "A1 的组数不是 3（G1/G3 成员 + G4 leader）");
    expect(groups.find((row) => row.group === g4)?.role === "leader", "G4 里 A 不是 leader");
    const invited = await a2.call("wg_invite_code", { group: g4 }); // 码在 A2 进程签发，实例级一份
    expect(invited.payload.ok === true, "A2 签发配对码失败：" + invited.text);
    const code = invited.payload.pairCode.code;
    const portC = await pickPort();
    c = makeNode("c", portC);
    await initialize(c);
    cId = (await c.call("wg_status")).payload.identity.instanceId;
    const joined = await c.call("wg_join", { code, endpoint: endpointA });
    expect(joined.payload.ok === true && joined.payload.joined === true, "C 入 G4 失败：" + joined.text);
    expect(joined.payload.workGroup.workGroupId === g4, "C 落槽的组不是 G4");
    await a1.call("wg_approve", { peerId: cId, group: g4 });
    const seen = await waitUntil("A1 眼里 C 在 G4 上线（兑码落在持口的 A1）", async () => {
      const row = memberRow((await a1.call("wg_status", { group: g4 })).payload, cId);
      return row?.status === "active" ? row : null;
    });
    const cView = await c.call("wg_status");
    expect(cView.payload.workGroup.workGroupId === g4 && cView.payload.workGroup.role === "member",
      "C 的本地视图不是 G4 成员");
    return "G4=" + g4 + "，A2 签发的码 " + maskCode(code) + " 由 C 在 A1 的端口上兑掉；C 上线等待 " + seconds(seen.elapsedMs);
  });

  await step("kill A1（崩溃）→ A2 接管端口 → B/C 眼里 A 仍在线（心跳由 A2 续上）", async () => {
    // 判据：三行 lastSeenAt 必须严格晚于 kill 时刻 —— kill 之后写下的时间戳只能来自
    // 接管者 A2 的心跳（A1 已死），审批戳与旧心跳的余温都做不了这个假。
    const killedAt = new Date().toISOString();
    await a1.kill();
    const takeover = await waitUntil("A2 接管端口", async () => {
      const transport = (await a2.call("wg_status")).payload.transport;
      return transport.listening === true && !("heldBy" in transport) && transport.port === portP ? transport : null;
    });
    const g3Seen = await waitUntil("B 眼里 A 在 G3 仍在线", async () => {
      const row = memberRow((await b.call("wg_status", { group: g3 })).payload, aId);
      return row?.status === "active" && isNewer(row.lastSeenAt, killedAt) ? row : null;
    });
    const g4Seen = await waitUntil("C 眼里 leader A 仍可达", async () => {
      const cStatus = (await c.call("wg_status")).payload;
      const leaderRow = memberRow(cStatus, aId); // 成员视图：members[0] 就是 leader 一行
      return leaderRow?.status === "active" && isNewer(leaderRow.lastSeenAt, killedAt) ? leaderRow : null;
    });
    const cActive = await waitUntil("A2 眼里 C 在 G4 在线", async () => {
      const status = await a2.call("wg_status", { group: g4 });
      const cRow = memberRow(status.payload, cId);
      return cRow?.status === "active" && isNewer(cRow.lastSeenAt, killedAt) ? cRow : null;
    });
    return "接管等待 " + seconds(takeover.elapsedMs) + "，G3 心跳恢复 " + seconds(g3Seen.elapsedMs) +
      "，C 的心跳落到 A2（" + seconds(g4Seen.elapsedMs) + "），A2 眼里 C 在线（" + seconds(cActive.elapsedMs) + "）";
  });

  console.log("\nALL PASSED");
} catch (err) {
  console.log("\nFAILED: " + (err?.message ?? String(err)));
  for (const node of live) {
    const tail = node.stderr.slice(-5);
    if (tail.length > 0) console.log("--- " + node.label + " stderr 尾部 ---\n  " + tail.join("\n  "));
  }
  process.exitCode = 1;
} finally {
  for (const node of live) {
    try {
      await node.stop();
    } catch {
      try {
        await node.kill();
      } catch {
        /* 已死的进程没有 close 事件可等：忽略 */
      }
    }
  }
  for (const dir of stateDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 上偶发的句柄延迟：留一个空目录无害 */
    }
  }
}
