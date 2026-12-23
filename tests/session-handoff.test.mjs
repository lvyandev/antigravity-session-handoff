import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  acquireHandoffLock,
  callConversationService,
  cleanConstraintText,
  collectArtifactFiles,
  collectGitSnapshot,
  DEFAULT_CONFIG,
  detectPendingUserDecisionFromTranscript,
  discoverLsEndpoints,
  evaluateHandoffDecision,
  evaluateSummaryQuality,
  extractActiveWorktreeDirs,
  extractAnchorTitleFromTitle,
  extractLastAssistantOptionsTailFromTranscript,
  extractPinnedConstraintsFromSummary,
  extractRootGoalFromSummary,
  extractUserGoalContextFromTranscript,
  formatRelayTitle,
  getConversationMetrics,
  loadChains,
  loadConfig,
  looksLikeRoleCharter,
  mergePinnedConstraints,
  normalizeConfig,
  pruneHandoffArchives,
  readConversationConfiguredModel,
  readPendingState,
  readUsageMonitorLedgerSession,
  recordChainEntry,
  redactSensitiveText,
  resolveCloudSyncTarget,
  resolveEffectiveConfig,
  resolveLatestHandoffTarget,
  resolveLockedMarkerPath,
  resolveModelCandidates,
  resolveRelayLineage,
  saveConfig,
  searchCloudHandoffs,
  stripRelayPrefix,
  syncHandoffToCloud,
  truncateSmartMarkdown,
  writePendingState,
} from '../lib/common.mjs';

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PRE_HOOK = join(PLUGIN_ROOT, 'scripts', 'handoff-hook.mjs');
const PREINV_FAST = join(PLUGIN_ROOT, 'scripts', 'handoff-preinv-fast.sh');
const STOP_HOOK = join(PLUGIN_ROOT, 'scripts', 'handoff-stop-hook.mjs');
const PRETOOL_HOOK = join(PLUGIN_ROOT, 'scripts', 'handoff-pretool-hook.mjs');
const PRETOOL_FAST = join(PLUGIN_ROOT, 'scripts', 'handoff-pretool-fast.sh');
const MCP_SERVER = join(PLUGIN_ROOT, 'server', 'handoff-mcp.mjs');

