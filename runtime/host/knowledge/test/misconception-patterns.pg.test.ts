import { expect } from 'vitest';
import { factId, type FactId } from '@mangekyo/kernel/host-api';
import { misconceptionPatternId } from '@mangekyo/module-learner/views/misconception-pattern';
import { openRelationReview } from '../organizer-relations.ts';
import { misconceptionFixture, misconceptionTestId as id, studioPgTest } from './fixtures/misconception.ts';

studioPgTest('MAN-644 模式身份、授权收窄、生命周期与永久删除', async db => {
  const f = await misconceptionFixture(db);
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
  await f.publish(a1, 'relapsed');
  expect((await f.read())[0]?.value.state).toMatchObject({
    status: 'relapsed', competition: { loadStatus: 'relapsed_under_load' },
  });
  const erase = (actor: 'learner' | 'companion', confirmed: boolean) =>
    f.eraseAttempt(actor, confirmed, a1, 4, 'erase-644');
  await expect(erase('companion', true)).rejects.toMatchObject({ status: 403 });
  await expect(erase('learner', false)).rejects.toMatchObject({ status: 403 });
  expect((await erase('learner', true)).stages.accessBlocked).toBe(true);
  expect(await f.read()).toEqual([]);
  expect(await f.states([patternId])).toEqual([]);
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 语义合并、撤回、暂缓与拒绝路径', async db => {
  const f = await misconceptionFixture(db);
  const a1 = await f.submit('attempt-644-b1');
  await f.teach(a1, 1, 1, true);
  const baseId = (await f.patterns())[0]!.id as FactId;
  const customId = misconceptionPatternId(f.concept, 'tag:careless');
  const payload = f.customPattern(a1, 2, '1');
  const rejected = await f.define('reject', payload);
  expect(rejected.state).toBe('proposed');
  expect((await f.decide(rejected.proposals[0]!, 'reject')).state).toBe('rejected');
  expect(await f.patterns()).toHaveLength(1);
  const defined = await f.define('accept', payload);
  expect(await f.define('accept', payload)).toEqual(defined);
  expect((await f.decide(defined.proposals[0]!)).wrote).toHaveLength(1);
  expect(await f.patterns()).toHaveLength(2);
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
  const merge = await f.merge('merge-644', customId, 1, baseId, 2);
  expect(merge.state).toBe('proposed');
  expect((await f.patternRow(customId))?.data).toMatchObject({ mergedIntoId: null });
  await f.decide(merge.proposals[0]!);
  expect((await f.patternRow(customId))?.data).toMatchObject({ mergedIntoId: baseId });
  expect(await f.states([customId])).toEqual([]);
  expect((await f.states([baseId]))[0]?.value).toMatchObject({
    value: { patternId: baseId, confirmed: true },
  });
  await expect(f.mergeDirect(baseId, customId, 2, 2)).rejects.toThrow();
  await f.hold(a1, true);
  expect(await f.read()).toEqual([]);
  expect(await f.states([baseId])).toEqual([]);
  await expect(f.directDefine('define-held-644', {
    ...f.customPattern(a1, 2, '1', 'teaching'),
    id: misconceptionPatternId(f.concept, 'tag:held'),
    patternKey: 'tag:held', purpose: 'teaching',
  })).rejects.toThrow();
  await f.hold(a1, false);
  expect(await f.read()).toHaveLength(1);
  await f.hold(baseId, true);
  expect(await f.read()).toEqual([]);
  expect(await f.states([baseId])).toEqual([]);
  await f.hold(baseId, false);
  const withdraw = await f.withdraw('withdraw-644', baseId, 2);
  expect(withdraw.state).toBe('proposed');
  expect(await f.read()).toHaveLength(1);
  await f.decide(withdraw.proposals[0]!);
  expect((await f.patternRow(baseId))?.data).toMatchObject({ withdrawn: true });
  expect(await f.read()).toEqual([]);
  expect(await f.states([baseId])).toEqual([]);
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 知识边端点、合并重定向、反查与撤权零泄漏', async db => {
  const f = await misconceptionFixture(db);
  const a1 = await f.submit('attempt-644-c1');
  await f.teach(a1, 1, 1, true);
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
  const withdraw = await f.withdraw('withdraw-edge', baseId, 2);
  await f.decide(withdraw.proposals[0]!);
  expect(await f.read()).toEqual([]);
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 异源跨阶段合并、幂等并发、整卷追问与申诉改判', async db => {
  const f = await misconceptionFixture(db);
  const a1 = await f.submit('attempt-644-d1');
  await f.teach(a1, 1, 1, true);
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
