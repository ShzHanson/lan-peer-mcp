// M7 (PLAN §6.1 实现定稿): the local read-only Web panel. One extra HTTP server bound to
// 127.0.0.1 only — never on the LAN-visible peer port — serving a single embedded HTML page
// and one /state JSON view. The panel knows nothing about stores: every piece of data comes
// from the injected buildState() callback, which the instance wires to the exact builder the
// wg_status tool uses, so the panel and the tool face can never drift apart.
//
// Every request passes the same gate: the per-start token (query ?token= or the
// x-panel-token header) must match, and when a request carries Origin/Referer their host
// must equal this panel's host:port (anti cross-site). Rejections are bare plain text —
// no token, no stateDir, no path ever appears in any response or error.
//
// Token lifecycle: generated once per start (crypto.randomBytes, 32 hex chars), the full URL
// is logged through the injected log (stderr on both faces) and kept in <stateDir>/panel-token
// (0600). A restart generates a fresh token, so old links die naturally.
//
// M7 V2 (PLAN §6.1 写操作定稿, 2026-12-12): four write operations ride the SAME server —
// approve / spawn / interrupt / disband, POST only. The shell owns nothing but the gates
// (same token + Origin/Referer check as the read face, 16 KiB JSON body cap, the disband
// confirm === projectName check) and the routing: every action body is delegated to the
// injected actions() table, which lib/instance.mjs builds from the very wg_* tool functions
// the MCP face dispatches — no second copy of any rule lives here. The table is re-asked on
// every request, so a role change (create / join / disband) flips without a restart; a null
// table (member role, no group) means the write face is not mounted and every POST is 403.
//
// M13 (PLAN §6.7 单实例多组): one instance can sit in several groups at once. The read face
// forwards a ?group= selector to buildState({ group }) — no parameter keeps the historical
// zero-argument call, so single-group payloads stay exactly as before. The write face asks
// the injected actions() WITH that selector (taken from body.group); a plain table keeps
// working unchanged (selector ignored). The page header gains a server-rendered group
// switcher when the /state payload carries more than one group — rendered at page-serve time
// from the same builder with the same selector, never for a single group (that page stays
// byte-identical to the pre-M13 template), and every payload-derived string is escaped.
// The token is still never embedded server-side: switch buttons carry data-group only, the
// page script builds the navigation URL itself and keeps polling/writing the viewed group.
//
// Handle shape mirrors the peer server: listen() resolves with the real address, close() is
// idempotent, failures never throw out of the module. Nothing here ever writes to stdout —
// logging goes through the injected log callback only.

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { randomBytes } from "node:crypto";

import { ensureDir0700 } from "./identity.mjs";

export const PANEL_HOST = "127.0.0.1";
export const PANEL_DEFAULT_PORT = 7780;
export const PANEL_PORT_ENV = "LAN_PEER_MCP_PANEL_PORT";
export const PANEL_TOKEN_FILE_NAME = "panel-token";
// M7 V2 门禁：POST JSON 体上限 16 KiB（超限整包拒绝，一个字节都不交给动作面）。
export const PANEL_POST_BODY_MAX_BYTES = 16 * 1024;

// The four V2 write routes. Anything else stays 404, and every one of them answers 403
// unless the instance hands over a non-null actions table (role=leader) for this request.
const WRITE_ROUTES = Object.freeze({
  "/approve": "approve",
  "/spawn": "spawn",
  "/interrupt": "interrupt",
  "/disband": "disband",
});

function plain(res, status, text) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

function json(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(payload));
}

/**
 * Collect the request body up to the cap. Resolves null when the body ran over 16 KiB —
 * the caller answers 400 and none of those bytes are ever parsed or passed on.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooBig = false;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > PANEL_POST_BODY_MAX_BYTES) tooBig = true;
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(tooBig ? null : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// M13：组名/选择器是载荷带来的外部字符串，进服务端渲染的 HTML 前一律转义 —— 效果与页面
// 既有的 textContent 手法同一（& < > " ' 全收，文本与属性值都安全）。
function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * M13：?group= 组选择器 —— 去首尾空白后的非空字符串 → { group }；缺省/空串/纯空白 → null
 * （buildState 保持零参数调用，既有用例钉着这个调用形状）。
 */
function groupQuery(url) {
  const raw = url.searchParams.get("group");
  return typeof raw === "string" && raw.trim() !== "" ? { group: raw.trim() } : null;
}

// M13 组切换块的样式随块内联：单组页面（没有这块）与静态模板保持逐字一致，静态 <style>
// 里不出现任何切换标记的类名。
const GROUP_SWITCHER_STYLE = `<style>
  .group-tabs { display: inline-flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-left: auto; }
  .group-tabs-label { color: #8792a6; font-size: 12px; }
  .group-tab { background: #202940; color: #d7dde8; border: 1px solid #2a3550; border-radius: 4px;
               padding: 3px 10px; font: inherit; font-size: 12px; cursor: pointer; }
  .group-tab:hover { background: #2a3550; }
  .group-tab-viewed { background: #2a3550; border-color: #5b6c96; color: #e8edf6; font-weight: 600; }
  .group-tab-role { color: #8792a6; font-weight: 400; margin-left: 6px; font-size: 11px; }
</style>`;

