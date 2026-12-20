---
name: session-handoff
description: >-
  当长会话触发上下文占用或主会话步数阈值（Stop 收口自动接力或 PreInvocation 跨越危险线），或用户要求“整理当前工作交接并开新对话 / handoff / 阶段接力”时使用。默认 auto 模式下在任务收尾空闲时自动归档、继承模型与分组并开启同项目新对话；ask 模式下通过单独 ask_question 取得确认。
---

# Session Handoff v2.1（自动阶段交接与极速硬锁 SOP）

## 1. 核心原则

- **默认模式 `handoffMode: "auto"`（可切 `"ask"` / `"off"`）**：
  - 软阈值（主会话上下文 `≥ 55%` 或主会话 `≥ 120` 步，排除子代理）仅在 `Stop` Hook（正常结束且 `fullyIdle === true`）触发，任务途中零打扰。
  - **延后例外**：若本轮末尾正在向用户提出待拍板的业务问题、补充信息请求，或处于 Plan Mode 待审批状态，**不要交接**，仅回复 1 句「交接已延后至决策完成后」即结束。
  - **危险阶梯线 `[80, 88, 93]%`**：每跨越新档位突破冷却并在 `PreInvocation` 注入极简 `<session-handoff-critical>`；完成当前最小原子步骤后立即收口交接，勿再开新子任务。
  - **`"ask"` 模式**（或达 `maxAutoRelayRounds` 保护上限时）：仅在无待办业务问题时单独发起 1 次只含交接问题的 `ask_question`；未经确认严禁调用 `create_handoff_conversation`。
- **原对话硬锁与防回锁解锁**：`create_handoff_conversation` 成功后立即启用 `PreToolUse` 硬锁（仅放行纯只读工具与「仅含 `reopenConversationId`」的解锁调用，不含 `prune_handoffs`），并给原对话标题加 `[已交接] ` 前缀与 `handed-off` 标签；用户要求「在原对话继续 / 解锁」时调用 `handoff_configure({ reopenConversationId })`，服务端会自动恢复标题/标签并附带短暂静默缓冲防同轮回锁。
- **零 Token 状态徽章 & 零 Token 延后**：`PreInvocation` 通过 `metadata.user_markdown` 给用户渲染压缩复位/接近阈值/保护暂停徽章（模型不可见）；`Stop` 会轻量检查 `transcriptPath` 末尾，遇待决策问句直接零 token 延后。
- **防衰减接力链与产物附录**：首轮会自动从第 1 节提取 `rootGoal`，后续轮次自动透传 `rootGoal`、`pinnedConstraints` 与 `prevArchivePath`；同时自动扫描本会话 Artifact 顶层 `.md` 报告附入交接包。
- **区分 `startMode`（避免新窗空转）**：
  - `startMode: "standby"`：本轮任务**已全部完结**，无后续自动执行项时必传——新窗只回复 1 句确认接收待命，不调工具不改文件。
  - `startMode: "continue"`：仍有**未完任务 / 无人值守计划**需要新窗立即接续时传。
- **自动继承**：传入 `sourceConversationId` 与（如已知）`cwd`；服务端自动继承 `projectId`、`environmentId`、模型（`defaultModel: "inherit"`，无效时平滑回退 `"pro"`）、`conversationGroupId`、`tags`、`pinned`/`starred`，并自动附带只读 Git 快照。

## 2. 执行流程

1. （可选）调用 `handoff_status` 核实主会话指标、当前 `relayRound`、`decision` 与 `lastSeenModelName`。
2. 按 **6 段式高密度模板** 提炼上下文（800–1,500 字，至少 ≥ 120 字；只写高密度事实、精确绝对路径与已验证结论）：
   ```markdown
   ## 1. 目标与背景
   - 本次任务核心目标与当前所处阶段

   ## 2. 已完成成果与关键文件
   - 已落地改动、关键文件路径（绝对路径）及关键配置变更

   ## 3. 真实验证结果
   - 实际跑过的命令、测试及读回结果（注明未覆盖范围）

   ## 4. 未完成事项与阻塞点
   - 剩余待办清单（按优先级排序）及已知阻塞

   ## 5. 关键约束与避坑
   - 本次踩过的坑、不可修改项、环境或安全红线

   ## 6. 新会话第一步动作
   - 新会话启动后应立即执行的第一步具体动作
   ```
3. 只调用一次 `create_handoff_conversation`：
   - `title`：简洁主题，**不要自带「接力」前缀**（服务端自动加 `接力#N：`）
   - `summaryMarkdown`：上述 6 段式摘要
   - `sourceConversationId`：当前会话 ID
   - `startMode`：`"standby"` 或 `"continue"`
   - `cwd`：当前工作区绝对路径（可选，自动附带只读 Git 快照）
   - `triggerReason`：`"auto_soft"` / `"auto_critical"` / `"ask"` / `"manual"`
4. 工具返回 `HANDOFF_COMPLETE` 后立即停止，回复：
   - `[<title>](conversation://<id>)`（接力轮数 `#N`）
   - `archivePath` 与已继承项目/模型（如 `modelFallbackUsed: true` 一并注明）

## 3. 常用工具

- `handoff_status`：查看模式、阈值、主会话 SQLite 指标、接力链、`resolvedModelPreview`、`lastDeferredReason` 与统一判定 `decision`。
- `handoff_configure`：调整 `handoffMode`（`"auto"|"ask"|"off"`）、`hardLockOnHandoff`、`userBadgesEnabled`、`markSourceTitle`、`contextPctThreshold`（默认 55%）、`stepCountThreshold`（默认 120 主步）、`costTriggerEnabled`（默认 false）、`criticalContextTiers`（默认 `[80, 88, 93]`）、`maxAutoRelayRounds`（默认 5）、`minRelayIntervalSteps`（默认 10）、`defaultModel`（默认 `"inherit"`）、`inheritAnnotations`（默认 true）、`autoArchiveSource`（默认 false），以及 `snoozeConversationId` / `muteConversationId` / `unmuteConversationId` / `reopenConversationId`。
- `create_handoff_conversation`：校验并归档摘要、透传 `rootGoal` / `pinnedConstraints`、自动附带 Artifact 与 Git 快照、写 `chains.json`、继承元数据并开启同项目新对话（`startMode: "standby"` 仅执行 1 次轻量确认回合）。
- `list_handoffs`：查看近期交接归档，支持 `projectId` / `rootConversationId` 过滤与 `groupByRoot: true` 接力链分组视图。
- `prune_handoffs`：清理过期 markdown 归档、状态文件、死锁目录与孤儿 locked 标记（保留 `chains.json` 链）。
