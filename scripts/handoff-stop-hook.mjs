import {
  detectPendingUserDecisionFromTranscript,
  evaluateHandoffDecision,
  extractUserGoalContextFromTranscript,
  getConversationMetrics,
  loadConfig,
  readPendingState,
  resolveEffectiveConfig,
  resolveRelayLineage,
  truncateSmartMarkdown,
  writePendingState,
} from '../lib/common.mjs';

async function readStdinAsync() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function allowStop() {
  process.stdout.write('{}');
}

function continueWith(reason) {
  process.stdout.write(JSON.stringify({ decision: 'continue', reason }));
}

function formatGoalAnchorBlock({ anchorTitle, roleCharter, rootGoal, pinnedConstraints, recentUserDirectives }) {
  const lines = [];
  if (anchorTitle) {
    lines.push(`固定身份标题（交接后自动保留，title 仅填本阶段简短进展即可）：${anchorTitle}`);
  }
  if (roleCharter) {
    lines.push(`永久角色宪章（服务端已锁定完整原文跨轮透传，第 5 节仍须保留核心角色与通道红线）：${truncateSmartMarkdown(roleCharter, 360)}`);
  }
  if (rootGoal && (!roleCharter || !roleCharter.includes(rootGoal.slice(0, 60)))) {
    lines.push(`已锚定原始目标（严禁用本轮局部子任务覆盖）：${rootGoal}`);
  }
  if (Array.isArray(pinnedConstraints) && pinnedConstraints.length > 0) {
    lines.push(`跨轮硬性约束（第 5 节必须保留）：${pinnedConstraints.slice(0, 12).join('；')}`);
  }
  if (Array.isArray(recentUserDirectives) && recentUserDirectives.length > 0) {
    lines.push('近期用户修正/补充：');
    for (const d of recentUserDirectives.slice(-3)) {
      lines.push(`  - ${d}`);
    }
  }
  return lines;
}

function buildAutoStopReason({ conversationId, decision, cwd, artifactDirectoryPath, anchorTitle, roleCharter, rootGoal, pinnedConstraints, recentUserDirectives }) {
  const cwdArg = cwd ? `, "cwd": "${cwd}"` : '';
  const artArg = artifactDirectoryPath ? `, "artifactDirectoryPath": "${artifactDirectoryPath}"` : '';
  const anchorLines = formatGoalAnchorBlock({ anchorTitle, roleCharter, rootGoal, pinnedConstraints, recentUserDirectives });
  return [
    '<session-handoff-auto>',
    `本轮已收尾且空闲，已触发自动阶段交接（${decision.metricShort}；${decision.reasons.join('；')}）。`,
    ...anchorLines,
    '执行要求：',
    '1. 若刚才回复末尾正在向用户提出待拍板的业务问题、补充信息请求，或处于 Plan Mode 待审批状态 → 不要交接，仅回复 1 句「交接已延后至决策完成后」即结束。',
    '2. 否则直接单轮进入「仅交接」模式（不再改文件/提交/跑命令；**本指令已自包含完整参数，无需读取 SKILL.md 或 schema 文件**）：',
    '   - 直接调用一次 `call_mcp_tool`：',
    `     ServerName="session-handoff_handoff", ToolName="create_handoff_conversation", Arguments={"title":"简洁主题(勿带接力前缀)","sourceConversationId":"${conversationId}"${cwdArg}${artArg},"triggerReason":"${decision.triggerKind}","startMode":"standby 或 continue","summaryMarkdown":"按实际信息量编写6段摘要（一般800-2500字；简单任务不注水，复杂任务严禁删减待选选项、方案差异、关键参数与Issue/commit/mem ID）"}`,
    '   - `summaryMarkdown` 固定 6 段标题（严禁泛化措辞如「相关文件/继续优化」）：',
    '     `## 1. 目标与背景`（拆出 `原始目标` + 验收标准 与 `当前阶段`）/ `## 2. 已完成成果与关键文件`（完整精确路径与全部 commit/Issue/PR/mem ID）/ `## 3. 真实验证结果`（含全部未覆盖边界）/ `## 4. 未完成事项与阻塞点`（**原样保留上轮列给用户的全部待选选项、方案差异/参数与推荐标识，严禁合并省略**）/ `## 5. 关键约束与避坑`（决策/已否决方案/红线）/ `## 6. 新会话第一步动作`（`standby` 时保留完整待选选项清单）。',
    '   - 本轮任务已阶段收口无后续自动项传 `"standby"`（新窗仅输出极简现状收口与完整待选选项清单后待命）；仍有未完任务/无人值守计划传 `"continue"`。',
    '   - 返回 `HANDOFF_COMPLETE` 后立即停止，仅回复新会话链接、接力轮数与 1 句状态。',
    '</session-handoff-auto>',
  ].join('\n');
}

