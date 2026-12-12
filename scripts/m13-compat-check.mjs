#!/usr/bin/env node
// M13 兼容检查：新代码在**用户现网真实状态目录的副本**上给出的视图，与已部署旧代码（同状态
// 的另一份副本）逐键对比 —— 证明单组实例零迁移：视图一致、文件布局只长出白名单里的新文件、
// 且不长出原始目录里没有的 groups/ 条目（M13 的空槽在解散/退出之后本来就留在盘上等复用，
// 原始目录已有的 groups/ 槽位不算新代码的手笔）。
//
//   node scripts/m13-compat-check.mjs [--old <旧版仓库根>] [--new <新版仓库根>] [--state-dir <目录>]...
//     --old        默认 C:/tools/lan-peer-mcp（当前部署在 C:\tools 的那一版）；不存在就跳过并说明。
//     --new        默认本脚本所在仓库的根。
//     --state-dir  可重复；默认 ~/.lan-peer-mcp 与 ~/.lan-peer-mcp-dsh 里实际存在的那些。
//
// 安全纪律（三条铁律，全部写死在代码里）：
//   1. 绝不写用户的真实状态目录 —— 每个目录先复制成两份临时副本（旧代码一份、新代码一份，
//      因为实例启动会往里写持有者标记），实例只拿副本；有断言守卫：传给实例的目录必须在
//      os.tmpdir() 之下且不等于源目录。
//   2. 起实例之前先屏蔽全部出站网络与子进程（同一个脚本进程里，import 两版 lib/instance.mjs
//      之前就 patch 好）：fetch / http / https / net / tls / child_process / worker_threads。
//      监听不受影响（实例自己 listen 在 127.0.0.1:0 是允许的）。为什么：真实成员状态目录的
//      副本会去拉现网 leader 的队列、可能触发真实的 DSH 会话注入或起一个真实的 CLI 进程。
//   3. 三个工具（wg_status / wg_tasks / wg_summary）要在第一个唤醒拍（5 秒）之前调完并 close，
//      避免唤醒把副本里的任务账本改掉。
//
// 比较：两边 JSON 规范化后递归 diff，除「允许清单」外任何差异都算失败（退出码 1）。允许清单
// 是下面这个显式数组：传输端口（系统分配）、版本串（旧 0.1.9-alpha / 新 0.2.0-alpha）、每进程
// 一换的 runId、成员在线判定与「最后见到」（6 秒规则随调用时刻漂移）、以及 M13 设计内的两个
// 新顶层键（groups / current）。标量值截断到 80 个字符打印；不打印任何文件内容、密钥、令牌。
// 文件布局：新代码跑完后，副本里相对原始目录新增的文件只允许是 transport-owner.json /
// panel-owner.json / pair-code.json / wake-lease.json（出现哪些列哪些），且不得长出原始
// 目录里没有的 groups/ 条目 —— 只看新增，原始目录本来就有的空槽不算；原有的文件一个不少。
// 零依赖：只用 node 内置模块。恢复被 patch 的 API 不必做（进程退出即可）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import childProcess from "node:child_process";
import workerThreads from "node:worker_threads";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OLD_DEFAULT = "C:/tools/lan-peer-mcp";

// --- 铁律 2：先屏蔽全部出站网络与子进程，再 import 任何一版的 lib/instance.mjs -------------
// 两版代码都 import 同一份 node:* 的 CJS exports 对象（ESM 具名绑定是它上面的活绑定），
// 所以在这里 patch 一次，先后 import 的旧/新代码看到的都是「抛错」的版本。错误消息是同一
// 个字符串，因此两版 wg_tasks 的失败回执逐字可比。
const OUTBOUND_DISABLED = "outbound network and child processes are disabled by m13-compat-check";

function forbidden(label) {
  return function forbiddenCall() {
    throw new Error(`${OUTBOUND_DISABLED} (${label})`);
  };
}

