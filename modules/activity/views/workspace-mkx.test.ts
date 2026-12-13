import { expect, it } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { displayOf, projectSource, sourceSearchExcerpt, summary } from './workspace.ts';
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

it('projects only public fallback for textbook workspace search, block citations and learner previews', () => {
  const fallback = '速度差决定电流';
  const source = '<Stage><Circle cx={2} cy={2} r={1}/></Stage>';
  const text = ['```mkx fallback="回路面积变化"', source, '```'].join('\n');
  const fact: FactSnapshot = {
    ref: { id: factId('01ARZ3NDEKTSV4RRFFQ69G5F01'), learner: learnerId('01ARZ3NDEKTSV4RRFFQ69G5FAV'), rev: 1 as Revision },
    type: 'content.textbookPage', accessEpoch: '1' as Tick, purpose: ['storage'],
    value: { title: '双杆', blocks: [
      { id: 'lab', parentId: null, body: { kind: 'mkx', source, fallback } },
      { id: 'p', parentId: null, body: { kind: 'text', text } },
    ] },
  };
  expect(displayOf(fact.type, fact.value).excerpt).toBe('速度差决定电流 回路面积变化');
  const projection = projectSource(fact, { kind: 'whole' }, 'workspace')!;
  expect(sourceSearchExcerpt(fact, projection.content)).toBe('速度差决定电流 回路面积变化');
  expect(JSON.stringify(projection)).not.toContain('<Stage>');
  expect(projectSource(fact, { kind: 'block', blockId: 'lab' }, 'learner')?.content).toBe(fallback);
});
