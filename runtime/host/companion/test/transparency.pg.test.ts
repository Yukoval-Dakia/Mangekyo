import { expect, vi } from 'vitest';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import type { Json } from '../../../../kernel/src/declarations/types.ts';
import { externalSelectionWitness } from '@mangekyo/module-capture/views/external-selection';
import { prepareExternalIngest } from '@mangekyo/module-capture/views/external-source';
import { captureSourceCommand } from '@mangekyo/module-capture/views/source';
import { slotType, stableId, studioLearner } from '../../core/identity.ts';
import { openStudioExternalSourceHost } from '../../core/external-source-host.ts';
import { openTransparency } from '../../research/transparency.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { mutateFactAccess, seedDerivationSlot, studioPgTest } from './fixtures/studio-pg.ts';
import { openRelationReview } from '../../knowledge/organizer.ts';

const conceptEvidenceScans = vi.hoisted(() => ({ count: 0 }));

vi.mock(import('@mangekyo/module-activity/views/concept-evidence'), async importOriginal => {
  const evidence = await importOriginal();
  return {
    ...evidence,
    readConceptAttemptEvidence: vi.fn(async (...args: Parameters<typeof evidence.readConceptAttemptEvidence>) => {
      conceptEvidenceScans.count++;
      return evidence.readConceptAttemptEvidence(...args);
    }),
  };
});

