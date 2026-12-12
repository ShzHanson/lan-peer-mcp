# lan-peer-mcp (M13)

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

> 安装、多客户端同机挂载、各客户端（ZCode / Claude Desktop / DSH）的互联实测经验与坑，见 **`INSTALL.md`**（§3 登记细节、§6 多组与多会话、§8 按客户端的互联经验）。

## 监听面（务必知道的三件事）

- 默认监听 **`0.0.0.0:7788`**，即**整个局域网可达**（不是只回环）；用 `LAN_PEER_MCP_HOST` / `LAN_PEER_MCP_PORT` 改。
- **没有 TLS**：信封是应用层的 v1 加密（`x-peer-enc: v1`），链路上没有证书、没有握手、不做服务器身份证明。
- 门是三层：**配对码**（6 位一次性，10 分钟 TTL，错 10 次 429）→ **per-peer 请求签名**（带时钟窗与 nonce 防重放）→ **v1 信封**（同一方向密钥；`/v1/health` 与 `/v1/pair` 除外）。

端口被占分两种（M13）：占口的是**同一实例的另一个进程**（ZCode 一会话一进程的常态）→ `wg_status.transport` 如实回 `{ listening: true, port, heldBy: "another-process" }`，工具面一切照常；占口的是别的状态目录的实例 → `wg_status.transport` 给出 `{ listening: false, port, reason }`（`EADDRINUSE` 之类写进 `reason`），而 `wg_create` / `wg_join` / `wg_invite` / `wg_invite_code` 直接回 `code: "transport-unavailable"`。持有端口的同实例进程退出后，几秒内会有另一个进程接管端口。

请求体上限 M6 从 64 KiB 放宽到 **256 KiB**：一次移交要在信封里装下整本任务账本与资源编目。它仍对所有路由生效（含 `/v1/pair`）。

## 工具面（25 个：M6 的 20 个 + M7 wg_panel + M11 wg_invite_code + M12 wg_revoke_resource + M13 wg_groups / wg_use）

| 工具 | 侧 | 作用 |
|---|---|---|
| `wg_status` | 共有 | 本机身份、监听面、工作组视图（member 侧还有 `lastStage`；解散后还有 `lastDisbanded`；多组时顶层多出 `groups` 与 `current`） |
| `wg_chat` | 共有 | 本机聊天日志 |
| `wg_panel` | 共有 | **本机 Web 面板**（只绑 `127.0.0.1`，默认 7780）：与 `wg_status` 同源的视图 + 写操作（批准/派工/打断/解散，M7 V2），地址形如 `http://127.0.0.1:<端口>/?token=<令牌>` |
| `wg_groups` / `wg_use` | 共有 | 多组面（M13）：列出本实例的全部组 / 把调用域的当前组切到指定的组 |
| `wg_create` / `wg_invite` / `wg_approve` | leader | 建组 + 一次性配对码 / 邀请（已配对对端） / 人工审批 |
| `wg_invite_code` | leader | 对所选组（缺省当前组）**重新发一枚**一次性配对码（10 分钟 TTL），让全新未配对成员也能入组（M11） |
| `wg_spawn` / `wg_interrupt` / `wg_correct` | leader | 派工 / 打断 / 改指令（离线只排队，不判失败） |
| `wg_summary` | leader | **给真人的进度清单**：确定性文本 + 结构化 `stats`，不调模型、不读时钟、不联网 |
| `wg_stage_close` | leader | **阶段收尾**：写快照、把 reported/done 归入历史（`archived:true`）、广播给在线成员 |
| `wg_catalog` | leader | 组内资源编目（元数据，无路径无令牌） |
| `wg_leave` | member | **退出**：通知 leader（该成员状态变 `left`，不再进任何候选），本地 `wg.json` 归档后清除 |
| `wg_disband` | leader | **解散**：先打包快照，再通知每个非 `left` 成员，最后清本地组状态 |
| `wg_transfer_leader` | leader | **移交**：把权威状态（全量任务/资源 + `resourceKey`）交给一个 active 成员，自己降为 member |
| `wg_register_resource` / `wg_resources` | 提供方 | 登记一个本地文件 / 列出本机登记的资源（只有元数据） |
| `wg_request_resource` | 请求方 | 向 leader 申请并**直连持有方**取件，落地后校验 sha256 |
| `wg_revoke_resource` | 提供方 | **撤回**自己登记的资源：本地字节立删、目录条目带 `revoked` 标记直到原过期时点（M12） |
| `wg_join` / `wg_tasks` / `wg_report` | member | 入组 / 拉队列 / 复命 |

