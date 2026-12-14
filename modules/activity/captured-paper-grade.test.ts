import { derivationId, FactNotFoundError, factId, learnerId, stableId, type FactId, type FactSnapshot, type Json, type ReadContext, type Revision, type Tick } from '@mangekyo/kernel';
import { completeVisionExtraction, intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import { intakeQuestionId } from '@mangekyo/module-content/views/intake-question-bank';
import { questionVerificationKey, questionVerificationType } from '@mangekyo/module-content/views/question-release';
import { questionStateId, questionStateType } from '@mangekyo/module-content/views/question-state';
import { expect, it } from 'vitest';
import capturedPaperGrade from './derivers/captured-paper-grade.ts';
import { readCapturedPaperGrades } from './views/captured-paper-grade.ts';
import { capturedPaperPlanning } from './views/today-values.ts';

async function capturedPaperFixture() {
  const learner = learnerId(stableId('paper-unit-learner')), materialId = factId(stableId('paper-unit-material'));
  const documentId = factId(stableId('paper-unit-document')), rev = 1 as Revision, epoch = '1' as Tick;
  const prompt = 'What is 3 times 4?';
  const extraction = (answer: string) => completeVisionExtraction({
    version: 'vision-paper-ocr-v1', paperTitle: null, subject: null, pageNote: null, freeformText: null, warnings: [],
    questions: [1, 2, 3].map(index => ({
      index, number: String(index), questionType: 'calculation', stem: index === 1 ? prompt : 'Other prompt ' + index, options: [],
      studentAnswer: { status: 'present', text: index === 1 ? answer : '14' },
      redInk: { verdict: 'wrong', correction: '12', marks: [], score: null }, unclearSegments: [],
    })),
  });
  const before = extraction('14'), questionId = await intakeQuestionId(materialId, before.drafts!.questions[0]!.draftId);
  const stateId = await questionStateId(questionId);
  const row = (id: FactId, type: string, value: Json, version = rev): FactSnapshot =>
    ({ ref: { learner, id, rev: version }, type, value, purpose: ['storage', 'teaching'], accessEpoch: epoch });
  const material = row(materialId, materialType, { title: '卷面', text: prompt, savedAt: '2026-12-01T00:00:00Z' });
  const question = row(questionId, 'content.asset', {
    kind: 'question', title: '乘法', promptBlockId: 'prompt',
    basis: [{ id: materialId, rev, epoch, type: materialType }],
    blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: prompt } }],
    response_schema: [{ slotId: 'answer', schemaVersion: '1', fields: [{ kind: 'numeric', path: '' }] }],
    assessment_contract: [{ criterionId: 'product', inputs: [{ slotId: 'answer', path: '' }], maximum: 1,
      missingEvidence: 'insufficient-evidence', evaluator: { id: 'frozen-value-match', version: '1' }, parameters: { value: 12 } }],
  });
  const state = row(stateId, questionStateType, { questionId, restrictions: [], recheck: 0, last: null });
  const key = questionVerificationKey({ id: questionId, rev, recheck: 0 });
  const executions = ['a', 'b', 'c', 'd'].map(hex => ({
    kind: 'local_wasm', moduleDigest: hex.repeat(64), executableDigest: hex.repeat(64), feeMicroUsd: 0,
  }));
  function read(answer: string, version: Revision, accessEpoch: Tick | null = epoch): ReadContext {
    const doc = row(documentId, intakeFactType, {
      materialId, title: '卷面', original: { name: 'page.png', mediaType: 'image/png', sha256: 'e'.repeat(64), size: 1 },
      requestedExtraction: 'vision_llm', purposePreset: 'learning', extraction: extraction(answer),
    }, version);
    return {
      async fact<Value = Json>(id: FactId) {
        const fact = [doc, material, question, state].find(candidate => candidate.ref.id === id);
        if (!fact) throw new FactNotFoundError(id);
        return fact as FactSnapshot<Value>;
      },
      async slot<Value>(ref: Parameters<ReadContext['slot']>[0]) {
        expect(ref).toEqual({ learner, type: questionVerificationType, key });
        if (accessEpoch === null) throw new FactNotFoundError(questionId);
        return { slot: ref, id: derivationId(stableId('paper-unit-verification')), outcome: {
          kind: 'value', value: { status: 'ready', basis: { id: questionId, rev, recheck: 0, accessEpoch, methodVersion: '4' }, executions } as Value,
        } };
      },
      range: async () => { throw new Error('No range requested'); },
    };
  }
  return { read, material, documentId, rev };
}

