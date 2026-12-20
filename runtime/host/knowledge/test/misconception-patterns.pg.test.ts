import { expect } from 'vitest';
import { factId, type FactId } from '@mangekyo/kernel/host-api';
import { misconceptionPatternId, misconceptionPatternType } from '@mangekyo/module-learner/views/misconception-pattern';
import { misconceptionStateType } from '@mangekyo/module-learner/views/misconception-state';
import { mutateFactAccess, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { studioLearner } from '../../core/identity.ts';
import { syncMisconceptionStates } from '../../core/misconception-state.ts';
import { readMisconceptionCheckpoint } from '../../core/misconception-checkpoint.ts';
import { readMisconceptions } from '../misconceptions.ts';
import { openRelationReview } from '../organizer-relations.ts';
import {
  approveSourcePattern, fixture, id, propose, recordCompanionCheck, seedCompanionCheck,
  seedIntakePitfallGraph, seedParentTurnPatterns, seedPointerIsolation, taughtFixture,
} from './misconception-patterns-fixture.ts';

type Fixture = Awaited<ReturnType<typeof fixture>>;
const storage = ['storage'];
const teaching = ['storage', 'teaching'];
const emptyPitfall = { items: [], links: [] };
const firstPatternId = async (f: Fixture) => (await f.patterns())[0]!.id as FactId;
const syncConcept = (f: Fixture) => f.host.lockedTx(tx => tx.withLearnerWrite(tick =>
  syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [f.concept] })));
const expectPurpose = async (f: Fixture, target: FactId, purpose: string[]) =>
  expect((await f.patternRow(target))?.purpose).toEqual(purpose);
const expectData = async (f: Fixture, target: FactId, data: object) =>
  expect((await f.patternRow(target))?.data).toMatchObject(data);
const acceptFirst = (f: Fixture, pending: { proposals: readonly string[] }) => f.decide(pending.proposals[0]!);
const patternRev = async (f: Fixture, target: FactId) => (await f.patternRow(target))!.currentRev;

studioPgTest('MAN-641 concept checkpoint matches the ledger across grant and evidence changes', async db => {
  const f = await fixture(db);
  const attempt = await f.submit('attempt-641');
  const scope = [f.concept];
  const compare = (allowed = true) => f.host.snapshot(async tx => {
    const recipient = (fact: { ref: { id: string } }) => allowed || fact.ref.id !== attempt;
    for (const purpose of ['teaching', 'background-research'] as const) {
      const ledger = await readMisconceptions(tx, recipient, undefined, { purpose });
      const scoped = await readMisconceptions(tx, recipient, scope, { purpose });
      expect(scoped).toEqual(ledger);
      if (!allowed || purpose === 'background-research') expect(scoped.items).toEqual([]);
    }
    return readMisconceptionCheckpoint(tx, scope);
  });
  await f.teachCurrent(attempt, true);
  const initial = await compare();
  expect([initial?.states.length, initial?.live.map(r => r.id).sort()])
    .toEqual([1, [(await f.patterns())[0]!.id, (await f.pointers())[0]!.id].sort()]);
  await compare(false);
  await f.correct(attempt, 2, '4');
  const updated = await compare();
  expect([updated?.states.length, updated!.states[0]!.id === initial!.states[0]!.id]).toEqual([1, false]);
  await f.hold(attempt, true);
  await compare();
  expect(await f.read()).toEqual([]);
  await f.hold(attempt, false);
  await f.teachCurrent(attempt, false);
  await compare();
  expect(await f.read()).toEqual([]);
  await f.teachCurrent(attempt, true);
  await compare();
  await f.eraseFact('learner', true, attempt, 4, 'erase-641');
  expect([await compare(), await f.read()]).toEqual([undefined, []]);
}, { timeout: 60_000 });

