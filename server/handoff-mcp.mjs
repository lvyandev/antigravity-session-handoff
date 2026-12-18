import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireHandoffLock,
  atomicWriteJson,
  callConversationService,
  loadConfig,
  pruneHandoffArchives,
  queryUsageMonitorSessionFallback,
  readJsonSafe,
  readPendingState,
  readUsageMonitorSnapshot,
  resolveHandoffsDir,
  resolvePendingState,
  saveConfig,
} from '../lib/common.mjs';

const STOP_DIRECTIVE =
  'HANDOFF_COMPLETE：原对话已锁定。立即停止本轮——不得再调用任何工具、不得继续执行原任务（不改文件/不提交/不跑命令/不再次交接）；仅用 1-2 句向用户给出新会话链接后结束回复。';

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PLUGIN_MANIFEST_PATH = join(PLUGIN_ROOT, 'plugin.json');

const SUPPORTED_MCP_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_MCP_VERSION = '2025-03-26';

function readServerVersion() {
  const manifest = readJsonSafe(PLUGIN_MANIFEST_PATH, null);
  return typeof manifest?.version === 'string' && manifest.version.trim()
    ? manifest.version.trim()
    : '1.0.0';
}

const TOOLS = [
  {
    name: 'handoff_status',
    description:
      'Inspect current session-handoff thresholds, snooze state, usage-monitor live metrics, and ConversationService metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID to inspect (defaults to ANTIGRAVITY_CONVERSATION_ID or active snapshot).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'handoff_configure',
    description:
      'Update session-handoff thresholds, enable/disable reminders, change defaultModel, or snooze reminders for a conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'Enable or disable PreInvocation handoff reminders.' },
        contextPctThreshold: {
          type: 'number',
          description: 'Context window percentage threshold (10-95).',
        },
        stepCountThreshold: {
          type: 'integer',
          description: 'Conversation step count threshold (10-5000).',
        },
        costUsdThreshold: {
          type: 'number',
          description: 'Session estimated cost threshold in USD (1-1000).',
        },
        cooldownSteps: {
          type: 'integer',
          description: 'Minimum steps between repeated reminders (5-1000).',
        },
        contextEscalationPct: {
          type: 'number',
          description: 'Context percentage increase after ignore/snooze that re-triggers reminder early (5-50, default 15).',
        },
        criticalContextPct: {
          type: 'number',
          description: 'High-water context percentage threshold that breaks cooldown once when crossed (60-98, default 80).',
        },
        archiveRetentionDays: {
          type: 'integer',
          description: 'Number of days to retain local handoff archive files and debounce state (1-365, default 30).',
        },
        maxArchiveFiles: {
          type: 'integer',
          description: 'Maximum number of recent handoff archive files to keep locally (5-500, default 50).',
        },
        defaultModel: {
          type: 'string',
          description: 'Default model alias or ID for new handoff conversations (e.g. "pro", "flash").',
        },
        snoozeConversationId: {
          type: 'string',
          description: 'Conversation ID to snooze reminders for.',
        },
        snoozeSteps: {
          type: 'integer',
          description: 'Number of steps to snooze reminders for (defaults to cooldownSteps).',
        },
        currentSteps: {
          type: 'integer',
          description: 'Optional current step count baseline when snoozing.',
        },
        muteConversationId: {
          type: 'string',
          description: 'Conversation ID to mute automatic reminders for until manually triggered or unmuted.',
        },
        unmuteConversationId: {
          type: 'string',
          description: 'Conversation ID whose mute/snooze state should be cleared.',
        },
        reopenConversationId: {
          type: 'string',
          description: 'Unlock a conversation that was already handed off, ONLY when the user explicitly asks to keep working in the original conversation.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_handoff_conversation',
    description:
      'Archive a structured handoff summary locally and create a new Antigravity conversation in the same project via ConversationService. ONLY call once, after the user explicitly chose handoff in a standalone ask_question. Idempotent per source conversation: a source that was already handed off returns the existing new conversation instead of creating another. After it returns, the source conversation is locked: STOP immediately, call no more tools, only reply with the link.',
    inputSchema: {
      type: 'object',
      required: ['title', 'summaryMarkdown'],
      properties: {
        title: {
          type: 'string',
          description: 'Concise topic title for the new conversation WITHOUT any "接力" prefix; the server automatically prepends the relay round, e.g. "接力#3：<title>".',
        },
        summaryMarkdown: {
          type: 'string',
          description: 'Structured Markdown handoff summary (goal, completed work, verified results, pending items, pitfalls, first next step).',
        },
        sourceConversationId: {
          type: 'string',
          description: 'Source conversation ID to link and inherit projectId/environmentId from.',
        },
        projectId: {
          type: 'string',
          description: 'Explicit projectId override (optional; inherited from source conversation when omitted).',
        },
        environmentId: {
          type: 'string',
          description: 'Explicit environmentId override (requires valid projectId).',
        },
        model: {
          type: 'string',
          description: 'Model tier alias ("pro", "flash", "flash_lite") or model ID.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional tags attached to the new conversation ("handoff" is always included).',
        },
        archiveSource: {
          type: 'boolean',
          description: 'If true, archive the source conversation via UpdateConversation after creating the new one.',
        },
        force: {
          type: 'boolean',
          description: 'Create another handoff even if this source was already handed off (only when the user explicitly asks for a second handoff).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_handoffs',
    description: 'List recent locally archived handoff summaries.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: 'Maximum number of recent handoffs to return (1-50, default 10).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'prune_handoffs',
    description: 'Prune expired or excess local handoff archive files and debounce state according to retention policy.',
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: {
          type: 'boolean',
          description: 'Preview removals without deleting files (default false).',
        },
        retentionDays: {
          type: 'integer',
          description: 'Override retention days (1-365).',
        },
        maxFiles: {
          type: 'integer',
          description: 'Override max kept archive files (5-500).',
        },
      },
      additionalProperties: false,
    },
  },
];

function formatLocalTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function slugifyTitle(title) {
  const clean = String(title || 'handoff')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || 'handoff';
}

function parseHandoffHeader(content) {
  const metaMatch = content.match(/^<!--\s*session-handoff-meta:\s*(\{.*\})\s*-->/m);
  if (metaMatch) {
    try {
      return JSON.parse(metaMatch[1]);
    } catch {
      return {};
    }
  }
  return {};
}

const RELAY_PREFIX_RE =
  /^\s*(?:[\[【(（]?\s*接力\s*(?:#|第|R)?\s*\d*\s*(?:轮|棒)?\s*[\]】)）]?\s*[：:·\-—|]?\s*)+/i;

/** 去掉模型可能自带的「接力：/ 接力#2：/ 接力第3轮：」等前缀，只保留主题 */
export function stripRelayPrefix(title) {
  const raw = String(title || '').trim();
  const stripped = raw.replace(RELAY_PREFIX_RE, '').trim();
  return stripped || raw;
}

export function formatRelayTitle(title, round) {
  return `接力#${round}：${stripRelayPrefix(title)}`;
}

function loadArchiveLineage() {
  const lineage = new Map();
  const dir = resolveHandoffsDir();
  if (!existsSync(dir)) return lineage;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.md')) continue;
    try {
      const head = readFileSync(join(dir, name), 'utf8').slice(0, 4096);
      const meta = parseHandoffHeader(head);
      const newId = String(meta?.newConversationId || '').trim();
      if (!newId) continue;
      const round = Number(meta?.relayRound);
      lineage.set(newId, {
        source: String(meta?.sourceConversationId || '').trim(),
        round: Number.isInteger(round) && round > 0 ? round : null,
      });
    } catch {
      // ignore unreadable archive
    }
  }
  return lineage;
}

/** 计算来源会话自身的接力轮数（原始会话为 0）：优先读配置记录，其次沿归档链回溯，最后解析标题 */
export function resolveSourceRelayRound(sourceConversationId, sourceTitle, config) {
  const sourceId = String(sourceConversationId || '').trim();
  if (sourceId) {
    for (const info of Object.values(config?.handedOff || {})) {
      const r = Number(info?.relayRound);
      if (info?.newConversationId === sourceId && Number.isInteger(r) && r > 0) return r;
    }
    const lineage = loadArchiveLineage();
    const seen = new Set();
    let cur = sourceId;
    let depth = 0;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const entry = lineage.get(cur);
      if (!entry) break;
      if (entry.round) return entry.round + depth;
      depth += 1;
      cur = entry.source;
    }
    if (depth > 0) return depth;
  }
  const m = String(sourceTitle || '').match(/^\s*接力\s*(?:#|第)\s*(\d+)/);
  return m ? Number(m[1]) : 0;
}

async function createHandoffLocked({ args, title: rawTitle, summaryMarkdown, config, sourceConversationId }) {
  let projectId = String(args.projectId || '').trim();
  let environmentId = String(args.environmentId || '').trim();
  const explicitProject = Boolean(projectId);
  let sourceTitle = '';

  if (sourceConversationId) {
    try {
      const srcConv = await callConversationService('GetConversation', {
        conversationId: sourceConversationId,
      });
      const metaProj = String(srcConv?.metadata?.projectId || '').trim();
      const metaEnv = String(srcConv?.metadata?.environmentId || '').trim();
      sourceTitle = String(srcConv?.annotations?.title || srcConv?.state?.summary || '').trim();
      if (!explicitProject && metaProj && metaProj !== 'outside-of-project') {
        projectId = metaProj;
        if (!environmentId && metaEnv) {
          environmentId = metaEnv;
        }
      }
    } catch {
      // 如果来源会话查询失败，允许继续按全局或显式 projectId 创建
    }
  }

  // 接力轮数：来源会话所在轮数 + 1；前置在标题开头，侧栏截断时依然可见
  const relayRound = resolveSourceRelayRound(sourceConversationId, sourceTitle, config) + 1;
  const title = formatRelayTitle(rawTitle, relayRound);

  if (projectId === 'outside-of-project') {
    projectId = '';
    environmentId = '';
  }

  const handoffsDir = resolveHandoffsDir();
  mkdirSync(handoffsDir, { recursive: true });
  const stamp = formatLocalTimestamp();
  const slug = slugifyTitle(title);
  const archiveFilename = `${stamp}-${slug}.md`;
  const archivePath = join(handoffsDir, archiveFilename);

  const createdAt = new Date().toISOString();
  const metaHeader = {
    title,
    createdAt,
    sourceConversationId: sourceConversationId || null,
    sourceTitle: sourceTitle || null,
    projectId: projectId || null,
    environmentId: environmentId || null,
    newConversationId: null,
    relayRound,
  };

  const renderArchive = (meta) =>
    [
      `<!-- session-handoff-meta: ${JSON.stringify(meta)} -->`,
      `# ${title}`,
      '',
      `- **创建时间**: ${meta.createdAt}`,
      ...(meta.sourceConversationId
        ? [`- **来源会话**: [${meta.sourceTitle || meta.sourceConversationId}](conversation://${meta.sourceConversationId})`]
        : []),
      ...(meta.newConversationId
        ? [`- **新会话**: [${title}](conversation://${meta.newConversationId})`]
        : []),
      `- **归属项目**: ${meta.projectId || 'outside-of-project'}`,
      '',
      summaryMarkdown,
      '',
    ].join('\n');

  writeFileSync(archivePath, renderArchive(metaHeader), 'utf8');

  const promptLines = ['# 阶段工作交接上下文', ''];
  if (sourceConversationId) {
    promptLines.push(
      `- **交接来源会话**: [${sourceTitle || sourceConversationId}](conversation://${sourceConversationId})`
    );
  }
  promptLines.push(`- **本地交接归档**: \`${archivePath}\``);
  promptLines.push('', '---', '', summaryMarkdown, '', '---', '');
  promptLines.push(
    '请基于以上交接上下文继续推进后续工作；开始修改前先核对上述关键文件与未完成事项。'
  );

  const tagSet = new Set(['handoff']);
  if (Array.isArray(args.tags)) {
    for (const t of args.tags) {
      const clean = String(t || '').trim();
      if (clean) tagSet.add(clean);
    }
  }

  const createBody = {
    title,
    model: String(args.model || '').trim() || config.defaultModel || 'pro',
    tags: [...tagSet],
    prompt: [{ text: promptLines.join('\n') }],
  };
  if (projectId) {
    createBody.projectId = projectId;
    if (environmentId) {
      createBody.environmentId = environmentId;
    }
  }

  const createdResp = await callConversationService('CreateConversation', createBody);
  const createdConv = createdResp?.conversation || createdResp;
  const newConversationId = String(createdConv?.id || '').trim();
  if (!newConversationId) {
    throw new Error('CreateConversation returned empty conversation ID');
  }

  metaHeader.newConversationId = newConversationId;
  writeFileSync(archivePath, renderArchive(metaHeader), 'utf8');

  // 立即锁定来源会话：后续 Hook 会阻止原对话继续执行任务，重复调用也将幂等返回
  if (sourceConversationId) {
    try {
      saveConfig({
        handedOff: {
          [sourceConversationId]: {
            newConversationId,
            title,
            relayRound,
            archivePath,
            at: new Date().toISOString(),
          },
        },
      });
    } catch {
      // 锁定记录失败不阻断交接结果
    }
    resolvePendingState(sourceConversationId, 'handoff');
  }

  let sourceArchived = false;
  let archiveSourceError = null;
  if (args.archiveSource === true && sourceConversationId) {
    try {
      await callConversationService('UpdateConversation', {
        conversationId: sourceConversationId,
        annotations: { archived: true },
      });
      sourceArchived = true;
    } catch (err) {
      archiveSourceError = err instanceof Error ? err.message : String(err);
    }
  }

  let prunedArchivesCount = 0;
  try {
    const pruneRes = pruneHandoffArchives();
    prunedArchivesCount = pruneRes.removedArchives.length;
  } catch {
    // 忽略自动清理错误，不影响主交接结果
  }

  return {
    conversationId: newConversationId,
    title,
    relayRound,
    conversationLink: `[${title}](conversation://${newConversationId})`,
    projectId: projectId || 'outside-of-project',
    environmentId: environmentId || null,
    archivePath,
    sourceArchived,
    sourceLocked: Boolean(sourceConversationId),
    ...(prunedArchivesCount > 0 ? { prunedArchivesCount } : {}),
    ...(archiveSourceError ? { archiveSourceError } : {}),
    directive: STOP_DIRECTIVE,
  };
}

async function handleToolCall(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

  if (name === 'handoff_status') {
    const config = loadConfig();
    const initialSnap = readUsageMonitorSnapshot('');
    const convId = String(
      args.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || initialSnap.cascadeId || ''
    ).trim();
    let snap = readUsageMonitorSnapshot(convId);
    if (convId && !snap.matched) {
      const fallbackSnap = queryUsageMonitorSessionFallback(convId);
      if (fallbackSnap) snap = fallbackSnap;
    }

    let conversation = null;
    let lsError = null;
    if (convId) {
      try {
        const resp = await callConversationService('GetConversation', { conversationId: convId });
        conversation = {
          id: resp?.id || convId,
          projectId: resp?.metadata?.projectId || '',
          environmentId: resp?.metadata?.environmentId || '',
          title: resp?.annotations?.title || resp?.state?.summary || '',
          runState: resp?.state?.runState || '',
          archived: Boolean(resp?.annotations?.archived),
        };
      } catch (err) {
        lsError = err instanceof Error ? err.message : String(err);
      }
    }

    const triggers = [];
    if (snap.matched && snap.usedPct >= config.contextPctThreshold) {
      triggers.push(`contextPct ${snap.usedPct.toFixed(1)}% >= ${config.contextPctThreshold}%`);
    }
    if (snap.matched && snap.stepCount >= config.stepCountThreshold) {
      triggers.push(`stepCount ${snap.stepCount} >= ${config.stepCountThreshold}`);
    }
    if (snap.matched && snap.sessionCostUsd >= config.costUsdThreshold) {
      triggers.push(`sessionCostUsd $${snap.sessionCostUsd.toFixed(2)} >= $${config.costUsdThreshold}`);
    }

    const snoozeInfo = convId ? config.snoozed?.[convId] || null : null;
    const handedOffInfo = convId ? config.handedOff?.[convId] || null : null;
    const pending = convId ? readPendingState(convId) : {};
    return {
      conversationId: convId || null,
      config,
      snapshot: snap,
      thresholdReached: triggers.length > 0,
      triggeredReasons: triggers,
      snoozedUntilStep: snoozeInfo?.untilStep || null,
      muted: Boolean(snoozeInfo?.muted),
      snoozeInfo,
      handedOff: handedOffInfo,
      pendingReminderCount: Number(pending?.pendingCount || 0),
      conversation,
      lsError,
    };
  }

  if (name === 'handoff_configure') {
    const current = loadConfig();
    const patch = {};
    if (typeof args.enabled === 'boolean') patch.enabled = args.enabled;
    if (args.contextPctThreshold !== undefined) patch.contextPctThreshold = args.contextPctThreshold;
    if (args.stepCountThreshold !== undefined) patch.stepCountThreshold = args.stepCountThreshold;
    if (args.costUsdThreshold !== undefined) patch.costUsdThreshold = args.costUsdThreshold;
    if (args.cooldownSteps !== undefined) patch.cooldownSteps = args.cooldownSteps;
    if (args.contextEscalationPct !== undefined) {
      patch.contextEscalationPct = args.contextEscalationPct;
    }
    if (args.criticalContextPct !== undefined) {
      patch.criticalContextPct = args.criticalContextPct;
    }
    if (args.archiveRetentionDays !== undefined) {
      patch.archiveRetentionDays = args.archiveRetentionDays;
    }
    if (args.maxArchiveFiles !== undefined) {
      patch.maxArchiveFiles = args.maxArchiveFiles;
    }
    if (typeof args.defaultModel === 'string' && args.defaultModel.trim()) {
      patch.defaultModel = args.defaultModel.trim();
    }

    const snoozedPatch = {};
    const unmuteId = String(args.unmuteConversationId || '').trim();
    if (unmuteId) {
      snoozedPatch[unmuteId] = null;
    }

    const snoozeConvId = String(args.snoozeConversationId || '').trim();
    if (snoozeConvId) {
      let snap = readUsageMonitorSnapshot(snoozeConvId);
      if (!snap.matched) {
        const fallbackSnap = queryUsageMonitorSessionFallback(snoozeConvId);
        if (fallbackSnap) snap = fallbackSnap;
      }
      const matched = Boolean(snap.matched && Number.isFinite(snap.stepCount));
      const baseSteps = matched
        ? snap.stepCount
        : Number.isFinite(Number(args.currentSteps))
          ? Number(args.currentSteps)
          : 0;
      const deltaRaw = Number(args.snoozeSteps);
      const delta =
        Number.isFinite(deltaRaw) && deltaRaw >= 5
          ? Math.min(1000, Math.round(deltaRaw))
          : current.cooldownSteps;
      snoozedPatch[snoozeConvId] = {
        muted: false,
        untilStep: Math.round(baseSteps + delta),
        basis: matched ? 'llm' : 'trajectory',
        ...(matched && Number.isFinite(snap.usedPct) ? { baselineContextPct: snap.usedPct } : {}),
        updatedAt: new Date().toISOString(),
      };
    }

    const muteId = String(args.muteConversationId || '').trim();
    if (muteId) {
      snoozedPatch[muteId] = {
        muted: true,
        untilStep: 0,
        updatedAt: new Date().toISOString(),
      };
    }

    if (Object.keys(snoozedPatch).length > 0) {
      patch.snoozed = snoozedPatch;
    }

    const reopenId = String(args.reopenConversationId || '').trim();
    if (reopenId) {
      patch.handedOff = { [reopenId]: null };
    }

    const updated = saveConfig(patch);
    if (snoozeConvId) resolvePendingState(snoozeConvId, 'snooze');
    if (muteId) resolvePendingState(muteId, 'mute');
    if (unmuteId) resolvePendingState(unmuteId, 'unmute');
    if (reopenId) resolvePendingState(reopenId, 'reopen');
    return {
      updated: true,
      config: updated,
    };
  }

  if (name === 'create_handoff_conversation') {
    const title = String(args.title || '').trim();
    const summaryMarkdown = String(args.summaryMarkdown || '').trim();
    if (!title) throw new Error('title is required');
    if (!summaryMarkdown) throw new Error('summaryMarkdown is required');

    const config = loadConfig();
    const sourceConversationId = String(
      args.sourceConversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || ''
    ).trim();

    // 幂等：同一来源会话已交接过则直接返回既有新会话，绝不重复创建
    const existingHandoff = sourceConversationId ? config.handedOff?.[sourceConversationId] : null;
    if (existingHandoff && args.force !== true) {
      const t = existingHandoff.title || existingHandoff.newConversationId;
      return {
        alreadyHandedOff: true,
        conversationId: existingHandoff.newConversationId,
        title: existingHandoff.title || null,
        conversationLink: `[${t}](conversation://${existingHandoff.newConversationId})`,
        archivePath: existingHandoff.archivePath || null,
        handedOffAt: existingHandoff.at || null,
        directive: STOP_DIRECTIVE,
      };
    }

    const releaseLock = acquireHandoffLock(sourceConversationId || 'global');
    try {
      // 双重检查：等锁期间可能已由并发调用完成交接
      const fresh = sourceConversationId ? loadConfig().handedOff?.[sourceConversationId] : null;
      if (fresh && args.force !== true) {
        const t = fresh.title || fresh.newConversationId;
        return {
          alreadyHandedOff: true,
          conversationId: fresh.newConversationId,
          title: fresh.title || null,
          conversationLink: `[${t}](conversation://${fresh.newConversationId})`,
          archivePath: fresh.archivePath || null,
          handedOffAt: fresh.at || null,
          directive: STOP_DIRECTIVE,
        };
      }
      return await createHandoffLocked({ args, title, summaryMarkdown, config, sourceConversationId });
    } finally {
      releaseLock();
    }
  }

  if (name === 'list_handoffs') {
    const rawLimit = Number(args.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.round(rawLimit)) : 10;
    const handoffsDir = resolveHandoffsDir();
    if (!existsSync(handoffsDir)) {
      return { handoffsDir, items: [] };
    }
    const files = readdirSync(handoffsDir)
      .filter((f) => f.endsWith('.md'))
      .sort((a, b) => b.localeCompare(a))
      .slice(0, limit);

    const items = files.map((filename) => {
      const fullPath = join(handoffsDir, filename);
      let content = '';
      try {
        content = readFileSync(fullPath, 'utf8');
      } catch {
        content = '';
      }
      const meta = parseHandoffHeader(content);
      return {
        filename,
        path: fullPath,
        title: meta.title || filename,
        createdAt: meta.createdAt || null,
        sourceConversationId: meta.sourceConversationId || null,
        newConversationId: meta.newConversationId || null,
        projectId: meta.projectId || 'outside-of-project',
      };
    });

    return { handoffsDir, items };
  }

  if (name === 'prune_handoffs') {
    return pruneHandoffArchives({
      dryRun: Boolean(args.dryRun),
      retentionDays: args.retentionDays,
      maxFiles: args.maxFiles,
    });
  }

  throw new Error(`Unknown tool: ${name}`);
}

async function handleJsonRpcMessage(msg, serverVersion) {
  if (!msg || typeof msg !== 'object') return null;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  if (!hasId) {
    return null;
  }
  const id = msg.id;
  const method = String(msg.method || '');

  if (method === 'initialize') {
    const requested = String(msg.params?.protocolVersion || '').trim();
    const protocolVersion = SUPPORTED_MCP_VERSIONS.has(requested)
      ? requested
      : DEFAULT_MCP_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'session-handoff',
          version: serverVersion,
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }

  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: [] } };
  }

  if (method === 'resources/templates/list') {
    return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
  }

  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: [] } };
  }

  if (method === 'tools/call') {
    const toolName = String(msg.params?.name || '').trim();
    const toolArgs = msg.params?.arguments;
    try {
      const data = await handleToolCall(toolName, toolArgs);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          isError: false,
        },
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ error: errMsg }, null, 2) }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}