it('reuses a current independently verified frozen rubric and waits when its witness changes', async () => {
  const { read, documentId, rev } = await capturedPaperFixture();
  expect((await readCapturedPaperGrades(read('14', rev), documentId)).items).toMatchObject([{ verdict: 'incorrect', basis: 'verified-question' }]);
  const current = await readCapturedPaperGrades(read('12', 2 as Revision), documentId);
  expect(current).toMatchObject({ intake: { id: documentId, rev: 2 }, items: [{ verdict: 'correct', basis: 'verified-question' }] });
  expect((await readCapturedPaperGrades(read('12', 2 as Revision, '0' as Tick), documentId)).items).toEqual([]);
  expect((await readCapturedPaperGrades(read('12', 2 as Revision, null), documentId)).items).toEqual([]);
});

it('keeps unverified red marks alongside the verified review and removes only the confirmed correct item', async () => {
  const { read, material, documentId, rev } = await capturedPaperFixture();
  const plan = async (answer: string, epoch?: null) => {
    const ctx = read(answer, rev, epoch);
    return capturedPaperPlanning([material, await ctx.fact(documentId, { mode: 'following' })], ctx);
  };
  expect((await plan('14')).pending).toMatchObject([{ minutes: 9, reason: '第 1 题核验判错。第 2、3 题有原卷红笔标记，待核对。' }]);
  expect((await plan('12')).pending).toMatchObject([{ minutes: 6, reason: '第 2、3 题有原卷红笔标记，待核对。' }]);
  expect((await plan('12', null)).freshSources).toMatchObject([{ redPenErrorCount: 3 }]);
});

it('MAN-340 拍卷回练遵守材料、交入和题目关联概念的暂缓，不从新材料回流', async () => {
  const { read, material, documentId, rev } = await capturedPaperFixture();
  const ctx = read('14', rev);
  const document = await ctx.fact(documentId, { mode: 'following' });
  const drafts = intakeDocument(document.value).extraction.drafts!.questions;
  const links = new Map(await Promise.all(drafts.map(async ({ draftId }, index) => {
    const question = await intakeQuestionId(material.ref.id, draftId);
    const concepts = index === 0 ? ['a'] : ['a', 'b'];
    return [question, concepts.map(targetId => ({ direction: 'out' as const, relation: 'targets_concept', targetId }))] as const;
  })));
  const plan = (...held: string[]) => capturedPaperPlanning([material, document], ctx, new Set(held), links);
  for (const target of [material.ref.id, documentId]) expect(await plan(target)).toEqual({ pending: [], freshSources: [] });
  expect((await plan('a')).pending).toMatchObject([{ minutes: 6, reason: '第 2、3 题有原卷红笔标记，待核对。' }]);
  expect(await plan('a', 'b')).toEqual({ pending: [], freshSources: [] });
});

it('拍卷判分的注册推导与即时投影在核验有效、代次变化和撤权时一致', async () => {
  const { read, material, documentId, rev } = await capturedPaperFixture();
  const { learner } = material.ref;
  for (const epoch of ['1' as Tick, '0' as Tick, null]) {
    const reader = read('12', rev, epoch);
    const plan = await capturedPaperGrade.gather({ learner, read: reader, snapshotTick: '1' as Tick }, { documentId });
    if (plan.kind !== 'input') throw new Error('判分没有生成可复验输入');
    expect(plan.effects).toEqual([]);
    const projected = await readCapturedPaperGrades(reader, documentId);
    expect(await capturedPaperGrade.derive(plan.data)).toEqual({ kind: 'value', value: projected });
    expect(projected.items).toHaveLength(epoch === '1' ? 1 : 0);
  }
  expect((await readCapturedPaperGrades(read('12', rev), documentId, new Set())).items).toEqual([]);
});
