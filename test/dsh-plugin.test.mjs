// The DSH face of lan-peer-mcp: a fake ctx drives lib/dsh-plugin.mjs's apply(), and every
// assertion here is about the contract the MCP face already has — same tool names, same text,
// same transport-unavailable semantics — reached through ctx.tools.register instead of stdio.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { DEFAULT_DSH_PORT, apply, inject, name } from "../lib/dsh-plugin.mjs";
import { createInstance } from "../lib/instance.mjs";
import { TOOLS } from "../mcp/protocol.mjs";

function tempStateDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-dsh-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

// The two services apply() is allowed to touch: tools.register and effect. Nothing else.
function fakeCtx() {
  const registered = [];
  const disposers = [];
  const ctx = {
    logger: { info() {} },
    tools: {
      register(tool) {
        registered.push(tool);
      },
    },
    effect(fn) {
      disposers.push(fn());
    },
  };
  return { ctx, registered, disposers };
}

async function listenOnce(port) {
  const server = net.createServer(() => {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(() => resolve()));
}

async function freePort() {
  const server = await listenOnce(0);
  const port = server.address().port;
  await closeServer(server);
  return port;
}

function toolNamed(registered, toolName) {
  const tool = registered.find((entry) => entry.name === toolName);
  assert.ok(tool, "tool " + toolName + " must be registered");
  return tool;
}

test("① apply registers exactly the MCP tool table, in the DSH tool shape", async () => {
  const stateDir = tempStateDir("names");
  const { ctx, registered, disposers } = fakeCtx();
  try {
    assert.equal(name, "lan-peer-mcp");
    assert.deepEqual(inject, ["tools"]);
    assert.equal(typeof DEFAULT_DSH_PORT, "number");

    await apply(ctx, { port: 0, host: "127.0.0.1", stateDir });

    assert.deepEqual(
      registered.map((tool) => tool.name),
      TOOLS.map((tool) => tool.name),
      "the DSH face must expose exactly the MCP tool table, in order",
    );

    for (const tool of registered) {
      const mcp = TOOLS.find((entry) => entry.name === tool.name);
      assert.deepEqual(Object.keys(tool).sort(), ["description", "execute", "name", "output", "parameters"]);
      assert.equal(tool.description, mcp.description);
      assert.equal(typeof tool.execute, "function");
      // parameters: the object-rooted JSON-Schema projection ctx.tools.register consumes.
      assert.equal(tool.parameters.type, "object");
      assert.equal(typeof tool.parameters.properties, "object");
      const expectedRequired = Array.isArray(mcp.inputSchema.required) ? mcp.inputSchema.required : [];
      assert.deepEqual(tool.parameters.required ?? [], expectedRequired);
      assert.equal(JSON.stringify(tool.parameters).includes("inputSchema"), false);
      assert.equal(JSON.stringify(tool.parameters).includes("maxLength"), false, "the DSH schema subset has no maxLength");
      assert.equal(JSON.stringify(tool.parameters).includes("pattern"), false, "the DSH schema subset has no pattern");
      // output: { schema, render } — render turns the returned value into text blocks.
      assert.equal(tool.output.schema.type, "object");
      assert.equal(tool.output.schema.additionalProperties, true);
      assert.deepEqual(tool.output.schema.properties, { text: { type: "string" } });
      assert.equal(typeof tool.output.render, "function");
    }

    const chat = toolNamed(registered, "wg_chat");
    assert.deepEqual(chat.parameters, {
      type: "object",
      properties: { text: { type: "string", description: "Message body to send to the work group." } },
      required: ["text"],
    });
    assert.deepEqual(toolNamed(registered, "wg_status").parameters, { type: "object", properties: {} });
  } finally {
    for (const dispose of disposers) await dispose();
    removeDir(stateDir);
  }
});

test("② a registered tool answers the MCP text payload: wg_status carries identity", async () => {
  const stateDir = tempStateDir("status");
  const { ctx, registered, disposers } = fakeCtx();
  try {
    await apply(ctx, { port: 0, host: "127.0.0.1", stateDir });
    const status = toolNamed(registered, "wg_status");

    const out = await status.execute({});
    assert.deepEqual(Object.keys(out), ["text"]);
    assert.equal(typeof out.text, "string");
    assert.equal(out.text.includes("identity"), true);

    const parsed = JSON.parse(out.text);
    assert.equal(parsed.ok, true);
    assert.equal(typeof parsed.identity.instanceId, "string");
    assert.equal(typeof parsed.identity.runId, "string");
    assert.deepEqual(
      status.output.render({}, out),
      [{ type: "text", text: out.text }],
      "render must hand the model exactly the text the tool returned",
    );
  } finally {
    for (const dispose of disposers) await dispose();
    removeDir(stateDir);
  }
});

test("③ the effect disposer closes the instance: listener released, port bindable again", async () => {
  const stateDir = tempStateDir("close");
  const port = await freePort();
  const { ctx, registered, disposers } = fakeCtx();
  try {
    await apply(ctx, { port, host: "127.0.0.1", stateDir });
    const status = toolNamed(registered, "wg_status");
    const before = JSON.parse((await status.execute({})).text);
    assert.equal(before.transport.listening, true, "the plugin must own its port while loaded");
    assert.equal(before.transport.port, port);
    assert.equal(disposers.length, 1, "apply must install exactly one effect disposer");

    await disposers[0]();

    const after = JSON.parse((await status.execute({})).text);
    assert.equal(after.transport.listening, false, "close() must drop the tool-face listening claim");

    // The socket really is gone: the same port binds again (EADDRINUSE would prove it was not).
    const rebound = await listenOnce(port);
    await closeServer(rebound);
  } finally {
    for (const dispose of disposers) await dispose();
    removeDir(stateDir);
  }
});

test("④ a port another process holds: apply does not throw, tools still register", async () => {
  const stateDir = tempStateDir("eaddrinuse");
  const blocker = await listenOnce(0);
  const takenPort = blocker.address().port;
  const { ctx, registered, disposers } = fakeCtx();
  try {
    await apply(ctx, { port: takenPort, host: "127.0.0.1", stateDir });

    assert.deepEqual(registered.map((tool) => tool.name), TOOLS.map((tool) => tool.name));

    const status = JSON.parse((await toolNamed(registered, "wg_status").execute({})).text);
    assert.equal(status.transport.listening, false);
    assert.match(String(status.transport.reason), /EADDRINUSE/);

    // Same frozen face as the MCP server: the tool answers, it does not pretend to work.
    const created = await toolNamed(registered, "wg_create").execute({ projectName: "occupied" });
    const payload = JSON.parse(created.text);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, "transport-unavailable");
  } finally {
    for (const dispose of disposers) await dispose();
    await closeServer(blocker);
    removeDir(stateDir);
  }
});

test("⑤ the instance's own close() stops the heartbeat timer and clears the transport view", async () => {
  const stateDir = tempStateDir("instance");
  try {
    const instance = createInstance({ port: 0, host: "127.0.0.1", stateDir, log: () => {} });
    const status = await instance.callTool("wg_status", {});
    assert.equal(JSON.parse(status.content[0].text).transport.listening, true);
    assert.deepEqual(instance.status().heartbeat, { running: true });
    assert.equal(instance.status().transport.listening, true);

    await instance.close();
    await instance.close(); // idempotent

    assert.deepEqual(instance.status().heartbeat, { running: false });
    assert.equal(instance.status().transport.listening, false);
    assert.equal(instance.status().transport.reason, "closed");
  } finally {
    removeDir(stateDir);
  }
});
