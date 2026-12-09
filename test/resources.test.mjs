// M4 资源分发（PLAN §3.1 时序 + A1/A3）的验收用例：leader 只传「接口 + 参数 + 短时令牌」，
// 不搬字节。覆盖：正常取件（sha256/字节数一致）、令牌过期/篡改/张冠李戴/二次使用、
// 超大文件、不安全文件名、工具响应里无绝对路径（含 downloads/ 与 resources/）、
// wg_catalog 只有元数据，以及 24 小时 TTL 的实体文件清理。

import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { RESOURCES_INDEX_FILE_NAME } from "../lib/resource-index.mjs";
import {
  DOWNLOADS_DIR_NAME,
  RESOURCES_DIR_NAME,
  RESOURCES_FILE_NAME,
  RESOURCE_MAX_BYTES,
  assertSafeFilename,
  safeFilenameForPath,
} from "../lib/resource-store.mjs";
import {
  RESOURCE_TOKEN_TTL_MS,
  createTokenUseStore,
  issueResourceToken,
  signResourceToken,
  verifyResourceToken,
} from "../lib/resource-token.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { WG_FILE_NAME } from "../lib/workgroup.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m4-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function writeTempFile(label, buffer) {
  const file = path.join(os.tmpdir(), "lan-peer-mcp-m4-" + label + "-" + randomUUID() + ".bin");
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
async function group(leader, members, projectName = "M4 资源分发") {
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

/** Bare GET /v1/res/<id>, exactly what a requester does with the leader's token. */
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
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            error: parsed?.error ?? null,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Mint a token with the provider's own copy of the leader's key (what the leader would do). */
function mintToken(node, { resourceId, requesterPeerId = "peer-requester", exp }) {
  const key = node.wg.workGroup.raw()?.resourceKey;
  assert.equal(typeof key, "string", "the provider holds a verify copy of the leader's key");
  return signResourceToken({ resourceKey: key, resourceId, requesterPeerId, exp });
}

function flipLast(text) {
  const last = text.at(-1);
  return text.slice(0, -1) + (last === "A" ? "B" : "A");
}

function flipMiddle(text) {
  const index = Math.floor(text.length / 2);
  const replacement = text[index] === "A" ? "B" : "A";
  return text.slice(0, index) + replacement + text.slice(index + 1);
}

test("① A 登记真实文件 → B 取件：bytes/sha256 一致，落在 B 的 downloads/", async () => {
  const leader = await startNode({ label: "ok-l" });
  let a = null;
  let b = null;
  try {
    a = await startNode({ label: "ok-a" });
    b = await startNode({ label: "ok-b" });
    await group(leader, [a, b]);

    const payload = Buffer.concat([
      Buffer.from("M4 resource plane 资源分发\n"),
      Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 251)),
    ]);
    const expected = sha256(payload);

    // A 是提供方：登记后主动上报 leader（POST /v1/wg/resource）
    const registered = await registerPayload(a, payload, "real-file");
    assert.equal(registered.ok, true);
    assert.equal(registered.bytes, payload.length);
    assert.equal(registered.sha256, expected);
    assert.equal(registered.announced, true, "登记后立刻上报了 leader");
    assert.equal(registered.announce.attempted, true);
    assert.equal(typeof registered.resourceId, "string");
    assert.equal(registered.filename.startsWith("lan-peer-mcp-m4-real-file-"), true);

    // leader 侧台账：只有元数据，归属 A
    const catalog = await tool(leader, "wg_catalog");
    assert.equal(catalog.ok, true);
    assert.equal(catalog.count, 1);
    assert.equal(catalog.resources[0].resourceId, registered.resourceId);
    assert.equal(catalog.resources[0].ownerPeerId, a.identity.instanceId);
    assert.equal(catalog.resources[0].sha256, expected);
    assert.equal(catalog.resources[0].bytes, payload.length);

    // B 取件：leader 给接口 + 令牌，B 自己下载并校验
    const fetched = await toolRaw(b, "wg_request_resource", { resourceId: registered.resourceId });
    assert.equal(fetched.result.error, undefined);
    assert.equal(fetched.payload.ok, true);
    assert.equal(fetched.payload.verified, true);
    assert.equal(fetched.payload.bytes, payload.length);
    assert.equal(fetched.payload.sha256, expected);

    const landed = path.join(b.stateDir, DOWNLOADS_DIR_NAME, registered.resourceId);
    assert.equal(fs.existsSync(landed), true, "B 本地 downloads/<resourceId> 落地了");
    assert.equal(sha256(fs.readFileSync(landed)), expected);
    assert.equal(fs.readFileSync(landed).length, payload.length);

    // A 的实体副本在 resources/<id>（源文件已删，取到的仍是原字节）
    const served = path.join(a.stateDir, RESOURCES_DIR_NAME, registered.resourceId);
    assert.equal(sha256(fs.readFileSync(served)), expected);
  } finally {
    if (b) await b.close();
    if (a) await a.close();
    await leader.close();
  }
});

