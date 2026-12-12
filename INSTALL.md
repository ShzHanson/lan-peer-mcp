# 安装与挂载（MCP 客户端）

> 本项目是**零依赖**的 Node 程序，不需要构建。任何支持 MCP 的客户端都能拉起它。
> 状态：`0.3.0-alpha`（M0–M14 + 运期第四批，394 条测试；含 DSH 插件面与五通道唤醒器：ZCode `cli`/`appserver`、Claude `claude`、generic、DSH `dsh` 会话注入；面板 V2 写操作、资源撤销、cli 续聊、dsh 会话台账跨重启续聊、M13 单实例多组多会话、M14 一个实例多个身份均已实装）。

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
npm pack                       # 产出 lan-peer-mcp-0.3.0-alpha.tgz（含 DSH 插件面的 cordis.patch.yml）
mkdir C:\tools\lan-peer-mcp
tar xzf lan-peer-mcp-0.3.0-alpha.tgz -C C:\tools\lan-peer-mcp --strip-components=1
```

## 2. 环境变量（都可省略）

| 变量 | 默认 | 说明 |
|---|---|---|
| `LAN_PEER_MCP_STATE_DIR` | `~/.lan-peer-mcp` | 身份、任务、资源、阶段快照都放这里；M13 多组时其余槽位落 `<STATE_DIR>/groups/g-<n>/` |
| `LAN_PEER_MCP_PORT` | `7788` | 传输端口；**同机多开必须给不同值**（ZCode 一会话一进程共用一个状态目录是例外，见 §6） |
| `LAN_PEER_MCP_HOST` | `0.0.0.0` | 监听地址；只想本机可达就设 `127.0.0.1` |
| `LAN_PEER_MCP_PANEL_PORT` | `7780` | 本机 Web 面板端口（只绑 `127.0.0.1`）；`0` = 系统分配，`off` = 不开面板 |

这四项也可以用**命令行参数**给（`mcp/server.mjs`）：`--state-dir <目录>`、`--port <0-65535>`、`--host <地址>`、`--panel-port <0-65535|off>`，两种写法都行（`--port 0` / `--port=0`）。优先级 **命令行 > 环境变量 > 默认值**。ZCode 这类不把 env 传给 MCP 子进程的客户端靠它配置。参数是严格的：拼错选项、缺值、端口越界都会**拒绝启动**（退出码 2，说明只写 stderr），不会悄悄回落到默认状态目录——否则第二个身份会变成第一个实例的又一个进程。`--help` 的用法也只写 stderr（stdout 是 MCP 帧通道）。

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

**挂第二个身份**（同一台机器、同一个 ZCode 里以另一个成员身份入组——比如在同一个组里当两个成员）：一个状态目录就是一个身份，所以再登记一个服务器，用命令行参数给它另一个状态目录和系统分配的端口（ZCode 不传 env，所以必须走参数）：

```json
{ "mcp": { "servers": { "lan-peer-mcp-2": {
  "type": "stdio",
  "command": "node",
  "args": ["C:\\tools\\lan-peer-mcp\\mcp\\server.mjs",
           "--state-dir", "C:\\Users\\<你>\\.lan-peer-mcp-2",
           "--port", "0",
           "--panel-port", "off"]
} } } }
```

`--state-dir` 要给**绝对路径**（不展开 `~`）；`--port 0` 避免和第一个身份的 7788 相撞。两个身份的工具会以不同的前缀出现（按服务器名区分），对 leader 来说就是两个普通的成员。

> 只是想在**同一个实例**里再要一个身份（比如在同一个组里当两个成员）的话，不用再挂一个服务器：`wg_create` / `wg_join` 带 `identity: "new"` 即可（M14，见 §6 的「多个身份」）。要**独立的传输端口/面板**才需要第二个实例。

### Claude Desktop（Cowork / Code 会话）与其它 MCP 客户端

注意：Claude Desktop 有**两个挂载面**——聊天面读 `%APPDATA%\Claude\claude_desktop_config.json`，而**干活的 Cowork / Code 会话读 `~/.claude.json` 顶层的 `mcpServers`**（其余 MCP 客户端各有各的配置文件，形状相同：`command` + `args`）。要入组干活挂后者：

```json
{ "mcpServers": { "lan-peer-mcp": {
  "command": "node",
  "args": ["C:/tools/lan-peer-mcp/mcp/server.mjs"],
  "env": {
    "LAN_PEER_MCP_STATE_DIR": "C:/Users/<你>/.lan-peer-mcp-claude",
    "LAN_PEER_MCP_PORT": "0"
  }
} } }
```

三条实测注意（2026-12-10，Desktop 6.x）：

1. **改 `~/.claude.json` 前必须完全退出应用**——它被应用活跃重写，开着改会被覆盖回去。
2. Claude 会把 `env` 传给 MCP 子进程（比 ZCode 规矩）。独立 `STATE_DIR` 给它不撞车的身份，`PORT=0` 让系统分配端口——同机第二个客户端实例必须这样做，都用默认 7788 会让后启动的 transport 直接拒绝工作。
3. Desktop 6.x 对第三方本地 MCP 有审批门控：配置后没自动加载时，去设置里的连接器 / 允许列表找 `lan-peer-mcp` 点允许。

各客户端的完整互联经验（唤醒配置、会话列表可见性、配对码、多机协作）见 §8。

## 4. 冒烟测试（不装客户端也能验）

跑项目自带的测试套件用 `npm test`：同一套用例（等价于 `node scripts/run-tests.mjs`），它把测试用到的临时目录放进系统临时目录下的一个私有目录、跑完即删；直接 `node --test` 不做这个清理。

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
2. 资源取件端点 `GET /v1/res/<id>` **只认 Bearer 令牌**（成员之间不互相配对），令牌 5 分钟、一次性。提供方可用 `wg_revoke_resource { resourceId }` 撤回自己的资源：本地字节立即删除、目录条目带 `revoked` 标记直到原过期时点，取用如实回 `resource-revoked`（告知 leader 走签名通路，leader 离线时随下次 `wg_tasks` 补发、幂等）。
3. 状态目录里的 `peers.json` / `wg.json` 含密钥，**不要提交、不要外传**（目录 0700、文件 0600）。M13 新增的小文件（`transport-owner.json` / `panel-owner.json` / `pair-code.json`、各成员槽位目录下的 `wake-lease.json`，以及取槽那一瞬间的 `slot-claim.json`）只有 pid、端口、时间戳与 sha256 哈希——**没有新的密钥落盘**（配对码明文照旧不落盘）。

## 6. 多组与多会话（M13）

一个实例（一个状态目录 + 一个身份 + 一个传输端口）可以同时属于多个工作组，各组角色可以不同：A 组当 leader、B 组当 member。第一个组照旧落在状态目录本身（**老安装零迁移**），之后的组各占一个槽位目录 `<STATE_DIR>/groups/g-<n>/`，组级文件（wg/tasks/resources/stages/唤醒与 dsh 台账）都在各自槽位里；槽位空了（解散/退出）会被复用。

**怎么用**

- 大多数工具带可选 `group` 入参，取值：完整 `workGroupId`；它的唯一前缀（≥4 个字符）；本实例组里唯一的组名；槽位键（`primary` / `g-<n>`）。查无此组回 `unknown-group`，歧义回 `ambiguous-group`；省略 = 调用域的「当前组」（初始是第一个组）。
- `wg_groups`（无参）列出本实例的全部组（每行 `group` / `name` / `role` / `current` / `members` / `tasks`）与当前组，另带 `lost`（本调用域最近丢的组）与 `lastDisbanded`（实例级最近一次解散记录）；`wg_use { group }` 把当前调用域切到指定的组；`wg_create` / `wg_join` 成功后新组自动成为当前组。
- `wg_status` 仅当实例同时在多个组时，顶层才多出 `groups` 与 `current` 两键；单组实例（含还没建组）的载荷与从前一致。
- `wg_leave` / `wg_disband` / `wg_transfer_leader` 只作用于 `group`（或当前组）所指的那一个组；`wg_create` 的组名与当前组相同且那个组是本实例领导的 → 原样返回那个组（幂等）。
- **0.2.1 起**：选择器指向一个已经没了的组（解散/退出）时仍回 `unknown-group`，但报文会说明原因与时间。不带 `group` 时也有确定性的回落（仅当实例同时在多个组）：`wg_report` / `wg_correct` / `wg_interrupt` 按任务 id 落到唯一含它的组；`wg_tasks` 在当前组没有欠复命任务、而恰好只有一个别的成员组有时去那个组。显式 `group` 永远优先，有歧义不猜。
- **0.2.1 起**：几个会话同时 `wg_create` / `wg_join` 会各落各的槽（取空槽前先认领，收尾即释放），不会互相覆盖；空槽全被占住时回 `slot-busy`，稍后重试即可。
- 唤醒按槽位：每个成员槽位有自己的唤醒运行器与 dsh 会话台账；槽位目录下有 `wake.json` 就用它，否则继承根目录的 `wake.json`。同一槽位同一时刻只有一个进程当唤醒者（租约 `wake-lease.json`）。实例同时在多个组里时，唤醒指令末尾会提示被唤醒的 agent：调用 `wg_tasks` / `wg_report` 必须带 `group`。

**ZCode 多会话下会发生什么**

- ZCode 每个聊天会话各起一个服务进程，**所有进程共用同一个状态目录**——这是常态，不是错误。只有最先绑上端口的进程持有传输端口与面板；其它会话照常干活：**任何会话都能建组、邀请、发配对码、派工**（组状态落盘共享，每次工具调用前重扫槽位，别的进程建的组下一拍就能看到）。
- `wg_status.transport` 回答的是实例级事实：端口由同实例的另一个进程持有时带 `heldBy: "another-process"`，一切照常；在别的会话里调 `wg_panel` 会给出持有者进程的面板地址；持有端口的进程退出后，几秒内会有另一个进程接管。
- 每个会话各有自己的「当前组」（一个会话一个进程）；新会话从第一个组开始，用 `wg_use` 切，或在单次调用里带 `group`。
- 配对码跨进程可验：活码的 sha256 哈希落 `<STATE_DIR>/pair-code.json`（明文码永不落盘），所以同实例的另一会话进程也能发码、验码。

**DSH 多会话**

- DSH 一个进程一个插件实例；插件用宿主传来的调用方会话 id 当调用域——**每个 DSH 会话各有自己的当前组**，互不串组。

**面板**

- 地址形如 `http://127.0.0.1:<端口>/?token=<令牌>`（端口见 §2 的 `LAN_PEER_MCP_PANEL_PORT`）。实例同时在多个组里时，页头出现组切换按钮，也可以直接用 `&group=<组>` 打开某个组；批准/派工/打断/解散作用于**正在看的那个组**，解散确认要输入的是那个组的名字。

