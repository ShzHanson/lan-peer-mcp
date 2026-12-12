# lan-peer-mcp · 项目计划（v0，2026-11-30）

> 本文件是**计划**，不是实现。动手前先读完；每次调整先改这里再改代码（同 lan-peers 的文档纪律）。

---

## 1. 需求原文（来源：本目录 `项目要求（看完删）.txt`，已在本计划落笔后删除）

1. **mcp 版**；随意派单等功能暂缓，**仅包含群聊（leader 派单功能保留）**。
2. 不再以「端」为最小单位：端在相互认证后，**leader 端新开一个会话**参与一个项目的开发；**member 端的会话可以手动新开并指定模型（自由选择）**，也可以由 **leader 通过 MCP 拉起（此时模型为默认模型）**。
3. 群聊称为**工作组**；分 **leader / member** 两种身份。**leader 只统筹，不参与实际开发**；member 听指挥、做实际操作。
4. **leader 的职责**：全工作组**与人交互的唯一窗口**；可开子代理做部分任务；统筹安排每个 member 的具体任务并让其开始工作；**向 member 传达他人可提供的资源**；member 完成后向其**复命**，leader 可继续布置；**定期给真人总结进度**；**一阶段完成后向全员总结并安排下一阶段**；发现错误/改动时**打断 member 并修正指令**；（leader 端的人工）**审批新 member 入组**。
5. **member 的职责**：实际操作；**只与 leader 建立关系**；需要其他 member 的资源时**向 leader 申请**，由 leader **中继**（只做中继，无需进入会话）；回应 leader 的资源请求。

> 注：该条里的「中继」已被 **A1（2026-11-30 修订）** 收窄为「**leader 只转发接口与参数，不搬内容**」。

---

## 2. 已定决策（用户 2026-11-30 拍板，不再讨论）

| # | 决策 | 说明 |
|---|---|---|
| D1 | **fork lan-peers 骨架**，裁掉「随意派单 / 文件平面 / 投票提案」，再加 MCP 层 | 复用已验证的签名、信封加密、X25519 会话层、配对、日志轮转、测试脚手架 |
| D2 | **每端一个 MCP server**（stdio，被本机 agent 客户端拉起）**+ 端间沿用现有加密 HTTP 协议** | MCP 只服务「本机 agent ↔ 本机插件」；跨机仍走 peer 协议 |
| D3 | **没有独立常驻服务**：agent 软件开着 → MCP 进程活着；agent 退出 → MCP 退出 → **工作组里该成员显示下线** | 用户原话；也意味着「leader 拉起 member」只能在成员 agent 在线时发生 |
| D4 | **资源中继必须支持文件**（成员拉取原始文件） | 文件能力保留，但**只作为中继的一部分**，不做任意两端互发 |

### 由 D1–D4 推导出的两条实现裁决（我拍的，可推翻但要有理由）

- **A1（已修订，用户 2026-11-30 改口径）｜leader 不搬字节，只传「接口 + 参数」**：每个成员端自己保留一个资源接口（HTTP）；需要资源的成员向 leader 申请，leader 回给它**对方的接口地址 + 访问参数**，由它自己去取。leader 只做「介绍与授权」，不碰文件内容。
  - 这也顺带消掉了「中继端的存储与配额」问题（见 §7.3）。
  - **信任怎么解决（A3）**：成员之间不互相配对。leader 是唯一信任根 —— 申请通过后，leader 签发一枚**短时资源令牌**（`{resourceId, requesterPeerId, exp, sig=HMAC(leaderKey)}`），取件时由提供方验签放行。因此：不需要 N² 组配对，也不需要成员之间互相信任。
  - **前提**：成员之间网络可达（同一局域网）。若不可达，回退旧口径（经 leader 中继）作为兜底路径，但不作为默认。
- **A2（2026-12-09 修订）｜「leader 拉起 member 会话」的现实边界**：MCP server **不能**替客户端创建会话，但**可以替客户端起一个子进程**。因此分三种情形：
  - member 的 agent 是 **DSH**（我们可控）：MCP 进程可调本机 `sessionController.create` 真建会话；
  - member 的客户端**自带无头 CLI**（ZCode 0.18+：`zcode -p <prompt> --surface desktop --json`）：member 侧唤醒器（M8）起子进程跑一条 prompt，把它打印的 `response` 当复命正文；会话由 CLI 创建，**重启客户端后可见**（桌面端只在启动时读 `~/.zcode/cli/db`）；
  - 其它 agent（Claude 等，既不可控也无 CLI）：只能「**排队 + 通知**」——leader 的任务进队列，member 的 agent 下次调用工具时取走并开始工作。
  - **这条要写进工具描述**，不许让 leader 端以为对方一定新开了会话。

---

## 3. 架构

```
 ┌── agent A (leader 端) ──┐                    ┌── agent B (member 端) ──┐
 │  Claude/ZCode/DSH …     │                    │  …                       │
 │        │ MCP (stdio)    │                    │        │ MCP (stdio)     │
 │  lan-peer-mcp (A)       │                    │  lan-peer-mcp (B)        │
 └────────┼────────────────┘                    └────────┼─────────────────┘
          │  加密 HTTP（沿用 lan-peers：签名 + 信封 + X25519 会话层）
          └──────────────────► B:7788  ◄──────────────────┘
```

- **成员身份 =（端 instanceId, 会话 id）**，不再以端为最小单位（需求第 2 条）。
- leader 端**没有**「参与开发的会话」；它的会话只用于统筹与给人汇报。
- 工作组状态（成员表、任务、进度、资源台账）落在 **leader 端**；member 端只存自己那份视图 + 密钥。

### 3.1 资源取用（A1 修订后的时序）

```
B(需要)          leader                     A(持有)
  │ wg_request_resource(need) │                 │
  ├──────────────────────────►│                 │
  │                           │ 记台账：need 归属 A
  │  { endpoint, resourceId,  │                 │
  │    token(exp 5min) }      │                 │
  │◄──────────────────────────┤                 │
  │ GET A:7788/v1/res/<id>    │                 │
  │ Authorization: Bearer tok │                 │
  ├───────────────────────────┼────────────────►│
  │                           │   验签(leader)  │
  │            bytes          │                 │
  │◄──────────────────────────┼─────────────────┤
```

- leader 端**不参与传输**，只在台账里记「谁给谁授权了什么、何时过期」。
- 令牌由 leader 私钥签（HMAC），提供方只验签 + 验 exp + 验 resourceId，不需要认识请求方。
- 令牌 TTL 建议 5 分钟、一次性（用后作废），并由 leader 的账本记录撤销。

**资源撤销（运期第二期定稿，2026-12-12，补已知未做 #3 的功能缺口）**：提供方发起——新工具 `wg_revoke_resource { resourceId }`（须已入组且是该资源的 owner）：本地字节**立即删除**，台账条目标记 `{revoked:true, revokedAt}`（保留到原过期时点照常惰性清理），并按既有 resource-announce 的同一条通路把撤销告知 leader（镜像其重发/幂等口径）；leader 收到后给目录条目打 revoked 标记并停发取用令牌，此后 `wg_request_resource` 对该 id 如实回新错误码 **`resource-revoked`**（区别于 not-found——「曾经有，被撤了」是诚实的信息）。`wg_catalog` 里撤销条目仍可见（带 revoked 标记，透明可审计）。范围边界：只有 owner 能撤自己的资源；leader 侧强制撤他不掌握的字节做不到也不做；撤销不可撤销（撤了就是没了，重新注册是新 id）。

### 3.2 没有守护进程时怎么办（回答「D3 之后我们该怎么做」）

前提：**不写服务、不开机自启**。MCP 进程由 agent 客户端拉起，agent 一退出它就死 —— 这既是约束也是特性（成员一旦关软件就该显示下线）。在这个前提下，靠四条设计拿到「看起来像常驻」的效果：

1. **心跳即在线**：MCP 进程每 **2 秒**向 leader 发一次 `POST /v1/wg/heartbeat`（带 `instanceId`、当前会话 id、正在跑的任务 id）。leader 侧 **6 秒**没收到即判离线并广播。这就是「关掉 agent → 5 秒内显示下线」的实现口径（2s 心跳 + 6s 超时，留 1 秒余量）。
2. **任务双写，权威在 leader**：任何派工在 leader 端先落账（`state=assigned|pending|running|reported`），member 端只存**本地镜像**。成员离线时派工一律记 `pending`，**绝不判失败**。
3. **上线自动续上**：member 的 MCP 进程启动时（用已存密钥）自动 rejoin → 拉 `wg_tasks` → 把本地镜像里未 `reported` 的任务重新上报；leader 收到后把 `pending` 推给它的队列。**不需要人工重新加入**。
4. **一切写操作带幂等键**（`taskId + attemptSeq`）：断线重发、重复上报都安全；leader 侧对同一 `(taskId, attemptSeq)` 只认第一次。

**明确不做的三件事**（做了就违反 D3）：装系统服务 / 注册开机自启 / 让 MCP 进程在客户端关闭后存活。

**代价（写进文档，别藏）**：成员离线期间 leader 无法把任务「送达」，只能排队；「leader 拉起新会话」只在成员 agent 在线时可用（叠加 A2 的能力落差）。

---

## 4. 角色与工具面（草案，M1 时定稿）

**member 侧**
- `wg_join(code)` / `wg_leave()` / `wg_status()`
- `wg_tasks()` 取待办；`wg_report(taskId, result)` 复命
- `wg_request_resource(need)` 向 leader 申请；`wg_offer_resource(...)` 回应 leader 的资源请求（含文件）
- `wg_chat(text)` 工作组消息（= 原群聊）

**leader 侧**
- `wg_create(project)` / `wg_invite(peer)` / `wg_approve(peer)`（人工审批入口）
- `wg_spawn(peer, task, model?)` 派工（A2 的两种情形）
- `wg_interrupt(peer, taskId)` / `wg_correct(peer, taskId, instruction)`
- `wg_summary()` 给真人的进度总结（确定性清单，不调模型）
- `wg_stage_close()` 阶段收尾 + 下一阶段安排
- `wg_relay(from, to, resourceId)` 资源中继（含文件）

**两端共有**：`wg_chat` / `wg_status`。
---

## 5. 复用 / 丢弃清单（D1 的落地）

**直接搬（不改或只改名字）**
- `lib/wire-crypto.mjs`（v1 信封）、`lib/session-keys.mjs`（v2 会话层）、`lib/pairing-ecdh.mjs`（配对）、`lib/discovery.mjs`（地址自发现）、`lib/log-rotate.mjs`、`test-support/`、`client/protocol.mjs`
- `host/server.mjs` 的**传输骨架**：路由表、per-peer 门控、时钟窗、nonce、限流、`requireEncryption`

