import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { workbookMistakes } from '../views/workbook.ts';
import type { WorkbookAttempt, WorkbookRubricAssessmentView } from '../views/workbook-values.ts';

const photoId = factId('01KFS4AAA00000000000000001');
const otherPhotoId = factId('01KFS4AAA00000000000000002');
const rubricExp = { kind: 'rubric' as const, rubric: '写出关键步骤', rubricVersion: '1' };
const exactExp = { kind: 'exact' as const, values: ['42'] };
const numExp = { kind: 'numeric' as const, value: 1, tolerance: 0, unit: null };

function makeAttempt(): WorkbookAttempt {
  const rubric = { kind: 'rubric', rubric: '步骤', rubricVersion: '1' } as const;
  const exact = { kind: 'exact' as const, answers: ['42'], selfCheck: false };
  const numeric = { kind: 'numeric' as const, answer: 1, tolerance: 0, unit: null };
  const rows = [
    ['photo-bad', '照片判错', rubric, null, 'pending', rubricExp],
    ['photo-part', '照片部分', rubric, null, 'pending', rubricExp],
    ['lit-null', '输 null', exact, 'null', 'incorrect', exactExp],
    ['num-zero', '输零', numeric, 0, 'incorrect', numExp],
    ['mixed', '图文混答', rubric, '先移项', 'pending', rubricExp],
    ['lit-photo', '字面照片', exact, '照片作答', 'incorrect', exactExp],
    ['blank', '未作答', rubric, null, 'unanswered', rubricExp],
    ['pending-photo', '待评', rubric, null, 'pending', rubricExp],
  ] as const;
  const questions = rows.map(([id, prompt, rule]) => ({ id, prompt, ...rule, explanation: null }));
  return {
    paperId: 'paper-1', requestId: 'req-1', submittedAt: '2026-01-01T00:00:00.000Z', gradingVersion: '1',
    paper: { title: '练习卷', materialId: null, savedAt: '2026-01-01T00:00:00.000Z', questions },
    questionAttachments: {
      'photo-bad': [{ originalId: photoId, rev: 1 as Revision }],
      'photo-part': [{ originalId: photoId, rev: 1 as Revision }],
      mixed: [{ originalId: otherPhotoId, rev: 1 as Revision }],
      'pending-photo': [{ originalId: photoId, rev: 1 as Revision }],
    },
    answers: Object.fromEntries(rows.map(([id, , , answer]) => [id, answer])),
    feedback: rows.map(([questionId, , , answer, result, expected]) =>
      ({ questionId, result, answer, expected, explanation: null })),
  };
}

function grade(questionId: string, verdict: 'incorrect' | 'partial'): WorkbookRubricAssessmentView {
  return {
    id: `g-${questionId}`, attemptId: 'att-1', paperId: 'paper-1', questionId, requestId: `r-${questionId}`,
    assessedAt: '2026-01-01T00:01:00.000Z', assessmentVersion: 'workbook-rubric-assessment-v1',
    rubricVersion: '1', rubric: '步骤', providerBaseUrl: 'http://127.0.0.1/v1',
    verdict, feedback: '还缺步骤', evidence: [], trace: [],
  };
}

it('MAN-556 按空值与同题位附件区分纯照片错题，保留字面 null、0 和图文混答', () => {
  const entries = workbookMistakes(
    makeAttempt(),
    [grade('photo-bad', 'incorrect'), grade('photo-part', 'partial'), grade('mixed', 'incorrect')],
    new Set(),
  );
  const byId = new Map(entries.map(item => [item.questionId, item]));
  expect([...byId.keys()]).toEqual(['photo-bad', 'photo-part', 'lit-null', 'num-zero', 'mixed', 'lit-photo']);
  for (const id of ['photo-bad', 'photo-part']) {
    expect(byId.get(id)).toMatchObject({ answer: '照片作答', answerKind: 'photo' });
    expect(JSON.stringify(byId.get(id))).not.toContain(photoId);
    expect(JSON.stringify(byId.get(id))).not.toContain('/api/materials/');
  }
  for (const [id, answer] of [
    ['lit-null', 'null'], ['num-zero', '0'], ['mixed', '先移项'], ['lit-photo', '照片作答'],
  ] as const) {
    expect(byId.get(id)).toMatchObject({ answer });
    expect(byId.get(id)?.answerKind).toBeUndefined();
  }
});

it('MAN-556 空附件列表或邻题附件不把空值误标为照片作答', () => {
  const attempt = makeAttempt();
  attempt.questionAttachments = { 'photo-bad': [], mixed: [{ originalId: photoId, rev: 1 as Revision }] };
  const [entry] = workbookMistakes(attempt, [grade('photo-bad', 'incorrect')], new Set());
  expect(entry?.answerKind).toBeUndefined();
});
