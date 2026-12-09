// M9 · member-side wake channel #2: a ZCode app-server client (PLAN §6.3).
//
// ZCode's own architecture is "the desktop is a thin client, sessions live in the agent server".
// This module is that client's zero-dependency core: it spawns `zcode app-server --stdio`, writes
// NDJSON frames to its stdin and reads NDJSON frames from its stdout.
//
// The envelope is NOT JSON-RPC (a `jsonrpc` key is rejected by the server's zod schemas):
//   request       {"id":<id>,"method":"…","params":{…}}
//   notification  {"method":"…","params":{…}}            (no id)
//   response      {"id":<id>,"result":{…}}
//   error         {"id":<id>,"error":{"code","message","data"?}}
//
// The server also sends *its own* requests (`{"id":"server-N","method":"…","params":{…}}`) and
// waits for an answer: an unanswered `session/requestRuntimePreferences` makes `session/create`
// fail with -32022 after 15000 ms. DEFAULT_SERVER_RESULTS below is the answer set this client
// gives, discovered by probing a real process.
//
// Boundaries, same as M8: this process' stdout is the MCP frame channel and is never written here
// (the child's stdout is only parsed); zero dependencies; every failure is a structured result —
// nothing is thrown at the MCP face.

import { spawn as spawnChild } from "node:child_process";

export const APPSERVER_ARGS = ["app-server", "--stdio"];

/** Method names this client speaks (facts measured against a real app-server, not guessed). */
export const PROTOCOL = {
  storageState: "startup/storageState",
  sessionCreate: "session/create",
  sessionSubscribe: "session/subscribe",
  sessionSend: "session/send",
  sessionSetMode: "session/setMode",
  sessionStop: "session/stop",
  sessionEvent: "session/event",
  turnCompleted: "turn.completed",
  turnFailed: "turn.failed",
  requestRuntimePreferences: "session/requestRuntimePreferences",
  readReplyLanguage: "session/readReplyLanguage",
  requestPermission: "interaction/requestPermission",
};

/**
 * Answers for the server→client requests that gate a session. Shapes are the server's own zod
 * schemas (resultSchema) and are validated on the way back in, so extra keys are rejected.
 *
 * Permissions are denied on purpose: a wake client that nobody is watching must not grant a tool
 * permission to a model. The task then still ends, with the model told the tool was denied.
 */
const DEFAULT_SERVER_RESULTS = {
  [PROTOCOL.requestRuntimePreferences]: () => ({
    nativeSearchEnhancementsEnabled: false,
    toolSearchMode: "off",
    totalTokensReminderEnabled: false,
    agentAlwaysBackgroundEnabled: false,
    memoryEnabled: false,
    askUserQuestionAutoResolutionEnabled: false,
  }),
  [PROTOCOL.readReplyLanguage]: () => ({ language: null }),
  [PROTOCOL.requestPermission]: () => ({
    decision: "deny",
    reason: "headless wake client: tool permissions are never granted automatically",
  }),
};

const STDERR_KEEP_CHARS = 2000;
/** One NDJSON frame per line; written and read through this one constant. */
const NEWLINE = "\n";
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

/**
 * One app-server child process, one NDJSON stream, id-paired requests.
 *
 * @param {object} options
 * @param {string} options.node      node binary used to run the CLI bundle.
 * @param {string} options.cli       `<ZCode>/resources/glm/zcode.cjs`.
 * @param {string} options.cwd       workspace directory the server session is created in.
 * @param {object} [options.env]     child environment (already carries the provider config path).
 * @param {Function} [options.spawnImpl] injected for tests; defaults to node:child_process spawn.
 * @param {(line: string) => void} [options.log]
 * @param {(method: string, params: object) => void} [options.onNotification]
 * @param {Record<string, (params: object) => object>} [options.serverResults] extra answers.
 * @param {number} [options.requestTimeoutMs]
 */
