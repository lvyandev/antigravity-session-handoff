import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireHandoffLock,
  callConversationService,
  collectArtifactFiles,
  collectGitSnapshot,
  discoverLsEndpoints,
  evaluateHandoffDecision,
  evaluateSummaryQuality,
  extractActiveWorktreeDirs,
  extractAnchorTitleFromTitle,
  extractCharterConstraints,
  extractLastAssistantOptionsTailFromTranscript,
  extractPinnedConstraintsFromSummary,
  extractRootGoalFromSummary,
  extractUserGoalContextFromTranscript,
  formatRelayTitle,
  getConversationMetrics,
  HANDED_OFF_TITLE_PREFIX,
  loadChains,
  loadConfig,
  looksLikeRoleCharter,
  MAX_ROLE_CHARTER_CHARS,
  MAX_ROOT_GOAL_CHARS,
  mergePinnedConstraints,
  parseHandoffHeader,
  pruneHandoffArchives,
  readConversationConfiguredModel,
  readJsonSafe,
  readPendingState,
  recordChainEntry,
  resolveEffectiveConfig,
  resolveHandoffsDir,
  resolveModelCandidates,
  resolvePendingState,
  resolveRelayLineage,
  saveConfig,
  searchCloudHandoffs,
  stripHandedOffPrefix,
  stripRelayPrefix,
  syncHandoffToCloud,
  truncateMultilineMarkdown,
  truncateSmartMarkdown,
  writePendingState,
} from '../lib/common.mjs';

export { formatRelayTitle, stripRelayPrefix };

const STOP_DIRECTIVE =
  'HANDOFF_COMPLETE：原对话已锁定。立即停止本轮——不得再调用任何工具、不得继续执行原任务（不改文件/不提交/不跑命令/不再次交接）；仅用 1-2 句向用户给出新会话链接后结束回复。';

const pendingArchiveTasks = new Map();

function cancelDeferredSourceArchive(conversationId) {
  const convId = String(conversationId || '').trim();
  if (!convId) return;
  const entry = pendingArchiveTasks.get(convId);
  if (!entry) return;
  entry.cancelled = true;
  if (entry.timer) clearTimeout(entry.timer);
  pendingArchiveTasks.delete(convId);
}

/**
 * 延迟归档原会话：等待原会话连续 N 次处于 RUN_STATE_IDLE 后再归档，
 * 避免 create_handoff_conversation 同步 archived=true 取消运行中回合与排队消息转交。
 */
function scheduleDeferredSourceArchive(sourceConversationId, env = process.env) {
  const convId = String(sourceConversationId || '').trim();
  if (!convId) return false;
  cancelDeferredSourceArchive(convId);

  const pollMs = Math.max(10, Number(env.SESSION_HANDOFF_ARCHIVE_POLL_MS || 3000) || 3000);
  const idleRequired = Math.max(
    1,
    Number(env.SESSION_HANDOFF_ARCHIVE_IDLE_CONSECUTIVE || 3) || 3
  );
  const maxAttempts = Math.max(
    idleRequired,
    Number(env.SESSION_HANDOFF_ARCHIVE_MAX_ATTEMPTS || 30) || 30
  );

  const state = { timer: null, cancelled: false, consecutiveIdle: 0, attempts: 0 };
  pendingArchiveTasks.set(convId, state);

  const cleanup = () => {
    if (pendingArchiveTasks.get(convId) === state) {
      pendingArchiveTasks.delete(convId);
    }
  };

  const scheduleNext = () => {
    if (state.cancelled || state.attempts >= maxAttempts) {
      cleanup();
      return;
    }
    const timer = setTimeout(() => {
      void tick();
    }, pollMs);
    if (typeof timer.unref === 'function') timer.unref();
    state.timer = timer;
  };

  const tick = async () => {
    if (state.cancelled) {
      cleanup();
      return;
    }
    state.attempts += 1;
    try {
      const cfg = loadConfig(env);
      if (!cfg.handedOff?.[convId]?.newConversationId) {
        cleanup();
        return;
      }
      const conv = await callConversationService('GetConversation', { conversationId: convId });
      if (state.cancelled) {
        cleanup();
        return;
      }
      if (conv?.annotations?.archived === true) {
        cleanup();
        return;
      }
      if (conv?.state?.runState === 'RUN_STATE_IDLE') {
        state.consecutiveIdle += 1;
      } else {
        state.consecutiveIdle = 0;
      }
      if (state.consecutiveIdle >= idleRequired) {
        const latestCfg = loadConfig(env);
        const entry = latestCfg.handedOff?.[convId];
        if (!entry?.newConversationId || state.cancelled) {
          cleanup();
          return;
        }
        const archPatch = entry.originalPinned === true ? { archived: true, pinned: false } : { archived: true };
        await callConversationService('UpdateConversation', {
          conversationId: convId,
          annotations: archPatch,
        });
        cleanup();
        return;
      }
    } catch {
      // 瞬时错误按非空闲处理，保留重试机会直至 maxAttempts
      state.consecutiveIdle = 0;
    }
    scheduleNext();
  };

  scheduleNext();
  return true;
}

function normalizeLsHost(addr) {
  return String(addr || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .replace(/^localhost(?=:|$)/i, '127.0.0.1');
}

function inspectLsEndpoint(env = process.env) {
  const endpoints = discoverLsEndpoints(env);
  const primary = endpoints[0] || null;
  const envAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envCsrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const envStale = Boolean(
    primary &&
      envAddr &&
      (normalizeLsHost(envAddr) !== normalizeLsHost(primary.address) ||
        (envCsrf && envCsrf !== primary.csrfToken))
  );
  return {
    meta: primary
      ? {
          address: primary.address,
          source: primary.source === 'env' ? 'env' : `daemon:${primary.source.split(/[\\/]/).pop()}`,
          matchedParentPid: Boolean(primary.matchedParentPid),
          envStale,
          fallbackCount: Math.max(0, endpoints.length - 1),
        }
      : null,
    envStale,
  };
}

function resolveFallbackEnvConversationId(env = process.env) {
  const { envStale } = inspectLsEndpoint(env);
  if (envStale) return '';
  return String(env?.ANTIGRAVITY_CONVERSATION_ID || '').trim();
}

function compactConfigForStatus(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const handedOffCount =
    cfg.handedOff && typeof cfg.handedOff === 'object' ? Object.keys(cfg.handedOff).length : 0;
  const snoozedCount =
    cfg.snoozed && typeof cfg.snoozed === 'object' ? Object.keys(cfg.snoozed).length : 0;
  const { handedOff: _h, snoozed: _s, ...rest } = cfg;
  return {
    ...rest,
    handedOffCount,
    snoozedCount,
  };
}

const MIN_SUMMARY_CHARS = 120;
const EXPECTED_SECTION_PATTERNS = [
  ['1. 目标与背景', /目标|背景/],
  ['2. 已完成成果与关键文件', /已完成|成果|关键文件/],
  ['3. 真实验证结果', /验证|测试|读回/],
  ['4. 未完成事项与阻塞点', /未完成|待办|阻塞/],
  ['5. 关键约束与避坑', /约束|避坑|红线/],
  ['6. 新会话第一步动作', /第一步|下一步/],
];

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
    : '2.0.0';
}