function buildAskStopReason({ conversationId, decision, config, cwd, artifactDirectoryPath, anchorTitle, roleCharter, rootGoal, pinnedConstraints, recentUserDirectives }) {
  const opt1 = '(Recommended) 整理交接并开启同项目新对话';
  const opt2 = `忽略本次（上下文再涨 +${config.contextEscalationPct}% 或 +${config.cooldownSteps} 步后再提醒）`;
  const opt3 = '本会话不再提醒（做完后我再手动喊交接）';
  const blockNote = decision.autoBlockedReason
    ? `（自动接力已保护暂停：${decision.autoBlockedReason}）`
    : '';
  const cwdArg = cwd ? `, "cwd": "${cwd}"` : '';
  const artArg = artifactDirectoryPath ? `, "artifactDirectoryPath": "${artifactDirectoryPath}"` : '';
  const anchorLines = formatGoalAnchorBlock({ anchorTitle, roleCharter, rootGoal, pinnedConstraints, recentUserDirectives });
  return [
    '<session-handoff-alert>',
    `本轮已收尾且空闲，触发阶段交接提醒${blockNote}（${decision.metricShort}；${decision.reasons.join('；')}）。`,
    ...anchorLines,
    '1. 若刚才回复末尾有待用户确认的业务问题或处于 Plan Mode 待审批，不要询问交接，1 句说明延后即结束。',
    '2. 否则单独发起一次只含以下 1 个问题的 `ask_question`（无 `ask_question` 工具则输出 1 行极简询问）：',
    `   - question: "阶段交接提醒（${decision.metricShort}），请选择后续动作："`,
    `   - options: ["${opt1}", "${opt2}", "${opt3}"]`,
    '   （以下工具参数已自包含，**无需读取 SKILL.md 或 schema 文件**，可直接单轮调用 `call_mcp_tool`）',
    `3. 选第 1 项 → ServerName="session-handoff_handoff", ToolName="create_handoff_conversation", Arguments={"title":"简洁主题(勿带接力前缀)","sourceConversationId":"${conversationId}"${cwdArg}${artArg},"triggerReason":"ask","startMode":"standby 或 continue","summaryMarkdown":"按实际信息量编写6段摘要（一般800-2500字，不注水不删选项/参数/ID）：## 1. 目标与背景[原始目标+当前阶段] / ## 2. 已完成成果与关键文件[含全部commit/Issue/mem ID] / ## 3. 真实验证结果[含未覆盖边界] / ## 4. 未完成事项与阻塞点[原样保留全部待选选项与差异] / ## 5. 关键约束与避坑 / ## 6. 新会话第一步动作"}，返回即停。`,
    `4. 选第 2 项 → ServerName="session-handoff_handoff", ToolName="handoff_configure", Arguments={"snoozeConversationId":"${conversationId}","snoozeSteps":${config.cooldownSteps}} 后结束。`,
    `5. 选第 3 项 → ServerName="session-handoff_handoff", ToolName="handoff_configure", Arguments={"muteConversationId":"${conversationId}"} 后结束。`,
    '未经确认严禁调用 create_handoff_conversation。',
    '</session-handoff-alert>',
  ].join('\n');
}

