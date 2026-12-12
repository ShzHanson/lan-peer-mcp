// Command line arguments for mcp/server.mjs. Pure parser: takes an argv array (the caller
// passes process.argv.slice(2)), never reads process itself, no dependency beyond node:path.
//
// Strict on purpose: a mistyped --state-dir must fail loudly instead of silently falling back
// to the default state dir — a second identity that quietly becomes another process of the
// first instance is far worse than a refused start. Unknown options, missing values,
// out-of-range ports and stray positional arguments are all errors; nothing is ever guessed.
//
// Returns exactly one of:
//   { stateDir, port, host, panelPort } — each null (flag absent) or the parsed value:
//     stateDir  resolved the same way resolveStateDir resolves LAN_PEER_MCP_STATE_DIR
//               (trim, then path.resolve; "~" is NOT expanded — the env var never expanded
//               it either; relative paths anchor at the process cwd, exactly like the env var)
//     port      integer 0..65535 (0 = let the OS pick)
//     host      non-empty trimmed string
//     panelPort integer 0..65535 or "off" (case-insensitive)
//   { help: true }      — --help / -h seen in flag position (usage goes to stderr, never stdout:
//                         stdout is the MCP frame channel)
//   { error: "reason" } — short reason; echoes option names only, never values, never paths

import path from "node:path";

const VALUE_OPTIONS = new Set(["--state-dir", "--port", "--host", "--panel-port"]);
const DECIMAL_INTEGER = /^\d+$/;

export const USAGE =
  "Usage: node mcp/server.mjs [--state-dir <dir>] [--port <0-65535>] [--host <address>] [--panel-port <0-65535|off>] [-h|--help]";

export const HELP_TEXT = `${USAGE}

Options:
  --state-dir <dir>           identity/state directory (default: LAN_PEER_MCP_STATE_DIR or ~/.lan-peer-mcp)
  --port <0-65535>            peer server port, 0 = OS-assigned (default: LAN_PEER_MCP_PORT or 7788)
  --host <address>            peer server bind address (default: LAN_PEER_MCP_HOST or 0.0.0.0)
  --panel-port <0-65535|off>  local Web panel port, 0 = OS-assigned (default: LAN_PEER_MCP_PANEL_PORT or 7780)
  -h, --help                  show this help on stderr and exit

Command line values win over environment variables, which win over the defaults above.`;

/** Digits only, 0..65535: "0" (OS-assigned) is valid; "-1", "1.5", "0x10", "" are not. */
function parsePortValue(name, raw, extra = "") {
  const text = String(raw).trim();
  if (!DECIMAL_INTEGER.test(text) || Number(text) > 65535) {
    return { error: `option ${name} must be ${extra}an integer between 0 and 65535` };
  }
  return { value: Number(text) };
}

export function parseServerArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const result = { stateDir: null, port: null, host: null, panelPort: null };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (typeof token !== "string" || token === "") {
      return { error: "unexpected positional argument" };
    }
    if (token === "--help" || token === "-h") return { help: true };
    if (!token.startsWith("--")) {
      // A bare word is a stray positional; any other single-dash token is an unknown flag.
      return token.startsWith("-")
        ? { error: `unknown option: ${token}` }
        : { error: "unexpected positional argument" };
    }

    const eq = token.indexOf("=");
    const name = eq === -1 ? token : token.slice(0, eq);
    const attached = eq === -1 ? undefined : token.slice(eq + 1);
    if (!VALUE_OPTIONS.has(name)) return { error: `unknown option: ${name}` };

    let raw;
    if (attached !== undefined) {
      raw = attached;
    } else {
      // A flag-looking next token is never swallowed as a value: "--state-dir --port 0" is a
      // missing value, not a directory literally named "--port". The "=value" form is the
      // escape hatch for values that genuinely start with "-".
      const next = args[i + 1];
      if (typeof next !== "string" || next === "" || next.startsWith("-")) {
        return { error: `option ${name} requires a value` };
      }
      raw = next;
      i += 1;
    }

    switch (name) {
      case "--state-dir": {
        // Same normalization as resolveStateDir over LAN_PEER_MCP_STATE_DIR (trim, path.resolve).
        const dir = raw.trim();
        if (dir === "") return { error: "option --state-dir requires a non-empty value" };
        result.stateDir = path.resolve(dir);
        break;
      }
      case "--host": {
        const host = raw.trim();
        if (host === "") return { error: "option --host requires a non-empty value" };
        result.host = host;
        break;
      }
      case "--port": {
        const parsed = parsePortValue(name, raw);
        if (parsed.error) return parsed;
        result.port = parsed.value;
        break;
      }
      case "--panel-port": {
        if (String(raw).trim().toLowerCase() === "off") {
          result.panelPort = "off";
          break;
        }
        const parsed = parsePortValue(name, raw, `"off" or `);
        if (parsed.error) return parsed;
        result.panelPort = parsed.value;
        break;
      }
    }
  }

  return result;
}
