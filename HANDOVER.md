# lan-peer-mcp · 交接文档

> **全局要求 1：及时更新本文件。** 任何实质性改动（修缺陷、加功能、改约定、发现新坑）完成后必须立即更新本文件的对应章节，让任何 agent 随时都能凭这一份文件接手——不要攒到收尾再写。

> **全局要求 2：主 agent 协调，子代理编码。** 与用户对话的主 agent 只负责构思、设计、拆解、安排与验收；**具体编码由子代理（general-purpose）完成**，主 agent 不亲自读大文件全文、不亲自写大段代码。目的：保住主 agent 的长上下文，支撑长时间开发。子代理看不到对话历史，派工说明必须自包含（改哪里、约束、验收标准）；验收由主 agent 自己跑 `node --test` 并核对汇报。

> 状态：**M0–M12 全部完成 · 运期三期已交付（面板 V2 写操作、资源撤销、cli 续聊、dsh 会话台账跨重启续聊）· 已开源 · 本机多客户端工作组实测通过**（2026-12-12）· 零依赖 · main 上 `node --test` **234 条（233 pass / 1 skipped：Windows 无 POSIX 权限位）** · MCP 工具 **23 个**（M13 合入后 25 个）
> 版本 `0.1.9-alpha`（部署在 `C:\tools\lan-peer-mcp`，ZCode 用；DSH 侧 junction 直连本仓库）· 远端 https://github.com/ShzHanson/lan-peer-mcp（public）· 决策与需求见 `PLAN.md`（同目录）——**改需求先改它**。**进行中：M13 单实例多组多会话**（代码在 worktree `D:\DS-Harness\lan-peer-mcp-m13`、分支 `m13-multi-group`，见下文 M13 小节的「进度」）。

## 从这里开始（新会话先读这一节）

**它是什么**：一个零依赖的 Node MCP 服务器，把「工作组」给到 AI 客户端——leader 派工、member 干活、文件走「接口 + 一次性令牌」而不是中继字节。

**它现在有两条腿**（同一份核心代码）：

| 面 | 入口 | 谁用它 | 默认端口 |
|---|---|---|---|
| MCP stdio | `mcp/server.mjs`（`bin: lan-peer-mcp`） | ZCode、Claude Desktop 等任何 MCP 客户端 | 7788 |
| DSH 插件 | `lib/dsh-plugin.mjs`（包根 `main`） | 桌面版 DSH（cordis 插件，进程内） | 7789 |

**核心只有一处**：`lib/instance.mjs` —— 身份 / 消息库 / 工作组运行时 / peer HTTP / 心跳。两个适配器都只是壳。

**进行中：M13 单实例多组多会话**（用户授权「调查后自主决策」；设计与进度见下文 M13 小节、PLAN §6.7）。代码在隔离 worktree 里做，**主工作树必须停在可用版本**（DSH 的 junction 直连它）。真机验收需要重启 ZCode / DSH——用户不在时主 agent 不能重启（重启 ZCode 会终止本会话），留待用户回来。

**最新一条腿**：`M8` 成员侧唤醒器（2026-12-09）——任务到达即起子进程跑客户端 CLI（ZCode `-p --json`），取 `response` 自动复命，成员侧不再需要人先说话。开关/护栏/已知边界见 `PLAN.md` §6.2，真联调脚本 `scripts/m8-wake-e2e.mjs`。

**外部状态**：远端已全部同步（github 时段性抽风，以 `git status -sb` 的 ahead 数为准）。

## 怎么跑

```
cd D:\DS-Harness\lan-peer-mcp
node --test                # 全量（main 234 条；worktree 的 M13 分支更多，以该分支 HANDOVER 进度为准）
node mcp/server.mjs        # 直接起 MCP stdio 进程，手灌 JSON-RPC 帧调试
node scripts/m6-org-ops.mjs   # 三进程真联调：建组→退出→移交→解散
```

多进程联调必须给不同端口与状态目录（否则两个实例会共用一个 `instanceId`，在工作组里变成同一个人）：

```
LAN_PEER_MCP_PORT=0 LAN_PEER_MCP_STATE_DIR=<临时目录>   # 端口 0 = 系统分配，并如实上报真实端口
```

## 三条铁律（动手前必读）

1. **stdout 只能是 JSON 帧** —— 任何 `console.log` 都会让 MCP 客户端解析崩，日志一律 stderr。有用例钉住。
2. **零依赖** —— 不装包；加密/配对模块是从 `lan-peers` 搬过来的源码（`lib/wire-crypto.mjs`、`lib/pairing-ecdh.mjs`）。
3. **不写常驻/开机自启** —— 成员在线 = 客户端进程在（PLAN D3）；保活靠 2s 心跳 + 任务双写。

**协议铁律**：响应里**永不出现文件系统路径**（资源只给 `filename`，状态目录只给 `exists`）。多条用例用正则钉住这条。

## 已完成（按里程碑）

### M0 · stdio 骨架
- `mcp/protocol.mjs`：LF 分帧（跨 chunk 缓冲 + 尾包 flush）、JSON-RPC 2.0 信封、工具表、分发。
- `mcp/server.mjs`：只做 IO；EPIPE 静默退出；stdin end 即自然退出。
- 错误面：坏行 `-32700` 后继续读；未知方法 `-32601`；未知工具 `-32602`；通知不响应。

### M1 · 身份与本地消息
- `lib/identity.mjs`：`stateDir`（`LAN_PEER_MCP_STATE_DIR` → `~/.lan-peer-mcp`）、0700/0600 原子写、`instanceId` 落盘永不变、`runId` 每进程一个。
- `lib/chat-store.mjs`：`wg-chat.jsonl` 追加，`text` ≤4000 码点，读时跳过坏行并计 `badLines`。

### M2 · 传输、配对、建组
- `mcp/peer-server.mjs`（`node:http`）：`/v1/health`（免认证）、`/v1/pair`、`/v1/wg/*`。签名五元组 HMAC-SHA256 + ±60s 时钟 + 120s nonce 窗；v1 信封 AES-256-GCM（HKDF salt `dsh-lan-peers/v1`）。
- 工具：`wg_create`（建组 + 6 位一次性码）、`wg_invite`、`wg_approve`、`wg_join(code, endpoint)`；成员状态 `pending|active|offline`（M6 再加 `left`）。
- 心跳：member 2s，leader 6s 无心跳判离线。

### M3 · 任务流转
- `lib/task-store.mjs` → `<stateDir>/tasks.json`（0600 原子写；leader 权威、member 镜像）。工具 `wg_spawn` / `wg_interrupt` / `wg_correct` / `wg_tasks` / `wg_report`。
- **离线派工不判失败**：记 `pending`，心跳或 `wg_tasks` 时升 `assigned` 并投递。
- **复命幂等**：`(taskId, attemptSeq)` 去重，重复上报回 `duplicate:true`。
- **传输不可用要说出来**：`wg_status.transport = { listening, port, reason }`；入站不可用时 `wg_create/wg_join/wg_invite` 直接回 `transport-unavailable`。

### M4 · 资源分发（A1/A3：leader 不搬字节）
- 提供方 `wg_register_resource(path)` → 只把元数据（`resourceId/filename/bytes/sha256/expiresAt`）报给 leader；成员 `wg_request_resource(resourceId)` 向 leader 要「接口 + 一次性令牌」，然后**直连提供方**下载并校验 sha256。
- 令牌：`base64url(payload).base64url(HMAC-SHA256(resourceKey, payloadB64))`，`payload={v:1,resourceId,requesterPeerId,exp}`，TTL 5 分钟、一次性。
- 配额：单文件 ≤20 MiB、每人 ≤20 个、TTL 24h；`filename` 只许 basename（`..`、分隔符、控制字符在登记与读盘时都拒）。

### M5 / M5.1 · 摘要与阶段
- `wg_summary`：**确定性**文本（同状态 ⇒ 逐字节相同；不读时钟、不调模型）。
- `wg_stage_close`：快照 `<stateDir>/stages/<n>-<name>.json`（0600）+ 广播 `POST /v1/wg/stage` + 归档已完成任务。
- **离线补收**：leader 记住 `wg.json.lastClosedStage`，成员下次心跳带 `sinceStage`，补回 `stages.jsonl` 与 `<n>-<slug>.txt`。

### M6 · 组织操作（DSH/ZCode 反馈后补）
- `wg_leave()`（member）：先通知 leader（`reason:"left"`，该成员永远不再被判在线），再归档 `wg.left-<ts>.json` 并清本地组状态；`delivered:false` 不阻断本地退出。
- `wg_disband()`（leader）：快照 `disbanded/<workGroupId>.json` + `disbanded.json` 记 `lastDisbanded`，广播 `POST /v1/wg/disband`；离线成员记 `delivered:false` 不阻断；`left` 成员不再通知。
- `wg_transfer_leader(peerId)`（leader）：把权威状态整体移交（**含 `resourceKey`**、完整任务账本、完整资源编目）；旧 leader 降为 member 且 `leader.peerId` 指向新 leader；失败则双方状态一字不改。
- 新端点：`POST /v1/wg/disband`、`POST /v1/wg/handover`；`MAX_BODY_BYTES` 64 KiB → **256 KiB**（一次移交要装下整本账本，对所有路由生效）。

