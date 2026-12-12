// Pure MCP protocol logic: framing, envelopes, initialize result, tool table, dispatch.
// No IO here beyond the one module-load read below — mcp/server.mjs owns stdin/stdout,
// lib/identity.mjs owns the state dir, lib/chat-store.mjs owns the local jsonl log,
// lib/workgroup.mjs owns wg.json, lib/task-store.mjs owns tasks.json. Network tools return a
// Promise; callTool stays sync for the rest so a client without a transport can still use
// wg_status / wg_chat.
//
// Outward failures carry a stable code in the tool payload — { ok:false, code, message } with
// isError:true — instead of a bare -32603. The vocabulary is frozen:
// peer-unreachable | peer-refused | not-paired | invalid-code | transport-unavailable.
// Anything that is the caller's own mistake stays -32602 (the JSON-RPC error face).

import fs from "node:fs";

import { CHAT_MAX_TEXT_CHARS, ChatStoreError } from "../lib/chat-store.mjs";
import { newSecret } from "../lib/peer-auth.mjs";
import { PAIR_CODE_PATTERN } from "../lib/pair-store.mjs";
import { RESOURCE_ID_PATTERN, ResourceStoreError } from "../lib/resource-store.mjs";
import {
  TASK_ID_PATTERN,
  TASK_INSTRUCTION_MAX_CHARS,
  TASK_MODEL_MAX_CHARS,
  TASK_REPORT_MAX_CHARS,
  TASK_TITLE_MAX_CHARS,
  TaskStoreError,
} from "../lib/task-store.mjs";
import { PROJECT_NAME_MAX_CHARS, STAGE_NAME_MAX_CHARS, WorkGroupError, memberStatus } from "../lib/workgroup.mjs";
import { buildEndpoint } from "../lib/wg-client.mjs";

export const SERVER_NAME = "lan-peer-mcp";

/**
 * SERVER_VERSION 的单一来源是 package.json：历次升版只动 package.json，这里的字面量跟不上，
 * wg_status / initialize 就一直报旧版本串（真机上盘上 0.1.6、运行进程报 0.1.3 造成过误判）。
 * 模块加载时读一次，零依赖、不用 JSON import attributes（兼容性最稳）；取不到时回退字面量
 * "unknown" 并向 stderr 记一行（口径同 mcp/server.mjs 的 log，绝不进 stdout 的 JSON-RPC 流），
 * 绝不抛错阻断启动。
 */
function readPackageVersion() {
  try {
    const parsed = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    if (typeof parsed?.version === "string" && parsed.version !== "") return parsed.version;
  } catch {
    /* fall through to the fallback below */
  }
  process.stderr.write('[lan-peer-mcp] server version: package.json unreadable, reporting "unknown"\n');
  return "unknown";
}

export const SERVER_VERSION = readPackageVersion();
export const DEFAULT_PROTOCOL_VERSION = "2025-11-25";

export const ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
});

// --- framing: one JSON object per LF-terminated line ---

export function encodeFrame(message) {
  return JSON.stringify(message) + "\n";
}

export function decodeLine(rawLine) {
  const text = typeof rawLine === "string" ? rawLine.replace(/\r$/, "") : "";
  return JSON.parse(text);
}

export class LineFramer {
  constructor() {
    this.buffer = "";
  }

  push(chunk) {
    this.buffer += chunk;
    const lines = [];
    let index = this.buffer.indexOf("\n");
    while (index !== -1) {
      lines.push(this.buffer.slice(0, index).replace(/\r$/, ""));
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf("\n");
    }
    return lines;
  }

  flush() {
    const rest = this.buffer.replace(/\r$/, "");
    this.buffer = "";
    return rest === "" ? [] : [rest];
  }
}

// --- envelopes ---

export function makeResult(id, result) {
  return { jsonrpc: "2.0", id: id === undefined ? null : id, result };
}

export function makeError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error };
}

