import type { Json, Revision } from '@mangekyo/kernel';

export const orchestratorWatchType = 'companion.orchestratorWatch';
export const upsertOrchestratorWatchCommand = 'companion.upsertOrchestratorWatch';
export const resolveOrchestratorWatchCommand = 'companion.resolveOrchestratorWatch';

export type OrchestratorWatchTrigger =
  | { readonly kind: 'on_concept_independent_attempt'; readonly conceptIds: readonly string[]; readonly playbookId: string }
  | { readonly kind: 'on_scheduled_reverify'; readonly targetId: string; readonly targetKind: 'exam_spec' | 'playbook' }
  | { readonly kind: 'on_event_kind'; readonly eventKinds: readonly string[] }
  | { readonly kind: 'on_timer'; };

export type OrchestratorWatchStatus = 'pending' | 'fired' | 'cancelled';

export type OrchestratorWatch = {
  readonly dedupKey: string;
  readonly trigger: OrchestratorWatchTrigger;
  readonly fireAtMs?: number;
  readonly expiresAtMs: number;
  readonly status: OrchestratorWatchStatus;
  readonly rationale: string;
  readonly watchVersion: 1;
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function positiveMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function stringIds(value: unknown, max: number): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isNonEmptyString).map(item => item.trim()).slice(0, max);
}

export function parseWatchTrigger(value: unknown): OrchestratorWatchTrigger {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('触发器格式无效。');
  const raw = value as Record<string, unknown>;
  switch (raw.kind) {
    case 'on_concept_independent_attempt': {
      const conceptIds = stringIds(raw.conceptIds, 8);
      if (conceptIds.length === 0) throw new Error('概念触发器缺少概念。');
      if (!isNonEmptyString(raw.playbookId)) throw new Error('概念触发器缺少方法归属。');
      return { kind: 'on_concept_independent_attempt', conceptIds, playbookId: raw.playbookId.trim() };
    }
    case 'on_scheduled_reverify': {
      if (!isNonEmptyString(raw.targetId)) throw new Error('复核触发器缺少对象。');
      if (raw.targetKind !== 'exam_spec' && raw.targetKind !== 'playbook') throw new Error('复核触发器对象类型无效。');
      return { kind: 'on_scheduled_reverify', targetId: raw.targetId.trim(), targetKind: raw.targetKind };
    }
    case 'on_event_kind': {
      const eventKinds = stringIds(raw.eventKinds, 16);
      if (eventKinds.length === 0) throw new Error('事件触发器缺少事件类型。');
      return { kind: 'on_event_kind', eventKinds };
    }
    case 'on_timer':
      return { kind: 'on_timer' };
    default:
      throw new Error('未知的触发器类型。');
  }
}

export function orchestratorWatch(value: unknown): OrchestratorWatch {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('观察登记格式无效。');
  const raw = value as Record<string, unknown>;
  if (!isNonEmptyString(raw.dedupKey)) throw new Error('观察登记缺少去重键。');
  if (!isNonEmptyString(raw.rationale)) throw new Error('观察登记缺少理由。');
  if (!positiveMs(raw.expiresAtMs)) throw new Error('观察登记缺少到期时刻。');
  if (raw.status !== 'pending' && raw.status !== 'fired' && raw.status !== 'cancelled') throw new Error('观察登记状态无效。');
  return {
    dedupKey: raw.dedupKey.trim().slice(0, 200),
    trigger: parseWatchTrigger(raw.trigger),
    ...(positiveMs(raw.fireAtMs) ? { fireAtMs: raw.fireAtMs } : {}),
    expiresAtMs: raw.expiresAtMs,
    status: raw.status,
    rationale: raw.rationale.trim().slice(0, 400),
    watchVersion: 1,
  };
}

/** Earliest moment this watch can fire; undefined means event-driven only. */
export function watchWakeAtMs(watch: OrchestratorWatch): number | undefined {
  if (watch.status !== 'pending') return undefined;
  return watch.fireAtMs !== undefined && watch.fireAtMs <= watch.expiresAtMs ? watch.fireAtMs : undefined;
}

/** Event-driven watch match: does this change satisfy a pending event condition? */
export function watchMatchesEvent(watch: OrchestratorWatch, event: { readonly kind: string }, nowMs: number): boolean {
  if (watch.status !== 'pending' || nowMs >= watch.expiresAtMs) return false;
  return watch.trigger.kind === 'on_event_kind' && watch.trigger.eventKinds.includes(event.kind);
}

export type UpsertOrchestratorWatchInput = {
  readonly id: string;
  readonly dedupKey: string;
  readonly trigger: OrchestratorWatchTrigger;
  readonly fireAtMs?: number;
  readonly expiresAtMs: number;
  readonly rationale: string;
  readonly existingRev?: Revision;
};

export function parseUpsertOrchestratorWatchInput(value: unknown): UpsertOrchestratorWatchInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('观察登记指令格式无效。');
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) throw new Error('观察登记缺少稳定标识。');
  if (!isNonEmptyString(raw.dedupKey)) throw new Error('观察登记缺少去重键。');
  if (!positiveMs(raw.expiresAtMs)) throw new Error('观察登记缺少到期时刻。');
  if (!isNonEmptyString(raw.rationale)) throw new Error('观察登记缺少理由。');
  const existingRev = typeof raw.existingRev === 'number' && Number.isSafeInteger(raw.existingRev) && raw.existingRev > 0
    ? raw.existingRev
    : undefined;
  return {
    id,
    dedupKey: raw.dedupKey.trim().slice(0, 200),
    trigger: parseWatchTrigger(raw.trigger),
    ...(positiveMs(raw.fireAtMs) ? { fireAtMs: raw.fireAtMs } : {}),
    expiresAtMs: raw.expiresAtMs,
    rationale: raw.rationale.trim().slice(0, 400),
    ...(existingRev !== undefined ? { existingRev: existingRev as Revision } : {}),
  };
}

export type ResolveOrchestratorWatchInput = {
  readonly id: string;
  readonly expectedRev: Revision;
  readonly resolution: 'fired' | 'cancelled';
};

export function parseResolveOrchestratorWatchInput(value: unknown): ResolveOrchestratorWatchInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('观察结算指令格式无效。');
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) throw new Error('观察结算缺少对象。');
  const expectedRev = typeof raw.expectedRev === 'number' && Number.isSafeInteger(raw.expectedRev) && raw.expectedRev > 0
    ? raw.expectedRev
    : null;
  if (expectedRev === null) throw new Error('观察结算缺少版本。');
  if (raw.resolution !== 'fired' && raw.resolution !== 'cancelled') throw new Error('观察结算状态无效。');
  return { id, expectedRev: expectedRev as Revision, resolution: raw.resolution };
}

export function serializeOrchestratorWatch(watch: OrchestratorWatch): Json {
  return JSON.parse(JSON.stringify(watch)) as Json;
}
