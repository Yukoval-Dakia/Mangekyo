import { expect, it } from 'vitest';
import type { Revision } from '@mangekyo/kernel';
import { gradedPaper, id } from './fixtures/workbook.ts';
import { workbookMistakes } from '../views/workbook.ts';
import type { WorkbookAttempt, WorkbookRubricAssessmentView } from '../views/workbook-values.ts';

const photoId = id(4), otherPhotoId = id(5);
const att = (originalId: typeof photoId) => [{ originalId, rev: 1 as Revision }];

function makeAttempt(): WorkbookAttempt {
  const rubric = { kind: 'rubric', rubric: '步骤', rubricVersion: 'rubric-v1' };
  const exact = { kind: 'exact', answers: ['42'] };
  const numeric = { kind: 'numeric', answer: 1, tolerance: 0 };
  const rows = [
    ['photo-bad', rubric, null], ['photo-part', rubric, null], ['lit-null', exact, 'null'],
    ['num-zero', numeric, '0'], ['mixed', rubric, '先移项'], ['lit-photo', exact, '照片作答'],
    ['empty', rubric, null], ['blank', rubric, null], ['pending-photo', rubric, null],
  ] as const;
  const questionAttachments = {
    'photo-bad': att(photoId), 'photo-part': att(photoId), mixed: att(otherPhotoId), 'pending-photo': att(photoId),
  };
  const { attempt } = gradedPaper(
    rows.map(([id, rule]) => ({ id, prompt: id, ...rule })),
    Object.fromEntries(rows.map(([id, , answer]) => [id, answer])),
    { questionAttachments, savedAt: '2026-01-01T00:00:00.000Z' },
  );
  // 历史卷允许空附件数组且仍待评，现行交卷不会生成该组合。
  const feedback = attempt.feedback.map(f => f.questionId === 'empty' ? { ...f, result: 'pending' as const } : f);
  return { ...attempt, feedback, questionAttachments: { ...questionAttachments, empty: [] } };
}

const grade = (questionId: string, verdict: 'incorrect' | 'partial' = 'incorrect'): WorkbookRubricAssessmentView => ({
  id: `g-${questionId}`, attemptId: 'att-1', paperId: id(1), questionId, requestId: `r-${questionId}`,
  assessedAt: '2026-01-01T00:01:00.000Z', assessmentVersion: 'workbook-rubric-assessment-v1',
  rubricVersion: 'rubric-v1', rubric: '步骤', providerBaseUrl: 'http://127.0.0.1/v1', verdict, feedback: '还缺步骤',
  evidence: [], trace: [],
});

it('MAN-556 按空值与同题位附件区分纯照片错题，保留字面 null、0 和图文混答', () => {
  const grades = [grade('photo-bad'), grade('photo-part', 'partial'), grade('mixed'), grade('empty')];
  const attempt = makeAttempt();
  expect(attempt.answers['num-zero']).toBe(0);
  const entries = workbookMistakes(attempt, grades, new Set());
  expect(JSON.stringify(entries)).not.toMatch(new RegExp(`${photoId}|${otherPhotoId}|/api/materials/`));
  const byId = new Map(entries.map(item => [item.questionId, item]));
  expect(entries.map(item => item.questionId)).toEqual([
    'photo-bad', 'photo-part', 'lit-null', 'num-zero', 'mixed', 'lit-photo', 'empty',
  ]);
  expect(byId.get('empty')?.answerKind).toBeUndefined();
  for (const id of ['photo-bad', 'photo-part']) {
    expect(byId.get(id)).toMatchObject({ answer: '照片作答', answerKind: 'photo' });
  }
  for (const [id, answer] of [
    ['lit-null', 'null'], ['num-zero', '0'], ['mixed', '先移项'], ['lit-photo', '照片作答'],
  ] as const) expect([byId.get(id)?.answer, byId.get(id)?.answerKind]).toEqual([answer, undefined]);
});
