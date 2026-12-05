import { expect, it } from 'vitest';
import type { PaperProcessPage } from '@mangekyo/module-capture/facts/intake-document';
import { examPostmortem } from './exam-postmortem.ts';

type Item = NonNullable<PaperProcessPage['items']>[number];
function item(index: number, result: Item['result'], observedLoss?: Item['observedLoss']): Item {
  return { index, number: String(index), bbox: [10, 10, 30, 40], result, ...(observedLoss ? { observedLoss } : {}) };
}
function page(items: readonly Item[]): PaperProcessPage {
  return { page: 1, sha256: 'b'.repeat(64), width: 800, height: 1000, state: 'ready', questions: [], items };
}

it('reports only observed losses in the four layers and caps next-exam contracts at two', () => {
  const report = examPostmortem({ complete: true, assessments: [], pages: [page([
    item(1, 'incorrect', { kind: 'quick_recovery', points: 2 }), item(2, 'incorrect', { kind: 'partial_credit', points: 3 }),
    item(3, 'incorrect', { kind: 'concept', points: 4 }), item(4, 'incorrect', { kind: 'strategic_release', points: 1 }),
    item(5, 'blank', { kind: 'strategic_release', points: 9 }), item(6, 'blank'), item(7, 'blank'),
  ])], tailReason: 'no_time' });
  expect(report.layers.map(layer => layer.points)).toEqual([2, 3, 4, 1]);
  expect(report.tailItems).toEqual([5, 6, 7]);
  expect(report.contracts.map(contract => contract.id)).toEqual(['time', 'concept']);
});

it('waits for a verified blank tail and reconciles the prior exam only once the next is complete', () => {
  const previous = [{ id: 'concept' as const, text: '列出定理条件' }];
  const input = { pages: [page([item(3, 'blank'), item(4, 'blank')])], expected: [1, 2, 3, 4, 5], assessments: [], previous };
  expect(examPostmortem({ ...input, complete: false })).toMatchObject({ tailItems: [], reconciled: [], contracts: [] });
  expect(examPostmortem({ ...input, complete: true })).toMatchObject({ tailItems: [], reconciled: [
    { id: 'concept', state: 'no_matching_record' },
  ] });
});

it('recognizes recurring evidence below the cutoff for new exam contracts', () => {
  const before = examPostmortem({ complete: true, assessments: [], pages: [page([
    item(1, 'incorrect', { kind: 'quick_recovery', points: 1 }),
  ])] });
  const after = examPostmortem({ complete: true, assessments: [], previous: before.contracts, pages: [page([
    item(1, 'incorrect', { kind: 'concept', points: 5 }),
    item(2, 'incorrect', { kind: 'partial_credit', points: 3 }),
    item(3, 'incorrect', { kind: 'quick_recovery', points: 1 }),
  ])] });
  expect(after.contracts.map(contract => contract.id)).toEqual(['concept', 'partial_credit']);
  expect(after.reconciled).toMatchObject([{ id: 'quick_recovery', state: 'recurs' }]);
});
