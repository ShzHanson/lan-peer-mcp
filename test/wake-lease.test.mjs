// M13 A3（PLAN §6.7 设计 8/9）：唤醒租约 + 唤醒契约带组。
//
// 背景（PLAN §6.7 调查③）：ZCode 每个聊天会话各起一个服务进程，全部共用同一个状态目录；
// wakeTick 原来只判断「唤醒已启用 + 本地角色是 member」就挑任务去唤醒 —— 一旦实例在某个组里
// 当 member，多个会话进程会各自唤醒同一条任务，重复烧 token。租约（<stateDir>/wake-lease.json）
// 保证同一槽位同一时刻只有一个进程当唤醒者；空闲拍零 IO；租约 IO 失败绝不挡住唤醒。
//
// 手法同 test/wake.test.mjs：假子进程或真 node 桩子进程，不联网、不花钱。唯一一次真实多进程
// 用例在 ⑦（leader 在本进程，两个成员进程共用同一状态目录，后起者端口被占 transport.listening=false）。

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity, writeJson0600 } from "../lib/identity.mjs";
import { createGroupRegistry } from "../lib/group-registry.mjs";
import { TASKS_FILE_NAME } from "../lib/task-store.mjs";
import { WG_FILE_NAME } from "../lib/workgroup.mjs";
import { createWgRuntime, WAKE_LEASE_FILE_NAME } from "../lib/wg-runtime.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];
const HINT_LINE =
  "【多组提示】本实例同时属于多个工作组。调用 wg_tasks 领取任务、调用 wg_report 复命时，必须带上 group 参数，值为本任务所在组的 workGroupId：";

function tempDir(label) {
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-m13-lease-${label}-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* leftover tmp is harmless */
  }
}

function leasePathOf(stateDir) {
  return path.join(stateDir, WAKE_LEASE_FILE_NAME);
}

function readLease(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(leasePathOf(stateDir), "utf8"));
  } catch {
    return null;
  }
}

function writeLeaseRaw(stateDir, value) {
  fs.writeFileSync(leasePathOf(stateDir), JSON.stringify(value), "utf8");
}

const WAKE_SPEC = {
  node: process.execPath,
  cli: "/fake/zcode.cjs",
  cwd: "/fake/workspace",
  timeoutMs: 5000,
  env: {},
};

