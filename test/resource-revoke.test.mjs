// 资源撤销（PLAN §3.1 运期第二期定稿，补已知未做 #3）的验收用例：owner 收回自己的资源 ——
// 本地字节立即删、台账行带 revoked 标记留到原过期时点、撤销告知走 resource-announce 的同一条
// 认证通路（离线排队、回来补发、leader 侧幂等）、leader 停发令牌、wg_request_resource 如实回
// resource-revoked、非 owner 撑不动任何东西、wg_catalog 透明可审计。沿用 resources.test.mjs
// 的真 wire 桩（一个 MCP 进程 = 一个 peer server + 一个 runtime）与离线重建手法。

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { RESOURCES_INDEX_FILE_NAME } from "../lib/resource-index.mjs";
import { RESOURCES_DIR_NAME, RESOURCES_FILE_NAME } from "../lib/resource-store.mjs";
import { signResourceToken } from "../lib/resource-token.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-revoke-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

function writeTempFile(label, buffer) {
  const file = path.join(os.tmpdir(), "lan-peer-mcp-revoke-" + label + "-" + randomUUID() + ".bin");
  fs.writeFileSync(file, buffer);
  return file;
}

/** One MCP process = one peer server + one runtime (provider + leader halves both wired). */
async function startNode({ label } = {}) {
  const stateDir = tempDir(label);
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
      await node.peerServer.close();
      removeDir(stateDir);
    },
  };
  return node;
}

async function toolRaw(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return { result, text, payload: text === undefined ? null : JSON.parse(text) };
}

async function tool(node, name, args = {}) {
  return (await toolRaw(node, name, args)).payload;
}

/** leader + N 成员。每个成员都要一枚新配对码（wg_create 每次都发一枚，组本身复用）。 */
async function group(leader, members, projectName = "资源撤销") {
  const created = await tool(leader, "wg_create", { projectName });
  let code = created.pairCode.code;
  for (const [index, member] of members.entries()) {
    if (index > 0) code = (await tool(leader, "wg_create", { projectName })).pairCode.code;
    const joined = await tool(member, "wg_join", { code, endpoint: leader.url });
    assert.equal(joined.ok, true, "member " + index + " joined the group");
    await tool(leader, "wg_approve", { peerId: member.identity.instanceId });
  }
  return created;
}

/** Register one real file and delete the source afterwards: the provider keeps its own copy. */
async function registerPayload(node, buffer, label = "payload") {
  const file = writeTempFile(label, buffer);
  try {
    return await tool(node, "wg_register_resource", { path: file });
  } finally {
    fs.unlinkSync(file);
  }
}

