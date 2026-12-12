// M7（PLAN §6.1 实现定稿）本地只读 Web 看板的验收用例：
// ① token 门：无/错 token → 403（纯文本无信息），对 token → HTML 与 /state 各 200，
//    token 落 0600 文件且 stderr（注入 log）打印完整 URL；其它路径/方法 → 404；
// ② wg_panel 工具：listening=true + urlPath 含真实 token；panelPort:"off" → ok:false reason:"disabled"；
// ③ /state 与 / 页面全响应无文件系统路径（NO_PATH 三正则 + stateDir/tmpdir 子串），
//    且 { identity, server, transport, workGroup, tasks, wake, stages, resources } 一次到位；
// ④ Origin/Referer 门：外来源 403，同源与无头放行；
// ⑤ 禁用态：wg_panel=disabled、无 token 文件、log 无任何 panel 监听痕迹；
// ⑥ member 视角裁剪跟随 wg_status 既有行为：成员面板只见自己名下任务 + leader 一行成员；
// ⑦ instance.close() 后面板端口确实释放（net.connect 探测），wg_panel 转 ok:false。
//
// M7 V2 写操作（PLAN §6.1 定稿，2026-12-12）：
// ⑧ POST 门禁与角色硬闸：无/错 token、跨源 Origin → 403；member 与未接线动作入口的实例
//    写端点一律 403；写路径 GET 404、未知写路径 404；
// ⑨ approve：pending 成员 → ok；未知 peerId → 工具面 unknown-member 原样透传；
// ⑩ spawn：正常 → ok 且任务账本出现任务；白名单外模型 → model-not-allowed（继承工具面
//    预检）且不建任务；体超 16 KiB → 400；
// ⑪ interrupt：账本内任务 → ok 且转 interrupted；不存在 taskId → unknown-task 原样；
// ⑫ disband：confirm=组名 → ok；缺失/不符 → 400；解散后写端点随角色摘除（403）。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createInstance } from "../lib/instance.mjs";
import { PANEL_TOKEN_FILE_NAME, createPanelServer } from "../lib/panel.mjs";

const NO_PATH = [/^[A-Z]:\\/m, /\/Users\//, /\/home\//];

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m7-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tool(instance, name, args = {}) {
  const result = await instance.callTool(name, args);
  const text = result.content?.[0]?.text;
  return JSON.parse(text);
}

/** One full instance: peer transport on an OS-assigned port, panel on its own port. */
async function startInstance({ label, panelPort = 0, logLines = null } = {}) {
  const stateDir = tempDir(label);
  const instance = createInstance({
    port: 0,
    host: "127.0.0.1",
    stateDir,
    panelPort,
    log: logLines ? (line) => logLines.push(String(line)) : () => {},
  });
  return { stateDir, instance };
}

function tokenFileOf(stateDir) {
  return path.join(stateDir, PANEL_TOKEN_FILE_NAME);
}

/** TCP connect probe: true = something is listening on that port. */
function probe(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** Poll until fn() is true or the deadline passes (heartbeat merges are not instantaneous). */
async function until(fn, timeoutMs = 8000, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > deadline) return false;
    await delay(stepMs);
  }
}

test("① token 门：无/错 token 403（纯文本无信息），对 token HTML/JSON 200，token 落盘且上 stderr，未知路径方法 404", async () => {
  const stateDir = tempDir("gate");
  const seen = [];
  const panel = createPanelServer({
    stateDir,
    host: "127.0.0.1",
    port: 0,
    log: (line) => seen.push(String(line)),
    buildState: () => ({ ok: true, hello: "lan-peer-mcp" }),
  });
  try {
    const { port } = await panel.listen();
    const base = "http://127.0.0.1:" + port;

    // 无 token / 错 token：一律 403，响应体是纯文本且不带任何信息。
    for (const url of [base + "/", base + "/state", base + "/?token=deadbeef", base + "/state?token=deadbeef"]) {
      const res = await fetch(url);
      assert.equal(res.status, 403, "expected 403 for " + url);
      const body = await res.text();
      assert.equal(body, "forbidden", "403 body must be bare text: " + url);
      assert.equal(body.includes(panel.token), false, "403 body must not echo the token");
    }

    // x-panel-token 头同样过门。
    const viaHeader = await fetch(base + "/state", { headers: { "x-panel-token": panel.token } });
    assert.equal(viaHeader.status, 200);
    assert.deepEqual(JSON.parse(await viaHeader.text()), { ok: true, hello: "lan-peer-mcp" });

    // 对 token：/ 是单文件 HTML（含 lan-peer-mcp），/state 是 JSON。
    const page = await fetch(base + "/?token=" + panel.token);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-type").includes("text/html"), true);
    const html = await page.text();
    assert.ok(html.includes("lan-peer-mcp"), "the page must name its own server");

    // token 生命周期：完整 URL 上 stderr（注入 log），0600 副本落 <stateDir>/panel-token。
    assert.equal(fs.readFileSync(tokenFileOf(stateDir), "utf8").trim(), panel.token);
    assert.ok(
      seen.some((line) => line.includes("panel: http://127.0.0.1:" + port + "/?token=" + panel.token)),
      "stderr line with the full panel URL expected, got: " + JSON.stringify(seen),
    );

    // 其它路径/方法 → 404（都带着正确 token）。
    assert.equal((await fetch(base + "/nope?token=" + panel.token)).status, 404);
    assert.equal((await fetch(base + "/state?token=" + panel.token, { method: "POST" })).status, 404);
  } finally {
    await panel.close();
    removeDir(stateDir);
  }
});