globalThis.fetch = forbidden("fetch");
http.request = forbidden("http.request");
http.get = forbidden("http.get");
https.request = forbidden("https.request");
https.get = forbidden("https.get");
net.connect = forbidden("net.connect");
net.Socket.prototype.connect = forbidden("net.Socket.connect");
tls.connect = forbidden("tls.connect");
childProcess.spawn = forbidden("child_process.spawn");
childProcess.exec = forbidden("child_process.exec");
childProcess.execFile = forbidden("child_process.execFile");
childProcess.fork = forbidden("child_process.fork");
workerThreads.Worker = forbidden("worker_threads.Worker");

// --- 允许清单（显式数组；除此之外任何差异都算失败） ----------------------------------------
const ALLOWED_DIFF_PATHS = [
  "transport.port", // 系统分配的随机端口（两份副本各自 listen 在 0 上）
  "server.version", // 旧 0.1.9-alpha / 新 0.2.0-alpha（SERVER_VERSION 单源读 package.json）
  "identity.runId", // 每进程一换的临时 runId（永不落盘，进程身份不是安装身份）
  "workGroup.members[].status", // 成员在线判定（6 秒规则）随调用时刻漂移
  "workGroup.members[].lastSeenAt", // 「最后见到」随调用时刻漂移
  "groups", // M13 新增顶层键（PLAN §6.7 设计 7）：组清单，新代码专有
  "current", // M13 新增顶层键（同上）：调用域当前组
  "stats.members[].status", // wg_summary stats 面上的同一类漂移
  "stats.members[].lastSeenAt",
];

const ALLOWED_NEW_FILES = new Set([
  "transport-owner.json", // M13 A1b：端口持有者标记（只写不删）
  "panel-owner.json", // M13 A1b：面板持有者标记（panelPort=off 时不会出现，列出以防万一）
  "pair-code.json", // M13：活码落盘（本检查不发码，正常不会出现）
  "wake-lease.json", // M13 A3：唤醒租约（空闲拍零 IO，正常不会出现）
]);

const WAKE_TICK_BUDGET_MS = 4500; // 铁律 3：第一个唤醒拍是 5 秒，整段要在它之前做完

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseArgs(argv) {
  const out = { old: OLD_DEFAULT, new: ROOT, stateDirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--old") out.old = argv[++i];
    else if (arg === "--new") out.new = argv[++i];
    else if (arg === "--state-dir") out.stateDirs.push(argv[++i]);
    else {
      console.error(`未知参数：${arg}（可用：--old <dir> --new <dir> --state-dir <dir>）`);
      process.exit(2);
    }
  }
  return out;
}

/** 递归收集一个目录下的全部相对路径（文件与目录都算），用于「新增/缺失」布局对比。 */
function listAll(root) {
  const out = new Set();
  (function walk(rel) {
    const abs = rel === "" ? root : path.join(root, rel);
    let entries = [];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      out.add(rel);
      return;
    }
    for (const entry of entries) {
      const childRel = rel === "" ? entry.name : rel + "/" + entry.name;
      out.add(childRel);
      if (entry.isDirectory()) walk(childRel);
    }
  })("");
  return out;
}

function truncate(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined) return String(value);
  return text.length > 80 ? text.slice(0, 77) + "..." : text;
}

/** 递归 diff：返回 { path, kind, old, new } 数组；kind = value | only-in-old | only-in-new。 */
function diffWalk(a, b, prefix, out) {
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of [...keys].sort()) {
      const childPath = prefix === "" ? key : prefix + "." + key;
      if (!Object.hasOwn(a, key)) out.push({ path: childPath, kind: "only-in-new", new: b[key] });
      else if (!Object.hasOwn(b, key)) out.push({ path: childPath, kind: "only-in-old", old: a[key] });
      else diffWalk(a[key], b[key], childPath, out);
    }
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      out.push({ path: prefix + ".length", kind: "value", old: a.length, new: b.length });
    }
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      diffWalk(a[i], b[i], `${prefix}[${i}]`, out);
    }
    return;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    out.push({ path: prefix, kind: "value", old: a, new: b });
  }
}

