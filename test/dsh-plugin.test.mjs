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
// The logger collects its lines so a test can assert on what apply() logged.
function fakeCtx() {
  const registered = [];
  const disposers = [];
  const logs = [];
  const ctx = {
    logger: {
      info(line) {
        logs.push(String(line));
      },
    },
    tools: {
      register(tool) {
        registered.push(tool);
      },
    },
    effect(fn) {
      disposers.push(fn());
    },
  };
  return { ctx, registered, disposers, logs };
}

/**
 * A stub instance for the overrides.createInstance seam: apply() derives the spec from the
 * config and hands it here, so a test observes exactly what would reach the real factory
 * (panelPort included) without binding a port or touching a stateDir.
 */
function stubCreateInstance(seen) {
  return function createInstance(spec) {
    seen.push(spec);
    let closed = false;
    return {
      status() {
        return {
          identity: null,
          transport: { listening: false, reason: closed ? "closed" : "stub" },
          wake: { enabled: false },
        };
      },
      async callTool(name) {
        return { content: [{ type: "text", text: JSON.stringify({ ok: false, stub: name }) }] };
      },
      async close() {
        closed = true;
      },
    };
  };
}

/**
 * Same seam as stubCreateInstance, but callTool records how it was called — argument count
 * included — so a test can assert the exact call shape that left the plugin (M13: whether the
 * caller's session id traveled as the third { session } argument). Each instance's calls land
 * as one array in `sink`, in creation order.
 */
function recordingCreateInstance(sink, callToolImpl) {
  return function createInstance() {
    let closed = false;
    const calls = [];
    sink.push(calls);
    return {
      status() {
        return {
          identity: null,
          transport: { listening: false, reason: closed ? "closed" : "stub" },
          wake: { enabled: false },
        };
      },
      async callTool(...argv) {
        calls.push({ name: argv[0], args: argv[1], scope: argv[2], argc: argv.length });
        if (callToolImpl) return callToolImpl(...argv);
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, stub: argv[0] }) }] };
      },
      async close() {
        closed = true;
      },
    };
  };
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

