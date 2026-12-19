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
  const questions: WorkbookAttempt['paper']['questions'] = [
    { id: 'photo-bad', kind: 'rubric', prompt: '照片判错', rubric: '步骤', rubricVersion: '1', explanation: null },
    { id: 'photo-part', kind: 'rubric', prompt: '照片部分', rubric: '步骤', rubricVersion: '1', explanation: null },
    { id: 'lit-null', kind: 'exact', prompt: '输 null', answers: ['42'], selfCheck: false, explanation: null },
    { id: 'num-zero', kind: 'numeric', prompt: '输零', answer: 1, tolerance: 0, unit: null, explanation: null },
    { id: 'mixed', kind: 'rubric', prompt: '图文混答', rubric: '步骤', rubricVersion: '1', explanation: null },
    { id: 'lit-photo', kind: 'exact', prompt: '字面照片', answers: ['42'], selfCheck: false, explanation: null },
    { id: 'blank', kind: 'rubric', prompt: '未作答', rubric: '步骤', rubricVersion: '1', explanation: null },
    { id: 'pending-photo', kind: 'rubric', prompt: '待评', rubric: '步骤', rubricVersion: '1', explanation: null },
  ];
  return {
    paperId: 'paper-1', requestId: 'req-1', submittedAt: '2026-01-01T00:00:00.000Z', gradingVersion: '1',
    paper: { title: '练习卷', materialId: null, savedAt: '2026-01-01T00:00:00.000Z', questions },
    questionAttachments: {
      'photo-bad': [{ originalId: photoId, rev: 1 as Revision }],
      'photo-part': [{ originalId: photoId, rev: 1 as Revision }],
      mixed: [{ originalId: otherPhotoId, rev: 1 as Revision }],
      'pending-photo': [{ originalId: photoId, rev: 1 as Revision }],
    },
    answers: {
      'photo-bad': null, 'photo-part': null, 'lit-null': 'null', 'num-zero': 0,
      mixed: '先移项', 'lit-photo': '照片作答', blank: null, 'pending-photo': null,
    },
    feedback: [
      { questionId: 'photo-bad', result: 'pending', answer: null, expected: rubricExp, explanation: null },
      { questionId: 'photo-part', result: 'pending', answer: null, expected: rubricExp, explanation: null },
      { questionId: 'lit-null', result: 'incorrect', answer: 'null', expected: exactExp, explanation: null },
      { questionId: 'num-zero', result: 'incorrect', answer: 0, expected: numExp, explanation: null },
      { questionId: 'mixed', result: 'pending', answer: '先移项', expected: rubricExp, explanation: null },
      { questionId: 'lit-photo', result: 'incorrect', answer: '照片作答', expected: exactExp, explanation: null },
      { questionId: 'blank', result: 'unanswered', answer: null, expected: rubricExp, explanation: null },
      { questionId: 'pending-photo', result: 'pending', answer: null, expected: rubricExp, explanation: null },
    ],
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
  expect(byId.get('lit-null')).toMatchObject({ answer: 'null' });
  expect(byId.get('lit-null')?.answerKind).toBeUndefined();
  expect(byId.get('num-zero')).toMatchObject({ answer: '0' });
  expect(byId.get('num-zero')?.answerKind).toBeUndefined();
  expect(byId.get('mixed')).toMatchObject({ answer: '先移项' });
  expect(byId.get('mixed')?.answerKind).toBeUndefined();
  expect(byId.get('lit-photo')).toMatchObject({ answer: '照片作答' });
  expect(byId.get('lit-photo')?.answerKind).toBeUndefined();
});

it('MAN-556 空附件列表或邻题附件不把空值误标为照片作答', () => {
  const attempt = makeAttempt();
  attempt.questionAttachments = { 'photo-bad': [], mixed: [{ originalId: photoId, rev: 1 as Revision }] };
  const [entry] = workbookMistakes(attempt, [grade('photo-bad', 'incorrect')], new Set());
  expect(entry?.answerKind).toBeUndefined();
});