test("②③④⑤ 令牌四道门：过期 / 篡改 / 张冠李戴 / 二次使用", async () => {
  const leader = await startNode({ label: "tok-l" });
  let a = null;
  try {
    a = await startNode({ label: "tok-a" });
    await group(leader, [a]);
    const one = await registerPayload(a, Buffer.from("resource one"), "one");
    const two = await registerPayload(a, Buffer.from("resource two"), "two");

    // 正常一把：200 + Content-Length + x-res-sha256
    const live = mintToken(a, { resourceId: one.resourceId, exp: Date.now() + RESOURCE_TOKEN_TTL_MS });
    const okRes = await getResource(a, one.resourceId, live);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers["x-res-sha256"], one.sha256);
    assert.equal(okRes.body.length, one.bytes);
    assert.equal(Number(okRes.headers["content-length"]), one.bytes);
    assert.equal(okRes.headers["content-type"], "application/octet-stream");

    // ② 过期（exp 是开区间：now === exp 即过期）
    const expired = mintToken(a, { resourceId: two.resourceId, exp: Date.now() - 1_000 });
    const expiredRes = await getResource(a, two.resourceId, expired);
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.error, "token-expired");

    // ③ 篡改：动 payload、动签名、没有令牌、令牌不是令牌
    const tamperedPayload = await getResource(a, one.resourceId, flipMiddle(live));
    assert.equal(tamperedPayload.status, 401);
    assert.equal(tamperedPayload.error, "bad-token");
    const tamperedSignature = await getResource(a, one.resourceId, flipLast(live));
    assert.equal(tamperedSignature.status, 401);
    assert.equal(tamperedSignature.error, "bad-token");
    const missing = await getResource(a, one.resourceId, null);
    assert.equal(missing.status, 401);
    assert.equal(missing.error, "missing-token");
    const nonsense = await getResource(a, one.resourceId, "not-a-token");
    assert.equal(nonsense.status, 401);
    assert.equal(nonsense.error, "bad-token");

    // ④ 拿 one 的令牌取 two：resourceId 不匹配就是 bad-token
    const fresh = mintToken(a, { resourceId: one.resourceId, exp: Date.now() + RESOURCE_TOKEN_TTL_MS });
    const crossed = await getResource(a, two.resourceId, fresh);
    assert.equal(crossed.status, 401);
    assert.equal(crossed.error, "bad-token");
    // 而且这次失败没有把它烧掉：换回正确的 id 仍然可用
    const first = await getResource(a, one.resourceId, fresh);
    assert.equal(first.status, 200);

    // ⑤ 同一令牌第二次
    const second = await getResource(a, one.resourceId, fresh);
    assert.equal(second.status, 409);
    assert.equal(second.error, "token-reused");
    assert.equal(second.body.toString("utf8").includes("token-reused"), true);
    assert.equal(sha256(second.body) === one.sha256, false, "被拒的那次没有回资源字节");
  } finally {
    if (a) await a.close();
    await leader.close();
  }
});

