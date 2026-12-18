import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  contextPctThreshold: 45,
  stepCountThreshold: 120,
  costUsdThreshold: 15,
  cooldownSteps: 60,
  contextEscalationPct: 15,
  criticalContextPct: 80,
  archiveRetentionDays: 30,
  maxArchiveFiles: 50,
  maxUnresolvedReasks: 3,
  defaultModel: 'pro',
  snoozed: {},
  handedOff: {},
});

const HANDOFF_LOCK_STALE_MS = 180_000;

const DEFAULT_SNAPSHOT_PATH = join(
  homedir(),
  '.gemini',
  'antigravity',
  'sidecar_data',
  'usage-monitor',
  'panel',
  'data',
  'cli-status-snapshot.json'
);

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

export function resolveHandoffsDir(env = process.env, homeDir = homedir()) {
  return join(resolveDataDir(env, homeDir), 'handoffs');
}

export function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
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

function clampNumber(val, min, max, fallback, integer = false) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(min, Math.min(max, num));
  return integer ? Math.round(clamped) : clamped;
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

  const nowMs = Date.now();
  const snoozeMaxAgeMs = archiveRetentionDays * 86_400_000;
  const mutedMaxAgeMs = Math.max(90, archiveRetentionDays) * 86_400_000;

  const snoozedOut = {};
  if (src.snoozed && typeof src.snoozed === 'object' && !Array.isArray(src.snoozed)) {
    const entries = Object.entries(src.snoozed).slice(-100);
    for (const [convId, info] of entries) {
      const cleanId = String(convId || '').trim();
      if (!cleanId || !info || typeof info !== 'object') continue;
      const muted = Boolean(info?.muted);
      const untilStep = Number(info?.untilStep);
      const hasValidStep = Number.isFinite(untilStep) && untilStep > 0;
      if (!muted && !hasValidStep) continue;

      const updatedAt = String(info?.updatedAt || '');
      const updatedMs = Date.parse(updatedAt);
      if (Number.isFinite(updatedMs)) {
        const maxAge = muted ? mutedMaxAgeMs : snoozeMaxAgeMs;
        if (nowMs - updatedMs > maxAge) continue;
      }

      const basis =
        info?.basis === 'trajectory'
          ? 'trajectory'
          : info?.basis === 'llm'
            ? 'llm'
            : undefined;
      const rawBaseline = info?.baselineContextPct;
      const hasBaseline =
        rawBaseline !== null &&
        rawBaseline !== undefined &&
        Number.isFinite(Number(rawBaseline));
      snoozedOut[cleanId] = {
        muted,
        untilStep: hasValidStep ? Math.round(untilStep) : 0,
        updatedAt,
        ...(basis ? { basis } : {}),
        ...(hasBaseline ? { baselineContextPct: Number(rawBaseline) } : {}),
      };
    }
  }
  const handedOffOut = {};
  const handedMaxAgeMs = Math.max(90, archiveRetentionDays) * 86_400_000;
  if (src.handedOff && typeof src.handedOff === 'object' && !Array.isArray(src.handedOff)) {
    const entries = Object.entries(src.handedOff).slice(-200);
    for (const [convId, info] of entries) {
      const cleanId = String(convId || '').trim();
      if (!cleanId || !info || typeof info !== 'object') continue;
      const newConversationId = String(info?.newConversationId || '').trim();
      if (!newConversationId) continue;
      const at = String(info?.at || '');
      const atMs = Date.parse(at);
      if (Number.isFinite(atMs) && nowMs - atMs > handedMaxAgeMs) continue;
      const relayRound = Number(info?.relayRound);
      handedOffOut[cleanId] = {
        newConversationId,
        title: String(info?.title || ''),
        archivePath: String(info?.archivePath || ''),
        at,
        ...(Number.isInteger(relayRound) && relayRound > 0 ? { relayRound } : {}),
      };
    }
  }

  const rawModel = String(src.defaultModel || '').trim();
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CONFIG.enabled,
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
    criticalContextPct: clampNumber(
      src.criticalContextPct,
      60,
      98,
      DEFAULT_CONFIG.criticalContextPct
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
    snoozed: snoozedOut,
    handedOff: handedOffOut,
  };
}

export function loadConfig(env = process.env, homeDir = homedir()) {
  const cfgPath = resolveConfigPath(env, homeDir);
  return normalizeConfig(readJsonSafe(cfgPath, {}));
}

export function saveConfig(patch, env = process.env, homeDir = homedir()) {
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
  return next;
}

export function sanitizeIdSegment(raw) {
  return String(raw || 'unknown')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 80);
}

/** 提醒待决状态统一存放在插件数据目录，便于 MCP 服务端在用户点选后清除 */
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