### M6.1 · IPv6 端点修复
- `buildEndpoint` 对 IPv6 字面量加方括号、`::1` 归一成 `127.0.0.1`。修的是「同机用 localhost 连过之后 leader 记下 `::1`，此后推送静默 `delivered:false`」。回归用例在 `test/transport.test.mjs`。

### 双面化：一份代码，两个入口
- `lib/instance.mjs` = 唯一核心（零 `process.env`，全部由调用方传入）；`mcp/server.mjs` 退化成 MCP stdio 适配器；`lib/dsh-plugin.mjs` 是 cordis 插件。
- **DSH 侧实测契约**：handler 键是 **`execute`**；`parameters` 是 JSON Schema（`type:object` + `properties` + 可选 `required`）；**`output: {schema, render}` 必填**。MCP 的 `pattern/maxLength` 在转换时剥掉（真正的校验仍在 MCP 分发里）。
- **装进 DSH 的关键**：包的 `package.json` 必须声明 `dsh.bundle.patch` 指向包内 `cordis.patch.yml`（`- insert:` 形状），否则 `dsh.profile.bundles` 里加名字**不会**加载。踩过的坑，别重犯。
- 已知泄漏已修：`close()` 若落在 `listen()` 未 settle 时，旧实现会漏 socket 与 2s 心跳（测试进程跑完不退出）。现在先 `await ready` 再拆。

### M8 · 成员侧唤醒器（2026-12-09）

- **补的缝**：MCP 只能服务拉起它的客户端，member 的 agent 不被唤起就不会 `wg_tasks`（PLAN A2 第 3 种情形）。
- **做法**：`lib/wake-runner.mjs` —— 任务已投递但未复命时，起子进程跑客户端 CLI（ZCode：`zcode -p "<instruction>" --surface desktop --json --cwd <ws>`），解析它 stdout 里 JSON 的 `response`，作为复命正文交给 `reportTask`。
- **护栏**：默认关闭（`LAN_PEER_MCP_WAKE_CLI` + `LAN_PEER_MCP_WAKE_CWD` 同时给齐才启用）；串行（in-flight 表即串行锁）；每个 `taskId` 一生只跑一次；`wg_interrupt` 到达即杀子进程；单次超时默认 10 分钟；唤醒出来的子进程带 `LAN_PEER_MCP_WAKE_DEPTH=1` 不得再唤醒；子进程另给一套身份目录（`<stateDir>/wake-child`）+ 临时端口，免得里面的 lan-peer-mcp 以同一 instanceId 双开抢活。
- **stdout 铁律**：子进程 stdout 只管道读取，本进程 stdout 一个字节都不写（用例 ⑦ 在真子进程下钉住）。
- **实测**：`node scripts/m8-wake-e2e.mjs` —— leader 派工「你好」，14 秒后 leader 侧 `reported`，复命正文由 ZCode 会话自己写，全程无人干预。
- **已知边界**：会话由 CLI 创建，ZCode 桌面端**重启后**才出现在会话列表（桌面端只在启动时读 `~/.zcode/cli/db`；外部深链 `zcode://workspace/open` 在 Windows 上被忽略）。

### M9 · 唤醒通道之二：ZCode app-server（2026-12-09）

- **为什么**：`zcode -p` 是一次性的 —— 每条任务新开会话、上下文不连续，而 `--resume` 实测拿不到模型（会话里记的模型属于 app 账号 provider，CLI 解析不到，CLI 又没有 `--model` 开关）。ZCode 自己的架构是「桌面端=薄客户端，会话归 agent-server」，那就直接当它的客户端。
- **模块**：`lib/zcode-app-server.mjs`（零依赖 NDJSON 客户端：按 id 配对请求/响应、通知回调、**服务端反向请求自动应答**、`request()`/`whenReady()`/`close()`，失败一律 `{ok:false,code}`）；`lib/wake-runner.mjs` 增加 `channel: cli|appserver`（默认 cli，M8 逐字不变），appserver 通道懒起一个进程、建一次会话、**后续任务复用同一 sessionId**；`stats()` 多出 `channel` 与 `hasSession`（布尔，无路径）。
- **实测协议事实**（对着真进程探的）：信封不是 JSON-RPC（`jsonrpc` 键被 zod 判掉），请求 `{id,method,params}` / 通知 `{method,params}` / 响应 `{id,result}` / 错误 `{id,error}`；**没有 `initialize`**（`-32601`）；`session/list` 直接可用；`session/create` 要 `workspace` 对象且 sessionId 在 `result.session.sessionId`；服务端会反向发 `session/requestRuntimePreferences`，不回就 15s 超时 `-32022`；回合结束是通知 `session/event` 的 `turn.completed.payload.response`；`session/send` 要自带 `modelSelection`（缺则 `turn.failed`）。
- **实测**：`node scripts/m9-appserver-e2e.mjs` —— 两轮任务 `session/create` **只发生 1 次**；第二轮在同一会话里答出第一轮埋的数字（9s + 2s）；leader 侧两次 `reported`；全程无人干预。
- **护栏**：与 M8 同口径（串行、每 `taskId` 一次、打断/超时发 `session/stop`、`WAKE_DEPTH=1` 防递归、子进程身份隔离）；`close()` 连 app-server 子进程一起关（用例 ⑫ 钉住）。
- **权限口径（实测定案）**：`LAN_PEER_MCP_WAKE_MODE=yolo` 时用 `session/setMode {sessionId, mode}` 把会话设成全放开，**不产生权限询问**（与 cli 通道的 `--prompt` 默认 yolo 一致；`session/read` 回读确认）。不设模式则走客户端默认 `build`，此时 `interaction/requestPermission` 一律回 `deny`（唤醒客户端不替模型批权限），需要工具的任务会被模型看到「被拒」。
- **界面可见性没变**：会话仍写同一个库、桌面端仍只在启动时读，**重启后才出现**。M9 换来的是「同一会话多轮」，不是「界面实时出现」。

### M10 · 可选模型白名单 + 文件式唤醒配置（2026-12-10）

- **白名单**：`<stateDir>/wake.json` 的 `models: [{provider, model, reasoning?}]`（第一条为默认），或 env `LAN_PEER_MCP_WAKE_MODELS`。任务记录多出 `model`（`provider/model`，字段表末尾），`wg_spawn` 多出可选参数 `model`。
- **白名单外不唤醒**：成员 `selectionFor(task)` 拒绝，并把拒绝写进复命正文（不让 leader 以为它在干活）。
- **配置改文件、热加载**：ZCode **不把** `mcp.servers[].env` 传给子进程（实测），所以配置改为 `wake.json` + mtime 热加载（1s 节流），改配置不必重启客户端；文件坏了保持现状。
- **真机验收**（2026-12-10）：`wg_spawn(model:"bigmodel-api/GLM-5.4")` → `reported`「收到」；`wg_spawn(model:"bigmodel-api/GLM-9")` → 复命 `model-not-allowed：… 可选模型：bigmodel-api/GLM-5.4, bigmodel-api/GLM-5.3, deepseek/deepseek-flash。任务未执行。`（未消耗模型调用）；随后同一条会话被下一条任务复用（会话数不变、两次模型调用记在同一 sessionId 上）——「同一会话多轮」得到实证。
- **修掉的坑**：app-server 死掉后仍复用死 client → 后续任务瞬间失败（现在传输失败即丢会话重建）。
- **默认模型（用户 2026-12-10 定）**：`bigmodel-api/GLM-5.3-Flash`（额度多），GLM-5.4 退为备选。已写进 `<stateDir>/wake.json` 的 `models[0]` 与旧字段 `model`。
- **直连探针结论**：`session/send` 带 `{bigmodel-api, GLM-5.3-Flash, reasoningLevel:"high"}` 被服务端接受（`accepted:true`），所以 flash 本身可用；它当时没跑起来是成员侧唤醒器卡住，不是模型问题。
- **已知未做（按影响排序）**：
  1. ~~in-flight 泄漏~~ → **M10.1 已修，且诊断修正**：真机复盘（`tasks.json` 时序）证明 in-flight 闸门并不泄漏（11:38 的任务在两次卡死之间正常唤醒）；真正机制是「失败沉默 + 一次失败永久作废 + 异常收尾留半个会话」，见 M10.1。
  2. ~~一条任务建两个会话的窗口~~ → **M10.1 已修**（根因是异常收尾后旧会话还活着；现在打断/超时同步让位 + stop + 关进程，下一条任务必落全新会话）。
  3. ~~失败不重试~~ → **M10.1 已修**（起跑前失败重试至 `WAKE_ATTEMPT_LIMIT=3` 后放弃并复命；回合开跑后的失败仍一次终局）。
  4. ~~成员心跳广播白名单 + leader 侧预检~~ → **已修（2026-12-10，M10 收尾）**：心跳带 `wakeModels`（仅唤醒开启时）、leader `wg_spawn` 预检拒绝不建任务；三道闸齐了，细节见 `PLAN.md` §6.4。用例 `test/wake-models.test.mjs` 7 条。

