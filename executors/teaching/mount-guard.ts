import type { AgentHarnessHooks, AgentSpec, ToolRegistry } from '@mangekyo/executor-agent-platform';
import { isRecord } from '@mangekyo/kernel';

const mount = 'mount_artifact';
const maxFailures = 2;
const clip = (value: unknown, fallback: string, limit = 160) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : fallback;

function isMount(name: string, args: Record<string, unknown>) {
  return name === mount || (name === 'manage_activity' && args.action === mount);
}

function receipt(content: string) {
  try {
    const value: unknown = JSON.parse(content);
    if (isRecord(value)) return value.ok === true && isRecord(value.data) ? value.data : value;
  } catch { /* An unreadable receipt cannot confirm a mount. */ }
  return { ok: false, code: 'invalid_receipt' };
}

/** One budget per agent run, shared by resident, legacy and discovered mount calls. */
export function createMountGuard(registry: ToolRegistry, turnId?: string, useMkx = false) {
  let failures = 0;
  let latestMount: 'none' | 'unknown' | 'display' | 'actionable' | 'failed' = 'none';
  let actions: readonly string[] = [];
  let latestAsk: 'none' | 'answered' | 'skipped' | 'failed' = 'none';
  let unavailable = false;
  const exhausted = () => failures >= maxFailures;
  const closed = '学习者已跳过并结束本题，直接续讲，不再出题。';
  const uncertain = '无法确认本轮作品可用，不要重复挂载或引导操作，直接用正文讲解。';
  const stop = '本轮挂载失败已达上限，禁止重试或换工具挂载。请用纯文字讲清概念。' +
    (useMkx ? '纯概念图解也可直接写精简 mkx。' : '');
  const beforeToolCall: NonNullable<AgentHarnessHooks['beforeToolCall']> = ({ name, args }) => {
    if (!isMount(name, args)) return;
    if (latestAsk === 'skipped') return { block: true, reason: closed };
    if (unavailable) return { block: true, reason: uncertain };
    if (exhausted()) return { block: true, reason: stop };
    return undefined;
  };
  const transformToolResult: NonNullable<AgentSpec<unknown, unknown>['transformToolResult']> = (name, args, result) => {
    if (name === 'ask_learner' && latestAsk !== 'skipped') {
      const response = receipt(result.content);
      const skipped = response.skipped === true || response.outcome === 'skipped';
      latestAsk = result.isError || response.ok !== true ? 'failed' : skipped ? 'skipped' : 'answered';
      // A failed call never suspended. After a real pause the page may have changed
      // and a resumed run need not hold the preceding mount receipt.
      if (latestAsk !== 'failed') {
        latestMount = 'unknown';
        actions = [];
      }
      if (latestAsk === 'skipped') {
        registry.unregister(name);
        registry.unregister(mount);
      }
    }
    if (!isMount(name, args)) return result;
    if (latestAsk === 'skipped') return {
      isError: true, summary: '已跳过本题',
      content: JSON.stringify({ ok: false, code: 'access_revoked', retryable: false, skippedBy: 'learner', questionClosed: true, message: closed }),
    };
    // The harness maps all blocked calls to access_revoked, including budget stops.
    if (exhausted()) return {
      isError: true, summary: '图解挂载已停止重试',
      content: JSON.stringify({ ok: false, code: 'limit_exceeded', mountFailures: failures, retryable: false, message: stop }),
    };
    const value = receipt(result.content);
    if (unavailable || value.code === 'access_revoked' || value.state === 'proposed' || value.state === 'undone' || value.state === 'rejected') {
      unavailable = true;
      latestMount = 'failed';
      actions = [];
      registry.unregister(mount);
      return {
        isError: true, summary: '无法确认作品可用',
        content: JSON.stringify({ ok: false, code: 'access_revoked', retryable: false, message: uncertain }),
      };
    }
    if (!result.isError && value.ok !== false && !value.error &&
        value.state === 'done' && turnId && value.turnId === turnId && typeof value.mountId === 'string' && value.mountId.trim() &&
        Array.isArray(value.actions) && value.actions.every(a => a === 'saveDraft' || a === 'submit' || a === 'explore')) {
      actions = [...new Set<string>(value.actions)];
      latestMount = actions.length ? 'actionable' : 'display';
      return result;
    }
    latestMount = 'failed';
    actions = [];
    failures++;
    if (exhausted()) registry.unregister(mount);
    const hint = isRecord(value.selfHeal) ? value.selfHeal : {};
    const field = clip(value.field, 'view', 96);
    const code = clip(value.code, 'mount_failed', 64);
    const rule = clip(hint.rule, clip(value.message, '未能挂载图解。'));
    const suggestion = exhausted() ? stop : clip(hint.suggestion, '按规则只修正所指字段，保留其余内容。');
    const content = JSON.stringify({
      ok: false, code, field, mountFailures: failures, retryable: !exhausted(),
      selfHeal: { code: clip(hint.code, code, 64), path: clip(hint.path, field, 128), rule, suggestion },
      message: exhausted() ? stop : '仅可局部修正一次，避免重写整个图解。也可直接用文字回答。',
    });
    return { content, isError: true, summary: exhausted() ? '图解挂载已停止重试' : '挂载交互作品 · 未挂载' };
  };
  function capabilities(tools: readonly string[], stopQuestions: boolean) {
    const stopped = stopQuestions || latestAsk === 'skipped';
    return {
      stopQuestions: stopped,
      canAsk: !stopped && tools.includes('ask_learner'),
      canMount: latestAsk !== 'skipped' && !unavailable && !exhausted() && tools.includes(mount),
      latestAsk, latestMount, actions,
    };
  }
  return { beforeToolCall, transformToolResult, capabilities };
}
