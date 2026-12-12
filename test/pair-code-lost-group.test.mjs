// /v1/pair 的配对码指向一个已经不存在的组时的行为（M13 多组口径的小补丁）。
// 背景：pairCodeStore.issue({ workGroupId }) 签发的码带着「签发它的组」，redeem 成功回
// { ok: true, workGroupId }。pair() 先找那枚码的组包再决定响应回哪个组。修之前的口径是
// 「找不到组包就回落顶层组」，把两种情况混为一谈：
//   · 码没带组（旧调用方 / 旧版本签发的码）→ 回落顶层组，对的；
//   · 码带了组、组却没了（签码之后该组解散 / 本机退出）→ 也走回落：来方被写进配对表
//     （写表发生在查组之前），并被指向本实例此刻的另一个组，随后 wg_join 就成了那个组的
//     待批成员。
// 现在：码带组但组没了 → 401 invalid-code，不写配对表（码已被 redeem 烧掉，防重放不变）。
// 覆盖：
// ① 多组签名：组 B 的码，groups.byWorkGroupId(B) 已回 null → 401 invalid-code、配对表没有
//    来方、且码已烧（同码再兑被拒）；
// ② 码不带组（旧调用方口径）：行为不变 —— 200，响应回顶层（primary）那个组，配对表有来方；
// ③ 码带组且组在：行为不变 —— 200，响应回码所属的那个组；
// ④ 旧签名（不传 groups）：顶层没有组时，一枚带组 id 的码 → 401 invalid-code、不写配对表；
//    对照：顶层组在且就是码上的那个组 → 200 回顶层组（旧口径逐字不变）。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { loadIdentity } from "../lib/identity.mjs";
import { createPairCodeStore, createPeerStore } from "../lib/pair-store.mjs";
import { createWorkGroupStore } from "../lib/workgroup.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { httpRequest } from "../lib/wg-client.mjs";
import { newSecret } from "../lib/peer-auth.mjs";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-code-lost-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

/** The pairing request an outsider sends, and its raw wire answer. */
async function postPair(node, { code, peerId = randomUUID(), peerName = "outsider-" + randomUUID().slice(0, 8), secret = newSecret() } = {}) {
  const res = await httpRequest({
    method: "POST",
    url: `${node.url}/v1/pair`,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: Buffer.from(JSON.stringify({ code, peerId, peerName, secret }), "utf8"),
  });
  return { status: res.status, body: JSON.parse(res.text), peerId };
}

/**
 * 手搭一个最小但真实的实例：真实的 identity / peerStore / pairCodeStore / workGroupStore 加
 * 真实的 createPeerServer（端口 0、真实 HTTP）。两个组各在自己的槽位目录里当 leader。多组
 * 签名下 groups 解析器由 lostB 标志驱动 —— 置 true 时 byWorkGroupId(B) 回 null，模拟组 B
 * 已解散/本机已退出的那一刻；旧签名（groups:false）就是「一袋子 store」的原样。
 */
async function startNode({ label, withGroups = true, lostB = false, createPrimary = true } = {}) {
  const stateDir = tempDir(label);
  const identity = loadIdentity({ stateDir });
  const peerStore = createPeerStore({ stateDir });
  const pairCodeStore = createPairCodeStore({ stateDir });
  const primaryStore = createWorkGroupStore({ stateDir: path.join(stateDir, "slot-a") });
  if (createPrimary) primaryStore.create({ projectName: "A 组", instanceId: identity.instanceId });
  const bStore = createWorkGroupStore({ stateDir: path.join(stateDir, "slot-b") });
  bStore.create({ projectName: "B 组", instanceId: identity.instanceId });
  const bagA = { workGroupStore: primaryStore };
  const bagB = { workGroupStore: bStore };
  const server = createPeerServer({
    identity,
    peerStore,
    pairCodeStore,
    workGroupStore: primaryStore,
    ...(withGroups
      ? {
          groups: {
            byWorkGroupId: (id) => {
              if (id === primaryStore.raw().workGroupId) return bagA;
              if (id === bStore.raw().workGroupId) return lostB ? null : bagB;
              return null;
            },
            all: () => [bagA, ...(lostB ? [] : [bagB])],
          },
        }
      : {}),
    port: 0,
    host: "127.0.0.1",
    log: () => {},
  });
  const addr = await server.listen();
  return {
    stateDir,
    identity,
    peerStore,
    pairCodeStore,
    server,
    url: `http://127.0.0.1:${addr.port}`,
    idA: primaryStore.raw()?.workGroupId ?? null,
    idB: bStore.raw().workGroupId,
    close: async () => {
      await server.close();
      removeDir(stateDir);
    },
  };
}

