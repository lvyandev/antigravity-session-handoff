import { loadConfig, resolveLatestHandoffTarget } from '../lib/common.mjs';

async function readStdinAsync() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function allow() {
  process.stdout.write('{}');
}

function deny(reason) {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason }));
}

const READONLY_TOOLS = new Set([
  'read_file',
  'list_resources',
  'read_resource',
  'update_focus',
  'handoff_status',
  'list_handoffs',
]);

function normalizeHandoffToolName(toolName) {
  const clean = String(toolName || '').trim().toLowerCase();
  const idx = clean.lastIndexOf(':');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function isStrictReopenArgs(args, conversationId) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const keys = Object.keys(args);
  return keys.length === 1 && keys[0] === 'reopenConversationId' &&
    String(args.reopenConversationId || '').trim() === conversationId;
}

function isAllowedWhileLocked(toolName, args, conversationId, target) {
  const rawName = String(toolName || '').trim();
  const lower = rawName.toLowerCase();
  const bare = normalizeHandoffToolName(lower);

  if (READONLY_TOOLS.has(bare)) return true;
  if (lower === 'enter_plan_mode') return true;
  if (lower === 'send_message') {
    const recipient = String(args?.Recipient || args?.recipient || '').trim();
    if (!recipient) return false;
    return (
      (target?.targetConversationId && recipient === target.targetConversationId) ||
      (target?.directConversationId && recipient === target.directConversationId)
    );
  }
  if (lower === 'manage_task') {
    const action = String(args?.Action || args?.action || '').trim().toLowerCase();
    return action === 'list' || action === 'status';
  }
  if (lower === 'manage_subagents') {
    const action = String(args?.Action || args?.action || '').trim().toLowerCase();
    return action === 'list';
  }
  if (bare === 'handoff_configure') {
    return isStrictReopenArgs(args, conversationId);
  }

  // 解包 call_mcp_tool：仅放行 session-handoff 纯只读工具与「仅含 reopenConversationId」的解锁调用
  if (lower === 'call_mcp_tool') {
    const serverName = String(args?.ServerName || '').trim().toLowerCase();
    const innerTool = String(args?.ToolName || '').trim().toLowerCase();
    const innerArgs =
      args?.Arguments && typeof args.Arguments === 'object' ? args.Arguments : {};
    if (serverName === 'session-handoff_handoff' || serverName === 'handoff') {
      if (innerTool === 'handoff_status' || innerTool === 'list_handoffs') {
        return true;
      }
      if (innerTool === 'handoff_configure') {
        return isStrictReopenArgs(innerArgs, conversationId);
      }
    }
    return false;
  }

  return false;
}

async function main() {
  const rawText = await readStdinAsync();
  if (!rawText.trim()) return allow();

  let input;
  try {
    input = JSON.parse(rawText);
  } catch {
    return allow();
  }

  const conversationId = String(input?.conversationId || '').trim();
  if (!conversationId) return allow();

  const config = loadConfig();
  if (config.hardLockOnHandoff === false) return allow();

  const handed = config.handedOff?.[conversationId];
  if (!handed?.newConversationId) return allow();

  const toolName = input?.toolCall?.name || '';
  const toolArgs =
    input?.toolCall?.args && typeof input.toolCall.args === 'object'
      ? input.toolCall.args
      : {};

  const target = resolveLatestHandoffTarget(config, conversationId);
  const targetId = target?.targetConversationId || handed.newConversationId;
  const title = target?.title || handed.title || targetId;

  if (isAllowedWhileLocked(toolName, toolArgs, conversationId, target)) return allow();

  return deny(
    `本会话已交接至 [${title}](conversation://${targetId}) 并处于硬锁定状态，已拦截工具 ${toolName}。` +
      `引导用户时必须原样复制目标链接 conversation://${targetId}（严禁输出原会话 ID ${conversationId}）；如需转交排队/补充用户指令，仅允许向 ${targetId} 调用 send_message（及必要时的 enter_plan_mode）。` +
      `如需在原对话继续，请用户明确要求解除锁定后仅调用 handoff_configure({ reopenConversationId: "${conversationId}" })。`
  );
}

main().catch(() => {
  process.stdout.write('{}');
});
