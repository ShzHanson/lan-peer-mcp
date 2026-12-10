# lan-peer-mcp (M9)

零依赖的 MCP stdio server，为 lan-peer 工作组（leader / member）提供本机工具面。计划与决策见 `PLAN.md`。

- `GET /v1/res/<resourceId>`（`Authorization: Bearer <token>`，**免 per-peer 签名**）、`POST /v1/wg/resource`（登记上报）、`POST /v1/wg/resource-request`（申请令牌）、`POST /v1/wg/stage`（leader 广播阶段收尾）
- M6 的两条组织端点是**被通知方**才需要的：`POST /v1/wg/disband`（leader 解散：成员本地归档 + 清除 + 记一行 `lastDisbanded`）、`POST /v1/wg/handover`（leader 把权威状态移交过来：全量任务、全量资源编目、`resourceKey`）。

## 客户端拉起

```json
{
  "mcpServers": {
    "lan-peer-mcp": {
      "command": "node",
      "args": ["<本仓库路径>\\mcp\\server.mjs"]
    }
  }
}
```

`args` 用 `mcp/server.mjs` 的绝对路径。进程由客户端拉起、agent 退出即退出（无守护进程，见 PLAN §3.2）。

> 安装、多客户端同机挂载、各客户端（ZCode / Claude Desktop / DSH）的互联实测经验与坑，见 **`INSTALL.md`**（§3 登记细节、§7 按客户端的互联经验）。

## 监听面（务必知道的三件事）

- 默认监听 **`0.0.0.0:7788`**，即**整个局域网可达**（不是只回环）；用 `LAN_PEER_MCP_HOST` / `LAN_PEER_MCP_PORT` 改。
- **没有 TLS**：信封是应用层的 v1 加密（`x-peer-enc: v1`），链路上没有证书、没有握手、不做服务器身份证明。
- 门是三层：**配对码**（6 位一次性，10 分钟 TTL，错 10 次 429）→ **per-peer 请求签名**（带时钟窗与 nonce 防重放）→ **v1 信封**（同一方向密钥；`/v1/health` 与 `/v1/pair` 除外）。

端口被别的进程占住时，本进程仍提供 stdio 工具面：`wg_status.transport` 会给出 `{ listening: false, port, reason }`（`EADDRINUSE` 之类写进 `reason`），而 `wg_create` / `wg_join` / `wg_invite` 直接回 `code: "transport-unavailable"`。

请求体上限 M6 从 64 KiB 放宽到 **256 KiB**：一次移交要在信封里装下整本任务账本与资源编目。它仍对所有路由生效（含 `/v1/pair`）。

## 工具面（M6，20 个 + M11 wg_invite_code，共 21 个）

| 工具 | 侧 | 作用 |
|---|---|---|
| `wg_status` | 共有 | 本机身份、监听面、工作组视图（member 侧还有 `lastStage`；解散后还有 `lastDisbanded`） |
| `wg_chat` | 共有 | 本机聊天日志 |
| `wg_create` / `wg_invite` / `wg_approve` | leader | 建组 + 一次性配对码 / 邀请（已配对对端） / 人工审批 |
| `wg_invite_code` | leader | 对当前组**重新发一枚**一次性配对码（10 分钟 TTL），让全新未配对成员也能入组（M11） |
| `wg_spawn` / `wg_interrupt` / `wg_correct` | leader | 派工 / 打断 / 改指令（离线只排队，不判失败） |
| `wg_summary` | leader | **给真人的进度清单**：确定性文本 + 结构化 `stats`，不调模型、不读时钟、不联网 |
| `wg_stage_close` | leader | **阶段收尾**：写快照、把 reported/done 归入历史（`archived:true`）、广播给在线成员 |
| `wg_catalog` | leader | 组内资源编目（元数据，无路径无令牌） |
| `wg_leave` | member | **退出**：通知 leader（该成员状态变 `left`，不再进任何候选），本地 `wg.json` 归档后清除 |
| `wg_disband` | leader | **解散**：先打包快照，再通知每个非 `left` 成员，最后清本地组状态 |
| `wg_transfer_leader` | leader | **移交**：把权威状态（全量任务/资源 + `resourceKey`）交给一个 active 成员，自己降为 member |
| `wg_register_resource` / `wg_resources` | 提供方 | 登记一个本地文件 / 列出本机登记的资源（只有元数据） |
| `wg_request_resource` | 请求方 | 向 leader 申请并**直连持有方**取件，落地后校验 sha256 |
| `wg_join` / `wg_tasks` / `wg_report` | member | 入组 / 拉队列 / 复命 |

- 对外失败一律是 `{ ok:false, code, message }`（MCP 层 `isError: true`），码表固定：`peer-unreachable` / `peer-refused` / `not-paired` / `invalid-code` / `transport-unavailable` / `resource-not-found` / `resource-corrupt` / `bad-token` / `token-expired` / `token-reused`。M6 **没有新增码**：移交被拒 / 不可达就是 `peer-refused` / `peer-unreachable`；角色错用（member 调 `wg_disband`、leader 调 `wg_leave`）沿用既有口径，走 `-32602`。
- **路径永不过协议**：工具输出里既没有绝对路径也没有令牌；摘要只给计数与时间戳。