function withTempEnv(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'sh-v2-test-'));
  const dataDir = join(dir, 'data');
  const geminiDir = join(dir, 'gemini');
  const dbPath = join(dir, 'trajectory_store.sqlite');
  const snapPath = join(dir, 'cli-status-snapshot.json');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(geminiDir, { recursive: true });
  const env = {
    ...process.env,
    SESSION_HANDOFF_DATA_DIR: dataDir,
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    SESSION_HANDOFF_LEDGER_DB: dbPath,
    SESSION_HANDOFF_SNAPSHOT_FILE: snapPath,
  };
  return Promise.resolve()
    .then(() => fn({ dir, dataDir, geminiDir, dbPath, snapPath, env }))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function createSampleLedger(dbPath, rows = [], steps = []) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversations (
        cascade_id TEXT PRIMARY KEY,
        lower_id TEXT,
        is_archived INTEGER,
        step_count INTEGER,
        write_seq INTEGER,
        updated_at_ms INTEGER,
        meta_json TEXT
      );
      CREATE TABLE steps (
        cascade_id TEXT,
        pos INTEGER,
        accounting_json TEXT,
        detail_json TEXT
      );
    `);
    const insConv = db.prepare(
      'INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    for (const r of rows) {
      insConv.run(
        r.id,
        r.id.toLowerCase(),
        r.archived ? 1 : 0,
        r.stepCount,
        1,
        r.updatedAtMs ?? Date.now(),
        JSON.stringify(r.meta ?? {})
      );
    }
    const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
    for (const s of steps) {
      insStep.run(
        s.cascadeId,
        s.pos,
        JSON.stringify(s.acc),
        s.det ? JSON.stringify(s.det) : null
      );
    }
  } finally {
    db.close();
  }
}

function runHook(scriptPath, payload, env) {
  const out = execFileSync(process.execPath, ['--no-warnings', scriptPath], {
    input: JSON.stringify(payload),
    env,
    encoding: 'utf8',
    timeout: 5000,
  }).trim();
  return out ? JSON.parse(out) : {};
}

function makeSummary(extra = '') {
  return [
    '## 1. 目标与背景',
    '- **原始目标**：完成 session-handoff v2.2 升级，支持默认自动接力、主会话 SQLite 直读、硬锁与模型继承，验收标准为全部测试通过且真实读回生效。',
    '- **当前阶段**：核心代码与单测待验收。',
    '## 2. 已完成成果与关键文件',
    '- 已修改 `/tmp/example/lib/common.mjs`、`/tmp/example/scripts/handoff-stop-hook.mjs` 与 `/tmp/example/server/handoff-mcp.mjs`。',
    '## 3. 真实验证结果',
    '- 所有单元测试与 Mock ConversationService 集成测试均通过；未覆盖真实 Windows 环境。',
    '## 4. 未完成事项与阻塞点',
    '- 待同步到已安装插件目录并在真实窗口验证一次。',
    '## 5. 关键约束与避坑',
    '- 不要把子代理步数和费用计入主会话触发条件。',
    '## 6. 新会话第一步动作',
    '- 核对 `/tmp/example/lib/common.mjs` 与当前工作区状态后继续验收。',
    extra,
  ].join('\n');
}

function startMockLs() {
  const calls = [];
  const convs = new Map();
  let nextId = 1;
  let rejectModel = null;

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      const method = req.url.split('/').pop();
      calls.push({ method, body, csrf: req.headers['x-antigravity-csrf-token'] });

      res.setHeader('Content-Type', 'application/json');
      if (method === 'GetConversation') {
        const conv = convs.get(body.conversationId);
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: 'not found' }));
          return;
        }
        res.end(JSON.stringify(conv));
        return;
      }
      if (method === 'CreateConversation') {
        if (rejectModel && body.model === rejectModel) {
          res.statusCode = 400;
          res.end(JSON.stringify({ message: `Invalid model: ${body.model}` }));
          return;
        }
        if (body.title?.includes('FAIL_CREATE')) {
          res.statusCode = 500;
          res.end(JSON.stringify({ message: 'simulated failure' }));
          return;
        }
        const id = `new-conv-${nextId++}`;
        const conv = {
          id,
          metadata: {
            projectId: body.projectId || 'outside-of-project',
            environmentId: body.environmentId || '',
            tags: body.tags || [],
          },
          annotations: { title: body.title || '' },
          state: { runState: 'RUN_STATE_IDLE' },
        };
        convs.set(id, conv);
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (method === 'UpdateConversation') {
        const conv = convs.get(body.conversationId) || { id: body.conversationId, annotations: {} };
        conv.annotations = { ...(conv.annotations || {}), ...(body.annotations || {}) };
        convs.set(body.conversationId, conv);
        res.end(JSON.stringify(conv));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: `unknown method ${method}` }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        address: `127.0.0.1:${addr.port}`,
        csrfToken: 'test-csrf',
        calls,
        convs,
        setRejectModel: (m) => { rejectModel = m; },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function callMcpBatch(requests, env) {
  const proc = spawn(process.execPath, ['--no-warnings', MCP_SERVER], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

  for (const r of requests) {
    proc.stdin.write(`${JSON.stringify(r)}\n`);
  }
  proc.stdin.end();

  await new Promise((resolve, reject) => {
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`MCP exited ${code}: ${stderr}`));
    });
  });

  assert.equal(stderr.trim(), '', `expected clean stderr, got: ${stderr}`);
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('session-handoff v2 config & locking', () => {
  it('defaults to auto mode, inherit model, stepped critical tiers, and sorts trims by timestamp', () => {
    assert.equal(DEFAULT_CONFIG.handoffMode, 'auto');
    assert.equal(DEFAULT_CONFIG.defaultModel, 'inherit');
    assert.equal(DEFAULT_CONFIG.contextPctThreshold, 45);
    assert.deepEqual([...DEFAULT_CONFIG.criticalContextTiers], [55, 70, 85]);
    assert.equal(DEFAULT_CONFIG.criticalContextPct, 55);
    assert.equal(DEFAULT_CONFIG.costTriggerEnabled, false);
    assert.equal(DEFAULT_CONFIG.minRelayIntervalSteps, 3);
    assert.equal(DEFAULT_CONFIG.autoArchiveSource, true);
    assert.equal(DEFAULT_CONFIG.autoStandbyOnSoftStop, false);

    // Legacy criticalContextPct override keeps higher default tiers
    const legacy = normalizeConfig({ criticalContextPct: 60 });
    assert.equal(legacy.criticalContextPct, 60);
    assert.deepEqual(legacy.criticalContextTiers, [60, 70, 85]);
    const legacyHigh = normalizeConfig({ criticalContextPct: 85 });
    assert.equal(legacyHigh.criticalContextPct, 85);
    assert.deepEqual(legacyHigh.criticalContextTiers, [85]);

    // Timestamp-based trim keeps newest 100 even when inserted first
    const snoozed = {};
    const now = Date.now();
    for (let i = 0; i < 120; i += 1) {
      const id = i === 0 ? 'newest' : `old-${i}`;
      const ts = i === 0 ? now : now - (i + 1) * 60_000;
      snoozed[id] = { muted: true, untilStep: 0, updatedAt: new Date(ts).toISOString() };
    }
    const normalized = normalizeConfig({ snoozed });
    assert.equal(Object.keys(normalized.snoozed).length, 100);
    assert.ok(normalized.snoozed.newest, 'newest entry must survive timestamp-sorted trim');
    assert.ok(!normalized.snoozed['old-119'], 'oldest entry should be trimmed');
  });

  it('reclaims dead-PID handoff lock immediately instead of waiting 180s', () =>
    withTempEnv(({ dataDir, env }) => {
      const lockDir = join(dataDir, 'locks', 'dead-conv.lock');
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(
        join(lockDir, 'owner.json'),
        JSON.stringify({ pid: 999999, at: new Date().toISOString() }),
        'utf8'
      );
      const release = acquireHandoffLock('dead-conv', env);
      assert.ok(existsSync(lockDir));
      release();
      assert.ok(!existsSync(lockDir));
    }));

  it('preserves unrelated keys across saveConfig calls and cleans stale locks in prune', () =>
    withTempEnv(({ dataDir, env }) => {
      saveConfig({ snoozed: { a: { muted: true, untilStep: 0, updatedAt: new Date().toISOString() } } }, env);
      saveConfig({ handedOff: { b: { newConversationId: 'c', at: new Date().toISOString() } } }, env);
      const cfg = loadConfig(env);
      assert.ok(cfg.snoozed.a?.muted);
      assert.equal(cfg.handedOff.b?.newConversationId, 'c');

      const staleLock = join(dataDir, 'locks', 'stale.lock');
      mkdirSync(staleLock, { recursive: true });
      writeFileSync(join(staleLock, 'owner.json'), JSON.stringify({ pid: 999999 }), 'utf8');
      const res = pruneHandoffArchives({ env });
      assert.equal(res.removedLocks.length, 1);
      assert.ok(!existsSync(staleLock));
    }));
});

describe('SQLite ledger reader & subagent isolation', () => {
  it('reads main steps excluding subagents, skips failed attempts, handles compaction & model limits', () =>
    withTempEnv(({ dbPath, snapPath, env }) => {
      const now = Date.now();
      createSampleLedger(
        dbPath,
        [
          {
            id: 'main-1',
            stepCount: 21,
            updatedAtMs: now - 1000,
            meta: {
              rawStepCount: 88,
              lastModifiedMs: now - 1000,
              subagentRefs: [{ cascadeId: 'sub-1' }, { cascadeId: 'sub-2' }],
              _stepFlags: { modelLimits: [['MODEL_HELIUM', 512000, now]] },
              title: 'Main Session',
            },
          },
          {
            id: 'sub-1',
            stepCount: 108,
            updatedAtMs: now,
            meta: { parentConversationId: 'main-1', rootConversationId: 'main-1', rawStepCount: 200 },
          },
        ],
        [
          {
            cascadeId: 'main-1',
            pos: 0,
            acc: [10, now - 2000, 44, 'MODEL_HELIUM', 'gemini-4-helium', 'GOOGLE', 'Gemini Helium (XHigh)', 'usage.model', 1, 10000, 290000, 7200, 2000, 5200],
            det: { reportedContextLimitTokens: 512000 },
          },
          {
            cascadeId: 'main-1',
            pos: 1,
            // Failed attempt flag = 128; must be skipped!
            acc: [11, now - 1000, 128, 'MODEL_BAD', 'bad', 'GOOGLE', 'Bad Model', 'usage.model', 1, 999999, 0, 0, 0, 0],
            det: { reportedContextLimitTokens: 512000 },
          },
        ]
      );
      // Snapshot is polluted by subagent steps (129) & cost ($30), and older than ledger or equal
      writeFileSync(
        snapPath,
        JSON.stringify({
          updatedAtMs: now,
          activeConversation: {
            cascadeId: 'main-1',
            stepCount: 129,
            usedPct: 62.5,
            sessionCostUsd: 30.5,
            latestPromptTokens: 320000,
            latestCacheHitPct: 95,
          },
        })
      );

      return readUsageMonitorLedgerSession('main-1', env).then(async (ledger) => {
        assert.equal(ledger.isSubagent, false);
        assert.equal(ledger.mainStepCount, 21);
        assert.equal(ledger.subagentCount, 2);
        assert.equal(ledger.latestModelDisplayName, 'Gemini Helium (XHigh)');
        // (10000 + 290000 + 7200) / 512000 = 60.0%
        assert.equal(ledger.usedPct, 60);

        const sub = await readUsageMonitorLedgerSession('sub-1', env);
        assert.equal(sub.isSubagent, true);
        assert.equal(sub.parentConversationId, 'main-1');

        const merged = await getConversationMetrics('main-1', env);
        assert.equal(merged.source, 'ledger+snapshot');
        assert.equal(merged.mainStepCount, 21); // SQLite authoritative main-only steps!
        assert.equal(merged.usedPct, 62.5); // fresher snapshot usedPct!
        assert.equal(merged.costIncludesSubagents, true); // flags subagent-polluted cost!
      });
    }));
});

describe('evaluateHandoffDecision state machine', () => {
  it('supports stepped critical tiers, compaction reset, and safeguard limits', () => {
    const cfg = normalizeConfig({
      handoffMode: 'auto',
      contextPctThreshold: 55,
      stepCountThreshold: 120,
      criticalContextTiers: [80, 88, 93],
      maxAutoRelayRounds: 3,
      minRelayIntervalSteps: 10,
      costTriggerEnabled: false,
    });

    // Subagent-polluted cost alone must NOT trigger
    const noSubCost = evaluateHandoffDecision({
      config: cfg,
      metrics: { matched: true, usedPct: 24, mainStepCount: 21, sessionCostUsd: 35, costIncludesSubagents: true, subagentCount: 4 },
      state: {},
      phase: 'stop',
    });
    assert.equal(noSubCost.shouldTrigger, false);

    // PreInvocation quiet on soft threshold (58%)
    const preSoft = evaluateHandoffDecision({
      config: cfg,
      metrics: { matched: true, usedPct: 58, mainStepCount: 40 },
      state: {},
      phase: 'pre',
    });
    assert.equal(preSoft.thresholdReached, true);
    assert.equal(preSoft.shouldTrigger, false);

    // Default autoStandbyOnSoftStop=false skips soft stop at 58% cleanly
    const stopSoftSkipped = evaluateHandoffDecision({
      config: cfg,
      metrics: { matched: true, usedPct: 58, mainStepCount: 40 },
      state: {},
      phase: 'stop',
    });
    assert.equal(stopSoftSkipped.thresholdReached, true);
    assert.equal(stopSoftSkipped.shouldTrigger, false);
    assert.equal(stopSoftSkipped.softStopSkipped, true);

    // Critical stop (81%) still triggers auto_critical even when autoStandbyOnSoftStop=false
    const stopCrit = evaluateHandoffDecision({
      config: cfg,
      metrics: { matched: true, usedPct: 81, mainStepCount: 40 },
      state: {},
      phase: 'stop',
    });
    assert.equal(stopCrit.shouldTrigger, true);
    assert.equal(stopCrit.triggerKind, 'auto_critical');

    // Opt-in autoStandbyOnSoftStop=true triggers auto_soft on 58%
    const cfgAutoSoft = normalizeConfig({ ...cfg, autoStandbyOnSoftStop: true });
    const stopSoft = evaluateHandoffDecision({
      config: cfgAutoSoft,
      metrics: { matched: true, usedPct: 58, mainStepCount: 40 },
      state: {},
      phase: 'stop',
    });
    assert.equal(stopSoft.shouldTrigger, true);
    assert.equal(stopSoft.triggerKind, 'auto_soft');

    // Tier 80 fires once, then 83 does NOT re-fire, then 88 fires again!
    const crit80 = evaluateHandoffDecision({
      config: cfg,
      metrics: { matched: true, usedPct: 81, mainStepCount: 60 },
      state: {},
      phase: 'pre',
    });
    assert.equal(crit80.shouldTrigger, true);
    assert.equal(crit80.crossedCriticalTier, 80);
    assert.deepEqual(crit80.nextCriticalTiersFired, [80]);

    const crit83 = evaluateHandoffDecision({
      config: cfg,
      metrics: { matched: true, usedPct: 83, mainStepCount: 65 },
      state: { criticalTiersFired: [80], lastAlertContextPct: 81, pendingCount: 1 },
      phase: 'pre',
    });
    assert.equal(crit83.shouldTrigger, false);

    const crit88 = evaluateHandoffDecision({
      config: cfg,
      metrics: { matched: true, usedPct: 89, mainStepCount: 70 },
      state: { criticalTiersFired: [80], lastAlertContextPct: 83, pendingCount: 2 },
      phase: 'pre',
    });
    assert.equal(crit88.shouldTrigger, true);
    assert.equal(crit88.crossedCriticalTier, 88);
    assert.deepEqual(crit88.nextCriticalTiersFired, [80, 88]);

    // Compaction resets pendingCount & criticalTiersFired
    const compacted = evaluateHandoffDecision({
      config: cfg,
      metrics: { matched: true, usedPct: 22, mainStepCount: 80 },
      state: { criticalTiersFired: [80, 88], lastAlertContextPct: 89, pendingCount: 4 },
      phase: 'stop',
    });
    assert.equal(compacted.compactionReset, true);
    assert.equal(compacted.shouldTrigger, false);
    assert.deepEqual(compacted.nextCriticalTiersFired, []);

    // Auto-relay round cap falls back to ask mode (when soft stop is enabled)
    const capped = evaluateHandoffDecision({
      config: cfgAutoSoft,
      metrics: { matched: true, usedPct: 60, mainStepCount: 50 },
      currentRelayRound: 3,
      phase: 'stop',
    });
    assert.equal(capped.triggerKind, 'ask');
    assert.match(capped.autoBlockedReason, /max_auto_relay_rounds_reached/);

    // Min relay interval protects fresh relayed conversation on soft threshold
    const tooSoon = evaluateHandoffDecision({
      config: cfgAutoSoft,
      metrics: { matched: true, usedPct: 60, mainStepCount: 3 },
      currentRelayRound: 1,
      phase: 'stop',
    });
    assert.match(tooSoon.autoBlockedReason, /min_relay_interval_not_met/);
    assert.equal(tooSoon.triggerKind, 'ask');

    // Snooze does NOT mix llm untilStep against trajectory steps by 3x
    const noMix = evaluateHandoffDecision({
      config: cfgAutoSoft,
      metrics: { matched: false, available: false },
      snoozeInfo: { muted: false, basis: 'llm', untilLlmStep: 200, untilStep: 200 },
      trajectorySteps: 400, // >= 120 * 3
      phase: 'stop',
    });
    assert.equal(noMix.snoozedSuppressed, false);
    assert.equal(noMix.shouldTrigger, true);
  });

  it('resolves model candidates and durable relay chains after markdown deletion', () =>
    withTempEnv(({ env }) => {
      const cands = resolveModelCandidates({
        requestedModel: 'inherit',
        lastSeenModelName: 'auto',
        metrics: {
          latestModelDisplayName: 'Gemini Helium (XHigh)',
          latestResponseModel: 'gemini-4-helium',
          latestModelKey: 'MODEL_M559',
        },
      });
      assert.deepEqual(cands, ['Gemini Helium (XHigh)', 'gemini-4-helium', 'MODEL_M559', 'pro']);

      assert.equal(stripRelayPrefix('接力#3：修复登录问题'), '修复登录问题');
      assert.equal(formatRelayTitle('接力#2：修复登录问题', 3), '接力#3：修复登录问题');

      recordChainEntry('conv-r2', {
        sourceConversationId: 'conv-r1',
        rootConversationId: 'conv-root',
        relayRound: 2,
        title: '接力#2：主题',
        createdAt: new Date().toISOString(),
      }, env);
      const chains = loadChains(env);
      assert.equal(chains['conv-r2'].rootConversationId, 'conv-root');
      const lineage = resolveRelayLineage('conv-r2', '', {}, env);
      assert.equal(lineage.sourceRelayRound, 2);
      assert.equal(lineage.rootConversationId, 'conv-root');
    }));
});

describe('Hook scripts end-to-end', () => {
  it('PreInvocation captures modelName, stays quiet on soft threshold, fires critical tier once, skips subagent', () =>
    withTempEnv(({ dbPath, env }) => {
      const now = Date.now();
      createSampleLedger(
        dbPath,
        [
          { id: 'c-soft', stepCount: 30, updatedAtMs: now, meta: { rawStepCount: 60 } },
          { id: 'c-crit', stepCount: 40, updatedAtMs: now, meta: { rawStepCount: 90 } },
          { id: 'c-sub', stepCount: 90, updatedAtMs: now, meta: { parentConversationId: 'c-soft', rawStepCount: 180 } },
        ],
        [
          { cascadeId: 'c-soft', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 250000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
          { cascadeId: 'c-crit', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 410000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
          { cascadeId: 'c-sub', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 460000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
        ]
      );

      const softRes = runHook(PRE_HOOK, { conversationId: 'c-soft', invocationNum: 0, modelName: 'Gemini Helium (XHigh)' }, env);
      assert.equal(softRes.injectSteps[0].systemMessage.systemMessage, '');
      assert.match(softRes.injectSteps[0].systemMessage.metadata.user_markdown, /50\.0%/);
      assert.match(softRes.injectSteps[0].systemMessage.metadata.user_markdown, /收口不自动开空窗/);
      assert.deepEqual(runHook(PRE_HOOK, { conversationId: 'c-soft', invocationNum: 0 }, env), {});
      assert.equal(readPendingState('c-soft', env).lastSeenModelName, 'Gemini Helium (XHigh)');

      const critRes1 = runHook(PRE_HOOK, { conversationId: 'c-crit', invocationNum: 0, cwd: '/tmp/repo' }, env);
      assert.match(critRes1.injectSteps[0].systemMessage.systemMessage, /session-handoff-critical/);
      assert.match(critRes1.injectSteps[0].systemMessage.systemMessage, /82\.0%/);

      // Same tier does not re-fire
      const critRes2 = runHook(PRE_HOOK, { conversationId: 'c-crit', invocationNum: 0 }, env);
      assert.deepEqual(critRes2, {});

      // Subagent skipped completely
      const subRes = runHook(PRE_HOOK, { conversationId: 'c-sub', invocationNum: 0 }, env);
      assert.deepEqual(subRes, {});
    }));

  it('Stop hook enforces loop guard, idle guard, auto mode, ask mode, and round cap', () =>
    withTempEnv(({ dbPath, env }) => {
      const now = Date.now();
      createSampleLedger(
        dbPath,
        [
          { id: 's-1', stepCount: 30, updatedAtMs: now, meta: { rawStepCount: 70 } },
          { id: 's-sub', stepCount: 50, updatedAtMs: now, meta: { parentConversationId: 's-1', rawStepCount: 100 } },
        ],
        [
          { cascadeId: 's-1', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 250000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
          { cascadeId: 's-sub', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 450000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
        ]
      );

      // Loop guard
      assert.deepEqual(
        runHook(STOP_HOOK, { conversationId: 's-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: true }, env),
        {}
      );
      // Not idle guard
      assert.deepEqual(
        runHook(STOP_HOOK, { conversationId: 's-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: false }, env),
        {}
      );
      // Non-normal termination guard
      assert.deepEqual(
        runHook(STOP_HOOK, { conversationId: 's-1', terminationReason: 'USER_CANCELED', fullyIdle: true }, env),
        {}
      );
      // Subagent guard
      assert.deepEqual(
        runHook(STOP_HOOK, { conversationId: 's-sub', terminationReason: 'NO_TOOL_CALL', fullyIdle: true }, env),
        {}
      );

      // Default v2.4.1 (autoStandbyOnSoftStop: false) skips soft stop on finished turn without wasting LLM turn
      assert.deepEqual(
        runHook(STOP_HOOK, { conversationId: 's-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, cwd: '/tmp/ws' }, env),
        {}
      );
      assert.equal(readPendingState('s-1', env).lastDeferredReason, 'soft_stop_standby_skipped');

      // Opt-in autoStandbyOnSoftStop=true continues cleanly on soft stop
      saveConfig({ autoStandbyOnSoftStop: true }, env);
      const autoRes = runHook(STOP_HOOK, { conversationId: 's-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, cwd: '/tmp/ws' }, env);
      assert.equal(autoRes.decision, 'continue');
      assert.match(autoRes.reason, /<session-handoff-auto>/);
      assert.match(autoRes.reason, /"standby"/);

      // Ask mode asks via ask_question (works even when autoStandbyOnSoftStop is false)
      saveConfig({ handoffMode: 'ask', autoStandbyOnSoftStop: false }, env);
      writePendingState('s-1', { pendingCount: 0 }, env);
      const askRes = runHook(STOP_HOOK, { conversationId: 's-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true }, env);
      assert.equal(askRes.decision, 'continue');
      assert.match(askRes.reason, /<session-handoff-alert>/);
      assert.match(askRes.reason, /ask_question/);

      // Auto mode round cap with opt-in soft stop: asks ONCE on soft threshold, then suppresses repeat via cooldown
      saveConfig({ handoffMode: 'auto', autoStandbyOnSoftStop: true, maxAutoRelayRounds: 2 }, env);
      recordChainEntry('s-1', {
        sourceConversationId: 's-0',
        rootConversationId: 's-root',
        relayRound: 2,
        consecutiveAutoRounds: 2,
        startMode: 'continue',
        title: '接力#2：Capped',
        createdAt: new Date().toISOString(),
      }, env);
      writePendingState('s-1', { pendingCount: 0, criticalTiersFired: [] }, env);
      const capAsk1 = runHook(STOP_HOOK, { conversationId: 's-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true }, env);
      assert.equal(capAsk1.decision, 'continue');
      assert.match(capAsk1.reason, /<session-handoff-alert>/);
      assert.match(capAsk1.reason, /max_auto_relay_rounds_reached/);
      assert.match(readPendingState('s-1', env).autoBlockedReason || '', /max_auto_relay_rounds_reached/);
      // Second soft stop is cooled down (no repeated modal)
      assert.deepEqual(
        runHook(STOP_HOOK, { conversationId: 's-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true }, env),
        {}
      );
    }));

  it('PreToolUse hard-locks handed-off sessions while allowing read-only & reopen', () =>
    withTempEnv(({ env }) => {
      saveConfig({
        hardLockOnHandoff: true,
        handedOff: {
          'locked-1': {
            newConversationId: 'new-1',
            title: '接力#1：Next',
            at: new Date().toISOString(),
          },
        },
      }, env);

      // Unlocked allowed
      assert.deepEqual(
        runHook(PRETOOL_HOOK, { conversationId: 'free-1', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }, env),
        {}
      );

      // Locked denies mutating & duplicate handoff
      const denyCmd = runHook(PRETOOL_HOOK, { conversationId: 'locked-1', toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf x' } } }, env);
      assert.equal(denyCmd.decision, 'deny');
      const denyDup = runHook(
        PRETOOL_HOOK,
        { conversationId: 'locked-1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'session-handoff_handoff', ToolName: 'create_handoff_conversation', Arguments: {} } } },
        env
      );
      assert.equal(denyDup.decision, 'deny');

      // Locked allows read-only and reopen for THIS conversation
      assert.deepEqual(
        runHook(PRETOOL_HOOK, { conversationId: 'locked-1', toolCall: { name: 'read_file', args: { Path: '/tmp/a' } } }, env),
        {}
      );
      assert.deepEqual(
        runHook(
          PRETOOL_HOOK,
          { conversationId: 'locked-1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'session-handoff_handoff', ToolName: 'handoff_status', Arguments: {} } } },
          env
        ),
        {}
      );
      assert.deepEqual(
        runHook(
          PRETOOL_HOOK,
          { conversationId: 'locked-1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'session-handoff_handoff', ToolName: 'handoff_configure', Arguments: { reopenConversationId: 'locked-1' } } } },
          env
        ),
        {}
      );
      // Cannot reopen a DIFFERENT conversation
      const denyOther = runHook(
        PRETOOL_HOOK,
        { conversationId: 'locked-1', toolCall: { name: 'handoff_configure', args: { reopenConversationId: 'other-1' } } },
        env
      );
      assert.equal(denyOther.decision, 'deny');

      // v2.1 strict allowlist: prune_handoffs denied & mixed reopen+enabled denied
      const denyPrune = runHook(
        PRETOOL_HOOK,
        { conversationId: 'locked-1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'session-handoff_handoff', ToolName: 'prune_handoffs', Arguments: {} } } },
        env
      );
      assert.equal(denyPrune.decision, 'deny');
      const denyMixed = runHook(
        PRETOOL_HOOK,
        { conversationId: 'locked-1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'session-handoff_handoff', ToolName: 'handoff_configure', Arguments: { reopenConversationId: 'locked-1', enabled: false } } } },
        env
      );
      assert.equal(denyMixed.decision, 'deny');

      // Fast shell wrapper: marker exists for locked-1, absent for free-1
      assert.ok(existsSync(resolveLockedMarkerPath('locked-1', env)));
      const runFast = (payload) => {
        const out = execFileSync('sh', [PRETOOL_FAST], {
          input: JSON.stringify(payload),
          env,
          encoding: 'utf8',
          timeout: 3000,
        }).trim();
        return out ? JSON.parse(out) : {};
      };
      assert.deepEqual(runFast({ conversationId: 'free-1', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }), {});
      assert.equal(runFast({ conversationId: 'locked-1', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }).decision, 'deny');
      assert.deepEqual(
        runFast({ conversationId: 'locked-1', toolCall: { name: 'handoff_configure', args: { reopenConversationId: 'locked-1' } } }),
        {}
      );
    }));

  it('PreInvocation emits zero-token user_markdown badges once and Stop defers on pending question transcript', () =>
    withTempEnv(({ dir, dbPath, env }) => {
      const now = Date.now();
      createSampleLedger(
        dbPath,
        [
          { id: 'b-1', stepCount: 20, updatedAtMs: now, meta: { rawStepCount: 40 } },
          { id: 't-1', stepCount: 30, updatedAtMs: now, meta: { rawStepCount: 60 } },
        ],
        [
          // 42% approaching threshold (max(40, 45 - 10) = 40%)
          { cascadeId: 'b-1', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 210000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
          // 50% triggers soft stop unless transcript ends with pending decision
          { cascadeId: 't-1', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 250000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
        ]
      );

      const badge1 = runHook(PRE_HOOK, { conversationId: 'b-1', invocationNum: 0 }, env);
      assert.equal(badge1.injectSteps[0].systemMessage.systemMessage, '');
      assert.match(badge1.injectSteps[0].systemMessage.metadata.user_markdown, /42\.0%/);
      // Deduped on next turn
      assert.deepEqual(runHook(PRE_HOOK, { conversationId: 'b-1', invocationNum: 0 }, env), {});

      saveConfig({ autoStandbyOnSoftStop: true }, env);
      const trPath = join(dir, 'transcript.jsonl');
      writeFileSync(trPath, `${JSON.stringify({ role: 'assistant', content: '已完成方案调研，请问先做哪一个模块？' })}\n`);
      assert.equal(detectPendingUserDecisionFromTranscript(trPath).pending, true);
      assert.deepEqual(
        runHook(STOP_HOOK, { conversationId: 't-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, transcriptPath: trPath }, env),
        {}
      );
      assert.equal(readPendingState('t-1', env).lastDeferredReason, 'pending_user_decision');

      // Code block `?` or URL query `?` must NOT defer
      const trDone = join(dir, 'transcript-done.jsonl');
      writeFileSync(trDone, `${JSON.stringify({ role: 'assistant', content: '已完成修复。\n```js\nconst a = x ? 1 : 2;\n```\n详情见 https://example.com/?a=1' })}\n`);
      assert.equal(detectPendingUserDecisionFromTranscript(trDone).pending, false);
      assert.equal(
        runHook(STOP_HOOK, { conversationId: 't-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, transcriptPath: trDone }, env).decision,
        'continue'
      );
    }));
});

describe('MCP server end-to-end with mock ConversationService', () => {
  it('handles inherit model fallback, standby mode, annotation inheritance, git snapshot, orphan cleanup, chains, and idempotency', async () => {
    const mockLs = await startMockLs();
    try {
      await withTempEnv(async ({ dir, dataDir, dbPath, env }) => {
        const repoDir = join(dir, 'repo');
        const artDir = join(dir, 'artifacts');
        mkdirSync(repoDir, { recursive: true });
        mkdirSync(join(artDir, 'scratch'), { recursive: true });
        writeFileSync(join(artDir, 'audit_report.md'), '# Audit Report\ncontent\n', 'utf8');
        writeFileSync(join(artDir, 'scratch', 'ignore.md'), 'ignore\n', 'utf8');
        assert.equal(collectArtifactFiles(artDir).length, 1);
        assert.equal(collectArtifactFiles(artDir)[0].name, 'audit_report.md');
        execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
        writeFileSync(join(repoDir, 'a.txt'), 'hello\n', 'utf8');
        execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
        writeFileSync(join(repoDir, 'b.txt'), 'dirty\n', 'utf8');

        const now = Date.now();
        createSampleLedger(
          dbPath,
          [{ id: 'src-1', stepCount: 30, updatedAtMs: now, meta: { rawStepCount: 70 } }],
          [{ cascadeId: 'src-1', pos: 0, acc: [1, now, 44, 'MODEL_HELIUM', 'gemini-4-helium', 'GOOGLE', 'Gemini Helium (XHigh)', 'u', 1, 250000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } }]
        );
        mockLs.convs.set('src-1', {
          id: 'src-1',
          metadata: { projectId: 'proj-1', environmentId: 'env-1', tags: ['work-item'] },
          annotations: { title: 'Original Task', conversationGroupId: 'grp-1', pinned: true, starred: true, tags: ['urgent'] },
          state: { runState: 'RUN_STATE_IDLE' },
        });
        mockLs.setRejectModel('Gemini Helium (XHigh)');

        const mcpEnv = {
          ...env,
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.csrfToken,
        };

        const responses = await callMcpBatch(
          [
            { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'handoff_status', arguments: { conversationId: 'src-1' } } },
            // Too short summary rejected
            { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Bad', summaryMarkdown: 'short' } } },
            // Failed CreateConversation cleans up orphan archive
            { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'FAIL_CREATE', summaryMarkdown: makeSummary(), sourceConversationId: 'src-1' } } },
            // Valid standby handoff with model fallback, git snapshot, artifact manifest & pinned constraints
            { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Phase 2', summaryMarkdown: makeSummary(), sourceConversationId: 'src-1', startMode: 'standby', cwd: repoDir, artifactDirectoryPath: artDir, pinnedConstraints: ['Issue #1414 必须补测试'], triggerReason: 'auto_soft' } } },
            // Duplicate call returns idempotent existing conversation
            { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Phase 2 Again', summaryMarkdown: makeSummary(), sourceConversationId: 'src-1' } } },
            // List handoffs includes relayRound, rootConversationId, startMode
            { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_handoffs', arguments: { limit: 5 } } },
            // Round 2 inherits rootGoal, pinnedConstraints, and prevArchivePath automatically (after standby round)
            { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'handoff_configure', arguments: { maxAutoRelayRounds: 5 } } },
            { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Phase 3', summaryMarkdown: makeSummary(), sourceConversationId: 'new-conv-1', startMode: 'continue', triggerReason: 'auto_soft' } } },
            // auto_soft safeguard rejects when consecutive continue rounds reach maxAutoRelayRounds
            { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'handoff_configure', arguments: { maxAutoRelayRounds: 1 } } },
            { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Blocked Auto', summaryMarkdown: makeSummary(), sourceConversationId: 'new-conv-2', triggerReason: 'auto_soft' } } },
            // Group by root returns single 2-round chain
            { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'list_handoffs', arguments: { groupByRoot: true, projectId: 'proj-1' } } },
            // Reopen src-1 restores title prefix, removes handed-off tag, and sets grace snooze
            { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'handoff_configure', arguments: { reopenConversationId: 'src-1' } } },
          ],
          mcpEnv
        );

        assert.equal(responses[0].result.serverInfo.version, '2.4.5');
        const status = JSON.parse(responses[1].result.content[0].text);
        assert.equal(status.thresholdReached, true);
        assert.equal(status.decision.triggerKind, 'auto_soft');
        assert.equal(status.decision.softStopSkipped, true);
        assert.equal(status.metrics.mainStepCount, 30);
        assert.ok(Array.isArray(status.resolvedModelPreview));

        assert.equal(responses[2].result.isError, true);
        assert.equal(responses[3].result.isError, true);

        const created = JSON.parse(responses[4].result.content[0].text);
        assert.equal(created.title, 'Original Task · 接力#1：Phase 2');
        assert.equal(created.anchorTitle, 'Original Task');
        assert.equal(created.relayRound, 1);
        assert.equal(created.rootConversationId, 'src-1');
        assert.equal(created.startMode, 'standby');
        assert.match(created.startModeNote, /待命模式/);
        assert.match(created.startModeNote, /待选选项/);
        assert.equal(created.resolvedModel, 'gemini-4-helium');
        assert.equal(created.modelFallbackUsed, true);
        assert.equal(created.sourceLocked, true);
        assert.equal(created.sourceArchived, false);
        assert.equal(created.sourceArchiveScheduled, true);
        assert.equal(created.sourceTitleMarked, true);
        assert.equal(created.artifacts.length, 1);
        assert.deepEqual(created.annotationsInherited.sort(), ['conversationGroupId', 'pinned', 'starred']);
        assert.equal(created.gitSnapshot.branch, 'main');
        assert.equal(created.gitSnapshot.dirtyCount, 1);
        assert.ok(created.gitSnapshot.changedFiles.some((f) => f.includes('b.txt')));
        assert.ok(created.gitSnapshot.recentCommits.some((c) => c.includes('init')));

        // Verify source conversation was marked [已交接] + handed-off WITHOUT synchronous archived=true
        const markCall = mockLs.calls.find(
          (c) =>
            c.method === 'UpdateConversation' &&
            c.body.conversationId === 'src-1' &&
            c.body.annotations?.title === '[已交接] Original Task' &&
            c.body.annotations?.archived === undefined
        );
        assert.ok(markCall, 'expected synchronous UpdateConversation marking source title WITHOUT archived=true');
        assert.ok(markCall.body.annotations.tags.includes('handed-off'));

        // Verify Phase 2 prompt has slim standby card wording, R1 anchored section, artifact list & no orphan archive files
        const createCall = mockLs.calls.find(
          (c) =>
            c.method === 'CreateConversation' &&
            c.body.title === 'Original Task · 接力#1：Phase 2' &&
            c.body.model === 'gemini-4-helium'
        );
        assert.ok(createCall, 'expected fallback CreateConversation call for Phase 2');
        assert.match(createCall.body.prompt[0].text, /不要调用任何工具/);
        assert.match(createCall.body.prompt[0].text, /极简首屏卡片/);
        assert.match(createCall.body.prompt[0].text, /严禁在回复中复读/);
        assert.match(createCall.body.prompt[0].text, /链级锚定目标/);
        assert.match(createCall.body.prompt[0].text, /audit_report\.md/);
        assert.ok(createCall.body.tags.includes('handoff'));
        assert.ok(createCall.body.tags.includes('work-item'));
        assert.ok(createCall.body.tags.includes('urgent'));

        const mdFiles = readdirSync(join(dataDir, 'handoffs')).filter((f) => f.endsWith('.md'));
        assert.equal(mdFiles.length, 2, 'only Phase 2 & Phase 3 archives should exist (failed create cleaned)');

        // Idempotent second call
        const dup = JSON.parse(responses[5].result.content[0].text);
        assert.equal(dup.alreadyHandedOff, true);
        assert.equal(dup.conversationId, created.conversationId);

        // List handoffs (at request #7 only Phase 2 existed; Phase 3 was created at request #11)
        const listed = JSON.parse(responses[6].result.content[0].text);
        assert.equal(listed.items.length, 1);
        assert.equal(listed.items[0].rootConversationId, 'src-1');

        // Archive content includes git snapshot & resolvedModel
        const mdText = readFileSync(created.archivePath, 'utf8');
        assert.match(mdText, /gemini-4-helium/);
        assert.match(mdText, /环境快照/);

        // Round 2 inherited anchored goal, explicit + auto-extracted pinned constraints, and prevArchivePath
        const r2 = JSON.parse(responses[8].result.content[0].text);
        assert.equal(r2.relayRound, 2);
        assert.equal(r2.consecutiveAutoRounds, 1);
        assert.equal(r2.rootConversationId, 'src-1');
        assert.ok(r2.pinnedConstraints.includes('Issue #1414 必须补测试'));
        assert.ok(r2.pinnedConstraints.some((c) => c.includes('不要把子代理步数')));
        const r2Call = mockLs.calls.find((c) => c.method === 'CreateConversation' && c.body.title === 'Original Task · 接力#2：Phase 3');
        assert.match(r2Call.body.prompt[0].text, /链级锚定目标/);
        assert.match(r2Call.body.prompt[0].text, /Issue #1414 必须补测试/);
        assert.match(r2Call.body.prompt[0].text, /上一轮归档/);

        // auto_soft defense-in-depth safeguard rejected on consecutive continue conv at cap=1
        assert.equal(responses[10].result.isError, true);
        assert.match(responses[10].result.content[0].text, /AUTO_RELAY_LIMIT_REACHED/);

        // Grouped chain view
        const grouped = JSON.parse(responses[11].result.content[0].text);
        assert.equal(grouped.chains.length, 1);
        assert.equal(grouped.chains[0].totalRounds, 2);
        assert.equal(grouped.chains[0].rootConversationId, 'src-1');

        // Reopen restored title/tag/archived, compacted config output, & added grace snooze
        const reopened = JSON.parse(responses[12].result.content[0].text);
        assert.equal(reopened.config.handedOff, undefined, 'handoff_configure must return compacted config');
        assert.equal(reopened.config.snoozed, undefined, 'handoff_configure must return compacted config');
        assert.equal(reopened.config.handedOffCount, 1);
        assert.equal(reopened.reopenedConversationId, 'src-1');
        assert.ok(reopened.snoozedEntry?.untilLlmStep > 30);
        assert.equal(loadConfig(env).handedOff['src-1'], undefined);
        assert.equal(mockLs.convs.get('src-1').annotations.title, 'Original Task');
        assert.equal(Boolean(mockLs.convs.get('src-1').annotations.archived), false);
        assert.ok(!mockLs.convs.get('src-1').annotations.tags.includes('handed-off'));
      });
    } finally {
      await mockLs.close();
    }
  });
});

describe('v2.2 transcript grounding, rootGoal truncation, quality gate, projectOverrides & cloudSync', () => {
  it('parses real Antigravity transcript schema (MODEL/PLANNER_RESPONSE & USER_EXPLICIT/USER_INPUT) with redaction', () =>
    withTempEnv(({ dir }) => {
      const trPath = join(dir, 'real-transcript.jsonl');
      const lines = [
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n# 阶段工作交接上下文\n- 旧交接\n</USER_REQUEST>' }),
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n继续\n</USER_REQUEST>' }),
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n请系统盘点 mir-crystal 遥测 API 缺口，严禁暴露 token=sk-1234567890abcdefghijklmnop\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>' }),
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n只做 Batch 1 客户端部分并合入 dev\n</USER_REQUEST>' }),
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n注意不要触碰 guild-social-p2 worktree\n</USER_REQUEST>' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '方案已整理完成，请问先推进哪一项？' }),
      ];
      writeFileSync(trPath, `${lines.join('\n')}\n`, 'utf8');

      // Real MODEL/PLANNER_RESPONSE pending question MUST be detected
      assert.equal(detectPendingUserDecisionFromTranscript(trPath).pending, true);
      assert.equal(detectPendingUserDecisionFromTranscript(trPath).reason, 'pending_user_decision');

      const goalCtx = extractUserGoalContextFromTranscript(trPath);
      assert.match(goalCtx.originRequest, /mir-crystal 遥测 API 缺口/);
      assert.ok(!goalCtx.originRequest.includes('sk-1234567890'), 'secret must be redacted');
      assert.match(goalCtx.originRequest, /\[REDACTED_API_KEY\]/);
      assert.equal(goalCtx.recentUserDirectives.length, 2);
      assert.match(goalCtx.recentUserDirectives[0], /Batch 1/);
      assert.match(goalCtx.recentUserDirectives[1], /guild-social-p2/);
    }));

  it('extracts clean rootGoal skipping volatile stage lines, repairs markdown, and auto-extracts hard constraints', () => {
    const md = [
      '## 1. 目标与背景',
      '- **原始目标**：完成 `mir-crystal` 遥测 API 审计与分批补齐；严格保证零服务端改动。',
      '- **当前阶段**：Batch 1 已完成等待下一步。',
      '## 5. 关键约束与避坑',
      '- 严禁在公开仓提交私有策略路径 `/Users/alice/field-steward`。',
      '- Issue #1426 未合入 main 前不得关闭。',
      '- 普通背景备注。',
    ].join('\n');
    const goal = extractRootGoalFromSummary(md);
    assert.ok(!goal.includes('当前阶段'), 'volatile stage line must not pollute rootGoal');
    assert.match(goal, /mir-crystal/);

    const truncated = truncateSmartMarkdown('这是一段非常长的目标说明包含 `unclosed_code 和 **加粗未闭合 以及更多后续细节。第二句完整收尾在这里。', 48);
    const ticks = (truncated.match(/`/g) || []).length;
    const bolds = (truncated.match(/\*\*/g) || []).length;
    assert.equal(ticks % 2, 0, 'unpaired backtick must be cleaned');
    assert.equal(bolds % 2, 0, 'unpaired bold markers must be cleaned');

    const constraints = extractPinnedConstraintsFromSummary(md);
    assert.equal(constraints.length, 2);
    assert.ok(constraints.some((c) => c.includes('严禁')));
    assert.ok(constraints.some((c) => c.includes('#1426')));
  });

  it('enforces summary quality gate once on soft/manual while never blocking auto_critical', () => {
    const vague = [
      '## 1. 目标与背景',
      '- 继续优化。',
      '## 2. 已完成成果与关键文件',
      '- 改了相关文件。',
      '## 4. 未完成事项与阻塞点',
      '- 待补充。',
      '## 6. 新会话第一步动作',
      '- 进一步优化。',
    ].join('\n');
    const first = evaluateSummaryQuality(vague, { triggerReason: 'auto_soft', retryCount: 0 });
    assert.equal(first.shouldReject, true);
    assert.ok(first.issues.length >= 2);

    const retry = evaluateSummaryQuality(vague, { triggerReason: 'auto_soft', retryCount: 1 });
    assert.equal(retry.shouldReject, false);

    const crit = evaluateSummaryQuality(vague, { triggerReason: 'auto_critical', retryCount: 0 });
    assert.equal(crit.shouldReject, false);

    const good = evaluateSummaryQuality(makeSummary(), { triggerReason: 'auto_soft', retryCount: 0 });
    assert.equal(good.ok, true);
    assert.equal(good.shouldReject, false);
  });

  it('v2.2.1 prevents mid-word anchor slicing, warns against wrong locked link UUID, and captures active worktree snapshot', () =>
    withTempEnv(({ dir, dbPath, env }) => {
      // 1. Worktree detection ignores "勿动" & non-existent entries, captures active real worktree
      const mainRepo = join(dir, 'repo');
      const activeWt = join(mainRepo, 'worktrees', 'p3');
      const forbiddenWt = join(mainRepo, 'worktrees', 'other');
      mkdirSync(activeWt, { recursive: true });
      mkdirSync(forbiddenWt, { recursive: true });
      writeFileSync(join(activeWt, '.git'), 'gitdir: fake\n', 'utf8');
      writeFileSync(join(forbiddenWt, '.git'), 'gitdir: fake\n', 'utf8');
      const md = [
        `正在开发 ${activeWt}（未提交改动）`,
        `勿动其他会话目录 ${forbiddenWt}`,
        `已删除 ${join(mainRepo, 'worktrees', 'deleted')}`,
      ].join('\n');
      assert.deepEqual(extractActiveWorktreeDirs(md, mainRepo), [activeWt]);

      // 2. Locked PreToolUse deny & PreInvocation message explicitly warn against echoing source ID
      saveConfig({
        hardLockOnHandoff: true,
        handedOff: {
          'src-lock': { newConversationId: 'new-target', title: '接力#1：Next', at: new Date().toISOString() },
        },
      }, env);
      const denyOut = runHook(PRETOOL_HOOK, { conversationId: 'src-lock', toolCall: { name: 'edit_file', args: {} } }, env);
      assert.equal(denyOut.decision, 'deny');
      assert.match(denyOut.reason, /conversation:\/\/new-target/);
      assert.match(denyOut.reason, /严禁输出原会话 ID src-lock/);

      const lockedPre = runHook(PRE_HOOK, { conversationId: 'src-lock', invocationNum: 0 }, env);
      assert.match(lockedPre.injectSteps[0].systemMessage.systemMessage, /严禁写成原会话 ID src-lock/);
      assert.match(lockedPre.injectSteps[0].systemMessage.metadata.user_markdown, /conversation:\/\/new-target/);

      // 3. Critical PreInvocation anchor uses smart truncation (no mid-word English cut like "d" from "debuff")
      const now = Date.now();
      const longGoal = `${'请完整梳理三个职业技能属性状态与联动机制，同时不能只加强玩家完全不管怪物，'.repeat(6)}加上怪物 debuff 生态与驱散反制。`;
      createSampleLedger(
        dbPath,
        [{ id: 'crit-trunc', stepCount: 40, updatedAtMs: now, meta: { rawStepCount: 90 } }],
        [{ cascadeId: 'crit-trunc', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 410000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } }]
      );
      recordChainEntry('crit-trunc', {
        sourceConversationId: 'orig-0',
        rootConversationId: 'orig-0',
        relayRound: 1,
        title: '接力#1：Long',
        rootGoal: longGoal,
        createdAt: new Date().toISOString(),
      }, env);
      const critRes = runHook(PRE_HOOK, { conversationId: 'crit-trunc', invocationNum: 0 }, env);
      const critText = critRes.injectSteps[0].systemMessage.systemMessage;
      assert.ok(!/debuff/.test(critText) || !/ d\n/.test(critText), 'must not slice mid-word to single trailing d');
      assert.match(critText, /锚定原始目标（勿被子任务覆盖）：.*…\n/);
    }));

  it('applies projectOverrides by priority (projectId > cwdPrefix > basename) and reads workspaceUri in Stop hook', () =>
    withTempEnv(({ dbPath, env }) => {
      const cfg = saveConfig({
        contextPctThreshold: 55,
        criticalContextTiers: [80, 88, 93],
        projectOverrides: {
          'proj-explicit': { contextPctThreshold: 70 },
          '/tmp/work/big-repo': { contextPctThreshold: 65, handoffMode: 'ask' },
          'big-repo': { contextPctThreshold: 60 },
        },
      }, env);
      assert.equal(resolveEffectiveConfig(cfg, { projectId: 'proj-explicit', cwd: '/tmp/work/big-repo' }).config.contextPctThreshold, 70);
      assert.equal(resolveEffectiveConfig(cfg, { cwd: '/tmp/work/big-repo/sub' }).matchedBy, 'cwdPrefix');
      assert.equal(resolveEffectiveConfig(cfg, { cwd: '/tmp/work/big-repo/sub' }).config.handoffMode, 'ask');
      assert.equal(resolveEffectiveConfig(cfg, { cwd: '/other/big-repo' }).matchedBy, 'basename');
      assert.equal(resolveEffectiveConfig(cfg, { cwd: '/other/big-repo' }).config.contextPctThreshold, 60);

      // Delete one override key cleanly
      const afterDel = saveConfig({ projectOverrides: { 'proj-explicit': null } }, env);
      assert.equal(afterDel.projectOverrides['proj-explicit'], undefined);
      assert.ok(afterDel.projectOverrides['big-repo']);

      // Stop hook reads workspaceUri from SQLite without needing cwd in input
      const now = Date.now();
      createSampleLedger(
        dbPath,
        [{ id: 'ov-1', stepCount: 20, updatedAtMs: now, meta: { rawStepCount: 40, workspaceUri: 'file:///tmp/work/big-repo' } }],
        [{ cascadeId: 'ov-1', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 300000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } }]
      );
      // 60% < 65% override threshold -> must stay silent!
      const stopSilent = runHook(STOP_HOOK, { conversationId: 'ov-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true }, env);
      assert.deepEqual(stopSilent, {});
    }));

  it('redacts secrets, isolates personal vs work domains, rejects sensitive paths, and syncs via Streamable HTTP MCP', async () => {
    const red = redactSensitiveText('token=sk-1234567890abcdefghijklmnop pwd=mySuperSecret123 path=/Users/alice/repo/a.js', { normalizeHome: true, homeDir: '/Users/alice' });
    assert.ok(!red.includes('sk-1234567890'));
    assert.ok(!red.includes('mySuperSecret123'));
    assert.ok(red.includes('~/repo/a.js'));

    assert.equal(resolveCloudSyncTarget({ cwd: '/Users/alice/.secure/secrets', homeDir: '/Users/alice' }).allowed, false);
    const workTgt = resolveCloudSyncTarget({ cwd: '/Users/alice/Workspace/client-app', homeDir: '/Users/alice' });
    assert.equal(workTgt.allowed, true);
    assert.equal(workTgt.domain, 'work');
    assert.equal(workTgt.projectId, 'work/client-app');
    const persTgt = resolveCloudSyncTarget({ cwd: '/Users/alice/dev-brain', originSlug: 'lvyandev/dev-brain', homeDir: '/Users/alice' });
    assert.equal(persTgt.domain, 'personal');
    assert.equal(persTgt.projectId, 'lvyandev/dev-brain');

    const stored = [];
    const srv = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.equal(req.headers.authorization, 'Bearer test-key-file');
        const toolName = body.params?.name;
        const args = body.params?.arguments || {};
        if (toolName === 'memory_write') {
          const item = { id: 900 + stored.length, ...args, created_at: new Date().toISOString() };
          stored.push(item);
          res.setHeader('Content-Type', 'text/event-stream');
          res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ id: item.id }) }] } })}\n\n`);
          return;
        }
        if (toolName === 'memory_search') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ results: stored.filter((s) => s.domain === args.domain) }) }] } }));
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      await withTempEnv(async ({ dir }) => {
        const keyFile = join(dir, 'gateway-key');
        writeFileSync(keyFile, 'test-key-file\n', 'utf8');
        const cs = {
          enabled: true,
          endpoint: `http://127.0.0.1:${srv.address().port}/mcp/dev-brain`,
          tokenFile: keyFile,
          deviceLabel: 'test-mac',
          defaultDomain: 'personal',
          autoSync: true,
          timeoutMs: 3000,
          projectMap: {},
        };

        const syncRes = await syncHandoffToCloud({
          cloudSync: cs,
          cwd: '/Users/alice/Workspace/corp-app',
          title: '接力#1：Corp Task',
          relayRound: 1,
          rootConversationId: 'r-1',
          newConversationId: 'n-1',
          rootGoal: 'Fix auth with token=sk-9999999999abcdefghijklmnop',
          summaryMarkdown: makeSummary(),
          startMode: 'standby',
          homeDir: '/Users/alice',
        });
        assert.equal(syncRes.synced, true);
        assert.equal(syncRes.domain, 'work');
        assert.equal(syncRes.projectId, 'work/corp-app');
        assert.ok(!stored[0].content.includes('sk-9999999999'));

        const foundWork = await searchCloudHandoffs({ cloudSync: cs, domain: 'work', limit: 5, homeDir: '/Users/alice' });
        assert.equal(foundWork.available, true);
        assert.equal(foundWork.items.length, 1);
        assert.equal(foundWork.items[0].sourceDevice, 'test-mac');

        const foundPersonal = await searchCloudHandoffs({ cloudSync: cs, domain: 'personal', limit: 5, homeDir: '/Users/alice' });
        assert.equal(foundPersonal.items.length, 0, 'personal domain must never see work handoffs');
      });
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it('rejects vague summary once via MCP and passes on retry with qualityWarnings cleared', async () => {
    const mockLs = await startMockLs();
    try {
      await withTempEnv(async ({ env }) => {
        const mcpEnv = {
          ...env,
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.csrfToken,
        };
        const vague = [
          '## 1. 目标与背景',
          '- 继续优化这个项目里的各种模块与功能，让整体体验更加稳定可靠，具体目标待补充。',
          '## 2. 已完成成果与关键文件',
          '- 修改了相关文件并调整了部分逻辑，整理好了主要改动内容等待下一轮继续完善。',
          '## 4. 未完成事项与阻塞点',
          '- 待补充更多细节。',
          '## 6. 新会话第一步动作',
          '- 继续优化并查看相关情况。',
        ].join('\n');

        const responses = await callMcpBatch(
          [
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Vague', summaryMarkdown: vague, sourceConversationId: 'v-1', triggerReason: 'auto_soft' } } },
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Vague Retry', summaryMarkdown: vague, sourceConversationId: 'v-1', triggerReason: 'auto_soft' } } },
          ],
          mcpEnv
        );
        assert.equal(responses[0].result.isError, true);
        assert.match(responses[0].result.content[0].text, /SUMMARY_QUALITY_CHECK_FAILED/);
        assert.equal(responses[1].result.isError, false);
        const created = JSON.parse(responses[1].result.content[0].text);
        assert.ok(created.conversationId);
        assert.equal(readPendingState('v-1', env).summaryRejectCount, 0);
      });
    } finally {
      await mockLs.close();
    }
  });
});

