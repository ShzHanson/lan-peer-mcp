# lan-peer-mcp · 交接文档

> 状态：**M6 + 双面化完成 · 已开源**（2026-11-30）· 零依赖 · `node --test` **81 条（80 pass / 1 skipped）** · 远端 **https://github.com/ShzHanson/lan-peer-mcp**（public）· 未发布 npm。
> 计划与决策见 `PLAN.md`（同目录）——**改需求先改它**。

## 怎么跑

```
cd D:\DS-Harness\lan-peer-mcp
node --test              # 全部用例
node mcp/server.mjs      # 直接起 MCP stdio 进程（手动灌 JSON-RPC 帧调试）
```

## 已完成（M5）

- **`wg_summary()`**（leader-only，`lib/summary.mjs` 纯函数，一次计算同时出 `summaryText` + `stats`）：组名/ID/角色/当前阶段 → 组级计数（含待审批）→ 成员逐个（`name/status/lastSeenAt`）→ 任务总计数 + 每人 breakdown → 资源 `count/totalBytes` → 最近活动。**确定性**：同状态两次调用逐字相同（用例 + 变异都钉住），**不读时钟、不拼生成时间**；缺项写 `-`；不含路径/令牌/正文全文。
- **`wg_stage_close(stageName, nextStage?)`**（leader-only）：快照 `<stateDir>/stages/<n>-<slug>.json`（0600，原名存文件 `name` 字段）、已完成任务打 `archived:true`（不删）并移出活动视图、`nextStage` 记进 `wg.json.currentStage`；广播 `POST /v1/wg/stage`（签名 + 信封），成员落 `stages.jsonl` 并在 `wg_status.workGroup.lastStage` 可见；**送不到逐个记 `delivered:false`，不阻断收尾**。
- **M4 边界① 已修**：owner 是 leader 自己时，`/v1/wg/resource-request` 回本机 listening endpoint（`req.socket.localAddress` → `LAN_PEER_MCP_HOST` → `127.0.0.1`）+ 照签令牌，**没有**把 leader 塞进 peers。

## 已完成（M5.1）—— 离线补收阶段

- 心跳回包新增 `stage` 字段：仅当成员 `sinceStage < lastClosedStage.index` 才下发 `{index,name,closedAt,summaryText}`，否则 `null`；**老客户端不发 `sinceStage` 按 0 处理**，照样能收到。
- 成员收到后**按 index 幂等**落盘：`stages.jsonl` 只记 `{index,name,closedAt}`，`summaryText` 另存 `stages/<n>-<slug>.txt`（`wx`，已存在不覆盖）；`wg_status.workGroup.lastStage` 随之更新。
- `summaryText` 上限 4 KB，按**字节**截断并回退到码点边界（不切 UTF-8），末尾加 `…(truncated)`；`wg.json` 读入时也会对老/手改文件做同样钳制。
- 在线广播路径一行未改，补发是**追加通道**。

## 仓库与分发

- **公开仓库**：https://github.com/ShzHanson/lan-peer-mcp （`main` = 本文件所在提交）。
- **本机安装（已做）**：`npm pack` → `dist/lan-peer-mcp-0.0.1-alpha.tgz`（22 文件）→ 解包到 `C:\tools\lan-peer-mcp`；ZCode CLI 配置写进 `~/.zcode/cli/config.json` 的 `mcp.servers["lan-peer-mcp"]`（`type: stdio`、`command: node`、`args: [C:\tools\lan-peer-mcp\mcp\server.mjs]`）。桌面端若设置里没显示，用 UI 加一次即可（值同上）。
- **公开前的隐私检查（实测，不是声明）**：`git grep` 扫私有 IP / 主机名 / 个人标识 / 凭据形态 / 私钥块 → 0 命中；唯一命中的 `C:\tools\...` 与 `C:\Users\tester\...` 是文档占位与测试夹具。另把 HANDOVER 里那行内部提交身份删掉了。发布后**重新 clone 到临时目录再扫一遍**：干净，且 68 条测试在 clone 上照样 67 pass / 1 skipped。
- 推送环境注意：本机推 GitHub 需要 `http.sslbackend=schannel`（OpenSSL 后端报 `unable to get local issuer certificate`），与 lan-peers 仓一致；这是**本地配置，不随仓库分发**。

## 已完成（M6）—— 组织操作

