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
  expect(initial?.states).toHaveLength(1);
  expect(initial?.live.map(r => r.id).sort()).toEqual([
    (await f.patterns())[0]!.id, (await f.pointers())[0]!.id,
  ].sort());
  await compare(false);
  await f.correct(attempt, 2, '4');
  const updated = await compare();
  expect(updated?.states).toHaveLength(1);
  expect(updated!.states[0]!.id).not.toBe(initial!.states[0]!.id);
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
  expect(await compare()).toBeUndefined();
  expect(await f.read()).toEqual([]);
}, { timeout: 60_000 });

studioPgTest('MAN-641 missing or shadow coverage cannot authorize a scoped result', async db => {
  const f = await fixture(db);
  await f.teachCurrent(await f.submit('coverage-641'), true);
  const compare = () => f.host.snapshot(async tx => {
    const scoped = await readMisconceptions(tx, () => true, [f.concept]);
    expect(scoped).toEqual(await readMisconceptions(tx, () => true));
    expect(scoped.items).toHaveLength(1);
    return readMisconceptionCheckpoint(tx, [f.concept]);
  });
  const head = (await compare())!.states[0]!;
  const target = [studioLearner, head.id];
  for (const change of ["coverage='shadow'", 'validated_auth_tick=0', 'generation=generation+1']) {
    await db.query(`UPDATE projection_head SET ${change} WHERE learner_id=$1 AND derivation_id=$2`, target);
    expect(await compare()).toBeUndefined();
    await db.query(`UPDATE projection_head h SET coverage='complete',validated_auth_tick=l.auth_changed_tick,
      generation=0 FROM learners l WHERE h.learner_id=l.id AND l.id=$1 AND h.derivation_id=$2`, target);
    expect(await compare()).toBeDefined();
  }
  await db.query(`DELETE FROM dependency WHERE learner_id=$1 AND output_key=$2 AND role='access'`, target);
  expect(await compare()).toBeUndefined();
}, { timeout: 60_000 });

studioPgTest('MAN-641 isolate a lost range, republish and discard overturned evidence', async db => {
  const f = await fixture(db);
  const attempt = await f.submit('range-641');
  await f.teachCurrent(attempt, true);
  const scoped = () => f.host.snapshot(async tx => {
    const scope = [f.concept];
    const actual = await readMisconceptions(tx, () => true, scope);
    expect(actual).toEqual(await readMisconceptions(tx, () => true));
    return readMisconceptionCheckpoint(tx, scope);
  });
  const original = (await scoped())!;
  const state = original.states[0]!;
  expect((await f.read())[0]?.value.support).toEqual([expect.objectContaining({ id: attempt })]);
  await f.seed(id('other-concept'), misconceptionPatternType, {
    conceptId: id('unrelated'), patternKey: 'other', sourceRefs: [], mergedIntoId: null, withdrawn: false,
  });
  expect((await scoped())?.live).toEqual(original.live);
  await db.query('DELETE FROM scope_member WHERE learner_id=$1 AND current_id=$2', [studioLearner, state.id]);
  expect(await scoped()).toBeUndefined();
  await f.host.lockedTx(tx => tx.withLearnerWrite(tick =>
    syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [f.concept] })));
  expect((await scoped())?.states).toHaveLength(1);
  await f.seedAppeal(attempt, 2, '1', 'correct', false);
  expect(await scoped()).toBeUndefined();
  expect((await f.read()).flatMap(item => item.value.support ?? []).some(ref => ref.id === attempt)).toBe(false);
  await f.host.lockedTx(tx => tx.withLearnerWrite(tick =>
    syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [f.concept] })));
  expect((await scoped())?.states[0]?.id).not.toBe(state.id);
  await f.seed(id('hold-641'), 'companion.memoryHold', { held: true, target: attempt }, ['storage']);
  expect(await scoped()).toBeUndefined();
  expect(await f.read()).toEqual([]);
}, { timeout: 60_000 });