## 组织操作与本地文件（M6）

- **`wg_leave()`**（member，无参）：先向 leader 发 `POST /v1/wg/leave`（body 带 `reason:"left"`，leader 侧该成员 `status:"left"`、成员表保留），再把 `wg.json` 归档成 `<stateDir>/wg.left-<ts>.json` 并删除。**送不到不阻断本地退出**，只让返回值 `delivered:false`。`instanceId`（`state.json`）与 peers 表不属组状态，永远不动，所以退出后还能再入别的组。关进程时那条"尽力而为"的 leave 不带 `reason`，仍按老口径记 `offline`（能回来）——和 `wg_leave` 的永久退出是两件事。
- **`wg_disband()`**（leader，无参）：先把 `wg.json` + `tasks.json` + `resources-index.json` 打包成 `<stateDir>/disbanded/<workGroupId>.json`（0600），再逐个通知当前 `status !== "left"` 的成员，最后删掉本机 `wg.json` / `tasks.json` / `resources-index.json`，并写 `<stateDir>/disbanded.json`（`{ lastDisbanded: { workGroupId, at } }`）。**任一推送失败不阻断**，返回值 `notified[]` 逐行记 `delivered` / `code`。
- **`wg_transfer_leader(peerId)`**（leader）：对方必须是本组成员且 `active`。移交体带 `workGroupId / projectName / currentStage / members（含把自己标 active）/ tasks（全量）/ resources（全量）/ resourceKey`；**缺 `resourceKey` 会被对方直接拒绝**（旧令牌在新 leader 那里验不过，宁可拒绝也不接管半个组）。只有对端回 `accepted:true` 后本机才降为 member（`leader.peerId` 指向新 leader，`resourceKey` 留着）；拒绝或不可达则一行未改。
- `wg_status.workGroup.lastDisbanded`：读 `<stateDir>/disbanded.json`。解散后本机已无 `wg.json`，此时 `workGroup` 退化成 `{ workGroupId, projectName:null, role:null, members:[], lastDisbanded }`，好让"哪个组没了"事后仍然可见。

## 阶段与快照

- `wg_stage_close(stageName, nextStage?)` 写 **`<stateDir>/stages/<n>-<stageName>.json`**（0600，`n` 自增，单阶段一份）。文件名里的阶段名是 slug 过的（中文名 → `stage`），原名完整存在文件的 `name` 字段里。
- 收尾把 `reported` / `done` 的任务标成 `archived:true`（**归入历史，不删**），活动账本里的计数随之下降。
- 在线成员会收到 `POST /v1/wg/stage`，落自己那份 `<stateDir>/stages.jsonl`，并在 `wg_status.workGroup.lastStage` 看到最近一次阶段；送不到的成员在返回值里记 `delivered:false`，**不阻断收尾**。
- `nextStage` 会写进 `wg.json` 的 `currentStage`，并出现在 `wg_summary` 的 `stage:` 行。

## 成员侧唤醒（M8）

成员客户端自带无头 CLI 时，member 侧不需要人先说话：任务投递到位但还没复命，`lib/wake-runner.mjs` 会起一个子进程跑那条 prompt，把 CLI 打印的 `response` 当复命正文发回 leader。

```bash
# 以 ZCode 0.18+ 为例（成员侧进程的环境里配）
LAN_PEER_MCP_WAKE_CLI=<ZCode>\resources\glm\zcode.cjs
LAN_PEER_MCP_WAKE_CWD=%USERPROFILE%\.zcode\workspace\default
```

- **默认关闭**：上面两个变量不同时给齐就完全不起作用（行为与 M8 之前逐字相同）。
- **串行 + 一次性**：同一时刻只跑一个会话；每个 `taskId` 一生只跑一次；`wg_interrupt` 到达即杀子进程。
- **防递归**：唤醒出来的子进程带 `LAN_PEER_MCP_WAKE_DEPTH=1`，不得再唤醒。
- **防双开**：子进程另给一套身份目录（`<stateDir>/wake-child`）与临时端口，里面的 lan-peer-mcp 不会以成员身份抢同一个任务。
- **已知边界**：会话由 CLI 创建，ZCode 桌面端**重启后**才在会话列表里出现；一次唤醒 = 一次模型调用。
- 真联调脚本：`node scripts/m8-wake-e2e.mjs`（两个真实 server 进程 + 一次真实 CLI 调用）。

## 第二条唤醒通道：ZCode app-server（M9）

`LAN_PEER_MCP_WAKE_CHANNEL=appserver` 时，成员侧不再每条任务起一个一次性 CLI，而是**持有一个** `zcode app-server --stdio` 进程、建**一次**会话，之后每条任务都是同一会话里的一轮 —— 上下文连续，打断发 `session/stop`。