/** 一个假子进程：stdout/stderr 都是 EventEmitter，close 由用例决定何时发。 */
function fakeChild({ stdout = "", exitCode = 0, auto = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  if (auto) {
    setImmediate(() => {
      if (child.killed) return;
      if (stdout !== "") child.stdout.emit("data", stdout);
      child.emit("close", exitCode);
    });
  }
  return child;
}

/**
 * 起子进程记账桩：每次唤醒记一笔（args[2] 就是 cli 通道的指令），子进程答一段复命正文。
 * hangFirst=true 时只有第一次的子进程挂着不结束（模拟一个还在跑的会话，其余照常答完）。
 */
function spawnRecorder({ hangFirst = false } = {}) {
  const calls = [];
  const spawnStub = (command, args, options) => {
    const child = fakeChild({
      stdout: JSON.stringify({ sessionId: "sess_lease", response: `答#${calls.length + 1}` }, null, 2) + "\n",
      auto: !(hangFirst && calls.length === 0),
    });
    calls.push({ command, args, options, child });
    return child;
  };
  return { calls, spawnStub };
}

/**
 * 造一个「成员镜像」状态目录：成员 wg.json + 若干条欠复命任务。没有真实 leader 也能 tick
 * —— 复命那一步会因为找不到 leader 记录而失败，但那一步在唤醒之后，不影响租约与指令断言。
 */
function seedMemberDir(dir, { groupId = "group-lease-a", taskIds = ["task-lease-1"], instruction = "干活" } = {}) {
  const identity = loadIdentity({ stateDir: dir });
  writeJson0600(path.join(dir, WG_FILE_NAME), {
    version: 1,
    workGroupId: groupId,
    projectName: "租约甲",
    role: "member",
    leader: { peerId: "leader-remote" },
    members: {},
  });
  const tasks = {};
  const stamp = "2026-12-12T00:00:00.000Z";
  for (let index = 0; index < taskIds.length; index += 1) {
    const taskId = taskIds[index];
    tasks[taskId] = {
      taskId,
      workGroupId: groupId,
      assigneePeerId: identity.instanceId,
      title: "租约任务",
      instruction,
      status: "assigned",
      attemptSeq: 1,
      createdAt: stamp,
      updatedAt: stamp,
      report: null,
      reportedAtSeq: null,
      corrections: [],
      reportSyncedAt: null,
      interruptReason: null,
      archived: false,
      model: null,
    };
  }
  writeJson0600(path.join(dir, TASKS_FILE_NAME), { version: 1, tasks });
  return identity;
}

/** 裸运行时（无传输、无定时器）：对着一个状态目录直建，租约/时钟/多组全部可注入。 */
function runtimeAt(stateDir, options = {}) {
  const {
    wake = WAKE_SPEC,
    wakeSpawn = null,
    leasePid,
    leaseAlive,
    leaseRenewMs,
    leaseStaleMs,
    multiGroup,
    now,
    log = () => {},
  } = options;
  return createWgRuntime({
    identity: loadIdentity({ stateDir }),
    stateDir,
    log,
    wake,
    wakeIntervalMs: 0,
    ...(wakeSpawn ? { wakeSpawn } : {}),
    ...(leasePid !== undefined ? { leasePid } : {}),
    ...(leaseAlive ? { leaseAlive } : {}),
    ...(leaseRenewMs !== undefined ? { leaseRenewMs } : {}),
    ...(leaseStaleMs !== undefined ? { leaseStaleMs } : {}),
    ...(multiGroup !== undefined ? { multiGroup } : {}),
    ...(now ? { now } : {}),
  });
}

/** 完整节点（带传输）：wg_create/join/approve/spawn 走真工具面。close 不删目录，用例自己收。 */
async function startNode({ label, stateDir: stateDirOverride = null, wake = null, wakeSpawn = null, lease = {}, multiGroup, port = 0 } = {}) {
  const stateDir = stateDirOverride ?? tempDir(label);
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({
    identity,
    stateDir,
    log: () => {},
    wakeIntervalMs: 0,
    ...(wake ? { wake } : {}),
    ...(wakeSpawn ? { wakeSpawn } : {}),
    ...lease,
    ...(multiGroup !== undefined ? { multiGroup } : {}),
  });
  const peerServer = createPeerServer({
    identity,
    peerStore: wg.peerStore,
    pairCodeStore: wg.pairCodeStore,
    workGroupStore: wg.workGroup,
    taskStore: wg.taskStore,
    port,
    host: "127.0.0.1",
    log: () => {},
  });
  const addr = await peerServer.listen();
  wg.setTransport({ listening: true, port: addr.port });
  return {
    stateDir,
    identity,
    wg,
    peerServer,
    url: `http://127.0.0.1:${addr.port}`,
    ctx: { ...wg.context(), chatStore: createChatStore({ stateDir }) },
    close: async () => {
      wg.waking.stop();
      wg.agent.stop();
      await peerServer.close();
    },
  };
}

async function tool(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return text === undefined ? null : JSON.parse(text);
}

async function groupOf(a, b) {
  const created = await tool(a, "wg_create", { projectName: "M13 唤醒租约" });
  await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
  await tool(a, "wg_approve", { peerId: b.identity.instanceId });
  return created.workGroup.workGroupId;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 有界轮询（同 test/appserver.test.mjs 的口径）：到点拿不到 false，让断言按事实失败。 */
async function waitFor(predicate, { timeoutMs = 15000, stepMs = 60 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let hit = false;
    try {
      hit = (await predicate()) === true;
    } catch {
      hit = false;
    }
    if (hit) return true;
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
}

/** 可能尚未创建/正在追加的日志文件：读不到按空处理。 */
function logLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
  } catch {
    return [];
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on("error", reject);
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.stdin.end();
  await new Promise((resolve) => {
    const guard = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(guard);
      resolve();
    });
  });
}

test("① 同槽位目录的两个运行时（模拟两个会话进程）：先 tick 的拿租约并唤醒，另一个返回 null 且唤醒器没被调", async () => {
  const dir = tempDir("race");
  seedMemberDir(dir);
  const rec1 = spawnRecorder({ hangFirst: true });
  const rec2 = spawnRecorder();
  // 两个「进程」都活着：让路只能是因为租约，不是因为持有者死了。
  const bothAlive = (pid) => pid === 41001 || pid === 41002;
  const b1 = runtimeAt(dir, { wakeSpawn: rec1.spawnStub, leasePid: 41001, leaseAlive: bothAlive });
  const b2 = runtimeAt(dir, { wakeSpawn: rec2.spawnStub, leasePid: 41002, leaseAlive: bothAlive });
  try {
    const first = b1.waking.tick();
    assert.equal(rec1.calls.length, 1, "拿到租约的运行时照常唤醒");
    assert.equal(readLease(dir)?.pid, 41001, "租约记的是先到者的 pid");

    const second = await b2.waking.tick();
    assert.equal(second, null, "被别人的活租约挡住：与「没有活干」同形");
    assert.equal(rec2.calls.length, 0, "让路的运行时不起子进程");
    assert.equal(readLease(dir)?.pid, 41001, "让路的运行时没有覆盖租约");

    // 收尾：先到者的子进程答完 → 复命（此处无 leader 记录，复命失败但 tick 正常结算）。
    rec1.calls[0].child.stdout.emit("data", JSON.stringify({ sessionId: "s", response: "答#1" }));
    rec1.calls[0].child.emit("close", 0);
    const outcome = await first;
    assert.equal(outcome.ok, true);
  } finally {
    // stop 的语义顺带钉在这里：别人持有的租约不删，自己的删。
    b2.waking.stop();
    assert.notEqual(readLease(dir), null, "别人的租约不被自己的 stop 删");
    b1.waking.stop();
    assert.equal(readLease(dir), null, "自己的租约随 stop 删除");
    removeDir(dir);
  }
});