### M10.1 · 唤醒失败口径修正（2026-12-10）

- **起因**：默认模型（GLM-5.3-Flash）的唤醒任务两次卡死在 `assigned`、`model_usage` 无记录（11:35 与 11:40），各挂 2–3 分钟直到 leader 打断；显式指定 GLM-5.4 的任务都秒级成功。最初按「in-flight 泄漏」记录，**复盘推翻**：`<stateDir>/tasks.json` 的时序证明闸门能放开，真正机制见 `PLAN.md` §6.5（失败沉默 / 起跑前一次失败永久作废 / 异常收尾留半个会话）。
- **改动**（全部在 `lib/wake-runner.mjs` 与 `lib/wg-runtime.mjs` 的 settle/inflight ↔ wakeTick 一带）：
  - `attempted` 改为**回合真正开跑**才记（cli：子进程 close/超时；appserver：发 `session/send` 前一刻）；
  - 新增 `failures` 计数 + `WAKE_ATTEMPT_LIMIT=3`：spawn/建会话/订阅失败可重试，到顶放弃并由 `wakeTick` 复命 `wake-failed：<code>：<原因>。任务未完成。`（原因 ≤200 字、绝对路径脱敏成 `«path»`；被打断/已复命的不说）；
  - 打断/超时收尾：同步让位（client/sessionId 置空）→ stop 帧发给临终 client、**等回话 ≤5s 再 close**（立刻 kill 会在 Windows 管道竞态下丢帧，真桩实测）→ 下一条任务必落全新会话；
  - `ensureSession` 入口发现 client 已死即丢弃重建；热加载重建 spec 时保留 `stateDir`（否则子进程身份隔离静默失效）。
- **用例**：appserver ⑭（终局失败复命+脱敏）/ ⑮（重试到上限后放弃并复命、`attempted` 不记没开跑的）/ ⑯（打断后全新会话）；wake ⑤⑧ 改钉新语义（失败要复命），wake ⑬（热加载保留 stateDir）。全量 110 条 / 109 pass / 1 skipped。
- **历史补充**：M11 早期本节滚动记录过组拓扑（3debd229 解散 → e0f868f0）、三个实测教训与 P1 阶段事实；权威口径已收编进「M11」节，此处不再重复。

### M10 收尾 · 白名单三道闸补全（2026-12-10，子代理实现）

- **闸①广播**：心跳 body 在唤醒开启时带 `wakeModels`（provider/model 字符串数组）；唤醒关闭则字段缺席（=旧客户端口径，leader 跳过预检）。leader 侧 `normalizeWakeModels` 清洗（超量截 16、超长截 128、丢空/非串），随成员条目落盘，`wg_status.workGroup.members[].wakeModels` 可见，`wg_transfer_leader` 透传。
- **闸②预检**：`wg_spawn` 显式指定 `model` 且成员已广播（含空数组）而模型不在其中 → `model-not-allowed`（TaskStoreError → -32602，带 `allowed`），**不建任务**；未指定模型或未广播过则行为与现状逐字相同。
- **裁定**：成员关闭唤醒后 leader 保留最后广播列表（不清空，第三道闸兜底）。
- 实现由子代理完成（lib/workgroup.mjs / mcp/peer-server.mjs / lib/wg-runtime.mjs / test/wake-models.test.mjs），leader 验收。改动在 `0.0.8-alpha`。

### M11 · 接入 Claude（2026-12-10/11，全部完成）

- **`wg_invite_code`**（第 21 个工具）：leader 对既有组重发一次性配对码——此前配对码只在建组时发一次，既有组无法接纳全新成员。用例 org-ops ⑧–⑪。
- **Claude Desktop 入组**：挂载点 `~/.claude.json` 顶层 `mcpServers`（聊天面的 claude_desktop_config.json 无效；改前必须完全退出应用），env 会透传（独立 `STATE_DIR` + `PORT=0`）。组 `e0f868f0`：leader=ZCode `0c5cb7a4`，member=Claude Desktop `6c634a2e`。冒烟：wg_spawn → Claude wg_tasks 领取 → wg_report「收到」。
- **claude 唤醒通道**（PLAN §6.6）：`channel: claude`，直接 spawn 原生 `claude.exe`。三个 env 缺陷迭代后定稿：子进程剥 `ANTHROPIC_*`/`CLAUDE_CODE_*`/`CLAUDE_CONFIG_DIR` 且**不回填**（Desktop 注入的网关凭据会覆盖 settings.json；设了 CLAUDE_CONFIG_DIR 哪怕指回 `<homedir>/.claude` 本身都会把配置根迁走 → 未信任/未登录；不设才是登录态+信任记录所在）。
- **P2 后台会话模式**（0.0.13/14）：首条任务 `claude --bg "<指令>" --name <标题>` → 3s 轮询 `claude agents --json` → `state:done` 后从 transcript（`~/.claude/projects/*/<sessionId>.jsonl`）取回答 → `claude stop`；后续任务 `-p --resume` 续聊同一条会话。新增错误码 `workspace-untrusted`（`--bg` 硬失败于未信任 cwd，需一次性人工接受）/ `claude-blocked`（如未登录）/ `claude-stopped`。
- **真机验收（0.0.14）**：离线派工 → 心跳拉取 → 自动唤起（信任通过）→ 复命「收到」→ reported；注册表干净、零残留。**Desktop 列表可见性**：`-p` 会话不进列表；`--bg` 会话在 stop 后由 Desktop 自动弹「Import session」，导入即进列表，导入后 `-p --resume` 的轮次 Desktop 实时跟随（用户肉眼确认）。
- **文档**：INSTALL.md §3（两处挂载面）+ §7（按客户端互联经验：ZCode env 不透传 / Claude env 透传与坑 / DSH 插件 / 多机协作流程）。

### M7 · 本地 Web 只读看板 V1（2026-12-11）


- **`lib/panel.mjs`**：`createPanelServer({ stateDir, host, port, log, buildState })`——127.0.0.1 独立 HTTP；token 门（query 或 `x-panel-token` 头，randomBytes 32hex，启动生成 → stderr 打完整 URL → 写 `<stateDir>/panel-token` 0600，每次启动轮换）+ Origin/Referer 同源门（解析失败一律不信）；`/state` 复用 wg_status 同一构建函数（buildStatusPayload）+ stages/resources 只读视图（`stageTrail()`/`resourceLedger()`），按角色裁剪；UI 单文件内嵌 HTML/JS，3s 轮询。
- **接线**：`LAN_PEER_MCP_PANEL_PORT`（默认 7780；0=随机；off=禁用）；listen 失败只 log、`wg_panel` 回 ok:false，不影响 MCP 主面；close() 同款收口。
- **新工具 `wg_panel`**（第 22 个）：无参只读，返回 `{ ok, listening, port, urlPath: "/?token=…" }`。
- **测试**：test/panel.test.mjs 7 条（token 门/无路径正则/外来源 403/禁用态/裁剪跟随/端口释放）。

### M12 · DSH 会话注入唤醒通道（2026-12-12，全部完成）

**原理（用户提供的老插件机制文档 `D:\DS-Harness\lan-peers-唤醒机制.md`）**：老插件 `dsh-lan-peers` 在 DSH 应用进程内通过 `sessionController.create/prompt` **注入会话**——注入的会话是 DSH 原生会话，**天然出现在 Desktop 的会话列表里**。新唤醒器照此原理增加 `channel: "dsh"`：任务到达时，通过 DSH 应用的回环 API（`dshBaseUrl` + token 文件换 cookie）把「任务指令 + 复命契约（wg_tasks 领取 / wg_report 复命）」注入一个**新会话或续用会话**——注入的会话由 DSH 自己的 agent 驱动完成并经工作组协议复命（双写幂等）。**全程不 spawn 任何子进程。**

