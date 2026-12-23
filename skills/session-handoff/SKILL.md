---
name: session-handoff
description: >-
  当长会话触发上下文占用或主会话步数阈值（Stop 收口自动接力或 PreInvocation 跨越危险线），或用户要求“整理当前工作交接并开新对话 / handoff / 阶段接力”时使用。默认 auto 模式下在任务收尾空闲时自动归档、继承模型与分组并开启同项目新对话；ask 模式下通过单独 ask_question 取得确认。
---

# Session Handoff v2.4.5（甜点阈值 `[55, 70, 85]%`、防重复读归档、永久身份标题与角色宪章、稳定空闲延迟归档、排队指令自动转交、Orchestrator 继承与极简待命卡片 SOP）

## 1. 核心原则

- **默认模式 `handoffMode: "auto"`（可全局或按 `projectOverrides` 切 `"ask"` / `"off"`）**：
  - **软阈值免开空窗（默认 `autoStandbyOnSoftStop: false`）**：任务正常收口且空闲（`Stop` Hook、`NO_TOOL_CALL`、`fullyIdle === true`）且上下文处于软阈值区间（`45%..54%`、未跨 `55%` 危险线）时，**零 token 静默跳过自动新开空转 `standby` 窗**，让用户在原窗安心收工或继续追问；如需恢复软阈值自动开 `standby` 窗可设 `autoStandbyOnSoftStop: true`；跨 `55%` 危险线、显式 `ask` 模式或用户手动喊交接时正常触发。
  - **零 token 延后**：`Stop` 会先扫描真实 `transcript.jsonl` 末尾 `64 KB`（覆盖末尾 5 行中文多行待拍板短语、近 3 行非代码问号与 `RequestFeedback`），命中则直接延后并累计 `deferredCount`。
  - **危险阶梯线 `[55, 70, 85]%`（可配范围 `35..98`）+ 后台任务护栏 + 轮内节拍**：`PreInvocation` 经 `scripts/handoff-preinv-fast.sh` 在首步与轮内每 5 次调用检查危险阶梯线（跳过 80% 无关轮内冷启动），无论 `auto_critical` 还是 `ask` 分支均注入**自包含** `call_mcp_tool` 完整参数（无需再读 `SKILL.md` 或 schema）。**后台任务护栏**：若仍有运行中的后台命令或子代理，未达高危档（`<70%`）时先等回调收齐结果再交接；若已 `≥70%` 须立即逃生，先 `manage_task(kill)` 终止会与新窗同目录冲突的构建/测试任务再交接。新窗首屏已完整内联交接归档正文，非查更早轮次原文勿重复 `read_file` 读取归档文件。
  - **连续自动轮数与人工介入归零**：`maxAutoRelayRounds`（默认 `12`，范围 `1..50`）仅统计连续自动触发（`auto_soft`/`auto_critical`）的 `continue` 轮次；`standby` 收口及 `manual`/`ask` 人工介入确认均归零；`PreInvocation` 严格仅在 `thresholdReached === true` 且达轮数上限时才显示保护上限徽章，绝不在新窗 0 步误报 `min_relay_interval_not_met`。
  - **`"ask"` 模式**：仅在无待办业务问题时单独发起 1 次只含交接问题的 `ask_question`；未经确认严禁调用 `create_handoff_conversation`。
