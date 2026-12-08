import { describe, expect, it } from 'vitest';
import { factId, type FactId, type Revision, type Tick } from '@mangekyo/kernel';
import { projectTextbookMinefield } from './textbook-minefield.ts';

describe('MAN-55 projectTextbookMinefield decaying state + real mistake crystals', () => {
  const cDecaying = factId('01ARZ3NDEKTSV4RRFFQ69G5M01');
  const cSteady = factId('01ARZ3NDEKTSV4RRFFQ69G5M02');
  const cFragile = factId('01ARZ3NDEKTSV4RRFFQ69G5M03');
  const crystal1 = factId('01ARZ3NDEKTSV4RRFFQ69G5C01');
  const crystal2 = factId('01ARZ3NDEKTSV4RRFFQ69G5C02');

  const titles: Record<string, string> = {
    [cDecaying]: '动量守恒条件',
    [cSteady]: '完全非弹性碰撞',
    [cFragile]: '临界角全反射',
  };

  it('surfaces decaying concepts, wires real mistakeCrystals, and extracts inline thought pins', async () => {
    const out = await projectTextbookMinefield({
      page: {
        id: '01ARZ3NDEKTSV4RRFFQ69G5P01',
        rev: 3,
        accessEpoch: '2',
        blocks: [
          { id: 'b1', body: { kind: 'text', text: '[pin:先判合外力再列动量守恒] 动量守恒推导' } },
          { id: 'b2', body: { kind: 'text', text: '全反射条件说明' } },
        ],
      },
      masteryPulse: {
        blocks: [
          {
            blockId: 'b1',
            concepts: [
              { conceptId: cDecaying, state: 'decaying' },
              { conceptId: cSteady, state: 'steady' },
            ],
          },
          {
            blockId: 'b2',
            concepts: [{ conceptId: cFragile, state: 'fragile' }],
          },
        ],
      },
      blockEdges: [factId('01ARZ3NDEKTSV4RRFFQ69G5E01')],
      explainsEdges: [],
      readBlockConceptIds: async blockId => (blockId === 'b1' ? [cDecaying, cSteady] : [cFragile]),
      readConceptFact: async (conceptId: FactId) => ({
        ref: { id: conceptId, rev: 1 as Revision },
        accessEpoch: '1' as Tick,
        value: { title: titles[conceptId] ?? conceptId },
      }),
      readThoughtPins: async () => [],
      readMistakeCrystals: async conceptIds => {
        expect(conceptIds).toEqual(expect.arrayContaining([cDecaying, cSteady, cFragile]));
        return [
          { id: crystal1, conceptId: cDecaying, rule: '总把内力误算为外力导致动量守恒判错。', sourceCount: 4 },
          { id: crystal2, conceptId: cSteady, rule: '碰撞末态共速漏乘总质量 (m1+m2)。', sourceCount: 3 },
        ];
      },
      isUnavailable: () => false,
    });

    expect(out.pitfalls).toEqual([
      { id: cDecaying, title: '动量守恒条件', detail: '总把内力误算为外力导致动量守恒判错。' },
      { id: cFragile, title: '临界角全反射', detail: '当前处于薄弱/易波动区间，建议先做一次原位抽背。' },
      { id: crystal2, title: '完全非弹性碰撞', detail: '碰撞末态共速漏乘总质量 (m1+m2)。' },
    ]);
    expect(out.mistakeCrystals).toEqual([
      {
        id: crystal1,
        conceptId: cDecaying,
        conceptTitle: '动量守恒条件',
        rule: '总把内力误算为外力导致动量守恒判错。',
        sourceCount: 4,
      },
      {
        id: crystal2,
        conceptId: cSteady,
        conceptTitle: '完全非弹性碰撞',
        rule: '碰撞末态共速漏乘总质量 (m1+m2)。',
        sourceCount: 3,
      },
    ]);
    expect(out.thoughtPins).toEqual([{ id: 'block-pin-b1', note: '先判合外力再列动量守恒' }]);
  });

  it('uses decaying fallback detail when no mistake crystal exists', async () => {
    const out = await projectTextbookMinefield({
      page: { id: '01ARZ3NDEKTSV4RRFFQ69G5P02', rev: 1, accessEpoch: '1', blocks: [{ id: 'b1' }] },
      masteryPulse: { blocks: [{ blockId: 'b1', concepts: [{ conceptId: cDecaying, state: 'decaying' }] }] },
      blockEdges: [],
      explainsEdges: [],
      readBlockConceptIds: async () => [],
      readConceptFact: async id => ({ ref: { id, rev: 1 as Revision }, accessEpoch: '1' as Tick, value: { title: '动量守恒条件' } }),
      readThoughtPins: async () => [],
      isUnavailable: () => false,
    });
    expect(out.pitfalls).toEqual([
      { id: cDecaying, title: '动量守恒条件', detail: '临近遗忘阈值，考前建议先做一次原位抽背巩固。' },
    ]);
    expect(out.mistakeCrystals).toEqual([]);
  });
});