- **v2 原生继承（0.1.3-alpha，最终实现）**：不再依赖老插件——本仓库新增伴生 cordis 子包 `dsh-bridge/`（`name: lan-peer-mcp-dsh-bridge`，`inject: ['sessionController', 'webServer']`，从老仓库 lib/index.js / lib/runner-ctx.mjs 逐字核对的取法）：token + 回环 Host 双门控的 `POST /api/lan-peer-mcp/inject {prompt, sessionId?}` → `sessionController.prompt/create` 注入会话；apply 时写 `<stateDir>/bridge.json {url, token}`（0600，动态端口随首次请求校正）。唤醒器 channel dsh 读 bridge.json 现场注入（v1 的回环 API 客户端 `lib/dsh-app-runner.mjs` 已删除）。
- **通道语义**：首条任务注入新会话，后续任务 `promptSession` 续用同一 `dshSessionId`；**异常收尾不杀会话**（会话归 DSH 应用管）——超时/取消只放弃等待，注入的会话稍后仍可完成并 wg_report 落账；错误码：`dsh-app-unavailable`（DSH 应用没开/端口不通，retryable）、`dsh-error`（会话消失等终局）。
- **用户侧一次性配置**（已完成）：Desktop profile 的 lan-peers 条目 `allowRemotePrompts: true` + `listenPort: 17788` + `dshTokenFile`（已有）；`D:/DS-Harness` 在 CLI 信任表（`hasTrustDialogAccepted` 正斜杠键）。
- **真机验收已通过（2026-12-12）**：①入组（`wg_invite_code` `474924` → wg_join → approve → 冒烟复命「收到」）；②注入终验（leader 派任务 → 成员唤醒器读 bridge.json → POST /inject 到 DSH 回环 API → **原生会话注入成功** → 复命回执「已注入 DSH 桌面会话…（会话在 DSH 列表原生可见）」→ reported）。终验过程中还实测了失败路径的诚实复命（`dsh-app-unavailable`：token 文件路径配置错误时，重试 3 次后如实复命失败原因——失败也说话，M10.1 语义在 dsh 通道同样生效）。**注意（已记录的 v2 语义）**：复命正文是注入受理回执；被注入会话自己的结论写在 DSH 会话里（列表可见），其 wg_report 会被幂等去重。会话记录实证：`~/.dsh/sessions/--D-DS-Harness--/` 下含终验指令的会话存在。
- **单会话连续聊真机实测（2026-12-12 06:42Z，用户提问触发）**：三棒任务 20 秒内连发 → 三条 user turn 落在**同一条会话**（`session-816da7c4`，rpcId `…738588/…758648/…763318` 逐一对应三棒派发时刻），会话目录零新增；第二棒模型回复原话「上一棒（第一棒）我按要求只回复了…这一棒我记得」——**跨唤醒记忆成立**。两个附带实证：①**宿主默认工作区实测 = `C:/Users/user/.dsh/profiles/desktop`**（不是 `D:/DS-Harness`——那是老插件时代证据目录；P3 的 wake.json 不带 workspace 时新建会话落这里）；②**DSH 重启清零续聊态**——三棒前 2 分钟 DSH 重启过（bridge.json 重写、端口 13066→1915），第一棒因此开新会话而非接 04:45 冒烟的旧会话（旧会话仍留在列表，属当时的内存语义：会话归 DSH 应用管，runner 不跨重启记忆）。**此限制自 0.1.9 起已由会话台账消除**——见「运期批次第三期」真机验收。排查技巧：会话正文有裸 UTF-8 也有转义存储，按指令原文 grep 不中时先查 mtime 窗口（`find -newermt`）定位会话目录再解包。
- **指定工作区真机实测（2026-12-12 07:25Z，用户指定 D:/DS-Harness）**：先发一条探针（临时把 bridgeStateFile 指向不存在路径）→ 诚实复命 `bridge-unavailable` 并按当时的内存语义丢弃续聊态（当时这是「换工作区想让新会话生效」的复位途径——续聊优先于 workspace，续聊态在手时改 workspace 不会搬家；**0.1.9 起台账按工作区组合键，不再需要任何复位**，见第三期验收②）→ 恢复真实桥文件后两棒连发：第一棒在 `--D-DS-Harness--/session-ae166025` **新建会话**（目录数 439→440），记录含指令、`danger-full-access`、rpcId `…0347514`；第二棒**同会话续聊**（仍 440，rpcId `…0361051`），模型亲口复述「当前工作目录：`D:\DS-Harness`」。测后 wake.json 已恢复默认（无 workspace 键）。

### 运期批次第三期（2026-12-12 立项，全部完成、真机验收通过）

用户立项：「重启了 DSH 也能够继续聊」，并出示老插件开发 agent 的说明——老插件 `lan-peers/lib/session-ledger.mjs`（P2a）正是干这件事的：组合键会话台账落盘、0600 原子写 + 写后回读校验、坏文件回空绝不抛。**用户准许参考、老插件仓库只读不改**（铁律重申）。据此 PLAN §6.1 定稿升级为 v2：单键持久化 → **组合键台账**（(workspace, permission) 二元键——换工作区自动新建、换回来续回旧会话，探针复位退役）；`bridge-unavailable` 不清台账（会话在 DSH 盘上活着，这正是跨重启依据）；会话真被删（续聊 bridge-error）→ 清该组合 + 就地重建一次。实现为注入缝（find/record/clear），不配 = 现状逐字不变。

**实现结果（0.1.9-alpha，子代理交付、主 agent 验收）**：`lib/wake-runner.mjs` 缝 `dshSessionLedger`（三法齐备才认，吞异常 + log，不配 = 旧语义逐字不变）；`lib/wg-runtime.mjs` 新增 `createDshSessionLedger`（`<stateDir>/dsh-session-ledger.json`，0600 原子写 + 写后回读校验 + 坏文件视同空 + 上限 50 淘汰最旧 + 组合键 `path.resolve`+`toLowerCase`，workspace 原始路径永不进日志/响应）。+13 用例（含杀手级：换工作区新建→换回续旧；模拟重启：全新 runner 从真实台账文件续上；bridge-unavailable 台账不清；重建失败终局；钩子抛错吞掉）。全量 **234 条 / 233 pass / 1 skipped** 全绿（主 agent 复跑）。
- **真机验收已通过（2026-12-12 08:07–08:13Z，用户两次重启 DSH 配合）**：
  - **①跨重启续聊**：第一次重启后派第一棒 → 新建会话 `session-23b8c711`，台账落账 `("", danger-full-access) → 23b8c711`；**第二次重启**（桥发现文件重写、端口 9856→2028）后派第二棒 → 会话目录数**不变**（5→5）、台账 id **不变**（仅 lastUsedAt 刷新），第二棒的 rpcId `…003965` 与第一棒的 `…861588` 并列在同一条会话记录里；模型回复原话复述了第一棒的指令与它当时的回答，并**自行指出「系统上下文里的 Web GUI 地址已从 9856 变成 2028，印证了重启确实发生」**（与我观察到的桥端口变化一致——两棒之间确实隔着一次真实重启的独立佐证）。
  - **②换工作区新建、换回续旧**（无需任何复位手段）：wake.json 切到 `D:/DS-Harness` → 探针 A 新建会话 `4f58c454`（该工作区 440→441，默认工作区 5 条不动），台账两条并存；切回默认 → 探针 B **续回 `23b8c711`**（默认工作区仍 5 条，记录里第三个 rpcId `…149616`），模型复述出了重启后那一棒的问答。
  - 测后 wake.json 已恢复默认（无 workspace 键）。台账文件：`~/.lan-peer-mcp-dsh/dsh-session-ledger.json`。

### M13 · 单实例多组多会话（2026-12-12 立项，进行中）

**用户目标**：一个实例（一个 lan-peer-mcp 进程）同时属于多个组、服务多个会话，各会话所在的组与身份（角色）可以不同。例：ZCode 领导的组里 DSH 当成员，同时 DSH 领导的另一个组里 ZCode 当成员。**用户离开，授权「调查后自主决策，尽可能实现目标」**（主 agent 仍只构思/安排/验收，代码由子代理写）。