function localLedger(node) {
  try {
    return JSON.parse(fs.readFileSync(path.join(node.stateDir, RESOURCES_FILE_NAME), "utf8")).resources;
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
}

function indexLedger(node) {
  return JSON.parse(fs.readFileSync(path.join(node.stateDir, RESOURCES_INDEX_FILE_NAME), "utf8")).resources;
}

/** Bare GET /v1/res/<id> — what a holder of a pre-revocation token would still try. */
function getResource(node, resourceId, token) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (typeof token === "string") headers.authorization = "Bearer " + token;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: node.port,
        method: "GET",
        path: "/v1/res/" + encodeURIComponent(resourceId),
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          let parsed = null;
          try {
            parsed = JSON.parse(body.toString("utf8"));
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, body, error: parsed?.error ?? null });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("① owner 撤销自己的：本地字节立即没了，台账行带 revoked 标记，告知到达 leader 目录", async () => {
  const leader = await startNode({ label: "own-l" });
  let a = null;
  try {
    a = await startNode({ label: "own-a" });
    await group(leader, [a]);
    const registered = await registerPayload(a, Buffer.from("revoke me 撤销我"), "own");
    const blob = path.join(a.stateDir, RESOURCES_DIR_NAME, registered.resourceId);
    assert.equal(fs.existsSync(blob), true, "前置：登记后字节在提供方本地");

    const revoked = await toolRaw(a, "wg_revoke_resource", { resourceId: registered.resourceId });
    assert.equal(revoked.result.error, undefined);
    assert.equal(revoked.payload.ok, true);
    assert.equal(revoked.payload.revoked, true);
    assert.equal(typeof revoked.payload.revokedAt, "string");
    assert.equal(revoked.payload.delivered, true, "在线 leader 收到了撤销告知");
    assert.equal(revoked.payload.delivery.attempted, true);
    assert.equal(revoked.payload.delivery.code, null);
    assert.equal(revoked.payload.filename, registered.filename);

    // 本地字节立即删
    assert.equal(fs.existsSync(blob), false, "撤销后实体字节立刻消失");
    // 直连也拿不到：用真签名令牌（撤销前签发的、尚未过期的）走完验签，照样 404 —— 字节没了
    const key = a.wg.workGroup.raw()?.resourceKey;
    assert.equal(typeof key, "string");
    const staleToken = signResourceToken({
      resourceKey: key,
      resourceId: registered.resourceId,
      requesterPeerId: "peer-someone",
      exp: Date.now() + 60_000,
    });
    const stale = await getResource(a, registered.resourceId, staleToken);
    assert.equal(stale.status, 404);

    // 台账行保留，带 revoked 标记，revokeSyncedAt 落账（leader 已确认）
    const row = localLedger(a)[registered.resourceId];
    assert.equal(row.revoked, true);
    assert.equal(row.revokedAt, revoked.payload.revokedAt);
    assert.equal(typeof row.revokeSyncedAt, "string", "leader 确认过，同步时间落账");
    assert.equal(row.expiresAt, registered.expiresAt, "过期时点不变：行留到原过期时点才惰性清理");
    assert.equal(row.sha256, registered.sha256);

    // 提供方列表如实带标记
    const mine = await tool(a, "wg_resources");
    assert.equal(mine.count, 1);
    assert.equal(mine.resources[0].revoked, true);
    assert.equal(mine.resources[0].revokedAt, revoked.payload.revokedAt);

    // leader 目录收到：revoked:true + 同一个 revokedAt
    const catalog = await tool(leader, "wg_catalog");
    assert.equal(catalog.count, 1);
    assert.equal(catalog.resources[0].revoked, true);
    assert.equal(catalog.resources[0].revokedAt, revoked.payload.revokedAt);
    assert.equal(catalog.resources[0].ownerPeerId, a.identity.instanceId);
    const indexRow = indexLedger(leader)[registered.resourceId];
    assert.equal(indexRow.revoked, true);
    assert.equal(indexRow.revokedAt, revoked.payload.revokedAt);
  } finally {
    if (a) await a.close();
    await leader.close();
  }
});

test("② 撤销后 wg_request_resource 如实回 resource-revoked：leader 停发令牌，透传链完整", async () => {
  const leader = await startNode({ label: "reql" });
  let a = null;
  let b = null;
  try {
    a = await startNode({ label: "req-a" });
    b = await startNode({ label: "req-b" });
    await group(leader, [a, b]);
    const registered = await registerPayload(a, Buffer.from("taken back"), "req");

    // 撤销前 B 能正常拿到（把链路先跑通）
    const before = await tool(b, "wg_request_resource", { resourceId: registered.resourceId });
    assert.equal(before.ok, true);

    const revoked = await tool(a, "wg_revoke_resource", { resourceId: registered.resourceId });
    assert.equal(revoked.ok, true);

    // B 再取：leader 拒发令牌，B 的工具面拿到原样透传的稳定码
    const after = await toolRaw(b, "wg_request_resource", { resourceId: registered.resourceId });
    assert.equal(after.result.isError, true);
    assert.equal(after.payload.ok, false);
    assert.equal(after.payload.code, "resource-revoked");
    assert.equal(after.payload.message.includes("revoked"), true);
  } finally {
    if (b) await b.close();
    if (a) await a.close();
    await leader.close();
  }
});