- **`wg_leave()`**（member）：本地归档 `wg.left-<ts>.json` 后清状态，并通知 leader（`reason:"left"`）；leader 侧该成员 `status:"left"` 且**永不再被判在线**（`left` 判定先于 pending/在线）。关进程时那条"尽力而为"的 beacon **不带** reason，仍记 `offline`（能回来）——两种退出语义分开是有意的。
- **`wg_disband()`**（leader）：快照 `disbanded/<workGroupId>.json` + `disbanded.json` 记 `lastDisbanded`，广播 `POST /v1/wg/disband`；成员照 leave 的动作清理；离线成员 `delivered:false` 不阻断；`left` 的成员不再被通知。
- **`wg_transfer_leader(peerId)`**（leader）：把权威状态（**含 `resourceKey`**、任务账本、资源编目）交给目标成员；成功后旧 leader **降级为 member**（`leader.peerId` 指向新 leader）；失败（不可达/拒绝/缺 resourceKey）**双方状态一字不改**。
- 新增端点 `POST /v1/wg/disband`、`POST /v1/wg/handover`；`MAX_BODY_BYTES` 64 KiB → **256 KiB**（一次移交要在信封里装下整本账本；该上限对所有路由生效）。
- 已知边界：移交后旧 leader 的本地 `tasks.json` 不主动清空，靠既有 sync 从新 leader 合并。

## 已完成（M6.1）—— IPv6 端点修复

- `lib/wg-client.mjs` 的 `buildEndpoint`：IPv6 字面量加方括号、`::1` 归一成 `127.0.0.1`。修的是「同机用 localhost 连过之后，leader 记下 `::1`，此后阶段广播/派工/资源取用静默 `delivered:false`」。回归用例已加（`test/transport.test.mjs`）。

## 本机安装记录（0.0.2-alpha，2026-11-30）

- 打包：`npm pack` → `dist/lan-peer-mcp-0.0.2-alpha.tgz`（75,841 B / 26 files，含 `cordis.patch.yml`）。
- 安装：解包到 `C:\tools\lan-peer-mcp`（旧版先改名为 `C:\tools\lan-peer-mcp.bak-<ts>`，未删除）。
- 验证：装完的副本单跑 `wg_status` → `version=0.0.2-alpha`、`transport.listening=true`、20 个工具（`wg_leave`/`wg_disband`/`wg_transfer_leader` 都在）。
- **注意**：ZCode 里那个正在跑的实例仍持有旧代码（进程内存），需**重启 ZCode** 才会用上新装的文件；状态目录 `~/.lan-peer-mcp` 未动，所以 `instanceId` 保持不变。
- 版本号从 `0.0.1-alpha` 提到 `0.0.2-alpha`（`package.json` + `mcp/protocol.mjs` 的 `SERVER_VERSION` + `test/stdio.test.mjs` 两处断言同步；断言只换版本字面量，未放宽）。

## 双面化：一份代码，两个入口（2026-11-30）

- **为什么**：桌面 DSH 无法经 `dsh-mcp-client` 加载外部 MCP server（该 profile 由 Electron 独占管理，`dsh plugin --profile desktop` 直接拒绝）。用户拍板：不做 spawn 子进程的桥，让 lan-peer-mcp **自己就是 DSH 插件**。
- **结构**：`lib/instance.mjs`（唯一核心：身份 / 消息库 / 工作组运行时 / peer HTTP / 心跳）→ 两个薄适配器：`mcp/server.mjs`（MCP stdio，ZCode 等用它）与 `lib/dsh-plugin.mjs`（cordis 插件，`ctx.tools.register` 20 个工具）。
- **入口**：`package.json` 的 `main` 与 `exports['.']` 指向 **DSH 插件面**（DSH 按包名加载时不会误入 stdio 服务）；MCP 客户端走 `bin` 或显式路径 `mcp/server.mjs`。
- **DSH 工具对象**（照 `lan-peers` 实测）：handler 键是 **`execute`**（`lan-peers/lib/tools.mjs:111,171,327,...`）；`parameters` 是 JSON Schema（`type: object` + `properties` + 可选 `required`）；**`output` 必填** `{schema, render}`，schema 只允许 DSH 的子集（MCP 的 `pattern/maxLength` 转换时剥掉，真正的校验仍在 MCP 分发里）。
- **缺陷修复（子 agent 发现）**：`close()` 若落在 `listen()` 尚未 settle 的时刻，旧实现什么都不关 → socket 与 2s 心跳永久泄漏（测试进程跑完不退出）。已改为先 `await ready` 再拆，并有用例钉住。
- **本机装法（已做，待重启验证）**：profile `package.json` 加 `lan-peer-mcp: link:D:/DS-Harness/lan-peer-mcp` + `dsh.profile.bundles` 加 `lan-peer-mcp`；`node_modules/lan-peer-mcp` 建 junction（避开 pnpm install）；`cordis.patch.yml` 追加一条 `- id: mcp-lan-peer-mcp / name: lan-peer-mcp / config: {port:7789, host:0.0.0.0, stateDir:C:/Users/user/.lan-peer-mcp-dsh}`。三处均有 `.bak-mcpface-<ts>` 备份。
- **验证口径（重启后）**：`7789` 应有监听、`~/.lan-peer-mcp-dsh` 应被创建、DSH 工具表里应出现 20 个 `wg_*`（进程内插件，**不会**多出 node 子进程）。