test("② wg_panel 工具：listening=true + urlPath 含真实 token；off → ok:false reason:\"disabled\"", async () => {
  const node = await startInstance({ label: "tool" });
  const off = await startInstance({ label: "tool-off", panelPort: "off" });
  try {
    const view = await tool(node.instance, "wg_panel");
    assert.equal(view.ok, true);
    assert.equal(view.listening, true);
    assert.ok(Number.isInteger(view.port) && view.port > 0, "wg_panel reports the real bound port");
    assert.match(view.urlPath, /^\/\?token=[0-9a-f]{32}$/);
    // urlPath 里的 token 与落盘的 panel-token 一致（同一生命周期）。
    assert.equal(fs.readFileSync(tokenFileOf(node.stateDir), "utf8").trim(), view.urlPath.slice("/?token=".length));
    // 照着工具给的地址真能打开面板。
    const res = await fetch("http://127.0.0.1:" + view.port + view.urlPath);
    assert.equal(res.status, 200);

    const disabled = await tool(off.instance, "wg_panel");
    assert.deepEqual(disabled, { ok: false, reason: "disabled" });
  } finally {
    await node.instance.close();
    await off.instance.close();
    removeDir(node.stateDir);
    removeDir(off.stateDir);
  }
});

test("③ /state 与 / 全响应无路径：NO_PATH 三正则钉住，payload 含 identity/server/transport/workGroup/tasks/wake/stages/resources", async () => {
  const node = await startInstance({ label: "state" });
  try {
    await tool(node.instance, "wg_create", { projectName: "M7 看板" });
    // 放一份资源、收一个阶段：resources 与 stages 两块才有东西可看。
    const source = path.join(os.tmpdir(), "m7-panel-demo-" + randomUUID() + ".txt");
    fs.writeFileSync(source, "M7 panel demo\n");
    const registered = await tool(node.instance, "wg_register_resource", { path: source });
    assert.equal(registered.ok, true);
    fs.rmSync(source, { force: true });
    const stage = await tool(node.instance, "wg_stage_close", { stageName: "看板阶段" });
    assert.equal(stage.ok, true);

    const view = await tool(node.instance, "wg_panel");
    const base = "http://127.0.0.1:" + view.port;

    const stateRes = await fetch(base + "/state?token=" + view.urlPath.slice("/?token=".length));
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.headers.get("content-type").includes("application/json"), true);
    const body = await stateRes.text();
    for (const rx of NO_PATH) {
      assert.equal(rx.test(body), false, "absolute path shape leaked into /state: " + rx);
    }
    assert.equal(body.includes(node.stateDir), false, "stateDir must not cross into /state");
    assert.equal(body.includes(os.tmpdir()), false, "tmp dir must not cross into /state");

    const state = JSON.parse(body);
    assert.equal(state.ok, true);
    assert.equal(state.server.name, "lan-peer-mcp");
    for (const key of ["identity", "server", "transport", "workGroup", "tasks", "wake", "stages", "resources"]) {
      assert.ok(key in state, "/state is missing the " + key + " view");
    }
    assert.equal(state.identity.role, "leader");
    assert.equal(state.workGroup.projectName, "M7 看板");
    // 阶段历史：leader 读自己的快照，index/name/closedAt 一样不少。
    assert.equal(state.stages.length, 1);
    assert.equal(state.stages[0].index, 1);
    assert.equal(state.stages[0].name, "看板阶段");
    assert.equal(typeof state.stages[0].closedAt, "string");
    assert.equal(Number.isNaN(Date.parse(state.stages[0].closedAt)), false);
    // 资源清单：文件名/大小/过期，绝无路径。
    const row = state.resources.find((entry) => entry.filename === registered.filename);
    assert.ok(row, "the registered resource must show up by filename");
    assert.equal(typeof row.bytes, "number");
    assert.equal(typeof row.expiresAt, "string");
    assert.equal(/[\\/]/.test(row.filename), false, "a resource filename must be a bare basename");

    // HTML 页面同样无路径。
    const pageRes = await fetch(base + "/?token=" + view.urlPath.slice("/?token=".length));
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    for (const rx of NO_PATH) {
      assert.equal(rx.test(html), false, "absolute path shape leaked into the page: " + rx);
    }
  } finally {
    await node.instance.close();
    removeDir(node.stateDir);
  }
});

test("④ Origin/Referer 门：外来源 403 且不回 token，同源与无头放行", async () => {
  const node = await startInstance({ label: "origin" });
  try {
    const view = await tool(node.instance, "wg_panel");
    const port = view.port;
    const base = "http://127.0.0.1:" + port;
    const token = view.urlPath.slice("/?token=".length);
    const stateUrl = base + "/state?token=" + token;

    const foreign = await fetch(stateUrl, { headers: { origin: "https://evil.example" } });
    assert.equal(foreign.status, 403);
    assert.equal((await foreign.text()).includes(token), false, "a rejection must never echo the token");

    const sameOrigin = await fetch(stateUrl, { headers: { origin: base } });
    assert.equal(sameOrigin.status, 200);

    const noOrigin = await fetch(stateUrl);
    assert.equal(noOrigin.status, 200);

    const foreignReferer = await fetch(stateUrl, { headers: { referer: "https://evil.example/page" } });
    assert.equal(foreignReferer.status, 403);

    const sameReferer = await fetch(base + "/?token=" + token, { headers: { referer: stateUrl } });
    assert.equal(sameReferer.status, 200);
  } finally {
    await node.instance.close();
    removeDir(node.stateDir);
  }
});

