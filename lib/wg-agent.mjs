// Member heartbeat loop (PLAN §3.2 保活口径：2 秒一次，leader 侧 6 秒没收到判离线).
// The interval and the clock are injectable so tests never wait 2 real seconds.

import { HEARTBEAT_INTERVAL_MS } from "./workgroup.mjs";

export function createHeartbeatAgent({
  send,
  intervalMs = HEARTBEAT_INTERVAL_MS,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  log = () => {},
} = {}) {
  if (typeof send !== "function") throw new TypeError("heartbeat agent needs a send function");
  let timer = null;
  let inFlight = false;

  async function beat() {
    if (inFlight) return { skipped: "in-flight" };
    inFlight = true;
    try {
      return await send();
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (timer !== null) return false;
    timer = setIntervalImpl(() => {
      beat().catch((err) => log(`heartbeat failed: ${err?.message ?? String(err)}`));
    }, intervalMs);
    timer?.unref?.();
    return true;
  }

  function stop() {
    if (timer === null) return false;
    clearIntervalImpl(timer);
    timer = null;
    return true;
  }

  return {
    start,
    stop,
    beat,
    intervalMs,
    get running() {
      return timer !== null;
    },
  };
}
