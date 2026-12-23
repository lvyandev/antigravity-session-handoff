import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CRITICAL_TIERS = Object.freeze([55, 70, 85]);
export const MAX_ROOT_GOAL_CHARS = 480;
export const MAX_ROLE_CHARTER_CHARS = 2400;

export const DEFAULT_CLOUD_SYNC = Object.freeze({
  enabled: false,
  endpoint: '',
  tokenFile: '',
  deviceLabel: '',
  defaultDomain: 'personal', // 'personal' | 'work'
  autoSync: true,
  timeoutMs: 3500,
  projectMap: {},
});

const OVERRIDABLE_KEYS = new Set([
  'handoffMode',
  'hardLockOnHandoff',
  'userBadgesEnabled',
  'markSourceTitle',
  'contextPctThreshold',
  'stepCountThreshold',
  'costUsdThreshold',
  'costTriggerEnabled',
  'cooldownSteps',
  'contextEscalationPct',
  'criticalContextPct',
  'criticalContextTiers',
  'maxAutoRelayRounds',
  'minRelayIntervalSteps',
  'defaultModel',
  'inheritAnnotations',
  'autoArchiveSource',
  'autoStandbyOnSoftStop',
  'cloudSyncEnabled',
]);

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  handoffMode: 'auto', // 'auto' | 'ask' | 'off'
  hardLockOnHandoff: true,
  userBadgesEnabled: true,
  markSourceTitle: true,
  contextPctThreshold: 45,
  stepCountThreshold: 120,
  costUsdThreshold: 15,
  costTriggerEnabled: false,
  cooldownSteps: 60,
  contextEscalationPct: 15,
  criticalContextPct: 55,
  criticalContextTiers: DEFAULT_CRITICAL_TIERS,
  maxAutoRelayRounds: 12,
  minRelayIntervalSteps: 3,
  archiveRetentionDays: 30,
  maxArchiveFiles: 50,
  maxUnresolvedReasks: 3,
  defaultModel: 'inherit',
  inheritAnnotations: true,
  autoArchiveSource: true,
  autoStandbyOnSoftStop: false,
  projectOverrides: {},
  cloudSync: DEFAULT_CLOUD_SYNC,
  snoozed: {},
  handedOff: {},
});

export const HANDED_OFF_TITLE_PREFIX = '[已交接] ';

const HANDOFF_LOCK_STALE_MS = 180_000;
const CONFIG_LOCK_STALE_MS = 15_000;
const CONFIG_LOCK_TIMEOUT_MS = 2_500;
const MAX_SNOOZED_ENTRIES = 100;
const MAX_HANDED_OFF_ENTRIES = 200;
const MAX_CHAIN_ENTRIES = 500;

const TSL_FLAG_COMPACTION = 1 << 0;
const TSL_FLAG_FAILED_ATTEMPT = 1 << 7;

const VALID_HANDOFF_MODES = new Set(['auto', 'ask', 'off']);
const APP_DATA_DIRS = Object.freeze(['antigravity', 'antigravity-ide', 'antigravity-cli']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + Math.max(1, ms);
    while (Date.now() < end) {
      // busy fallback
    }
  }
}

export function resolveDataDir(env = process.env, homeDir = homedir()) {
  const explicit = String(env?.SESSION_HANDOFF_DATA_DIR || '').trim();
  if (explicit && !explicit.includes('${')) return explicit;
  const pluginData = String(env?.PLUGIN_DATA || '').trim();
  if (pluginData && !pluginData.includes('${')) return pluginData;
  return join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'session-handoff');
}

export function resolveConfigPath(env = process.env, homeDir = homedir()) {
  return join(resolveDataDir(env, homeDir), 'config.json');
}

export function resolveChainsPath(env = process.env, homeDir = homedir()) {
  return join(resolveDataDir(env, homeDir), 'chains.json');
}

export function resolveHandoffsDir(env = process.env, homeDir = homedir()) {
  return join(resolveDataDir(env, homeDir), 'handoffs');
}

export function resolveLockedMarkerDir(env = process.env, homeDir = homedir()) {
  return join(resolveDataDir(env, homeDir), 'locked');
}

export function resolveLockedMarkerPath(conversationId, env = process.env, homeDir = homedir()) {
  return join(resolveLockedMarkerDir(env, homeDir), sanitizeIdSegment(conversationId));
}

export function syncLockedMarker(conversationId, locked, env = process.env, homeDir = homedir()) {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId) return;
  const markerDir = resolveLockedMarkerDir(env, homeDir);
  const markerPath = resolveLockedMarkerPath(cleanId, env, homeDir);
  try {
    mkdirSync(markerDir, { recursive: true });
    if (locked) {
      writeFileSync(markerPath, '', 'utf8');
    } else if (existsSync(markerPath)) {
      unlinkSync(markerPath);
    }
  } catch {
    // ignore marker sync errors; Node fallback still reads config.json
  }
}

export function syncAllLockedMarkers(config, env = process.env, homeDir = homedir()) {
  const markerDir = resolveLockedMarkerDir(env, homeDir);
  try {
    mkdirSync(markerDir, { recursive: true });
    const wanted = new Set();
    if (config?.hardLockOnHandoff !== false) {
      for (const convId of Object.keys(config?.handedOff || {})) {
        const cleanId = String(convId || '').trim();
        if (!cleanId) continue;
        const seg = sanitizeIdSegment(cleanId);
        wanted.add(seg);
        const fp = join(markerDir, seg);
        if (!existsSync(fp)) {
          writeFileSync(fp, '', 'utf8');
        }
      }
    }
    for (const name of readdirSync(markerDir)) {
      if (!wanted.has(name)) {
        try {
          unlinkSync(join(markerDir, name));
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

export function resolveGeminiDir(env = process.env, homeDir = homedir()) {
  return String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homeDir, '.gemini');
}

export function resolveSnapshotCandidates(env = process.env, homeDir = homedir()) {
  const explicit = String(env?.SESSION_HANDOFF_SNAPSHOT_FILE || '').trim();
  if (explicit) return [explicit];
  const geminiDir = resolveGeminiDir(env, homeDir);
  return APP_DATA_DIRS.map((appDir) =>
    join(geminiDir, appDir, 'sidecar_data', 'usage-monitor', 'panel', 'data', 'cli-status-snapshot.json')
  );
}

export function resolveLedgerDbCandidates(env = process.env, homeDir = homedir()) {
  const explicit = String(env?.SESSION_HANDOFF_LEDGER_DB || '').trim();
  if (explicit) return [explicit];
  const geminiDir = resolveGeminiDir(env, homeDir);
  return APP_DATA_DIRS.map((appDir) =>
    join(geminiDir, appDir, 'sidecar_data', 'usage-monitor', 'panel', 'data', 'trajectory_store.sqlite')
  );
}

export function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!filePath || !existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function finiteOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const num = Number(v);
  return Number.isFinite(num) ? num : null;
}

function clampNumber(val, min, max, fallback, integer = false) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(min, Math.min(max, num));
  return integer ? Math.round(clamped) : clamped;
}

function normalizeCriticalTiers(rawTiers, rawCriticalPct) {
  const basePct = clampNumber(rawCriticalPct, 35, 98, DEFAULT_CONFIG.criticalContextPct);
  const srcList = Array.isArray(rawTiers) && rawTiers.length > 0
    ? rawTiers
    : [basePct, ...DEFAULT_CRITICAL_TIERS.filter((t) => t > basePct)];
  const cleaned = [];
  const seen = new Set();
  for (const val of srcList) {
    const num = Number(val);
    if (!Number.isFinite(num)) continue;
    const clamped = Math.round(Math.max(35, Math.min(98, num)) * 10) / 10;
    if (!seen.has(clamped)) {
      seen.add(clamped);
      cleaned.push(clamped);
    }
  }
  cleaned.sort((a, b) => a - b);
  return cleaned.length > 0 ? cleaned.slice(0, 6) : [...DEFAULT_CRITICAL_TIERS];
}

function expandTildePath(rawPath, homeDir = homedir()) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return join(homeDir, s.slice(2));
  }
  return s;
}

export function parseWorkspaceUriToPath(workspaceUri) {
  const raw = String(workspaceUri || '').trim();
  if (!raw) return '';
  if (raw.toLowerCase().startsWith('file://')) {
    try {
      return fileURLToPath(raw);
    } catch {
      return decodeURIComponent(raw.replace(/^file:\/\//i, ''));
    }
  }
  return raw;
}

function normalizeMatchPath(rawPath, homeDir = homedir()) {
  const expanded = expandTildePath(parseWorkspaceUriToPath(rawPath), homeDir);
  return expanded.replace(/\\/g, '/').replace(/\/+$/, '');
}

function normalizeCloudSync(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawDomain = String(src.defaultDomain || '').trim().toLowerCase();
  const defaultDomain = rawDomain === 'work' ? 'work' : 'personal';
  const rawMap = src.projectMap && typeof src.projectMap === 'object' && !Array.isArray(src.projectMap)
    ? src.projectMap
    : {};
  const projectMap = {};
  for (const [key, val] of Object.entries(rawMap)) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey || !val || typeof val !== 'object') continue;
    const projId = String(val.projectId || val.project_id || '').trim();
    if (!projId) continue;
    const dRaw = String(val.domain || '').trim().toLowerCase();
    const domain = dRaw === 'work' || projId.toLowerCase().startsWith('work/') ? 'work' : 'personal';
    projectMap[cleanKey] = { domain, projectId: projId };
  }
  // 严禁把明文 token 写入 config.json，仅保留 tokenFile 路径
  const endpoint = String(src.endpoint || '').trim();
  const tokenFile = String(src.tokenFile || '').trim();
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CLOUD_SYNC.enabled,
    endpoint,
    tokenFile,
    deviceLabel: String(src.deviceLabel || '').trim().slice(0, 64),
    defaultDomain,
    autoSync: typeof src.autoSync === 'boolean' ? src.autoSync : DEFAULT_CLOUD_SYNC.autoSync,
    timeoutMs: clampNumber(src.timeoutMs, 800, 15000, DEFAULT_CLOUD_SYNC.timeoutMs, true),
    projectMap,
  };
}

function normalizeProjectOverrideEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.handoffMode === 'string') {
    const m = raw.handoffMode.trim().toLowerCase();
    if (VALID_HANDOFF_MODES.has(m)) out.handoffMode = m;
  }
  for (const boolKey of [
    'hardLockOnHandoff',
    'userBadgesEnabled',
    'markSourceTitle',
    'costTriggerEnabled',
    'inheritAnnotations',
    'autoArchiveSource',
    'autoStandbyOnSoftStop',
    'cloudSyncEnabled',
  ]) {
    if (typeof raw[boolKey] === 'boolean') out[boolKey] = raw[boolKey];
  }
  if (raw.contextPctThreshold !== undefined) {
    out.contextPctThreshold = clampNumber(raw.contextPctThreshold, 10, 95, DEFAULT_CONFIG.contextPctThreshold);
  }
  if (raw.stepCountThreshold !== undefined) {
    out.stepCountThreshold = clampNumber(raw.stepCountThreshold, 10, 5000, DEFAULT_CONFIG.stepCountThreshold, true);
  }
  if (raw.costUsdThreshold !== undefined) {
    out.costUsdThreshold = clampNumber(raw.costUsdThreshold, 1, 1000, DEFAULT_CONFIG.costUsdThreshold);
  }
  if (raw.cooldownSteps !== undefined) {
    out.cooldownSteps = clampNumber(raw.cooldownSteps, 5, 1000, DEFAULT_CONFIG.cooldownSteps, true);
  }
  if (raw.contextEscalationPct !== undefined) {
    out.contextEscalationPct = clampNumber(raw.contextEscalationPct, 5, 50, DEFAULT_CONFIG.contextEscalationPct);
  }
  if (Array.isArray(raw.criticalContextTiers) && raw.criticalContextTiers.length > 0) {
    out.criticalContextTiers = normalizeCriticalTiers(raw.criticalContextTiers, raw.criticalContextPct);
    out.criticalContextPct = out.criticalContextTiers[0];
  } else if (raw.criticalContextPct !== undefined) {
    out.criticalContextTiers = normalizeCriticalTiers(null, raw.criticalContextPct);
    out.criticalContextPct = out.criticalContextTiers[0];
  }
  if (raw.maxAutoRelayRounds !== undefined) {
    out.maxAutoRelayRounds = clampNumber(raw.maxAutoRelayRounds, 1, 50, DEFAULT_CONFIG.maxAutoRelayRounds, true);
  }
  if (raw.minRelayIntervalSteps !== undefined) {
    out.minRelayIntervalSteps = clampNumber(raw.minRelayIntervalSteps, 0, 500, DEFAULT_CONFIG.minRelayIntervalSteps, true);
  }
  if (typeof raw.defaultModel === 'string' && raw.defaultModel.trim()) {
    out.defaultModel = raw.defaultModel.trim();
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeProjectOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) continue;
    const norm = normalizeProjectOverrideEntry(val);
    if (norm) out[cleanKey] = norm;
  }
  return out;
}

/**
 * 解析当前会话生效配置（支持按 projectId > 最长 cwd 前缀 > 仓库目录名 覆写）。
 */
export function resolveEffectiveConfig(
  config,
  { projectId = '', cwd = '', workspaceUri = '', homeDir = homedir() } = {}
) {
  const base = normalizeConfig(config);
  const overrides = base.projectOverrides || {};
  const keys = Object.keys(overrides);
  if (keys.length === 0) {
    return {
      config: base,
      matchedKey: null,
      matchedBy: null,
      cloudSyncEnabled: Boolean(base.cloudSync?.enabled),
    };
  }

  const cleanProj = String(projectId || '').trim();
  if (cleanProj && cleanProj !== 'outside-of-project' && overrides[cleanProj]) {
    const ov = overrides[cleanProj];
    return {
      config: normalizeConfig({ ...base, ...ov, projectOverrides: base.projectOverrides, cloudSync: base.cloudSync }),
      matchedKey: cleanProj,
      matchedBy: 'projectId',
      cloudSyncEnabled: typeof ov.cloudSyncEnabled === 'boolean' ? ov.cloudSyncEnabled : Boolean(base.cloudSync?.enabled),
    };
  }

  const normCwd = normalizeMatchPath(cwd || workspaceUri, homeDir);
  if (normCwd) {
    const lowCwd = normCwd.toLowerCase();
    let bestPrefixKey = null;
    let bestPrefixLen = -1;
    for (const k of keys) {
      if (!k.includes('/') && !k.includes('\\') && !k.startsWith('~')) continue;
      const normK = normalizeMatchPath(k, homeDir).toLowerCase();
      if (!normK) continue;
      if ((lowCwd === normK || lowCwd.startsWith(`${normK}/`)) && normK.length > bestPrefixLen) {
        bestPrefixKey = k;
        bestPrefixLen = normK.length;
      }
    }
    if (bestPrefixKey) {
      const ov = overrides[bestPrefixKey];
      return {
        config: normalizeConfig({ ...base, ...ov, projectOverrides: base.projectOverrides, cloudSync: base.cloudSync }),
        matchedKey: bestPrefixKey,
        matchedBy: 'cwdPrefix',
        cloudSyncEnabled: typeof ov.cloudSyncEnabled === 'boolean' ? ov.cloudSyncEnabled : Boolean(base.cloudSync?.enabled),
      };
    }

    const dirName = basename(normCwd).toLowerCase();
    if (dirName) {
      for (const k of keys) {
        if (k.includes('/') || k.includes('\\') || k.startsWith('~')) continue;
        if (k.toLowerCase() === dirName) {
          const ov = overrides[k];
          return {
            config: normalizeConfig({ ...base, ...ov, projectOverrides: base.projectOverrides, cloudSync: base.cloudSync }),
            matchedKey: k,
            matchedBy: 'basename',
            cloudSyncEnabled: typeof ov.cloudSyncEnabled === 'boolean' ? ov.cloudSyncEnabled : Boolean(base.cloudSync?.enabled),
          };
        }
      }
    }
  }

  return {
    config: base,
    matchedKey: null,
    matchedBy: null,
    cloudSyncEnabled: Boolean(base.cloudSync?.enabled),
  };
}