test("② 持有者死了或时间戳过期 → 接管并唤醒；活着且未过期 → 让路，过期后同一条活再 tick 就接管", async () => {
  // a) 持有者进程死了：探活 false → 接管。
  {
    const dir = tempDir("takeover-dead");
    seedMemberDir(dir);
    const clock = 1_000_000;
    writeLeaseRaw(dir, { pid: 99999, at: clock });
    const rec = spawnRecorder();
    const rt = runtimeAt(dir, { wakeSpawn: rec.spawnStub, leasePid: 5001, leaseAlive: () => false, now: () => clock });
    try {
      const outcome = await rt.waking.tick();
      assert.equal(rec.calls.length, 1, "死租约被接管，照常唤醒");
      assert.equal(readLease(dir)?.pid, 5001, "租约换成接管者的 pid");
      assert.equal(outcome.ok, true);
    } finally {
      rt.waking.stop();
      removeDir(dir);
    }
  }
  // b) 持有者活着但时间戳过了 stale 线 → 接管。
  {
    const dir = tempDir("takeover-stale");
    seedMemberDir(dir);
    const clock = 1_000_000;
    writeLeaseRaw(dir, { pid: 88888, at: clock - 31000 });
    const rec = spawnRecorder();
    const rt = runtimeAt(dir, { wakeSpawn: rec.spawnStub, leasePid: 5002, leaseAlive: () => true, now: () => clock });
    try {
      const outcome = await rt.waking.tick();
      assert.equal(rec.calls.length, 1, "过期租约被接管");
      assert.equal(readLease(dir)?.pid, 5002);
      assert.equal(outcome.ok, true);
    } finally {
      rt.waking.stop();
      removeDir(dir);
    }
  }
  // c) 活着且未过期：让路且租约原样保留；时钟推进越过 stale 线后，同一条活再 tick 即接管。
  {
    const dir = tempDir("fresh-then-stale");
    seedMemberDir(dir);
    let clock = 1_000_000;
    writeLeaseRaw(dir, { pid: 88888, at: clock - 100 });
    const rec = spawnRecorder();
    const rt = runtimeAt(dir, { wakeSpawn: rec.spawnStub, leasePid: 5003, leaseAlive: () => true, now: () => clock });
    try {
      const blocked = await rt.waking.tick();
      assert.equal(blocked, null, "活租约挡住这一拍");
      assert.equal(rec.calls.length, 0);
      assert.deepEqual(readLease(dir), { pid: 88888, at: 999_900 }, "别人的租约一个字节都没动");

      clock += 31000;
      const took = await rt.waking.tick();
      assert.notEqual(took, null, "时间戳过期后接管");
      assert.equal(rec.calls.length, 1);
      assert.equal(readLease(dir)?.pid, 5003);
      assert.equal(took.ok, true);
    } finally {
      rt.waking.stop();
      removeDir(dir);
    }
  }
});

test("③ 自己的租约：未到期不重写、到期续期刷新 at、stopWake 删自己的租约文件", async () => {
  const dir = tempDir("renew");
  seedMemberDir(dir, { taskIds: ["task-renew-1", "task-renew-2", "task-renew-3"] });
  let clock = 2_000_000;
  const rec = spawnRecorder();
  const rt = runtimeAt(dir, {
    wakeSpawn: rec.spawnStub,
    leasePid: 6001,
    leaseAlive: () => true,
    now: () => clock,
    leaseRenewMs: 5000,
  });
  try {
    await rt.waking.tick();
    assert.deepEqual(readLease(dir), { pid: 6001, at: 2_000_000 }, "首拍写入自己的租约");

    clock += 1000;
    await rt.waking.tick();
    assert.equal(rec.calls.length, 2);
    assert.equal(readLease(dir).at, 2_000_000, "未到 renewMs 不重写");

    clock += 6000;
    await rt.waking.tick();
    assert.equal(rec.calls.length, 3);
    assert.equal(readLease(dir).at, 2_007_000, "到 renewMs 续期刷新 at");
  } finally {
    rt.waking.stop();
    assert.equal(readLease(dir), null, "自己的租约随 stop 删除");
    removeDir(dir);
  }
});