- 对外失败一律是 `{ ok:false, code, message }`（MCP 层 `isError: true`），码表固定：`peer-unreachable` / `peer-refused` / `not-paired` / `invalid-code` / `transport-unavailable` / `resource-not-found` / `resource-revoked` / `resource-corrupt` / `bad-token` / `token-expired` / `token-reused` / `not-owner`（M12）/ `unknown-group` / `ambiguous-group`（M13）/ `slot-busy`（0.2.1）。移交被拒 / 不可达就是 `peer-refused` / `peer-unreachable`；角色错用（member 调 `wg_disband`、leader 调 `wg_leave`）与参数错沿用既有口径，走 `-32602`。
- **路径永不过协议**：工具输出里既没有绝对路径也没有令牌；摘要只给计数与时间戳。
- **多组**（M13）：19 个工具带可选 `group` 入参选择本实例的哪个组，省略 = 调用域的当前组——详见下面的「多组与多会话」。

## 多组与多会话（M13）

一个实例（一个状态目录 + 一个身份 + 一个传输端口）可以同时属于多个工作组，各组的角色可以不同：A 组当 leader、B 组当 member。例：ZCode 领导 G1（DSH 是成员），同时 DSH 领导 G2（ZCode 是成员）。一个实例默认持一个身份（instanceId）；M14 起也可以 `identity: "new"` 再挂身份，见本节末尾的「多个身份（M14）」。