studioPgTest('MAN-641 missing or shadow coverage cannot authorize a scoped result', async db => {
  const f = await fixture(db);
  await f.teachCurrent(await f.submit('coverage-641'), true);
  const compare = () => f.host.snapshot(async tx => {
    const scoped = await readMisconceptions(tx, () => true, [f.concept]);
    expect([scoped, scoped.items.length]).toEqual([await readMisconceptions(tx, () => true), 1]);
    return readMisconceptionCheckpoint(tx, [f.concept]);
  });
  const target = [studioLearner, (await compare())!.states[0]!.id];
  for (const change of ["coverage='shadow'", 'validated_auth_tick=0', 'generation=generation+1']) {
    await db.query(`UPDATE projection_head SET ${change} WHERE learner_id=$1 AND derivation_id=$2`, target);
    expect(await compare()).toBeUndefined();
    await db.query(`UPDATE projection_head h SET coverage='complete',validated_auth_tick=l.auth_changed_tick,
      generation=0 FROM learners l WHERE h.learner_id=l.id AND l.id=$1 AND h.derivation_id=$2`, target);
    expect(await compare()).toBeDefined();
  }
  await db.query("DELETE FROM dependency WHERE learner_id=$1 AND output_key=$2 AND role='access'", target);
  expect(await compare()).toBeUndefined();
}, { timeout: 60_000 });

studioPgTest('MAN-641 isolate a lost range, republish and discard overturned evidence', async db => {
  const f = await fixture(db);
  const attempt = await f.submit('range-641');
  await f.teachCurrent(attempt, true);
  const scoped = () => f.host.snapshot(async tx => {
    expect(await readMisconceptions(tx, () => true, [f.concept])).toEqual(await readMisconceptions(tx, () => true));
    return readMisconceptionCheckpoint(tx, [f.concept]);
  });
  const original = (await scoped())!, state = original.states[0]!;
  expect((await f.read())[0]?.value.support).toEqual([expect.objectContaining({ id: attempt })]);
  await f.seed(id('other-concept'), misconceptionPatternType, {
    conceptId: id('unrelated'), patternKey: 'other', sourceRefs: [], mergedIntoId: null, withdrawn: false,
  });
  expect((await scoped())?.live).toEqual(original.live);
  await db.query('DELETE FROM scope_member WHERE learner_id=$1 AND current_id=$2', [studioLearner, state.id]);
  expect(await scoped()).toBeUndefined();
  await syncConcept(f);
  expect((await scoped())?.states).toHaveLength(1);
  await f.seedAppeal(attempt, 2, '1', 'correct', false);
  expect([await scoped(), (await f.read()).flatMap(i => i.value.support ?? []).some(r => r.id === attempt)])
    .toEqual([undefined, false]);
  await syncConcept(f);
  expect((await scoped())?.states[0]?.id).not.toBe(state.id);
  await f.seed(id('hold-641'), 'companion.memoryHold', { held: true, target: attempt }, storage);
  expect([await scoped(), await f.read()]).toEqual([undefined, []]);
}, { timeout: 60_000 });

studioPgTest('MAN-641 scoped legacy evidence respects cross-scope corrections and event gaps', async db => {
  const f = await fixture(db);
  const attempt = await f.submit('legacy-641'), legacy = id('legacy-641');
  await f.teachCurrent(attempt, true);
  const compare = () => f.host.snapshot(async tx => {
    const ledger = await readMisconceptions(tx, () => true);
    expect(await readMisconceptions(tx, () => true, [f.concept])).toEqual(ledger);
    return { ledger, checkpoint: await readMisconceptionCheckpoint(tx, [f.concept]) };
  });
  await f.seed(legacy, 'companion.memoryAssertion', {
    kind: 'misconception', scope: { kind: 'object', object: f.concept }, text: 'legacy-641',
    evidence_refs: [{ id: attempt, rev: 2, accessEpoch: '1', direction: 'support', anchor: f.item }],
  });
  const initial = await compare();
  expect([Boolean(initial.checkpoint), initial.ledger.items.some(i => i.fact.ref.id === legacy)]).toEqual([true, true]);
  await f.seed(id('new-641'), 'companion.memoryAssertion', {
    version: 1, scope: { kind: 'object', object: id('other') }, supersedes: { id: legacy },
  }, storage);
  const current = await compare();
  expect([Boolean(current.checkpoint), current.ledger.items.some(i => i.fact.ref.id === legacy)])
    .toEqual([true, false]);
  await db.query('DELETE FROM evidence_event WHERE learner_id=$1 AND source_id=$2', [studioLearner, attempt]);
  expect((await compare()).checkpoint).toBeUndefined();
}, { timeout: 60_000 });