## 多实例与多组：实测结论（2026-11-30）

- **「一个组」是按实例算，不是按机器**：组状态在 `<stateDir>/wg.json`。同机两个客户端只要 `LAN_PEER_MCP_STATE_DIR` 与 `LAN_PEER_MCP_PORT` 不同，就可以分属**两个不同的组**。真正的限制是「**一个实例只能在一个组**」（要改成多组需数据模型改造：`wg/<groupId>.json` + 全部工具带 `workGroupId`）。
- **两个实例都配 7788」不会串线，但第二个不可用**：bind 失败 → `wg_status.transport.listening=false` + `reason=EADDRINUSE`，且 `wg_create/wg_join/wg_invite` 直接回 `transport-unavailable`（M3 加固的用例 ⑥ 钉住）。**没有**静默把对方的服务当成自己的。
- **`LAN_PEER_MCP_PORT=0` 可用且会如实上报真实端口**：实测日志 `peer transport listening on 0.0.0.0:9355`，对端拿到的就是绑定后的端口（pair 时上报 `port`，leader 用它 `buildEndpoint`）。所以「不用手工挑端口」已经能做到。
- **发现一个真缺陷（待修）**：`lib/wg-client.mjs` 的 `buildEndpoint({address:"::1", port})` 产出 `http://::1:7788`，`new URL()` 直接抛 `Invalid URL`。Windows 上 `localhost` 常解析到 `::1`，于是 leader 记下 `::1` 之后，阶段广播/派工/资源取用会静默 `delivered:false`。修法：IPv6 字面量加方括号，并把 `::1` 归一成 `127.0.0.1`。

## 本机接入 DSH（2026-11-30）

- DSH 自带 MCP 客户端：`@deepseek-ai/dsh-mcp-client@0.2.0-rc.2`（工具名形如 `mcp__<serverName>__<tool>`）；但**桌面 profile 默认没有启用它**。
- 已做的两处改动（都在 `~/.dsh/profiles/desktop`，各有 `.bak-<ts>` 备份）：
  1. `cordis.patch.yml` 追加一条 `- id: mcp-lan-peer-mcp / name: '@deepseek-ai/dsh-mcp-client'`，`serverName: lan_peer_mcp`、`transport: stdio`、`command: node`、`args: [<仓库>/mcp/server.mjs]`、`env: { LAN_PEER_MCP_PORT: 7789, LAN_PEER_MCP_STATE_DIR: C:\Users\user\.lan-peer-mcp-dsh }`；
  2. `package.json` 的 `dsh.profile.bundles` 追加 `@deepseek-ai/dsh-mcp-client`。
- **尚未验证**：新增插件行需要**重启桌面端**才生效（热重载只改已有插件的配置）。重启属于用户动作，且会中断当前会话，所以没做。验证方法：重启后 `Get-NetTCPConnection -LocalPort 7789` 应有监听、`C:\Users\user\.lan-peer-mcp-dsh` 应被创建、工具列表里出现 `mcp__lan_peer_mcp__wg_status`。
- **回滚**：删掉 patch 末尾那条 `- id: mcp-lan-peer-mcp …` 与 bundles 里的 `@deepseek-ai/dsh-mcp-client`，或直接用同名 `.bak-<ts>` 覆盖。
- ZCode 侧已在跑：`node C:\tools\lan-peer-mcp\mcp\server.mjs`（默认 7788，状态目录 `~/.lan-peer-mcp`）。两实例端口与状态目录都不同，**不会互相冒充**。

## 仓库与分发（旧记录）

- **已是 git 仓库**（`main`），首个提交 `1cbc536`，38 个跟踪文件；`.gitignore` 忽略 `node_modules/ *.log .tmp/`。
- `INSTALL.md`：MCP 客户端挂载说明（ZCode 表单/JSON 两种写法、Claude Desktop、环境变量、冒烟测试、安全提示、排错表）；已加入 `package.json` 的 `files`。
- `npm pack --dry-run` → **22 个文件**（含 `INSTALL.md` 与全部 `lib/`、`mcp/`）；按文档写的冒烟测试实测通过（3 帧、每帧可解析）。

