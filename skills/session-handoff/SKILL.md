---
name: session-handoff
description: >-
  当长会话触发上下文占用或主会话步数阈值（Stop 收口自动接力或 PreInvocation 跨越危险线），或用户要求“整理当前工作交接并开新对话 / handoff / 阶段接力”时使用。默认 auto 模式下在任务收尾空闲时自动归档、继承模型与分组并开启同项目新对话；ask 模式下通过单独 ask_question 取得确认。
---

# Session Handoff v2.2（防泛化锚定交接、项目覆写与可选跨设备同步 SOP）

## 1. 核心原则

- **默认模式 `handoffMode: "auto"`（可全局或按 `projectOverrides` 切 `"ask"` / `"off"`）**：
  - 软阈值（主会话上下文 `≥ 55%` 或主会话 `≥ 120` 步，排除子代理）仅在 `Stop` Hook（正常结束且 `fullyIdle === true`）触发，任务途中零打扰。
  - **延后例外**：若本轮末尾正在向用户提出待拍板的业务问题、补充信息请求，或处于 Plan Mode 待审批状态，**不要交接**；`Stop` 会先零 token 扫描真实 `transcript.jsonl`（兼容 `source: "MODEL" / type: "PLANNER_RESPONSE"`）与 `RequestFeedback` 自动延后。
  - **危险阶梯线 `[80, 88, 93]%`**：每跨越新档位突破冷却并在 `PreInvocation` 注入极简 `<session-handoff-critical>`（附带锚定原始目标与跨轮硬约束）；完成当前最小原子步骤后立即收口交接，勿再开新子任务。
  - **`"ask"` 模式**（或达 `maxAutoRelayRounds` 保护上限时）：仅在无待办业务问题时单独发起 1 次只含交接问题的 `ask_question`；未经确认严禁调用 `create_handoff_conversation`。
- **原对话硬锁与防回锁解锁**：`create_handoff_conversation` 成功后立即启用 `PreToolUse` 硬锁（仅放行纯只读工具与「仅含 `reopenConversationId`」的解锁调用，不含 `prune_handoffs`），并给原对话标题加 `[已交接] ` 前缀与 `handed-off` 标签；用户要求「在原对话继续 / 解锁」时调用 `handoff_configure({ reopenConversationId })`，服务端会自动恢复标题/标签并附带短暂静默缓冲防同轮回锁。
- **防目标泛化与防传话衰减（v2.2 核心）**：
  - **客观目标锚点**：`Stop` 与 `create_handoff_conversation` 只读提取真实 `transcript.jsonl` 中的首条非交接用户原话（`originRequest`）与近期 2 条修正指令（`recentUserDirectives`），并经脱敏附入锚定区，禁止用局部子任务覆盖全局原始目标。
  - **优雅截断 `rootGoal` + 第 1 轮即锚定**：`extractRootGoalFromSummary` 跳过 `当前阶段 / 状态 / 进度` 易变行，统一 `480` 字符句界收口并修补未闭合 `` ` `` / `**`；第 1 轮即写入 `chains.json` 与新窗锚定区。
  - **硬约束自动沉淀**：自动合并链上既有 `pinnedConstraints`、显式传参及第 5 节高信号红线（`严禁/禁止/不得/不要/必须/红线/#issue/绝对路径`）。
  - **分级质量闸门**：`manual` / `ask` / `auto_soft` 首轮拒绝明显空洞总结（`< 220` 字、缺核心节 `1/2/4/6` 或无具体锚点）1 次；重试或 `auto_critical`（80%+）降级放行不阻塞逃生。
- **区分 `startMode`（兼顾待命清晰度）**：
  - `startMode: "standby"`：本轮任务**已阶段收口**、无自动续跑项时必传——新窗仍不调工具不改文件，但会输出精炼「**交接接收卡片**」（1 句确认含目标锚点 + 2–4 条剩余待办/可选下一步 + 1–2 条未覆盖边界/硬红线）后等待拍板。
  - `startMode: "continue"`：仍有**未完任务 / 无人值守计划**需要新窗立即接续时传。
- **按项目覆写与可选跨设备摘要同步**：
  - `projectOverrides` 按 `projectId` > 最长 `cwd` 前缀 > 目录名匹配（零 HTTP 复用 SQLite `workspaceUri`）；
  - `cloudSync`（默认关闭，`enabled: false`）：仅从 `0600` `tokenFile` 读凭证（禁存明文），严格区分 `personal` / `work` 域并经脱敏清洗后异步同步至外部 `dev-brain` MCP（失败非阻断）。
- **自动继承**：传入 `sourceConversationId` 与（如已知）`cwd`；服务端自动继承 `projectId`、`environmentId`、模型（`defaultModel: "inherit"`，无效回退 `"pro"`）、`conversationGroupId`、`tags`、`pinned`/`starred`，并自动附带只读 Git 快照（含最多 15 项改动文件与最近 3 条提交）与 Artifact 报告清单。

## 2. 执行流程

1. （可选）调用 `handoff_status` 核实主会话指标、`effectiveConfig`、当前 `relayRound`、`rootGoal`、`originRequestPreview`、`decision` 与 `lastSeenModelName`。
2. 按 **6 段式高密度模板** 提炼上下文（800–1,500 字，严禁泛化措辞如「相关文件/若干测试/继续优化」）：
   ```markdown
   ## 1. 目标与背景
   - **原始目标**：本任务最初核心目标与验收标准/完成定义（勿被局部子任务覆盖）
   - **当前阶段**：本轮推进到的具体位置与状态

   ## 2. 已完成成果与关键文件
   - 已落地改动、精确绝对路径、commit/PR/Issue ID 及关键配置变更

   ## 3. 真实验证结果
   - 实际跑过的命令、测试及读回结果（明确标注未覆盖边界）

   ## 4. 未完成事项与阻塞点
   - 剩余待办清单（按优先级排序）及已知阻塞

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

- `handoff_status`：查看配置、`effectiveConfig`、命中覆写键、主会话 SQLite 指标、接力链、`originRequestPreview`、`resolvedModelPreview`、`lastDeferredReason` 与统一判定 `decision`。
- `handoff_configure`：调整模式、阈值、阶梯危险线、`projectOverrides`、`cloudSync`、保护上限、模型继承与 `snooze`/`mute`/`unmute`/`reopen`。
- `create_handoff_conversation`：分级校验并归档摘要、锚定 `rootGoal` / `pinnedConstraints` / 原话摘录、附带增强 Git 快照与 Artifact 清单、写 `chains.json`、继承元数据、可选异步云端同步并开启新对话。
- `list_handoffs`：查看近期交接归档，支持 `projectId` / `rootConversationId` 过滤、`groupByRoot: true` 接力链视图及 `includeCloud: true` 跨设备云端摘要合并。
- `prune_handoffs`：清理过期 markdown 归档、状态文件、死锁目录与孤儿 locked 标记（保留 `chains.json` 链）。
