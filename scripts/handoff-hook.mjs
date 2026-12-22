import {
  evaluateHandoffDecision,
  extractUserGoalContextFromTranscript,
  getConversationMetrics,
  loadConfig,
  readPendingState,
  resolveEffectiveConfig,
  resolveLatestHandoffTarget,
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

function emit(systemMessage = '', userMarkdown = '') {
  if (!systemMessage && !userMarkdown) {
    process.stdout.write('{}');
    return;
  }
  const msgObj = { systemMessage: systemMessage || '' };
  if (userMarkdown) {
    msgObj.metadata = { user_markdown: userMarkdown };
  }
  process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: msgObj }] }));
}

/** 已交接会话：极简锁定提示（支持将排队/补充用户指令原样转交至接力链终点） */
function buildLockedMessage(conversationId, target) {
  const targetId = target.targetConversationId;
  const t = target.title || targetId;
  return [
    '<session-handoff-locked>',
    `本会话 (${conversationId}) 已交接至 [${t}](conversation://${targetId})，原对话已硬锁定。`,
    `严禁在本会话继续执行原任务、改文件、跑命令或再次交接；回复链接必须原样复制 conversation://${targetId}（严禁写成原会话 ID ${conversationId}）。`,
    `1. 若用户明确要求「在原对话继续 / 解锁」，不要转交，先调用 handoff_configure({ reopenConversationId: "${conversationId}" })。`,
    `2. 否则，若收到任何真实用户指令、问题或补充（含交接前排队、交接后才递送的消息），立即调用 send_message 原样无损转交至接力链最新会话：`,
    `   - Recipient: "${targetId}"（原样复制，严禁修改）`,
    `   - Message: 以「[来自交接前原会话 ${conversationId} 的排队/补充用户指令 — 请作为用户最新指示优先处理；若当前处于 standby 待命请立即按用户要求响应]\\n」开头，后接用户消息原文、全部 @[Quote] 上下文与参数（严禁截断或改写）。`,
    '   - 若宿主因 Orchestrator 注入 `[plan review due]` 要求先调 `enter_plan_mode`，先调用 `enter_plan_mode`，随后立即调用 `send_message` 完成转交。',
    `   - 转交成功后仅用 1-2 句确认已原样转交至 [${t}](conversation://${targetId}) 即停；若 send_message 失败，简要说明原因、给出新链接并原样附上用户消息方便复制。`,
    '</session-handoff-locked>',
  ].join('\n');
}

