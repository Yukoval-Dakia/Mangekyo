import { derivationId, factId, FactNotFoundError, learnerId, stableId, type CommandContext, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import { pageLayoutManifest } from './views/anchored-pdf.ts';
import correctIntake from './commands/intake-correction.ts';
import completeVision from './commands/intake-vision-completion.ts';
import appendPages from './commands/intake-append-pages.ts';
import retryVision from './commands/intake-vision-retry.ts';
import issuePaper from './commands/issue-paper.ts';
import { examPostmortem } from './views/exam-postmortem.ts';
import { projectIntakeQuestionCards } from './views/intake-question-cards.ts';
import { IntakeInputError, prepareIntakeCorrection, projectIntakeFacts } from './views/intake-operations.ts';
import { openIssuedPaper, paperIssuance, paperIssuanceType, projectNewPaper } from './views/paper.ts';
import { capturedPaperProcessRun } from './views/paper-process-intake.ts';
import type { PaperProcessPage } from './views/paper-process.ts';
import {
  completeVisionExtraction, intakeDocument, intakeFactType, materialType, pendingPageExtraction, pendingVisionExtraction,
  type IntakeDocument,
} from './views/intake-document.ts';
import { parseStructuredPaperOcr } from './views/vision-paper-ocr.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const materialId = factId('01KFS4AAA00000000000000001');
const intakeId = factId(stableId('intake-document', materialId));
const sha256 = 'a'.repeat(64);
const original = { name: '卷.pdf', mediaType: 'application/pdf', size: 4, sha256 } as const;
const makeFact = (id: typeof materialId, type: string, value: unknown, rev = 1) => ({
  ref: { learner, id, rev }, type, value, purpose: ['storage', 'teaching'], accessEpoch: '0',
}) as unknown as FactSnapshot;
const processPage = (page: number, items: PaperProcessPage['items'] = [], questions: PaperProcessPage['questions'] = []): PaperProcessPage => ({
  page, originalSha256: sha256, sha256: String(page).repeat(64), width: 100, height: 100, state: 'ready', items, questions,
});
const documentWith = (extraction: unknown) => intakeDocument({
  materialId, title: '卷', original, purposePreset: 'learning', requestedExtraction: 'vision_llm', extraction,
});
const extraction = completeVisionExtraction(parseStructuredPaperOcr({
  questions: [{ number: '1', questionType: 'calculation', stem: '题干', studentAnswer: { status: 'present', text: '机器识别' } }],
}), 2);
const pageExtraction = {
  page: 1, status: 'ready', method: 'vision_llm', text: '题干', error: null, warnings: [], questionCount: 1,
} as const;
const photo = { ...original, name: '卷.png', mediaType: 'image/png' };
const photoDocument = (data: unknown) => intakeDocument({
  ...documentWith(extraction), original: photo, extraction: data,
  originals: [{ ...photo, page: 1 }, { ...photo, page: 2, sha256: 'b'.repeat(64) }],
});

async function correct(document: IntakeDocument, expectedRev: number, text: string, draftId?: string) {
  const material = makeFact(materialId, materialType, { title: '卷', text: '机器正文' });
  const fact = makeFact(intakeId, intakeFactType, document, expectedRev);
  const ctx = { learner, read: { fact: async (id: typeof materialId) => id === materialId ? material : fact } };
  const input = correctIntake.schema.parse({ materialId, intakeId, expectedRev, text, draftId });
  const writes = await correctIntake.write(ctx as unknown as CommandContext, input, undefined);
  const intakeWrite = writes.find(write => write.kind === 'correct' && write.id === intakeId);
  if (intakeWrite?.kind !== 'correct') throw new Error('缺少交入更正');
  return intakeDocument(intakeWrite.data);
}

it.each(['pdf', 'photos'] as const)('keeps vision artifacts and corrected original answers after correcting %s text', async kind => {
  const document = kind === 'pdf' ? documentWith({ ...extraction, paperProcess: [processPage(2)] })
    : photoDocument({ ...extraction, pageExtractions: [pageExtraction, { ...pageExtraction, page: 2 }] });
  const answerCorrected = await correct(document, 1, '学习者原答', document.extraction.drafts!.questions[0]!.draftId);
  const corrected = (await correct(answerCorrected, 2, '手动更正文')).extraction;
  expect(corrected).toMatchObject({
    status: 'corrected', method: 'learner', pages: 2, text: '手动更正文', stage: 'ready',
    drafts: { questions: [{ studentAnswer: { status: 'present', text: '学习者原答', learnerCorrected: true } }] },
  });
  expect(corrected.paperProcess).toEqual(document.extraction.paperProcess);
  expect(corrected.pageExtractions).toEqual(document.extraction.pageExtractions);
});

it('keeps the completed page and its question when manual text supersedes a pending OCR retry', async () => {
  const drafts = extraction.drafts!;
  const pending = pendingVisionExtraction('extracting', {
    pageExtractions: [pageExtraction, pendingPageExtraction(2)],
    preservedDrafts: { ...drafts, questions: drafts.questions.map(question => ({ ...question, pageNumber: 1 })) },
  });
  const corrected = await correct(photoDocument(pending), 1, '手动更正文');
  expect(corrected.extraction).toMatchObject({ status: 'corrected', text: '手动更正文', stage: 'ready' });
  expect(corrected.extraction.drafts).toEqual(pending.drafts);
  expect(corrected.extraction.pageExtractions).toMatchObject([pageExtraction, { page: 2, status: 'failed' }]);
});

const lossItem = (index: number, number: string, points: number) => ({
  index, number, bbox: [0, 0, 50, 50], result: 'incorrect', observedLoss: { kind: 'partial_credit', points },
} as const);

it('counts a cross-page deduction once and retains distinct same-page items with repeated labels', () => {
  const document = documentWith({ ...extraction, paperProcess: [
    processPage(1, [lossItem(1, '１', 2), lossItem(2, '(1)', 3), lossItem(4, '(1)', 4)]),
    processPage(2, [lossItem(7, '1', 2)], [{ index: 7, number: '1', steps: [], audits: [] }]),
  ] });
  const run = capturedPaperProcessRun(document, makeFact(intakeId, intakeFactType, document));
  const pages = run.pages.map(({ process }) => process);
  expect(run.expected).toEqual([1, 2, 3]);
  expect(pages[1]?.items?.[0]?.index).toBe(pages[0]?.items?.[0]?.index);
  expect(pages[1]?.questions[0]?.index).toBe(pages[0]?.items?.[0]?.index);
  const report = examPostmortem({ pages, expected: run.expected, complete: run.complete, assessments: [] });
  expect(report.layers.find(layer => layer.kind === 'partial_credit')).toMatchObject({ points: 9 });
});

it('retains the selected questions’ materials when reopening an earlier anchored page grouping', async () => {
  const workbook = makeFact(intakeId, 'activity.workbookPaper', { title: '卷', questions: ['q1', 'q2', 'q3'].map(id => ({
    id, prompt: `题干 ${id}`, sharedMaterials: [{
      source: { id: materialId, rev: 1, epoch: '0', type: materialType }, pieces: [{ blockId: id, text: `材料 ${id}` }],
    }],
  })) });
  const facts = new Map([[intakeId, workbook], [materialId, makeFact(materialId, materialType, { title: '材料', text: '原文' })]]);
  const read = { fact: async (id: typeof materialId) => facts.get(id)! } as unknown as ReadContext;
  const input = paperIssuance({ source: workbook.ref, epoch: '0', layout: { pdf: 'anchored-pdf-v1', lines: 40, columns: 40 } });
  const projected = await projectNewPaper(read, input);
  const [first, second, third] = projected.pages;
  const pdfSnapshot = await pageLayoutManifest({
    issuanceId: projected.issuanceId, paperRev: 1, title: '卷',
    pages: [{ number: 1, pieces: [...first!.pieces, ...second!.pieces] }, { number: 2, pieces: third!.pieces }],
  });
  facts.set(projected.issuanceId, makeFact(projected.issuanceId, paperIssuanceType, {
    ...input, edition: 'anchored-print-content-v1', pdfSnapshot,
  }));
  const printed = await openIssuedPaper(read, projected.issuanceId);
  expect(printed.pages.map(page => page.pieces.map(piece => piece.text))).toEqual([
    ['材料 q1', '题干 q1', '材料 q2', '题干 q2'], ['材料 q3', '题干 q3'],
  ]);
});

it('recognizes full-width Chinese question marks as unclear and rejects an invalid materialId (B4-02/03)', () => {
  const ocr = parseStructuredPaperOcr({
    questions: [{ number: '1', questionType: 'calculation', stem: '求合力', studentAnswer: { status: 'present', text: '（？？？）' } }],
  });
  expect(ocr.questions[0]?.studentAnswer?.status).toBe('unclear');
  expect(() =>
    prepareIntakeCorrection(
      { requestId: 'req-12345678', materialId: 'bad-id', expectedRev: 1, text: '修正' },
      id => id,
    ),
  ).toThrowError(IntakeInputError);
});

it('rejects a pinned issuance dispatched without an authorized extraction reader with the missing-reader reason', async () => {
  const source = makeFact(materialId, 'capture.source', {});
  const input = paperIssuance({
    source: { id: materialId, rev: 1 }, epoch: '0', layout: { lines: 60, columns: 80 },
    extraction: { derivationId: derivationId(stableId('man219', 'slot')), sourceRev: 1, modelMethod: 'fixture-v1' },
  });
  const read = {
    fact: async (id: typeof materialId) => {
      if (id === materialId) return source;
      throw new FactNotFoundError('missing');
    },
  } as unknown as ReadContext;
  await expect(issuePaper.write({ learner, read } as CommandContext, input, undefined)).rejects.toMatchObject({
    reason: 'missing-reader', message: '分层发卷需要经过授权的抽取读入口。',
  });
});

it('projects the saved title, current permission and retry pages alongside the same question draft', () => {
  const doc = photoDocument({ ...extraction, pageExtractions: [pageExtraction, {
    ...pageExtraction, page: 2, status: 'failed', questionCount: 0, text: '', error: '未识别',
  }] });
  const material = { title: '归档卷', text: '原件' };
  const view = projectIntakeFacts(materialId, material, doc, 3, ['storage']);
  expect(view).toMatchObject({
    title: '归档卷', revision: 3, backgroundResearch: 'private', retryableVisionPages: [2], canRetryVision: true,
  });
  expect(view.questionCards).toEqual(projectIntakeQuestionCards(doc));
  expect(view.questionCards).toMatchObject([{ draftId: view.drafts!.questions[0]!.draftId, stem: '题干' }]);
  expect(() => projectIntakeFacts(intakeId, material, doc, 3, ['all'])).toThrow('不匹配');
});

it('更正原答 D 到 B 同步更新材料和题卡，保留原始识别内容并拒绝旧版本覆盖', async () => {
  const vision = completeVisionExtraction(parseStructuredPaperOcr({
    questions: [{ number: '1', questionType: 'calculation', stem: '题干', studentAnswer: { status: 'present', text: 'D' } }],
  }), 1);
  const old = documentWith(vision);
  const draftId = projectIntakeQuestionCards(old)[0]!.draftId;
  const material = makeFact(materialId, materialType, { title: '卷', text: '机器正文' }, 4);
  let current = makeFact(intakeId, intakeFactType, old, 2);
  const read = { fact: async (id: typeof materialId) => id === materialId ? material : current };
  const ctx = { learner, read } as unknown as CommandContext;
  const edit = correctIntake.schema.parse({ materialId, intakeId, expectedRev: 2, draftId, text: 'B' });
  const [preview, updated] = await correctIntake.write(ctx, edit, undefined);
  expect(preview).toMatchObject({ kind: 'correct', id: materialId, expectedRev: 4, data: { text: expect.stringContaining('第 1 题：B') } });
  if (updated?.kind !== 'correct') throw new Error('缺少更正的交入记录');
  expect(updated).toMatchObject({ id: intakeId, expectedRev: 2 });
  const next = intakeDocument(updated.data);
  expect(projectIntakeQuestionCards(old)[0]?.studentAnswer.text).toBe('D');
  expect(projectIntakeQuestionCards(next)[0]?.studentAnswer).toMatchObject({ text: 'B', learnerCorrected: true });
  expect(next.extraction.text).toBe(old.extraction.text);
  current = makeFact(intakeId, intakeFactType, next, 3);
  await expect(correctIntake.write(ctx, edit, undefined)).rejects.toThrow('原文版本已经变更');
  const late = completeVision.schema.parse({ intakeId, expectedRev: 2, expectedMaterialRev: 4, extraction: vision });
  await expect(completeVision.write(ctx, late, undefined)).resolves.toEqual([]);
});

it('续拍把旧单页题卡归到第一页，重试第二页时保留本人更正并拒绝覆盖第一页', async () => {
  const single = intakeDocument({ ...documentWith(extraction), original: photo });
  const corrected = await correct(single, 1, 'B', extraction.drafts!.questions[0]!.draftId);
  let current = makeFact(intakeId, intakeFactType, corrected, 2);
  const material = makeFact(materialId, materialType, { title: '卷', text: '原文' }, 2);
  const read = { fact: async (id: typeof materialId) => id === materialId ? material : current };
  const ctx = { learner, read } as unknown as CommandContext;
  const target = { materialId, intakeId, expectedRev: 2, expectedMaterialRev: 2 };
  const append = appendPages.schema.parse({ ...target, pages: [{ ...photo, sha256: 'b'.repeat(64) }] });
  const [, appended] = await appendPages.write(ctx, append, undefined);
  if (appended?.kind !== 'correct') throw new Error('未续拍');
  const next = intakeDocument(appended.data);
  const expected = { pageNumber: 1, index: 1, studentAnswer: { text: 'B', learnerCorrected: true } };
  expect(next.extraction.drafts?.questions).toMatchObject([expected]);
  const failed = { ...pendingPageExtraction(2), status: 'failed', error: '未成功' };
  const partial = { ...extraction, status: 'partial', drafts: next.extraction.drafts, pageExtractions: [pageExtraction, failed] };
  current = makeFact(intakeId, intakeFactType, intakeDocument({ ...next, extraction: partial }), 3);
  const retry = retryVision.schema.parse({ ...target, expectedRev: 3 });
  const [, retried] = await retryVision.write(ctx, retry, undefined);
  if (retried?.kind !== 'correct') throw new Error('未重试');
  const result = intakeDocument(retried.data).extraction;
  expect(result.drafts?.questions).toMatchObject([expected]);
  expect(result.pageExtractions).toMatchObject([pageExtraction, pendingPageExtraction(2)]);
  await expect(retryVision.write(ctx, { ...retry, pages: [1] }, undefined)).rejects.toThrow('已由你更正原答');
});
