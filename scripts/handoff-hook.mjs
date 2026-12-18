import {
  loadConfig,
  readPendingState,
  readUsageMonitorSnapshot,
  writePendingState,
} from '../lib/common.mjs';

async function readStdinAsync() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function finiteOrNull(v) {
  return v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null;
}

function emit(systemMessage) {
  process.stdout.write(
    systemMessage
      ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage } }] })
      : '{}'
  );
}

/** 已交接会话：每轮都注入锁定提示，阻止原对话继续执行任务或二次交接 */
function buildLockedMessage(conversationId, info) {
  const t = info.title || info.newConversationId;
  return [
    '<session-handoff-locked>',
    `本会话 (${conversationId}) 已于 ${info.at || '此前'} 交接至新对话 [${t}](conversation://${info.newConversationId})，原对话已锁定。`,
    '执行要求（必须严格遵守）：',
    '1. 严禁继续执行原任务：不修改文件、不提交、不运行命令、不再调用 create_handoff_conversation。',
    '2. 仅用 1-2 句提示用户前往上述新对话继续，然后结束本轮。',
    `3. 仅当用户本条消息明确要求「在原对话继续 / 解除锁定」时，先调用 handoff_configure({ reopenConversationId: "${conversationId}" })，再按用户要求执行。`,
    '</session-handoff-locked>',
  ].join('\n');
}

function formatTriggerReasons({ snap, llmSteps, trajectorySteps, trajectoryThreshold, config, baselineCtx, escalatedByDelta, crossedCritical }) {
  const reasons = [];
  if (snap.matched) {
    if (crossedCritical) {
      reasons.push(`上下文突破危险线 ${snap.usedPct.toFixed(1)}%（≥ ${config.criticalContextPct}%）`);
    } else if (escalatedByDelta && baselineCtx !== null) {
      reasons.push(`上下文较上次提醒再增 +${(snap.usedPct - baselineCtx).toFixed(1)}%（当前 ${snap.usedPct.toFixed(1)}%）`);
    }
    if (snap.usedPct >= config.contextPctThreshold) {
      reasons.push(`上下文占用 ${snap.usedPct.toFixed(1)}%（≥ 阈值 ${config.contextPctThreshold}%）`);
    }
    if (llmSteps !== null && llmSteps >= config.stepCountThreshold) {
      reasons.push(`模型调用 ${llmSteps} 步（≥ 阈值 ${config.stepCountThreshold} 步）`);
    }
    if (snap.sessionCostUsd >= config.costUsdThreshold) {
      reasons.push(`本会话累计估算 $${snap.sessionCostUsd.toFixed(2)}（≥ 阈值 $${config.costUsdThreshold}）`);
    }
  } else if (trajectorySteps >= trajectoryThreshold) {
    reasons.push(`内部轨迹 ${trajectorySteps} 步（≥ 兜底阈值 ${trajectoryThreshold} 步）`);
  }
  return reasons;
}