studioPgTest('MAN-644 模式身份、授权收窄、生命周期、竞争状态与永久删除', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-a1');
  const [patternRow] = await f.patterns();
  const patternId = patternRow!.id as FactId;
  expect([(await f.pointers()).length, patternRow, (await f.states([patternId]))[0]?.value]).toMatchObject([
    1, { currentRev: 1, data: { conceptId: f.concept, patternKey: 'unclassified', sourceRefs: [{ id: a1, rev: 1 }] } },
    { kind: 'value', value: { patternId, status: 'active', confirmed: true,
      support: [{ id: a1, rev: 1, accessEpoch: '0', itemId: f.item, direction: 'support' }] } },
  ]);
  await f.append(a1, 1, '0', 'duplicate-644');
  expect([(await f.pointers()).length, (await f.patterns()).length]).toEqual([1, 1]);
  await f.teach(a1, 1, 1, true);
  expect([(await f.patterns())[0], (await f.read())[0]?.value]).toMatchObject([
    { currentRev: 2, purpose: teaching },
    { patternId, status: 'active', stateRef: expect.anything(), support: [{ id: a1, rev: 2, accessEpoch: '1' }] },
  ]);
  await f.teach(a1, 2, 2, false);
  expect([await f.read(), (await f.pointers()).length, (await f.patterns())[0]?.purpose]).toEqual([[], 1, storage]);
  await f.teach(a1, 3, 3, true);
  const regrantedSupport = [expect.objectContaining({ id: a1, rev: 4, accessEpoch: '3' })];
  expect([(await f.read())[0]?.value, (await f.states([patternId]))[0]?.value, (await f.pointers()).length])
    .toMatchObject([
    { stateRef: expect.anything(), support: regrantedSupport }, { value: { support: regrantedSupport } }, 1,
  ]);
  await f.correct(a1, 4, '4');
  const heldCustomId = await f.approveCorrection('tag:correction', 'storage');
  expect(await f.states([heldCustomId])).not.toEqual([]);
  await f.hold(a1, true);
  expect(await f.states([heldCustomId])).toEqual([]);
  await f.hold(a1, false);
  expect(await f.states([heldCustomId])).not.toEqual([]);
  await f.rebut(a1);
  const contradicted = (await f.read())[0]!;
  expect([contradicted.value.support.length, contradicted.value.contradiction]).toEqual([1, expect.arrayContaining([
    expect.objectContaining({ origin: 'activity.workbookCorrection', direction: 'contradict' }),
    expect.objectContaining({ id: id('rebuttal'), origin: 'learner.cognitiveRebuttal' }),
  ])]);
  await f.publish(a1, 'resolved');
  expect([(await f.states([patternId]))[0]?.value, await f.read(), (await f.read(true))[0]?.value]).toMatchObject([
    { value: { status: 'resolved', competition: { loadStatus: 'inhibited_under_load' } } },
    [], { state: { status: 'resolved' }, stateRef: expect.anything() },
  ]);
  await f.publish(a1, 'relapsed');
  expect((await f.read())[0]?.value).toMatchObject({
    state: { status: 'relapsed', competition: { loadStatus: 'relapsed_under_load' } }, stateRef: expect.anything(),
  });
  const erase = (actor: 'learner' | 'companion', confirmed: boolean) =>
    f.eraseFact(actor, confirmed, a1, 4, 'erase-644');
  await expect(erase('companion', true)).rejects.toMatchObject({ status: 403 });
  await expect(erase('learner', false)).rejects.toMatchObject({ status: 403 });
  expect((await erase('learner', true)).stages.accessBlocked).toBe(true);
  expect([await f.read(), await f.states([patternId]), await f.pitfallContext()]).toEqual([[], [], emptyPitfall]);
});

