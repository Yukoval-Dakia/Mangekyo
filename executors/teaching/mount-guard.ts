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
export function createMountGuard(registry: ToolRegistry, useMkx = false) {
  const mounted = new Set<string>();
  let failures = 0;
  const exhausted = () => failures >= maxFailures;
  const stop = '本轮挂载失败已达上限，禁止重试或换工具挂载。请用纯文字讲清概念。' +
    (useMkx ? '纯概念图解也可直接写精简 mkx。' : '');
  const beforeToolCall: NonNullable<AgentHarnessHooks['beforeToolCall']> = ({ name, args }) => {
    if (exhausted() && isMount(name, args)) return { block: true, reason: stop };
    return undefined;
  };
  const transformToolResult: NonNullable<AgentSpec<unknown, unknown>['transformToolResult']> = (name, args, result) => {
    if (!isMount(name, args)) return result;
    const value = receipt(result.content);
    if (!result.isError && value.ok !== false && !value.error && value.state !== 'rejected' && !exhausted()) {
      if (value.state === 'done' && typeof value.mountId === 'string') {
        const view = isRecord(args.view) ? args.view : args;
        mounted.add(value.mountId);
        mounted.add('work-' + value.mountId.toLowerCase());
        for (const id of [view.id, view.drawingId]) if (typeof id === 'string') mounted.add(id);
      }
      return result;
    }
    if (!exhausted()) {
      failures++;
      if (exhausted()) registry.unregister(mount);
    }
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
  return { beforeToolCall, transformToolResult, exhausted, mounted };
}