test("④ 租约读不了/写不进：tick 照常唤醒不抛错，日志一行且不带路径", async () => {
  const logs = [];
  const log = (line) => logs.push(String(line));
  // a) wake-lease.json 的位置是个目录 → 读 EISDIR → 放行。
  {
    const dir = tempDir("lease-is-dir");
    seedMemberDir(dir);
    fs.mkdirSync(leasePathOf(dir));
    const rec = spawnRecorder();
    const rt = runtimeAt(dir, { wakeSpawn: rec.spawnStub, leasePid: 7001, leaseAlive: () => true, log });
    try {
      const outcome = await rt.waking.tick();
      assert.equal(outcome.ok, true, "读失败放行，绝不挡住唤醒");
      assert.equal(rec.calls.length, 1);
    } finally {
      rt.waking.stop();
      removeDir(dir);
    }
  }
  // b) 租约可读（别人的死租约 → 走接管写）但写不进：文件只读，Windows rename 落 EPERM → 放行。
  {
    const dir = tempDir("lease-readonly");
    seedMemberDir(dir);
    writeLeaseRaw(dir, { pid: 99999, at: 1 });
    fs.chmodSync(leasePathOf(dir), 0o444);
    const rec = spawnRecorder();
    const rt = runtimeAt(dir, { wakeSpawn: rec.spawnStub, leasePid: 7002, leaseAlive: () => false, log });
    let outcome = null;
    try {
      outcome = await rt.waking.tick();
    } finally {
      fs.chmodSync(leasePathOf(dir), 0o644);
    }
    assert.equal(outcome.ok, true, "写失败也放行");
    assert.equal(rec.calls.length, 1);
    assert.equal(readLease(dir)?.pid, 99999, "写失败的接管不改掉别人的租约");
    rt.waking.stop();
    removeDir(dir);
  }
  const leaseLogs = logs.filter((line) => line.includes("wake lease"));
  assert.ok(leaseLogs.length >= 2, "读写失败各要记一行日志");
  for (const line of leaseLogs) {
    assert.equal(NO_PATH.some((re) => re.test(line)), false, `日志不得带路径：${line}`);
  }
});

test("⑤ 空闲拍零 IO：没有欠复命任务时不产生租约文件", async () => {
  const dir = tempDir("idle");
  seedMemberDir(dir, { taskIds: [] });
  const rec = spawnRecorder();
  const rt = runtimeAt(dir, { wakeSpawn: rec.spawnStub, leasePid: 8001, leaseAlive: () => true });
  try {
    const outcome = await rt.waking.tick();
    assert.equal(outcome, null);
    assert.equal(rec.calls.length, 0);
    assert.equal(fs.existsSync(leasePathOf(dir)), false, "空闲拍不写租约");
  } finally {
    rt.waking.stop();
    removeDir(dir);
  }
});

test("⑥ 唤醒契约带组：multiGroup true 时指令末尾带【多组提示】行且组 id 正确；false/缺省逐字不变", async () => {
  const instruction = "你好";
  const withHint = (id) => `${instruction}\n\n${HINT_LINE}${id}。`;

  // a) multiGroup () => true：追加一行（前空一行），组 id 是任务所在组的 workGroupId。
  {
    const a = await startNode({ label: "hint-a" });
    const rec = spawnRecorder();
    const b = await startNode({ label: "hint-b", wake: WAKE_SPEC, wakeSpawn: rec.spawnStub, multiGroup: () => true });
    try {
      const g1 = await groupOf(a, b);
      await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "带组提示", instruction });
      const outcome = await b.wg.waking.tick();
      assert.equal(outcome.ok, true);
      assert.equal(rec.calls[0].args[2], withHint(g1), "指令末尾带组提示且组 id 正确");
    } finally {
      await a.close();
      await b.close();
      removeDir(a.stateDir);
      removeDir(b.stateDir);
    }
  }
  // b) multiGroup () => false：与改动前逐字一致。
  {
    const a = await startNode({ label: "hint-off-a" });
    const rec = spawnRecorder();
    const b = await startNode({ label: "hint-off-b", wake: WAKE_SPEC, wakeSpawn: rec.spawnStub, multiGroup: () => false });
    try {
      await groupOf(a, b);
      await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "单组字面", instruction });
      const outcome = await b.wg.waking.tick();
      assert.equal(outcome.ok, true);
      assert.equal(rec.calls[0].args[2], instruction, "false 时指令逐字不变");
    } finally {
      await a.close();
      await b.close();
      removeDir(a.stateDir);
      removeDir(b.stateDir);
    }
  }
  // c) 缺省（不传）：同样逐字不变（M8 现状）。
  {
    const a = await startNode({ label: "hint-null-a" });
    const rec = spawnRecorder();
    const b = await startNode({ label: "hint-null-b", wake: WAKE_SPEC, wakeSpawn: rec.spawnStub });
    try {
      await groupOf(a, b);
      await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "缺省字面", instruction });
      const outcome = await b.wg.waking.tick();
      assert.equal(outcome.ok, true);
      assert.equal(rec.calls[0].args[2], instruction, "缺省时指令逐字不变");
    } finally {
      await a.close();
      await b.close();
      removeDir(a.stateDir);
      removeDir(b.stateDir);
    }
  }
});

