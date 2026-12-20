import type { AgentHarnessHooks, AgentSpec, ToolRegistry } from '@mangekyo/executor-agent-platform';
import type { Schema } from '@mangekyo/contracts/presentation';
import { checkShape } from '@mangekyo/presentation-runtime';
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

// Ask for one complete correction. The transport checks a subset of JSON
// Schema. Use the mounted view's own schema and renderer for leaf rules,
// including constants and identifier patterns. Never echo submitted values.
function viewCorrections(registry: ToolRegistry, view: unknown) {
  const changes: { field: string; expected: unknown; missing: boolean }[] = [];
  const props = registry.get(mount)?.parameters.properties;
  if (!isRecord(props) || !isRecord(props.view)) return changes;
  let remaining = 96;
  function inspect(schema: Schema, actual: unknown, field: string, missing: boolean): void {
    if (remaining-- <= 0 || changes.length >= 8) return;
    if (schema.oneOf && isRecord(actual)) {
      const branch = schema.oneOf.find(option => actual.kind !== undefined && option.properties?.kind?.const === actual.kind);
      if (branch) return inspect(branch, actual, field, false);
      const allowed = schema.oneOf.flatMap(option => option.properties?.kind?.const ?? []);
      if (allowed.length) changes.push({ field: field + '.kind', missing: !Object.hasOwn(actual, 'kind'), expected: allowed });
      return;
    }
    if (schema.properties && isRecord(actual)) {
      for (const [key, sub] of Object.entries(schema.properties)) {
        const absent = !Object.hasOwn(actual, key);
        if (!absent || schema.required?.includes(key)) inspect(sub, actual[key], field + '.' + key, absent);
      }
      for (const key of Object.keys(actual)) {
        if (changes.length >= 8) break;
        if (!Object.hasOwn(schema.properties, key)) {
          changes.push({ field: field + '.' + key, expected: { unexpected: true, allowed: Object.keys(schema.properties) }, missing: false });
        }
      }
      return;
    }
    if (schema.items && Array.isArray(actual) &&
        actual.length >= (schema.minItems ?? 0) && actual.length <= (schema.maxItems ?? Infinity)) {
      for (let i = 0; i < actual.length && remaining > 0; i++) inspect(schema.items, actual[i], field + '[' + i + ']', false);
      return;
    }
    if (!missing && !checkShape(schema, actual, field)) return;
    const { type, pattern, minLength, maxLength, minItems, maxItems, minimum, maximum } = schema;
    const expected = schema.const ?? schema.enum ?? { type, pattern, minLength, maxLength, minItems, maxItems, minimum, maximum };
    changes.push({ field, expected, missing });
  }
  inspect(props.view as Schema, view, 'view', view === undefined);
  return changes;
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
      const skipped = response.skipped === true || response.stopped === true ||
        response.stopQuestions === true || response.outcome === 'skipped';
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
      const terminal = response.code !== 'invalid_args' || response.retryable === false || response.recovery_exhausted === true;
      if (latestAsk === 'failed' && terminal) registry.unregister(name);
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
    if (!unavailable && !result.isError && value.ok !== false && !value.error &&
        value.state === 'done' && turnId && value.turnId === turnId && typeof value.mountId === 'string' && value.mountId.trim() &&
        Array.isArray(value.actions) && value.actions.every(a => a === 'saveDraft' || a === 'submit' || a === 'explore')) {
      actions = [...new Set<string>(value.actions)];
      latestMount = actions.length ? 'actionable' : 'display';
      return result;
    }
    latestMount = 'failed';
    actions = [];
    if (value.ok === false && value.code === 'invalid_args') failures++;
    // Only a rejected argument proves a write did not take place. A missing,
    // stale or partial receipt cannot authorize a second publication.
    if (unavailable || value.code !== 'invalid_args' || value.ok !== false || value.state !== undefined ||
        value.retryable === false || value.recovery_exhausted === true) {
      unavailable = true;
      registry.unregister(mount);
      const code = value.ok === false && typeof value.code === 'string' ? value.code : 'execution_failed';
      return {
        isError: true, summary: '无法确认作品可用',
        content: JSON.stringify({ ok: false, code, retryable: false, mountFailures: failures, message: uncertain }),
      };
    }
    if (exhausted()) registry.unregister(mount);
    const hint = isRecord(value.selfHeal) ? value.selfHeal : {};
    const field = clip(value.field, 'view', 96);
    const code = clip(value.code, 'mount_failed', 64);
    const rule = clip(hint.rule, clip(value.message, '未能挂载图解。'));
    const misplaced = field === 'drawingId' && isRecord(args.view) && typeof args.drawingId === 'string' &&
      !Object.hasOwn(args.view, 'drawingId');
    const suggestion = exhausted() ? stop : misplaced
      ? '把顶层 drawingId 移到 view.drawingId，与 revision 并列。保留原值和其余内容。'
      : clip(hint.suggestion, '按规则只修正所指字段，保留其余内容。');
    const corrections = exhausted() ? [] : viewCorrections(registry, args.view);
    const content = JSON.stringify({
      ok: false, code, field, mountFailures: failures, retryable: !exhausted(),
      ...(corrections.length && { corrections }),
      selfHeal: { code: clip(hint.code, code, 64), path: clip(hint.path, field, 128), rule, suggestion },
      message: exhausted() ? stop : '仅可修正一次，一并核对所列字段，保留其余内容。也可直接用文字回答。',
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
  // Keep the shared budget across pauses. Display and action receipts belong
  // to the previous page and must be re-established after the learner replies.
  const recovery = {
    snapshot: () => ({ failures, unavailable }),
    restore(saved: Readonly<Record<string, number | boolean>>) {
      if (typeof saved.failures === 'number') failures = saved.failures;
      unavailable = saved.unavailable === true;
      if (unavailable || exhausted()) registry.unregister(mount);
    },
  };
  return { beforeToolCall, transformToolResult, capabilities, recovery };
}
