# Session Handoff for Antigravity

Antigravity 2.0 阶段交接与自动接力插件（`PreInvocation` + `Stop` + 极速 `PreToolUse` 三钩子闭环 + Stdio MCP Server + Skill），零外部依赖，开箱即用。

长会话达到阈值时，在任务收尾空闲后自动（或按需弹窗确认）将上下文按 6 段式结构归档到本地 Markdown，透传链级锚定目标与 Artifact 清单，并在同一项目下开启继承模型、分组与标签的新对话，同时对原对话施加硬锁与 `[已交接] ` 侧栏标记。

## v2.4.5 核心能力

- **默认自动接力（`handoffMode: "auto"`，可切 `"ask"` / `"off"`）+ 自包含单轮契约**：
  - `Stop` Hook 仅在 `NO_TOOL_CALL`、`fullyIdle === true` 且 `!continuationActive` 时触发；先扫描 `transcript.jsonl` 末尾 `64 KB`（覆盖末尾 5 行中文多行待拍板短语、近 3 行非代码问号与 `RequestFeedback`），命中则**零 token 延后**并累计 `deferredCount`；
  - Hook 内联精确 `call_mcp_tool` 参数契约，无需再读 `SKILL.md` 或 schema 文件，将交接压回单轮；
  - 软阈值（主会话上下文 `≥ 45%` 或主会话 `≥ 120` 步，`minRelayIntervalSteps: 3`）收尾自动交接；默认 `autoStandbyOnSoftStop: false`，在 `45%–54%` 软阈值已正常收口空闲时跳过空转 `standby` 建窗；
  - 区分 `startMode: "standby"`（输出精炼「交接接收卡片」，不调工具不改文件，并重置连续自动轮数）与 `"continue"`（有未完任务/无人值守计划时立即接续）。
- **毫秒级主会话 SQLite 直读 + 双极速 POSIX 闸门**：
  - 搭配 `usage-monitor` 时直接只读查询 `trajectory_store.sqlite`（跨 `antigravity` / `antigravity-ide` / `antigravity-cli` 自适应，无子进程超时，Node `< 22` 可回退 `sqlite3` CLI），解析 `workspaceUri` 供 `projectOverrides` 零 HTTP 匹配；
  - 严格隔离主会话 `usedPct` 与 `mainStepCount`，自动跳过 `parentConversationId` 子代理会话；
  - `PreInvocation` 经 `scripts/handoff-preinv-fast.sh` 在首步与轮内每 5 步检查阶梯危险线（默认 `[55, 70, 85]%`，可配范围 `35..98`），跳过 80% 无关轮内 Node 冷启动，防止单轮长自治任务冲爆上下文；仅在 `thresholdReached === true` 且达连续轮数上限时才显示保护上限徽章（消除新窗 0 步误报 `min_relay_interval_not_met`）；新窗首屏 prompt 明确提示归档正文已内联，勿重复 `read_file` 读取归档文件。
- **极速硬锁、防目标泛化与可选跨设备同步**：
  - `PreToolUse` 通过 `locked/<convId>` 标记 + `scripts/handoff-pretool-fast.sh`（Windows `install.ps1` 自动将两处 `.sh` 闸门切换为 Node）；锁定会话仅放行纯只读工具（不含 `prune_handoffs`）、「仅含 `reopenConversationId`」的解锁调用、向当前接力链终点（及直接目标）的 `send_message` 与 Orchestrator 必经的 `enter_plan_mode`（`exit_plan_mode` 仍拒绝），交接前排队、交接后才递送的用户指令将自动原样无损转交至最新会话；
  - **连续自动轮数与 `resetChain`**：`maxAutoRelayRounds`（默认 `5`）仅统计连续 `continue` 轮次（`standby` 收口归零，新任务可传 `resetChain: true` 重置链）；撞上限时在软阈值优雅发起 1 次 `ask_question`（冷却防刷屏）；
  - **永久固定身份标题与多行无损角色宪章（v2.4.4）**：置顶会话自动固化 `anchorTitle`（标题固定为 `<anchorTitle> · 接力#N：<阶段主题>`，不覆写身份、不嵌套重复）；置顶或命中角色/通道设定（`looksLikeRoleCharter`）的根会话自动以 `2400` 字多行无损保存 `roleCharter`，置顶渲染独立最高优先级 `## 固定身份与代理宪章` 段并跨轮及 `resetChain: true` 永久保留；原置顶窗延迟归档时自动取消旧置顶（`reopenConversationId` 自动恢复）；
  - **1 MB 尾部预筛 + `@[Quote]` 清洗 + 新约束优先**：预筛提取 `originRequest` 与近期修正指令（兼容 `<ADDITIONAL_METADATA>` 引用文本提取）；`pinnedConstraints` 扩容至 16 条且本轮新红线优先；分级质量闸门首轮拦截空洞总结 1 次（重试或 `auto_critical` 放行）；
  - **并行副作用与内部 `scratch` 排除**：本地锁盘后并行执行元数据继承、原窗标记与可选 `cloudSync`（默认关闭，仅从 `0600` `tokenFile` 读凭证，严格隔离 `personal`/`work` 域并跳过 Antigravity 内部 `scratch` 目录）；
  - `defaultModel: "inherit"`（无效模型 HTTP 400/404/422 平滑回退 `"pro"`）；默认继承 `conversationGroupId`、`tags`、`pinned`、`starred`；默认 `markSourceTitle: true` 给原对话加 `[已交接] ` 前缀与 `handed-off` 标签。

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
| 上下文占比（`45%`）与阶梯危险线（`[55, 70, 85]%`） | 不可用 | 支持（SQLite 直读 + 快照新值合并） |
| 单会话估算费用阈值（默认关闭） | 不可用 | 仅在无子代理污染且开启 `costTriggerEnabled` 时生效 |