## DoD 对照（PLAN §8）

| 要求 | 状态 |
|---|---|
| 建组 → 派工 → 执行 → 复命 → 资源取用 → 阶段总结 全链路 | 已达成（M2/M3/M4/M5，均有同机多进程真联调） |
| 关掉 member 的 agent → leader 5 秒内显示下线，且任务不丢 | 已达成（2s 心跳 / 6s 超时；离线派工记 `pending`，上线补发） |
| 全量测试绿 | `node --test` 63 条（62 pass / 1 skipped） |
| 文档可交接 | 本文件 + `PLAN.md` + `README.md` |

## 已知未做（按 spec 本意，未擅自扩张）

1. **阶段广播只覆盖在线成员**：离线成员恢复后不会补收「上一阶段已关闭」（`lastStage` 为 `null`）。要补需要把 stage 挂到心跳回包上 —— 属范围决策，不是缺陷修复。
2. **一次性令牌集合在内存**（M4 记录）：进程重启后 5 分钟内同一令牌技术上可再用一次。
3. **资源无撤销路径**（M4 记录）：以提供方 404 为准。
4. **同机多进程需显式给 `LAN_PEER_MCP_PORT`**（默认都抢 7788）。
5. **本项目还不是 git 仓库**：历史只在本文件与 `PLAN.md` 里。建议尽快 `git init` 并首次提交（未做，等用户决定）。

## 已完成（M4）

- **资源分发（A1/A3）**：leader 只**签发令牌 + 转发接口**，不搬字节。流程：提供方 `wg_register_resource(path)` → 元数据上报 leader（只有 `filename/bytes/sha256`，**无路径**）→ 需求方 `wg_request_resource(resourceId)` 拿 `{endpoint, token, exp}` → 直连提供方 `GET /v1/res/<id>` + `Authorization: Bearer` → 落地并**校验 sha256**。
- **令牌** `lib/resource-token.mjs`：`base64url(payload).base64url(HMAC-SHA256(resourceKey, payloadB64))`，`payload={v:1,resourceId,requesterPeerId,exp}`，**TTL 5 分钟 + 一次性**（提供方按 exp 回收已用集合，存 sha256 指纹不存原文）。`resourceKey` 由 `wg_create` 生成并在 join grant 里下发（已走 v1 信封）。
- **配额与安全**：单文件 ≤20 MiB、每人 ≤20 个、TTL 24h；`filename` 只许 basename（`..`、分隔符、控制字符在**登记时与读盘时**都拒）；`GET /v1/res/<id>` **不要求 per-peer 签名**（成员之间没配对 —— A3 的取舍，靠短 TTL + 一次性 + LAN 兜住，这一点不藏）。
- **三处已知边界**（记录，不修）：① **leader 自己登记的成员取不到**（leader 不是自己的 peer）→ 建议后续让 leader 直接回自己的 endpoint；② 一次性集合在内存，进程重启后 5 分钟内同一令牌技术上可再用一次；③ 资源无撤销路径，以提供方的 404 为准。

## 已完成（M3）

- **任务流转**：`lib/task-store.mjs` → `<stateDir>/tasks.json`（0600 原子写，leader 权威 / member 镜像）；工具 `wg_spawn` / `wg_interrupt` / `wg_correct`（leader）、`wg_tasks` / `wg_report`（member）；线上三条签名端点 `POST /v1/wg/tasks`、`/v1/wg/report`、`/v1/wg/task`。
- **离线派工不判失败**：member 无心跳时任务记 `pending`，心跳/`wg_tasks` 时升 `assigned` 并投递（PLAN §7.2 的落地）。
- **复命幂等**：`(taskId, attemptSeq)` 去重，重复上报返回 `duplicate:true` 且只记一次。
- **三处加固**：① `wg_status.transport = { listening, port, reason }`，入站不可用时 `wg_create/wg_join/wg_invite` 直接回 `transport-unavailable`；② 对外失败统一 `{ ok:false, code, message }` + `isError:true`，码表冻结在 `TOOL_ERROR_CODES`（词表外直接抛，防造新词）；③ README 写明监听面（默认 `0.0.0.0:7788`、无 TLS、门=配对码+per-peer 签名+信封），`LAN_PEER_MCP_HOST` 可配。
- **`wg_join` 的 `invalid-code` 已统一成结构化**（M3 收尾时我做的，属契约变更）：原来抛 `-32603`，现在回 `{ ok:false, code:"invalid-code" }`；同时把 M2 那条 `assert.rejects(/invalid-code/)` 改成断言同一个 code（不是放宽）。理由：leader 必须能分清「码错」与「不通」。