- **现状约束**：工具调用无会话维度（两个入口都走 `callTool(name, args)` + 进程级全局上下文）；状态按实例一份（身份 `state.json`、配对表 `peers.json` 按实例；组/任务/资源/阶段/唤醒逻辑上属于组但也只有一份）。DSH 插件一个进程一个实例、`wg_*` 按名注册，同进程装两个实例会重名。
- **调查结论（2026-12-12，详见 PLAN §6.7）**：①**ZCode 每个聊天会话各起一个服务进程**，全部共用同一个状态目录，只有最先绑上端口的进程拥有传输端口/面板/成员心跳循环（探针实测：新建会话 → `server.mjs` 进程 1→2，创建时刻=会话创建时刻；子代理不另起进程）——所以 ZCode 的「单实例多会话」现实是「多进程共享一份状态」，组选择靠显式 `group` 或进程内粘性默认。②**唤醒循环没有单写者保护**：任何读到同一状态目录、唤醒已启用、角色为 member 的进程都会挑任务唤醒；至今没出事是因为 ZCode 侧一直是 leader——M13 必须带「每组一个唤醒者」的租约。③**DSH 调工具时会传调用方会话**：`@deepseek-ai/dsh-tools` 调已注册工具的写法是 `tool.execute(exec.arguments, exec)`（`app.asar!/dsh/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js:477`，0.2.2-rc.5；0.1.5-rc.3 备份同句），第二参 `exec.agent.id` 即调用方会话 id（`Agent.id: SessionId`；registry 强制 `agent.id === session.id`）。插件侧写法 `async execute(args, exec) { const sid = exec?.agent?.id; }`。这是静态读码结论，**未做运行时验证**——真机验收时要实测一次。⚠️ 老插件 `lan-peers/lib/tools.mjs:900` 写的是 `exec?.agent?.sessionId`，当前版 Agent 上没有这个字段（只有 `id`），它的 `self-session` 检查在当前版 DSH 上实际失效——老插件只读不改，仅告知用户。另查到：cordis 的 patch 按 `id` 路由、不按 `name` 去重，同一插件以不同 id 加载两次机制上可行（无先例，未实验）。④`/v1/pair` 对已配对的对端是轮换密钥而不是拒绝，同一对节点可再配对（互为 leader 可行），但响应的 `workGroupId` 要改成「配对码所属的组」。
- **设计定稿：PLAN §6.7**（组合层多组、不重写单组运行时；平铺目录 = `primary` 槽位零迁移，其余槽位 `<stateDir>/groups/g-<n>/`；`group` 选择器；调用域级当前组；建组/入组走空槽；传输层按组路由；配对码带组；唤醒租约；唤醒契约带组）。**分波**：A1 核心组合层 → A2 工具面 → A3 唤醒 → B DSH 会话域（视调查①）→ C 面板/文档/e2e/兼容检查。
- **进度（2026-12-12 18:15；代码在 worktree 分支 `m13-multi-group`，尚未合回 main；main 仍是 234 条的 0.1.9-alpha）**
  - **第一波已交付并验收**（全量 266 条 / 265 pass / 1 skipped，主 agent 复跑确认）：
    - A1 核心组合层：`lib/group-registry.mjs`（新：槽位登记表、选择器 `resolve`、按调用域的当前组、`sync()` 重扫、`acquireEmpty()`、`list()`/`view()`/`use()`/`memberSlot()`）；`lib/instance.mjs`（`routeTool` / `routedCall` / `ctxFor(runtime, scopeKey)`、`context().groups` 契约、`panelState(panelQuery)`、`callTool(name, args, scope)`）；`mcp/peer-server.mjs`（可选 `groups` 解析器、带 `workGroupId` 的路由按组找、不命中回 `workgroup-mismatch`、`/v1/pair` 回配对码所属的组；旧「一袋子 store」签名保留）；`lib/pair-store.mjs`（`issue({ ttl, workGroupId })`）；`lib/wg-runtime.mjs`（可选 `shared`，不传时逐字同旧）。
    - A2 工具面：19 个工具共用可选 `group` 入参；新工具 `wg_groups`（无参）/ `wg_use { group }`；工具数 23→25；错误码 `unknown-group` / `ambiguous-group`；`wg_status` 仅多组时追加顶层 `groups` / `current`。
    - B DSH 面：`callerSessionId(exec)` 取 `exec.agent.id`（回落 `exec.agent.session.id`）作为 `{ session }` 调用域；取不到则 `default`。
  - **A1 验收时核出的六个洞**（第一个已修，其余追加为 PLAN §6.7 设计第 12 条）：①`activateSlot` 无条件起心跳 → 已修：仅端口拥有者进程起循环（+2 条用例 → 268 条，已验收）；②拥有者只在工具调用时才重扫槽位，而它可能长期不调工具 → 追加「拥有者定时重扫」；③工具门 `transportGate` 按「本进程是否持有端口」判 → ZCode 里除第一个会话外都建不了组/请不了人 → 追加「同实例标记 `transport-owner.json` + **实例级**可达性视图（`heldBy:"another-process"`）」；④拥有者进程退出后没人再绑端口（ZCode 重启撞上未退净的旧进程会永久 `transport-unavailable`，老毛病）→ 追加「端口/面板接管」；⑤**配对码只在签发进程的内存里**，而 `/v1/pair` 全落在拥有者进程 → 兄弟会话发的码必被拒（main 上即如此）→ 追加「盘上哈希记录 `pair-code.json`，明文照旧不落盘」；⑥**心跳循环只在实例启动时起，却在退出/解散/移交时被停**（`lib/wg-runtime.mjs` 三处 `agent.stop()`，全仓库只有 `lib/instance.mjs` 调 `agent.start()`）→ 移交领导权后旧 leader 降为成员却再不心跳、退出后同进程再入组不心跳（main 上即有的潜伏缺陷，既有用例没覆盖「移交之后」）→ 追加「拥有者循环自愈 `ensureOwnerLoops()`：拥有端口的进程每次重扫后对在组运行时没在跑就起（`start()` 幂等、tick 按角色收手）」，并入 A1b。
  - **其余各波均已交付并验收**（主 agent 逐个读实现 + 单跑用例；当前工作区全量 **307 条 / 306 pass / 0 fail / 1 skipped**）：
    - A3 唤醒租约：`<槽位目录>/wake-lease.json { pid, at }`，挑出活之后才碰、写后回读确认、空闲拍零 IO，可注入 `leasePid` / `leaseAlive` / `leaseRenewMs` / `leaseStaleMs`；多组时唤醒指令末尾追加【多组提示】（`multiGroup` 由登记表接线，单组文本逐字不变）。`test/wake-lease.test.mjs` 9 条，含**真实多进程**用例（leader + 两个共用成员目录的成员进程 → 只唤醒一次）。
    - A1b 多进程补洞（上列②③④⑥）：`endpointView()` 实例级视图（喂 `ctx.self` 与各运行时）、`transport-owner.json` / `panel-owner.json`（只写不删）、`startSlotScanTimer`（`slotScanMs`=3000）、`takeoverTick`（`transportRetryMs`=5000）、`ensureOwnerLoops`、`panelActions(selector)`、`close()` 先等在飞的接管拍落定。`test/multi-process.test.mjs` 12 条。
    - D 配对码跨进程（上列⑤）：`pair-code.json { version, tokenHash, issuedAt, expiresAt, workGroupId }`；`redeem` = 烧录否决 → 盘上记录 → 无记录才走原内存路径；`issue` 写盘尽力而为。`test/pair-code-shared.test.mjs` 8 条。
    - C1 面板：`/state?group=` 转发（无参数仍零参数调用）、写端点 `actions(selector)`、页头服务端渲染的组切换块（全部转义、令牌不内嵌）、页面轮询与写请求跟随所选组、解散确认 = 所选组的名字。`test/panel.test.mjs` +5（共 17）。
    - R 租约加固：续期先认主再重写并回读确认（防两个进程各唤醒一次）；JSON 损坏的租约按无租约接管；`wg_transfer_leader` 不再 `agent.stop()`。wake-lease +4、org-ops +1。
  - **分支上的提交**（临时索引构造、每笔在临时工作树里检出后全量验绿）：`67e4e7f` 第一波 A1+A2+B（268 条）→ `6aac84d` A3（277）→ `73db35b` D（285）→ `e204866` A1b+C1 → `2ec0cf2` R。A1 与 A2 的用例互为前提、A1b 与 C1 亦然，所以各自并为一笔，保证每笔提交自身全绿。
  - **进行中**：C2a（README / INSTALL、7 个「无参」工具描述润色、`package.json` 升 `0.2.0-alpha`、`lib/instance.mjs` 一处注释）；C2b（`scripts/m13-multi-group.mjs` 真实多进程 e2e、`scripts/m13-compat-check.mjs` 真实状态目录副本兼容检查）。
  - **之后**：末笔提交 → 合回 main（main 上只有 4 笔纯文档提交，代码无冲突）→ 推送 → `npm pack` 部署 `C:\tools\lan-peer-mcp`（内容级验证、旧版备份）→ 真机验收（需用户重启 ZCode 与 DSH）。
  - **接手须知**：①各波定稿版快照在 `/tmp/m13-snap/{a1,a3,d,a1b,c1,r}/`（= `C:\Users\user\AppData\Local\Temp\m13-snap\…`），构造提交的脚本 `/tmp/m13-snap/build-1-3.sh`、`build-4-5.sh`——手法是临时索引（`GIT_INDEX_FILE` + `git hash-object -w --path` + `git update-index --cacheinfo` + `git write-tree` + `git commit-tree` + `git update-ref`），**全程不动工作区**（子代理在跑时更不能动）；每笔提交用 `git worktree add --detach` 到临时目录跑全量验绿后再移除。②兼容检查脚本必须**先屏蔽全部出站网络与子进程**再起实例：真实 DSH 成员状态目录的副本会去拉现网 leader 的队列，可能触发真实注入。
