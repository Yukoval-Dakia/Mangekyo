import { expect } from 'vitest'; import { commandId, derivationId, eraseOriginal, factId, listLiveFactRows, readSlotDerivations, storeSettledValue, undoCommand, type Db, type FactId } from '@mangekyo/kernel/host-api';
import { knowledgeEdgeEvidenceType } from '@mangekyo/module-content/views/knowledge-edge';
import { modelCompetitionDeriver, modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { misconceptionPatternId, misconceptionPatternType } from '@mangekyo/module-learner/views/misconception-pattern';
import { misconceptionStateDeriver, misconceptionStateType } from '@mangekyo/module-learner/views/misconception-state';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { syncMisconceptionStates } from '../../core/misconception-state.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { seedStudioFact, simpleQuestionAsset, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { readMisconceptionPitfallContext, readMisconceptions } from '../misconceptions.ts';
import { decideMisconceptionPatternProposal, submitMisconceptionPatternCommand } from '../misconception-patterns.ts';
import { openRelationReview } from '../organizer-relations.ts'; import { verifyTurnUses } from '../current-learning-object.ts';
const id = (key: string) => factId(stableId('MAN-644', key));
const propose = (db: Db, type: string, requestId: string, payload: object, purpose = 'storage') => submitMisconceptionPatternCommand(db, { type: type as never, requestId, payload: payload as never, purpose: purpose as never });

async function fixture(db: Db) {
  const [activity, companion, learner] = await loadStudioTestModules('activity', 'companion', 'learner');
  const workbook = openWorkbook(db, activity), host = studioHost(db), concept = id('concept');
  const run = host.boundHandler([activity, companion, learner], createStudioCommandHooks(), undefined, { verifyTurnUses });
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, concept, 'content.asset', { kind: 'concept', title: '一元一次方程', blocks: [], basis: [] }, ['storage', 'teaching'])));
  const paper = await workbook.save({ requestId: 'paper-644', title: '练习', questions: [{ kind: 'exact', prompt: '2+2=', answers: ['4'], selfCheck: false, conceptIds: [concept] }] });
  const item = paper.questions[0]!.id, submit = async (key: string) => factId((await workbook.submit(paper.id, { requestId: key, answers: { [item]: '3' } })).attempts[0]!.id);
  const pointers = () => host.snapshot(tx => listLiveFactRows(tx, { types: [misconceptionType] })); const patterns = () => host.snapshot(tx => listLiveFactRows(tx, { types: [misconceptionPatternType] }));
  const states = (keys: string[]) => host.snapshot(tx => readSlotDerivations(tx, { slotTypes: [misconceptionStateType], slotKeys: keys, derivers: [misconceptionStateDeriver], lifecycles: ['effective'], currentOnly: true, onlyLive: true }));
  const read = (includeResolved = false) => host.snapshot(async tx => (await readMisconceptions(tx, () => true, undefined, { purpose: 'teaching', includeResolved })).items);
  const publish = async (attempt: string, state: 'resolved' | 'relapsed') => {
    const fact = await host.snapshot(tx => host.read(tx, 'storage').fact(factId(attempt), { mode: 'following' }));
    const inputs = [{ kind: 'fact' as const, id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, mode: 'following' as const }];
    const output = { state: 'observed', camouflage_zone: false, low_load_passes: 1, high_load_passes: state === 'resolved' ? 1 : 0,
      relapse_state: state === 'resolved' ? 'inhibited_under_load' : 'suppressed_low_load', ...(state === 'relapsed' ? { reason: 'relapsed_under_load' } : {}),
      evidence_refs: [{ id: factId(attempt), rev: fact.ref.rev }], competing_models: [{ model_id: 'unclassified', label: '未归类错因',
        sprt_state: state === 'resolved' ? 'unsupported' : 'dominant', log_likelihood_ratio: state === 'resolved' ? -2.2 : 2.2, evidence_count: 1 }] };
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      const prev = (await readSlotDerivations(tx, { slotTypes: [modelCompetitionType], slotKeys: [concept], derivers: [modelCompetitionDeriver], lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1 }))[0];
      await storeSettledValue(tx, tick, { kind: 'publish', previous: prev ? derivationId(prev.id) : null, slotType: modelCompetitionType, key: concept,
        id: derivationId(stableId('competition', concept, state)), deriver: modelCompetitionDeriver, scope: { conceptId: concept }, value: output as never,
        manifest: { version: 1, learner: studioLearner, purpose: 'storage', gatherTick: tick, inputs } }, { onSlotChanged: async () => {} });
      await syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [concept] });
    }));
  };
  return { host, run, workbook, paper, item, concept, submit, pointers, patterns, states, read, publish };
}