function parseTimestampMs(raw) {
  const ms = Date.parse(String(raw || ''));
  return Number.isFinite(ms) ? ms : 0;
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const archiveRetentionDays = clampNumber(
    src.archiveRetentionDays,
    1,
    365,
    DEFAULT_CONFIG.archiveRetentionDays,
    true
  );
  const maxArchiveFiles = clampNumber(
    src.maxArchiveFiles,
    5,
    500,
    DEFAULT_CONFIG.maxArchiveFiles,
    true
  );

  const rawMode = String(src.handoffMode || '').trim().toLowerCase();
  const handoffMode = VALID_HANDOFF_MODES.has(rawMode) ? rawMode : DEFAULT_CONFIG.handoffMode;

  const hasExplicitTiers = Array.isArray(src.criticalContextTiers) && src.criticalContextTiers.length > 0;
  const criticalContextTiers = normalizeCriticalTiers(
    hasExplicitTiers ? src.criticalContextTiers : null,
    src.criticalContextPct
  );
  const criticalContextPct = criticalContextTiers[0];

  const nowMs = Date.now();
  const snoozeMaxAgeMs = archiveRetentionDays * 86_400_000;
  const mutedMaxAgeMs = Math.max(90, archiveRetentionDays) * 86_400_000;

  const snoozedEntries = [];
  if (src.snoozed && typeof src.snoozed === 'object' && !Array.isArray(src.snoozed)) {
    for (const [convId, info] of Object.entries(src.snoozed)) {
      const cleanId = String(convId || '').trim();
      if (!cleanId || !info || typeof info !== 'object') continue;
      const muted = Boolean(info?.muted);
      const untilStep = finiteOrNull(info?.untilStep);
      const untilLlmStep = finiteOrNull(info?.untilLlmStep);
      const untilTrajectoryStep = finiteOrNull(info?.untilTrajectoryStep);
      const hasValidStep =
        (untilStep !== null && untilStep > 0) ||
        (untilLlmStep !== null && untilLlmStep > 0) ||
        (untilTrajectoryStep !== null && untilTrajectoryStep > 0);
      if (!muted && !hasValidStep) continue;

      const updatedAt = String(info?.updatedAt || '');
      const updatedMs = parseTimestampMs(updatedAt);
      if (updatedMs > 0) {
        const maxAge = muted ? mutedMaxAgeMs : snoozeMaxAgeMs;
        if (nowMs - updatedMs > maxAge) continue;
      }

      const basis =
        info?.basis === 'trajectory'
          ? 'trajectory'
          : info?.basis === 'llm'
            ? 'llm'
            : undefined;
      const baselineContextPct = finiteOrNull(info?.baselineContextPct);
      const normalized = {
        muted,
        untilStep: untilStep !== null && untilStep > 0 ? Math.round(untilStep) : 0,
        updatedAt,
        ...(untilLlmStep !== null && untilLlmStep > 0 ? { untilLlmStep: Math.round(untilLlmStep) } : {}),
        ...(untilTrajectoryStep !== null && untilTrajectoryStep > 0
          ? { untilTrajectoryStep: Math.round(untilTrajectoryStep) }
          : {}),
        ...(basis ? { basis } : {}),
        ...(baselineContextPct !== null ? { baselineContextPct } : {}),
      };
      snoozedEntries.push([cleanId, normalized, updatedMs]);
    }
  }
  snoozedEntries.sort((a, b) => b[2] - a[2]);
  const snoozedOut = {};
  for (const [cleanId, normalized] of snoozedEntries.slice(0, MAX_SNOOZED_ENTRIES)) {
    snoozedOut[cleanId] = normalized;
  }

  const handedEntries = [];
  const handedMaxAgeMs = Math.max(90, archiveRetentionDays) * 86_400_000;
  if (src.handedOff && typeof src.handedOff === 'object' && !Array.isArray(src.handedOff)) {
    for (const [convId, info] of Object.entries(src.handedOff)) {
      const cleanId = String(convId || '').trim();
      if (!cleanId || !info || typeof info !== 'object') continue;
      const newConversationId = String(info?.newConversationId || '').trim();
      if (!newConversationId) continue;
      const at = String(info?.at || '');
      const atMs = parseTimestampMs(at);
      if (atMs > 0 && nowMs - atMs > handedMaxAgeMs) continue;
      const relayRound = Number(info?.relayRound);
      const rootConversationId = String(info?.rootConversationId || '').trim();
      const startMode = info?.startMode === 'standby' ? 'standby' : info?.startMode === 'continue' ? 'continue' : undefined;
      handedEntries.push([
        cleanId,
        {
          newConversationId,
          title: String(info?.title || ''),
          archivePath: String(info?.archivePath || ''),
          at,
          ...(Number.isInteger(relayRound) && relayRound > 0 ? { relayRound } : {}),
          ...(rootConversationId ? { rootConversationId } : {}),
          ...(startMode ? { startMode } : {}),
          ...(info?.originalPinned === true ? { originalPinned: true } : {}),
        },
        atMs,
      ]);
    }
  }
  handedEntries.sort((a, b) => b[2] - a[2]);
  const handedOffOut = {};
  for (const [cleanId, normalized] of handedEntries.slice(0, MAX_HANDED_OFF_ENTRIES)) {
    handedOffOut[cleanId] = normalized;
  }

  const rawModel = String(src.defaultModel || '').trim();
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CONFIG.enabled,
    handoffMode,
    hardLockOnHandoff:
      typeof src.hardLockOnHandoff === 'boolean'
        ? src.hardLockOnHandoff
        : DEFAULT_CONFIG.hardLockOnHandoff,
    userBadgesEnabled:
      typeof src.userBadgesEnabled === 'boolean'
        ? src.userBadgesEnabled
        : DEFAULT_CONFIG.userBadgesEnabled,
    markSourceTitle:
      typeof src.markSourceTitle === 'boolean'
        ? src.markSourceTitle
        : DEFAULT_CONFIG.markSourceTitle,
    contextPctThreshold: clampNumber(
      src.contextPctThreshold,
      10,
      95,
      DEFAULT_CONFIG.contextPctThreshold
    ),
    stepCountThreshold: clampNumber(
      src.stepCountThreshold,
      10,
      5000,
      DEFAULT_CONFIG.stepCountThreshold,
      true
    ),
    costUsdThreshold: clampNumber(
      src.costUsdThreshold,
      1,
      1000,
      DEFAULT_CONFIG.costUsdThreshold
    ),
    costTriggerEnabled:
      typeof src.costTriggerEnabled === 'boolean'
        ? src.costTriggerEnabled
        : DEFAULT_CONFIG.costTriggerEnabled,
    cooldownSteps: clampNumber(
      src.cooldownSteps,
      5,
      1000,
      DEFAULT_CONFIG.cooldownSteps,
      true
    ),
    contextEscalationPct: clampNumber(
      src.contextEscalationPct,
      5,
      50,
      DEFAULT_CONFIG.contextEscalationPct
    ),
    criticalContextPct,
    criticalContextTiers,
    maxAutoRelayRounds: clampNumber(
      src.maxAutoRelayRounds,
      1,
      50,
      DEFAULT_CONFIG.maxAutoRelayRounds,
      true
    ),
    minRelayIntervalSteps: clampNumber(
      src.minRelayIntervalSteps,
      0,
      500,
      DEFAULT_CONFIG.minRelayIntervalSteps,
      true
    ),
    archiveRetentionDays,
    maxArchiveFiles,
    maxUnresolvedReasks: clampNumber(
      src.maxUnresolvedReasks,
      1,
      10,
      DEFAULT_CONFIG.maxUnresolvedReasks,
      true
    ),
    defaultModel: rawModel || DEFAULT_CONFIG.defaultModel,
    inheritAnnotations:
      typeof src.inheritAnnotations === 'boolean'
        ? src.inheritAnnotations
        : DEFAULT_CONFIG.inheritAnnotations,
    autoArchiveSource:
      typeof src.autoArchiveSource === 'boolean'
        ? src.autoArchiveSource
        : DEFAULT_CONFIG.autoArchiveSource,
    autoStandbyOnSoftStop:
      typeof src.autoStandbyOnSoftStop === 'boolean'
        ? src.autoStandbyOnSoftStop
        : DEFAULT_CONFIG.autoStandbyOnSoftStop,
    projectOverrides: normalizeProjectOverrides(src.projectOverrides),
    cloudSync: normalizeCloudSync(src.cloudSync),
    snoozed: snoozedOut,
    handedOff: handedOffOut,
  };
}

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isLockStale(lockDir, staleMs) {
  const owner = readJsonSafe(join(lockDir, 'owner.json'), null);
  const ownerPid = Number(owner?.pid || 0);
  if (ownerPid > 0 && !isProcessAlive(ownerPid)) {
    return true;
  }
  try {
    return Date.now() - statSync(lockDir).mtimeMs > staleMs;
  } catch {
    return true;
  }
}

/**
 * 原子目录互斥锁（mkdir 语义 + 死进程 PID 立即回收 + 可选短暂自旋等待）。
 */
export function acquireDirLock(
  lockDir,
  {
    staleMs = HANDOFF_LOCK_STALE_MS,
    timeoutMs = 0,
    busyMessage = 'LOCK_BUSY: lock is held by another active process',
  } = {}
) {
  mkdirSync(dirname(lockDir), { recursive: true });
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    try {
      mkdirSync(lockDir);
      try {
        writeFileSync(
          join(lockDir, 'owner.json'),
          JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
          'utf8'
        );
      } catch {
        // ignore owner write failure
      }
      return () => {
        try {
          rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (isLockStale(lockDir, staleMs)) {
        try {
          rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(busyMessage);
      }
      sleepSyncMs(15);
    }
  }
}

/**
 * 交接互斥锁：同一来源会话同一时刻只允许一个 create_handoff_conversation。
 */
export function acquireHandoffLock(conversationId, env = process.env, homeDir = homedir()) {
  const lockDir = join(
    resolveDataDir(env, homeDir),
    'locks',
    `${sanitizeIdSegment(conversationId || 'global')}.lock`
  );
  return acquireDirLock(lockDir, {
    staleMs: HANDOFF_LOCK_STALE_MS,
    timeoutMs: 0,
    busyMessage:
      'HANDOFF_IN_PROGRESS: 该会话已有一个交接正在创建中，禁止重复发起；请等待其完成并直接使用其返回的新会话链接。',
  });
}

function withConfigLock(fn, env = process.env, homeDir = homedir()) {
  const lockDir = join(resolveDataDir(env, homeDir), 'locks', '_config.lock');
  const release = acquireDirLock(lockDir, {
    staleMs: CONFIG_LOCK_STALE_MS,
    timeoutMs: CONFIG_LOCK_TIMEOUT_MS,
    busyMessage: 'CONFIG_LOCK_TIMEOUT: timed out acquiring config lock',
  });
  try {
    return fn();
  } finally {
    release();
  }
}

export function loadConfig(env = process.env, homeDir = homedir()) {
  const cfgPath = resolveConfigPath(env, homeDir);
  return normalizeConfig(readJsonSafe(cfgPath, {}));
}

export function saveConfig(patch, env = process.env, homeDir = homedir()) {
  return withConfigLock(() => {
    const cfgPath = resolveConfigPath(env, homeDir);
    const current = loadConfig(env, homeDir);
    const nextSnoozed = { ...current.snoozed };
    if (patch?.snoozed && typeof patch.snoozed === 'object') {
      for (const [k, v] of Object.entries(patch.snoozed)) {
        if (v === null) {
          delete nextSnoozed[k];
        } else {
          nextSnoozed[k] = v;
        }
      }
    }
    const nextHandedOff = { ...current.handedOff };
    if (patch?.handedOff && typeof patch.handedOff === 'object') {
      for (const [k, v] of Object.entries(patch.handedOff)) {
        if (v === null) {
          delete nextHandedOff[k];
        } else {
          nextHandedOff[k] = v;
        }
      }
    }
    const nextProjectOverrides = { ...(current.projectOverrides || {}) };
    if (patch?.projectOverrides && typeof patch.projectOverrides === 'object' && !Array.isArray(patch.projectOverrides)) {
      for (const [k, v] of Object.entries(patch.projectOverrides)) {
        const cleanKey = String(k || '').trim();
        if (!cleanKey) continue;
        if (v === null) {
          delete nextProjectOverrides[cleanKey];
        } else if (typeof v === 'object' && !Array.isArray(v)) {
          const mergedOv = { ...(nextProjectOverrides[cleanKey] || {}) };
          for (const [ok, ov] of Object.entries(v)) {
            if (!OVERRIDABLE_KEYS.has(ok)) continue;
            if (ov === null) delete mergedOv[ok];
            else mergedOv[ok] = ov;
          }
          if (Object.keys(mergedOv).length > 0) nextProjectOverrides[cleanKey] = mergedOv;
          else delete nextProjectOverrides[cleanKey];
        }
      }
    }
    let nextCloudSync = current.cloudSync || DEFAULT_CLOUD_SYNC;
    if (patch?.cloudSync && typeof patch.cloudSync === 'object' && !Array.isArray(patch.cloudSync)) {
      const nextMap = { ...(nextCloudSync.projectMap || {}) };
      if (patch.cloudSync.projectMap && typeof patch.cloudSync.projectMap === 'object' && !Array.isArray(patch.cloudSync.projectMap)) {
        for (const [mk, mv] of Object.entries(patch.cloudSync.projectMap)) {
          if (mv === null) delete nextMap[mk];
          else nextMap[mk] = mv;
        }
      }
      nextCloudSync = {
        ...nextCloudSync,
        ...patch.cloudSync,
        projectMap: nextMap,
      };
    }
    const merged = {
      ...current,
      ...(patch && typeof patch === 'object' ? patch : {}),
      projectOverrides: nextProjectOverrides,
      cloudSync: nextCloudSync,
      snoozed: nextSnoozed,
      handedOff: nextHandedOff,
    };
    const next = normalizeConfig(merged);
    atomicWriteJson(cfgPath, next);
    if (patch?.handedOff !== undefined || patch?.hardLockOnHandoff !== undefined) {
      syncAllLockedMarkers(next, env, homeDir);
    }
    return next;
  }, env, homeDir);
}

const GENERIC_CONSTRAINT_TOPICS = new Set([
  '注意',
  '注意事项',
  '要求',
  '提示',
  '说明',
  '备注',
  '约束',
  '红线',
  '避坑',
  '禁止',
  '严禁',
  '必须',
  '原则',
  '规则',
  '背景',
  '其他',
  '重要',
]);

/**
 * 清洗单条硬性约束：只剥离真正的列表项前缀（不破坏 **加粗** 与 1.76 等版本号），
 * 修复历史已损坏的半边粗体，并以句界优雅截断避免半词/半反引号切口。
 */
export function cleanConstraintText(raw, maxChars = 240) {
  let clean = String(raw || '').trim();
  if (!clean) return '';
  // 仅剥离真正的 Markdown 无序/有序列表前缀：- / • / 单个*(后接空白，保护 **bold**) / 编号(后接空白或顿号，保护 1.76)
  clean = clean
    .replace(/^\s*(?:[-•]|\*(?!\*))\s+/, '')
    .replace(/^\s*(?:\d+[.)）]\s+|\d+、\s*)/, '')
    .trim();
  if (!clean) return '';
  // 修复既有 chains.json 中曾被旧正则误剥左星号的半边加粗（如 `*共享根保护**：` 或 `严禁改动...**；`）
  const boldCount = (clean.match(/\*\*/g) || []).length;
  if (boldCount % 2 === 1 && !clean.startsWith('**')) {
    clean = clean.replace(/^\*?([^*\n]{1,80})\*\*/, '**$1**');
  }
  return truncateSmartMarkdown(clean, maxChars);
}

function normalizeConstraintFingerprint(text) {
  return String(text || '')
    .replace(/\*\*/g, '')
    .replace(/[`'"“”‘’「」【】]/g, '')
    .replace(/\/(?:Users|home)\/[^/\s:：;；,，()（）]+\//g, '~/')
    .replace(/[：:]/g, ':')
    .replace(/[；;]/g, ';')
    .replace(/[，,]/g, ',')
    .replace(/[（(]/g, '(')
    .replace(/[）)]/g, ')')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function stripConstraintTopicPrefix(normFp) {
  const idx = normFp.indexOf(':');
  if (idx > 0 && idx <= 28) {
    return normFp.slice(idx + 1).trim();
  }
  return normFp;
}

function extractConstraintTopicKey(normFp) {
  const idx = normFp.indexOf(':');
  if (idx <= 0 || idx > 28) return '';
  const rawLabel = normFp
    .slice(0, idx)
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, '')
    .trim();
  if (rawLabel.length < 3 || GENERIC_CONSTRAINT_TOPICS.has(rawLabel)) return '';
  // 归并历史被旧正则截掉 `1.` 的 `76规范` 与 `1.76规范红线`
  const canonical = rawLabel
    .replace(/^76(?=规范)/, '1.76')
    .replace(/(?:红线与契约|与契约|红线|规范红线|规范|原则|约束|保护|提示|口径|隔离红线|安全红线)$/, '');
  return canonical.length >= 3 && !GENERIC_CONSTRAINT_TOPICS.has(canonical) ? canonical : rawLabel;
}

export function normalizePinnedConstraints(raw, maxItems = 16) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/\r?\n/)
      : [];
  return mergePinnedConstraints(list, { maxItems });
}

/**
 * 按优先级顺序合并多来源硬性约束（新约束优先），自动按规范文本、同主题标签与前缀重合去重，
 * 防止跨多轮接力后出现同一红线堆叠多份或残留旧 worktree 僵尸约束。
 */
export function mergePinnedConstraints(...listsAndOpts) {
  let maxItems = 16;
  const lists = [...listsAndOpts];
  const last = lists[lists.length - 1];
  if (last && typeof last === 'object' && !Array.isArray(last) && Number.isFinite(Number(last.maxItems))) {
    maxItems = Math.max(1, Math.round(Number(last.maxItems)));
    lists.pop();
  }
  const out = [];
  const seenFull = new Set();
  const seenTopics = new Set();
  const seenBodies = [];
  for (const src of lists) {
    const arr = Array.isArray(src) ? src : [];
    for (const raw of arr) {
      const clean = cleanConstraintText(raw, 240);
      if (!clean) continue;
      const fp = normalizeConstraintFingerprint(clean);
      if (!fp || seenFull.has(fp)) continue;
      const topic = extractConstraintTopicKey(fp);
      if (topic && seenTopics.has(topic)) continue;
      const bodyCompact = stripConstraintTopicPrefix(fp).replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
      const fullCompact = fp.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
      const probe = bodyCompact.length >= 16 ? bodyCompact : fullCompact;
      if (probe.length >= 16) {
        const key16 = probe.slice(0, 18);
        const dupByBody = seenBodies.some(
          (prev) =>
            prev.startsWith(key16) ||
            probe.startsWith(prev.slice(0, 18)) ||
            (prev.length >= 24 && probe.includes(prev.slice(0, 24))) ||
            (probe.length >= 24 && prev.includes(probe.slice(0, 24)))
        );
        if (dupByBody) continue;
        seenBodies.push(probe);
      }
      seenFull.add(fp);
      if (topic) seenTopics.add(topic);
      out.push(clean);
      if (out.length >= maxItems) return out;
    }
  }
  return out;
}

/** 独立轻量接力链账本（不受 markdown 归档清理影响） */
export function loadChains(env = process.env, homeDir = homedir()) {
  const raw = readJsonSafe(resolveChainsPath(env, homeDir), {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw;
}

/** 沿 config.handedOff 链追踪当前会话的最终目标会话（防环，最多 32 跳） */
export function resolveLatestHandoffTarget(config, conversationId, maxHops = 32) {
  const startId = String(conversationId || '').trim();
  if (!startId) return null;
  const handedOff = config?.handedOff && typeof config.handedOff === 'object' ? config.handedOff : {};
  const directInfo = handedOff[startId];
  const directConversationId = String(directInfo?.newConversationId || '').trim();
  if (!directConversationId) return null;

  const visited = new Set([startId]);
  let curId = directConversationId;
  let lastInfo = directInfo;
  let hops = 1;

  while (hops < maxHops && !visited.has(curId)) {
    visited.add(curId);
    const nextInfo = handedOff[curId];
    const nextId = String(nextInfo?.newConversationId || '').trim();
    if (!nextId || visited.has(nextId)) break;
    curId = nextId;
    lastInfo = nextInfo;
    hops += 1;
  }

  return {
    directConversationId,
    targetConversationId: curId,
    title: String(lastInfo?.title || curId),
    hops,
    directInfo,
    targetInfo: lastInfo,
  };
}

export function recordChainEntry(newConversationId, entry, env = process.env, homeDir = homedir()) {
  const newId = String(newConversationId || '').trim();
  if (!newId) return null;
  const lockDir = join(resolveDataDir(env, homeDir), 'locks', '_chains.lock');
  const release = acquireDirLock(lockDir, {
    staleMs: CONFIG_LOCK_STALE_MS,
    timeoutMs: CONFIG_LOCK_TIMEOUT_MS,
    busyMessage: 'CHAINS_LOCK_TIMEOUT: timed out acquiring chains lock',
  });
  try {
    const chainsPath = resolveChainsPath(env, homeDir);
    const current = loadChains(env, homeDir);
    const rootGoal = truncateSmartMarkdown(entry?.rootGoal || '', MAX_ROOT_GOAL_CHARS);
    const pinnedConstraints = normalizePinnedConstraints(entry?.pinnedConstraints);
    const prevArchivePath = String(entry?.prevArchivePath || '').trim();
    const relayRound = Number.isInteger(Number(entry?.relayRound)) && Number(entry.relayRound) > 0
      ? Number(entry.relayRound)
      : 1;
    const startMode = entry?.startMode === 'standby' ? 'standby' : 'continue';
    const rawConsec = Number(entry?.consecutiveAutoRounds);
    const consecutiveAutoRounds = startMode === 'standby'
      ? 0
      : (Number.isInteger(rawConsec) && rawConsec >= 0 ? rawConsec : relayRound);
    const resolvedModel = String(entry?.resolvedModel || '').trim() || null;
    const anchorTitle = stripHandedOffPrefix(String(entry?.anchorTitle || '').trim()) || null;
    const roleCharter = truncateMultilineMarkdown(String(entry?.roleCharter || '').trim(), MAX_ROLE_CHARTER_CHARS) || null;
    const pinned = entry?.pinned === true;
    const record = {
      newConversationId: newId,
      sourceConversationId: String(entry?.sourceConversationId || '').trim() || null,
      rootConversationId: String(entry?.rootConversationId || '').trim() || newId,
      relayRound,
      consecutiveAutoRounds,
      title: String(entry?.title || ''),
      ...(anchorTitle ? { anchorTitle } : {}),
      ...(roleCharter ? { roleCharter } : {}),
      ...(pinned ? { pinned: true } : {}),
      archivePath: String(entry?.archivePath || ''),
      prevArchivePath: prevArchivePath || null,
      rootGoal: rootGoal || null,
      pinnedConstraints,
      startMode,
      ...(resolvedModel ? { resolvedModel } : {}),
      projectId: String(entry?.projectId || '').trim() || null,
      createdAt: String(entry?.createdAt || new Date().toISOString()),
    };
    const merged = { ...current, [newId]: record };
    const sorted = Object.entries(merged)
      .filter(([k, v]) => k && v && typeof v === 'object')
      .sort((a, b) => parseTimestampMs(b[1].createdAt) - parseTimestampMs(a[1].createdAt))
      .slice(0, MAX_CHAIN_ENTRIES);
    const out = Object.fromEntries(sorted);
    atomicWriteJson(chainsPath, out);
    return record;
  } finally {
    release();
  }
}

export function sanitizeIdSegment(raw) {
  return String(raw || 'unknown')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 80);
}

/** 提醒待决状态统一存放在插件数据目录，便于 MCP 服务端与各 Hook 共享 */
export function resolveStatePath(conversationId, env = process.env, homeDir = homedir()) {
  return join(resolveDataDir(env, homeDir), 'state', `${sanitizeIdSegment(conversationId)}.json`);
}

export function readPendingState(conversationId, env = process.env, homeDir = homedir()) {
  const st = readJsonSafe(resolveStatePath(conversationId, env, homeDir), {});
  return st && st.conversationId === conversationId ? st : {};
}

export function writePendingState(conversationId, state, env = process.env, homeDir = homedir()) {
  atomicWriteJson(resolveStatePath(conversationId, env, homeDir), {
    ...state,
    conversationId,
  });
}

/** 用户已对提醒做出选择（暂缓/免打扰/交接/解锁）：清零待决计数，保留 lastSeenModelName 等上下文 */
export function resolvePendingState(
  conversationId,
  resolution,
  env = process.env,
  homeDir = homedir()
) {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId) return;
  try {
    const prev = readPendingState(cleanId, env, homeDir);
    writePendingState(
      cleanId,
      {
        ...prev,
        pendingCount: 0,
        summaryRejectCount: 0,
        lastQualityIssues: null,
        resolution: String(resolution || ''),
        resolvedAt: new Date().toISOString(),
        ...(resolution === 'reopen' || resolution === 'unmute' ? { autoBlockedReason: null } : {}),
      },
      env,
      homeDir
    );
  } catch {
    // 状态写入失败不影响主流程
  }
}

function normalizeLoopbackAddress(addr) {
  return String(addr || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .replace(/^localhost(?=:|$)/i, '127.0.0.1');
}

function formatFetchFailure(err) {
  if (!err) return 'unknown error';
  const cause = err.cause;
  if (cause && typeof cause === 'object') {
    if (cause.code) {
      return cause.message ? `${cause.code} (${cause.message})` : String(cause.code);
    }
    if (Array.isArray(cause.errors) && cause.errors.length > 0) {
      const first = cause.errors[0];
      if (first?.code) return String(first.code);
      if (first?.message) return String(first.message);
    }
    if (cause.message) return String(cause.message);
  }
  return err instanceof Error ? err.message : String(err);
}

export function discoverLsEndpoints(
  env = process.env,
  homeDir = homedir(),
  { ppid = process.ppid } = {}
) {
  const envAddrRaw = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envCsrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const envEp =
    envAddrRaw && envCsrf
      ? {
          address: envAddrRaw.replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
          csrfToken: envCsrf,
          source: 'env',
          matchedParentPid: false,
        }
      : null;

  const geminiDir = resolveGeminiDir(env, homeDir);
  const daemonDirs = APP_DATA_DIRS.map((appDir) => join(geminiDir, appDir, 'daemon'));
  const targetPpid = Number(ppid || 0);

  const daemonCandidates = [];
  for (const dir of daemonDirs) {
    if (!existsSync(dir)) continue;
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const fullPath = join(dir, name);
      const parsed = readJsonSafe(fullPath, null);
      if (!parsed) continue;
      const httpPort = Number(parsed.httpPort || parsed.port || 0);
      const csrfToken = String(parsed.csrfToken || '').trim();
      const pid = Number(parsed.pid || 0);
      if (!Number.isInteger(httpPort) || httpPort <= 0 || !csrfToken) continue;
      if (pid > 0 && !isProcessAlive(pid)) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(fullPath).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      daemonCandidates.push({
        address: `127.0.0.1:${httpPort}`,
        csrfToken,
        pid,
        mtimeMs,
        source: fullPath,
        matchedParentPid: targetPpid > 1 && pid === targetPpid,
      });
    }
  }

  daemonCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const parentMatched = daemonCandidates.filter((c) => c.matchedParentPid);
  const otherDaemon = daemonCandidates.filter((c) => !c.matchedParentPid);

  const ordered = [];
  if (parentMatched.length > 0) ordered.push(...parentMatched);
  if (envEp) ordered.push(envEp);
  if (otherDaemon.length > 0) ordered.push(...otherDaemon);

  const seen = new Set();
  const deduped = [];
  for (const item of ordered) {
    const key = `${normalizeLoopbackAddress(item.address)}|${item.csrfToken}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      address: item.address,
      csrfToken: item.csrfToken,
      source: item.source,
      matchedParentPid: Boolean(item.matchedParentPid),
    });
  }
  return deduped;
}