**多个身份（M14）**

- 同一个实例里再要一个身份，不用再挂一个服务器：`wg_create` / `wg_join` 带 `identity: "new"`，实例认领一个新槽位、生成全新身份再建组/入组。在**同一个组**里当两个成员就是这么用的：leader 眼里是两个普通成员（两条队列、各自派工复命），本机两个槽位各跑各的心跳。
- `wg_groups` 每行带 `identity`（哪个身份在跑这个组、是否主身份）；`wg_status` 顶层 `identity` 就是所选槽位的身份。同组多身份时，唤醒指令末尾的提示会指明用**槽位键**（`primary` / `g-<n>`）当 `group`——组 id 此时在本机命中两行。
- 带自有身份的槽位不会被普通建组/入组复用（解散/退出后身份文件保留，成为一个闲置身份）；失败的 `identity: "new"` 调用（码错、入组被拒、传输不通）会回滚刚生成的身份、不留闲置身份。

## 7. 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 客户端一接上就报解析错误 | 有东西往 stdout 打了日志 | 本项目已保证不打；若你改过代码，检查 `console.log` |
| `wg_create` 返回 `transport-unavailable` | 占着端口的是**另一个状态目录的实例**（本实例自己的另一个进程占口不再是错误：`wg_status.transport` 会如实回 `listening:true` 并标 `heldBy:"another-process"`，一切照常） | 换 `LAN_PEER_MCP_PORT` 或停掉占口的那个实例，`wg_status.transport.reason` 会写明原因 |
| 同机第二个**实例**起不来 | 抢 7788 | 两个实例各给一个端口（同一实例的多进程共用端口是常态，见 §6） |
| 成员看不到阶段总结 | 它离线时阶段已关闭 | 该成员恢复后**下一次心跳会自动补发**（只补最近一次） |