/** 仅在新跨越危险阶梯线（如 80%/88%/93%）时注入极简自包含提示，避免长文本与多轮读 schema */
function buildCriticalMessage({ conversationId, decision, config, cwd, rootGoal, pinnedConstraints, anchorTitle, roleCharter }) {
  const cwdArg = cwd ? `, "cwd": "${cwd}"` : '';
  const anchorLines = [];
  if (anchorTitle) anchorLines.push(`固定身份标题（交接后自动保留，title 仅填本阶段简短进展即可）：${anchorTitle}`);
  if (roleCharter) anchorLines.push(`永久角色宪章（服务端已锁定完整原文跨轮透传，第 5 节仍须保留核心角色与通道红线）：${truncateSmartMarkdown(roleCharter, 360)}`);
  if (rootGoal && (!roleCharter || !roleCharter.includes(rootGoal.slice(0, 60)))) {
    anchorLines.push(`锚定原始目标（勿被子任务覆盖）：${truncateSmartMarkdown(rootGoal, 200)}`);
  }
  if (Array.isArray(pinnedConstraints) && pinnedConstraints.length > 0) {
    const compactConstraints = pinnedConstraints
      .slice(0, 6)
      .map((c) => truncateSmartMarkdown(c, 120));
    anchorLines.push(`跨轮硬约束：${compactConstraints.join('；')}`);
  }
  const highTier = Array.isArray(config?.criticalContextTiers) && config.criticalContextTiers.length > 1
    ? config.criticalContextTiers[1]
    : 88;
  const bgGuardLine =
    `后台任务护栏：若仍有运行中的后台命令或子代理，未达高危档（<${highTier}%）时务必先等全部后台回调收齐结果后再交接（避免旧窗锁后丢结果、新窗同目录撞锁重跑）；若已 ≥${highTier}% 须立即逃生，先 manage_task(kill) 终止会与新窗写盘冲突的构建/测试任务再交接。若本轮刚收到用户补充或插队指令，务必将其原文要求完整写入第 1/4/6 节。`;
  const selfContainedToolCall =
    `ServerName="session-handoff_handoff", ToolName="create_handoff_conversation", Arguments={"title":"简洁主题(无接力前缀)","sourceConversationId":"${conversationId}"${cwdArg},"triggerReason":"${decision.triggerKind === 'auto_critical' ? 'auto_critical' : 'ask'}","startMode":"continue 或已完结时 standby","summaryMarkdown":"6段结构（保留全部关键commit/Issue/mem ID与待选选项，不删关键参数）: ## 1. 目标与背景(原始目标+验收标准+当前阶段) / ## 2. 已完成成果与关键文件 / ## 3. 真实验证结果 / ## 4. 未完成事项与阻塞点(保留待选选项与差异) / ## 5. 关键约束与避坑 / ## 6. 新会话第一步动作"}`;

  if (decision.triggerKind === 'auto_critical') {
    return [
      '<session-handoff-critical>',
      `紧急接力（${decision.metricShort}）：${decision.reasons[0] || '突破危险线'}。`,
      ...anchorLines,
      bgGuardLine,
      '完成当前最小原子步骤后勿再开新子任务；直接单轮调用 call_mcp_tool（本指令已自包含完整参数，无需读取 SKILL.md 或 schema 文件）：',
      `${selfContainedToolCall}。返回 HANDOFF_COMPLETE 后仅回复新链接即停。`,
      '</session-handoff-critical>',
    ].join('\n');
  }
  const blockNote = decision.autoBlockedReason
    ? `（自动接力已保护暂停：${decision.autoBlockedReason}）`
    : '';
  const cooldownSteps = Number(config?.cooldownSteps || 60);
  return [
    '<session-handoff-critical>',
    `危险线提醒${blockNote}（${decision.metricShort}）：${decision.reasons[0] || '突破危险线'}。`,
    ...anchorLines,
    bgGuardLine,
    '完成当前原子步骤后，单独发起一次只含交接问题的 ask_question（立即交接 / 忽略本次 / 本会话不再提醒），未经确认勿自动开新窗。',
    '用户确认后直接单轮调用 call_mcp_tool（本指令已自包含完整参数，**无需读取 SKILL.md 或 schema 文件**）：',
    `- 确认交接 → ${selfContainedToolCall}，返回 HANDOFF_COMPLETE 后仅回复新链接即停。`,
    `- 忽略本次 → ServerName="session-handoff_handoff", ToolName="handoff_configure", Arguments={"snoozeConversationId":"${conversationId}","snoozeSteps":${cooldownSteps}}`,
    `- 不再提醒 → ServerName="session-handoff_handoff", ToolName="handoff_configure", Arguments={"muteConversationId":"${conversationId}"}`,
    '</session-handoff-critical>',
  ].join('\n');
}