test("⑤ 禁用态：wg_panel=disabled，无 panel-token 文件，log 无任何 panel 监听痕迹", async () => {
  const logLines = [];
  const node = await startInstance({ label: "disabled", panelPort: "off", logLines });
  try {
    const view = await tool(node.instance, "wg_panel");
    assert.deepEqual(view, { ok: false, reason: "disabled" });
    assert.equal(fs.existsSync(tokenFileOf(node.stateDir)), false, "a disabled panel must not write the token file");
    assert.equal(
      logLines.some((line) => line.includes("panel: http://")),
      false,
      "a disabled panel must not announce a URL: " + JSON.stringify(logLines),
    );
    assert.equal(
      logLines.some((line) => line.includes("panel unavailable")),
      false,
      "a disabled panel must not even attempt to listen",
    );
    // 工具面不受影响：wg_status 照常工作。
    const status = await tool(node.instance, "wg_status");
    assert.equal(status.ok, true);
  } finally {
    await node.instance.close();
    removeDir(node.stateDir);
  }
});

test("⑥ member 视角裁剪跟随 wg_status：成员面板只见自己名下任务与 leader 一行成员", async () => {
  const leader = await startInstance({ label: "crop-leader" });
  const memberA = await startInstance({ label: "crop-member-a" });
  const memberB = await startInstance({ label: "crop-member-b" });
  try {
    // 先各跑一次工具调用等 ready 落定（传输与面板都在 ready 链上），再读端口。
    for (const node of [leader, memberA, memberB]) {
      const settled = await tool(node.instance, "wg_status");
      assert.equal(settled.ok, true);
    }
    const leaderId = leader.instance.status().identity.instanceId;
    const aId = memberA.instance.status().identity.instanceId;
    const bId = memberB.instance.status().identity.instanceId;
    const leaderUrl = "http://127.0.0.1:" + leader.instance.status().transport.port;

    // 建组 + 两成员入组批准（同一枚码一次一烧，第二个成员取新码）。
    let code = (await tool(leader.instance, "wg_create", { projectName: "M7 裁剪" })).pairCode.code;
    for (const member of [memberA, memberB]) {
      const joined = await tool(member.instance, "wg_join", { code, endpoint: leaderUrl });
      assert.equal(joined.ok, true);
      code = (await tool(leader.instance, "wg_create", { projectName: "M7 裁剪" })).pairCode.code;
    }
    for (const id of [aId, bId]) {
      const approved = await tool(leader.instance, "wg_approve", { peerId: id });
      assert.equal(approved.ok, true);
    }
    // 派两件任务，一人一件。
    const tA = await tool(leader.instance, "wg_spawn", { peerId: aId, title: "甲的看板任务", instruction: "甲做" });
    const tB = await tool(leader.instance, "wg_spawn", { peerId: bId, title: "乙的看板任务", instruction: "乙做" });
    assert.equal(tA.ok, true);
    assert.equal(tB.ok, true);
    // leader 面板：两件都在。
    const leaderView = await tool(leader.instance, "wg_panel");
    const leaderState = await (
      await fetch("http://127.0.0.1:" + leaderView.port + "/state?token=" + leaderView.urlPath.slice("/?token=".length))
    ).json();
    const leaderTitles = leaderState.tasks.items.map((task) => task.title);
    assert.ok(leaderTitles.includes("甲的看板任务"), "the leader panel shows every task");
    assert.ok(leaderTitles.includes("乙的看板任务"), "the leader panel shows every task");

    // 成员 A 的镜像等一拍心跳（交付或 pending 补发都会落账）。
    assert.equal(
      await until(async () => (await tool(memberA.instance, "wg_status")).tasks.total >= 1),
      true,
      "member A should have pulled its task within two heartbeats",
    );
    const aView = await tool(memberA.instance, "wg_panel");
    const aBody = await (
      await fetch("http://127.0.0.1:" + aView.port + "/state?token=" + aView.urlPath.slice("/?token=".length))
    ).text();
    const aState = JSON.parse(aBody);
    assert.ok(aState.tasks.items.length >= 1, "member A sees its own task");
    for (const task of aState.tasks.items) {
      assert.equal(task.assigneePeerId, aId, "member A only sees its own tasks");
    }
    assert.equal(aBody.includes("乙的看板任务"), false, "member B's task title must not leak into A's panel");
    assert.equal(aBody.includes(bId), false, "member B's id must not leak into A's panel");
    // 成员表的裁剪跟随 wg_status：A 的面板里只有 leader 一行。
    assert.equal(aState.workGroup.members.length, 1);
    assert.equal(aState.workGroup.members[0].peerId, leaderId);
  } finally {
    await leader.instance.close();
    await memberA.instance.close();
    await memberB.instance.close();
    removeDir(leader.stateDir);
    removeDir(memberA.stateDir);
    removeDir(memberB.stateDir);
  }
});

test("⑦ close() 后端口释放：net.connect 先通后拒，wg_panel 转 ok:false", async () => {
  const node = await startInstance({ label: "close" });
  try {
    const view = await tool(node.instance, "wg_panel");
    const port = view.port;
    assert.equal(await probe(port), true, "the panel listens before close()");

    await node.instance.close();

    let released = false;
    for (let i = 0; i < 30 && !released; i += 1) {
      released = !(await probe(port));
      if (!released) await delay(100);
    }
    assert.equal(released, true, "the panel port must be released after close()");

    const after = await tool(node.instance, "wg_panel");
    assert.equal(after.ok, false);
    assert.equal(after.reason, "closed");
  } finally {
    await node.instance.close();
    removeDir(node.stateDir);
  }
});

// --- M7 V2 写操作（PLAN §6.1 定稿，2026-12-12） -------------------------------------