**改写后保留**
- `lib/group-*.mjs` 的状态机思路（成员表、邀请、leader 选举）→ 收敛成「工作组」一套
- `lib/file-*.mjs` / `group-files` 的 offer→pull 机制 → 改成**只经 leader 中继**（A1）
- `lib/dm-store.mjs` 的 jsonl 追加 + 坏行容错 → 用作工作组消息与任务日志

**丢弃**
- 随意派单：`lib/tools.mjs` 的 `lan_peer_ask`、`runner-*`、`session-reuse*`、`session-ledger`、`ZCODE-对接指南.md` 里 ask 那一半
- 群治理：`group-vote` / 提案 / `group-digest` 摘要 / `group-summarizer`
- 身份重置、面板与 admin 面（MCP 时代不再需要注入式面板；`lib/client.js`、`lib/admin.mjs` 全部丢弃）

---

## 6. 里程碑（每期独立可验收）

| 期 | 内容 | 验收 |
|---|---|---|
| **M0** | 骨架：新目录、`package.json`、`mcp/server.mjs`（stdio + initialize/tools-list/tools-call）、搬加密与配对模块 | initialize 握手通过；tools-list 返回工具；`npm test` 有第一条用例 |
| **M1** | 单机工具面：`wg_status` / `wg_chat`（本地回环）+ 会话身份 | agent 客户端里能调通，能看到自己的 member 身份 |
| **M2** | 配对 + 工作组建立：leader `wg_create`/`wg_invite`/`wg_approve`，member `wg_join`；上下线心跳（D3） | 两台机器组成工作组；关掉 member 的 agent → leader 侧 5 秒内显示下线 |
| **M3** | 任务流转：`wg_spawn`/`wg_tasks`/`wg_report`/`wg_interrupt`/`wg_correct` | 派工→执行→复命→再派工闭环；打断能停住且界面可见 |
| **M4** | 资源中继：申请/中继/文件拉取（A1） | A 的文件经 leader 到 B，sha256 校验一致 |
| **M5** | 真人接口：`wg_summary`（确定性清单）+ 阶段收尾；真机联调 | 一段真实开发跑完，leader 能给出可读进度与阶段总结 |

| **M7**（计划中，与 ZCode 侧一起做） | 本地 Web 管理面板 | 未开始 |
| **M8**（2026-12-09） | member 侧唤醒器：任务到达 → 起子进程跑客户端 CLI → 取 `response` 自动 `wg_report` | 真链路：leader 派工后无人干预即自动复命；打断即杀子进程；唤醒出来的子进程不得再唤醒（防递归） |
| **M9**（2026-12-09） | 唤醒通道升级为 `zcode app-server --stdio`（ZCode Protocol）：会话归 server 管，**同一条任务流续用同一会话**，逐事件等回合结束 | 已完成：两个通道可选且默认仍是 `cli`；协议客户端零依赖；打断发 `session/stop`；真联调两轮复命都落地、只建一次会话（103 条测试） |
| **M10**（2026-12-10） | member 侧可选模型白名单：provider + 模型都能选，只有被选中的才允许被 leader 唤醒 | 白名单外 → `model-not-allowed` 且不建任务；白名单内 → `session/send` 的 `modelSelection` 与所选一致；不配时行为与 M9 逐字相同 |

### 6.1 M7 本地 Web 面板（用户 2026-11-30 定：等当前问题修完后与 ZCode 一起做，细节再谈）

**为什么必须是独立 HTTP**：MCP 是 stdio 通道，承载不了界面；面板只能是本地另开的 HTTP 服务。

**已定的硬约束**（不是选择，是实现前提）：
1. **只监听 `127.0.0.1`**，绝不能挂在 peer 端口（`0.0.0.0:7788`）上——那会把管理面暴露到整个 LAN；
2. **一次性 token**（启动时打印到 stderr 并写入 0600 文件，URL 携带；服务端校验 token + Origin），否则任意网页都能对着 localhost 发 CSRF；
3. **零依赖**：单文件内嵌 HTML/JS，不引入前端框架；
4. **路径永不上屏**：资源只显示文件名、工作区只显示 id+名字（沿用协议铁律）；
5. **按角色裁剪**（待定）：leader 看全员 + 派工入口，member 只看自己的队列。

**功能分层（先只读，再操作）**：V1 只读看板（成员在线、任务按状态分列、资源清单、阶段历史、最近活动，轮询刷新）；V2 写操作（批准成员、派工、打断/修正、登记资源、解散组），写操作只在 leader 实例上启用。

**实现定稿（2026-12-11，V1 只读看板）**

- **模块**：`lib/panel.mjs`（`node:http`，仿 `peer-server.mjs` 的服务器模式），由 `lib/instance.mjs` 在传输初始化后接线。
- **监听**：仅 `127.0.0.1`；端口 `LAN_PEER_MCP_PANEL_PORT` 默认 **7780**（`0`=系统分配；`off`=禁用面板）。
- **凭据**：启动时生成 32 位 hex token → stderr 打印完整 URL（`http://127.0.0.1:7780/?token=…`）→ 写 `<stateDir>/panel-token`（0600）。**每次启动重新生成**，旧链接自然失效。
- **校验**：`/`（HTML）与 `/state`（JSON）每个请求都必须带正确 token（query `?token=` 或 `x-panel-token` 头）；请求携带 `Origin`/`Referer` 头时其 host 必须与面板 host 一致（防跨站）；无 token → 403。
- **数据**：`/state` 返回 `{ status, tasks, stages, wake }`——**复用 `wg_status` 工具的同一个构建函数**（面板与工具面永不漂移，天然路径免洗、按角色裁剪）；UI 3 秒轮询。
- **UI**：单文件内嵌 HTML/JS（零依赖，无框架）：组头（组名/角色/我的 id/版本）、成员卡（名字/状态/最近心跳/白名单，leader 视角）、任务按状态分列（pending/assigned/reported/interrupted/done，含标题/负责人/模型/更新时间）、资源清单（仅文件名/大小/过期）、阶段历史、唤醒状态卡（通道/模型/会话有无）。
- **范围**：V1 **只读**——不提供任何写端点；V2 写操作（批准/派工/打断/解散）后续单独立项。
- **测试**：token 门（无/错 token 403）、`/state` 无路径正则、禁用态无监听、HTML 含 token 才 200、角色裁剪（member 视角不含他人任务明细——跟随 wg_status 既有裁剪）。
- **DSH 插件面端口**：随机分配（panelPort: 0，2026-12-11）——避免与 ZCode 侧面板默认 7780 冲突；真实地址从 wg_panel 或 stderr 日志行获取。
- **原生继承（M12 v2 定稿，2026-12-12）**：不借由老插件——本仓库内置伴生 cordis 插件子包（`dsh-bridge/`：cordis `inject: [sessionController, webServer]`，token 门控的 `POST /api/lan-peer-mcp/inject {prompt, sessionId?}` → sessionController.create/prompt，写 `<bridge stateDir>/bridge.json {url, token}` 供唤醒器发现）；唤醒器 channel dsh 改读 bridge.json 注入。任何装了本插件并注册伴生包的 DSH 环境开箱即得，无需老插件。
- **工作区与权限选择（M12 P3 定稿，2026-12-11，子代理实现）**：恢复老插件「选 DSH 工作区与权限」的能力，配置级——成员侧 `wake.json` 的 `dshBridge` 段新增可选 `workspace` / `permission`（非空字符串才生效；热加载）。`workspace` 缺省 → 注入 body 不带键 = 宿主默认工作区（桥 `config.workspace` 兜底不变）；给了 → 桥侧 `fs.existsSync`（~ 展开）校验，不存在 → 400 `workspace-not-found`、任何服务不碰，通道按 `bridge-error` 终局复命。`permission` 缺省也带默认 `danger-full-access`（用户定：注入的会话不许被权限挡住）；写入照老仓库 runner-ctx.mjs：create 拿 sessionId 后 `sessions.get()` 取**活会话对象** → `permissionPresets.set(对象, 档位名)`，**先设权限再 prompt**；服务缺席/会话取不到/set 抛错 → 跳过 + log 一行（诚实降级），响应 `permissionApplied` 如实反映。仅新建路径设权限（续聊一次性写入原则）。权限名不做白名单（不挡宿主自定义预设；出厂表只有 workspace-write / danger-full-access）。按任务点名（wg_spawn 级）未做——本轮只恢复配置级，与老插件 UX 对齐。
- **dsh 续聊态持久化（运期第三期定稿 v2，2026-12-12，用户立项「重启了 DSH 也能继续聊」；设计参考老插件 `lan-peers/lib/session-ledger.mjs` P2a——用户出示其说明并准许参考，老插件仓库只读不改）**：单键持久化升级为**组合键台账**——成员侧落 `<stateDir>/dsh-session-ledger.json`，键 = (归一化 workspace, 生效 permission)（dsh 注入不点名模型，三元在此退化为二元；组合键意味着**换工作区自动新建会话、换回来自动续回旧会话**，不再需要探针复位）。行为：唤醒前按当前组合查台账 → 命中即续聊（sessionBefore）；未命中走新建，受理后 `record` 落账。**`bridge-unavailable` 不清台账**（会话在 DSH 盘上持久存在，这正是跨重启续聊的依据——与旧内存语义「丢弃」不同，配了台账即按新语义）；续聊路径遭 `bridge-error`（会话真被删）→ `clear` 该组合 + 就地重建一次（同指令，workspace 适用），重建再败才终局；超时/打断不动台账。工程口径照抄老插件三条铁律的本地化版本：①组合键存**请求值**不反推生效值；②绝不存正文；③workspace 是本机路径，只留本机文件，读侧/日志/响应永不出现。文件 0600 原子写（tmp+rename）+ **写后回读校验** + 坏 JSON/半截回空绝不抛 + 条数上限（50）超限淘汰最旧。持久化以注入缝实现（find/record/clear，异常吞掉 + log 一行），不配缝 = 现状逐字不变（旧用例零改动）。

**M7 V2 写操作定稿（2026-12-12，运期批次 #2）**

