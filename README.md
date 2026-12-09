# lan-peer-mcp (M5)

零依赖的 MCP stdio server，为 lan-peer 工作组（leader / member）提供本机工具面。计划与决策见 `PLAN.md`。

- `GET /v1/res/<resourceId>`（`Authorization: Bearer <token>`，**免 per-peer 签名**）、`POST /v1/wg/resource`（登记上报）、`POST /v1/wg/resource-request`（申请令牌）、`POST /v1/wg/stage`（leader 广播阶段收尾）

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

## 监听面（务必知道的三件事）

- 默认监听 **`0.0.0.0:7788`**，即**整个局域网可达**（不是只回环）；用 `LAN_PEER_MCP_HOST` / `LAN_PEER_MCP_PORT` 改。
- **没有 TLS**：信封是应用层的 v1 加密（`x-peer-enc: v1`），链路上没有证书、没有握手、不做服务器身份证明。
- 门是三层：**配对码**（6 位一次性，10 分钟 TTL，错 10 次 429）→ **per-peer 请求签名**（带时钟窗与 nonce 防重放）→ **v1 信封**（同一方向密钥；`/v1/health` 与 `/v1/pair` 除外）。

端口被别的进程占住时，本进程仍提供 stdio 工具面：`wg_status.transport` 会给出 `{ listening: false, port, reason }`（`EADDRINUSE` 之类写进 `reason`），而 `wg_create` / `wg_join` / `wg_invite` 直接回 `code: "transport-unavailable"`。

## 工具面（M5，17 个）

| 工具 | 侧 | 作用 |
|---|---|---|
| `wg_status` | 共有 | 本机身份、监听面、工作组视图（member 侧还有 `lastStage`） |
| `wg_chat` | 共有 | 本机聊天日志 |
| `wg_create` / `wg_invite` / `wg_approve` | leader | 建组 + 一次性配对码 / 邀请 / 人工审批 |
| `wg_spawn` / `wg_interrupt` / `wg_correct` | leader | 派工 / 打断 / 改指令（离线只排队，不判失败） |
| `wg_summary` | leader | **给真人的进度清单**：确定性文本 + 结构化 `stats`，不调模型、不读时钟、不联网 |
| `wg_stage_close` | leader | **阶段收尾**：写快照、把 reported/done 归入历史（`archived:true`）、广播给在线成员 |
| `wg_catalog` | leader | 组内资源编目（元数据，无路径无令牌） |
| `wg_register_resource` / `wg_resources` | 提供方 | 登记一个本地文件 / 列出本机登记的资源（只有元数据） |
| `wg_request_resource` | 请求方 | 向 leader 申请并**直连持有方**取件，落地后校验 sha256 |
| `wg_join` / `wg_tasks` / `wg_report` | member | 入组 / 拉队列 / 复命 |

- 对外失败一律是 `{ ok:false, code, message }`（MCP 层 `isError: true`），码表固定：`peer-unreachable` / `peer-refused` / `not-paired` / `invalid-code` / `transport-unavailable` / `resource-not-found` / `resource-corrupt` / `bad-token` / `token-expired` / `token-reused`。
- **路径永不过协议**：工具输出里既没有绝对路径也没有令牌；摘要只给计数与时间戳。

## 阶段与快照

- `wg_stage_close(stageName, nextStage?)` 写 **`<stateDir>/stages/<n>-<stageName>.json`**（0600，`n` 自增，单阶段一份）。文件名里的阶段名是 slug 过的（中文名 → `stage`），原名完整存在文件的 `name` 字段里。
- 收尾把 `reported` / `done` 的任务标成 `archived:true`（**归入历史，不删**），活动账本里的计数随之下降。
- 在线成员会收到 `POST /v1/wg/stage`，落自己那份 `<stateDir>/stages.jsonl`，并在 `wg_status.workGroup.lastStage` 看到最近一次阶段；送不到的成员在返回值里记 `delivered:false`，**不阻断收尾**。
- `nextStage` 会写进 `wg.json` 的 `currentStage`，并出现在 `wg_summary` 的 `stage:` 行。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `LAN_PEER_MCP_HOST` | `0.0.0.0` | 监听地址（局域网可见；改成 `127.0.0.1` 就只服务本机） |
| `LAN_PEER_MCP_PORT` | `7788` | 监听端口 |
| `LAN_PEER_MCP_STATE_DIR` | `~/.lan-peer-mcp` | 身份、配对、工作组、任务账本、资源与阶段快照的落盘目录（0700 目录 / 0600 文件） |

## 任务与资源账本

- `<stateDir>/tasks.json`：leader 端是权威，member 端是本地镜像。幂等键 `(taskId, attemptSeq)`——同一对重复上报只认第一次。成员离线时派工记 `pending`（不判失败），上线第一次心跳或 `wg_tasks` 时补发为 `assigned`，并对未送达的复命重发。
- `<stateDir>/resources-index.json`（leader 的编目）与 `<stateDir>/resources/`（提供方的实体）：leader 只转发**接口 + 5 分钟一次性令牌**，不搬字节。leader 自己登记的资源由成员直连 leader 的 endpoint 取件（M4 边界①，M5 修）。

测试：`node --test`。双进程真联调：`node scripts/m5-two-node.mjs`（M4 的见 `scripts/m4-two-node.mjs`）。