## 已完成（M2）

- **传输**：`mcp/peer-server.mjs`（`node:http`，默认 7788 / `LAN_PEER_MCP_PORT` / `LAN_PEER_MCP_HOST`）；端点 `/v1/health`（免认证）、`/v1/pair`（6 位一次性码 + TTL 10 分钟 + 失败限流）、`/v1/wg/join|heartbeat|leave|state`（**per-peer 签名 + v1 信封必带**）。
- **搬运模块**：`lib/wire-crypto.mjs`、`lib/pairing-ecdh.mjs` 逐字从 lan-peers 复制（只改 import 路径）。
- **工作组成立**：`wg_create`（建组 + 签发配对码）、`wg_invite`、`wg_approve`、`wg_join(code, endpoint)`；成员表状态 `pending|active|offline`。
- **心跳**：member 每 2s、leader 6s 无心跳判离线；`lastSeenAt` 由心跳刷新。同机双进程真联调已通过（`workGroupId` 双方一致）。
- **同机多进程注意**：默认都抢 7788，必须显式给不同 `LAN_PEER_MCP_PORT`（否则后起的 `transport-unavailable`）。跨机默认端口无冲突。

## 已完成（M1）

- `lib/identity.mjs`：`stateDir`（`LAN_PEER_MCP_STATE_DIR` → `~/.lan-peer-mcp`）、目录 0700/文件 0600 的原子写、`instanceId` 落盘永不变、**`runId` 每进程新生成且不落盘**（= 一个 MCP 进程就是一个成员会话）、坏 `state.json` 隔离成 `.corrupt-<ts>`。
- `lib/chat-store.mjs`：`wg-chat.jsonl` 追加，`text` ≤4000 码点（超长 → `-32602` 且不落盘），读时跳过坏行并计 `badLines`。
- `wg_status` 返真实身份；`stateDir` **只回 `{exists}`，不回路径**（有用例用正则钉住「响应里不出现 `C:\`」）。
- `package.json` 的 `files` 已补 `lib`（M1 报的缺陷，我当场修的）：原本只有 `mcp`，真发布时 `mcp/server.mjs` 引的 `../lib/*` 会缺。

## 已完成（M0）

- `mcp/protocol.mjs`：纯逻辑 —— LF 分帧（跨 chunk 缓冲 + 尾包 flush）、JSON-RPC 2.0 信封、`initialize` 结果构造、工具表、`handleMessage` 分发。
- `mcp/server.mjs`：只做 IO。stdin 按 LF 读、stdout 只写 JSON 帧；日志一律 stderr；EPIPE 静默退出；stdin end 即自然退出（不写守护/自启，符合 PLAN D3）。
- 错误面：坏行 `-32700` 后继续读下一行；未知方法 `-32601`；未知工具 `-32602`；通知（无 `id`）一律不响应。
- 工具面：`wg_status`（返回身份占位）、`wg_chat`（echo）。
- 测试 13 条：纯函数 + **真 spawn 子进程**的 stdio 用例（含「stdout 每一行都必须能 JSON.parse」）。

## 尚未做（按 PLAN §6）

- **M1**：身份落地（stateDir + instanceId 持久化）、`wg_status` 返真实身份、`wg_chat` 落本地 jsonl。
- **M2**：配对、工作组建立、心跳（2s/6s）。 **M3**：任务流转。 **M4**：资源「接口 + 参数 + 短时令牌」（A1/A3）。 **M5**：`wg_summary` 与阶段收尾。

## 三条铁律（动手前必读）

1. **stdout 只能有 JSON 帧** —— 任何 `console.log` 都会让 MCP 客户端解析崩，日志一律 stderr。已有用例钉住这条。
2. **零依赖** —— 不装包；加密/配对模块直接从 `lan-peers` 搬源码（M1/M2 再做）。
3. **不写常驻/开机自启** —— 成员在线 = MCP 进程在（PLAN D3）；保活靠心跳与任务双写（PLAN §3.2）。

## 与 lan-peers 的关系

- 新项目，**fork 骨架**（PLAN D1）；`lan-peers` 只作为源码取用处，**不要在本项目里改它**。
- 丢弃项与保留项见 `PLAN.md` §5。
