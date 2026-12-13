import { isNonEmptyStr, isPosInt, requireObj, stringList } from '../shared/values.ts';

type OrchestratorWatchTrigger =
  | { readonly kind: 'on_concept_independent_attempt'; readonly conceptIds: readonly string[]; readonly playbookId: string }
  | { readonly kind: 'on_scheduled_reverify'; readonly targetId: string; readonly targetKind: 'exam_spec' | 'playbook' }
  | { readonly kind: 'on_event_kind'; readonly eventKinds: readonly string[] }
  | { readonly kind: 'on_timer' };

function parseWatchTrigger(value: unknown): OrchestratorWatchTrigger {
  const raw = requireObj(value, '触发器格式无效。');
  switch (raw.kind) {
    case 'on_concept_independent_attempt': {
      const conceptIds = stringList(raw.conceptIds, 8);
      if (!conceptIds.length) throw new Error('概念触发器缺少概念。');
      if (!isNonEmptyStr(raw.playbookId)) throw new Error('概念触发器缺少方法归属。');
      return { kind: 'on_concept_independent_attempt', conceptIds, playbookId: raw.playbookId.trim() };
    }
    case 'on_scheduled_reverify': {
      if (!isNonEmptyStr(raw.targetId)) throw new Error('复核触发器缺少对象。');
      if (raw.targetKind !== 'exam_spec' && raw.targetKind !== 'playbook') throw new Error('复核触发器对象类型无效。');
      return { kind: 'on_scheduled_reverify', targetId: raw.targetId.trim(), targetKind: raw.targetKind };
    }
    case 'on_event_kind': {
      const eventKinds = stringList(raw.eventKinds, 16);
      if (!eventKinds.length) throw new Error('事件触发器缺少事件类型。');
      return { kind: 'on_event_kind', eventKinds };
    }
    case 'on_timer':
      return { kind: 'on_timer' };
    default:
      throw new Error('未知的触发器类型。');
  }
}

export function parseWatchCore(raw: Record<string, unknown>) {
  if (!isNonEmptyStr(raw.dedupKey)) throw new Error('观察登记缺少去重键。');
  if (!isPosInt(raw.expiresAtMs)) throw new Error('观察登记缺少到期时刻。');
  if (!isNonEmptyStr(raw.rationale)) throw new Error('观察登记缺少理由。');
  return {
    dedupKey: raw.dedupKey.trim().slice(0, 200),
    trigger: parseWatchTrigger(raw.trigger),
    ...(isPosInt(raw.fireAtMs) ? { fireAtMs: raw.fireAtMs } : {}),
    expiresAtMs: raw.expiresAtMs,
    rationale: raw.rationale.trim().slice(0, 400),
  };
}