test("③ 非 owner 撤别人的：稳定 not-owner，且谁的账都没动（成员对成员、leader 对成员都一样）", async () => {
  const leader = await startNode({ label: "notown-l" });
  let a = null;
  let b = null;
  try {
    a = await startNode({ label: "notown-a" });
    b = await startNode({ label: "notown-b" });
    await group(leader, [a, b]);
    const registered = await registerPayload(a, Buffer.from("not yours"), "notown");
    const blob = path.join(a.stateDir, RESOURCES_DIR_NAME, registered.resourceId);

    // B（非 owner）撤 A 的资源：稳定拒绝，什么都不动
    const refused = await toolRaw(b, "wg_revoke_resource", { resourceId: registered.resourceId });
    assert.equal(refused.result.isError, true);
    assert.equal(refused.payload.ok, false);
    assert.equal(refused.payload.code, "not-owner");
    assert.equal(refused.payload.message.includes("owner"), true);

    // A 的字节还在，A 的台账没有 revoked 标记
    assert.equal(fs.existsSync(blob), true, "owner 的实体字节没有被碰");
    const ownerRow = localLedger(a)[registered.resourceId];
    assert.equal(ownerRow.revoked, undefined);
    // leader 的目录没有 revoked 标记，归属不变
    const catalog = await tool(leader, "wg_catalog");
    assert.equal(catalog.resources[0].revoked, undefined);
    assert.equal(catalog.resources[0].ownerPeerId, a.identity.instanceId);
    // B 也没有把任何东西排进自己的发件箱
    assert.deepEqual(Object.keys(localLedger(b)), [], "非 owner 的本机没有留下任何行");

    // leader 侧同样不强制撤成员的资源（PLAN 边界：leader 不掌握字节）
    const leaderRefused = await toolRaw(leader, "wg_revoke_resource", { resourceId: registered.resourceId });
    assert.equal(leaderRefused.result.isError, true);
    assert.equal(leaderRefused.payload.code, "not-owner");
    assert.equal(fs.existsSync(blob), true, "leader 拒绝后 owner 的字节仍在");
    assert.equal((await tool(leader, "wg_catalog")).resources[0].revoked, undefined);
  } finally {
    if (b) await b.close();
    if (a) await a.close();
    await leader.close();
  }
});

test("④ 撤销不存在的 id → resource-not-found（成员在线、leader 侧、无组三种情形）", async () => {
  const leader = await startNode({ label: "missing-l" });
  let a = null;
  let lone = null;
  try {
    a = await startNode({ label: "missing-a" });
    await group(leader, [a]);

    const missing = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const asMember = await toolRaw(a, "wg_revoke_resource", { resourceId: missing });
    assert.equal(asMember.result.isError, true);
    assert.equal(asMember.payload.code, "resource-not-found");

    const asLeader = await toolRaw(leader, "wg_revoke_resource", { resourceId: missing });
    assert.equal(asLeader.result.isError, true);
    assert.equal(asLeader.payload.code, "resource-not-found");

    // 无组机器：本机台账就是全部真相，不在账上 = 不存在
    lone = await startNode({ label: "missing-lone" });
    const noGroup = await toolRaw(lone, "wg_revoke_resource", { resourceId: missing });
    assert.equal(noGroup.result.isError, true);
    assert.equal(noGroup.payload.code, "resource-not-found");
  } finally {
    if (lone) await lone.close();
    if (a) await a.close();
    await leader.close();
  }
});

test("⑤ leader 离线时撤销：照 announce 口径排队，leader 回来后 wg_tasks 补达，重复通知只标一次", async () => {
  const leader = await startNode({ label: "offline-l" });
  let a = null;
  try {
    a = await startNode({ label: "offline-a" });
    await group(leader, [a]);
    const registered = await registerPayload(a, Buffer.from("offline revoke"), "offline");
    const blob = path.join(a.stateDir, RESOURCES_DIR_NAME, registered.resourceId);

    // leader 端下线（既有手法：关 server，稍后同端口同账本重建）
    await leader.peerServer.close();
    const revoked = await toolRaw(a, "wg_revoke_resource", { resourceId: registered.resourceId });
    assert.equal(revoked.result.error, undefined);
    assert.equal(revoked.payload.ok, true);
    assert.equal(revoked.payload.delivered, false);
    assert.equal(revoked.payload.delivery.code, "peer-unreachable");
    // 本地撤销已生效：字节没了，行带着未同步的撤销标记在发件箱里等
    assert.equal(fs.existsSync(blob), false);
    const row = localLedger(a)[registered.resourceId];
    assert.equal(row.revoked, true);
    assert.equal(row.revokeSyncedAt, null, "没送达就是没送达");
    const revokedAt = row.revokedAt;
    // wg_catalog 是 leader 的本地工具：server 关了它照样能读自己的目录 —— 此时条目还在，但绝没有 revoked 标记（告知没到）
    const offlineCatalog = await tool(leader, "wg_catalog");
    assert.equal(offlineCatalog.count, 1);
    assert.equal(offlineCatalog.resources[0].revoked, undefined, "离线期间撤销告知没有到达 leader");

    // leader 回来（同一个工作组的账本，同一个端口；资源台账也要接上）
    const revived = createPeerServer({
      identity: leader.identity,
      peerStore: leader.wg.peerStore,
      pairCodeStore: leader.wg.pairCodeStore,
      workGroupStore: leader.wg.workGroup,
      taskStore: leader.wg.taskStore,
      resourceStore: leader.wg.resourceStore,
      resourceIndex: leader.wg.resourceIndex,
      tokenUses: leader.wg.tokenUses,
      port: leader.port,
      host: "127.0.0.1",
      log: () => {},
    });
    await revived.listen();
    leader.peerServer = revived;

    // 上线第一次 wg_tasks：撤销告知随报告补发走同一条拉取通路
    const synced = await tool(a, "wg_tasks");
    assert.equal(synced.ok, true);
    assert.equal(synced.revokes, 1, "没送达的撤销告知被补上");
    const catalog = await tool(leader, "wg_catalog");
    assert.equal(catalog.resources[0].revoked, true);
    assert.equal(catalog.resources[0].revokedAt, revokedAt, "补达的 revokedAt 就是 owner 第一次撤销的时间");
    assert.equal(localLedger(a)[registered.resourceId].revokeSyncedAt !== null, true, "补达后本地落账已同步");

    // 已送达的不再重发
    const again = await tool(a, "wg_tasks");
    assert.equal(again.revokes, 0, "已经送达的撤销告知不再重发");

    // 幂等：重复通知只标一次 —— owner 再撤同一 id，本地保留第一个 revokedAt，leader 回 duplicate
    const duplicate = await toolRaw(a, "wg_revoke_resource", { resourceId: registered.resourceId });
    assert.equal(duplicate.payload.ok, true);
    assert.equal(duplicate.payload.duplicate, true);
    assert.equal(duplicate.payload.revokedAt, revokedAt, "重复撤销保留第一个 revokedAt");
    assert.equal(localLedger(a)[registered.resourceId].revokedAt, revokedAt);
    const catalogAgain = await tool(leader, "wg_catalog");
    assert.equal(catalogAgain.count, 1, "重复通知没有多出第二条目录行");
    assert.equal(catalogAgain.resources[0].revokedAt, revokedAt, "leader 侧也保留第一个 revokedAt");
  } finally {
    if (a) await a.close();
    await leader.close();
  }
});

