// M10 三道闸（PLAN §6.4）的前两道验收用例：
// 闸① 成员心跳广播本机白名单（wakeModels，provider/model 字符串数组）→ leader 存进成员表、
//      wg_status.workGroup.members[].wakeModels 可见；
// 闸② leader 预检：wg_spawn 显式指定模型而该成员已广播白名单时，白名单外当场 model-not-allowed
//      且**不建任务**；未广播过（旧客户端口径）跳过预检，行为与现状逐字相同。
// 第三道闸（成员唤醒时复核）在 lib/wake-runner.mjs 的 selectionFor，wake.test.mjs ⑫ 已钉死。
//
// 唤醒配置直接给 spec（wake.test.mjs 同款假 CLI），不联网、不花钱、不起真子进程。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createChatStore } from "../lib/chat-store.mjs";
import { loadIdentity } from "../lib/identity.mjs";
import { createWgRuntime } from "../lib/wg-runtime.mjs";
import { normalizeWakeModels, WAKE_MODEL_KEY_MAX_CHARS, WAKE_MODELS_MAX_ENTRIES } from "../lib/workgroup.mjs";
import { createPeerServer } from "../mcp/peer-server.mjs";
import { callTool } from "../mcp/protocol.mjs";

function tempDir(label) {
  const dir = path.join(os.tmpdir(), `lan-peer-mcp-m10-${label}-${randomUUID()}`);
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

// allowedModels() 吃的是 modelSelection 形状；对外口径永远是 modelKey() 之后的 provider/model。
const WAKE_MODELS = [
  { providerId: "bigmodel-api", modelId: "GLM-5.4" },
  { providerId: "deepseek", modelId: "deepseek-flash" },
];
const WAKE_KEYS = ["bigmodel-api/GLM-5.4", "deepseek/deepseek-flash"];
const WAKE_SPEC = {
  node: process.execPath,
  cli: "/fake/zcode.cjs",
  cwd: "/fake/workspace",
  timeoutMs: 5000,
  env: {},
};

async function startNode({ label, wake = null } = {}) {
  const stateDir = tempDir(label);
  const identity = loadIdentity({ stateDir });
  const wg = createWgRuntime({ identity, stateDir, log: () => {}, wake, wakeIntervalMs: 0 });
  const peerServer = createPeerServer({
    identity,
    peerStore: wg.peerStore,
    pairCodeStore: wg.pairCodeStore,
    workGroupStore: wg.workGroup,
    taskStore: wg.taskStore,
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
    url: `http://127.0.0.1:${addr.port}`,
    ctx: { ...wg.context(), chatStore: createChatStore({ stateDir }) },
    close: async () => {
      wg.waking.stop();
      wg.agent.stop();
      await peerServer.close();
      removeDir(stateDir);
    },
  };
  return node;
}

async function tool(node, name, args = {}) {
  const result = await Promise.resolve(callTool(name, args, node.ctx));
  const text = result.content?.[0]?.text;
  return text === undefined ? null : JSON.parse(text);
}

async function groupOf(a, b) {
  const created = await tool(a, "wg_create", { projectName: "M10 白名单" });
  await tool(b, "wg_join", { code: created.pairCode.code, endpoint: a.url });
  await tool(a, "wg_approve", { peerId: b.identity.instanceId });
}

test("① 闸1：唤醒开启的成员心跳后，leader 的 wg_status.members[].wakeModels 等于本机白名单", async () => {
  const a = await startNode({ label: "adv-a" });
  const b = await startNode({ label: "adv-b", wake: { ...WAKE_SPEC, models: WAKE_MODELS } });
  try {
    await groupOf(a, b);

    // 心跳还没发生：成员表里没有 wakeModels（缺省，不是空数组）
    const before = await tool(a, "wg_status");
    assert.equal(before.workGroup.members[0].peerId, b.identity.instanceId);
    assert.equal(before.workGroup.members[0].wakeModels, undefined, "未广播 = 字段缺省");

    const beat = await b.wg.agent.beat();
    assert.equal(beat.ok, true);

    const view = await tool(a, "wg_status");
    assert.deepEqual(
      view.workGroup.members[0].wakeModels,
      WAKE_KEYS,
      "leader 看到的就是成员本机白名单（provider/model 字符串数组）",
    );
    // 存的是清洗后的成员表（raw 落盘、read 回来都保留）：再拍一拍不增不减
    assert.deepEqual(a.wg.workGroup.raw().members[b.identity.instanceId].wakeModels, WAKE_KEYS);
    const again = await b.wg.agent.beat();
    assert.equal(again.ok, true);
    assert.deepEqual((await tool(a, "wg_status")).workGroup.members[0].wakeModels, WAKE_KEYS);

    // 成员自己的 members[] 是 leader 那一行，leader 不广播，自然没有这个字段
    const memberView = await tool(b, "wg_status");
    assert.equal(memberView.workGroup.members[0].wakeModels, undefined);
  } finally {
    await a.close();
    await b.close();
  }
});

test("② 闸2 兼容口径：从未广播的成员（旧客户端），wg_spawn 显式指定任意 model 仍建任务", async () => {
  const a = await startNode({ label: "old-a" });
  const b = await startNode({ label: "old-b" });
  try {
    await groupOf(a, b);
    // 旧客户端也心跳：体里没有 wakeModels 字段，成员表保持缺省
    const beat = await b.wg.agent.beat();
    assert.equal(beat.ok, true);
    assert.equal((await tool(a, "wg_status")).workGroup.members[0].wakeModels, undefined);

    const spawned = await tool(a, "wg_spawn", {
      peerId: b.identity.instanceId,
      title: "旧客户端",
      instruction: "随便指定一个模型也照常派工。",
      model: "totally/unknown",
    });
    assert.equal(spawned.ok, true, "预检跳过：leader 无从判断成员会不会唤醒");
    assert.equal(spawned.created, true);
    assert.equal(spawned.task.model, "totally/unknown");
    assert.equal((await tool(a, "wg_status")).tasks.total, 1);
  } finally {
    await a.close();
    await b.close();
  }
});

test("③ 闸2 拒绝：已广播成员 + 白名单外 model → model-not-allowed 且账本不新增", async () => {
  const a = await startNode({ label: "deny-a" });
  const b = await startNode({ label: "deny-b", wake: { ...WAKE_SPEC, models: WAKE_MODELS } });
  try {
    await groupOf(a, b);
    assert.equal((await b.wg.agent.beat()).ok, true);
    assert.deepEqual((await tool(a, "wg_status")).workGroup.members[0].wakeModels, WAKE_KEYS);

    // runtime 面：TaskStoreError 带 code 与 allowed（wrong-assignee 同款错误通道）
    await assert.rejects(
      () =>
        a.wg.tasks.spawn({
          peerId: b.identity.instanceId,
          title: "白名单外",
          instruction: "不该被创建。",
          model: "other/model",
        }),
      (err) => {
        assert.equal(err.code, "model-not-allowed");
        assert.deepEqual(err.allowed, WAKE_KEYS);
        return true;
      },
    );

    // MCP 面：口径跟随 wrong-assignee → -32602，正文以 model-not-allowed 开头并列出可选
    await assert.rejects(
      () =>
        callTool(
          "wg_spawn",
          { peerId: b.identity.instanceId, title: "白名单外", instruction: "不该被创建。", model: "other/model" },
          a.ctx,
        ),
      (err) => {
        assert.equal(err.name, "InvalidParamsError");
        assert.equal(err.message.startsWith("model-not-allowed:"), true);
        assert.equal(err.message.includes("deepseek/deepseek-flash"), true, "allowed 列表进正文");
        return true;
      },
    );

    // 不建任务：任务账本一条记录都没有
    assert.equal(a.wg.taskStore.list().length, 0);
    assert.equal((await tool(a, "wg_status")).tasks.total, 0);
  } finally {
    await a.close();
    await b.close();
  }
});

test("④ 闸2 放行：已广播成员 + 白名单内 model → 正常建任务", async () => {
  const a = await startNode({ label: "allow-a" });
  const b = await startNode({ label: "allow-b", wake: { ...WAKE_SPEC, models: WAKE_MODELS } });
  try {
    await groupOf(a, b);
    assert.equal((await b.wg.agent.beat()).ok, true);

    const spawned = await tool(a, "wg_spawn", {
      peerId: b.identity.instanceId,
      title: "白名单内",
      instruction: "用 deepseek 跑。",
      model: "deepseek/deepseek-flash",
    });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.created, true);
    assert.equal(spawned.delivered, true);
    assert.equal(spawned.task.model, "deepseek/deepseek-flash");
    assert.equal((await tool(a, "wg_status")).tasks.byStatus.assigned, 1);
  } finally {
    await a.close();
    await b.close();
  }
});

test("⑤ 闸2 边界：广播了空数组（唤醒开启但白名单为空）→ 显式 model 被拒；未指定模型不预检", async () => {
  const a = await startNode({ label: "empty-a" });
  const b = await startNode({ label: "empty-b", wake: { ...WAKE_SPEC, models: [] } });
  try {
    await groupOf(a, b);
    assert.equal((await b.wg.agent.beat()).ok, true);
    assert.deepEqual(
      (await tool(a, "wg_status")).workGroup.members[0].wakeModels,
      [],
      "空数组也是一次广播：唤醒开着，但什么模型都不可选",
    );

    await assert.rejects(
      () =>
        a.wg.tasks.spawn({
          peerId: b.identity.instanceId,
          title: "空白名单",
          instruction: "不该被创建。",
          model: "any/thing",
        }),
      (err) => {
        assert.equal(err.code, "model-not-allowed");
        assert.deepEqual(err.allowed, []);
        return true;
      },
    );
    assert.equal(a.wg.taskStore.list().length, 0, "被拒的派工不留账");

    // 未指定模型不走预检：行为与现状一致（能不能唤醒由第三道闸在成员侧裁决）
    const spawned = await tool(a, "wg_spawn", { peerId: b.identity.instanceId, title: "不指定", instruction: "照派。" });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.created, true);
  } finally {
    await a.close();
    await b.close();
  }
});