- **槽位**：第一个组照旧落在状态目录本身（= `primary` 槽位，老安装零迁移），之后的组各占 `<stateDir>/groups/g-<n>/`，组级文件（wg/tasks/resources/stages/下载区/唤醒与 dsh 台账）都在各自槽位里。槽位空了（解散/退出）会被复用，所以「建组→解散→再建组」的旧流程仍走 `primary`，路径与今天逐字一致。
- **`group` 入参**（可选，19 个工具）：完整 `workGroupId`；它的唯一前缀（≥4 个字符）；本实例组里唯一的组名；槽位键（`primary` / `g-<n>`）。查无此组 → `unknown-group`；歧义 → `ambiguous-group`。省略 = 调用域的「当前组」。
- **`wg_groups`**（无参）：列出本实例的全部组（每行 `group` / `name` / `role` / `current` / `members` / `tasks`）与当前组；载荷另带两键（0.2.1）：`lost` = 本调用域最近丢的组（`{ workGroupId, projectName, at, reason: "disbanded" | "left" }`，没丢过为 `null`），`lastDisbanded` = 实例级最近一次解散记录加「那个槽位现在是否为空」。**`wg_use { group }`**：把调用域的当前组切到指定的组。`wg_create` / `wg_join` 成功后新组自动成为该调用域的当前组；当前组所在槽位失效（解散/退出）时自动回落到第一个在组的槽位。
- **丢了组之后**（0.2.1）：选择器指向一个已经没了的组时仍是 `unknown-group`，但报文会说明那个组是解散了还是本机退出了、什么时候。
- **不带 `group` 时的回落**（0.2.1，仅当实例同时在多个组）：`wg_report` / `wg_correct` / `wg_interrupt` 带着任务 id → 落到唯一含这个任务的组；`wg_tasks` → 当前组没有欠复命的任务、而恰好只有一个别的成员组有 → 去那个组。显式 `group` 永远优先；哪都没有或有歧义就照旧走当前组，不猜。
- **同时建组/入组**（0.2.1）：取空槽前先认领（`<槽位目录>/slot-claim.json`，独占创建，调用收尾即释放），所以同实例的几个会话同时 `wg_create` / `wg_join` 会各落各的槽，不会互相覆盖；空槽全被别的会话占住时回 `slot-busy`，稍后重试即可。
- **`wg_status`**：仅当实例同时在多个组时，顶层才多出 `groups` 与 `current` 两键；单组实例（含还没建组）的载荷与从前逐字一致。
- **建组与入组**：`wg_create` 的组名与调用域当前组相同、且那个组是本实例领导的 → 原样返回那个组（幂等，保留旧口径）；否则走空槽新建。`wg_join` 配对后发现已是该组成员 → 不重复入组，切当前组并回 `{ ok, joined:false, already:true }`。`wg_leave` / `wg_disband` / `wg_transfer_leader` 只作用于 `group`（或当前组）所指的那一个槽位。
- **调用域**：ZCode（stdio 面）是「一个聊天会话一个服务进程」→ 每个会话各有自己的当前组；DSH（插件面）用宿主传来的调用方会话 id → 每个 DSH 会话各有自己的当前组。
- **ZCode 多进程**：所有会话进程共用同一个状态目录，最先绑上端口的进程持有传输端口、面板与各循环；其它会话照常工作——**任何会话都能建组、邀请、发配对码、派工**（每次工具调用前重扫槽位目录，别的进程建的组下一拍就能看到）。`wg_status.transport` 回答的是实例级事实（端口被同实例另一进程持有时带 `heldBy: "another-process"`）；在别的会话里调 `wg_panel` 会给出持有者进程的面板地址；持有端口的进程退出后几秒内同实例的另一个进程接管。`transport-unavailable` 现在只在占着端口的是另一个状态目录的实例时出现。
- **唤醒按槽位**：每个成员槽位有自己的唤醒运行器与 dsh 会话台账；槽位目录下有 `wake.json` 就用它，否则继承根目录的 `wake.json`。同一槽位同一时刻只有一个进程当唤醒者（租约文件 `<槽位目录>/wake-lease.json`）。实例同时在多个组里时，唤醒指令末尾会提示被唤醒的 agent：调用 `wg_tasks` / `wg_report` 必须带 `group`（值为任务所在组的 workGroupId）。
- **配对码跨进程可验**：活码的哈希记录落 `<stateDir>/pair-code.json`（0600，只存 sha256，**明文码永不落盘**），所以同实例的另一个进程（另一会话）也能验码、发码。一个实例同时仍只有一个活码（发给任何组的码共用同一枚：发新的会顶掉旧的）。码上带着签发它的组；那个组已经解散或退出后，这枚码兑不了（回 `invalid-code`），不会被引到本实例的另一个组。
- **心跳自愈**：`wg_transfer_leader` 之后旧 leader（降为成员）继续心跳；退出后同进程再入组、解散后再以成员身份入别的组也会重新心跳——拥有传输端口的进程在每次工具调用与定时重扫后把在组槽位的循环拉回来。
- **面板**：地址形如 `http://127.0.0.1:<端口>/?token=<令牌>`。多组时页头有组切换按钮，也可以直接用 `&group=<组>` 打开某个组；批准/派工/打断/解散作用于正在看的那个组，解散确认要输入的是**那个组**的名字。
- **兼容性**：单组实例的行为与线上报文不变；文件布局除下面「任务与资源账本」里列的小文件外不变；工具数 23 → **25**。
- **多个身份（M14）**：`wg_create` / `wg_join` 带 `identity: "new"`，同一个实例（同一状态目录、同一进程、同一端口）会认领一个没有身份文件的空槽、生成全新身份再建组/入组——比如在**同一个组**里当两个成员：leader 眼里就是两个普通成员行（两条队列，各自派工、各自复命），本机两个槽位各跑各的心跳；`wg_groups` 每行带 `identity`（哪个身份在跑这个槽位、是否主身份），`wg_status` 顶层 `identity` 就是所选槽位的身份。带自有身份的槽位永不被普通建组/入组复用（`"new"` 也只取没有身份文件的空槽）；失败的 `identity: "new"` 调用（码错、入组被拒、传输不通）会回滚刚生成的身份、槽位恢复成无身份空槽。同组多身份时唤醒指令末尾的提示改为让被唤醒的 agent 用**槽位键**（`primary` / `g-<n>`）当 `group`——组 id 此时在本机命中两行。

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
| `LAN_PEER_MCP_PANEL_PORT` | `7780` | M7：本机 Web 面板端口（只绑 `127.0.0.1`）；`0` = 系统分配，`off` = 不开面板 |
| `LAN_PEER_MCP_STATE_DIR` | `~/.lan-peer-mcp` | 身份、配对、工作组、任务账本、资源与阶段快照的落盘目录（0700 目录 / 0600 文件）；M13 多组时其余槽位落 `<STATE_DIR>/groups/g-<n>/` |