/** TCP connect probe: true = something is listening on that port. */
function probe(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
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
    // A2 finalized wg_status with the shared optional group selector (M13 multi-group, PLAN 6.7):
    // pin the projected shape literally — object-rooted, exactly one property "group" (string,
    // description travels as an annotation), and no required list at all.
    const statusParams = toolNamed(registered, "wg_status").parameters;
    assert.equal(statusParams.type, "object");
    assert.deepEqual(Object.keys(statusParams.properties), ["group"]);
    assert.equal(statusParams.properties.group.type, "string");
    assert.equal(statusParams.required, undefined, "group is optional: wg_status pins no required list");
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

test("⑥ the DSH face's panel port is OS-assigned: wg_panel listens on a port that is not 7780", async () => {
  const stateDir = tempStateDir("panel");
  const { ctx, registered, disposers } = fakeCtx();
  try {
    await apply(ctx, { port: 0, host: "127.0.0.1", stateDir });
    const panel = toolNamed(registered, "wg_panel");

    // The plugin must not grab the ZCode face's default panel port (7780): two clients running
    // at once would silently fight over one panel. panelPort: 0 lets the OS pick, so wg_panel
    // reports the real bound port and the plugin never yields to the other face.
    const view = JSON.parse((await panel.execute({})).text);
    assert.equal(view.ok, true);
    assert.equal(view.listening, true, "the DSH panel must be up, not silently yielding to 7780");
    assert.equal(Number.isInteger(view.port), true);
    assert.equal(view.port > 0, true, "wg_panel reports the actual bound port, not the 0 request");
    assert.notEqual(view.port, 7780, "the DSH panel must never collide with the ZCode face's default");
    assert.equal(typeof view.urlPath, "string");
    assert.match(view.urlPath, /^\/\?token=/);

    // The reported port is genuinely bound: a TCP connect to it is accepted.
    assert.equal(await probe(view.port), true, "something really listens on the reported panel port");

    // The plugin's single disposer tears the panel down with everything else (same pattern as ③).
    assert.equal(disposers.length, 1);
    await disposers[0]();
    const after = JSON.parse((await panel.execute({})).text);
    assert.equal(after.ok, false);
    assert.equal(after.reason, "closed");
  } finally {
    for (const dispose of disposers) await dispose();
    removeDir(stateDir);
  }
});

test("⑦ panelPort config default: apply hands createInstance panelPort 0 (OS-assigned, as M7 did)", async () => {
  const stateDir = tempStateDir("panel-default");
  const { ctx, registered, disposers, logs } = fakeCtx();
  const seen = [];
  try {
    await apply(ctx, { port: 0, host: "127.0.0.1", stateDir }, { createInstance: stubCreateInstance(seen) });

    assert.equal(seen.length, 1, "apply builds exactly one instance");
    const spec = seen[0];
    assert.equal(spec.panelPort, 0, "no config.panelPort → the 0 default (the OS picks), nothing else");
    assert.equal(spec.port, 0);
    assert.equal(spec.stateDir, stateDir);
    assert.equal(typeof spec.log, "function");
    assert.equal(spec.wake !== undefined, true, "the wake config still travels with the spec");

    // The default stays silent (nothing to explain) and the tools still register: the stub
    // instance answered the tool-face wiring exactly like the real one would.
    assert.equal(registered.map((tool) => tool.name).join(","), TOOLS.map((tool) => tool.name).join(","));
    assert.equal(logs.some((line) => line.includes("panelPort")), false, "the default logs nothing about panelPort");
  } finally {
    for (const dispose of disposers) await dispose();
    removeDir(stateDir);
  }
});

test("⑧ panelPort config: a valid number and \"off\" reach createInstance verbatim", async () => {
  const seen = [];
  const { ctx, registered, disposers, logs } = fakeCtx();
  try {
    await apply(ctx, { port: 0, host: "127.0.0.1", stateDir: tempStateDir("panel-num"), panelPort: 17890 }, {
      createInstance: stubCreateInstance(seen),
    });
    await apply(ctx, { port: 0, host: "127.0.0.1", stateDir: tempStateDir("panel-off"), panelPort: "off" }, {
      createInstance: stubCreateInstance(seen),
    });
    await apply(ctx, { port: 0, host: "127.0.0.1", stateDir: tempStateDir("panel-zero"), panelPort: 0 }, {
      createInstance: stubCreateInstance(seen),
    });

    assert.equal(seen.length, 3);
    assert.equal(seen[0].panelPort, 17890, "a positive integer = that fixed panel port");
    assert.equal(seen[1].panelPort, "off", "\"off\" = no panel at all");
    assert.equal(seen[2].panelPort, 0, "an explicit 0 stays 0 (OS-assigned), not the instance default 7780");
    assert.equal(
      logs.some((line) => line.includes("panelPort") && line.includes("not usable")),
      false,
      "usable values log nothing",
    );
    // Every apply still wired the full tool table through the stubbed instance.
    assert.equal(registered.length, TOOLS.length * 3);
  } finally {
    for (const dispose of disposers) await dispose();
  }
});

test("⑨ panelPort config unusable: falls back to 0, logs one line, the plugin still starts", async () => {
  const seen = [];
  const { ctx, registered, disposers, logs } = fakeCtx();
  const badValues = ["banana", -1, 70000, 1.5, true];
  try {
    for (const panelPort of badValues) {
      const before = logs.length;
      await apply(ctx, { port: 0, host: "127.0.0.1", stateDir: tempStateDir("panel-bad"), panelPort }, {
        createInstance: stubCreateInstance(seen),
      });
      assert.equal(seen[seen.length - 1].panelPort, 0, `panelPort ${JSON.stringify(panelPort)} falls back to 0`);
      const panelLines = logs.slice(before).filter((line) => line.includes("panelPort"));
      assert.equal(panelLines.length, 1, `exactly one explanatory line for panelPort ${JSON.stringify(panelPort)}`);
      assert.match(panelLines[0], /not usable/);
      assert.match(panelLines[0], /default 0/);
    }

    // 一个坏配置不拖垮整个插件：五次 apply 全部把完整工具表注册了出去。
    assert.equal(registered.length, TOOLS.length * badValues.length);
    assert.equal(seen.length, badValues.length);
  } finally {
    for (const dispose of disposers) await dispose();
  }
});

test("⑩ exec.agent.id present: callTool gets { session } as a third argument, first two unchanged", async () => {
  const sink = [];
  const { ctx, registered, disposers, logs } = fakeCtx();
  try {
    await apply(ctx, { port: 0, host: "127.0.0.1", stateDir: tempStateDir("session-primary") }, {
      createInstance: recordingCreateInstance(sink),
    });
    const chat = toolNamed(registered, "wg_chat");

    const out = await chat.execute({ text: "hello" }, { agent: { id: "sess-primary" } });
    assert.deepEqual(out, { text: '{"ok":true,"stub":"wg_chat"}' }, "the returned shape is unchanged");

    const calls = sink[0];
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "wg_chat", "first argument (tool name) unchanged");
    assert.deepEqual(calls[0].args, { text: "hello" }, "second argument (args) unchanged");
    assert.deepEqual(calls[0].scope, { session: "sess-primary" }, "third argument carries the caller's session id");
    assert.equal(calls[0].argc, 3, "exactly three arguments: name, args, scope");

    // agent.id wins over the session fallback when both are present.
    await chat.execute({}, { agent: { id: "sess-a", session: { id: "sess-b" } } });
    assert.equal(calls[1].argc, 3);
    assert.deepEqual(calls[1].scope, { session: "sess-a" }, "exec.agent.id is the primary source");
    assert.deepEqual(calls[1].args, {});

    // The session id never reaches the log.
    assert.equal(logs.some((line) => line.includes("sess-")), false, "session ids are not logged");
  } finally {
    for (const dispose of disposers) await dispose();
  }
});