function buildAlertMessage({ conversationId, reasons, metricShort, config, reaskIndex }) {
  const opt1 = '(Recommended) 整理交接并开启同项目新对话';
  const opt2 = `忽略本次（上下文再涨 +${config.contextEscalationPct}% 或 +${config.cooldownSteps} 步后再提醒）`;
  const opt3 = '本会话不再提醒（做完后我再手动喊交接）';
  return [
    '<session-handoff-alert>',
    `当前会话 (${conversationId}) 已触发阶段交接提醒${reaskIndex > 1 ? `（第 ${reaskIndex} 次，此前尚未作答）` : ''}：${reasons.join('；')}。`,
    `实时指标：${metricShort}。`,
    '执行要求（必须严格遵守，交接请求必须「单独出现」且「原任务已完结」）：',
    '1. 先完成用户本条消息的任务并输出纯净答复，答复正文严禁出现任何交接提醒文字。',
    '2. 仅当同时满足以下全部条件时，才可在本轮「最后一步」询问交接：',
    '   a) 本轮任务已全部执行完毕，没有剩余计划步骤；',
    '   b) 本轮没有任何需要用户确认/选择的业务问题（如是否提交、选方案、补信息）；',
    '   c) 不处于 Plan Mode 待审批状态。',
    '3. 任一条件不满足（例如本轮需要用 ask_question 询问业务决策、或任务还没做完）：本轮完全不要询问、也不要提及交接；插件会在下一轮自动再次提醒。',
    '4. 询问方式：单独发起一次 ask_question，且该次调用只包含这一个问题（严禁与任何业务问题合并在同一次 ask_question 中）：',
    `   - question: "阶段交接提醒（${metricShort}），请选择后续动作："`,
    `   - options: ["${opt1}", "${opt2}", "${opt3}"]`,
    '   仅当运行环境不存在 ask_question 工具时，才降级为答复末尾 1 行极简询问并结束本轮。',
    '5. 用户作答后（只执行对应动作，随即结束本轮，不得恢复或追加任何原任务步骤）：',
    '   - 第 1 项 → 进入「仅交接」模式：不再改文件/提交/跑命令；按 session-handoff Skill 模板整理摘要，只调用一次 create_handoff_conversation（传入 sourceConversationId）；工具返回 directive 后立即停止，仅回复新会话链接。',
    `   - 第 2 项 → 调用 handoff_configure({ snoozeConversationId: "${conversationId}", snoozeSteps: ${config.cooldownSteps} })，一句话确认后结束本轮。`,
    `   - 第 3 项 → 调用 handoff_configure({ muteConversationId: "${conversationId}" })，一句话确认后结束本轮。`,
    '6. 严禁未经用户在上述单独弹窗中选择第 1 项就调用 create_handoff_conversation；同一会话只允许交接一次。',
    '</session-handoff-alert>',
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

  // 仅在每轮用户输入开始时检查（invocationNum === 0），避免同轮工具循环重复注入
  if (Number(input?.invocationNum) !== 0) return emit(null);

  const conversationId = String(input?.conversationId || '').trim();
  if (!conversationId) return emit(null);

  const config = loadConfig();

  // 交接锁优先于开关：即使关闭提醒，已交接的原对话也不应继续执行任务
  const handed = config.handedOff?.[conversationId];
  if (handed?.newConversationId) return emit(buildLockedMessage(conversationId, handed));

  if (!config.enabled) return emit(null);

  const snoozeInfo = config.snoozed?.[conversationId];
  if (snoozeInfo?.muted === true) return emit(null);

  const snap = readUsageMonitorSnapshot(conversationId);
  const initialNumSteps = Number(input?.initialNumSteps ?? 0);
  const trajectorySteps = Number.isFinite(initialNumSteps) ? initialNumSteps : 0;
  const llmSteps = snap.matched && Number.isFinite(snap.stepCount) ? snap.stepCount : null;
  const trajectoryThreshold = config.stepCountThreshold * 3;
  const trajectoryCooldown = config.cooldownSteps * 3;

  const state = readPendingState(conversationId);
  const pendingCount = Number(state?.pendingCount || 0);

  // 上下文基线：取最近一次「暂缓」或「提醒」时的占比
  const snoozeBase = finiteOrNull(snoozeInfo?.baselineContextPct);
  const alertBase = finiteOrNull(state?.lastAlertContextPct);
  const snoozeTs = Date.parse(String(snoozeInfo?.updatedAt || ''));
  const alertTs = Date.parse(String(state?.lastAlertAt || ''));
  let baselineCtx = snoozeBase ?? alertBase;
  if (snoozeBase !== null && alertBase !== null && Number.isFinite(snoozeTs) && Number.isFinite(alertTs)) {
    baselineCtx = alertTs > snoozeTs ? alertBase : snoozeBase;
  }

  const escalatedByDelta = Boolean(
    snap.matched && baselineCtx !== null && snap.usedPct - baselineCtx >= config.contextEscalationPct
  );
  const crossedCritical = Boolean(
    snap.matched && baselineCtx !== null && baselineCtx < config.criticalContextPct && snap.usedPct >= config.criticalContextPct
  );
  const contextEscalated = escalatedByDelta || crossedCritical;

  // 用户已选「忽略本次」：在暂缓窗口内静默（上下文跃升除外）
  const snoozedUntil = Number(snoozeInfo?.untilStep || 0);
  if (snoozedUntil > 0 && !contextEscalated) {
    const suppressed =
      snoozeInfo?.basis === 'trajectory'
        ? trajectorySteps < snoozedUntil
        : llmSteps !== null
          ? llmSteps < snoozedUntil
          : trajectorySteps < snoozedUntil * 3;
    if (suppressed) return emit(null);
  }

  // 未作答的提醒（本轮因业务问题/任务未完而延后）：下一轮继续提醒；
  // 连续 maxUnresolvedReasks 次仍未作答，才进入步数冷却，避免刷屏
  let nextPendingCount = pendingCount + 1;
  if (pendingCount >= config.maxUnresolvedReasks && !contextEscalated) {
    const prevLlm = finiteOrNull(state?.lastAlertLlmStep);
    const prevTraj = finiteOrNull(state?.lastAlertTrajectoryStep);
    if (llmSteps !== null && prevLlm !== null && llmSteps - prevLlm < config.cooldownSteps) return emit(null);
    if ((llmSteps === null || prevLlm === null) && prevTraj !== null && trajectorySteps - prevTraj < trajectoryCooldown) {
      return emit(null);
    }
    nextPendingCount = 1;
  }

  const reasons = formatTriggerReasons({
    snap,
    llmSteps,
    trajectorySteps,
    trajectoryThreshold,
    config,
    baselineCtx,
    escalatedByDelta,
    crossedCritical,
  });
  if (reasons.length === 0) return emit(null);

  try {
    writePendingState(conversationId, {
      ...state,
      pendingCount: nextPendingCount,
      lastAlertAt: new Date().toISOString(),
      lastAlertLlmStep: llmSteps,
      lastAlertTrajectoryStep: trajectorySteps,
      lastAlertContextPct: snap.matched ? snap.usedPct : null,
      reasons,
    });
  } catch {
    // 写入状态失败也不阻塞主流程
  }

  const metricShort = snap.matched
    ? `上下文 ${snap.usedPct.toFixed(1)}% · 模型 ${llmSteps ?? 0} 步 · $${snap.sessionCostUsd.toFixed(2)}`
    : snap.available
      ? `内部轨迹 ${trajectorySteps} 步（快照指向另一窗口，需精确值请先调 handoff_status）`
      : `内部轨迹 ${trajectorySteps} 步（未检测到 usage-monitor 快照）`;

  return emit(
    buildAlertMessage({ conversationId, reasons, metricShort, config, reaskIndex: nextPendingCount })
  );
}

main().catch(() => {
  process.stdout.write('{}');
});