## MCP 工具与默认配置

服务名为 `session-handoff_handoff`，提供 5 个工具：

| 工具名 | 用途 |
| :--- | :--- |
| `handoff_status` | 查看配置、护栏、主会话指标、接力链、`consecutiveAutoRounds`、`deferredCount`、`midTurnCritCount`、`resolvedModelPreview`、`lastDeferredReason` 与统一判定 `decision` |
| `handoff_configure` | 切换 `handoffMode` / `userBadgesEnabled` / `markSourceTitle` / 阈值 / 护栏 / `projectOverrides` / `cloudSync`，或 `snooze` / `mute` / `unmute` / `reopen` |
| `create_handoff_conversation` | 分级校验并归档摘要、支持 `resetChain`、透传 `rootGoal` / 新优先 `pinnedConstraints`、附带 Artifact 与 Git 快照、写 `chains.json`、并行副作用并建窗 |
| `list_handoffs` | 查看近期归档，支持 `projectId` / `rootConversationId` 过滤、`groupByRoot: true` 接力链视图及 `includeCloud: true` 跨设备云端合并 |
| `prune_handoffs` | 清理过期 markdown 归档、状态文件、死锁目录与孤儿 `locked/` 标记（保留 `chains.json`） |

核心默认配置（`config.json`）：

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 是否开启自动 Hook |
| `handoffMode` | `"auto"` | `"auto"`（默认自动接力）/ `"ask"`（弹窗确认）/ `"off"` |
| `hardLockOnHandoff` | `true` | 是否启用 `PreToolUse` 硬锁 |
| `userBadgesEnabled` | `true` | 是否在 `PreInvocation` 渲染零 token 内联 UI 状态徽章 |
| `markSourceTitle` | `true` | 交接后是否给原对话标题加 `[已交接] ` 前缀与 `handed-off` 标签 |
| `contextPctThreshold` | `45` | 主会话上下文软阈值（`%`） |
| `stepCountThreshold` | `120` | 主会话步数软阈值（不含子代理） |
| `costUsdThreshold` | `15` | 主会话估算费用阈值（USD） |
| `costTriggerEnabled` | `false` | 是否允许费用阈值触发交接 |
| `criticalContextTiers` | `[55, 70, 85]` | 阶梯危险线（每跨新档打破冷却，可配范围 `35..98`） |
| `maxAutoRelayRounds` | `12` | 连续无人值守 `continue` 自动接力轮数上限（`standby` / `manual` / `ask` 归零，超限软阈值转人工询问） |
| `minRelayIntervalSteps` | `3` | 接力后再次自动接力的最小主步数间隔（仅防退化乒乓） |
| `defaultModel` | `"inherit"` | 默认继承原会话模型（支持 Orchestrator 编排器模型识别；无效时平滑回退 `"pro"`） |
| `inheritAnnotations` | `true` | 继承 `conversationGroupId`、`tags`、`pinned`、`starred` |
| `autoArchiveSource` | `true` | 原窗连续 3 次处于 `RUN_STATE_IDLE` 后再延迟归档原对话（原置顶窗自动 `pinned: false`；解锁时自动取消待归档并恢复标题、标签与置顶） |
| `autoStandbyOnSoftStop` | `false` | 软阈值（45%–54%）收口默认跳过空转 `standby` 建窗（跨 55% 危险线、`ask` 模式或手动交接正常触发） |

## 数据目录与测试