function startStdioServer() {
  const serverVersion = readServerVersion();
  let framingMode = 'line';
  let rawBuffer = Buffer.alloc(0);
  let processingChain = Promise.resolve();
  let stdinClosed = false;

  const MAX_MCP_HEADER_BYTES = 8 * 1024;
  const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;

  function writeJsonRpcResponse(payload, mode) {
    const serialized = JSON.stringify(payload);
    if (mode === 'lsp') {
      const byteLen = Buffer.byteLength(serialized, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${serialized}`);
    } else {
      process.stdout.write(`${serialized}\n`);
    }
  }

  function enqueueDispatch(parsed, mode) {
    processingChain = processingChain
      .then(async () => {
        if (Array.isArray(parsed)) {
          const out = [];
          for (const item of parsed) {
            const resp = await handleJsonRpcMessage(item, serverVersion);
            if (resp) out.push(resp);
          }
          if (out.length > 0) writeJsonRpcResponse(out, mode);
          return;
        }
        const resp = await handleJsonRpcMessage(parsed, serverVersion);
        if (resp) writeJsonRpcResponse(resp, mode);
      })
      .catch(() => {
        // 避免单个请求异常打断 Stdio 队列
      });
  }

  function drainInputBuffer() {
    while (rawBuffer.length > 0) {
      const preview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(preview.trimStart())) {
        framingMode = 'lsp';
        const sepIdx = rawBuffer.indexOf('\r\n\r\n');
        const lfSepIdx = sepIdx < 0 ? rawBuffer.indexOf('\n\n') : -1;
        const headerEnd = sepIdx >= 0 ? sepIdx : lfSepIdx;
        const sepLen = sepIdx >= 0 ? 4 : 2;
        if (headerEnd < 0) {
          if (rawBuffer.length > MAX_MCP_HEADER_BYTES) rawBuffer = Buffer.alloc(0);
          return;
        }
        if (headerEnd > MAX_MCP_HEADER_BYTES) {
          rawBuffer = rawBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const headerStr = rawBuffer.subarray(0, headerEnd).toString('utf8');
        const lenMatch = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) {
          rawBuffer = rawBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = Number(lenMatch[1]);
        if (!Number.isSafeInteger(contentLen) || contentLen < 0 || contentLen > MAX_MCP_BODY_BYTES) {
          rawBuffer = Buffer.alloc(0);
          return;
        }
        const totalLen = headerEnd + sepLen + contentLen;
        if (rawBuffer.length < totalLen) return;
        const bodyStr = rawBuffer.subarray(headerEnd + sepLen, totalLen).toString('utf8');
        rawBuffer = rawBuffer.subarray(totalLen);
        try {
          enqueueDispatch(JSON.parse(bodyStr), 'lsp');
        } catch {
          // 忽略损坏 JSON 帧
        }
        continue;
      }

      const nlIdx = rawBuffer.indexOf(0x0a);
      if (nlIdx < 0) {
        if (rawBuffer.length > MAX_MCP_BODY_BYTES) rawBuffer = Buffer.alloc(0);
        return;
      }
      if (nlIdx > MAX_MCP_BODY_BYTES) {
        rawBuffer = rawBuffer.subarray(nlIdx + 1);
        continue;
      }
      const lineStr = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
      rawBuffer = rawBuffer.subarray(nlIdx + 1);
      if (!lineStr) continue;
      try {
        enqueueDispatch(JSON.parse(lineStr), framingMode);
      } catch {
        // 忽略非 JSON 行
      }
    }
  }

  function shutdownWhenDrained() {
    if (stdinClosed) return;
    stdinClosed = true;
    void processingChain.finally(() => {
      process.exit(0);
    });
  }

  process.stdin.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawBuffer = rawBuffer.length === 0 ? buf : Buffer.concat([rawBuffer, buf]);
    drainInputBuffer();
  });
  process.stdin.on('end', shutdownWhenDrained);
  process.stdin.on('close', shutdownWhenDrained);
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  process.stdin.resume();
}

startStdioServer();