/**
 * M13 组切换（服务端渲染）：/state 载荷带多于一行的 groups 时，渲染一组切换按钮 —— 每组
 * 一枚（组名 + 角色标注），正在查看的那枚带 group-tab-viewed 高亮标记。查看中的组与 /state
 * 的选组口径一致：?group= 命中哪行的 group 值就是哪行；缺省或没命中（未知/非法选择器，
 * 实例侧兜底为看当前组）→ 标记 current 的那行。按钮不带 href —— 令牌永不服务端内嵌
 * （页面既有口径），跳转 URL 由页面脚本用 data-group 与自己手里的令牌拼。单组（载荷没有
 * groups 或至多一行）→ null，页面照旧。
 * M14（PLAN §6.9 设计 7）：行的 identity.name（该槽位以哪个身份运行）存在时在组名后面追加
 * 一枚身份标注 —— 同一个组的两个身份各占一个槽位时，两枚按钮光靠组名分不清。行没带
 * identity（旧形状的手造载荷）时按钮与 M13 的 HTML 逐字一致。
 */
function groupSwitcherHtml(payload, selector) {
  const rows = payload && typeof payload === "object" && Array.isArray(payload.groups) ? payload.groups : [];
  if (rows.length <= 1) return null;
  let viewed = -1;
  if (typeof selector === "string" && selector !== "") {
    viewed = rows.findIndex((row) => !!row && typeof row === "object" && row.group === selector);
  }
  if (viewed < 0) viewed = rows.findIndex((row) => !!row && typeof row === "object" && row.current === true);
  if (viewed < 0) viewed = 0;
  const buttons = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== "object") continue;
    const groupValue = typeof row.group === "string" ? row.group : "";
    const name = typeof row.name === "string" && row.name !== "" ? row.name : groupValue === "" ? "—" : groupValue;
    const role = typeof row.role === "string" && row.role !== "" ? row.role : "—";
    const identityName =
      typeof row.identity === "object" && row.identity !== null && typeof row.identity.name === "string" && row.identity.name !== ""
        ? row.identity.name
        : null;
    const cls = i === viewed ? "group-tab group-tab-viewed" : "group-tab";
    buttons.push(
      `<button type="button" class="${cls}" data-group="${escapeHtml(groupValue)}">` +
        `${escapeHtml(name)}` +
        (identityName === null ? "" : `<span class="group-tab-role">${escapeHtml(identityName)}</span>`) +
        `<span class="group-tab-role">${escapeHtml(role)}</span></button>`,
    );
  }
  if (buttons.length <= 1) return null;
  return (
    GROUP_SWITCHER_STYLE +
    `<nav class="group-tabs" id="group-tabs"><span class="group-tabs-label">工作组：</span>${buttons.join("")}</nav>`
  );
}