test("⑥ 超过 20 MiB 的文件被拒，且不落盘；正好 20 MiB 通过", async () => {
  const leader = await startNode({ label: "big-l" });
  let a = null;
  try {
    a = await startNode({ label: "big-a" });
    await group(leader, [a]);

    const tooBig = writeTempFile("too-big", Buffer.alloc(RESOURCE_MAX_BYTES + 1, 7));
    try {
      await assert.rejects(
        async () => callTool("wg_register_resource", { path: tooBig }, a.ctx),
        /resource-too-large/,
      );
    } finally {
      fs.unlinkSync(tooBig);
    }
    assert.equal((await tool(a, "wg_resources")).count, 0, "被拒的文件没有登记");
    const blobDir = path.join(a.stateDir, RESOURCES_DIR_NAME);
    assert.equal(fs.existsSync(blobDir) ? fs.readdirSync(blobDir).length : 0, 0, "被拒的文件没有复制进来");
    assert.equal(fs.existsSync(path.join(a.stateDir, RESOURCES_FILE_NAME)), false);

    const exact = writeTempFile("exact", Buffer.alloc(RESOURCE_MAX_BYTES, 5));
    let registered;
    try {
      registered = await tool(a, "wg_register_resource", { path: exact });
    } finally {
      fs.unlinkSync(exact);
    }
    assert.equal(registered.bytes, RESOURCE_MAX_BYTES, "边界是 20 MiB 本身，不是随便一个数");
    assert.equal(registered.sha256, sha256(Buffer.alloc(RESOURCE_MAX_BYTES, 5)));
  } finally {
    if (a) await a.close();
    await leader.close();
  }
});

test("⑦ filename 只允许裸 basename：'..' 与分隔符被拒，读盘时也不再信任", async () => {
  const BAD = { code: "bad-filename" };
  assert.throws(() => assertSafeFilename(".."), BAD);
  assert.throws(() => assertSafeFilename("."), BAD);
  assert.throws(() => assertSafeFilename("a/b.bin"), BAD);
  assert.throws(() => assertSafeFilename("a\\b.bin"), BAD);
  assert.throws(() => assertSafeFilename("../escape.bin"), BAD);
  assert.throws(() => assertSafeFilename("..\\escape.bin"), BAD);
  assert.throws(() => assertSafeFilename(""), BAD);
  assert.throws(() => assertSafeFilename(42), BAD);
  assert.throws(() => assertSafeFilename("x".repeat(200)), BAD);
  assert.equal(assertSafeFilename("notes.txt"), "notes.txt");
  assert.equal(safeFilenameForPath(path.join("some", "dir", "notes.txt")), "notes.txt");
  // 路径里的 .. 只贡献 basename，永远不进资源名
  const normalized = safeFilenameForPath(path.join(os.tmpdir(), "..", "oops.bin"));
  assert.equal(normalized, "oops.bin");
  assert.equal(normalized.includes(".."), false);

  const leader = await startNode({ label: "name-l" });
  let a = null;
  try {
    a = await startNode({ label: "name-a" });
    await group(leader, [a]);

    // 平台允许造出「名字里带反斜杠」的真实文件时（POSIX），工具面必须直接拒
    if (process.platform !== "win32") {
      const weird = path.join(os.tmpdir(), "lan-peer-mcp-m4-a\\b-" + randomUUID());
      fs.writeFileSync(weird, "x");
      try {
        await assert.rejects(
          async () => callTool("wg_register_resource", { path: weird }, a.ctx),
          /bad-filename/,
        );
      } finally {
        fs.unlinkSync(weird);
      }
    }

    // 手改 resources.json 塞进一个路径式文件名：读的时候必须整条丢掉
    const good = await registerPayload(a, Buffer.from("guarded"), "guarded");
    const file = path.join(a.stateDir, RESOURCES_FILE_NAME);
    const store = JSON.parse(fs.readFileSync(file, "utf8"));
    store.resources[good.resourceId].filename = "../../escape.bin";
    fs.writeFileSync(file, JSON.stringify(store));
    assert.equal((await tool(a, "wg_resources")).count, 0, "带路径的 filename 在读取时被丢掉");
  } finally {
    if (a) await a.close();
    await leader.close();
  }
});