studioPgTest('MAN-644 语义合并、撤回、暂缓、提议分支与拒绝路径', async db => {
  const { f, a1 } = await taughtFixture(db, 'attempt-644-b1');
  const baseId = await firstPatternId(f);
  const customId = misconceptionPatternId(f.concept, 'tag:careless');
  const payload = f.customPattern(a1, 2, '1');
  const rejected = await f.define('reject', payload);
  expect([rejected.state, (await f.decide(rejected.proposals[0]!, 'reject')).state, (await f.patterns()).length])
    .toEqual(['proposed', 'rejected', 1]);
  const { id: _omittedId, ...payloadWithoutId } = payload;
  const defined = await f.define('accept', payloadWithoutId);
  const dup = await f.define('accept', payloadWithoutId);
  expect([dup, (await acceptFirst(f, defined)).wrote.length, (await f.patterns()).length]).toEqual([defined, 1, 2]);
  const withdrawableId = misconceptionPatternId(f.concept, 'tag:withdrawable');
  const withdrawable = await f.define('withdrawable', f.customPattern(a1, 2, '1', 'teaching', 'tag:withdrawable'));
  expect((await acceptFirst(f, withdrawable)).wrote).toHaveLength(1);
  await f.hold(a1, true);
  const withdrawProposal = await propose(db, 'learner.withdrawMisconceptionPattern', 'withdraw-held-644', {
    id: withdrawableId, expectedRev: await patternRev(f, withdrawableId),
  });
  expect((await acceptFirst(f, withdrawProposal)).state).toBe('done');
  await expectData(f, withdrawableId, { withdrawn: true });
  await expect(f.directDefine('direct-held-644', f.customPattern(a1, 2, '1', 'teaching', 'tag:held'))).rejects.toThrow();
  const crossId = id('cross-pattern');
  await f.seedCrossPattern(crossId, payload.sourceRefs);
  const foreign = await f.seedOtherLearner();
  for (const target of [crossId, customId, foreign.otherPattern]) {
    await expect(f.mergeDirect(customId, target, 1)).rejects.toThrow();
  }
  await expect(f.directDefine('define-foreign-644', {
    ...f.customPattern(a1, 2, '1', 'teaching'),
    id: misconceptionPatternId(foreign.otherConcept, 'tag:foreign'),
    conceptId: foreign.otherConcept, patternKey: 'tag:foreign', purpose: 'teaching',
  })).rejects.toThrow();
  await f.hold(a1, false);
  const merge = await f.merge('merge-644', customId, await patternRev(f, customId), baseId, await patternRev(f, baseId));
  expect(merge.state).toBe('proposed');
  await expectData(f, customId, { mergedIntoId: null });
  await acceptFirst(f, merge);
  await expectData(f, customId, { mergedIntoId: baseId });
  expect(await f.states([customId])).toEqual([]);
  expect((await f.states([baseId]))[0]?.value).toMatchObject({ value: { patternId: baseId, confirmed: true } });
  await expect(f.mergeDirect(baseId, customId, await patternRev(f, baseId), await patternRev(f, customId)))
    .rejects.toThrow();
  const openHold = id('open-hold-644');
  await f.seed(openHold, 'companion.memoryHold', { target: a1, held: true }, storage);
  expect(await f.read()).toEqual([]);
  await expect(f.directDefine('direct-open-hold-644', f.customPattern(a1, 2, '1', 'teaching', 'tag:open'))).rejects.toThrow();
  await mutateFactAccess(db, openHold, { retract: true });
  expect(await f.read()).toHaveLength(1);
  await f.hold(baseId, true);
  expect([await f.read(), await f.states([baseId])]).toEqual([[], []]);
  await f.hold(baseId, false);
  const withdraw = await f.withdraw('withdraw-644', baseId, await patternRev(f, baseId));
  expect([withdraw.state, (await f.read()).length]).toEqual(['proposed', 1]);
  await acceptFirst(f, withdraw);
  await expectData(f, baseId, { withdrawn: true });
  expect([await f.read(), await f.states([baseId])]).toEqual([[], []]);
  await f.teach(a1, 2, 2, false);
  await expectData(f, baseId, { withdrawn: true });
  expect(await f.pitfallContext()).toEqual(emptyPitfall);
});