// The page is one static string: no framework, no external fetch, and the token is never
// embedded server-side — the client reads it from its own location.search (and keeps it in
// sessionStorage for reloads without the query). All field values are rendered through
// textContent, so names from the work group can never inject markup.
const PANEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>lan-peer-mcp 本地看板</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0f1420; color: #d7dde8;
         font: 14px/1.55 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
  header { padding: 14px 20px; border-bottom: 1px solid #232b3d; display: flex;
           flex-wrap: wrap; gap: 4px 18px; align-items: baseline; }
  header h1 { font-size: 16px; margin: 0; color: #e8edf6; font-weight: 600; }
  header .sub { color: #8792a6; font-size: 12px; }
  #banner { display: none; padding: 8px 20px; background: #4a1d24; color: #f2b8c0; font-size: 13px; }
  main { padding: 16px 20px 48px; display: grid; gap: 14px; max-width: 1280px; }
  section { background: #161d2c; border: 1px solid #232b3d; border-radius: 8px; padding: 12px 14px; }
  section h2 { margin: 0 0 10px; font-size: 13px; color: #9fb0cc; font-weight: 600; letter-spacing: .04em; }
  .kv { display: flex; flex-wrap: wrap; gap: 6px 26px; }
  .kv > div > .k { color: #8792a6; margin-right: 6px; font-size: 12px; }
  .members { display: flex; flex-wrap: wrap; gap: 10px; }
  .card { background: #1b2436; border: 1px solid #2a3550; border-radius: 6px; padding: 8px 12px; min-width: 230px; }
  .card .name { font-weight: 600; color: #e8edf6; }
  .pill { display: inline-block; background: #202940; border-radius: 10px; padding: 1px 8px;
          margin: 2px 4px 0 0; font-size: 11px; color: #b9c4d8; }
  .st-active { color: #7ec27e; } .st-pending { color: #d9b45c; }
  .st-offline { color: #8792a6; } .st-left { color: #d67777; }
  .board { display: grid; grid-template-columns: repeat(5, minmax(150px, 1fr)); gap: 10px; }
  .col { background: #131a29; border: 1px solid #202940; border-radius: 6px; padding: 8px; min-height: 60px; }
  .col h3 { margin: 0 0 8px; font-size: 12px; color: #9fb0cc; font-weight: 600; }
  .col h3 .n { color: #5f6d85; font-weight: 400; }
  .task { background: #1b2436; border: 1px solid #2a3550; border-radius: 6px; padding: 6px 8px;
          margin-bottom: 8px; font-size: 12px; }
  .task .t { color: #e8edf6; font-weight: 600; word-break: break-all; }
  .task .m { color: #8792a6; display: block; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { text-align: left; padding: 4px 10px 4px 0; border-bottom: 1px solid #202940; }
  th { color: #8792a6; font-weight: 500; }
  .muted { color: #8792a6; }
  #updated { font-size: 12px; color: #5f6d85; }
  .ok { color: #7ec27e; } .bad { color: #d67777; }
  /* M7 V2 写操作（leader 专属控件，member 视图不渲染任何一条） */
  button.act { background: #202940; color: #d7dde8; border: 1px solid #2a3550; border-radius: 4px;
               padding: 3px 10px; font: inherit; font-size: 12px; cursor: pointer; margin-top: 4px; }
  button.act:hover { background: #2a3550; }
  button.act:disabled { opacity: .5; cursor: default; }
  button.act.danger { color: #f2b8c0; border-color: #4a1d24; }
  .result { margin-left: 8px; font-size: 12px; }
  #spawn-form { display: grid; gap: 8px; max-width: 560px; }
  #spawn-form label { display: grid; gap: 2px; font-size: 12px; color: #9fb0cc; }
  #spawn-form input, #spawn-form textarea, #spawn-form select {
    background: #131a29; color: #d7dde8; border: 1px solid #2a3550; border-radius: 4px;
    padding: 4px 6px; font: inherit; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
</style>
</head>
<body>
<header>
  <h1>lan-peer-mcp 本地看板</h1>
  <span class="sub">只读 · 每 3 秒轮询 /state</span>
  <span class="sub" id="updated">连接中…</span>
</header>
<div id="banner"></div>
<main>
  <section>
    <h2>工作组</h2>
    <div class="kv" id="group-kv"></div>
  </section>
  <section>
    <h2>成员</h2>
    <div class="members" id="members"></div>
  </section>
  <section id="leader" hidden>
    <h2>leader 操作（写）</h2>
    <form id="spawn-form">
      <div class="row">
        <label>成员 <select id="spawn-member"></select></label>
        <label>模型 <select id="spawn-model"></select></label>
      </div>
      <label>标题 <input id="spawn-title" type="text" maxlength="200"></label>
      <label>指令 <textarea id="spawn-instruction" rows="3"></textarea></label>
      <div class="row">
        <button type="submit" class="act">派工</button>
        <span id="spawn-result" class="result"></span>
      </div>
    </form>
  </section>
  <section>
    <h2>任务看板</h2>
    <div class="board" id="board"></div>
  </section>
  <section>
    <h2>资源清单</h2>
    <table>
      <thead><tr><th>文件名</th><th>大小</th><th>过期时间</th></tr></thead>
      <tbody id="resources"></tbody>
    </table>
  </section>
  <section>
    <h2>阶段历史</h2>
    <table>
      <thead><tr><th>#</th><th>阶段名</th><th>收尾时间</th></tr></thead>
      <tbody id="stages"></tbody>
    </table>
  </section>
  <section>
    <h2>唤醒器</h2>
    <div class="kv" id="wake-kv"></div>
  </section>
</main>
<script>
(function () {
  "use strict";
  var STORE_KEY = "lan-peer-mcp-panel-token";
  var token = new URLSearchParams(location.search).get("token") || "";
  if (token) { try { sessionStorage.setItem(STORE_KEY, token); } catch (e) {} }
  if (!token) { try { token = sessionStorage.getItem(STORE_KEY) || ""; } catch (e) {} }
  // M13：?group= 选定这次页面加载要看的组（页头服务端渲染的组切换块与它同源）——这一页的
  // 轮询与写请求都跟着它走；URL 里没有就是默认组，与现状逐字一致。
  var viewGroup = (new URLSearchParams(location.search).get("group") || "").trim();
  // M13 组切换跳转：服务端渲染的切换按钮只带 data-group、不带令牌（令牌永不服务端内嵌的
  // 页面口径）——点一枚按钮跳到 /?token=…&group=<encodeURIComponent(该行的 group 值)>，
  // 之后这页的轮询与写请求都作用于那个组。单组页面没有切换块，这个委托监听空转。
  document.querySelector("header").addEventListener("click", function (ev) {
    var btn = ev.target && typeof ev.target.closest === "function" ? ev.target.closest("button[data-group]") : null;
    if (!btn) return;
    var group = btn.getAttribute("data-group") || "";
    if (group === "") return;
    location.href = "/?token=" + encodeURIComponent(token) + "&group=" + encodeURIComponent(group);
  });

  var banner = document.getElementById("banner");
  var updated = document.getElementById("updated");
  var nodes = {
    group: document.getElementById("group-kv"),
    members: document.getElementById("members"),
    board: document.getElementById("board"),
    resources: document.getElementById("resources").querySelector("tbody") || document.getElementById("resources"),
    stages: document.getElementById("stages").querySelector("tbody") || document.getElementById("stages"),
    wake: document.getElementById("wake-kv")
  };

  var STATUS_TEXT = { pending: "待派", assigned: "已派", running: "进行中", reported: "已复命",
                      interrupted: "已打断", done: "已完成", active: "在线", offline: "离线",
                      left: "已退出" };
  var STATUS_CLASS = { active: "st-active", pending: "st-pending", offline: "st-offline", left: "st-left" };
  var COLUMNS = ["pending", "assigned", "reported", "interrupted", "done"];

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function rel(isoText) {
    if (typeof isoText !== "string" || isoText === "") return "—";
    var ms = Date.parse(isoText);
    if (Number.isNaN(ms)) return "—";
    var s = Math.round((Date.now() - ms) / 1000);
    if (s < 0) s = 0;
    if (s < 60) return s + " 秒前";
    if (s < 3600) return Math.floor(s / 60) + " 分钟前";
    if (s < 86400) return Math.floor(s / 3600) + " 小时前";
    return Math.floor(s / 86400) + " 天前";
  }
  function kv(parent, key, value) {
    var row = el("div");
    row.appendChild(el("span", "k", key));
    row.appendChild(el("span", null, value));
    parent.appendChild(row);
  }
  function statusSpan(status) {
    var known = Object.prototype.hasOwnProperty.call(STATUS_TEXT, status);
    return el("span", STATUS_CLASS[status] || null, known ? STATUS_TEXT[status] : String(status || "—"));
  }

  function renderGroup(s) {
    var box = nodes.group;
    box.textContent = "";
    var id = s.identity || {};
    var wg = s.workGroup || {};
    var members = Array.isArray(wg.members) ? wg.members : [];
    kv(box, "工作组", wg.projectName || "（未建组）");
    kv(box, "我的角色", id.role || "unassigned");
    kv(box, "实例 id", id.instanceId ? String(id.instanceId).slice(0, 8) : "—");
    var server = s.server || {};
    kv(box, "服务", (server.name || "lan-peer-mcp") + " v" + (server.version || "?"));
    var leaderText;
    if (id.role === "leader") leaderText = "我（本机）";
    else if (members.length > 0) leaderText = String(members[0].name) + "（" + (STATUS_TEXT[members[0].status] || members[0].status) + "）";
    else leaderText = "—";
    kv(box, "leader", leaderText);
    var transport = s.transport || {};
    kv(box, "peer 传输", transport.listening ? "监听中，端口 " + transport.port
      : "未监听" + (transport.reason ? "（" + transport.reason + "）" : ""));
  }

  function renderMembers(s) {
    var box = nodes.members;
    box.textContent = "";
    var wg = s.workGroup || {};
    var members = Array.isArray(wg.members) ? wg.members : [];
    if (members.length === 0) {
      box.appendChild(el("span", "muted", "（无成员行）"));
      return;
    }
    for (var i = 0; i < members.length; i++) {
      var m = members[i];
      var card = el("div", "card");
      var head = el("div");
      head.appendChild(el("span", "name", m.name || m.peerId));
      head.appendChild(el("span", null, " "));
      head.appendChild(statusSpan(m.status));
      card.appendChild(head);
      card.appendChild(el("div", "muted", "最近心跳：" + rel(m.lastSeenAt)));
      if (Array.isArray(m.wakeModels) && m.wakeModels.length > 0) {
        var pills = el("div");
        for (var j = 0; j < m.wakeModels.length; j++) pills.appendChild(el("span", "pill", m.wakeModels[j]));
        card.appendChild(pills);
      }
      box.appendChild(card);
    }
  }

  function renderBoard(s) {
    var box = nodes.board;
    box.textContent = "";
    var tasks = s.tasks || {};
    var items = Array.isArray(tasks.items) ? tasks.items : [];
    var byStatus = tasks.byStatus || {};
    for (var c = 0; c < COLUMNS.length; c++) {
      var status = COLUMNS[c];
      var col = el("div", "col");
      var head = el("h3", null, STATUS_TEXT[status] || status);
      head.appendChild(el("span", "n", " " + (byStatus[status] === undefined ? 0 : byStatus[status])));
      col.appendChild(head);
      var shown = 0;
      for (var i = 0; i < items.length; i++) {
        var task = items[i];
        if (task.status !== status) continue;
        shown += 1;
        var card = el("div", "task");
        card.appendChild(el("div", "t", task.title || task.taskId));
        card.appendChild(el("span", "m", "负责人 " + (task.assigneePeerId ? String(task.assigneePeerId).slice(0, 8) : "—")));
        card.appendChild(el("span", "m", "模型 " + (task.model || "—")));
        card.appendChild(el("span", "m", "更新 " + rel(task.updatedAt)));
        card.appendChild(el("span", "m", task.report ? "复命：有" : "复命：无"));
        col.appendChild(card);
      }
      if (shown === 0) col.appendChild(el("span", "muted", "—"));
      box.appendChild(col);
    }
  }

  function renderTable(tbody, rows, cells) {
    tbody.textContent = "";
    if (rows.length === 0) {
      var tr = el("tr");
      var td = el("td", "muted", "（暂无）");
      td.colSpan = cells.length;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    for (var i = 0; i < rows.length; i++) {
      var tr2 = el("tr");
      var values = cells(rows[i]);
      for (var j = 0; j < values.length; j++) {
        var cell = el("td", null, values[j].text);
        if (values[j].title) cell.setAttribute("title", values[j].title);
        tr2.appendChild(cell);
      }
      tbody.appendChild(tr2);
    }
  }

  function render(s) {
    renderGroup(s);
    renderMembers(s);
    renderBoard(s);
    renderTable(nodes.resources, Array.isArray(s.resources) ? s.resources : [], function (r) {
      return [
        { text: r.filename || "—" },
        { text: typeof r.bytes === "number" ? r.bytes + " B" : "—" },
        { text: rel(r.expiresAt), title: r.expiresAt || "" }
      ];
    });
    renderTable(nodes.stages, Array.isArray(s.stages) ? s.stages : [], function (st) {
      return [
        { text: st.index === undefined || st.index === null ? "—" : st.index },
        { text: st.name || "—" },
        { text: rel(st.closedAt), title: st.closedAt || "" }
      ];
    });
    var wake = nodes.wake;
    wake.textContent = "";
    var w = s.wake || {};
    kv(wake, "启用", w.enabled ? "是" : "否");
    kv(wake, "通道", w.channel || "—");
    kv(wake, "可唤醒模型", Array.isArray(w.models) && w.models.length > 0 ? w.models.join("、") : "—");
    kv(wake, "进行中 / 已尝试", (w.running === undefined ? "—" : w.running) + " / " + (w.attempted === undefined ? "—" : w.attempted));
    kv(wake, "会话", w.hasSession ? "有" : "无");
    kv(wake, "最近唤醒", w.lastAt ? rel(w.lastAt) + (w.lastCode ? "（" + w.lastCode + "）" : "") : "—");
  }

  function showBanner(text) {
    banner.textContent = text;
    banner.style.display = "block";
    updated.textContent = "已断开";
    updated.className = "bad";
  }
  function showAlive(at) {
    banner.style.display = "none";
    updated.textContent = "已更新 " + new Date(at).toTimeString().slice(0, 8);
    updated.className = "ok";
  }

  function tick() {
    var startedAt = Date.now();
    // M13：带了 ?group= 的页面轮询保持所选组（/state?token=…&group=…）；没带就与现状逐字一致。
    var stateUrl = "/state?token=" + encodeURIComponent(token);
    if (viewGroup !== "") stateUrl += "&group=" + encodeURIComponent(viewGroup);
    fetch(stateUrl, { cache: "no-store" })
      .then(function (res) {
        if (res.status === 403) {
          showBanner("令牌校验失败：面板重启后会换新令牌，请用 stderr 或 panel-token 文件里的最新地址重新打开本页");
          return null;
        }
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (state) {
        if (state === null) return;
        render(state);
        showAlive(startedAt);
      })
      .catch(function () {
        showBanner("与面板服务断开（本机 127.0.0.1），每 3 秒自动重试");
      });
  }

  // --- M7 V2 写操作（仅 leader 可见，只读渲染一字未动） ---------------------------------
  // 上面的只读渲染保持原样；这里在每次 render 之后追加一次 decorate：给 pending 成员卡加
  // 「批准」、给 assigned/running/interrupted 任务卡加「打断」、组头加「解散」，并驱动
  // leader 操作区的派工表单。每个 POST 都带同一个 token，结果行内显示 ok 或工具面原样
  // 错误码 —— 不吞、不改、不翻译。
  var leaderBox = document.getElementById("leader");
  var spawnForm = document.getElementById("spawn-form");
  var memberSelect = document.getElementById("spawn-member");
  var modelSelect = document.getElementById("spawn-model");
  var titleInput = document.getElementById("spawn-title");
  var instructionInput = document.getElementById("spawn-instruction");
  var spawnResult = document.getElementById("spawn-result");
  var latest = null;
  var INTERRUPTIBLE = { assigned: true, running: true, interrupted: true };

  function post(path, payload, onDone) {
    var body = payload || {};
    // M13：多组页面（轮询载荷的 groups 多于一行）给每个写请求体带上正在看的组 —— 批准/
    // 派工/打断/解散都作用于那个组；单组载荷不带（与现状逐字一致）。点击回调里的 body
    // 都是现造的字面量，就地补一个 group 键没有别的副作用；group 值进 URL 时另有
    // encodeURIComponent（见上方跳转与轮询）。
    if (viewGroup !== "" && latest && Array.isArray(latest.groups) && latest.groups.length > 1 && body.group === undefined) {
      body.group = viewGroup;
    }
    fetch(path + "?token=" + encodeURIComponent(token), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload || {})
    })
      .then(function (res) {
        return res.json().catch(function () { return { ok: false, error: "HTTP " + res.status }; });
      })
      .then(onDone)
      .catch(function () { onDone({ ok: false, error: "network" }); });
  }

  function note(node, out) {
    node.textContent = out && out.ok === true ? "ok" : String((out && out.error) || "error");
    node.className = "result " + (out && out.ok === true ? "ok" : "bad");
  }

  function showInline(host, out) {
    host.appendChild(el("span", "result " + (out && out.ok === true ? "ok" : "bad"),
      out && out.ok === true ? "ok" : String((out && out.error) || "error")));
  }

  function inlineWrite(host, cls, label, path, body) {
    var btn = el("button", "act" + (cls ? " " + cls : ""), label);
    btn.type = "button";
    btn.addEventListener("click", function () {
      btn.disabled = true;
      post(path, body(), function (out) {
        btn.disabled = false;
        // 上一次的行内结果不堆叠：同一张卡只留最新一条。
        var stale = host.querySelectorAll("span.result");
        for (var i = 0; i < stale.length; i++) stale[i].parentNode.removeChild(stale[i]);
        showInline(host, out);
      });
    });
    host.appendChild(btn);
  }

  function membersOf(s) {
    return s && s.workGroup && Array.isArray(s.workGroup.members) ? s.workGroup.members : [];
  }

  function fillModels() {
    var peer = memberSelect.value;
    var models = [];
    var members = membersOf(latest);
    for (var i = 0; i < members.length; i++) {
      if (members[i].peerId === peer && Array.isArray(members[i].wakeModels)) models = members[i].wakeModels;
    }
    modelSelect.textContent = "";
    var blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "默认（白名单第一条）";
    modelSelect.appendChild(blank);
    for (var j = 0; j < models.length; j++) {
      var opt = document.createElement("option");
      opt.value = models[j];
      opt.textContent = models[j];
      modelSelect.appendChild(opt);
    }
  }

  function fillForm(s) {
    var members = membersOf(s);
    var previous = memberSelect.value;
    memberSelect.textContent = "";
    for (var i = 0; i < members.length; i++) {
      if (members[i].status !== "active") continue;
      var opt = document.createElement("option");
      opt.value = members[i].peerId;
      opt.textContent = members[i].name || members[i].peerId;
      memberSelect.appendChild(opt);
    }
    for (var j = 0; j < memberSelect.options.length; j++) {
      if (memberSelect.options[j].value === previous) { memberSelect.value = previous; break; }
    }
    fillModels();
  }

  function decorate(s) {
    latest = s;
    var isLeader = !!(s && s.identity && s.identity.role === "leader");
    leaderBox.hidden = !isLeader;
    if (!isLeader) return;
    // 组头「解散」：prompt 输入组名，服务端要求 confirm === 组名，不符一律 400。
    inlineWrite(nodes.group, "danger", "解散工作组", "/disband", function () {
      var name = window.prompt("输入工作组名以确认解散：", "");
      return { confirm: name === null ? "" : name };
    });
    // pending 成员卡「批准」：卡片顺序与 members 一致（renderMembers 按序建卡）。
    var members = membersOf(s);
    var cards = nodes.members.children;
    for (var i = 0; i < members.length && i < cards.length; i++) {
      if (members[i].status === "pending") {
        (function (peerId) {
          inlineWrite(cards[i], "", "批准", "/approve", function () { return { peerId: peerId }; });
        })(members[i].peerId);
      }
    }
    // assigned/running/interrupted 任务卡「打断」：卡片顺序跟随 renderBoard 的同序遍历。
    var items = s.tasks && Array.isArray(s.tasks.items) ? s.tasks.items : [];
    var cursor = {};
    for (var j = 0; j < items.length; j++) {
      var t = items[j];
      var colIndex = -1;
      for (var c = 0; c < COLUMNS.length; c++) if (COLUMNS[c] === t.status) colIndex = c;
      if (colIndex < 0) continue;
      var k = cursor[t.status] || 0;
      cursor[t.status] = k + 1;
      if (!INTERRUPTIBLE[t.status]) continue;
      var col = nodes.board.children[colIndex];
      var card = col ? col.children[k + 1] : null; // children[0] 是列头 h3
      if (!card) continue;
      (function (peerId, taskId) {
        inlineWrite(card, "", "打断", "/interrupt", function () { return { peerId: peerId, taskId: taskId }; });
      })(t.assigneePeerId, t.taskId);
    }
    fillForm(s);
  }

  memberSelect.addEventListener("change", fillModels);
  spawnForm.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var body = { peerId: memberSelect.value, title: titleInput.value, instruction: instructionInput.value };
    if (modelSelect.value !== "") body.model = modelSelect.value;
    post("/spawn", body, function (out) {
      note(spawnResult, out);
      if (out && out.ok === true) {
        titleInput.value = "";
        instructionInput.value = "";
        modelSelect.value = "";
      }
    });
  });

  // 挂接点：只重绑 render 这一个名字，tick 与只读 render 本体一字未改。
  var renderReadOnly = render;
  render = function (s) {
    renderReadOnly(s);
    decorate(s);
  };

  tick();
  setInterval(tick, 3000);
})();
</script>
</body>
</html>
`;

/**
 * @param {(query?: { group: string }) => object} [buildState] the /state builder, wired by
 *        lib/instance.mjs to the same view wg_status uses. M13: called with ZERO arguments
 *        when the URL carries no group selector (the historical call shape, pinned by the
 *        existing tests) and with `{ group: "<trimmed ?group= value>" }` when it does. The
 *        page (/) is built from the same call, so the header's group switcher (M13, rendered
 *        server-side only when the payload carries more than one group) always matches what
 *        the page is about to poll.
 * @param {((selector: string | null) => null | object) | object | null} [actions] M7 V2 write
 *        face, asked fresh on every POST. M13: a function is asked with the request's group
 *        selector — body.group (trimmed, non-empty string) or null — and must return the table
 *        for THAT group; a null table means the write face is not mounted for it (member role
 *        / no group / unwired) and the POST is 403. A plain table still works exactly as
 *        before (the selector is ignored). The table carries `projectName` (the disband
 *        confirm value — the SELECTED group's name) plus one entry per operation; each entry
 *        takes the parsed JSON body verbatim (body.group included — the instance routes on it)
 *        and resolves `{ status, payload }` — the tool-face outcome, codes untouched — which
 *        the shell answers as-is. lib/instance.mjs builds it from the wg_* tool implementations.
 */
export function createPanelServer({
  stateDir,
  host = PANEL_HOST,
  port = PANEL_DEFAULT_PORT,
  log = () => {},
  buildState,
  actions = null,
} = {}) {
  if (typeof stateDir !== "string" || stateDir === "") {
    throw new TypeError("panel server needs a stateDir");
  }
  if (typeof buildState !== "function") {
    throw new TypeError("panel server needs a buildState callback");
  }
  const token = randomBytes(16).toString("hex");
  let listening = false;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      // A failed view must not leak anything: bare text, reason only in the log callback.
      log(`panel request failed: ${err?.message ?? String(err)}`);
      if (!res.headersSent) plain(res, 500, "internal");
      else res.end();
    });
  });

  function boundPort() {
    const info = server.address();
    return info && typeof info === "object" ? info.port : port;
  }

  function selfHost() {
    return `${host}:${boundPort()}`;
  }

  /**
   * The one gate every request passes. Token via query or header; and when the client sends
   * Origin/Referer (browsers do, on cross-site and some same-site requests) their host must
   * be this panel's own host:port — anything else is treated as cross-site and dropped.
   */
  function authorized(req, url) {
    const supplied = url.searchParams.get("token") ?? req.headers["x-panel-token"];
    if (typeof supplied !== "string" || supplied.length === 0 || supplied !== token) return false;
    for (const name of ["origin", "referer"]) {
      const value = req.headers[name];
      if (value === undefined || value === "") continue;
      if (typeof value !== "string") return false;
      try {
        if (new URL(value).host !== selfHost()) return false;
      } catch {
        return false; // unparseable Origin/Referer is never trusted
      }
    }
    return true;
  }

  /**
   * M7 V2: the POST half. Gate order is deliberate — only the four write routes are write
   * requests (anything else on POST stays 404, exactly as before V2); then the body cap →
   * 400 and body shape → 400. M13 moved the role gate behind the body: the group selector
   * lives IN the body, so actions() (when a function) is asked with it — body.group (trimmed,
   * non-empty string) or null — and must hand back the table for THAT group; no table (member
   * role for the selected group, group-less, unwired) means the write face is not mounted →
   * 403. Then the disband confirm check — against the SELECTED table's projectName, i.e. the
   * name of the group being viewed. Only then does the action run with the body passed
   * through verbatim (the instance reads body.group itself), and its outcome
   * ({ status, payload } from the tool face) is answered verbatim: codes pass through
   * unswallowed, unrewritten, untranslated.
   */
  async function writeRequest(req, res, url) {
    const name = WRITE_ROUTES[url.pathname];
    if (name === undefined) return plain(res, 404, "not-found");
    const raw = await readBody(req);
    if (raw === null) return plain(res, 400, "body-too-large");
    let body;
    if (raw.trim() === "") {
      body = {};
    } else {
      try {
        body = JSON.parse(raw);
      } catch {
        return plain(res, 400, "bad-json");
      }
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return plain(res, 400, "bad-json");
    // M13：body.group（非空字符串，去首尾空白）选出这次写操作对应的组；普通表忽略选择器照旧。
    const rawGroup = body.group;
    const selector = typeof rawGroup === "string" && rawGroup.trim() !== "" ? rawGroup.trim() : null;
    const table = typeof actions === "function" ? actions(selector) : actions;
    if (!table || typeof table !== "object" || typeof table[name] !== "function") {
      return plain(res, 403, "forbidden");
    }
    if (name === "disband") {
      // 解散的双重确认：confirm 必须等于所选组的组名，否则连工具面都不碰（UI 引导输入）。
      const expected = typeof table.projectName === "string" ? table.projectName : null;
      if (expected === null || body.confirm !== expected) return plain(res, 400, "confirm-mismatch");
    }
    const out = await table[name](body);
    const status = Number.isInteger(out?.status) ? out.status : 500;
    const payload = out?.payload && typeof out.payload === "object" ? out.payload : { ok: false, error: "internal" };
    return json(res, status, payload);
  }

  /**
   * M13：页面 = 静态模板 +（多组时）服务端渲染的组切换块，渲染用的是与 /state 完全相同的
   * buildState 调用形状（?group= 转发、缺省零参数）—— 切换块与这一页将要轮询的载荷不可能
   * 各看各的组。buildState 抛错时不拦页面：照旧出无切换块的页，轮询起来后内容照常刷新。
   */
  function pageHtml(url) {
    const selector = groupQuery(url);
    let switcher = null;
    try {
      switcher = groupSwitcherHtml(
        selector === null ? buildState() : buildState(selector),
        selector === null ? null : selector.group,
      );
    } catch {
      switcher = null; // 载荷暂不可得 → 无切换块的页
    }
    if (switcher === null) return PANEL_HTML;
    // 函数形式的 replace：组名里可能有 "$&" 一类的序列，不能让 replace 当替换模式解释。
    return PANEL_HTML.replace("</header>", () => switcher + "</header>");
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!authorized(req, url)) return plain(res, 403, "forbidden");
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "POST") return writeRequest(req, res, url);
    if (method !== "GET") return plain(res, 404, "not-found");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(pageHtml(url));
      return;
    }
    if (url.pathname === "/state") {
      // M13：?group=（去首尾空白后的非空字符串）转发给 buildState 选要看的组；没有参数保持
      // 零参数调用（既有用例钉着调用形状），载荷里有没有 groups/current 由实例侧决定。
      const selector = groupQuery(url);
      const body = JSON.stringify(selector === null ? buildState() : buildState(selector));
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(body);
      return;
    }
    return plain(res, 404, "not-found");
  }

  function listen() {
    return new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once("error", onError);
      server.listen(port, host, () => {
        server.removeListener("error", onError);
        listening = true;
        // Token life cycle (PLAN §6.1): one line on stderr with the full URL, plus a 0600 copy
        // next to the identity. A failed file write never stops the panel — stderr is the
        // primary channel, the file is the durable one.
        try {
          const file = path.join(stateDir, PANEL_TOKEN_FILE_NAME);
          ensureDir0700(stateDir);
          fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
          try {
            fs.chmodSync(file, 0o600);
          } catch {
            /* Windows keeps no POSIX bits: best effort */
          }
        } catch (err) {
          log(`panel token file write failed: ${err?.message ?? String(err)}`);
        }
        log(`panel: http://${host}:${boundPort()}/?token=${token}`);
        resolve({ port: boundPort() });
      });
    });
  }

  function close() {
    return new Promise((resolve) => {
      if (!server.listening) {
        listening = false;
        return resolve();
      }
      server.close(() => resolve());
      server.closeAllConnections?.();
      listening = false;
    });
  }

  return {
    listen,
    close,
    /** Actual bound port (a configured 0 resolves here); null before the first listen. */
    port: () => (listening ? boundPort() : null),
    token,
    get listening() {
      return listening;
    },
  };
}