test("⑪ only exec.agent.session.id: the fallback supplies the same third argument", async () => {
  const sink = [];
  const { ctx, registered, disposers } = fakeCtx();
  try {
    await apply(ctx, { port: 0, host: "127.0.0.1", stateDir: tempStateDir("session-fallback") }, {
      createInstance: recordingCreateInstance(sink),
    });
    const status = toolNamed(registered, "wg_status");

    await status.execute({}, { agent: { session: { id: "sess-fallback" } } });
    const calls = sink[0];
    assert.equal(calls[0].name, "wg_status");
    assert.deepEqual(calls[0].args, {});
    assert.deepEqual(calls[0].scope, { session: "sess-fallback" }, "exec.agent.session.id is used when agent.id is absent");
    assert.equal(calls[0].argc, 3);

    // agent.id present but not a string, session.id usable: the fallback still applies.
    await status.execute({}, { agent: { id: 123, session: { id: "sess-rescued" } } });
    assert.equal(calls[1].argc, 3);
    assert.deepEqual(calls[1].scope, { session: "sess-rescued" });
  } finally {
    for (const dispose of disposers) await dispose();
  }
});

test("⑫ no usable session id (exec missing/empty/frozen/non-string/empty-string): callTool keeps exactly two arguments", async () => {
  const sink = [];
  const { ctx, registered, disposers, logs } = fakeCtx();
  try {
    await apply(ctx, { port: 0, host: "127.0.0.1", stateDir: tempStateDir("session-none") }, {
      createInstance: recordingCreateInstance(sink),
    });
    const chat = toolNamed(registered, "wg_chat");

    // 1) no exec at all (a test calling execute(args) directly, as the older tests do)
    await chat.execute({ text: "a" });
    // 2) exec present but empty — frozen, to prove the plugin only ever reads it
    await chat.execute({ text: "b" }, Object.freeze({}));
    // 3) agent present without an id
    await chat.execute({ text: "c" }, { agent: {} });
    // 4) agent.id is not a string
    await chat.execute({ text: "d" }, { agent: { id: 123 } });
    // 5) empty string is not a usable id either
    await chat.execute({ text: "e" }, { agent: { id: "" } });

    const calls = sink[0];
    assert.equal(calls.length, 5);
    const sent = ["a", "b", "c", "d", "e"];
    calls.forEach((call, index) => {
      assert.equal(call.name, "wg_chat", "tool name unchanged");
      assert.deepEqual(call.args, { text: sent[index] }, "args forwarded verbatim");
      assert.equal(call.scope, undefined, "no scope object travels without a usable session id");
      assert.equal(call.argc, 2, "exactly two arguments, verbatim as before M13");
    });
    assert.equal(logs.some((line) => line.includes("sess-")), false, "no session id is logged on the fallback path either");
  } finally {
    for (const dispose of disposers) await dispose();
  }
});

test("⑬ throw and timeout paths behave exactly as before, with or without a session id", async () => {
  // Throw path: a rejecting callTool propagates the same error; the call shape follows the exec.
  {
    const sink = [];
    const { ctx, registered, disposers } = fakeCtx();
    try {
      await apply(ctx, { port: 0, host: "127.0.0.1", stateDir: tempStateDir("session-throw") }, {
        createInstance: recordingCreateInstance(sink, () => {
          throw new Error("boom");
        }),
      });
      const chat = toolNamed(registered, "wg_chat");
      await assert.rejects(chat.execute({ text: "x" }), /boom/, "no-exec rejection unchanged");
      await assert.rejects(chat.execute({ text: "x" }, { agent: { id: "sess-throw" } }), /boom/, "exec rejection unchanged");
      assert.equal(sink[0][0].argc, 2);
      assert.equal(sink[0][1].argc, 3);
    } finally {
      for (const dispose of disposers) await dispose();
    }
  }
  // Timeout path: config.toolCallTimeoutMs still cuts a hung call, and the scope traveled with it.
  {
    const sink = [];
    const { ctx, registered, disposers } = fakeCtx();
    try {
      await apply(ctx, { port: 0, host: "127.0.0.1", stateDir: tempStateDir("session-timeout"), toolCallTimeoutMs: 25 }, {
        createInstance: recordingCreateInstance(sink, () => new Promise(() => {})),
      });
      const chat = toolNamed(registered, "wg_chat");
      await assert.rejects(chat.execute({ text: "y" }, { agent: { id: "sess-hang" } }), /timed out after 25ms/);
      assert.equal(sink[0][0].argc, 3);
      assert.deepEqual(sink[0][0].scope, { session: "sess-hang" }, "the scope still traveled with the hung call");
    } finally {
      for (const dispose of disposers) await dispose();
    }
  }
});