test("⑦ 真实多进程：leader + 两个共用成员目录的成员进程（后起者端口被占不监听），桩日志只有一次唤醒记录", async () => {
  const dir = tempDir("mp");
  const logsDir = path.join(dir, "logs");
  const memberDir = path.join(dir, "member");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(memberDir, { recursive: true });
  const stubPath = path.join(logsDir, "wake-stub.mjs");
  const wakeLog = path.join(logsDir, "wake.log");
  const driverLog = path.join(logsDir, "driver.log");

  // 桩 CLI：被唤醒就往日志记一行（带唤醒者进程的 ppid），并答出复命正文。
  fs.writeFileSync(
    stubPath,
    [
      'import fs from "node:fs";',
      "const target = process.env.WAKE_LOG;",
      'if (target) fs.appendFileSync(target, "wake ppid=" + process.ppid + "\\n");',
      'process.stdout.write(JSON.stringify({ sessionId: "sess_lease_mp", response: "真实多进程只唤醒一次" }) + "\\n");',
      "",
    ].join("\n"),
    "utf8",
  );

  // 成员驱动脚本：像真实 ZCode 会话进程那样建运行时；抢到端口者起心跳，抢不到者只留唤醒定时器。
  // 这正是 PLAN §6.7 调查①的形状：两个进程、同一身份目录，谁都能 tick，租约决定谁唤醒。
  const driverPath = path.join(logsDir, "member-driver.mjs");
  const driverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  fs.writeFileSync(
    driverPath,
    [
      'import fs from "node:fs";',
      'import { pathToFileURL } from "node:url";',
      'const lib = (name) => pathToFileURL(process.env.DRIVER_ROOT + "/" + name).href;',
      'const { loadIdentity } = await import(lib("lib/identity.mjs"));',
      'const { createWgRuntime } = await import(lib("lib/wg-runtime.mjs"));',
      'const { createPeerServer } = await import(lib("mcp/peer-server.mjs"));',
      "const stateDir = process.env.MEMBER_STATE_DIR;",
      "const port = Number(process.env.MEMBER_PORT);",
      "const say = (line) => fs.appendFileSync(process.env.DRIVER_LOG, `member-${process.pid} ${line}\\n`);",
      "const identity = loadIdentity({ stateDir });",
      "const wg = createWgRuntime({",
      "  identity,",
      "  stateDir,",
      "  log: (line) => say(`log ${line}`),",
      "  wake: { node: process.execPath, cli: process.env.WAKE_STUB, cwd: stateDir, timeoutMs: 20000, env: { ...process.env } },",
      "  wakeIntervalMs: 200,",
      "});",
      "const server = createPeerServer({",
      "  identity,",
      "  peerStore: wg.peerStore,",
      "  pairCodeStore: wg.pairCodeStore,",
      "  workGroupStore: wg.workGroup,",
      "  taskStore: wg.taskStore,",
      "  port,",
      '  host: "127.0.0.1",',
      "  log: () => {},",
      "});",
      "server.listen().then((addr) => {",
      "  wg.setTransport({ listening: true, port: addr.port });",
      "  wg.agent.start();",
      "  say(`listening ${addr.port}`);",
      "}).catch((err) => {",
      "  wg.setTransport({ listening: false, port, reason: err?.code ?? String(err) });",
      "  say(`not-listening ${err?.code ?? err}`);",
      "});",
      "process.stdin.resume();",
      'process.stdin.on("end", () => {',
      "  wg.waking.stop();",
      "  wg.agent.stop();",
      "  server.close().then(() => process.exit(0)).catch(() => process.exit(0));",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );

  const a = await startNode({ label: "mp-leader" });
  let m1 = null;
  let m2 = null;
  try {
    // 成员先在本进程的一个节点里完成入组与派工（种子就落在共享成员目录上：身份、peers 表、
    // 成员 wg.json 与任务镜像都留在盘上），随后该节点退场，目录原样交给两个真子进程。
    const seed = await startNode({ stateDir: memberDir });
    await groupOf(a, seed);
    const spawned = await tool(a, "wg_spawn", {
      peerId: seed.identity.instanceId,
      title: "真多进程",
      instruction: "只许唤醒一次",
    });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.delivered, true, "推送落在共享任务镜像里");
    await seed.close();

    // 两个真子进程共用同一个成员状态目录；先起者占住固定端口，后起者 listen 失败。
    const memberPort = await freePort();
    const childEnv = () => ({
      ...process.env,
      DRIVER_ROOT: driverRoot,
      MEMBER_STATE_DIR: memberDir,
      MEMBER_PORT: String(memberPort),
      WAKE_STUB: stubPath,
      WAKE_LOG: wakeLog,
      DRIVER_LOG: driverLog,
    });
    m1 = spawn(process.execPath, [driverPath], { stdio: ["pipe", "ignore", "ignore"], env: childEnv() });
    assert.equal(
      await waitFor(() => logLines(driverLog).some((line) => /^member-\d+ (listening|not-listening) /.test(line))),
      true,
      "第一个成员进程起来了",
    );
    m2 = spawn(process.execPath, [driverPath], { stdio: ["pipe", "ignore", "ignore"], env: childEnv() });
    const shape = await waitFor(() => {
      const lines = logLines(driverLog).filter((line) => /^member-\d+ (listening|not-listening) /.test(line));
      return lines.length >= 2;
    });
    assert.equal(shape, true, "第二个成员进程也起来了");
    const transportLines = logLines(driverLog).filter((line) => /^member-\d+ (listening|not-listening) /.test(line));
    assert.equal(transportLines.filter((line) => / listening \d+$/.test(line)).length, 1, "恰好一个进程拥有端口");
    assert.equal(transportLines.some((line) => / not-listening /.test(line)), true, "另一个进程端口被占");

    // 同一条欠复命任务、两个都在 tick 的真进程：租约保证桩日志只有一次唤醒记录。
    assert.equal(
      await waitFor(() => logLines(wakeLog).length >= 1),
      true,
      "租约赢家唤醒了桩子进程",
    );
    assert.equal(
      await waitFor(async () => {
        const view = await tool(a, "wg_status");
        return (view.tasks.byStatus.reported ?? 0) === 1;
      }),
      true,
      "复命经真实协议落到 leader 账本",
    );
    await sleep(700); // 留出几个输家的 tick 窗口，确认没有第二次唤醒冒出来。
    const wakes = logLines(wakeLog);
    assert.equal(wakes.length, 1, `桩日志必须只有一次唤醒记录，实际：${JSON.stringify(wakes)}`);
    const wakerPid = Number(wakes[0].split("ppid=")[1]);
    assert.equal(readLease(memberDir)?.pid, wakerPid, "租约 pid 与实际唤醒者的进程一致");
  } finally {
    await stopChild(m1);
    await stopChild(m2);
    await a.close();
    removeDir(dir);
  }
});

