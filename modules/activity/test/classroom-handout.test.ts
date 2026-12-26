import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { transitionClassroom } from '../commands/classroom/transition.ts';
import {
  buildHandoutFromDrafts, parseHandoutDocument, projectPublicHandout, type HandoutPatchOp,
} from '../views/classroom-handout.ts';
import { classroomProgress, seedClassroom } from '../views/classroom.ts';
import { classroomFact } from '../views/classroom-values.ts';
import { applyHandoutPatch, recordHandoutQuestionAnswer } from '../commands/classroom/handout.ts';
const turn = factId('01KFS4AAA00000000000000010');
const expected = '24 m 是制动距离。';

const card = {
  problemEye: '24 m', candidateOpenings: ['确认距离单位'], temptingDeadEnd: { trap: '时间', retreatSignal: '米' },
};
it.each([
  { answer: expected, card }, { answer: '24', card }, { answer: '24', card: null },
])('MAN-409 旧题专家卡仅作答后公开，文本参考不判分 %#', ({ answer, card }) => {
  const snapshot = { kind: 'short-answer', prompt: '说明结果的含义。', ...(card && { masterFirst30s: card }) };
  const doc = parseHandoutDocument({ version: 2, rev: 1, blocks: [{
    id: 'q', kind: 'question', title: 'Q', status: 'presented', frozenAtRev: 1, snapshot, gradingKey: { expected },
  }] });
  const pending = projectPublicHandout(doc).blocks[0];
  expect(pending).toMatchObject({ id: 'q', snapshot: { prompt: snapshot.prompt } });
  expect(pending).not.toHaveProperty('snapshot.masterFirst30s');
  expect(pending).not.toHaveProperty('gradingKey');
  const { block, handout } = recordHandoutQuestionAnswer(doc, 'q', {
    answer, submittedAt: '2026-03-01T00:00:00Z', submissionRef: { id: turn, rev: 1 as Revision },
  });
  expect(block).toMatchObject({ snapshot, answerState: { answer, expected, result: 'self-check' } });
  const answered = projectPublicHandout(handout).blocks[0];
  expect(answered).toMatchObject({ snapshot });
  if (!card) expect(answered).not.toHaveProperty('snapshot.masterFirst30s');
});

it('MAN-672 · 自带讲义与旧课堂都保留讲解内容并忽略非 ULID 的概念', () => {
  const block = { id: 'e', kind: 'explanation', title: '图', markdown: '图文', conceptId: 'mechanics.vt-graph' };
  const doc = buildHandoutFromDrafts([block], { presentFirst: true, source: 'caller' });
  expect(doc.blocks[0]).not.toHaveProperty('conceptId');
  const start = seedClassroom({ topic: 't', minutes: 15 }, turn, undefined, doc);
  const handout = { ...doc, blocks: [{ ...block, status: 'presented' }] };
  const restored = classroomFact({ ...start, handout }).handout!.blocks[0];
  expect(restored).toMatchObject({ id: 'e', markdown: block.markdown, status: 'presented' });
  expect(restored).not.toHaveProperty('conceptId');
});

it('MAN-426/672 · 讲义推进、跳过和结束均由块投影，旧课堂保留原进度', () => {
  const doc = buildHandoutFromDrafts(['a', 'b', 'c', 'd'].map(id => ({
    id, kind: 'explanation', title: id, markdown: id,
  })), { presentFirst: true });
  const start = seedClassroom({ topic: 't', minutes: 15 }, turn, undefined, doc);
  const next = transitionClassroom(start, 'advance', turn);
  expect(next.handout?.blocks[1]).toMatchObject({ status: 'presented', frozenAtRev: 2 });
  const skipped = transitionClassroom(classroomFact(next), 'skip', turn);
  expect(skipped.steps.map(s => s.status)).toEqual(['presented', 'skipped', 'active', 'pending']);
  const end = transitionClassroom(skipped, 'finish', turn);
  const archived = transitionClassroom(start, 'archive', turn);
  const passive = { op: 'present', targetBlockId: 'b', displayOnly: true } as const;
  const exposure = applyHandoutPatch(start.handout!, [passive], 'active');
  const visible = classroomFact({ ...start, handout: exposure.handout });
  expect(classroomProgress(visible)).toMatchObject({ started: false, completedBlocks: 0 });
  expect(classroomProgress(transitionClassroom(visible, 'advance', turn)).completedBlocks).toBe(1);
  expect(classroomProgress(transitionClassroom(end, 'archive', turn)).completedBlocks).toBe(2);
  expect([start, next, skipped, end, archived].map(s => classroomProgress(classroomFact(s)).completedBlocks))
    .toEqual([0, 1, 1, 2, 0]);
  const chat = { ...start, lastTurnId: factId('01KFS4AAA00000000000000011') };
  expect(classroomProgress(chat)).toMatchObject({ started: true, completedBlocks: 0 });
  expect(end.handout?.blocks.map(b => b.status)).toEqual(['presented', 'skipped', 'presented', 'skipped']);
  expect(classroomFact({ ...next, handout: doc }).steps).toEqual(next.steps);
  expect(classroomFact({ ...next, handout: undefined }).steps).toEqual(next.steps);
});

it('MAN-630 · 讲义 move/reorder/questionRef 严格冻结且失败零部分落盘', () => {
  const doc = parseHandoutDocument({
    version: 2, rev: 2, activeBlockId: 'b1',
    blocks: ['a', 'b', 'c', 'd'].map((markdown, i) => ({
      id: `b${i + 1}`, kind: 'explanation', title: String(i + 1), markdown,
      ...(i ? { status: 'unpresented' } : { status: 'presented', frozenAtRev: 1 }),
    })),
  });
  const moved = applyHandoutPatch(doc, [{ op: 'move', targetBlockId: 'b4', afterBlockId: 'b1' }], 'active');
  expect(moved.handout.blocks.map(b => b.id)).toEqual(['b1', 'b4', 'b2', 'b3']);
  const reordered = applyHandoutPatch(moved.handout, [{ op: 'reorder', blockIds: ['b3', 'b4'] }], 'active');
  expect(reordered.handout.blocks.map(b => b.id)).toEqual(['b1', 'b3', 'b2', 'b4']);
  const full = applyHandoutPatch(doc, [{ op: 'reorder', blockIds: ['b1', 'b4', 'b3', 'b2'] }], 'active');
  expect(full.handout.blocks.map(b => b.id)).toEqual(['b1', 'b4', 'b3', 'b2']);
  const badOps: HandoutPatchOp[][] = [
    [{ op: 'move', targetBlockId: 'b1', afterBlockId: 'b2' }],
    [{ op: 'reorder', blockIds: ['b2', 'b1', 'b3', 'b4'] }],
    [{ op: 'reorder', blockIds: ['b1', 'b2'] }],
    [{ op: 'move', targetBlockId: 'b4', afterBlockId: 'b1' }, { op: 'delete', targetBlockId: 'b1' }],
    [{ op: 'insert', afterBlockId: 'b1', questionRef: { id: 'q', rev: 1 },
      block: { kind: 'question', title: 'Q', snapshot: { kind: 'short-answer', prompt: 'x' } } }],
  ];
  const before = structuredClone(doc);
  for (const ops of badOps) {
    expect(() => applyHandoutPatch(doc, ops, 'active', { strictQuestionRef: true }), JSON.stringify(ops)).toThrow();
    expect(doc).toEqual(before);
  }
});