- **范围**：只做四个操作——批准成员 / 派工 / 打断任务 / 解散组。correct、资源注册、阶段关闭、移交等不进 V2。
- **角色硬闸**：写端点只在本实例 `role=leader` 时挂载；member 角色面板对任何写请求一律 403（服务端兜底，UI 只是隐藏入口）。
- **复用不重写**：四个端点走 wg_* 工具面同一条实现路径（approve/spawn/interrupt/disband 的既有函数），面板只做 HTTP 壳——spawn 的模型白名单预检、interrupt 的任务归属校验、解散的清场流程全部继承，不许在面板里复制第二份逻辑。
- **门禁**：与读面同一个 token（query `?token=` / `x-panel-token`）+ Origin/Referer 同源 + 仅 POST + JSON 体上限 16 KiB；解散必须带 `confirm` 字段且值 = 组名，否则拒绝（UI 引导输入）。
- **UI**：成员卡「批准」（仅 pending 成员显示）、任务卡「打断」、派工表单（成员下拉 + 标题 + 指令 + 可选模型留空=白名单第一条）、组头「解散」（输入组名确认）；结果行内提示 ok 或错误码；3s 轮询照旧。
- **失败诚实**：工具面错误码原样透传给页面（`model-not-allowed` / `not-paired` / `transport-unavailable` / `already-*`…），不吞不改不翻译。
- **测试**：token/Origin 门在 POST 上同样生效；member 角色 403；四操作各自的 ok 与典型失败路径（含解散 confirm 不符、spawn 模型不在白名单）；既有只读用例零改动。

### 6.2 M8 成员侧唤醒器（2026-12-09 实现）

**它补的是哪条缝**：MCP 只能服务拉起它的那个客户端，member 的 agent 不被唤起就不会 `wg_tasks`（A2 第 3 种情形）。ZCode 自带无头 CLI，于是「任务到了没人干活」可以变成「任务到了自己起一个会话去干」。

**开关（全部环境变量，默认关闭 = 行为与 M8 之前逐字相同）**

| 变量 | 作用 |
|---|---|
| `LAN_PEER_MCP_WAKE_CLI` | 客户端 CLI 入口（如 `<ZCode>\resources\glm\zcode.cjs`）；与 `WAKE_CWD` 同时给齐才启用 |
| `LAN_PEER_MCP_WAKE_CWD` | 唤起的会话工作目录（在 ZCode 里就是那个项目） |
| `LAN_PEER_MCP_WAKE_NODE` | 跑 CLI 的 node（默认 `process.execPath`） |
| `LAN_PEER_MCP_WAKE_TIMEOUT_MS` | 单次唤醒超时，默认 10 分钟 |
| `LAN_PEER_MCP_WAKE_DEPTH` | 内部递归护栏：唤醒出来的子进程带 `1`，**不得再唤醒** |

**执行口径**：串行（同一时刻只跑一个）；每个 `taskId` 的**回合**一生只跑一次（起跑前失败的重试口径见 §6.4）；任务被 `wg_interrupt` 打断就杀子进程；子进程 stdout 只管道读取并解析 JSON 里的 `response`（**绝不写本进程 stdout** —— 那是 MCP 帧通道）；provider 配置路径由 CLI 路径推导，不另外配。

**已知边界（记录，不是 bug）**：会话由 CLI 创建，桌面客户端**重启后**才在会话列表里出现；唤醒期间那条任务在 leader 侧仍是 `assigned`，直到复命落地。

### 6.3 M9 唤醒通道之二：ZCode app-server（2026-12-09 实测后定案）

**为什么加**：`zcode -p` 是一次性的 —— 每条任务新开一个会话，上下文不连续，而且 `--resume` 实测拿不到模型（会话里记的模型属于 app 账号 provider，CLI 解析不到，CLI 又没有 `--model` 开关）。ZCode 自己的架构是「桌面端 = 薄客户端，会话归 agent-server」，那就直接当它的客户端。

**协议实测（对着真进程探出来的，不是文档推测）**

- **不是 JSON-RPC**：信封是 NDJSON 自定义消息，`jsonrpc` 键会被 zod 判掉。合法形状：请求 `{"id":<id>,"method":"...","params":{...}}`、通知 `{"method":"...","params":{...}}`（无 id）、响应 `{"id":<id>,"result":{...}}`、错误 `{"id":<id>,"error":{"code","message","data"?}}`。
- **没有 `initialize`**（回 `-32601 Method not found`）；启动后服务端自己推 `startup/storageState` 通知（phase: checking → committing → ready）。
- `session/list` 可直接调，params `{}`，回 `{result:{sessions:[{sessionId,title,status,mode,workspace:{workspaceKey,workspacePath},createdAt,updatedAt}]}}`。
- `session/create` 的 params 要 **`workspace` 对象**（`{directory: ...}` 会回 `Unrecognized key: "directory"`）。
- 其余（`session/send`、`session/subscribe`、`session/stop`、`session/messages`）按 §6.2 文档的方法名 + 真实 zod 报错逐步收敛。

**通道设计**

| 项 | 口径 |
|---|---|
| 开关 | `LAN_PEER_MCP_WAKE_CHANNEL=cli`（默认，M8 行为不变）或 `appserver` |
| 进程 | 成员运行时**持有一个** `zcode app-server --stdio` 子进程，懒启动、随 `close()` 退出 |
| 一轮任务 | `session/create`（首次，用 `WAKE_CWD` 作 workspace）→ `session/send` 指令 → 等回合结束事件 → 取最后一段助手文本当复命 |
| 续聊 | 之后的任务复用同一 `sessionId`（这就是「能接着聊」） |
| 打断 | `wg_interrupt` 到达 → `session/stop`；超时同 M8（默认 10 分钟） |
| 护栏 | 串行、每 `taskId` 一次、`WAKE_DEPTH=1` 防递归、子进程身份隔离（同 §6.2） |
| 降级 | `appserver` 起不来或协议报错时**不假装成功**：记日志、任务留给 agent 自己取（`cli` 通道若也配了则由调用方决定，不自动串门） |
| 铁律 | 子进程 stdout 只被本模块解析，本进程 stdout 一个字节都不写 |

**落地后的实际开关（M9 实现完成，2026-12-09）**

| 变量 | 作用 |
|---|---|
| `LAN_PEER_MCP_WAKE_CHANNEL` | `cli`（默认）或 `appserver` |
| `LAN_PEER_MCP_WAKE_MODEL` | `provider/model`，如 `deepseek/deepseek-flash`；会话不带模型时每轮必须自带 |
| `LAN_PEER_MCP_WAKE_REASONING` | 该模型要求的思考档，如 `high`（缺了会 `turn.failed`） |
| `LAN_PEER_MCP_WAKE_PROVIDER_CONFIG` | 个人 provider 配置路径；文件里该 provider 必须 `enabled:true`，否则 `Provider Registry 中不存在 Model` |
| `LAN_PEER_MCP_WAKE_MODE` | 会话模式；`yolo` = 不产生权限询问（推荐给无人看管的唤醒），不设则客户端默认 `build` |

**实测（`scripts/m9-appserver-e2e.mjs`，2026-12-09）**：两轮任务 `session/create` 只发生 1 次，第二轮在同一 sessionId 里答出第一轮埋的数字（9s + 2s）；服务端会在 `session/create` 期间发**反向请求**（`session/requestRuntimePreferences`）—— 不回就 15 秒超时 `-32022`，客户端必须会答。

**权限口径（实测后定案）**：会话模式用 `LAN_PEER_MCP_WAKE_MODE` 控制（`plan|build|edit|yolo|guarded|auto`，实测 `session/setMode` 收 `{sessionId, mode}` 且 `session/read` 回读一致）。`yolo` 下**不产生权限询问**，与 cli 通道的 `--prompt` 默认 yolo 对齐 —— 这是给无人看管唤醒的推荐口径。不设模式则走客户端默认 `build`，此时 `interaction/requestPermission` 一律回 `{decision:"deny"}`（唤醒客户端不替模型批权限），需要工具的任务会被模型看到「被拒」。**界面可见性没有变化**：会话仍写同一个库，桌面端仍只在启动时读，重启后才出现 —— M9 换来的是「同一会话多轮」，不是「界面实时出现」。

**cli 通道会话续聊（运期第二期定稿，2026-12-12，用户点名立项）**：cli 通道从「一条任务一个新会话」升级为可选续聊——`wake.json` cli 段新增 `"resume": true`（**默认关**，老用户行为逐字不变）。开启后：首条任务照旧 `-p` 新会话，成功则把结果里的 session id 存进 runner（续聊态，面板 `hasSession` 可见）；后续任务带 `--resume <sessionId>` 续聊（客户端为 `zcode` 时用其 resume 旗标，真实旗标名以 `zcode -p --help` 为准，**子代理只许查 help 文本，严禁真机唤醒烧 token**；测试全部走桩）。丢弃规则与 claude 通道同款：`bad-output` / 超时 / 打断 / spawn 失败 → 丢弃续聊态，下一条任务重新开新会话；correction 重跑属成功路径的延续，**保留**同一会话（纠正指令在原上下文里续，语义最顺）。资源/候选模型/白名单语义不受影响。generic 通道不做（外部命令无会话概念，维持记录）。

---

### 6.3.1 M9.1 配置改成文件 + 热加载（2026-12-10，实测逼出来的）

**发现**：ZCode **不把** `mcp.servers[...].env` 传给子进程 —— 进程 18:56 起（晚于配置改动）仍按默认值运行，唤醒一次没触发（无 app-server 子进程、无 wake-child 目录、库中无新会话）。所以"配置写在客户端里"这条路对它不成立，而且它每改一次都要重启客户端。

**改法**：成员自己读 `<stateDir>/wake.json`（`LAN_PEER_MCP_WAKE_FILE` 可改路径），env 仍是可选来源；**文件优先**，并按 mtime **热加载**（默认 1s 节流），心跳每次都会顺手判一次 —— 改配置不必重启客户端。文件坏了/读不到就保持现状，不把唤醒关掉。形状：

```json
{ "channel": "appserver", "cli": "<ZCode>/resources/glm/zcode.cjs", "cwd": "D:\\DS-Harness\\lan-peer-mcp",
  "mode": "yolo", "model": "bigmodel-api/GLM-5.4", "reasoning": "high",
  "providerConfig": "%USERPROFILE%\\.zcode\\v2\\provider_config.json", "timeoutMs": 600000 }
```

**踩到的坑（已修）**：`spec.env` 里带着给子进程的 `WAKE_DEPTH=1`，热加载若拿它做递归判断，会把自己锁死成"永远读不到新配置"。

### 6.4 M10 可选模型白名单（2026-12-10 定案）

**需求（用户原话）**：member 侧要有一个「可选模型列表」，**不仅能选 provider，也能选模型**；只有被选中的模型才允许被 leader 唤醒使用。