- **「身份不同」的解读**：按「角色不同」处理——同一 instanceId 在不同组里可以是不同角色；一个实例持多个 instanceId（同一应用以多个成员身份进同一个组）留作后续，未做。
- **隔离策略**：开发在 git worktree `D:\DS-Harness\lan-peer-mcp-m13`（分支 `m13-multi-group`）里做——DSH 的 junction 直连主工作树，主树必须停在可用版本，避免半成品被 DSH 重启时加载。每波全绿才合回 main。
- **真机验收的限制**：加载新代码需要重启 ZCode / DSH，二者用户不在时都不能由主 agent 重启（ZCode 重启会终止本会话）。所以验收靠多进程 e2e 脚本（临时 stateDir）+ 用真实状态目录副本做兼容性检查；真机验收留待用户回来。

### M12 P3 · 注入会话的工作区与权限选择（2026-12-11，子代理实现，主 agent 验收）

用户要求恢复老插件「选 DSH 工作区与权限」的能力，口径已定：**工作区默认宿主默认工作区、可指定，指定的不存在则报错；权限默认完全权限**。全部配置级（成员侧 `wake.json` 的 `dshBridge` 段），按任务点名（wg_spawn 级）未做。

- **wake.json**（热加载同既有机制）：`dshBridge.workspace` / `dshBridge.permission` 可选，非空字符串才生效（空白 = 没给）。`workspace` 缺省 → 注入 body 不带键（宿主默认工作区；桥 `config.workspace` 兜底不变）；`permission` 缺省 → body 带默认 `danger-full-access`（`lib/wake-runner.mjs` 的 `DSH_DEFAULT_PERMISSION` 与 `dsh-bridge/lib/index.mjs` 的 `DEFAULT_PERMISSION_PRESET` 各持一份、互不 import，同值靠注释互指）。
- **桥侧**（inject 扩为四服务 sessionController/webServer/permissionPresets/sessions，缺席照旧诚实降级）：`workspace` 先 `fs.existsSync`（~ 展开 + resolve，与 config 级 workspace 同待遇）不过 → 400 `workspace-not-found`（不注入、任何服务不碰）→ 通道按 `bridge-error` 终局复命；权限照老仓库 runner-ctx.mjs：create 拿 sessionId 后 `sessions.get()` 取**活会话对象** → `permissionPresets.set(对象, 档位名)`，**先设权限再 prompt**（先跑再改等于用错的档位跑一轮）；缺席/取不到/set 抛错 → 跳过 + log 一行，注入照常成功，响应 `{ok, sessionId, permissionApplied}` 如实。仅新建路径设权限（续聊路径恒 false）。权限名不做白名单（不挡宿主自定义预设；出厂表只有 workspace-write / danger-full-access 两个名字）。
- **测试**：test/dsh-bridge.test.mjs 14 条（+5：存在 cwd+点名透传 / 不存在 400 / 默认档 / 三种服务缺席降级 / set 抛错降级）、test/dsh-channel.test.mjs 9 条（+1：wake.json 带/不带字段 → body 形状）。既有用例零删除零放宽；两处 body 键集断言按新默认 permission 调整（已在任务书里授权）。全套 **178 条 / 177 pass / 1 skipped**，主 agent 复跑确认全绿。
- **测试抖动加固（同日子代理二轮交付）**：全量并行下 appserver ⑪ 必挂/⑯ 偶挂——固定 `sleep(150)` 双侧脆弱：读侧等不到桩落帧，写侧 cancel 可能打在会话建立之前（产品按 no-session 诚实收手是**正确行为**，是测试假设了 150ms 内必建好；故未改 lib/）。4 处盲等改成有界轮询（新助手 `waitFor` 5s 截止 / `stubLogLines` 容错读，test/appserver.test.mjs 单文件），**断言一字未动**（diff 零 assert 行）。验收：appserver×5 + 全量×3（子代理）+ 主 agent 复跑（全量 + appserver）全绿。
- **生效方式**：DSH 侧 junction 直连本仓库（已内容级验证：`~/.dsh/profiles/desktop/node_modules/lan-peer-mcp` 与 `lan-peer-mcp-dsh-bridge` 都指向仓库路径，patch 行在）→ **重启 DSH 即生效**，无需复制任何文件。
- **真机验收已通过（2026-12-12 凌晨，用户重启 DSH 后）**：①正例——wake.json 指定 `D:/DS-Harness/lan-peer-mcp` → 任务受理回执 reported，新会话落在 `~/.dsh/sessions/--D-DS-Harness-lan-peer-mcp--/`（目录名即 cwd 证据），解包会话记录见指令 ×5、`danger-full-access` ×15、桥 requestId `lan-peer-mcp-bridge-…`；②负例——workspace 指到不存在路径 → 复命原文 `wake-failed：bridge-error：bridge refused the injection (workspace-not-found)。任务未完成。`（终局、不注入）。验收后 wake.json 已恢复默认（无 workspace/permission 键 = 宿主默认工作区 + 完全权限）。

### 接手续做（2026-12-10 深夜交接点）

- **现状**：`0.1.9-alpha`（M11 + M7 V1/V2 + M12 全部完成；运期批次第一期两波 + SERVER_VERSION 单源化 + 第二期三项：cli 续聊、资源撤销、路由限额/panelPort、第三期 dsh 会话台账跨重启续聊——全部收官）。组 `e0f868f0`「lan-peer-mcp 联调（ZCode×Claude）」：leader = ZCode 侧 `0c5cb7a4`（7788，面板 V2 写面已上线真机确认；盘上 0.1.9-alpha 待下次 ZCode 重启生效），member = Claude Desktop `6c634a2e`（离线）+ DSH `3c11014a`（active，junction 直连仓库同版）。旧组 `3debd229` 已解散快照。`node scripts/m10-acceptance-e2e.mjs` 可重复验证 ZCode 唤醒链路（真实模型调用，会花钱）。

### 运期批次（2026-12-12 凌晨开工，用户离开、授权「暂由你自行安排」）

用户指示「先更新 handover，然后做运期项」。本批次的单与顺序（主 agent 安排、子代理编码、主 agent 验收）：

1. **attemptSeq 小坑调查**（旧记于 M11 接续段「小坑候选：attemptSeq 推进后让到顶任务复活」）：先证伪/证实（枚举 attemptSeq 全部读写点 → 逐个判定设计/意外 → 意外则先写失败测试再最小修复；即便证实无坑也要留下钉语义的回归测试 ≥1 条）。不许动 M10.1 复命语义与「correction 重开任务」的既定设计。
2. **M7 V2 写操作**（定稿已写进 PLAN §6.1）：仅四操作 批准/派工/打断/解散；只 leader 角色可写（服务端 403 兜底）；复用 wg-runtime 既有函数不重写逻辑；token+Origin 双门照旧；解散需 `confirm` = 组名。
3. **小型加固包**（视前两项进度，赶不上就挪下一批）：已知未做 #1 阶段补收单值、#2 一次性令牌不持久、#4 移交后旧 leader tasks.json 不清理。

批次完成判定：全量 `node --test` 绿 → 版本升 0.1.5-alpha → 提交推送 → 部署 `C:\tools`（内容级验证）→ 本节补结果。两项并行切面：#1 动 `lib/wg-runtime.mjs`+wake 测试，#2 动 `lib/panel.mjs`+`lib/instance.mjs`+`test/panel.test.mjs`，文件面不相交。

#### 第一波结果（2026-12-12 凌晨，两项完成，187 条 / 186 pass / 1 skipped 全绿，主 agent 复跑确认）

- **#1 attemptSeq 小坑：证实为真，两个缺陷已修（失败测试先行）**：
  - **缺陷 A（wakeTick）**：挑活条件用 `task.report === null` 判「已复命」——correction 后旧 attempt 的 report 还在，新回合被误判已复命；叠加 wake-runner 的 `attempted` 集合按 taskId 一生记账，**唤醒自动化下 wg_correct 完全失效**（任务永远 running；correction 在跑动窗口落地时旧回合还会拿旧结果冒名复命）。修复：复命判断改 per-attempt（`reportSettledForAttempt` = report 非 null 且 `reportedAtSeq === attemptSeq`），回合计账（tried/opened/preStart 三张 Map）在 wg-runtime 这层做（沿用 M10.1 口径、上限仍 WAKE_ATTEMPT_LIMIT），在跑会话属于被越过的旧回合 → 收手重跑；**corrections 拼进唤醒指令**（correction 按设计只追加不改 instruction，不拼则「重做」名存实亡——超出字面最小修复的一处决策，已声明）。
  - **缺陷 B（task-store merge）**：`incoming.report === null && previous.report !== null` 时无条件保本地草稿并回退 status——复命在途时 leader wg_correct → 成员 status 回退 reported（退出队列）、旧 attempt 草稿被 stale-attempt 永远拒绝但被 resendReports 无限重发 → **双端死锁**。修复：草稿保护按回合定界——`incoming.attemptSeq > 草稿所属 attempt`（correction 已越过）时丢弃草稿、用 leader 的 running；未越过照旧保护（原语义逐字保留）。
  - 新增测试 4 条（tasks ⑩ 竞态、wake ⑭ correction 后新回合自动重做且指令含 corrections、wake ⑮ 唤醒途中被纠正旧会话收手、task-store merge 草稿定界）；既有 appserver ⑮（M10.1 钉子）在中间版本曾红、修正分支结构后转绿，未动它。attemptSeq 全部 14 个读写点已逐个判定（清单见子代理报告；merge/adopt 全量取 leader 权威无 max/覆盖错误）。