test("⑧ 槽位 wake.json 继承：槽位没有就用根目录那份，槽位有自己的就用自己那份；两边都没有则不启用", async () => {
  const dir = tempDir("wakefile-inherit");
  const identity = loadIdentity({ stateDir: dir });
  fs.writeFileSync(
    path.join(dir, "wake.json"),
    JSON.stringify({ channel: "cli", cli: "/root/zcode.cjs", cwd: "/root" }),
    "utf8",
  );
  writeJson0600(path.join(dir, WG_FILE_NAME), {
    version: 1,
    workGroupId: "g-primary",
    projectName: "根",
    role: "leader",
    leader: {},
    members: {},
  });
  fs.mkdirSync(path.join(dir, "groups", "g-1"), { recursive: true });
  writeJson0600(path.join(dir, "groups", "g-1", WG_FILE_NAME), {
    version: 1,
    workGroupId: "g-one",
    projectName: "槽一",
    role: "member",
    leader: {},
    members: {},
  });
  fs.mkdirSync(path.join(dir, "groups", "g-2"), { recursive: true });
  writeJson0600(path.join(dir, "groups", "g-2", WG_FILE_NAME), {
    version: 1,
    workGroupId: "g-two",
    projectName: "槽二",
    role: "member",
    leader: {},
    members: {},
  });
  fs.writeFileSync(
    path.join(dir, "groups", "g-2", "wake.json"),
    JSON.stringify({ channel: "appserver", cli: "/slot/zcode.cjs", cwd: "/slot" }),
    "utf8",
  );
  const registry = createGroupRegistry({ identity, stateDir: dir, log: () => {} });
  try {
    assert.equal(registry.all().length, 3);
    assert.equal(registry.primary().waking.stats().channel, "cli", "primary 用根目录 wake.json（现状口径）");
    assert.equal(registry.resolve("g-1").waking.stats().enabled, true, "继承自根目录的配置能启用唤醒");
    assert.equal(registry.resolve("g-1").waking.stats().channel, "cli", "g-1 没有自己的 wake.json → 继承根目录那份");
    assert.equal(registry.resolve("g-2").waking.stats().channel, "appserver", "g-2 有自己的 wake.json → 用槽位的");
  } finally {
    registry.close();
    removeDir(dir);
  }

  // 反向钉子：根目录与槽位目录都没有 wake.json → 槽位唤醒器不启用（继承不会无中生有）。
  const dir2 = tempDir("wakefile-none");
  const identity2 = loadIdentity({ stateDir: dir2 });
  writeJson0600(path.join(dir2, WG_FILE_NAME), {
    version: 1,
    workGroupId: "g-primary",
    projectName: "根二",
    role: "leader",
    leader: {},
    members: {},
  });
  fs.mkdirSync(path.join(dir2, "groups", "g-1"), { recursive: true });
  writeJson0600(path.join(dir2, "groups", "g-1", WG_FILE_NAME), {
    version: 1,
    workGroupId: "g-one",
    projectName: "槽一二",
    role: "member",
    leader: {},
    members: {},
  });
  const registry2 = createGroupRegistry({ identity: identity2, stateDir: dir2, log: () => {} });
  try {
    assert.equal(registry2.resolve("g-1").waking.stats().enabled, false, "两边都没有 → 不启用");
  } finally {
    registry2.close();
    removeDir(dir2);
  }
});