**数据口径**

- 成员侧配置 `LAN_PEER_MCP_WAKE_MODELS`：逗号分隔的 `provider/model`，可带 `@reasoning`，例如 `bigmodel-api/GLM-5.4@high,bigmodel-api/GLM-5.3-Flash,deepseek/deepseek-flash@high`。**第一条是默认**（leader 不指定时用它）。
- 兼容：只配了旧的 `LAN_PEER_MCP_WAKE_MODEL` + `LAN_PEER_MCP_WAKE_REASONING` 时，白名单就是那一条；两个都不配 = 唤醒关闭（与 M8 相同）。
- 任务记录新增 `model`（规范化成 `provider/model`，可空）。
- leader 派工新增可选参数：`wg_spawn(peerId, title, instruction, model?)`。

**执行与拒绝（三道闸，缺一不可）**

1. **成员广播**：心跳里带上本机白名单（只有 `provider/model` 字符串，无路径无密钥）；leader 存到成员条目上，`wg_status.workGroup.members[].wakeModels` 可见 —— leader 于是**知道能点什么**。
2. **leader 预检**：`wg_spawn` 的 `model` 不在该成员已广播的白名单里 → 立刻 `{ok:false, code:"model-not-allowed", allowed:[...]}`，**不建任务**（绝不建一个注定跑不了的任务）。
3. **成员复核**（纵深防御）：唤醒时若任务指定的模型不在本机白名单 → 不唤醒、不落复命、日志记一行（`model-not-allowed`），任务留在 `assigned` 等 agent 自己取。

**取值与默认**：唤醒时 `model = task.model ?? 白名单第一条`；`@reasoning` 折成 `options.reasoningLevel` 传给 `session/send` 的 `modelSelection`（cli 通道则无可选模型，忽略该字段并在 `wg_status.wake` 里如实标出 `supportsModel:false`）。

**可见性**：成员自己的 `wg_status.wake.models` 列出白名单（`provider/model`）；leader 侧看成员条目的 `wakeModels`。**两边都只有 id，不出现路径、密钥、正文。**

**验收**
- 白名单外的模型：leader 侧 `model-not-allowed` + `allowed` 列表；任务一条都不建。
- 白名单内：`session/send` 的 `modelSelection` 与该条一致（用例钉住帧内容）。
- 不配白名单时行为与 M9 逐字相同。

**落地（2026-12-10，核心已实现）**
- `wake.json` 的 `models: [{provider, model, reasoning?}]` 与 env `LAN_PEER_MCP_WAKE_MODELS` 同义，第一条为默认；只配旧的 `model`/`reasoning` 时白名单即那一条。
- 任务记录多出 `model`（`provider/model`，放在字段表末尾，旧顺序不变；读盘时保留）；`wg_spawn` 多出可选参数 `model`。
- 成员侧复核：`selectionFor(task)` 不在白名单 → **不唤醒**，并把拒绝以复命正文说出去：`model-not-allowed：本机不接受 X。可选模型：A, B。任务未执行。`（不让 leader 以为它在干活）。
- `wg_status.wake.models` 只给 `provider/model` 字符串。
- ~~**尚未做**：成员在心跳里广播白名单、leader 侧 `wg_spawn` 预检~~ → **已落地（2026-12-10，M10 收尾）**：
  - 闸①：心跳 body 在**唤醒开启时**携带 `wakeModels`（`provider/model` 字符串数组）；唤醒关闭则整个字段缺席（=旧客户端口径，leader 视为"未知，跳过预检"）。leader 侧 `normalizeWakeModels` 清洗（非数组=null、丢非字符串/空串、trim、超长截 128、超量截 16），随成员条目落盘、`wg_status.workGroup.members[].wakeModels` 可见、`wg_transfer_leader` 透传；
  - 闸②：`wg_spawn` 显式指定 `model` 且成员已广播数组（含空数组）而模型不在其中 → 抛 `model-not-allowed`（口径跟随 wrong-assignee：TaskStoreError → -32602，错误对象带 `allowed`），**不建任务**；未指定模型或未广播过则跳过，与旧行为逐字相同；
  - 裁定：成员先广播后关闭唤醒时，leader **保留**最后广播过的列表（不清空）——第三道闸（成员复核）兜底，且"字段缺席≠清空"保住旧客户端兼容语义；
  - 用例：`test/wake-models.test.mjs` 7 条（广播可见性/旧客户端兼容/拒绝不建任务/放行/空数组边界/清洗/清洗上屏）。

### 6.5 M10.1 唤醒失败口径修正（2026-12-10，真机事故逼出来的）

**事故**（组 `3debd229`，11:32–11:41Z）：默认模型（GLM-5.3-Flash）的唤醒任务两次卡死在 `assigned`、`model_usage` 无记录，各挂 2–3 分钟直到 leader 失望打断；两次显式指定 GLM-5.4 的任务都秒级成功。最初记录为「in-flight 泄漏」，**修正：in-flight 闸门本身不泄漏**（两次卡死之间 11:38 的任务正常唤醒即证）。真实机制有三个，都在"失败之后"：

1. **失败沉默**：唤醒失败（turn.failed / 发送失败 / 会话建不起来）既不复命、也不重试 —— leader 只能看着任务永远停在 `assigned`，与"没触发唤醒"无法区分；
2. **一次失败永久作废**：`attempted` 在起跑前就记，任何瞬时失败都让任务从此不可挑；
3. **异常收尾留下半个会话**：打断/超时只 `session/stop`（甚至停不住就把 sessionId 置 null），会话本体还活着 —— 旧回合的事件能漂进下一条任务的回合（同 sessionId），超时后下一条任务还会建出第二条会话（M10 记录的"两个会话窗口"的根）。

**修正后的口径（三道，全部落地）**

1. **终局失败必须复命**：`wake-failed：<code>：<原因>。任务未完成。`（原因截 200 字，绝对路径形状脱敏成 `«path»`）。被打断（`wake-cancelled`）、已复命、已打断的不说。还在重试额度内的失败不复命（避免与最终结果撞 `(taskId, attemptSeq)` 去重）。
2. **起跑前失败可重试，上限 `WAKE_ATTEMPT_LIMIT=3`**：spawn 失败 / 建会话失败 / 订阅失败这类"token 没烧"的失败，下一次 tick 重试；到上限放弃并复命。**回合真正开跑（cli 子进程已起 / app-server 已发 `session/send`）之后的失败一律终局** —— 指令可能已送达，重跑有烧两次 token 的风险（"一生只跑一次"的意图不变，口径改为按"回合开跑"记）。
3. **异常收尾 = 让位 + stop + 关进程**：打断/超时同步把 client/sessionId 置空（下一拍只能建全新会话，旧回合事件无处可漂），stop 帧发给"临终 client"并**等回话（≤5s）再 close** —— 立刻 kill 会把还没被读走的 stop 帧一起带走（Windows 管道竞态，真桩实测）。

**顺带修的**：热加载重建 spec 时丢 `stateDir` → 子进程身份隔离（wake-child + 临时端口）静默失效；现在 `stateDir` 作为 runner 的独立参数在热加载时保留。`ensureSession` 入口发现 client 已死即丢弃重建（M10 只修了发送时点，这个把检查提前）。

**验收（用例钉住）**：终局失败复命 + 脱敏（appserver ⑭）；重试到上限后放弃并复命、`attempted` 不记没开跑的（⑮）；打断后下一条任务落全新会话、旧会话有 stop（⑯）；热加载后隔离仍在（wake ⑬）。

### 6.6 M11 接入 Claude（2026-12-10 安排，软件先行）

**目标**：让 Claude 家族客户端成为 lan-peer-mcp 的一等公民。用户 2026-12-10 定口径：**先适配 Claude Desktop 软件**（已装 app-6.28899.2），CLI（Claude Code）后续再探（P0 探针待 CLI 可用）。

**分层接入**

1. **MCP host（零代码）**：Claude Desktop 的 MCP 配置在 `%APPDATA%\Claude\claude_desktop_config.json`，**会透传 env**（比 ZCode 规矩）。已注册（2026-12-10）：`node C:/tools/lan-peer-mcp/mcp/server.mjs` + `env.LAN_PEER_MCP_STATE_DIR=C:/Users/user/.lan-peer-mcp-claude`——独立身份目录，避免与既有实例（`~/.lan-peer-mcp` 的 0c5cb7a4）撞 instanceId。生效需**完全重启** Claude Desktop。
2. **入组（小代码，本节定稿）**：现有协议**只在建组时发一次配对码**（`wg_create` → `pairCodeStore.issue()`，一次性、10 分钟 TTL），`wg_invite` 只能邀请已配对对端——**已存在的组无法接纳全新未配对成员**。补一个 leader 工具 **`wg_join` 的前置：`wg_invite_code`**：仅 leader 可用、组内才可用，对当前组重新 `pairCodeStore.issue()`（覆盖旧码），返回 `{ok, pairCode:{code, expiresAt}}`；新成员照旧 `wg_join(code, endpoint)` → pending → `wg_approve`。工具总数 20 → 21（既有计数断言随之更新，属刻意扩展）。
3. **唤醒（软件 = 不做）**：Claude Desktop 无无头 CLI → 沿用"排队 + 通知"的既有口径（与 HANDOVER 已知边界 7 同款）。CLI 探针（`-p --output-format json` 的 result 字段、`--resume` 连续性、`--model`、进程形态）待 CLI 可用后按 M9 模式实测，实测前不冻结任何设计。

**验收口径**：Claude Desktop 完全重启后工具表出现 wg_*；以其身份 `wg_join` 进组 `3debd229`（leader = 0c5cb7a4）并被批准；leader 派一条任务 → Claude Desktop 侧收到（排队+通知口径，无自动唤醒）；`wg_invite_code` 用例：leader 发码 → 新节点入组成功；非 leader 拒绝；码一次性。

---

**CLI 通道定稿（2026-12-10 探针实测后，版本 claude 2.1.329）**

实测事实：无头 `claude -p X --output-format json` exit 0 + `type:result/subtype:success` + `result` 正文 + `session_id`；stderr 恒有一行 `unrecognized_model` 告警（网关模型名不在内置表，**不是失败信号**）；`--resume <id>` 续聊可靠（session_id 不变）；`~/.claude/settings.json` 存网关凭据（ANTHROPIC_*，指向 deepseek 网关，三档模型全映射 deepseek-flash[1m] → 本机 `--model` 是伪开关）；exe 为 366MB 原生 PE（`D:/Software/ClaudeCode/claude.exe`，WinGet Links 指向它）；**无头会话与 Desktop 会话共用同一 transcript 存储**（`~/.claude/projects/<cwd-slug>/<session_id>.jsonl`），列表可见性已实测：`-p` 无头会话不进 Desktop 会话列表，能进列表的是导入后的 `--bg` 会话（见下「Desktop 列表可见性」）。

