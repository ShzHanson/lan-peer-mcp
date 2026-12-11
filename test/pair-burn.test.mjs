// M5.2 一次性配对码烧录持久化的验收用例。
// 判定点：pairCodeStore.redeem —— 先查内存（M5.1 口径不变），盘上 <stateDir>/burned-tokens.json
// 的烧录记录（sha256，只记哈希不记原码）握有否决权；首兑成功即在同一判定点落盘（0600、
// tmp+rename 原子写）。覆盖：① 首兑烧录落盘且同进程不可重兑；② leader 进程重启（同 stateDir
// 新 store）后同码再兑被拒、新码照常可兑；③ 过期条目被惰性清理；④ 文件 0600 / 无原码 / LF；
// ⑤ issue 避开盘上已烧的码（重铸不产出"重生即已烧"的码）；⑥ 端到端：真配对 → 进程重建 →
// 旧码 join 被拒、新码 join 成功 → 解散后烧录文件不受影响（防的是重放，不是组状态）。

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { BURNED_TOKENS_FILE_NAME, createPairCodeStore } from "../lib/pair-store.mjs";
import { tokenFingerprint } from "../lib/resource-token.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const isWindows = process.platform === "win32";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m52-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

function burnedFile(stateDir) {
  return path.join(stateDir, BURNED_TOKENS_FILE_NAME);
}

function readBurned(stateDir) {
  return JSON.parse(fs.readFileSync(burnedFile(stateDir), "utf8")).tokens;
}

function burnedHashes(stateDir) {
  return readBurned(stateDir).map((entry) => entry.tokenHash);
}

/** One MCP process = one peer server + one runtime (leader and member halves both wired). */
async function startNode({ label, stateDir = tempDir(label) } = {}) {
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({ identity, stateDir, log: () => {} });
  const peerServer = createPeerServer({
    identity,
    peerStore: wg.peerStore,
    pairCodeStore: wg.pairCodeStore,
    workGroupStore: wg.workGroup,
    taskStore: wg.taskStore,
    resourceStore: wg.resourceStore,
    resourceIndex: wg.resourceIndex,
    tokenUses: wg.tokenUses,
    stageStore: wg.stages,
    disbandStore: wg.disbandStore,
    port: 0,
    host: "127.0.0.1",
    log: () => {},
  });
  const addr = await peerServer.listen();
  wg.setTransport({ listening: true, port: addr.port });
  const node = {
    stateDir,
    identity,
    wg,
    peerServer,
    port: addr.port,
    url: "http://127.0.0.1:" + addr.port,
    ctx: { ...wg.context(), chatStore: createChatStore({ stateDir }) },
    close: async () => {
      wg.agent.stop();
      await peerServer.close();
    },
  };
  return node;
}

async function toolRaw(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return { result, text, payload: text === undefined ? null : JSON.parse(text), isError: result.isError === true };
}

async function tool(node, name, args = {}) {
  return (await toolRaw(node, name, args)).payload;
}

test("① 首兑烧录：redeem 成功即落盘（只记哈希），同进程同一枚码再兑被拒", async () => {
  const stateDir = tempDir("burn-1");
  try {
    const store = createPairCodeStore({ stateDir });
    const { code } = store.issue();
    assert.equal(store.redeem(code).ok, true, "首兑成功");

    const tokens = readBurned(stateDir);
    assert.equal(tokens.length, 1);
    assert.deepEqual(Object.keys(tokens[0]).sort(), ["burnedAt", "expiresAt", "tokenHash"]);
    assert.equal(tokens[0].tokenHash, tokenFingerprint(code), "记的是 sha256 哈希");
    assert.equal(fs.readFileSync(burnedFile(stateDir), "utf8").includes(code), false, "原码绝不落盘");

    assert.deepEqual(store.redeem(code), { ok: false, reason: "used" }, "同一枚码第二次兑被拒");
    assert.equal(readBurned(stateDir).length, 1, "重兑不再追加条目");
  } finally {
    removeDir(stateDir);
  }
});

test("② 重启进程（同 stateDir 新 store）：烧录记录还在，同码再兑被拒、新码照常可兑", async () => {
  const stateDir = tempDir("burn-2");
  try {
    // 第一段"进程"：发码、首兑
    const first = createPairCodeStore({ stateDir });
    const { code } = first.issue();
    assert.equal(first.redeem(code).ok, true);

    // 第二段"进程"：内存是空的，盘上的烧录记录是仅存的记忆
    const restarted = createPairCodeStore({ stateDir });
    assert.deepEqual(restarted.peek(), null, "新进程手里没有活码");
    assert.deepEqual(
      restarted.redeem(code),
      { ok: false, reason: "used" },
      "盘上记录命中即拒绝 —— 没有持久化时这里是 no-code",
    );

    // 重启后正常发新码：新码不受旧烧录记录牵连（issue 会避开已烧的码），照常首兑
    const minted = restarted.issue();
    assert.notEqual(minted.code, code);
    assert.equal(restarted.redeem(minted.code).ok, true, "新码照常可用");
    assert.deepEqual(burnedHashes(stateDir), [tokenFingerprint(code), tokenFingerprint(minted.code)]);
  } finally {
    removeDir(stateDir);
  }
});

