import { factId, FactNotFoundError, learnerId, stableId, type CommandContext, type FactSnapshot } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import confirmIntake from './commands/confirm-intake-questions.ts';
import importDeck from './commands/import-vocab-deck.ts';
import updateDeck from './commands/update-vocab-deck.ts';
import chunk from './facts/vocab-chunk.ts';
import { parseTextbookBlockBody } from './views/asset-contract.ts';
import type { AssessmentCriterion } from './views/assessment.ts';
import { intakeQuestionId, IntakeQuestionConfirmConflict, materialType } from './views/intake-question-bank.ts';
import { evaluateNumericEquivalence, numericEquivalenceEvaluator } from './views/question-evaluators.ts';
import { applyClassroomDistillPatch, rollbackClassroomPatchL1 } from './views/textbook-classroom-patch.ts';
import type { TextbookBlock, TextbookPage } from './views/textbook-page.ts';

const block = (id: string, text: string, parentId: string | null = null): TextbookBlock => ({
  id, parentId, body: { kind: 'text', text },
});
const page: TextbookPage = { title: '教材', blocks: [block('intro', '原文'), block('end', '结束')] };
const explanation = {
  id: 'insert', classroomId: 'lesson', kind: 'explanation', targetBlockId: 'intro',
  operation: 'insert_after', body: block('ignored', '课堂补充').body, summary: '补充',
} as const;
const apply = (candidates: Parameters<typeof applyClassroomDistillPatch>[0]['candidates']) =>
  applyClassroomDistillPatch({ pageId: 'page', page, candidates, stickyBlockIds: [], nowIso: '2026-12-08T12:00:00Z' });

it.each([undefined, '  chosen  '])('records the actual inserted block id for %s and deduplicates rewrites', newBlockId => {
  const targetBlockId = newBlockId?.trim() ?? 'intro-distill-insert';
  const patched = apply([
    { ...explanation, ...(newBlockId === undefined ? {} : { newBlockId }) },
    { ...explanation, id: 'rewrite', operation: 'replace', targetBlockId },
  ]);
  expect(patched.l1Undo?.appliedBlockIds).toEqual([targetBlockId]);
});

it('undoes the classroom insertion and replacement while keeping subsequent learner edits', () => {
  const patched = apply([explanation, { ...explanation, id: 'replace', operation: 'replace' }]);
  const undoRecord = patched.l1Undo!;
  const learnerBlocks = [block('end', '学习者改写'), block('note', '学习者补充')];
  const head = { ...patched.page, blocks: [...patched.page.blocks.slice(0, 2), ...learnerBlocks] };
  expect(rollbackClassroomPatchL1({ page: head, undoRecord, undoToken: undoRecord.undoToken, nowIso: '2026-12-08T12:00:05Z' }))
    .toMatchObject({ ok: true, page: { blocks: [page.blocks[0], ...learnerBlocks] } });
});

it('rejects a changed inserted block or a learner block that now depends on it', () => {
  const patched = apply([explanation]);
  const undoRecord = patched.l1Undo!;
  const insertedId = 'intro-distill-insert';
  for (const blocks of [
    [page.blocks[0]!, block(insertedId, '学习者保留'), page.blocks[1]!],
    [...patched.page.blocks, block('note', '学习者补充', insertedId)],
  ]) {
    const head = { ...patched.page, blocks };
    expect(rollbackClassroomPatchL1({ page: head, undoRecord, undoToken: undoRecord.undoToken, nowIso: '2026-12-08T12:00:05Z' }))
      .toMatchObject({ ok: false });
  }
});

const learner = learnerId('01KFS4AAA00000000000000000');
const materialId = factId('01KFS4AAA00000000000000001');
const intakeId = factId(stableId('intake-document', materialId));
const ref = (id: FactSnapshot['ref']['id']) => ({ learner, id, rev: 1 as FactSnapshot['ref']['rev'] });
const snapshot = (id: FactSnapshot['ref']['id'], type: string, value: FactSnapshot['value']) => ({
  ref: ref(id), type, value, accessEpoch: '0' as FactSnapshot['accessEpoch'], purpose: ['storage'],
}) as FactSnapshot;
const originalQuestion = { draftId: 'draft-1', title: '原题', stem: '原题干' };