studioPgTest('MAN-641 scoped legacy evidence respects cross-scope corrections and event gaps', async db => {
  const f = await fixture(db);
  const attempt = await f.submit('legacy-641');
  await f.teachCurrent(attempt, true);
  const legacy = id('legacy-641');
  const compare = () => f.host.snapshot(async tx => {
    const scope = [f.concept];
    const ledger = await readMisconceptions(tx, () => true);
    expect(await readMisconceptions(tx, () => true, scope)).toEqual(ledger);
    return { ledger, checkpoint: await readMisconceptionCheckpoint(tx, scope) };
  });
  await f.seed(legacy, 'companion.memoryAssertion', {
    kind: 'misconception', scope: { kind: 'object', object: f.concept }, text: 'legacy-641',
    evidence_refs: [{ id: attempt, rev: 2, accessEpoch: '1', direction: 'support', anchor: f.item }],
  });
  const initial = await compare();
  expect(initial.checkpoint).toBeDefined();
  expect(initial.ledger.items.some(item => item.fact.ref.id === legacy)).toBe(true);
  await f.seed(id('new-641'), 'companion.memoryAssertion', {
    version: 1, scope: { kind: 'object', object: id('other') }, supersedes: { id: legacy },
  }, ['storage']);
  const current = await compare();
  expect(current.checkpoint).toBeDefined();
  expect(current.ledger.items.some(item => item.fact.ref.id === legacy)).toBe(false);
  await db.query('DELETE FROM evidence_event WHERE learner_id=$1 AND source_id=$2', [studioLearner, attempt]);
  expect((await compare()).checkpoint).toBeUndefined();
}, { timeout: 60_000 });

