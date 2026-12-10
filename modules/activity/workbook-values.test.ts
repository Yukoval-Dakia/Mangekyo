import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { evaluateBankCriterion, frozenWorkbookSubmission } from './views/question-assessment.ts';
import { detectWorkbookAttachmentMimeType, WorkbookAttachmentMediaError } from './views/workbook-attachments.ts';
import { gradeWorkbook, workbookAttempt, workbookAttemptRequest, workbookDraft, workbookPaper, workbookQuestionsView, workbookRubricGradingVersion } from './views/workbook-values.ts';

it('unwraps single-slot structured trace rows and evaluates kind=trace in multi-scheme-best', () => {
  const ref = { id: factId('01KFS4AAA00000000000000020'), rev: 1 as Revision };
  const item = {
    itemId: 'q1',
    slots: [{ slotId: 'trace', schemaVersion: '1', fields: [{ path: '', kind: 'trace' as const }] }],
    criteria: [{
      criterionId: 'c1', evaluator: { id: 'multi-scheme-best', version: '1' }, maximum: 4,
      source: { kind: 'product-rubric' as const, ref }, missingEvidence: 'insufficient-evidence' as const,
      inputs: [{ slotId: 'trace', path: '' }],
      parameters: { schemes: [{ schemeId: 's1', weight: 1, match: 'all', answers: [{ kind: 'trace', steps: [{ step: '设未知数', value: 'x' }, { step: '解方程', value: '2' }] }] }] },
    }],
  };
  const wrapped = JSON.stringify([{ slotId: 'trace', path: '', value: { kind: 'trace', steps: [{ step: '设未知数', value: 'x' }, { step: '解方程', value: '2' }] } }]);
  const submission = frozenWorkbookSubmission({ releaseRef: ref, items: [item] }, ref, { q1: wrapped });
  expect(evaluateBankCriterion(item, item.criteria[0]!, submission)).toMatchObject({ state: 'scored', earned: 4 });
});

it('keeps the written numeric spelling through grading while strict numbers stay numbers', () => {
  const paper = workbookPaper({ ...workbookDraft({ title: '数字卷', questions: [{ id: 'q1', kind: 'numeric', prompt: '写出 1.5', answer: 1.5, tolerance: 0 }] }), savedAt: '2026-12-05T00:00:00.000Z' });
  expect(gradeWorkbook(paper, { q1: '1.500' })).toMatchObject({ answers: { q1: '1.500' }, feedback: [{ result: 'correct', answer: '1.500' }] });
  expect(gradeWorkbook(paper, { q1: '2.40×10^-2' }).feedback[0]).toMatchObject({ result: 'incorrect', answer: '2.40×10^-2' });
  expect(gradeWorkbook(paper, { q1: '1.5' }).answers).toEqual({ q1: 1.5 });
  expect(() => gradeWorkbook(paper, { q1: '1.5 m' })).toThrow('需要一个数字');
});

it('retains a pinned question alongside a copied question through paper readback', () => {
  const sourceQuestionRef = { id: '01KFS4AAA00000000000000001', rev: 2 };
  const copy = { kind: 'exact', prompt: '求均速。', answers: ['45'] };
  const draft = workbookDraft({ title: '均速', questions: [{ ...copy, sourceQuestionRef }, copy] });
  const paper = workbookPaper({ ...draft, savedAt: '2026-11-19T00:00:00.000Z' });
  const [pinned, independent] = workbookQuestionsView(paper);
  expect(pinned?.sourceQuestionRef).toEqual(sourceQuestionRef);
  expect(independent).not.toHaveProperty('sourceQuestionRef');
});

it('detects PNG/JPEG/WebP magic bytes and validates attachment-backed submissions', () => {
  expect(detectWorkbookAttachmentMimeType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
  expect(detectWorkbookAttachmentMimeType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
  expect(detectWorkbookAttachmentMimeType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0, 0x57, 0x45, 0x50, 0x50]))).toBe('image/webp');
  expect(() => detectWorkbookAttachmentMimeType(new Uint8Array([0x25, 0x50, 0x44, 0x46]), 'image/png')).toThrow(WorkbookAttachmentMediaError);
  const paperId = factId('01KFS4AAA00000000000000010'), originalId = factId('01KFS4AAA00000000000000011');
  const paper = workbookPaper({ ...workbookDraft({ title: '拍照卷', questions: [{ kind: 'rubric', prompt: '证明', rubric: '关键步' }] }), savedAt: '2026-11-19T00:00:00.000Z' });
  const req = workbookAttemptRequest({ requestId: 'req-attach-01', answers: { q1: null }, questionAttachments: { q1: [{ originalId, rev: 1 }] } }, { paperId, submittedAt: '2026-11-19T00:01:00.000Z' });
  const graded = gradeWorkbook(paper, req.answers, req.questionAttachments);
  expect(graded.feedback[0]?.result).toBe('pending');
  const stored = workbookAttempt({ paperId, requestId: req.requestId, submittedAt: req.submittedAt, gradingVersion: workbookRubricGradingVersion, paper, answers: graded.answers, questionAttachments: req.questionAttachments, basis: [{ id: originalId, rev: 1 as Revision, epoch: '0' }], feedback: graded.feedback });
  expect(stored.questionAttachments?.q1).toEqual([{ originalId, rev: 1 }]);
  expect(() => workbookAttempt({ ...stored, basis: undefined })).toThrow('依据');
});

it('preserves deduplicated question conceptIds through draft, stored paper, and view', () => {
  const c1 = factId('01KFS4AAA00000000000000031'), c2 = factId('01KFS4AAA00000000000000032');
  const draft = workbookDraft({
    title: '概念绑定卷',
    questions: [
      { id: 'q1', kind: 'exact', prompt: '求导', answers: ['2x'], conceptIds: [c1, c2, c1] },
      { id: 'q2', kind: 'numeric', prompt: '算值', answer: 4, tolerance: 0, conceptIds: [c2] },
    ],
  });
  const paper = workbookPaper({ ...draft, savedAt: '2026-11-20T00:00:00.000Z' });
  expect(paper.questions[0]?.conceptIds).toEqual([c1, c2]);
  expect(paper.questions[1]?.conceptIds).toEqual([c2]);
  expect(workbookQuestionsView(paper).map(q => q.conceptIds)).toEqual([[c1, c2], [c2]]);
  expect(() => workbookDraft({ title: '错ID', questions: [{ kind: 'exact', prompt: 'x', answers: ['1'], conceptIds: ['bad-id'] }] })).toThrow('知识点标识无效');
});