const TOOLS = [
  {
    name: 'handoff_status',
    description:
      'Inspect session-handoff v2 config, auto-relay safeguards, main-conversation SQLite metrics (excluding subagents), relay lineage, unified trigger decision, and ConversationService metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID to inspect (defaults to ANTIGRAVITY_CONVERSATION_ID or active snapshot).',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace path used to preview projectOverrides matching.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'handoff_configure',
    description:
      'Update session-handoff mode (auto/ask/off), thresholds, stepped critical tiers, safeguards, model inheritance, hard lock, or snooze/mute/reopen a conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'Enable or disable automatic handoff hooks.' },
        handoffMode: {
          type: 'string',
          enum: ['auto', 'ask', 'off'],
          description: 'Handoff behavior: "auto" (default, relay automatically on clean turn end), "ask" (prompt via ask_question), or "off".',
        },
        hardLockOnHandoff: {
          type: 'boolean',
          description: 'Enforce PreToolUse hard lock on handed-off source conversations (default true).',
        },
        userBadgesEnabled: {
          type: 'boolean',
          description: 'Render zero-token inline metadata.user_markdown status badges in PreInvocation (default true).',
        },
        markSourceTitle: {
          type: 'boolean',
          description: 'Prefix source conversation title with "[已交接] " and add "handed-off" tag after handoff (default true; reverted on reopen).',
        },
        contextPctThreshold: {
          type: 'number',
          description: 'Soft main-conversation context window percentage threshold (10-95, default 45).',
        },
        stepCountThreshold: {
          type: 'integer',
          description: 'Main-conversation LLM step count threshold excluding subagents (10-5000, default 120).',
        },
        costUsdThreshold: {
          type: 'number',
          description: 'Main-conversation estimated cost threshold in USD (1-1000, default 15; only active when costTriggerEnabled is true).',
        },
        costTriggerEnabled: {
          type: 'boolean',
          description: 'Whether costUsdThreshold can trigger handoffs when main-only cost is available (default false).',
        },
        cooldownSteps: {
          type: 'integer',
          description: 'Minimum steps between repeated reminders/snooze window (5-1000, default 60).',
        },
        contextEscalationPct: {
          type: 'number',
          description: 'Context percentage increase after ignore/snooze that re-triggers early (5-50, default 15).',
        },
        criticalContextPct: {
          type: 'number',
          description: 'Legacy first critical tier alias (35-98, default 55).',
        },
        criticalContextTiers: {
          type: 'array',
          items: { type: 'number' },
          description: 'Stepped critical context percentage tiers that break cooldown at each new tier (e.g. [55, 70, 85], range 35-98).',
        },
        maxAutoRelayRounds: {
          type: 'integer',
          description: 'Maximum consecutive automatic relay rounds ("continue" mode via auto_soft/auto_critical) before falling back to ask mode at soft threshold (1-50, default 12). Standby, manual, and ask rounds reset consecutive count.',
        },
        minRelayIntervalSteps: {
          type: 'integer',
          description: 'Minimum main-conversation steps required before auto-relay fires again on a relayed conversation (0-500, default 3).',
        },
        archiveRetentionDays: {
          type: 'integer',
          description: 'Days to retain local handoff markdown archives and state files (1-365, default 30).',
        },
        maxArchiveFiles: {
          type: 'integer',
          description: 'Maximum recent handoff markdown archives to retain (5-500, default 50).',
        },
        defaultModel: {
          type: 'string',
          description: 'Default model for new handoff conversations: "inherit" (default, inherits source model), "pro", "flash", "flash_lite", or explicit model ID.',
        },
        inheritAnnotations: {
          type: 'boolean',
          description: 'Inherit source conversationGroupId, tags, pinned, and starred flags (default true).',
        },
        autoArchiveSource: {
          type: 'boolean',
          description: 'Automatically archive the source conversation after handoff (default true; restored on reopen).',
        },
        autoStandbyOnSoftStop: {
          type: 'boolean',
          description: 'When handoffMode is "auto", whether soft-threshold Stop (45%-54%, non-critical) should auto-open a standby conversation after a finished turn (default false to avoid idle standby tabs).',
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
          description: 'Optional current trajectory step count baseline when snoozing.',
        },
        muteConversationId: {
          type: 'string',
          description: 'Conversation ID to mute automatic handoffs/reminders for until manually triggered or unmuted.',
        },
        unmuteConversationId: {
          type: 'string',
          description: 'Conversation ID whose mute/snooze state should be cleared.',
        },
        reopenConversationId: {
          type: 'string',
          description: 'Unlock a conversation that was already handed off, ONLY when the user explicitly asks to keep working in the original conversation.',
        },
        projectOverrides: {
          type: 'object',
          description: 'Per-project config overrides keyed by projectId, cwd prefix, or repo directory basename. Set a key to null to delete.',
        },
        cloudSync: {
          type: 'object',
          description: 'Opt-in cross-device redacted handoff sync via MCP HTTP JSON-RPC (enabled, endpoint, tokenFile, deviceLabel, defaultDomain, autoSync, timeoutMs, projectMap). Never pass plaintext tokens.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_handoff_conversation',
    description:
      'Archive a structured handoff summary locally, persist durable relay lineage, and create a new Antigravity conversation in the same project (inheriting model/group/tags when configured). Triggered automatically by Stop/critical hooks in auto mode, or after user confirmation in ask mode / explicit manual request. Idempotent per source conversation. After returning HANDOFF_COMPLETE, STOP immediately.',
    inputSchema: {
      type: 'object',
      required: ['title', 'summaryMarkdown', 'sourceConversationId'],
      properties: {
        title: {
          type: 'string',
          description: 'Concise topic title WITHOUT any "接力" prefix; the server automatically prepends "接力#N：".',
        },
        sourceConversationId: {
          type: 'string',
          description: 'REQUIRED current/source conversation UUID to link, lock, archive, and inherit project/environment/model (including Orchestrator)/group from. Never omit unless explicitly passing projectId.',
        },
        summaryMarkdown: {
          type: 'string',
          description: 'Structured 6-section Markdown handoff summary (min 120 chars: goal, completed work, verified results, pending items, pitfalls, first next step).',
        },
        startMode: {
          type: 'string',
          enum: ['continue', 'standby'],
          description: 'How the new conversation starts: "continue" (immediately resume unfinished work/unattended tasks) or "standby" (phase complete; confirm receipt only with no tools). Defaults to "continue".',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace directory to attach a compact read-only Git snapshot (branch, HEAD, dirty/staged counts).',
        },
        triggerReason: {
          type: 'string',
          enum: ['manual', 'auto_soft', 'auto_critical', 'ask'],
          description: 'Optional trigger source metadata used for safeguard enforcement and auditing.',
        },
        rootGoal: {
          type: 'string',
          description: 'Optional chain-level anchored goal persisted in chains.json across all relay rounds (auto-extracted from Section 1 on round #1 if omitted).',
        },
        anchorTitle: {
          type: 'string',
          description: 'Optional permanent identity prefix preserved across all relay rounds (auto-derived from pinned source conversations or existing chain).',
        },
        roleCharter: {
          type: 'string',
          description: 'Optional permanent multiline role charter/persona instructions preserved verbatim across all relay rounds and resetChain (auto-captured from pinned or role-bound root conversations).',
        },
        pinnedConstraints: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional hard constraints/issue IDs persisted across all relay rounds to prevent context decay.',
        },
        artifactDirectoryPath: {
          type: 'string',
          description: 'Optional artifact directory path to attach top-level .md report links automatically.',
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
          description: 'Model override ("inherit", "pro", "flash", "flash_lite", or explicit model ID). Defaults to config.defaultModel ("inherit").',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional tags attached to the new conversation ("handoff" is always included).',
        },
        inheritAnnotations: {
          type: 'boolean',
          description: 'Override whether to inherit conversationGroupId, tags, pinned, and starred from source.',
        },
        archiveSource: {
          type: 'boolean',
          description: 'Override whether to archive the source conversation via UpdateConversation after handoff.',
        },
        resetChain: {
          type: 'boolean',
          description: 'Optional: reset relay chain lineage (round #1, fresh rootGoal/constraints) when starting a brand-new task in an existing standby window.',
        },
        force: {
          type: 'boolean',
          description: 'Bypass idempotency / maxAutoRelayRounds safeguard (only when the user explicitly requests it).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_handoffs',
    description: 'List recent locally archived handoff summaries enriched with durable relay chain metadata, optionally filtered or grouped by rootConversationId.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: 'Maximum number of recent handoffs/chains to return (1-100, default 10).',
        },
        projectId: {
          type: 'string',
          description: 'Optional projectId filter.',
        },
        rootConversationId: {
          type: 'string',
          description: 'Optional rootConversationId filter to inspect a single relay chain.',
        },
        groupByRoot: {
          type: 'boolean',
          description: 'Group relay rounds by rootConversationId using chains.json (default false).',
        },
        includeCloud: {
          type: 'boolean',
          description: 'Also query configured dev-brain cloud sync store for cross-device handoff summaries (default false).',
        },
        cloudDomain: {
          type: 'string',
          enum: ['personal', 'work'],
          description: 'Optional isolated domain when includeCloud is true.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'prune_handoffs',
    description: 'Prune expired or excess local handoff markdown archive files, stale state files, and dead lock directories (chains.json lineage is preserved).',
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

function atomicWriteText(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`;
  writeFileSync(tmpPath, text, 'utf8');
  renameSync(tmpPath, filePath);
}

function detectMissingSections(summaryMarkdown) {
  const missing = [];
  for (const [label, re] of EXPECTED_SECTION_PATTERNS) {
    if (!re.test(summaryMarkdown)) missing.push(label);
  }
  return missing;
}

function isModelValidationError(err) {
  const status = Number(err?.status || 0);
  if (status !== 400 && status !== 404 && status !== 422) return false;
  const msg = String(err?.detail || err?.message || '').toLowerCase();
  return msg.includes('model') || msg.includes('invalid') || msg.includes('unsupported') || msg.includes('unknown');
}

export function resolveSourceRelayRound(sourceConversationId, sourceTitle, config) {
  return resolveRelayLineage(sourceConversationId, sourceTitle, config).sourceRelayRound;
}

function formatEnvSnapshotSection(git, artifacts, worktreeSnapshots = []) {
  const lines = [];
  if (Array.isArray(worktreeSnapshots) && worktreeSnapshots.length > 0) {
    for (const wt of worktreeSnapshots) {
      lines.push(`- **活跃 Worktree**: \`${wt.cwd}\``);
      lines.push(
        `  - **Git**: 分支 \`${wt.branch}\` · HEAD \`${wt.head}\` · 变更 ${wt.changedCount} 项（暂存 ${wt.stagedCount} / 未暂存或未跟踪 ${wt.dirtyCount}）`
      );
      if (Array.isArray(wt.changedFiles) && wt.changedFiles.length > 0) {
        lines.push(`  - **改动文件（最多 15 项）**: ${wt.changedFiles.map((f) => `\`${f}\``).join('、')}`);
      }
      if (Array.isArray(wt.recentCommits) && wt.recentCommits.length > 0) {
        lines.push(`  - **近期提交**: ${wt.recentCommits.map((c) => `\`${c}\``).join('；')}`);
      }
    }
  }
  if (git) {
    lines.push(`- **${worktreeSnapshots.length > 0 ? '共享主仓/工作区' : '工作区'}**: \`${git.cwd}\``);
    lines.push(
      `- **Git**: 分支 \`${git.branch}\` · HEAD \`${git.head}\` · 变更 ${git.changedCount} 项（暂存 ${git.stagedCount} / 未暂存或未跟踪 ${git.dirtyCount}）`
    );
    if (Array.isArray(git.changedFiles) && git.changedFiles.length > 0) {
      lines.push(`- **改动文件（最多 15 项）**: ${git.changedFiles.map((f) => `\`${f}\``).join('、')}`);
    }
    if (Array.isArray(git.recentCommits) && git.recentCommits.length > 0) {
      lines.push(`- **近期提交**: ${git.recentCommits.map((c) => `\`${c}\``).join('；')}`);
    }
  }
  if (Array.isArray(artifacts) && artifacts.length > 0) {
    lines.push('- **本会话产物（Artifact）**:');
    for (const a of artifacts) {
      lines.push(`  - \`${a.path}\` (${a.sizeBytes} B)`);
    }
  }
  if (lines.length === 0) return '';
  return ['## 环境快照（自动附带）', ...lines].join('\n');
}