async function main() {
  const rawText = await readStdinAsync();
  if (!rawText.trim()) return allowStop();

  let input;
  try {
    input = JSON.parse(rawText);
  } catch {
    return allowStop();
  }

  // 循环保护：已经被 Stop Hook 续跑过一轮后绝不再次拦截
  if (input?.continuationActive === true) return allowStop();

  // 仅在正常完成且无后台任务/子代理挂起时触发自动收口
  if (String(input?.terminationReason || '') !== 'NO_TOOL_CALL') return allowStop();
  if (input?.fullyIdle === false) return allowStop();

  const conversationId = String(input?.conversationId || '').trim();
  if (!conversationId) return allowStop();

  const config = loadConfig();
  if (config.handedOff?.[conversationId]?.newConversationId) return allowStop();
  if (!config.enabled || config.handoffMode === 'off') return allowStop();

  const snoozeInfo = config.snoozed?.[conversationId] || null;
  if (snoozeInfo?.muted === true) return allowStop();

  const metrics = await getConversationMetrics(conversationId);
  if (metrics.isSubagent) return allowStop();

  const cwd = String(input?.cwd || '').trim() || metrics.workspacePath || '';
  const { config: effCfg } = resolveEffectiveConfig(config, {
    cwd,
    workspaceUri: metrics.workspaceUri,
  });
  if (!effCfg.enabled || effCfg.handoffMode === 'off') return allowStop();

  const state = readPendingState(conversationId);
  const trajectorySteps = metrics.matched && Number(metrics.rawStepCount) > 0
    ? Number(metrics.rawStepCount)
    : Number(state?.lastSeenTrajectorySteps || state?.lastAlertTrajectoryStep || 0);
  const lineage = resolveRelayLineage(conversationId, metrics.title || '', effCfg);

  const decision = evaluateHandoffDecision({
    config: effCfg,
    metrics,
    state,
    snoozeInfo,
    trajectorySteps,
    currentRelayRound: lineage.sourceRelayRound,
    consecutiveAutoRounds: lineage.consecutiveAutoRounds,
    phase: 'stop',
  });

  if (decision.compactionReset) {
    try {
      writePendingState(conversationId, {
        ...state,
        pendingCount: 0,
        criticalTiersFired: [],
        lastAlertContextPct: metrics.usedPct,
        autoBlockedReason: null,
        lastDeferredReason: null,
      });
    } catch {
      // ignore
    }
    if (!decision.shouldTrigger) return allowStop();
  }

  if (!decision.shouldTrigger) {
    if (decision.softStopSkipped && state?.lastDeferredReason !== 'soft_stop_standby_skipped') {
      try {
        writePendingState(conversationId, {
          ...state,
          lastDeferredReason: 'soft_stop_standby_skipped',
          lastDeferredAt: new Date().toISOString(),
        });
      } catch {
        // ignore
      }
    }
    return allowStop();
  }

  // 仅在刚开新窗且未达最小防乒乓间隔时静默放行；连续轮数达上限时走 ask 模式在软阈值干净询问 1 次（冷却防刷屏）
  if (
    effCfg.handoffMode === 'auto' &&
    decision.autoBlockedReason?.startsWith('min_relay_interval_not_met') &&
    decision.crossedCriticalTier === null
  ) {
    try {
      writePendingState(conversationId, {
        ...state,
        autoBlockedReason: decision.autoBlockedReason,
      });
    } catch {
      // ignore
    }
    return allowStop();
  }

  // 零 token 延后：检查 transcript 末尾是否正在等待用户决策/审批，避免白烧 1 次模型调用
  const transcriptCheck = detectPendingUserDecisionFromTranscript(input?.transcriptPath);
  if (transcriptCheck.pending) {
    try {
      writePendingState(conversationId, {
        ...state,
        lastDeferredReason: transcriptCheck.reason,
        lastDeferredAt: new Date().toISOString(),
        deferredCount: Number(state?.deferredCount || 0) + 1,
      });
    } catch {
      // ignore
    }
    return allowStop();
  }

  try {
    writePendingState(conversationId, {
      ...state,
      pendingCount: decision.nextPendingCount,
      criticalTiersFired: decision.nextCriticalTiersFired,
      lastAlertAt: new Date().toISOString(),
      lastAlertLlmStep: metrics.matched ? metrics.mainStepCount : null,
      lastAlertTrajectoryStep: trajectorySteps,
      lastAlertContextPct: metrics.matched ? metrics.usedPct : null,
      lastTriggerMode: decision.triggerKind,
      autoBlockedReason: decision.autoBlockedReason,
      lastDeferredReason: null,
      reasons: decision.reasons,
    });
  } catch {
    // ignore state persistence failure
  }

  // 零幻觉目标锚点：读取原会话（及根会话，当链级 rootGoal 为空时）真实用户诉求
  const curGoalCtx = extractUserGoalContextFromTranscript(input?.transcriptPath, conversationId);
  let rootGoal = lineage.rootGoal || '';
  if (!rootGoal) {
    if (lineage.rootConversationId && lineage.rootConversationId !== conversationId) {
      rootGoal = extractUserGoalContextFromTranscript('', lineage.rootConversationId).originRequest || '';
    }
    if (!rootGoal) rootGoal = curGoalCtx.originRequest || '';
  }
  const artifactDirectoryPath = String(input?.artifactDirectoryPath || '').trim();
  const promptArgs = {
    conversationId,
    decision,
    config: effCfg,
    cwd,
    artifactDirectoryPath,
    anchorTitle: lineage.anchorTitle,
    roleCharter: lineage.roleCharter,
    rootGoal,
    pinnedConstraints: lineage.pinnedConstraints,
    recentUserDirectives: curGoalCtx.recentUserDirectives,
  };
  if (decision.triggerKind === 'auto_soft' || decision.triggerKind === 'auto_critical') {
    return continueWith(buildAutoStopReason(promptArgs));
  }
  return continueWith(buildAskStopReason(promptArgs));
}

main().catch(() => {
  process.stdout.write('{}');
});