## 8. 与不同客户端互联的实测经验（多机协作）

典型形态：一台做 leader（派工），其它做 member（干活）。任何挂了本 MCP 的客户端都能入组，但各家的挂载方式与坑不同——以下全部真机实测过（2026-12-10）。

**通用规则（先读这个）**

- 一个 `STATE_DIR` = 一个身份。同机多个客户端：各自独立的 `STATE_DIR` + `LAN_PEER_MCP_PORT=0`。
- **同一状态目录被多个进程共用是 ZCode 的常态，不是错误**：ZCode 每个聊天会话各起一个服务进程，共用身份与端口，只有最先绑上端口的进程持有传输端口与面板（详见 §6）。
- **配对码明文不落盘**；M13 起活码的 sha256 哈希记录落 `<STATE_DIR>/pair-code.json`（0600），所以同一实例的另一个进程（ZCode 的另一会话）也能验码、发码。给已存在的组加新成员：leader 调 `wg_invite_code` 发新码（10 分钟有效）→ 新成员 `wg_join(code, leader的endpoint)` → leader `wg_approve`。0.0.8 及更早的 leader 只能在建组时发一次码，发完就没了。
- 客户端重启后成员的随机端口会变，leader 记的旧端点失效——**不影响任务投递**（成员心跳时主动拉取），只是 leader 主动推送会失败一次。
- 升级版本后必须重启对应客户端：运行中的进程持有旧代码，改盘上的文件不生效。