- **永久身份标题与多行无损角色宪章（v2.4.4）**：置顶会话自动固化 `anchorTitle`，后续接力标题格式固定为 `<anchorTitle> · 接力#N：<阶段主题>`（不覆写、不重复嵌套）；置顶或命中角色/通道约束模式的根会话自动以 `2400` 字多行无损保存 `roleCharter`，在归档与新窗首屏顶部渲染独立 `## 固定身份与代理宪章` 段（优先级高于阶段任务，且 `resetChain: true` 绝不清空）；原置顶窗在稳定空闲延迟归档时自动 `pinned: false` 避免侧栏残留重复置顶（`reopenConversationId` 自动恢复 `pinned: true`）。
- **原对话硬锁、延迟空闲归档与排队指令自动转交（v2.4.3）**：`create_handoff_conversation` 成功后立即启用 `PreToolUse` 硬锁（仅放行纯只读工具、「仅含 `reopenConversationId`」的解锁调用、向接力链终点/直接目标的 `send_message` 与 Orchestrator 的 `enter_plan_mode`，不含 `prune_handoffs` 与 `exit_plan_mode`），同步仅打 `[已交接] ` 前缀与 `handed-off` 标签；`autoArchiveSource: true` 改为后台轮询直至原窗连续 3 次处于 `RUN_STATE_IDLE` 后再归档，避免交接回合被取消。若原窗在硬锁后收到交接前排队或用户补充的指令，`PreInvocation` 会指示模型立即调用 `send_message` 将原文（含 `@[Quote]` 上下文）无损转交至接力链最新会话；用户明确要求「在原对话继续 / 解锁」时调用 `handoff_configure({ reopenConversationId })`，服务端立即取消待归档定时器、取消归档、恢复标题/标签并附带短暂静默缓冲防同轮回锁。
- **防目标泛化、语义去重红线与高保真无损选项（v2.4.1 强化）**：
  - **1 MB 客观目标锚点 + `@[Quote]` 清洗**：`Stop` 与 `create_handoff_conversation` 预筛扫描真实 `transcript.jsonl` 尾部 `1 MB`，提取首条非交接用户原话（`originRequest`）与近期 4 条修正指令（`recentUserDirectives`，单条 260 字，自动解析引用文本并过滤裸 `@[Quote]`），脱敏后附入锚定区。
  - **精准尾部选项兜底（仅 `standby`）**：仅当 `startMode: "standby"` 时自动提取来源最后一条实质回复的尾部选项/建议/提示段（≤ 800 字，尾保真脱敏）附入归档与新窗 prompt；仅匹配明确选项标题、编号选项、决策问句或显式选项语义粗体项（不再误抓普通状态/运行态汇报）；`continue` 模式不附加旧回复以免毒化执行。
  - **优雅截断 `rootGoal` + `resetChain`**：`extractRootGoalFromSummary` 跳过 `当前阶段 / 状态 / 进度` 易变行，统一 `480` 字符句界收口并修补未闭合 `` ` `` / `**`；若在已有 `standby` 窗口开启全新无关任务，传 `resetChain: true` 重置链级目标与轮数。
  - **新约束优先 + 语义去重**：`pinnedConstraints` 上限 **16 条**，列表前缀清洗保护 `**加粗**` 与 `1.76` 等版本号，统一按句界截断；按「显式传参 > 本轮第 5 节 > 链上既有」顺序合并，并按规范文本、同主题标题（新覆旧）与前缀重合去重，杜绝重复堆叠与过期 worktree 僵尸约束。
  - **分级质量闸门**：`manual` / `ask` / `auto_soft` 首轮拒绝明显空洞总结（`< 220` 字、缺核心节 `1/2/4/6` 或无具体锚点）1 次；重试或 `auto_critical`（首档危险线及以上）降级放行不阻塞逃生。
- **区分 `startMode`（极简待命首屏）**：
  - `startMode: "standby"`：本轮任务**已阶段收口**、无自动续跑项时必传——新窗不调工具不改文件，仅输出 **6–10 行极简首屏卡片**（1–2 句现状收口 + 原样完整保留的全部待选选项/差异/推荐，无选项则 1 句说明可直接收工 + 1 行归档链接）；历史成果明细、运行态与硬红线仅留上下文内化，严禁复读给用户。
  - `startMode: "continue"`：仍有**未完任务 / 无人值守计划**需要新窗立即接续时传。
- **按项目覆写、并行副作用与跨设备同步**：
  - `projectOverrides` 按 `projectId` > 最长 `cwd` 前缀 > 目录名匹配（零 HTTP 复用 SQLite `workspaceUri`）；
  - 本地锁盘后并行执行元数据继承、原窗标记/归档与可选 `cloudSync`（默认关闭，`tokenFile` `0600`，严格隔离 `personal`/`work` 域并跳过 Antigravity 内部 `scratch` 目录）。

## 2. 执行流程

> **单轮直调速查（无需再读 MCP schema 文件）**：
> `call_mcp_tool(ServerName="session-handoff_handoff", ToolName="create_handoff_conversation", Arguments={"title":"简洁主题(勿带接力前缀)","sourceConversationId":"<必填当前会话UUID>","startMode":"standby|continue","triggerReason":"manual|ask|auto_soft|auto_critical","cwd":"<可选工作区路径>","artifactDirectoryPath":"<可选产物目录>","resetChain":false,"summaryMarkdown":"<6段摘要>"})`

1. （可选）调用 `handoff_status` 核实主会话指标、`effectiveConfig`、当前 `relayRound`、`rootGoal`、`originRequestPreview`、`decision` 与 `lastSeenModelName`。
2. 按 **6 段式高密度模板** 提炼上下文（按实际信息量编写，一般 800–2,500 字；简单任务不注水，复杂任务严禁为压缩字数删减待选选项、方案差异、关键参数或 commit/Issue/mem ID）：
   ```markdown
   ## 1. 目标与背景
   - **原始目标**：本任务最初核心目标与验收标准/完成定义（勿被局部子任务覆盖）
   - **当前阶段**：本轮推进到的具体位置与状态

   ## 2. 已完成成果与关键文件
   - 已落地改动、精确绝对路径、commit/PR/Issue ID 及关键配置变更

   ## 3. 真实验证结果
   - 实际跑过的命令、测试及读回结果（明确标注未覆盖边界）

   ## 4. 未完成事项与阻塞点
   - 剩余待办清单（按优先级排序）、已知阻塞，以及**原样保留上轮列给用户的全部待选选项、方案差异/参数与推荐标识**（严禁压缩合并）

   ## 5. 关键约束与避坑
   - 已拍板决策与已否决方案、不可修改项、环境或安全红线

   ## 6. 新会话第一步动作
   - 新会话启动后应立即执行的第一步具体动作（若 standby 则写清供用户选择的下一步选项）
   ```
3. 只调用一次 `create_handoff_conversation`：
   - `title`：简洁主题，**不要自带「接力」前缀**（服务端自动加 `接力#N：`）
   - `summaryMarkdown`：上述 6 段式摘要
   - `sourceConversationId`：当前会话 ID
   - `startMode`：`"standby"` 或 `"continue"`
   - `cwd`：当前工作区绝对路径（可选；省略时自动尝试从 SQLite `workspaceUri` 解析）
   - `triggerReason`：`"auto_soft"` / `"auto_critical"` / `"ask"` / `"manual"`