studioPgTest('serves /api/ai/activity, /api/knowledge/graph, and /api/memory/overview with real-time revocation and honest unknown', async db => {
    const mods = await loadStudioTestModules('activity', 'capture', 'companion', 'content', 'learner'), [, capture, , content] = mods, externalHost = openStudioExternalSourceHost(db, capture), connectorId = externalHost.registry.list().find(c => c.descriptor.kind === 'source')!.descriptor.id;
    const { sendAs: send } = studioTestCommands(db, mods, 'tr-cmd', 'teaching');
    const { origin, close } = await startStudioHttp(db, { transparency: openTransparency(db), relationReview: openRelationReview(db, content) });
    const api = studioJsonApi<Record<string, unknown>>(origin), get = (path: string, decision?: 'accept') => decision ? api('POST', path, { decision }) : api('GET', path);

    try {
      const empty = { pendingProposals: [] };
      expect((await get('/api/ai/activity')).body).toMatchObject({ ...empty, running: [], handoffs: [], recentTools: [], intakeDecisions: [], usage: { currency: 'USD_MICROS', spentMicros: 0, recentCalls: [] } });
      expect((await get('/api/knowledge/graph')).body).toMatchObject({ ...empty, nodes: [], edges: [] });
      expect((await fetch(origin + '/api/memory/overview')).headers.get('content-security-policy')).toContain("font-src 'self' data:");
      expect((await get('/api/memory/overview')).body).toMatchObject({ categories: { preference: [], claim: [], state: [], refusal: [] }, stickyDirectives: [], hypotheses: [], calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] }, weaknessSummary: { status: 'insufficient_evidence', sampleCount: 0, neededCount: 2 } });
      expect((await get('/api/knowledge/graph?purpose=invalid')).status).toBe(400);

      const srcNoteId = factId(stableId('tr', 'note')), c1 = factId(stableId('tr', 'c1')), c2 = factId(stableId('tr', 'c2'));
      await send('activity.organizerCreateNote', 'note', { id: srcNoteId, title: '导数笔记', markdown: '定义与几何意义', materialId: null }, 'learner', 'storage');
      await send('activity.setWorkspaceTeaching', 'note-teach', { id: srcNoteId, expectedRev: 1, enabled: true }, 'learner', 'storage');
      const noteUse = { id: srcNoteId, rev: 2, accessEpoch: '1' }, c1Use = { id: c1, rev: 1, accessEpoch: '0' }, c2Use = { id: c2, rev: 1, accessEpoch: '0' };
      for (const [key, cid, canonicalName, aliases] of [['c1', c1, '极限', ['Limit']], ['c2', c2, '导数', []]] as const)
        await send('content.createKnowledgeEntity', key, { id: cid, purpose: 'teaching', entity: { kind: 'concept', canonicalName, aliases, merged_into: null }, resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [noteUse] } });

      const proofId = factId(stableId('tr', 'edge-proof')), prereqClaim = { kind: 'prereq_of', scope: 'calculus', from: { kind: 'concept', sourceUse: c1Use }, to: { kind: 'concept', sourceUse: c2Use }, sourceUses: [c1Use, c2Use] };
      await send('content.recordKnowledgeEdgeEvidence', 'proof', { id: proofId, purpose: 'teaching', method: 'trusted_source', edge: prereqClaim });
      await send('content.createVerifiedKnowledgeEdge', 'e-prereq', { id: factId(stableId('tr', 'e-prereq')), purpose: 'teaching', edge: prereqClaim, verification: { id: proofId, rev: 1, accessEpoch: '0' } });

      const q1 = factId(stableId('tr', 'q1')), wq1 = factId(stableId('tr', 'wq1')), tb1 = factId(stableId('tr', 'tb1'));
      await send('content.saveQuestion', 'q1', { id: q1, purpose: 'teaching', asset: { kind: 'question', title: '极限基础题', promptBlockId: 'p1', blocks: [{ id: 'p1', parentId: null, body: { kind: 'text', text: '求 lim(x->0) sin(x)/x' } }] } });
      const q1Use = { id: q1, rev: 1, accessEpoch: '0' }, wq1Use = { id: wq1, rev: 1, accessEpoch: '0' }, tbUse = { id: tb1, rev: 1, accessEpoch: '0' };
      await send('activity.saveWorkspaceEntry', 'wq1', { id: wq1, entry: { kind: 'question', title: '极限练手题', body: '求 lim(x->0) sin(x)/x', answer: '1', tags: [], links: [] }, basis: [{ id: srcNoteId, rev: 2, epoch: '1' }] });
      await send('content.createTextbookPage', 'tb1', { id: tb1, clientEditSeq: 0, purpose: ['storage', 'teaching'], page: { title: '微积分讲义', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '极限定义' } }] } });
      for (const [key, kind, from, to, sourceUses] of [
        ['e-q1', 'targets_concept', { kind: 'question', sourceUse: q1Use }, { kind: 'concept', sourceUse: c1Use }, [q1Use, c1Use]],
        ['e-wq1', 'targets_concept', { kind: 'question', sourceUse: wq1Use }, { kind: 'concept', sourceUse: c1Use }, [wq1Use, c1Use]],
        ['e-tb1', 'explains', { kind: 'chapter', sourceUse: tbUse, blockId: 'b1' }, { kind: 'concept', sourceUse: c1Use }, [tbUse, c1Use]],
        ['e-note', 'related_to', { kind: 'note', sourceUse: noteUse }, { kind: 'concept', sourceUse: c1Use }, [noteUse, c1Use]],
      ] as const) await send('content.createKnowledgeEdge', key, { id: factId(stableId('tr', key)), purpose: 'teaching', edge: { kind, scope: 'calculus', from, to, sourceUses } });

      const extPageId = '00000000-0000-0000-0000-000000000001', extBlockId = '00000000-0000-0000-0000-000000000002';
      await externalHost.mutate!(connectorId, 'grant', { requestId: 'ext-grant-1', deletionWatermark: '0', selectionId: 'calc-ext', expectedEpoch: '0', root: { kind: 'page', id: extPageId }, preset: 'storage', recipients: [] });
      const extSel = { learner: studioLearner, id: 'calc-ext', connectorId, selectionEpoch: '1', active: true, root: { kind: 'page' as const, id: extPageId }, preset: 'storage' as const, recipients: [], continuity: [] };
      const extIngest = await prepareExternalIngest(extSel, { root: extSel.root, dispatch: externalSelectionWitness(extSel), resourceId: extPageId, title: '外部微积分笔记', lastEditedTime: '2026-11-21T08:00:00.000Z', blocks: [{ id: extBlockId, parentId: null, text: '极限要点', body: { type: 'paragraph', data: {} } }] }, '2026-11-21T08:00:00.000Z', connectorId);
      await send(captureSourceCommand, 'ext-ingest', extIngest as unknown as Json, 'learner', 'storage');
      const nUse = { id: extIngest.id, rev: 1, accessEpoch: '0' };
      await send('content.createKnowledgeEdge', 'e-ext', { id: factId(stableId('tr', 'e-ext')), purpose: 'storage', edge: { kind: 'related_to', scope: 'calculus', from: { kind: 'note', sourceUse: nUse }, to: { kind: 'concept', sourceUse: c1Use }, sourceUses: [nUse, c1Use] } }, 'learner', 'storage');

      const edgeProp = await send('content.createKnowledgeEdge', 'p-edge', { id: factId(stableId('tr', 'e-prop')), purpose: 'teaching', edge: { kind: 'contrasts_with', scope: 'calculus', from: { kind: 'concept', sourceUse: c1Use }, to: { kind: 'concept', sourceUse: c2Use }, sourceUses: [c1Use, c2Use] } }, 'companion');
      expect(edgeProp.state).toBe('proposed');
      const edgeReview = `/api/workspace/relations/proposals/${edgeProp.commandId}`;
      expect(await get(edgeReview)).toMatchObject({ status: 200, body: { status: 'pending' } });
      expect((await send('content.reviseTextbookPage', 'p-tb', { id: tb1, expectedRev: 1, clientEditSeq: 1, edits: [{ kind: 'rewrite', blockId: 'b1', body: { kind: 'text', text: '修订后的极限定义' } }] }, 'companion', 'storage')).state).toBe('proposed');

      const paperId = factId(stableId('tr', 'paper')), ordinaryAttemptId = factId(stableId('tr', 'att-ord'));
      await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: { title: '极限小测', materialId: null, savedAt: '2026-11-21T09:00:00.000Z', questions: [{ id: 'item1', kind: 'numeric', prompt: '求 lim(x->0) sin(x)/x', answer: 1, tolerance: 0, unit: null, explanation: null, sourceQuestionRef: { id: wq1, rev: 1 } }, { id: 'item2', kind: 'numeric', prompt: '求 lim(x->0) (1-cos(x))/x^2 的两倍', answer: 1, tolerance: 0, unit: null, explanation: null }] } }, 'learner', 'storage');
      await send('activity.submitWorkbookAttempt', 'att-ord', { id: ordinaryAttemptId, data: { paperId, requestId: 'ord-req-1', submittedAt: '2026-11-21T09:05:00.000Z', answers: { item2: '1' } } }, 'learner', 'storage');
      await send('activity.setWorkspaceTeaching', 'att-ord-teach', { id: ordinaryAttemptId, expectedRev: 1, enabled: true }, 'learner', 'storage');
      const graphBefore = await get('/api/knowledge/graph');
      expect(graphBefore.status).toBe(200);
      const timeline = graphBefore.body.examDecay as { daily: Array<{ crossingBeforeTargetCount: number | null }> };
      expect(timeline).toMatchObject({ methodVersion: 'plan/exam-decay-timeline@2', crossingBeforeTargetCount: null });
      expect(timeline.daily).toHaveLength(31);
      expect(timeline.daily[0]?.crossingBeforeTargetCount).toBeNull();
      expect(timeline.daily[30]?.crossingBeforeTargetCount).toBeNull();
      expect((graphBefore.body as any).nodes.find((n: any) => n.id === c1)?.mastery).toMatchObject({ status: 'unknown', retrievability: null, independentCount: 0 });

      const forecastKey = stableId('tr', 'fc-key'), forecastId = stableId('tr', 'fc-id'), sealedPaperId = factId(stableId('tr', 'sealed-paper')), issueId = factId(stableId('tr', 'post-issue')), postSubId = factId(stableId('tr', 'post-sub'));
      const wq2 = factId(stableId('tr', 'wq2')), sealedPaper2Id = factId(stableId('tr', 'sealed-paper2')), forecastKey2 = stableId('tr', 'fc-key2'), forecastId2 = stableId(stableId('tr', 'fc-id2')), issue2Id = factId(stableId('tr', 'post-issue2')), postSub2Id = factId(stableId('tr', 'post-sub2'));
      await send('activity.saveWorkspaceEntry', 'wq2', { id: wq2, entry: { kind: 'question', title: '导数练手题', body: '求 (x^2) 的导数', answer: '2', tags: [], links: [] }, basis: [{ id: srcNoteId, rev: 2, epoch: '1' }] });
      const wq2Use = { id: wq2, rev: 1, accessEpoch: '0' };
      await send('content.createKnowledgeEdge', 'e-wq2', { id: factId(stableId('tr', 'e-wq2')), purpose: 'teaching', edge: { kind: 'targets_concept', scope: 'calculus', from: { kind: 'question', sourceUse: wq2Use }, to: { kind: 'concept', sourceUse: c2Use }, sourceUses: [wq2Use, c2Use] } });
      for (const [k, pid, iid, sid, fk, fid, qid, title, prompt, ans, given, t0, t1, t2] of [
        ['1', sealedPaperId, issueId, postSubId, forecastKey, forecastId, wq1, '极限后测卷', '求 lim(x->0) sin(x)/x', 1, '1', '2026-11-21T09:08:00.000Z', '2026-11-21T09:10:00.000Z', '2026-11-21T10:00:00.000Z'],
        ['2', sealedPaper2Id, issue2Id, postSub2Id, forecastKey2, forecastId2, wq2, '导数后测卷', '求 (x^2) 的导数', 2, '0', '2026-11-21T09:09:00.000Z', '2026-11-21T09:11:00.000Z', '2026-11-21T10:05:00.000Z'],
      ] as const) {
        await send('activity.saveWorkbookPaper', `sp-${k}`, { id: pid, condition: 'studio-closed-workbook-v1', data: { title, materialId: null, savedAt: t0, questions: [{ id: 'item1', kind: 'numeric', prompt, answer: ans, tolerance: 0, unit: null, explanation: null, sourceQuestionRef: { id: qid, rev: 1 } }] } }, 'learner', 'teaching');
        await send('activity.issueRetentionPosttest', `iss-${k}`, { id: iid, data: { condition: 'studio-closed-workbook-v1', gradingVersion: 'workbook-v1', forecastKey: fk, forecastId: fid, effectiveTick: '1', paper: { id: pid, rev: 1 }, paperEpoch: '0', itemId: 'item1', startedAt: t1, through: t1.replace('21', '22') } });
        await send('activity.submitWorkbookAttempt', `sub-${k}`, { id: sid, condition: 'studio-closed-workbook-v1', data: { paperId: iid, requestId: `post-req-${k}`, submittedAt: t2, answers: { item1: given } } });
      }
      const qw = factId(stableId('tr', 'qw')), paperW = factId(stableId('tr', 'paper-w')), qwUse = { id: qw, rev: 1, accessEpoch: '0' };
      await send('content.saveQuestion', 'qw', { id: qw, purpose: 'storage', asset: { kind: 'question', title: '导数口算', promptBlockId: 'p', blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: '求 (x^3) 的导数' } }] } }, 'learner', 'storage');
      await send('content.createKnowledgeEdge', 'e-qw', { id: factId(stableId('tr', 'e-qw')), purpose: 'storage', edge: { kind: 'targets_concept', scope: 'calculus', from: { kind: 'question', sourceUse: qwUse }, to: { kind: 'concept', sourceUse: c2Use }, sourceUses: [qwUse, c2Use] } }, 'learner', 'storage');
      await send('activity.saveWorkbookPaper', 'paper-w', { id: paperW, data: { title: 'w', materialId: null, savedAt: '2026-11-21T09:12:00.000Z', questions: [{ id: 'i1', kind: 'numeric', prompt: '求 (x^3) 的导数', answer: 3, tolerance: 0, unit: null, explanation: null, sourceQuestionRef: { id: qw, rev: 1 } }] } }, 'learner', 'storage');
      await send('activity.submitWorkbookAttempt', 'att-w', { id: factId(stableId('tr', 'att-w')), data: { paperId: paperW, requestId: 'req-att-w', submittedAt: '2026-11-21T10:12:00.000Z', answers: { i1: '0' } } }, 'learner', 'storage');
      await send('content.setQuestionTeaching', 'widen-qw', { id: qw, expectedRev: 1, allowed: true }, 'learner', 'storage');

      const turnId = factId(stableId('tr', 'turn1')), turnText = '先画图再推导；最近有点累；我习惯例题先行；不要推送刷题提醒', stateValidUntil = new Date(Date.now() + 86_400_000).toISOString();
      await send('activity.submitTurn', 'turn1', { id: turnId, data: { sessionId: turnId, caseId: 'companion', parentId: null, answer: turnText, memoryVersion: 1, workspaceRevision: 'w1', allowBackgroundUnderstanding: true, model: 'deepseek-v4.1-flash', baseUrl: 'http://127.0.0.1:4000/v1' } });
      const turnUse = (excerpt: string) => ({ id: turnId, rev: 1, accessEpoch: '0', start: turnText.indexOf(excerpt), excerpt });
      const mkDir = (key: string, category: string, text: string, extra: object = {}) => ({ id: factId(stableId('tr', key)), data: { version: 1, action: 'remember', category, origin: 'turn', authority: 'directive', text, scope: { kind: 'general' }, valid_until: null, supersedes: null, evidence_refs: [turnUse(text)], ...extra } });
      await send('companion.saveBelief', 'beliefs', { turn: turnId, hypotheses: [], directives: [mkDir('m-pref', 'preference', '先画图再推导'), mkDir('m-claim', 'claim', '我习惯例题先行'), mkDir('m-state', 'state', '最近有点累', { valid_until: stateValidUntil }), mkDir('m-refusal', 'refusal', '不要推送刷题提醒', { refusal: { goal: 'practice', intent_key: 'drill', reopen_condition: { kind: 'learner_request' } } })] }, 'companion');
      await send('companion.saveBelief', 'hyp1', { turn: turnId, directives: [], hypotheses: [{ id: factId(stableId('tr', 'h1')), quote: null, data: { version: 2, kind: 'observation', text: '能独立完成标准极限求值', scope: { kind: 'general' }, ttl: null, sticky: false, undo_token: factId(stableId('tr', 'h1-undo')), evidence_refs: [{ id: ordinaryAttemptId, rev: 2, accessEpoch: '1', anchor: 'item2', excerpt: '1', direction: 'support' }], belief: { turn: turnId, supersedes: null, forgotten: false } } }] }, 'companion');
      const prefFactId = factId(stableId('tr', 'lp1'));
      await send('learner.declarePreference', 'lp1', { id: prefFactId, data: { text: '数学公式保留推导步骤', tags: ['math'], scope: {} } }, 'learner', 'storage');
      await send('companion.manageMemory', 'forget-claim', { id: factId(stableId('tr', 'm-forgotten')), data: { version: 1, action: 'forget', category: 'claim', origin: 'learner', text: null, scope: { kind: 'unknown' }, valid_until: null, supersedes: { id: factId(stableId('tr', 'm-claim')), rev: 1, accessEpoch: '0' }, evidence_refs: [] } }, 'learner', 'storage');

      const recKey = stableId('tr', 'rec-key'), recId = stableId('tr', 'rec-id'), classroomId = factId(stableId('tr', 'classroom')), turnId2 = factId(stableId('tr', 'turn2'));
      await send('companion.configureResearch', 'res-cfg', { id: factId(stableId('research-settings', studioLearner)), revision: 0, enabled: true }, 'learner', 'background-research');
      await send('activity.submitTurn', 'turn2', { id: turnId2, data: { sessionId: classroomId, caseId: 'companion', parentId: null, answer: '课堂回合', memoryVersion: 1, allowBackgroundUnderstanding: true, classroom: { mode: 'start', evidence: [] }, model: 'kimi-k3.1-pro', baseUrl: 'http://127.0.0.1:4000/v1' } });
      await db.tx({ learner: studioLearner }, async tx => tx.withLearnerWrite(async tick => {
        const man = (inputs: object[]) => ({ version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs });
        const fcVal = (kcId: string, pid: string, probability: number, interval: [number, number], reqAt: string) => ({ kind: 'value', value: { method: { id: 'cognition', version: '6.1' }, estimate: { kind: 'probabilistic', probability, interval, uncertainty: 0.1, effectiveEvidence: 2, bucket: { kcId, representation: 'symbolic', context: 'practice', method: 'direct' }, basis: null }, input: { target: { activity: 'frozen-workbook-item', paper: { id: pid, rev: 1 }, itemId: 'item1', condition: 'same-item', gradingVersion: 'v1' }, window: { requestedAt: reqAt, through: reqAt.replace('21', '22') }, observedThrough: tick, observations: [] } } });
        await seedDerivationSlot(tx, tick, { id: forecastId, slotType: 'predict.forecast', slotKey: forecastKey, deriver: 'learner/retention-forecast@1', pending: 'none', value: fcVal(c1, sealedPaperId, 0.42, [0.3, 0.55], '2026-11-21T09:10:00.000Z'), manifest: man([{ kind: 'fact', id: sealedPaperId, rev: 1, accessEpoch: '0', mode: 'following' }]) });
        await seedDerivationSlot(tx, tick, { id: forecastId2, slotType: 'predict.forecast', slotKey: forecastKey2, deriver: 'learner/retention-forecast@1', pending: 'none', value: fcVal(c2, sealedPaper2Id, 0.9, [0.8, 0.95], '2026-11-21T09:11:00.000Z'), manifest: man([{ kind: 'fact', id: sealedPaper2Id, rev: 1, accessEpoch: '0', mode: 'following' }]) });
        await seedDerivationSlot(tx, tick, { id: recId, slotType: 'predict.reconciliation', slotKey: recKey, deriver: 'learner/retention-reconciliation@1', pending: 'none', value: { kind: 'value', value: { forecastId, observedThrough: tick, status: 'matched', observation: { submission: { id: postSubId, rev: 1 }, submittedAt: '2026-11-21T10:00:00.000Z', admittedAt: tick, result: 'correct', exposure: { kind: 'independent' } } } }, manifest: man([{ kind: 'slot', slotType: 'predict.forecast', slotKey: forecastKey, derivationId: forecastId, mode: 'following' }, { kind: 'fact', id: postSubId, rev: 1, accessEpoch: '0', mode: 'following' }]) });
        await seedDerivationSlot(tx, tick, { id: stableId('tr', 'fb1'), slotType, slotKey: turnId, deriver: 'activity/evidence-tutor-v1', pending: 'running', value: { action: 'companion_reply', model: 'deepseek-v4.1-flash', rationale: 'ok', message: '已记录', evidenceIds: [turnId], reads: [{ id: turnId, title: '回合', text: turnText }], trace: ['search_workspace', 'save_belief'], foregroundDigest: { id: turnId, kind: 'companion_completed', summary: '本轮已完成记录', sourceRefs: [{ kind: 'fact', id: turnId, rev: 1, accessEpoch: '0', mode: 'following' }] } }, manifest: man([{ kind: 'fact', id: turnId, rev: 1, accessEpoch: '0', mode: 'following' }]) });
        await seedDerivationSlot(tx, tick, { id: stableId('tr', 'fb2'), slotType, slotKey: turnId2, deriver: 'activity/evidence-tutor-v1', pending: 'none', value: { action: 'companion_reply', model: 'kimi-k3.1-pro', message: '课堂回复', foregroundDigest: { id: turnId2, kind: 'companion_completed', summary: '课堂回合完成', sourceRefs: [{ kind: 'fact', id: turnId2, rev: 1, accessEpoch: '0', mode: 'following' }] } }, manifest: man([{ kind: 'fact', id: turnId2, rev: 1, accessEpoch: '0', mode: 'following' }]) });
        await tx.insert('work', { learner_id: studioLearner, id: stableId('tr', 'work1'), slot_type: slotType, slot_key: turnId, deriver: 'activity/evidence-tutor-v1', state: 'ready', generation: 1, requested_tick: tick, execution_ref: stableId('tr', 'exec1') });
        await tx.insert('work', { learner_id: studioLearner, id: stableId('tr', 'work-blocked-turn'), slot_type: slotType, slot_key: turnId2, deriver: 'activity/evidence-tutor-v1', state: 'blocked', generation: 2, requested_tick: tick, execution_ref: stableId('tr', 'exec-blocked-turn') });
        await tx.insert('effects', { learner_id: studioLearner, owner_kind: 'session', owner_id: turnId, step_key: 'step1', label: 'teaching-model', input_digest: 'd1', input: JSON.stringify({ model: 'group/powerful' }), result: JSON.stringify({ message: '无上报模型' }), provider_effect_id: 'pe1', state: 'done', reserved_usd_micros: 1200, actual_usd_micros: 800, budget_route: 'default', started_tick: tick, ended_tick: tick });
        await tx.insert('effects', { learner_id: studioLearner, owner_kind: 'session', owner_id: turnId2, step_key: 'step1', label: 'teaching-model', input_digest: 'd2', provider_effect_id: 'pe2', state: 'done', result: JSON.stringify({ reportedModel: 'kimi-k3.1-pro', message: '课堂回复', usage: { prompt_tokens: 120, completion_tokens: 45 } }), reserved_usd_micros: 900, actual_usd_micros: 600, budget_route: 'magpie', started_tick: tick, ended_tick: tick });
      }));

      const graph = (await get('/api/knowledge/graph')).body as any;
      expect(graph.nodes.find((n: any) => n.id === c1)).toMatchObject({ counts: { questions: 2, textbooks: 1, notes: 1, externalBlocks: 1 }, mastery: { status: 'fading', retrievability: 0.42, independentCount: 1 } });
      expect(graph.nodes.find((n: any) => n.id === c2)?.mastery).toMatchObject({ status: 'fragile', retrievability: 0.9, independentCount: 1 });
      expect(graph.edges).toMatchObject([{ kind: 'prereq_of', verified: true }]);
      expect(graph.pendingProposals).toMatchObject([{ commandType: 'content.createKnowledgeEdge', summary: '极限 与 导数（对比）' }]);

      const mem = (await get('/api/memory/overview')).body as any;
      expect([mem.categories.preference?.length, mem.categories.claim?.length, mem.categories.state?.length, mem.categories.refusal?.length]).toEqual([2, 0, 1, 1]);
      expect(mem.stickyDirectives.length).toBeGreaterThanOrEqual(4);
      expect(mem.hypotheses).toMatchObject([{ text: '能独立完成标准极限求值' }]);
      expect(mem.hypotheses[0]!.basis.length).toBeGreaterThan(0);
      expect(mem.calibration).toMatchObject({ status: 'available', totalReconciliations: 1, confirmed: 1, missed: 0 });
      expect(mem.weaknessSummary).toMatchObject({ status: 'ready', sampleCount: 2, neededCount: 2 });
      expect(mem.weaknessSummary.priorityConcepts.map((row: any) => [row.conceptId, row.status, row.nextAction, row.uncorrectedErrorCount])).toEqual([[c2, 'weak', 'review_mistake', 1], [c1, 'fading', 'quick_paper', 0]]);
      expect(mem.weaknessSummary.priorityConcepts.find((row: any) => row.conceptId === c2)?.evidenceRefs[0]?.href).toBe(`/papers/${paperW}`);

      const pulseHost: NonNullable<Parameters<typeof openTransparency>[1]> = { python: { async derive(deriver: string, input: unknown) {
        const rows = ((input as { events?: { concept_ids: string[] }[] }).events ?? []).flatMap(ev => ev.concept_ids);
        return { kind: 'ok' as const, outcome: { kind: 'value' as const, value: { method_version: deriver.replace(/^learner\//, ''), state_vector: rows.map(concept_id => ({ state: 'known' as const, concept_id, item_novelty: 'transfer', representation: null, context: null, method: null, uncertainty: { kind: 'interval' as const, low: .1, high: .9 }, evidence_refs: [], r_now: concept_id === c1 ? .42 : .9 })) } } };
      } }, backtrace: () => async () => null };
      const pulseWeak = (await openTransparency(db, pulseHost).memoryOverview()).weaknessSummary;
      expect(pulseWeak.priorityConcepts.map((row: any) => [row.conceptId, row.retrievability])).toEqual(graph.nodes.filter((node: any) => pulseWeak.priorityConcepts.some((row: any) => row.conceptId === node.id)).map((node: any) => [node.id, node.mastery.retrievability]));

      await send('content.correctQuestion', 'revise-qw', { id: qw, expectedRev: 2, patch: { prompt: { block_id: 'p', anchor: 'x^3', replacement: 'x^4' } } }, 'learner', 'storage');
      expect(((await get('/api/memory/overview')).body as any).weaknessSummary?.priorityConcepts?.find((row: any) => row.conceptId === c2)?.uncorrectedErrorCount ?? -1).toBe(0);

      const ai = (await get('/api/ai/activity')).body as any;
      expect(ai.running).toMatchObject([{ kind: 'teaching', title: '同伴对话' }]);
      expect(new Set(ai.handoffs.map((h: any) => h.channel))).toEqual(new Set(['night_chain', 'retention', 'external_source']));
      expect(ai.handoffs.find((h: any) => h.id === turnId2)?.href).toBe(`/classroom/${classroomId}`);
      expect(ai.handoffs.find((h: any) => h.id === turnId)?.href).toBe('/companion');
      expect(ai.recentTools).toMatchObject([{ toolCount: 0, basisCount: 1 }, { toolCount: 2, basisCount: 1 }]);
      expect(ai.usage).toMatchObject({ currency: 'USD_MICROS', spentMicros: 1400 });
      expect(ai.usage.recentCalls.find((c: any) => c.ownerId === turnId2)).toMatchObject({ model: 'kimi-k3.1-pro', route: 'magpie', promptTokens: 120, completionTokens: 45, totalTokens: 165 });
      expect(ai.usage.recentCalls.find((c: any) => c.ownerId === turnId)?.model).toBe('group/powerful');
      expect(new Set(ai.pendingProposals.map((p: any) => p.kind))).toEqual(new Set(['textbook_patch']));

      await externalHost.mutate!(connectorId, 'revoke', { requestId: 'ext-revoke-1', deletionWatermark: '0', selectionId: 'calc-ext', expectedEpoch: '1' });
      for (const [key, id, expectedRev] of [['revoke-turn', turnId, 1], ['revoke-turn2', turnId2, 1], ['revoke-ord', ordinaryAttemptId, 2]] as const)
        await send('activity.setWorkspaceTeaching', key, { id, expectedRev, enabled: false }, 'learner', 'storage');
      await mutateFactAccess(db, c1, { bumpEpoch: true });
      await mutateFactAccess(db, [postSubId, postSub2Id], { retract: true });

      const graphAfter = (await get('/api/knowledge/graph')).body as any;
      // 仅提升 c1 epoch 会使所有引用旧 epoch 的知识边失效，但 c1 自身仍授权的直接创建依据 srcNoteId 保留在原件与笔记中。
      expect(graphAfter.nodes.find((n: any) => n.id === c1)).toMatchObject({
        counts: { questions: 0, textbooks: 0, notes: 1, externalBlocks: 0 },
        sources: [{ id: srcNoteId, title: '导数笔记' }],
        mastery: { status: 'unknown', retrievability: null, independentCount: 0, basisRefs: [] },
      });
      expect([graphAfter.edges, graphAfter.pendingProposals]).toEqual([[], []]);
      for (const decision of [undefined, 'accept', 'accept', undefined] as const) expect(await get(edgeReview, decision)).toMatchObject({ status: 200, body: { status: 'expired' } });
      expect((await db.query('SELECT state FROM proposals WHERE learner_id=$1 AND command_id=$2', [studioLearner, edgeProp.commandId])).rows).toEqual([{ state: 'rejected' }]);

      const memAfter = (await get('/api/memory/overview')).body as any;
      expect(memAfter).toMatchObject({ categories: { preference: [{ factType: 'learner.preference' }], state: [], refusal: [] }, hypotheses: [], calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] }, weaknessSummary: { status: 'insufficient_evidence', sampleCount: 0, neededCount: 2, topErrorStages: [], priorityConcepts: [] } });
      const aiAfter = (await get('/api/ai/activity')).body as any;
      expect([aiAfter.recentTools, aiAfter.handoffs.filter((h: any) => ['external_source', 'night_chain'].includes(h.channel))]).toEqual([[], []]);

      const preferencePath = `/api/memory/preferences/${prefFactId}`;
      expect(await api('POST', '/api/memory/preferences', { requestId: 'pref-empty', text: ' ' })).toMatchObject({ status: 400, body: { error: '请输入有效的学习偏好。' } });
      expect(await api('POST', preferencePath, { requestId: 'pref-bad-rev', text: '先练再看答案', expectedRev: 2_147_483_648 })).toMatchObject({ status: 400, body: { error: expect.stringContaining('版本无效') } });
      const revisions = await Promise.all(['先写思路', '先写公式'].map((text, index) => api('POST', preferencePath, { requestId: `pref-race-${index}`, expectedRev: 1, text })));
      expect(revisions.map(r => r.status).sort()).toEqual([200, 409]);
      expect(String(revisions.find(r => r.status === 409)?.body.error)).toContain('请刷新');
      expect((await api('POST', preferencePath, { requestId: 'pref-remove', action: 'retract', expectedRev: 2 })).status).toBe(200);
      expect((await api('POST', preferencePath, { requestId: 'pref-retracted', expectedRev: 2, text: '先写单位' })).status).toBe(409);
    } finally { await close(); }
});

studioPgTest('reads concept-attempt evidence once when projecting graph mastery in pulse mode', async db => {
  conceptEvidenceScans.count = 0;
  const pulseHost: NonNullable<Parameters<typeof openTransparency>[1]> = {
    python: { async derive() { throw new Error('an empty graph must not derive mastery'); } },
    backtrace: () => async () => null,
  };
  const graph = await openTransparency(db, pulseHost).knowledgeGraph();
  expect([graph.nodes, graph.edges]).toEqual([[], []]);
  expect(conceptEvidenceScans.count).toBe(1);
});