studioPgTest('MAN-644 学习者合并/追加不崩溃且撤权收窄不回滚', async db => {
  const { f, a1 } = await taughtFixture(db, 'attempt-644-c1');
  const baseId = await firstPatternId(f);
  const customId = misconceptionPatternId(f.concept, 'tag:custom');
  const custom = await f.define('custom', f.customPattern(a1, 2, '1', 'teaching', 'tag:custom'));
  expect((await acceptFirst(f, custom)).wrote).toHaveLength(1);
  await expectPurpose(f, customId, teaching);
  expect((await acceptFirst(f, await f.merge('merge-to-custom', baseId, 2, customId, 1))).state).toBe('done');
  await expectData(f, baseId, { mergedIntoId: customId });
  const a2 = await f.submit('attempt-644-c2');
  expect(await f.pointers()).toHaveLength(2);
  await expectData(f, customId, { sourceRefs: [expect.objectContaining({ id: a1, rev: 2 })] });
  const bothAttempts = expect.arrayContaining([
    expect.objectContaining({ id: a1 }), expect.objectContaining({ id: a2 }),
  ]);
  expect((await f.states([customId]))[0]?.value).toMatchObject({ value: { support: bothAttempts } });
  await f.teach(a2, 2, 1, true);
  await expectPurpose(f, customId, teaching);
  await f.correct(a2, 2, '4');
  await f.rebut(a2, 'rebut-2');
  const contradictions = expect.arrayContaining([
    expect.objectContaining({ origin: 'activity.workbookCorrection' }),
    expect.objectContaining({ origin: 'learner.cognitiveRebuttal' }),
  ]);
  const [aggregated] = await f.states([customId]);
  const manifest = aggregated?.manifest as { inputs?: { kind: string; id?: string }[] };
  const pointerInputs = manifest.inputs?.filter(input => input.kind === 'fact').map(input => input.id) ?? [];
  const pointerRows = await f.pointers();
  expect([
    aggregated?.value, pointerInputs, pointerRows.length,
    (await f.read()).find(item => item.value.patternId === customId)?.value,
  ]).toMatchObject([
    { value: { support: bothAttempts, contradict: contradictions } },
    expect.arrayContaining(pointerRows.map(row => row.id)), 4,
    { evidenceRefs: bothAttempts, contradiction: contradictions },
  ]);
  await f.teachCurrent(a1, false);
  await expectPurpose(f, customId, storage);
  await expectData(f, baseId, { mergedIntoId: customId });
  expect(await f.states([baseId])).toEqual([]);
});