function formatRoleCharterSection(anchorTitle, roleCharter) {
  if (!anchorTitle && !roleCharter) return '';
  const lines = ['## 固定身份与代理宪章（跨轮永久锁定，最高优先级）'];
  if (anchorTitle) {
    lines.push(`- **固定身份标题**: \`${anchorTitle}\`（常驻身份会话，跨所有接力轮次永久保留）`);
  }
  if (roleCharter) {
    lines.push(
      '> 以下为本会话原始身份设定与硬红线，**跨所有接力轮次永久生效且优先级高于任何阶段任务**；严禁在后续接力中删减、概括替代或违背（若末尾包含初始建窗的一次性“仅回复待命不调工具”确认句，仅首轮初始化生效，接力后正常按当前任务执行）：',
      '',
      roleCharter
    );
  }
  return lines.join('\n');
}

function formatAnchoredGoalSection(rootGoal, pinnedConstraints, prevArchivePath, originRequest = '', recentDirectives = [], roleCharter = '') {
  const lines = [];
  const coveredByCharter = (txt) => {
    if (!roleCharter || !txt) return false;
    const normCharter = roleCharter.replace(/\s+/g, ' ').trim();
    const normTxt = String(txt).replace(/\s+/g, ' ').trim();
    const probe = normTxt.slice(0, Math.min(60, normTxt.length));
    return probe.length >= 16 && normCharter.includes(probe);
  };
  if (rootGoal && !coveredByCharter(rootGoal)) lines.push(`- **原始目标**: ${rootGoal}`);
  if (originRequest && originRequest !== rootGoal && !coveredByCharter(originRequest)) {
    lines.push(`- **首轮用户原话摘录**: ${originRequest}`);
  }
  if (Array.isArray(recentDirectives) && recentDirectives.length > 0) {
    lines.push('- **近期用户修正/补充（防范围漂移）**:');
    for (const d of recentDirectives) {
      lines.push(`  - ${d}`);
    }
  }
  if (Array.isArray(pinnedConstraints) && pinnedConstraints.length > 0) {
    lines.push('- **硬性约束（跨轮锁定）**:');
    for (const c of pinnedConstraints) {
      lines.push(`  - ${c}`);
    }
  }
  if (prevArchivePath) {
    lines.push(`- **上一轮归档**: \`${prevArchivePath}\``);
  }
  if (lines.length === 0) return '';
  return ['## 链级锚定目标（跨轮透传，防衰减）', ...lines].join('\n');
}

function mergeConstraints(priorityList, ...otherLists) {
  return mergePinnedConstraints(priorityList, ...otherLists, { maxItems: 16 });
}