function normalizePath(diffPath) {
  return diffPath.replace(/\[\d+\]/g, "[]");
}

/**
 * wg_summary 的正文里成员行是「- 名字 (peerId): 状态 lastSeenAt=时间戳」（lib/summary.mjs）。
 * 在线判定是允许清单里明说的时间漂移，所以正文先按行掩掉这两处再比；掩完还不同的才是真差异。
 */
function maskSummaryText(text) {
  return text
    .split("\n")
    .map((line) => line.replace(/^(- .+ \([^)]*\)): .* lastSeenAt=.*$/u, "$1: <漂移省略> lastSeenAt=<漂移省略>"))
    .join("\n");
}

/**
 * 一次工具调用的规范化产物：{ kind: "payload", payload } 或 { kind: "throw", message }。
 * isError 的结构化错误（如成员副本上 wg_tasks 拉不到 leader）也是 JSON 载荷，原样参与对比。
 */
async function captureTool(instance, name) {
  try {
    const result = await instance.callTool(name, {});
    const text = result?.content?.[0]?.text ?? "";
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { rawText: text };
    }
    return { kind: result?.isError === true ? "error-result" : "payload", payload };
  } catch (err) {
    return { kind: "throw", message: String(err?.message ?? err) };
  }
}

/** 起一个实例（副本目录！），三个工具按顺序调完立刻 close —— 全程要在唤醒首拍之前。 */
async function runVersion(module, copyDir) {
  const instance = module.createInstance({
    stateDir: copyDir,
    port: 0,
    host: "127.0.0.1",
    panelPort: "off",
    log: () => {},
  });
  const out = {};
  try {
    for (const name of ["wg_status", "wg_tasks", "wg_summary"]) {
      out[name] = await captureTool(instance, name);
    }
  } finally {
    await instance.close();
  }
  return out;
}

/** 铁律 1 的守卫断言：实例只许拿 tmp 之下的副本，且绝不许是源目录本身。 */
function assertCopyGuard(copyDir, sourceDir) {
  const resolved = path.resolve(copyDir);
  const tmpRoot = path.resolve(os.tmpdir());
  if (resolved !== tmpRoot && !resolved.startsWith(tmpRoot + path.sep)) {
    throw new Error(`守卫失败：副本目录不在 os.tmpdir() 之下：${resolved}`);
  }
  if (resolved === path.resolve(sourceDir)) {
    throw new Error("守卫失败：副本目录等于源状态目录");
  }
}

/** 比较一个工具的两份产物：返回 { diffs, ignored }，diffs 里只剩不允许的差异。 */
function compareTool(name, oldCap, newCap) {
  const ignored = [];
  const diffs = [];
  if (oldCap.kind !== newCap.kind) {
    diffs.push({ path: "(kind)", kind: "value", old: oldCap.kind, new: newCap.kind });
    return { diffs, ignored };
  }
  if (oldCap.kind === "throw") {
    if (oldCap.message !== newCap.message) {
      diffs.push({ path: "(throw message)", kind: "value", old: oldCap.message, new: newCap.message });
    }
    return { diffs, ignored };
  }
  const raw = [];
  diffWalk(oldCap.payload, newCap.payload, "", raw);
  for (const diff of raw) {
    // wg_summary 的正文：掩掉成员行的漂移后再比一次，掩平了就记成允许的漂移。
    if (name === "wg_summary" && diff.path === "summaryText") {
      if (maskSummaryText(diff.old) === maskSummaryText(diff.new)) {
        ignored.push("summaryText 的成员行状态/lastSeenAt");
        continue;
      }
    }
    if (ALLOWED_DIFF_PATHS.includes(normalizePath(diff.path))) {
      ignored.push(normalizePath(diff.path));
      continue;
    }
    diffs.push(diff);
  }
  return { diffs, ignored };
}