studioPgTest('MAN-644 知识边端点、合并重定向、反查、暂缓与跨学习者零泄漏', async db => {
  const { f, a1 } = await taughtFixture(db, 'attempt-644-d1');
  const baseId = await firstPatternId(f), payload = f.customPattern(a1, 2, '1', 'teaching'), customId = payload.id;
  await acceptFirst(f, await f.define('edge', payload, 'teaching'));
  const basis = await f.seedPitfallBasis(customId);
  const foreignUse = { id: (await f.seedOtherLearner()).otherPattern, rev: 1 as const, accessEpoch: '0' as const };
  await expect(f.createEdge('foreign-edge', {
    ...basis.claim, to: { kind: 'misconception', sourceUse: foreignUse },
    sourceUses: [basis.claim.from.sourceUse, foreignUse],
  })).rejects.toThrow();
  const [edgeId, edge2Id] = [id('edge-1'), id('edge-2')];
  const verified = await f.verifyPitfallEdge('verified-1', edgeId, basis.claim, basis.proofId);
  expect([verified.state, (await f.undo(verified.commandId, 'undo-644-edge')).wrote,
    (await f.verifyPitfallEdge('verified-2', edge2Id, basis.claim, basis.proofId)).state])
    .toMatchObject(['done', [{ id: edgeId }], 'done']);
  await expect(f.createEdge('forged-edge', {
    ...basis.claim, to: { kind: 'misconception', sourceUse: basis.questionUse },
  })).rejects.toThrow();
  await acceptFirst(f, await f.merge('merge-edge', customId, 1, baseId, 2));
  const context = await f.pitfallContext();
  expect([context.links, context.items.find(item => item.patternId === baseId)]).toMatchObject([
    [{ edgeId: edge2Id, patternId: baseId, from: { kind: 'chapter', blockId: 'b1' } }],
    { conceptTitle: '一元一次方程', links: [{ edgeId: edge2Id }],
      sources: expect.arrayContaining([expect.objectContaining({
        attemptId: a1, answer: '3', result: 'incorrect', prompt: '2+2=',
      })]) },
  ]);
  const baseUse = { id: baseId, rev: 2 as const, accessEpoch: '1' as const };
  const qClaim = {
    kind: 'addresses_pitfall' as const, from: { kind: 'question' as const, sourceUse: basis.questionUse },
    to: { kind: 'misconception' as const, sourceUse: baseUse },
    sourceUses: [basis.questionUse, baseUse], scope: 'variant',
  };
  await f.hold(baseId, true);
  await expect(f.createEdge('edge-learner-held', qClaim)).rejects.toThrow();
  const held = await f.createEdge('edge-q-held', qClaim, 'companion');
  expect(await openRelationReview(db, f.content).accept(held.proposals[0]!)).toMatchObject({ status: 'expired' });
  await f.hold(baseId, false);
  const pending = await f.createEdge('edge-q', qClaim, 'companion');
  expect([pending.state, await openRelationReview(db, f.content).accept(pending.proposals[0]!)])
    .toMatchObject(['proposed', { status: 'saved', undo_token: expect.any(String) }]);
  await f.hold(a1, true);
  expect(await f.pitfallContext()).toEqual(emptyPitfall);
  await f.hold(a1, false);
  await acceptFirst(f, await f.withdraw('withdraw-edge', baseId, await patternRev(f, baseId)));
  expect([await f.read(), await f.pitfallContext()]).toEqual([[], emptyPitfall]);
});