/** 用户已对提醒做出选择（暂缓/免打扰/交接）：清零待决计数，记录基线 */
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
      },
      env,
      homeDir
    );
  } catch {
    // 状态写入失败不影响主流程
  }
}

/**
 * 交接互斥锁（mkdir 原子语义）：同一来源会话同一时刻只允许一个 create_handoff_conversation。
 * 返回 release 函数；若已被占用且未过期则抛错。
 */
export function acquireHandoffLock(conversationId, env = process.env, homeDir = homedir()) {
  const lockDir = join(
    resolveDataDir(env, homeDir),
    'locks',
    `${sanitizeIdSegment(conversationId || 'global')}.lock`
  );
  mkdirSync(dirname(lockDir), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(lockDir);
      writeFileSync(
        join(lockDir, 'owner.json'),
        JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
        'utf8'
      );
      return () => {
        try {
          rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let ageMs = 0;
      try {
        ageMs = Date.now() - statSync(lockDir).mtimeMs;
      } catch {
        ageMs = HANDOFF_LOCK_STALE_MS + 1;
      }
      if (ageMs > HANDOFF_LOCK_STALE_MS && attempt === 0) {
        try {
          rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
        continue;
      }
      throw new Error(
        'HANDOFF_IN_PROGRESS: 该会话已有一个交接正在创建中，禁止重复发起；请等待其完成并直接使用其返回的新会话链接。'
      );
    }
  }
  throw new Error('HANDOFF_IN_PROGRESS: unable to acquire handoff lock');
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

  const geminiDir = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homeDir, '.gemini');
  const daemonDirs = [
    join(geminiDir, 'antigravity', 'daemon'),
    join(geminiDir, 'antigravity-ide', 'daemon'),
    join(geminiDir, 'antigravity-cli', 'daemon'),
  ];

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
    throw new Error(`ConversationService/${method} failed (HTTP ${res.status}): ${detail}`);
  }
  return parsed ?? {};
}

export function readUsageMonitorSnapshot(
  conversationId = '',
  env = process.env,
  _homeDir = homedir()
) {
  const snapPath =
    String(env?.SESSION_HANDOFF_SNAPSHOT_FILE || '').trim() || DEFAULT_SNAPSHOT_PATH;
  const snap = readJsonSafe(snapPath, null);
  const active = snap?.activeConversation;
  if (!active || typeof active !== 'object') {
    return {
      available: false,
      matched: false,
      cascadeId: '',
      usedPct: 0,
      stepCount: 0,
      sessionCostUsd: 0,
      latestPromptTokens: 0,
      latestCacheHitPct: 0,
      updatedAtMs: Number(snap?.updatedAtMs || 0),
    };
  }
  const cascadeId = String(active.cascadeId || '').trim();
  const matched = Boolean(conversationId && cascadeId && conversationId === cascadeId);
  return {
    available: true,
    matched,
    cascadeId,
    usedPct: Number(active.usedPct || 0),
    stepCount: Number(active.stepCount || 0),
    sessionCostUsd: Number(active.sessionCostUsd || 0),
    latestPromptTokens: Number(active.latestPromptTokens || 0),
    latestCacheHitPct: Number(active.latestCacheHitPct || 0),
    updatedAtMs: Number(snap?.updatedAtMs || 0),
  };
}

export function queryUsageMonitorSessionFallback(conversationId, homeDir = homedir()) {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId) return null;
  const cliUsagePath = join(
    homeDir,
    '.gemini',
    'config',
    'plugins',
    'usage-monitor',
    'sidecars',
    'panel',
    'cli-usage.mjs'
  );
  if (!existsSync(cliUsagePath)) return null;
  try {
    const raw = execFileSync(
      process.execPath,
      [cliUsagePath, 'steps', '-s', cleanId, '--json'],
      {
        timeout: 3500,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
      }
    );
    const parsed = JSON.parse(raw);
    const s = parsed?.session;
    if (!s || String(s.cascadeId || '').trim() !== cleanId) return null;
    return {
      available: true,
      matched: true,
      source: 'cli-usage-fallback',
      cascadeId: cleanId,
      usedPct: Number(s.usedPct || 0),
      stepCount: Number(s.stepCount || 0),
      sessionCostUsd: Number(s.costUsd || 0),
      latestPromptTokens: Number(s.contextTokens || 0),
      latestCacheHitPct: Number(s.cacheHitPct || 0),
      updatedAtMs: Number(s.lastModifiedMs || 0),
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

  return {
    dryRun: Boolean(dryRun),
    retentionDays: days,
    maxFiles: maxCount,
    removedArchives,
    removedStates,
    keptArchivesCount,
  };
}