通道设计（channel `claude`）：

- **直接 spawn exe**（不走 `node <js>`），args：`-p <instruction> --output-format json --permission-prompts none`，可选 `--model <modelId>`（白名单过完再传）、`--resume <sessionId>`（续聊）、`--name <任务标题>`（列表可读性）。
- 成功判定：exit 0 + `subtype==="success"` + `is_error!==true` + `result` 非空；stderr 只记日志。
- 会话连续：runner 内记住 `session_id`，下一条任务 `--resume`；**异常收尾（打断/超时/坏输出）丢弃 sessionId**（M10.1 同款语义），下一条任务开新会话。
- 隔离：**共享 `~/.claude` 配置目录**（网关凭据在里面，不能重定向）；内层 lan-peer-mcp 靠既有 wake-child stateDir + PORT=0 + WAKE_DEPTH=1 三重护栏隔离。子进程 stdout 只管道解析。
- attempted 语义与 cli 通道一致：spawn 成功即记（token 可能已烧）。
- 已知边界：每次无头调用固定吃 ~14k input tokens（`--bare`/`--system-prompt` 裁剪未实测）；permission-mode 不做映射（`--permission-prompts none` 兜底，触发询问的操作一律自动拒）；transcript 有自动清理策略（疑似 30 天），会话列表会自然老化。

**P2：后台会话模式定稿（2026-12-10 深夜，第二次探针实测后）**

实测要点（coder 子代理探针，5 次真实调用）：launcher `claude --bg "<任务>" --name "<标题>"` exit 0，stdout 出 `backgrounded · <8位id>`（正则 `/backgrounded\s*·\s*([0-9a-fA-F]{8})/`），`Starting background service…` 在 stderr；`--name` 全程保持（自动 AI 标题只在无 --name 时异步替换）。注册表 `claude agents --json` 单次 ~0.6s，后台条目 `state: working → done`（早期条目无 pid/status，勿依赖），**失败是 `state:"blocked"`**（如未登录），不是报错退出；注册表按 CLAUDE_CONFIG_DIR 隔离（轮询 env 必须与启动一致）；条目消失=已停（默认列表只含存活会话）。`claude stop <id>` ~1s、幂等（done 与 working 都适用），**done 后必须 stop 否则 worker 进程驻留**；`claude rm` 不幂等（rc=1 视为已清）。结果与失败原因都在 transcript（`~/.claude/projects/*/<sessionId>.jsonl`，sessionId 首段=short id，通配定位最稳）：最后一条 assistant text 是回答，但**synthetic 错误消息（`isApiErrorMessage:true`/`error` 字段）必须按失败处理**，不能当回答。`--bg` 对未信任 cwd 硬失败（exit 1 + "Workspace not trusted"，需一次性交互接受）；`--dangerously-skip-permissions` 有未接受的免责声明门槛，不要默认带。禁止按映像名杀 claude.exe（Desktop 进程同名）。

通道改造（channel `claude` v2）：

- **首条任务（无会话 id）**：spawn `claude --bg "<instruction>" --name "<task.title 或 taskId>"` → 解析 shortId → 轮询 `claude agents --json`（间隔 3s，env 与启动一致）按 `id===shortId` 匹配：`working` 继续；`done` → 从 transcript 取回答（synthetic/error 视为失败）→ `claude stop` → 记 sessionId → 复命；`blocked` → 从 transcript 取 error 文案 → `claude stop` → 失败复命（code `claude-blocked`）；超时（timeoutMs）→ `claude stop` → wake-timeout；launcher exit 1 + "Workspace not trusted" → code `workspace-untrusted`（retryable:false，需人工一次性接受信任）。
- **后续任务（有会话 id）**：沿用 0.0.12 的 `-p --resume <sessionId> --output-format json`（实测写同一条会话、Desktop 跟随显示）。
- **异常收尾**：cancel/超时 → `claude stop` + 丢弃会话 id（M10.1 同款）；done 正常保留 id 供续聊。
- **可见性闭环**：stop 后 Desktop 自动弹「Import session」（每条新会话用户点一次）；导入后 `-p --resume` 的后续轮次 Desktop 实时显示（均已用户肉眼确认）。


**CLI 通道验收口径**：fake-child 单测钉住 args/解析/resume/异常丢弃（test/claude.test.mjs，11 条）；真机端到端已于 2026-12-10 通过（0.0.12）：leader 离线派工 → 成员心跳拉取 → 自动唤起 headless claude → 复命「收到」。

**Desktop 列表可见性（2026-12-10 实测，用户肉眼确认）**

- `claude -p` 无头会话**不进** Desktop 会话列表：三次唤醒会话都看不到，其中两次的 cwd 与 Desktop 工作区（`D:/DS-Harness`）相同。早期「按 cwd 项目分组即可见」的推断是错的。导入弹窗当时只数出 1 个可导入会话，就是那个 `--bg` 会话；同组的 `-p` 会话没有被数进去（所以 `-p` 大概率不可导入，这是由数量推断的，没有单独验证）。
- `claude --bg <任务>` 起的后台会话会登记到 `claude agents`（`kind: background`）。任务完成后是 `state: done`，但会话保持存活，要用 `claude stop <id>` 才退出。
- 会话退出后，Desktop 提供「Import N Claude Code session?」（保留历史与权限模式，不含权限授予与归档状态）。会话仍在运行时导入被拒：`1 session is still running outside this app`。实测到一次：后台会话停止后，Desktop 自己弹出了导入提示（用户确认没有点任何入口）。所以每条新的唤醒会话预计需要用户点一次「Import session」；是否每次都自动弹，只观察到这一次。
- 导入后该会话改由 Desktop 托管（登记变成 `kind: interactive`）。此时 `claude -p <消息> --resume <sessionId>` 仍写进同一条会话（`session_id` 不变、记得上文），Desktop 里能看到后续轮次。
- `--bg --resume <id>`：帮助文档说会话已在运行时会「启动一份副本并说明」，未实测。
- **对唤醒通道的含义**（0.0.13 起已实现，即 claude 通道的「后台会话模式」，见本节后文与 HANDOVER 的 M11）：首条任务用 `--bg` 起，完成后 `claude stop`，结果从 transcript（`~/.claude/projects/<cwd-slug>/<sessionId>.jsonl`）的末条助手正文取；后续任务用 `-p --resume` 接在同一条会话上。0.0.12 的 claude 通道是纯 `-p`，它的会话不进列表。

---

### 6.7 M13 单实例多组多会话（2026-12-12 定稿；用户授权调查后自排）

**目标**：一个实例（一个状态目录、一个身份）同时属于多个工作组，各组的角色可以不同（A 组 leader、B 组 member）；同一应用里的多个会话可以各自使用不同的组。例：ZCode 领导 G1（DSH 是成员），同时 DSH 领导 G2（ZCode 是成员）。一个实例只持一个身份（instanceId）；「身份不同」按「角色不同」实现，一个实例持多个身份留作后续。

**调查结论（2026-12-12 实测与读码）**

- **ZCode 每个聊天会话各起一个服务进程**（探针实测：新建会话后 `server.mjs` 进程 1→2，创建时刻等于会话创建时刻；子代理不另起进程），全部共用同一个状态目录；只有最先绑上端口的进程拥有传输端口和面板，其余进程 `transport.listening=false`；成员心跳循环只在拥有端口的进程里启动。进程随会话存活，会话归档后不会立即退出。⇒ ZCode 的「单实例多会话」现实是「多进程共享一份状态」：会话级状态只能放进程内存，新会话从默认组开始；组选择靠显式 `group` 或进程内粘性默认。
- **DSH 一个进程一个插件实例**，工具 `execute(args)` 目前不接收调用方会话（能否拿到见 HANDOVER M13 调查①）。⇒ 同一 DSH 进程的所有会话共用一个实例。
- **唤醒循环没有单写者保护**（`wakeTick` 只判断「唤醒已启用 + 本地角色是 member」）：任何读到同一状态目录的进程都会挑任务去唤醒。至今没出事是因为 ZCode 侧一直是 leader；一旦实例在某个组里当 member 且有多个会话进程（包括被唤醒会话自己的进程），就会重复唤醒。⇒ M13 必须带「每组一个唤醒者」的租约。
- **配对**：`/v1/pair` 对已配对的对端不拒绝，而是轮换双方密钥并刷新记录——同一对节点可以再配对一次（互为 leader 可行）。但响应里的 `workGroupId` 取自单一的 `workGroupStore`，多组时必须改成「这个配对码所属的组」。
- **状态归属**：实例级只有 `state.json`（身份）、`peers.json`（配对表）、`burned-tokens.json`、`panel-token`、聊天日志；其余（wg/tasks/resources/stages/downloads/wake/dsh 台账）都是组级。`disbanded/<id>.json` 按组一文件，多组安全；`disbanded.json` 只存最后一条。

**设计：组合层多组，不重写单组运行时**