export function discoverLsEndpoint(
  env = process.env,
  homeDir = homedir(),
  options = {}
) {
  return discoverLsEndpoints(env, homeDir, options)[0] || null;
}

export async function callConversationService(
  method,
  body = {},
  {
    env = process.env,
    homeDir = homedir(),
    lsAddress = '',
    csrfToken = '',
    ppid = process.ppid,
  } = {}
) {
  const endpoints =
    lsAddress && csrfToken
      ? [
          {
            address: String(lsAddress).replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
            csrfToken,
            source: 'explicit',
            matchedParentPid: false,
          },
        ]
      : discoverLsEndpoints(env, homeDir, { ppid });

  if (endpoints.length === 0) {
    throw new Error('Antigravity Language Server endpoint or CSRF token not found');
  }

  const attempts = [];
  let lastErr = null;
  for (let i = 0; i < endpoints.length; i += 1) {
    const endpoint = endpoints[i];
    const hasMore = i + 1 < endpoints.length;
    const url = `http://${endpoint.address}/product.v1.ConversationService/${method}`;
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': endpoint.csrfToken,
        },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const reason = formatFetchFailure(err);
      attempts.push(`${endpoint.address} [${endpoint.source}] -> ${reason}`);
      lastErr = err;
      if (hasMore) continue;
      const wrapped = new Error(
        `ConversationService/${method} failed across ${attempts.length} endpoint(s): ${attempts.join('; ')}`,
        { cause: err }
      );
      wrapped.attempts = attempts;
      throw wrapped;
    }

    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const detail = parsed?.message || text.slice(0, 240) || res.statusText;
      const isAuthStale = res.status === 401 || res.status === 403;
      if (isAuthStale && hasMore) {
        attempts.push(`${endpoint.address} [${endpoint.source}] -> HTTP ${res.status}: ${detail}`);
        lastErr = new Error(`HTTP ${res.status}: ${detail}`);
        continue;
      }
      const msg =
        attempts.length > 0
          ? `ConversationService/${method} failed (HTTP ${res.status} at ${endpoint.address} [${endpoint.source}]): ${detail} (after ${attempts.join('; ')})`
          : `ConversationService/${method} failed (HTTP ${res.status}): ${detail}`;
      const err = new Error(msg);
      err.status = res.status;
      err.detail = detail;
      err.attempts = [...attempts, `${endpoint.address} [${endpoint.source}] -> HTTP ${res.status}`];
      throw err;
    }
    return parsed ?? {};
  }

  const fallbackErr = new Error(
    `ConversationService/${method} failed across ${attempts.length} endpoint(s): ${attempts.join('; ')}`,
    lastErr ? { cause: lastErr } : undefined
  );
  fallbackErr.attempts = attempts;
  throw fallbackErr;
}

export function readUsageMonitorSnapshot(
  conversationId = '',
  env = process.env,
  homeDir = homedir()
) {
  const candidates = resolveSnapshotCandidates(env, homeDir);
  let bestMatched = null;
  let bestAny = null;
  for (const snapPath of candidates) {
    if (!existsSync(snapPath)) continue;
    const snap = readJsonSafe(snapPath, null);
    const active = snap?.activeConversation;
    if (!active || typeof active !== 'object') continue;
    const cascadeId = String(active.cascadeId || '').trim();
    const updatedAtMs = Number(snap?.updatedAtMs || 0);
    const row = {
      available: true,
      matched: Boolean(conversationId && cascadeId && conversationId === cascadeId),
      source: 'snapshot',
      cascadeId,
      usedPct: Number(active.usedPct || 0),
      stepCount: Number(active.stepCount || 0),
      sessionCostUsd: Number(active.sessionCostUsd || 0),
      latestPromptTokens: Number(active.latestPromptTokens || 0),
      latestCacheHitPct: Number(active.latestCacheHitPct || 0),
      updatedAtMs,
      snapshotPath: snapPath,
    };
    if (row.matched && (!bestMatched || row.updatedAtMs > bestMatched.updatedAtMs)) {
      bestMatched = row;
    }
    if (!bestAny || row.updatedAtMs > bestAny.updatedAtMs) {
      bestAny = row;
    }
  }
  if (bestMatched) return bestMatched;
  if (bestAny) return bestAny;
  return {
    available: false,
    matched: false,
    source: 'none',
    cascadeId: '',
    usedPct: 0,
    stepCount: 0,
    sessionCostUsd: 0,
    latestPromptTokens: 0,
    latestCacheHitPct: 0,
    updatedAtMs: 0,
  };
}

let sqliteLoadPromise = null;

async function loadNodeSqlite() {
  if (!sqliteLoadPromise) {
    sqliteLoadPromise = import('node:sqlite')
      .then((mod) => (typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null))
      .catch(() => null);
  }
  return sqliteLoadPromise;
}

function sqlStringLiteral(val) {
  return `'${String(val || '').replace(/'/g, "''")}'`;
}

function queryLedgerRowsViaCli(dbPath, conversationId) {
  const idLit = sqlStringLiteral(conversationId);
  const convRaw = execFileSync(
    'sqlite3',
    [
      '-readonly',
      '-json',
      dbPath,
      `SELECT cascade_id, step_count, updated_at_ms, meta_json FROM conversations WHERE cascade_id = ${idLit} LIMIT 1;`,
    ],
    {
      timeout: 1500,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }
  ).trim();
  const convRows = convRaw ? JSON.parse(convRaw) : [];
  if (!Array.isArray(convRows) || convRows.length === 0) return null;

  const stepRaw = execFileSync(
    'sqlite3',
    [
      '-readonly',
      '-json',
      dbPath,
      `SELECT pos, accounting_json, detail_json FROM steps WHERE cascade_id = ${idLit} ORDER BY pos DESC LIMIT 8;`,
    ],
    {
      timeout: 1500,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }
  ).trim();
  const stepRows = stepRaw ? JSON.parse(stepRaw) : [];
  return { convRow: convRows[0], stepRows: Array.isArray(stepRows) ? stepRows : [] };
}

function parseLedgerSession(convRow, stepRows, dbPath) {
  if (!convRow || !convRow.cascade_id) return null;
  let meta = {};
  try {
    meta = convRow.meta_json ? JSON.parse(convRow.meta_json) : {};
  } catch {
    meta = {};
  }
  const cascadeId = String(convRow.cascade_id).trim();
  const parentConversationId = String(meta?.parentConversationId || '').trim();
  const rootConversationId = String(meta?.rootConversationId || '').trim();
  const isSubagent = Boolean(parentConversationId && parentConversationId !== cascadeId);
  const subagentRefs = Array.isArray(meta?.subagentRefs) ? meta.subagentRefs : [];
  const mainStepCount = Math.max(0, Number(convRow.step_count || 0));
  const rawStepCount = Math.max(0, Number(meta?.rawStepCount || 0));
  const updatedAtMs = Math.max(0, Number(meta?.lastModifiedMs || convRow.updated_at_ms || 0));

  const modelLimits = new Map();
  if (Array.isArray(meta?._stepFlags?.modelLimits)) {
    for (const entry of meta._stepFlags.modelLimits) {
      if (Array.isArray(entry) && entry[0] && Number(entry[1]) > 0) {
        modelLimits.set(String(entry[0]), Number(entry[1]));
      }
    }
  }

  let contextTokens = 0;
  let limitTokens = 0;
  let latestCacheHitPct = 0;
  let latestModelKey = '';
  let latestResponseModel = '';
  let latestModelDisplayName = '';

  const ordered = Array.isArray(stepRows) ? stepRows : [];
  for (const sr of ordered) {
    let acc = null;
    let det = null;
    try {
      acc = sr?.accounting_json ? JSON.parse(sr.accounting_json) : null;
    } catch {
      acc = null;
    }
    try {
      det = sr?.detail_json ? JSON.parse(sr.detail_json) : null;
    } catch {
      det = null;
    }
    if (!Array.isArray(acc)) continue;
    const flags = Number(acc[2] || 0);
    if (flags & TSL_FLAG_FAILED_ATTEMPT) continue;

    if (!latestModelKey) {
      latestModelKey = String(acc[3] || '').trim();
      latestResponseModel = String(acc[4] || '').trim();
      latestModelDisplayName = String(acc[6] || '').trim();
    }

    const inTok = Math.max(0, Number(acc[9] || 0));
    const cacheTok = Math.max(0, Number(acc[10] || 0));
    const outTok = Math.max(0, Number(acc[11] || 0));
    const promptTok = inTok + cacheTok;
    const isCompaction = Boolean(flags & TSL_FLAG_COMPACTION);
    const estCtx = Math.max(0, Number(det?.estimatedContextTokens || 0));

    if (contextTokens === 0) {
      if (isCompaction && estCtx > 0) {
        contextTokens = estCtx;
      } else if (promptTok > 0) {
        contextTokens = promptTok + outTok;
      } else if (estCtx > 0) {
        contextTokens = estCtx;
      }
      if (promptTok > 0) {
        latestCacheHitPct = Math.round((cacheTok / promptTok) * 1000) / 10;
      }
    }

    if (limitTokens === 0) {
      const reported = Math.max(0, Number(det?.reportedContextLimitTokens || 0));
      const budget = Math.max(0, Number(det?.maxContextBudgetTokens || 0));
      if (reported > 0) limitTokens = reported;
      else if (!isCompaction && budget > 0) limitTokens = budget;
      else if (latestModelKey && modelLimits.has(latestModelKey)) {
        limitTokens = modelLimits.get(latestModelKey);
      }
    }

    if (contextTokens > 0 && limitTokens > 0) break;
  }

  if (limitTokens === 0 && latestModelKey && modelLimits.has(latestModelKey)) {
    limitTokens = modelLimits.get(latestModelKey);
  }
  const usedPct =
    contextTokens > 0 && limitTokens > 0
      ? Math.min(100, Math.round((contextTokens / limitTokens) * 1000) / 10)
      : null;

  return {
    available: true,
    matched: true,
    source: 'ledger',
    dbPath,
    cascadeId,
    isSubagent,
    parentConversationId: parentConversationId || null,
    rootConversationId: rootConversationId || null,
    mainStepCount,
    stepCount: mainStepCount,
    subagentCount: subagentRefs.length,
    rawStepCount,
    usedPct,
    limitTokens,
    latestPromptTokens: contextTokens,
    latestCacheHitPct,
    latestModelKey,
    latestResponseModel,
    latestModelDisplayName,
    updatedAtMs,
    title: String(meta?.title || '').trim(),
    workspaceUri: String(meta?.workspaceUri || '').trim(),
    workspacePath: parseWorkspaceUriToPath(meta?.workspaceUri),
  };
}

/**
 * 直接只读查询 usage-monitor 的 trajectory_store.sqlite（毫秒级、零子进程超时、天然隔离主会话与子代理）。
 */