export function createAppServerClient({
  node,
  cli,
  cwd,
  env = process.env,
  spawnImpl = spawnChild,
  log = () => {},
  onNotification = null,
  serverResults = {},
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  let child = null;
  let buffer = "";
  let nextId = 1;
  let stderr = "";
  let closed = false;
  let started = false;
  let readySeen = false;
  const pending = new Map();
  const answers = { ...DEFAULT_SERVER_RESULTS, ...serverResults };

  function settleAll(code, message) {
    for (const [id, waiter] of Array.from(pending.entries())) {
      pending.delete(id);
      if (waiter.timer !== null) clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, code, message });
    }
  }

  function emit(method, params) {
    if (method === PROTOCOL.storageState && params?.phase === "ready") readySeen = true;
    if (typeof onNotification !== "function") return;
    try {
      onNotification(method, params);
    } catch (err) {
      log(`notification handler failed: ${err?.message ?? String(err)}`);
    }
  }

  /** One frame in. Responses are paired by id; the server's own requests get an answer. */
  function handleFrame(frame) {
    if (!frame || typeof frame !== "object") return;
    const isResponse = frame.method === undefined && frame.id !== undefined;
    if (isResponse) {
      const waiter = pending.get(frame.id);
      if (!waiter) return;
      pending.delete(frame.id);
      if (waiter.timer !== null) clearTimeout(waiter.timer);
      if (frame.error) {
        waiter.resolve({
          ok: false,
          code: "rpc-error",
          remoteCode: frame.error.code,
          message: frame.error.message ?? "app-server error",
          data: frame.error.data ?? null,
        });
        return;
      }
      waiter.resolve({ ok: true, result: frame.result ?? null });
      return;
    }
    if (frame.method === undefined) return;
    if (frame.id !== undefined) {
      // Server → client request: no answer means the server waits (and the call times out).
      const answer = answers[frame.method];
      if (typeof answer === "function") {
        let result = null;
        try {
          result = answer(frame.params ?? {});
        } catch (err) {
          log(`server request ${frame.method} failed: ${err?.message ?? String(err)}`);
        }
        write({ id: frame.id, result: result ?? {} });
      } else {
        write({ id: frame.id, error: { code: -32601, message: `client does not implement ${frame.method}` } });
      }
      return;
    }
    emit(frame.method, frame.params ?? {});
  }

  function onStdout(chunk) {
    buffer += chunk;
    let index = buffer.indexOf(NEWLINE);
    while (index !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/u, "");
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf(NEWLINE);
      if (line.trim() === "") continue;
      let frame = null;
      try {
        frame = JSON.parse(line);
      } catch {
        log("app-server wrote a line that is not JSON; ignored");
        continue;
      }
      handleFrame(frame);
    }
  }

  function write(frame) {
    if (closed || child === null || !child.stdin) return false;
    try {
      child.stdin.write(JSON.stringify(frame) + NEWLINE);
      return true;
    } catch (err) {
      log(`app-server stdin write failed: ${err?.message ?? String(err)}`);
      return false;
    }
  }

  function start() {
    if (started) return { ok: true };
    started = true;
    try {
      child = spawnImpl(node, [cli, ...APPSERVER_ARGS], {
        cwd,
        env,
        // stdin stays open (it is the frame channel); stdout/stderr are only ever read here.
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      const message = err?.message ?? String(err);
      child = null;
      started = false;
      return { ok: false, code: "spawn-failed", message };
    }
    let spawnError = null;
    child.on("error", (err) => {
      spawnError = err?.message ?? String(err);
      closed = true;
      settleAll("closed", spawnError);
    });
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk) => onStdout(String(chunk)));
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-STDERR_KEEP_CHARS);
    });
    child.on("close", () => {
      closed = true;
      settleAll("closed", "app-server exited");
    });
    const failed = spawnError !== null;
    return failed ? { ok: false, code: "spawn-failed", message: spawnError } : { ok: true };
  }

  /**
   * Wait until the server says its storage is ready (startup/storageState phase:ready). It is a
   * grace period, not a gate: if nothing arrives in time we go ahead and let the next request
   * answer for itself.
   */
  function whenReady(timeoutMs = 5000) {
    if (readySeen) return Promise.resolve({ ok: true });
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const tick = setInterval(() => {
        if (readySeen || closed || Date.now() >= deadline) {
          clearInterval(tick);
          resolve({ ok: readySeen || !closed, code: readySeen ? null : closed ? "closed" : "ready-timeout" });
        }
      }, 20);
      if (typeof tick.unref === "function") tick.unref();
    });
  }

  /** @returns {Promise<{ok: true, result: unknown} | {ok: false, code: string, message?: string}>} */
  function request(method, params = {}, { timeoutMs = requestTimeoutMs } = {}) {
    if (closed || child === null) return Promise.resolve({ ok: false, code: "closed", message: "app-server is not running" });
    const id = nextId++;
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      pending.set(id, waiter);
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          pending.delete(id);
          resolve({ ok: false, code: "timeout", message: `no answer to ${method} in ${timeoutMs} ms` });
        }, timeoutMs);
        if (typeof waiter.timer.unref === "function") waiter.timer.unref();
      }
      if (!write({ id, method, params })) {
        pending.delete(id);
        if (waiter.timer !== null) clearTimeout(waiter.timer);
        resolve({ ok: false, code: "closed", message: "app-server stdin is gone" });
      }
    });
  }

  function close() {
    closed = true;
    settleAll("closed", "client closed");
    if (child === null) return;
    const doomed = child;
    child = null;
    try {
      doomed.stdin?.end?.();
    } catch {
      /* already gone */
    }
    try {
      doomed.kill?.();
    } catch {
      /* already gone */
    }
  }

  return {
    start,
    whenReady,
    request,
    close,
    stats: () => ({ started: child !== null, closed, pending: pending.size, ready: readySeen, stderrChars: stderr.length }),
    /** The child's stderr tail: a log line for the operator, never part of any tool output. */
    stderrText: () => stderr,
  };
}