test("⑥ 撤销条目过期后照常惰性清理：提供方字节与行都消失，leader 目录行也消失", async () => {
  const leader = await startNode({ label: "ttl-l" });
  let a = null;
  try {
    a = await startNode({ label: "ttl-a" });
    await group(leader, [a]);
    const registered = await registerPayload(a, Buffer.from("expired after revoke"), "ttl");
    await tool(a, "wg_revoke_resource", { resourceId: registered.resourceId });
    assert.equal((await tool(a, "wg_resources")).count, 1, "撤销条目在过期前仍列出");
    assert.equal((await tool(leader, "wg_catalog")).count, 1);

    // 手改两边台账的过期时间（与既有 TTL 用例同一手法）
    const storeFile = path.join(a.stateDir, RESOURCES_FILE_NAME);
    const store = JSON.parse(fs.readFileSync(storeFile, "utf8"));
    store.resources[registered.resourceId].expiresAt = new Date(Date.now() - 1_000).toISOString();
    fs.writeFileSync(storeFile, JSON.stringify(store));
    const indexFile = path.join(leader.stateDir, RESOURCES_INDEX_FILE_NAME);
    const index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
    index.resources[registered.resourceId].expiresAt = new Date(Date.now() - 1_000).toISOString();
    fs.writeFileSync(indexFile, JSON.stringify(index));

    // 提供方：列表时惰性清理，行消失；字节早已在撤销时删掉，没有还魂
    const mine = await tool(a, "wg_resources");
    assert.equal(mine.count, 0, "过期撤销条目不再列出");
    assert.deepEqual(Object.keys(localLedger(a)), [], "过期的撤销行被清掉");
    assert.equal(fs.existsSync(path.join(a.stateDir, RESOURCES_DIR_NAME, registered.resourceId)), false);

    // leader：目录条目同样过期清理
    const catalog = await tool(leader, "wg_catalog");
    assert.equal(catalog.count, 0, "过期的目录条目不再列出");
    assert.deepEqual(Object.keys(indexLedger(leader)), [], "过期目录行被清掉");
  } finally {
    if (a) await a.close();
    await leader.close();
  }
});

