#!/usr/bin/env node
// M14 真实多进程端到端验收（全部是真实的 `mcp/server.mjs` 子进程，stdio JSON-RPC，跨进程真实 HTTP）。
//
// 与 scripts/m13-multi-group.mjs 的区别：m13 验的是一个实例的**多个组**（一个身份）；本脚本验
// M14 的**一个实例多个身份** —— 同一个实例（同一个状态目录、同一个进程、同一个端口）以两个
// 身份进**同一个**组：leader 眼里两个成员行、两条队列，A 的两个槽位各领各的活；重启后两个身份
// 槽位都在；解散后槽位变空而身份文件保留。
//
//   1  L 起进程建组 G
//   2  A 起进程（独立状态目录）主身份入组 + L 审批 → 首拍真实心跳在线
//   3  A 以 identity:"new" 拿第二枚码（逐次签发逐次用）再入同一个 G + L 审批 → L 眼里两个成员行
//      都在线（A 是 ZCode 式单进程，两个槽位的心跳都由它发）
//   4  L 给两个身份各派一条任务 → 两个槽位按槽位键各领各的、各自复命 → L 侧两条都 reported
//   5  A 的 wg_groups 两行各带各的身份；wg_status 顶层 identity 随当前组切换
//   6  kill A（崩溃，不优雅关闭）→ 同状态目录重启 → 两个身份槽位都在、重新在线
//   7  wg_use 切当前槽位；不带选择器落当前槽位；槽位键选择器精确命中
//      （注：显式组 id 选择器在同组两槽按设计应落调用域当前槽位，现状恒 ambiguous-group ——
//      已知缺陷，由 test/multi-identity-e2e.test.mjs ⑦ 钉住并上报，脚本不重复覆盖）
//   8  收尾解散：L 解散 G → A 两侧槽位变空（wg.json 没了）、身份文件保留（root 与 g-1 的
//      state.json 都在）—— 解散通知按已验签身份各落各的槽位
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
  return fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m14-" + label + "-"));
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
  console.log("M14 一个实例多个身份端到端（真实子进程 + 真实 HTTP，全部有界轮询）");
  console.log("server: " + SERVER);

  const portL = await pickPort();
  const portA = await pickPort();
  let l = makeNode("l", portL);
  let a = makeNode("a", portA);
  // 第 6 步重启要「同状态目录、同端口」：目录与端口从第一次启动起就钉死，后面只换进程。
  const stateDirA = a.stateDir;
  await initialize(l);
  await initialize(a);
  const endpointL = "http://127.0.0.1:" + portL;
  console.log("L pid=" + l.child.pid + " port=" + portL + " stateDir=" + l.stateDir);
  console.log("A pid=" + a.child.pid + " port=" + portA + " stateDir=" + a.stateDir);

  let g = null;
  let id1 = (await a.call("wg_status")).payload.identity.instanceId;
  let id2 = null;

  await step("L 起进程建组 G（workGroupId + 一次性配对码）", async () => {
    const created = await l.call("wg_create", { projectName: "M14 双身份组" });
    expect(created.payload.ok === true, "wg_create 不 ok");
    g = created.payload.workGroup.workGroupId;
    const status = await l.call("wg_status");
    expect(status.payload.transport.listening === true, "L 的传输没在监听");
    expect(status.payload.transport.port === portL, "实际端口与探针端口不符：" + status.payload.transport.port);
    const code = created.payload.pairCode?.code;
    expect(/^\d{6}$/.test(String(code)), "配对码不是 6 位数字");
    return "G=" + g + "，配对码 " + maskCode(code) + "，endpoint=" + endpointL;
  });

  await step("A 起进程，主身份入组 + L 审批 → 首拍真实心跳在线", async () => {
    const code = (await l.call("wg_invite_code")).payload.pairCode.code; // 逐次签发逐次用：先签一枚给主身份
    const joined = await a.call("wg_join", { code, endpoint: endpointL });
    expect(joined.payload.ok === true && joined.payload.joined === true, "A 主身份入组失败：" + joined.text);
    expect(joined.payload.identity?.instanceId === id1, "入组回显的身份不是主身份");
    const approvedAt = new Date().toISOString();
    await l.call("wg_approve", { peerId: id1 });
    // 审批会把成员行盖成「刚见过」；只认严格晚于审批时刻的 lastSeenAt —— 那必然是审批之后
    // 落地的一拍真实心跳，盖章做不了这个假。
    const seen = await waitUntil("L 眼里 A（主身份）上线", async () => {
      const row = memberRow((await l.call("wg_status")).payload, id1);
      return row?.status === "active" && isNewer(row.lastSeenAt, approvedAt) ? row : null;
    });
    return "首拍真实心跳等待 " + seconds(seen.elapsedMs);
  });

  await step("A 以 identity:\"new\" 拿第二枚码再入同一个 G + L 审批 → L 眼里两个成员行都在线", async () => {
    const code = (await l.call("wg_invite_code")).payload.pairCode.code;
    expect(/^\d{6}$/.test(String(code)), "第二枚配对码不是 6 位数字");
    const joined = await a.call("wg_join", { code, endpoint: endpointL, identity: "new" });
    expect(joined.payload.ok === true && joined.payload.joined === true, "identity:\"new\" 入组失败：" + joined.text);
    expect(joined.payload.already === undefined, "第二次入组被误判成 already");
    id2 = joined.payload.identity?.instanceId;
    expect(typeof id2 === "string" && id2 !== id1, "第二次入组没用新身份");
    const approvedAt = new Date().toISOString();
    await l.call("wg_approve", { peerId: id2 });
    const seen = await waitUntil("L 眼里两个成员行都在线", async () => {
      const status = (await l.call("wg_status")).payload;
      const r1 = memberRow(status, id1);
      const r2 = memberRow(status, id2);
      return r1?.status === "active" && isNewer(r1.lastSeenAt, approvedAt) &&
        r2?.status === "active" && isNewer(r2.lastSeenAt, approvedAt)
        ? { r1, r2 }
        : null;
    });
    return "两个 peerId 两条成员行，A 单进程双槽位心跳，等待 " + seconds(seen.elapsedMs);
  });

  await step("L 给两个身份各派一条任务 → 两个槽位按槽位键各领各的、各自复命 → L 侧两条 reported", async () => {
    const spawn1 = await l.call("wg_spawn", {
      peerId: id1,
      title: "M14 主身份的活",
      instruction: "落主身份槽位的队列。",
      taskId: "m14-id1-t1",
      group: g,
    });
    expect(spawn1.payload.ok === true && spawn1.payload.delivered === true, "给身份 1 派工失败：" + spawn1.text);
    const spawn2 = await l.call("wg_spawn", {
      peerId: id2,
      title: "M14 身份 2 的活",
      instruction: "落身份 2 槽位的队列。",
      taskId: "m14-id2-t1",
      group: g,
    });
    expect(spawn2.payload.ok === true && spawn2.payload.delivered === true, "给身份 2 派工失败：" + spawn2.text);
    // A 侧按槽位键领队列：同组两槽，槽位键永远唯一
    const q1 = await a.call("wg_tasks", { group: "primary" });
    expect(
      JSON.stringify(q1.payload.tasks.map((task) => task.taskId)) === JSON.stringify(["m14-id1-t1"]),
      "主身份槽位的队列不对：" + q1.text,
    );
    const q2 = await a.call("wg_tasks", { group: "g-1" });
    expect(
      JSON.stringify(q2.payload.tasks.map((task) => task.taskId)) === JSON.stringify(["m14-id2-t1"]),
      "身份 2 槽位的队列不对：" + q2.text,
    );
    const rep1 = await a.call("wg_report", { taskId: "m14-id1-t1", text: "主身份复命。", group: "primary" });
    expect(rep1.payload.ok === true, "主身份复命失败：" + rep1.text);
    const rep2 = await a.call("wg_report", { taskId: "m14-id2-t1", text: "身份 2 复命。", group: "g-1" });
    expect(rep2.payload.ok === true, "身份 2 复命失败：" + rep2.text);
    const ledger = await l.call("wg_tasks", { group: g });
    const rows = Object.fromEntries(ledger.payload.tasks.map((task) => [task.taskId, task.status]));
    expect(rows["m14-id1-t1"] === "reported" && rows["m14-id2-t1"] === "reported",
      "L 侧账本不是两条 reported：" + JSON.stringify(rows));
    return "spawn ×2 → 两个槽位各领各的 → report ×2 → L 账本两条 reported";
  });

  await step("A 的 wg_groups 两行各带各的身份；wg_status 顶层 identity 随当前组切换", async () => {
    const groups = await groupsOf(a);
    expect(groups.length === 2, "A 的 wg_groups 不是两行：" + JSON.stringify(groups));
    expect(
      JSON.stringify(groups.map((row) => [row.group === g, row.role, row.identity?.instanceId === id1, row.identity?.primary])) ===
        JSON.stringify([[true, "member", true, true], [true, "member", false, false]]),
      "两行的身份标注不对：" + JSON.stringify(groups),
    );
    const plain = await a.call("wg_status"); // 当前槽位：第二次 join 后是 g-1（身份 2）
    expect(plain.payload.identity.instanceId === id2, "无选择器 wg_status 的顶层 identity 不是身份 2");
    const pointed = await a.call("wg_status", { group: "primary" });
    expect(pointed.payload.identity.instanceId === id1, "槽位键 primary 的视图不是主身份");
    return "两行同组 id、各带各的身份；顶层 identity 随当前槽位（g-1 → 身份 2）";
  });

  await step("kill A（崩溃，不优雅关闭）→ 同状态目录重启 → 两个身份槽位都在、重新在线", async () => {
    // 判据：重启后两行 lastSeenAt 必须严格晚于 kill 时刻 —— 只能来自重启进程的真心跳。
    const killedAt = new Date().toISOString();
    await a.kill();
    a = startNode({ label: "a-restart", stateDir: stateDirA, port: portA }, live);
    await initialize(a);
    const up = await waitUntil("重启的 A 绑回端口", async () => {
      const transport = (await a.call("wg_status")).payload.transport;
      return transport.listening === true && transport.port === portA ? transport : null;
    });
    const groups = await groupsOf(a);
    expect(
      JSON.stringify(groups.map((row) => [row.group === g, row.identity?.instanceId === id1, row.identity?.instanceId === id2])) ===
        JSON.stringify([[true, true, false], [true, false, true]]),
      "重启后两个身份槽位不齐：" + JSON.stringify(groups),
    );
    const seen = await waitUntil("L 眼里两个成员行重新在线", async () => {
      const status = (await l.call("wg_status")).payload;
      const r1 = memberRow(status, id1);
      const r2 = memberRow(status, id2);
      return r1?.status === "active" && isNewer(r1.lastSeenAt, killedAt) &&
        r2?.status === "active" && isNewer(r2.lastSeenAt, killedAt)
        ? { r1, r2 }
        : null;
    });
    return "重启绑回端口 " + up.value.port + "（等待 " + seconds(up.elapsedMs) + "），双身份心跳恢复 " + seconds(seen.elapsedMs);
  });

  await step("wg_use 切当前槽位；不带选择器落当前槽位；槽位键选择器精确命中", async () => {
    // 注：显式组 id 选择器在同组两槽按设计应落调用域当前槽位，现状恒 ambiguous-group ——
    // 已知缺陷（PLAN §6.9 设计 10），由 test/multi-identity-e2e.test.mjs ⑦ 钉住，此处不覆盖。
    const used = await a.call("wg_use", { group: "g-1" });
    expect(used.payload.ok === true && used.payload.current === g, "wg_use 没切到 g-1：" + used.text);
    const plain = await a.call("wg_status");
    expect(plain.payload.identity.instanceId === id2, "无选择器没落当前槽位（身份 2）");
    const seen2 = await a.call("wg_status", { group: "g-1" });
    expect(seen2.payload.identity.instanceId === id2, "槽位键 g-1 的视图不是身份 2");
    const seen1 = await a.call("wg_status", { group: "primary" });
    expect(seen1.payload.identity.instanceId === id1, "槽位键 primary 的视图不是主身份");
    return "use → 身份 2；primary/g-1 槽位键各答各的身份";
  });

  await step("收尾解散：L 解散 G → A 两侧槽位变空（wg.json 没了）、身份文件保留", async () => {
    const disbanded = await l.call("wg_disband", { group: g });
    expect(disbanded.payload.ok === true && disbanded.payload.disbanded === true, "解散失败：" + disbanded.text);
    expect(disbanded.payload.notified?.length === 2, "解散通知不是发给两个成员行：" + JSON.stringify(disbanded.payload.notified));
    for (const notice of disbanded.payload.notified) {
      expect(notice.delivered === true, "解散通知没送达 " + notice.peerId + "：" + notice.code);
    }
    // 解散通知按已验签身份各落各的槽位：两个槽位的 wg.json 都要消失（有界轮询等成员侧收场）。
    const rootWg = path.join(stateDirA, "wg.json");
    const slotWg = path.join(stateDirA, "groups", "g-1", "wg.json");
    await waitUntil("A 两侧槽位的 wg.json 都消失", async () =>
      !fs.existsSync(rootWg) && !fs.existsSync(slotWg) ? true : null,
    );
    // 身份文件保留：root（主身份）与 g-1（身份 2）的 state.json 都在
    expect(fs.existsSync(path.join(stateDirA, "state.json")), "主身份的 state.json 丢了");
    expect(fs.existsSync(path.join(stateDirA, "groups", "g-1", "state.json")), "身份 2 的 state.json 丢了");
    const after = await a.call("wg_status");
    expect(after.payload.workGroup?.role === null, "解散后 A 的视图没变空：" + after.text);
    return "两个成员行都收到解散并各自归档；身份四件套的地基 state.json 两侧都在";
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