describe('v2.3 fast preinv, anti-false-badge, consecutive rounds, resetChain, quote grounding & parallel effects', () => {
  it('eliminates false min_relay_interval_not_met badges on fresh windows and dedupes capped badge key', () =>
    withTempEnv(({ dbPath, env }) => {
      const now = Date.now();
      createSampleLedger(
        dbPath,
        [
          { id: 'fresh-r1', stepCount: 1, updatedAtMs: now, meta: { rawStepCount: 4 } },
          { id: 'capped-low', stepCount: 1, updatedAtMs: now, meta: { rawStepCount: 4 } },
          { id: 'capped-hi', stepCount: 40, updatedAtMs: now, meta: { rawStepCount: 80 } },
        ],
        [
          { cascadeId: 'fresh-r1', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 50000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
          { cascadeId: 'capped-low', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 50000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
          { cascadeId: 'capped-hi', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 250000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
        ]
      );

      saveConfig({ handoffMode: 'auto', minRelayIntervalSteps: 3, maxAutoRelayRounds: 5 }, env);
      recordChainEntry('fresh-r1', { sourceConversationId: 'src-0', rootConversationId: 'src-0', relayRound: 1, consecutiveAutoRounds: 1, startMode: 'continue', createdAt: new Date().toISOString() }, env);
      recordChainEntry('capped-low', { sourceConversationId: 'src-5', rootConversationId: 'src-0', relayRound: 6, consecutiveAutoRounds: 6, startMode: 'continue', createdAt: new Date().toISOString() }, env);
      recordChainEntry('capped-hi', { sourceConversationId: 'src-5', rootConversationId: 'src-0', relayRound: 6, consecutiveAutoRounds: 6, startMode: 'continue', createdAt: new Date().toISOString() }, env);

      // Fresh relay window at 10% context / 1 step must emit NOTHING (no blocked badge!)
      assert.deepEqual(runHook(PRE_HOOK, { conversationId: 'fresh-r1', invocationNum: 0 }, env), {});
      assert.equal(readPendingState('fresh-r1', env).lastBadgeKey, undefined);

      // Capped window below threshold (10%) must NOT emit blocked badge either
      assert.deepEqual(runHook(PRE_HOOK, { conversationId: 'capped-low', invocationNum: 0 }, env), {});
      assert.equal(readPendingState('capped-low', env).lastBadgeKey, undefined);

      // Capped window AT soft threshold (50%) emits static deduped badge key ONCE
      const b1 = runHook(PRE_HOOK, { conversationId: 'capped-hi', invocationNum: 0 }, env);
      assert.match(b1.injectSteps[0].systemMessage.metadata.user_markdown, /连续自动接力已达上限/);
      assert.equal(readPendingState('capped-hi', env).lastBadgeKey, 'blocked:max_auto_relay_rounds');
      assert.deepEqual(runHook(PRE_HOOK, { conversationId: 'capped-hi', invocationNum: 0 }, env), {});

      // State machine also keeps autoBlockedReason null when thresholdReached is false in pre/stop
      const dPre = evaluateHandoffDecision({
        config: normalizeConfig({ handoffMode: 'auto', minRelayIntervalSteps: 3, maxAutoRelayRounds: 5 }),
        metrics: { matched: true, usedPct: 10, mainStepCount: 1 },
        currentRelayRound: 1,
        consecutiveAutoRounds: 1,
        phase: 'pre',
      });
      assert.equal(dPre.thresholdReached, false);
      assert.equal(dPre.autoBlockedReason, null);
    }));

  it('runs handoff-preinv-fast.sh on inv 0 and multiples of 5 and fires mid-turn critical tier once', () =>
    withTempEnv(({ dbPath, env }) => {
      const now = Date.now();
      createSampleLedger(
        dbPath,
        [
          { id: 'mid-1', stepCount: 40, updatedAtMs: now, meta: { rawStepCount: 90 } },
          { id: 'mid-lock', stepCount: 40, updatedAtMs: now, meta: { rawStepCount: 90 } },
        ],
        [
          { cascadeId: 'mid-1', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 420000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
          { cascadeId: 'mid-lock', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 420000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
        ]
      );
      saveConfig({
        handedOff: {
          'mid-lock': { newConversationId: 'next-lock', title: 'Locked', at: new Date().toISOString() },
        },
      }, env);

      const runFast = (payload) => {
        const out = execFileSync('sh', [PREINV_FAST], {
          input: JSON.stringify(payload),
          env,
          encoding: 'utf8',
          timeout: 3000,
        }).trim();
        return out ? JSON.parse(out) : {};
      };

      // invocationNum 2 skipped without running Node
      assert.deepEqual(runFast({ conversationId: 'mid-1', invocationNum: 2 }), {});
      assert.equal(readPendingState('mid-1', env).midTurnCritCount, undefined);

      // invocationNum 5 catches 84% critical tier and increments midTurnCritCount
      const res5 = runFast({ conversationId: 'mid-1', invocationNum: 5, cwd: '/tmp/ws' });
      const msg5 = res5.injectSteps[0].systemMessage.systemMessage;
      assert.match(msg5, /<session-handoff-critical>/);
      assert.match(msg5, /call_mcp_tool/);
      assert.match(msg5, /无需读取 SKILL\.md/);
      assert.equal(readPendingState('mid-1', env).midTurnCritCount, 1);

      // invocationNum 10 is idempotent (same tier already fired)
      assert.deepEqual(runFast({ conversationId: 'mid-1', invocationNum: 10 }), {});

      // Locked session skips repeat injection on mid-turn check (inv 5)
      assert.deepEqual(runFast({ conversationId: 'mid-lock', invocationNum: 5 }), {});
    }));

  it('resets consecutiveAutoRounds on standby, supports resetChain, and prioritizes newest constraints up to 16', async () => {
    const mockLs = await startMockLs();
    try {
      await withTempEnv(async ({ env }) => {
        const mcpEnv = {
          ...env,
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.csrfToken,
        };
        saveConfig({ maxAutoRelayRounds: 2 }, env);
        // Seed chain with 16 old constraints + relayRound 5 + standby startMode (consecutiveAutoRounds = 0)
        const oldConstraints = Array.from({ length: 16 }, (_, i) => `严禁修改旧模块-${i + 1}`);
        recordChainEntry('stby-1', {
          sourceConversationId: 'root-old',
          rootConversationId: 'root-old',
          relayRound: 5,
          consecutiveAutoRounds: 0,
          startMode: 'standby',
          rootGoal: '旧阶段目标内容',
          pinnedConstraints: oldConstraints,
          title: '接力#5：Old Standby',
          createdAt: new Date().toISOString(),
        }, env);

        const lineage = resolveRelayLineage('stby-1', '', {}, env);
        assert.equal(lineage.sourceRelayRound, 5);
        assert.equal(lineage.consecutiveAutoRounds, 0);

        const newSummary = makeSummary('\n- 严禁触碰最新模块-NEW\n').replace(
          '- 不要把子代理步数和费用计入主会话触发条件。',
          '- 不要把子代理步数和费用计入主会话触发条件。\n- 必须保留新约束-FRESH-1\n- 禁止忽略新红线-FRESH-2'
        );

        const responses = await callMcpBatch(
          [
            // auto_soft succeeds despite relayRound=5 because standby reset consecutiveAutoRounds to 0!
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'After Standby', summaryMarkdown: newSummary, sourceConversationId: 'stby-1', triggerReason: 'auto_soft', startMode: 'continue', pinnedConstraints: ['显式最高优约束 #9999'] } } },
            // resetChain starts fresh round #1 with clean goal and constraints
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Brand New Task', summaryMarkdown: makeSummary(), sourceConversationId: 'new-conv-1', triggerReason: 'auto_soft', startMode: 'continue', resetChain: true } } },
            // status reports new observability fields
            { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'handoff_status', arguments: { conversationId: 'new-conv-2' } } },
          ],
          mcpEnv
        );

        assert.equal(responses[0].result.isError, false);
        const r1 = JSON.parse(responses[0].result.content[0].text);
        assert.equal(r1.relayRound, 6);
        assert.equal(r1.consecutiveAutoRounds, 1);
        assert.equal(r1.pinnedConstraints.length, 16);
        assert.equal(r1.pinnedConstraints[0], '显式最高优约束 #9999');
        assert.ok(r1.pinnedConstraints.includes('必须保留新约束-FRESH-1'));
        assert.ok(r1.pinnedConstraints.includes('禁止忽略新红线-FRESH-2'));

        assert.equal(responses[1].result.isError, false);
        const rReset = JSON.parse(responses[1].result.content[0].text);
        assert.equal(rReset.relayRound, 1);
        assert.equal(rReset.consecutiveAutoRounds, 1);
        assert.equal(rReset.rootConversationId, 'new-conv-1');
        assert.ok(!rReset.rootGoal.includes('旧阶段目标内容'));

        const st = JSON.parse(responses[2].result.content[0].text);
        assert.equal(st.consecutiveAutoRounds, 1);
        assert.equal(st.deferredCount, 0);
        assert.equal(st.midTurnCritCount, 0);
      });
    } finally {
      await mockLs.close();
    }
  });

  it('extracts directives beyond 64KB tail and handles @[Quote] cleanly', () =>
    withTempEnv(({ dir }) => {
      const trPath = join(dir, 'big-transcript.jsonl');
      const lines = [
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n重构网关分流与缓存策略\n</USER_REQUEST>' }),
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n@[Quote]\n</USER_REQUEST>' }),
        JSON.stringify({
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n@[Quote]\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\n保留国内直连白名单不要动\n</ADDITIONAL_METADATA>',
        }),
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n额外补充：不要改动生产 DNS 配置\n</USER_REQUEST>' }),
      ];
      // Push > 100KB of tool output AFTER the last user directive
      for (let i = 0; i < 40; i += 1) {
        lines.push(JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: `tool output chunk ${i}: ${'x'.repeat(3000)}` }));
      }
      writeFileSync(trPath, `${lines.join('\n')}\n`, 'utf8');

      const ctx = extractUserGoalContextFromTranscript(trPath);
      assert.match(ctx.originRequest, /重构网关分流/);
      assert.equal(ctx.recentUserDirectives.length, 2);
      assert.ok(ctx.recentUserDirectives[0].includes('保留国内直连白名单不要动'));
      assert.ok(ctx.recentUserDirectives[1].includes('不要改动生产 DNS 配置'));
      assert.ok(!ctx.recentUserDirectives.some((d) => d === '@[Quote]'));
    }));

  it('detects multi-line Chinese pending decisions, ignores heading/code/URL ?, and increments deferredCount', () =>
    withTempEnv(({ dir, dbPath, env }) => {
      const cases = [
        ['告诉我我就继续微调或准备合入 main 的清单。', true],
        ['另外刚才会话长度触发了自动接力提示，等你选完这两项我再继续。', true],
        ['确认方向或提出微调意见后，我将拆解对应 Issue 并制定实施计划。', true],
        ['后台核查已完成。\n待你确认是否执行上述两项调整。', true],
        ['## 是否需要调整？\n全部测试已通过并推送完成。', false],
        [`已完成修复。\n${'详情段落 '.repeat(4000)}\n你觉得这个方案怎么样？`, true],
      ];
      cases.forEach(([msg, expected], idx) => {
        const fp = join(dir, `dec-${idx}.jsonl`);
        writeFileSync(fp, `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: msg })}\n`, 'utf8');
        assert.equal(detectPendingUserDecisionFromTranscript(fp).pending, expected, `case #${idx}: ${msg.slice(0, 40)}`);
      });

      const now = Date.now();
      createSampleLedger(
        dbPath,
        [{ id: 'def-1', stepCount: 30, updatedAtMs: now, meta: { rawStepCount: 60 } }],
        [{ cascadeId: 'def-1', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 250000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } }]
      );
      saveConfig({ autoStandbyOnSoftStop: true }, env);
      const decFile = join(dir, 'dec-0.jsonl');
      assert.deepEqual(runHook(STOP_HOOK, { conversationId: 'def-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, transcriptPath: decFile }, env), {});
      assert.equal(readPendingState('def-1', env).deferredCount, 1);

      // Self-contained Stop hook prompt omits "按 session-handoff Skill" and inlines call_mcp_tool
      const doneFile = join(dir, 'done-0.jsonl');
      writeFileSync(doneFile, `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '全部任务已完成并推送。' })}\n`, 'utf8');
      const stopRes = runHook(STOP_HOOK, { conversationId: 'def-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, transcriptPath: doneFile }, env);
      assert.equal(stopRes.decision, 'continue');
      assert.match(stopRes.reason, /ServerName="session-handoff_handoff"/);
      assert.match(stopRes.reason, /无需读取 SKILL\.md/);
      assert.ok(!stopRes.reason.includes('按 session-handoff Skill'));
    }));

  it('excludes internal Antigravity scratch directory from cloudSync projectId and git snapshot', () => {
    const scratchPath = '/Users/alice/.gemini/antigravity/brain/5bf0963b-b96b-4034-b0d4-3266898c464b/scratch';
    const tgt = resolveCloudSyncTarget({ cwd: scratchPath, homeDir: '/Users/alice' });
    assert.equal(tgt.allowed, true);
    assert.equal(tgt.projectId, 'global');
    assert.equal(tgt.matchedBy, 'default');
    assert.equal(collectGitSnapshot(scratchPath), null);

    const workTgt = resolveCloudSyncTarget({
      cwd: scratchPath,
      cloudSync: { defaultDomain: 'work' },
      homeDir: '/Users/alice',
    });
    assert.equal(workTgt.projectId, 'work/shared');
  });

  it('prefers parent-pid daemon endpoint and falls back on stale env / 401 with redacted errors', async () => {
    await withTempEnv(async ({ dir, geminiDir, env }) => {
      const daemonDir = join(geminiDir, 'antigravity', 'daemon');
      mkdirSync(daemonDir, { recursive: true });
      const goodToken = 'tok-good-secret-123456';
      const staleToken = 'tok-stale-secret-999999';

      const goodSrv = await new Promise((resolve) => {
        const s = createServer((req, res) => {
          const got = req.headers['x-antigravity-csrf-token'];
          if (got !== goodToken) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'invalid csrf token' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'conv-ok', state: { runState: 'RUN_STATE_IDLE' } }));
        });
        s.listen(0, '127.0.0.1', () => resolve({ server: s, port: s.address().port }));
      });
      const badAuthSrv = await new Promise((resolve) => {
        const s = createServer((_req, res) => {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'stale csrf' }));
        });
        s.listen(0, '127.0.0.1', () => resolve({ server: s, port: s.address().port }));
      });
      // Grab an unused closed port
      const deadPort = await new Promise((resolve) => {
        const s = createServer();
        s.listen(0, '127.0.0.1', () => {
          const port = s.address().port;
          s.close(() => resolve(port));
        });
      });

      try {
        writeFileSync(
          join(daemonDir, `hub_${goodSrv.port}.json`),
          JSON.stringify({ pid: process.pid, httpPort: goodSrv.port, csrfToken: goodToken }),
          'utf8'
        );

        // 1. Parent-pid match beats stale env directly
        const staleEnv = {
          ...env,
          HOME: dir,
          ANTIGRAVITY_LS_ADDRESS: `localhost:${deadPort}`,
          ANTIGRAVITY_CSRF_TOKEN: staleToken,
        };
        const eps = discoverLsEndpoints(staleEnv, dir, { ppid: process.pid });
        assert.equal(eps[0].address, `127.0.0.1:${goodSrv.port}`);
        assert.equal(eps[0].matchedParentPid, true);
        const directRes = await callConversationService(
          'GetConversation',
          { conversationId: 'conv-ok' },
          { env: staleEnv, homeDir: dir, ppid: process.pid }
        );
        assert.equal(directRes.id, 'conv-ok');

        // 2. Dead env port falls back to daemon even when ppid doesn't match
        const fbDead = await callConversationService(
          'GetConversation',
          { conversationId: 'conv-ok' },
          { env: staleEnv, homeDir: dir, ppid: 999999 }
        );
        assert.equal(fbDead.id, 'conv-ok');

        // 3. Stale 401 env endpoint falls back to daemon
        const badAuthEnv = {
          ...env,
          HOME: dir,
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${badAuthSrv.port}`,
          ANTIGRAVITY_CSRF_TOKEN: staleToken,
        };
        const fbAuth = await callConversationService(
          'GetConversation',
          { conversationId: 'conv-ok' },
          { env: badAuthEnv, homeDir: dir, ppid: 999999 }
        );
        assert.equal(fbAuth.id, 'conv-ok');

        // 4. All endpoints dead => rich redacted error with address, source & cause (no token)
        const emptyHome = join(dir, 'empty-home');
        mkdirSync(emptyHome, { recursive: true });
        await assert.rejects(
          () =>
            callConversationService(
              'GetConversation',
              { conversationId: 'conv-ok' },
              {
                env: {
                  ...env,
                  HOME: emptyHome,
                  ANTIGRAVITY_GEMINI_DIR: join(emptyHome, '.gemini'),
                  ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${deadPort}`,
                  ANTIGRAVITY_CSRF_TOKEN: staleToken,
                },
                homeDir: emptyHome,
                ppid: 999999,
              }
            ),
          (err) => {
            assert.match(err.message, /GetConversation/);
            assert.match(err.message, new RegExp(`127\\.0\\.0\\.1:${deadPort}`));
            assert.match(err.message, /\[env\]/);
            assert.match(err.message, /ECONNREFUSED/);
            assert.ok(!err.message.includes(staleToken));
            return true;
          }
        );

        // 5. handoff_status compacts handedOff/snoozed into counts and surfaces envStale without leaking env conversationId
        const manyHandedOff = {};
        for (let i = 0; i < 5; i += 1) {
          manyHandedOff[`old-${i}`] = { newConversationId: `new-${i}`, at: new Date().toISOString() };
        }
        saveConfig({ handedOff: manyHandedOff, snoozed: { s1: { muted: true, untilStep: 0 } } }, env);
        const mcpEnv = {
          ...env,
          HOME: dir,
          ANTIGRAVITY_LS_ADDRESS: `localhost:${deadPort}`,
          ANTIGRAVITY_CSRF_TOKEN: staleToken,
          ANTIGRAVITY_CONVERSATION_ID: 'polluted-old-conv',
        };
        // Write daemon file pointing to goodSrv with pid = current process so fallback works cleanly in child MCP process
        writeFileSync(
          join(daemonDir, `hub_${goodSrv.port}.json`),
          JSON.stringify({ pid: process.pid, httpPort: goodSrv.port, csrfToken: goodToken }),
          'utf8'
        );
        const responses = await callMcpBatch(
          [
            { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'handoff_status', arguments: {} } },
          ],
          mcpEnv
        );
        const st = JSON.parse(responses[1].result.content[0].text);
        assert.equal(st.config.handedOff, undefined);
        assert.equal(st.effectiveConfig.handedOff, undefined);
        assert.equal(st.config.snoozed, undefined);
        assert.equal(st.config.handedOffCount, 5);
        assert.equal(st.config.snoozedCount, 1);
        assert.equal(st.lsEndpoint.address, `127.0.0.1:${goodSrv.port}`);
        assert.equal(st.lsEndpoint.envStale, true);
        assert.equal(st.lsEndpoint.matchedParentPid, true);
        assert.notEqual(st.conversationId, 'polluted-old-conv');
      } finally {
        await new Promise((resolve) => goodSrv.server.close(resolve));
        await new Promise((resolve) => badAuthSrv.server.close(resolve));
      }
    });
  });

  it('v2.4 defaults maxAutoRelayRounds to 12 and resets consecutiveAutoRounds on ask/manual intervention', async () => {
    assert.equal(DEFAULT_CONFIG.maxAutoRelayRounds, 12);
    const mockLs = await startMockLs();
    try {
      await withTempEnv(async ({ env }) => {
        saveConfig({ maxAutoRelayRounds: 2 }, env);
        // Seed conversation already at 2/2 consecutive auto rounds
        recordChainEntry(
          'capped-src',
          {
            sourceConversationId: 'root-x',
            rootConversationId: 'root-x',
            relayRound: 5,
            consecutiveAutoRounds: 2,
            startMode: 'continue',
            createdAt: new Date().toISOString(),
          },
          env
        );
        const mcpEnv = {
          ...env,
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.csrfToken,
        };
        const responses = await callMcpBatch(
          [
            // 1. auto_soft blocked at 2/2
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Blocked Auto', summaryMarkdown: makeSummary(), sourceConversationId: 'capped-src', startMode: 'continue', triggerReason: 'auto_soft' } } },
            // 2. ask (user confirmed) succeeds and resets consecutiveAutoRounds to 0 (no 3/2!)
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'User Confirmed', summaryMarkdown: makeSummary(), sourceConversationId: 'capped-src', startMode: 'continue', triggerReason: 'ask' } } },
            // 3. Subsequent auto_soft succeeds with consecutiveAutoRounds = 1
            { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Auto After Ask', summaryMarkdown: makeSummary(), sourceConversationId: 'new-conv-1', startMode: 'continue', triggerReason: 'auto_soft' } } },
            // 4. manual handoff also resets consecutiveAutoRounds to 0
            { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Manual Reset', summaryMarkdown: makeSummary(), sourceConversationId: 'new-conv-2', startMode: 'continue', triggerReason: 'manual' } } },
          ],
          mcpEnv
        );

        assert.equal(responses[0].result.isError, true);
        assert.match(responses[0].result.content[0].text, /AUTO_RELAY_LIMIT_REACHED/);

        assert.equal(responses[1].result.isError, false);
        const rAsk = JSON.parse(responses[1].result.content[0].text);
        assert.equal(rAsk.relayRound, 6);
        assert.equal(rAsk.consecutiveAutoRounds, 0);

        assert.equal(responses[2].result.isError, false);
        const rAuto = JSON.parse(responses[2].result.content[0].text);
        assert.equal(rAuto.relayRound, 7);
        assert.equal(rAuto.consecutiveAutoRounds, 1);

        assert.equal(responses[3].result.isError, false);
        const rManual = JSON.parse(responses[3].result.content[0].text);
        assert.equal(rManual.relayRound, 8);
        assert.equal(rManual.consecutiveAutoRounds, 0);
      });
    } finally {
      await mockLs.close();
    }
  });

  it('v2.4 preserves standby tail options verbatim (redacted, tail-biased), skips continue noise, and keeps 4x260 directives', async () => {
    const mockLs = await startMockLs();
    try {
      await withTempEnv(async ({ dir, geminiDir, env }) => {
        const srcStandbyId = 'src-standby-opts';
        const srcContinueId = 'src-continue-noise';

        // Prepare source transcript for standby with long intro + 4 tail options + secret + trailing receipt
        const standbyLogDir = join(geminiDir, 'antigravity', 'brain', srcStandbyId, '.system_generated', 'logs');
        mkdirSync(standbyLogDir, { recursive: true });
        const longIntro = '已完成大量文件修改：' + '修改细节说明。'.repeat(180);
        const optionsBlock = [
          '### 建议你按以下选项拍板：',
          '1. **方案 A（推荐）**：直接发版 `v1.8.1`，保留 `GM_INTERNAL_SECRET` 强校验（token=sk-9999999999abcdefghijkl）。',
          '2. **方案 B**：仅更新测试服并观察 24 小时。',
          '3. **方案 C**：先回滚 `#1481` 迁移项再单独验收 `#1482`。',
          '4. **方案 D**：暂停发版，先排查 `#1473` 坐骑标签。',
        ].join('\n');
        const standbyLines = [
          JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n原始主任务：完成全部行会重构与发版核查\n</USER_REQUEST>' }),
          JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n修正指令一：' + '必须保留原有权限校验逻辑'.repeat(16) + '\n</USER_REQUEST>' }),
          JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n修正指令二：不要改动 main 分支\n</USER_REQUEST>' }),
          JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n修正指令三：所有遥测端点保持只读\n</USER_REQUEST>' }),
          JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n修正指令四：记得补齐单测与真机读回\n</USER_REQUEST>' }),
          JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: `${longIntro}\n\n${optionsBlock}` }),
          JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '本会话已锁定并完成交接，请前往新对话继续。' }),
        ];
        const standbyTr = join(standbyLogDir, 'transcript.jsonl');
        writeFileSync(standbyTr, `${standbyLines.join('\n')}\n`, 'utf8');

        // Direct unit assertions on extractLastAssistantOptionsTailFromTranscript & 4x260 recentUserDirectives
        const tailOpts = extractLastAssistantOptionsTailFromTranscript(standbyTr);
        assert.match(tailOpts, /方案 A（推荐）/);
        assert.match(tailOpts, /方案 D/);
        assert.ok(!tailOpts.includes('sk-9999999999'), 'secret in options tail must be redacted');
        assert.match(tailOpts, /\[REDACTED_API_KEY\]/);
        assert.ok(!tailOpts.includes('已完成大量文件修改'), 'redundant long intro must not be dragged in');

        // Tail-biased truncation when options section itself exceeds maxChars keeps the final option
        const tightTail = extractLastAssistantOptionsTailFromTranscript(standbyTr, '', env, dir, { maxChars: 110 });
        assert.ok(tightTail.startsWith('…\n'));
        assert.match(tightTail, /方案 D/);

        // Plain reply without any options/prompt signals returns empty string
        const plainTr = join(dir, 'plain.jsonl');
        writeFileSync(
          plainTr,
          `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '已完成全部文件修改并推送到 dev 分支，单测全部通过，无遗留项。' })}\n`,
          'utf8'
        );
        assert.equal(extractLastAssistantOptionsTailFromTranscript(plainTr), '');

        const goalCtx = extractUserGoalContextFromTranscript(standbyTr);
        assert.equal(goalCtx.recentUserDirectives.length, 4);
        assert.ok(goalCtx.recentUserDirectives[0].length > 180 && goalCtx.recentUserDirectives[0].length <= 260);

        // Prepare source transcript for continue mode (should NOT attach options fallback)
        const continueLogDir = join(geminiDir, 'antigravity', 'brain', srcContinueId, '.system_generated', 'logs');
        mkdirSync(continueLogDir, { recursive: true });
        writeFileSync(
          join(continueLogDir, 'transcript.jsonl'),
          `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: optionsBlock })}\n`,
          'utf8'
        );

        const mcpEnv = {
          ...env,
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.csrfToken,
        };
        const responses = await callMcpBatch(
          [
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Standby Full Options', summaryMarkdown: makeSummary(), sourceConversationId: srcStandbyId, startMode: 'standby', triggerReason: 'auto_soft' } } },
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Continue No Old Reply', summaryMarkdown: makeSummary(), sourceConversationId: srcContinueId, startMode: 'continue', triggerReason: 'auto_critical' } } },
          ],
          mcpEnv
        );

        assert.equal(responses[0].result.isError, false);
        assert.equal(responses[1].result.isError, false);

        const standbyCall = mockLs.calls.find((c) => c.method === 'CreateConversation' && c.body.title === '接力#1：Standby Full Options');
        const continueCall = mockLs.calls.find((c) => c.method === 'CreateConversation' && c.body.title === '接力#1：Continue No Old Reply');

        assert.match(standbyCall.body.prompt[0].text, /上轮收尾待选选项与提示原文兜底/);
        assert.match(standbyCall.body.prompt[0].text, /方案 D/);
        assert.match(standbyCall.body.prompt[0].text, /严禁删减或合并选项/);
        assert.match(standbyCall.body.prompt[0].text, /严禁在回复中复读/);
        assert.ok(!standbyCall.body.prompt[0].text.includes('2–4 条短项'));
        assert.ok(!standbyCall.body.prompt[0].text.includes('sk-9999999999'));

        assert.ok(!continueCall.body.prompt[0].text.includes('上轮收尾待选选项与提示原文兜底'));
      });
    } finally {
      await mockLs.close();
    }
  });

  it('v2.4.1 fixes constraint markdown/version corruption & semantic dedup, prevents status-bullet false positives, and inlines ask-critical tool contract + bg guard', () =>
    withTempEnv(({ dir, dbPath, env }) => {
      // 1. cleanConstraintText preserves **bold**, version 1.76, repairs legacy broken bold, and avoids mid-token slicing
      assert.equal(
        cleanConstraintText('- **共享根保护**：严禁修改 `/Users/alice/repo` 的 `main` 分支。'),
        '**共享根保护**：严禁修改 `/Users/alice/repo` 的 `main` 分支。'
      );
      assert.equal(
        cleanConstraintText('- 1.76 规范：NPC 零洋名；双倍经验丹用帧 `5406`。'),
        '1.76 规范：NPC 零洋名；双倍经验丹用帧 `5406`。'
      );
      assert.equal(
        cleanConstraintText('*共享根保护**：严禁修改主仓 `main`。'),
        '**共享根保护**：严禁修改主仓 `main`。'
      );
      const longCmd = cleanConstraintText(
        '- **macOS 编译提示**：`export DOTNET_ROOT="$HOME/.dotnet"`；`Client.csproj` 传 `-p:EnableWindowsTargeting=true`；' +
          '额外非常长的构建参数说明 '.repeat(20) +
          '结尾标记。'
      );
      assert.equal((longCmd.match(/`/g) || []).length % 2, 0, 'cleanConstraintText must balance backticks');
      assert.equal((longCmd.match(/\*\*/g) || []).length % 2, 0, 'cleanConstraintText must balance bold');

      // 2. mergePinnedConstraints deduplicates topic-equivalent & legacy-mangled entries (newest wins!)
      const merged = mergePinnedConstraints(
        [
          '- **共享根保护**：严禁修改 `/Users/alice/repo` 的 `main`，只用最新 `mir-crystal-test`。',
          '- **1.76 规范红线**：NPC 零洋名；双倍经验丹用帧 `5406`（严禁 `3734`）。',
        ],
        [
          '*共享根保护**：严禁修改 `/Users/alice/repo` 的 `main`，一切在旧 worktree `guild-stronghold-p4-3` 完成。',
          '共享根保护: 严禁修改 /Users/alice/repo 的 main，一切在旧 worktree guild-stronghold-p4-4 完成。',
          '76 规范：NPC 零洋名；双倍经验丹用帧 `5406`。',
          '**双倍经验丹口径（锁定）**：可交易、不挂 `ExpireInfo`。',
          '双倍经验丹口径（P4-4 锁定）**: 可交易、不挂 `ExpireInfo`。',
        ]
      );
      assert.equal(merged.length, 3, `expected 3 deduplicated constraints, got: ${JSON.stringify(merged)}`);
      assert.match(merged[0], /mir-crystal-test/);
      assert.ok(!merged.some((c) => c.includes('guild-stronghold-p4-3')));
      assert.ok(!merged.some((c) => c.startsWith('76 规范')));
      assert.equal(merged.filter((c) => c.includes('双倍经验丹口径')).length, 1);

      // 3. extractLastAssistantOptionsTailFromTranscript ignores plain bold-bullet status reports, keeps real bold options
      const statusTr = join(dir, 'status-bullets.jsonl');
      writeFileSync(
        statusTr,
        `${JSON.stringify({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: [
            '已完成 v2.4.0 发布与读回验证：',
            '- **真实 transcript 干跑读回**：42cea143 切出 201 字。',
            '- **Mac 工作站运行态**：handoff-mcp.mjs PID 972，lsError: null。',
            '- **MacBook M1 运行态**：handoff-mcp.mjs PID 34605，已保留自定义配置。',
            '- **云端记忆**：id=8680 已更新至 v2.4.0。',
            '（注：双端已实时热生效，无需重启客户端。）',
          ].join('\n'),
        })}\n`,
        'utf8'
      );
      assert.equal(extractLastAssistantOptionsTailFromTranscript(statusTr), '');

      const boldOptTr = join(dir, 'bold-options.jsonl');
      writeFileSync(
        boldOptTr,
        `${JSON.stringify({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: [
            '排查已完成，以下两种路径均可落地：',
            '- **方案 A（推荐）**：直接合并至 dev 并触发测试服部署。',
            '- **方案 B**：仅保留本地分支等待下次发布窗口。',
          ].join('\n'),
        })}\n`,
        'utf8'
      );
      const boldOpts = extractLastAssistantOptionsTailFromTranscript(boldOptTr);
      assert.match(boldOpts, /方案 A（推荐）/);
      assert.match(boldOpts, /方案 B/);

      // 4. PreInvocation critical (both auto_critical & ask) includes bg task guard and self-contained call_mcp_tool
      const now = Date.now();
      createSampleLedger(
        dbPath,
        [
          { id: 'crit-auto', stepCount: 40, updatedAtMs: now, meta: { rawStepCount: 90 } },
          { id: 'crit-ask', stepCount: 40, updatedAtMs: now, meta: { rawStepCount: 90 } },
        ],
        [
          { cascadeId: 'crit-auto', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 415000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
          { cascadeId: 'crit-ask', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 415000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } },
        ]
      );
      const autoCrit = runHook(PRE_HOOK, { conversationId: 'crit-auto', invocationNum: 0, cwd: '/tmp/ws' }, env);
      const autoMsg = autoCrit.injectSteps[0].systemMessage.systemMessage;
      assert.match(autoMsg, /后台任务护栏/);
      assert.match(autoMsg, /manage_task\(kill\)/);
      assert.match(autoMsg, /ServerName="session-handoff_handoff"/);

      saveConfig({ handoffMode: 'ask' }, env);
      const askCrit = runHook(PRE_HOOK, { conversationId: 'crit-ask', invocationNum: 0, cwd: '/tmp/ws' }, env);
      const askMsg = askCrit.injectSteps[0].systemMessage.systemMessage;
      assert.match(askMsg, /后台任务护栏/);
      assert.match(askMsg, /无需读取 SKILL\.md/);
      assert.match(askMsg, /ToolName="create_handoff_conversation"/);
      assert.match(askMsg, /ToolName="handoff_configure"/);

      // 5. Critical Stop (83%) still auto-triggers even with default autoStandbyOnSoftStop=false
      saveConfig({ handoffMode: 'auto', autoStandbyOnSoftStop: false }, env);
      writePendingState('crit-auto', { pendingCount: 0, criticalTiersFired: [] }, env);
      const stopCritRes = runHook(
        STOP_HOOK,
        { conversationId: 'crit-auto', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, cwd: '/tmp/ws' },
        env
      );
      assert.equal(stopCritRes.decision, 'continue');
      assert.match(stopCritRes.reason, /<session-handoff-auto>/);
      assert.match(stopCritRes.reason, /"triggerReason":"auto_critical"/);
    }));

  it('v2.4.2 detects Orchestrator from native conversation .db, preserves it on inherit handoff, respects static switch-back, and rejects missing sourceConversationId', async () => {
    const encodeVarint = (n) => {
      let v = BigInt(n);
      const bytes = [];
      do {
        let b = Number(v & 0x7fn);
        v >>= 7n;
        if (v > 0n) b |= 0x80;
        bytes.push(b);
      } while (v > 0n);
      return Buffer.from(bytes);
    };
    const pbVarint = (fn, n) => Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(n)]);
    const pbBytes = (fn, payload) => {
      const b = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
      return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(b.length), b]);
    };
    const encodePlannerConfig = ({ planModelInt = 0, execModelInt = 0, modelName = '' }) =>
      Buffer.concat([
        planModelInt ? pbVarint(1, planModelInt) : Buffer.alloc(0),
        modelName ? pbBytes(28, modelName) : Buffer.alloc(0),
        execModelInt ? pbBytes(60, pbVarint(1, execModelInt)) : Buffer.alloc(0),
      ]);
    const encodeUserInputStep = (pcBuf) => pbBytes(19, pbBytes(12, pbBytes(1, pcBuf)));
    const encodeGenMeta = (pcBuf) => pbBytes(3, pcBuf);

    const createConvDb = (dbPath, userInputs = [], genMetas = []) => {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(`
          CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB);
          CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        `);
        const insStep = db.prepare('INSERT INTO steps VALUES (?, 14, ?)');
        for (const u of userInputs) insStep.run(u.idx, u.blob);
        const insGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
        for (const g of genMetas) insGen.run(g.idx, g.blob);
      } finally {
        db.close();
      }
    };

    const mockLs = await startMockLs();
    try {
      await withTempEnv(async ({ dir, env }) => {
        const convDir = join(dir, 'conversations');
        mkdirSync(convDir, { recursive: true });
        const testEnv = {
          ...env,
          ANTIGRAVITY_CONVERSATION_ID: '',
          SESSION_HANDOFF_CONVERSATIONS_DIR: convDir,
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.csrfToken,
        };

        // 1. Custom Orchestrator Neon (UI: Neon XHigh M535 planner + Helium XHigh M559 executor)
        createConvDb(
          join(convDir, 'orch-neon-1.db'),
          [{ idx: 0, blob: encodeUserInputStep(encodePlannerConfig({ planModelInt: 1535, execModelInt: 1559 })) }],
          [{ idx: 5, blob: encodeGenMeta(encodePlannerConfig({ planModelInt: 1559, execModelInt: 1559, modelName: 'gemini-helium-xhigh' })) }]
        );
        const cfgOrch = await readConversationConfiguredModel('orch-neon-1', testEnv);
        assert.equal(cfgOrch.source, 'user_input');
        assert.equal(cfgOrch.isOrchestrator, true);
        assert.equal(cfgOrch.orchestratorVariant, 'neon');
        assert.equal(cfgOrch.orchestratorModelId, 'gemini-pro-orchestrator-neon');

        // 2. User later switched back from Orchestrator to static Neon XHigh (no executionModel on newest USER_INPUT)
        createConvDb(
          join(convDir, 'switch-static.db'),
          [
            { idx: 0, blob: encodeUserInputStep(encodePlannerConfig({ planModelInt: 1535, execModelInt: 1559 })) },
            { idx: 10, blob: encodeUserInputStep(encodePlannerConfig({ planModelInt: 1535, modelName: 'gemini-4-neon-xhigh' })) },
          ],
          []
        );
        const cfgStatic = await readConversationConfiguredModel('switch-static', testEnv);
        assert.equal(cfgStatic.source, 'user_input');
        assert.equal(cfgStatic.isOrchestrator, false);
        assert.equal(cfgStatic.planModel, 'MODEL_PLACEHOLDER_M535');

        // 3. Unattended handoff round (empty USER_INPUT, gen_metadata has Carbon Orchestrator M667)
        createConvDb(
          join(convDir, 'orch-carbon-r2.db'),
          [{ idx: 0, blob: Buffer.from([8, 14]) }],
          [{ idx: 0, blob: encodeGenMeta(encodePlannerConfig({ planModelInt: 1667, execModelInt: 1669, modelName: 'gemini-pro-orchestrator' })) }]
        );
        const cfgCarbon = await readConversationConfiguredModel('orch-carbon-r2', testEnv);
        assert.equal(cfgCarbon.source, 'gen_metadata');
        assert.equal(cfgCarbon.isOrchestrator, true);
        assert.equal(cfgCarbon.orchestratorModelId, 'gemini-pro-orchestrator');

        // 4. End-to-end MCP: inherit picks gemini-pro-orchestrator-neon even when lastSeenModelName was helium!
        mockLs.convs.set('orch-neon-1', {
          id: 'orch-neon-1',
          metadata: { projectId: 'proj-mir', environmentId: 'env-mir', tags: [] },
          annotations: { title: 'Orch Task' },
          state: { runState: 'RUN_STATE_RUNNING' },
        });
        writePendingState('orch-neon-1', { lastSeenModelName: 'gemini-helium-xhigh' }, testEnv);

        const responses = await callMcpBatch(
          [
            // Missing sourceConversationId & missing projectId MUST fail-closed (never drop to outside-of-project!)
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'No Source', summaryMarkdown: makeSummary(), cwd: '/tmp/mir' } } },
            // With sourceConversationId: inherits Orchestrator Neon + proj-mir
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_handoff_conversation', arguments: { title: 'Keep Orch', summaryMarkdown: makeSummary(), sourceConversationId: 'orch-neon-1', triggerReason: 'auto_critical' } } },
            // handoff_status surfaces configuredModel and resolvedModelPreview with Orchestrator first
            { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'handoff_status', arguments: { conversationId: 'orch-neon-1' } } },
          ],
          testEnv
        );

        assert.equal(responses[0].result.isError, true);
        assert.match(responses[0].result.content[0].text, /MISSING_SOURCE_CONVERSATION_ID/);
        assert.equal(mockLs.calls.filter((c) => c.method === 'CreateConversation').length, 1);

        assert.equal(responses[1].result.isError, false);
        const created = JSON.parse(responses[1].result.content[0].text);
        assert.equal(created.resolvedModel, 'gemini-pro-orchestrator-neon');
        assert.equal(created.projectId, 'proj-mir');

        const st = JSON.parse(responses[2].result.content[0].text);
        assert.equal(st.configuredModel.isOrchestrator, true);
        assert.equal(st.resolvedModelPreview[0], 'gemini-pro-orchestrator-neon');
        assert.equal(st.resolvedModelPreview[1], 'MODEL_PLACEHOLDER_M537');
      });
    } finally {
      await mockLs.close();
    }
  });

  it('v2.4.3 defers archive until stable idle, cancels on reopen, resolves chain target, and allows locked send_message forwarding', async () => {
    const startLiveMcp = (mcpEnv) => {
      const child = spawn(process.execPath, ['--no-warnings', MCP_SERVER], {
        env: { ...process.env, ...mcpEnv },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let buf = '';
      const pending = new Map();
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const resolver = pending.get(msg.id);
          if (resolver) {
            pending.delete(msg.id);
            resolver(msg);
          }
        }
      });
      let seq = 1;
      return {
        call: (method, params) =>
          new Promise((resolve, reject) => {
            const id = seq++;
            pending.set(id, resolve);
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (err) => {
              if (err) {
                pending.delete(id);
                reject(err);
              }
            });
          }),
        close: () =>
          new Promise((resolve) => {
            child.once('exit', resolve);
            child.stdin.end();
          }),
      };
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const mockLs = await startMockLs();
    try {
      await withTempEnv(async ({ env }) => {
        const mcpEnv = {
          ...env,
          ANTIGRAVITY_CONVERSATION_ID: '',
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.csrfToken,
          SESSION_HANDOFF_ARCHIVE_POLL_MS: '20',
          SESSION_HANDOFF_ARCHIVE_IDLE_CONSECUTIVE: '2',
          SESSION_HANDOFF_ARCHIVE_MAX_ATTEMPTS: '40',
        };
        mockLs.convs.set('src-run', {
          id: 'src-run',
          metadata: { projectId: 'proj-q', environmentId: '', tags: [] },
          annotations: { title: 'Running Task' },
          state: { runState: 'RUN_STATE_RUNNING' },
        });
        mockLs.convs.set('src-reopen', {
          id: 'src-reopen',
          metadata: { projectId: 'proj-q', environmentId: '', tags: [] },
          annotations: { title: 'Reopen Task' },
          state: { runState: 'RUN_STATE_IDLE' },
        });

        const mcp = startLiveMcp(mcpEnv);
        try {
          await mcp.call('initialize', { protocolVersion: '2025-03-26' });

          // 1. Hand off running session -> never archives synchronously, stays unarchived while RUNNING
          const r1 = await mcp.call('tools/call', {
            name: 'create_handoff_conversation',
            arguments: {
              title: 'Deferred Archive Test',
              sourceConversationId: 'src-run',
              startMode: 'continue',
              summaryMarkdown: makeSummary(),
            },
          });
          assert.equal(r1.result.isError, false);
          const created1 = JSON.parse(r1.result.content[0].text);
          assert.equal(created1.sourceArchived, false);
          assert.equal(created1.sourceArchiveScheduled, true);
          await sleep(100);
          assert.equal(Boolean(mockLs.convs.get('src-run').annotations.archived), false);

          // Flip to IDLE -> deferred archiver archives after 2 consecutive idle polls
          mockLs.convs.get('src-run').state.runState = 'RUN_STATE_IDLE';
          for (let i = 0; i < 15 && mockLs.convs.get('src-run').annotations.archived !== true; i++) {
            await sleep(25);
          }
          assert.equal(mockLs.convs.get('src-run').annotations.archived, true);

          // 2. Reopen cancels pending deferred archive timer
          const r2 = await mcp.call('tools/call', {
            name: 'create_handoff_conversation',
            arguments: {
              title: 'Cancel Archive Test',
              sourceConversationId: 'src-reopen',
              startMode: 'continue',
              summaryMarkdown: makeSummary(),
            },
          });
          assert.equal(r2.result.isError, false);
          await mcp.call('tools/call', {
            name: 'handoff_configure',
            arguments: { reopenConversationId: 'src-reopen' },
          });
          await sleep(120);
          assert.equal(Boolean(mockLs.convs.get('src-reopen').annotations.archived), false);
        } finally {
          await mcp.close();
        }

        // 3. resolveLatestHandoffTarget follows A -> B -> C and guards cycles
        const chainCfg = {
          handedOff: {
            A: { newConversationId: 'B', title: 'Round 1' },
            B: { newConversationId: 'C', title: 'Round 2' },
            X: { newConversationId: 'Y', title: 'Cycle 1' },
            Y: { newConversationId: 'X', title: 'Cycle 2' },
          },
        };
        const resolved = resolveLatestHandoffTarget(chainCfg, 'A');
        assert.equal(resolved.directConversationId, 'B');
        assert.equal(resolved.targetConversationId, 'C');
        assert.equal(resolved.title, 'Round 2');
        assert.equal(resolved.hops, 2);
        const cyclic = resolveLatestHandoffTarget(chainCfg, 'X');
        assert.equal(cyclic.targetConversationId, 'Y');

        // 4. PreToolUse allowlist on locked A: send_message to C/B & enter_plan_mode allowed; others denied
        saveConfig({ handedOff: chainCfg.handedOff, hardLockOnHandoff: true }, env);
        assert.deepEqual(
          runHook(PRETOOL_HOOK, { conversationId: 'A', toolCall: { name: 'send_message', args: { Recipient: 'C', Message: 'queued' } } }, env),
          {}
        );
        assert.deepEqual(
          runHook(PRETOOL_HOOK, { conversationId: 'A', toolCall: { name: 'send_message', args: { Recipient: 'B', Message: 'direct' } } }, env),
          {}
        );
        assert.deepEqual(
          runHook(PRETOOL_HOOK, { conversationId: 'A', toolCall: { name: 'enter_plan_mode', args: { reason: 'review' } } }, env),
          {}
        );
        assert.equal(
          runHook(PRETOOL_HOOK, { conversationId: 'A', toolCall: { name: 'send_message', args: { Recipient: 'unrelated-id', Message: 'no' } } }, env).decision,
          'deny'
        );
        assert.equal(
          runHook(PRETOOL_HOOK, { conversationId: 'A', toolCall: { name: 'exit_plan_mode', args: { plan: 'no' } } }, env).decision,
          'deny'
        );
        assert.equal(
          runHook(PRETOOL_HOOK, { conversationId: 'A', toolCall: { name: 'edit_file', args: { Path: '/tmp/a' } } }, env).decision,
          'deny'
        );
        assert.equal(
          runHook(PRETOOL_HOOK, { conversationId: 'A', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }, env).decision,
          'deny'
        );

        // 5. PreInvocation locked message points to terminal C and instructs verbatim send_message forwarding
        const preLocked = runHook(PRE_HOOK, { conversationId: 'A', invocationNum: 0 }, env);
        const sysMsg = preLocked.injectSteps[0].systemMessage.systemMessage;
        const badge = preLocked.injectSteps[0].systemMessage.metadata.user_markdown;
        assert.match(sysMsg, /conversation:\/\/C/);
        assert.match(sysMsg, /Recipient: "C"/);
        assert.match(sysMsg, /send_message/);
        assert.match(sysMsg, /enter_plan_mode/);
        assert.match(sysMsg, /@\[Quote\]/);
        assert.match(badge, /conversation:\/\/C/);
      });
    } finally {
      await mockLs.close();
    }
  });

  it('v2.4.4 preserves pinned anchorTitle & lossless multiline roleCharter across multi-round relays, survives resetChain, and unpins on deferred archive', async () => {
    const startLiveMcp = (mcpEnv) => {
      const child = spawn(process.execPath, ['--no-warnings', MCP_SERVER], {
        env: { ...process.env, ...mcpEnv },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let buf = '';
      const pending = new Map();
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const resolver = pending.get(msg.id);
          if (resolver) {
            pending.delete(msg.id);
            resolver(msg);
          }
        }
      });
      let seq = 1;
      return {
        call: (method, params) =>
          new Promise((resolve, reject) => {
            const id = seq++;
            pending.set(id, resolve);
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (err) => {
              if (err) {
                pending.delete(id);
                reject(err);
              }
            });
          }),
        close: () =>
          new Promise((resolve) => {
            child.once('exit', resolve);
            child.stdin.end();
          }),
      };
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const mockLs = await startMockLs();
    try {
      await withTempEnv(async ({ dir, env }) => {
        const charter = [
          '你是三账号测试联队的专属单通道对话，严格锁定角色：Alpha（主控队长，负责带队抗怪、Boss 攻坚与组队邀请，协同环境 A 的全部自动化流程）。',
          '硬约束：',
          '1. 本对话所有写操作（submit_plan / pause_takeover / resume_takeover / force_return_town 等）只能传 `channel="alpha"`，严禁跨通道修改其他两个账号。',
          '2. 查看队友状态只能用只读 `squad_status()`；除非用户在联队总控台切换阶段，禁止私自调用 `squad_command` 改动全局阶段或越权修改配置。',
          '3. 联队进入 `party_carry` / `squad_farming` 后，后台调度器会自动组队并切入原生 `PartyFollow(focus_leader)` 合作打宝，切勿强开单人模式导致脱队乱跑。',
          '4. 请只用一行中文回复确认已绑定通道 `alpha` 待命，不要调用任何工具。',
        ].join('\n');
        assert.ok(charter.length > 380, 'charter fixture must exceed old 360-char cap');
        assert.equal(looksLikeRoleCharter(charter), true);
        assert.equal(extractAnchorTitleFromTitle('⚔️ Alpha 队长 (alpha) · 接力#2：阶段任务'), '⚔️ Alpha 队长 (alpha)');
        assert.equal(extractAnchorTitleFromTitle('[已交接] ⚔️ Alpha 队长 (alpha) · 接力#3：复测'), '⚔️ Alpha 队长 (alpha)');

        // Write root transcript for pinned pin-001 and unpinned role-002
        const writeRootTranscript = (convId, text) => {
          const logDir = join(dir, 'gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
          mkdirSync(logDir, { recursive: true });
          const fp = join(logDir, 'transcript.jsonl');
          writeFileSync(
            fp,
            `${JSON.stringify({
              source: 'USER_EXPLICIT',
              type: 'USER_INPUT',
              content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
            })}\n`,
            'utf8'
          );
          return fp;
        };
        const trPin = writeRootTranscript('pin-001', charter);
        writeRootTranscript('role-002', charter);

        // Ensure first user msg is NOT duplicated into recentUserDirectives
        const gCtx = extractUserGoalContextFromTranscript(trPin, 'pin-001', env);
        assert.equal(gCtx.originRequestFull.includes('PartyFollow(focus_leader)'), true);
        assert.equal(gCtx.recentUserDirectives.length, 0);

        mockLs.convs.set('pin-001', {
          id: 'pin-001',
          metadata: { projectId: 'proj-squad', environmentId: '', tags: ['squad-agent', 'alpha'] },
          annotations: { title: '⚔️ Alpha 队长 (alpha)', pinned: true },
          state: { runState: 'RUN_STATE_IDLE' },
        });
        mockLs.convs.set('role-002', {
          id: 'role-002',
          metadata: { projectId: 'proj-squad', environmentId: '', tags: [] },
          annotations: { title: '普通标题但含宪章', pinned: false },
          state: { runState: 'RUN_STATE_IDLE' },
        });
        mockLs.convs.set('normal-003', {
          id: 'normal-003',
          metadata: { projectId: 'proj-squad', environmentId: '', tags: [] },
          annotations: { title: 'Regular Task', pinned: false },
          state: { runState: 'RUN_STATE_IDLE' },
        });

        const mcpEnv = {
          ...env,
          ANTIGRAVITY_CONVERSATION_ID: '',
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.csrfToken,
          SESSION_HANDOFF_ARCHIVE_POLL_MS: '20',
          SESSION_HANDOFF_ARCHIVE_IDLE_CONSECUTIVE: '2',
          SESSION_HANDOFF_ARCHIVE_MAX_ATTEMPTS: '40',
        };
        const mcp = startLiveMcp(mcpEnv);
        try {
          await mcp.call('initialize', { protocolVersion: '2025-03-26' });

          // 0. Round #0 handoff_status exposes anchorTitle & full roleCharterPreview
          const st0 = JSON.parse((await mcp.call('tools/call', {
            name: 'handoff_status',
            arguments: { conversationId: 'pin-001' },
          })).result.content[0].text);
          assert.equal(st0.anchorTitle, '⚔️ Alpha 队长 (alpha)');
          assert.equal(st0.hasRoleCharter, true);
          assert.match(st0.roleCharterPreview, /PartyFollow\(focus_leader\)/);

          // 1. Round #1 from pinned pin-001
          const r1 = JSON.parse((await mcp.call('tools/call', {
            name: 'create_handoff_conversation',
            arguments: {
              title: '邮寄核验与驯骏',
              sourceConversationId: 'pin-001',
              startMode: 'continue',
              summaryMarkdown: makeSummary(),
            },
          })).result.content[0].text);
          assert.equal(r1.title, '⚔️ Alpha 队长 (alpha) · 接力#1：邮寄核验与驯骏');
          assert.equal(r1.anchorTitle, '⚔️ Alpha 队长 (alpha)');
          assert.equal(r1.hasRoleCharter, true);
          const create1 = mockLs.calls.find((c) => c.method === 'CreateConversation' && c.body.title === r1.title);
          assert.match(create1.body.prompt[0].text, /## 固定身份与代理宪章/);
          assert.match(create1.body.prompt[0].text, /PartyFollow\(focus_leader\)/);
          const chains1 = loadChains(env);
          assert.equal(chains1[r1.conversationId].anchorTitle, '⚔️ Alpha 队长 (alpha)');
          assert.equal(chains1[r1.conversationId].pinned, true);
          assert.match(chains1[r1.conversationId].roleCharter, /PartyFollow\(focus_leader\)/);

          // Wait for deferred idle archive -> must set archived: true AND pinned: false on pin-001
          for (let i = 0; i < 15 && mockLs.convs.get('pin-001').annotations.archived !== true; i++) {
            await sleep(25);
          }
          assert.equal(mockLs.convs.get('pin-001').annotations.archived, true);
          assert.equal(mockLs.convs.get('pin-001').annotations.pinned, false);

          // 2. Round #2 passing redundant anchor + old relay prefix -> cleanly normalized with no nesting
          const r2 = JSON.parse((await mcp.call('tools/call', {
            name: 'create_handoff_conversation',
            arguments: {
              title: '⚔️ Alpha 队长 (alpha) · 接力#1：阶段二推进',
              sourceConversationId: r1.conversationId,
              startMode: 'continue',
              summaryMarkdown: makeSummary(),
            },
          })).result.content[0].text);
          assert.equal(r2.title, '⚔️ Alpha 队长 (alpha) · 接力#2：阶段二推进');
          const create2 = mockLs.calls.find((c) => c.method === 'CreateConversation' && c.body.title === r2.title);
          assert.match(create2.body.prompt[0].text, /PartyFollow\(focus_leader\)/);

          // 3. Round #3 with resetChain: true -> anchorTitle & full roleCharter SURVIVE
          const r3 = JSON.parse((await mcp.call('tools/call', {
            name: 'create_handoff_conversation',
            arguments: {
              title: '新阶段打宝',
              sourceConversationId: r2.conversationId,
              resetChain: true,
              startMode: 'continue',
              summaryMarkdown: makeSummary(),
            },
          })).result.content[0].text);
          assert.equal(r3.relayRound, 1);
          assert.equal(r3.title, '⚔️ Alpha 队长 (alpha) · 接力#1：新阶段打宝');
          assert.equal(r3.anchorTitle, '⚔️ Alpha 队长 (alpha)');
          assert.equal(r3.hasRoleCharter, true);
          const create3 = mockLs.calls.find((c) => c.method === 'CreateConversation' && c.body.title === r3.title);
          assert.match(create3.body.prompt[0].text, /PartyFollow\(focus_leader\)/);

          // 4. Reopen pin-001 restores pinned: true & archived: false
          await mcp.call('tools/call', {
            name: 'handoff_configure',
            arguments: { reopenConversationId: 'pin-001' },
          });
          assert.equal(mockLs.convs.get('pin-001').annotations.archived, false);
          assert.equal(mockLs.convs.get('pin-001').annotations.pinned, true);

          // 5. Unpinned role-bound conversation still captures lossless roleCharter
          const rRole = JSON.parse((await mcp.call('tools/call', {
            name: 'create_handoff_conversation',
            arguments: {
              title: 'Role Task',
              sourceConversationId: 'role-002',
              startMode: 'continue',
              summaryMarkdown: makeSummary(),
            },
          })).result.content[0].text);
          assert.equal(rRole.title, '接力#1：Role Task');
          assert.equal(rRole.hasRoleCharter, true);

          // 6. Unpinned normal conversation keeps default title and hasRoleCharter: false
          const rNorm = JSON.parse((await mcp.call('tools/call', {
            name: 'create_handoff_conversation',
            arguments: {
              title: 'Normal Followup',
              sourceConversationId: 'normal-003',
              startMode: 'continue',
              summaryMarkdown: makeSummary(),
            },
          })).result.content[0].text);
          assert.equal(rNorm.title, '接力#1：Normal Followup');
          assert.equal(rNorm.hasRoleCharter, false);
        } finally {
          await mcp.close();
        }
      });
    } finally {
      await mockLs.close();
    }
  });

  it('v2.4.5 lowers critical tier floor to 35, defaults to [55, 70, 85] & 45% soft, supports 45% projectOverride, and warns against archive re-read', async () => {
    assert.equal(DEFAULT_CONFIG.contextPctThreshold, 45);
    assert.equal(DEFAULT_CONFIG.criticalContextPct, 55);
    assert.deepEqual([...DEFAULT_CONFIG.criticalContextTiers], [55, 70, 85]);

    const overrideTiers = normalizeConfig({ criticalContextTiers: [45, 60, 75] });
    assert.equal(overrideTiers.criticalContextPct, 45);
    assert.deepEqual(overrideTiers.criticalContextTiers, [45, 60, 75]);

    const clampedLow = normalizeConfig({ criticalContextTiers: [20, 50] });
    assert.equal(clampedLow.criticalContextPct, 35);
    assert.deepEqual(clampedLow.criticalContextTiers, [35, 50]);

    const baseCfg = normalizeConfig({
      handoffMode: 'auto',
      projectOverrides: {
        'field-steward': {
          contextPctThreshold: 20,
          stepCountThreshold: 50,
          criticalContextTiers: [45, 60, 75],
        },
      },
    });
    const eff = resolveEffectiveConfig(baseCfg, { cwd: '/Users/lvyan/field-steward' });
    assert.deepEqual(eff.config.criticalContextTiers, [45, 60, 75]);
    assert.equal(eff.config.criticalContextPct, 45);
    const dec = evaluateHandoffDecision({
      config: eff.config,
      metrics: { matched: true, usedPct: 46, mainStepCount: 30 },
      state: {},
      phase: 'pre',
    });
    assert.equal(dec.shouldTrigger, true);
    assert.equal(dec.triggerKind, 'auto_critical');
    assert.equal(dec.crossedCriticalTier, 45);

    const mockLs = await startMockLs();
    try {
      await withTempEnv(async ({ dbPath, env }) => {
        const now = Date.now();
        createSampleLedger(
          dbPath,
          [{ id: 'anti-reread', stepCount: 20, updatedAtMs: now, meta: { rawStepCount: 40 } }],
          [{ cascadeId: 'anti-reread', pos: 0, acc: [1, now, 44, 'M1', 'm1', 'G', 'Model 1', 'u', 1, 280000, 0, 0, 0, 0], det: { reportedContextLimitTokens: 500000 } }]
        );
        mockLs.convs.set('anti-reread', {
          id: 'anti-reread',
          metadata: { projectId: 'proj-reread', tags: [] },
          annotations: { title: 'Anti Reread' },
          state: { runState: 'RUN_STATE_IDLE' },
        });
        const mcpEnv = {
          ...env,
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.csrfToken,
        };
        const res = await callMcpBatch(
          [
            {
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: {
                name: 'create_handoff_conversation',
                arguments: {
                  title: 'No Reread Test',
                  sourceConversationId: 'anti-reread',
                  startMode: 'continue',
                  summaryMarkdown: makeSummary(),
                },
              },
            },
          ],
          mcpEnv
        );
        const created = JSON.parse(res[0].result.content[0].text);
        const createCall = mockLs.calls.find((c) => c.method === 'CreateConversation' && c.body.title === created.title);
        assert.ok(createCall, 'CreateConversation should be called');
        const promptText = createCall.body.prompt[0].text;
        assert.match(promptText, /勿重复 read_file/);
      });
    } finally {
      await mockLs.close();
    }
  });
});
