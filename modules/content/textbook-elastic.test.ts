import { expect, it } from 'vitest';
import { projectElasticTextbook } from './views/textbook-elastic.ts';

it('MAN-350 已稳概念保留最新亲笔口诀，与近期错因共存且不放宽普通痕迹的用途', () => {
  const asOf = '2026-12-14';
  const own = { kind: 'own_words', conceptId: 'c', purposes: ['storage'], text: '亲笔', occurredAt: '2026-01-02' } as const;
  const mistake = { ...own, kind: 'mistake', conceptId: 'd', text: '错因', occurredAt: '2026-12-13' } as const;
  const { blocks } = projectElasticTextbook({
    asOf, page: { title: '代数', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '移项' } }] },
    masteryByBlock: { b: [
      { conceptId: 'c', state: 'steady', consecutiveIndependentSteady: 3 }, { conceptId: 'd', state: 'fragile' },
    ] },
    sedimentsByBlock: { b: [
      { ...own, text: '旧', occurredAt: '2026-01-01' }, own, { ...own, conceptId: '别处', occurredAt: asOf },
      { ...own, purposes: ['storage', 'save-only'], occurredAt: asOf, text: '临时' },
      { ...mistake, purposes: ['learning'] }, { ...mistake, occurredAt: asOf, text: '仅存储' },
    ] },
  });
  expect(blocks[0]?.personalSediments).toMatchObject([{ text: '错因' }, { text: '亲笔', sourceLabel: '来自你的自留口诀' }]);
});
