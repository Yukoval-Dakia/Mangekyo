import { expect, it } from 'vitest';
import { factId, stableId, type Revision } from '@mangekyo/kernel';
import {
  allocateQuoteBlockId, borrowedSlices, groundedSlice, quietShelfEntry, sourceInterrogationView,
} from './source-interrogation-view.ts';

const id = factId(stableId('source-147'));
const source = {
  id, title: '热学', text: '# 第一个定义\r\n\r\n温度不变。体积减半。\r\n\r\n## 附录\r\n单位表',
  grants: [{ purpose: ['storage', 'teaching'] }],
};

it('目录落在真实正文，保留原始换行偏移', () => {
  const view = sourceInterrogationView(source)!;
  expect(view.skimRoute).toEqual([
    { start: source.text.indexOf('温度'), heading: '第一个定义', label: '主干' },
    { start: source.text.indexOf('单位表'), heading: '附录', label: '细节查表' },
  ]);
  expect(view.paragraphs.map(({ start, end }) => source.text.slice(start, end)))
    .toEqual(['# 第一个定义', '温度不变。体积减半。', '## 附录', '单位表']);
});

it('按有效教材的具体借用位置计数，不重复计入同页依据，书架只返回次数和时间', () => {
  const basis = [{ id, rev: 1 as Revision, epoch: '0', type: 'activity.textMaterial' }];
  const block = (key: string) => ({ id: key, parentId: null, body: { kind: 'text' as const, text: key } });
  const page = { title: '教材', blocks: [block('intro'), block(`quote-${id}-a`), block(`quote-${id}-b`)], basis };
  const counts = borrowedSlices([
    page,
    { ...page, archived: true },
    { ...page, blocks: [block('legacy')] },
    { ...page, blocks: [block('intro')], retiredBlockIds: [`quote-${id}-a`] },
  ]);
  const date = '2025-01-01T10:00:00.000Z';
  expect(quietShelfEntry(id, counts, date)).toEqual({ borrowedSliceCount: 3, lastOpenedAt: date });
  expect(quietShelfEntry('another', counts, null)).toEqual({ borrowedSliceCount: 0, lastOpenedAt: null });
  const base = `quote-${id}-slice`;
  expect(allocateQuoteBlockId({ title: '教材', blocks: [block('intro')], retiredBlockIds: [base] }, base)).toBe(`${base}-2`);
  expect(allocateQuoteBlockId({ title: '教材', blocks: [block(`${base}-2`)], retiredBlockIds: [base] }, base)).toBeNull();
});

it('只允许连续逐字原话，拒绝断句拼接、改标点及错误位置', () => {
  const start = source.text.indexOf('温度');
  expect(groundedSlice(source, start, '温度不变。')?.body).toEqual({ kind: 'text', text: '温度不变。' });
  for (const quote of ['温度不变。体积减半。', '温度升高。', '温 度不变。', '体积减半。温度不变。', '温度不变！', ''])
    expect(groundedSlice(source, start, quote)).toBeNull();
  expect(groundedSlice(source, start + 1, '温度不变。')).toBeNull();
});

it('存储、仅保存、临时授权或原件和提取文本任一撤权均不投影', () => {
  for (const extra of [
    { purpose: ['storage'] }, { purpose: ['all'], purposePreset: 'save_only' }, { purpose: ['teaching', 'turn-only'] },
  ]) {
    const restricted = { ...source, grants: [...source.grants, extra] };
    expect(sourceInterrogationView(restricted)).toBeNull();
    expect(groundedSlice(restricted, source.text.indexOf('温度'), '温度不变。')).toBeNull();
  }
});