test("③ 过期条目被惰性清理：读写顺手删，文件收敛成空数组，过期码不再算『已烧』", async () => {
  const stateDir = tempDir("burn-3");
  let t = 1_700_000_000_000;
  try {
    const store = createPairCodeStore({ stateDir, now: () => t });
    const { code } = store.issue({ ttl: 1_000 });
    assert.equal(store.redeem(code).ok, true);
    assert.equal(readBurned(stateDir).length, 1, "TTL 内条目在盘上");

    t += 5_000; // 拨过 expiresAt
    const restarted = createPairCodeStore({ stateDir, now: () => t });
    // 过期码在 TTL 外被拒，但拒绝理由是 no-code 而不是 used —— 条目已被顺手扫掉
    assert.deepEqual(restarted.redeem(code), { ok: false, reason: "no-code" });
    assert.deepEqual(readBurned(stateDir), [], "读时顺手清掉了过期条目，文件收敛成空数组");
  } finally {
    removeDir(stateDir);
  }
});

test("④ 烧录文件 0600、LF 行尾、不含原码、不留原子写残件", async () => {
  const stateDir = tempDir("burn-4");
  try {
    const store = createPairCodeStore({ stateDir });
    const { code } = store.issue();
    assert.equal(store.redeem(code).ok, true);

    const raw = fs.readFileSync(burnedFile(stateDir), "utf8");
    if (!isWindows) assert.equal(fs.statSync(burnedFile(stateDir)).mode & 0o777, 0o600);
    assert.equal(raw.includes("\r"), false, "LF 行尾");
    assert.equal(raw.includes(code), false, "原码不出现");
    assert.equal(
      fs.readdirSync(stateDir).filter((name) => name.includes(".tmp-")).length,
      0,
      "tmp+rename 原子写不留残件",
    );

    // 写路径同样保持 0600（第二枚码的烧录走整文件重写）
    const second = store.issue();
    assert.equal(store.redeem(second.code).ok, true);
    if (!isWindows) assert.equal(fs.statSync(burnedFile(stateDir)).mode & 0o777, 0o600);
    assert.equal(readBurned(stateDir).length, 2);
    assert.equal(fs.readFileSync(burnedFile(stateDir), "utf8").includes(second.code), false);
  } finally {
    removeDir(stateDir);
  }
});

test("⑤ issue 避开盘上已烧的码：重铸不会产出『重生即已烧』的码", async () => {
  const stateDir = tempDir("burn-5");
  let t = 1_700_000_000_000;
  try {
    // 预置一条未过期的烧录记录（码 424242 的哈希）
    const seeded = {
      version: 1,
      tokens: [
        {
          tokenHash: tokenFingerprint("424242"),
          burnedAt: new Date(t).toISOString(),
          expiresAt: new Date(t + 60_000).toISOString(),
        },
      ],
    };
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(burnedFile(stateDir), JSON.stringify(seeded, null, 2) + "\n", { mode: 0o600 });

    let calls = 0;
    const mint = () => ((calls += 1) === 1 ? "424242" : "131313");
    const store = createPairCodeStore({ stateDir, now: () => t, mint });
    const minted = store.issue();
    assert.equal(calls, 2, "第一枚撞上已烧的码，被重铸掉");
    assert.equal(minted.code, "131313", "发出来的是干净的那枚");
    assert.equal(store.redeem(minted.code).ok, true, "新码首兑成功");
    assert.deepEqual(store.redeem("424242"), { ok: false, reason: "used" }, "已烧的码命中盘上记录即拒绝");
  } finally {
    removeDir(stateDir);
  }
});

test("⑥ 端到端：真配对落盘 → leader 进程重建后旧码 join 被拒、新码 join 成功 → 解散不影响烧录文件", async () => {
  const stateDir = tempDir("burn-6-leader");
  const leader = await startNode({ label: "burn-6-leader", stateDir });
  const member = await startNode({ label: "burn-6-member" });
  let reborn = null;
  let outsider = null;
  try {
    const created = await tool(leader, "wg_create", { projectName: "M5.2 烧录持久化" });
    const code = created.pairCode.code;
    const joined = await tool(member, "wg_join", { code, endpoint: leader.url });
    assert.equal(joined.ok, true, "member paired with the leader");

    // 真实 /v1/pair 兑码路径的烧录已落盘（钩在 redeem 判定点）
    assert.deepEqual(burnedHashes(stateDir), [tokenFingerprint(code)]);

    // leader 进程重建（同一 stateDir，身份与组状态还在，配对码内存归零）
    await leader.close();
    reborn = await startNode({ label: "burn-6-reborn", stateDir });
    outsider = await startNode({ label: "burn-6-outsider" });

    const replay = await toolRaw(member, "wg_join", { code, endpoint: reborn.url });
    assert.equal(replay.isError, true);
    assert.equal(replay.payload.code, "invalid-code", "重启后旧码照旧兑不动");

    const fresh = await tool(reborn, "wg_invite_code");
    const rejoined = await tool(outsider, "wg_join", { code: fresh.pairCode.code, endpoint: reborn.url });
    assert.equal(rejoined.ok, true, "重启后的新码照常配对 —— 持久化没有误伤新配对");
    assert.equal(burnedHashes(stateDir).includes(tokenFingerprint(fresh.pairCode.code)), true);

    // 解散只清组状态：烧录文件是防重放的记忆，不随组走
    const disbanded = await tool(reborn, "wg_disband", { confirm: "M5.2 烧录持久化" });
    assert.equal(disbanded.ok, true);
    assert.equal(fs.existsSync(burnedFile(stateDir)), true, "解散后烧录文件还在");
    assert.deepEqual(burnedHashes(stateDir), [
      tokenFingerprint(code),
      tokenFingerprint(fresh.pairCode.code),
    ]);
  } finally {
    if (reborn) await reborn.close();
    await member.close();
    if (outsider) await outsider.close();
    removeDir(stateDir);
    removeDir(member.stateDir);
    if (outsider) removeDir(outsider.stateDir);
  }
});
