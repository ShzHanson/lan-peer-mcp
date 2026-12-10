#!/usr/bin/env node
// M10 真机验收：两节点真联调 + 真 ZCode app-server 模型调用（真跑 prompt，真花钱）。
//
//   leader(a, 无 wake) ──wg_spawn──► member(b, wake=appserver) ──session/send──► 真 zcode app-server
//                                                        ◄──────── 复命自动落 leader 账本
//
// 与被测行为对应的三条（PLAN §6.5 M10.1 失败口径 + §6.4 白名单收尾）：
//   S1 默认模型  不指定 model 派工 → 白名单第一条（默认 flash）被唤醒并复命。结局三选一：
//                success（复命正文非 wake-failed 开头）/ wake-failed（正文以「wake-failed：」
//                开头，摘出 code）/ silent（210 秒无复命）。
//                只有 silent 才 FAIL；success 与 wake-failed 都算链路 PASS —— 失败必须被
//                说出来并落地复命，正是 M10.1 修的"失败沉默"。
//   S2 预检      显式指定白名单外的 model → 同步报错 model-not-allowed（-32602，正文列出
//                允许的模型）且不建任务（账本条数不变）。MCP 面上 allowed 数组以
//                "advertised wake models: …" 进正文（运行时面的 err.allowed 已由
//                test/wake-models.test.mjs ③ 钉死）。
//   S3 恢复力    换白名单内的 model（GLM-5.4）再派工 → 仍唤醒并 success（正文含「收到」）。
//                一条成功/失败之后下一条任务照常唤醒（缺陷 1"一次失败永久作废"的反证）。
//
// 判定：S2、S3 必须 pass；S1 非 silent 即可。全过 → 打印 M10 ACCEPTANCE: PASS（退出码 0）；
// 否则 M10 ACCEPTANCE: FAIL (<原因>)（退出码 1）。
//
// 用法：node scripts/m10-acceptance-e2e.mjs
//   M10_WAKE_CONFIG  真实唤醒配置，默认 C:\Users\user\.lan-peer-mcp\wake.json（只读不改）。
//
// 真实配置只取：cli / cwd / node / providerConfig / models（第一条是默认 flash）/ mode；
// timeoutMs 一律覆盖成 180000（不用 wake.json 里的 10 分钟）。provider 配置若没把白名单
// 用到的 provider 显式打开，照 m9 的做法写一份临时副本给 app-server 用（绝不改 ~/.zcode）。
// 零依赖：只用 node 内置模块。本脚本是命令行脚本，console.log 随便用 —— 只有 MCP 服务器
// 进程不行（stdout 是帧通道），脚本里起的 server 的 log 照旧走各自 stderr。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");
const WAKE_CONFIG_PATH = process.env.M10_WAKE_CONFIG || "C:\\Users\\user\\.lan-peer-mcp\\wake.json";
const WAKE_TIMEOUT_MS = 180000; // 真机单回合上限（覆盖 wake.json 的 600000，别用 10 分钟）
const REPORT_WAIT_MS = 210000; // 等复命的上限：180s 唤醒超时 + 起跑前重试的余量
const BROADCAST_WAIT_MS = 30000; // 等成员心跳把白名单广播到 leader（心跳间隔 2s）
const S2_MODEL = "bigmodel-api/GLM-9"; // 故意不在白名单里
const S3_MODEL = "bigmodel-api/GLM-5.4"; // 白名单第二条
const INSTRUCTION = "只回答两个字：收到";

function fail(message) {
  console.error(message);
  process.exit(2);
}

