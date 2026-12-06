import type { Json, Revision } from '@mangekyo/kernel';
import { isNonEmptyStr, isNonNegInt, optionalRev, requireObj, stringList, toJson } from './faculty-parse.ts';

export const standingDirectiveType = 'companion.standingDirective';
export const manageStandingDirectiveCommand = 'companion.manageStandingDirective';

export type StandingDirectiveStatus = 'active' | 'paused' | 'cancelled';
export type StandingDirectiveMatch =
  | { readonly kind: 'any_delta' }
  | { readonly kind: 'event_kinds'; readonly eventKinds: readonly string[] }
  | { readonly kind: 'keywords'; readonly keywords: readonly string[] };
export type StandingDirective = {
  readonly text: string; readonly match: StandingDirectiveMatch; readonly status: StandingDirectiveStatus;
  readonly directivesVersion: 1; readonly lastFiredAt?: string; readonly fireCount: number;
};
export type StandingDirectiveInput =
  | { readonly action: 'create'; readonly id: string; readonly text: string; readonly match?: StandingDirectiveMatch }
  | { readonly action: 'pause' | 'resume' | 'cancel'; readonly id: string; readonly expectedRev: Revision }
  | { readonly action: 'revise'; readonly id: string; readonly expectedRev: Revision; readonly text: string; readonly match?: StandingDirectiveMatch }
  | { readonly action: 'mark_fired'; readonly id: string; readonly expectedRev: Revision; readonly firedAt: string };

export function parseDirectiveMatch(value: unknown): StandingDirectiveMatch {
  if (value === undefined || value === null) return { kind: 'any_delta' };
  const raw = requireObj(value, '嘱托匹配规则格式无效。');
  if (raw.kind === 'any_delta') return { kind: 'any_delta' };
  if (raw.kind === 'event_kinds' && Array.isArray(raw.eventKinds)) {
    const eventKinds = stringList(raw.eventKinds, 16);
    if (!eventKinds.length) throw new Error('嘱托事件类型不能为空。');
    return { kind: 'event_kinds', eventKinds };
  }
  if (raw.kind === 'keywords' && Array.isArray(raw.keywords)) {
    const keywords = stringList(raw.keywords, 16, true);
    if (!keywords.length) throw new Error('嘱托关键词不能为空。');
    return { kind: 'keywords', keywords };
  }
  throw new Error('嘱托匹配规则格式无效。');
}

export function standingDirective(value: unknown): StandingDirective {
  const raw = requireObj(value, '长期嘱托格式无效。');
  if (!isNonEmptyStr(raw.text)) throw new Error('长期嘱托缺少正文。');
  if (raw.status !== 'active' && raw.status !== 'paused' && raw.status !== 'cancelled') throw new Error('长期嘱托状态无效。');
  return {
    text: raw.text.trim().slice(0, 800),
    match: parseDirectiveMatch(raw.match),
    status: raw.status,
    directivesVersion: 1,
    ...(isNonEmptyStr(raw.lastFiredAt) ? { lastFiredAt: raw.lastFiredAt } : {}),
    fireCount: isNonNegInt(raw.fireCount) ? raw.fireCount : 0,
  };
}

export function parseStandingDirectiveInput(value: unknown): StandingDirectiveInput {
  const raw = requireObj(value, '嘱托指令格式无效。');
  const id = isNonEmptyStr(raw.id) ? raw.id.trim() : '';
  const expectedRev = optionalRev(raw.expectedRev);
  switch (raw.action) {
    case 'create':
      if (!id) throw new Error('新建嘱托缺少稳定标识。');
      if (!isNonEmptyStr(raw.text)) throw new Error('新建嘱托缺少正文。');
      return { action: 'create', id, text: raw.text.trim().slice(0, 800), match: parseDirectiveMatch(raw.match) };
    case 'pause':
    case 'resume':
    case 'cancel':
      if (!id || expectedRev === undefined) throw new Error('嘱托操作缺少对象或版本。');
      return { action: raw.action, id, expectedRev };
    case 'revise':
      if (!id || expectedRev === undefined) throw new Error('嘱托修订缺少对象或版本。');
      if (!isNonEmptyStr(raw.text)) throw new Error('嘱托修订缺少正文。');
      return {
        action: 'revise', id, expectedRev, text: raw.text.trim().slice(0, 800),
        ...(raw.match === undefined ? {} : { match: parseDirectiveMatch(raw.match) }),
      };
    case 'mark_fired':
      if (!id || expectedRev === undefined) throw new Error('嘱托回执缺少对象或版本。');
      if (!isNonEmptyStr(raw.firedAt)) throw new Error('嘱托回执缺少触发时刻。');
      return { action: 'mark_fired', id, expectedRev, firedAt: raw.firedAt };
    default:
      throw new Error('未知的嘱托操作。');
  }
}

export function directiveMatchesEvent(directive: StandingDirective, event: { readonly kind: string; readonly summary: string }): boolean {
  if (directive.status !== 'active') return false;
  if (directive.match.kind === 'any_delta') return true;
  if (directive.match.kind === 'event_kinds') return directive.match.eventKinds.includes(event.kind);
  const haystack = `${event.kind}\n${event.summary}`.toLowerCase();
  return directive.match.keywords.some(keyword => haystack.includes(keyword));
}

export const serializeStandingDirective: (directive: StandingDirective) => Json = toJson;