studioPgTest('MAN-644 异源合并、幂等并发、整卷追问、受助作答与申诉改判', async db => {
  const { f, a1 } = await taughtFixture(db, 'attempt-644-e1');
  const baseId = await firstPatternId(f);
  const [c1, c2] = (await f.seedChecks(['modeling', 'execution'])) as [FactId, FactId];
  await f.append(c1, 1, '0', 'append-check-1');
  await f.append(c2, 1, '0', 'append-check-2');
  const source = (await f.findPattern('stage:modeling'))!, target = (await f.findPattern('stage:execution'))!;
  await acceptFirst(f, await f.merge('merge-dual', source.id as FactId, 1, target.id as FactId, 1));
  const [merged] = await f.states([target.id]);
  expect([merged?.value, (merged?.manifest as { inputs?: { id: string }[] }).inputs?.map(i => i.id)]).toMatchObject([
    { value: { support: expect.arrayContaining([
      expect.objectContaining({ id: c1, origin: 'activity.interactiveCheck' }),
      expect.objectContaining({ id: c2, origin: 'activity.interactiveCheck' }),
    ]) } },
    expect.arrayContaining([source.id, target.id]),
  ]);
  await f.wholePaperTurn(a1, 2, 'turn-644');
  expect(await f.pointers()).toHaveLength(3);
  await f.seedAppeal(a1, 2, '1', 'correct');
  const appealed = (await f.states([baseId]))[0]?.value as { value?: { support?: { id: string }[] } } | undefined;
  const context = await f.pitfallContext();
  expect([
    (await f.read()).flatMap(item => item.value.support ?? []).some(ref => ref.id === a1),
    (appealed?.value?.support ?? []).some(ref => ref.id === a1),
    context.links, context.items.some(item => item.sources.some(src => src.id === a1)),
  ]).toEqual([false, false, [], false]);
  const [same1, same2, replayed] = await f.submitSame('attempt-644-same');
  expect([same2.attempts[0]!.id, replayed.attempts[0]!.id, (await f.pointers()).length])
    .toEqual([same1.attempts[0]!.id, same1.attempts[0]!.id, 4]);
  const sameAttemptId = factId(same1.attempts[0]!.id);
  await f.markHelpLevel(sameAttemptId);
  await f.teach(sameAttemptId, 2, 1, true);
  expect((await f.read()).flatMap(item => item.value.evidenceRefs).find(ref => ref.id === sameAttemptId))
    .toMatchObject({ id: sameAttemptId, helpLevel: 'hinted', result: 'incorrect' });
});

studioPgTest('MAN-644 R3 伙伴草稿、originActor 与父作答/父回合联动', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-f1'), baseId = await firstPatternId(f);
  const a2 = await f.submit('attempt-644-f2');
  expect([await f.patternRow(baseId), await f.factSticky(baseId), await f.revisionAuthor(baseId, 2)]).toMatchObject([
    { currentRev: 2, data: { sourceRefs: expect.arrayContaining([
      expect.objectContaining({ id: a1 }), expect.objectContaining({ id: a2 }),
    ]) } }, false, 'companion',
  ]);
  await f.teach(a1, 1, 1, true);
  await f.teach(a2, 2, 1, true);
  await expectPurpose(f, baseId, teaching);
  await db.query('UPDATE facts SET sticky=true WHERE learner_id=$1 AND id=$2', [studioLearner, baseId]);
  const stickyRev = await patternRev(f, baseId), checkId = id('companion-check');
  await recordCompanionCheck(f, checkId);
  const checkPointer = (await f.pointers())
    .find(row => (row.data as { source?: { id?: string } }).source?.id === checkId);
  expect([await f.patternRow(baseId), await f.factSticky(baseId), Boolean(checkPointer),
    await f.revisionAuthor(checkPointer!.id as FactId, 1)]).toMatchObject([
    { currentRev: stickyRev, purpose: teaching,
      data: { sourceRefs: expect.not.arrayContaining([expect.objectContaining({ id: checkId })]) } },
    true, true, 'companion',
  ]);
  await f.correct(a2, 2, '4');
  const correctionPatternId = await f.approveCorrection('tag:correction-parent', 'teaching');
  await expectPurpose(f, correctionPatternId, teaching);
  await f.teachCurrent(a2, false);
  await expectPurpose(f, correctionPatternId, storage);
  await expectPurpose(f, baseId, storage);
  expect(await f.factSticky(baseId)).toBe(true);
  await expect(f.run({
    requestId: 'grant-copy-644', type: 'learner.appendMisconception', purpose: 'storage', actor: 'companion',
    input: { id: a1, rev: 2, accessEpoch: '1' },
  })).resolves.toMatchObject({ state: 'done' });
  await expectPurpose(f, baseId, storage);
  const { turnId, patterns } = await seedParentTurnPatterns(f);
  const expectAccess = async (purpose: string[]) => {
    for (const p of patterns) await expectPurpose(f, p, purpose);
  };
  await expectAccess(teaching);
  await f.hold(turnId, true);
  await expectAccess(storage);
  for (const p of patterns) expect(await f.states([p])).toEqual([]);
  await f.hold(turnId, false);
  await expectAccess(teaching);
  for (const p of patterns) expect(await f.states([p])).not.toEqual([]);
});