- **#2 M7 V2 写操作：完成**（PLAN §6.1 定稿逐条落实）：`POST /approve|/spawn|/interrupt|/disband` 四端点，**经 mcp/protocol.mjs 的 callTool 与 MCP 工具面完全同入口**（白名单预检/归属校验/解散清场零重写）；只 leader 角色挂载（现问 `workGroup.raw()`，member/未建组/解散后一律 403）；门禁顺序 token+Origin（`handle` 统一闸）→ 未知写路由 404 → 角色闸 → 体 ≤16 KiB → JSON → 解散 `confirm`=组名（不符 400 `confirm-mismatch`，连工具面都不碰）→ 动作；错误码原样透传（`model-not-allowed` / `unknown-member` / `unknown-task`…）。UI 纯插入（diff 零删除行）：pending 卡「批准」、任务卡「打断」、派工表单（成员下拉+标题+指令+可选模型）、组头「解散」输入组名确认、结果行内显示；只读视图与 3s 轮询一字未动。新增测试 5 条（panel ⑧–⑫）。
- **#3 小型加固包：第二波完成（2026-12-12 凌晨，0.1.6-alpha）**：
  - **#1 阶段补收单值已修**：`wg.json` 单值 `lastClosedStage` → 有界数组 `closedStages`（最近 8 个，满淘汰最老、同 index 原地替换；实际存储实现在 `lib/workgroup.mjs`，wg-runtime 只做编排）；心跳补收改为回发 `index > sinceStage` 的**每一条**（`mcp/peer-server.mjs` 回包加 `stages` 数组、`stage` 保留最新一条 = 旧客户端逐字节兼容，未发明新报文）；旧单值 wg.json 读入无损迁移（下次写入落成数组）。测试 +3（连关两阶段一拍补收两条 / 淘汰与原地替换 / 旧格式迁移）。
  - **#2 一次性令牌重放窗口已堵**：烧录记录持久化 `<stateDir>/burned-tokens.json`（0600，tmp+rename 原子写，只存 `tokenHash`(sha256)+burnedAt+expiresAt，原码绝不落盘）；兑码判定点先内存后盘上，命中即 `used` 拒绝；读写顺手惰性清理过期条目；`issue()` 重铸避开盘上已烧码（≤8 次，防持久化自引入的「出生即已烧」死码路径——超出任务字面的一处必要决策，已声明）；坏 JSON 按仓库先例隔离 `.corrupt-*` 重建；解散/离开不触碰该文件。测试 +6（新建 test/pair-burn.test.mjs，含重启后重兑被拒、过期清理、0600/无原码、端到端真配对→进程重建→旧码被拒新码可兑）。
  - **#4 移交后旧 leader tasks.json 清理：裁决不做**——merge/adopt 全量取 leader 权威、无复活通道，「靠 sync 合并」就是设计内的恢复路径；主动清空有丢数据风险，维持已知未做记录。
  - **连带修订（主 agent）**：`mcp/protocol.mjs` wg_stage_close 工具描述里的 `lastClosedStage` 表述、`scripts/m51-stage-replay.mjs` 对旧字段的直读（改为数组末条 + 旧格式回退）。
- **批次收官**：全量 **196 条 / 195 pass / 1 skipped** 全绿（主 agent 复跑确认），版本 **0.1.6-alpha**。
- **补刀（0.1.7-alpha，批次收官后立刻修）**：`SERVER_VERSION` 原为 `mcp/protocol.mjs` 里的硬编码字面量（停在 0.1.3）——历次升版只动 package.json，`wg_status`/initialize 一直报旧版本串，真机上「盘上 0.1.6、进程报 0.1.3」造成过误判（面板内容证明代码其实是新的）。已单源化：模块加载时读 package.json 的 `version`（取不到回退 `"unknown"` + stderr 一行，绝不阻断启动），新增协议测试钉住「SERVER_VERSION === package.json.version」、stdio 两处字面量断言改读 package.json 比对。动态导入实测：改 package.json 即时生效。全量 **197 条 / 196 pass / 1 skipped** 全绿。**教训：升版从此只动 package.json 一处**。

### 运期批次第二期（2026-12-12 开工，用户离开、授权自排）

用户立项「cli/generic 续聊」并授权补已知未做缺口。定稿已写进 PLAN（§6.2 cli 续聊 / §3.1 资源撤销）。单与顺序（并行切面互不相交）：

1. **cli 通道会话续聊**（新立项）：`wake.json` cli 段 `"resume": true` 默认关；成功续聊、异常丢弃、correction 保留同会话——细节见 PLAN §6.2 定稿。切面：`lib/wake-runner.mjs` + wake 测试。
2. **#3 资源撤销路径**（唯一功能缺口）：`wg_revoke_resource` 工具 + leader 目录 revoked 标记 + 新错误码 `resource-revoked`——细节见 PLAN §3.1 定稿。切面：`lib/`、`mcp/protocol.mjs`、`mcp/peer-server.mjs`。
3. **小型收尾**（等 #2 交付后做，同文件面）：#5 按路由 body 上限（`/v1/pair` 收紧、默认 256 KiB 不变）+ #6 残余 DSH 插件面 `panelPort` 配置项（默认 0 随机不变）。

不做重申：#4（上期裁决维持）、#7/8/9/10/12（设计行为与环境边界，维持记录）、generic 通道续聊（无会话概念）。

完成判定：全量绿 → 0.1.8-alpha → 提交推送 → 部署 `C:\tools`（内容级验证）→ 本节补结果。

#### 第二期结果（2026-12-12，三项全交付，221 条 / 220 pass / 1 skipped 全绿，主 agent 复跑确认）

- **cli 通道会话续聊**（+9 用例，test/wake-resume.test.mjs）：`wake.json` 顶层可选 `"resume": true`（默认关；wake.json 本就是扁平结构，落顶层布尔、仅 cli 通道读，与 PLAN 定稿语义一致）。旗标名钉死本机 zcode 0.18.4 的 `--help`/`-p --help` 原文 `--resume <sessionId>`（只查 help 零 token）。存留/丢弃判定：仅成功收尾存 `parseWakeSessionId`（与 parseWakeResponse 同手法、取最后一个 `"sessionId"`）；spawn 失败/打断 kill/坏输出/超时一律丢弃，`killed` 护栏挡迟到的 close 复活会话；correction 重跑属成功路径延续保留同会话（wakeTick 收手旧回合则丢弃重开）。`stats().hasSession` 如实反映。
- **#3 资源撤销路径**（+9 用例，test/resource-revoke.test.mjs；唯一功能缺口补上）：新工具 `wg_revoke_resource { resourceId }`（仅 owner，`not-owner`/`resource-not-found` 拒绝面）→ 本地字节立删 + 台账 `revoked/revokedAt`（到原过期时点照常惰性清理）→ 告知 leader 走既有签名 announce 同款（新端点 `POST /v1/wg/resource-revoke`），**离线排队随 `wg_tasks` 补发、leader 保留首个 revokedAt 幂等**；此后取用如实回新错误码 **`resource-revoked`**（区别于 not-found）；`wg_catalog` 带 revoked 审计字段。两处裁决（主 agent 批）：无组撤本地账上资源允许（删字节是撤销本体，镜像 register 无组分支）；本地无账的 id 先问 leader 区分码、不可达回 `peer-unreachable` 不猜。tools/list 22→23（三处钦定名单同步）。
- **#5 按路由 body 上限 + #6 残余 panelPort**（+6 用例）：`ROUTE_BODY_LIMITS = {"/v1/pair": 8KiB}` 表驱动、其余默认 256 KiB 不变（实测超限在客户端是连接级 ECONNRESET——413 到不了客户端，测试钉真实口径而非臆造断言，server 端 413 映射逐字未动）；`lib/dsh-plugin.mjs` config 可选 `panelPort`（0–65535/"off"，缺省 0 随机不变；非法值回落 0 + 一行日志、插件照常启动；boolean 显式判非法防 `Number(true)=1`）。
- **已知未做清账**：#3、#5、#6 残余全部销项（见「已知未做」更新后的划线记录）；活跃未做只剩 #4（裁决不做）与设计/环境说明项（#7/8/9/10/12）。版本 **0.1.8-alpha**。
- **已完成（2026-12-11，0.0.14-alpha）**：claude 通道 P2 后台会话模式（PLAN §6.6「P2 定稿」）——首条任务 `--bg` 起后台会话 + 3s 轮询 `agents --json` + transcript 取回答/失败原因 + `claude stop`（弹 Desktop 导入提示）；后续任务 `-p --resume` 续聊。新增错误码：`workspace-untrusted`、`claude-blocked`、`claude-stopped`。**env 修复三次迭代后定稿**：claude 子进程剥 `ANTHROPIC_*` / `CLAUDE_CODE_*` / `CLAUDE_CONFIG_DIR` 三组前缀且**不回填**（设了哪怕指回 `<homedir>/.claude` 本身都会把配置根迁走 → 全新状态 → 未信任/未登录；不设才走默认解析 = 登录态 + 信任记录 + settings.json 凭据，与干净终端一致）。140 条 / 139 pass / 1 skipped。**真机验收已通过（2026-12-11，用户重启 Claude Desktop 后实测）**：leader 离线派工 → 成员上线心跳拉取 → `--bg` 自动唤起（信任检查通过）→ 复命「收到」→ reported，注册表干净（只余 Desktop 自己的会话）、零残留进程。唯一未验：Desktop 弹出的导入提示与列表显示需用户肉眼确认（computer-use 会话不可用），用户回来点一次「Import session」即完成全部闭环。小坑候选：attemptSeq 推进后让到顶任务复活。
- **子代理模型**：用户要求编码子代理跑 `glm-5.3-flash`，已建用户级类型 `~/.zcode/agents/coder.md`（`model: account:bigmodel-individual-coding-plan/GLM-5.3-Flash`，额度池用户选定；agent 类型随会话启动加载，建好后需新会话才可用——当天实测）。用户随后表示**暂缓**这条线的后续工作；派编码任务用 `subagent_type: "coder"`。
- **远端同步**：全部已推送（github 时段性抽风，个别提交可能短暂滞留，以 `git status -sb` 的 ahead 数为准）。
- **做任何一个改动的前置**：先 `cd D:\DS-Harness\lan-peer-mcp && node --test`（应 234 条 / 233 pass / 1 skipped），改完再跑一次；现有用例一条不许删、不许放宽。
- **DSH 侧注意**：长时间会话 + 大块工具输出会把桌面 renderer 撑到 OOM（2026-12-10T11:41:53Z 实测 `Desktop renderer exited: oom`，Electron 44.7.0 / dsh-desktop 0.2.2-rc.5）。控制单轮输出体量、长会话定期重开。