test("⑨ 登记表接线：multiGroup = 在组运行时数 > 1 —— 两组时指令带组提示（id 取任务所在组），单组时逐字不变", async () => {
  const instruction = "干活";
  const withHint = (id) => `${instruction}\n\n${HINT_LINE}${id}。`;
  const mkMemberDir = (dir, groupId) => seedMemberDir(dir, { groupId, instruction });

  // 两组：primary（成员，有欠复命任务）+ g-1（在组）→ all() = 2 → 提示行带 primary 组 id。
  {
    const dir = tempDir("reg-two");
    const identity = mkMemberDir(dir, "group-reg-a");
    fs.mkdirSync(path.join(dir, "groups", "g-1"), { recursive: true });
    writeJson0600(path.join(dir, "groups", "g-1", WG_FILE_NAME), {
      version: 1,
      workGroupId: "group-reg-b",
      projectName: "乙",
      role: "member",
      leader: {},
      members: {},
    });
    const rec = spawnRecorder();
    const registry = createGroupRegistry({
      identity,
      stateDir: dir,
      wake: WAKE_SPEC,
      wakeSpawn: rec.spawnStub,
      log: () => {},
    });
    try {
      assert.equal(registry.all().length, 2);
      const outcome = await registry.primary().waking.tick();
      assert.equal(outcome.ok, true);
      assert.equal(rec.calls[0].args[2], withHint("group-reg-a"), "两组时指令带组提示，id 是任务所在组");
    } finally {
      registry.close();
      removeDir(dir);
    }
  }
  // 单组：只有 primary → 指令逐字不变（登记表对单组实例的口子保持关闭）。
  {
    const dir = tempDir("reg-one");
    const identity = mkMemberDir(dir, "group-reg-a");
    const rec = spawnRecorder();
    const registry = createGroupRegistry({
      identity,
      stateDir: dir,
      wake: WAKE_SPEC,
      wakeSpawn: rec.spawnStub,
      log: () => {},
    });
    try {
      assert.equal(registry.all().length, 1);
      const outcome = await registry.primary().waking.tick();
      assert.equal(outcome.ok, true);
      assert.equal(rec.calls[0].args[2], instruction, "单组时指令逐字不变");
    } finally {
      registry.close();
      removeDir(dir);
    }
  }
});

test("⑩ 续期认主：首读之后、续期之前被接管 → 这一拍让路（返回 null、不唤醒、租约仍是接管者的）", async () => {
  const dir = tempDir("renew-stolen");
  seedMemberDir(dir);
  const clock = 4_000_000;
  const pidA = 41011;
  const pidB = 41012;
  const bothAlive = (pid) => pid === pidA || pid === pidB;
  // A 的租约已在盘上且时间戳恰好到 renew 线：首读认定「自己的，要续期」。
  writeLeaseRaw(dir, { pid: pidA, at: clock - 5000 });
  const logs = [];
  const rec = spawnRecorder();
  const rt = runtimeAt(dir, {
    wakeSpawn: rec.spawnStub,
    leasePid: pidA,
    leaseAlive: bothAlive,
    leaseRenewMs: 5000,
    log: (line) => logs.push(String(line)),
    // 注入的 now 是整个运行时的时钟（wake.json 热加载的节流检查、wg.json 读路径都共用它），
    // 所以不能用「第几次调用」定位续期拍 —— 用调用栈认准 holdWakeLease 里算 stamp 的那一次：
    // 它就在「首读之后、认主再读之前」，正是真实竞态里 B 接管落盘的窗口。B 写的是过期时间戳：
    // 这不是普通让路能解释的形状 —— 若 hook 失灵（栈判定漂移），A 会把这份过期租约接管过来
    // 并唤醒（rec.calls=1，断言即失败）；只有真正进了续期认主分支才会在这一拍让路。
    now: () => {
      if (new Error().stack.includes("holdWakeLease")) {
        writeLeaseRaw(dir, { pid: pidB, at: clock - 60000 });
      }
      return clock;
    },
  });
  try {
    const outcome = await rt.waking.tick();
    assert.equal(outcome, null, "认主失败：这一拍让路，与「没有活干」同形");
    assert.equal(rec.calls.length, 0, "让路的运行时不起子进程（否则两个进程各唤醒一次）");
    assert.deepEqual(readLease(dir), { pid: pidB, at: clock - 60000 }, "A 的续期没有盖掉 B 刚写的租约");
    assert.equal(
      logs.some((line) => line.includes("another process holds the wake lease")),
      true,
      "让路要记一行日志",
    );
  } finally {
    rt.waking.stop();
    assert.deepEqual(readLease(dir), { pid: pidB, at: clock - 60000 }, "别人的租约不被自己的 stop 删");
    removeDir(dir);
  }
});