studioPgTest('MAN-644 模式身份、授权收窄、生命周期、竞争状态与永久删除', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-a1');
  const [patternRow] = await f.patterns();
  const patternId = patternRow!.id as FactId;
  expect(await f.pointers()).toHaveLength(1);
  expect(patternRow).toMatchObject({
    currentRev: 1,
    data: { conceptId: f.concept, patternKey: 'unclassified', sourceRefs: [{ id: a1, rev: 1 }] },
  });
  expect((await f.states([patternId]))[0]?.value).toMatchObject({
    kind: 'value',
    value: {
      patternId, status: 'active', confirmed: true,
      support: [{ id: a1, rev: 1, accessEpoch: '0', itemId: f.item, direction: 'support' }],
    },
  });
  await f.append(a1, 1, '0', 'duplicate-644');
  expect(await f.pointers()).toHaveLength(1);
  expect(await f.patterns()).toHaveLength(1);
  await f.teach(a1, 1, 1, true);
  expect((await f.patterns())[0]).toMatchObject({ currentRev: 2, purpose: ['storage', 'teaching'] });
  const [granted] = await f.read();
  expect(granted?.value).toMatchObject({
    patternId, status: 'active', support: [{ id: a1, rev: 2, accessEpoch: '1' }],
  });
  expect(granted?.value.stateRef).toBeDefined();
  await f.teach(a1, 2, 2, false);
  expect(await f.read()).toEqual([]);
  expect(await f.pointers()).toHaveLength(1);
  expect((await f.patterns())[0]?.purpose).toEqual(['storage']);
  await f.teach(a1, 3, 3, true);
  const [regranted] = await f.read();
  expect(regranted?.value.support).toEqual([expect.objectContaining({ id: a1, rev: 4, accessEpoch: '3' })]);
  expect(regranted?.value.stateRef).toBeDefined();
  expect((await f.states([patternId]))[0]?.value).toMatchObject({
    value: { support: [{ id: a1, rev: 4, accessEpoch: '3' }] },
  });
  expect(await f.pointers()).toHaveLength(1);
  await f.correct(a1, 4, '4');
  const heldCustomId = await f.approveCorrection('tag:correction', 'storage');
  expect(await f.states([heldCustomId])).not.toEqual([]);
  await f.hold(a1, true);
  expect(await f.states([heldCustomId])).toEqual([]);
  await f.hold(a1, false);
  expect(await f.states([heldCustomId])).not.toEqual([]);
  await f.rebut(a1);
  const contradicted = (await f.read())[0]!;
  expect(contradicted.value.support).toHaveLength(1);
  expect(contradicted.value.contradiction).toEqual(expect.arrayContaining([
    expect.objectContaining({ origin: 'activity.workbookCorrection', direction: 'contradict' }),
    expect.objectContaining({ id: id('rebuttal'), origin: 'learner.cognitiveRebuttal' }),
  ]));
  await f.publish(a1, 'resolved');
  expect((await f.states([patternId]))[0]?.value).toMatchObject({
    value: { status: 'resolved', competition: { loadStatus: 'inhibited_under_load' } },
  });
  expect(await f.read()).toEqual([]);
  expect((await f.read(true))[0]?.value.state).toMatchObject({ status: 'resolved' });
  expect((await f.read(true))[0]?.value.stateRef).toBeDefined();
  await f.publish(a1, 'relapsed');
  expect((await f.read())[0]?.value.state).toMatchObject({
    status: 'relapsed', competition: { loadStatus: 'relapsed_under_load' },
  });
  expect((await f.read())[0]?.value.stateRef).toBeDefined();
  const erase = (actor: 'learner' | 'companion', confirmed: boolean) =>
    f.eraseFact(actor, confirmed, a1, 4, 'erase-644');
  await expect(erase('companion', true)).rejects.toMatchObject({ status: 403 });
  await expect(erase('learner', false)).rejects.toMatchObject({ status: 403 });
  expect((await erase('learner', true)).stages.accessBlocked).toBe(true);
  expect(await f.read()).toEqual([]);
  expect(await f.states([patternId])).toEqual([]);
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 语义合并、撤回、暂缓、提议分支与拒绝路径', async db => {
  const { f, a1 } = await taughtFixture(db, 'attempt-644-b1');
  const baseId = (await f.patterns())[0]!.id as FactId;
  const customId = misconceptionPatternId(f.concept, 'tag:careless');
  const payload = f.customPattern(a1, 2, '1');
  const rejected = await f.define('reject', payload);
  expect(rejected.state).toBe('proposed');
  expect((await f.decide(rejected.proposals[0]!, 'reject')).state).toBe('rejected');
  expect(await f.patterns()).toHaveLength(1);
  const { id: _omittedId, ...payloadWithoutId } = payload;
  const defined = await f.define('accept', payloadWithoutId);
  expect(await f.define('accept', payloadWithoutId)).toEqual(defined);
  expect((await f.decide(defined.proposals[0]!)).wrote).toHaveLength(1);
  expect(await f.patterns()).toHaveLength(2);
  const withdrawableId = misconceptionPatternId(f.concept, 'tag:withdrawable');
  const withdrawable = await f.define('withdrawable', f.customPattern(a1, 2, '1', 'teaching', 'tag:withdrawable'));
  expect((await f.decide(withdrawable.proposals[0]!)).wrote).toHaveLength(1);
  await f.hold(a1, true);
  const withdrawRev = (await f.patternRow(withdrawableId))!.currentRev;
  const withdrawProposal = await propose(db, 'learner.withdrawMisconceptionPattern', 'withdraw-held-644', {
    id: withdrawableId, expectedRev: withdrawRev,
  });
  expect((await f.decide(withdrawProposal.proposals[0]!)).state).toBe('done');
  expect((await f.patternRow(withdrawableId))?.data).toMatchObject({ withdrawn: true });
  await expect(f.directDefine('direct-held-644', f.customPattern(a1, 2, '1', 'teaching', 'tag:held')))
    .rejects.toThrow();
  const crossId = id('cross-pattern');
  await f.seedCrossPattern(crossId, payload.sourceRefs);
  await expect(f.mergeDirect(customId, crossId, 1)).rejects.toThrow();
  await expect(f.mergeDirect(customId, customId, 1)).rejects.toThrow();
  const foreign = await f.seedOtherLearner();
  await expect(f.mergeDirect(customId, foreign.otherPattern, 1)).rejects.toThrow();
  await expect(f.directDefine('define-foreign-644', {
    ...f.customPattern(a1, 2, '1', 'teaching'),
    id: misconceptionPatternId(foreign.otherConcept, 'tag:foreign'),
    conceptId: foreign.otherConcept, patternKey: 'tag:foreign', purpose: 'teaching',
  })).rejects.toThrow();
  await f.hold(a1, false);
  const customRev = (await f.patternRow(customId))!.currentRev;
  const baseRev = (await f.patternRow(baseId))!.currentRev;
  const merge = await f.merge('merge-644', customId, customRev, baseId, baseRev);
  expect(merge.state).toBe('proposed');
  expect((await f.patternRow(customId))?.data).toMatchObject({ mergedIntoId: null });
  await f.decide(merge.proposals[0]!);
  expect((await f.patternRow(customId))?.data).toMatchObject({ mergedIntoId: baseId });
  expect(await f.states([customId])).toEqual([]);
  expect((await f.states([baseId]))[0]?.value).toMatchObject({
    value: { patternId: baseId, confirmed: true },
  });
  await expect(f.mergeDirect(
    baseId, customId, (await f.patternRow(baseId))!.currentRev, (await f.patternRow(customId))!.currentRev,
  )).rejects.toThrow();
  const openHold = id('open-hold-644');
  await f.seed(openHold, 'companion.memoryHold', { target: a1, held: true }, ['storage']);
  expect(await f.read()).toEqual([]);
  await expect(f.directDefine('direct-open-hold-644', f.customPattern(a1, 2, '1', 'teaching', 'tag:open')))
    .rejects.toThrow();
  await mutateFactAccess(db, openHold, { retract: true });
  expect(await f.read()).toHaveLength(1);
  await f.hold(baseId, true);
  expect(await f.read()).toEqual([]);
  expect(await f.states([baseId])).toEqual([]);
  await f.hold(baseId, false);
  const withdraw = await f.withdraw('withdraw-644', baseId, (await f.patternRow(baseId))!.currentRev);
  expect(withdraw.state).toBe('proposed');
  expect(await f.read()).toHaveLength(1);
  await f.decide(withdraw.proposals[0]!);
  expect((await f.patternRow(baseId))?.data).toMatchObject({ withdrawn: true });
  expect(await f.read()).toEqual([]);
  expect(await f.states([baseId])).toEqual([]);
  await f.teach(a1, 2, 2, false);
  expect((await f.patternRow(baseId))?.data).toMatchObject({ withdrawn: true });
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 学习者合并/追加不崩溃且撤权收窄不回滚', async db => {
  const { f, a1 } = await taughtFixture(db, 'attempt-644-c1');
  const baseId = (await f.patterns())[0]!.id as FactId;
  const customId = misconceptionPatternId(f.concept, 'tag:custom');
  const custom = await f.define('custom', f.customPattern(a1, 2, '1', 'teaching', 'tag:custom'));
  expect((await f.decide(custom.proposals[0]!)).wrote).toHaveLength(1);
  expect((await f.patternRow(customId))?.purpose).toEqual(['storage', 'teaching']);
  const merge = await f.merge('merge-to-custom', baseId, 2, customId, 1);
  expect((await f.decide(merge.proposals[0]!)).state).toBe('done');
  expect((await f.patternRow(baseId))?.data).toMatchObject({ mergedIntoId: customId });
  const a2 = await f.submit('attempt-644-c2');
  expect(await f.pointers()).toHaveLength(2);
  expect((await f.patternRow(customId))?.data).toMatchObject({
    sourceRefs: [expect.objectContaining({ id: a1, rev: 2 })],
  });
  const [beforeTeach] = await f.states([customId]);
  expect(beforeTeach?.value).toMatchObject({
    value: { support: expect.arrayContaining([
      expect.objectContaining({ id: a1 }),
      expect.objectContaining({ id: a2 }),
    ]) },
  });
  await f.teach(a2, 2, 1, true);
  expect((await f.patternRow(customId))?.purpose).toEqual(['storage', 'teaching']);
  await f.correct(a2, 2, '4');
  await f.rebut(a2, 'rebut-2');
  const [aggregated] = await f.states([customId]);
  expect(aggregated?.value).toMatchObject({
    value: {
      support: expect.arrayContaining([
        expect.objectContaining({ id: a1 }),
        expect.objectContaining({ id: a2 }),
      ]),
      contradict: expect.arrayContaining([
        expect.objectContaining({ origin: 'activity.workbookCorrection' }),
        expect.objectContaining({ origin: 'learner.cognitiveRebuttal' }),
      ]),
    },
  });
  const manifest = aggregated?.manifest as { inputs?: { kind: string; id?: string }[] };
  const pointerInputs = manifest.inputs
    ?.filter(input => input.kind === 'fact').map(input => input.id) ?? [];
  const pointerIds = (await f.pointers()).map(row => row.id);
  expect(pointerInputs).toEqual(expect.arrayContaining(pointerIds));
  expect(await f.pointers()).toHaveLength(4);
  const aggregatedItem = (await f.read()).find(item => item.value.patternId === customId);
  expect(aggregatedItem?.value.evidenceRefs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: a1 }),
    expect.objectContaining({ id: a2 }),
  ]));
  expect(aggregatedItem?.value.contradiction).toEqual(expect.arrayContaining([
    expect.objectContaining({ origin: 'activity.workbookCorrection' }),
    expect.objectContaining({ origin: 'learner.cognitiveRebuttal' }),
  ]));
  await f.teachCurrent(a1, false);
  expect((await f.patternRow(customId))?.purpose).toEqual(['storage']);
  expect((await f.patternRow(baseId))?.data).toMatchObject({ mergedIntoId: customId });
  expect(await f.states([baseId])).toEqual([]);
});

