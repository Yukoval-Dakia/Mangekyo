import {
  derivationId, factId, learnerId,
  type FactId, type FactSnapshot, type Json, type JsonObject, type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import questionVerification from '../derivers/question-verification.ts';
import type { QuestionExecution } from '../views/question-effects.ts';
import {
  questionVerificationEffectResult, settle, type QuestionVerificationEffectReceipt,
} from '../views/question-verification.ts';
import { bindFixtureVerifiers, localVerificationExecution, numericQuestion } from './fixtures/question.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const [id, materialId] = [factId('01KFS4AAA00000000000000001'), factId('01KFS4AAA00000000000000002')];
const ownerId = derivationId('01KFS4AAA00000000000000003'), rev = 1 as Revision, epoch = '5' as Tick;
const solution = { id: 'solution', parentId: null, body: { kind: 'text', text: 'SOLUTION SECRET' } };
const unused = async (): Promise<never> => { throw new Error('Unexpected read'); };
const fact = (target: FactId, type: string, value: Json, purpose: readonly string[] = ['teaching']): FactSnapshot => ({
  ref: { learner, id: target, rev }, type, value, purpose, accessEpoch: epoch,
});
const readFacts = (find: (target: FactId, options: Parameters<ReadContext['fact']>[1]) => FactSnapshot | undefined) => ({
  async fact<Value>(target: FactId, options: Parameters<ReadContext['fact']>[1]) {
    const snapshot = find(target, options);
    if (!snapshot) throw new Error('Unexpected fact');
    return snapshot as FactSnapshot<Value>;
  },
});
const assessment = numericQuestion('练习', '2 + 3 = ?', 'sum', { key: 'RUBRIC SECRET' }, []);
const [statement] = assessment.blocks;

async function plan(blocks: readonly JsonObject[] = [statement, solution], recheck = 0, material?: FactSnapshot) {
  const basis = material ? [{ id: material.ref.id, rev, epoch, type: material.type }] : [];
  const candidate = fact(id, 'content.asset', { ...assessment, basis, blocks });
  const read: ReadContext = { ...readFacts(target => target === id ? candidate : material), slot: unused, range: unused };
  const input = await questionVerification.gather({ learner, read, snapshotTick: epoch }, { id, rev, recheck });
  if (input.kind !== 'input') throw new Error('Expected verification input');
  return input;
}

it('matches unordered ledger receipts to the sealed owner, step, method, and full input', async () => {
  const raw = await plan();
  const executions = ['0', '1', '2', '3'].map(localVerificationExecution);
  const invocationIds = [0, 1, 2, 3].map(index => `01KFS4AAA0000000000000010${index}`);
  const seal = (executionAt: (index: number) => QuestionExecution, response: { invocationId?: string } = {}) => {
    const sealed = { id: ownerId, plan: bindFixtureVerifiers(raw, executionAt) };
    const receipts: QuestionVerificationEffectReceipt[] = sealed.plan.effects.map((request, index) => ({
      ownerId, request, state: 'done',
      result: questionVerificationEffectResult(invocationIds[index]!, {
        answerKey: '5', conditionKey: 'addition', reasoning: '2 + 3', eligible: true, ...response,
      }, executionAt(index)),
    }));
    return { sealed, receipts };
  };
  const { sealed, receipts } = seal(index => executions[index]!, { invocationId: 'untrusted-model-id' });
  const replay = JSON.parse(JSON.stringify([...receipts].reverse(), (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse()) : value,
  )) as typeof receipts;
  expect(settle(sealed, replay)).toMatchObject({ value: { status: 'ready', invocations: invocationIds } });
  const malformed = { ...sealed.plan, data: { ...sealed.plan.data, recheck: -1 } };
  expect(() => settle({ ...sealed, plan: malformed }, receipts)).toThrow('复验');
  const [first, ...rest] = receipts, needsReview = { value: { status: 'needs-review' } };
  for (const received of [
    [first!, ...rest.slice(1)], [first!, first!, ...rest.slice(1)],
    [{ ...first!, state: 'unknown' as const }, ...rest], [{ ...first!, result: rest[0]!.result! }, ...rest],
    [{ ...first!, ownerId: derivationId('01KFS4AAA00000000000000006') }, ...rest],
    [{ ...first!, request: { ...first!.request, label: 'question-contract-validation' } }, ...rest],
    [{ ...first!, result: { invocationId: invocationIds[0]!, result: { answerKey: '5' } } }, ...rest],
  ]) expect(settle(sealed, received)).toMatchObject(needsReview);
  const repeated = seal(() => executions[0]!);
  expect(settle(repeated.sealed, repeated.receipts)).toMatchObject(needsReview);
  for (const changed of [{ id: materialId }, { rev: 2 }, { accessEpoch: '6' }, { recheck: 1 }, { methodVersion: '1' }]) {
    const req = first!.request;
    const input = { ...req.input as object, verification: { ...sealed.plan.data, ...changed } };
    expect(settle(sealed, [{ ...first!, request: { ...req, input } }, ...rest])).toMatchObject(needsReview);
  }
});

it('projects only designated prompt and known shared material and blocks unclassified inputs', async () => {
  const material = fact(materialId, 'capture.source', { unit: { blocks: [
    { id: 'material', parentId: null, body: { kind: 'capture', layer: 'material', status: 'known', text: 'PUBLIC PASSAGE' } },
    { id: 'answer', parentId: null,
      body: { kind: 'capture', layer: 'reference-answer', status: 'known', text: 'SOURCE ANSWER SECRET' } },
  ] } });
  const shared = (blockId: string) => ({ id: 'shared', parentId: null,
    body: { kind: 'sharedMaterial', source: { fact: material.ref, type: material.type, anchor: { kind: 'block', blockId } } } });
  const safe = await plan([statement, solution, shared('material')], 0, material);
  const rawEffects = JSON.stringify(safe.effects);
  expect([rawEffects.includes('PUBLIC PASSAGE'), /SOLUTION SECRET|SOURCE ANSWER SECRET/.test(rawEffects)])
    .toEqual([true, false]);
  for (const request of safe.effects.slice(0, 3)) {
    expect([request.input, JSON.stringify(request).includes('RUBRIC SECRET')])
      .toMatchObject([{ prompt: '2 + 3 = ?' }, false]);
  }
  for (const block of [shared('answer'), shared('absent'),
    { id: 'interaction', parentId: null, body: { kind: 'interaction', view: { answer: 'INTERACTION SECRET' } } }]) {
    const blocked = await plan([statement, solution, block], 0, material);
    expect([blocked.effects, settle({ id: ownerId, plan: blocked }, [])])
      .toMatchObject([[], { value: { status: 'needs-review' } }]);
  }
});