/** 读真实 wake.json（只读不改）：取 wake spec 需要的字段，缺一项都不好往下走。 */
function realWakeSpec() {
  if (!fs.existsSync(WAKE_CONFIG_PATH)) {
    fail("找不到真实唤醒配置：" + WAKE_CONFIG_PATH + "（用 M10_WAKE_CONFIG 指定）");
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(WAKE_CONFIG_PATH, "utf8"));
  } catch (err) {
    fail("唤醒配置读不出来（" + (err?.message ?? err) + "）：" + WAKE_CONFIG_PATH);
  }
  for (const field of ["cli", "cwd", "providerConfig"]) {
    if (typeof raw?.[field] !== "string" || raw[field].trim() === "") fail("wake.json 缺 " + field);
  }
  if (!Array.isArray(raw.models) || raw.models.length === 0) {
    fail("wake.json 的 models 为空/缺失：白名单验收没有意义");
  }
  const entries = [];
  for (const entry of raw.models) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.provider !== "string" || typeof entry.model !== "string") continue;
    entries.push({
      provider: entry.provider,
      model: entry.model,
      reasoning: typeof entry.reasoning === "string" && entry.reasoning.trim() !== "" ? entry.reasoning : null,
    });
  }
  if (entries.length === 0) fail("wake.json 的 models 里没有一条 {provider, model}");
  if (!fs.existsSync(raw.cli)) fail("wake.json 的 cli 不存在：" + raw.cli);
  if (!fs.existsSync(raw.cwd)) fail("wake.json 的 cwd 不存在：" + raw.cwd);
  return {
    cli: raw.cli,
    cwd: raw.cwd,
    node: typeof raw.node === "string" && raw.node.trim() !== "" ? raw.node : process.execPath,
    providerConfig: raw.providerConfig,
    mode: typeof raw.mode === "string" && raw.mode.trim() !== "" ? raw.mode : null,
    entries,
    // M10 口径：provider/model[@reasoning] 逗号串走 env 通道；第一条即默认模型（默认 flash）。
    modelsEnv: entries
      .map((entry) => `${entry.provider}/${entry.model}${entry.reasoning ? "@" + entry.reasoning : ""}`)
      .join(","),
    modelKeys: entries.map((entry) => `${entry.provider}/${entry.model}`),
  };
}

/** app-server 只认"已启用"的 provider：白名单用到的没开齐就写一份临时副本（不改原文件）。 */
function providerConfigForWakeServer(providerConfigPath, wantedIds) {
  if (!fs.existsSync(providerConfigPath)) {
    fail("找不到个人 provider 配置：" + providerConfigPath);
  }
  let config;
  try {
    config = JSON.parse(fs.readFileSync(providerConfigPath, "utf8"));
  } catch (err) {
    fail("provider 配置读不出来（" + (err?.message ?? err) + "）：" + providerConfigPath);
  }
  const rules = config?.config?.providerConfigRules?.providerRules ?? [];
  let changed = false;
  for (const id of wantedIds) {
    const target = rules.find((rule) => rule.providerId === id);
    if (!target) fail("provider 配置里没有 " + id + "：" + providerConfigPath);
    if (target.enabled !== true) {
      target.enabled = true;
      changed = true;
    }
  }
  if (!changed) return { path: providerConfigPath, madeCopy: false, dir: null };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m10-provider-"));
  const copy = path.join(dir, "provider_config.json");
  fs.writeFileSync(copy, JSON.stringify(config, null, 1), "utf8");
  return { path: copy, madeCopy: true, dir };
}

// startNode / close 照抄 m9 e2e：真子进程、临时 stateDir、端口 0、退出清理。
function startNode(label, extraEnv = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-m10-" + label + "-"));
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      LAN_PEER_MCP_STATE_DIR: stateDir,
      LAN_PEER_MCP_PORT: "0",
      LAN_PEER_MCP_HOST: "127.0.0.1",
      ...extraEnv,
    },
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const stderr = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) if (line.trim() !== "") stderr.push(line);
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
      const timer = setTimeout(() => reject(new Error(label + ": timeout on " + method)), 60000);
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
    return { text: reply.result.content[0].text, payload: JSON.parse(reply.result.content[0].text) };
  }
  return { label, stateDir, child, stderr, request, call };
}

