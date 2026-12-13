import { requireObj, stringList } from '../shared/values.ts';

type StandingDirectiveMatch =
  | { readonly kind: 'any_delta' }
  | { readonly kind: 'event_kinds'; readonly eventKinds: readonly string[] }
  | { readonly kind: 'keywords'; readonly keywords: readonly string[] };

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