test("⑦ wg_catalog 的透明可审计：撤销条目带 revoked:true+revokedAt，未撤销条目不带该字段", async () => {
  const leader = await startNode({ label: "cat-l" });
  let a = null;
  try {
    a = await startNode({ label: "cat-a" });
    await group(leader, [a]);
    const kept = await registerPayload(a, Buffer.from("still here"), "kept");
    const gone = await registerPayload(a, Buffer.from("taken back"), "gone");
    const revoked = await tool(a, "wg_revoke_resource", { resourceId: gone.resourceId });
    assert.equal(revoked.ok, true);

    const raw = await toolRaw(leader, "wg_catalog");
    const catalog = raw.payload;
    assert.equal(catalog.ok, true);
    assert.equal(catalog.count, 2);
    const rows = Object.fromEntries(catalog.resources.map((entry) => [entry.resourceId, entry]));

    // 活着的条目保持原六字段形状：没有 revoked 字段
    assert.deepEqual(Object.keys(rows[kept.resourceId]).sort(), [
      "bytes",
      "expiresAt",
      "filename",
      "ownerPeerId",
      "resourceId",
      "sha256",
    ]);
    // 撤销条目多出且仅多出 revoked / revokedAt
    assert.deepEqual(Object.keys(rows[gone.resourceId]).sort(), [
      "bytes",
      "expiresAt",
      "filename",
      "ownerPeerId",
      "resourceId",
      "revoked",
      "revokedAt",
      "sha256",
    ]);
    assert.equal(rows[gone.resourceId].revoked, true);
    assert.equal(rows[gone.resourceId].revokedAt, revoked.revokedAt);

    // 提供方列表同口径：撤销的带标记，没撤的不带
    const mine = await tool(a, "wg_resources");
    const mineRows = Object.fromEntries(mine.resources.map((entry) => [entry.resourceId, entry]));
    assert.equal(mineRows[kept.resourceId].revoked, undefined);
    assert.equal(mineRows[gone.resourceId].revoked, true);

    // 只有 owner 撤得动：两行都还挂在 A 名下，目录里没有路径与令牌
    assert.equal(raw.text.includes("token"), false);
    assert.equal(raw.text.includes("Bearer"), false);
    assert.equal(raw.text.includes("\\"), false);
  } finally {
    if (a) await a.close();
    await leader.close();
  }
});

test("⑧ leader 自撤自的资源：目录打标记，成员取件回 resource-revoked", async () => {
  const leader = await startNode({ label: "self-l" });
  let b = null;
  try {
    b = await startNode({ label: "self-b" });
    await group(leader, [b], "撤销：leader 自持资源");
    const registered = await registerPayload(leader, Buffer.from("leader-owned, then gone"), "self");
    assert.equal(registered.announced, true);
    const blob = path.join(leader.stateDir, RESOURCES_DIR_NAME, registered.resourceId);
    assert.equal(fs.existsSync(blob), true);

    const revoked = await tool(leader, "wg_revoke_resource", { resourceId: registered.resourceId });
    assert.equal(revoked.ok, true);
    assert.equal(revoked.delivered, true, "leader 记自己的目录，不需要 wire 往返");
    assert.equal(fs.existsSync(blob), false, "leader 自己的字节也当场删");

    const catalog = await tool(leader, "wg_catalog");
    assert.equal(catalog.count, 1);
    assert.equal(catalog.resources[0].revoked, true);
    assert.equal(catalog.resources[0].revokedAt, revoked.revokedAt);

    const fetched = await toolRaw(b, "wg_request_resource", { resourceId: registered.resourceId });
    assert.equal(fetched.result.isError, true);
    assert.equal(fetched.payload.code, "resource-revoked");
  } finally {
    if (b) await b.close();
    await leader.close();
  }
});

test("⑨ 撤销后成员拒收路径不变式：wg_revoke_resource 的失败面是稳定码 payload，不是 -32602", async () => {
  const leader = await startNode({ label: "face-l" });
  let a = null;
  try {
    a = await startNode({ label: "face-a" });
    await group(leader, [a]);

    // resourceId 形状不对是调用方自己的错：-32602（沿用 callerFault 口径）
    await assert.rejects(
      async () => callTool("wg_revoke_resource", { resourceId: "short" }, a.ctx),
      /resourceId/,
    );

    // 成功面的 payload 形状固定：撤销相关的字段齐全，且没有路径
    const registered = await registerPayload(a, Buffer.from("face"), "face");
    const revoked = await toolRaw(a, "wg_revoke_resource", { resourceId: registered.resourceId });
    assert.deepEqual(Object.keys(revoked.payload).sort(), [
      "delivered",
      "delivery",
      "filename",
      "ok",
      "resourceId",
      "revoked",
      "revokedAt",
    ]);
    assert.equal(typeof revoked.payload.delivery.attempted, "boolean");
    assert.equal(revoked.text.includes(a.stateDir), false, "路径从不进工具响应");
  } finally {
    if (a) await a.close();
    await leader.close();
  }
});