async function close(node) {
  // 温和路径照 m9：stdin-end → server 自己 instance.close()（agent.stop + waking.stop 杀掉
  // app-server 子进程 + peerServer.close），状态目录随后删除。验收脚本不能挂着不退出：
  // 15 秒还不停才强杀（这条路径一旦走到，本身就是异常）。
  node.child.stdin.end();
  await new Promise((resolve) => {
    const killer = setTimeout(() => {
      console.error(node.label + ": 15 秒未退出，强杀（请人工确认无 app-server 孤儿）");
      try {
        node.child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, 15000);
    node.child.once("close", () => {
      clearTimeout(killer);
      resolve();
    });
  });
  fs.rmSync(node.stateDir, { recursive: true, force: true });
}

function show(title, value) {
  console.log("\n--- " + title + " ---");
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

/** 等 leader 账本里这条任务的 report 落地；超时返回 null（= silent）。 */
async function waitForReport(leader, taskId, timeoutMs = REPORT_WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = (await leader.call("wg_status")).payload;
    const task = view.tasks.items.find((item) => item.taskId === taskId);
    if (task && task.report !== null && task.report !== undefined) return task;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return null;
}

/** 等成员心跳把白名单广播到 leader（wg_status.workGroup.members[].wakeModels）。 */
async function waitForWakeModels(leader, memberId, expected, timeoutMs = BROADCAST_WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = (await leader.call("wg_status")).payload;
    const member = (view.workGroup?.members ?? []).find((entry) => entry.peerId === memberId);
    if (member && JSON.stringify(member.wakeModels) === JSON.stringify(expected)) return member.wakeModels;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return null;
}

/** S1 的三种结局：「wake-failed：code：…」开头是 M10.1 的终局失败复命，摘出 code。 */
function classifyReport(text) {
  const body = String(text ?? "");
  const match = /^wake-failed：([^：。]+)/u.exec(body);
  if (match) return { outcome: "wake-failed", code: match[1] };
  return { outcome: "success", code: null };
}

const spec = realWakeSpec();
const provider = providerConfigForWakeServer(spec.providerConfig, [
  ...new Set(spec.entries.map((entry) => entry.provider)),
]);
const leader = startNode("leader"); // a = 无 wake
// b = member，wake spec：channel appserver + 真实 cli/cwd/node/providerConfig + 白名单 +
// timeoutMs 180000。stateDir 不用传 —— wg-runtime 会把成员自己的 stateDir 补进 spec，
// wake-child 因此隔离在 <b 的 stateDir>/wake-child（一次性身份 + 临时端口）。
const member = startNode("member", {
  LAN_PEER_MCP_WAKE_CHANNEL: "appserver",
  LAN_PEER_MCP_WAKE_CLI: spec.cli,
  LAN_PEER_MCP_WAKE_CWD: spec.cwd,
  LAN_PEER_MCP_WAKE_NODE: spec.node,
  LAN_PEER_MCP_WAKE_PROVIDER_CONFIG: provider.path,
  LAN_PEER_MCP_WAKE_MODELS: spec.modelsEnv,
  LAN_PEER_MCP_WAKE_TIMEOUT_MS: String(WAKE_TIMEOUT_MS),
  ...(spec.mode ? { LAN_PEER_MCP_WAKE_MODE: spec.mode } : {}),
});

const verdict = { s1: "silent", s1Code: null, s2: "fail", s3: "fail", reasons: [] };

try {
  for (const node of [leader, member]) {
    const init = await node.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    if (init.result?.protocolVersion !== "2025-11-25") throw new Error("initialize failed on " + node.label);
  }

  console.log("M10 真机验收（真模型调用，会花钱）");
  console.log("wake    cli=" + spec.cli);
  console.log("wake    cwd=" + spec.cwd + "  mode=" + (spec.mode ?? "(客户端默认)"));
  console.log("wake    models=" + spec.modelsEnv);
  console.log(
    "wake    provider_config=" + provider.path + (provider.madeCopy ? "（临时副本：原文件没把白名单 provider 显式打开）" : ""),
  );
  console.log("wake    timeoutMs=" + WAKE_TIMEOUT_MS + "（脚本覆盖）  report 等待上限=" + REPORT_WAIT_MS + "ms");

  const created = await leader.call("wg_create", { projectName: "M10 真机验收" });
  const leaderPort = (await leader.call("wg_status")).payload.transport.port;
  const leaderUrl = "http://127.0.0.1:" + leaderPort;
  console.log("leader pid=" + leader.child.pid + " port=" + leaderPort);
  console.log("member pid=" + member.child.pid);

  await member.call("wg_join", { code: created.payload.pairCode.code, endpoint: leaderUrl });
  const memberId = (await member.call("wg_status")).payload.identity.instanceId;
  await leader.call("wg_approve", { peerId: memberId });

  const memberWake = (await member.call("wg_status")).payload.wake;
  show("member: wg_status.wake（启用状态与白名单，无路径）", memberWake);
  if (memberWake.enabled !== true) throw new Error("member 侧唤醒器没启用，检查 LAN_PEER_MCP_WAKE_* 环境变量");
  if (memberWake.channel !== "appserver") throw new Error("通道不是 appserver：" + String(memberWake.channel));
  if (JSON.stringify(memberWake.models) !== JSON.stringify(spec.modelKeys)) {
    throw new Error("member 白名单与 wake.json 不一致：" + JSON.stringify(memberWake.models));
  }

  // ---- 闸① 前置：成员心跳把白名单广播到 leader（S2 的预检靠它） ----
  const broadcast = await waitForWakeModels(leader, memberId, spec.modelKeys);
  if (broadcast === null) {
    throw new Error(
      BROADCAST_WAIT_MS / 1000 + " 秒内没看到成员广播白名单（wg_status.members[].wakeModels）——S2 的预检无从谈起",
    );
  }
  console.log("leader 已收到白名单广播: " + broadcast.join(", "));

  // ---- S1 默认模型：不指定 model → 白名单第一条（默认 flash） ----
  const s1Started = Date.now();
  const s1 = await leader.call("wg_spawn", {
    peerId: memberId,
    title: "M10 S1 默认模型",
    instruction: INSTRUCTION,
  });
  show("leader: wg_spawn S1（无 model → 默认 flash）", {
    delivered: s1.payload.delivered,
    status: s1.payload.task.status,
  });
  const s1Task = await waitForReport(leader, s1.payload.task.taskId);
  const s1Seconds = Math.round((Date.now() - s1Started) / 1000);
  if (s1Task === null) {
    verdict.s1 = "silent";
    verdict.reasons.push("S1 silent（" + Math.round(REPORT_WAIT_MS / 1000) + " 秒无复命）");
  } else {
    const outcome = classifyReport(s1Task.report.text);
    verdict.s1 = outcome.outcome;
    verdict.s1Code = outcome.code;
    // success 与 wake-failed 都算链路 PASS：silent（失败还不吭声）才是 M10.1 要杜绝的。
  }
  show("leader: S1 复命（" + s1Seconds + "s）", {
    status: s1Task?.status ?? "(超时无复命)",
    report: String(s1Task?.report?.text ?? "").slice(0, 200) || "(空)",
  });
  console.log(">>> S1 结局: " + verdict.s1 + (verdict.s1Code ? " (code=" + verdict.s1Code + ")" : ""));

  // ---- S2 leader 预检：白名单外的 model → 同步拒绝、不建任务 ----
  const s2Before = (await leader.call("wg_status")).payload.tasks.total;
  const s2Reply = await leader.request("tools/call", {
    name: "wg_spawn",
    arguments: { peerId: memberId, title: "M10 S2 预检（应被拒）", instruction: INSTRUCTION, model: S2_MODEL },
  });
  const s2After = (await leader.call("wg_status")).payload.tasks.total;
  const s2Error = s2Reply.error ?? null;
  const s2Message = typeof s2Error?.message === "string" ? s2Error.message : "";
  const allowedSeen = s2Message.split("advertised wake models:")[1]?.trim() ?? "";
  const s2Checks = {
    同步报错: s2Error !== null,
    错误码_model_not_allowed: s2Message.startsWith("model-not-allowed"),
    RPC码_32602: s2Error?.code === -32602,
    allowed列表在正文: allowedSeen !== "" && spec.modelKeys.every((key) => allowedSeen.includes(key)),
    账本不新增: s2After === s2Before,
  };
  show("leader: S2 预检拒绝原文", s2Error ?? "(没有报错——这本身就是 FAIL)");
  console.log("S2 预检逐项: " + JSON.stringify(s2Checks));
  verdict.s2 = Object.values(s2Checks).every(Boolean) ? "pass" : "fail";
  if (verdict.s2 === "fail") {
    verdict.reasons.push("S2 预检未如期：" + JSON.stringify(s2Checks));
    // 万一任务真建出来了（预检失效），把它收掉，别让它干扰 S3。
    if (s2After > s2Before && s2Reply.result?.content?.[0]?.text) {
      try {
        const stray = JSON.parse(s2Reply.result.content[0].text);
        await leader.call("wg_interrupt", { peerId: memberId, taskId: stray.task.taskId, reason: "S2 预检失效，收掉" });
      } catch {
        /* 收不掉也只影响观察，不挡判定 */
      }
    }
  }
  console.log(">>> S2: " + verdict.s2);

  // ---- S3 恢复力：换白名单内的模型再派 → 仍能唤醒（缺陷 1 的反证） ----
  const s3Started = Date.now();
  const s3 = await leader.call("wg_spawn", {
    peerId: memberId,
    title: "M10 S3 换模型恢复",
    instruction: INSTRUCTION,
    model: S3_MODEL,
  });
  show("leader: wg_spawn S3（model=" + S3_MODEL + "）", {
    delivered: s3.payload.delivered,
    status: s3.payload.task.status,
  });
  const s3Task = await waitForReport(leader, s3.payload.task.taskId);
  const s3Seconds = Math.round((Date.now() - s3Started) / 1000);
  const s3Text = String(s3Task?.report?.text ?? "");
  const s3Ok = s3Task !== null && !s3Text.startsWith("wake-failed") && s3Text.includes("收到");
  verdict.s3 = s3Ok ? "pass" : "fail";
  if (!s3Ok) {
    verdict.reasons.push(
      s3Task === null
        ? "S3 silent（" + Math.round(REPORT_WAIT_MS / 1000) + " 秒无复命）"
        : s3Text.startsWith("wake-failed")
          ? "S3 wake-failed：" + (classifyReport(s3Text).code ?? "?")
          : "S3 复命正文不含「收到」：" + s3Text.slice(0, 120),
    );
  }
  show("leader: S3 复命（" + s3Seconds + "s）", {
    status: s3Task?.status ?? "(超时无复命)",
    report: s3Text.slice(0, 200) || "(空)",
  });
  console.log(">>> S3: " + verdict.s3);

  // ---- 会话观察（证据，不判分）：S1 与 S3 共用同一条 app-server 会话 ----
  const readyLines = member.stderr.filter((line) => line.includes("app-server session ready"));
  console.log("\n--- 会话观察 ---");
  console.log("session/create 次数: " + readyLines.length + (readyLines.length === 1 ? "（S1/S3 同一条会话）" : ""));
  console.log(
    "member stderr 里与 wake/app-server 有关的行:\n" +
      (member.stderr.filter((line) => line.includes("app-server") || line.includes("wake")).slice(-6).join("\n") || "(无)"),
  );
} catch (err) {
  verdict.reasons.push("意外中断：" + String(err?.message ?? err));
} finally {
  for (const node of [leader, member]) {
    try {
      await close(node);
    } catch (err) {
      console.error("收尾失败 " + node.label + ": " + String(err?.message ?? err));
    }
  }
  if (provider.madeCopy && provider.dir) fs.rmSync(provider.dir, { recursive: true, force: true });
}

// 收尾核验（证据，不判分）：member 走过 instance.close 就意味着 waking.stop() 跑过 ——
// app-server 子进程随 wakeRunner.close() 终止（stdin end + kill），不留孤儿。
const shutdownSeen = member.stderr.some((line) => line.includes("shutting down on stdin-end"));
const cleanupNote = shutdownSeen
  ? "member 已走 instance.close（app-server 子进程已随 wakeRunner.close() 终止）"
  : "未见 member 的 shutting down 行——若进程被强杀，请人工确认无 app-server 孤儿";

console.log("\n--- 汇总 ---");
console.log("S1: " + verdict.s1 + (verdict.s1Code ? " (code=" + verdict.s1Code + ")" : ""));
console.log("S2: " + verdict.s2);
console.log("S3: " + verdict.s3);
console.log("收尾: " + cleanupNote);
if (verdict.reasons.length === 0) {
  console.log("M10 ACCEPTANCE: PASS");
} else {
  console.log("M10 ACCEPTANCE: FAIL (" + verdict.reasons.join("; ") + ")");
  process.exitCode = 1;
}
