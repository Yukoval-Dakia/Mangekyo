import type { Json, Revision } from '@mangekyo/kernel';

export const standingDirectiveType = 'companion.standingDirective';
export const manageStandingDirectiveCommand = 'companion.manageStandingDirective';

export type StandingDirectiveStatus = 'active' | 'paused' | 'cancelled';
export type StandingDirectiveMatch =
  | { readonly kind: 'any_delta' }
  | { readonly kind: 'event_kinds'; readonly eventKinds: readonly string[] }
  | { readonly kind: 'keywords'; readonly keywords: readonly string[] };

export type StandingDirective = {
  readonly text: string;
  readonly match: StandingDirectiveMatch;
  readonly status: StandingDirectiveStatus;
  readonly directivesVersion: 1;
  readonly lastFiredAt?: string;
  readonly fireCount: number;
};

export type StandingDirectiveInput =
  | { readonly action: 'create'; readonly id: string; readonly text: string; readonly match?: StandingDirectiveMatch }
  | { readonly action: 'pause' | 'resume' | 'cancel'; readonly id: string; readonly expectedRev: Revision }
  | { readonly action: 'revise'; readonly id: string; readonly expectedRev: Revision; readonly text: string; readonly match?: StandingDirectiveMatch }
  | { readonly action: 'mark_fired'; readonly id: string; readonly expectedRev: Revision; readonly firedAt: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function parseDirectiveMatch(value: unknown): StandingDirectiveMatch {
  if (value === undefined || value === null) return { kind: 'any_delta' };
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('嘱托匹配规则格式无效。');
  const raw = value as Record<string, unknown>;
  if (raw.kind === 'any_delta') return { kind: 'any_delta' };
  if (raw.kind === 'event_kinds' && Array.isArray(raw.eventKinds)) {
    const eventKinds = raw.eventKinds.filter(isNonEmptyString).map(kind => kind.trim()).slice(0, 16);
    if (eventKinds.length === 0) throw new Error('嘱托事件类型不能为空。');
    return { kind: 'event_kinds', eventKinds };
  }
  if (raw.kind === 'keywords' && Array.isArray(raw.keywords)) {
    const keywords = raw.keywords.filter(isNonEmptyString).map(word => word.trim().toLowerCase()).slice(0, 16);
    if (keywords.length === 0) throw new Error('嘱托关键词不能为空。');
    return { kind: 'keywords', keywords };
  }
  throw new Error('嘱托匹配规则格式无效。');
}

export function standingDirective(value: unknown): StandingDirective {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('长期嘱托格式无效。');
  const raw = value as Record<string, unknown>;
  if (!isNonEmptyString(raw.text)) throw new Error('长期嘱托缺少正文。');
  if (raw.status !== 'active' && raw.status !== 'paused' && raw.status !== 'cancelled') {
    throw new Error('长期嘱托状态无效。');
  }
  const match = parseDirectiveMatch(raw.match);
  const fireCount = typeof raw.fireCount === 'number' && Number.isSafeInteger(raw.fireCount) && raw.fireCount >= 0 ? raw.fireCount : 0;
  return {
    text: raw.text.trim().slice(0, 800),
    match,
    status: raw.status,
    directivesVersion: 1,
    ...(isNonEmptyString(raw.lastFiredAt) ? { lastFiredAt: raw.lastFiredAt } : {}),
    fireCount,
  };
}

export function parseStandingDirectiveInput(value: unknown): StandingDirectiveInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('嘱托指令格式无效。');
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const expectedRev = typeof raw.expectedRev === 'number' && Number.isSafeInteger(raw.expectedRev) && raw.expectedRev > 0
    ? raw.expectedRev
    : null;
  switch (raw.action) {
    case 'create': {
      if (!id) throw new Error('新建嘱托缺少稳定标识。');
      if (!isNonEmptyString(raw.text)) throw new Error('新建嘱托缺少正文。');
      const match = parseDirectiveMatch(raw.match);
      return { action: 'create', id, text: raw.text.trim().slice(0, 800), match };
    }
    case 'pause':
    case 'resume':
    case 'cancel':
      if (!id || expectedRev === null) throw new Error('嘱托操作缺少对象或版本。');
      return { action: raw.action, id, expectedRev: expectedRev as Revision };
    case 'revise': {
      if (!id || expectedRev === null) throw new Error('嘱托修订缺少对象或版本。');
      if (!isNonEmptyString(raw.text)) throw new Error('嘱托修订缺少正文。');
      return { action: 'revise', id, expectedRev: expectedRev as Revision, text: raw.text.trim().slice(0, 800),
        ...(raw.match === undefined ? {} : { match: parseDirectiveMatch(raw.match) }) };
    }
    case 'mark_fired': {
      if (!id || expectedRev === null) throw new Error('嘱托回执缺少对象或版本。');
      if (!isNonEmptyString(raw.firedAt)) throw new Error('嘱托回执缺少触发时刻。');
      return { action: 'mark_fired', id, expectedRev: expectedRev as Revision, firedAt: raw.firedAt };
    }
    default:
      throw new Error('未知的嘱托操作。');
  }
}

/** Deterministic pre-filter: does a directive plausibly care about this wake event? */
export function directiveMatchesEvent(
  directive: StandingDirective,
  event: { readonly kind: string; readonly summary: string },
): boolean {
  if (directive.status !== 'active') return false;
  switch (directive.match.kind) {
    case 'any_delta':
      return true;
    case 'event_kinds':
      return directive.match.eventKinds.includes(event.kind);
    case 'keywords': {
      const haystack = `${event.kind}\n${event.summary}`.toLowerCase();
      return directive.match.keywords.some(keyword => haystack.includes(keyword));
    }
  }
}

export function serializeStandingDirective(directive: StandingDirective): Json {
  return JSON.parse(JSON.stringify(directive)) as Json;
}
