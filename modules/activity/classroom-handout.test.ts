import { describe, expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { buildDegradedHandoutBlocks } from './views/classroom.ts';
import {
  applyHandoutPatch,
  markHandoutQuestionHelpExposed,
  presentHandoutBlock,
  recordHandoutQuestionAnswer,
} from './commands/classroom/handout.ts';
import {
  buildClassroomHelpExposure,
  buildFallbackHandout,
  buildHandoutFromDrafts,
  classroomPaperId,
  composeClassroomChatPrompt,
  parseHandoutDocument,
  projectHandoutStatus,
  unansweredHandoutQuestions,
} from './views/classroom-handout.ts';

describe('classroom-handout P0 guards', () => {
  it('MAN-289 recognizes both legacy draft templates without treating every old handout as a draft', () => {
    const selfCheck = buildHandoutFromDrafts(buildDegradedHandoutBlocks('惯性'), { presentFirst: true });
    const { source: _source, ...outline } = buildFallbackHandout('惯性');
    for (const legacy of [selfCheck, outline]) {
      expect(projectHandoutStatus(parseHandoutDocument(legacy))).toEqual({
        handoutSource: 'fallback', handoutDegraded: true, handoutReady: false,
      });
    }
    const formal = buildHandoutFromDrafts([{ kind: 'explanation', title: '惯性', markdown: '先看冰球。' }]);
    expect(projectHandoutStatus(parseHandoutDocument(formal))).toEqual({ handoutDegraded: false, handoutReady: true });
    expect(projectHandoutStatus()).toEqual({ handoutDegraded: false, handoutReady: false });
  });

  it('advances unpresented explanation blocks via present op and freezes them', () => {
    const doc = buildHandoutFromDrafts(
      [
        { id: 'e1', kind: 'explanation', title: '直觉画面', markdown: '段落 1' },
        { id: 'e2', kind: 'explanation', title: '关键推导', markdown: '段落 2' },
        { id: 'e3', kind: 'explanation', title: '常见反例', markdown: '段落 3' },
      ],
      { presentFirst: true },
    );

    expect(doc.blocks.map(b => b.status)).toEqual(['presented', 'unpresented', 'unpresented']);

    const step2 = presentHandoutBlock(doc, 'e2');
    expect(step2.changed).toBe(true);
    expect(step2.handout.blocks[1]?.status).toBe('presented');
    expect(step2.handout.blocks[1]?.frozenAtRev).toBe(2);

    // Idempotent repeat present leaves handout rev unchanged
    const idem = presentHandoutBlock(step2.handout, 'e2');
    expect(idem.changed).toBe(false);
    expect(idem.handout.rev).toBe(step2.handout.rev);

    // Frozen block cannot be replaced/deleted by AI patch
    expect(() => applyHandoutPatch(step2.handout, [{ op: 'delete', targetBlockId: 'e2' }], 'active')).toThrow('冻结');

    // Batch present via applyHandoutPatch advances remaining block cleanly
    const batch = applyHandoutPatch(step2.handout, [{ op: 'present', targetBlockId: 'e3' }], 'active');
    expect(batch.changedBlockIds).toEqual(['e3']);
    expect(batch.handout.blocks[2]?.status).toBe('presented');
  });

  it('preserves helpExposed across answer recording and builds helpExposure payload', () => {
    const classroomId = factId('01J00000000000000000000010');
    const bankQuestionId = factId('01J00000000000000000000011');
    const doc = buildHandoutFromDrafts(
      [
        { id: 'e1', kind: 'explanation', title: '概念', markdown: '说明' },
        {
          id: 'q1',
          kind: 'question',
          title: '临界角计算',
          questionRef: { id: bankQuestionId, rev: 1 as Revision, source: 'iqdb' },
          snapshot: { prompt: 'n=2 时 sin C = ?', kind: 'short-answer' },
          gradingKey: { expected: '0.5', explanation: 'sin C = 1/n = 0.5' },
        },
        {
          id: 'q2',
          kind: 'question',
          title: '独立检验',
          snapshot: { prompt: 'n=4 时 sin C = ?', kind: 'short-answer' },
          gradingKey: { expected: '0.25', explanation: 'sin C = 1/4' },
        },
      ],
      { presentFirst: true },
    );

    expect(unansweredHandoutQuestions(doc).map(b => b.id)).toEqual(['q1', 'q2']);
    expect(composeClassroomChatPrompt(doc, '给答案', 'q1', { sealed: true })).toContain('防剧透护栏');

    // Mark q1 helpExposed during chat before answering
    const exposed = markHandoutQuestionHelpExposed(doc, 'q1');
    expect(exposed.changed).toBe(true);
    const subRef = { id: factId('01J00000000000000000000012'), rev: 1 as Revision };

    const helped = recordHandoutQuestionAnswer(exposed.handout, 'q1', {
      answer: '0.5',
      submissionRef: subRef,
      submittedAt: '2026-12-07T15:00:00.000Z',
    });
    expect(helped.block.helpExposed).toBe(true);
    expect(helped.block.answerState?.result).toBe('correct');
    const exposureEvent = buildClassroomHelpExposure({
      classroomId,
      classroomRev: 1 as Revision,
      block: helped.block,
    });
    expect(exposureEvent.kind).toBe('displayed');
    if (exposureEvent.kind === 'displayed') {
      expect(exposureEvent.mount.activityId).toBe(classroomPaperId(classroomId, 'q1'));
      expect(exposureEvent.alsoAppliesTo.map(i => i.itemId)).toContain(bankQuestionId);
    }

    const indep = recordHandoutQuestionAnswer(helped.handout, 'q2', {
      answer: '0.25',
      submissionRef: subRef,
      submittedAt: '2026-12-07T15:01:00.000Z',
    });
    expect(indep.block.helpExposed).toBeUndefined();
    expect(indep.block.answerState?.result).toBe('correct');
  });
});