`PORT` / `HOST` / `PANEL_PORT` / `STATE_DIR` 这四项也可以用**命令行参数**给 `mcp/server.mjs`：`--port` / `--host` / `--panel-port` / `--state-dir`（优先级：命令行 > 环境变量 > 默认值；拼错选项、缺值、端口越界一律拒绝启动，不会悄悄回落）。不把 env 传给 MCP 子进程的客户端（ZCode）靠它挂第二个身份，配置片段见 INSTALL §3。

## 任务与资源账本

- `<stateDir>/tasks.json`：leader 端是权威，member 端是本地镜像。幂等键 `(taskId, attemptSeq)`——同一对重复上报只认第一次。成员离线时派工记 `pending`（不判失败），上线第一次心跳或 `wg_tasks` 时补发为 `assigned`，并对未送达的复命重发。
- `<stateDir>/resources-index.json`（leader 的编目）与 `<stateDir>/resources/`（提供方的实体）：leader 只转发**接口 + 5 分钟一次性令牌**，不搬字节。leader 自己登记的资源由成员直连 leader 的 endpoint 取件（M4 边界①，M5 修）。
- M6 移交时这两本账随组整体易主（新 leader 直接接管全量记录），解散时先打进快照再删。
- M13：这两本账与 stages/downloads/唤醒台账一样都是**组级**文件，按槽位落盘——`primary` 槽位就是状态目录本身（路径与从前逐字一致），其余槽位在 `<stateDir>/groups/g-<n>/`。
- M13 新增的**实例级**小文件（都在状态目录根）：`transport-owner.json` / `panel-owner.json`（端口由哪个进程持有，只写不删，只有 pid+端口+时间戳）、`pair-code.json`（活码的 sha256 哈希，明文码永不落盘）；各成员槽位目录下另有 `wake-lease.json`（唤醒租约，pid+时间戳），取槽的那一瞬间还有 `slot-claim.json`（空槽认领，pid+时间戳，调用收尾即删）。这些都只有哈希/pid/端口，没有新的密钥落盘。

测试：`npm test`（同一套用例，全量 394 条 / 391 pass / 2 fail / 1 skipped，2026-12-12 口径；两条 fail 是 multi-identity-e2e 钉 PLAN §6.9 设计 10 的钉子——同组两槽的选择器裁决与 wg_groups 行 current 按槽位比，现状与设计不符、已上报待修，修后应为 393 pass / 0 fail）：它把测试用到的临时目录放进系统临时目录下的一个私有目录、跑完即删；直接 `node --test` 不做这个清理。多进程真联调：`node scripts/m6-org-ops.mjs`（M6 组织操作）、`node scripts/m5-two-node.mjs`（M5）、`node scripts/m4-two-node.mjs`（M4）、`node scripts/m13-multi-group.mjs`（M13 多组，14 步）、`node scripts/m14-multi-identity.mjs`（M14 一个实例多个身份，8 步）。