export function buildInitializeResult(protocolVersion) {
  const version =
    typeof protocolVersion === "string" && protocolVersion.length > 0
      ? protocolVersion
      : DEFAULT_PROTOCOL_VERSION;
  return {
    protocolVersion: version,
    capabilities: { tools: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  };
}

// --- tools ---

/**
 * Frozen vocabulary for the tool-payload error face. Never add a code without a M-plan ticket.
 * M4 (resource plane, A1/A3) opened five: a token can be bad, expired or spent, a resource can
 * be unknown or arrive corrupted. 资源撤销（PLAN §3.1 运期第二期定稿）opens two: only the owner
 * may revoke (not-owner), and a revoked id answers resource-revoked — "was there, taken back" —
 * distinct from resource-not-found. Caller mistakes on this plane stay -32602 (see callerFault).
 * M13 (PLAN §6.7 多组) opens two: a wg_use selector can name no group of this instance
 * (unknown-group) or name several (ambiguous-group). 运期第四批 X 波 opens one: wg_create /
 * wg_join claim an empty slot through <slotDir>/slot-claim.json — when every empty slot is
 * claimed by a live session and no new slot could be claimed either, the answer is slot-busy
 * instead of two sessions silently writing into the same slot.
 */
export const TOOL_ERROR_CODES = Object.freeze([
  "peer-unreachable",
  "peer-refused",
  "not-paired",
  "invalid-code",
  "transport-unavailable",
  "resource-not-found",
  "resource-corrupt",
  "bad-token",
  "token-expired",
  "token-reused",
  "not-owner",
  "resource-revoked",
  "unknown-group",
  "ambiguous-group",
  "slot-busy",
]);

const PEER_ID_SCHEMA = Object.freeze({
  type: "string",
  description: "instanceId of a paired peer, as reported by wg_status or the pairing exchange.",
});

const TASK_ID_SCHEMA = Object.freeze({
  type: "string",
  pattern: "^[0-9a-zA-Z._:-]{4,128}$",
  description: "Task id returned by wg_spawn; optional there, required here.",
});

/**
 * M13 (PLAN §6.7): the optional group selector shared by every tool that acts on ONE group of
 * this instance. The composition layer (lib/instance.mjs) consumes it before the tool body runs,
 * so no tool implementation ever reads it — it only travels in the advertised inputSchema.
 */
const GROUP_SCHEMA = Object.freeze({
  type: "string",
  description:
    "Optional — which work group of this instance to act on (full workGroupId, a unique prefix of it, or the group's unique project name); omit for the current group.",
});

// M14（PLAN §6.9 设计 2）：identity: "new" 只出现在 wg_create / wg_join 上 —— 在这台机器上
// 用一个全新的身份做这件事（组合层认领一个无自有身份的空槽并在槽位目录里生成新身份）。
// 路由层（lib/instance.mjs）在分发前把它剥掉，工具实现永远不读它 —— 与 group 选择器同一套缝。
const IDENTITY_SCHEMA = Object.freeze({
  type: "string",
  enum: ["new"],
  description: 'Optional "new" — do this on a brand-new identity of this machine.',
});

export const TOOLS = Object.freeze([
  Object.freeze({
    name: "wg_status",
    description:
      "Report this machine's identity in the work group: instanceId is stable for this install, runId identifies this MCP process. workGroup is null until this machine joins a group, then carries workGroupId, projectName, role and one row per member (status pending|active|offline plus lastSeenAt). On an instance that belongs to several work groups the payload also carries groups (every group of this instance) and current (the calling scope's current group). Member names may appear; filesystem paths never do.",
    inputSchema: {
      type: "object",
      properties: { group: GROUP_SCHEMA },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_groups",
    description:
      "Multi-group plane, no arguments. List every work group this instance belongs to: workGroupId, project name, role (leader|member), the identity that runs that group's slot (instanceId, name, whether it is this machine's primary identity), whether it is the calling scope's current group, member counts by status (active, pending, offline) and task counts by status. With a single group this answers exactly that one group, so nothing changes for a single-group instance. Switch the current group with wg_use; individual tools accept an optional group argument to act on another group without switching. No filesystem path is ever returned.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  }),
  Object.freeze({
    name: "wg_use",
    description:
      "Multi-group plane. Switch which work group subsequent calls in this calling scope act on by default: pass the full workGroupId, a unique prefix of it (at least 4 characters) or the group's unique project name. Returns { ok, current, workGroup }, where workGroup is the same view wg_status reports for that group; a selector that matches no group of this instance answers the structured error unknown-group, one that matches several answers ambiguous-group. wg_create and wg_join set the current group themselves; pass group:... on individual tools to act across groups without switching.",
    inputSchema: {
      type: "object",
      properties: { group: { type: "string", description: "The work group to make current: full workGroupId, a unique prefix of it (at least 4 characters), or the group's unique project name." } },
      required: ["group"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_chat",
    description:
      `Append one message to the local work group chat log and report where it landed. Local only for now: nothing is sent to other machines yet. Text is limited to ${CHAT_MAX_TEXT_CHARS} characters.`,
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          maxLength: CHAT_MAX_TEXT_CHARS,
          description: "Message body to send to the work group.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_create",
    description:
      `Leader side. Create this machine's work group (role=leader) and hand out one one-shot 6-digit pairing code with its expiry, so a member can run wg_join({ code, endpoint }). Not implemented in M2: inviting an unpaired machine, more than one group per machine, and removing a group. Pass identity: "new" to do this on a brand-new identity of this machine.`,
    inputSchema: {
      type: "object",
      properties: {
        projectName: {
          type: "string",
          maxLength: PROJECT_NAME_MAX_CHARS,
          description: "Human-readable project name for this work group.",
        },
        identity: IDENTITY_SCHEMA,
      },
      required: ["projectName"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_invite",
    description:
      "Leader side. Send POST /v1/wg/join to an already paired peer and add it to the group as pending. The member becomes active only after wg_approve. Not implemented in M2: no unpaired invite (the peer pairs first with the wg_create code), no revoke, no re-invite of an active member.",
    inputSchema: {
      type: "object",
      properties: {
        peerId: PEER_ID_SCHEMA,
        endpoint: {
          type: "string",
          description: "Optional http://host:port override when the address stored at pairing time is wrong.",
        },
        group: GROUP_SCHEMA,
      },
      required: ["peerId"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_invite_code",
    description:
      "Leader side. The optional group argument selects which work group of this instance to issue the code for (see wg_groups); omit it for the current group. Hand out a fresh one-shot 6-digit pairing code (10 minute TTL) for that work group, so a brand-new unpaired machine can still get in after creation: it runs wg_join({ code, endpoint }) with this leader's endpoint, shows up as pending, and becomes active after wg_approve — the same flow as the code wg_create returned at group creation. Only one code lives at a time for the whole instance: issuing a new one retires the previous code, and a code is burned by the first successful redeem. Leader-only: run wg_create on this machine first.",
    inputSchema: {
      type: "object",
      properties: { group: GROUP_SCHEMA },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_approve",
    description:
      "Leader side, human approval slot: move one pending member to active. A heartbeat does not approve anybody. Not implemented in M2: rejecting, kicking out or blocking a member — an unapproved member simply stays pending.",
    inputSchema: {
      type: "object",
      properties: { peerId: PEER_ID_SCHEMA, group: GROUP_SCHEMA },
      required: ["peerId"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_join",
    description:
      'Member side. With { code, endpoint } it pairs with the leader that issued that code (POST /v1/pair) and then joins (POST /v1/wg/join), recording role=member. With no arguments it reports this machine\'s current group view. M2 also accepts an invite passively (a leader\'s wg_invite turns this machine into a member); a member never creates its own group. Pass identity: "new" to do this on a brand-new identity of this machine.',
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          pattern: "^[0-9]{6}$",
          description: "The 6-digit pairing code from the leader's wg_create (one-shot, 10 minute TTL).",
        },
        endpoint: {
          type: "string",
          description: "The leader's http://host:port, used for both pairing and joining.",
        },
        identity: IDENTITY_SCHEMA,
      },
      required: [],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_spawn",
    description:
      "Leader side. Create one task and push it into a member's queue: title and instruction are the order. taskId is optional — the same taskId is the same task, a re-send never makes a second copy (change an order with wg_correct). An offline member is NOT a failure: the task is recorded as pending and delivered on that member's next heartbeat or wg_tasks, and the response says delivered=false whenever the push did not land. M3 does not create a session on the member's machine (an MCP server cannot; PLAN A2) — it queues the work for that member's own agent.",
    inputSchema: {
      type: "object",
      properties: {
        peerId: PEER_ID_SCHEMA,
        title: {
          type: "string",
          maxLength: TASK_TITLE_MAX_CHARS,
          description: "Short human-readable name for the task.",
        },
        instruction: {
          type: "string",
          maxLength: TASK_INSTRUCTION_MAX_CHARS,
          description: "What the member must do.",
        },
        taskId: {
          type: "string",
          pattern: "^[0-9a-zA-Z._:-]{4,128}$",
          description: "Optional caller-chosen task id; reusing one is the same task, not a second one.",
        },
        model: {
          type: "string",
          maxLength: TASK_MODEL_MAX_CHARS,
          description:
            "M10: which model may run this task, as \"provider/model\" (optional \"@reasoning\" suffix). The member only wakes models on its own allowlist; anything else comes back as model-not-allowed in the report.",
        },
        group: GROUP_SCHEMA,
      },
      required: ["peerId", "title", "instruction"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_interrupt",
    description:
      "Leader side. Mark one task interrupted and push that state to the member, whose queue then shows it as interrupted so its agent sees the stop order on the next wg_tasks. M3 does NOT kill a process on the other machine: this is task state plus instruction delivery only. delivered=false means the push did not land; the member picks the state up when it comes back.",
    inputSchema: {
      type: "object",
      properties: {
        peerId: PEER_ID_SCHEMA,
        taskId: TASK_ID_SCHEMA,
        reason: { type: "string", maxLength: 500, description: "Optional short reason, kept in the ledger." },
        group: GROUP_SCHEMA,
      },
      required: ["peerId", "taskId"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_correct",
    description:
      "Leader side. Append one correction to a task, reopen it as running (an interrupted task resumes) and raise attemptSeq, so the report the member already sent no longer answers for the task. Pushed to the member like wg_spawn; delivered=false means it is queued for that member's next pull.",
    inputSchema: {
      type: "object",
      properties: {
        peerId: PEER_ID_SCHEMA,
        taskId: TASK_ID_SCHEMA,
        instruction: {
          type: "string",
          maxLength: TASK_INSTRUCTION_MAX_CHARS,
          description: "The corrected instruction, appended to the task's corrections.",
        },
        group: GROUP_SCHEMA,
      },
      required: ["peerId", "taskId", "instruction"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_tasks",
    description:
      "Member side. The optional group argument selects which work group's queue to pull (see wg_groups); omit it for the current group. Pull this machine's queue from the leader and return it: tasks that are assigned, running or interrupted and still owe a report for their current attempt, at most 20, oldest first. The pull is also the delivery moment — the leader promotes work queued while this machine was offline from pending to assigned — and it re-sends any report the leader never acknowledged, deduped on (taskId, attemptSeq). On the leader it returns the ledger view of every task handed out. Filesystem paths never appear.",
    inputSchema: {
      type: "object",
      properties: { group: GROUP_SCHEMA },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_report",
    description:
      `Member side. Report one task finished: the leader stores report {at, text} and marks the task reported. Idempotent on (taskId, attemptSeq) — the same report twice answers { ok: true, duplicate: true } and writes nothing the second time. Text is limited to ${TASK_REPORT_MAX_CHARS} characters. If the leader is unreachable the report is kept locally and re-sent on the next wg_tasks.`,
    inputSchema: {
      type: "object",
      properties: {
        taskId: TASK_ID_SCHEMA,
        text: {
          type: "string",
          maxLength: TASK_REPORT_MAX_CHARS,
          description: "What the member did, and anything the leader must know.",
        },
        group: GROUP_SCHEMA,
      },
      required: ["taskId", "text"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_register_resource",
    description:
      "Provider side. Offer one local file to the work group: its bytes are copied into this machine's own resource area and only the metadata (resourceId, filename, bytes, sha256, expiresAt) is announced to the leader — the leader never receives the file. Limits: one file up to 20 MiB, at most 20 live resources, each expiring 24 hours after registration; the filename must be a bare basename (no '/', '\\' or '..'). The local path is never returned. announced=false means this machine could not tell the leader (no group, leader offline): the resource stays usable here and a later re-registration announces it again.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute or relative path of a local regular file to register.",
        },
        group: GROUP_SCHEMA,
      },
      required: ["path"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_resources",
    description:
      "Provider side. The optional group argument selects which work group's registrations to list (see wg_groups); omit it for the current group. List the resources this machine registered: resourceId, filename, bytes, sha256, registeredAt and expiresAt. Expired entries are dropped (and their bytes deleted) before the list is built. Filesystem paths never appear.",
    inputSchema: {
      type: "object",
      properties: { group: GROUP_SCHEMA },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_request_resource",
    description:
      "Requester side. Ask the leader for one resource by resourceId, then fetch it directly from the member that owns it (PLAN A1: the leader only forwards the endpoint and a short token) and verify its sha256. The reply is { ok, resourceId, bytes, sha256, verified } — the file lands in this machine's own download area and its local path is never returned. Failures carry a stable code: resource-not-found / resource-revoked (the owner took it back) / bad-token / token-expired / token-reused / resource-corrupt / peer-unreachable / peer-refused.",
    inputSchema: {
      type: "object",
      properties: {
        resourceId: {
          type: "string",
          pattern: "^[0-9a-zA-Z_-]{8,64}$",
          description: "The resourceId from wg_catalog.",
        },
        group: GROUP_SCHEMA,
      },
      required: ["resourceId"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_revoke_resource",
    description:
      "Provider side. Take back one resource this machine registered (PLAN §3.1 资源撤销): the local bytes are deleted immediately and the entry stays listed with revoked:true until its normal 24-hour expiry, so the audit trail survives. The leader is told over the same wire as registration (signed metadata-only call); if the leader is unreachable the notice is queued and re-sent on the next wg_tasks, and a repeated notice is harmless — the leader keeps the first revokedAt. Only the owner can revoke: a resourceId that is not in this machine's own ledger is refused with a stable code (not-owner / resource-not-found) and nothing is touched anywhere. Revocation is permanent — registering the same file again yields a new resourceId.",
    inputSchema: {
      type: "object",
      properties: {
        resourceId: {
          type: "string",
          pattern: "^[0-9a-zA-Z_-]{8,64}$",
          description: "The resourceId from wg_resources (this machine's own registration).",
        },
        group: GROUP_SCHEMA,
      },
      required: ["resourceId"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_catalog",
    description:
      "Leader side. The optional group argument selects which work group of this instance to catalog (see wg_groups); omit it for the current group. List every resource registered in this work group: resourceId, ownerPeerId, filename, bytes, sha256 and expiresAt. This is what a member is pointed at before it runs wg_request_resource. A resource its owner revoked stays listed with revoked:true and revokedAt until its normal expiry (transparent and auditable; it can no longer be fetched — the leader stops issuing tokens for it). No paths and no tokens ever appear here.",
    inputSchema: {
      type: "object",
      properties: { group: GROUP_SCHEMA },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_summary",
    description:
      "Leader side. The optional group argument selects which group's progress to print (see wg_groups); omit it for the current group. Print this group's progress for a human as a fixed-order text list: work group name / id / role and current stage, every member with status and lastSeenAt, task counts overall and per member (pending, assigned, running, reported, interrupted, done), resource count and total bytes, how many members wait for approval, and the newest timestamp the state itself carries. Deterministic and model-free: the same state prints byte-identical text — no model call, no generated field, no network, the text is a pure function of the current view (the one thing that ages by itself is member liveness: a silent member turns offline after 6 seconds, and that is a state change, not a formatting artifact). Returns { ok, summaryText, stats }, where stats carries the same numbers in structured form from the same computation. No path, no token, and no instruction or report body ever appears: bodies are counted, never quoted.",
    inputSchema: {
      type: "object",
      properties: { group: GROUP_SCHEMA },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_stage_close",
    description:
      `Leader side. Close one stage of the work group: write a snapshot of it to <stateDir>/stages/<n>-<stageName>.json (n increments, 0600), move finished work into history by flagging reported/done tasks archived:true (the ledger keeps every task; archived ones stop counting as active — nothing is deleted), and announce the close to every online member at POST /v1/wg/stage, which lands in that member's own stages.jsonl and shows up as lastStage in its wg_status. nextStage, when given, becomes the group's currentStage and appears in wg_summary; without it the group has no open stage until one is named. A member that is offline or refuses is listed with delivered:false and never blocks the close: the closed stage is remembered on this leader (wg.json.closedStages keeps the last 8 closed stages, summary capped at 4 KB with a trailing "…(truncated)" when it was longer), and a member that missed the broadcasts receives every missed stage on its next heartbeat (sinceStage < index), landing in that member's stages.jsonl once per stage plus <stateDir>/stages/<n>-<slug>.txt for the summary text. Returns { ok, stage:{ index, name, archivedTasks, remainingTasks }, summaryText, delivery }.`,
    inputSchema: {
      type: "object",
      properties: {
        stageName: {
          type: "string",
          maxLength: STAGE_NAME_MAX_CHARS,
          description: "Name of the stage being closed; it becomes part of the snapshot file name and is announced to members.",
        },
        nextStage: {
          type: "string",
          maxLength: STAGE_NAME_MAX_CHARS,
          description: "Optional name of the stage that opens next; recorded as the group's currentStage.",
        },
        group: GROUP_SCHEMA,
      },
      required: ["stageName"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_leave",
    description:
      "Member side. The optional group argument selects which work group to leave (see wg_groups); omit it for the current group. Leave this work group for good: the leader is told (POST /v1/wg/leave with reason \"left\", so this machine's row stays in the table with status \"left\" and no heartbeat can revive it), then the local wg.json is archived to <stateDir>/wg.left-<ts>.json and dropped — the identity (instanceId) and the pairing table are NOT touched, so this machine can join another group later. Order matters: the local exit always happens, a leader that cannot be reached only makes the reply say delivered:false (with delivery.code peer-unreachable / peer-refused / not-paired). Returns { ok, left:true, workGroupId, delivered, delivery, archived }. A leader cannot leave its own group — it runs wg_disband instead. No path is ever returned.",
    inputSchema: {
      type: "object",
      properties: { group: GROUP_SCHEMA },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_disband",
    description:
      "Leader side. The optional group argument selects which work group to end (see wg_groups); omit it for the current group. End the work group: first pack wg.json + tasks.json + resources-index.json into <stateDir>/disbanded/<workGroupId>.json (0600) so nothing is lost, then send POST /v1/wg/disband to every member whose status is not \"left\", then drop this machine's group state (wg.json, the task ledger and the resource catalog; identity and the pairing table stay). Each member that receives it archives its own wg.json, forgets the group and records lastDisbanded in <stateDir>/disbanded.json — which is what wg_status.workGroup.lastDisbanded shows afterwards, on both sides. A member that is offline or refuses is listed with delivered:false and NEVER blocks the disband. Returns { ok, disbanded:true, workGroupId, snapshot:{ workGroupId, projectName, disbandedAt, tasks, resources, members }, notified:[{ peerId, delivered, code }] }. No path is ever returned.",
    inputSchema: {
      type: "object",
      properties: { group: GROUP_SCHEMA },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_transfer_leader",
    description:
      "Leader side. Hand the authoritative state of this group to one member: it must be a member of this group right now and active (approved and beating). It receives POST /v1/wg/handover carrying the workGroupId, projectName, currentStage, the full member table (this leader added as an active member), the FULL task ledger, the FULL resource catalog and the resourceKey the resource tokens are signed with — without that key the tokens already issued would stop verifying, so a handover that lacks it is refused. Only when the peer answers accepted:true does this machine step down to role member with leader.peerId pointing at the new leader; a refusal or an unreachable peer leaves everything exactly as it was and the reply is { ok:false, code, message } with a frozen code (peer-unreachable / peer-refused / not-paired). Returns { ok, transferred:true, newLeader:{ peerId, name }, handedOver:{ tasks, resources } }. No path and no token is ever returned.",
    inputSchema: {
      type: "object",
      properties: {
        peerId: {
          type: "string",
          description: "instanceId of the member that becomes the new leader (wg_status lists them).",
        },
        group: GROUP_SCHEMA,
      },
      required: ["peerId"],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: "wg_panel",
    description:
      "Local read-only Web panel, no arguments. Returns { ok, listening, port, urlPath } where urlPath is \"/?token=<token>\" — open http://127.0.0.1:<port><urlPath> in a browser on this machine to watch the work group (members, task board, resources, stage history, wake), refreshed every 3 seconds from the same view wg_status builds. The panel binds 127.0.0.1 only and every request must carry this process's token (it is also printed to stderr and kept in the panel-token file, so the URL is not a secret beyond this machine). LAN_PEER_MCP_PANEL_PORT picks the port (default 7780, 0 = OS-assigned, off = disabled — then this tool answers ok:false with reason \"disabled\"). A lost panel port is never fatal: this tool answers ok:false with the reason and the rest of the tool face is unaffected. No filesystem path is ever returned.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  }),
]);

export class InvalidParamsError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

export class UnknownToolError extends InvalidParamsError {
  constructor(name) {
    super(`Unknown tool: ${String(name)}`);
    this.name = "UnknownToolError";
    this.tool = String(name);
  }
}

export class RuntimeNotReadyError extends Error {
  constructor(message = "identity runtime is not initialized") {
    super(message);
    this.name = "RuntimeNotReadyError";
  }
}

// Tool text rejections that are the caller's fault, not ours.
const CALLER_FAULT_CHAT_CODES = Object.freeze(new Set(["bad-text", "empty-text", "text-too-long"]));

function textResult(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

/** The outward failure face: an isError payload with a frozen code, never a bare -32603. */
function errorResult(code, message) {
  if (!TOOL_ERROR_CODES.includes(code)) throw new Error(`unknown tool error code: ${String(code)}`);
  return {
    content: [{ type: "text", text: JSON.stringify({ ok: false, code, message }, null, 2) }],
    isError: true,
  };
}

/**
 * wg_create / wg_join / wg_invite need a listening port to serve the other side. With the port
 * lost (another instance has it) they return transport-unavailable instead of pretending to work.
 */
function transportGate(ctx) {
  requireWorkGroupRuntime(ctx);
  if (ctx.self?.listening === true) return null;
  const reason = typeof ctx.self?.reason === "string" && ctx.self.reason !== "" ? ctx.self.reason : null;
  return errorResult(
    "transport-unavailable",
    `this machine's peer transport is not listening${reason === null ? "" : ` (${reason})`}; free the port (LAN_PEER_MCP_PORT) and restart this MCP server`,
  );
}

function deliveryView(delivery) {
  return {
    attempted: delivery?.attempted === true,
    code: delivery?.code ?? null,
    message: delivery?.message ?? null,
  };
}

/** Caller mistakes stay -32602; only transport/peer state gets a frozen code. */
function callerFault(err) {
  if (err instanceof WorkGroupError || err instanceof TaskStoreError || err instanceof ResourceStoreError) {
    return new InvalidParamsError(`${err.code}: ${err.message}`);
  }
  return err;
}

function clock(ctx) {
  return typeof ctx?.now === "function" ? ctx.now() : Date.now();
}

function requireRuntime(ctx) {
  if (!ctx || !ctx.identity) throw new RuntimeNotReadyError();
  return ctx;
}

function requireWorkGroupRuntime(ctx) {
  requireRuntime(ctx);
  if (!ctx.workGroup || !ctx.peerStore || !ctx.transport) {
    throw new RuntimeNotReadyError("work group runtime is not initialized");
  }
  return ctx;
}

function memberView(member, ctx) {
  return {
    peerId: member.peerId,
    name: member.name,
    status: memberStatus(member, clock(ctx)),
    lastSeenAt: member.lastSeenAt,
  };
}

/**
 * Status payload. `identity.stateDir` is deliberately NOT copied: only its existence travels
 * (PLAN §7.6 路径永不过协议).
 */
export function transportView(ctx) {
  const self = ctx?.self ?? {};
  return {
    listening: self.listening === true,
    port: Number.isFinite(self.port) ? self.port : 0,
    reason: typeof self.reason === "string" && self.reason !== "" ? self.reason : null,
    // M13 A1b：端点是实例级事实 —— 同实例的另一进程持有端口时，组合层在 self 上标
    // heldBy:"another-process"，这里原样带出去；单进程场景没有这个键，形状逐字不变。
    ...(typeof self.heldBy === "string" && self.heldBy !== "" ? { heldBy: self.heldBy } : {}),
  };
}

export function buildStatusPayload(ctx) {
  const { identity } = ctx;
  const chat = ctx.chatStore.stats();
  const workGroup = typeof ctx.workGroup?.status === "function" ? ctx.workGroup.status() : null;
  // M5: a member's view of the last stage the leader announced (stages.jsonl). Never a file path,
  // only the index and the name.
  if (workGroup && workGroup.role === "member" && typeof ctx.stages?.last === "function") {
    workGroup.lastStage = ctx.stages.last();
  }
  // M6: "which group did this machine lose, and when" — read from <stateDir>/disbanded.json, which
  // outlives the wg.json a disband deletes. On a machine that was disbanded the group view is gone,
  // so the one field that still has something to say gets a minimal view instead of null.
  const lastDisbanded = typeof ctx.disbandStore?.last === "function" ? ctx.disbandStore.last() : null;
  const groupView =
    workGroup === null || workGroup === undefined
      ? lastDisbanded === null
        ? null
        : { workGroupId: lastDisbanded.workGroupId, projectName: null, role: null, members: [], lastDisbanded }
      : { ...workGroup, lastDisbanded };
  const tasks =
    typeof ctx.tasks?.summary === "function"
      ? ctx.tasks.summary()
      : { total: 0, byStatus: Object.freeze({}), items: [] };
  const payload = {
    ok: true,
    identity: {
      instanceId: identity.instanceId,
      runId: identity.runId,
      role: workGroup?.role ?? "unassigned",
      workGroupId: workGroup?.workGroupId ?? null,
      displayName: identity.displayName,
    },
    server: {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      protocolVersion:
        typeof ctx.protocolVersion === "string" && ctx.protocolVersion.length > 0
          ? ctx.protocolVersion
          : DEFAULT_PROTOCOL_VERSION,
    },
    stateDir: { exists: identity.stateDirExists === true },
    chat: { total: chat.total, lastAt: chat.lastAt },
    // 监听面可见：EADDRINUSE 这类原因进 reason，工具面据此判断 transport-unavailable。
    transport: transportView(ctx),
    workGroup: groupView,
    tasks,
    // M8: 成员侧唤醒器的只读视图。只有布尔与计数 —— 路径与正文永不出现。
    wake:
      typeof ctx.waking?.stats === "function"
        ? ctx.waking.stats()
        : { enabled: false, running: 0, attempted: 0, lastAt: null, lastCode: null },
  };
  // M13 (PLAN §6.7 第7条 + 兼容性硬约束)：wg_status 顶层的 groups（本实例全部组的清单）与
  // current（调用域当前组）仅当实例同时在多个组时才出现 —— `multi` 是 context().groups 契约
  // 里的 getter（在组运行时数 > 1）。单组实例（含还没建组）的载荷与从前逐字一致：wg_status
  // 是每个 agent 都会调的工具，不做计划外的形状变化。
  if (ctx.groups && ctx.groups.multi === true) {
    payload.groups = ctx.groups.list();
    payload.current = ctx.groups.current;
  }
  return payload;
}

function toolChat(input, ctx) {
  requireRuntime(ctx);
  if (!ctx.chatStore) throw new RuntimeNotReadyError();
  if (typeof input.text !== "string") {
    throw new InvalidParamsError("wg_chat requires a string 'text' parameter");
  }
  let stored;
  try {
    stored = ctx.chatStore.append({
      text: input.text,
      from: { instanceId: ctx.identity.instanceId, runId: ctx.identity.runId },
    });
  } catch (err) {
    if (err instanceof ChatStoreError && CALLER_FAULT_CHAT_CODES.has(err.code)) {
      throw new InvalidParamsError(err.message);
    }
    throw err;
  }
  // 只记长度与 id：正文与路径都不进 stderr。
  ctx.log?.(`wg_chat stored id=${stored.id} chars=${input.text.length} total=${stored.total}`);
  return textResult({ ok: true, stored: true, id: stored.id, at: stored.at, total: stored.total });
}

function toolCreate(input, ctx) {
  requireWorkGroupRuntime(ctx);
  const projectName = input.projectName;
  if (typeof projectName !== "string" || projectName.trim() === "") {
    throw new InvalidParamsError("wg_create requires a non-empty string 'projectName'");
  }
  if ([...projectName].length > PROJECT_NAME_MAX_CHARS) {
    throw new InvalidParamsError(`wg_create projectName is limited to ${PROJECT_NAME_MAX_CHARS} characters`);
  }
  let created;
  try {
    created = ctx.workGroup.create({
      projectName: projectName.trim(),
      instanceId: ctx.identity.instanceId,
      name: ctx.identity.displayName,
    });
  } catch (err) {
    if (err instanceof WorkGroupError) throw new InvalidParamsError(`${err.code}: ${err.message}`);
    throw err;
  }
  // M13 (PLAN §6.7 第5条)：码带上签发它的组 —— 组合层据此让 /v1/pair 回码所属的组。
  // 旧 pairCodeStore 忽略这个参数（多参无害），单组行为不变。
  const pairCode = ctx.pairCodeStore.issue({ workGroupId: created.workGroupId });
  ctx.log?.(`wg_create workGroupId=${created.workGroupId} (pairing code issued, expires ${pairCode.expiresAt})`);
  return textResult({
    ok: true,
    workGroup: ctx.workGroup.status(),
    pairCode: { code: pairCode.code, expiresAt: pairCode.expiresAt },
    // M14：身份回显 —— ctx.identity 经组合层的 ctxFor 已是所选槽位的身份（identity: "new"
    // 建的组回新身份，普通建组回主身份）。只回 instanceId 与名字，路径永不过协议。
    identity: { instanceId: ctx.identity.instanceId, name: ctx.identity.displayName },
  });
}

async function toolInvite(input, ctx) {
  requireWorkGroupRuntime(ctx);
  const peerId = input.peerId;
  if (typeof peerId !== "string" || peerId === "") {
    throw new InvalidParamsError("wg_invite requires a string 'peerId'");
  }
  const state = ctx.workGroup.raw();
  if (!state || state.role !== "leader") {
    throw new InvalidParamsError("wg_invite is leader-only; run wg_create on this machine first");
  }
  const record = ctx.peerStore.get(peerId);
  if (!record) {
    return errorResult(
      "not-paired",
      `peer ${peerId} is not paired; a member pairs first with the 6-digit code from wg_create`,
    );
  }
  const endpoint =
    typeof input.endpoint === "string" && input.endpoint.trim() !== ""
      ? input.endpoint.trim()
      : buildEndpoint(record);
  if (!endpoint) {
    return errorResult("peer-unreachable", "no reachable endpoint for that peer; pass endpoint=http://host:port");
  }

  let status = 0;
  let reply = null;
  try {
    const sent = await ctx.transport.join({
      peer: { peerId, outboundSecret: record.outboundSecret, endpoint },
      body: {
        workGroupId: state.workGroupId,
        projectName: state.projectName,
        leader: { instanceId: ctx.identity.instanceId, name: ctx.identity.displayName },
        resourceKey: state.resourceKey,
      },
      timeoutMs: 4000,
    });
    status = sent.status;
    reply = sent.reply;
  } catch (err) {
    return errorResult("peer-unreachable", `could not reach ${endpoint}: ${err?.message ?? String(err)}`);
  }
  if (!reply || reply.ok !== true) {
    const code = reply?.error === "invalid-code" ? "invalid-code" : "peer-refused";
    return errorResult(code, `peer refused /v1/wg/join (status ${status}, ${reply?.error ?? "no error field"})`);
  }
  const member = ctx.workGroup.addMember({ peerId, name: record.name });
  ctx.log?.(`wg_invite peer=${peerId} accepted status=${memberStatus(member, clock(ctx))}`);
  return textResult({
    ok: true,
    invited: true,
    peerId,
    endpoint,
    member: memberView(member, ctx),
    workGroup: ctx.workGroup.status(),
  });
}

// M11 (PLAN §6.6)：建组之后新成员的入口 —— wg_create 的码一次性且早已烧掉，wg_invite 又只能
// 邀已配对的对端；这里对当前组重发一枚一次性码（覆盖旧码），新成员照旧 wg_join → pending → approve。
function toolInviteCode(input, ctx) {
  requireWorkGroupRuntime(ctx);
  const state = ctx.workGroup.raw();
  if (!state || state.role !== "leader") {
    throw new InvalidParamsError("wg_invite_code is leader-only; run wg_create on this machine first");
  }
  // M13 (PLAN §6.7 第5条)：同 wg_create —— 码带上它所属的这个 leader 组。
  const pairCode = ctx.pairCodeStore.issue({ workGroupId: state.workGroupId });
  ctx.log?.(`wg_invite_code workGroupId=${state.workGroupId} (pairing code issued, expires ${pairCode.expiresAt})`);
  return textResult({
    ok: true,
    workGroup: ctx.workGroup.status(),
    pairCode: { code: pairCode.code, expiresAt: pairCode.expiresAt },
  });
}

function toolApprove(input, ctx) {
  requireWorkGroupRuntime(ctx);
  const peerId = input.peerId;
  if (typeof peerId !== "string" || peerId === "") {
    throw new InvalidParamsError("wg_approve requires a string 'peerId'");
  }
  let member;
  try {
    member = ctx.workGroup.approve(peerId);
  } catch (err) {
    if (err instanceof WorkGroupError) throw new InvalidParamsError(`${err.code}: ${err.message}`);
    throw err;
  }
  return textResult({
    ok: true,
    approved: true,
    peerId,
    member: memberView(member, ctx),
    workGroup: ctx.workGroup.status(),
  });
}

async function toolJoin(input, ctx) {
  requireWorkGroupRuntime(ctx);
  const state = ctx.workGroup.status();
  const endpoint = typeof input.endpoint === "string" ? input.endpoint.trim() : "";
  const code = input.code;

  if (code === undefined && endpoint === "") {
    if (!state) {
      throw new InvalidParamsError(
        "wg_join needs { code, endpoint } on first use; this machine is not in a work group yet",
      );
    }
    return textResult({ ok: true, joined: false, workGroup: state });
  }
  if (typeof code !== "string" || !PAIR_CODE_PATTERN.test(code)) {
    throw new InvalidParamsError("wg_join 'code' must be the 6-digit pairing code from the leader's wg_create");
  }
  if (endpoint === "") {
    throw new InvalidParamsError("wg_join needs the leader's 'endpoint' (http://host:port)");
  }
  if (state && state.role === "leader") {
    throw new InvalidParamsError("this machine is already a work group leader; a leader never joins another group");
  }

  const mySecret = newSecret();
  let pairing;
  try {
    pairing = await ctx.transport.pair({
      endpoint,
      code,
      peerId: ctx.identity.instanceId,
      peerName: ctx.identity.displayName,
      secret: mySecret,
      timeoutMs: 4000,
    });
  } catch (err) {
    // M3 统一：对端返回的稳定码（如 401 invalid-code）走结构化错误面，不再抛成 -32603。
    // 没有稳定码的网络类失败归到 peer-unreachable —— leader 侧必须能分清「码错」与「不通」。
    const code = TOOL_ERROR_CODES.includes(err?.code) ? err.code : "peer-unreachable";
    return errorResult(code, `pairing with ${endpoint} failed: ${err?.message ?? String(err)}`);
  }
  if (typeof pairing?.secret !== "string" || pairing.secret === "" || typeof pairing.instanceId !== "string") {
    throw new Error("pairing reply is missing the leader's secret or instanceId");
  }
  // inbound = 我这一侧用来验 leader 的请求；outbound = 我签给 leader 用的 key。
  const record = ctx.peerStore.upsert({
    peerId: pairing.instanceId,
    name: typeof pairing.name === "string" && pairing.name !== "" ? pairing.name : pairing.instanceId,
    endpoint,
    inboundSecret: mySecret,
    outboundSecret: pairing.secret,
  });

  // M13 (PLAN §6.7 第4条)：配对已经发生（双方密钥已轮换，配对表必须刷新），但如果本实例已经
  // 是这个组的成员，就不再调 /v1/wg/join、也不写槽位 —— 只把调用域的当前组切过去再回报。
  // 没有 groups 视图的单组实例走不到这里，行为与从前逐字一致。
  // M14（PLAN §6.9 设计 5）：成员判定按身份 —— ctx.identity 是本次调用所选槽位的身份。
  // 「主身份已是成员、身份 2 也要入同一个组」不再被误判成 already：memberSlot 第二参让登记表
  // 挑「以这个身份运行的那个槽位」，别的身份的槽位不算数。
  const slot =
    typeof ctx.groups?.memberSlot === "function"
      ? ctx.groups.memberSlot(pairing.workGroupId, ctx.identity.instanceId)
      : null;
  if (slot) {
    ctx.groups?.use?.(pairing.workGroupId);
    ctx.log?.(`wg_join workGroupId=${pairing.workGroupId} already a member; switched current group, join skipped`);
    return textResult({
      ok: true,
      joined: false,
      already: true,
      workGroup: {
        workGroupId: pairing.workGroupId,
        projectName: typeof pairing.projectName === "string" ? pairing.projectName : null,
        role: "member",
      },
    });
  }

  const { status, reply } = await ctx.transport.join({
    peer: { peerId: record.peerId, outboundSecret: record.outboundSecret, endpoint },
    body: {
      workGroupId: pairing.workGroupId,
      projectName: pairing.projectName,
      leader: { instanceId: pairing.instanceId, name: pairing.name },
    },
    timeoutMs: 4000,
  });
  if (!reply || reply.ok !== true) {
    throw new Error(`leader refused /v1/wg/join (status ${status}, ${reply?.error ?? "no error field"})`);
  }

  let joined;
  try {
    joined = ctx.workGroup.joinAsMember({
      workGroupId: reply.workGroupId ?? pairing.workGroupId,
      projectName: pairing.projectName,
      leader: { peerId: pairing.instanceId, instanceId: pairing.instanceId, name: pairing.name },
      // M4: the grant carries the leader's resource-token key; the member keeps the verify copy.
      resourceKey: reply.resourceKey,
    });
  } catch (err) {
    if (err instanceof WorkGroupError) throw new InvalidParamsError(`${err.code}: ${err.message}`);
    throw err;
  }
  ctx.log?.(`wg_join workGroupId=${joined.workGroupId} leader=${pairing.instanceId}`);
  return textResult({
    ok: true,
    joined: true,
    leader: { peerId: pairing.instanceId, name: pairing.name ?? null },
    workGroup: ctx.workGroup.status(),
    // M14：身份回显，同 wg_create —— 本次入组用的是哪个身份（identity: "new" 时是新身份）。
    identity: { instanceId: ctx.identity.instanceId, name: ctx.identity.displayName },
  });
}

function requireTaskRefs(input, ctx, label) {
  requireWorkGroupRuntime(ctx);
  const peerId = input.peerId;
  if (typeof peerId !== "string" || peerId === "") {
    throw new InvalidParamsError(`${label} requires a string 'peerId'`);
  }
  const taskId = input.taskId;
  if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) {
    throw new InvalidParamsError(`${label} requires a 'taskId' of 4-128 characters of [0-9a-zA-Z._:-]`);
  }
  return { peerId, taskId };
}

function boundedText(value, max, field, label) {
  if (typeof value !== "string") throw new InvalidParamsError(`${label} requires a string '${field}'`);
  if ([...value].length > max) {
    throw new InvalidParamsError(`${label} '${field}' is limited to ${max} characters`);
  }
  return value;
}

async function toolSpawn(input, ctx) {
  requireWorkGroupRuntime(ctx);
  const peerId = input.peerId;
  if (typeof peerId !== "string" || peerId === "") {
    throw new InvalidParamsError("wg_spawn requires a string 'peerId'");
  }
  const title = boundedText(input.title, TASK_TITLE_MAX_CHARS, "title", "wg_spawn").trim();
  if (title === "") throw new InvalidParamsError("wg_spawn requires a non-empty 'title'");
  const instruction = boundedText(input.instruction, TASK_INSTRUCTION_MAX_CHARS, "instruction", "wg_spawn");
  if (instruction.trim() === "") throw new InvalidParamsError("wg_spawn requires a non-empty 'instruction'");
  if (input.taskId !== undefined) {
    if (typeof input.taskId !== "string" || !TASK_ID_PATTERN.test(input.taskId)) {
      throw new InvalidParamsError("wg_spawn 'taskId' must be 4-128 characters of [0-9a-zA-Z._:-]");
    }
  }
  let model = null;
  if (input.model !== undefined) {
    if (typeof input.model !== "string" || input.model.trim() === "" || input.model.length > TASK_MODEL_MAX_CHARS) {
      throw new InvalidParamsError(`wg_spawn 'model' must be a non-empty \"provider/model\" string of at most ${TASK_MODEL_MAX_CHARS} characters`);
    }
    model = input.model.trim();
  }
  let out;
  try {
    out = await ctx.tasks.spawn({ peerId, title, instruction, taskId: input.taskId, model });
  } catch (err) {
    throw callerFault(err);
  }
  ctx.log?.(
    `wg_spawn task=${out.task.taskId} member=${peerId} status=${out.task.status} created=${out.created} delivered=${out.delivery.ok}`,
  );
  return textResult({
    ok: true,
    created: out.created,
    online: out.online,
    delivered: out.delivery.ok === true,
    delivery: deliveryView(out.delivery),
    task: out.task,
  });
}

async function toolInterrupt(input, ctx) {
  const { peerId, taskId } = requireTaskRefs(input, ctx, "wg_interrupt");
  const reason = input.reason === undefined ? null : boundedText(input.reason, 500, "reason", "wg_interrupt");
  let out;
  try {
    out = await ctx.tasks.interrupt({ peerId, taskId, reason });
  } catch (err) {
    throw callerFault(err);
  }
  ctx.log?.(`wg_interrupt task=${taskId} member=${peerId} delivered=${out.delivery.ok}`);
  return textResult({
    ok: true,
    delivered: out.delivery.ok === true,
    delivery: deliveryView(out.delivery),
    task: out.task,
  });
}

async function toolCorrect(input, ctx) {
  const { peerId, taskId } = requireTaskRefs(input, ctx, "wg_correct");
  const instruction = boundedText(input.instruction, TASK_INSTRUCTION_MAX_CHARS, "instruction", "wg_correct");
  if (instruction.trim() === "") throw new InvalidParamsError("wg_correct requires a non-empty 'instruction'");
  let out;
  try {
    out = await ctx.tasks.correct({ peerId, taskId, instruction });
  } catch (err) {
    throw callerFault(err);
  }
  ctx.log?.(`wg_correct task=${taskId} attempt=${out.task.attemptSeq} delivered=${out.delivery.ok}`);
  return textResult({
    ok: true,
    delivered: out.delivery.ok === true,
    delivery: deliveryView(out.delivery),
    task: out.task,
  });
}

async function toolTasks(input, ctx) {
  requireWorkGroupRuntime(ctx);
  if (typeof ctx.tasks?.sync !== "function" || typeof ctx.tasks.queue !== "function") {
    throw new RuntimeNotReadyError("task runtime is not initialized");
  }
  let sync;
  try {
    sync = await ctx.tasks.sync();
  } catch (err) {
    throw callerFault(err);
  }
  const tasks = ctx.tasks.queue();
  const body = {
    role: sync.role ?? null,
    synced: sync.ok === true,
    pulled: sync.pulled ?? 0,
    resent: sync.resent ?? 0,
    // 资源撤销补发数（PLAN §3.1）：随同一条拉取通路把 leader 没确认过的撤销告知补上。
    revokes: sync.revokes ?? 0,
    count: tasks.length,
    tasks,
  };
  if (sync.ok !== true) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: false,
              code: sync.code ?? "peer-unreachable",
              message: sync.message ?? "task sync failed",
              ...body,
            },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }
  return textResult({ ok: true, ...body });
}

async function toolReport(input, ctx) {
  requireWorkGroupRuntime(ctx);
  const taskId = input.taskId;
  if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) {
    throw new InvalidParamsError("wg_report requires a 'taskId' of 4-128 characters of [0-9a-zA-Z._:-]");
  }
  const text = boundedText(input.text, TASK_REPORT_MAX_CHARS, "text", "wg_report");
  if (text.trim() === "") throw new InvalidParamsError("wg_report requires a non-empty 'text'");
  let out;
  try {
    out = await ctx.tasks.report({ taskId, text });
  } catch (err) {
    throw callerFault(err);
  }
  if (out.ok !== true) return errorResult(out.code ?? "peer-refused", out.message ?? "report failed");
  ctx.log?.(`wg_report task=${taskId} duplicate=${out.duplicate === true} status=${out.task?.status}`);
  return textResult({ ok: true, duplicate: out.duplicate === true, task: out.task });
}

/**
 * ctx is built by mcp/server.mjs:
 *   { identity: { instanceId, runId, displayName, stateDirExists },
 *     chatStore: { append({ text, from }) -> { id, at, total }, stats() -> { total, lastAt, badLines } },
 *     workGroup: { status(), raw(), create(), joinAsMember(), addMember(), approve() },
 *     peerStore: { get(peerId) }, pairCodeStore: { issue() },
 *     transport: { pair, join, heartbeat, leave, tasks, report, pushTask, state },
 *     tasks: { spawn, interrupt, correct, report, sync, queue, summary }, taskStore,
 *     resources: { register, request, revoke, list, catalog }, resourceStore, resourceIndex,
 *     stages: { snapshot, append, last }, summary() -> { summaryText, stats }, stageClose({ stageName, nextStage }),
 *     self: { port, listening, reason }, now?: () => number,
 *     protocolVersion?: string,
 *     groups?: { multi, current, list(), use(selector), view(selector), memberSlot(workGroupId, instanceId) },
 *     log?: (line: string) => void }
 * Everything that talks to the network returns a Promise; the rest returns its result directly.
 */
export function callTool(name, args, ctx) {
  if (!TOOLS.some((tool) => tool.name === name)) throw new UnknownToolError(name);
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};

  switch (name) {
    case "wg_status":
      requireRuntime(ctx);
      if (!ctx.chatStore) throw new RuntimeNotReadyError();
      return textResult(buildStatusPayload(ctx));
    case "wg_groups":
      return toolGroups(input, ctx);
    case "wg_use":
      return toolUse(input, ctx);
    case "wg_chat":
      return toolChat(input, ctx);
    // 三个"让别人来"的工具必须先有一个能收包的监听口，否则只回 transport-unavailable。
    case "wg_create":
      return transportGate(ctx) ?? toolCreate(input, ctx);
    case "wg_invite":
      return transportGate(ctx) ?? toolInvite(input, ctx);
    // 同属「让别人来」：码只能在监听口上被 redeem，端口不在手里就发一枚废码。
    case "wg_invite_code":
      return transportGate(ctx) ?? toolInviteCode(input, ctx);
    case "wg_approve":
      return toolApprove(input, ctx);
    case "wg_join": {
      // 无参 wg_join 只回报视图（不碰网络），因此只有真正入组时才过监听闸门。
      const acts = typeof input.code === "string" || (typeof input.endpoint === "string" && input.endpoint.trim() !== "");
      if (acts) {
        const gate = transportGate(ctx);
        if (gate) return gate;
      }
      return toolJoin(input, ctx);
    }
    case "wg_spawn":
      return toolSpawn(input, ctx);
    case "wg_interrupt":
      return toolInterrupt(input, ctx);
    case "wg_correct":
      return toolCorrect(input, ctx);
    case "wg_tasks":
      return toolTasks(input, ctx);
    case "wg_report":
      return toolReport(input, ctx);
    case "wg_register_resource":
      return toolRegisterResource(input, ctx);
    case "wg_resources":
      return toolResources(input, ctx);
    case "wg_request_resource":
      return toolRequestResource(input, ctx);
    case "wg_revoke_resource":
      return toolRevokeResource(input, ctx);
    case "wg_catalog":
      return toolCatalog(input, ctx);
    case "wg_summary":
      return toolSummary(input, ctx);
    case "wg_stage_close":
      return toolStageClose(input, ctx);
    case "wg_leave":
      return toolLeave(input, ctx);
    case "wg_disband":
      return toolDisband(input, ctx);
    case "wg_transfer_leader":
      return toolTransferLeader(input, ctx);
    case "wg_panel":
      return toolPanel(input, ctx);
    default:
      throw new UnknownToolError(name);
  }
}

function requireResources(ctx) {
  requireWorkGroupRuntime(ctx);
  if (!ctx.resources || typeof ctx.resources.register !== "function") {
    throw new RuntimeNotReadyError("resource runtime is not initialized");
  }
  return ctx.resources;
}

async function toolRegisterResource(input, ctx) {
  const resources = requireResources(ctx);
  const sourcePath = input.path;
  if (typeof sourcePath !== "string" || sourcePath.trim() === "") {
    throw new InvalidParamsError("wg_register_resource requires a string 'path' to a local file");
  }
  let out;
  try {
    out = await resources.register({ sourcePath });
  } catch (err) {
    throw callerFault(err);
  }
  ctx.log?.(
    `wg_register_resource id=${out.meta.resourceId} bytes=${out.meta.bytes} announced=${out.announced === true}`,
  );
  // The local path is not in this payload and never will be: the tool face speaks metadata only.
  return textResult({
    ok: true,
    resourceId: out.meta.resourceId,
    filename: out.meta.filename,
    bytes: out.meta.bytes,
    sha256: out.meta.sha256,
    expiresAt: out.meta.expiresAt,
    announced: out.announced === true,
    announce: deliveryView(out.announce),
  });
}

function toolResources(_input, ctx) {
  const resources = requireResources(ctx);
  const list = resources.list();
  return textResult({ ok: true, count: list.length, resources: list });
}

function toolCatalog(_input, ctx) {
  const resources = requireResources(ctx);
  let list;
  try {
    list = resources.catalog();
  } catch (err) {
    throw callerFault(err);
  }
  return textResult({ ok: true, count: list.length, resources: list });
}

async function toolRequestResource(input, ctx) {
  const resources = requireResources(ctx);
  const resourceId = input.resourceId;
  if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) {
    throw new InvalidParamsError("wg_request_resource requires a 'resourceId' as returned by wg_catalog");
  }
  let out;
  try {
    out = await resources.request({ resourceId });
  } catch (err) {
    throw callerFault(err);
  }
  if (out.ok !== true) return errorResult(out.code ?? "peer-refused", out.message ?? "resource fetch failed");
  ctx.log?.(`wg_request_resource id=${resourceId} bytes=${out.bytes} verified=${out.verified === true}`);
  return textResult({
    ok: true,
    resourceId,
    bytes: out.bytes,
    sha256: out.sha256,
    verified: out.verified === true,
  });
}

/**
 * Provider-side revocation (PLAN §3.1 资源撤销). The stable refusals come back as isError
 * payloads with frozen codes (not-owner / resource-not-found / peer-unreachable), the same face
 * wg_request_resource uses — a revocation that could not happen says so, and nothing moved.
 */
async function toolRevokeResource(input, ctx) {
  const resources = requireResources(ctx);
  const resourceId = input.resourceId;
  if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) {
    throw new InvalidParamsError("wg_revoke_resource requires a 'resourceId' as returned by wg_resources");
  }
  let out;
  try {
    out = await resources.revoke({ resourceId });
  } catch (err) {
    throw callerFault(err);
  }
  if (out.ok !== true) return errorResult(out.code ?? "peer-refused", out.message ?? "revocation failed");
  ctx.log?.(`wg_revoke_resource id=${resourceId} delivered=${out.delivered === true} duplicate=${out.duplicate === true}`);
  return textResult({
    ok: true,
    resourceId,
    revoked: true,
    revokedAt: out.meta?.revokedAt ?? null,
    filename: out.meta?.filename ?? null,
    delivered: out.delivered === true,
    delivery: deliveryView(out.delivery),
    ...(out.duplicate === true ? { duplicate: true } : {}),
  });
}

// --- M5: the human-facing plane ---

function requireHumanFace(ctx) {
  requireWorkGroupRuntime(ctx);
  if (typeof ctx.summary !== "function" || typeof ctx.stageClose !== "function") {
    throw new RuntimeNotReadyError("summary runtime is not initialized");
  }
  return ctx;
}

/** One call, two faces: summaryText and stats come out of the same runtime computation. */
function toolSummary(_input, ctx) {
  const out = requireHumanFace(ctx).summary();
  return textResult({ ok: true, summaryText: out.summaryText, stats: out.stats });
}

function stageNameArg(value, field, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidParamsError(`${label} requires a non-empty string '${field}'`);
  }
  if ([...value].length > STAGE_NAME_MAX_CHARS) {
    throw new InvalidParamsError(`${label} '${field}' is limited to ${STAGE_NAME_MAX_CHARS} characters`);
  }
  return value;
}

async function toolStageClose(input, ctx) {
  const runtime = requireHumanFace(ctx);
  const stageName = stageNameArg(input.stageName, "stageName", "wg_stage_close");
  const nextStage =
    input.nextStage === undefined ? null : stageNameArg(input.nextStage, "nextStage", "wg_stage_close");
  let out;
  try {
    out = await runtime.stageClose({ stageName, nextStage });
  } catch (err) {
    throw callerFault(err);
  }
  return textResult({
    ok: true,
    stage: out.stage,
    nextStage: out.nextStage,
    currentStage: out.currentStage,
    archivedTaskIds: out.archivedTaskIds,
    summaryText: out.summaryText,
    delivered: out.delivery.filter((entry) => entry.delivered === true).length,
    // Every member, one row each: a delivered:false row is the honest report of a missed push.
    delivery: out.delivery,
  });
}

// --- M6: organisation ops ---

function requireOrgOps(ctx) {
  requireWorkGroupRuntime(ctx);
  if (!ctx.org || typeof ctx.org.leave !== "function") {
    throw new RuntimeNotReadyError("organisation runtime is not initialized");
  }
  return ctx.org;
}

/** Member-only, no arguments. The local exit always happens; the push only decides delivered. */
async function toolLeave(_input, ctx) {
  const org = requireOrgOps(ctx);
  let out;
  try {
    out = await org.leave();
  } catch (err) {
    throw callerFault(err);
  }
  ctx.log?.(`wg_leave workGroupId=${out.workGroupId} delivered=${out.delivered} archived=${out.archived}`);
  return textResult({
    ok: true,
    left: true,
    workGroupId: out.workGroupId,
    delivered: out.delivered === true,
    delivery: deliveryView(out.delivery),
    archived: out.archived === true,
  });
}

/** Leader-only, no arguments. The snapshot is packed before anything is cleared. */
async function toolDisband(_input, ctx) {
  const org = requireOrgOps(ctx);
  let out;
  try {
    out = await org.disband();
  } catch (err) {
    throw callerFault(err);
  }
  const delivered = out.notified.filter((entry) => entry.delivered === true).length;
  ctx.log?.(`wg_disband workGroupId=${out.workGroupId} notified=${delivered}/${out.notified.length}`);
  return textResult({
    ok: true,
    disbanded: true,
    workGroupId: out.workGroupId,
    snapshot: out.snapshot,
    delivered,
    notified: out.notified,
  });
}

/** Leader-only: the state changes hands only after the peer answers accepted:true. */
async function toolTransferLeader(input, ctx) {
  const org = requireOrgOps(ctx);
  const peerId = input.peerId;
  if (typeof peerId !== "string" || peerId === "") {
    throw new InvalidParamsError("wg_transfer_leader requires a string 'peerId'");
  }
  let out;
  try {
    out = await org.transfer({ peerId });
  } catch (err) {
    throw callerFault(err);
  }
  if (out.ok !== true) return errorResult(out.code ?? "peer-refused", out.message ?? "handover failed");
  ctx.log?.(`wg_transfer_leader newLeader=${peerId} tasks=${out.handedOver?.tasks ?? 0} resources=${out.handedOver?.resources ?? 0}`);
  return textResult({
    ok: true,
    transferred: true,
    newLeader: out.newLeader,
    handedOver: out.handedOver,
    role: out.role,
    workGroup: out.workGroup,
  });
}

// --- M7: the local Web panel finder -----------------------------------------------

/**
 * Read-only reporter for the panel instance wired in lib/instance.mjs. It never throws and
 * never needs the work group runtime: a machine with no panel (off, lost port, no identity)
 * just answers ok:false with the reason. The token rides in urlPath on purpose — it is the
 * same string stderr and the panel-token file already carry, and it is what makes the URL
 * recoverable from the client.
 */
function toolPanel(_input, ctx) {
  const view = typeof ctx?.panel?.view === "function" ? ctx.panel.view() : null;
  if (!view || view.ok !== true) {
    return textResult({ ok: false, reason: typeof view?.reason === "string" ? view.reason : "unavailable" });
  }
  return textResult({ ok: true, listening: true, port: view.port, urlPath: view.urlPath });
}

// --- M13: the multi-group plane (PLAN §6.7 工具面) ---------------------------------

/**
 * context.groups is the composition layer's view of "which groups does this instance belong to"
 * (built by lib/instance.mjs): { multi, current, list(), use(selector), view(selector),
 * memberSlot(workGroupId) }. Existing single-group contexts carry no groups at all — every
 * helper here then falls back to the plain single-group runtime, so a single-group instance
 * answers exactly what it answered before M13.
 */

// PLAN §6.7 第2条：id 前缀选择器至少这么长才参与匹配（防呆：太短的前缀歧义风险高）。
const GROUP_SELECTOR_MIN_PREFIX = 4;

/**
 * Best-effort member counts for the single-group fallback listing. status() rows already carry
 * the computed status; a hand-rolled fake context may not — memberStatus recomputes and never
 * throws. Rows with any other status (e.g. "left") simply do not count.
 */
function fallbackMemberCounts(ctx, view) {
  const counts = { active: 0, pending: 0, offline: 0 };
  const members = Array.isArray(view?.members) ? view.members : [];
  for (const member of members) {
    const status = typeof member?.status === "string" ? member.status : memberStatus(member, clock(ctx));
    if (status === "active" || status === "pending" || status === "offline") counts[status] += 1;
  }
  return counts;
}

/** Best-effort task counts for the fallback listing; a context without a task runtime reads 0. */
function fallbackTaskCounts(ctx) {
  const tasks = typeof ctx.tasks?.summary === "function" ? ctx.tasks.summary() : null;
  return { total: tasks?.total ?? 0, byStatus: tasks?.byStatus ?? {} };
}

/**
 * The wg_groups answer without a groups view: this one group, or nothing. M14（PLAN §6.9 设计
 * 5）：行也带身份 —— 没有 groups 视图的 context 只有唯一一个组，跑的就是主身份；ctx.identity
 * 缺字段（老形状的手造 context）就不加该键，行形状照旧。
 */
function fallbackGroupsListing(ctx) {
  const view = typeof ctx.workGroup?.status === "function" ? ctx.workGroup.status() : null;
  if (!view) return { current: null, multi: false, groups: [] };
  const identity =
    ctx.identity && typeof ctx.identity.instanceId === "string" && typeof ctx.identity.displayName === "string"
      ? { instanceId: ctx.identity.instanceId, name: ctx.identity.displayName, primary: true }
      : null;
  return {
    current: typeof view.workGroupId === "string" ? view.workGroupId : null,
    multi: false,
    groups: [
      {
        group: view.workGroupId,
        name: view.projectName,
        role: view.role,
        current: true,
        ...(identity ? { identity } : {}),
        members: fallbackMemberCounts(ctx, view),
        tasks: fallbackTaskCounts(ctx),
      },
    ],
  };
}

function toolGroups(_input, ctx) {
  requireRuntime(ctx);
  if (!ctx.groups) return textResult({ ok: true, ...fallbackGroupsListing(ctx) });
  const body = {
    ok: true,
    current: ctx.groups.current ?? null,
    multi: ctx.groups.multi === true,
    groups: ctx.groups.list(),
  };
  // 运期第四批 X 波：丢组提示 —— lost 是本调用域最近丢的组，lastDisbanded 是实例级最近一次
  // 解散记录（含该槽位现在是否为空）。按契约是否在场追加：组合层（lib/instance.mjs）的视图
  // 恒带这两处；直连本模块的手造 context（无登记表的桩）没有它们，保持四键形状。
  if (typeof ctx.groups.lost !== "undefined" || typeof ctx.groups.lastDisbanded === "function") {
    body.lost = typeof ctx.groups.lost !== "undefined" ? ctx.groups.lost ?? null : null;
    body.lastDisbanded = typeof ctx.groups.lastDisbanded === "function" ? ctx.groups.lastDisbanded() ?? null : null;
  }
  return textResult(body);
}

/**
 * wg_use without a groups view can only ever mean the instance's one group: the selector matches
 * it by full id, by a prefix of at least GROUP_SELECTOR_MIN_PREFIX characters, or by exact
 * project name. Anything else is unknown-group (a single group is never ambiguous).
 */
function fallbackUseMatches(view, selector) {
  if (!view || typeof selector !== "string") return false;
  if (typeof view.workGroupId === "string") {
    if (view.workGroupId === selector) return true;
    if (selector.length >= GROUP_SELECTOR_MIN_PREFIX && view.workGroupId.startsWith(selector)) return true;
  }
  return typeof view.projectName === "string" && view.projectName === selector;
}

/**
 * wg_use 的 unknown-group 报文：wg_use 的 group 是「要切的目标」，不经过 routeTool 的选择器
 * 解析，所以丢组提示在这里自己拼 —— 后缀口径与 routeTool 的 unknownGroupMessage 一致（解散/
 * 退出的时刻），错误码不变。前缀保持 wg_use 的原句（单引号，与 routeTool 的双引号句各自现状）；
 * 视图没有 lostMatch（旧形状的手造 context）或没命中丢失记录时报文逐字保持原句。
 */
function unknownUseGroupMessage(ctx, selector) {
  const base = `no work group of this instance matches '${selector}'`;
  if (typeof ctx.groups?.lostMatch !== "function") return base;
  const lost = ctx.groups.lostMatch(selector);
  if (!lost) return base;
  return lost.reason === "disbanded"
    ? `${base}: that group was disbanded at ${lost.at}`
    : `${base}: this machine left that group at ${lost.at}`;
}

function toolUse(input, ctx) {
  requireRuntime(ctx);
  const selector = input.group;
  if (typeof selector !== "string" || selector.trim() === "") {
    throw new InvalidParamsError("wg_use requires a non-empty string 'group'");
  }
  if (!ctx.groups || typeof ctx.groups.use !== "function") {
    const view = typeof ctx.workGroup?.status === "function" ? ctx.workGroup.status() : null;
    if (!fallbackUseMatches(view, selector)) {
      return errorResult("unknown-group", `no work group of this instance matches '${selector}'`);
    }
    return textResult({ ok: true, current: view.workGroupId, workGroup: view });
  }
  const out = ctx.groups.use(selector);
  if (!out || out.ok !== true) {
    const code = out?.error === "ambiguous-group" ? "ambiguous-group" : "unknown-group";
    const message =
      code === "ambiguous-group"
        ? `more than one work group of this instance matches '${selector}'; pass the full workGroupId`
        : unknownUseGroupMessage(ctx, selector);
    return errorResult(code, message);
  }
  return textResult({ ok: true, current: out.workGroupId, workGroup: ctx.groups.view(out.workGroupId) });
}

// --- dispatch ---

function isNotification(message) {
  return !Object.prototype.hasOwnProperty.call(message, "id");
}

function toolError(id, err) {
  if (err instanceof InvalidParamsError) {
    return makeError(id, ERROR_CODES.INVALID_PARAMS, err.message);
  }
  return makeError(id, ERROR_CODES.INTERNAL_ERROR, `Internal error: ${err?.message ?? String(err)}`);
}

export function handleMessage(message, ctx) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    return makeError(null, ERROR_CODES.INVALID_REQUEST, "Invalid JSON-RPC message: expected an object");
  }
  if (isNotification(message)) return null;

  const id = message.id;
  const method = message.method;
  if (typeof method !== "string") {
    return makeError(id, ERROR_CODES.INVALID_REQUEST, "Invalid JSON-RPC message: missing method");
  }

  switch (method) {
    case "initialize": {
      const params = message.params && typeof message.params === "object" ? message.params : {};
      return makeResult(id, buildInitializeResult(params.protocolVersion));
    }
    case "ping":
      return makeResult(id, {});
    case "tools/list":
      return makeResult(id, { tools: TOOLS });
    case "tools/call": {
      const params = message.params && typeof message.params === "object" ? message.params : {};
      try {
        const result = callTool(params.name, params.arguments, ctx);
        if (result && typeof result.then === "function") {
          return result.then(
            (value) => makeResult(id, value),
            (err) => toolError(id, err),
          );
        }
        return makeResult(id, result);
      } catch (err) {
        return toolError(id, err);
      }
    }
    default:
      return makeError(id, ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}