async function main() {
  const rawText = await readStdinAsync();
  if (!rawText.trim()) return emit();

  let input;
  try {
    input = JSON.parse(rawText);
  } catch {
    return emit();
  }

  // invocationNum === 0 执行完整流程；轮内每 5 次调用执行一次轻量危险阶梯线检查
  const invNum = Number(input?.invocationNum ?? 0);
  const isTurnStart = invNum === 0;
  const isMidTurnCheck = Number.isInteger(invNum) && invNum > 0 && invNum % 5 === 0;
  if (!isTurnStart && !isMidTurnCheck) return emit();

  const conversationId = String(input?.conversationId || '').trim();
  if (!conversationId) return emit();

  const config = loadConfig();
  const badgesEnabled = config.userBadgesEnabled !== false;

  // 交接锁优先于开关与模式（轮内跳过重复注入，首步与 PreToolUse 已硬拦截）
  const handed = config.handedOff?.[conversationId];
  if (handed?.newConversationId) {
    if (isMidTurnCheck) return emit();
    const target = resolveLatestHandoffTarget(config, conversationId) || {
      directConversationId: handed.newConversationId,
      targetConversationId: handed.newConversationId,
      title: handed.title || handed.newConversationId,
    };
    const t = target.title || target.targetConversationId;
    const badge = badgesEnabled
      ? `> 🔒 **Session Handoff**：原对话已硬锁定；后续排队/补充指令将自动原样转交至 [${t}](conversation://${target.targetConversationId})。`
      : '';
    return emit(buildLockedMessage(conversationId, target), badge);
  }

  const state = readPendingState(conversationId);
  const rawModel = String(input?.modelName || '').trim();
  const seenModel = rawModel && rawModel.toLowerCase() !== 'auto' ? rawModel : '';
  const modelChanged = Boolean(isTurnStart && seenModel && state?.lastSeenModelName !== seenModel);

  const persistState = (patch) => {
    try {
      writePendingState(conversationId, {
        ...state,
        ...(seenModel ? { lastSeenModelName: seenModel } : {}),
        ...patch,
      });
    } catch {
      // 状态写入失败不阻断主流程
    }
  };

  if (!config.enabled || config.handoffMode === 'off') {
    if (modelChanged) persistState({});
    return emit();
  }

  const snoozeInfo = config.snoozed?.[conversationId] || null;
  if (snoozeInfo?.muted === true) {
    if (modelChanged) persistState({});
    return emit();
  }

  const metrics = await getConversationMetrics(conversationId);
  if (metrics.isSubagent) {
    return emit();
  }

  const cwd = String(input?.cwd || '').trim() || metrics.workspacePath || '';
  const { config: effCfg } = resolveEffectiveConfig(config, {
    cwd,
    workspaceUri: metrics.workspaceUri,
  });
  if (!effCfg.enabled || effCfg.handoffMode === 'off') {
    if (modelChanged) persistState({});
    return emit();
  }

  const initialNumSteps = Number(input?.initialNumSteps ?? 0);
  const trajectorySteps = Number.isFinite(initialNumSteps) ? initialNumSteps : 0;
  const prevTrajSeen = Number(state?.lastSeenTrajectorySteps || 0);
  const trajChanged = !metrics.matched && trajectorySteps > 0 && Math.abs(trajectorySteps - prevTrajSeen) >= 10;
  const lineage = resolveRelayLineage(conversationId, metrics.title || '', effCfg);

  const decision = evaluateHandoffDecision({
    config: effCfg,
    metrics,
    state,
    snoozeInfo,
    trajectorySteps,
    currentRelayRound: lineage.sourceRelayRound,
    consecutiveAutoRounds: lineage.consecutiveAutoRounds,
    phase: 'pre',
  });

  // 零 token 用户可见徽章（模型完全不可见，仅在状态跃迁时渲染一次）
  let userBadge = '';
  let nextBadgeKey = String(state?.lastBadgeKey || '');
  if (isTurnStart && effCfg.userBadgesEnabled !== false) {
    if (decision.compactionReset && metrics.usedPct !== null) {
      nextBadgeKey = `compaction:${Math.floor(metrics.usedPct)}`;
      userBadge = `> ♻️ **Session Handoff**：检测到上下文压缩回落（当前 **${metrics.usedPct.toFixed(1)}%**），已自动复位告警计数与阶梯状态。`;
    } else if (
      decision.thresholdReached &&
      decision.autoBlockedReason &&
      decision.autoBlockedReason.startsWith('max_auto_relay_rounds_reached') &&
      effCfg.handoffMode === 'auto'
    ) {
      const bk = 'blocked:max_auto_relay_rounds';
      if (state?.lastBadgeKey !== bk) {
        nextBadgeKey = bk;
        userBadge = `> ⏸️ **Session Handoff**：连续自动接力已达上限（\`${decision.autoBlockedReason}\`），软阈值将询问确认、危险线转人工拍板。`;
      }
    } else if (
      !decision.shouldTrigger &&
      metrics.matched &&
      metrics.usedPct !== null &&
      metrics.usedPct >= effCfg.contextPctThreshold &&
      metrics.usedPct < effCfg.criticalContextTiers[0] &&
      effCfg.handoffMode === 'auto' &&
      effCfg.autoStandbyOnSoftStop !== true
    ) {
      const bk = `soft:${effCfg.contextPctThreshold}`;
      if (state?.lastBadgeKey !== bk) {
        nextBadgeKey = bk;
        userBadge = `> 📊 **Session Handoff**：主会话上下文已达 **${metrics.usedPct.toFixed(1)}%**（达软阈值 ${effCfg.contextPctThreshold}%，收口不自动开空窗；可随时喊「交接」，达 ${effCfg.criticalContextTiers[0]}% 自动接力）。`;
      }
    } else if (
      !decision.shouldTrigger &&
      metrics.matched &&
      metrics.usedPct !== null &&
      metrics.usedPct >= Math.max(40, effCfg.contextPctThreshold - 10) &&
      metrics.usedPct < effCfg.contextPctThreshold
    ) {
      const bk = `approaching:${effCfg.contextPctThreshold}`;
      if (state?.lastBadgeKey !== bk) {
        nextBadgeKey = bk;
        userBadge = `> 📊 **Session Handoff**：主会话上下文已达 **${metrics.usedPct.toFixed(1)}%**（软阈值 ${effCfg.contextPctThreshold}%，模式 \`${effCfg.handoffMode}\`）。`;
      }
    }
  }

  const badgeChanged = nextBadgeKey !== String(state?.lastBadgeKey || '');

  if (decision.compactionReset) {
    persistState({
      pendingCount: 0,
      criticalTiersFired: [],
      lastAlertContextPct: metrics.usedPct,
      autoBlockedReason: null,
      lastDeferredReason: null,
      ...(badgeChanged ? { lastBadgeKey: nextBadgeKey } : {}),
      ...(trajectorySteps > 0 ? { lastSeenTrajectorySteps: trajectorySteps } : {}),
    });
    if (!decision.shouldTrigger) return emit('', userBadge);
  }

  if (!decision.shouldTrigger) {
    if (isTurnStart && (modelChanged || trajChanged || badgeChanged)) {
      persistState({
        ...(trajChanged ? { lastSeenTrajectorySteps: trajectorySteps } : {}),
        ...(badgeChanged ? { lastBadgeKey: nextBadgeKey } : {}),
      });
    }
    return emit('', userBadge);
  }

  const critBadge = effCfg.userBadgesEnabled !== false
    ? `> 🚨 **Session Handoff**：${decision.reasons[0] || '突破危险线'}（${decision.triggerKind === 'auto_critical' ? '本轮原子步完成后自动接力' : '本轮原子步完成后询问确认'}）。`
    : '';
  persistState({
    pendingCount: decision.nextPendingCount,
    criticalTiersFired: decision.nextCriticalTiersFired,
    lastAlertAt: new Date().toISOString(),
    lastAlertLlmStep: metrics.matched ? metrics.mainStepCount : null,
    lastAlertTrajectoryStep: trajectorySteps,
    lastSeenTrajectorySteps: trajectorySteps,
    lastAlertContextPct: metrics.matched ? metrics.usedPct : null,
    lastTriggerMode: decision.triggerKind,
    autoBlockedReason: decision.autoBlockedReason,
    reasons: decision.reasons,
    ...(isMidTurnCheck ? { midTurnCritCount: Number(state?.midTurnCritCount || 0) + 1 } : {}),
    ...(critBadge ? { lastBadgeKey: `crit:${decision.crossedCriticalTier ?? 'delta'}` } : {}),
  });

  let anchoredGoal = lineage.rootGoal || '';
  if (!anchoredGoal) {
    const goalCtx = extractUserGoalContextFromTranscript(input?.transcriptPath, lineage.rootConversationId || conversationId);
    anchoredGoal = goalCtx.originRequest || '';
  }
  return emit(
    buildCriticalMessage({
      conversationId,
      decision,
      config: effCfg,
      cwd,
      rootGoal: anchoredGoal,
      pinnedConstraints: lineage.pinnedConstraints,
      anchorTitle: lineage.anchorTitle,
      roleCharter: lineage.roleCharter,
    }),
    critBadge
  );
}

main().catch(() => {
  process.stdout.write('{}');
});
