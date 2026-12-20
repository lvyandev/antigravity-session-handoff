# Session Handoff for Antigravity

Antigravity 2.0 阶段交接与自动接力插件（`PreInvocation` + `Stop` + 极速 `PreToolUse` 三钩子闭环 + Stdio MCP Server + Skill），零外部依赖，开箱即用。

长会话达到阈值时，在任务收尾空闲后自动（或按需弹窗确认）将上下文按 6 段式结构归档到本地 Markdown，透传链级锚定目标与 Artifact 清单，并在同一项目下开启继承模型、分组与标签的新对话，同时对原对话施加硬锁与 `[已交接] ` 侧栏标记。

## v2.1 核心能力

- **默认自动接力（`handoffMode: "auto"`，可切 `"ask"` / `"off"`）**：
  - `Stop` Hook 仅在 `NO_TOOL_CALL`、`fullyIdle === true` 且 `!continuationActive` 时触发；先轻量扫描 `transcriptPath` 末尾 16 KB，若正以待决策问句或 `RequestFeedback` 收尾则**零 token 延后**；
  - 软阈值（主会话上下文 `≥ 55%` 或主会话 `≥ 120` 步）收尾自动交接；
  - 区分 `startMode: "standby"`（仅执行 1 次轻量确认回合，不调工具不改文件）与 `"continue"`（有未完任务/无人值守计划时立即接续）。
- **毫秒级主会话 SQLite 直读（去子代理污染）**：
  - 搭配 `usage-monitor` 时直接只读查询 `trajectory_store.sqlite`（跨 `antigravity` / `antigravity-ide` / `antigravity-cli` 自适应，无子进程超时，Node `< 22` 可回退 `sqlite3` CLI）；
  - 严格隔离主会话 `usedPct` 与 `mainStepCount`，自动跳过 `parentConversationId` 子代理会话；
  - `PreInvocation` 仅在跨越阶梯危险线（默认 `[80, 88, 93]%`）时注入极简 `<session-handoff-critical>`，并通过 `metadata.user_markdown` 渲染零 token 内联状态徽章（接近阈值 / 压缩复位 / 保护上限 / 硬锁定）。
- **极速硬锁、防衰减接力链与侧栏体验**：
  - `PreToolUse` 通过 `locked/<convId>` 标记 + POSIX 快速闸门 `scripts/handoff-pretool-fast.sh`（macOS/Linux 均值 ~53 ms，相比 Node 冷启动 ~209 ms 提速约 4×；Windows `install.ps1` 自动切换 Node）；锁定会话仅放行纯只读工具（不含 `prune_handoffs`）与「仅含 `reopenConversationId`」的解锁调用；
  - 自动接力护栏：`maxAutoRelayRounds`（默认 `5`）与 `minRelayIntervalSteps`（默认 `10`）；解锁 `reopen` 自动附带短暂静默缓冲防同轮回锁并恢复原对话标题/标签；
  - `defaultModel: "inherit"`（实测 `CreateConversation` 直接接受 `gemini-helium-xhigh` 等 `modelName` slug；无效模型 HTTP 400/404/422 平滑回退 `"pro"`）；默认继承 `conversationGroupId`、`tags`、`pinned`、`starred`；
  - `chains.json` 持久化 `rootGoal`、`pinnedConstraints`、`prevArchivePath`（防多轮传话衰减），自动附带 `cwd` 只读 Git 快照与 Artifact 产物清单；`list_handoffs` 支持 `projectId` / `rootConversationId` 过滤与 `groupByRoot: true`；默认 `markSourceTitle: true` 给原对话加 `[已交接] ` 前缀与 `handed-off` 标签。

## 环境要求

- Antigravity 2.0+
- Node.js `>= 18`（仅使用 Node.js 内置模块，无需 `npm install`；`node:sqlite` 直读与测试套件需要 Node.js `>= 22`，低版本自动回退 `sqlite3` CLI）

## 快速安装 / 升级 / 卸载

### macOS / Linux

```bash
git clone https://github.com/lvyandev/antigravity-session-handoff.git
cd antigravity-session-handoff
./install.sh
```

卸载（保留 `~/.gemini/antigravity/plugin_data/session-handoff/` 下的配置与历史归档）：

```bash
./install.sh --uninstall
```

### Windows (PowerShell)

```powershell
git clone https://github.com/lvyandev/antigravity-session-handoff.git
cd antigravity-session-handoff
.\install.ps1
```