test("⑥ 清洗：leader 侧对超量/超长 wakeModels 截到 16 条、每条 ≤128 字符，空串与非字符串丢弃", () => {
  // 存储侧的纯函数口径（心跳带来的任何形状都走这一道）
  assert.equal(normalizeWakeModels("p/m"), null, "不是数组 = 未广播");
  assert.equal(normalizeWakeModels(null), null);
  assert.deepEqual(normalizeWakeModels([]), []);
  assert.deepEqual(normalizeWakeModels([" p/m ", "  ", 42, null, {}, "q/n"]), ["p/m", "q/n"], "trim、丢空串与非字符串");
  const twenty = Array.from({ length: 20 }, (_, i) => `p/model-${i}`);
  assert.equal(normalizeWakeModels(twenty).length, WAKE_MODELS_MAX_ENTRIES);
  assert.deepEqual(normalizeWakeModels(twenty), twenty.slice(0, 16));
  const long = "p/" + "m".repeat(300);
  const clamped = normalizeWakeModels([long])[0];
  assert.equal(clamped.length, WAKE_MODEL_KEY_MAX_CHARS);
  assert.equal(clamped, "p/" + "m".repeat(126), "超长条目截断，不整个丢掉");
});

test("⑥b 清洗上屏：成员广播 20 条（含超长一条），leader 视图只有 16 条且每条 ≤128 字符", async () => {
  const a = await startNode({ label: "clamp-a" });
  const b = await startNode({
    label: "clamp-b",
    wake: {
      ...WAKE_SPEC,
      models: [
        { providerId: "p", modelId: "m".repeat(200) },
        ...Array.from({ length: 19 }, (_, i) => ({ providerId: "q", modelId: `model-${i}` })),
      ],
    },
  });
  try {
    await groupOf(a, b);
    assert.equal((await b.wg.agent.beat()).ok, true);
    const view = await tool(a, "wg_status");
    const wakeModels = view.workGroup.members[0].wakeModels;
    assert.equal(wakeModels.length, WAKE_MODELS_MAX_ENTRIES, "超量截到 16 条");
    for (const key of wakeModels) {
      assert.equal(typeof key, "string");
      assert.equal(key.length <= WAKE_MODEL_KEY_MAX_CHARS, true, `每条 ≤128 字符，实际 ${key.length}`);
    }
    assert.equal(wakeModels[0], "p/" + "m".repeat(126), "超长那条被截断");
    assert.equal(wakeModels[15], "q/model-14", "截断后保留的是前 16 条");
  } finally {
    await a.close();
    await b.close();
  }
});