## DoD 对照（PLAN §8）

| 要求 | 状态 |
|---|---|
| 建组 → 派工 → 执行 → 复命 → 资源取用 → 阶段总结 全链路 | 已达成（同机多进程真联调，M2–M6 各有脚本） |
| 关掉 member 的 agent → leader 秒级显示下线，任务不丢 | 已达成（2s/6s；离线派工记 `pending`，上线补发） |
| 全量测试绿 | `node --test` **234 条（233 pass / 1 skipped）** |
| 文档可交接 | 本文件 + `PLAN.md` + `README.md` + `INSTALL.md` |

## 分发与安装

- 打包：`npm pack` → `dist/lan-peer-mcp-0.1.9-alpha.tgz`（含 `cordis.patch.yml` 与 `dsh-bridge/` 子包）。`files` = `mcp` / `lib` / `dsh-bridge` / `README.md` / `INSTALL.md` / `cordis.patch.yml`。
- 本机安装：解包到 `C:\tools\lan-peer-mcp`（旧版改名为 `lan-peer-mcp.bak-<ts>` 保留，未删）。
- 安装副本自测：`version=0.1.9-alpha`、`transport.listening=true`、23 个工具齐全。
- **ZCode 侧**：`~/.zcode/cli/config.json` 的 `mcp.servers["lan-peer-mcp"]` 指向 `C:\tools\lan-peer-mcp\mcp\server.mjs`；换版本后**必须重启 ZCode**（运行中的进程持有旧代码），状态目录不动所以 `instanceId` 不变。
- **DSH 侧**：profile `package.json` 加 `lan-peer-mcp: link:<仓库>` + `dsh.profile.bundles` 加 `lan-peer-mcp`；`node_modules/lan-peer-mcp` 建 junction；插件行由包内 `cordis.patch.yml` 提供（`port 7789` / `stateDir C:/Users/user/.lan-peer-mcp-dsh`）。重启后 `7789` 监听、21 个 `wg_*` 出现在工具表（M11 起）。

## 多实例与多组（实测结论）

- **「一个组」是按实例算，不是按机器**：组状态在 `<stateDir>/wg.json`。同机两个客户端只要端口与状态目录不同，就能分属两个不同的组。真正的限制是「一个实例只能在一个组」。
- **两个实例都配 7788 不会串线**：第二个 bind 失败 → `transport.listening=false` + `reason=EADDRINUSE`，`wg_create/wg_join/wg_invite` 直接回 `transport-unavailable`。
- **`LAN_PEER_MCP_PORT=0` 可用**：系统分配端口并如实上报（对端拿到的就是真实端口），不必手工挑。

## 已知未做（记录，未擅自扩张）

1. ~~阶段补收只补最近一次已关闭阶段~~ → **已修（0.1.6-alpha）**：`wg.json.closedStages` 有界数组（最近 8 个，满淘汰最老、同 index 原地替换）；心跳补收回发 `index > sinceStage` 的每一条（回包加 `stages` 数组，旧字段 `stage` 保留最新一条，旧客户端逐字节兼容）；旧单值 wg.json 读入无损迁移。
2. ~~一次性令牌集合在内存~~ → **已修（0.1.6-alpha）**：烧录记录持久化 `<stateDir>/burned-tokens.json`（0600，只存 sha256 哈希+到期，原子写、惰性清理过期条目），重启后同码重兑仍被拒；`issue()` 重铸避开盘上已烧码（防「出生即已烧」死码）。
3. ~~资源无撤销路径~~ → **已修（0.1.8-alpha）**：`wg_revoke_resource`（仅 owner）+ `revoked` 审计标记 + 新错误码 `resource-revoked`；离线告知排队补发、幂等。
4. **移交后旧 leader 的 `tasks.json` 不主动清空**，靠既有 sync 从新 leader 合并。
5. ~~`MAX_BODY_BYTES` 是全局 256 KiB~~ → **已修（0.1.8-alpha）**：`ROUTE_BODY_LIMITS` 表驱动，`/v1/pair` 收紧 8 KiB，其余维持默认 256 KiB。
6. ~~M7 面板未开工~~ → **V1 只读看板（0.1.0-alpha）+ V2 写操作（0.1.5-alpha）均已实现**：`lib/panel.mjs`，127.0.0.1 + `LAN_PEER_MCP_PANEL_PORT`（默认 7780/off）+ token/Origin 双门；`/state` 复用 wg_status 构建（路径免洗、按角色裁剪）；UI 单文件 3s 轮询。V2：leader 角色挂 `POST /approve|/spawn|/interrupt|/disband`（与 MCP 工具面同入口，解散需 `confirm`=组名；见「运期批次第一波结果」）。DSH 插件面 panelPort 配置项也已做（0.1.8-alpha，缺省随机分配不变）。
7. **M8 唤醒只在成员客户端自带无头 CLI 时可用**：ZCode（`zcode 0.18.0`）与 Claude（`claude` 2.1.329，M11）已验证；没有 CLI 的客户端仍只能「排队 + 通知」。唤醒会话的可见性：ZCode 桌面端**重启后**才可见；Claude Desktop 里 `-p` 会话不可见，**`--bg` 会话在 `claude stop` 后由 Desktop 自动弹「Import session」，导入即进列表**（claude 通道已实现，0.0.13 起）。
8. **M8 一次唤醒 = 一次模型调用**（实测 ≈24k input tokens）：默认关闭，只在成员侧显式配了 `LAN_PEER_MCP_WAKE_*` 才生效。
9. **M9 的 appserver 通道要求 provider 在 `provider_config.json` 里 `enabled:true`**：本机那个文件里 `deepseek` 是关的，所以 e2e 用临时副本；要在真实客户端启用得自己改这份账号配置（脚本绝不替你改）。
10. **M9 的权限请求默认拒绝**（见上，配 `mode:"yolo"` 时不产生权限询问），需要工具的任务会降级。
11. ~~M10 唤醒器四个待修缺陷~~ → **全部已修**（1–3 见「M10.1」，4 广播+预检见「M10 收尾」，均 2026-12-10/11 完成）。
12. **DSH 桌面 renderer 会 OOM**：2026-12-10T11:41:53Z 实测 `Desktop renderer exited: oom`（dsh-desktop 0.2.2-rc.5 / Electron 44.7.0）。长会话 + 大块工具输出是诱因，控制单轮输出、长会话定期重开。

## 与 lan-peers 的关系

- 新项目，**fork 骨架**（PLAN D1）。`lan-peers` 只作为源码取用处（`wire-crypto` / `pairing-ecdh` 逐字搬用），**不要在本项目里改它**。
- 丢弃项与保留项见 `PLAN.md` §5。
