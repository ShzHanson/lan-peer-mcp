# 安装与挂载（MCP 客户端）

> 本项目是**零依赖**的 Node 程序，不需要构建。任何支持 MCP 的客户端都能拉起它。
> 状态：`0.0.4-alpha`（M0–M9 已验收，103 条测试；含 DSH 插件面）。

## 0. 前置

- Node **≥ 20**（实测 24.x）。
- 目录里 `npm ls --depth=0` 应为空（没有任何依赖）。

## 1. 取得代码（二选一）

**A. 直接用本仓库路径**（开发期推荐）

```
node <仓库路径>\mcp\server.mjs
```

**B. 打包成 tarball 再解包**（分发给别人时）

```
cd <仓库路径>
npm pack                       # 产出 lan-peer-mcp-0.0.4-alpha.tgz（含 DSH 插件面的 cordis.patch.yml）
mkdir C:\tools\lan-peer-mcp
tar xzf lan-peer-mcp-0.0.4-alpha.tgz -C C:\tools\lan-peer-mcp --strip-components=1
```

## 2. 环境变量（都可省略）

| 变量 | 默认 | 说明 |
|---|---|---|
| `LAN_PEER_MCP_STATE_DIR` | `~/.lan-peer-mcp` | 身份、任务、资源、阶段快照都放这里 |
| `LAN_PEER_MCP_PORT` | `7788` | 传输端口；**同机多开必须给不同值** |
| `LAN_PEER_MCP_HOST` | `0.0.0.0` | 监听地址；只想本机可达就设 `127.0.0.1` |

## 3. 在 MCP 客户端里登记

### ZCode（桌面端 / CLI）

设置 → MCP 服务器 → 新建，类型选 **stdio**，然后：

- **命令**：`node`
- **参数**（逐个填，别把下面的数组整体粘进一个字段）：`<绝对路径>\mcp\server.mjs`
- 需要时在「环境变量」里加 `LAN_PEER_MCP_STATE_DIR` / `LAN_PEER_MCP_PORT`

完整配置模式（JSON）等价于：

```json
{ "mcp": { "servers": { "lan-peer-mcp": {
  "type": "stdio",
  "command": "node",
  "args": ["C:\\tools\\lan-peer-mcp\\mcp\\server.mjs"],
  "env": { "LAN_PEER_MCP_PORT": "7788" }
} } } }
```

> ZCode 上游明确警告过：**不要**把 OpenCode 风格的 `"command": ["npx", "..."]` 整串粘进来 —— 字段是分开的 `command` + `args[]`。

### Claude Desktop / 其它 MCP 客户端

`claude_desktop_config.json` 里的 `mcpServers` 用同样的形状（`command` + `args`），把路径换成你的：

```json
{ "mcpServers": { "lan-peer-mcp": {
  "command": "node",
  "args": ["C:\\tools\\lan-peer-mcp\\mcp\\server.mjs"]
} } }
```

## 4. 冒烟测试（不装客户端也能验）

把下面四行写进 `req.jsonl`，然后 `node mcp/server.mjs < req.jsonl`：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"wg_status","arguments":{}}}
```

期望：**stdout 只有 JSON 帧**（通知不回帧，所以是 3 行），每行都能 `JSON.parse`；日志只会出现在 stderr。

## 5. 安全提示（务必知道）

1. 默认监听 `0.0.0.0:7788`，**整个局域网可达**；门是「6 位一次性配对码 + per-peer 签名 + v1 信封」，**没有 TLS**。只在可信局域网用，或把 `LAN_PEER_MCP_HOST` 设成 `127.0.0.1`。
2. 资源取件端点 `GET /v1/res/<id>` **只认 Bearer 令牌**（成员之间不互相配对），令牌 5 分钟、一次性。
3. 状态目录里的 `peers.json` / `wg.json` 含密钥，**不要提交、不要外传**（目录 0700、文件 0600）。

## 6. 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 客户端一接上就报解析错误 | 有东西往 stdout 打了日志 | 本项目已保证不打；若你改过代码，检查 `console.log` |
| `wg_create` 返回 `transport-unavailable` | 端口被占 | 换 `LAN_PEER_MCP_PORT`，`wg_status.transport.reason` 会写明原因 |
| 同机第二个进程起不来 | 抢 7788 | 两个进程各给一个端口 |
| 成员看不到阶段总结 | 它离线时阶段已关闭 | 该成员恢复后**下一次心跳会自动补发**（只补最近一次） |
