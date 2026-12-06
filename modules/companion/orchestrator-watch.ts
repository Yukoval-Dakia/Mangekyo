import type { Json, Revision } from '@mangekyo/kernel';
import { isNonEmptyStr, isPosInt, optionalRev, requireObj, stringList, toJson } from './faculty-parse.ts';

export const orchestratorWatchType = 'companion.orchestratorWatch';
export const upsertOrchestratorWatchCommand = 'companion.upsertOrchestratorWatch';
export const resolveOrchestratorWatchCommand = 'companion.resolveOrchestratorWatch';

export type OrchestratorWatchTrigger =
  | { readonly kind: 'on_concept_independent_attempt'; readonly conceptIds: readonly string[]; readonly playbookId: string }
  | { readonly kind: 'on_scheduled_reverify'; readonly targetId: string; readonly targetKind: 'exam_spec' | 'playbook' }
  | { readonly kind: 'on_event_kind'; readonly eventKinds: readonly string[] }
  | { readonly kind: 'on_timer' };
export type OrchestratorWatchStatus = 'pending' | 'fired' | 'cancelled';
export type OrchestratorWatch = {
  readonly dedupKey: string; readonly trigger: OrchestratorWatchTrigger;
  readonly fireAtMs?: number; readonly expiresAtMs: number;
  readonly status: OrchestratorWatchStatus; readonly rationale: string; readonly watchVersion: 1;
};
export type UpsertOrchestratorWatchInput = {
  readonly id: string; readonly dedupKey: string; readonly trigger: OrchestratorWatchTrigger;
  readonly fireAtMs?: number; readonly expiresAtMs: number; readonly rationale: string; readonly existingRev?: Revision;
};
export type ResolveOrchestratorWatchInput = { readonly id: string; readonly expectedRev: Revision; readonly resolution: 'fired' | 'cancelled' };

export function parseWatchTrigger(value: unknown): OrchestratorWatchTrigger {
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

function parseWatchCore(raw: Record<string, unknown>) {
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

export function orchestratorWatch(value: unknown): OrchestratorWatch {
  const raw = requireObj(value, '观察登记格式无效。');
  if (raw.status !== 'pending' && raw.status !== 'fired' && raw.status !== 'cancelled') throw new Error('观察登记状态无效。');
  return { ...parseWatchCore(raw), status: raw.status, watchVersion: 1 };
}

export function watchWakeAtMs(watch: OrchestratorWatch): number | undefined {
  return watch.status === 'pending' && watch.fireAtMs !== undefined && watch.fireAtMs <= watch.expiresAtMs ? watch.fireAtMs : undefined;
}

export function watchMatchesEvent(watch: OrchestratorWatch, event: { readonly kind: string }, nowMs: number): boolean {
  return watch.status === 'pending' && nowMs < watch.expiresAtMs && watch.trigger.kind === 'on_event_kind' && watch.trigger.eventKinds.includes(event.kind);
}

export function parseUpsertOrchestratorWatchInput(value: unknown): UpsertOrchestratorWatchInput {
  const raw = requireObj(value, '观察登记指令格式无效。');
  const id = isNonEmptyStr(raw.id) ? raw.id.trim() : '';
  if (!id) throw new Error('观察登记缺少稳定标识。');
  const existingRev = optionalRev(raw.existingRev);
  return { id, ...parseWatchCore(raw), ...(existingRev !== undefined ? { existingRev } : {}) };
}

export function parseResolveOrchestratorWatchInput(value: unknown): ResolveOrchestratorWatchInput {
  const raw = requireObj(value, '观察结算指令格式无效。');
  const id = isNonEmptyStr(raw.id) ? raw.id.trim() : '';
  if (!id) throw new Error('观察结算缺少对象。');
  const expectedRev = optionalRev(raw.expectedRev);
  if (expectedRev === undefined) throw new Error('观察结算缺少版本。');
  if (raw.resolution !== 'fired' && raw.resolution !== 'cancelled') throw new Error('观察结算状态无效。');
  return { id, expectedRev, resolution: raw.resolution };
}

export const serializeOrchestratorWatch: (watch: OrchestratorWatch) => Json = toJson;