1. **槽位（slot）**。一个实例 = 身份 + 配对表 + 一个传输端口（共享）+ N 个槽位，每个槽位一个 `createWgRuntime`（它仍是单组的、经过实战的代码）。**现有平铺状态目录就是 `primary` 槽位（零迁移）**；其余槽位落 `<stateDir>/groups/g-<n>/`，各自有完整的组级文件。槽位里没有 `wg.json` 即为空槽，可被复用（空槽优先于新建目录，空 `primary` 最优先）。槽位里组被解散/退出后变回空槽，所以「建组→解散→再建组」的旧流程仍走 `primary`，与今天逐字一致。
2. **选择器**。工具参数 `group` 的取值：完整 `workGroupId`；或它的唯一前缀（≥4 个字符）；或本实例的组里唯一的组名（`projectName` 全等）；或槽位键 `primary`。歧义 → `ambiguous-group`，找不到 → `unknown-group`。
3. **当前组（默认组）按调用域记**。调用域（scope）= 调用方的会话标识（DSH 面若拿得到会话 id）或进程级 `default`（stdio 面每个会话一个进程，所以进程级即会话级）。未指定 `group` 时作用于当前组；初始当前组 = `primary`（若它在组里），否则编号最小的在组槽位。`wg_use { group }` 切换当前组；`wg_create` / `wg_join` 成功后新槽位成为该调用域的当前组。当前组所在槽位失效（解散/退出）时，指向它的调用域回落到初始规则。
4. **建组与入组走空槽**。`wg_create`：实例不在任何组 → `primary`（旧路径）；当前组是本实例领导且同名 → 返回已有组（保留今天的幂等）；否则取一个空槽新建组。`wg_join { code, endpoint }`：取一个空槽；配对后若发现本实例已是该组的成员，则不再入组，切当前组并回 `{ ok:true, joined:false, already:true }`。`wg_leave` / `wg_disband` 只作用于 `group`（或当前组）所指的那一个槽位。`wg_transfer_leader` 之后该槽位角色变为 member，按成员槽位的规则启动循环。
5. **共享与分组**。`createWgRuntime` 新增可选 `shared = { peerStore, pairCodeStore, disbandStore }`：给了就用给定的（实例级、建在根目录），没给就照旧从自己的 `stateDir` 建（旧用法逐字不变）。配对码一个实例同时只有一个（沿用现状），但带上「签发它的组」：`pairCodeStore.issue({ workGroupId })`、`redeem` 成功时回 `{ ok, workGroupId }`，`/v1/pair` 响应回码所属的组（码没带组时回落到「唯一那个组」——旧行为）。
6. **传输层按组路由**。`createPeerServer` 除了保留现有的「一袋子 store」签名，再接受一个 `groups` 解析器：`byWorkGroupId(id)`、`all()`。带 `workGroupId` 的路由（join/heartbeat/tasks/report/task 推送/resource/resource-revoke/resource-request/stage/disband/handover）先按 id 找到组再处理，找不到回 `workgroup-mismatch`（现状口径）。不带的路由：`/v1/pair` 用共享配对码存储；`/v1/wg/leave` 优先用请求体里的 `workGroupId`（新客户端带上），没有则在「该 peer 是成员」的组里找（旧客户端只可能在一个组里）；`GET /v1/res/<id>` 逐组找资源并用该组的 `resourceKey` 验签；`GET /v1/wg/state` 无 `workGroupId` 且只有一个组时照旧，否则要求带参数。
7. **工具面**。除 `wg_groups` / `wg_use` / `wg_create` / `wg_join` / `wg_chat` / `wg_panel` 外，每个工具的入参新增可选 `group`。新增 `wg_groups`（列出本实例的全部组：id、组名、角色、是否当前、成员数、任务数，无路径）与 `wg_use { group }`。`wg_status` 顶层**仅在实例同时在多个组时**追加 `groups`（同上清单）与 `current`，其余键不变，单组（含未建组）载荷与从前逐字一致；`lastDisbanded` 按**槽位归属**显示（见第 13 条）。工具实现函数仍然只面对一个组的 `context`，外加一个 `context.groups` 视图：`{ multi, current, list(), use(selector), memberSlot(workGroupId) }`。
8. **唤醒按槽位**。每个成员槽位有自己的唤醒运行器与 dsh 会话台账（台账文件在槽位目录里，天然分组）。槽位目录下有 `wake.json` 就用它，否则继承根目录的 `wake.json`（在槽位生效/进程启动时决定）。**唤醒租约**：每个槽位同一时刻只有一个进程当唤醒者——`<槽位目录>/wake-lease.json { pid, at }`，tick 真正有活要干时才读写它：租约是自己的 → 续期并继续；别人的且进程还活着、时间戳未过期 → 这一拍不唤醒；进程已死或时间戳过期 → 接管（写入后回读确认）。`close()` 时若是自己的就删掉。单进程场景（现有全部用例、e2e 脚本、DSH 面）等于没有租约竞争，行为不变。
9. **唤醒契约带组**。实例同时在多个组里时，唤醒指令追加一行：本实例属于多个工作组，调用 `wg_tasks` / `wg_report` 时必须带 `group`（值为本任务所在组的 workGroupId）。只有一个组时契约文本逐字不变。
10. **面板**。`/state?group=` 选择要看的组，响应为 `{ status(所选组), groups, current, tasks, stages, wake }`；写端点接受请求体里的 `group`。界面加组切换（后一波）。
11. **多进程可见性**（ZCode）：每次工具调用前重新扫描槽位目录（只看各槽位 `wg.json` 的有无），有变化才重建运行时——另一个会话进程新建/解散的槽位，这一进程下一次调用时就能看到。只有拥有传输端口的进程为新出现的成员槽位启动心跳循环；唤醒者的唯一性由租约保证。
12. **多进程补洞**（2026-12-12 追加——A1 落地后验收时核出的洞，均由「ZCode 一会话一进程共目录」直接导出）：
    - **拥有者定时重扫**：拥有传输端口的进程每 3 秒（`slotScanMs`）扫一次槽位目录。第 11 条只靠「下一次工具调用」，可拥有者是最早那个会话的进程，可能长时间不调工具——别的会话 `wg_join` 进来的成员槽位就永远没人心跳，6 秒后 leader 眼里本机离线。
    - **同实例标记与实例级可达性**：拥有者监听成功后写 `<stateDir>/transport-owner.json { pid, port, at }`（0600，**只写不删**——崩溃时没人来得及删，语义是「这个端口上一次由本实例的某个进程持有」，是否活着靠 pid 探活）。没抢到端口的进程若读到「标记里的 pid 是活着的另一个进程」⇒ **同实例的兄弟持有端口**：工具门（`transportGate`）与 `wg_status.transport` 按**实例级**回答——`{ listening:true, port:<兄弟的端口>, reason:null, heldBy:"another-process" }`。依据：正确的事实是「这个身份的端点有没有人在服务」，不是「本进程有没有绑上」；按后者判，ZCode 里除第一个会话外的所有会话都建不了组、请不了人。状态目录里没有标记（占口的是别的状态目录的实例 = 陌生人）⇒ 行为与现状逐字一致（`EADDRINUSE` + `transport-unavailable`，不重试）。**循环归属不变**：心跳、成员首拉、重扫只在拥有者进程里跑。
    - **端口接管**：传输或面板因 `EADDRINUSE` 没起来、且标记文件存在 ⇒ 每 5 秒（`transportRetryMs`）重试一次，谁绑上谁当拥有者（重扫槽位、起全部循环、改写标记）。覆盖「拥有者进程退出后没人再绑」与「ZCode 重启时新进程撞上还没退干净的旧进程 → 永久 `transport-unavailable`」（后者是 0.1.9 及更早就有的老毛病）。
    - **面板同理**：`<stateDir>/panel-owner.json { pid, port, at }`；本进程没起面板而标记进程活着、且 `panel-token` 读得到 ⇒ `wg_panel` 回兄弟的面板地址（`heldBy:"another-process"`），否则回现状的原因。
    - **配对码跨进程**：活码原先只在签发进程的内存里，而入站 `/v1/pair` 全部落在拥有者进程 ⇒ 兄弟会话签发的码必被拒（main 上即如此，只是没人在第二个会话里发过码）。改为**盘上的哈希记录为准**：`<stateDir>/pair-code.json { version, tokenHash, issuedAt, expiresAt, workGroupId }`（0600，**明文码照旧不落盘**）；`redeem` 先判烧录否决、再比对盘上哈希、没有记录才走原内存路径（逐字保留）；`issue` 写盘尽力而为，失败则退回「仅本进程可验」。
    - **拥有者循环自愈**：`wg_leave` / `wg_disband` / `wg_transfer_leader` 三条路径会 `agent.stop()`，而全仓库只有实例启动与槽位生效时 `agent.start()`——于是①移交领导权后旧 leader 降为成员却再不心跳（6 秒后新 leader 眼里它离线、派不了活），②退出后同进程再入组不心跳，③解散后再以成员身份入别的组不心跳。三个都是 main 上就有的潜伏缺陷（既有用例只验移交当时的账本，没验移交之后旧 leader 还在不在）。`createHeartbeatAgent.start()` 幂等、tick 按角色收手（非成员不发请求），所以由**拥有传输端口的进程**在每次重扫之后对在组运行时补一句「没在跑就起」：工具调用的收尾、定时重扫每一拍、接管之后。运行时里那三处 `agent.stop()` 不动（非拥有者进程执行这些工具时停的是本来就没起的循环）。
    - **可注入**（测试用）：`createInstance` 的 `ownerPid`、`pidAlive`、`slotScanMs`、`transportRetryMs`。
13. **验收中由工具抓出的两处偏离（2026-12-12 追加，均已改回设计）**：
    - **`wg_status` 的两键只在多组时出现**：实现曾写成「有 `groups` 视图就带」，而实例层恒给这个视图，于是单组实例也带 `groups`（一行）与 `current`。`wg_status` 是每个 agent 都调的工具，不做计划外的形状变化 → 条件改为 `groups.multi === true`，两条真实实例用例钉住（一组 / 无组不带，两组才带）。
    - **解散记录按槽位归属**：真实状态目录副本的兼容检查（`scripts/m13-compat-check.mjs`）在两个现网目录上都判了 `workGroup.lastDisbanded` 不同——旧代码显示实例级 `disbanded.json` 里的记录（这台机器早先解散过、当年占着唯一状态目录的组），按「记录的组 = 本槽位当前组」过滤后变成 `null`。做法：记录带上「出自哪个槽位」（`disbanded.json` 里 `lastDisbanded.slot`），一个槽位的视图只显示属于本槽位的记录；M13 之前的旧记录没有槽位信息，一律视同 `primary`。连带修复：成员侧收到解散通知（`wgDisband`）原先用实例级那份 store 记录，改为该组槽位的那份（组包里带 `disbandStore`）。
    - 澄清（与第 4 条一致，非偏离）：`wg_create` 的幂等只看**调用域当前组**是否为「本实例领导且同名」；本实例领导的别的组同名会走空槽新建。

**兼容性硬约束**：现有 234 条用例逐字不变，唯一许可的改动是两处「钦定名单」随新增内容同步——工具数 23→25、`TOOL_ERROR_CODES` 追加 `unknown-group` / `ambiguous-group`；若既有用例逐字钉了某工具的 `inputSchema`，按新增可选 `group` 同步。单组实例的行为、文件布局、线上报文全部不变。

**分波**