**ZCode**（实测 0.18+）

- 挂载见 §3。坑：ZCode **不把 env 传给 MCP 子进程**——凡是想用 env 配置的功能（如唤醒）都改用状态目录里的 `wake.json`（热加载，改完几秒生效，不必重启）。
- 唤醒：`<STATE_DIR>/wake.json`，`channel` 选 `cli`（`zcode -p`；可选顶层 `"resume": true` 开启会话续聊——首条开新会话、后续任务自动 `--resume` 接着聊，坏输出/超时/打断后自动重开，correction 重跑保留同会话；默认关）或 `appserver`（长驻 app-server，多任务共用一条会话接着聊）。唤醒起的新会话在 ZCode 桌面端**重启后**才出现在会话列表。
- 坑：换版本必须重启 ZCode。

**Claude Desktop（Cowork / Code 会话）**（实测 Desktop 6.x + claude 2.1.329）

- 挂载见 §3 的 `~/.claude.json`，注意完全退出后再改。
- 唤醒：`<STATE_DIR>/wake.json`，`channel: claude`，`cli` 指 `claude.exe`（原生 exe，唤醒器直接 spawn），`cwd` 决定唤醒会话归入哪个项目。唤醒器会自动剥离 Desktop 注入的 `ANTHROPIC_*` / `CLAUDE_CODE_*` / `CLAUDE_CONFIG_DIR`——不剥的话 headless claude 拿到的是 Desktop 会话的凭据，认证必失败。
- **会话列表**：`-p` 无头会话**不进** Desktop 会话列表（cwd 与工作区相同也不进）。要可见：`claude --bg "<任务>"` 起后台会话 → 跑完 `claude stop <id>` → Desktop 会**自动弹出「Import session」**，点一次导入即可；导入后的会话由 Desktop 托管，后续从 CLI `claude -p "<消息>" --resume <sessionId>` 续聊，Desktop 里跟着显示。

**DSH 桌面版**

- 走插件面：profile `package.json` 加 `lan-peer-mcp: link:<仓库>` + `dsh.profile.bundles` 加 `lan-peer-mcp`，`node_modules/lan-peer-mcp` 建 junction（伴生桥子包再建一条 `lan-peer-mcp-dsh-bridge` → `<仓库>/dsh-bridge`），端口 7789。详见仓库 `cordis.patch.yml`。链接直连仓库 = DSH 侧代码永远与仓库同版，无需复制更新（改完代码重启 DSH 生效）。看板端口**默认系统随机分配**（不与 ZCode 侧面板的 7780 冲突）；插件 config 可选 `panelPort`（数字 0–65535 或 `"off"`，缺省仍随机，非法值回落随机并记一行日志），地址从 DSH 侧 `wg_panel` 工具或 DSH 日志的 `panel: http://…` 行获取。
- 唤醒：`<STATE_DIR>/wake.json`，`channel: dsh` + `dshBridge.bridgeStateFile` 指向伴生桥写的 `<bridge stateDir>/bridge.json`。可选 `dshBridge.workspace`（注入会话的工作区；缺省 = DSH 默认工作区，指定了但路径不存在 → 复命报 `bridge-error`）与 `dshBridge.permission`（会话权限档位；缺省 = `danger-full-access` 完全权限，另一档是 `workspace-write`）。**跨重启续聊**：会话台账 `<STATE_DIR>/dsh-session-ledger.json` 按（工作区，权限档）组合记住注入会话——**DSH 重启后第一条任务自动接上重启前那条会话继续聊**；换工作区/权限会自动开新会话，换回原组合自动续回旧会话；手里的会话真被删了会自愈（清账 + 就地重建一次）。

**任务派发与模型**

- `wg_spawn` 可带 `model`（须在该成员广播的白名单内，否则 leader 直接拒绝、不建任务）；不带则用成员白名单第一条。白名单在成员侧 `wake.json` 的 `models[]` 里配，随心跳广播给 leader。
