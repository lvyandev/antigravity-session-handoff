# Session Handoff for Antigravity

Antigravity 2.0 阶段交接与开新窗插件（`PreInvocation` Hook + Stdio MCP Server + Skill），零外部依赖，开箱即用。

长会话快满或步数过多时，自动在合适时机通过原生弹窗询问是否交接；确认后将工作上下文按 6 段式结构归档到本地 Markdown，并在同一项目下自动开启携带上下文的新对话，同时锁定原对话防止误操作。

## 核心能力

- **阈值提醒与原生弹窗确认（`PreInvocation` Hook + `ask_question`）**：
  - 每轮用户输入开始时（`invocationNum === 0`）检查会话阈值；
  - 仅在本轮任务全部完成、没有待确认业务问题且不处于 Plan Mode 待审批时，作为最后一步单独发起交接弹窗（严禁与业务问题合并）；未满足条件则延后到下一轮自动重提（连续 `3` 次未作答才进入步数冷却）；
  - 选择「忽略本次」后进入冷却窗口；若后续上下文相对基线再涨 `+15%`（`contextEscalationPct`）或首次跨过 `80%` 危险线（`criticalContextPct`），自动提前唤醒；选择「本会话不再提醒」则彻底静默当前会话。
- **同项目自动建窗与接力编号（`session-handoff_handoff` MCP）**：
  - `create_handoff_conversation` 自动继承来源会话的 `projectId` 与 `environmentId`，写入 6 段式归档并通过本地 `ConversationService/CreateConversation` 创建携带完整上下文的新对话；
  - 标题自动剥离多余前缀并前置接力轮数（如 `接力#1：...`、`接力#2：...`），沿交接归档链自动递增，侧栏截断也能一眼看清轮数。
- **原对话锁定、幂等与并发互斥**：
  - 交接成功后自动在 `config.json` 登记 `handedOff` 锁，原对话后续每轮注入 `<session-handoff-locked>` 阻止继续执行原任务（仅当用户明确要求「在原对话继续」时通过 `reopenConversationId` 解锁）；
  - 同来源并发或重复调用受 `mkdir` 原子互斥锁保护并返回同一个已创建对话，绝不重复建窗（明确要求二次交接时传 `force: true`）。
- **自动归档轮转**：每次交接自动清理过期/超量归档与状态文件（默认保留 `30` 天、最多 `50` 份），也可手动调用 `prune_handoffs`。

## 环境要求

- Antigravity 2.0+
- Node.js `>= 18`（仅使用 Node.js 内置模块，无需 `npm install`）

## 快速安装 / 升级 / 卸载

### macOS / Linux

```bash
git clone https://github.com/lvyandev/antigravity-session-handoff.git
cd antigravity-session-handoff
./install.sh
```

卸载（会保留 `~/.gemini/antigravity/plugin_data/session-handoff/` 下的个人配置与历史归档）：

```bash
./install.sh --uninstall
```

### Windows (PowerShell)

```powershell
git clone https://github.com/lvyandev/antigravity-session-handoff.git
cd antigravity-session-handoff
.\install.ps1
```

卸载（会保留 `%USERPROFILE%\.gemini\antigravity\plugin_data\session-handoff\` 下的个人配置与历史归档）：

```powershell
.\install.ps1 -Uninstall
```

### 启用与更新重载

1. 打开 Antigravity 的 **Customizations / Plugins** 页面，找到 **Session Handoff** 并开启。
2. 后续 `git pull` 再次运行安装脚本升级后，在插件页把 **Session Handoff** 关闭再开启一次即可让 MCP Server 加载最新版本。

## 单独使用 vs 搭配 `usage-monitor`

本插件不强制依赖任何第三方插件；如果你同时安装了 [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor)，插件会自动读取其本机快照解锁精确指标：

| 能力 | 单独使用本插件 | 搭配 `usage-monitor`（推荐） |
| :--- | :--- | :--- |
| 手动喊「交接 / handoff / 阶段接力」 | 支持 | 支持 |
| 6 段式本地归档与同项目开新窗 | 支持 | 支持 |
| `接力#N：` 自动轮数编号 | 支持 | 支持 |
| 原对话锁定、幂等与并发互斥 | 支持 | 支持 |
| 步数阈值自动提醒 | 内部轨迹步数兜底（`3 × stepCountThreshold`，默认 `360` 步） | 精确模型调用步数（默认 `120` 步）+ 多窗口 `cli-usage` 回查 |
| 上下文占比阈值（`45%`）与 `+15%` / `80%` 升级唤醒 | 不可用 | 支持 |
| 单会话估算费用阈值（`$15`） | 不可用 | 支持 |