- **A1 核心组合层**：`lib/group-registry.mjs`（新）、`lib/wg-runtime.mjs`（`shared`、配对码带组）、`lib/pair-store.mjs`、`mcp/peer-server.mjs`（解析器）、`lib/instance.mjs`（登记表接线、`callTool(name, args, scope)` 路由、槽位生命周期）。
- **A2 工具面**：`mcp/protocol.mjs`（`group` 入参、`wg_groups` / `wg_use`、`wg_status` 追加、建组/入组的槽位语义）。
- **A3 唤醒**：租约、契约带组、`wake.json` 继承。
- **B DSH 会话域**：DSH 调工具的写法是 `tool.execute(exec.arguments, exec)`，第二参里 `exec.agent.id` 即调用方会话 id（静态读码已证实，`@deepseek-ai/dsh-tools` 0.2.2-rc.5 `lib/pipeline.js:477`；待真机验证）。插件面把它作为调用域传入，当前组按会话记。
- **A1b 多进程补洞**（A1 验收后追加，设计第 12 条）：`lib/instance.mjs`——拥有者定时重扫、同实例标记与实例级视图、端口/面板接管、`panelActions(selector)`；`mcp/protocol.mjs` 仅 `transportView` 透传 `heldBy`；`test/multi-process.test.mjs`。
- **D 配对码跨进程**（设计第 12 条）：`lib/pair-store.mjs`、`test/pair-code-shared.test.mjs`。
- **C1 面板**：`lib/panel.mjs` 转发 `?group=`、`actions(selector)`、界面组切换（写请求带 `group`、选择器转义）、解散确认按所选组；`test/panel.test.mjs` 追加。
- **C2 收尾**：多进程 e2e 脚本、真实状态目录副本的兼容检查、7 个「无参」工具的描述润色、INSTALL / README / HANDOVER。

**验收**：旧用例零改动全绿；`test/multi-group.test.mjs`、`test/multi-group-tools.test.mjs`、`test/multi-process.test.mjs`、`test/wake-lease.test.mjs`、`test/pair-code-shared.test.mjs`；e2e 脚本跑通「A 领导 G1 + B 入 G1 → B 领导 G2 + A 入 G2 → 双向派工与复命 → wg_groups / wg_use → 两节点重启后槽位仍在 → 解散 G2 后 A 回到单组」，外加一段 **ZCode 式多进程**：A 的状态目录由两个进程共用，非拥有者那个进程入组、发配对码，几秒内 leader 侧看到 A 在线、新成员凭那个码配对成功，拥有者退出后另一个进程接管端口；用真实 `~/.lan-peer-mcp` 与 `~/.lan-peer-mcp-dsh` 的副本各起一个实例，`wg_status` 与现网一致。真机验收（需用户重启 ZCode 与 DSH）留待用户回来。

**验收结果（2026-12-12）**：全量 316 条 / 315 pass / 1 skipped（main 上原有的 234 条零改动，只有钦定名单同步）；`scripts/m13-multi-group.mjs` 13 步全过（连跑多次）；`scripts/m13-compat-check.mjs` `COMPAT OK`——过程中它抓出了 `lastDisbanded` 的兼容差异（第 13 条），修到不改允许清单也通过。已合回 main（合并提交 `1cabbcd`）、升版 `0.2.0-alpha`、已部署到 `C:\tools\lan-peer-mcp`。真机验收待用户重启 ZCode 与 DSH，步骤写在 HANDOVER 的 M13 小节。

### 6.8 运期第四批：把「已知未做」里能动手的做掉（2026-12-12 开工；用户：「那把已知未做的项目做掉吧」）

**范围**（HANDOVER「已知未做」逐条过筛）：

- **做**：#4 移交后旧 leader 的本地任务账本收敛；#14 测试的临时目录；M13 限制 2（同时建组/入组抢空槽）；M13 限制 3（不带 `group` 时的确定性回落）；M13 限制 4（次级槽位解散/退出后的提示）；M13 限制 1（一个实例多个身份）先做只读的可行性调查，调查后定做不做、怎么做。
- **不用做**：PLAN §7.1 要求的「能力落差须写进工具描述」——`wg_spawn` 的描述早已写明（不替成员起会话、只排队）；§6.6 里一处过时的「未实现」标记已改正。
- **不是待办**（环境事实或已定的取舍）：#8 一次唤醒的 token 成本、#9 appserver 的 provider 开关、#10 权限请求默认拒绝、#12 DSH renderer OOM、M13 限制 5/6（接管只认同实例的进程、空闲重扫的代价）。

**设计**

1. **空槽认领**：`<槽位目录>/slot-claim.json { pid, at }`，独占创建（`wx`）。`acquireEmpty()` 逐个候选槽认领：别人的有效认领（pid 活着、未超 `claimTtlMs` = 120000）跳过；失效的（pid 已死 / 超时）接管；自己的复用。现有空槽都认领不到再新建 `g-<n>`（最多再试 16 个），仍失败回新错误码 `slot-busy`。`wg_create`（组名非空）与 `wg_join`（真正入组）一律走认领——「实例不在任何组」时的 primary 也受保护；`routedCall` 收尾时释放（成功失败都不留认领文件），崩溃留下的靠 pid 已死 / 超时失效。可注入 `claimPid` / `pidAlive` / `claimTtlMs`。
2. **不带 `group` 的回落**（仅当实例同时在多个组；单组路径逐字不变）：`wg_report` / `wg_correct` / `wg_interrupt` 带了 `taskId` → 恰好只有一个在组槽位含该任务就路由过去；`wg_tasks` → 当前组没有欠复命的任务、而恰好只有一个别的成员槽位有 → 路由过去（「欠复命」= 运行时的 `owingTasks()`，与唤醒 tick 同一判定）；其余情形照旧走当前组，不猜。显式 `group` 永远优先。
3. **丢组提示**：登记表记住「从在组变成空」的槽位（`{ workGroupId, projectName, at, reason: "disbanded" | "left" }`，按组与按调用域各留最近 16 条）。`context().groups` 新增 `lost`（本调用域最近丢的组）与 `lastDisbanded()`（实例级最近一次解散记录 + 该槽位当前是否为空）；`wg_groups` 的载荷追加 `lost` 与 `lastDisbanded`；`unknown-group` 的报文在选择器命中丢失的组时说明原因（码不变）。
4. **移交后的本地账本**：移交成功后把本地任务账本裁剪成成员镜像（只留分派给本机的行）——整本账已随同一次调用交给了新 leader，裁剪不丢数据。
5. **测试的临时目录**：不动任何用例。`npm test` = `node scripts/run-tests.mjs`：把测试子进程的 `TMP` / `TEMP` / `TMPDIR` 指到一个私有目录，跑完整目录删除。直接 `node --test` 仍不清理（文档写明）。（脚本原名 `scripts/test.mjs`，会命中 `node --test` 的默认发现规则 `**/test.?(c|m)js` 而被当成测试文件递归执行，落地时改名。）
6. **`wg_groups` 的成员计数**（真机验收发现，0.2.0-alpha 里就有）：`groupsView().list()` 把 `workGroup.status().members` 的视图行又喂了一次 `memberStatus()`；视图行没有 `approved` 字段，于是每个成员都被判成 `pending`。改成与协议层 `fallbackMemberCounts` 同一口径：行上已有 `status` 就直接用，没有才重算。受影响的是 `wg_groups` 每行的 `members` 与 `wg_status` 顶层的 `groups` 列表。
7. **配对码对应的组已经不在了**（真机验收发现）：`/v1/pair` 原先把「码没带组」与「码带了组但找不到组包」混成同一种回落——后者会把来方写进配对表、并告诉它另一个组（默认组）的 id，持码人随后能成为那个组的待批成员。改成：码带组且找不到组包 → 直接回 `invalid-code`，不写配对表；码不带组的旧口径逐字不变。

**分波**：Z（`lib/wg-runtime.mjs`：第 4 条 + `owingTasks()`）∥ X（`lib/instance.mjs` / `lib/group-registry.mjs` / `mcp/protocol.mjs`：第 1–3 条 + 第 6 条）∥ T（`scripts/run-tests.mjs`：第 5 条）∥ F（只读调查：多身份的可行性）∥ P（`mcp/peer-server.mjs`：第 7 条，真机验收后追加）。隔离 worktree `D:\DS-Harness\lan-peer-mcp-ops4`，分支 `ops-4`。

**验收**：既有 316 条零改动（仅新增错误码时同步 `TOOL_ERROR_CODES` 的钦定名单）；新增用例；`scripts/m13-multi-group.mjs` 与 `scripts/m13-compat-check.mjs` 仍通过（兼容检查的允许清单不动）。

**验收结果（2026-12-12）**：已合回 main（合并提交 `da88682`）、升版 **`0.2.1-alpha`**（`2a0d553`）、已部署到 `C:\tools\lan-peer-mcp`。全量 **366 条 / 365 pass / 0 fail / 1 skipped**（既有 316 条一字未动，新增 50 条：移交账本 4、命令行参数 20、认领锁与回落与丢组提示 19、成员计数 2、配对码的组已不存在 5）；真实多进程 e2e 14 步全过（新加的第 3 步在真实进程上钉住成员计数）；现网两个状态目录副本的兼容检查 `COMPAT OK`。认领锁另做了真实三进程撞车对比：0.2.0 上三个会话同时 `wg_create` 都回 `ok` 却是同一个组 id（互相覆盖），0.2.1 上落在 `primary` / `g-1` / `g-2` 三个槽、无残留认领文件。第 6、7 条是真机验收追加的（第 7 条单列成了传输层的一小波）。验收中确认但没改的一条边界记在 HANDOVER「已知未做」15：解散记录整个实例只存最后一条、按槽位归属，次级槽位解散后其它组的 `lastDisbanded` 显示 `null`。兼容检查脚本的 `groups/` 规则同批修正为「不得长出原始目录里没有的 `groups/` 条目」（空槽按设计留在盘上等复用，原规则会对任何建过第二个组的安装误报）。

### 6.9 M14 一个实例多个身份（2026-12-12 设计定稿，待实施；运期第四批的可行性调查结论）

**目标**：同一个实例（一个状态目录、一个进程、一个端口）除了「主身份」，还可以有别的身份，各自在一个槽位里运行。用途：同一个应用在**同一个组**里当两个成员（两条队列、两个唤醒会话），或者以不同身份领导不同的组。

**可行性调查的结论（只读，带 file:line 证据）**：①身份里**没有任何长期密钥**——`state.json` 只有 `{ instanceId, displayName, createdAt }`，`runId` 只在进程内；对端密钥都是配对当场随机生成的 32 字节 secret（成员一半放一枚进 `/v1/pair`，leader 一半回一枚）。②线上所有密钥用法 = HMAC 签名 + 同一把密钥加解密请求/响应体（v1 信封）。③入站鉴权只按 `x-peer-id` 查**唯一一张**实例级配对表；`/v1/pair` 用唯一的身份与配对码存储。④资源令牌与 `resourceKey` **按组**不按身份——第二个身份当 leader / provider 不需要另起一套。⑤对端 leader 本来就把不同 `instanceId` 当不同 peerId（两行成员、两条队列），**线上报文不用加任何字段**。调查报告里「已是成员的组再 `wg_join` 会留下坏密钥」一条经核对**不成立**：配对是两侧对称轮换，跳过入组后两边密钥仍然一致（只是白烧一枚码）。