- **默认数据目录**：`~/.gemini/antigravity/plugin_data/session-handoff/`（Windows 为 `%USERPROFILE%\.gemini\antigravity\plugin_data\session-handoff\`）
  - 包含 `config.json`、`chains.json`、`handoffs/*.md`、`state/`、`locks/`、`locked/`
- **运行测试**（Node.js `>= 22`）：
  ```bash
  node --no-warnings --test tests/session-handoff.test.mjs
  ```

## License

[MIT](./LICENSE)

## Changelog (v2.4.5)

- **v2.4.5**：调整默认甜点阈值（`contextPctThreshold: 45`、`criticalContextPct: 55`、`criticalContextTiers: [55, 70, 85]`，高危后台任务护栏同步至 `<70%` / `≥70%`）；`normalizeCriticalTiers` 下限由 `60` 降至 `35`（支持 `[45, 60, 75]` 等项目级覆写而不被静默钳制）；修复跨多档跳转时 `nextCriticalTiersFired` 未一并标记低档位（`tier <= crossedCriticalTier`）导致重复告警的 Bug；新窗 prompt 显式提示交接归档正文已内联，勿重复 `read_file` 读取归档文件。

- **v2.4.4**：置顶会话自动固化 `anchorTitle`（标题保持 `<固定身份标题> · 接力#N：<阶段主题>`，不覆写身份、不嵌套重复）；置顶或命中角色/通道绑定设定（`looksLikeRoleCharter`）的根会话以 `2400` 字多行无损保存 `roleCharter`，置顶渲染独立最高优先级 `## 固定身份与代理宪章` 段并将硬红线注入 `pinnedConstraints`，跨所有轮次及 `resetChain: true` 永久保留；修复 `recentUserDirectives` 因 260/360 截断差异重复抄录首轮宪章的 Bug；延迟归档原置顶窗时自动 `{ archived: true, pinned: false }`，`reopenConversationId` 自动恢复 `pinned: true`（`normalizeConfig` 同步持久化 `originalPinned`）。
- **v2.4.3**：`create_handoff_conversation` 取消同步 `archived: true`（杜绝 Antigravity 在原窗运行中直接取消交接回合导致丢链接与弃置排队消息），改为仅同步打 `[已交接] ` 与 `handed-off` 标签并后台轮询直至原窗连续 3 次 `RUN_STATE_IDLE` 后再归档（`reopenConversationId` 立即取消待归档定时器）；新增 `resolveLatestHandoffTarget` 沿 `handedOff` 链追踪终点（防环）；`PreToolUse` 锁定白名单放行向终点/直接目标的 `send_message` 与 Orchestrator 必经的 `enter_plan_mode`（`exit_plan_mode` 仍拒绝），`<session-handoff-locked>` 指导模型将排队/补充用户指令原样无损转交至接力链最新会话。
- **v2.4.2**：直读 Antigravity 原生 `conversations/<id>.db` 的 `USER_INPUT` / `gen_metadata` protobuf `plannerConfig` 精确识别 Orchestrator 编排器配置（`planExecuteConfig.executionModel` 与 `M537`/`M667`/`M681`），交接优先继承 `gemini-pro-orchestrator-neon` / `gemini-pro-orchestrator` / `gemini-pro-orchestrator-argon`（不再因动态路由子步误降级为静态单模型，切回静态模型时尊重最新 `USER_INPUT`），并在 `chains.json` 持久化 `resolvedModel` 与 `projectId` 跨轮透传；`create_handoff_conversation` 将 `sourceConversationId` 纳入必填并在服务端 fail-closed（`MISSING_SOURCE_CONVERSATION_ID`）且在 Hook 参数前置，彻底杜绝遗漏 ID 导致掉到 `outside-of-project`；修复 `loadNodeSqlite()` 并发首调竞态。
- **v2.4.1**：`standby` 首屏瘦身为 6–10 行极简卡片（一句话现状 + 完整保留待选选项 + 归档链接）；默认 `autoStandbyOnSoftStop: false`（55%–79% 软阈值收口免开空窗）与 `autoArchiveSource: true`（单次归档+标记，解锁自动恢复）；无损清洗与语义去重 `pinnedConstraints`；防普通粗体状态列表误命中选项；`PreInvocation` 全分支补齐后台任务护栏与自包含参数；`handoff_configure` 同步瘦身。
- **v2.4.0**：`maxAutoRelayRounds` 默认由 `5` 提至 `12`，且 `consecutiveAutoRounds` 仅累计自动 `continue` 轮次（`standby` / `manual` / `ask` 人工介入自动归零，彻底消除 `(6/5)`）；松绑 `standby` 接收卡片硬配额，要求按实际数量无损保留全部关键 commit/Issue/mem ID、待选选项（编号/差异/参数/推荐标识）与未覆盖边界；仅 `standby` 启用来源末尾选项/提示段定向尾部摘录（≤ 800 字、尾保真脱敏，不污染 `continue`）；弹性摘要字数引导（一般 800–2500 字，不注水不删选项）；`recentUserDirectives` 放宽至 `4 × 260`，约束透传调为 `Stop: 12 / PreInvocation: 6 (≤120字)`。
- **v2.3.1**：`discoverLsEndpoints` 优先匹配 `pid === process.ppid` 的 `daemon/*.json` 宿主 `language_server`（免疫重启跨代 `ANTIGRAVITY_*` env 残留），网络错误/`401`/`403` 自动回退其他存活 `daemon/*.json` 并透出脱敏诊断（零 token）；`envStale` 时忽略残留 `ANTIGRAVITY_CONVERSATION_ID`；`handoff_status` 将双份历史表瘦身为 `handedOffCount`/`snoozedCount` 并暴露 `lsEndpoint`。
