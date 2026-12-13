import type { Revision } from '@mangekyo/kernel';
import { parseDirectiveMatch } from '../../facts/research/directive.ts';
import { isNonEmptyStr, optionalRev, requireObj } from '../../facts/shared/values.ts';
import type { StandingDirectiveMatch } from '../../views/standing-directive.ts';

type StandingDirectiveInput =
  | { readonly action: 'create'; readonly id: string; readonly text: string; readonly match?: StandingDirectiveMatch }
  | { readonly action: 'pause' | 'resume' | 'cancel'; readonly id: string; readonly expectedRev: Revision }
  | {
    readonly action: 'revise';
    readonly id: string;
    readonly expectedRev: Revision;
    readonly text: string;
    readonly match?: StandingDirectiveMatch;
  }
  | { readonly action: 'mark_fired'; readonly id: string; readonly expectedRev: Revision; readonly firedAt: string };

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
