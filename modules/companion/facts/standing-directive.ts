import { defineFact } from '@mangekyo/kernel';
import { parseDirectiveMatch } from './research/directive.ts';
import { isNonEmptyStr, isNonNegInt, requireObj } from './shared/values.ts';

function standingDirective(value: unknown) {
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
  } as const;
}

export default defineFact({ type: 'companion.standingDirective', schema: { parse: standingDirective } });