4. 若返回 `SUMMARY_QUALITY_CHECK_FAILED`，按提示补齐缺失锚点/章节后重试 1 次。工具返回 `HANDOFF_COMPLETE` 后立即停止，回复：
   - `[<title>](conversation://<id>)`（接力轮数 `#N`）
   - `archivePath` 与已继承项目/模型（如 `modelFallbackUsed: true` 或 `cloudSyncResult.synced` 一并注明）

## 3. 常用工具

- `handoff_status`：查看配置、`effectiveConfig`、命中覆写键、主会话 SQLite 指标、接力链、`consecutiveAutoRounds`、`deferredCount`、`midTurnCritCount`、`originRequestPreview`、`resolvedModelPreview`、`lastDeferredReason` 与统一判定 `decision`。
- `handoff_configure`：调整模式、阈值、阶梯危险线、`projectOverrides`、`cloudSync`、保护上限、模型继承与 `snooze`/`mute`/`unmute`/`reopen`。
- `create_handoff_conversation`：分级校验并归档摘要、支持 `resetChain`、锚定 `rootGoal` / 新优先 `pinnedConstraints` / 原话摘录、附带增强 Git 快照与 Artifact 清单、写 `chains.json`、并行继承元数据/标记原窗/可选 `cloudSync` 并开启新对话。
- `list_handoffs`：查看近期交接归档，支持 `projectId` / `rootConversationId` 过滤、`groupByRoot: true` 接力链视图及 `includeCloud: true` 跨设备云端摘要合并。
- `prune_handoffs`：清理过期 markdown 归档、状态文件、死锁目录与孤儿 locked 标记（保留 `chains.json` 链）。