/** POST 一次写请求（JSON 体，默认带对 token；payload 传字符串则原样作体）。 */
function postJson(base, token, pathname, payload, extraHeaders = {}) {
  return fetch(base + pathname + "?token=" + encodeURIComponent(token), {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

/** 面板地址 + token（token 取自 wg_panel 的 urlPath，与 stderr / panel-token 文件同源）。 */
async function panelOf(instance) {
  const view = await tool(instance, "wg_panel");
  assert.equal(view.ok, true);
  return { base: "http://127.0.0.1:" + view.port, token: view.urlPath.slice("/?token=".length) };
}

/** leader 建组 + 成员入组（pending，等待批准）。 */
async function formGroup(leader, member, projectName) {
  // 先各跑一次工具调用等 ready 落定（传输与面板都在 ready 链上）。
  assert.equal((await tool(leader.instance, "wg_status")).ok, true);
  assert.equal((await tool(member.instance, "wg_status")).ok, true);
  const leaderUrl = "http://127.0.0.1:" + leader.instance.status().transport.port;
  const code = (await tool(leader.instance, "wg_create", { projectName })).pairCode.code;
  const joined = await tool(member.instance, "wg_join", { code, endpoint: leaderUrl });
  assert.equal(joined.ok, true);
}

test("⑧ V2 门禁：POST 无/错 token 与跨源 Origin 403，member 与未接线动作入口一律 403，写路径 GET/未知路径 404", async () => {
  const leader = await startInstance({ label: "v2-gate-leader" });
  const member = await startInstance({ label: "v2-gate-member" });
  try {
    // 未接线动作入口（createPanelServer 没拿到 actions）：有效 token 的写请求也一律 403。
    const bareDir = tempDir("v2-gate-bare");
    const bare = createPanelServer({
      stateDir: bareDir,
      host: "127.0.0.1",
      port: 0,
      log: () => {},
      buildState: () => ({ ok: true }),
    });
    try {
      const { port } = await bare.listen();
      const res = await fetch(`http://127.0.0.1:${port}/approve?token=${bare.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(res.status, 403, "a panel without an action table must not mount any write route");
      assert.equal((await res.text()).includes(bare.token), false);
    } finally {
      await bare.close();
      removeDir(bareDir);
    }

    await formGroup(leader, member, "M7 V2 门禁");
    const { base, token } = await panelOf(leader.instance);
    const memberPanel = await panelOf(member.instance);

    // POST 与读面同一道 token 门：无 / 错 token 一律 403。
    let res = await fetch(base + "/spawn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 403);
    res = await postJson(base, "deadbeef", "/spawn", {});
    assert.equal(res.status, 403);

    // 跨源 Origin 的 POST 同样 403，且不回显 token。
    res = await postJson(base, token, "/spawn", {}, { origin: "https://evil.example" });
    assert.equal(res.status, 403);
    assert.equal((await res.text()).includes(token), false);

    // member 角色面板：写端点未挂载，任何写请求一律 403（服务端兜底，与 token 无关）。
    res = await postJson(memberPanel.base, memberPanel.token, "/approve", { peerId: "x" });
    assert.equal(res.status, 403);
    res = await postJson(memberPanel.base, memberPanel.token, "/spawn", { peerId: "x", title: "t", instruction: "i" });
    assert.equal(res.status, 403);
    res = await postJson(memberPanel.base, memberPanel.token, "/interrupt", { peerId: "x", taskId: "task-1" });
    assert.equal(res.status, 403);
    res = await postJson(memberPanel.base, memberPanel.token, "/disband", { confirm: "x" });
    assert.equal(res.status, 403);

    // 写路径只收 POST：GET 一律 404；未知写路径 404。
    res = await fetch(base + "/spawn?token=" + encodeURIComponent(token));
    assert.equal(res.status, 404);
    res = await postJson(base, token, "/nope", {});
    assert.equal(res.status, 404);
  } finally {
    await leader.instance.close();
    await member.instance.close();
    removeDir(leader.stateDir);
    removeDir(member.stateDir);
  }
});

test("⑨ V2 approve：pending 成员 → ok 且成员转 active；未知 peerId → 工具面 unknown-member 原样", async () => {
  const leader = await startInstance({ label: "v2-approve-leader" });
  const member = await startInstance({ label: "v2-approve-member" });
  try {
    await formGroup(leader, member, "M7 V2 批准");
    const { base, token } = await panelOf(leader.instance);
    const memberId = member.instance.status().identity.instanceId;

    const before = await tool(leader.instance, "wg_status");
    assert.equal(before.workGroup.members[0].peerId, memberId);
    assert.equal(before.workGroup.members[0].status, "pending");

    const res = await postJson(base, token, "/approve", { peerId: memberId });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, peerId: memberId });

    const after = await tool(leader.instance, "wg_status");
    assert.equal(after.workGroup.members[0].status, "active", "approval must land in the same member table the tool face reads");

    // 不存在的 peerId：工具面错误码原样透传，不吞不改。
    const ghost = await postJson(base, token, "/approve", { peerId: "ghost-peer" });
    assert.equal(ghost.status, 200);
    assert.deepEqual(await ghost.json(), { ok: false, error: "unknown-member" });
  } finally {
    await leader.instance.close();
    await member.instance.close();
    removeDir(leader.stateDir);
    removeDir(member.stateDir);
  }
});

test("⑩ V2 spawn：正常 → ok 且任务账本出现任务；白名单外模型 → model-not-allowed 且不建任务；体超 16KiB → 400", async () => {
  const leader = await startInstance({ label: "v2-spawn-leader" });
  const member = await startInstance({ label: "v2-spawn-member" });
  try {
    await formGroup(leader, member, "M7 V2 派工");
    const { base, token } = await panelOf(leader.instance);
    const memberId = member.instance.status().identity.instanceId;

    const res = await postJson(base, token, "/spawn", { peerId: memberId, title: "面板派工", instruction: "做起来" });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.match(out.taskId, /^[0-9a-zA-Z._:-]{4,128}$/);

    // 任务账本里真的有这件任务（面板派工与 wg_spawn 同一条路）。
    const status = await tool(leader.instance, "wg_status");
    assert.ok(
      status.tasks.items.some((task) => task.taskId === out.taskId && task.title === "面板派工"),
      "the spawned task must be in the ledger",
    );

    // 白名单外的模型：错误码继承自 wg_spawn 的 leader 预检，且一条任务都不建。
    const touched = leader.instance.context().workGroup.touch(memberId, {
      wakeModels: ["fake/model-a", "fake/model-b"],
    });
    assert.ok(touched, "the heartbeat-equivalent whitelist broadcast must land on the member record");
    const before = (await tool(leader.instance, "wg_status")).tasks.total;
    const refused = await postJson(base, token, "/spawn", {
      peerId: memberId,
      title: "越权模型",
      instruction: "不该建",
      model: "fake/model-c",
    });
    assert.equal(refused.status, 200);
    assert.deepEqual(await refused.json(), { ok: false, error: "model-not-allowed" });
    assert.equal(
      (await tool(leader.instance, "wg_status")).tasks.total,
      before,
      "a refused spawn must not create a task",
    );

    // 体超 16 KiB：整包拒绝 400。
    const huge = await postJson(base, token, "/spawn", {
      peerId: memberId,
      title: "大包",
      instruction: "x".repeat(20000),
    });
    assert.equal(huge.status, 400);
  } finally {
    await leader.instance.close();
    await member.instance.close();
    removeDir(leader.stateDir);
    removeDir(member.stateDir);
  }
});

test("⑪ V2 interrupt：账本内任务 → ok 且转 interrupted；不存在 taskId → 工具面 unknown-task 原样", async () => {
  const leader = await startInstance({ label: "v2-interrupt-leader" });
  const member = await startInstance({ label: "v2-interrupt-member" });
  try {
    await formGroup(leader, member, "M7 V2 打断");
    const { base, token } = await panelOf(leader.instance);
    const memberId = member.instance.status().identity.instanceId;

    // 工具面派一件任务，面板负责打断（任务归属校验继承自工具面）。
    const spawned = await tool(leader.instance, "wg_spawn", { peerId: memberId, title: "等打断", instruction: "做" });
    assert.equal(spawned.ok, true);
    const taskId = spawned.task.taskId;

    const res = await postJson(base, token, "/interrupt", { peerId: memberId, taskId });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.equal(out.taskId, taskId);
    assert.equal(out.status, "interrupted");
    const view = await tool(leader.instance, "wg_status");
    assert.equal(view.tasks.items.find((task) => task.taskId === taskId)?.status, "interrupted");

    // 不存在的 taskId：工具面错误码原样透传。
    const ghost = await postJson(base, token, "/interrupt", { peerId: memberId, taskId: "ghost-task" });
    assert.equal(ghost.status, 200);
    assert.deepEqual(await ghost.json(), { ok: false, error: "unknown-task" });
  } finally {
    await leader.instance.close();
    await member.instance.close();
    removeDir(leader.stateDir);
    removeDir(member.stateDir);
  }
});

test("⑫ V2 disband：confirm=组名 → ok；confirm 缺失/不符 → 400；解散后写端点随角色摘除（403）", async () => {
  const leader = await startInstance({ label: "v2-disband-leader" });
  const member = await startInstance({ label: "v2-disband-member" });
  try {
    await formGroup(leader, member, "M7 V2 解散");
    const { base, token } = await panelOf(leader.instance);

    // confirm 缺失 / 不符：一律 400，连工具面都不碰。
    let res = await postJson(base, token, "/disband", {});
    assert.equal(res.status, 400);
    res = await postJson(base, token, "/disband", { confirm: "不是组名" });
    assert.equal(res.status, 400);
    res = await postJson(base, token, "/disband", { confirm: "M7 V2 解散组" });
    assert.equal(res.status, 400);

    // confirm = 组名：解散成功，在线成员收到通知。
    res = await postJson(base, token, "/disband", { confirm: "M7 V2 解散" });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.equal(out.disbanded, true);
    assert.equal(typeof out.workGroupId, "string");

    // 解散后角色没了 → 写端点摘除：再来的写请求一律 403。
    const after = await postJson(base, token, "/approve", { peerId: "x" });
    assert.equal(after.status, 403);

    // 成员侧收到解散通知：wg.json 已清，只留一行 lastDisbanded。
    const memberView = await tool(member.instance, "wg_status");
    assert.equal(memberView.identity.role, "unassigned");
    assert.equal(memberView.workGroup.members.length, 0);
    assert.ok(memberView.workGroup.lastDisbanded, "the member must keep the one-line disband record");
  } finally {
    await leader.instance.close();
    await member.instance.close();
    removeDir(leader.stateDir);
    removeDir(member.stateDir);
  }
});

// --- M13 面板波（PLAN §6.7 §10）：看板支持「看哪个组」 ---------------------------------
// ⑬ /state：?group= 非空 → buildState({group})（去首尾空白）；缺省/空串/纯空白 → 零参数调用；
// ⑭ 写端点：body.group 非空 → actions(该值)，否则 actions(null)；body 原样进动作；普通表照常；
//    所选组没有动作表 → 403（成员组没有写面在服务端的对应物）；
// ⑮ 解散确认按所选组：confirm 必须等于 actions(selector).projectName（所选组的名字）；
// ⑯ 界面：多组页头渲染组切换块（组名+角色+查看中高亮），组名/选择器进 HTML 一律转义；
//    单组页面不出现任何组切换标记（与现状逐字一致）；
// ⑰ 实例级端到端：双组领导的面板按 ?group= 看第二组；解散体带 group 作用于第二组且第一组原样。

import { WG_FILE_NAME } from "../lib/workgroup.mjs";

/** 抽出页面里服务端渲染的组切换按钮（class 以 group-tab 开头的 <button>，M13）。 */
function tabsOf(html) {
  return html.match(/<button type="button" class="group-tab[^"]*"[^>]*>[\s\S]*?<\/button>/g) ?? [];
}

test("⑬ M13 /state：?group= 非空 → buildState({group})（去首尾空白）；缺省/空串/纯空白 → 零参数调用", async () => {
  const stateDir = tempDir("m13-state-query");
  const calls = [];
  const panel = createPanelServer({
    stateDir,
    host: "127.0.0.1",
    port: 0,
    log: () => {},
    buildState: function () {
      calls.push({ argc: arguments.length, first: arguments[0] });
      return { ok: true };
    },
  });
  try {
    const { port } = await panel.listen();
    const base = "http://127.0.0.1:" + port;

    // 非空选择器：原值转发（一个参数）。
    let res = await fetch(`${base}/state?token=${panel.token}&group=g-1`);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].argc, 1, "a non-empty ?group= must reach buildState as exactly one argument");
    assert.deepEqual(calls[0].first, { group: "g-1" });

    // 首尾空白去掉再转发（实例侧的解析器就是这么吃选择器的）。
    res = await fetch(`${base}/state?token=${panel.token}&group=${encodeURIComponent("  g-2  ")}`);
    assert.equal(res.status, 200);
    assert.deepEqual(calls[1].first, { group: "g-2" });

    // 不带参数：零参数调用 —— 既有用例钉着的调用形状。
    res = await fetch(`${base}/state?token=${panel.token}`);
    assert.equal(res.status, 200);
    assert.equal(calls[2].argc, 0, "no ?group= keeps the historical zero-argument buildState() call");
    assert.deepEqual(JSON.parse(await res.text()), { ok: true }, "payload 仍是 buildState 的返回值");

    // group= 空串 / 纯空白：等同没有参数 → 零参数。
    res = await fetch(`${base}/state?token=${panel.token}&group=`);
    assert.equal(res.status, 200);
    res = await fetch(`${base}/state?token=${panel.token}&group=${encodeURIComponent("   ")}`);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 5);
    assert.equal(calls[3].argc, 0);
    assert.equal(calls[4].argc, 0);
  } finally {
    await panel.close();
    removeDir(stateDir);
  }
});

test("⑭ M13 写端点：body.group 非空 → actions(该值)，否则 actions(null)；body 原样进动作；普通表照常", async () => {
  // 函数型 actions：按选择器给表（未知选择器 → null，该组没有写面）；动作把 (selector, body) 记下来。
  const seen = [];
  const tableFor = (selector) => ({
    projectName: "M13 选择器组",
    approve: (body) => {
      seen.push({ selector, name: "approve", body });
      return { status: 200, payload: { ok: true, peerId: body?.peerId ?? null } };
    },
    spawn: (body) => {
      seen.push({ selector, name: "spawn", body });
      return { status: 200, payload: { ok: true } };
    },
    interrupt: (body) => {
      seen.push({ selector, name: "interrupt", body });
      return { status: 200, payload: { ok: true } };
    },
    disband: (body) => {
      seen.push({ selector, name: "disband", body });
      return { status: 200, payload: { ok: true, disbanded: true } };
    },
  });
  const fnDir = tempDir("m13-write-fn");
  const panel = createPanelServer({
    stateDir: fnDir,
    host: "127.0.0.1",
    port: 0,
    log: () => {},
    buildState: () => ({ ok: true }),
    actions: (selector) => (selector === "ghost" ? null : tableFor(selector)),
  });
  try {
    const { port } = await panel.listen();
    const base = "http://127.0.0.1:" + port;

    // body.group 非空：actions 收到去掉首尾空白的选择器；请求体原样进动作（group 也在里面）。
    let res = await postJson(base, panel.token, "/approve", { peerId: "p1", group: "  g-1  " });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, peerId: "p1" });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].selector, "g-1");
    assert.deepEqual(seen[0].body, { peerId: "p1", group: "  g-1  " }, "请求体原样传给动作（实例侧自己从 body.group 取）");

    // 不带 group → actions(null)。
    res = await postJson(base, panel.token, "/approve", { peerId: "p2" });
    assert.equal(res.status, 200);
    assert.equal(seen[1].selector, null);

    // 空串 / 纯空白 / 非字符串的 group：等同没带 → actions(null)。
    res = await postJson(base, panel.token, "/approve", { peerId: "p3", group: "" });
    assert.equal(res.status, 200);
    res = await postJson(base, panel.token, "/approve", { peerId: "p4", group: "   " });
    assert.equal(res.status, 200);
    res = await postJson(base, panel.token, "/approve", { peerId: "p5", group: 42 });
    assert.equal(res.status, 200);
    assert.equal(seen.length, 5);
    assert.equal(seen[2].selector, null);
    assert.equal(seen[3].selector, null);
    assert.equal(seen[4].selector, null);

    // 所选组没有动作表：403 —— 写面的挂载跟随所选组（成员组没有写面在服务端的对应物）。
    res = await postJson(base, panel.token, "/approve", { peerId: "p6", group: "ghost" });
    assert.equal(res.status, 403);
    assert.equal((await res.text()).includes(panel.token), false);
    assert.equal(seen.length, 5, "被 403 挡下的请求一个字节都不进动作面");
  } finally {
    await panel.close();
    removeDir(fnDir);
  }

  // 普通表照常工作：选择器被忽略，body 原样进动作。
  const plainBodies = [];
  const plainDir = tempDir("m13-write-plain");
  const plain = createPanelServer({
    stateDir: plainDir,
    host: "127.0.0.1",
    port: 0,
    log: () => {},
    buildState: () => ({ ok: true }),
    actions: {
      projectName: "M13 普通表组",
      approve: (body) => {
        plainBodies.push(body);
        return { status: 200, payload: { ok: true, got: body } };
      },
      spawn: () => ({ status: 200, payload: { ok: true } }),
      interrupt: () => ({ status: 200, payload: { ok: true } }),
      disband: () => ({ status: 200, payload: { ok: true, disbanded: true } }),
    },
  });
  try {
    const { port } = await plain.listen();
    const res = await postJson(`http://127.0.0.1:${port}`, plain.token, "/approve", { peerId: "p7", group: "g-9" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, got: { peerId: "p7", group: "g-9" } });
    assert.deepEqual(plainBodies[0], { peerId: "p7", group: "g-9" });
  } finally {
    await plain.close();
    removeDir(plainDir);
  }
});

test("⑮ M13 解散确认按所选组：confirm 必须等于 actions(selector).projectName，拿别组的名字不行", async () => {
  const disbanded = [];
  const tables = {
    "g-1": {
      projectName: "甲组",
      disband: () => {
        disbanded.push("g-1");
        return { status: 200, payload: { ok: true, disbanded: true, workGroupId: "g-1" } };
      },
    },
    "g-2": {
      projectName: "乙组",
      disband: () => {
        disbanded.push("g-2");
        return { status: 200, payload: { ok: true, disbanded: true, workGroupId: "g-2" } };
      },
    },
  };
  const stateDir = tempDir("m13-disband");
  const panel = createPanelServer({
    stateDir,
    host: "127.0.0.1",
    port: 0,
    log: () => {},
    buildState: () => ({ ok: true }),
    actions: (selector) => tables[selector] ?? null,
  });
  try {
    const { port } = await panel.listen();
    const base = "http://127.0.0.1:" + port;

    // 所选组（g-2）的表：confirm=乙组 → 200，动作真跑了。
    let res = await postJson(base, panel.token, "/disband", { confirm: "乙组", group: "g-2" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, disbanded: true, workGroupId: "g-2" });
    assert.deepEqual(disbanded, ["g-2"]);

    // confirm 拿的是另一组（甲组）的名字：与所选组的名字不符 → 400，动作不碰。
    res = await postJson(base, panel.token, "/disband", { confirm: "甲组", group: "g-2" });
    assert.equal(res.status, 400);
    assert.equal(await res.text(), "confirm-mismatch");

    // confirm 缺失：一律 400。
    res = await postJson(base, panel.token, "/disband", { group: "g-2" });
    assert.equal(res.status, 400);

    // 换所选组（g-1）：confirm=甲组 → 200。
    res = await postJson(base, panel.token, "/disband", { confirm: "甲组", group: "g-1" });
    assert.equal(res.status, 200);
    assert.deepEqual(disbanded, ["g-2", "g-1"]);

    // 不带 group → actions(null) → 没有表 → 403（该选择器没有写面），动作不碰。
    res = await postJson(base, panel.token, "/disband", { confirm: "乙组" });
    assert.equal(res.status, 403);

    // 未知选择器 → 没有表 → 403。
    res = await postJson(base, panel.token, "/disband", { confirm: "乙组", group: "zzzz" });
    assert.equal(res.status, 403);
    assert.deepEqual(disbanded, ["g-2", "g-1"], "被拒的解散一个都没落到动作面");
  } finally {
    await panel.close();
    removeDir(stateDir);
  }
});

test("⑯ M13 界面：多组页头渲染组切换块（组名+角色+查看中高亮），组名/选择器进 HTML 一律转义；单组页面无任何切换标记", async () => {
  const stateDir = tempDir("m13-ui");
  let state = null; // buildState 每次现读，各阶段换形状
  const panel = createPanelServer({
    stateDir,
    host: "127.0.0.1",
    port: 0,
    log: () => {},
    buildState: () => state,
  });
  try {
    const { port } = await panel.listen();
    const base = "http://127.0.0.1:" + port;

    const cleanRows = [
      { group: "primary", name: "甲组", role: "leader", current: true, members: 2, tasks: 3 },
      { group: "g-1", name: "乙组", role: "member", current: false, members: 1, tasks: 0 },
    ];
    const multiState = (rows) => ({
      ok: true,
      identity: { role: "leader", instanceId: "0123456789abcdef" },
      workGroup: { projectName: "甲组", members: [] },
      tasks: { items: [], byStatus: {} },
      groups: rows,
      current: "primary",
    });
    const singleState = () => ({
      ok: true,
      identity: { role: "leader", instanceId: "0123456789abcdef" },
      workGroup: { projectName: "甲组", members: [] },
      tasks: { items: [], byStatus: {} },
    });

    // 多组、缺省：切换块渲染在页头，两枚按钮（组名+角色），当前组那枚带高亮。
    state = multiState(cleanRows);
    let html = await (await fetch(`${base}/?token=${panel.token}`)).text();
    assert.ok(html.includes('class="group-tabs"'), "multi-group page renders the switcher block");
    assert.ok(
      html.indexOf('class="group-tabs"') < html.indexOf("</header>"),
      "切换块渲染在页头（</header> 之前）",
    );
    let tabs = tabsOf(html);
    assert.equal(tabs.length, 2);
    assert.ok(tabs[0].includes("甲组") && tabs[0].includes("group-tab-viewed"), "缺省查看当前组 → 高亮在它那枚");
    assert.ok(tabs[0].includes("leader") && tabs[1].includes("member"), "每枚按钮都带角色标注");
    assert.ok(!tabs[1].includes("group-tab-viewed"), "没在查看的不带高亮");
    assert.ok(tabs[0].includes('data-group="primary"') && tabs[1].includes('data-group="g-1"'), "按钮带着各自的 group 值");

    // ?group=g-1：高亮跟着选择器走。
    html = await (await fetch(`${base}/?token=${panel.token}&group=g-1`)).text();
    tabs = tabsOf(html);
    assert.equal(tabs.length, 2);
    assert.ok(!tabs[0].includes("group-tab-viewed") && tabs[1].includes("group-tab-viewed"), "?group= 命中哪行高亮哪行");

    // 非法选择器塞进 ?group=：页面照常渲染、原文绝不出现，高亮兜底到当前组那枚。
    html = await (await fetch(`${base}/?token=${panel.token}&group=${encodeURIComponent("<script>alert(1)</script>")}`)).text();
    assert.equal(html.includes("<script>alert(1)</script>"), false, "非法 ?group= 原文不得进页面");
    tabs = tabsOf(html);
    assert.equal(tabs.length, 2);
    assert.ok(tabs[0].includes("group-tab-viewed"), "没命中的选择器兜底高亮当前组那枚");

    // 载荷里带 <script> 的组名与带引号的选择器：进 HTML 的只有转义后的文本。
    state = multiState([
      cleanRows[0],
      { group: 'g-2" onload=', name: "乙<script>alert(1)</script>", role: "member", current: false, members: 1, tasks: 0 },
    ]);
    html = await (await fetch(`${base}/?token=${panel.token}`)).text();
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "组名以转义后的文本出现");
    assert.equal(html.includes("<script>alert(1)</script>"), false, "组名原文不得进页面");
    assert.ok(html.includes('data-group="g-2&quot; onload="'), "选择器值按属性值转义后落进 data-group");
    assert.equal(html.includes('data-group="g-2" onload='), false, "选择器值原文不得冲出属性");

    // 单组（载荷没有 groups）：页面不出现任何组切换标记 —— 与现状逐字一致。
    state = singleState();
    html = await (await fetch(`${base}/?token=${panel.token}`)).text();
    assert.equal(html.includes("group-tab"), false, "单组页面不出现任何组切换标记（容器/按钮/高亮都没有）");
    // 只有一行 groups 也不出现（切换块只在多于一个组时渲染）。
    state = multiState([cleanRows[0]]);
    html = await (await fetch(`${base}/?token=${panel.token}&group=primary`)).text();
    assert.equal(html.includes("group-tab"), false, "只有一行 groups 也不出现切换块");
  } finally {
    await panel.close();
    removeDir(stateDir);
  }
});

test("⑰ M13 实例级端到端：双组领导的面板按 ?group= 看第二组；解散体带 group 作用于第二组且第一组原样", async () => {
  const a = await startInstance({ label: "m13-e2e-a", panelPort: 0 });
  try {
    assert.equal((await tool(a.instance, "wg_status")).ok, true);

    // 一个实例当两个组的 leader：第一组走 primary（旧路径），第二组换个名字走空槽。
    const g1 = (await tool(a.instance, "wg_create", { projectName: "M13 面板一组" })).workGroup.workGroupId;
    const created2 = await tool(a.instance, "wg_create", { projectName: "M13 面板二组" });
    assert.equal(created2.ok, true, "已在组里的实例换名建组 → 落到第二个槽位，仍是领导");
    const g2 = created2.workGroup.workGroupId;
    assert.notEqual(g2, g1);

    // wg_create 把当前组摆到了第二组；摆回第一组 —— 解散必须靠 body.group 指到第二组才成立。
    assert.equal((await tool(a.instance, "wg_use", { group: g1 })).ok, true);

    const view = await tool(a.instance, "wg_panel");
    assert.equal(view.ok, true);
    const base = "http://127.0.0.1:" + view.port;
    const token = view.urlPath.slice("/?token=".length);

    // ?group=<第二组>：载荷看的是第二组；同时多组 → groups / current 两键都在。
    const state = JSON.parse(
      await (await fetch(`${base}/state?token=${token}&group=${encodeURIComponent(g2)}`)).text(),
    );
    assert.equal(state.workGroup.workGroupId, g2);
    assert.equal(state.workGroup.projectName, "M13 面板二组");
    assert.deepEqual(
      state.groups.map((row) => [row.group, row.role, row.current]),
      [
        [g1, "leader", true],
        [g2, "leader", false],
      ],
    );

    // 页面：切换块渲染两枚按钮，?group= 命中的第二组带高亮。
    const html = await (await fetch(`${base}/?token=${token}&group=${encodeURIComponent(g2)}`)).text();
    const tabs = tabsOf(html);
    assert.equal(tabs.length, 2);
    assert.ok(tabs[0].includes(g1) && !tabs[0].includes("group-tab-viewed"));
    assert.ok(tabs[1].includes(g2) && tabs[1].includes("group-tab-viewed"));

    // 解散作用于所选组：confirm 用第二组的名字、体里带 group → 第二组被解散。
    const res = await postJson(base, token, "/disband", { confirm: "M13 面板二组", group: g2 });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.equal(out.disbanded, true);
    assert.equal(out.workGroupId, g2);

    // 第二组的槽位清场；第一组原样还在（账本、角色、id 都不动）。
    assert.equal(
      fs.existsSync(path.join(a.stateDir, "groups", "g-1", WG_FILE_NAME)),
      false,
      "第二组的槽位文件已清",
    );
    const gone = await tool(a.instance, "wg_status", { group: g2 });
    assert.equal(gone.ok, false);
    assert.equal(gone.code, "unknown-group", "第二组真的没了");
    const first = await tool(a.instance, "wg_status", { group: g1 });
    assert.equal(first.ok, true);
    assert.equal(first.workGroup.workGroupId, g1);
    assert.equal(first.workGroup.projectName, "M13 面板一组");
    assert.equal(first.workGroup.role, "leader");
    // 默认调用域的当前组仍是第一组：不带 group 的 /state 看到的还是它。
    const defaultState = JSON.parse(await (await fetch(`${base}/state?token=${token}`)).text());
    assert.equal(defaultState.workGroup.workGroupId, g1);
  } finally {
    await a.instance.close();
    removeDir(a.stateDir);
  }
});
