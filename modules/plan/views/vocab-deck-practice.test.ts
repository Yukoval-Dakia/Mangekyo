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
  const target = row('take', 'en', { example: 'It took up glucose.', cloze: { target: 'took' } });
  const rows = [
    target, row('went'), row('seen'), row('done'), row('glucose'), row('TOOK!'), row('went!'),
    row('take', 'en', { key: 'en:take-other' }), row('跑', 'zh'), row('$x+1$'),
    row('this is an unsuitable very long candidate sentence for cloze'),
  ];
  const card = compose(rows).find(item => item.key === target.key)!, distractors = card.distractors ?? [];
  expect([
    card.mode, distractors.length, distractors.every(item => ['went', 'seen', 'done'].includes(item)),
    new Set(distractors.map(item => item.toLowerCase())).size,
    compose(rows).find(item => item.key === target.key)?.distractors,
  ]).toEqual(['cloze', 3, true, distractors.length, distractors]);
});

it('MAN-563 中文与显式词形按实际挖空值取候选，不足时返回空候选而不凑数', () => {
  const zh = row('能量', 'zh', { example: '细胞吸收能量。', cloze: { target: '能量' } });
  const longText = '这是一个不适合作为选项而且特别长的中文句子内容';
  const zhRows = [zh, row('吸收', 'zh'), row('释放', 'zh'), row('运输', 'zh'), row('energy', 'en'), row(longText, 'zh')];
  const zhCard = compose(zhRows).find(item => item.key === zh.key)!;
  expect(zhCard.distractors).toEqual(expect.arrayContaining(['释放', '运输']));
  for (const banned of ['能量', '吸收', 'energy', longText]) expect(zhCard.distractors).not.toContain(banned);
  const thin = row('take', 'en', { example: 'It took up glucose.', cloze: { target: 'took' } });
  const thinCard = compose([thin, row('glucose'), row('take', 'en', { key: 'en:take-other' })])
    .find(item => item.key === thin.key)!;
  expect(thinCard.distractors).toEqual([]);
});

it('MAN-620 背诵模式只由可核卡型决定，长词问句与多行公式不误切问答', () => {
  const items = [
    ['antidisestablishmentarianism', 'en', '长词', 'vocab'], ['Quo vadis?', 'en', '问句', 'vocab'],
    ['欧拉恒等式', 'zh', '$e^{i\\pi}+1=0$\n$=0$', 'vocab'], ['牛顿第二定律', 'zh', '$F=ma$', 'formula'],
  ] as const;
  const rows = [...items.map(([h, l, gloss, kind]) => row(h, l, { gloss, kind })), row('a'), row('b'), row('c')];
  expect(compose(rows).slice(0, 4).map(c => c.mode)).toEqual(['recognize', 'recognize', 'recognize', 'recall']);
});
