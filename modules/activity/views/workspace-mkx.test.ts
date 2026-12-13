import { expect, it } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { sourceSearchExcerpt, summary } from './workspace.ts';
import { studyRecordType } from './turn-values.ts';

it('uses the entire fence before compacting or slicing a study record excerpt', () => {
  const text = ['前言', '```mkx fallback="相对速度决定电动势"', '<Stage>' + 'secret'.repeat(100) + '</Stage>', '```', '结论'].join('\n');
  const fact: FactSnapshot = {
    ref: { id: factId('01ARZ3NDEKTSV4RRFFQ69G5F01'), learner: learnerId('01ARZ3NDEKTSV4RRFFQ69G5FAV'), rev: 1 as Revision },
    type: studyRecordType, value: { title: '双杆', text }, accessEpoch: '1' as Tick, purpose: ['teaching'],
  };
  expect(sourceSearchExcerpt(fact, text)).toBe('前言 相对速度决定电动势 结论');
  expect(summary(text)).toBe('前言 相对速度决定电动势 结论');
});