卸载（保留 `%USERPROFILE%\.gemini\antigravity\plugin_data\session-handoff\` 下的配置与历史归档）：

```powershell
.\install.ps1 -Uninstall
```

### 启用与更新重载

1. 打开 Antigravity 的 **Customizations / Plugins** 页面，找到 **Session Handoff** 并开启。
2. 后续 `git pull` 再次运行安装脚本升级后，在插件页把 **Session Handoff** 关闭再开启（或重启 Antigravity）以加载新 Hooks 与 MCP Server。

## 单独使用 vs 搭配 `usage-monitor`

本插件不强制依赖第三方插件；搭配 [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor) 可解锁主会话 SQLite 精确指标：

| 能力 | 单独使用本插件 | 搭配 `usage-monitor`（推荐） |
| :--- | :--- | :--- |
| 手动喊「交接 / handoff / 阶段接力」 | 支持 | 支持 |
| 6 段式归档、`chains.json` 与 `接力#N：` | 支持 | 支持 |
| `PreToolUse` 硬锁、幂等与并发锁 | 支持 | 支持 |
| 步数阈值自动接力 / 提醒 | 内部轨迹步数兜底（`3 × stepCountThreshold`，默认 `360`） | 主会话精确步数（排除子代理，默认 `120`） |
| 上下文占比（`55%`）与阶梯危险线（`[80, 88, 93]%`） | 不可用 | 支持（SQLite 直读 + 快照新值合并） |
| 单会话估算费用阈值（默认关闭） | 不可用 | 仅在无子代理污染且开启 `costTriggerEnabled` 时生效 |

## MCP 工具与默认配置

服务名为 `session-handoff_handoff`，提供 5 个工具：

| 工具名 | 用途 |
| :--- | :--- |
| `handoff_status` | 查看配置、护栏、主会话指标、接力链、`resolvedModelPreview`、`lastDeferredReason` 与统一判定 `decision` |
| `handoff_configure` | 切换 `handoffMode` / `userBadgesEnabled` / `markSourceTitle` / 阈值 / 护栏，或 `snooze` / `mute` / `unmute` / `reopen` |
| `create_handoff_conversation` | 校验并归档摘要、透传 `rootGoal` / `pinnedConstraints`、附带 Artifact 与 Git 快照、写 `chains.json` 并建窗 |
| `list_handoffs` | 查看近期归档，支持 `projectId` / `rootConversationId` 过滤与 `groupByRoot: true` 接力链分组视图 |
| `prune_handoffs` | 清理过期 markdown 归档、状态文件、死锁目录与孤儿 `locked/` 标记（保留 `chains.json`） |

核心默认配置（`config.json`）：

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 是否开启自动 Hook |
| `handoffMode` | `"auto"` | `"auto"`（默认自动接力）/ `"ask"`（弹窗确认）/ `"off"` |
| `hardLockOnHandoff` | `true` | 是否启用 `PreToolUse` 硬锁 |
| `userBadgesEnabled` | `true` | 是否在 `PreInvocation` 渲染零 token 内联 UI 状态徽章 |
| `markSourceTitle` | `true` | 交接后是否给原对话标题加 `[已交接] ` 前缀与 `handed-off` 标签 |
| `contextPctThreshold` | `55` | 主会话上下文软阈值（`%`） |
| `stepCountThreshold` | `120` | 主会话步数软阈值（不含子代理） |
| `costUsdThreshold` | `15` | 主会话估算费用阈值（USD） |
| `costTriggerEnabled` | `false` | 是否允许费用阈值触发交接 |
| `criticalContextTiers` | `[80, 88, 93]` | 阶梯危险线（每跨新档打破冷却） |
| `maxAutoRelayRounds` | `5` | 连续自动接力轮数上限（超限降级人工询问） |
| `minRelayIntervalSteps` | `10` | 接力后再次自动接力的最小主步数间隔 |
| `defaultModel` | `"inherit"` | 默认继承原会话模型（无效时平滑回退 `"pro"`） |
| `inheritAnnotations` | `true` | 继承 `conversationGroupId`、`tags`、`pinned`、`starred` |
| `autoArchiveSource` | `false` | 交接后是否自动归档原对话 |

## 数据目录与测试

- **默认数据目录**：`~/.gemini/antigravity/plugin_data/session-handoff/`（Windows 为 `%USERPROFILE%\.gemini\antigravity\plugin_data\session-handoff\`）
  - 包含 `config.json`、`chains.json`、`handoffs/*.md`、`state/`、`locks/`、`locked/`
- **运行测试**（Node.js `>= 22`）：
  ```bash
  node --no-warnings --test tests/session-handoff.test.mjs
  ```

## License

[MIT](./LICENSE)