```bash
LAN_PEER_MCP_WAKE_CHANNEL=appserver
LAN_PEER_MCP_WAKE_CLI=<ZCode>\resources\glm\zcode.cjs
LAN_PEER_MCP_WAKE_CWD=%USERPROFILE%\.zcode\workspace\default
LAN_PEER_MCP_WAKE_MODEL=deepseek/deepseek-flash
LAN_PEER_MCP_WAKE_REASONING=high
LAN_PEER_MCP_WAKE_PROVIDER_CONFIG=%USERPROFILE%\.zcode\v2\provider_config.json
```

- **默认是 `cli`**（M8 行为），appserver 只是可选项；不配够这组变量不会自动切换。
- **provider 必须 enabled**：`provider_config.json` 里该 provider 得是 `enabled:true`，否则会话能建、指令一发就 `turn.failed`（`Provider Registry 中不存在 Model`）。
- **协议不是 JSON-RPC**：信封 `{id,method,params}` / `{method,params}` / `{id,result}` / `{id,error}`；服务端还会反向请求（`session/requestRuntimePreferences`），客户端必须应答，否则 `session/create` 15 秒超时。
- **权限**：`LAN_PEER_MCP_WAKE_MODE=yolo` 时用 `session/setMode` 把会话设成全放开，**不产生权限询问**（与 cli 通道的 `--prompt` 默认 yolo 一致，实测 `session/read` 回读 `mode: yolo`）；不设模式则走客户端默认 `build`，此时 `interaction/requestPermission` 一律回 `deny`（无人看管的唤醒客户端不替模型批权限）。
- **界面可见性不变**：会话写同一个库，ZCode 桌面端重启后才在列表里出现。
- 真联调：`node scripts/m9-appserver-e2e.mjs`（真进程 + 真协议 + 两轮同会话）。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `LAN_PEER_MCP_HOST` | `0.0.0.0` | 监听地址（局域网可见；改成 `127.0.0.1` 就只服务本机） |
| `LAN_PEER_MCP_WAKE_CLI` | 空（关闭） | M8：成员侧唤醒用的客户端 CLI 入口；与 `_WAKE_CWD` 同时给齐才启用 |
| `LAN_PEER_MCP_WAKE_CWD` | 空（关闭） | M8：唤起的会话工作目录 |
| `LAN_PEER_MCP_WAKE_NODE` | `process.execPath` | M8：跑 CLI 的 node |
| `LAN_PEER_MCP_WAKE_TIMEOUT_MS` | `600000` | M8：单次唤醒超时 |
| `LAN_PEER_MCP_WAKE_DEPTH` | 空 | M8 内部护栏：唤醒出来的子进程带 `1`，不得再唤醒 |
| `LAN_PEER_MCP_WAKE_CHANNEL` | `cli` | M9：`cli`（每条任务一次性）或 `appserver`（同一会话多轮） |
| `LAN_PEER_MCP_WAKE_MODEL` | 空 | M9：`provider/model`，会话不带模型时每轮必须自带 |
| `LAN_PEER_MCP_WAKE_REASONING` | 空 | M9：该模型要求的思考档（如 `high`） |
| `LAN_PEER_MCP_WAKE_PROVIDER_CONFIG` | 空 | M9：个人 provider 配置路径（其中该 provider 必须 `enabled:true`） |
| `LAN_PEER_MCP_WAKE_MODE` | 空（用客户端默认 `build`） | M9：会话模式 `plan\|build\|edit\|yolo\|guarded\|auto`；`yolo` 与 cli 通道口径一致（不产生权限询问） |
| `LAN_PEER_MCP_PORT` | `7788` | 监听端口 |
| `LAN_PEER_MCP_STATE_DIR` | `~/.lan-peer-mcp` | 身份、配对、工作组、任务账本、资源与阶段快照的落盘目录（0700 目录 / 0600 文件） |

## 任务与资源账本

- `<stateDir>/tasks.json`：leader 端是权威，member 端是本地镜像。幂等键 `(taskId, attemptSeq)`——同一对重复上报只认第一次。成员离线时派工记 `pending`（不判失败），上线第一次心跳或 `wg_tasks` 时补发为 `assigned`，并对未送达的复命重发。
- `<stateDir>/resources-index.json`（leader 的编目）与 `<stateDir>/resources/`（提供方的实体）：leader 只转发**接口 + 5 分钟一次性令牌**，不搬字节。leader 自己登记的资源由成员直连 leader 的 endpoint 取件（M4 边界①，M5 修）。
- M6 移交时这两本账随组整体易主（新 leader 直接接管全量记录），解散时先打进快照再删。

测试：`node --test`。多进程真联调：`node scripts/m6-org-ops.mjs`（M6 组织操作）、`node scripts/m5-two-node.mjs`（M5）、`node scripts/m4-two-node.mjs`（M4）。