studioPgTest('MAN-644 知识边端点、合并重定向、反查、暂缓与跨学习者零泄漏', async db => {
  const { f, a1 } = await taughtFixture(db, 'attempt-644-d1');
  const baseId = (await f.patterns())[0]!.id as FactId;
  const payload = f.customPattern(a1, 2, '1', 'teaching');
  const customId = payload.id;
  const define = await f.define('edge', payload, 'teaching');
  await f.decide(define.proposals[0]!);
  const basis = await f.seedPitfallBasis(customId);
  const foreign = await f.seedOtherLearner();
  const foreignUse = { id: foreign.otherPattern, rev: 1 as const, accessEpoch: '0' as const };
  await expect(f.createEdge('foreign-edge', {
    ...basis.claim,
    to: { kind: 'misconception', sourceUse: foreignUse },
    sourceUses: [basis.claim.from.sourceUse, foreignUse],
  })).rejects.toThrow();
  const [edgeId, edge2Id] = [id('edge-1'), id('edge-2')];
  const verified = await f.verifyPitfallEdge('verified-1', edgeId, basis.claim, basis.proofId);
  expect(verified.state).toBe('done');
  expect((await f.undo(verified.commandId, 'undo-644-edge')).wrote).toMatchObject([{ id: edgeId }]);
  expect((await f.verifyPitfallEdge('verified-2', edge2Id, basis.claim, basis.proofId)).state).toBe('done');
  await expect(f.createEdge('forged-edge', {
    ...basis.claim, to: { kind: 'misconception', sourceUse: basis.questionUse },
  })).rejects.toThrow();
  const merge = await f.merge('merge-edge', customId, 1, baseId, 2);
  await f.decide(merge.proposals[0]!);
  const context = await f.pitfallContext();
  expect(context.links).toMatchObject([{
    edgeId: edge2Id, patternId: baseId, from: { kind: 'chapter', blockId: 'b1' },
  }]);
  expect(context.items.find(item => item.patternId === baseId)).toMatchObject({
    conceptTitle: '一元一次方程', links: [{ edgeId: edge2Id }],
    sources: expect.arrayContaining([expect.objectContaining({
      attemptId: a1, answer: '3', result: 'incorrect', prompt: '2+2=',
    })]),
  });
  const baseUse = { id: baseId, rev: 2 as const, accessEpoch: '1' as const };
  const qClaim = {
    kind: 'addresses_pitfall' as const, from: { kind: 'question' as const, sourceUse: basis.questionUse },
    to: { kind: 'misconception' as const, sourceUse: baseUse },
    sourceUses: [basis.questionUse, baseUse], scope: 'variant',
  };
  await f.hold(baseId, true);
  await expect(f.createEdge('edge-learner-held', qClaim)).rejects.toThrow();
  const held = await f.createEdge('edge-q-held', qClaim, 'companion');
  expect(await openRelationReview(db, f.content).accept(held.proposals[0]!))
    .toMatchObject({ status: 'expired' });
  await f.hold(baseId, false);
  const pending = await f.createEdge('edge-q', qClaim, 'companion');
  expect(pending.state).toBe('proposed');
  expect(await openRelationReview(db, f.content).accept(pending.proposals[0]!))
    .toMatchObject({ status: 'saved', undo_token: expect.any(String) });
  await f.hold(a1, true);
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
  await f.hold(a1, false);
  const edgeRev = (await f.patternRow(baseId))!.currentRev;
  const withdraw = await f.withdraw('withdraw-edge', baseId, edgeRev);
  await f.decide(withdraw.proposals[0]!);
  expect(await f.read()).toEqual([]);
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 异源合并、幂等并发、整卷追问、受助作答与申诉改判', async db => {
  const { f, a1 } = await taughtFixture(db, 'attempt-644-e1');
  const baseId = (await f.patterns())[0]!.id as FactId;
  const [c1, c2] = (await f.seedChecks(['modeling', 'execution'])) as [FactId, FactId];
  await f.append(c1, 1, '0', 'append-check-1');
  await f.append(c2, 1, '0', 'append-check-2');
  const source = (await f.findPattern('stage:modeling'))!;
  const target = (await f.findPattern('stage:execution'))!;
  const merge = await f.merge('merge-dual', source.id as FactId, 1, target.id as FactId, 1);
  await f.decide(merge.proposals[0]!);
  const [merged] = await f.states([target.id]);
  expect(merged?.value).toMatchObject({
    value: {
      support: expect.arrayContaining([
        expect.objectContaining({ id: c1, origin: 'activity.interactiveCheck' }),
        expect.objectContaining({ id: c2, origin: 'activity.interactiveCheck' }),
      ]),
    },
  });
  expect((merged?.manifest as { inputs?: { id: string }[] }).inputs?.map(input => input.id))
    .toEqual(expect.arrayContaining([source.id, target.id]));
  await f.wholePaperTurn(a1, 2, 'turn-644');
  expect(await f.pointers()).toHaveLength(3);
  await f.seedAppeal(a1, 2, '1', 'correct');
  expect((await f.read()).flatMap(item => item.value.support ?? []).some(ref => ref.id === a1)).toBe(false);
  const appealed = (await f.states([baseId]))[0]?.value as { value?: { support?: { id: string }[] } } | undefined;
  expect((appealed?.value?.support ?? []).some(ref => ref.id === a1)).toBe(false);
  const context = await f.pitfallContext();
  expect(context.links).toEqual([]);
  expect(context.items.some(item => item.sources.some(source => source.id === a1))).toBe(false);
  const [same1, same2, replayed] = await f.submitSame('attempt-644-same');
  expect(same1.attempts[0]!.id).toBe(same2.attempts[0]!.id);
  expect(replayed.attempts[0]!.id).toBe(same1.attempts[0]!.id);
  expect(await f.pointers()).toHaveLength(4);
  const sameAttemptId = factId(same1.attempts[0]!.id);
  await f.markHelpLevel(sameAttemptId);
  await f.teach(sameAttemptId, 2, 1, true);
  const helpedEvidence = (await f.read()).flatMap(item => item.value.evidenceRefs)
    .find(ref => ref.id === sameAttemptId);
  expect(helpedEvidence).toMatchObject({ id: sameAttemptId, helpLevel: 'hinted', result: 'incorrect' });
});