## 常用口令示例

在对话中直接说即可（内置 `session-handoff` Skill 会自动接管）：

- `查看当前会话的阶段交接状态与触发阈值`
- `整理当前工作进度并交接开启新对话`
- `把上下文交接阈值调成 55%，默认用 flash 模型开新窗`
- `清理超过 14 天的交接归档`（或先预览：`dryRun: true`）
- `在原对话继续，解除锁定`

## MCP 工具与默认阈值

安装后 MCP 服务名为 `session-handoff_handoff`，提供 5 个工具：

| 工具名 | 用途 |
| :--- | :--- |
| `handoff_status` | 查看当前阈值配置、暂缓/免打扰/锁定状态、实时指标与 `ConversationService` 会话信息 |
| `handoff_configure` | 修改阈值或设置 `snoozeConversationId` / `muteConversationId` / `unmuteConversationId` / `reopenConversationId` |
| `create_handoff_conversation` | 归档 6 段式摘要并在同项目开启 `接力#N：` 新对话（幂等 + 互斥锁 + 自动锁定原对话） |
| `list_handoffs` | 查看最近本地交接归档列表（`limit`，默认 `10`，上限 `50`） |
| `prune_handoffs` | 按保留天数与数量上限清理过期归档与状态（支持 `dryRun: true` 预览） |

默认配置（存放于 `config.json`，可通过 `handoff_configure` 动态修改）：

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 是否开启自动提醒（不影响已交接会话的锁定注入） |
| `contextPctThreshold` | `45` | 上下文占用提醒阈值（`%`，需 `usage-monitor`） |
| `stepCountThreshold` | `120` | 模型调用步数阈值（无快照时按 `3×` 内部轨迹步数兜底） |
| `costUsdThreshold` | `15` | 单会话估算费用阈值（USD，需 `usage-monitor`） |
| `cooldownSteps` | `60` | 「忽略本次」后的冷却步数（轨迹兜底 `3×`） |
| `contextEscalationPct` | `15` | 提醒/忽略后上下文再涨多少百分点提前唤醒 |
| `criticalContextPct` | `80` | 首次跨过该上下文占比时打破冷却立即提醒 |
| `maxUnresolvedReasks` | `3` | 本轮因业务未完而延后时，最多连续重提次数 |
| `archiveRetentionDays` | `30` | 本地交接归档与状态文件保留天数 |
| `maxArchiveFiles` | `50` | 本地最多保留的交接归档文件数 |
| `defaultModel` | `"pro"` | 新建交接对话的默认模型（支持 `"pro"` / `"flash"` / `"flash_lite"` 或模型 ID） |

## 数据目录与测试

- **默认数据目录**（或宿主注入的 `PLUGIN_DATA` / `SESSION_HANDOFF_DATA_DIR`）：
  - macOS / Linux：`~/.gemini/antigravity/plugin_data/session-handoff/`
  - Windows：`%USERPROFILE%\.gemini\antigravity\plugin_data\session-handoff\`
  - 目录内容：`config.json`（阈值、暂缓、交接锁）、`handoffs/*.md`（交接归档）、`state/`（重提防抖状态）、`locks/`（并发互斥锁）
- **运行端到端测试**：
  ```bash
  node tests/session-handoff.test.mjs
  ```

## License

[MIT](./LICENSE)