test("⑧ 资源工具的输出里不出现绝对路径（沿用既有正则，并把 downloads/ 与 resources/ 纳入）", async () => {
  const leader = await startNode({ label: "path-l" });
  let a = null;
  let b = null;
  const texts = [];
  try {
    a = await startNode({ label: "path-a" });
    b = await startNode({ label: "path-b" });
    await group(leader, [a, b]);

    const payload = Buffer.from("no paths please 路径");
    const file = writeTempFile("path-file", payload);
    let registered;
    try {
      const raw = await toolRaw(a, "wg_register_resource", { path: file });
      texts.push(raw.text);
      registered = raw.payload;
    } finally {
      fs.unlinkSync(file);
    }
    for (const [node, name, args] of [
      [a, "wg_resources", {}],
      [leader, "wg_catalog", {}],
      [b, "wg_request_resource", { resourceId: registered.resourceId }],
      [a, "wg_status", {}],
      [b, "wg_status", {}],
      [leader, "wg_status", {}],
    ]) {
      const out = await toolRaw(node, name, args);
      assert.equal(out.result.error, undefined, name + " 不该抛 JSON-RPC 错误");
      texts.push(out.text);
    }

    const forbiddenFragments = [
      leader.stateDir,
      a.stateDir,
      b.stateDir,
      os.tmpdir(),
      RESOURCES_FILE_NAME,
      RESOURCES_INDEX_FILE_NAME,
      WG_FILE_NAME,
      DOWNLOADS_DIR_NAME + path.sep,
      RESOURCES_DIR_NAME + path.sep,
      DOWNLOADS_DIR_NAME + "/",
      RESOURCES_DIR_NAME + "/",
    ];
    for (const text of texts) {
      for (const pattern of NO_PATH) {
        assert.equal(pattern.test(text), false, "路径模式 " + pattern + " 出现在响应里: " + text);
      }
      for (const fragment of forbiddenFragments) {
        assert.equal(text.includes(fragment), false, fragment + " 泄漏进工具响应");
      }
    }
  } finally {
    if (b) await b.close();
    if (a) await a.close();
    await leader.close();
  }
});

test("⑨ wg_catalog 只有元数据：字段精确，无路径也无令牌", async () => {
  const leader = await startNode({ label: "cat-l" });
  let a = null;
  let b = null;
  try {
    a = await startNode({ label: "cat-a" });
    b = await startNode({ label: "cat-b" });
    await group(leader, [a, b]);
    const registered = await registerPayload(a, Buffer.from("catalog me"), "catalog");

    const raw = await toolRaw(leader, "wg_catalog");
    const catalog = raw.payload;
    assert.equal(catalog.ok, true);
    assert.equal(catalog.count, 1);
    assert.deepEqual(Object.keys(catalog.resources[0]).sort(), [
      "bytes",
      "expiresAt",
      "filename",
      "ownerPeerId",
      "resourceId",
      "sha256",
    ]);
    assert.equal(raw.text.includes("token"), false);
    assert.equal(raw.text.includes("Bearer"), false);
    assert.equal(raw.text.includes("\\"), false);
    assert.equal(raw.text.includes(a.stateDir), false);

    // 角色与未知资源：leader 不取件，成员不编目，未知 id 有稳定码
    await assert.rejects(async () => callTool("wg_catalog", {}, b.ctx), /not-leader/);
    await assert.rejects(async () => callTool("wg_request_resource", { resourceId: registered.resourceId }, leader.ctx), /not-member/);
    const missing = await toolRaw(b, "wg_request_resource", { resourceId: "00000000-0000-4000-8000-000000000000" });
    assert.equal(missing.result.isError, true);
    assert.equal(missing.payload.ok, false);
    assert.equal(missing.payload.code, "resource-not-found");
  } finally {
    if (b) await b.close();
    if (a) await a.close();
    await leader.close();
  }
});

test("令牌字段与 TTL：payload = { v, resourceId, requesterPeerId, exp }，5 分钟，一次性集合按 exp 回收", () => {
  const key = "test-resource-key";
  const issued = issueResourceToken({
    resourceKey: key,
    resourceId: "res-11111111",
    requesterPeerId: "peer-b",
    now: () => 1_780_000_000_000,
  });
  assert.equal(RESOURCE_TOKEN_TTL_MS, 5 * 60 * 1000);
  assert.equal(issued.exp, 1_780_000_000_000 + RESOURCE_TOKEN_TTL_MS);

  const [payloadB64, signature] = issued.token.split(".");
  assert.equal(signature.length > 0, true);
  const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  assert.deepEqual(payload, {
    v: 1,
    resourceId: "res-11111111",
    requesterPeerId: "peer-b",
    exp: issued.exp,
  });

  assert.equal(
    verifyResourceToken({ resourceKey: key, token: issued.token, resourceId: "res-11111111", nowMs: issued.exp - 1 }).ok,
    true,
  );
  assert.deepEqual(
    verifyResourceToken({ resourceKey: key, token: issued.token, resourceId: "res-11111111", nowMs: issued.exp }).error,
    "token-expired",
  );
  assert.equal(
    verifyResourceToken({ resourceKey: "another-key", token: issued.token, resourceId: "res-11111111", nowMs: 1 }).error,
    "bad-token",
  );
  assert.equal(
    verifyResourceToken({ resourceKey: key, token: issued.token, resourceId: "res-22222222", nowMs: 1 }).error,
    "bad-token",
  );

  // 一次性集合：同一把只能花一次，且按自己的 exp 回收，不会无限增长
  let clock = 1_000;
  const uses = createTokenUseStore({ now: () => clock });
  assert.equal(uses.claim(issued.token, clock + 500), true);
  assert.equal(uses.claim(issued.token, clock + 500), false);
  assert.equal(uses.size(), 1);
  clock += 501;
  assert.equal(uses.size(), 0);
});

