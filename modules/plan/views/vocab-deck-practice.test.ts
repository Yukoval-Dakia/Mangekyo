import { expect, it } from 'vitest';
import { composeMemorizeSession, type EnrichedSessionRow, type SessionSchedule } from './vocab-deck-practice.ts';

const DAY = '2026-01-02';
const due: SessionSchedule = { level: 2, dueDay: '2026-01-01' };
const row = (head: string, lang: 'en' | 'zh' = 'en', patch: Partial<EnrichedSessionRow> = {}): EnrichedSessionRow => ({
  key: `${lang}:${head}`, head, lang, gloss: '', origin: 'imported', ...patch,
});
const compose = (rows: readonly EnrichedSessionRow[]) => {
  const schedules = new Map(rows.map(item => [item.key, due]));
  return composeMemorizeSession(rows, schedules, DAY, rows.length);
};

it('MAN-563 填空候选来自同语种获准词池并排除题干、目标、词头和重复项', () => {
  const target = row('take', 'en', {
    example: 'It took up glucose.', cloze: { target: 'took' },
  });
  const rows = [
    target, row('went'), row('seen'), row('done'), row('glucose'), row('TOOK!'), row('went!'),
    row('take', 'en', { key: 'en:take-other' }), row('跑', 'zh'), row('$x+1$'),
    row('this is an unsuitable very long candidate sentence for cloze'),
  ];
  const card = compose(rows).find(item => item.key === target.key)!;
  expect(card.mode).toBe('cloze');
  expect(card.distractors).toHaveLength(3);
  const distractors = card.distractors ?? [];
  expect(distractors.every(item => ['went', 'seen', 'done'].includes(item))).toBe(true);
  expect(new Set(distractors.map(item => item.toLowerCase())).size).toBe(distractors.length);
  expect(compose(rows).find(item => item.key === target.key)?.distractors).toEqual(distractors);
});

it('MAN-563 中文与显式词形按实际挖空值取候选，不足时返回空候选而不凑数', () => {
  const zh = row('能量', 'zh', { example: '细胞吸收能量。', cloze: { target: '能量' } });
  const zhRows = [
    zh, row('吸收', 'zh'), row('释放', 'zh'), row('运输', 'zh'), row('energy', 'en'),
    row('这是一个不适合作为选项而且特别长的中文句子内容', 'zh'),
  ];
  const zhCard = compose(zhRows).find(item => item.key === zh.key)!;
  expect(zhCard.distractors).toEqual(expect.arrayContaining(['释放', '运输']));
  for (const banned of ['能量', '吸收', 'energy']) expect(zhCard.distractors).not.toContain(banned);
  expect(zhCard.distractors).not.toContain('这是一个不适合作为选项而且特别长的中文句子内容');
  const thin = row('take', 'en', { example: 'It took up glucose.', cloze: { target: 'took' } });
  const thinCard = compose([thin, row('glucose'), row('take', 'en', { key: 'en:take-other' })])
    .find(item => item.key === thin.key)!;
  expect(thinCard.distractors).toEqual([]);
});
