import {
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

/** 已交接会话：极简锁定提示（配合 PreToolUse 硬锁） */
function buildLockedMessage(conversationId, info) {
  const t = info.title || info.newConversationId;
  return [
    '<session-handoff-locked>',
    `本会话 (${conversationId}) 已交接至 [${t}](conversation://${info.newConversationId})，原对话已硬锁定。`,
    `严禁继续执行原任务或再次交接，仅用 1-2 句引导用户前往新对话；回复链接必须原样复制 conversation://${info.newConversationId}（严禁写成原会话 ID ${conversationId}）。`,
    `仅当用户明确要求「在原对话继续 / 解锁」时，先调用 handoff_configure({ reopenConversationId: "${conversationId}" })。`,
    '</session-handoff-locked>',
  ].join('\n');
}

/** 仅在新跨越危险阶梯线（如 80%/88%/93%）时注入极简紧急提示，避免长文本污染上下文 */
function buildCriticalMessage({ conversationId, decision, cwd, rootGoal, pinnedConstraints }) {
  const cwdHint = cwd ? `, cwd: "${cwd}"` : '';
  const anchorLines = [];
  if (rootGoal) anchorLines.push(`锚定原始目标（勿被子任务覆盖）：${truncateSmartMarkdown(rootGoal, 200)}`);
  if (Array.isArray(pinnedConstraints) && pinnedConstraints.length > 0) {
    anchorLines.push(`跨轮硬约束：${pinnedConstraints.slice(0, 3).join('；')}`);
  }
  if (decision.triggerKind === 'auto_critical') {
    return [
      '<session-handoff-critical>',
      `紧急接力（${decision.metricShort}）：${decision.reasons[0] || '突破危险线'}。`,
      ...anchorLines,
      `完成当前最小原子步骤后勿再开新子任务；立即整理 6 段式摘要（第 1 节拆出「原始目标」与「当前阶段」，保留精确路径/ID/验收标准/已否决方案）并调用 create_handoff_conversation（sourceConversationId: "${conversationId}"${cwdHint}, triggerReason: "auto_critical", startMode: "continue" 或已完结时 "standby"），返回链接即停。`,
      '</session-handoff-critical>',
    ].join('\n');
  }
  const blockNote = decision.autoBlockedReason
    ? `（自动接力已保护暂停：${decision.autoBlockedReason}）`
    : '';
  return [
    '<session-handoff-critical>',
    `危险线提醒${blockNote}（${decision.metricShort}）：${decision.reasons[0] || '突破危险线'}。`,
    ...anchorLines,
    '完成当前原子步骤后，单独发起一次只含交接问题的 ask_question（立即交接 / 忽略本次 / 本会话不再提醒），未经确认勿自动开新窗。',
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

  // 仅在每轮用户输入开始时运行（invocationNum === 0），避免同轮工具循环重复注入
  if (Number(input?.invocationNum) !== 0) return emit();

  const conversationId = String(input?.conversationId || '').trim();
  if (!conversationId) return emit();

  const config = loadConfig();
  const badgesEnabled = config.userBadgesEnabled !== false;

  // 交接锁优先于开关与模式
  const handed = config.handedOff?.[conversationId];
  if (handed?.newConversationId) {
    const t = handed.title || handed.newConversationId;
    const badge = badgesEnabled
      ? `> 🔒 **Session Handoff**：原对话已硬锁定，请前往 [${t}](conversation://${handed.newConversationId}) 继续。`
      : '';
    return emit(buildLockedMessage(conversationId, handed), badge);
  }

  const state = readPendingState(conversationId);
  const rawModel = String(input?.modelName || '').trim();
  const seenModel = rawModel && rawModel.toLowerCase() !== 'auto' ? rawModel : '';
  const modelChanged = Boolean(seenModel && state?.lastSeenModelName !== seenModel);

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
    phase: 'pre',
  });

  // 零 token 用户可见徽章（模型完全不可见，仅在状态跃迁时渲染一次）
  let userBadge = '';
  let nextBadgeKey = String(state?.lastBadgeKey || '');
  if (effCfg.userBadgesEnabled !== false) {
    if (decision.compactionReset && metrics.usedPct !== null) {
      nextBadgeKey = `compaction:${Math.floor(metrics.usedPct)}`;
      userBadge = `> ♻️ **Session Handoff**：检测到上下文压缩回落（当前 **${metrics.usedPct.toFixed(1)}%**），已自动复位告警计数与阶梯状态。`;
    } else if (decision.autoBlockedReason && effCfg.handoffMode === 'auto') {
      const bk = `blocked:${decision.autoBlockedReason}`;
      if (state?.lastBadgeKey !== bk) {
        nextBadgeKey = bk;
        userBadge = `> ⏸️ **Session Handoff**：已达自动接力保护上限（\`${decision.autoBlockedReason}\`），软阈值将静默、危险线转人工确认。`;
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
    if (modelChanged || trajChanged || badgeChanged) {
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
      cwd,
      rootGoal: anchoredGoal,
      pinnedConstraints: lineage.pinnedConstraints,
    }),
    critBadge
  );
}

main().catch(() => {
  process.stdout.write('{}');
});