export async function readUsageMonitorLedgerSession(
  conversationId,
  env = process.env,
  homeDir = homedir()
) {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId) return null;

  const candidates = resolveLedgerDbCandidates(env, homeDir);
  const DatabaseSync = await loadNodeSqlite();

  let best = null;
  for (const dbPath of candidates) {
    if (!existsSync(dbPath)) continue;
    try {
      let rowPair = null;
      if (DatabaseSync) {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const convRow = db
            .prepare(
              'SELECT cascade_id, step_count, updated_at_ms, meta_json FROM conversations WHERE cascade_id = ? LIMIT 1'
            )
            .get(cleanId);
          if (convRow) {
            const stepRows = db
              .prepare(
                'SELECT pos, accounting_json, detail_json FROM steps WHERE cascade_id = ? ORDER BY pos DESC LIMIT 8'
              )
              .all(cleanId);
            rowPair = { convRow, stepRows };
          }
        } finally {
          try {
            db.close();
          } catch {
            // ignore close error
          }
        }
      } else {
        rowPair = queryLedgerRowsViaCli(dbPath, cleanId);
      }

      if (!rowPair) continue;
      const parsed = parseLedgerSession(rowPair.convRow, rowPair.stepRows, dbPath);
      if (parsed && (!best || parsed.updatedAtMs > best.updatedAtMs)) {
        best = parsed;
      }
    } catch {
      // Try next DB candidate
    }
  }
  return best;
}

/**
 * 统一会话指标源：优先直读 SQLite 主会话账本（去子代理污染 + 多窗口精确），
 * 若实时快照更新时间戳更新，则合并其最新 usedPct 与展示用 sessionCostUsd。
 */
export async function getConversationMetrics(
  conversationId,
  env = process.env,
  homeDir = homedir()
) {
  const cleanId = String(conversationId || '').trim();
  const snap = readUsageMonitorSnapshot(cleanId, env, homeDir);
  const ledger = cleanId ? await readUsageMonitorLedgerSession(cleanId, env, homeDir) : null;

  if (ledger) {
    const snapFresher = Boolean(
      snap.matched &&
      snap.usedPct > 0 &&
      snap.updatedAtMs > 0 &&
      snap.updatedAtMs >= ledger.updatedAtMs
    );
    const usedPct = snapFresher
      ? snap.usedPct
      : ledger.usedPct !== null
        ? ledger.usedPct
        : snap.matched
          ? snap.usedPct
          : null;
    const latestPromptTokens = snapFresher && snap.latestPromptTokens > 0
      ? snap.latestPromptTokens
      : ledger.latestPromptTokens || (snap.matched ? snap.latestPromptTokens : 0);
    const latestCacheHitPct = snapFresher && snap.latestCacheHitPct > 0
      ? snap.latestCacheHitPct
      : ledger.latestCacheHitPct || (snap.matched ? snap.latestCacheHitPct : 0);

    return {
      available: true,
      matched: true,
      source: snapFresher ? 'ledger+snapshot' : 'ledger',
      cascadeId: cleanId,
      isSubagent: ledger.isSubagent,
      parentConversationId: ledger.parentConversationId,
      rootConversationId: ledger.rootConversationId,
      mainStepCount: ledger.mainStepCount,
      stepCount: ledger.mainStepCount,
      subagentCount: ledger.subagentCount,
      rawStepCount: ledger.rawStepCount,
      usedPct,
      limitTokens: ledger.limitTokens,
      latestPromptTokens,
      latestCacheHitPct,
      sessionCostUsd: snap.matched ? snap.sessionCostUsd : 0,
      costIncludesSubagents: Boolean(snap.matched && ledger.subagentCount > 0),
      latestModelKey: ledger.latestModelKey,
      latestResponseModel: ledger.latestResponseModel,
      latestModelDisplayName: ledger.latestModelDisplayName,
      updatedAtMs: Math.max(ledger.updatedAtMs, snap.matched ? snap.updatedAtMs : 0),
      title: ledger.title,
      workspaceUri: ledger.workspaceUri || '',
      workspacePath: ledger.workspacePath || '',
    };
  }

  if (snap.matched) {
    return {
      available: true,
      matched: true,
      source: 'snapshot',
      cascadeId: cleanId,
      isSubagent: false,
      parentConversationId: null,
      rootConversationId: null,
      mainStepCount: snap.stepCount,
      stepCount: snap.stepCount,
      subagentCount: 0,
      rawStepCount: 0,
      usedPct: snap.usedPct,
      limitTokens: 0,
      latestPromptTokens: snap.latestPromptTokens,
      latestCacheHitPct: snap.latestCacheHitPct,
      sessionCostUsd: snap.sessionCostUsd,
      costIncludesSubagents: false,
      latestModelKey: '',
      latestResponseModel: '',
      latestModelDisplayName: '',
      updatedAtMs: snap.updatedAtMs,
      title: '',
      workspaceUri: '',
      workspacePath: '',
    };
  }

  return {
    available: snap.available,
    matched: false,
    source: 'none',
    cascadeId: cleanId,
    isSubagent: false,
    parentConversationId: null,
    rootConversationId: null,
    mainStepCount: null,
    stepCount: 0,
    subagentCount: 0,
    rawStepCount: 0,
    usedPct: null,
    limitTokens: 0,
    latestPromptTokens: 0,
    latestCacheHitPct: 0,
    sessionCostUsd: 0,
    costIncludesSubagents: false,
    latestModelKey: '',
    latestResponseModel: '',
    latestModelDisplayName: '',
    updatedAtMs: snap.updatedAtMs,
    title: '',
    workspaceUri: '',
    workspacePath: '',
  };
}

/** 兼容旧导出：改为直接走毫秒级 SQLite 账本，不再启动 6s 的 cli-usage.mjs 子进程 */
export async function queryUsageMonitorSessionFallback(
  conversationId,
  homeDir = homedir(),
  env = process.env
) {
  return readUsageMonitorLedgerSession(conversationId, env, homeDir);
}

/**
 * 统一触发判定状态机（PreInvocation / Stop / handoff_status 共用单一事实源）。
 */
export function evaluateHandoffDecision({
  config,
  metrics,
  state = {},
  snoozeInfo = null,
  trajectorySteps = 0,
  currentRelayRound = 0,
  consecutiveAutoRounds = null,
  phase = 'stop', // 'pre' | 'stop' | 'status'
} = {}) {
  const cfg = normalizeConfig(config);
  const traj = Number.isFinite(Number(trajectorySteps)) ? Math.max(0, Number(trajectorySteps)) : 0;
  const matched = Boolean(metrics?.matched);
  const usedPct = matched ? finiteOrNull(metrics?.usedPct) : null;
  const mainSteps = matched ? finiteOrNull(metrics?.mainStepCount ?? metrics?.stepCount) : null;
  const costUsd = matched ? Number(metrics?.sessionCostUsd || 0) : 0;
  const costIncludesSubagents = Boolean(metrics?.costIncludesSubagents);
  const trajectoryThreshold = cfg.stepCountThreshold * 3;
  const trajectoryCooldown = cfg.cooldownSteps * 3;

  const prevPending = Number(state?.pendingCount || 0);
  const prevAlertCtx = finiteOrNull(state?.lastAlertContextPct);
  const prevFiredRaw = Array.isArray(state?.criticalTiersFired) ? state.criticalTiersFired : [];
  let firedTiers = prevFiredRaw
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n));

  // 上下文压缩复位：当 usedPct 从高于阈值回落至阈值 - 10% 以下时清零旧告警状态
  const resetFloor = Math.max(5, cfg.contextPctThreshold - 10);
  const compactionReset = Boolean(
    usedPct !== null &&
    usedPct < resetFloor &&
    (prevAlertCtx !== null && prevAlertCtx >= cfg.contextPctThreshold ||
      firedTiers.length > 0 ||
      prevPending > 0)
  );
  if (compactionReset) {
    firedTiers = [];
  } else if (usedPct !== null) {
    // 清除已显著回落（低于档位 - 5%）的阶梯标记，允许再次升高时重新告警
    firedTiers = firedTiers.filter((t) => usedPct >= t - 5);
  }

  // 上下文基线：取最近一次暂缓或提醒时的值（压缩复位后以当前值为准）
  const snoozeBase = finiteOrNull(snoozeInfo?.baselineContextPct);
  const alertBase = compactionReset ? null : prevAlertCtx;
  const snoozeTs = parseTimestampMs(snoozeInfo?.updatedAt);
  const alertTs = parseTimestampMs(state?.lastAlertAt);
  let baselineCtx = snoozeBase ?? alertBase;
  if (snoozeBase !== null && alertBase !== null) {
    baselineCtx = alertTs >= snoozeTs ? alertBase : snoozeBase;
  }

  // 阶梯危险线：每跨入新的一档（如 80 / 88 / 93%）均可突破冷却再次唤醒
  let crossedCriticalTier = null;
  if (usedPct !== null) {
    for (const tier of cfg.criticalContextTiers) {
      if (usedPct >= tier && !firedTiers.includes(tier)) {
        crossedCriticalTier = tier;
      }
    }
  }

  const escalatedByDelta = Boolean(
    !compactionReset &&
    usedPct !== null &&
    baselineCtx !== null &&
    usedPct - baselineCtx >= cfg.contextEscalationPct
  );
  const contextEscalated = escalatedByDelta || crossedCriticalTier !== null;

  // 暂缓检查：严格按同口径比较，禁止把 llmSteps 与 trajectorySteps 按 3x 混比
  let snoozedSuppressed = false;
  if (snoozeInfo && !snoozeInfo.muted && !contextEscalated) {
    const untilLlm = finiteOrNull(snoozeInfo.untilLlmStep) ??
      (snoozeInfo.basis === 'llm' ? finiteOrNull(snoozeInfo.untilStep) : null);
    const untilTraj = finiteOrNull(snoozeInfo.untilTrajectoryStep) ??
      (snoozeInfo.basis === 'trajectory' ? finiteOrNull(snoozeInfo.untilStep) : null);
    if (mainSteps !== null && untilLlm !== null && untilLlm > 0) {
      snoozedSuppressed = mainSteps < untilLlm;
    } else if (untilTraj !== null && untilTraj > 0 && traj > 0) {
      snoozedSuppressed = traj < untilTraj;
    }
  }

  // 软/硬触发原因
  const reasons = [];
  if (matched) {
    if (crossedCriticalTier !== null) {
      reasons.push(`上下文突破危险线 ${usedPct.toFixed(1)}%（≥ ${crossedCriticalTier}%）`);
    } else if (escalatedByDelta && baselineCtx !== null) {
      reasons.push(`上下文较上次再增 +${(usedPct - baselineCtx).toFixed(1)}%（当前 ${usedPct.toFixed(1)}%）`);
    }
    if (usedPct !== null && usedPct >= cfg.contextPctThreshold) {
      reasons.push(`主会话上下文 ${usedPct.toFixed(1)}%（≥ 阈值 ${cfg.contextPctThreshold}%）`);
    }
    if (mainSteps !== null && mainSteps >= cfg.stepCountThreshold) {
      reasons.push(`主会话调用 ${mainSteps} 步（≥ 阈值 ${cfg.stepCountThreshold} 步）`);
    }
    if (cfg.costTriggerEnabled && !costIncludesSubagents && costUsd >= cfg.costUsdThreshold) {
      reasons.push(`主会话估算 $${costUsd.toFixed(2)}（≥ 阈值 $${cfg.costUsdThreshold}）`);
    }
  } else if (traj >= trajectoryThreshold) {
    reasons.push(`内部轨迹 ${traj} 步（≥ 兜底阈值 ${trajectoryThreshold} 步）`);
  }

  const thresholdReached = reasons.length > 0;
  const isCritical = crossedCriticalTier !== null ||
    (usedPct !== null && usedPct >= cfg.criticalContextTiers[0] && escalatedByDelta);

  // 自动接力护栏：连续无人值守轮数 + 接力后最小步数间隔（严格绑定 thresholdReached，避免新窗 0 步误报）
  const effectiveConsecutive =
    consecutiveAutoRounds !== null &&
    consecutiveAutoRounds !== undefined &&
    Number.isFinite(Number(consecutiveAutoRounds))
      ? Math.max(0, Number(consecutiveAutoRounds))
      : currentRelayRound;
  let autoBlockedReason = null;
  if (cfg.handoffMode === 'auto') {
    if (effectiveConsecutive >= cfg.maxAutoRelayRounds) {
      if (thresholdReached || phase === 'status') {
        autoBlockedReason = `max_auto_relay_rounds_reached (${effectiveConsecutive}/${cfg.maxAutoRelayRounds})`;
      }
    } else if (
      thresholdReached &&
      currentRelayRound > 0 &&
      matched &&
      mainSteps !== null &&
      mainSteps < cfg.minRelayIntervalSteps &&
      crossedCriticalTier === null
    ) {
      autoBlockedReason = `min_relay_interval_not_met (${mainSteps}/${cfg.minRelayIntervalSteps})`;
    }
  }

  // 未作答提醒冷却（覆盖 ask 模式及连续自动轮数达上限后转人工询问场景，避免反复弹窗或拖爆上下文）
  const effectivePending = compactionReset ? 0 : prevPending;
  const isMaxRoundsCapped = Boolean(
    autoBlockedReason && autoBlockedReason.startsWith('max_auto_relay_rounds_reached')
  );
  const reaskLimit = cfg.handoffMode === 'auto' && isMaxRoundsCapped ? 1 : cfg.maxUnresolvedReasks;
  let reaskCooldownSuppressed = false;
  if (
    phase !== 'status' &&
    effectivePending >= reaskLimit &&
    !contextEscalated &&
    (cfg.handoffMode === 'ask' || isMaxRoundsCapped)
  ) {
    const prevLlm = finiteOrNull(state?.lastAlertLlmStep);
    const prevTraj = finiteOrNull(state?.lastAlertTrajectoryStep);
    if (mainSteps !== null && prevLlm !== null && mainSteps - prevLlm < cfg.cooldownSteps) {
      reaskCooldownSuppressed = true;
    } else if (
      (mainSteps === null || prevLlm === null) &&
      prevTraj !== null &&
      traj > 0 &&
      traj - prevTraj < trajectoryCooldown
    ) {
      reaskCooldownSuppressed = true;
    }
  }

  let shouldTrigger = false;
  let softStopSkipped = false;
  if (!cfg.enabled || cfg.handoffMode === 'off' || snoozeInfo?.muted) {
    shouldTrigger = false;
  } else if (phase === 'pre') {
    // PreInvocation 仅在新跨越危险阶梯线（或已处危险区且明显再涨）时轻量提醒，软阈值交由 Stop Hook 或手动交接处理
    shouldTrigger = thresholdReached && isCritical && !snoozedSuppressed;
  } else if (phase === 'stop') {
    if (cfg.handoffMode === 'auto' && !isCritical && cfg.autoStandbyOnSoftStop !== true) {
      // v2.4.1 默认策略：任务已正常收口空闲且未跨首档危险线时，不自动新开空转 standby 窗
      shouldTrigger = false;
      softStopSkipped = thresholdReached && !snoozedSuppressed;
    } else {
      shouldTrigger = thresholdReached && !snoozedSuppressed && !reaskCooldownSuppressed;
    }
  } else {
    shouldTrigger = thresholdReached;
    if (cfg.handoffMode === 'auto' && thresholdReached && !isCritical && cfg.autoStandbyOnSoftStop !== true) {
      softStopSkipped = true;
    }
  }

  let triggerKind = null;
  if (shouldTrigger) {
    if (cfg.handoffMode === 'auto' && !autoBlockedReason) {
      triggerKind = isCritical ? 'auto_critical' : 'auto_soft';
    } else {
      triggerKind = 'ask';
    }
  }

  const nextCriticalTiersFired = [...firedTiers];
  if (shouldTrigger && crossedCriticalTier !== null) {
    for (const tier of cfg.criticalContextTiers) {
      if (tier <= crossedCriticalTier && !nextCriticalTiersFired.includes(tier)) {
        nextCriticalTiersFired.push(tier);
      }
    }
    nextCriticalTiersFired.sort((a, b) => a - b);
  }

  const costNote = matched && costUsd > 0
    ? ` · $${costUsd.toFixed(2)}${costIncludesSubagents ? '(含子代理)' : ''}`
    : '';
  const metricShort = matched
    ? `上下文 ${usedPct !== null ? `${usedPct.toFixed(1)}%` : '未知'} · 主会话 ${mainSteps ?? 0} 步${metrics.subagentCount > 0 ? `(子代理×${metrics.subagentCount})` : ''}${costNote}`
    : metrics?.available
      ? `内部轨迹 ${traj} 步（未匹配到主会话账本）`
      : `内部轨迹 ${traj} 步（未检测到 usage-monitor）`;

  return {
    thresholdReached,
    shouldTrigger,
    softStopSkipped,
    isCritical,
    crossedCriticalTier,
    escalatedByDelta,
    contextEscalated,
    compactionReset,
    snoozedSuppressed,
    reaskCooldownSuppressed,
    autoBlockedReason,
    reasons,
    triggerKind,
    metricShort,
    nextPendingCount: compactionReset ? 1 : (reaskCooldownSuppressed ? effectivePending : effectivePending + 1),
    nextCriticalTiersFired,
  };
}