test("资源 24 小时 TTL：过期后在 list 时消失，实体文件也被删掉", async () => {
  const node = await startNode({ label: "ttl" });
  try {
    // 没有工作组也能登记：本机留着，announced=false 如实回报
    const registered = await registerPayload(node, Buffer.from("short lived"), "ttl");
    assert.equal(registered.ok, true);
    assert.equal(registered.announced, false);
    assert.equal(registered.announce.attempted, false);

    const blob = path.join(node.stateDir, RESOURCES_DIR_NAME, registered.resourceId);
    assert.equal(fs.existsSync(blob), true);

    // 手改过期时间（注入假时钟会打死配对的时间窗，这里改台账更直接）
    const file = path.join(node.stateDir, RESOURCES_FILE_NAME);
    const store = JSON.parse(fs.readFileSync(file, "utf8"));
    store.resources[registered.resourceId].expiresAt = new Date(Date.now() - 1_000).toISOString();
    fs.writeFileSync(file, JSON.stringify(store));

    const listed = await tool(node, "wg_resources");
    assert.equal(listed.count, 0, "过期的资源不再列出");
    assert.equal(fs.existsSync(blob), false, "过期的实体文件被删掉");
  } finally {
    await node.close();
  }
});
// M5 修掉 M4 报的边界①：leader 自己登记的资源，成员能不能取到。leader 不是自己的 peer，
// 所以 /v1/wg/resource-request 改成直接回本机的 listening endpoint（不是把自己塞进 peers）。
test("⑩ leader 自持资源：成员照样取得到（leader 回自己的 endpoint，sha256 一致）", async () => {
  const leader = await startNode({ label: "self-l" });
  let b = null;
  try {
    b = await startNode({ label: "self-b" });
    await group(leader, [b], "M5 leader 自持资源");

    const payload = Buffer.concat([
      Buffer.from("M5 leader-owned resource\n"),
      Buffer.from(Array.from({ length: 2048 }, (_, index) => (index * 7) % 251)),
    ]);
    const expected = sha256(payload);

    // leader 自己登记：台账记在自己名下，不需要 wire 往返
    const registered = await registerPayload(leader, payload, "leader-owned");
    assert.equal(registered.ok, true);
    assert.equal(registered.announced, true);
    assert.equal(registered.sha256, expected);

    const catalog = await tool(leader, "wg_catalog");
    assert.equal(catalog.count, 1);
    assert.equal(catalog.resources[0].ownerPeerId, leader.identity.instanceId);
    assert.equal(catalog.resources[0].sha256, expected);

    // leader 没有把自己加进 peer 表（这正是修复前的成因）
    assert.equal(leader.wg.peerStore.get(leader.identity.instanceId), null);

    // 成员取件：leader 回自己的 endpoint + 令牌，B 直连 leader 的 /v1/res/<id>
    const fetched = await toolRaw(b, "wg_request_resource", { resourceId: registered.resourceId });
    assert.equal(fetched.payload.ok, true, JSON.stringify(fetched.payload));
    assert.equal(fetched.payload.verified, true);
    assert.equal(fetched.payload.bytes, payload.length);
    assert.equal(fetched.payload.sha256, expected);

    const landed = path.join(b.stateDir, DOWNLOADS_DIR_NAME, registered.resourceId);
    assert.equal(fs.existsSync(landed), true, "B 本地 downloads/<resourceId> 落地了");
    assert.equal(sha256(fs.readFileSync(landed)), expected);

    // 提供方（leader 自己）的实体副本也在 resources/<id>
    const served = path.join(leader.stateDir, RESOURCES_DIR_NAME, registered.resourceId);
    assert.equal(sha256(fs.readFileSync(served)), expected);
  } finally {
    if (b) await b.close();
    await leader.close();
  }
});

