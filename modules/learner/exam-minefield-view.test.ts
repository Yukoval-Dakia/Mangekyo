import { describe, expect, it } from 'vitest';
import type { FactId, Revision, Tick } from '@mangekyo/kernel';
import { evaluateClozeAnchorRecall, projectExamMinefieldCard } from './exam-minefield-view.ts';
import { projectTextbookMinefield } from './textbook-minefield-host.ts';

describe('Wave D-1 exam minefield compressed view & cloze anchor recall', () => {
  it('filters revoked/unauthorized mistakes and thought-pins while staying strictly read-only', () => {
    const view = projectExamMinefieldCard({
      conceptId: 'kc-1',
      title: '换元法求值域',
      signature: '含根号或复合二次式，换元先锁新元定义域',
      invariants: ['t >= 0 必须显式写出', '端值取等号需回代检验'],
      requiredPurpose: 'storage',
      revokedIds: new Set(['m-rev']),
      mistakes: [
        { id: 'm-ok', conceptId: 'kc-1', errorStage: 'modeling', summary: '漏写 t>=0 导致下界错误', occurredAt: '2026-11-27T08:00:00Z', purpose: ['storage'] },
        { id: 'm-rev', conceptId: 'kc-1', errorStage: 'execution', summary: '已撤权记录', occurredAt: '2026-11-28T08:00:00Z', purpose: ['storage'] },
        { id: 'm-unauth', conceptId: 'kc-1', errorStage: 'reading', summary: '无权限', occurredAt: '2026-11-28T09:00:00Z', purpose: ['research'] },
      ],
      thoughtPins: [
        { id: 'tp-1', conceptId: 'kc-1', quote: '配方法后为什么舍负根', confusionNote: '忽略开方非负性', createdAt: '2026-11-28T07:00:00Z', purpose: ['storage'] },
      ],
      anchors: [{ anchorId: 'a1', prompt: '令 t = √x 时必须写出的范围约束', canonicalAnswer: 't >= 0', acceptedVariants: ['t>=0'] }],
    });
    expect(view).toMatchObject({ readOnly: true, writesObserved: false, toggleMode: 'manual_only', excludedRevokedCount: 2, anchorCount: 1 });
    expect(view.pitfalls.map(p => p.sourceId)).toEqual(['tp-1', 'm-ok']);
  });

  it('denies observed eligibility when cloze answer was revealed before submit', () => {
    const anchor = { anchorId: 'a1', prompt: '约束', canonicalAnswer: 't >= 0', acceptedVariants: ['t>=0'] };
    expect(evaluateClozeAnchorRecall(anchor, 't>=0', { revealedBeforeSubmit: false })).toMatchObject({
      matched: true, evidenceEligibility: 'memory_discrimination_only', writesObserved: true,
    });
    expect(evaluateClozeAnchorRecall(anchor, 't>=0', { revealedBeforeSubmit: true })).toMatchObject({
      matched: true, evidenceEligibility: 'exposed_self_check_only', writesObserved: false,
    });
  });

  it('projects explicit-L0 textbook minefield pitfalls & deduplicated thought pins', async () => {
    const res = await projectTextbookMinefield({
      page: { id: 'p1', rev: 2, accessEpoch: '5', blocks: [{ id: 'b1' }] },
      blockEdges: ['e1' as FactId],
      explainsEdges: ['e1' as FactId],
      masteryPulse: { blocks: [{ concepts: [{ conceptId: 'c1', state: 'weak', anchor: { kind: 'recent-error', href: '/x' } }, { conceptId: 'c1', state: 'weak' }, { conceptId: 'c2', state: 'strong' }] }] },
      readBlockConceptIds: async () => ['c1' as FactId],
      readConceptFact: async id => ({ ref: { id, rev: 1 as Revision }, accessEpoch: '5' as Tick, value: { title: '换元定义域' } }),
      readThoughtPins: async ({ authorization }) => {
        expect(authorization).toBe('textbook-minefield-l0:p1:2');
        return [{ ref: { id: 'pin1', rev: 1 }, text: '注意 t>=0' }, { ref: { id: 'pin1', rev: 1 }, text: '注意 t>=0' }];
      },
      isUnavailable: () => false,
    });
    expect(res.pitfalls).toHaveLength(1);
    expect(res.pitfalls[0]?.title).toBe('换元定义域');
    expect(res.thoughtPins).toEqual([{ id: 'pin1', note: '注意 t>=0' }]);
  });
});
