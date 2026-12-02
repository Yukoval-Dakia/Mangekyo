import { expect } from 'vitest';
import { factId, type Tick } from '../../../kernel/src/declarations/ids.ts';
import { stableId, studioLearner } from '../identity.ts';
import { w4RoutePack } from '../w4-routes.ts';
import { openCarePause } from '../care-pause.ts';
import { openKnowledgeMaintenance } from '../research-maintenance.ts';
import { runLivingMineMaintenanceAddons } from '../../../modules/companion/living-mine-host.ts';
import { buildAuthoredTextbookCommands } from '../../../modules/content/textbook-authoring.ts';
import { loadStudioTestModules, studioFactEpoch, studioTestCommands } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { mockProviderSettings } from './fixtures/studio-config.ts';
import { mutateFactAccess, seedDerivationSlot, seedStudioFact, simpleQuestionAsset, studioPgTest } from './fixtures/studio-pg.ts';

studioPgTest('W4 host: gardening inbox/actions/undo, living-mine radar, playbook effectiveness, foreground yield', async db => {
  const [activity, capture, companion, content, learner, plan] = await loadStudioTestModules('activity', 'capture', 'companion', 'content', 'learner', 'plan');
  const { sendAs: send } = studioTestCommands(db, [activity, capture, companion, content, learner, plan], 'w4-seed', 'storage');
  const carePause = openCarePause(db, companion);
  let agentCalls = 0;
  const maintenance = openKnowledgeMaintenance(db, {
    content, activity, carePause,
    agent: async () => { agentCalls += 1; return { proposal: { shouldAct: true, rationale: 't', suggestedEdges: [], suggestedSummaryUpdates: [] }, usage: { model: 'm', durationMs: 1 } }; },
    loadProvider: async () => ({ ...mockProviderSettings({ id: 'mock', baseUrl: 'http://127.0.0.1:3425/v1', model: 'mock', reasoningEffort: 'low', apiKey: '' }), allowSearch: false }) as never,
  });
  const { origin, close } = await startStudioHttp(db, { carePause, routePacks: [w4RoutePack(db, { carePause, content, learner })] });
  const api = studioJsonApi<any>(origin), epochOf = studioFactEpoch(db);
  const id = (key: string, ...more: string[]) => factId(stableId('w4', key, ...more));
  const gardening = () => api('GET', '/api/kb/gardening');
  const act = (body: unknown) => api('POST', '/api/kb/gardening/actions', body);
  const undoAct = (body: unknown) => api('POST', '/api/kb/gardening/undo', body);
  const readCurrent = async (fact: string) => (await db.snapshot({ learner: studioLearner }, tx => tx.query<{ rev: number; data: any; author: string }>(
    `SELECT f.current_rev AS rev, r.data, r.author FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.id=$2`, [studioLearner, fact]))).rows[0];
  const setPurposes = (ids: readonly string[], purposes: readonly string[]) => db.tx({ learner: studioLearner }, async tx => {
    await tx.query('UPDATE facts SET purpose=$3 WHERE learner_id=$1 AND id=ANY($2::text[])', [studioLearner, ids, purposes]);
    await tx.query('UPDATE fact_revs SET purpose=$3 WHERE learner_id=$1 AND fact_id=ANY($2::text[])', [studioLearner, ids, purposes]);
  });
  try {
    const nid = id('witness');
    await send('activity.organizerCreateNote', 'witness', { id: nid, title: '见证笔记', markdown: '见证', materialId: null });
    await setPurposes([nid], ['storage', 'teaching', 'background-research']);
    const witnessUse = { id: nid, rev: 1, accessEpoch: await epochOf(nid) };
    const concept = (key: string, name: string) => send('content.createKnowledgeEntity', key, {
      id: id(key), purpose: 'storage', entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [witnessUse] },
    });
    const c1 = id('c1'), c2 = id('c2'), cS = id('cSticky'), cP = id('cPeer'), cGone = id('cGone'), c5 = id('c5');
    const cD1 = id('cD1'), cD2 = id('cD2'), cE1 = id('cE1'), cE2 = id('cE2');
    const conceptData = (title: string, defined = false) => ({ kind: 'concept', title, aliases: [], merged_into: null, basis: [],
      blocks: defined ? [{ id: 'def', parentId: null, body: { kind: 'text', text: `${title}的独立定义` } }] : [] });
    const tick = '1' as Tick;
    await db.tx({ learner: studioLearner }, async tx => {
      for (const [cid, title, sticky, defined] of [[c1, '极限', false, true], [c2, '极限', false, true], [cS, '无穷小', true, false], [cP, '无穷小', false, false], [cD1, '导数', false, false], [cD2, '导数', false, false], [cE1, '连续', false, true], [cE2, '连续', false, true]] as const) {
        await seedStudioFact(tx, tick, cid, 'content.asset', conceptData(title, defined), ['storage'], { sticky, author: defined ? 'learner' : 'companion', commandId: 'seed' });
      }
    });
    await concept('cGone', '临时概念'); await concept('c5', '压缩目标概念');
    const qS = id('qStale'), qEmpty = id('qEmpty'), tbStale = id('tbStale'), qUsed = id('qUsed'), usedPaper = id('usedPaper');
    for (const [k, qid, title] of [['qStale', qS, '闲置草稿题'], ['qUsed', qUsed, '已出卷作答草稿题'], ['qEmpty', qEmpty, '悬空引用载题']] as const)
      await send('content.saveQuestion', k, { id: qid, asset: simpleQuestionAsset(title) });
    await send('content.createTextbookPage', 'tbStale', { id: tbStale, clientEditSeq: 1, purpose: ['storage'],
      page: { title: '闲置伴生草稿页', updatedAt: new Date(0).toISOString(), blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '草稿' } }], tags: ['studio:companion-generated'] } }, 'companion');
    await db.tx({ learner: studioLearner }, async tx => {
      await seedStudioFact(tx, tick, usedPaper, 'activity.workbookPaper', { title: '测试卷', questions: [{ id: 'it1', sourceQuestionRef: { id: qUsed, rev: 1 } }] }, ['storage'], { commandId: 'seed' });
      await tx.query('UPDATE learners SET clock = clock + $2 WHERE id = $1', [studioLearner, 24 * 90 + 10]);
      await tx.query('UPDATE facts SET changed_tick = 1, created_tick = 1 WHERE learner_id=$1 AND id=ANY($2::text[])', [studioLearner, [qS, qUsed, tbStale]]);
    });
    const [emptyUse, goneUse] = await Promise.all([qEmpty, cGone].map(async fid => ({ id: fid, rev: 1, accessEpoch: await epochOf(fid) })));
    await send('content.createKnowledgeEdge', 'eMiss', { id: id('eMiss'), purpose: 'storage', edge: {
      kind: 'targets_concept', scope: 't', from: { kind: 'question', sourceUse: emptyUse }, to: { kind: 'concept', sourceUse: goneUse }, sourceUses: [emptyUse, goneUse] } });
    await mutateFactAccess(db, cGone, { retract: true });
    const secret = id('secretEntity');
    await concept('secretEntity', '撤权保密概念');
    await mutateFactAccess(db, secret, { purpose: ['teaching'] });
    for (const key of ['n1', 'n2', 'n3'])
      await send('activity.organizerCreateNote', key, { id: id(key), title: `避坑${key}`, markdown: `踩坑细节${key}`, materialId: null });
    await db.tx({ learner: studioLearner }, async tx => {
      for (const key of ['n1', 'n2', 'n3']) await tx.query(
        `UPDATE fact_revs SET data = jsonb_set(data, '{source}', $3::jsonb) WHERE learner_id=$1 AND fact_id=$2 AND rev=1`,
        [studioLearner, id(key), JSON.stringify({ id: c5, title: '压缩目标概念' })]);
    });

    const inbox0 = await gardening();
    expect(inbox0.status).toBe(200);
    const plan0 = inbox0.body;
    expect(plan0.radar.duplicateConcepts.length).toBeGreaterThanOrEqual(2);
    expect(plan0.radar.compressionCandidates.some((c: any) => c.targetId === c5)).toBe(true);
    expect(plan0.radar.danglingReferences.some((d: any) => d.targetId === cGone && d.reason === 'revoked')).toBe(true);
    const pendingGreenQ = plan0.green.find((g: any) => g.actionId === `green:archive_draft:question:${qS}`);
    expect(pendingGreenQ).toBeTruthy();
    expect(pendingGreenQ.undo_token).toBe('');
    expect(plan0.green.some((g: any) => g.actionId === `green:archive_draft:question:${qUsed}`)).toBe(false);
    expect(plan0.red.some((r: any) => r.assetId === cS && r.rule === 'sticky_protected')).toBe(true);
    const serialized = JSON.stringify(plan0);
    expect(serialized.includes('撤权保密概念')).toBe(false);
    expect(serialized.includes(secret)).toBe(false);
    expect(plan0.radar.excludedCount).toBeGreaterThanOrEqual(2);
    const dupPair = plan0.yellow.find((y: any) => y.proposalKind === 'merge_duplicate_concepts' && y.targetIds.includes(c1) && y.targetIds.includes(c2));
    expect(dupPair).toBeTruthy();
    expect(plan0.green.some((g: any) => g.actionKind === 'normalize_equivalent_alias' && g.targetId === cD1 && g.preview.keepId === cD2)).toBe(true);
    expect(plan0.yellow.some((y: any) => y.proposalKind === 'merge_duplicate_concepts' && (y.targetIds.includes(cD1) || y.targetIds.includes(cD2)))).toBe(false);
    const emergencyYellow = plan0.yellow.find((y: any) => y.proposalKind === 'propose_emergency_card');
    expect(emergencyYellow).toBeTruthy();
    expect(plan0.yellow.some((y: any) => y.proposalKind === 'merge_duplicate_concepts' && (y.targetIds.includes(cS) || y.targetIds.includes(cP)))).toBe(false);

    const mergePayload = { requestId: 'w4-merge-1x', action: 'accept', proposalId: dupPair.proposalId, proposalKind: dupPair.proposalKind, targetIds: dupPair.targetIds };
    expect((await act(mergePayload)).status).toBe(200);
    const mergeId = dupPair.detail.mergeEntityId, keepId = dupPair.detail.keepEntityId;
    expect((await readCurrent(mergeId))!.data.merged_into).toBe(keepId);
    expect((await act(mergePayload)).status).toBe(200);
    expect((await act({ requestId: 'w4-merge-1x', action: 'dismiss', proposalId: dupPair.proposalId })).body?.code).toBe('duplicate_request_conflict');
    expect((await act({ requestId: 'w4-wm-1a', action: 'dismiss', proposalId: 'yellow:never', deletionWatermark: '999999' })).status).toBe(409);

    expect((await act({ requestId: 'w4-em-1x', action: 'accept', proposalId: emergencyYellow.proposalId, proposalKind: emergencyYellow.proposalKind, targetIds: emergencyYellow.targetIds })).status).toBe(200);
    const inbox1 = await gardening();
    const emergencyGreen = inbox1.body.green.find((g: any) => String(g.actionId).startsWith('green:emergency_card:'));
    expect(emergencyGreen).toBeTruthy();
    const pageRow = await readCurrent(emergencyGreen.targetId);
    expect(pageRow?.data.title).toContain('急救卡');
    expect(pageRow?.author).toBe('companion');
    expect(inbox1.body.yellow.some((y: any) => y.proposalId === emergencyYellow.proposalId)).toBe(false);

    const greenAction = plan0.green.find((g: any) => g.actionId === `green:archive_draft:question:${qS}`);
    expect((await act({ requestId: 'w4-green-1x', action: 'apply_green', actionId: greenAction.actionId })).status).toBe(200);
    const executed = (await gardening()).body.green.find((g: any) => g.actionId === greenAction.actionId);
    expect(executed.undo_token).toBeTruthy();
    const greenMeta = (await db.snapshot({ learner: studioLearner }, tx => tx.query<{ result: any }>(
      `SELECT result FROM effects WHERE learner_id=$1 AND step_key=$2 AND label='kb-gardening-green'`, [studioLearner, `green:w4-green-1x:${greenAction.actionId}`]))).rows[0]?.result;
    expect(greenMeta?.newRev).toBeGreaterThanOrEqual(1);
    expect((greenMeta?.commandIds ?? []).length).toBeGreaterThanOrEqual(1);
    const questionState = async () => (await db.snapshot({ learner: studioLearner }, tx => tx.query<{ data: any }>(
      `SELECT r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type='content.questionState' AND r.data->>'questionId'=$2`, [studioLearner, qS]))).rows[0]?.data;
    expect((await questionState())?.restrictions.length).toBe(1);
    expect(await undoAct({ requestId: 'w4-undo-1x', actionId: greenAction.actionId, undo_token: executed.undo_token })).toMatchObject({ status: 200, body: { status: 'undone', actionId: greenAction.actionId } });
    expect((await questionState())?.restrictions.length).toBe(0);
    expect((await undoAct({ requestId: 'w4-undo-2x', actionId: greenAction.actionId, undo_token: 'undo:wrong' })).status).toBe(404);
    expect((await undoAct({ requestId: 'w4-undo-3x', actionId: greenAction.actionId, undo_token: executed.undo_token })).status).toBe(409);
    expect((await act({ requestId: 'w4-green-2x', action: 'apply_green', actionId: greenAction.actionId })).status).toBe(200);
    const executed2 = (await gardening()).body.green.find((g: any) => g.actionId === greenAction.actionId);
    expect(executed2.undo_token).toBeTruthy();
    expect(executed2.undo_token).not.toBe(executed.undo_token);
    expect((await undoAct({ requestId: 'w4-undo-4x', actionId: greenAction.actionId, undo_token: executed2.undo_token })).status).toBe(200);
    expect((await questionState())?.restrictions.length).toBe(0);

    const tbActionId = `green:archive_draft:textbook_page:${tbStale}`;
    expect((await act({ requestId: 'w4-tb-arch-1', action: 'apply_green', actionId: tbActionId })).status).toBe(200);
    expect((await readCurrent(tbStale))?.data.archived).toBe(true);
    const tbGreen = (await gardening()).body.green.find((g: any) => g.actionId === tbActionId);
    await mutateFactAccess(db, tbStale, { purpose: ['teaching'] });
    expect(JSON.stringify((await gardening()).body).includes('闲置伴生草稿页')).toBe(false);
    expect((await undoAct({ requestId: 'w4-tb-undo-denied', actionId: tbActionId, undo_token: tbGreen.undo_token })).status).toBe(403);
    await mutateFactAccess(db, tbStale, { purpose: ['storage'] });
    expect((await undoAct({ requestId: 'w4-tb-undo-1', actionId: tbActionId, undo_token: tbGreen.undo_token })).status).toBe(200);
    expect((await readCurrent(tbStale))?.data.archived).toBeFalsy();

    const remaining = (await gardening()).body.yellow;
    expect(remaining.length).toBeGreaterThanOrEqual(2);
    expect((await act({ requestId: 'w4-batch-bad', batch: true, action: 'dismiss', proposals: [
      { proposalId: remaining[0].proposalId, proposalKind: remaining[0].proposalKind, targetIds: remaining[0].targetIds },
      { proposalId: 'yellow:bogus', proposalKind: 'merge_duplicate_concepts', targetIds: [] },
    ] })).status).toBe(404);
    expect((await gardening()).body.yellow.some((y: any) => y.proposalId === remaining[0].proposalId)).toBe(true);
    expect((await act({ requestId: 'w4-batch-ok', batch: true, action: 'dismiss',
      proposals: remaining.slice(0, 2).map((y: any) => ({ proposalId: y.proposalId, proposalKind: y.proposalKind, targetIds: y.targetIds })) })).status).toBe(200);
    expect((await gardening()).body.yellow.some((y: any) => y.proposalId === remaining[0].proposalId || y.proposalId === remaining[1].proposalId)).toBe(false);
    expect(await act({ requestId: 'w4-red-1', action: 'accept', proposalId: `yellow:merge:${[cS, cP].sort().join('::')}`, proposalKind: 'merge_duplicate_concepts', targetIds: [cS, cP].sort() })).toMatchObject({ status: 403, body: { code: 'red_guardrail' } });

    const radar1 = await api('GET', '/api/research/radar');
    expect(radar1).toMatchObject({ status: 200, body: { maintenancePaceShare: 0.2, foregroundActive: false } });
    expect(radar1.body.warmBackfillBatch.budgetShare).toBeLessThanOrEqual(0.2);
    expect(radar1.body.radar.metrics.supply_shortages.count).toBeGreaterThanOrEqual(1);
    await db.tx({ learner: studioLearner }, async tx => {
      await tx.query(`INSERT INTO slot_state (learner_id, slot_type, slot_key, scope_keys) VALUES ($1,'activity.teachingFeedback','fg','{}')`, [studioLearner]);
      await tx.query(`INSERT INTO work (learner_id, id, slot_type, slot_key, deriver, state, execution_ref) VALUES ($1,'wfg1','activity.teachingFeedback','fg','activity/test','pending','exfg1')`, [studioLearner]);
    });
    expect((await api('GET', '/api/research/radar')).body).toMatchObject({ foregroundActive: true, warmBackfillBatch: { selected: [], blockedReason: 'foreground_active' } });
    expect(await maintenance.run({ force: false, now: () => new Date() })).toMatchObject({ ran: false, reason: 'yielded_to_foreground' });
    expect(agentCalls).toBe(0);
    await carePause.pause('test', Date.now());
    expect((await api('GET', '/api/research/radar')).body.radar).toMatchObject({ carePaused: true, totalActionableCount: 0 });
    await carePause.resume();
    await db.tx({ learner: studioLearner }, tx => tx.query('DELETE FROM work WHERE learner_id=$1', [studioLearner]));

    const pbPos = id('pbPos'), pbNeg = id('pbNeg'), pbSticky = id('pbSticky');
    await db.tx({ learner: studioLearner }, async tx => {
      for (const [pb, strategy, verdict, eligible] of [[pbPos, '正向策略', 'positive', 8], [pbNeg, '负向策略', 'negative', 8], [pbSticky, '置顶负向', 'negative', 8]] as const) {
        await seedStudioFact(tx, tick, pb, 'learner.playbook', { version: 1, strategyId: strategy, preconditions: ['前置'],
          strategy_steps: [strategy], counterexamples: [], exit_conditions: ['退出'], reflection: { rationale: '依据', metric: '指标', evidence_refs: [witnessUse] } },
          ['storage', 'background-research', 'teaching'], { author: 'companion', commandId: 'seed', sticky: pb === pbSticky });
        await seedDerivationSlot(tx, tick, {
          id: id('lift', strategy), slotType: 'learner.interventionLift', slotKey: JSON.stringify([pb, 1]), deriver: 'learner/intervention-lift@1', rememberHead: false,
          value: { kind: 'value', value: { playbookId: pb, version: 1, strategyId: strategy, verdict, pairedMean: verdict === 'positive' ? 0.4 : -0.4, interval: [0.1, 0.7], eligible, unresolved: 0, pending: 0, verificationRefs: [witnessUse] } },
          manifest: {},
        });
      }
    });
    const eff = await api('GET', '/api/research/playbooks/effectiveness');
    expect(eff).toMatchObject({ status: 200, body: { carePaused: false } });
    expect(eff.body.verifiedPlaybooks.some((p: any) => p.playbookId === pbPos)).toBe(true);
    const demotedNeg = eff.body.demotedStrategies.find((p: any) => p.playbookId === pbNeg);
    expect(demotedNeg?.gardeningProposal).toBeTruthy();
    const demotedSticky = eff.body.demotedStrategies.find((p: any) => p.playbookId === pbSticky);
    expect(demotedSticky?.stickyProtected).toBe(true);
    expect(demotedSticky?.gardeningProposal).toBeUndefined();
    const retirePid = `yellow:retire_playbook:${demotedNeg.gardeningProposal.dedupKey}`;
    await carePause.pause('test-paused-retire', Date.now() + 1);
    expect((await api('GET', '/api/research/playbooks/effectiveness')).body).toMatchObject({ carePaused: true, verifiedPlaybooks: [] });
    expect((await act({ requestId: 'w4-retire-paused', action: 'accept', proposalId: retirePid })).status).toBe(404);
    await carePause.resume();
    expect((await gardening()).body.yellow.some((y: any) => y.proposalId === retirePid)).toBe(true);
    expect((await act({ requestId: 'w4-retire-1', action: 'accept', proposalId: retirePid })).status).toBe(200);
    expect((await readCurrent(pbNeg))!.rev).toBe(2);
    expect(await act({ requestId: 'w4-retire-sticky', action: 'accept', proposalId: `yellow:retire_playbook:retire-playbook/${pbSticky}/1/${id('lift', '置顶负向')}` })).toMatchObject({ status: 403, body: { code: 'red_guardrail' } });

    const addonsSnaps = new Map<string, any>([
      [cS, { ref: { id: cS, rev: 1 }, type: 'content.asset', purpose: ['storage'], value: { kind: 'concept', title: '置顶概念' } }],
      [c5, { ref: { id: c5, rev: 1 }, type: 'content.asset', purpose: ['storage'], value: { kind: 'concept', title: '可压缩概念' } }],
      ...['n1', 'n2', 'n3'].map(k => [id(k), { ref: { id: id(k), rev: 1 }, type: 'activity.organizerNote', purpose: ['storage'], value: { title: k, markdown: k, source: { id: cS } } }] as const),
      ...['a1', 'a2', 'a3'].map(k => [id(k), { ref: { id: id(k), rev: 1 }, type: 'activity.workbookAttempt', purpose: ['storage'], value: { feedback: [{ result: 'incorrect', errorStage: 'concept' }] } }] as const),
    ]);
    let compressCalled = 0, reinterpretCalled = 0;
    const mockCard = { draft: { mode: 'cheatsheet', title: '考前急救卡', summary: '核心避坑摘要', sections: [{ heading: '错因坑', kind: 'pitfall', body: '注意极限前提条件。' }, { heading: '速查单', kind: 'checklist', body: '三步核查极限存在性。' }] } };
    const addonBase = { snapshots: addonsSnaps, purpose: 'storage' as const, teachingIds: new Set<string>(), executeCommand: async () => ({ state: 'done' as const }), compressionPurpose: 'storage' as const, buildCommands: (o: unknown) => buildAuthoredTextbookCommands(o as never) as never };
    await runLivingMineMaintenanceAddons({ ...addonBase, stickyIds: new Set([cS, id('a1'), id('a2'), id('a3')]), nowMs: 1,
      witnesses: () => [{ id: c5, rev: 1, accessEpoch: '0', type: 'content.asset', kind: 'concept', title: '可压缩概念' }],
      modelCall: async (_s, _i, fn) => ({ outcome: 'ok', value: await fn('pe1') }),
      compress: async () => { compressCalled += 1; return mockCard; }, reinterpret: async () => { reinterpretCalled += 1; return { proposals: [] }; } });
    expect([compressCalled, reinterpretCalled]).toEqual([0, 0]);
    expect((await runLivingMineMaintenanceAddons({ ...addonBase, stickyIds: new Set(), nowMs: 2,
      witnesses: () => [{ id: cS, rev: 1, accessEpoch: '0', type: 'content.asset', kind: 'concept', title: '置顶概念' }],
      modelCall: async (_s, _i, fn) => ({ outcome: 'ok', value: await fn('pe2') }), compress: async () => mockCard })).compressedEmergencyCards).toBe(1);

    expect(JSON.stringify((await api('GET', '/api/research/radar')).body).includes(c5)).toBe(true);
    await mutateFactAccess(db, nid, { purpose: ['teaching'] });
    expect((await api('GET', '/api/research/playbooks/effectiveness')).body.verifiedPlaybooks).toEqual([]);
    const radarAfterRevoke = JSON.stringify((await api('GET', '/api/research/radar')).body);
    expect(radarAfterRevoke.includes(c5)).toBe(false);
    expect(radarAfterRevoke.includes('压缩目标概念')).toBe(false);

    const cCoarse = id('cCoarse');
    await db.tx({ learner: studioLearner }, async tx => {
      await seedStudioFact(tx, tick, cCoarse, 'content.asset', conceptData('超粗概念'), ['storage'], { commandId: 'seed' });
      for (let i = 0; i < 25; i += 1) await seedStudioFact(tx, tick, id('cCoarseQ', String(i)), 'content.asset',
        { kind: 'question', title: `粗题${i}`, blocks: [{ id: 'r', parentId: null, body: { kind: 'related', allOf: [{ field: 'concept', id: cCoarse }] } }] }, ['storage'], { commandId: 'seed' });
    });
    const splitProp = (await gardening()).body.yellow.find((y: any) => y.proposalKind === 'propose_split_coarse_concept' && y.targetIds.includes(cCoarse));
    expect(splitProp).toBeTruthy();
    expect(await act({ requestId: 'w4-split-no-children', action: 'accept', proposalId: splitProp.proposalId })).toMatchObject({ status: 400, body: { code: 'split_children_required' } });
    expect((await gardening()).body.yellow.some((y: any) => y.proposalId === splitProp.proposalId)).toBe(true);

    await setPurposes([qEmpty, mergeId, keepId], ['storage', 'teaching']);
    const mergeHead = (await db.snapshot({ learner: studioLearner }, tx => tx.query<{ rev: number; epoch: string }>(
      'SELECT current_rev AS rev, access_epoch::text AS epoch FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, mergeId]))).rows[0]!;
    const eRep = id('eRepoint');
    const qRepUse = { id: qEmpty, rev: 1, accessEpoch: await epochOf(qEmpty) }, mRepUse = { id: mergeId, rev: mergeHead.rev, accessEpoch: mergeHead.epoch };
    await send('content.createKnowledgeEdge', 'eRep', { id: eRep, purpose: 'teaching',
      edge: { kind: 'targets_concept', scope: 't', from: { kind: 'question', sourceUse: qRepUse }, to: { kind: 'concept', sourceUse: mRepUse }, sourceUses: [qRepUse, mRepUse] } }, 'learner', 'teaching');
    const repGreen = (await gardening()).body.green.find((g: any) => g.actionKind === 'repoint_redirected_reference' && g.targetId === eRep);
    expect(repGreen).toBeTruthy();
    expect((await act({ requestId: 'w4-rep-1', action: 'apply_green', actionId: repGreen.actionId })).status).toBe(200);
    const repExec = (await gardening()).body.green.find((g: any) => g.actionId === repGreen.actionId);
    const repEdgeRow = (await db.snapshot({ learner: studioLearner }, tx => tx.query<{ purpose: string[] }>(
      `SELECT f.purpose FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type='content.knowledgeEdge' AND f.retracted_rev IS NULL AND r.data->'to'->'sourceUse'->>'id'=$2`, [studioLearner, keepId]))).rows[0];
    expect(repEdgeRow?.purpose).toContain('teaching');
    expect((await undoAct({ requestId: 'w4-rep-undo-1', actionId: repGreen.actionId, undo_token: repExec.undo_token })).status).toBe(200);
  } finally {
    await close();
  }
}, { timeout: 120_000 });