studioPgTest('MAN-644 R3 拍卷图谱不为暂缓错因模式授予教学边', async db => {
  const { f } = await taughtFixture(db, 'attempt-644-g1');
  const patternId = await firstPatternId(f);
  await f.hold(patternId, true);
  const { sync, edgePurpose } = await seedIntakePitfallGraph(f, patternId);
  expect([(await sync('held-644')).state, await edgePurpose()]).toEqual(['done', storage]);
  await f.hold(patternId, false);
  expect([(await sync('unheld-644')).state, await edgePurpose()]).toEqual(['done', expect.arrayContaining(teaching)]);
});

studioPgTest('MAN-644 R4 来源暂缓或撤回时模式用途 fail-closed', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-r4-f1'), a2 = await f.submit('attempt-644-r4-f2');
  await f.teachCurrent(a1, true);
  const patternId = await approveSourcePattern(f, 'fail-closed', [a1, a2]);
  await expectPurpose(f, patternId, storage);
  await f.hold(a2, true);
  await expectPurpose(f, patternId, storage);
  await f.hold(a2, false);
  await db.query('UPDATE facts SET retracted_rev=current_rev WHERE learner_id=$1 AND id=$2', [studioLearner, a2]);
  const align = await f.run({
    requestId: 'align-r4-retracted-644', type: 'learner.alignMisconceptionPatternPurpose',
    purpose: 'storage', actor: 'learner', input: { id: patternId },
  });
  expect(align.state).toBe('done');
  await expectPurpose(f, patternId, storage);
});

studioPgTest('MAN-644 R4 解除模式本体暂缓后校准用途', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-r4-t1');
  await f.teachCurrent(a1, true);
  const patternId = await firstPatternId(f);
  await expectPurpose(f, patternId, teaching);
  await f.hold(patternId, true);
  await f.teachCurrent(a1, false);
  await expectPurpose(f, patternId, teaching);
  await f.hold(patternId, false);
  await expectPurpose(f, patternId, storage);
});

studioPgTest('MAN-644 R4 指针检索按概念与模式族隔离', async db => {
  const f = await fixture(db);
  const checkId = id('r4-check');
  await seedCompanionCheck(f, checkId);
  const patternId = await f.approveTurnSource('r4-state', checkId, 'activity.interactiveCheck');
  await expectPurpose(f, patternId, teaching);
  const { m2, legacy } = await seedPointerIsolation(f, checkId);
  await syncConcept(f);
  const [state] = await f.states([patternId]);
  expect(state).toBeDefined();
  const inputIds = ((state?.manifest as { inputs?: { id?: string }[] }).inputs ?? []).map(input => input.id);
  expect([inputIds.includes(m2), inputIds.includes(legacy)]).toEqual([false, false]);
  const slotRef = { learner: studioLearner, type: misconceptionStateType, key: patternId };
  const slot = () => f.host.snapshot(tx => f.host.read(tx, 'teaching').slot(slotRef, { mode: 'following' }));
  expect((await slot()).outcome.kind).toBe('value');
  await f.eraseFact('learner', true, m2, 1, 'erase-r4-m2');
  expect([(await f.states([patternId])).length, (await slot()).outcome.kind]).toEqual([1, 'value']);
});