async function createConversationWithModelFallback(createBodyBase, modelCandidates) {
  let lastErr = null;
  const list = Array.isArray(modelCandidates) && modelCandidates.length > 0 ? modelCandidates : ['pro'];
  for (let i = 0; i < list.length; i += 1) {
    const candidate = list[i];
    try {
      const resp = await callConversationService('CreateConversation', {
        ...createBodyBase,
        model: candidate,
      });
      return {
        resp,
        resolvedModel: candidate,
        modelFallbackUsed: i > 0,
      };
    } catch (err) {
      lastErr = err;
      if (i + 1 < list.length && isModelValidationError(err)) {
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('CreateConversation failed with all model candidates');
}

async function createHandoffLocked({
  args,
  title: rawTitle,
  summaryMarkdown,
  config,
  sourceConversationId,
  startMode,
  triggerReason,
}) {
  let projectId = String(args.projectId || '').trim();
  let environmentId = String(args.environmentId || '').trim();
  const explicitProject = Boolean(projectId);
  let sourceTitle = '';
  let sourceMetaTags = [];
  let sourceAnnotations = {};

  if (sourceConversationId) {
    try {
      const srcConv = await callConversationService('GetConversation', {
        conversationId: sourceConversationId,
      });
      const metaProj = String(srcConv?.metadata?.projectId || '').trim();
      const metaEnv = String(srcConv?.metadata?.environmentId || '').trim();
      sourceTitle = String(srcConv?.annotations?.title || srcConv?.state?.summary || '').trim();
      sourceMetaTags = Array.isArray(srcConv?.metadata?.tags) ? srcConv.metadata.tags : [];
      sourceAnnotations =
        srcConv?.annotations && typeof srcConv.annotations === 'object' ? srcConv.annotations : {};
      if (!explicitProject && metaProj && metaProj !== 'outside-of-project') {
        projectId = metaProj;
        if (!environmentId && metaEnv) {
          environmentId = metaEnv;
        }
      }
    } catch {
      // 来源查询失败时仍允许按显式 projectId 或全局创建
    }
  }

  const state = sourceConversationId ? readPendingState(sourceConversationId) : {};
  const [metrics, configuredModel] = sourceConversationId
    ? await Promise.all([
        getConversationMetrics(sourceConversationId),
        readConversationConfiguredModel(sourceConversationId),
      ])
    : [null, null];
  const effectiveCwd = String(args.cwd || '').trim() || metrics?.workspacePath || '';
  const rawLineagePreview = resolveRelayLineage(sourceConversationId, sourceTitle, config);
  if (!explicitProject && !projectId && rawLineagePreview.projectId && rawLineagePreview.projectId !== 'outside-of-project') {
    projectId = rawLineagePreview.projectId;
  }
  const effResolved = resolveEffectiveConfig(config, {
    projectId,
    cwd: effectiveCwd,
    workspaceUri: metrics?.workspaceUri || '',
  });
  const effConfig = effResolved.config;

  const resetChain = args.resetChain === true;
  const rawLineage = resolveRelayLineage(sourceConversationId, sourceTitle, effConfig);
  const isPinnedSource = Boolean(sourceAnnotations?.pinned === true || rawLineage.pinned === true);
  const explicitAnchorTitle = stripHandedOffPrefix(String(args.anchorTitle || '').trim());
  const anchorTitle =
    explicitAnchorTitle ||
    rawLineage.anchorTitle ||
    extractAnchorTitleFromTitle(sourceTitle) ||
    (isPinnedSource ? stripRelayPrefix(stripHandedOffPrefix(sourceTitle)) : '');

  const lineage = resetChain
    ? {
        sourceRelayRound: 0,
        sourceStartMode: null,
        consecutiveAutoRounds: 0,
        rootConversationId: sourceConversationId || '',
        rootGoal: '',
        pinnedConstraints: [],
        prevArchivePath: '',
        resolvedModel: rawLineage.resolvedModel || '',
        projectId: rawLineage.projectId || '',
        anchorTitle: anchorTitle || rawLineage.anchorTitle || '',
        roleCharter: rawLineage.roleCharter || '',
        pinned: isPinnedSource,
      }
    : rawLineage;
  const relayRound = lineage.sourceRelayRound + 1;
  const rootConversationId = lineage.rootConversationId || sourceConversationId || '';
  const isAutoTrigger = triggerReason === 'auto_soft' || triggerReason === 'auto_critical';
  const nextConsecutiveAutoRounds =
    startMode === 'standby' || !isAutoTrigger
      ? 0
      : (resetChain ? 1 : lineage.consecutiveAutoRounds + 1);
  const title = formatRelayTitle(rawTitle, relayRound, anchorTitle);

  // 自动软交接防线：仅累计连续无人值守 continue 轮数；standby 收口会归零，resetChain 显式开新阶段
  if (
    triggerReason === 'auto_soft' &&
    args.force !== true &&
    !resetChain &&
    lineage.consecutiveAutoRounds >= effConfig.maxAutoRelayRounds
  ) {
    throw new Error(
      `AUTO_RELAY_LIMIT_REACHED: 连续自动接力轮数已达上限 (${lineage.consecutiveAutoRounds}/${effConfig.maxAutoRelayRounds})；请转为人工确认、传 resetChain: true 开启新阶段，或传 force: true。`
    );
  }

  // 交接总结分级质量闸门：manual/ask/auto_soft 首轮拦截明显空洞泛化总结；retry 或 auto_critical 降级放行防死循环
  const retryCount = Number(state?.summaryRejectCount || 0);
  const quality = evaluateSummaryQuality(summaryMarkdown, { triggerReason, retryCount });
  if (quality.shouldReject && args.force !== true) {
    if (sourceConversationId) {
      try {
        writePendingState(sourceConversationId, {
          ...state,
          summaryRejectCount: retryCount + 1,
          lastQualityIssues: quality.issues,
        });
      } catch {
        // ignore
      }
    }
    throw new Error(
      `SUMMARY_QUALITY_CHECK_FAILED: 交接总结质量未通过（${quality.issues.join('；')}）。` +
        '请补齐 6 段结构（第 1 节拆出「原始目标」与「当前阶段」及验收标准，写明精确路径/ID/命令/已否决方案与具体第一步动作）后重试；若为紧急收口再次提交将自动降级放行。'
    );
  }

  if (projectId === 'outside-of-project') {
    projectId = '';
    environmentId = '';
  }

  const inheritAnnotations =
    typeof args.inheritAnnotations === 'boolean'
      ? args.inheritAnnotations
      : effConfig.inheritAnnotations !== false;

  const gitSnapshot = effectiveCwd ? collectGitSnapshot(effectiveCwd) : null;
  const worktreeDirs = extractActiveWorktreeDirs(summaryMarkdown, effectiveCwd);
  const worktreeSnapshots = worktreeDirs.map((d) => collectGitSnapshot(d)).filter(Boolean);
  const artifacts = collectArtifactFiles(args.artifactDirectoryPath, sourceConversationId);
  const envSection = formatEnvSnapshotSection(gitSnapshot, artifacts, worktreeSnapshots);
  const missingSections = quality.missingSections.length > 0 ? quality.missingSections : detectMissingSections(summaryMarkdown);

  // 客观目标锚点：从真实 transcript.jsonl 提取首轮用户原话与近期修正指令（防高上下文回忆泛化）
  const srcGoalCtx = sourceConversationId
    ? extractUserGoalContextFromTranscript('', sourceConversationId)
    : { originRequest: '', originRequestFull: '', recentUserDirectives: [] };
  const rootGoalCtx =
    rootConversationId && rootConversationId !== sourceConversationId
      ? extractUserGoalContextFromTranscript('', rootConversationId)
      : srcGoalCtx;
  const rootOriginRequest = rootGoalCtx.originRequest || srcGoalCtx.originRequest || '';
  const rootOriginFull = rootGoalCtx.originRequestFull || srcGoalCtx.originRequestFull || '';

  // 永久身份宪章：显式 override > 链上已有（resetChain 亦永久保留） > 置顶或角色绑定根会话首条多行原文（2400字无损）
  const explicitCharter = String(args.roleCharter || '').trim();
  const rawRoleCharter =
    explicitCharter ||
    rawLineage.roleCharter ||
    ((isPinnedSource || looksLikeRoleCharter(rootOriginFull)) && rootOriginFull ? rootOriginFull : '');
  const roleCharter = rawRoleCharter
    ? truncateMultilineMarkdown(rawRoleCharter, MAX_ROLE_CHARTER_CHARS)
    : '';
  const charterConstraints = roleCharter ? extractCharterConstraints(roleCharter, 6) : [];

  // 链级锚定目标：显式 override > 链上已有 > 根会话原话（防第 1 轮遗漏） > 第 1 节目标行（已过滤阶段行且优雅截断）
  const explicitGoal = String(args.rootGoal || '').trim();
  const rootGoal = explicitGoal
    ? truncateSmartMarkdown(explicitGoal, MAX_ROOT_GOAL_CHARS)
    : lineage.rootGoal ||
      truncateSmartMarkdown(rootOriginRequest, MAX_ROOT_GOAL_CHARS) ||
      extractRootGoalFromSummary(summaryMarkdown);

  // 自动合并（显式传参 > 宪章硬红线 > 本轮第 5 节高信号红线 > 链上既有约束，上限 16）
  const autoConstraints = extractPinnedConstraintsFromSummary(summaryMarkdown, 10);
  const pinnedConstraints = mergeConstraints(
    args.pinnedConstraints,
    charterConstraints,
    autoConstraints,
    lineage.pinnedConstraints
  );
  const prevArchivePath = lineage.prevArchivePath || '';
  const roleCharterSection = formatRoleCharterSection(anchorTitle, roleCharter);
  const anchoredSection = formatAnchoredGoalSection(
    rootGoal,
    pinnedConstraints,
    prevArchivePath,
    rootOriginRequest,
    srcGoalCtx.recentUserDirectives,
    roleCharter
  );
  // 仅在 standby 模式附加来源最后一条实质回复的尾部选项/提示原文兜底（continue 模式不附旧回复以免毒化执行）
  const lastOptionsTail =
    startMode === 'standby' && sourceConversationId
      ? extractLastAssistantOptionsTailFromTranscript('', sourceConversationId)
      : '';
  const optionsFallbackSection = lastOptionsTail
    ? [
        '## 上轮收尾待选选项与提示原文兜底（自动摘录，防复述遗漏）',
        '> 以下摘自来源会话最后一条实质回复的尾部选项/提示段；复述卡片时须对照核验，确保编号选项、差异参数与提示均未遗漏。',
        '',
        lastOptionsTail,
      ].join('\n')
    : '';

  const modelCandidates = resolveModelCandidates({
    requestedModel: args.model,
    defaultModel: effConfig.defaultModel,
    lastSeenModelName: state?.lastSeenModelName || '',
    metrics,
    configuredModel,
    lineageResolvedModel: rawLineage.resolvedModel || '',
  });
  const requestedModel =
    String(args.model || '').trim() || String(effConfig.defaultModel || 'inherit').trim();

  const handoffsDir = resolveHandoffsDir();
  mkdirSync(handoffsDir, { recursive: true });
  const stamp = formatLocalTimestamp();
  const handoffId = randomUUID().slice(0, 8);
  const slug = slugifyTitle(title);
  const archiveFilename = `${stamp}-${handoffId}-${slug}.md`;
  const archivePath = join(handoffsDir, archiveFilename);

  const createdAt = new Date().toISOString();
  const metaHeader = {
    title,
    createdAt,
    sourceConversationId: sourceConversationId || null,
    sourceTitle: sourceTitle || null,
    rootConversationId: rootConversationId || null,
    projectId: projectId || null,
    environmentId: environmentId || null,
    newConversationId: null,
    relayRound,
    startMode,
    triggerReason: triggerReason || 'manual',
    requestedModel,
    resolvedModel: null,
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
      `- **接力轮数**: #${relayRound}（模式: \`${startMode}\` / 触发: \`${meta.triggerReason}\` / 模型: \`${meta.resolvedModel || meta.requestedModel}\`）`,
      `- **归属项目**: ${meta.projectId || 'outside-of-project'}`,
      '',
      summaryMarkdown,
      ...(optionsFallbackSection ? ['', optionsFallbackSection] : []),
      ...(roleCharterSection ? ['', roleCharterSection] : []),
      ...(anchoredSection ? ['', anchoredSection] : []),
      ...(envSection ? ['', envSection] : []),
      '',
    ].join('\n');

  const promptLines = ['# 阶段工作交接上下文', ''];
  if (sourceConversationId) {
    promptLines.push(
      `- **交接来源会话**: [${sourceTitle || sourceConversationId}](conversation://${sourceConversationId})`
    );
  }
  promptLines.push(`- **接力轮数**: #${relayRound}`);
  promptLines.push(
    `- **本地交接归档**: \`${archivePath}\`（全文已完整内联于本消息，仅作落盘留存与引用，非查更早轮次原文勿重复 read_file）`
  );
  if (roleCharterSection) {
    promptLines.push('', roleCharterSection);
  }
  if (anchoredSection) {
    promptLines.push('', anchoredSection);
  }
  promptLines.push('', '---', '', summaryMarkdown);
  if (optionsFallbackSection) {
    promptLines.push('', optionsFallbackSection);
  }
  if (envSection) {
    promptLines.push('', envSection);
  }
  promptLines.push('', '---', '');
  if (startMode === 'standby') {
    promptLines.push(
      '【交接归档待命】上一阶段已收口，当前待命。本轮请**不要调用任何工具、不要修改任何文件**；以上成果明细、运行态与硬红线你已内化留存即可，**严禁在回复中复读历史流水账或长篇红线**。请仅输出一张极简首屏卡片（除待选选项本身外控制在 6–10 行内）：',
      '1. **现状收口**：1–2 句话点明已接续的主题结论与最新核心锚点（仅放最关键的 1–2 个 commit/Issue/版本号，其余明细已在归档中无需列举）；',
      '2. **待选选项 / 下一步**：对照第 4/6 节及「上轮收尾待选选项与提示原文兜底」（如有），**按原编号完整保留全部待选选项、核心差异/参数与推荐标识（严禁删减或合并选项）**；若已全部完结无待拍板项，仅用 1 句说明「无必做项，可直接收工或下达新指令」；',
      '3. **归档入口**：附 1 行本地交接归档 clickable 链接，仅在存在高风险阻塞前置时顺带提 1 句，其余历史明细/运行态/硬红线全部省略不复述。'
    );
  } else {
    promptLines.push(
      '请基于以上已完整内联的交接上下文与链级锚定目标立即接续推进后续工作（勿重复 read_file 读取上述本地交接归档文件，以免浪费上下文与冷启动成本）；开始修改前先核对上述关键文件、硬性约束与第 6 节第一步动作。'
    );
  }

  const tagSet = new Set(['handoff']);
  if (inheritAnnotations) {
    for (const t of sourceMetaTags) {
      const clean = String(t || '').trim();
      if (clean) tagSet.add(clean);
    }
    if (Array.isArray(sourceAnnotations?.tags)) {
      for (const t of sourceAnnotations.tags) {
        const clean = String(t || '').trim();
        if (clean) tagSet.add(clean);
      }
    }
  }
  if (Array.isArray(args.tags)) {
    for (const t of args.tags) {
      const clean = String(t || '').trim();
      if (clean) tagSet.add(clean);
    }
  }

  const createBodyBase = {
    title,
    tags: [...tagSet],
    prompt: [{ text: promptLines.join('\n') }],
  };
  if (projectId) {
    createBodyBase.projectId = projectId;
    if (environmentId) {
      createBodyBase.environmentId = environmentId;
    }
  }

  // 先写占位归档（确保新会话 prompt 指向真实路径），CreateConversation 失败立即清理防孤儿文件
  atomicWriteText(archivePath, renderArchive(metaHeader));
  let createdResp;
  let resolvedModel;
  let modelFallbackUsed = false;
  let newConversationId = '';
  try {
    const res = await createConversationWithModelFallback(createBodyBase, modelCandidates);
    createdResp = res.resp;
    resolvedModel = res.resolvedModel;
    modelFallbackUsed = res.modelFallbackUsed;
    const createdConv = createdResp?.conversation || createdResp;
    newConversationId = String(createdConv?.id || '').trim();
    if (!newConversationId) {
      throw new Error('CreateConversation returned empty conversation ID');
    }
  } catch (err) {
    try {
      unlinkSync(archivePath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }

  metaHeader.newConversationId = newConversationId;
  metaHeader.resolvedModel = resolvedModel;
  atomicWriteText(archivePath, renderArchive(metaHeader));

  // 持久化独立接力链账本（markdown 归档被轮转清理后不断链，同时透传链级锚定目标）
  const effectiveRoot = rootConversationId || newConversationId;
  try {
    recordChainEntry(newConversationId, {
      sourceConversationId: sourceConversationId || null,
      rootConversationId: effectiveRoot,
      relayRound,
      consecutiveAutoRounds: nextConsecutiveAutoRounds,
      title,
      ...(anchorTitle ? { anchorTitle } : {}),
      ...(roleCharter ? { roleCharter } : {}),
      ...(isPinnedSource ? { pinned: true } : {}),
      archivePath,
      prevArchivePath,
      rootGoal,
      pinnedConstraints,
      startMode,
      resolvedModel,
      projectId: projectId || null,
      createdAt,
    });
  } catch {
    // 非阻断
  }

  // 立即锁定来源会话（真实回报写入状态，先于外部网络/LS 副作用完成）
  let sourceLocked = false;
  let sourceLockError = null;
  if (sourceConversationId) {
    try {
      saveConfig({
        handedOff: {
          [sourceConversationId]: {
            newConversationId,
            title,
            relayRound,
            rootConversationId: effectiveRoot,
            startMode,
            archivePath,
            ...(sourceAnnotations?.pinned === true ? { originalPinned: true } : {}),
            at: new Date().toISOString(),
          },
        },
      });
      sourceLocked = true;
    } catch (err) {
      sourceLocked = false;
      sourceLockError = err instanceof Error ? err.message : String(err);
    }
    resolvePendingState(sourceConversationId, 'handoff');
  }

  const shouldArchiveSource =
    typeof args.archiveSource === 'boolean'
      ? args.archiveSource
      : effConfig.autoArchiveSource === true;

  // 三路互不依赖的外部副作用并行执行（继承新窗元数据 / 标记原窗 / 云端脱敏同步）
  let inheritTask = Promise.resolve([]);
  if (inheritAnnotations && sourceConversationId) {
    const annPatch = {};
    const keys = [];
    if (typeof sourceAnnotations?.conversationGroupId === 'string' && sourceAnnotations.conversationGroupId) {
      annPatch.conversationGroupId = sourceAnnotations.conversationGroupId;
      keys.push('conversationGroupId');
    }
    if (sourceAnnotations?.pinned === true) {
      annPatch.pinned = true;
      keys.push('pinned');
    }
    if (sourceAnnotations?.starred === true) {
      annPatch.starred = true;
      keys.push('starred');
    }
    if (Object.keys(annPatch).length > 0) {
      inheritTask = callConversationService('UpdateConversation', {
        conversationId: newConversationId,
        annotations: annPatch,
      })
        .then(() => keys)
        .catch(() => []);
    }
  }

  let srcUpdateTask = Promise.resolve({ titleMarked: false });
  if (sourceConversationId) {
    // 严禁在 create_handoff_conversation 内同步设置 archived=true（会导致 Antigravity 取消当前运行中回合）
    const srcUpdate = {};
    if (effConfig.markSourceTitle !== false) {
      const cleanSrcTitle = stripHandedOffPrefix(sourceTitle);
      if (cleanSrcTitle && !sourceTitle.startsWith(HANDED_OFF_TITLE_PREFIX)) {
        srcUpdate.title = `${HANDED_OFF_TITLE_PREFIX}${cleanSrcTitle}`;
      }
      const existingSrcTags = Array.isArray(sourceAnnotations?.tags) ? sourceAnnotations.tags : [];
      const mergedSrcTags = [...new Set([...existingSrcTags.map((t) => String(t || '').trim()).filter(Boolean), 'handed-off'])];
      if (mergedSrcTags.length !== existingSrcTags.length || !existingSrcTags.includes('handed-off')) {
        srcUpdate.tags = mergedSrcTags;
      }
    }
    if (Object.keys(srcUpdate).length > 0) {
      srcUpdateTask = callConversationService('UpdateConversation', {
        conversationId: sourceConversationId,
        annotations: srcUpdate,
      })
        .then(() => ({
          titleMarked: Boolean(srcUpdate.title || srcUpdate.tags),
        }))
        .catch(() => ({
          titleMarked: false,
        }));
    }
  }

  let sourceArchiveScheduled = false;
  if (sourceConversationId && shouldArchiveSource && sourceLocked) {
    sourceArchiveScheduled = scheduleDeferredSourceArchive(sourceConversationId);
  }

  const cloudTask =
    effResolved.cloudSyncEnabled && config.cloudSync?.autoSync !== false
      ? syncHandoffToCloud({
          cloudSync: config.cloudSync,
          enabledOverride: effResolved.cloudSyncEnabled,
          projectId,
          cwd: effectiveCwd,
          gitSnapshot,
          title,
          relayRound,
          rootConversationId: effectiveRoot,
          newConversationId,
          rootGoal,
          pinnedConstraints,
          summaryMarkdown,
          startMode,
          archiveFilename,
        })
      : Promise.resolve(null);

  const [inheritSettled, srcSettled, cloudSettled] = await Promise.allSettled([
    inheritTask,
    srcUpdateTask,
    cloudTask,
  ]);
  const annotationsInherited = inheritSettled.status === 'fulfilled' ? inheritSettled.value : [];
  const srcOutcome = srcSettled.status === 'fulfilled'
    ? srcSettled.value
    : { titleMarked: false };
  const sourceArchived = false;
  const sourceTitleMarked = srcOutcome.titleMarked;
  const archiveSourceError = null;
  const cloudSyncResult = cloudSettled.status === 'fulfilled'
    ? cloudSettled.value
    : {
        synced: false,
        error: cloudSettled.reason instanceof Error ? cloudSettled.reason.message : String(cloudSettled.reason),
      };

  let prunedArchivesCount = 0;
  try {
    const pruneRes = pruneHandoffArchives();
    prunedArchivesCount = pruneRes.removedArchives.length;
  } catch {
    // 忽略自动清理错误
  }

  const startModeNote =
    startMode === 'standby'
      ? '新窗已创建为待命模式：将仅执行 1 次轻量确认回合（不调用工具、不修改文件，输出极简现状收口与完整待选选项清单，不复读历史流水账与红线）。'
      : '新窗已创建为接续模式：将基于交接上下文与锚定目标立即继续推进后续工作。';

  return {
    conversationId: newConversationId,
    title,
    ...(anchorTitle ? { anchorTitle } : {}),
    hasRoleCharter: Boolean(roleCharter),
    relayRound,
    consecutiveAutoRounds: nextConsecutiveAutoRounds,
    rootConversationId: effectiveRoot,
    ...(rootGoal ? { rootGoal } : {}),
    ...(pinnedConstraints.length > 0 ? { pinnedConstraints } : {}),
    startMode,
    startModeNote,
    triggerReason: triggerReason || 'manual',
    requestedModel,
    resolvedModel,
    modelFallbackUsed,
    conversationLink: `[${title}](conversation://${newConversationId})`,
    projectId: projectId || 'outside-of-project',
    environmentId: environmentId || null,
    archivePath,
    sourceArchived,
    sourceArchiveScheduled,
    sourceLocked,
    ...(effResolved.matchedKey ? { matchedProjectOverrideKey: effResolved.matchedKey } : {}),
    ...(sourceTitleMarked ? { sourceTitleMarked } : {}),
    ...(annotationsInherited.length > 0 ? { annotationsInherited } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(missingSections.length > 0 ? { missingSections } : {}),
    ...(quality.warnings.length > 0 ? { qualityWarnings: quality.warnings } : {}),
    ...(cloudSyncResult ? { cloudSyncResult } : {}),
    ...(gitSnapshot ? { gitSnapshot } : {}),
    ...(worktreeSnapshots.length > 0 ? { worktreeSnapshots } : {}),
    ...(prunedArchivesCount > 0 ? { prunedArchivesCount } : {}),
    ...(sourceLockError ? { sourceLockError } : {}),
    ...(archiveSourceError ? { archiveSourceError } : {}),
    directive: STOP_DIRECTIVE,
  };
}

async function handleToolCall(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

  if (name === 'handoff_status') {
    const config = loadConfig();
    const lsInfo = inspectLsEndpoint();
    const metricsAny = await getConversationMetrics('');
    const convId = String(
      args.conversationId || resolveFallbackEnvConversationId() || metricsAny.cascadeId || ''
    ).trim();
    const [metrics, configuredModel] = await Promise.all([
      getConversationMetrics(convId),
      convId ? readConversationConfiguredModel(convId) : Promise.resolve(null),
    ]);

    let conversation = null;
    let lsError = null;
    if (convId) {
      try {
        const resp = await callConversationService('GetConversation', { conversationId: convId });
        conversation = {
          id: resp?.id || convId,
          projectId: resp?.metadata?.projectId || '',
          environmentId: resp?.metadata?.environmentId || '',
          parentConversationId: resp?.metadata?.parentConversationId || '',
          title: resp?.annotations?.title || resp?.state?.summary || '',
          runState: resp?.state?.runState || '',
          archived: Boolean(resp?.annotations?.archived),
          pinned: Boolean(resp?.annotations?.pinned),
        };
      } catch (err) {
        lsError = err instanceof Error ? err.message : String(err);
      }
    }

    const snoozeInfo = convId ? config.snoozed?.[convId] || null : null;
    const handedOffInfo = convId ? config.handedOff?.[convId] || null : null;
    const pending = convId ? readPendingState(convId) : {};
    const effResolved = resolveEffectiveConfig(config, {
      projectId: conversation?.projectId || '',
      cwd: String(args.cwd || '').trim() || metrics.workspacePath || '',
      workspaceUri: metrics.workspaceUri || '',
    });
    const effCfg = effResolved.config;
    const lineage = resolveRelayLineage(
      convId,
      conversation?.title || metrics.title || '',
      effCfg
    );
    const trajectorySteps =
      metrics.matched && Number(metrics.rawStepCount) > 0
        ? Number(metrics.rawStepCount)
        : Number(pending?.lastSeenTrajectorySteps || pending?.lastAlertTrajectoryStep || 0);
    const decision = evaluateHandoffDecision({
      config: effCfg,
      metrics,
      state: pending,
      snoozeInfo,
      trajectorySteps,
      currentRelayRound: lineage.sourceRelayRound,
      consecutiveAutoRounds: lineage.consecutiveAutoRounds,
      phase: 'status',
    });
    const goalCtx = convId
      ? extractUserGoalContextFromTranscript('', lineage.rootConversationId || convId)
      : { originRequest: '', originRequestFull: '' };
    const effectiveAnchorTitle =
      lineage.anchorTitle ||
      extractAnchorTitleFromTitle(conversation?.title || metrics.title || '') ||
      (conversation?.pinned ? stripRelayPrefix(stripHandedOffPrefix(conversation?.title || metrics.title || '')) : '');
    const effectiveRoleCharter =
      lineage.roleCharter ||
      ((conversation?.pinned || looksLikeRoleCharter(goalCtx.originRequestFull)) ? goalCtx.originRequestFull : '');

    return {
      conversationId: convId || null,
      config: compactConfigForStatus(config),
      effectiveConfig: compactConfigForStatus(effCfg),
      matchedProjectOverrideKey: effResolved.matchedKey,
      matchedProjectOverrideBy: effResolved.matchedBy,
      cloudSyncEnabled: effResolved.cloudSyncEnabled,
      metrics,
      snapshot: metrics,
      thresholdReached: decision.thresholdReached,
      triggeredReasons: decision.reasons,
      decision,
      relayRound: lineage.sourceRelayRound,
      consecutiveAutoRounds: lineage.consecutiveAutoRounds,
      rootConversationId: lineage.rootConversationId || null,
      anchorTitle: effectiveAnchorTitle || null,
      hasRoleCharter: Boolean(effectiveRoleCharter),
      roleCharterPreview: effectiveRoleCharter
        ? truncateMultilineMarkdown(effectiveRoleCharter, 600)
        : null,
      rootGoal: lineage.rootGoal || null,
      originRequestPreview: goalCtx.originRequest || null,
      pinnedConstraints: lineage.pinnedConstraints || [],
      isSubagent: Boolean(metrics.isSubagent || conversation?.parentConversationId),
      lastSeenModelName: pending?.lastSeenModelName || null,
      configuredModel,
      resolvedModelPreview: resolveModelCandidates({
        defaultModel: effCfg.defaultModel,
        lastSeenModelName: pending?.lastSeenModelName || '',
        metrics,
        configuredModel,
        lineageResolvedModel: lineage.resolvedModel || '',
      }),
      criticalTiersFired: Array.isArray(pending?.criticalTiersFired) ? pending.criticalTiersFired : [],
      autoBlockedReason: decision.autoBlockedReason || pending?.autoBlockedReason || null,
      lastDeferredReason: pending?.lastDeferredReason || null,
      deferredCount: Number(pending?.deferredCount || 0),
      midTurnCritCount: Number(pending?.midTurnCritCount || 0),
      lastBadgeKey: pending?.lastBadgeKey || null,
      snoozedUntilStep: snoozeInfo?.untilLlmStep || snoozeInfo?.untilStep || null,
      muted: Boolean(snoozeInfo?.muted),
      snoozeInfo,
      handedOff: handedOffInfo,
      pendingReminderCount: Number(pending?.pendingCount || 0),
      conversation,
      lsEndpoint: lsInfo.meta,
      lsError,
    };
  }

  if (name === 'handoff_configure') {
    const current = loadConfig();
    const patch = {};
    if (typeof args.enabled === 'boolean') patch.enabled = args.enabled;
    if (typeof args.handoffMode === 'string') patch.handoffMode = args.handoffMode;
    if (typeof args.hardLockOnHandoff === 'boolean') {
      patch.hardLockOnHandoff = args.hardLockOnHandoff;
    }
    if (typeof args.userBadgesEnabled === 'boolean') {
      patch.userBadgesEnabled = args.userBadgesEnabled;
    }
    if (typeof args.markSourceTitle === 'boolean') {
      patch.markSourceTitle = args.markSourceTitle;
    }
    if (args.contextPctThreshold !== undefined) patch.contextPctThreshold = args.contextPctThreshold;
    if (args.stepCountThreshold !== undefined) patch.stepCountThreshold = args.stepCountThreshold;
    if (args.costUsdThreshold !== undefined) patch.costUsdThreshold = args.costUsdThreshold;
    if (typeof args.costTriggerEnabled === 'boolean') {
      patch.costTriggerEnabled = args.costTriggerEnabled;
    }
    if (args.cooldownSteps !== undefined) patch.cooldownSteps = args.cooldownSteps;
    if (args.contextEscalationPct !== undefined) {
      patch.contextEscalationPct = args.contextEscalationPct;
    }
    if (args.criticalContextPct !== undefined) {
      patch.criticalContextPct = args.criticalContextPct;
    }
    if (Array.isArray(args.criticalContextTiers)) {
      patch.criticalContextTiers = args.criticalContextTiers;
    }
    if (args.maxAutoRelayRounds !== undefined) {
      patch.maxAutoRelayRounds = args.maxAutoRelayRounds;
    }
    if (args.minRelayIntervalSteps !== undefined) {
      patch.minRelayIntervalSteps = args.minRelayIntervalSteps;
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
    if (typeof args.inheritAnnotations === 'boolean') {
      patch.inheritAnnotations = args.inheritAnnotations;
    }
    if (typeof args.autoArchiveSource === 'boolean') {
      patch.autoArchiveSource = args.autoArchiveSource;
    }
    if (typeof args.autoStandbyOnSoftStop === 'boolean') {
      patch.autoStandbyOnSoftStop = args.autoStandbyOnSoftStop;
    }
    if (args.projectOverrides && typeof args.projectOverrides === 'object' && !Array.isArray(args.projectOverrides)) {
      patch.projectOverrides = args.projectOverrides;
    }
    if (args.cloudSync && typeof args.cloudSync === 'object' && !Array.isArray(args.cloudSync)) {
      const sanitizedCloud = { ...args.cloudSync };
      delete sanitizedCloud.token;
      delete sanitizedCloud.apiKey;
      delete sanitizedCloud.api_key;
      patch.cloudSync = sanitizedCloud;
    }

    const snoozedPatch = {};
    const unmuteId = String(args.unmuteConversationId || '').trim();
    if (unmuteId) {
      snoozedPatch[unmuteId] = null;
    }

    const snoozeConvId = String(args.snoozeConversationId || '').trim();
    if (snoozeConvId) {
      const metrics = await getConversationMetrics(snoozeConvId);
      const pending = readPendingState(snoozeConvId);
      const matched = Boolean(metrics.matched && metrics.mainStepCount !== null);
      const baseLlm = matched ? metrics.mainStepCount : null;
      const baseTraj =
        Number.isFinite(Number(args.currentSteps)) && Number(args.currentSteps) > 0
          ? Number(args.currentSteps)
          : Number(metrics.rawStepCount || pending?.lastSeenTrajectorySteps || 0);
      const deltaRaw = Number(args.snoozeSteps);
      const delta =
        Number.isFinite(deltaRaw) && deltaRaw >= 5
          ? Math.min(1000, Math.round(deltaRaw))
          : current.cooldownSteps;
      snoozedPatch[snoozeConvId] = {
        muted: false,
        untilStep: Math.round((matched ? baseLlm : baseTraj) + delta),
        ...(baseLlm !== null ? { untilLlmStep: Math.round(baseLlm + delta) } : {}),
        ...(baseTraj > 0 ? { untilTrajectoryStep: Math.round(baseTraj + delta * 3) } : {}),
        basis: matched ? 'llm' : 'trajectory',
        ...(matched && metrics.usedPct !== null ? { baselineContextPct: metrics.usedPct } : {}),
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

    const reopenId = String(args.reopenConversationId || '').trim();
    if (reopenId) {
      const wasPinned = Boolean(current.handedOff?.[reopenId]?.originalPinned);
      cancelDeferredSourceArchive(reopenId);
      patch.handedOff = { [reopenId]: null };
      // 解锁防回锁：若未显式同时指定 snooze，自动附加短暂静默缓冲避免 Stop 同轮立刻再次锁死
      if (snoozeConvId !== reopenId) {
        const metrics = await getConversationMetrics(reopenId);
        const pending = readPendingState(reopenId);
        const graceDelta = Math.min(current.cooldownSteps, 20);
        const matched = Boolean(metrics.matched && metrics.mainStepCount !== null);
        const baseLlm = matched ? metrics.mainStepCount : null;
        const baseTraj = Number(metrics.rawStepCount || pending?.lastSeenTrajectorySteps || 0);
        snoozedPatch[reopenId] = {
          muted: false,
          untilStep: Math.round((matched ? baseLlm : baseTraj) + graceDelta),
          ...(baseLlm !== null ? { untilLlmStep: Math.round(baseLlm + graceDelta) } : {}),
          ...(baseTraj > 0 ? { untilTrajectoryStep: Math.round(baseTraj + graceDelta * 3) } : {}),
          basis: matched ? 'llm' : 'trajectory',
          ...(matched && metrics.usedPct !== null ? { baselineContextPct: metrics.usedPct } : {}),
          updatedAt: new Date().toISOString(),
        };
      }
      // 尽力恢复原对话标题、移除 handed-off 标签并取消归档
      try {
        const srcConv = await callConversationService('GetConversation', { conversationId: reopenId });
        const curTitle = String(srcConv?.annotations?.title || '').trim();
        const curTags = Array.isArray(srcConv?.annotations?.tags) ? srcConv.annotations.tags : [];
        const annPatch = {};
        if (curTitle.startsWith(HANDED_OFF_TITLE_PREFIX)) {
          annPatch.title = stripHandedOffPrefix(curTitle);
        }
        if (curTags.includes('handed-off')) {
          annPatch.tags = curTags.filter((t) => t !== 'handed-off');
        }
        if (srcConv?.annotations?.archived === true) {
          annPatch.archived = false;
        }
        if (wasPinned && srcConv?.annotations?.pinned !== true) {
          annPatch.pinned = true;
        }
        if (Object.keys(annPatch).length > 0) {
          await callConversationService('UpdateConversation', {
            conversationId: reopenId,
            annotations: annPatch,
          });
        }
      } catch {
        // ignore annotation restore failures
      }
    }

    if (Object.keys(snoozedPatch).length > 0) {
      patch.snoozed = snoozedPatch;
    }

    const updated = saveConfig(patch);
    if (snoozeConvId) resolvePendingState(snoozeConvId, 'snooze');
    if (muteId) resolvePendingState(muteId, 'mute');
    if (unmuteId) resolvePendingState(unmuteId, 'unmute');
    if (reopenId) resolvePendingState(reopenId, 'reopen');
    return {
      updated: true,
      config: compactConfigForStatus(updated),
      ...(snoozeConvId ? { snoozedEntry: updated.snoozed?.[snoozeConvId] || null } : {}),
      ...(muteId ? { mutedEntry: updated.snoozed?.[muteId] || null } : {}),
      ...(reopenId
        ? {
            reopenedConversationId: reopenId,
            snoozedEntry: updated.snoozed?.[reopenId] || null,
          }
        : {}),
    };
  }

  if (name === 'create_handoff_conversation') {
    const title = String(args.title || '').trim();
    const summaryMarkdown = String(args.summaryMarkdown || '').trim();
    if (!title) throw new Error('title is required');
    if (!summaryMarkdown) throw new Error('summaryMarkdown is required');
    if (summaryMarkdown.length < MIN_SUMMARY_CHARS) {
      throw new Error(
        `summaryMarkdown is too short (${summaryMarkdown.length} chars < ${MIN_SUMMARY_CHARS}); provide a concise 6-section handoff summary.`
      );
    }
    const rawStartMode = String(args.startMode || 'continue').trim().toLowerCase();
    if (rawStartMode !== 'continue' && rawStartMode !== 'standby') {
      throw new Error(`Invalid startMode "${rawStartMode}" (expected "continue" or "standby")`);
    }
    const triggerReason = String(args.triggerReason || 'manual').trim().toLowerCase();

    const config = loadConfig();
    const sourceConversationId = String(
      args.sourceConversationId || resolveFallbackEnvConversationId() || ''
    ).trim();
    if (!sourceConversationId && !String(args.projectId || '').trim()) {
      throw new Error(
        'MISSING_SOURCE_CONVERSATION_ID: 缺少 sourceConversationId（当前会话 UUID），无法继承所属项目、模型（含 Orchestrator）与接力链，已阻止降级创建到 outside-of-project。请务必传入 sourceConversationId（见 Hook 提示）后重试。'
      );
    }

    // 幂等：同一来源会话已交接过则直接返回既有新会话
    const existingHandoff = sourceConversationId ? config.handedOff?.[sourceConversationId] : null;
    if (existingHandoff && args.force !== true) {
      const t = existingHandoff.title || existingHandoff.newConversationId;
      return {
        alreadyHandedOff: true,
        conversationId: existingHandoff.newConversationId,
        title: existingHandoff.title || null,
        relayRound: existingHandoff.relayRound || null,
        rootConversationId: existingHandoff.rootConversationId || null,
        conversationLink: `[${t}](conversation://${existingHandoff.newConversationId})`,
        archivePath: existingHandoff.archivePath || null,
        handedOffAt: existingHandoff.at || null,
        directive: STOP_DIRECTIVE,
      };
    }

    const releaseLock = acquireHandoffLock(sourceConversationId || 'global');
    try {
      const freshConfig = loadConfig();
      const fresh = sourceConversationId ? freshConfig.handedOff?.[sourceConversationId] : null;
      if (fresh && args.force !== true) {
        const t = fresh.title || fresh.newConversationId;
        return {
          alreadyHandedOff: true,
          conversationId: fresh.newConversationId,
          title: fresh.title || null,
          relayRound: fresh.relayRound || null,
          rootConversationId: fresh.rootConversationId || null,
          conversationLink: `[${t}](conversation://${fresh.newConversationId})`,
          archivePath: fresh.archivePath || null,
          handedOffAt: fresh.at || null,
          directive: STOP_DIRECTIVE,
        };
      }
      return await createHandoffLocked({
        args,
        title,
        summaryMarkdown,
        config: freshConfig,
        sourceConversationId,
        startMode: rawStartMode,
        triggerReason,
      });
    } finally {
      releaseLock();
    }
  }

  if (name === 'list_handoffs') {
    const rawLimit = Number(args.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.round(rawLimit)) : 10;
    const projectFilter = String(args.projectId || '').trim();
    const rootFilter = String(args.rootConversationId || '').trim();
    const groupByRoot = args.groupByRoot === true;
    const includeCloud = args.includeCloud === true;
    const cloudDomain = String(args.cloudDomain || '').trim().toLowerCase();
    const handoffsDir = resolveHandoffsDir();
    const chains = loadChains();
    const config = loadConfig();

    const archiveItems = [];
    const seenNewIds = new Set();
    if (existsSync(handoffsDir)) {
      const files = readdirSync(handoffsDir)
        .filter((f) => f.endsWith('.md'))
        .sort((a, b) => b.localeCompare(a));
      for (const filename of files) {
        const fullPath = join(handoffsDir, filename);
        let head = '';
        try {
          head = readFileSync(fullPath, 'utf8').slice(0, 4096);
        } catch {
          head = '';
        }
        const meta = parseHandoffHeader(head);
        const newId = meta.newConversationId || null;
        if (newId) seenNewIds.add(newId);
        const chain = newId ? chains[newId] || null : null;
        const item = {
          filename,
          path: fullPath,
          title: meta.title || filename,
          createdAt: meta.createdAt || null,
          sourceConversationId: meta.sourceConversationId || null,
          newConversationId: newId,
          relayRound: chain?.relayRound || meta.relayRound || null,
          rootConversationId: chain?.rootConversationId || meta.rootConversationId || meta.sourceConversationId || null,
          rootGoal: chain?.rootGoal || null,
          pinnedConstraints: Array.isArray(chain?.pinnedConstraints) ? chain.pinnedConstraints : [],
          startMode: chain?.startMode || meta.startMode || null,
          triggerReason: meta.triggerReason || null,
          resolvedModel: meta.resolvedModel || null,
          projectId: meta.projectId || chain?.projectId || 'outside-of-project',
        };
        if (projectFilter && item.projectId !== projectFilter) continue;
        if (rootFilter && item.rootConversationId !== rootFilter) continue;
        archiveItems.push(item);
      }
    }

    if (!groupByRoot) {
      const out = { handoffsDir, items: archiveItems.slice(0, limit) };
      if (includeCloud) {
        const cloud = await searchCloudHandoffs({
          cloudSync: config.cloudSync,
          domain: cloudDomain,
          projectId: projectFilter,
          limit,
        });
        out.cloudStatus = { available: cloud.available, domain: cloud.domain || null, reason: cloud.reason || null, error: cloud.error || null };
        out.cloudItems = cloud.items;
      }
      return out;
    }

    // 合并 chains.json 中即使 markdown 已被清理的记录，构建完整接力链视图
    const allItems = [...archiveItems];
    for (const [newId, c] of Object.entries(chains)) {
      if (seenNewIds.has(newId)) continue;
      const proj = c?.projectId || 'outside-of-project';
      const rootId = c?.rootConversationId || c?.sourceConversationId || newId;
      if (projectFilter && proj !== projectFilter) continue;
      if (rootFilter && rootId !== rootFilter) continue;
      allItems.push({
        filename: null,
        path: c?.archivePath || null,
        archivePruned: true,
        title: c?.title || newId,
        createdAt: c?.createdAt || null,
        sourceConversationId: c?.sourceConversationId || null,
        newConversationId: newId,
        relayRound: c?.relayRound || null,
        rootConversationId: rootId,
        rootGoal: c?.rootGoal || null,
        pinnedConstraints: Array.isArray(c?.pinnedConstraints) ? c.pinnedConstraints : [],
        startMode: c?.startMode || null,
        triggerReason: null,
        resolvedModel: null,
        projectId: proj,
      });
    }

    const grouped = new Map();
    for (const item of allItems) {
      const rootKey = item.rootConversationId || item.newConversationId || item.title;
      if (!grouped.has(rootKey)) grouped.set(rootKey, []);
      grouped.get(rootKey).push(item);
    }
    const chainViews = [];
    for (const [rootConversationId, rows] of grouped.entries()) {
      rows.sort((a, b) => (Number(a.relayRound || 0) - Number(b.relayRound || 0)) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      const latest = rows[rows.length - 1];
      const firstGoal = rows.find((r) => r.rootGoal)?.rootGoal || null;
      const mergedConstraints = mergeConstraints([], rows.flatMap((r) => r.pinnedConstraints || []));
      chainViews.push({
        rootConversationId,
        title: latest?.title || rootConversationId,
        projectId: latest?.projectId || 'outside-of-project',
        rootGoal: firstGoal,
        pinnedConstraints: mergedConstraints,
        totalRounds: rows.length,
        latestConversationId: latest?.newConversationId || null,
        latestArchivePath: latest?.path || null,
        latestCreatedAt: latest?.createdAt || null,
        items: rows,
      });
    }
    chainViews.sort((a, b) => String(b.latestCreatedAt || '').localeCompare(String(a.latestCreatedAt || '')));
    const out = { handoffsDir, chains: chainViews.slice(0, limit) };
    if (includeCloud) {
      const cloud = await searchCloudHandoffs({
        cloudSync: config.cloudSync,
        domain: cloudDomain,
        projectId: projectFilter,
        limit,
      });
      out.cloudStatus = { available: cloud.available, domain: cloud.domain || null, reason: cloud.reason || null, error: cloud.error || null };
      out.cloudItems = cloud.items;
    }
    return out;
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