test("① 多组签名：码带组 B 但组已不在 → 401 invalid-code、不写配对表、码已烧", async () => {
  const node = await startNode({ label: "lost-b", lostB: true });
  try {
    const { code } = node.pairCodeStore.issue({ workGroupId: node.idB });
    const outsiderId = randomUUID();
    const reply = await postPair(node, { code, peerId: outsiderId });
    assert.equal(reply.status, 401, "a code for a group that is gone is refused");
    assert.equal(reply.body.ok, false);
    assert.equal(reply.body.error, "invalid-code");
    assert.equal(node.peerStore.get(outsiderId), null, "the pairing table stays untouched");
    assert.deepEqual(
      node.pairCodeStore.redeem(code),
      { ok: false, reason: "used" },
      "the code was burned by the first redeem — no replay either way",
    );
  } finally {
    await node.close();
  }
});

test("② 码不带组（旧调用方口径）：行为不变 —— 200 回顶层组，配对表照写", async () => {
  const node = await startNode({ label: "no-group-code", lostB: true });
  try {
    const { code } = node.pairCodeStore.issue();
    const outsiderId = randomUUID();
    const reply = await postPair(node, { code, peerId: outsiderId });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.ok, true);
    assert.equal(reply.body.workGroupId, node.idA, "falls back to the primary (top-level) group");
    assert.equal(reply.body.projectName, "A 组");
    assert.equal(reply.body.instanceId, node.identity.instanceId);
    assert.equal(typeof reply.body.secret, "string");
    assert.notEqual(node.peerStore.get(outsiderId), null, "a good pairing lands in the table");
  } finally {
    await node.close();
  }
});

test("③ 码带组且组在：行为不变 —— 200 回码所属的那个组", async () => {
  const node = await startNode({ label: "group-b-alive" });
  try {
    const { code } = node.pairCodeStore.issue({ workGroupId: node.idB });
    const reply = await postPair(node, { code });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.ok, true);
    assert.equal(reply.body.workGroupId, node.idB, "the code's own group, not the primary one");
    assert.equal(reply.body.projectName, "B 组");
  } finally {
    await node.close();
  }
});

test("④ 旧签名（不传 groups）：顶层没有组时，带组 id 的码 → 401 invalid-code、不写配对表", async () => {
  const node = await startNode({ label: "legacy-no-primary", withGroups: false, createPrimary: false });
  try {
    assert.equal(node.peerStore.list().length, 0);
    const { code } = node.pairCodeStore.issue({ workGroupId: node.idB });
    const outsiderId = randomUUID();
    const reply = await postPair(node, { code, peerId: outsiderId });
    assert.equal(reply.status, 401, "the group the code names is gone — refuse, never fall back");
    assert.equal(reply.body.error, "invalid-code");
    assert.equal(node.peerStore.get(outsiderId), null, "the pairing table stays untouched");
  } finally {
    await node.close();
  }
});

test("⑤ 旧签名对照组：码指向顶层那个组自己 → 200 回顶层组（旧口径逐字不变）", async () => {
  const node = await startNode({ label: "legacy-primary", withGroups: false });
  try {
    const { code } = node.pairCodeStore.issue({ workGroupId: node.idA });
    const reply = await postPair(node, { code });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.ok, true);
    assert.equal(reply.body.workGroupId, node.idA);
    assert.equal(reply.body.projectName, "A 组");
  } finally {
    await node.close();
  }
});
