---
name: session-handoff
description: >-
  当长会话触发上下文占用、步数或估算费用阈值，或用户要求“整理当前工作交接并开新对话 / handoff / 阶段接力”时使用。先核实实时状态并通过原生 pop-select（ask_question）取得用户确认，再归档交接摘要并通过 ConversationService 开启同项目新对话。
---

# Session Handoff（阶段交接与开新窗 SOP）

## 1. 核心原则（必须遵守）

- **交接请求必须单独出现且原任务已完结（v1.2.0 硬性规则）**：收到 `PreInvocation` Hook 注入的 `<session-handoff-alert>` 时，先完成本轮任务并输出纯净答复（正文不得出现任何交接提醒文字）。仅当「本轮任务已全部执行完毕、没有剩余计划步骤、没有任何待用户确认的业务问题、不处于 Plan Mode 待审批」时，才在本轮**最后一步单独发起一次 `ask_question`，且该次调用只包含交接这一个问题**。**严禁与业务问题合并在同一次 `ask_question` 中**；若本轮需要询问业务决策或任务未完，本轮完全不要提交接，插件会在下一轮自动重新提醒（连续 `3` 次未作答后才进入步数冷却）。仅当宿主无 `ask_question` 工具时，才降级为末尾 1 行极简纯文本询问。
- **作答后只执行对应动作并结束本轮**：选择交接后进入「仅交接」模式——不再改文件/提交/跑命令，只调用一次 `create_handoff_conversation`；工具返回 `directive`（`HANDOFF_COMPLETE`）后立即停止，仅回复新会话链接。选择忽略/免打扰后一句话确认即结束本轮，不得恢复或追加原任务步骤。
- **原对话锁定与幂等**：`create_handoff_conversation` 成功后会记录 `handedOff[sourceConversationId]`；之后原对话每轮都会收到 `<session-handoff-locked>`，必须拒绝继续执行原任务并引导用户前往新对话；仅当用户明确要求在原对话继续时，才调用 `handoff_configure({ reopenConversationId })` 解锁。同一来源重复调用 `create_handoff_conversation` 会直接返回已有新会话（`alreadyHandedOff: true`），并发调用由互斥锁拦截（`HANDOFF_IN_PROGRESS`），绝不会创建两个新对话；确需二次交接须用户明确要求并传 `force: true`。
- **确认门禁（严禁擅自开新窗）**：**未得到用户明确同意前，严禁调用 `create_handoff_conversation`**。
- **暂缓再提醒与免打扰机制**：
  - 用户选择**忽略本次**时，调用 `handoff_configure` 传入 `snoozeConversationId` 与 `snoozeSteps`（默认延后 `60` 次模型调用，多窗口兜底 `180` 步轨迹）；同时受**升级唤醒保护**——若后续上下文相对上次提醒/忽略基线再涨 `+15%`（`contextEscalationPct`）或首次跨过 `80%` 危险线（`criticalContextPct`），仍会提前再次弹窗提醒。
  - 用户选择**本会话不再提醒**时，调用 `handoff_configure` 传入 `muteConversationId`，彻底静默本会话自动提醒，直到用户手动喊交接或调用 `unmuteConversationId`。
- **自动继承项目归属**：调用 `create_handoff_conversation` 时务必传入当前会话的 `sourceConversationId`（可通过环境变量 `ANTIGRAVITY_CONVERSATION_ID` 或 `handoff_status` 获取），服务端会自动从 `GetConversation` 继承原会话的 `projectId` 与 `environmentId`。

## 2. 确认交接后的执行流程

当用户在 `ask_question` 中选择交接（或主动发起交接请求）时：

1. （可选）调用 `handoff_status` 获取当前会话 ID 与精确指标。
2. 按下面 **6 段式精炼交接模板** 提炼本会话核心上下文（控制在 800–1,500 字以内，只保留高密度事实、精确文件路径与已验证结论，不要堆砌原始长日志）：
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
3. 调用 `session-handoff_handoff` 的 `create_handoff_conversation`：
   - `title`：只写简洁的主题（例如：`XXX 模块 Phase 2`），**不要自带「接力」前缀**；服务端会按接力链自动计算轮数并生成 `接力#N：XXX 模块 Phase 2`（轮数前置，侧栏截断时仍可见）
   - `summaryMarkdown`：上述 6 段式结构化摘要
   - `sourceConversationId`：当前会话 ID
   - `archiveSource`：默认 `false`（仅当用户明确要求归档旧对话时传 `true`）
4. 在当前会话向用户回复：
   - 新建会话的可点击链接 `conversationLink`（即 `[<title>](conversation://<id>)`）
   - 本地归档文件路径 `archivePath`
   - 已继承的项目归属（`projectId`）

## 3. 常用工具说明

- `handoff_status`：查看当前阈值、暂缓/免打扰状态、`usage-monitor` 实时指标（含多窗口 `cli-usage` 回查）与会话元数据。
- `handoff_configure`：调整 `contextPctThreshold`（默认 45%）、`stepCountThreshold`（默认 120 步）、`costUsdThreshold`（默认 $15）、`cooldownSteps`（默认 60 步）、`contextEscalationPct`（默认 15%）、`criticalContextPct`（默认 80%）、`defaultModel`（默认 `"pro"`），或设置 `snoozeConversationId` / `muteConversationId` / `unmuteConversationId` / `reopenConversationId`（解除已交接会话的锁定）。
- `create_handoff_conversation`：归档交接摘要并创建同项目新对话。
- `list_handoffs`：查看最近归档的交接记录。
- `prune_handoffs`：清理过期交接归档与状态文件（`create_handoff_conversation` 每次也会自动轮转，默认保留 `30` 天 / 最多 `50` 份，可通过 `handoff_configure` 的 `archiveRetentionDays` 与 `maxArchiveFiles` 调整）。
