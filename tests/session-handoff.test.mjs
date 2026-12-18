// session-handoff 端到端测试：单独提问、未作答重提、交接锁、幂等、并发互斥、接力轮数与未安装 usage-monitor 兜底
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.argv[2] || dirname(dirname(fileURLToPath(import.meta.url)));
const hookPath = join(ROOT, 'scripts/handoff-hook.mjs');
const mcpPath = join(ROOT, 'server/handoff-mcp.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'handoff-test-'));
const snapFile = join(tmp, 'snap.json');
let createCount = 0;
let seq = 0;

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url.endsWith('/CreateConversation')) {
      createCount += 1;
      seq += 1;
      const id = `new-conv-${seq}`;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: { id } }));
      }, 600);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const env = {
  ...process.env,
  SESSION_HANDOFF_DATA_DIR: join(tmp, 'data'),
  SESSION_HANDOFF_SNAPSHOT_FILE: snapFile,
  ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
  ANTIGRAVITY_CSRF_TOKEN: 'test-token',
};
delete env.ANTIGRAVITY_CONVERSATION_ID;

function run(file, input) {
  return new Promise((resolve, reject) => {
    const cp = spawn(process.execPath, [file], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    cp.stdout.on('data', (d) => (out += d));
    cp.on('error', reject);
    cp.on('close', () => resolve(out));
    cp.stdin.end(input);
  });
}

const setSnap = (cascadeId, usedPct, stepCount, cost = 2) =>
  writeFileSync(
    snapFile,
    JSON.stringify({
      updatedAtMs: Date.now(),
      activeConversation: { cascadeId, usedPct, stepCount, sessionCostUsd: cost, latestCacheHitPct: 95 },
    })
  );

const hook = async (conv, traj = 100) => {
  const out = await run(hookPath, JSON.stringify({ invocationNum: 0, conversationId: conv, initialNumSteps: traj }));
  const parsed = JSON.parse(out);
  return parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
};

async function mcp(name, args) {
  const reqs = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
  ].join('\n') + '\n';
  const out = await run(mcpPath, reqs);
  const msg = out
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .find((m) => m.id === 2);
  return { isError: msg.result.isError, data: JSON.parse(msg.result.content[0].text) };
}

const assert = (cond, label) => {
  if (!cond) throw new Error('FAILED: ' + label);
  console.log('  ✓', label);
};