export const RELAY_PREFIX_RE =
  /^\s*(?:[\[【(（]?\s*接力\s*(?:#|第|R)?\s*\d*\s*(?:轮|棒)?\s*[\]】)）]?\s*[：:·\-—|]?\s*)+/i;

export function stripRelayPrefix(title) {
  const raw = String(title || '').trim();
  const stripped = raw.replace(RELAY_PREFIX_RE, '').trim();
  return stripped || raw;
}

const ANCHOR_RELAY_TITLE_RE = /^(.+?)\s*[·•]\s*接力\s*(?:#|第|R)?\s*\d+/i;
const TRAILING_RELAY_SEGMENT_RE = /\s*[·•]\s*接力\s*(?:#|第|R)?\s*\d+(?:\s*[：:·\-—|].*)?$/i;

export function extractAnchorTitleFromTitle(title) {
  const clean = stripHandedOffPrefix(String(title || '').trim());
  const m = clean.match(ANCHOR_RELAY_TITLE_RE);
  return m && m[1] ? m[1].trim() : '';
}

export function formatRelayTitle(title, round, anchorTitle = '') {
  const cleanAnchor = stripHandedOffPrefix(String(anchorTitle || '').trim());
  if (!cleanAnchor) {
    return `接力#${round}：${stripRelayPrefix(title)}`;
  }
  let stage = stripHandedOffPrefix(String(title || '').trim());
  if (stage.startsWith(cleanAnchor)) {
    stage = stage.slice(cleanAnchor.length).replace(/^[\s·•:：\-—|]+/, '').trim();
  }
  stage = stage.replace(TRAILING_RELAY_SEGMENT_RE, '').trim();
  stage = stage.replace(RELAY_PREFIX_RE, '').trim();
  if (!stage || stage === cleanAnchor) {
    return `${cleanAnchor} · 接力#${round}`;
  }
  return `${cleanAnchor} · 接力#${round}：${stage}`;
}

export function looksLikeRoleCharter(text) {
  const s = String(text || '').trim();
  if (s.length < 40) return false;
  const hasRole =
    /(?:你是|你的角色|严格锁定角色|专属.*对话|角色设定|代理职责|身份设定|系统设定|You are\b|Your role is\b|Act as\b)/i.test(s);
  const hasConstraint =
    /(?:硬约束|红线|职责|规则|严禁|禁止|必须|只能|channel=|constraints?|rules?|must\b|never\b)/i.test(s);
  return hasRole && hasConstraint;
}

export function extractCharterConstraints(roleCharter, maxItems = 6) {
  const raw = String(roleCharter || '').trim();
  if (!raw) return [];
  const lines = raw.split(/\r?\n/);
  const oneShotInitRe = /只用一行.*回复确认.*不要调用任何工具|reply\s+(?:strictly\s+)?with\s+(?:a\s+)?one[- ]line.*do not call any tool/i;
  const out = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (!/^(?:\d+[.)、]|[-*•])\s+/.test(t)) continue;
    const body = t.replace(/^(?:\d+[.)、]|[-*•])\s+/, '').trim();
    if (!body || body.length < 10 || oneShotInitRe.test(body)) continue;
    if (/(?:硬约束|严禁|禁止|必须|只能|channel=|红线|切勿|never\b|must\b|strictly\b)/i.test(body)) {
      out.push(truncateSmartMarkdown(body, 220));
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

export function parseHandoffHeader(content) {
  const metaMatch = String(content || '').match(/^<!--\s*session-handoff-meta:\s*(\{.*\})\s*-->/m);
  if (!metaMatch) return {};
  try {
    const parsed = JSON.parse(metaMatch[1]);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function loadArchiveLineage(env = process.env, homeDir = homedir()) {
  const lineage = new Map();
  const dir = resolveHandoffsDir(env, homeDir);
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
        root: String(meta?.rootConversationId || '').trim(),
        round: Number.isInteger(round) && round > 0 ? round : null,
      });
    } catch {
      // ignore unreadable archive
    }
  }
  return lineage;
}

/**
 * 解析来源会话的接力轮数、根会话 ID 与链级锚定目标（优先独立 chains.json）。
 */
export function resolveRelayLineage(
  sourceConversationId,
  sourceTitle = '',
  config = {},
  env = process.env,
  homeDir = homedir()
) {
  const sourceId = String(sourceConversationId || '').trim();
  if (sourceId) {
    const chains = loadChains(env, homeDir);
    const chainEntry = chains[sourceId];
    if (chainEntry) {
      const r = Number(chainEntry.relayRound);
      const sourceRelayRound = Number.isInteger(r) && r > 0 ? r : 0;
      const sourceStartMode =
        chainEntry.startMode === 'standby'
          ? 'standby'
          : chainEntry.startMode === 'continue'
            ? 'continue'
            : null;
      const rawConsec = Number(chainEntry.consecutiveAutoRounds);
      const consecutiveAutoRounds = sourceStartMode === 'standby'
        ? 0
        : (Number.isInteger(rawConsec) && rawConsec >= 0 ? rawConsec : sourceRelayRound);
      return {
        sourceRelayRound,
        sourceStartMode,
        consecutiveAutoRounds,
        rootConversationId: String(chainEntry.rootConversationId || '').trim() || sourceId,
        rootGoal: String(chainEntry.rootGoal || '').trim() || '',
        pinnedConstraints: normalizePinnedConstraints(chainEntry.pinnedConstraints),
        prevArchivePath: String(chainEntry.archivePath || '').trim() || '',
        resolvedModel: String(chainEntry.resolvedModel || '').trim() || '',
        projectId: String(chainEntry.projectId || '').trim() || '',
        anchorTitle: String(chainEntry.anchorTitle || '').trim() || extractAnchorTitleFromTitle(sourceTitle),
        roleCharter: String(chainEntry.roleCharter || '').trim() || '',
        pinned: Boolean(chainEntry.pinned),
      };
    }
    for (const [src, info] of Object.entries(config?.handedOff || {})) {
      if (info?.newConversationId === sourceId) {
        const r = Number(info?.relayRound);
        const sourceRelayRound = Number.isInteger(r) && r > 0 ? r : 1;
        const sourceStartMode =
          info?.startMode === 'standby'
            ? 'standby'
            : info?.startMode === 'continue'
              ? 'continue'
              : null;
        return {
          sourceRelayRound,
          sourceStartMode,
          consecutiveAutoRounds: sourceStartMode === 'standby' ? 0 : sourceRelayRound,
          rootConversationId: String(info?.rootConversationId || '').trim() || src || sourceId,
          rootGoal: '',
          pinnedConstraints: [],
          prevArchivePath: String(info?.archivePath || '').trim() || '',
          anchorTitle: extractAnchorTitleFromTitle(sourceTitle),
          roleCharter: '',
          pinned: false,
        };
      }
    }
    const lineage = loadArchiveLineage(env, homeDir);
    const seen = new Set();
    let cur = sourceId;
    let depth = 0;
    let rootCandidate = sourceId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const entry = lineage.get(cur);
      if (!entry) break;
      if (entry.root) rootCandidate = entry.root;
      if (entry.round) {
        const roundVal = entry.round + depth;
        return {
          sourceRelayRound: roundVal,
          sourceStartMode: null,
          consecutiveAutoRounds: roundVal,
          rootConversationId: rootCandidate || sourceId,
          rootGoal: '',
          pinnedConstraints: [],
          prevArchivePath: '',
          anchorTitle: extractAnchorTitleFromTitle(sourceTitle),
          roleCharter: '',
          pinned: false,
        };
      }
      depth += 1;
      rootCandidate = entry.source || cur;
      cur = entry.source;
    }
    if (depth > 0) {
      return {
        sourceRelayRound: depth,
        sourceStartMode: null,
        consecutiveAutoRounds: depth,
        rootConversationId: rootCandidate || sourceId,
        rootGoal: '',
        pinnedConstraints: [],
        prevArchivePath: '',
        anchorTitle: extractAnchorTitleFromTitle(sourceTitle),
        roleCharter: '',
        pinned: false,
      };
    }
  }
  const m = String(sourceTitle || '').match(/(?:^|[·•|]\s*)接力\s*(?:#|第)\s*(\d+)/);
  const fallbackRound = m ? Number(m[1]) : 0;
  return {
    sourceRelayRound: fallbackRound,
    sourceStartMode: null,
    consecutiveAutoRounds: fallbackRound,
    rootConversationId: sourceId || '',
    rootGoal: '',
    pinnedConstraints: [],
    prevArchivePath: '',
    anchorTitle: extractAnchorTitleFromTitle(sourceTitle),
    roleCharter: '',
    pinned: false,
  };
}

export function stripHandedOffPrefix(title) {
  const raw = String(title || '').trim();
  return raw.replace(/^(?:\[已交接\]\s*)+/, '').trim() || raw;
}

/**
 * 按句/分号/逗号边界优雅截断，并清理未闭合的反引号与加粗标记。
 */
export function truncateSmartMarkdown(raw, maxChars = MAX_ROOT_GOAL_CHARS) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const limit = Math.max(40, Number(maxChars) || MAX_ROOT_GOAL_CHARS);
  if (clean.length <= limit) return clean;

  const slice = clean.slice(0, limit);
  // 优先在句号/分号/感叹号/问号处收口（至少保留 35% 长度避免切太短）
  const minPos = Math.floor(limit * 0.35);
  let cut = -1;
  for (const re of [/[。！？；;]/g, /[，,、]\s*/g, /\s+/g]) {
    let m;
    while ((m = re.exec(slice)) !== null) {
      const end = m.index + (re.source.includes('。') ? 1 : 0);
      if (end >= minPos) cut = end;
    }
    if (cut >= minPos) break;
  }
  let out = (cut >= minPos ? slice.slice(0, cut) : slice).replace(/[，,、；;:\s]+$/, '').trim();

  // 修复截断导致的未闭合 ** 与 `
  const boldMatches = out.match(/\*\*/g);
  if (boldMatches && boldMatches.length % 2 === 1) {
    out = out.replace(/\*\*(?=[^*]*$)/, '').trim();
  }
  const tickMatches = out.match(/`/g);
  if (tickMatches && tickMatches.length % 2 === 1) {
    out = out.replace(/`(?=[^`]*$)/, '').trim();
  }
  return cut >= minPos && /[。！？]$/.test(out) ? out : `${out}…`;
}

const VOLATILE_STAGE_LINE_RE =
  /^\s*(?:\*{0,2})(?:当前阶段|当前状态|目前阶段|目前状态|阶段状态|本轮进度|当前进度|状态|进度|stage|status|phase\s*status)(?:\*{0,2})\s*[:：]/i;
const GOAL_LABEL_PREFIX_RE =
  /^\s*(?:\*{0,2})(?:原始目标|核心目标|终极目标|任务目标|目标|背景|goal|objective)(?:\*{0,2})\s*[:：]\s*/i;

export function extractRootGoalFromSummary(summaryMarkdown, maxChars = MAX_ROOT_GOAL_CHARS) {
  const text = String(summaryMarkdown || '');
  const m = text.match(/##\s*1\.?\s*(?:目标|背景)[^\n]*\n([\s\S]*?)(?:\n##\s|$)/);
  const block = m ? m[1] : text;
  const rawLines = block
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*•]\s*/, '').trim())
    .filter((l) => l && !l.startsWith('#'));

  // 优先选带「原始目标/核心目标/目标:」标签的行，其次取非阶段/状态行
  const explicitGoal = rawLines.find((l) => GOAL_LABEL_PREFIX_RE.test(l));
  if (explicitGoal) {
    return truncateSmartMarkdown(explicitGoal.replace(GOAL_LABEL_PREFIX_RE, ''), maxChars);
  }
  const stableLines = rawLines.filter((l) => !VOLATILE_STAGE_LINE_RE.test(l));
  const picked = stableLines.length > 0 ? stableLines[0] : rawLines[0] || '';
  return truncateSmartMarkdown(picked, maxChars);
}

const HARD_CONSTRAINT_RE =
  /(?:严禁|禁止|不得|不要|切勿|必须|务必|仅限|红线|隔离|勿动|不要改|不可修改|#[0-9]{2,}|\/(?:Users|root|opt|etc|home)\/)/;

/**
 * 从第 5 节（关键约束与避坑）半自动提取高信号硬约束，防止跨轮衰减。
 */
export function extractPinnedConstraintsFromSummary(summaryMarkdown, maxItems = 8) {
  const text = String(summaryMarkdown || '');
  const m = text.match(/##\s*5\.?\s*(?:关键约束|约束|避坑|红线)[^\n]*\n([\s\S]*?)(?:\n##\s|$)/);
  if (!m) return [];
  const candidates = m[1]
    .split(/\r?\n/)
    .map((l) => cleanConstraintText(l, 240))
    .filter((l) => l && !l.startsWith('#') && l.length >= 6);
  const highSignal = candidates.filter((l) => HARD_CONSTRAINT_RE.test(l));
  return normalizePinnedConstraints(highSignal, maxItems);
}

const VAGUE_SUMMARY_RE = /(?:待补充|待完善|暂略|略|TBD|TODO|N\/A|继续优化|相关文件|若干测试|适当调整|进一步优化)/i;
const CONCRETE_ANCHOR_RE =
  /(?:`[^`]{2,}`|\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+|\b[0-9a-f]{7,12}\b|#[0-9]{2,}|\b(?:npm|node|pytest|dotnet|git|go|cargo|python3?|ssh|curl)\b|\.[a-z]{1,6}\b)/i;

function extractSectionBody(text, pattern) {
  const lines = String(text || '').split(/\r?\n/);
  let inSection = false;
  const body = [];
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (inSection) break;
      if (pattern.test(line)) inSection = true;
      continue;
    }
    if (inSection) body.push(line);
  }
  return body.join('\n').trim();
}

/**
 * 交接总结分级质量评估：
 * - auto_critical 永不阻塞逃生（仅返回 warnings）
 * - manual / ask / auto_soft 在首轮若缺核心节/过短/明显泛化无锚点，返回 shouldReject: true
 * - retryCount >= 1 时降级放行防死循环
 */
export function evaluateSummaryQuality(
  summaryMarkdown,
  { triggerReason = 'manual', retryCount = 0 } = {}
) {
  const text = String(summaryMarkdown || '').trim();
  const issues = [];
  const warnings = [];
  const isCritical = triggerReason === 'auto_critical';

  if (text.length < 220) {
    issues.push(`摘要偏短（${text.length} 字，建议 ≥ 220 字，高密度 6 段结构）`);
  }

  const sectionSpecs = [
    { label: '1. 目标与背景', re: /目标|背景/, required: true, minChars: 18 },
    { label: '2. 已完成成果与关键文件', re: /已完成|成果|关键文件/, required: true, minChars: 15 },
    { label: '3. 真实验证结果', re: /验证|测试|读回/, required: false, minChars: 10 },
    { label: '4. 未完成事项与阻塞点', re: /未完成|待办|阻塞/, required: true, minChars: 8 },
    { label: '5. 关键约束与避坑', re: /约束|避坑|红线/, required: false, minChars: 10 },
    { label: '6. 新会话第一步动作', re: /第一步|下一步/, required: true, minChars: 12 },
  ];

  const missingSections = [];
  for (const spec of sectionSpecs) {
    const body = extractSectionBody(text, spec.re);
    if (!body) {
      missingSections.push(spec.label);
      if (spec.required) issues.push(`缺少核心章节「${spec.label}」`);
      else warnings.push(`建议补充章节「${spec.label}」`);
    } else if (body.length < spec.minChars && spec.required) {
      issues.push(`「${spec.label}」内容过于简略（${body.length} 字）`);
    }
  }

  const sec1 = extractSectionBody(text, /目标|背景/);
  const sec6 = extractSectionBody(text, /第一步|下一步/);
  const hasConcreteAnchor = CONCRETE_ANCHOR_RE.test(text);
  if (!hasConcreteAnchor) {
    issues.push('缺少具体锚点（精确路径、命令、commit、Issue 号或符号名），易导致目标泛化');
  }
  if (sec1 && VAGUE_SUMMARY_RE.test(sec1) && !CONCRETE_ANCHOR_RE.test(sec1)) {
    warnings.push('第 1 节包含泛化措辞且缺少具体对象/目标锚点');
  }
  if (sec6 && VAGUE_SUMMARY_RE.test(sec6) && !CONCRETE_ANCHOR_RE.test(sec6)) {
    warnings.push('第 6 节第一步动作过于泛化，建议指明具体文件/命令或待拍板项');
  }
  if (sec1 && !/(?:验收|完成定义|标准|目标[:：]|#[\d]+)/.test(sec1)) {
    warnings.push('建议在第 1 节显式区分「原始目标 / 验收标准」与「当前阶段」');
  }

  const shouldReject = !isCritical && retryCount < 1 && issues.length > 0;
  return {
    ok: issues.length === 0,
    shouldReject,
    issues,
    warnings,
    missingSections,
    hasConcreteAnchor,
  };
}

/**
 * 扫描本会话 Artifact 产物目录顶层 .md 文件（跳过 scratch/ 与隐藏目录）。
 */
export function collectArtifactFiles(
  artifactDirectoryPath,
  sourceConversationId = '',
  env = process.env,
  homeDir = homedir()
) {
  const candidates = [];
  const explicit = String(artifactDirectoryPath || '').trim();
  if (explicit) {
    candidates.push(explicit);
  } else if (sourceConversationId) {
    const geminiDir = resolveGeminiDir(env, homeDir);
    const seg = sanitizeIdSegment(sourceConversationId);
    for (const appDir of APP_DATA_DIRS) {
      candidates.push(join(geminiDir, appDir, 'brain', seg));
    }
  }

  for (const dir of candidates) {
    if (!dir || !existsSync(dir)) continue;
    const rows = [];
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.md') || name.startsWith('.')) continue;
        const fullPath = join(dir, name);
        try {
          const st = lstatSync(fullPath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          rows.push({ name, path: fullPath, sizeBytes: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    } catch {
      continue;
    }
    if (rows.length > 0) {
      rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return rows.slice(0, 12).map(({ name, path, sizeBytes }) => ({ name, path, sizeBytes }));
    }
  }
  return [];
}

const DECISION_TAIL_PATTERNS = [
  /(?:请(?:你)?(?:确认|拍板|告知|选择|回复|指示|决定))/,
  /(?:待(?:你|用户)?确认)/,
  /(?:等(?:你|用户)(?:确认|拍板|选完|回复))/,
  /(?:告诉我(?:你|我就|是否))/,
  /(?:确认(?:方向|后我|后即可|方案|以下))/,
  /(?:如需[^。！？\n]{0,30}(?:请确认|请告知|告诉我))/,
  /(?:是否需要(?:现在|我|继续))/,
  /(?:要不要(?:现在|先|继续))/,
  /选哪个/,
  /\b(?:please confirm|let me know which|which option)\b/i,
];

const LOW_SIGNAL_USER_MSG_RE =
  /^(?:(?:好|好的|行|可以|确认|确定|继续|继续吧|执行|开始|收到|明白|谢谢|ok|okay|yes|go|continue|proceed|已重启|重启了|好了)[。！!.]*|(?:@\[Quote\]\s*)+)$/i;

const INTERNAL_SCRATCH_DIR_RE =
  /\/\.gemini\/antigravity(?:-[a-z]+)?\/(?:brain\/[^/]+\/)?scratch(?:\/|$)/i;

const SECRET_REDACTION_PATTERNS = [
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '[REDACTED_API_KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED_GH_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED_GH_PAT]'],
  [/\btvly-[A-Za-z0-9_-]{16,}/g, '[REDACTED_TAVILY_KEY]'],
  [/\bxai-[A-Za-z0-9_-]{16,}/g, '[REDACTED_XAI_KEY]'],
  [/\b\d{8,11}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED_BOT_TOKEN]'],
  [/Bearer\s+(?!<|\$|\{)[A-Za-z0-9._-]{24,}/gi, 'Bearer [REDACTED_TOKEN]'],
  [/-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY/g, '[REDACTED_PRIVATE_KEY]'],
  [/((?:password|passwd|pwd|登录密码|测试密码|密码)\s*[:=：]\s*)(?!(?:vault|redacted|<|\$\{|\*|none|null|无|暂无|见\s*vault|托管|stored)\b)[^\s'"`<>()（）,，;；]{6,}/gi, '$1[REDACTED]'],
];

const SENSITIVE_PATH_HINTS = [
  '/.secure/',
  '/secrets/',
  '/.ssh/',
  '/.gnupg/',
  '/private-vault/',
];

export function redactSensitiveText(text, { normalizeHome = false, homeDir = homedir() } = {}) {
  let out = String(text || '');
  for (const [re, repl] of SECRET_REDACTION_PATTERNS) {
    out = out.replace(re, repl);
  }
  if (normalizeHome) {
    const cleanHome = String(homeDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleanHome && cleanHome.length >= 4) {
      out = out.split(cleanHome).join('~');
    }
    out = out.replace(/\/(?:Users|home)\/[^/\s"'`)]+\//g, '~/');
  }
  return out;
}

export function resolveTranscriptPath(
  explicitPath = '',
  conversationId = '',
  env = process.env,
  homeDir = homedir()
) {
  const exp = String(explicitPath || '').trim();
  if (exp && existsSync(exp)) return exp;
  const cid = String(conversationId || '').trim();
  if (!cid) return '';
  const seg = sanitizeIdSegment(cid);
  const geminiDir = resolveGeminiDir(env, homeDir);
  for (const appDir of APP_DATA_DIRS) {
    const candidate = join(geminiDir, appDir, 'brain', seg, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

export function truncateMultilineMarkdown(raw, maxChars = MAX_ROLE_CHARTER_CHARS) {
  const text = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const limit = Math.max(80, Number(maxChars) || MAX_ROLE_CHARTER_CHARS);
  if (text.length <= limit) return text;
  const hard = text.slice(0, limit);
  const floor = Math.floor(limit * 0.55);
  let cut = -1;
  for (const sep of ['\n', '。', '！', '？', '；', ';']) {
    const idx = hard.lastIndexOf(sep);
    if (idx >= floor) {
      cut = sep === '\n' ? idx : idx + 1;
      break;
    }
  }
  let out = (cut >= floor ? hard.slice(0, cut) : hard).trimEnd();
  if ((out.match(/`/g) || []).length % 2 === 1) {
    const lastTick = out.lastIndexOf('`');
    if (lastTick > Math.floor(out.length * 0.5)) out = out.slice(0, lastTick).trimEnd();
  }
  if ((out.match(/\*\*/g) || []).length % 2 === 1) {
    const lastBold = out.lastIndexOf('**');
    if (lastBold > Math.floor(out.length * 0.5)) out = out.slice(0, lastBold).trimEnd();
  }
  return `${out}\n…`;
}

function unwrapUserRequestMultiline(raw) {
  const str = String(raw || '');
  const m = str.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  let inner = m
    ? m[1]
    : str.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '').replace(/<USER_SETTINGS_CHANGE>[\s\S]*$/i, '');
  inner = inner.replace(/\r\n/g, '\n').trim();

  let quoteSnippet = '';
  const metaMatch = str.match(/<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/i);
  if (metaMatch) {
    const qm = metaMatch[1].match(
      /@\[Quote\]\s+is\s+a\s+\[[^\]]+\]:\s*\r?\n([\s\S]*?)(?=\r?\n@\[|\r?\n<\/ADDITIONAL_METADATA>|$)/i
    );
    if (qm && qm[1]) {
      quoteSnippet = qm[1].replace(/\r\n/g, '\n').trim();
    }
  }

  const lines = inner
    .replace(/@\[Quote\]/gi, '')
    .split('\n')
    .map((l) => l.trimEnd());
  const cleaned = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!cleaned) {
    return quoteSnippet ? `[引用确认]\n${quoteSnippet}` : '';
  }
  if (quoteSnippet && /@\[Quote\]/i.test(inner) && cleaned.length < 140) {
    return `[引用: ${truncateSmartMarkdown(quoteSnippet.replace(/\s+/g, ' '), 80)}]\n${cleaned}`;
  }
  return cleaned;
}

function unwrapUserRequestText(raw) {
  const str = String(raw || '');
  const m = str.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  let inner = m
    ? m[1]
    : str.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '').replace(/<USER_SETTINGS_CHANGE>[\s\S]*$/i, '');
  inner = inner.trim();

  let quoteSnippet = '';
  const metaMatch = str.match(/<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/i);
  if (metaMatch) {
    const qm = metaMatch[1].match(
      /@\[Quote\]\s+is\s+a\s+\[[^\]]+\]:\s*\r?\n([\s\S]*?)(?=\r?\n@\[|\r?\n<\/ADDITIONAL_METADATA>|$)/i
    );
    if (qm && qm[1]) {
      quoteSnippet = qm[1].replace(/\s+/g, ' ').trim();
    }
  }

  const stripped = inner.replace(/@\[Quote\]/gi, '').replace(/\s+/g, ' ').trim();
  if (!stripped) {
    if (quoteSnippet) {
      return `[引用确认] ${truncateSmartMarkdown(quoteSnippet, 120)}`;
    }
    return '';
  }
  if (quoteSnippet && /@\[Quote\]/i.test(inner) && stripped.length < 140) {
    return `[引用: ${truncateSmartMarkdown(quoteSnippet, 60)}] ${stripped}`;
  }
  return stripped;
}

function isHandedOffBoilerplate(text) {
  const t = String(text || '').trim();
  return t.startsWith('# 阶段工作交接上下文') || t.includes('【交接归档待命】');
}

function readFileSliceUtf8(filePath, offset, length) {
  const slice = Buffer.alloc(length);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, slice, 0, length, offset);
  } finally {
    closeSync(fd);
  }
  return slice.toString('utf8');
}

/**
 * 从真实 transcript.jsonl 只读提取首条非交接模板用户诉求与近期修正指令（零幻觉目标锚点）。
 */
export function extractUserGoalContextFromTranscript(
  transcriptPath = '',
  conversationId = '',
  env = process.env,
  homeDir = homedir()
) {
  const fp = resolveTranscriptPath(transcriptPath, conversationId, env, homeDir);
  if (!fp) return { originRequest: '', originRequestFull: '', recentUserDirectives: [], transcriptPath: '' };
  try {
    const st = statSync(fp);
    if (!st.isFile() || st.size === 0) {
      return { originRequest: '', originRequestFull: '', recentUserDirectives: [], transcriptPath: fp };
    }
    const headMaxBytes = 64 * 1024;
    const tailMaxBytes = 1024 * 1024;
    const headLen = Math.min(st.size, headMaxBytes);
    const headText = readFileSliceUtf8(fp, 0, headLen);
    const tailOffset = Math.max(0, st.size - tailMaxBytes);
    let tailText = tailOffset > 0
      ? readFileSliceUtf8(fp, tailOffset, st.size - tailOffset)
      : (st.size <= headMaxBytes ? headText : readFileSliceUtf8(fp, 0, st.size));
    if (tailOffset > 0) {
      const nl = tailText.indexOf('\n');
      if (nl >= 0) tailText = tailText.slice(nl + 1);
    }

    const parseUserLine = (line) => {
      if (!line.includes('USER_EXPLICIT') && !line.includes('"user"')) return null;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        return null;
      }
      if (!parsed || typeof parsed !== 'object') return null;
      const source = String(parsed.source || '').toUpperCase();
      const type = String(parsed.type || '').toUpperCase();
      const role = String(parsed.role || '').toLowerCase();
      const isUser =
        (source === 'USER_EXPLICIT' && type === 'USER_INPUT') ||
        (role === 'user' && !source);
      if (!isUser) return null;
      const rawContent = typeof parsed.content === 'string'
        ? parsed.content
        : typeof parsed.text === 'string'
          ? parsed.text
          : '';
      const clean = unwrapUserRequestText(rawContent);
      if (!clean || clean.startsWith('<SYSTEM_MESSAGE>')) return null;
      return { clean, multiline: unwrapUserRequestMultiline(rawContent) };
    };

    let originRequest = '';
    let originRequestFull = '';
    let firstUserMsgRaw = '';
    for (const line of headText.split(/\r?\n/)) {
      if (!line) continue;
      const parsedUser = parseUserLine(line);
      if (!parsedUser) continue;
      const msg = parsedUser.clean;
      if (!msg || isHandedOffBoilerplate(msg) || LOW_SIGNAL_USER_MSG_RE.test(msg)) continue;
      firstUserMsgRaw = msg;
      originRequest = truncateSmartMarkdown(redactSensitiveText(msg), MAX_ROOT_GOAL_CHARS);
      originRequestFull = truncateMultilineMarkdown(
        redactSensitiveText(parsedUser.multiline || msg),
        MAX_ROLE_CHARTER_CHARS
      );
      break;
    }

    const recentRaw = [];
    for (const line of tailText.split(/\r?\n/)) {
      if (!line) continue;
      const parsedUser = parseUserLine(line);
      if (!parsedUser) continue;
      const msg = parsedUser.clean;
      if (!msg || isHandedOffBoilerplate(msg) || LOW_SIGNAL_USER_MSG_RE.test(msg)) continue;
      if (firstUserMsgRaw && msg === firstUserMsgRaw) continue;
      recentRaw.push(truncateSmartMarkdown(redactSensitiveText(msg), 260));
    }
    const recentUserDirectives = [];
    for (let i = recentRaw.length - 1; i >= 0 && recentUserDirectives.length < 4; i -= 1) {
      const item = recentRaw[i];
      if (!item || item === originRequest || recentUserDirectives.includes(item)) continue;
      recentUserDirectives.unshift(item);
    }

    return { originRequest, originRequestFull, recentUserDirectives, transcriptPath: fp };
  } catch {
    return { originRequest: '', originRequestFull: '', recentUserDirectives: [], transcriptPath: fp };
  }
}

function extractLastAssistantTextFromJsonl(tailText) {
  const lines = String(tailText || '').split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    // Check explicit RequestFeedback artifact write
    if (parsed.RequestFeedback === true || parsed.args?.ArtifactMetadata?.RequestFeedback === true) {
      return { text: '', requestFeedback: true };
    }
    const source = String(parsed.source || '').toUpperCase();
    const type = String(parsed.type || '').toUpperCase();
    const role = String(parsed.role || '').toLowerCase();
    const isAssistant =
      (source === 'MODEL' && type === 'PLANNER_RESPONSE') ||
      role.includes('assistant') ||
      role.includes('model') ||
      parsed.plannerResponse !== undefined ||
      parsed.message?.role === 'assistant';
    if (!isAssistant) continue;
    const raw =
      parsed.content ??
      parsed.text ??
      parsed.message?.content ??
      parsed.plannerResponse?.response ??
      '';
    if (typeof raw === 'string' && raw.trim()) return { text: raw, requestFeedback: false };
    if (Array.isArray(raw)) {
      const joined = raw
        .map((part) => (typeof part === 'string' ? part : part?.text || ''))
        .filter(Boolean)
        .join('\n')
        .trim();
      if (joined) return { text: joined, requestFeedback: false };
    }
  }
  return { text: '', requestFeedback: false };
}

/**
 * 轻量检查 transcript.jsonl 末尾 64KB，零 token 判断模型是否正以待拍板业务问题收尾。
 */
export function detectPendingUserDecisionFromTranscript(transcriptPath) {
  const fp = String(transcriptPath || '').trim();
  if (!fp || !existsSync(fp)) return { pending: false, reason: null };
  try {
    const st = statSync(fp);
    if (!st.isFile() || st.size === 0) return { pending: false, reason: null };
    const maxBytes = 64 * 1024;
    const len = Math.min(st.size, maxBytes);
    const offset = Math.max(0, st.size - len);
    let tail = readFileSliceUtf8(fp, offset, len);
    if (offset > 0) {
      const nl = tail.indexOf('\n');
      if (nl >= 0) tail = tail.slice(nl + 1);
    }
    const { text, requestFeedback } = extractLastAssistantTextFromJsonl(tail);
    if (requestFeedback) return { pending: true, reason: 'pending_artifact_feedback' };
    if (!text) return { pending: false, reason: null };

    // 剥离 fenced code block、行内代码与 URL，避免代码或链接里的 `?` 误判
    const stripped = text
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`]*`/g, '')
      .replace(/(?:https?|file):\/\/\S+/gi, '')
      .trim();
    const lines = stripped
      .split(/\r?\n/)
      .map((l) => l.replace(/[*_]+/g, '').trim())
      .filter(Boolean);
    if (lines.length === 0) return { pending: false, reason: null };

    // 规则 A：最后 3 行中任意非标题行含问号
    for (const line of lines.slice(-3)) {
      if (/^#{1,6}\s/.test(line)) continue;
      if (/[？?]/.test(line)) {
        return { pending: true, reason: 'pending_user_decision' };
      }
    }

    // 规则 B：最后 5 行（≤ 450 字）命中常见中英文决策等待短语
    const tailJoined = lines.slice(-5).join('\n');
    const tailWindow = tailJoined.length > 450 ? tailJoined.slice(-450) : tailJoined;
    for (const re of DECISION_TAIL_PATTERNS) {
      if (re.test(tailWindow)) {
        return { pending: true, reason: 'pending_user_decision' };
      }
    }
    return { pending: false, reason: null };
  } catch {
    return { pending: false, reason: null };
  }
}

const HANDOFF_RECEIPT_REPLY_RE =
  /HANDOFF_COMPLETE|原对话已(?:硬)?锁定|本会话已锁定并(?:完成)?交接|已触发(?:自动)?(?:阶段|上下文危险线|紧急)?交接|已整理交接并开启新会话|已完成(?:自动)?(?:阶段|会话)?(?:交接|接力归档)|交接已延后至决策完成后|阶段交接提醒（|已自动创建接力会话|已自动完成阶段归档/;

const OPTIONS_SECTION_HEAD_RE =
  /^(?:#{1,6}\s*|>\s*|[-*•]\s*|\*{2})?(?:\d+[.、]\s*)?(?:可选下一步|建议(?:方案|下一步|操作|你按以下|改造方案)?|待(?:确认|拍板|决策|验收|处理|选项|办)|下一步(?:建议|选项|可选)?|方案(?:对比|选择|建议|如下)?|备选方案|后续(?:建议|选项|可选)|可选(?:方案|项|跟进)|上线提示|未覆盖边界|风险提示|注意事项|请(?:告知|确认|选择|拍板|告诉我)|二选一|三选一)/i;

const NUMBERED_OPTION_LINE_RE = /^\s*\d+[.、)）]\s+\S/;
const BULLET_OPTION_ITEM_RE =
  /^\s*[-*•]\s+\*{0,2}(?:方案|选项|备选|路径|Option|Plan)\s*[A-Za-z0-9一二三四]/i;
const BOLD_OPTION_LABEL_RE =
  /^\s*[-*•]\s+\*\*[^*\n]{0,28}(?:方案|选项|可选|推荐|备选|下一步|后续|建议|方向|路径|Option|Plan)[^*\n]{0,20}\*\*/i;

function repairUnbalancedInlineMarkdown(text) {
  let out = String(text || '').trim();
  if (!out) return '';
  const fenceCount = (out.match(/```/g) || []).length;
  if (fenceCount % 2 === 1) out += '\n```';
  const inlineCodeCount = (out.replace(/```[\s\S]*?```/g, '').match(/`/g) || []).length;
  if (inlineCodeCount % 2 === 1) out += '`';
  const boldCount = (out.replace(/```[\s\S]*?```/g, '').match(/\*\*/g) || []).length;
  if (boldCount % 2 === 1) out += '**';
  return out;
}

/**
 * 仅用于 standby 收口：从 transcript.jsonl 尾部提取最近 1 条实质性 assistant 回复的
 * 「尾部待选选项 / 方案建议 / 上线提示段落」（≤ maxChars，优先尾保真防截丢末尾选项，自动脱敏）。
 * 若最后一条实质回复不含选项或提示信号，返回空字符串以避免重复冗余。
 */
export function extractLastAssistantOptionsTailFromTranscript(
  transcriptPath = '',
  conversationId = '',
  env = process.env,
  homeDir = homedir(),
  { maxChars = 800 } = {}
) {
  const fp = resolveTranscriptPath(transcriptPath, conversationId, env, homeDir);
  if (!fp) return '';
  try {
    const st = statSync(fp);
    if (!st.isFile() || st.size === 0) return '';
    const maxBytes = 256 * 1024;
    const len = Math.min(st.size, maxBytes);
    const offset = Math.max(0, st.size - len);
    let tail = readFileSliceUtf8(fp, offset, len);
    if (offset > 0) {
      const nl = tail.indexOf('\n');
      if (nl >= 0) tail = tail.slice(nl + 1);
    }

    const rawLines = tail.split(/\r?\n/).filter(Boolean);
    let lastSubstantive = '';
    for (let i = rawLines.length - 1; i >= 0; i -= 1) {
      const line = rawLines[i];
      if (!line.includes('PLANNER_RESPONSE') && !line.includes('assistant') && !line.includes('plannerResponse')) {
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      const source = String(parsed.source || '').toUpperCase();
      const type = String(parsed.type || '').toUpperCase();
      const role = String(parsed.role || '').toLowerCase();
      const isAssistant =
        (source === 'MODEL' && type === 'PLANNER_RESPONSE') ||
        role.includes('assistant') ||
        role.includes('model') ||
        parsed.plannerResponse !== undefined ||
        parsed.message?.role === 'assistant';
      if (!isAssistant) continue;

      const raw =
        parsed.content ??
        parsed.text ??
        parsed.message?.content ??
        parsed.plannerResponse?.response ??
        '';
      let text = '';
      if (typeof raw === 'string') {
        text = raw.trim();
      } else if (Array.isArray(raw)) {
        text = raw
          .map((part) => (typeof part === 'string' ? part : part?.text || ''))
          .filter(Boolean)
          .join('\n')
          .trim();
      }
      if (!text || text.length < 60) continue;
      if (HANDOFF_RECEIPT_REPLY_RE.test(text) && text.length < 600) continue;
      lastSubstantive = text;
      break;
    }

    if (!lastSubstantive) return '';

    const lines = lastSubstantive.split(/\r?\n/);
    const inFence = new Array(lines.length).fill(false);
    let fencing = false;
    for (let i = 0; i < lines.length; i += 1) {
      if (/^\s*```/.test(lines[i])) {
        fencing = !fencing;
        inFence[i] = true;
      } else {
        inFence[i] = fencing;
      }
    }

    const scanStart = Math.max(0, lines.length - 45);
    let anchorIdx = -1;

    // 1. 优先找尾部明确的选项/待确认/提示段落标题（跳过编号选项项与具体方案子项本身，避免停在最后一项上）
    for (let i = lines.length - 1; i >= scanStart; i -= 1) {
      if (inFence[i]) continue;
      const rawLine = lines[i];
      if (NUMBERED_OPTION_LINE_RE.test(rawLine) && !/^\s*#{1,6}\s/.test(rawLine)) continue;
      if (BULLET_OPTION_ITEM_RE.test(rawLine)) continue;
      const cleaned = rawLine.replace(/[*_`]+/g, '').trim();
      if (!cleaned) continue;
      if (OPTIONS_SECTION_HEAD_RE.test(cleaned)) {
        anchorIdx = i;
        break;
      }
    }

    // 若命中的是选项列表下方的一句收口引导（如「请告诉我先推进哪项」），向上回溯并入紧邻的编号/粗体选项列表与标题
    if (anchorIdx > scanStart) {
      let probe = anchorIdx - 1;
      while (probe >= scanStart && lines[probe].trim() === '') probe -= 1;
      if (
        probe >= scanStart &&
        !inFence[probe] &&
        (NUMBERED_OPTION_LINE_RE.test(lines[probe]) || BOLD_OPTION_LABEL_RE.test(lines[probe]))
      ) {
        while (
          probe > scanStart &&
          !inFence[probe - 1] &&
          (NUMBERED_OPTION_LINE_RE.test(lines[probe - 1]) ||
            BOLD_OPTION_LABEL_RE.test(lines[probe - 1]) ||
            /^\s+[-*•]/.test(lines[probe - 1]))
        ) {
          probe -= 1;
        }
        if (
          probe > scanStart &&
          lines[probe - 1].trim() &&
          !inFence[probe - 1] &&
          lines[probe - 1].trim().length <= 120
        ) {
          probe -= 1;
        }
        anchorIdx = probe;
      }
    }

    // 2. 否则检测后半段是否存在连续编号选项（≥2 条），回溯到列表头 + 紧邻 1 行引导语
    if (anchorIdx < 0) {
      const halfStart = Math.max(scanStart, Math.floor(lines.length * 0.35));
      let optIndices = [];
      for (let i = halfStart; i < lines.length; i += 1) {
        if (inFence[i]) continue;
        if (NUMBERED_OPTION_LINE_RE.test(lines[i])) {
          optIndices.push(i);
        }
      }
      if (optIndices.length >= 2) {
        let start = optIndices[0];
        if (start > 0 && lines[start - 1].trim() && !inFence[start - 1] && lines[start - 1].trim().length <= 120) {
          start -= 1;
        }
        anchorIdx = start;
      }
    }

    // 3. 否则检测末尾 6 行是否含明确决策提问或显式带选项语义的粗体列表（避免误抓普通状态/运行态汇报）
    if (anchorIdx < 0) {
      const tailNonEmpty = [];
      for (let i = lines.length - 1; i >= scanStart && tailNonEmpty.length < 6; i -= 1) {
        if (inFence[i]) continue;
        const trimmed = lines[i].trim();
        if (trimmed) tailNonEmpty.push({ idx: i, text: trimmed });
      }
      const tailText = tailNonEmpty.map((x) => x.text).reverse().join('\n');
      const stripped = tailText.replace(/`[^`]*`/g, '').replace(/(?:https?|file):\/\/\S+/gi, '');
      const hasPromptSignal =
        /[？?]/.test(stripped) ||
        DECISION_TAIL_PATTERNS.some((re) => re.test(stripped)) ||
        tailNonEmpty.filter((x) => BOLD_OPTION_LABEL_RE.test(x.text)).length >= 2;
      if (hasPromptSignal && tailNonEmpty.length > 0) {
        let start = tailNonEmpty[tailNonEmpty.length - 1].idx;
        while (start > scanStart && lines[start - 1].trim() !== '' && !inFence[start - 1]) {
          start -= 1;
        }
        anchorIdx = start;
      }
    }

    if (anchorIdx < 0) return '';

    const rawExcerpt = lines.slice(anchorIdx).join('\n').trim();
    if (!rawExcerpt) return '';
    const redacted = redactSensitiveText(rawExcerpt).trim();
    const limit = Math.max(100, Number(maxChars) || 800);
    if (redacted.length <= limit) {
      return repairUnbalancedInlineMarkdown(redacted);
    }

    // 超出预算时优先从尾部保留（避免截断末尾编号选项与最终提问），尽量对齐首个换行边界
    const budget = limit - 2;
    let tailSlice = redacted.slice(-budget);
    const firstNl = tailSlice.indexOf('\n');
    if (firstNl > 0 && firstNl < Math.floor(budget * 0.35)) {
      tailSlice = tailSlice.slice(firstNl + 1);
    }
    return repairUnbalancedInlineMarkdown(`…\n${tailSlice.trim()}`);
  } catch {
    return '';
  }
}

function readProtoVarintBig(buf, state, end) {
  let val = 0n;
  let shift = 0n;
  while (state.off < end && shift < 70n) {
    const b = buf[state.off++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return val;
    shift += 7n;
  }
  return val;
}

function skipProtoWireField(buf, state, wt, end) {
  if (wt === 0) {
    readProtoVarintBig(buf, state, end);
  } else if (wt === 1) {
    state.off = Math.min(end, state.off + 8);
  } else if (wt === 2) {
    const len = Number(readProtoVarintBig(buf, state, end));
    state.off = Math.min(end, state.off + Math.max(0, len));
  } else if (wt === 5) {
    state.off = Math.min(end, state.off + 4);
  } else {
    state.off = end;
  }
}

function decodeModelEnumPlaceholder(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 1000 || n >= 100000) return '';
  return `MODEL_PLACEHOLDER_M${Math.trunc(n) - 1000}`;
}

function decodePlannerConfigProto(buf, start, end) {
  const state = { off: start };
  const pc = { planModel: '', requestedModel: '', requestedAlias: '', modelName: '', executionModel: '' };
  while (state.off < end) {
    const tag = Number(readProtoVarintBig(buf, state, end));
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 0) break;
    if (fn === 1 && wt === 0) {
      const m = decodeModelEnumPlaceholder(readProtoVarintBig(buf, state, end));
      if (m) pc.planModel = m;
    } else if (fn === 15 && wt === 2) {
      const len = Number(readProtoVarintBig(buf, state, end));
      const subEnd = Math.min(end, state.off + Math.max(0, len));
      while (state.off < subEnd) {
        const rTag = Number(readProtoVarintBig(buf, state, subEnd));
        const rFn = rTag >>> 3;
        const rWt = rTag & 7;
        if (rFn === 1 && rWt === 0) {
          const rm = decodeModelEnumPlaceholder(readProtoVarintBig(buf, state, subEnd));
          if (rm) pc.requestedModel = rm;
        } else if (rFn === 2 && rWt === 2) {
          const sLen = Number(readProtoVarintBig(buf, state, subEnd));
          const sEnd = Math.min(subEnd, state.off + Math.max(0, sLen));
          pc.requestedAlias = Buffer.from(buf.subarray(state.off, sEnd)).toString('utf8').trim();
          state.off = sEnd;
        } else {
          skipProtoWireField(buf, state, rWt, subEnd);
        }
      }
      state.off = subEnd;
    } else if (fn === 28 && wt === 2) {
      const sLen = Number(readProtoVarintBig(buf, state, end));
      const sEnd = Math.min(end, state.off + Math.max(0, sLen));
      pc.modelName = Buffer.from(buf.subarray(state.off, sEnd)).toString('utf8').trim();
      state.off = sEnd;
    } else if (fn === 60 && wt === 2) {
      const len = Number(readProtoVarintBig(buf, state, end));
      const subEnd = Math.min(end, state.off + Math.max(0, len));
      while (state.off < subEnd) {
        const pTag = Number(readProtoVarintBig(buf, state, subEnd));
        if ((pTag >>> 3) === 1 && (pTag & 7) === 0) {
          const em = decodeModelEnumPlaceholder(readProtoVarintBig(buf, state, subEnd));
          if (em) pc.executionModel = em;
        } else {
          skipProtoWireField(buf, state, pTag & 7, subEnd);
        }
      }
      state.off = subEnd;
    } else {
      skipProtoWireField(buf, state, wt, end);
    }
  }
  const hasAny = Boolean(pc.planModel || pc.requestedModel || pc.requestedAlias || pc.modelName || pc.executionModel);
  return hasAny ? pc : null;
}

function decodeUserInputPlannerConfig(rawBlob) {
  const buf = rawBlob instanceof Uint8Array ? rawBlob : Buffer.from(rawBlob || []);
  if (!buf.length) return null;
  const state = { off: 0 };
  const end = buf.length;
  // CortexStep.userInput = field 19 -> activeConfig = field 12 -> plannerConfig = field 1
  while (state.off < end) {
    const tag = Number(readProtoVarintBig(buf, state, end));
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 0) break;
    if (fn === 19 && wt === 2) {
      const len = Number(readProtoVarintBig(buf, state, end));
      const uEnd = Math.min(end, state.off + Math.max(0, len));
      while (state.off < uEnd) {
        const uTag = Number(readProtoVarintBig(buf, state, uEnd));
        const uFn = uTag >>> 3;
        const uWt = uTag & 7;
        if (uFn === 12 && uWt === 2) {
          const cLen = Number(readProtoVarintBig(buf, state, uEnd));
          const cEnd = Math.min(uEnd, state.off + Math.max(0, cLen));
          while (state.off < cEnd) {
            const cTag = Number(readProtoVarintBig(buf, state, cEnd));
            if ((cTag >>> 3) === 1 && (cTag & 7) === 2) {
              const pLen = Number(readProtoVarintBig(buf, state, cEnd));
              const pStart = state.off;
              const pEnd = Math.min(cEnd, pStart + Math.max(0, pLen));
              const pc = decodePlannerConfigProto(buf, pStart, pEnd);
              if (pc) return pc;
              state.off = pEnd;
            } else {
              skipProtoWireField(buf, state, cTag & 7, cEnd);
            }
          }
          state.off = cEnd;
        } else {
          skipProtoWireField(buf, state, uWt, uEnd);
        }
      }
      state.off = uEnd;
    } else {
      skipProtoWireField(buf, state, wt, end);
    }
  }
  return null;
}

function decodeGenMetaPlannerConfig(rawBlob) {
  const buf = rawBlob instanceof Uint8Array ? rawBlob : Buffer.from(rawBlob || []);
  if (!buf.length) return null;
  const state = { off: 0 };
  const end = buf.length;
  // GeneratorMetadata.plannerConfig = field 3
  while (state.off < end) {
    const tag = Number(readProtoVarintBig(buf, state, end));
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 0) break;
    if (fn === 3 && wt === 2) {
      const len = Number(readProtoVarintBig(buf, state, end));
      const pStart = state.off;
      const pEnd = Math.min(end, pStart + Math.max(0, len));
      return decodePlannerConfigProto(buf, pStart, pEnd);
    }
    skipProtoWireField(buf, state, wt, end);
  }
  return null;
}

const ORCHESTRATOR_VARIANTS = Object.freeze({
  neon: { modelId: 'gemini-pro-orchestrator-neon', placeholder: 'MODEL_PLACEHOLDER_M537' },
  carbon: { modelId: 'gemini-pro-orchestrator', placeholder: 'MODEL_PLACEHOLDER_M667' },
  argon: { modelId: 'gemini-pro-orchestrator-argon', placeholder: 'MODEL_PLACEHOLDER_M681' },
});

function inferOrchestratorVariant(pc, extraHints = []) {
  const tokens = [
    pc?.planModel || '',
    pc?.requestedModel || '',
    pc?.requestedAlias || '',
    pc?.modelName || '',
    ...extraHints,
  ].join(' ');
  const directNeon = /\bMODEL_PLACEHOLDER_M537\b|gemini-pro-orchestrator-neon|orchestrator\s*\(\s*neon\s*\)/i.test(tokens);
  const directCarbon = /\bMODEL_PLACEHOLDER_M667\b|\bgemini-pro-orchestrator\b(?![-_][a-z0-9])|orchestrator\s*\(\s*carbon\s*\)/i.test(tokens);
  const directArgon = /\bMODEL_PLACEHOLDER_M681\b|gemini-pro-orchestrator-argon|orchestrator\s*\(\s*argon\s*\)/i.test(tokens);
  if (directNeon) return 'neon';
  if (directCarbon) return 'carbon';
  if (directArgon) return 'argon';
  if (!pc?.executionModel) return null;
  // 自定义 Orchestrator（含 planExecuteConfig.executionModel）：按规划主模型家族映射至对应 Orchestrator 入口
  if (/\bMODEL_PLACEHOLDER_M53[2345]\b|\bneon\b/i.test(tokens)) return 'neon';
  if (/\bMODEL_PLACEHOLDER_M4(?:27|29|37|38)\b|\bcarbon\b/i.test(tokens)) return 'carbon';
  if (/\bMODEL_PLACEHOLDER_M41[789]\b|\bargon\b/i.test(tokens)) return 'argon';
  return null;
}

export function resolveConversationDbCandidates(
  conversationId,
  env = process.env,
  homeDir = homedir()
) {
  const cleanId = sanitizeIdSegment(conversationId);
  if (!cleanId || cleanId === 'unknown') return [];
  const explicitDir = String(env?.SESSION_HANDOFF_CONVERSATIONS_DIR || '').trim();
  if (explicitDir) return [join(explicitDir, `${cleanId}.db`)];
  const geminiDir = resolveGeminiDir(env, homeDir);
  return APP_DATA_DIRS.map((appDir) => join(geminiDir, appDir, 'conversations', `${cleanId}.db`));
}

/**
 * 只读解析 Antigravity 原生会话库 `conversations/<id>.db`，提取当前对话实际配置的模型与 Orchestrator 状态
 * （解决 Orchestrator 动态切子模型导致 PreInvocation/SQLite 只见执行子模型而丢失编排器的问题）。
 */
export async function readConversationConfiguredModel(
  conversationId,
  env = process.env,
  homeDir = homedir()
) {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId) return null;
  const DatabaseSync = await loadNodeSqlite();
  if (!DatabaseSync) return null;

  const candidates = resolveConversationDbCandidates(cleanId, env, homeDir);
  for (const dbPath of candidates) {
    if (!existsSync(dbPath)) continue;
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      let latestUserPc = null;
      try {
        const uRows = db
          .prepare('SELECT idx, step_payload FROM steps WHERE step_type = 14 AND step_payload IS NOT NULL ORDER BY idx DESC LIMIT 4')
          .all();
        for (const r of uRows) {
          const pc = decodeUserInputPlannerConfig(r.step_payload);
          if (pc) {
            latestUserPc = pc;
            break;
          }
        }
      } catch {
        // ignore missing steps table
      }

      let latestGenPc = null;
      const genHints = [];
      try {
        const gRows = db
          .prepare('SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx DESC LIMIT 12')
          .all();
        for (const r of gRows) {
          const pc = decodeGenMetaPlannerConfig(r.data);
          if (!pc) continue;
          if (!latestGenPc) latestGenPc = pc;
          if (pc.planModel) genHints.push(pc.planModel);
          if (pc.modelName) genHints.push(pc.modelName);
        }
      } catch {
        // ignore missing gen_metadata table
      }

      // 优先信任最新 USER_INPUT 中的 plannerConfig（反映用户在 UI 的最新显式模型选择，含切出/切入 Orchestrator）
      const primaryPc = latestUserPc || latestGenPc;
      if (!primaryPc) continue;
      const source = latestUserPc ? 'user_input' : 'gen_metadata';
      let variant = inferOrchestratorVariant(primaryPc, latestUserPc ? [] : genHints);
      if (!latestUserPc && !variant && primaryPc.executionModel) {
        // 长自治会话尾段可能连续多步均为执行子模型，回看最早 2 条 gen_metadata 还原主控规划模型家族
        try {
          const firstRows = db
            .prepare('SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC LIMIT 2')
            .all();
          const firstHints = [];
          for (const r of firstRows) {
            const pc = decodeGenMetaPlannerConfig(r.data);
            if (pc?.planModel) firstHints.push(pc.planModel);
            if (pc?.modelName) firstHints.push(pc.modelName);
          }
          variant = inferOrchestratorVariant(primaryPc, firstHints);
        } catch {
          // ignore
        }
      }
      const isOrchestrator = Boolean(variant || primaryPc.executionModel);
      const spec = variant ? ORCHESTRATOR_VARIANTS[variant] : null;
      return {
        source,
        isOrchestrator,
        orchestratorVariant: variant,
        orchestratorModelId: spec?.modelId || null,
        orchestratorPlaceholder: spec?.placeholder || null,
        planModel: primaryPc.planModel || primaryPc.requestedModel || '',
        executionModel: primaryPc.executionModel || '',
        modelName: primaryPc.modelName || primaryPc.requestedAlias || '',
      };
    } catch {
      // try next candidate
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

/**
 * 解析新会话模型候选列表：支持 'inherit' 自动继承原会话模型（优先识别并保留 Orchestrator 编排器），
 * 并在无效时平滑回退到规划主模型或 'pro'。
 */
export function resolveModelCandidates({
  requestedModel,
  defaultModel = 'inherit',
  lastSeenModelName = '',
  metrics = null,
  configuredModel = null,
  lineageResolvedModel = '',
} = {}) {
  const candidates = [];
  const add = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    const lower = clean.toLowerCase();
    if (lower === 'auto' || lower === 'inherit') return;
    if (!candidates.includes(clean)) candidates.push(clean);
  };

  const primary = String(requestedModel || '').trim() || String(defaultModel || '').trim() || 'inherit';
  if (primary.toLowerCase() !== 'inherit') {
    add(primary);
  } else {
    if (configuredModel?.isOrchestrator) {
      add(configuredModel.orchestratorModelId);
      add(configuredModel.orchestratorPlaceholder);
      if (
        !configuredModel.orchestratorModelId &&
        lineageResolvedModel &&
        /orchestrator|MODEL_PLACEHOLDER_M(?:537|667|681)\b/i.test(lineageResolvedModel)
      ) {
        add(lineageResolvedModel);
      }
      add(configuredModel.planModel);
    } else if (configuredModel?.source === 'user_input') {
      // 用户最新一轮显式选择了静态模型（非 Orchestrator），优先按其显式配置继承
      add(configuredModel.modelName);
      add(lastSeenModelName);
      add(configuredModel.planModel);
    } else if (
      !configuredModel &&
      lineageResolvedModel &&
      /orchestrator|MODEL_PLACEHOLDER_M(?:537|667|681)\b/i.test(lineageResolvedModel)
    ) {
      add(lineageResolvedModel);
    }
  }
  add(lastSeenModelName);
  add(metrics?.latestModelDisplayName);
  add(metrics?.latestResponseModel);
  add(metrics?.latestModelKey);
  add('pro');
  return candidates;
}

const WORKTREE_IGNORE_LINE_RE = /(?:勿动|严禁触碰|其他会话|已删除|已清理|已移除|不要动)/;
const WORKTREE_PATH_RE = /(?:\/[A-Za-z0-9._-]+)+\/(?:worktrees|\.worktrees\/[A-Za-z0-9._-]+)\/[A-Za-z0-9._-]+/g;

/**
 * 从交接摘要中识别活跃的 git worktree 目录（跳过标注「勿动/已清理/其他会话」的行），最多 2 个。
 */
export function extractActiveWorktreeDirs(summaryMarkdown, baseCwd = '') {
  const normBase = String(baseCwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const found = [];
  const seen = new Set();
  for (const line of String(summaryMarkdown || '').split(/\r?\n/)) {
    if (WORKTREE_IGNORE_LINE_RE.test(line)) continue;
    const matches = line.match(WORKTREE_PATH_RE) || [];
    for (const raw of matches) {
      const clean = raw.replace(/[.,;:)`'"]+$/, '');
      if (!clean || clean === normBase || seen.has(clean)) continue;
      if (!existsSync(join(clean, '.git'))) continue;
      seen.add(clean);
      found.push(clean);
      if (found.length >= 2) return found;
    }
  }
  return found;
}

/** 只读采集工作区 Git 快照（1.5s 超时，失败静默返回 null） */
export function collectGitSnapshot(cwd) {
  const dir = String(cwd || '').trim();
  if (!dir || !existsSync(dir)) return null;
  if (INTERNAL_SCRATCH_DIR_RE.test(dir.replace(/\\/g, '/'))) return null;
  const runGit = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      timeout: 1500,
      maxBuffer: 256 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
  try {
    const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
    const head = runGit(['rev-parse', '--short', 'HEAD']);
    const porcelain = runGit(['status', '--porcelain']);
    const lines = porcelain ? porcelain.split('\n').filter(Boolean) : [];
    let stagedCount = 0;
    let dirtyCount = 0;
    const changedFiles = [];
    for (const line of lines) {
      const x = line[0] || ' ';
      const y = line[1] || ' ';
      if (x !== ' ' && x !== '?') stagedCount += 1;
      if (y !== ' ' || x === '?') dirtyCount += 1;
      if (changedFiles.length < 15) {
        const entry = line.trim().slice(0, 120);
        if (entry) changedFiles.push(entry);
      }
    }
    let recentCommits = [];
    try {
      const logOut = runGit(['log', '-n', '3', '--oneline']);
      recentCommits = logOut ? logOut.split('\n').map((l) => l.trim().slice(0, 120)).filter(Boolean) : [];
    } catch {
      recentCommits = [];
    }
    let originSlug = '';
    try {
      const remoteUrl = runGit(['remote', 'get-url', 'origin']);
      const rm = remoteUrl.match(/[:/]([^/:\s]+\/[^/\s]+?)(?:\.git)?$/);
      if (rm) originSlug = rm[1];
    } catch {
      originSlug = '';
    }
    return {
      cwd: dir,
      branch,
      head,
      stagedCount,
      dirtyCount,
      changedCount: lines.length,
      changedFiles,
      recentCommits,
      ...(originSlug ? { originSlug } : {}),
    };
  } catch {
    return null;
  }
}

function isSensitivePath(rawPath) {
  const probe = `${String(rawPath || '').replace(/\\/g, '/').toLowerCase()}/`;
  return SENSITIVE_PATH_HINTS.some((hint) => probe.includes(hint));
}

function parseWorkRootSubdir(rawPath) {
  const norm = String(rawPath || '').replace(/\\/g, '/');
  const m = norm.match(/(?:^|\/)(?:workspace|ideaprojects|work-company)\/([^/]+)/i);
  return m ? m[1].trim() : '';
}

/**
 * 解析跨设备云端同步目标（严守 personal / work 域隔离与敏感路径 fail-closed）。
 */
export function resolveCloudSyncTarget({
  projectId = '',
  cwd = '',
  originSlug = '',
  cloudSync = DEFAULT_CLOUD_SYNC,
  homeDir = homedir(),
} = {}) {
  const cs = normalizeCloudSync(cloudSync);
  const normCwd = normalizeMatchPath(cwd, homeDir);
  if (normCwd && isSensitivePath(normCwd)) {
    return { allowed: false, reason: 'sensitive_path' };
  }

  // 1. 显式 projectMap（projectId 精确匹配 > 最长 cwd 前缀匹配）
  const mapEntries = Object.entries(cs.projectMap || {});
  const cleanProj = String(projectId || '').trim();
  if (cleanProj && cs.projectMap?.[cleanProj]) {
    const mapped = cs.projectMap[cleanProj];
    return { allowed: true, domain: mapped.domain, projectId: mapped.projectId, matchedBy: 'projectMap:id' };
  }
  if (normCwd) {
    const lowCwd = normCwd.toLowerCase();
    let best = null;
    let bestLen = -1;
    for (const [k, val] of mapEntries) {
      if (!k.includes('/') && !k.includes('\\') && !k.startsWith('~')) continue;
      const nk = normalizeMatchPath(k, homeDir).toLowerCase();
      if ((lowCwd === nk || lowCwd.startsWith(`${nk}/`)) && nk.length > bestLen) {
        best = val;
        bestLen = nk.length;
      }
    }
    if (best) {
      return { allowed: true, domain: best.domain, projectId: best.projectId, matchedBy: 'projectMap:cwd' };
    }
  }

  // 2. 工作区强隔离：~/Workspace/<subdir> 等强制归入 work/<subdir>
  const workSubdir = parseWorkRootSubdir(normCwd);
  if (workSubdir) {
    return { allowed: true, domain: 'work', projectId: `work/${workSubdir}`, matchedBy: 'workRoot' };
  }

  // 3. 个人域拒绝个人敏感文件夹（Desktop/Documents/Downloads 等）
  if (normCwd && /\/(?:desktop|documents|downloads|pictures|movies|music|library|applications)(?:\/|$)/i.test(normCwd)) {
    return { allowed: false, reason: 'personal_os_folder' };
  }

  // 4. 自动推导 repo / project_id（排除 Antigravity 内部 scratch 目录以免污染为脏项目名）
  const isInternalScratch = Boolean(normCwd && INTERNAL_SCRATCH_DIR_RE.test(normCwd));
  if (originSlug && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(originSlug)) {
    if (cs.defaultDomain === 'work') {
      const repoName = originSlug.split('/').pop();
      return { allowed: true, domain: 'work', projectId: `work/${repoName}`, matchedBy: 'originSlug' };
    }
    return { allowed: true, domain: 'personal', projectId: originSlug, matchedBy: 'originSlug' };
  }
  if (normCwd && !isInternalScratch) {
    const base = basename(normCwd);
    if (base && base !== '.' && base !== '/') {
      return {
        allowed: true,
        domain: cs.defaultDomain,
        projectId: cs.defaultDomain === 'work' ? `work/${base}` : base,
        matchedBy: 'cwdBasename',
      };
    }
  }
  return {
    allowed: true,
    domain: cs.defaultDomain,
    projectId: cs.defaultDomain === 'work' ? 'work/shared' : 'global',
    matchedBy: 'default',
  };
}

export function readCloudSyncToken(cloudSync, homeDir = homedir()) {
  const tokenFile = expandTildePath(cloudSync?.tokenFile || '', homeDir);
  if (!tokenFile || !existsSync(tokenFile)) return '';
  try {
    return readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
}

function parseMcpHttpBody(contentType, rawText) {
  const ct = String(contentType || '').toLowerCase();
  const text = String(rawText || '').trim();
  if (!text) return null;
  if (ct.includes('text/event-stream') || text.startsWith('data:') || text.includes('\ndata:')) {
    const blocks = text.split(/\r?\n\r?\n/);
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const dataLines = blocks[i]
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim());
      if (dataLines.length === 0) continue;
      try {
        return JSON.parse(dataLines.join('\n'));
      } catch {
        // try earlier block
      }
    }
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function callMcpHttpTool({ endpoint, token, toolName, args, cwd = '', timeoutMs = 3500 }) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
    'X-Dev-Brain-Host': hostname().split('.')[0],
  };
  if (cwd && !isSensitivePath(cwd)) {
    headers['X-Dev-Brain-Cwd'] = cwd;
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
    signal: AbortSignal.timeout(Math.max(800, Number(timeoutMs) || 3500)),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
  }
  const rpc = parseMcpHttpBody(res.headers.get('content-type'), text);
  if (!rpc || rpc.error) {
    throw new Error(rpc?.error?.message || 'Invalid MCP HTTP response');
  }
  const result = rpc.result || {};
  const payloadText = result?.content?.[0]?.text || '';
  if (result.isError) {
    throw new Error(payloadText.slice(0, 200) || 'MCP tool returned error');
  }
  try {
    return payloadText ? JSON.parse(payloadText) : result;
  } catch {
    return { raw: payloadText };
  }
}

export function buildCloudSyncSummary({
  title,
  relayRound,
  rootConversationId,
  newConversationId,
  rootGoal,
  pinnedConstraints,
  summaryMarkdown,
  startMode,
  gitSnapshot,
  deviceLabel,
  archiveFilename,
  homeDir = homedir(),
}) {
  const sec4 = extractSectionBody(summaryMarkdown, /未完成|待办|阻塞/);
  const sec6 = extractSectionBody(summaryMarkdown, /第一步|下一步/);
  const device = String(deviceLabel || hostname().split('.')[0] || 'unknown').trim();
  const lines = [
    `[session-handoff] ${title} (round=#${relayRound}, mode=${startMode}, device=${device})`,
    `root=${rootConversationId || newConversationId || 'unknown'} new=${newConversationId || 'unknown'}`,
    ...(archiveFilename ? [`archive=${archiveFilename}`] : []),
    ...(gitSnapshot ? [`git=${gitSnapshot.branch}@${gitSnapshot.head} changed=${gitSnapshot.changedCount}`] : []),
    ...(rootGoal ? [`rootGoal: ${rootGoal}`] : []),
    ...(Array.isArray(pinnedConstraints) && pinnedConstraints.length > 0
      ? [`constraints: ${pinnedConstraints.slice(0, 6).join(' | ')}`]
      : []),
    ...(sec4 ? [`pending: ${truncateSmartMarkdown(sec4.replace(/\r?\n/g, ' '), 240)}`] : []),
    ...(sec6 ? [`next: ${truncateSmartMarkdown(sec6.replace(/\r?\n/g, ' '), 200)}`] : []),
  ];
  return redactSensitiveText(lines.join('\n'), { normalizeHome: true, homeDir }).slice(0, 1600);
}

/**
 * 将脱敏后的轻量交接摘要同步到外部 MCP 记忆中枢（失败非阻断）。
 */
export async function syncHandoffToCloud({
  cloudSync,
  enabledOverride,
  projectId = '',
  cwd = '',
  gitSnapshot = null,
  title = '',
  relayRound = 1,
  rootConversationId = '',
  newConversationId = '',
  rootGoal = '',
  pinnedConstraints = [],
  summaryMarkdown = '',
  startMode = 'continue',
  archiveFilename = '',
  homeDir = homedir(),
} = {}) {
  const cs = normalizeCloudSync(cloudSync);
  const isEnabled = typeof enabledOverride === 'boolean' ? enabledOverride : cs.enabled;
  if (!isEnabled) return { synced: false, skippedReason: 'disabled' };
  if (!cs.endpoint) return { synced: false, skippedReason: 'missing_endpoint' };
  const token = readCloudSyncToken(cs, homeDir);
  if (!token) return { synced: false, skippedReason: 'missing_token_file' };

  const target = resolveCloudSyncTarget({
    projectId,
    cwd,
    originSlug: gitSnapshot?.originSlug || '',
    cloudSync: cs,
    homeDir,
  });
  if (!target.allowed) {
    return { synced: false, skippedReason: target.reason };
  }

  const content = buildCloudSyncSummary({
    title,
    relayRound,
    rootConversationId,
    newConversationId,
    rootGoal,
    pinnedConstraints,
    summaryMarkdown,
    startMode,
    gitSnapshot,
    deviceLabel: cs.deviceLabel,
    archiveFilename,
    homeDir,
  });

  const device = String(cs.deviceLabel || hostname().split('.')[0] || 'client').trim();
  try {
    const resp = await callMcpHttpTool({
      endpoint: cs.endpoint,
      token,
      toolName: 'memory_write',
      cwd: target.domain === 'work' ? cwd : '',
      timeoutMs: cs.timeoutMs,
      args: {
        domain: target.domain,
        project_id: target.projectId,
        category: 'DECISION',
        importance: 55,
        tags: `session-handoff,relay,${device}`,
        source_host: device,
        content,
      },
    });
    return {
      synced: true,
      domain: target.domain,
      projectId: target.projectId,
      matchedBy: target.matchedBy,
      device,
      memoryId: resp?.id ?? resp?.memory_id ?? null,
    };
  } catch (err) {
    return {
      synced: false,
      error: err instanceof Error ? err.message : String(err),
      domain: target.domain,
      projectId: target.projectId,
    };
  }
}

/**
 * 查询云端跨设备交接摘要（供 list_handoffs({ includeCloud: true }) 调用，严格限定单一域）。
 */
export async function searchCloudHandoffs({
  cloudSync,
  domain = '',
  projectId = '',
  limit = 10,
  homeDir = homedir(),
} = {}) {
  const cs = normalizeCloudSync(cloudSync);
  if (!cs.enabled) return { available: false, reason: 'disabled', items: [] };
  if (!cs.endpoint) return { available: false, reason: 'missing_endpoint', items: [] };
  const token = readCloudSyncToken(cs, homeDir);
  if (!token) return { available: false, reason: 'missing_token_file', items: [] };

  const targetDomain = domain === 'work' ? 'work' : domain === 'personal' ? 'personal' : cs.defaultDomain;
  const effectiveProj = projectId || (targetDomain === 'work' ? 'work/shared' : 'global');
  try {
    const resp = await callMcpHttpTool({
      endpoint: cs.endpoint,
      token,
      toolName: 'memory_search',
      timeoutMs: cs.timeoutMs,
      args: {
        domain: targetDomain,
        project_id: effectiveProj,
        query: 'session-handoff',
        cross_project: !projectId,
        limit: Math.min(25, Math.max(1, Number(limit) || 10)),
      },
    });
    const rawItems = Array.isArray(resp?.results)
      ? resp.results
      : Array.isArray(resp?.memories)
        ? resp.memories
        : Array.isArray(resp?.items)
          ? resp.items
          : [];
    const items = rawItems
      .filter((it) => String(it?.content || '').includes('[session-handoff]') || String(it?.tags || '').includes('session-handoff'))
      .map((it) => {
        const text = String(it?.content || '');
        const devMatch = text.match(/device=([^\s)]+)/);
        const rootMatch = text.match(/root=([^\s]+)/);
        const newMatch = text.match(/new=([^\s]+)/);
        return {
          cloudMemoryId: it?.id ?? null,
          domain: it?.domain || targetDomain,
          projectId: it?.project_id || effectiveProj,
          sourceDevice: it?.source_host || (devMatch ? devMatch[1] : 'unknown'),
          rootConversationId: rootMatch ? rootMatch[1] : null,
          newConversationId: newMatch ? newMatch[1] : null,
          summary: text,
          updatedAt: it?.updated_at || it?.created_at || null,
        };
      });
    return { available: true, domain: targetDomain, items };
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err), items: [] };
  }
}

export function pruneHandoffArchives({
  env = process.env,
  homeDir = homedir(),
  retentionDays,
  maxFiles,
  dryRun = false,
} = {}) {
  const cfg = loadConfig(env, homeDir);
  const days = clampNumber(
    retentionDays,
    1,
    365,
    cfg.archiveRetentionDays ?? DEFAULT_CONFIG.archiveRetentionDays,
    true
  );
  const maxCount = clampNumber(
    maxFiles,
    5,
    500,
    cfg.maxArchiveFiles ?? DEFAULT_CONFIG.maxArchiveFiles,
    true
  );
  const cutoffMs = Date.now() - days * 86_400_000;

  const handoffsDir = resolveHandoffsDir(env, homeDir);
  const archiveRows = [];
  if (existsSync(handoffsDir)) {
    for (const name of readdirSync(handoffsDir)) {
      if (!name.endsWith('.md')) continue;
      const fullPath = join(handoffsDir, name);
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        archiveRows.push({ name, fullPath, mtimeMs: st.mtimeMs });
      } catch {
        // ignore stat errors
      }
    }
  }
  archiveRows.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));

  const removedArchives = [];
  let keptArchivesCount = 0;
  for (let i = 0; i < archiveRows.length; i += 1) {
    const row = archiveRows[i];
    if (i >= maxCount || row.mtimeMs < cutoffMs) {
      if (!dryRun) {
        try {
          unlinkSync(row.fullPath);
        } catch {
          continue;
        }
      }
      removedArchives.push(row.fullPath);
    } else {
      keptArchivesCount += 1;
    }
  }

  const stateDir = join(resolveDataDir(env, homeDir), 'state');
  const removedStates = [];
  if (existsSync(stateDir)) {
    for (const name of readdirSync(stateDir)) {
      if (!name.endsWith('.json')) continue;
      const fullPath = join(stateDir, name);
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.mtimeMs < cutoffMs) {
          if (!dryRun) {
            unlinkSync(fullPath);
          }
          removedStates.push(fullPath);
        }
      } catch {
        // ignore stat/unlink errors
      }
    }
  }

  // 顺手回收已死亡进程或过期的锁目录
  const locksDir = join(resolveDataDir(env, homeDir), 'locks');
  const removedLocks = [];
  if (existsSync(locksDir)) {
    for (const name of readdirSync(locksDir)) {
      if (!name.endsWith('.lock')) continue;
      const fullPath = join(locksDir, name);
      try {
        if (isLockStale(fullPath, HANDOFF_LOCK_STALE_MS)) {
          if (!dryRun) {
            rmSync(fullPath, { recursive: true, force: true });
          }
          removedLocks.push(fullPath);
        }
      } catch {
        // ignore
      }
    }
  }

  // 同步清理已过期的 locked 标记文件，确保与 config.handedOff 一致
  if (!dryRun) {
    syncAllLockedMarkers(cfg, env, homeDir);
  }

  return {
    dryRun: Boolean(dryRun),
    retentionDays: days,
    maxFiles: maxCount,
    removedArchives,
    removedStates,
    removedLocks,
    keptArchivesCount,
  };
}