function diffLine(diff) {
  const where = diff.path;
  if (diff.kind === "only-in-old") return `${where}: 仅旧代码有 = ${truncate(diff.old)}`;
  if (diff.kind === "only-in-new") return `${where}: 仅新代码有 = ${truncate(diff.new)}`;
  return `${where}: ${truncate(diff.old)} -> ${truncate(diff.new)}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const oldRoot = path.resolve(args.old);
  const newRoot = path.resolve(args.new);

  if (!fs.existsSync(path.join(oldRoot, "lib", "instance.mjs"))) {
    console.log(`旧版仓库不存在或没有 lib/instance.mjs：${oldRoot} —— 跳过兼容检查（没有旧代码就没有可比的基线）。`);
    return;
  }
  if (!fs.existsSync(path.join(newRoot, "lib", "instance.mjs"))) {
    console.log(`新版仓库不存在或没有 lib/instance.mjs：${newRoot}`);
    process.exitCode = 1;
    return;
  }

  const candidates = args.stateDirs.length > 0 ? args.stateDirs : [
    path.join(os.homedir(), ".lan-peer-mcp"),
    path.join(os.homedir(), ".lan-peer-mcp-dsh"),
  ];
  const stateDirs = [];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) stateDirs.push(path.resolve(candidate));
    else console.log(`（跳过不存在的状态目录：${candidate}）`);
  }
  if (stateDirs.length === 0) {
    console.log("没有可检查的状态目录（--state-dir 指一个，或把 ~/.lan-peer-mcp / ~/.lan-peer-mcp-dsh 准备好）。");
    return;
  }

  // patch 完成后才动态 import 两版 instance.mjs —— 顺序就是铁律。
  const oldModule = await import(pathToFileURL(path.join(oldRoot, "lib", "instance.mjs")));
  const newModule = await import(pathToFileURL(path.join(newRoot, "lib", "instance.mjs")));
  const oldVersion = JSON.parse(fs.readFileSync(path.join(oldRoot, "package.json"), "utf8")).version;
  const newVersion = JSON.parse(fs.readFileSync(path.join(newRoot, "package.json"), "utf8")).version;
  console.log(`旧代码 ${oldVersion}  <-  ${oldRoot}`);
  console.log(`新代码 ${newVersion}  <-  ${newRoot}`);
  console.log(`出站网络与子进程已屏蔽（fetch/http/https/net/tls/child_process/worker_threads 全部换成抛错）。`);

  let failed = false;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "m13-compat-"));
  try {
    for (const stateDir of stateDirs) {
      const original = listAll(stateDir);
      // 先复制一份 staging，再各落两份副本：保证旧/新两份副本的起点逐字节相同（源目录是
      // 现网活目录，两次直接各 copy 一遍可能在两拍之间被真实进程写坏对比的公平性）。
      const staging = path.join(tmpRoot, "staging-" + path.basename(stateDir));
      const oldCopy = path.join(tmpRoot, "old-" + path.basename(stateDir));
      const newCopy = path.join(tmpRoot, "new-" + path.basename(stateDir));
      fs.cpSync(stateDir, staging, { recursive: true });
      fs.cpSync(staging, oldCopy, { recursive: true });
      fs.cpSync(staging, newCopy, { recursive: true });
      assertCopyGuard(oldCopy, stateDir);
      assertCopyGuard(newCopy, stateDir);

      const started = Date.now();
      const oldOut = await runVersion(oldModule, oldCopy);
      const newOut = await runVersion(newModule, newCopy);
      const elapsed = Date.now() - started;
      if (elapsed > WAKE_TICK_BUDGET_MS) {
        failed = true;
        console.log(`！警告：这一组的两个实例跑了 ${elapsed} ms，超过了唤醒首拍预算（${WAKE_TICK_BUDGET_MS} ms）。`);
      }

      const oldStatus = oldOut.wg_status?.payload ?? {};
      const groupLabel = oldStatus.workGroup?.workGroupId ?? "(无组)";
      const roleLabel = oldStatus.workGroup?.role ?? "unassigned";
      const shortDir = stateDir.startsWith(os.homedir())
        ? "~/" + path.basename(stateDir)
        : stateDir;
      console.log(`== ${shortDir} (group ${groupLabel}, role ${roleLabel})`);

      let dirFailed = false;
      for (const name of ["wg_status", "wg_tasks", "wg_summary"]) {
        const { diffs, ignored } = compareTool(name, oldOut[name], newOut[name]);
        const label = "   " + name.padEnd(12) + ": ";
        if (diffs.length === 0) {
          const note = ignored.length > 0 ? ` (${ignored.length} 个允许漂移已忽略)` : "";
          console.log(`${label}identical${note}`);
        } else {
          dirFailed = true;
          const note = ignored.length > 0 ? ` (${ignored.length} 个允许漂移已忽略)` : "";
          console.log(`${label}DIFFERENT${note}`);
          for (const diff of diffs) console.log(`       ! ${diffLine(diff)}`);
        }
      }

      // 新代码的组清单（M13 新视图，只打印不比较）
      const newGroups = newOut.wg_status?.payload?.groups;
      if (Array.isArray(newGroups)) {
        const rows = newGroups.map((g) => `${g.group}(${g.role}${g.current ? ", current" : ""})`).join(" ");
        console.log("   " + "wg_groups".padEnd(12) + ": 新代码视图 " + rows);
      } else {
        console.log("   " + "wg_groups".padEnd(12) + ": 新代码视图（无 groups 键）");
      }

      // 文件布局：新增文件只许在白名单里；不得长出原始目录里没有的 groups/ 条目；原有文件一个不少。
      const after = listAll(newCopy);
      const added = [...after].filter((rel) => !original.has(rel));
      const addedFiles = added.filter((rel) => {
        try {
          return fs.statSync(path.join(newCopy, rel)).isFile();
        } catch {
          return false;
        }
      });
      const unexpected = addedFiles.filter((rel) => !ALLOWED_NEW_FILES.has(rel));
      if (addedFiles.length > 0) console.log(`   new files   : ${addedFiles.join(", ")}`);
      else console.log(`   new files   : (none)`);

      // M13 的空槽在解散/退出之后留在盘上等复用：原始目录本来就有的 groups/ 条目是合法的，
      // 只有新代码「新长出来的」groups/ 条目才说明它把手伸进了单组实例不该动的布局。
      const addedGroupsEntries = added.filter((rel) => rel === "groups" || rel.startsWith("groups/"));
      const missing = [...original].filter((rel) => !after.has(rel));
      const layoutProblems = [];
      if (unexpected.length > 0) layoutProblems.push(`新增了白名单之外的文件：${unexpected.join(", ")}`);
      if (addedGroupsEntries.length > 0) layoutProblems.push(`长出了原始目录没有的 groups/ 条目：${addedGroupsEntries.join(", ")}`);
      if (missing.length > 0) layoutProblems.push(`原有文件缺失：${missing.join(", ")}`);
      if (layoutProblems.length === 0) {
        console.log(`   layout      : ok (no new groups/ entries)`);
      } else {
        dirFailed = true;
        console.log(`   layout      : FAILED`);
        for (const problem of layoutProblems) console.log(`       ! ${problem}`);
      }

      if (dirFailed) failed = true;
      console.log("");
    }
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* 临时副本尽力删；删不掉的留在 tmp 里无害 */
    }
  }

  if (failed) {
    console.log("COMPAT FAILED");
    process.exitCode = 1;
  } else {
    console.log("COMPAT OK");
  }
}

try {
  await main();
} catch (err) {
  console.log("COMPAT FAILED: " + (err?.message ?? String(err)));
  process.exitCode = 1;
}
