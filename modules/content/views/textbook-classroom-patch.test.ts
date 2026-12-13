import { expect, it } from 'vitest';
import { factId, stableId, type Revision, type Tick } from '@mangekyo/kernel';
import { applyTextbookEdit } from '../facts/textbook/revision.ts';
import { applyClassroomDistillPatch, projectReflectionPins, type LearnerReflection } from './textbook-classroom-patch.ts';
import { parseReflectionDecision } from './asset-contract.ts';

const page = { title: '力学', blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: '系统受力' } }] } as const;
const source = {
  sourceId: factId(stableId('note')), sourceRev: 1 as Revision, accessEpoch: '0' as Tick, author: 'learner',
  purposes: ['teaching'], tombstoned: false, conceptId: factId(stableId('concept')), blockId: 'a',
  origin: 'workbook', questionLabel: '第 1 题', corrected: true, note: '我得先选系统。\n' + '外力总和为零 [条件]。'.repeat(10),
} as const satisfies LearnerReflection;
const decision = {
  kind: 'learner_reflection_pin', blockId: source.blockId, conceptId: source.conceptId, sourceId: source.sourceId,
  sourceRev: source.sourceRev, accessEpoch: source.accessEpoch, decision: 'accept',
} as const;

it('只展示两条有原话的静默 L2，去掉已手动钉入的句子', () => {
  const sources = ['外力', '内力', '系统'].map(note => ({ ...source, sourceId: factId(stableId(note)), note }));
  const { pending } = projectReflectionPins(page, [source, source, ...sources]);
  expect(pending).toHaveLength(2);
  expect(pending[0]).toMatchObject({ kind: decision.kind, level: 2, badgeCount: 0, thoughtPin: source.note, sticky: false });
  const manual = { ...page, blocks: [{ ...page.blocks[0], body: { kind: 'text' as const, text: '[pin:外力]' } }] };
  expect(projectReflectionPins(manual, sources).pending.map(item => item.thoughtPin)).toEqual(['内力', '系统']);
});

it('本人认领后保持原文且阻止静默覆写，拒绝按来源持久去重', () => {
  const next = applyTextbookEdit(page, parseReflectionDecision(decision));
  expect(JSON.stringify(next)).not.toContain('外力总和');
  expect(projectReflectionPins(next, [source])).toMatchObject({ pending: [], pinned: [{ sticky: true, thoughtPin: source.note }] });
  expect(applyClassroomDistillPatch({
    pageId: 'page', page: next, stickyBlockIds: [], nowIso: new Date().toISOString(),
    candidates: [{
      id: 'update', classroomId: 'c', kind: 'explanation', operation: 'replace', targetBlockId: 'a',
      body: { kind: 'text', text: '自动改写' }, summary: '改写段落',
    }],
  }).l1Applied).toEqual([]);
  const dismissed = applyTextbookEdit(page, { ...decision, decision: 'dismiss' });
  expect(projectReflectionPins(dismissed, [{ ...source, sourceRev: 2 as Revision }])).toEqual({ pending: [], pinned: [] });
  expect(() => parseReflectionDecision({ ...decision, thoughtPin: '伪造句' })).toThrow();
});

it('没有成功订正、明确顿悟、学习授权或有效来源时不投影，已认领的也随撤权消失', () => {
  const turn = { ...source, origin: 'companion', question: '原来要看外力', answer: '引文\n\n原来要看外力' } as const;
  expect(projectReflectionPins(page, [turn]).pending[0]?.thoughtPin).toBe(turn.question);
  const next = applyTextbookEdit(page, decision);
  for (const invalid of [
    { ...turn, answer: '我的问题' }, { ...turn, question: '原来是这样吗？', answer: '原来是这样吗？' },
    { ...turn, question: '帮我解题', answer: '帮我解题' }, { ...source, author: 'agent' }, { ...source, corrected: false },
    { ...source, note: '   ' }, { ...source, tombstoned: true }, { ...source, purposes: ['storage'] },
    ...['save_only', 'turn_only', 'ephemeral_24h'].map(p => ({ ...source, purposes: ['teaching', p] })),
  ]) {
    expect(projectReflectionPins(page, [invalid]).pending).toEqual([]);
    expect(projectReflectionPins(next, [invalid]).pinned).toEqual([]);
  }
  expect(projectReflectionPins(next, [{ ...source, accessEpoch: '1' as Tick }]).pinned).toEqual([]);
});