async function reconfirm(patch: Partial<typeof originalQuestion>, hasDiagram = false) {
  const questionId = await intakeQuestionId(materialId, originalQuestion.draftId);
  const facts = new Map([
    [materialId, snapshot(materialId, materialType, { title: '材料', text: '原文' })],
    [intakeId, snapshot(intakeId, 'activity.intakeDocument', {
      materialId, blindDrop: true, extraction: { drafts: { questions: hasDiagram
        ? [{ draftId: originalQuestion.draftId, diagramCropRef: { bbox: [10, 10, 400, 400] } }] : [] } },
    })],
    [questionId, snapshot(questionId, 'content.asset', {
      kind: 'question', title: originalQuestion.title, promptBlockId: 'prompt',
      basis: [{ id: materialId, rev: 1, epoch: '0', type: materialType }],
      blocks: [block('prompt', originalQuestion.stem)],
    })],
  ]);
  const ctx = { learner, read: { fact: async (id: typeof materialId) => {
    const fact = facts.get(id);
    if (!fact) throw new FactNotFoundError(id);
    return fact;
  } } } as unknown as CommandContext;
  const input = confirmIntake.schema.parse({
    confirmedByLearner: true, materialId, expectedMaterialRev: 1, items: [{ ...originalQuestion, ...patch }],
  });
  return confirmIntake.write(ctx, input, undefined);
}

it.each([[{ stem: '更正题干' }, false], [{ title: '更正标题' }, false], [{}, true]] as const)(
  'rejects reconfirmation when the stored question differs from %o (diagram: %s)', async (patch, hasDiagram) => {
    await expect(reconfirm(patch, hasDiagram)).rejects.toBeInstanceOf(IntakeQuestionConfirmConflict);
  },
);

it('accepts replay of an unchanged plain question', async () => {
  await expect(reconfirm({})).resolves.toEqual([]);
});

it('uses the spelling of a numeric string for the precision audit', () => {
  const criterion: AssessmentCriterion = {
    criterionId: 'result', inputs: [{ slotId: 'result', path: '' }], maximum: 1,
    source: { kind: 'product-rubric', ref: ref(materialId), path: '' }, missingEvidence: 'insufficient-evidence',
    evaluator: numericEquivalenceEvaluator, parameters: { expected: '1.50', tolerance: 0, significantFigures: 3 },
  };
  expect(evaluateNumericEquivalence(criterion, [{ kind: 'numeric', value: 1.50, unit: null }])).toMatchObject({
    earned: 1, grader_audit: { earned: 0, precisionMismatches: [{ field: 'significantFigures', expected: 3, actual: 2 }] },
  });
  expect(evaluateNumericEquivalence(criterion, [{ kind: 'numeric', value: '1.50', unit: null }])).toMatchObject({
    earned: 1, grader_audit: { earned: 1, precisionMismatches: [] },
  });
});

it('fails closed when interaction payload nests forbidden assessment_contract deeper than 24 levels (B4-01)', () => {
  let nested: Record<string, unknown> = { assessment_contract: { leak: true } };
  for (let i = 0; i < 26; i += 1) nested = { a: nested };
  expect(() => parseTextbookBlockBody({ kind: 'interaction', view: { payload: nested } })).toThrow();
});

it('checks imported vocabulary chunks against their fact schema and skips unchanged updates', async () => {
  const deckId = factId(stableId('deck', '1'));
  const entry = { head: 'orbit', gloss: '轨道', lang: 'en', tags: [], mediaKeys: [] };
  const draft = { deckId, title: '天文', lang: 'mixed', entries: [entry], media: [] };
  const input = importDeck.schema.parse(draft);
  expect(() => importDeck.schema.parse({ ...draft, entries: [] })).toThrow('导入词条');
  let current: FactSnapshot | undefined;
  const ctx = { learner, read: { fact: async () => {
    if (!current) throw new FactNotFoundError(deckId);
    return current;
  } } } as unknown as CommandContext;
  const [book, first] = await importDeck.write(ctx, input, undefined);
  if (book?.kind !== 'create' || first?.kind !== 'create') throw new Error('缺少词书或分片');
  expect(first.factType).toBe(chunk.type);
  expect(chunk.schema.parse(first.data)).toEqual({ deckId, index: 0, entries: [entry] });
  current = snapshot(deckId, book.factType, book.data);
  const update = (enabled: boolean) => updateDeck.write(ctx, updateDeck.schema.parse({ deckId, expectedRev: 1, enabled }), undefined);
  expect(await update(true)).toEqual([]);
  expect(await update(false)).toMatchObject([{ kind: 'correct', id: deckId, data: { title: draft.title, enabled: false } }]);
});
