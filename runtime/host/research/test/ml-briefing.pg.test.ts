import { expect } from 'vitest';
import {
  factId, listLiveFactRows, readSlotDerivations, type DbTransaction, type FactId, type Json, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import type { NormalizedEmbedding } from '@mangekyo/executor-memory-engine/vector-geometry';
import {
  isMlSensoriumInput, isMlSensoriumResult, mlSensoriumMethod, type MlSensoriumInput,
} from '@mangekyo/python-deriver';
import { helpExposure, helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { materialType, textMaterial } from '@mangekyo/module-activity/views/library-values';
import {
  workbookAttempt, workbookAttemptType, workbookGradingVersion, workbookPaper, workbookPaperType, type WorkbookPaper,
} from '@mangekyo/module-activity/views/workbook-values';
import { carePauseScope } from '@mangekyo/module-companion/views/care-pause';
import {
  assetType, parseAsset, parseTextbookPage, textbookPageType,
} from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { contribution, contributionId, misconceptionType } from '@mangekyo/module-learner/views/misconception';
import {
  eraseStudioFact, expectNoLeaks, holdSeed, knowledgeEdge, lockedWrite, mapIds, mutateFactAccess, seedFactRows,
  seedStudioFacts, studioPgTest, type StudioFactSeed,
} from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import {
  buildFacultyMlBriefing, computeFacultyMlBriefing, isAuthorizedBriefingFact,
  verifyFacultyMlBriefingFreshness,
} from '../ml-briefing.ts';
import {
  BG_GRANT as GRANT, publishSettledSlot, STORE_GRANT as STORAGE, withResearchPython,
} from './fixtures/research-pg.ts';

const AS_OF = '2026-10-29T00:00:00.000Z';
const AS_OF_MS = Date.parse(AS_OF);
const concept = (title: string, extra: Record<string, unknown> = {}) =>
  parseAsset({ kind: 'concept', title, blocks: [], aliases: [], merged_into: null, ...extra });
const page = (title: string, updatedAt = '2026-10-01T00:00:00.000Z', blocks: unknown[] = []) =>
  parseTextbookPage({ title, updatedAt, blocks });
const makeEdge = (
  kind: 'prereq_of' | 'maps_to_chapter' | 'supports' | 'contradicts',
  fromKind: 'concept' | 'source', fromId: string, toKind: 'concept' | 'chapter', toId: string,
) => parseKnowledgeEdge(knowledgeEdge(kind, fromKind, fromId, toKind, toId));
const makePaper = (
  title: string, savedAt: string, questions: readonly { id: string; conceptIds: readonly string[] }[],
) => workbookPaper({
    title, materialId: null, savedAt,
    questions: questions.map(q => ({
      id: q.id, kind: 'numeric', prompt: `prompt-${q.id}`, answer: 1, tolerance: 0,
      unit: null, explanation: null, conceptIds: q.conceptIds,
    })),
  });
const makeAttempt = (
  paperId: string, paper: WorkbookPaper, requestId: string, submittedAt: string,
  results: readonly { id: string; result: 'correct' | 'incorrect'; durationMs?: number }[],
) => {
  const byId = new Map(results.map(r => [r.id, r]));
  const items = paper.questions.map(q => ({
    questionId: q.id, effectiveDurationMs: byId.get(q.id)?.durationMs ?? 10_000,
    skipped: false as const, returned: false as const,
  }));
  const val = (qid: string) => (byId.get(qid)?.result === 'correct' ? 1 : 0);
  return workbookAttempt({
    paperId, paperRev: 1, requestId, submittedAt, gradingVersion: workbookGradingVersion, paper,
    effectiveDurationMs: items.reduce((acc, it) => acc + it.effectiveDurationMs, 0),
    answers: Object.fromEntries(paper.questions.map(q => [q.id, val(q.id)])),
    feedback: paper.questions.map(q => ({
      questionId: q.id, result: byId.get(q.id)!.result, answer: val(q.id),
      expected: { kind: 'numeric', value: 1, tolerance: 0, unit: null }, explanation: null,
    })),
    pacing: { version: 1, items },
  });
};

studioPgTest('MAN-680 cold-start, S3 predicates, and S4 TS schema validation',
  db => withResearchPython(async python => {
  const host = studioHost(db);
  const id = (k: string) => stableId('man680-s34', k);
  const briefing = await host.snapshot(tx => computeFacultyMlBriefing(tx, { python, asOf: AS_OF }));
  expect(briefing.meta).toMatchObject({ zeroLlmTokens: true, truncated: false });
  expect([
    briefing.sensorium.s1_changepoint.status,
    briefing.sensorium.s2_coerror.status,
    briefing.sensorium.s3_vector_radar.status,
  ]).toEqual(['unknown', 'insufficient_data', 'unknown']);
  for (const bad of ['storage', 'curiosity', 'turn_only:t1']) {
    await expect(buildFacultyMlBriefing(db, { python, purpose: bad, asOf: AS_OF }))
      .rejects.toMatchObject({ status: 403, code: 'ml_briefing_purpose_denied' });
  }
  const held = new Set<string>();
  const row = (data: Record<string, unknown>) =>
    ({ id: factId(id('r')), type: assetType, purpose: [...GRANT], data });
  for (const badData of [
    { carePause: 'active' }, { care_pause: true }, { revoked: true }, { deleted: true },
    { retracted: true }, { withdrawn: true }, { status: 'revoked' }, { status: 'deleted' },
    { expiresAt: '2026-10-28T00:00:00.000Z' }, { valid_until: AS_OF }, { ttl: AS_OF_MS - 1 },
    { merged_into: id('target') }, { mergedInto: id('target') },
  ]) expect(isAuthorizedBriefingFact(row(badData), 'background-research', held, AS_OF_MS)).toBe(false);
  expect(isAuthorizedBriefingFact(
    row({ expiresAt: '2026-10-30T00:00:00.000Z' }), 'background-research', held, AS_OF_MS,
  )).toBe(true);

  const baseIn: MlSensoriumInput = {
    as_of: AS_OF, entities: [], graph_edges: [], orphan_pages: [], recent_mistakes: [],
    events: [{
      event_id: 'ev1', fact_id: id('f1'), fact_rev: 1, access_epoch: '1', occurred_at: '2026-10-28T00:00:00.000Z',
      concept_ids: ['c1', 'c2'], item_type: 'numeric', session_key: 's1',
      correctness: 0, independence: 1, latency_residual: 0, load: 0.5, p_hat: 0.9,
    }],
    source_fragments: [
      { item_id: 'fA', source_id: 'sA', concept_ids: ['c1'], embedding_model: 'm', vector: [1, 0] },
      { item_id: 'fB', source_id: 'sB', concept_ids: ['c2'], embedding_model: 'm', vector: [0, 1] },
    ],
  };
  expect(isMlSensoriumInput({ ...baseIn, config: { z_threshold: 2.5 } })).toBe(false);
  const validRes = {
    method_version: mlSensoriumMethod, as_of: AS_OF, event_count: 1,
    s1_changepoint: { status: 'observed', uncertainty_interval: [0, 1], analyzed_series: 1, changepoints: [] },
    s2_coerror: { status: 'observed', basket_count: 4, clusters: [] },
    s3_vector_radar: { status: 'observed', orphan_gravity: [], conflict_pairs: [], merge_candidates: [] },
  };
  expect(isMlSensoriumResult(validRes, baseIn)).toBe(true);
  for (const bad of [
    { ...validRes, s1_changepoint: { ...validRes.s1_changepoint, changepoints: [{
      target_kind: 'concept', target_id: 'forged-c', kind: 'degradation', changepoint_prob: 0.9,
      uncertainty_interval: [0.6, 1], cusum_stat: 2, pre_correctness: 1, post_correctness: 0,
      pre_independence: 1, post_independence: 1, pre_latency_residual: 0, post_latency_residual: 1,
      sample_count: 6, evidence_event_ids: ['ev1'],
    }] } },
    ...([['coerr:wrong:id', ['c1', 'c2']], ['coerr:c1:c1', ['c1', 'c1']]] as const).map(([cluster_id, entity_ids]) => ({
      ...validRes, s2_coerror: { ...validRes.s2_coerror, clusters: [{
        cluster_id, entity_ids, pmi_score: 2, z_score: 4, nmf_cohesion: 0.9,
        cross_chapter: false, cross_subject: false, basket_count: 4, evidence_event_ids: ['ev1'],
      }] },
    })),
    { ...validRes, s3_vector_radar: { ...validRes.s3_vector_radar, conflict_pairs: [{
      left_id: 'fA', right_id: 'fB', left_source_id: 'sA', right_source_id: 'sB',
      shared_concept_ids: ['c1'], cosine: 0.1, tension_score: 0.8, tension_kind: 'cross_source_divergence',
    }] } },
  ]) expect(isMlSensoriumResult(bad, baseIn)).toBe(false);

  const truncOrphanIn: MlSensoriumInput = {
    ...baseIn, config: { graph_edges_truncated: true },
    orphan_pages: [{
      page_id: 'p1', updated_at: '2026-10-20T00:00:00.000Z',
      concept_ids: ['c1'], embedding_model: 'm', vector: [1, 0],
    }],
    recent_mistakes: [{
      event_id: 'ev1', occurred_at: '2026-10-28T00:00:00.000Z',
      severity: 1, concept_ids: ['c1'], embedding_model: 'm', vector: [1, 0],
    }],
  };
  expect(isMlSensoriumResult({
    ...validRes,
    s2_coerror: { status: 'insufficient_data', truncated: true, basket_count: 0, clusters: [] },
    s3_vector_radar: {
      status: 'observed', truncated: true, conflict_pairs: [], merge_candidates: [],
      orphan_gravity: [{
        page_id: 'p1', gravity_score: 0.9, max_cosine: 0.95,
        matched_mistake_ids: ['ev1'], updated_at: '2026-10-20T00:00:00.000Z',
      }],
    },
  }, truncOrphanIn)).toBe(false);
}));

studioPgTest('MAN-680 real-schema PG18.4 isolation, transitive closure, truncation, as_of & carePause',
  db => withResearchPython(async python => {
  const host = studioHost(db);
  const id = (key: string) => stableId('man680-pg', key);
    const [
      cS1, cS2a, cS2b, cLinkA, cLinkB, cDup1, cDup2, chPhys, chMath,
      paperS1A, paperS1I, paperS2, paperHeld, hintAsset, helpDisp, helpFu, attS1First, studyTurnId, icS1,
      pOldRel, pNewIrrel, pLinked, pFuture, attFuture, fragA, fragB, srcA, srcB,
      fStorage, fHold, fRevoked, fErased, fCuriosity, fTurnOnly, attViaHeldPaper, pageStorage,
      cTransMid, cTransChild, attTrans, cGhostBasis, cMerged, attMerged, paperTrans, paperMerged,
    ] = mapIds([
      'c-s1', 'c-s2a', 'c-s2b', 'c-link-a', 'c-link-b', 'c-dup-1', 'c-dup-2', 'ch-phys', 'ch-math',
      'paper-s1-a', 'paper-s1-i', 'paper-s2', 'paper-held', 'hint-asset', 'help-disp', 'help-fu', 'att-s1-0',
      'turn-s1', 'ic-s1', 'page-old-rel', 'page-new-irrel', 'page-linked', 'page-future', 'att-future',
      'frag-a', 'frag-b', 'src-a', 'src-b', 'secret-storage', 'secret-hold', 'secret-revoked', 'secret-erased',
      'secret-curiosity', 'secret-turn-only', 'att-via-held-paper', 'page-storage', 'c-trans-mid', 'c-trans-child',
      'att-trans', 'c-ghost-basis', 'c-merged', 'att-merged', 'paper-trans', 'paper-merged',
    ], id);
    const mkMisc = (itemId: string, turnUses: ('teaching' | 'background-research')[]) => contribution({
      source: { id: studyTurnId, rev: 1, accessEpoch: '0' }, origin: 'activity.studyTurn',
      itemId, conceptId: cS1, turnUses,
    });
    const miscTurn = mkMisc('q1', ['teaching', 'background-research']);
    const miscTurnId = contributionId(miscTurn);
    const miscTeachOnly = mkMisc('q2', ['teaching']);
    const miscTeachOnlyId = contributionId(miscTeachOnly);
    const vecA: NormalizedEmbedding = { model: 'stem-4', vector: [0.99, 0.1, 0.0, 0.0] };
    const vecB: NormalizedEmbedding = { model: 'stem-4', vector: [0.0, 0.0, 0.99, 0.1] };
    const vecIrrel: NormalizedEmbedding = { model: 'stem-4', vector: [0.0, 0.0, 0.05, 0.998] };
    const vecFragB: NormalizedEmbedding = { model: 'stem-4', vector: [0.96, 0.25, 0.0, 0.0] };
    const bgConcepts = Array.from({ length: 6 }, (_, i) => id(`c-bg-${i}`));
    const paperBgIds = bgConcepts.map((_, i) => id(`paper-bg-${i}`));

    const d0 = '2026-10-01T00:00:00.000Z';
    const pS1AData = makePaper('S1 Assisted', d0, [{ id: 'q1', conceptIds: [cS1] }]);
    const pS1IData = makePaper('S1 Indep', d0, [{ id: 'q1', conceptIds: [cS1] }]);
    const pS2Data = makePaper('S2 Coerr', d0, [
      { id: 'qa', conceptIds: [cS2a] }, { id: 'qb', conceptIds: [cS2b] },
      { id: 'ql1', conceptIds: [cLinkA] }, { id: 'ql2', conceptIds: [cLinkB] },
    ]);
    const pHeldData = makePaper('Held Paper', d0, [{ id: 'qh', conceptIds: [cS1] }]);
    const pTransData = makePaper('Trans Paper', d0, [{ id: 'qt', conceptIds: [cTransChild] }]);
    const pMergedData = makePaper('Merged Paper', d0, [{ id: 'qm', conceptIds: [cMerged] }]);
    const bgPapers = bgConcepts.map((cid, i) => makePaper(`BG-${i}`, d0, [{ id: 'qg', conceptIds: [cid] }]));

    const embeddings = new Map<string, NormalizedEmbedding>([
      [pOldRel, vecA], [pNewIrrel, vecIrrel], [pLinked, vecA], [pFuture, vecA], [fragA, vecA], [fragB, vecFragB],
      [pageStorage, vecA], [fRevoked, vecA], [fErased, vecA], [fCuriosity, vecA], [fTurnOnly, vecA],
    ]);

    const publishCog = (tx: DbTransaction, tick: Tick, idKey: string, key: string, purpose: string,
      inputId: string, beliefs: Json[]) => publishSettledSlot(tx, tick, {
      idSeed: ['man680-pg', idKey], slotType: 'learner.cognition', key, deriver: 'learner/cognition@6.1', purpose,
      inputs: [
        { kind: 'fact', id: inputId as FactId, rev: 1 as Revision, accessEpoch: '0' as Tick, mode: 'following' },
      ],
      value: { beliefs_v2: beliefs },
    });

    const rows: StudioFactSeed[] = [
      [paperS1A, workbookPaperType, pS1AData, GRANT], [paperS1I, workbookPaperType, pS1IData, GRANT],
      [paperS2, workbookPaperType, pS2Data, GRANT], [paperHeld, workbookPaperType, pHeldData, GRANT],
      [paperTrans, workbookPaperType, pTransData, GRANT], [paperMerged, workbookPaperType, pMergedData, GRANT],
      [hintAsset, assetType, parseAsset({ kind: 'textbook', title: 'Worked Example Hint', blocks: [] }), GRANT],
      [chPhys, textbookPageType, page('Ch Phys'), GRANT], [chMath, textbookPageType, page('Ch Math'), GRANT],
      [cS1, assetType, concept('S1', { embedding: vecA }), GRANT],
      [cS2a, assetType, concept('Phys', { discipline: 'physics', embedding: vecB }), GRANT],
      [cS2b, assetType, concept('Math', { discipline: 'math', embedding: vecB }), GRANT],
      [cLinkA, assetType, concept('LA', { discipline: 'physics' }), GRANT],
      [cLinkB, assetType, concept('LB', { discipline: 'math' }), GRANT],
      [cDup1, assetType, concept('D1', { embedding: { model: 'stem-4', vector: [0, 0.99, 0.1, 0] } }), GRANT],
      [cDup2, assetType, concept('D2', { embedding: { model: 'stem-4', vector: [0, 0.985, 0.12, 0] } }), GRANT],
      [id('edge-ab'), knowledgeEdgeType, makeEdge('prereq_of', 'concept', cLinkA, 'concept', cLinkB), GRANT],
      [id('edge-ch-p'), knowledgeEdgeType, makeEdge('maps_to_chapter', 'concept', cS2a, 'chapter', chPhys), GRANT],
      [id('edge-ch-m'), knowledgeEdgeType, makeEdge('maps_to_chapter', 'concept', cS2b, 'chapter', chMath), GRANT],
      [pOldRel, textbookPageType, page('OldRel', d0, [
        { id: 'b-mkx', parentId: null, body: { kind: 'mkx', source: '<Card>移项守恒</Card>', fallback: '说明' } },
        {
          id: 'b-rel', parentId: null,
          body: { kind: 'related', target: 'question', allOf: [{ field: 'condition', id: 'linear' }] },
        },
      ]), GRANT],
      [pNewIrrel, textbookPageType, page('NewIrrel', '2026-10-28T00:00:00.000Z'), GRANT],
      [pLinked, textbookPageType, page('Linked', '2026-10-27T00:00:00.000Z'), GRANT],
      [pFuture, textbookPageType, page('FuturePage', '2026-10-30T10:00:00.000Z'), GRANT],
      [id('edge-page'), knowledgeEdgeType, makeEdge('maps_to_chapter', 'concept', cS1, 'chapter', pLinked), GRANT],
      [srcA, materialType, textMaterial({ title: 'SA', text: 'Source A' }), GRANT],
      [srcB, materialType, textMaterial({ title: 'SB', text: 'Source B' }), GRANT],
      ...([[fragA, 'FA', srcA], [fragB, 'FB', srcB]] as const).map(([fid, title, sid]): StudioFactSeed => [
        fid, assetType, parseAsset({
          kind: 'capture', title, blocks: [], basis: [{ id: sid, rev: 1, epoch: '0', type: materialType }],
        }), GRANT,
      ]),
      [id('edge-fa'), knowledgeEdgeType, makeEdge('supports', 'source', fragA, 'concept', cS1), GRANT],
      [id('edge-fb'), knowledgeEdgeType, makeEdge('contradicts', 'source', fragB, 'concept', cS1), GRANT],
      [helpDisp, helpExposureType, helpExposure({
        kind: 'displayed', mount: { activityId: paperS1A, issuance: { id: paperS1A, rev: 1 }, item: { itemId: 'q1' } },
        alsoAppliesTo: [], content: { id: hintAsset, rev: 1 }, step: { kind: 'worked-example', order: 1 },
      }), GRANT],
      ...Array.from({ length: 10 }, (_, i): StudioFactSeed => {
        const assisted = i < 6;
        const ts = `2026-10-${String(18 + i).padStart(2, '0')}T10:00:00.000Z`;
        return [id(`att-s1-${i}`), workbookAttemptType, makeAttempt(
          assisted ? paperS1A : paperS1I, assisted ? pS1AData : pS1IData, `req-s1-attempt-${i}`, ts,
          [{ id: 'q1', result: assisted ? 'correct' : 'incorrect', durationMs: assisted ? 10_000 : 75_000 }],
        ), GRANT];
      }),
      [helpFu, helpExposureType, helpExposure({
        kind: 'follow-up', display: { id: helpDisp, rev: 1 },
        answer: {
          submission: { id: attS1First, rev: 1 },
          target: { activityId: paperS1A, issuance: { id: paperS1A, rev: 1 }, item: { itemId: 'q1' } },
        },
      }), GRANT],
      [studyTurnId, 'activity.studyTurn', {
        currentObject: { kind: 'attempt', id: attS1First, rev: 1 }, answer: 'review',
      }, GRANT],
      [miscTurnId, misconceptionType, miscTurn, GRANT],
      [miscTeachOnlyId, misconceptionType, miscTeachOnly, GRANT],
      [icS1, interactiveCheckType, interactiveCheck({
        checkId: icS1, turnId: studyTurnId, conceptIds: [cS1], intent: 'diagnose', promptSummary: '快速诊断',
        response: { answers: [{ slotId: 'a', path: '', value: { kind: 'text', value: '0' } }] },
        evidenceTier: 'independent_witnessed', outcome: 'incorrect', occurredAt: '2026-10-24T12:00:00.000Z',
      }), GRANT],
      [attFuture, workbookAttemptType, makeAttempt(
        paperS1I, pS1IData, 'req-future-attempt', '2026-10-30T10:00:00.000Z',
        [{ id: 'q1', result: 'incorrect', durationMs: 90_000 }],
      ), GRANT],
      ...bgConcepts.flatMap((cid, i): StudioFactSeed[] => [
        [cid, assetType, concept(`BG-${i}`), GRANT],
        [paperBgIds[i]!, workbookPaperType, bgPapers[i]!, GRANT],
      ]),
      ...Array.from({ length: 24 }, (_, b): StudioFactSeed => {
        const ts = `2026-10-${String(1 + (b % 25)).padStart(2, '0')}T12:${String(b).padStart(2, '0')}:00.000Z`;
        if (b < 6) {
          return [id(`att-s2-${b}`), workbookAttemptType, makeAttempt(
            paperS2, pS2Data, `req-s2-coerr-${b}`, ts,
            (['qa', 'qb', 'ql1', 'ql2'] as const).map(q => ({ id: q, result: 'incorrect' })),
          ), GRANT];
        }
        const i = b % bgConcepts.length;
        return [id(`att-s2-${b}`), workbookAttemptType, makeAttempt(
          paperBgIds[i]!, bgPapers[i]!, `req-s2-bg-run-${b}`, ts, [{ id: 'qg', result: 'incorrect' }],
        ), GRANT];
      }),
      [fStorage, assetType, concept('SS', { embedding: vecA }), STORAGE],
      ...([
        [cTransMid, 'TMid', fStorage], [cTransChild, 'TChild', cTransMid],
        [cGhostBasis, 'Ghost', id('nonexistent-parent')],
      ] as const).map(([cid, title, baseId]): StudioFactSeed => [
        cid, assetType,
        concept(title, { basis: [{ id: baseId, rev: 1, epoch: '0', type: assetType }], embedding: vecA }), GRANT,
      ]),
      [cMerged, assetType, concept('Merged', { merged_into: cS1, embedding: vecA }), GRANT],
      [pageStorage, textbookPageType, page('PS', '2026-10-28T23:00:00.000Z'), STORAGE],
      [fHold, assetType, concept('SH', { embedding: vecA }), GRANT],
      holdSeed(id('hold-c'), fHold), holdSeed(id('hold-p'), paperHeld),
      ...([
        [attTrans, paperTrans, pTransData, 'req-trans-attempt', '2026-10-28T07:00:00.000Z', 'qt'],
        [attMerged, paperMerged, pMergedData, 'req-merged-attempt', '2026-10-28T07:30:00.000Z', 'qm'],
        [attViaHeldPaper, paperHeld, pHeldData, 'req-held-paper-att', '2026-10-28T08:00:00.000Z', 'qh'],
      ] as const).map(([aid, pid, pdata, req, ts, qid]): StudioFactSeed => [
        aid, workbookAttemptType, makeAttempt(pid, pdata, req, ts, [{ id: qid, result: 'incorrect' }]), GRANT,
      ]),
      [fRevoked, textbookPageType, page('Rev', '2026-10-28T09:00:00.000Z'), GRANT],
      [fErased, textbookPageType, page('Era', '2026-10-28T09:30:00.000Z'), GRANT],
      [fCuriosity, textbookPageType, page('Cur', '2026-10-28T11:00:00.000Z'), [...GRANT, 'curiosity']],
      [fTurnOnly, textbookPageType, page('TO', '2026-10-28T11:30:00.000Z'), [...GRANT, 'turn_only:t1']],
    ];
    await lockedWrite(db, async (tx, tick) => {
      await seedFactRows(tx, tick, rows);
      const beliefs = [cS2a, cS2b, cLinkA, cLinkB, ...bgConcepts].map(kc_id => ({
        kc_id, state: 'observed', probability: 0.9,
      }));
      await publishCog(tx, tick, 'deriv-cog', 'global', 'background-research', paperS2, beliefs);
      await publishCog(tx, tick, 'deriv-storage', 'storage-only', 'storage', fStorage, [
        { kc_id: fStorage, state: 'observed', probability: 0.99 },
      ]);
    });
    await mutateFactAccess(db, fRevoked, { purpose: STORAGE });
    await eraseStudioFact(db, factId(fErased), id('erase-req'), { hasObject: false });

    const snapshotState = () => host.snapshot(async tx => ({
      facts: (await listLiveFactRows(tx, {})).map(r => [r.id, r.currentRev]),
      derivs: (await readSlotDerivations(tx, { slotTypes: ['learner.cognition'], limit: 16 })).map(d => d.id),
    }));
    const freshness = (b: Awaited<ReturnType<typeof buildFacultyMlBriefing>>) =>
      host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, b));
    const before = await snapshotState();

    const briefing = await buildFacultyMlBriefing(db, {
      python, asOf: AS_OF, embeddings, config: { top_k_orphans: 3 },
    });
    expect(await snapshotState()).toEqual(before);
    expect(briefing.meta.truncated).toBe(false);
    expectNoLeaks(briefing, [
      fStorage, pageStorage, fHold, paperHeld, attViaHeldPaper, fRevoked, fErased, fCuriosity, fTurnOnly,
      cTransMid, cTransChild, attTrans, cGhostBasis, cMerged, attMerged, pFuture, attFuture, miscTeachOnlyId,
    ]);

    const witnessIds = new Set(briefing.authorization.witnessRefs.map(w => w.id));
    for (const w of [factId(helpDisp), factId(helpFu), factId(hintAsset), miscTurnId, factId(studyTurnId)]) {
      expect(witnessIds.has(w)).toBe(true);
    }

    const { s1_changepoint: s1, s2_coerror: s2, s3_vector_radar: s3 } = briefing.sensorium;
    expect([s1.status, s2.status]).toEqual(['observed', 'observed']);
    const cpS1 = s1.changepoints.find(cp => cp.target_id === cS1 && cp.kind === 'false_mastery');
    expect(cpS1?.evidence_event_ids).toContain(icS1);
    expect(s2.clusters.some(cl =>
      cl.entity_ids.includes(cS2a) && cl.entity_ids.includes(cS2b)
      && cl.z_score > 3 && cl.cross_chapter && cl.cross_subject,
    )).toBe(true);
    expect(s2.clusters.some(cl =>
      cl.entity_ids.length === 2 && cl.entity_ids.includes(cLinkA) && cl.entity_ids.includes(cLinkB),
    )).toBe(false);
    expect(s3.orphan_gravity[0]?.page_id).toBe(pOldRel);
    expect(s3.orphan_gravity.some(h => h.page_id === pLinked)).toBe(false);
    const pairKey = (a: string, b: string) => [a, b].sort().join(':');
    expect(s3.conflict_pairs.some(
      c => c.tension_kind === 'polarity_conflict' && pairKey(c.left_id, c.right_id) === pairKey(fragA, fragB),
    )).toBe(true);
    expect(s3.merge_candidates.some(
      m => pairKey(m.left_id, m.right_id) === pairKey(cDup1, cDup2),
    )).toBe(true);

    const edgeTrunc = await buildFacultyMlBriefing(db, { python, asOf: AS_OF, embeddings, maxEdges: 1 });
    expect(edgeTrunc.meta.truncated).toBe(true);
    expect(edgeTrunc.sensorium.s2_coerror)
      .toMatchObject({ status: 'insufficient_data', truncated: true, clusters: [] });
    expect(edgeTrunc.sensorium.s3_vector_radar).toMatchObject({ truncated: true, orphan_gravity: [] });
    expect(edgeTrunc.sensorium.s3_vector_radar.merge_candidates.every(m => m.already_linked)).toBe(true);

    expect(await freshness(briefing)).toMatchObject({ valid: true });
    const attemptEvFactId = cpS1!.evidence_event_ids.find(eid => eid.includes(':'))!.split(':')[0]!;
    const mistakeFactId = s3.orphan_gravity[0]!.matched_mistake_ids[0]!.split(':')[0]!;
    for (const omitId of new Set([attemptEvFactId, icS1, mistakeFactId])) {
      const omitted = {
        ...briefing,
        authorization: {
          ...briefing.authorization,
          witnessRefs: briefing.authorization.witnessRefs.filter(w => w.id !== omitId),
        },
      };
      expect(await freshness(omitted)).toMatchObject({ valid: false, reason: 'witness_unavailable' });
    }
    const tampered = [
      { ...briefing, authorization: { ...briefing.authorization, witnessRefs: [] } },
      { ...briefing, authorization: { ...briefing.authorization, authChangedTick: '999999999' as Tick } },
      {
        ...briefing,
        authorization: { ...briefing.authorization, authChangedTick: '0' as Tick, witnessRefs: [], derivationIds: [] },
        sensorium: {
          method_version: briefing.sensorium.method_version, as_of: AS_OF, event_count: 0,
          s1_changepoint: {
            status: 'unknown' as const, uncertainty_interval: [0, 1] as const, analyzed_series: 0, changepoints: [],
          },
          s2_coerror: { status: 'insufficient_data' as const, basket_count: 0, clusters: [] },
          s3_vector_radar: {
            status: 'unknown' as const, orphan_gravity: [], conflict_pairs: [], merge_candidates: [],
          },
        },
      },
    ];
    for (const t of tampered) expect(await freshness(t)).toMatchObject({ valid: false, reason: 'auth_barrier_stale' });

    await mutateFactAccess(db, hintAsset, { purpose: STORAGE });
    expect(await freshness(briefing)).toMatchObject({ valid: false });
    await mutateFactAccess(db, hintAsset, { purpose: GRANT });

    await mutateFactAccess(db, pOldRel, { purpose: STORAGE });
    expect(await freshness(briefing)).toMatchObject({ valid: false });
    const afterRevoke = await buildFacultyMlBriefing(db, { python, asOf: AS_OF, embeddings });
    expect(JSON.stringify(afterRevoke)).not.toContain(pOldRel);

    await seedStudioFacts(db, [holdSeed(id('hold-cs1'), cS1)]);
    expect(await freshness(afterRevoke)).toMatchObject({ valid: false, reason: 'memory_hold_added' });
    const afterHold = await buildFacultyMlBriefing(db, { python, asOf: AS_OF, embeddings });
    expectNoLeaks(afterHold, [cS1]);

    let midFlightTriggered = false;
    const recomputed = await buildFacultyMlBriefing(db, {
      python, asOf: AS_OF, embeddings,
      async beforeVerify() {
        midFlightTriggered = true;
        await mutateFactAccess(db, cDup1, { purpose: STORAGE });
      },
    });
    expect(midFlightTriggered).toBe(true);
    expectNoLeaks(recomputed, [cDup1]);

    await seedStudioFacts(db, [[
      stableId('care-pause', studioLearner), 'companion.carePause',
      { active: true, scope: carePauseScope, expiresAt: '2026-10-30T00:00:00.000Z' }, STORAGE,
    ]]);
    expect(await freshness(recomputed)).toMatchObject({ valid: false, reason: 'care_pause_active' });
    const paused = await buildFacultyMlBriefing(db, { python, asOf: AS_OF, embeddings });
    expect([paused.meta.carePaused, paused.authorization.witnessRefs, paused.sensorium.event_count,
      paused.sensorium.s1_changepoint.reason]).toEqual([true, [], 0, 'care_pause_active']);
    const afterPauseExpiry = await buildFacultyMlBriefing(db, {
      python, asOf: '2026-10-31T00:00:00.000Z', embeddings,
    });
    expect(afterPauseExpiry.meta.carePaused).toBeUndefined();
    expect(afterPauseExpiry.sensorium.event_count).toBeGreaterThan(0);
}));