studioPgTest('MAN-644 R3 伙伴草稿、originActor 与父作答/父回合联动', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-f1');
  const baseId = (await f.patterns())[0]!.id as FactId;
  const a2 = await f.submit('attempt-644-f2');
  const auto = (await f.patternRow(baseId))!;
  expect(auto.currentRev).toBe(2);
  expect(auto.data).toMatchObject({
    sourceRefs: expect.arrayContaining([
      expect.objectContaining({ id: a1 }),
      expect.objectContaining({ id: a2 }),
    ]),
  });
  expect(await f.factSticky(baseId)).toBe(false);
  expect(await f.revisionAuthor(baseId, 2)).toBe('companion');
  await f.teach(a1, 1, 1, true);
  await f.teach(a2, 2, 1, true);
  expect((await f.patternRow(baseId))?.purpose).toEqual(['storage', 'teaching']);
  await db.query('UPDATE facts SET sticky=true WHERE learner_id=$1 AND id=$2', [studioLearner, baseId]);
  const stickyRev = (await f.patternRow(baseId))!.currentRev;
  const checkId = id('companion-check');
  await recordCompanionCheck(f, checkId);
  expect((await f.patternRow(baseId))?.currentRev).toBe(stickyRev);
  expect((await f.patternRow(baseId))?.purpose).toEqual(['storage', 'teaching']);
  expect(await f.factSticky(baseId)).toBe(true);
  const checkPointer = (await f.pointers()).find(row =>
    (row.data as { source?: { id?: string } }).source?.id === checkId);
  expect(checkPointer).toBeDefined();
  expect(await f.revisionAuthor(checkPointer!.id as FactId, 1)).toBe('companion');
  expect((await f.patternRow(baseId))?.data).toMatchObject({
    sourceRefs: expect.not.arrayContaining([expect.objectContaining({ id: checkId })]),
  });
  await f.correct(a2, 2, '4');
  const correctionPatternId = await f.approveCorrection('tag:correction-parent', 'teaching');
  expect((await f.patternRow(correctionPatternId))?.purpose).toEqual(['storage', 'teaching']);
  await f.teachCurrent(a2, false);
  expect((await f.patternRow(correctionPatternId))?.purpose).toEqual(['storage']);
  expect((await f.patternRow(baseId))?.purpose).toEqual(['storage']);
  expect(await f.factSticky(baseId)).toBe(true);
  await expect(f.run({
    requestId: 'grant-copy-644',
    type: 'learner.appendMisconception',
    purpose: 'storage',
    actor: 'companion',
    input: { id: a1, rev: 2, accessEpoch: '1' },
  })).resolves.toMatchObject({ state: 'done' });
  expect((await f.patternRow(baseId))?.purpose).toEqual(['storage']);
  const { turnId, patterns } = await seedParentTurnPatterns(f);
  const expectAccess = async (purpose: string[]) => {
    for (const id of patterns) expect((await f.patternRow(id))?.purpose).toEqual(purpose);
  };
  await expectAccess(['storage', 'teaching']);
  await f.hold(turnId, true);
  await expectAccess(['storage']);
  for (const id of patterns) expect(await f.states([id])).toEqual([]);
  await f.hold(turnId, false);
  await expectAccess(['storage', 'teaching']);
  for (const id of patterns) expect(await f.states([id])).not.toEqual([]);
});