try {
  const A = 'conv-A';
  setSnap(A, 50, 20);

  // 1. 提醒内容：单独提问、严禁合并、任务未完延后
  const m1 = await hook(A);
  assert(
    m1.includes('只包含这一个问题') && m1.includes('严禁与任何业务问题合并'),
    'alert 要求单独 ask_question 且禁止合并业务问题'
  );
  assert(m1.includes('本轮完全不要询问、也不要提及交接'), 'alert 要求业务问题/任务未完时本轮不提交接');
  assert(m1.includes('不得恢复或追加任何原任务步骤'), 'alert 要求作答后只执行对应动作并结束本轮');

  // 2. 未作答重提：第 2、3 次继续提醒，第 4 次进入冷却，步数推进后再次提醒
  setSnap(A, 51, 25);
  const m2 = await hook(A);
  assert(m2.includes('第 2 次'), '未作答时下一轮自动重提（第 2 次）');
  setSnap(A, 52, 30);
  assert((await hook(A)).includes('第 3 次'), '未作答第 3 次继续重提');
  setSnap(A, 53, 35);
  assert((await hook(A)) === '', '连续 3 次未作答后进入步数冷却');
  setSnap(A, 54, 95);
  const m5 = await hook(A);
  assert(m5 !== '' && !m5.includes('第 2 次'), '冷却 60 步后重新提醒并重置计数');

  // 3. 选择「忽略本次」：清零待决状态，暂缓期内静默
  const snooze = await mcp('handoff_configure', { snoozeConversationId: A, snoozeSteps: 60 });
  assert(!snooze.isError, 'snooze 成功');
  const st = await mcp('handoff_status', { conversationId: A });
  assert(st.data.pendingReminderCount === 0, '作答后待决计数清零');
  setSnap(A, 55, 100);
  assert((await hook(A)) === '', '暂缓期内不再提醒');

  // 4. 交接 + 幂等
  const B = 'conv-B';
  setSnap(B, 70, 130);
  const c1 = await mcp('create_handoff_conversation', {
    title: '接力 B',
    summaryMarkdown: '## 1. 目标\n- test',
    sourceConversationId: B,
  });
  assert(
    !c1.isError && c1.data.conversationId && c1.data.directive.startsWith('HANDOFF_COMPLETE'),
    '首次交接成功并返回 STOP directive'
  );
  const c2 = await mcp('create_handoff_conversation', {
    title: '接力 B again',
    summaryMarkdown: 'x',
    sourceConversationId: B,
  });
  assert(
    c2.data.alreadyHandedOff === true && c2.data.conversationId === c1.data.conversationId,
    '重复交接幂等返回同一新会话'
  );
  assert(createCount === 1, '重复调用未再创建新对话');

  // 5. 原对话锁定（即使关闭提醒开关）
  const lk = await hook(B);
  assert(lk.includes('<session-handoff-locked>') && lk.includes(c1.data.conversationId), '原对话后续每轮注入锁定提示');
  await mcp('handoff_configure', { enabled: false });
  assert((await hook(B)).includes('<session-handoff-locked>'), '关闭提醒开关后锁定仍生效');
  await mcp('handoff_configure', { enabled: true });

  // 6. 并发交接互斥：两个同时发起只创建一个新对话
  const C = 'conv-C';
  const before = createCount;
  const [p1, p2] = await Promise.all([
    mcp('create_handoff_conversation', { title: 'C1', summaryMarkdown: 'x', sourceConversationId: C }),
    mcp('create_handoff_conversation', { title: 'C2', summaryMarkdown: 'x', sourceConversationId: C }),
  ]);
  assert(createCount - before === 1, '并发两次交接只创建 1 个新对话');
  const blocked = [p1, p2].find((p) => p.isError || p.data.alreadyHandedOff);
  assert(
    Boolean(blocked) && (blocked.data.alreadyHandedOff || String(blocked.data.error).includes('HANDOFF_IN_PROGRESS')),
    '另一并发调用被互斥锁拦截或幂等返回'
  );
  assert(!existsSync(join(tmp, 'data', 'locks', 'conv-C.lock')), '交接完成后互斥锁已释放');

  // 7. 用户明确要求在原对话继续：reopen 解锁
  await mcp('handoff_configure', { reopenConversationId: B });
  assert(!(await hook(B)).includes('<session-handoff-locked>'), 'reopen 后解除锁定');

  // 8. force 二次交接（用户明确要求时）
  const C3 = await mcp('create_handoff_conversation', {
    title: 'C3',
    summaryMarkdown: 'x',
    sourceConversationId: C,
    force: true,
  });
  assert(!C3.isError && !C3.data.alreadyHandedOff, 'force=true 允许用户明确要求的二次交接');

  const cfg = JSON.parse(readFileSync(join(tmp, 'data', 'config.json'), 'utf8'));
  assert(cfg.handedOff[C].newConversationId === C3.data.conversationId, 'handedOff 记录指向最新新会话');

  // 9. 接力轮数：首轮 #1，沿链递增，并剥离模型自带的「接力」前缀
  assert(
    c1.data.title === '接力#1：接力 B' || c1.data.title === '接力#1：B',
    `原始会话交接为第 1 轮（${c1.data.title}）`
  );
  const r2 = await mcp('create_handoff_conversation', {
    title: '接力：模块 X Phase 2',
    summaryMarkdown: 'x',
    sourceConversationId: c1.data.conversationId,
  });
  assert(
    r2.data.relayRound === 2 && r2.data.title === '接力#2：模块 X Phase 2',
    `第 2 轮标题正确并剥离旧前缀（${r2.data.title}）`
  );
  const r3 = await mcp('create_handoff_conversation', {
    title: '接力第2轮：模块 X Phase 3',
    summaryMarkdown: 'x',
    sourceConversationId: r2.data.conversationId,
  });
  assert(r3.data.relayRound === 3 && r3.data.title === '接力#3：模块 X Phase 3', `第 3 轮标题正确（${r3.data.title}）`);

  // 10. 旧版归档（无 relayRound 字段）沿 source→new 链回溯推算轮数
  const hdir = join(tmp, 'data', 'handoffs');
  const legacy = [
    ['root-L', 'L1'],
    ['L1', 'L2'],
    ['L2', 'L3'],
  ];
  legacy.forEach(([src, dst], i) => {
    writeFileSync(
      join(hdir, `20260101-00000${i}-legacy.md`),
      `<!-- session-handoff-meta: ${JSON.stringify({ title: '接力：旧链', sourceConversationId: src, newConversationId: dst })} -->\n# 接力：旧链\n`
    );
  });
  const r4 = await mcp('create_handoff_conversation', {
    title: '接力：旧链续',
    summaryMarkdown: 'x',
    sourceConversationId: 'L3',
  });
  assert(r4.data.relayRound === 4 && r4.data.title === '接力#4：旧链续', `旧版归档链回溯得到第 4 轮（${r4.data.title}）`);

  // 11. 区分「未安装 usage-monitor」与「快照指向另一窗口」
  setSnap('other-conv', 20, 10);
  const mOther = await hook('conv-E', 360);
  assert(mOther.includes('快照指向另一窗口'), '快照存在但指向另一窗口时提示明确');

  rmSync(snapFile, { force: true });
  const mNoMonitor = await hook('conv-D', 360);
  assert(
    mNoMonitor.includes('未检测到 usage-monitor 快照') && !mNoMonitor.includes('快照指向另一窗口'),
    '未安装 usage-monitor 时按轨迹兜底且提示未检测到快照'
  );

  console.log('ALL_SESSION_HANDOFF_TESTS_PASSED (27/27)');
} finally {
  server.close();
  rmSync(tmp, { recursive: true, force: true });
}