**设计**

1. **身份的归属**：身份 = 一组文件（`state.json` / `peers.json` / `pair-code.json` / `burned-tokens.json`）。主身份 = 根状态目录（**零迁移**：既有的次级槽位没有自己的 `state.json`，照旧在主身份下运行）；槽位身份 = 它所在的槽位目录。**带自有身份的槽位永远在那个身份下运行**，不会被普通的建组/入组复用（普通建组/入组只取没有自有身份的空槽，没有就新建槽位目录）。带自有身份的槽位退出/解散后变回空槽但**保留身份文件**，此后既不被普通建组/入组复用、也不被 `identity: "new"` 复用（`"new"` 只取没有身份文件的空槽）——它成了一个闲置身份，目前没有「用某个已有身份再入组」的入口（记为已知限制，需要时再加）。
2. **创建**：`wg_create` / `wg_join` 新增可选入参 `identity: "new"`——取一个没有自有身份的空槽（认领锁照旧），认领后在该槽位目录里生成新身份。**绝不覆盖**已有的身份文件。`identity` 不是路由选择器，只这两个工具有。
3. **登记表**：槽位表项带上 `identity` / `identityDir` 与该身份的 `peerStore` / `pairCodeStore`（主身份的仍是实例级共享）；运行时用 `createWgRuntime({ identity: 槽位身份, shared: { peerStore, pairCodeStore, disbandStore } })`（这两个参数早就支持）。登记表暴露 `identityRoster()`：`[{ identity, peerStore, pairCodeStore, primary }]`，稳定顺序主身份在前；以及「某个 peerId 是不是本机身份」。
4. **传输层**（唯一的安全敏感点）：
   - `authenticate`：请求方的 `x-peer-id` 在**每个身份的配对表**里各找一次、逐个验签，第一个通过者胜出，响应用那份 `inboundSecret` 加解密。全部表都没有记录 → `unknown-peer`；有记录但都没通过 → `bad-signature`。判定顺序不变（presence → clock → replay → unknown-peer → signature），**nonce 只在验签成功后登记**。
   - `/v1/pair`：码在**每个身份**的配对码存储里依次兑换，**任何一个回 `ok` 即命中**（`redeem` 的失败原因有 `mismatch` / `used` / `expired` / `no-code`，别的身份有活码但不匹配时回的是 `mismatch`，不能当成最终失败就停下）；全部失败才回 `invalid-code`。新对端记录写进**命中的那个身份**的配对表，响应回那个身份的 `instanceId` / `name`。限流计数用主身份那份。`peerId` 等于本机任何一个身份 → 拒绝（防自环）。
   - 其余处理函数里的 `identity.*` 一律改成「组包所属槽位的身份」（组包带上 `identity`）。`GET /v1/health` 仍报主身份，形状不变。
   - 旧签名（不传 `groups` / `identityRoster`）逐字不变。
5. **工具面**：`wg_groups` 每行追加 `identity: { instanceId, name, primary }`；`wg_status.identity` 就是所选槽位的身份（经 `ctxFor` 自然得到，不用改）；`wg_join` 的「已是该组成员」判定按身份（`memberSlot(workGroupId, instanceId)`）。
6. **唤醒**：槽位身份的槽位沿用根 `wake.json`（或槽位自己的那份）；队列键是运行时自己的 `identity.instanceId`，天然分开。
7. **面板与聊天**：面板显示所选组的身份；`wg_chat` 的 `from` 仍用主身份（聊天日志是实例级的）。
8. **兼容**：单身份实例的文件布局、行为、线上报文都不变；兼容检查脚本的允许清单不动（现网目录里不会长出身份槽位）。
9. **安全用例**：两个身份与同一个对端各有各的密钥——用身份 1 的密钥签的请求只能按身份 1 处理；失败的验签尝试不污染 nonce 重放缓存；`identity: "new"` 不覆盖已有身份文件。
10. **同一个组出现在两个槽位时的寻址**（实施前读码补上的，M14 的核心场景正是它）：现有代码多处假设「一个 `workGroupId` 只对应一个槽位」。同一个身份不会重复进同一个组（`memberSlot` 会跳过），所以重复只会来自多个身份，逐处这样处理：
    - **当前组按槽位键记**（原来记 `workGroupId`）：两个身份在同一个组时，各调用域的当前组能指到各自的槽位。
    - **选择器命中多个槽位**（完整 id / 前缀 / 组名）：其中一个是本调用域的当前槽位 → 用它；否则 `ambiguous-group`，报文列出可用的槽位键（槽位键永远唯一）。
    - **传输层按组找包时带上已验签的身份**：`groups.byWorkGroupId(id, { instanceId })` 取「那个身份所在的槽位」的包，leader 推给身份 B 的任务不会落进身份 A 的槽位。
    - `wg_groups` 每行的 `current` 按槽位比，不按组 id 比。
    - **唤醒提示**：本实例有不止一个槽位在同一个组时，提示改成让被唤醒的 agent 用**槽位键**当 `group`（原来写 workGroupId，此时有歧义，它可能去拉另一个身份的队列）；没有重复时提示逐字不变。
11. **`identity: "new"` 失败时回滚**：这次调用没有建出组（码错、入组被拒、传输不可用）就把刚生成的身份文件删掉、槽位恢复成无身份的空槽，不留闲置身份。
12. **身份名册每次现读**：`identityRoster()` 先重扫槽位目录，再逐个读各身份的 `state.json`（小文件），不缓存身份对象——别的进程刚建的身份槽位，入站请求不用等 3 秒重扫就能验签，回滚之后也不会残留旧身份。配对表 / 配对码存储按 `instanceId` 缓存（它们有进程内状态，必须每个身份每进程只有一份）。

**分波**：M14-A1（`lib/group-registry.mjs`：槽位身份、`identity: "new"` 与回滚、`identityRoster()`、当前组按槽位键记、选择器歧义处理、按身份找槽）∥ M14-B（`mcp/peer-server.mjs`：鉴权逐身份验签、配对逐身份兑换、按已验签身份找组包、处理函数改用组包身份；按约定的接口手造名册做单测）→ M14-A2（`lib/instance.mjs` / `mcp/protocol.mjs` / `lib/wg-runtime.mjs`：把 A1 与 B 接起来——组包带身份、名册传给传输层、`identity` 入参、`wg_groups` 行带身份、唤醒提示的槽位键变体）→ M14-C（e2e「同一实例两个身份进同一个组」+ 面板 + 文档）。在运期第四批合回 main 之后（已于 2026-12-12 合回）的隔离 worktree 里做。

**验收**：旧用例零改动全绿；新用例覆盖设计第 3–5、9 条；e2e：L 领导 G，A 以主身份入 G、再以 `identity: "new"` 入 G → L 眼里两个成员；L 给两个成员各派任务 → A 的两个槽位各拉各的队列、各自复命；两个成员行都在线；A 重启后两个身份槽位都在；`scripts/m13-compat-check.mjs` 仍 `COMPAT OK`。

**验收结果（2026-12-12）**：已合回 main（合并提交 `9507d21`）、升版 **`0.3.0-alpha`**（`51f9c97`）、已部署到 `C:\tools\lan-peer-mcp`。全量 **394 条 / 393 pass / 0 fail / 1 skipped**（既有 366 条零改动，只有 `wg_groups` fallback 行带身份的 2 条 deepEqual 按钦定名单补键）；真实多进程 e2e `scripts/m14-multi-identity.mjs` 8 步全过（连跑两次）；`scripts/m13-multi-group.mjs` 14 步仍过；现网两个状态目录副本的兼容检查 `COMPAT OK`（允许清单不动）。C 波的两条设计钉子抓出两处接线遗漏（选择器没带调用域恒歧义；`wg_groups` 行 current 按组 id 比），修掉；其间一次语义裁决：选择器多命中「跟随当前槽位」只适用于完整组 id（同一条队列的选择），组名/前缀撞不同组仍一律歧义（既有用例 ④ 钉住的语义，改代码不改用例）。部署冒烟 14 项含「同实例 `identity:"new"` 建第二个组」全链路。

## 7. 风险与未决

1. **A2 的能力落差**（用户已认可）：非 DSH 的 agent 上「拉起」只能排队通知 —— 产品口径差异，须写进工具描述。
2. **任务落盘**（用户已认可）：agent 退出成员即下线 → 任务**双写**：leader 端为权威账本，member 端存本地镜像；member 上线先拉未完成任务。
3. **不写守护之后怎么保活**（用户提问，已答）：靠「2s 心跳 + 6s 超时 + 任务双写 + 上线自动 rejoin + 幂等键」四件套拿到「像常驻」的效果，详见 §3.2；明确不做系统服务/开机自启。
4. **资源取用**（用户已改口径）：不再中继字节，改为「接口 + 参数 + 短时令牌」（A1/A3）—— 不存在「中继端存储配额」，改为定义**令牌 TTL** 与**提供方限流**。
4. **MCP 协议版本**（已定）：**默认值保持 `2025-11-25`**（我们实现的是这一版的面），客户端在 `initialize` 里发了别的版本就回显它（协商），**不主动宣称** `2026-07-28`。升默认值的前提是逐条核过新版差异（stateless 相关改动），不能凭「最新」两个字改。

5. **MCP 协议版本（旧注，保留背景）**：按最新 revision（文档当前为 `2026-07-28`，上一版 `2025-11-25`），实现时以 initialize 的 `protocolVersion` 协商为准；只依赖 tools-list、tools-call 与通知。
5. **Windows 常驻**：MCP 由客户端拉起，stdio 关闭即退出 —— 不写自己的守护/开机自启（违反 D3）。
6. **安全基线**（照搬 lan-peers）：密钥 0600、日志不落正文与密钥、路径永不过协议、配对码一次性。

---

## 8. 完成定义（DoD）

- 一个 leader + 两个 member、跨两台机器，跑通「建组 → 派工 → 执行 → 复命 → 中继文件 → 阶段总结」；
- 关掉任一 member 的 agent，leader 侧 5 秒内看到下线，且任务不丢；
- 全量测试绿；`HANDOVER.md` 随手可交接。