studioPgTest('MAN-644 R3 拍卷图谱不为暂缓错因模式授予教学边', async db => {
  const { f } = await taughtFixture(db, 'attempt-644-g1');
  const patternId = (await f.patterns())[0]!.id as FactId;
  await f.hold(patternId, true);
  const { sync, edgePurpose } = await seedIntakePitfallGraph(f, patternId);
  expect((await sync('held-644')).state).toBe('done');
  expect(await edgePurpose()).toEqual(['storage']);
  await f.hold(patternId, false);
  expect((await sync('unheld-644')).state).toBe('done');
  expect(await edgePurpose()).toEqual(expect.arrayContaining(['storage', 'teaching']));
});

studioPgTest('MAN-644 R4 来源暂缓或撤回时模式用途 fail-closed', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-r4-f1');
  const a2 = await f.submit('attempt-644-r4-f2');
  await f.teachCurrent(a1, true);
  const patternId = await approveSourcePattern(f, 'fail-closed', [a1, a2]);
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage']);
  await f.hold(a2, true);
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage']);
  await f.hold(a2, false);
  await db.query(
    'UPDATE facts SET retracted_rev=current_rev WHERE learner_id=$1 AND id=$2',
    [studioLearner, a2],
  );
  const align = await f.run({
    requestId: 'align-r4-retracted-644',
    type: 'learner.alignMisconceptionPatternPurpose',
    purpose: 'storage',
    actor: 'learner',
    input: { id: patternId },
  });
  expect(align.state).toBe('done');
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage']);
});

