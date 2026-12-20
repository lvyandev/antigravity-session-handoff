import {
  detectPendingUserDecisionFromTranscript,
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

function allowStop() {
  process.stdout.write('{}');
}

function continueWith(reason) {
  process.stdout.write(JSON.stringify({ decision: 'continue', reason }));
}

function buildAutoStopReason({ conversationId, decision, cwd, artifactDirectoryPath }) {
  const cwdPart = cwd ? `, cwd: "${cwd}"` : '';
  const artPart = artifactDirectoryPath ? `, artifactDirectoryPath: "${artifactDirectoryPath}"` : '';
  return [
    '<session-handoff-auto>',
    `本轮已收尾且空闲，已触发自动阶段交接（${decision.metricShort}；${decision.reasons.join('；')}）。`,
    '执行要求：',
    '1. 若你刚才回复末尾正在向用户提出待拍板的业务问题、补充信息请求，或处于 Plan Mode 待审批状态 → 本轮不要交接，只回复 1 句说明「交接已延后至决策完成后」即结束。',
    '2. 否则立即进入「仅交接」模式（不再改文件/提交/跑命令）：',
    '   - 按 session-handoff Skill 的 6 段式模板提炼高密度上下文（800-1500 字，含精确绝对路径、已验证结果、未完成事项与第一步动作）。',
    `   - 只调用一次 create_handoff_conversation（sourceConversationId: "${conversationId}"${cwdPart}${artPart}, triggerReason: "${decision.triggerKind}"）。`,
    '   - 若本轮任务已全部完结无后续自动执行项，传 startMode: "standby"（避免新窗空转执行）；若仍有未完任务/无人值守计划需新窗立即接续，传 startMode: "continue"。',
    '   - 工具返回 HANDOFF_COMPLETE 后立即停止，仅回复新会话链接、接力轮数与 1 句状态（原对话已锁定）。',
    '</session-handoff-auto>',
  ].join('\n');
}

function buildAskStopReason({ conversationId, decision, config, cwd, artifactDirectoryPath }) {
  const opt1 = '(Recommended) 整理交接并开启同项目新对话';
  const opt2 = `忽略本次（上下文再涨 +${config.contextEscalationPct}% 或 +${config.cooldownSteps} 步后再提醒）`;
  const opt3 = '本会话不再提醒（做完后我再手动喊交接）';
  const blockNote = decision.autoBlockedReason
    ? `（自动接力已保护暂停：${decision.autoBlockedReason}）`
    : '';
  const cwdPart = cwd ? `, cwd: "${cwd}"` : '';
  const artPart = artifactDirectoryPath ? `, artifactDirectoryPath: "${artifactDirectoryPath}"` : '';
  return [
    '<session-handoff-alert>',
    `本轮已收尾且空闲，触发阶段交接提醒${blockNote}（${decision.metricShort}；${decision.reasons.join('；')}）。`,
    '1. 若刚才回复末尾有待用户确认的业务问题或处于 Plan Mode 待审批，不要询问交接，1 句说明延后即结束。',
    '2. 否则单独发起一次只含以下 1 个问题的 ask_question（若无 ask_question 工具则输出 1 行极简询问）：',
    `   - question: "阶段交接提醒（${decision.metricShort}），请选择后续动作："`,
    `   - options: ["${opt1}", "${opt2}", "${opt3}"]`,
    `3. 用户选第 1 项 → 仅调用一次 create_handoff_conversation（sourceConversationId: "${conversationId}"${cwdPart}${artPart}, triggerReason: "ask", startMode: "standby" 或未完任务时 "continue"），返回即停。`,
    `4. 选第 2 项 → 调用 handoff_configure({ snoozeConversationId: "${conversationId}", snoozeSteps: ${config.cooldownSteps} }) 后结束。`,
    `5. 选第 3 项 → 调用 handoff_configure({ muteConversationId: "${conversationId}" }) 后结束。`,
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

  const state = readPendingState(conversationId);
  const trajectorySteps = metrics.matched && Number(metrics.rawStepCount) > 0
    ? Number(metrics.rawStepCount)
    : Number(state?.lastSeenTrajectorySteps || state?.lastAlertTrajectoryStep || 0);
  const lineage = resolveRelayLineage(conversationId, metrics.title || '', config);

  const decision = evaluateHandoffDecision({
    config,
    metrics,
    state,
    snoozeInfo,
    trajectorySteps,
    currentRelayRound: lineage.sourceRelayRound,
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

  if (!decision.shouldTrigger) return allowStop();

  // 自动接力达到轮数上限或间隔不足时：仅在跨入危险阶梯线时转人工询问，其余静默避免反复打断
  if (config.handoffMode === 'auto' && decision.autoBlockedReason && decision.crossedCriticalTier === null) {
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

  const cwd = String(input?.cwd || '').trim();
  const artifactDirectoryPath = String(input?.artifactDirectoryPath || '').trim();
  if (decision.triggerKind === 'auto_soft' || decision.triggerKind === 'auto_critical') {
    return continueWith(buildAutoStopReason({ conversationId, decision, cwd, artifactDirectoryPath }));
  }
  return continueWith(buildAskStopReason({ conversationId, decision, config, cwd, artifactDirectoryPath }));
}

main().catch(() => {
  process.stdout.write('{}');
});
