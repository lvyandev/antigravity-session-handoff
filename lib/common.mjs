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
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_CRITICAL_TIERS = Object.freeze([80, 88, 93]);

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  handoffMode: 'auto', // 'auto' | 'ask' | 'off'
  hardLockOnHandoff: true,
  userBadgesEnabled: true,
  markSourceTitle: true,
  contextPctThreshold: 55,
  stepCountThreshold: 120,
  costUsdThreshold: 15,
  costTriggerEnabled: false,
  cooldownSteps: 60,
  contextEscalationPct: 15,
  criticalContextPct: 80,
  criticalContextTiers: DEFAULT_CRITICAL_TIERS,
  maxAutoRelayRounds: 5,
  minRelayIntervalSteps: 10,
  archiveRetentionDays: 30,
  maxArchiveFiles: 50,
  maxUnresolvedReasks: 3,
  defaultModel: 'inherit',
  inheritAnnotations: true,
  autoArchiveSource: false,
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
  const basePct = clampNumber(rawCriticalPct, 60, 98, DEFAULT_CONFIG.criticalContextPct);
  const srcList = Array.isArray(rawTiers) && rawTiers.length > 0
    ? rawTiers
    : [basePct, ...DEFAULT_CRITICAL_TIERS.filter((t) => t > basePct)];
  const cleaned = [];
  const seen = new Set();
  for (const val of srcList) {
    const num = Number(val);
    if (!Number.isFinite(num)) continue;
    const clamped = Math.round(Math.max(60, Math.min(98, num)) * 10) / 10;
    if (!seen.has(clamped)) {
      seen.add(clamped);
      cleaned.push(clamped);
    }
  }
  cleaned.sort((a, b) => a - b);
  return cleaned.length > 0 ? cleaned.slice(0, 6) : [...DEFAULT_CRITICAL_TIERS];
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
    const merged = {
      ...current,
      ...(patch && typeof patch === 'object' ? patch : {}),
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

function normalizePinnedConstraints(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/\r?\n/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item || '').replace(/^\s*[-*•]\s*/, '').trim().slice(0, 240);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

/** 独立轻量接力链账本（不受 markdown 归档清理影响） */
export function loadChains(env = process.env, homeDir = homedir()) {
  const raw = readJsonSafe(resolveChainsPath(env, homeDir), {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw;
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
    const rootGoal = String(entry?.rootGoal || '').trim().slice(0, 320);
    const pinnedConstraints = normalizePinnedConstraints(entry?.pinnedConstraints);
    const prevArchivePath = String(entry?.prevArchivePath || '').trim();
    const record = {
      newConversationId: newId,
      sourceConversationId: String(entry?.sourceConversationId || '').trim() || null,
      rootConversationId: String(entry?.rootConversationId || '').trim() || newId,
      relayRound: Number.isInteger(Number(entry?.relayRound)) && Number(entry.relayRound) > 0
        ? Number(entry.relayRound)
        : 1,
      title: String(entry?.title || ''),
      archivePath: String(entry?.archivePath || ''),
      prevArchivePath: prevArchivePath || null,
      rootGoal: rootGoal || null,
      pinnedConstraints,
      startMode: entry?.startMode === 'standby' ? 'standby' : 'continue',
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

export function discoverLsEndpoint(env = process.env, homeDir = homedir()) {
  const envAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envCsrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (envAddr && envCsrf) {
    return {
      address: envAddr.replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
      csrfToken: envCsrf,
      source: 'env',
    };
  }

  const geminiDir = resolveGeminiDir(env, homeDir);
  const daemonDirs = APP_DATA_DIRS.map((appDir) => join(geminiDir, appDir, 'daemon'));

  const candidates = [];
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
      candidates.push({
        address: `127.0.0.1:${httpPort}`,
        csrfToken,
        mtimeMs,
        source: fullPath,
      });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length > 0) {
    const top = candidates[0];
    return { address: top.address, csrfToken: top.csrfToken, source: top.source };
  }
  return null;
}

export async function callConversationService(
  method,
  body = {},
  { env = process.env, homeDir = homedir(), lsAddress = '', csrfToken = '' } = {}
) {
  const endpoint =
    lsAddress && csrfToken
      ? { address: lsAddress, csrfToken }
      : discoverLsEndpoint(env, homeDir);
  if (!endpoint?.address || !endpoint?.csrfToken) {
    throw new Error('Antigravity Language Server endpoint or CSRF token not found');
  }

  const url = `http://${endpoint.address}/product.v1.ConversationService/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': endpoint.csrfToken,
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15_000),
  });

  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const detail = parsed?.message || text.slice(0, 240) || res.statusText;
    const err = new Error(`ConversationService/${method} failed (HTTP ${res.status}): ${detail}`);
    err.status = res.status;
    err.detail = detail;
    throw err;
  }
  return parsed ?? {};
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

let cachedDatabaseSync;
let sqliteLoadAttempted = false;

async function loadNodeSqlite() {
  if (sqliteLoadAttempted) return cachedDatabaseSync;
  sqliteLoadAttempted = true;
  try {
    const mod = await import('node:sqlite');
    cachedDatabaseSync = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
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

  // 未作答提醒冷却（主要约束 ask 模式及连续多次未处理）
  const effectivePending = compactionReset ? 0 : prevPending;
  let reaskCooldownSuppressed = false;
  if (
    phase !== 'status' &&
    effectivePending >= cfg.maxUnresolvedReasks &&
    !contextEscalated &&
    cfg.handoffMode === 'ask'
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

  // 自动接力护栏：最大连续轮数 + 接力后最小步数间隔
  let autoBlockedReason = null;
  if (cfg.handoffMode === 'auto') {
    if (currentRelayRound >= cfg.maxAutoRelayRounds) {
      autoBlockedReason = `max_auto_relay_rounds_reached (${currentRelayRound}/${cfg.maxAutoRelayRounds})`;
    } else if (
      currentRelayRound > 0 &&
      matched &&
      mainSteps !== null &&
      mainSteps < cfg.minRelayIntervalSteps &&
      crossedCriticalTier === null
    ) {
      autoBlockedReason = `min_relay_interval_not_met (${mainSteps}/${cfg.minRelayIntervalSteps})`;
    }
  }

  let shouldTrigger = false;
  if (!cfg.enabled || cfg.handoffMode === 'off' || snoozeInfo?.muted) {
    shouldTrigger = false;
  } else if (phase === 'pre') {
    // PreInvocation 仅在新跨越危险阶梯线（或已处危险区且明显再涨）时轻量提醒，软阈值交由 Stop Hook 零污染收口
    shouldTrigger = thresholdReached && isCritical && !snoozedSuppressed;
  } else if (phase === 'stop') {
    shouldTrigger = thresholdReached && !snoozedSuppressed && !reaskCooldownSuppressed;
  } else {
    shouldTrigger = thresholdReached;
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
  if (shouldTrigger && crossedCriticalTier !== null && !nextCriticalTiersFired.includes(crossedCriticalTier)) {
    nextCriticalTiersFired.push(crossedCriticalTier);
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

export function formatRelayTitle(title, round) {
  return `接力#${round}：${stripRelayPrefix(title)}`;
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
      return {
        sourceRelayRound: Number.isInteger(r) && r > 0 ? r : 0,
        rootConversationId: String(chainEntry.rootConversationId || '').trim() || sourceId,
        rootGoal: String(chainEntry.rootGoal || '').trim() || '',
        pinnedConstraints: normalizePinnedConstraints(chainEntry.pinnedConstraints),
        prevArchivePath: String(chainEntry.archivePath || '').trim() || '',
      };
    }
    for (const [src, info] of Object.entries(config?.handedOff || {})) {
      if (info?.newConversationId === sourceId) {
        const r = Number(info?.relayRound);
        return {
          sourceRelayRound: Number.isInteger(r) && r > 0 ? r : 1,
          rootConversationId: String(info?.rootConversationId || '').trim() || src || sourceId,
          rootGoal: '',
          pinnedConstraints: [],
          prevArchivePath: String(info?.archivePath || '').trim() || '',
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
        return {
          sourceRelayRound: entry.round + depth,
          rootConversationId: rootCandidate || sourceId,
          rootGoal: '',
          pinnedConstraints: [],
          prevArchivePath: '',
        };
      }
      depth += 1;
      rootCandidate = entry.source || cur;
      cur = entry.source;
    }
    if (depth > 0) {
      return {
        sourceRelayRound: depth,
        rootConversationId: rootCandidate || sourceId,
        rootGoal: '',
        pinnedConstraints: [],
        prevArchivePath: '',
      };
    }
  }
  const m = String(sourceTitle || '').match(/^\s*接力\s*(?:#|第)\s*(\d+)/);
  return {
    sourceRelayRound: m ? Number(m[1]) : 0,
    rootConversationId: sourceId || '',
    rootGoal: '',
    pinnedConstraints: [],
    prevArchivePath: '',
  };
}

export function stripHandedOffPrefix(title) {
  const raw = String(title || '').trim();
  return raw.replace(/^(?:\[已交接\]\s*)+/, '').trim() || raw;
}

export function extractRootGoalFromSummary(summaryMarkdown) {
  const text = String(summaryMarkdown || '');
  const m = text.match(/##\s*1\.?\s*(?:目标|背景)[^\n]*\n([\s\S]*?)(?:\n##\s|$)/);
  const block = m ? m[1] : text;
  const bullets = block
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*•]\s*/, '').trim())
    .filter((l) => l && !l.startsWith('#'));
  const joined = bullets.slice(0, 2).join('；');
  return joined.slice(0, 240);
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
  /[？?]\s*$/,
  /^(?:请确认|请拍板|请告知|请选择|请回复|是否需要|要不要|选哪个|确认后我|等你确认)/,
];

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
    const role = String(parsed.role || parsed.type || parsed.sender || '').toLowerCase();
    const isAssistant =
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
 * 轻量检查 transcript.jsonl 末尾 16KB，零 token 判断模型是否正以待拍板业务问题收尾。
 */
export function detectPendingUserDecisionFromTranscript(transcriptPath) {
  const fp = String(transcriptPath || '').trim();
  if (!fp || !existsSync(fp)) return { pending: false, reason: null };
  try {
    const st = statSync(fp);
    if (!st.isFile() || st.size === 0) return { pending: false, reason: null };
    const maxBytes = 16 * 1024;
    const len = Math.min(st.size, maxBytes);
    const offset = Math.max(0, st.size - len);
    const slice = Buffer.alloc(len);
    const fd = openSync(fp, 'r');
    try {
      readSync(fd, slice, 0, len, offset);
    } finally {
      closeSync(fd);
    }
    const tail = slice.toString('utf8');
    const { text, requestFeedback } = extractLastAssistantTextFromJsonl(tail);
    if (requestFeedback) return { pending: true, reason: 'pending_artifact_feedback' };
    if (!text) return { pending: false, reason: null };

    // 剥离末尾 fenced code block，避免代码里的 `?` 误判
    const stripped = text.replace(/```[\s\S]*?```/g, '').trim();
    const lines = stripped.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return { pending: false, reason: null };
    const lastLine = lines[lines.length - 1]
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[`*_]+/g, '')
      .trim();
    if (!lastLine) return { pending: false, reason: null };
    for (const re of DECISION_TAIL_PATTERNS) {
      if (re.test(lastLine)) {
        return { pending: true, reason: 'pending_user_decision' };
      }
    }
    return { pending: false, reason: null };
  } catch {
    return { pending: false, reason: null };
  }
}

/**
 * 解析新会话模型候选列表：支持 'inherit' 自动继承原会话模型，并在无效时平滑回退到 'pro'。
 */
export function resolveModelCandidates({
  requestedModel,
  defaultModel = 'inherit',
  lastSeenModelName = '',
  metrics = null,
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
  }
  add(lastSeenModelName);
  add(metrics?.latestModelDisplayName);
  add(metrics?.latestResponseModel);
  add(metrics?.latestModelKey);
  add('pro');
  return candidates;
}

/** 只读采集工作区 Git 快照（1.5s 超时，失败静默返回 null） */
export function collectGitSnapshot(cwd) {
  const dir = String(cwd || '').trim();
  if (!dir || !existsSync(dir)) return null;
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
    for (const line of lines) {
      const x = line[0] || ' ';
      const y = line[1] || ' ';
      if (x !== ' ' && x !== '?') stagedCount += 1;
      if (y !== ' ' || x === '?') dirtyCount += 1;
    }
    return {
      cwd: dir,
      branch,
      head,
      stagedCount,
      dirtyCount,
      changedCount: lines.length,
    };
  } catch {
    return null;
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