studioPgTest('MAN-644 模式身份、状态槽位、错因生命周期与永久删除', async db => {
  const f = await fixture(db), a1 = await f.submit('attempt-644-a1'), patterns = await f.patterns();
  expect(await f.pointers()).toHaveLength(1);
  expect(patterns).toMatchObject([{ currentRev: 1, data: { conceptId: f.concept, patternKey: 'unclassified', sourceRefs: [{ id: a1, rev: 1 }] } }]);
  const pattern = factId(patterns[0]!.id);
  expect((await f.states([pattern]))[0]?.value).toMatchObject({ kind: 'value', value: { patternId: pattern, conceptId: f.concept, status: 'active', confirmed: true, support: [{ id: a1, rev: 1, accessEpoch: '0', itemId: f.item, kind: 'workbook', direction: 'support' }] } });
  await f.run({ requestId: 'duplicate-644', type: 'learner.appendMisconception', purpose: 'storage', input: { id: a1, rev: 1, accessEpoch: '0' } });
  expect(await f.pointers()).toHaveLength(1); expect(await f.patterns()).toHaveLength(1);
  await f.workbook.setTeaching(f.paper.id, a1, { paperRev: 1, attemptRev: 1, enabled: true });
  expect((await f.patterns())[0]).toMatchObject({ currentRev: 2, data: { sourceRefs: [{ id: a1, rev: 1 }] } });
  expect((await f.read())[0]?.value).toMatchObject({ patternId: pattern, status: 'active', support: [{ id: a1, rev: 2, accessEpoch: '1' }] });
  await f.workbook.correct(f.paper.id, a1, { attemptRev: 2, itemId: f.item, answer: '4', purpose: 'teaching' }, '0');
  await f.run({ requestId: 'rebut', type: 'learner.declareCognitiveRebuttal', purpose: 'storage', input: { id: id('rebuttal'), teach: true, data: { kind: 'execution_slip', conceptId: f.concept, targetSubmissionId: a1, declaredAt: new Date().toISOString() } } });
  const contradicted = (await f.read())[0]!;
  expect(contradicted.value.support).toHaveLength(1);
  expect(contradicted.value.contradiction).toMatchObject([{ origin: 'activity.workbookCorrection', direction: 'contradict' }, { id: id('rebuttal'), origin: 'learner.cognitiveRebuttal', direction: 'contradict' }]);
  await f.publish(a1, 'resolved');
  expect((await f.states([pattern]))[0]?.value).toMatchObject({ value: { status: 'resolved', competition: { loadStatus: 'inhibited_under_load' } } }); expect(await f.read()).toEqual([]);
  expect((await f.read(true))[0]?.value.state).toMatchObject({ status: 'resolved', competition: { loadStatus: 'inhibited_under_load' } });
  await f.publish(a1, 'relapsed');
  expect((await f.read())[0]?.value.state).toMatchObject({ status: 'relapsed', competition: { loadStatus: 'relapsed_under_load' } });
  const erase = (actor: 'learner' | 'companion', confirmed: boolean) => eraseOriginal(db, f.host.scope, { actor, confirmed, requestId: commandId(id('erase-644')), root: a1, expectedRev: 2 }, async () => ({ ids: [a1], commandTypes: [], hasObject: false }), async () => {});
  await expect(erase('companion', true)).rejects.toMatchObject({ status: 403 }); await expect(erase('learner', false)).rejects.toMatchObject({ status: 403 });
  expect((await erase('learner', true)).stages.accessBlocked).toBe(true); expect(await f.read()).toEqual([]); expect(await f.states([pattern])).toEqual([]);
  expect(await f.host.snapshot(tx => readMisconceptionPitfallContext(tx, () => true, { purpose: 'teaching' }))).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 语义合并、撤回与暂缓边界', async db => {
  const f = await fixture(db), a1 = await f.submit('attempt-644-b1'); await f.workbook.setTeaching(f.paper.id, a1, { paperRev: 1, attemptRev: 1, enabled: true });
  const baseId = factId((await f.patterns())[0]!.id), customId = misconceptionPatternId(f.concept, 'tag:careless');
  const ref = [{ id: a1, rev: 2, accessEpoch: '1', origin: 'activity.workbookAttempt', itemId: f.item }];
  const define = (suffix: string) => propose(db, 'learner.defineMisconceptionPattern', 'define-644-' + suffix, { id: customId, conceptId: f.concept, patternKey: 'tag:careless', sourceRefs: ref, purpose: 'storage' });
  const rejected = await define('reject'); expect(rejected.state).toBe('proposed'); expect((await decideMisconceptionPatternProposal(db, rejected.proposals[0]!, 'reject')).state).toBe('rejected'); expect(await f.patterns()).toHaveLength(1); const defined = await define('accept'); expect((await decideMisconceptionPatternProposal(db, defined.proposals[0]!, 'accept')).wrote).toHaveLength(1); expect(await f.patterns()).toHaveLength(2);
  const merge = await propose(db, 'learner.mergeMisconceptionPattern', 'merge-644', { id: customId, expectedRev: 1, into: baseId, targetRev: 2 }); expect(merge.state).toBe('proposed'); expect((await f.patterns()).find(row => row.id === customId)?.data).toMatchObject({ mergedIntoId: null });
  await decideMisconceptionPatternProposal(db, merge.proposals[0]!, 'accept'); expect((await f.patterns()).find(row => row.id === customId)?.data).toMatchObject({ mergedIntoId: baseId });
  expect(await f.states([customId])).toEqual([]); expect((await f.states([baseId]))[0]?.value).toMatchObject({ value: { patternId: baseId, confirmed: true } });
  const hold = (target: string, held: boolean) => f.run({ requestId: `hold-644-${target}-${held}`, type: 'companion.setMemoryHold', purpose: 'storage', input: { target, held } });
  await hold(a1, true); expect(await f.read()).toEqual([]); expect((await f.states([baseId]))[0]?.value).toMatchObject({ value: { support: [] } }); await hold(a1, false); expect(await f.read()).toHaveLength(1);
  await hold(baseId, true); expect(await f.read()).toEqual([]); expect(await f.states([baseId])).toEqual([]); await hold(baseId, false);
  const withdraw = await propose(db, 'learner.withdrawMisconceptionPattern', 'withdraw-644', { id: baseId, expectedRev: 2 }); expect(withdraw.state).toBe('proposed'); expect(await f.read()).toHaveLength(1); await decideMisconceptionPatternProposal(db, withdraw.proposals[0]!, 'accept');
  expect((await f.patterns()).find(row => row.id === baseId)?.data).toMatchObject({ withdrawn: true }); expect(await f.read()).toEqual([]); expect(await f.states([baseId])).toEqual([]);
  expect(await f.host.snapshot(tx => readMisconceptionPitfallContext(tx, () => true, { purpose: 'teaching' }))).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 知识边端点、合并重定向、反查与撤权零泄漏', async db => {
  const f = await fixture(db), content = await loadStudioTestModules('content').then(([module]) => module), { sendAs } = studioTestCommands(db, [content], key => stableId('MAN-644-edge', key), 'teaching');
  const a1 = await f.submit('attempt-644-c1'); await f.workbook.setTeaching(f.paper.id, a1, { paperRev: 1, attemptRev: 1, enabled: true });
  const baseId = factId((await f.patterns())[0]!.id), customId = misconceptionPatternId(f.concept, 'tag:careless'), ref = [{ id: a1, rev: 2, accessEpoch: '1', origin: 'activity.workbookAttempt', itemId: f.item }];
  const define = await propose(db, 'learner.defineMisconceptionPattern', 'define-644-edge', { id: customId, conceptId: f.concept, patternKey: 'tag:careless', sourceRefs: ref, purpose: 'teaching' }, 'teaching');
  await decideMisconceptionPatternProposal(db, define.proposals[0]!, 'accept');
  const [pageId, questionId, proofId, edgeId, edge2Id] = ['page', 'question', 'proof', 'edge-1', 'edge-2'].map(id) as [FactId, FactId, FactId, FactId, FactId]; const pageUse = { id: pageId, rev: 1 as const, accessEpoch: '0' as const }, customUse = { id: customId, rev: 1 as const, accessEpoch: '0' as const }, questionUse = { id: questionId, rev: 1 as const, accessEpoch: '0' as const };
  const claim = { kind: 'addresses_pitfall' as const, from: { kind: 'chapter' as const, sourceUse: pageUse, blockId: 'b1' }, to: { kind: 'misconception' as const, sourceUse: customUse }, sourceUses: [pageUse, customUse], scope: 'block' };
  await sendAs('content.saveQuestion', 'save-question', { id: questionId, purpose: 'teaching', asset: simpleQuestionAsset('变式题', '2+2=?') }, 'learner', 'teaching');
  await f.host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, pageId, 'content.textbookPage', { title: '教材', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '原文' } }] }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, proofId, knowledgeEdgeEvidenceType, { method: 'trusted_source', edge: claim }, ['storage', 'teaching']);
  }));
  const verify = (key: string, edge: string) => sendAs('content.createVerifiedKnowledgeEdge', key, { id: edge, purpose: 'teaching', edge: claim, verification: { id: proofId, rev: 1, accessEpoch: '0' } }, 'companion', 'teaching');
  const verified = await verify('verified-1', edgeId); expect(verified.state).toBe('done');
  expect((await undoCommand(db, { learner: studioLearner, hooks: createStudioCommandHooks(), actor: 'learner', commandId: verified.commandId, requestId: 'undo-644-edge' })).wrote).toMatchObject([{ id: edgeId }]);
  expect((await verify('verified-2', edge2Id)).state).toBe('done');
  await expect(sendAs('content.createKnowledgeEdge', 'forged', { id: id('forged-edge'), purpose: 'teaching', edge: { ...claim, to: { kind: 'misconception', sourceUse: questionUse } } }, 'learner', 'teaching')).rejects.toThrow();
  const merge = await propose(db, 'learner.mergeMisconceptionPattern', 'merge-644-edge', { id: customId, expectedRev: 1, into: baseId, targetRev: 2 });
  await decideMisconceptionPatternProposal(db, merge.proposals[0]!, 'accept');
  const context = await f.host.snapshot(tx => readMisconceptionPitfallContext(tx, () => true, { purpose: 'teaching' }));
  expect(context.links).toMatchObject([{ edgeId: edge2Id, patternId: baseId, from: { kind: 'chapter', blockId: 'b1' } }]);
  expect(context.items.find(item => item.patternId === baseId)).toMatchObject({ conceptId: f.concept, conceptTitle: '一元一次方程', links: [{ edgeId: edge2Id }], sources: expect.arrayContaining([expect.objectContaining({ attemptId: a1, attemptRev: 2, questionId: f.item, answer: '3', result: 'incorrect', prompt: '2+2=' })]) });
  const baseUse = { id: baseId, rev: 2 as const, accessEpoch: '1' as const }, qClaim = { kind: 'addresses_pitfall' as const, from: { kind: 'question' as const, sourceUse: questionUse }, to: { kind: 'misconception' as const, sourceUse: baseUse }, sourceUses: [questionUse, baseUse], scope: 'variant' };
  const pending = await sendAs('content.createKnowledgeEdge', 'question-link', { id: id('edge-q'), purpose: 'teaching', edge: qClaim }, 'companion', 'teaching'); expect(pending.state).toBe('proposed');
  expect(await openRelationReview(db, content).accept(pending.proposals[0]!)).toMatchObject({ status: 'saved', undo_token: expect.any(String) });
  expect((await f.host.snapshot(tx => readMisconceptionPitfallContext(tx, () => true, { purpose: 'teaching' }))).links).toHaveLength(2);
  await f.run({ requestId: 'hold-644-c1', type: 'companion.setMemoryHold', purpose: 'storage', input: { target: a1, held: true } });
  expect(await f.host.snapshot(tx => readMisconceptionPitfallContext(tx, () => true, { purpose: 'teaching' }))).toEqual({ items: [], links: [] });
  await f.run({ requestId: 'unhold-644-c1', type: 'companion.setMemoryHold', purpose: 'storage', input: { target: a1, held: false } });
  const withdraw = await propose(db, 'learner.withdrawMisconceptionPattern', 'withdraw-644-edge', { id: baseId, expectedRev: 2 });
  await decideMisconceptionPatternProposal(db, withdraw.proposals[0]!, 'accept'); expect(await f.read()).toEqual([]); expect(await f.host.snapshot(tx => readMisconceptionPitfallContext(tx, () => true, { purpose: 'teaching' }))).toEqual({ items: [], links: [] });
});