test("⑪ 正常续期：自己的过期租约 → 认主通过后刷新 at、仍返回 true、照常唤醒", async () => {
  const dir = tempDir("renew-own");
  seedMemberDir(dir);
  const clock = 3_000_000;
  // 盘上已是自己的租约、时间戳恰好到 renew 线：走续期（首写路径 ③ 已钉，这里钉续期本身）。
  writeLeaseRaw(dir, { pid: 7101, at: clock - 5000 });
  const rec = spawnRecorder();
  const rt = runtimeAt(dir, {
    wakeSpawn: rec.spawnStub,
    leasePid: 7101,
    leaseAlive: () => true,
    leaseRenewMs: 5000,
    now: () => clock,
  });
  try {
    const outcome = await rt.waking.tick();
    assert.equal(outcome.ok, true, "认主通过：续期不放行才怪");
    assert.equal(rec.calls.length, 1, "照常唤醒");
    assert.deepEqual(readLease(dir), { pid: 7101, at: clock }, "at 刷新为本拍时钟");
  } finally {
    rt.waking.stop();
    assert.equal(readLease(dir), null, "自己的租约随 stop 删除");
    removeDir(dir);
  }
});

test("⑫ 租约文件损坏（非 JSON）→ 按无租约接管：重写成自己的 { pid, at } 并照常唤醒，不抛错", async () => {
  const dir = tempDir("corrupt-takeover");
  seedMemberDir(dir);
  fs.writeFileSync(leasePathOf(dir), "这是一段{{不是 JSON 的垃圾", "utf8");
  const rec = spawnRecorder();
  const rt = runtimeAt(dir, { wakeSpawn: rec.spawnStub, leasePid: 7201, leaseAlive: () => true });
  try {
    const outcome = await rt.waking.tick();
    assert.equal(outcome.ok, true, "损坏 ≠ 全体放行：接管者照常干活");
    assert.equal(rec.calls.length, 1);
    const lease = readLease(dir);
    assert.equal(lease?.pid, 7201, "损坏的租约被重写成接管者的");
    assert.equal(Number.isFinite(lease?.at), true);
  } finally {
    rt.waking.stop();
    removeDir(dir);
  }
});

test("⑬ 两个运行时面对同一损坏文件：先 tick 的接管并唤醒，后 tick 的让路（只唤醒一次）", async () => {
  const dir = tempDir("corrupt-race");
  seedMemberDir(dir);
  fs.writeFileSync(leasePathOf(dir), "{{{ 不是 JSON", "utf8");
  const pidA = 41021;
  const pidB = 41022;
  const bothAlive = (pid) => pid === pidA || pid === pidB;
  const recA = spawnRecorder({ hangFirst: true }); // A 的子进程挂着：任务在 B tick 时仍欠复命
  const recB = spawnRecorder();
  const a = runtimeAt(dir, { wakeSpawn: recA.spawnStub, leasePid: pidA, leaseAlive: bothAlive });
  const b = runtimeAt(dir, { wakeSpawn: recB.spawnStub, leasePid: pidB, leaseAlive: bothAlive });
  try {
    const first = a.waking.tick();
    assert.equal(recA.calls.length, 1, "先 tick 的面对损坏文件按无租约接管并唤醒");
    assert.equal(readLease(dir)?.pid, pidA, "租约换成先到者的 pid");

    const second = await b.waking.tick();
    assert.equal(second, null, "后 tick 的被 A 的新租约挡住");
    assert.equal(recB.calls.length, 0, "损坏只造成一次唤醒，不是两次放行");

    recA.calls[0].child.stdout.emit("data", JSON.stringify({ sessionId: "s", response: "答#1" }));
    recA.calls[0].child.emit("close", 0);
    const outcome = await first;
    assert.equal(outcome.ok, true);
  } finally {
    b.waking.stop();
    a.waking.stop();
    removeDir(dir);
  }
});
