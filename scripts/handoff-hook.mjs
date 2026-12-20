import {
  evaluateHandoffDecision,
  getConversationMetrics,
  loadConfig,
  readPendingState,
  resolveRelayLineage,
  writePendingState,
} from '../lib/common.mjs';

async function readStdinAsync() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function emit(systemMessage) {
  process.stdout.write(
    systemMessage
      ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage } }] })
      : '{}'
  );
}

/** 已交接会话：极简锁定提示（配合 PreToolUse 硬锁） */
function buildLockedMessage(conversationId, info) {
  const t = info.title || info.newConversationId;
  return [
    '<session-handoff-locked>',
    `本会话 (${conversationId}) 已交接至 [${t}](conversation://${info.newConversationId})，原对话已硬锁定。`,
    '严禁继续执行原任务或再次交接，仅用 1-2 句引导用户前往新对话。',
    `仅当用户明确要求「在原对话继续 / 解锁」时，先调用 handoff_configure({ reopenConversationId: "${conversationId}" })。`,
    '</session-handoff-locked>',
  ].join('\n');
}

/** 仅在新跨越危险阶梯线（如 80%/88%/93%）时注入极简紧急提示，避免长文本污染上下文 */
function buildCriticalMessage({ conversationId, decision, cwd }) {
  const cwdHint = cwd ? `, cwd: "${cwd}"` : '';
  if (decision.triggerKind === 'auto_critical') {
    return [
      '<session-handoff-critical>',
      `紧急接力（${decision.metricShort}）：${decision.reasons[0] || '突破危险线'}。`,
      `完成当前最小原子步骤后勿再开新子任务；立即整理 6 段式摘要并调用 create_handoff_conversation（sourceConversationId: "${conversationId}"${cwdHint}, triggerReason: "auto_critical", startMode: "continue" 或已完结时 "standby"），返回链接即停。`,
      '</session-handoff-critical>',
    ].join('\n');
  }
  const blockNote = decision.autoBlockedReason
    ? `（自动接力已保护暂停：${decision.autoBlockedReason}）`
    : '';
  return [
    '<session-handoff-critical>',
    `危险线提醒${blockNote}（${decision.metricShort}）：${decision.reasons[0] || '突破危险线'}。`,
    '完成当前原子步骤后，单独发起一次只含交接问题的 ask_question（立即交接 / 忽略本次 / 本会话不再提醒），未经确认勿自动开新窗。',
    '</session-handoff-critical>',
  ].join('\n');
}

async function main() {
  const rawText = await readStdinAsync();
  if (!rawText.trim()) return emit(null);

  let input;
  try {
    input = JSON.parse(rawText);
  } catch {
    return emit(null);
  }

  // 仅在每轮用户输入开始时运行（invocationNum === 0），避免同轮工具循环重复注入
  if (Number(input?.invocationNum) !== 0) return emit(null);

  const conversationId = String(input?.conversationId || '').trim();
  if (!conversationId) return emit(null);

  const config = loadConfig();

  // 交接锁优先于开关与模式
  const handed = config.handedOff?.[conversationId];
  if (handed?.newConversationId) return emit(buildLockedMessage(conversationId, handed));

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
    return emit(null);
  }

  const snoozeInfo = config.snoozed?.[conversationId] || null;
  if (snoozeInfo?.muted === true) {
    if (modelChanged) persistState({});
    return emit(null);
  }

  const metrics = await getConversationMetrics(conversationId);
  if (metrics.isSubagent) {
    return emit(null);
  }

  const initialNumSteps = Number(input?.initialNumSteps ?? 0);
  const trajectorySteps = Number.isFinite(initialNumSteps) ? initialNumSteps : 0;
  const prevTrajSeen = Number(state?.lastSeenTrajectorySteps || 0);
  const trajChanged = !metrics.matched && trajectorySteps > 0 && Math.abs(trajectorySteps - prevTrajSeen) >= 10;
  const lineage = resolveRelayLineage(conversationId, metrics.title || '', config);

  const decision = evaluateHandoffDecision({
    config,
    metrics,
    state,
    snoozeInfo,
    trajectorySteps,
    currentRelayRound: lineage.sourceRelayRound,
    phase: 'pre',
  });

  if (decision.compactionReset) {
    persistState({
      pendingCount: 0,
      criticalTiersFired: [],
      lastAlertContextPct: metrics.usedPct,
      autoBlockedReason: null,
      ...(trajectorySteps > 0 ? { lastSeenTrajectorySteps: trajectorySteps } : {}),
    });
    if (!decision.shouldTrigger) return emit(null);
  }

  if (!decision.shouldTrigger) {
    if (modelChanged || trajChanged) {
      persistState(trajChanged ? { lastSeenTrajectorySteps: trajectorySteps } : {});
    }
    return emit(null);
  }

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
  });

  const cwd = String(input?.cwd || '').trim();
  return emit(buildCriticalMessage({ conversationId, decision, cwd }));
}

main().catch(() => {
  process.stdout.write('{}');
});