studioPgTest('MAN-644 R4 解除模式本体暂缓后校准用途', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-r4-t1');
  await f.teachCurrent(a1, true);
  const patternId = (await f.patterns())[0]!.id as FactId;
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage', 'teaching']);
  await f.hold(patternId, true);
  await f.teachCurrent(a1, false);
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage', 'teaching']);
  await f.hold(patternId, false);
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage']);
});

studioPgTest('MAN-644 R4 指针检索按概念与模式族隔离', async db => {
  const f = await fixture(db);
  const checkId = id('r4-check');
  await seedCompanionCheck(f, checkId);
  const patternId = await f.approveTurnSource('r4-state', checkId, 'activity.interactiveCheck');
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage', 'teaching']);
  const { m2, legacy } = await seedPointerIsolation(f, checkId);
  await f.host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [f.concept] });
  }));
  const [state] = await f.states([patternId]);
  expect(state).toBeDefined();
  const manifest = state?.manifest as { inputs?: { kind: string; id?: string }[] };
  expect(manifest.inputs?.some(input => input.id === m2)).toBe(false);
  expect(manifest.inputs?.some(input => input.id === legacy)).toBe(false);
  const slotRef = {
    learner: studioLearner, type: misconceptionStateType, key: patternId,
  };
  const slot = () => f.host.snapshot(tx => f.host.read(tx, 'teaching').slot(slotRef, { mode: 'following' }));
  expect((await slot()).outcome.kind).toBe('value');
  await f.eraseFact('learner', true, m2, 1, 'erase-r4-m2');
  expect(await f.states([patternId])).toHaveLength(1);
  expect((await slot()).outcome.kind).toBe('value');
});
