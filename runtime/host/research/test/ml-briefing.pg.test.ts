import { expect } from 'vitest';
import {
  commandId, createPropagationHooks, derivationId, eraseOriginal, factId, listLiveFactRows,
  readSlotDerivations, storeSettledValue, type FactId, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import type { NormalizedEmbedding } from '@mangekyo/executor-memory-engine/vector-geometry';
import {
  createPythonDeriverHost, isMlSensoriumInput, isMlSensoriumResult, mlSensoriumMethod,
  type MlSensoriumInput,
} from '@mangekyo/python-deriver';
import { helpExposure, helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { materialType, textMaterial } from '@mangekyo/module-activity/views/library-values';
import {
  workbookAttempt, workbookAttemptType, workbookGradingVersion, workbookPaper, workbookPaperType,
  type WorkbookPaper,
} from '@mangekyo/module-activity/views/workbook-values';
import { carePauseScope } from '@mangekyo/module-companion/views/care-pause';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import {
  assetType, parseAsset, parseTextbookPage, textbookPageType,
} from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { contribution, contributionId, misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import {
  buildFacultyMlBriefing, computeFacultyMlBriefing, isAuthorizedBriefingFact,
  verifyFacultyMlBriefingFreshness,
} from '../ml-briefing.ts';

const GRANT = ['storage', 'background-research'];
const STORAGE = ['storage'];
const AS_OF = '2026-10-29T00:00:00.000Z';
const AS_OF_MS = Date.parse(AS_OF);

function makePaper(
  title: string,
  savedAt: string,
  questions: readonly { id: string; conceptIds: readonly string[] }[],
): WorkbookPaper {
  return workbookPaper({
    title,
    materialId: null,
    savedAt,
    questions: questions.map(q => ({
      id: q.id, kind: 'numeric', prompt: `prompt-${q.id}`, answer: 1, tolerance: 0,
      unit: null, explanation: null, conceptIds: q.conceptIds,
    })),
  });
}

function makeAttempt(
  paperId: string,
  paper: WorkbookPaper,
  requestId: string,
  submittedAt: string,
  results: readonly { id: string; result: 'correct' | 'incorrect'; durationMs?: number }[],
) {
  const byId = new Map(results.map(r => [r.id, r]));
  const pacingItems = paper.questions.map(q => ({
    questionId: q.id,
    effectiveDurationMs: byId.get(q.id)?.durationMs ?? 10_000,
    skipped: false as const,
    returned: false as const,
  }));
  const totalMs = pacingItems.reduce((acc, it) => acc + it.effectiveDurationMs, 0);
  return workbookAttempt({
    paperId,
    paperRev: 1,
    effectiveDurationMs: totalMs,
    requestId,
    submittedAt,
    gradingVersion: workbookGradingVersion,
    paper,
    answers: Object.fromEntries(paper.questions.map(q => [
      q.id, byId.get(q.id)?.result === 'correct' ? 1 : 0,
    ])),
    feedback: paper.questions.map(q => {
      const hit = byId.get(q.id)!;
      return {
        questionId: q.id,
        result: hit.result,
        answer: hit.result === 'correct' ? 1 : 0,
        expected: { kind: 'numeric', value: 1, tolerance: 0, unit: null },
        explanation: null,
      };
    }),
    pacing: { version: 1, items: pacingItems },
  });
}

function makeEdge(
  kind: 'prereq_of' | 'maps_to_chapter' | 'supports' | 'contradicts',
  fromKind: 'concept' | 'source',
  fromId: string,
  toKind: 'concept' | 'chapter',
  toId: string,
) {
  const fromUse = { id: fromId, rev: 1, accessEpoch: '0' };
  const toUse = { id: toId, rev: 1, accessEpoch: '0' };
  return parseKnowledgeEdge({
    kind, scope: 's',
    from: { kind: fromKind, sourceUse: fromUse },
    to: { kind: toKind, sourceUse: toUse },
    sourceUses: [fromUse, toUse],
  });
}

studioPgTest('MAN-680 cold-start, S3 predicates, and S4 TS schema validation', async db => {
  const host = studioHost(db);
  const python = createPythonDeriverHost({ maxWorkers: 1 });
  const id = (k: string) => stableId('man680-s34', k);
  try {
    const briefing = await host.snapshot(tx => computeFacultyMlBriefing(tx, { python, asOf: AS_OF }));
    expect(briefing.meta).toMatchObject({ zeroLlmTokens: true, truncated: false });
    expect(briefing.sensorium.s1_changepoint.status).toBe('unknown');
    expect(briefing.sensorium.s2_coerror.status).toBe('insufficient_data');
    expect(briefing.sensorium.s3_vector_radar.status).toBe('unknown');
    for (const bad of ['storage', 'curiosity', 'turn_only:t1']) {
      await expect(buildFacultyMlBriefing(db, { python, purpose: bad, asOf: AS_OF }))
        .rejects.toMatchObject({ status: 403, code: 'ml_briefing_purpose_denied' });
    }

    // S3: isAuthorizedBriefingFact rejects carePause, revoked/deleted/retracted, status, expired, merged_into.
    const held = new Set<string>();
    const row = (data: Record<string, unknown>) => ({
      id: factId(id('r')), type: assetType, purpose: GRANT, data,
    });
    for (const badData of [
      { carePause: 'active' }, { care_pause: true }, { revoked: true }, { deleted: true },
      { retracted: true }, { withdrawn: true }, { status: 'revoked' }, { status: 'deleted' },
      { expiresAt: '2026-10-28T00:00:00.000Z' }, { valid_until: AS_OF }, { ttl: AS_OF_MS - 1 },
      { merged_into: id('target') }, { mergedInto: id('target') },
    ]) {
      expect(isAuthorizedBriefingFact(row(badData), 'background-research', held, AS_OF_MS)).toBe(false);
    }
    expect(isAuthorizedBriefingFact(
      row({ expiresAt: '2026-10-30T00:00:00.000Z' }), 'background-research', held, AS_OF_MS,
    )).toBe(true);

    // S4: TS result validator constrains IDs to authorized input sets and enforces z_threshold >= 3.0.
    const baseIn: MlSensoriumInput = {
      as_of: AS_OF,
      events: [{
        event_id: 'ev1', fact_id: id('f1'), fact_rev: 1, access_epoch: '1', occurred_at: '2026-10-28T00:00:00.000Z',
        concept_ids: ['c1', 'c2'], item_type: 'numeric', session_key: 's1',
        correctness: 0, independence: 1, latency_residual: 0, load: 0.5, p_hat: 0.9,
      }],
      entities: [], graph_edges: [], orphan_pages: [], recent_mistakes: [],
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
    expect(isMlSensoriumResult({
      ...validRes,
      s1_changepoint: {
        ...validRes.s1_changepoint,
        changepoints: [{
          target_kind: 'concept', target_id: 'forged-c', kind: 'degradation', changepoint_prob: 0.9,
          uncertainty_interval: [0.6, 1], cusum_stat: 2, pre_correctness: 1, post_correctness: 0,
          pre_independence: 1, post_independence: 1, pre_latency_residual: 0, post_latency_residual: 1,
          sample_count: 6, evidence_event_ids: ['ev1'],
        }],
      },
    }, baseIn)).toBe(false);
    expect(isMlSensoriumResult({
      ...validRes,
      s2_coerror: {
        ...validRes.s2_coerror,
        clusters: [{
          cluster_id: 'coerr:wrong:id', entity_ids: ['c1', 'c2'], pmi_score: 2, z_score: 4,
          nmf_cohesion: 0.9, cross_chapter: false, cross_subject: false, basket_count: 4,
          evidence_event_ids: ['ev1'],
        }],
      },
    }, baseIn)).toBe(false);
    expect(isMlSensoriumResult({
      ...validRes,
      s2_coerror: {
        ...validRes.s2_coerror,
        clusters: [{
          cluster_id: 'coerr:c1:c1', entity_ids: ['c1', 'c1'], pmi_score: 2, z_score: 4,
          nmf_cohesion: 0.9, cross_chapter: false, cross_subject: false, basket_count: 4,
          evidence_event_ids: ['ev1'],
        }],
      },
    }, baseIn)).toBe(false);
    expect(isMlSensoriumResult({
      ...validRes,
      s3_vector_radar: {
        ...validRes.s3_vector_radar,
        conflict_pairs: [{
          left_id: 'fA', right_id: 'fB', left_source_id: 'sA', right_source_id: 'sB',
          shared_concept_ids: ['c1'], cosine: 0.1, tension_score: 0.8,
          tension_kind: 'cross_source_divergence',
        }],
      },
    }, baseIn)).toBe(false);
    const truncOrphanIn: MlSensoriumInput = {
      ...baseIn,
      orphan_pages: [{
        page_id: 'p1', updated_at: '2026-10-20T00:00:00.000Z',
        concept_ids: ['c1'], embedding_model: 'm', vector: [1, 0],
      }],
      recent_mistakes: [{
        event_id: 'ev1', occurred_at: '2026-10-28T00:00:00.000Z',
        severity: 1, concept_ids: ['c1'], embedding_model: 'm', vector: [1, 0],
      }],
      config: { graph_edges_truncated: true },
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
  } finally {
    await python.close();
  }
});

studioPgTest('MAN-680 real-schema PG18.4 isolation, transitive closure, truncation, as_of & carePause', async db => {
  const host = studioHost(db);
  const id = (key: string) => stableId('man680-pg', key);
  const python = createPythonDeriverHost({ maxWorkers: 1 });
  try {
    const cS1 = id('c-s1'), cS2a = id('c-s2a'), cS2b = id('c-s2b');
    const cLinkA = id('c-link-a'), cLinkB = id('c-link-b'), cDup1 = id('c-dup-1'), cDup2 = id('c-dup-2');
    const chPhys = id('ch-phys'), chMath = id('ch-math');
    const paperS1A = id('paper-s1-a'), paperS1I = id('paper-s1-i'), paperS2 = id('paper-s2');
    const paperHeld = id('paper-held'), hintAsset = id('hint-asset'), helpDisp = id('help-disp');
    const helpFu = id('help-fu'), attS1First = id('att-s1-0');
    const studyTurnId = id('turn-s1'), icS1 = id('ic-s1');
    const miscTurn = contribution({
      source: { id: studyTurnId, rev: 1, accessEpoch: '0' }, origin: 'activity.studyTurn',
      itemId: 'q1', conceptId: cS1, turnUses: ['teaching', 'background-research'],
    });
    const miscTurnId = contributionId(miscTurn);
    const miscTeachOnly = contribution({
      source: { id: studyTurnId, rev: 1, accessEpoch: '0' }, origin: 'activity.studyTurn',
      itemId: 'q2', conceptId: cS1, turnUses: ['teaching'],
    });
    const miscTeachOnlyId = contributionId(miscTeachOnly);
    const pOldRel = id('page-old-rel'), pNewIrrel = id('page-new-irrel'), pLinked = id('page-linked');
    const pFuture = id('page-future'), attFuture = id('att-future');
    const fragA = id('frag-a'), fragB = id('frag-b'), srcA = id('src-a'), srcB = id('src-b');
    // Forbidden, transitive-blocked, merged, and unknown-basis facts (0 leaks allowed).
    const fStorage = id('secret-storage'), fHold = id('secret-hold'), fRevoked = id('secret-revoked');
    const fErased = id('secret-erased'), fCuriosity = id('secret-curiosity'), fTurnOnly = id('secret-turn-only');
    const attViaHeldPaper = id('att-via-held-paper'), pageStorage = id('page-storage');
    const cTransMid = id('c-trans-mid'), cTransChild = id('c-trans-child'), attTrans = id('att-trans');
    const cGhostBasis = id('c-ghost-basis'), cMerged = id('c-merged'), attMerged = id('att-merged');
    const paperTrans = id('paper-trans'), paperMerged = id('paper-merged');
    const vecA: NormalizedEmbedding = { model: 'stem-4', vector: [0.99, 0.1, 0.0, 0.0] };
    const vecB: NormalizedEmbedding = { model: 'stem-4', vector: [0.0, 0.0, 0.99, 0.1] };
    const vecIrrel: NormalizedEmbedding = { model: 'stem-4', vector: [0.0, 0.0, 0.05, 0.998] };
    const vecFragB: NormalizedEmbedding = { model: 'stem-4', vector: [0.96, 0.25, 0.0, 0.0] };
    const bgConcepts = Array.from({ length: 6 }, (_, i) => id(`c-bg-${i}`));
    const paperBgIds = bgConcepts.map((_, i) => id(`paper-bg-${i}`));

    const pS1AData = makePaper('S1 Assisted', '2026-10-01T00:00:00.000Z', [{ id: 'q1', conceptIds: [cS1] }]);
    const pS1IData = makePaper('S1 Indep', '2026-10-01T00:00:00.000Z', [{ id: 'q1', conceptIds: [cS1] }]);
    const pS2Data = makePaper('S2 Coerr', '2026-10-01T00:00:00.000Z', [
      { id: 'qa', conceptIds: [cS2a] }, { id: 'qb', conceptIds: [cS2b] },
      { id: 'ql1', conceptIds: [cLinkA] }, { id: 'ql2', conceptIds: [cLinkB] },
    ]);
    const pHeldData = makePaper('Held Paper', '2026-10-01T00:00:00.000Z', [{ id: 'qh', conceptIds: [cS1] }]);
    const pTransData = makePaper('Trans Paper', '2026-10-01T00:00:00.000Z', [{ id: 'qt', conceptIds: [cTransChild] }]);
    const pMergedData = makePaper('Merged Paper', '2026-10-01T00:00:00.000Z', [{ id: 'qm', conceptIds: [cMerged] }]);

    // Authorized external embeddings for textbook pages & capture fragments (+ forbidden IDs to prove zero leak).
    const embeddings = new Map<string, NormalizedEmbedding>([
      [pOldRel, vecA], [pNewIrrel, vecIrrel], [pLinked, vecA], [pFuture, vecA],
      [fragA, vecA], [fragB, vecFragB],
      [pageStorage, vecA], [fRevoked, vecA], [fErased, vecA], [fCuriosity, vecA], [fTurnOnly, vecA],
    ]);

    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, paperS1A, workbookPaperType, pS1AData, GRANT);
      await seedStudioFact(tx, tick, paperS1I, workbookPaperType, pS1IData, GRANT);
      await seedStudioFact(tx, tick, paperS2, workbookPaperType, pS2Data, GRANT);
      await seedStudioFact(tx, tick, paperHeld, workbookPaperType, pHeldData, GRANT);
      await seedStudioFact(tx, tick, paperTrans, workbookPaperType, pTransData, GRANT);
      await seedStudioFact(tx, tick, paperMerged, workbookPaperType, pMergedData, GRANT);
      await seedStudioFact(tx, tick, hintAsset, assetType, parseAsset({
        kind: 'textbook', title: 'Worked Example Hint', blocks: [],
      }), GRANT);
      await seedStudioFact(tx, tick, chPhys, textbookPageType, parseTextbookPage({
        title: 'Ch Phys', updatedAt: '2026-10-01T00:00:00.000Z', blocks: [],
      }), GRANT);
      await seedStudioFact(tx, tick, chMath, textbookPageType, parseTextbookPage({
        title: 'Ch Math', updatedAt: '2026-10-01T00:00:00.000Z', blocks: [],
      }), GRANT);

      await seedStudioFact(tx, tick, cS1, assetType, parseAsset({
        kind: 'concept', title: 'S1', blocks: [], aliases: [], merged_into: null, embedding: vecA,
      }), GRANT);
      await seedStudioFact(tx, tick, cS2a, assetType, parseAsset({
        kind: 'concept', title: 'Phys', blocks: [], aliases: [], merged_into: null,
        discipline: 'physics', embedding: vecB,
      }), GRANT);
      await seedStudioFact(tx, tick, cS2b, assetType, parseAsset({
        kind: 'concept', title: 'Math', blocks: [], aliases: [], merged_into: null,
        discipline: 'math', embedding: vecB,
      }), GRANT);
      await seedStudioFact(tx, tick, cLinkA, assetType, parseAsset({
        kind: 'concept', title: 'LA', blocks: [], aliases: [], merged_into: null, discipline: 'physics',
      }), GRANT);
      await seedStudioFact(tx, tick, cLinkB, assetType, parseAsset({
        kind: 'concept', title: 'LB', blocks: [], aliases: [], merged_into: null, discipline: 'math',
      }), GRANT);
      await seedStudioFact(tx, tick, cDup1, assetType, parseAsset({
        kind: 'concept', title: 'D1', blocks: [], aliases: [], merged_into: null,
        embedding: { model: 'stem-4', vector: [0.0, 0.99, 0.1, 0.0] },
      }), GRANT);
      await seedStudioFact(tx, tick, cDup2, assetType, parseAsset({
        kind: 'concept', title: 'D2', blocks: [], aliases: [], merged_into: null,
        embedding: { model: 'stem-4', vector: [0.0, 0.985, 0.12, 0.0] },
      }), GRANT);
      await seedStudioFact(tx, tick, id('edge-ab'), knowledgeEdgeType,
        makeEdge('prereq_of', 'concept', cLinkA, 'concept', cLinkB), GRANT);
      await seedStudioFact(tx, tick, id('edge-ch-p'), knowledgeEdgeType,
        makeEdge('maps_to_chapter', 'concept', cS2a, 'chapter', chPhys), GRANT);
      await seedStudioFact(tx, tick, id('edge-ch-m'), knowledgeEdgeType,
        makeEdge('maps_to_chapter', 'concept', cS2b, 'chapter', chMath), GRANT);

      // Valid textbook pages with MKX + related blocks (C1) and future cutoff (C5).
      await seedStudioFact(tx, tick, pOldRel, textbookPageType, parseTextbookPage({
        title: 'OldRel', updatedAt: '2026-10-01T00:00:00.000Z', blocks: [
          { id: 'b-mkx', parentId: null, body: { kind: 'mkx', source: '<Card>移项守恒</Card>', fallback: '说明' } },
          {
            id: 'b-rel', parentId: null,
            body: { kind: 'related', target: 'question', allOf: [{ field: 'condition', id: 'linear' }] },
          },
        ],
      }), GRANT);
      await seedStudioFact(tx, tick, pNewIrrel, textbookPageType, parseTextbookPage({
        title: 'NewIrrel', updatedAt: '2026-10-28T00:00:00.000Z', blocks: [],
      }), GRANT);
      await seedStudioFact(tx, tick, pLinked, textbookPageType, parseTextbookPage({
        title: 'Linked', updatedAt: '2026-10-27T00:00:00.000Z', blocks: [],
      }), GRANT);
      await seedStudioFact(tx, tick, pFuture, textbookPageType, parseTextbookPage({
        title: 'FuturePage', updatedAt: '2026-10-30T10:00:00.000Z', blocks: [],
      }), GRANT);
      await seedStudioFact(tx, tick, id('edge-page'), knowledgeEdgeType,
        makeEdge('maps_to_chapter', 'concept', cS1, 'chapter', pLinked), GRANT);

      // Valid cross-source capture fragments linked to cS1 via supports / contradicts edges.
      await seedStudioFact(tx, tick, srcA, materialType, textMaterial({ title: 'SA', text: 'Source A' }), GRANT);
      await seedStudioFact(tx, tick, srcB, materialType, textMaterial({ title: 'SB', text: 'Source B' }), GRANT);
      await seedStudioFact(tx, tick, fragA, assetType, parseAsset({
        kind: 'capture', title: 'FA', blocks: [],
        basis: [{ id: srcA, rev: 1, epoch: '0', type: materialType }],
      }), GRANT);
      await seedStudioFact(tx, tick, fragB, assetType, parseAsset({
        kind: 'capture', title: 'FB', blocks: [],
        basis: [{ id: srcB, rev: 1, epoch: '0', type: materialType }],
      }), GRANT);
      await seedStudioFact(tx, tick, id('edge-fa'), knowledgeEdgeType,
        makeEdge('supports', 'source', fragA, 'concept', cS1), GRANT);
      await seedStudioFact(tx, tick, id('edge-fb'), knowledgeEdgeType,
        makeEdge('contradicts', 'source', fragB, 'concept', cS1), GRANT);

      // Real activity.helpExposure drives S1 independence (no illegal feedback[].independent).
      await seedStudioFact(tx, tick, helpDisp, helpExposureType, helpExposure({
        kind: 'displayed',
        mount: { activityId: paperS1A, issuance: { id: paperS1A, rev: 1 }, item: { itemId: 'q1' } },
        alsoAppliesTo: [],
        content: { id: hintAsset, rev: 1 },
        step: { kind: 'worked-example', order: 1 },
      }), GRANT);

      for (let i = 0; i < 10; i += 1) {
        const assisted = i < 6;
        const ts = `2026-10-${String(18 + i).padStart(2, '0')}T10:00:00.000Z`;
        const pid = assisted ? paperS1A : paperS1I;
        const pdata = assisted ? pS1AData : pS1IData;
        await seedStudioFact(tx, tick, id(`att-s1-${i}`), workbookAttemptType, makeAttempt(
          pid, pdata, `req-s1-attempt-${i}`, ts,
          [{ id: 'q1', result: assisted ? 'correct' : 'incorrect', durationMs: assisted ? 10_000 : 75_000 }],
        ), GRANT);
      }
      await seedStudioFact(tx, tick, helpFu, helpExposureType, helpExposure({
        kind: 'follow-up',
        display: { id: helpDisp, rev: 1 },
        answer: {
          submission: { id: attS1First, rev: 1 },
          target: { activityId: paperS1A, issuance: { id: paperS1A, rev: 1 }, item: { itemId: 'q1' } },
        },
      }), GRANT);
      // C2 + S1: studyTurn-sourced misconception with turnUses and witnessed interactiveCheck event.
      await seedStudioFact(tx, tick, studyTurnId, 'activity.studyTurn', {
        currentObject: { kind: 'attempt', id: attS1First, rev: 1 }, answer: 'review',
      }, GRANT);
      await seedStudioFact(tx, tick, miscTurnId, misconceptionType, miscTurn, GRANT);
      await seedStudioFact(tx, tick, miscTeachOnlyId, misconceptionType, miscTeachOnly, GRANT);
      await seedStudioFact(tx, tick, icS1, interactiveCheckType, interactiveCheck({
        checkId: icS1, turnId: studyTurnId, conceptIds: [cS1], intent: 'diagnose',
        promptSummary: '快速诊断',
        response: { answers: [{ slotId: 'a', path: '', value: { kind: 'text', value: '0' } }] },
        evidenceTier: 'independent_witnessed', outcome: 'incorrect',
        occurredAt: '2026-10-24T12:00:00.000Z',
      }), GRANT);
      // C5: future attempt (> AS_OF) must be excluded.
      await seedStudioFact(tx, tick, attFuture, workbookAttemptType, makeAttempt(
        paperS1I, pS1IData, 'req-future-attempt', '2026-10-30T10:00:00.000Z',
        [{ id: 'q1', result: 'incorrect', durationMs: 90_000 }],
      ), GRANT);

      // S2 residual co-errors with schema-valid attempts.
      for (let i = 0; i < bgConcepts.length; i += 1) {
        const cid = bgConcepts[i]!;
        await seedStudioFact(tx, tick, cid, assetType, parseAsset({
          kind: 'concept', title: `BG-${i}`, blocks: [], aliases: [], merged_into: null,
        }), GRANT);
        const bgPaper = makePaper(`BG-${i}`, '2026-10-01T00:00:00.000Z', [{ id: 'qg', conceptIds: [cid] }]);
        await seedStudioFact(tx, tick, paperBgIds[i]!, workbookPaperType, bgPaper, GRANT);
      }
      for (let b = 0; b < 24; b += 1) {
        const ts = `2026-10-${String(1 + (b % 25)).padStart(2, '0')}T12:${String(b).padStart(2, '0')}:00.000Z`;
        if (b < 6) {
          await seedStudioFact(tx, tick, id(`att-s2-${b}`), workbookAttemptType, makeAttempt(
            paperS2, pS2Data, `req-s2-coerr-${b}`, ts,
            [
              { id: 'qa', result: 'incorrect' }, { id: 'qb', result: 'incorrect' },
              { id: 'ql1', result: 'incorrect' }, { id: 'ql2', result: 'incorrect' },
            ],
          ), GRANT);
        } else {
          const bgIdx = b % bgConcepts.length;
          const bgPaper = makePaper(`BG-${bgIdx}`, '2026-10-01T00:00:00.000Z', [
            { id: 'qg', conceptIds: [bgConcepts[bgIdx]!] },
          ]);
          await seedStudioFact(tx, tick, id(`att-s2-${b}`), workbookAttemptType, makeAttempt(
            paperBgIds[bgIdx]!, bgPaper, `req-s2-bg-run-${b}`, ts, [{ id: 'qg', result: 'incorrect' }],
          ), GRANT);
        }
      }

      // Authorized cognition derivation supplying p_hat = 0.90 for S2 concepts.
      const beliefs = [cS2a, cS2b, cLinkA, cLinkB, ...bgConcepts].map(kc_id => ({
        kc_id, state: 'observed', probability: 0.9,
      }));
      await storeSettledValue(tx, tick, {
        kind: 'publish', previous: null,
        id: derivationId(id('deriv-cog')), slotType: 'learner.cognition', key: 'global',
        deriver: 'learner/cognition@6.1', scope: {},
        manifest: {
          version: 1, learner: tx.learner, purpose: 'background-research', gatherTick: tick,
          inputs: [{
            kind: 'fact', id: paperS2 as FactId, rev: 1 as Revision,
            accessEpoch: '0' as Tick, mode: 'following',
          }],
        },
        value: { kind: 'value', value: { beliefs_v2: beliefs } },
      }, createPropagationHooks([]));
      await storeSettledValue(tx, tick, {
        kind: 'publish', previous: null,
        id: derivationId(id('deriv-storage')), slotType: 'learner.cognition', key: 'storage-only',
        deriver: 'learner/cognition@6.1', scope: {},
        manifest: {
          version: 1, learner: tx.learner, purpose: 'storage', gatherTick: tick,
          inputs: [{
            kind: 'fact', id: fStorage as FactId, rev: 1 as Revision,
            accessEpoch: '0' as Tick, mode: 'following',
          }],
        },
        value: { kind: 'value', value: { beliefs_v2: [{ kc_id: fStorage, state: 'observed', probability: 0.99 }] } },
      }, createPropagationHooks([]));

      // Forbidden facts + S1 transitive 2-hop storage parent + unknown basis + merged concept.
      await seedStudioFact(tx, tick, fStorage, assetType, parseAsset({
        kind: 'concept', title: 'SS', blocks: [], aliases: [], merged_into: null, embedding: vecA,
      }), STORAGE);
      await seedStudioFact(tx, tick, cTransMid, assetType, parseAsset({
        kind: 'concept', title: 'TMid', blocks: [], aliases: [], merged_into: null,
        basis: [{ id: fStorage, rev: 1, epoch: '0', type: assetType }], embedding: vecA,
      }), GRANT);
      await seedStudioFact(tx, tick, cTransChild, assetType, parseAsset({
        kind: 'concept', title: 'TChild', blocks: [], aliases: [], merged_into: null,
        basis: [{ id: cTransMid, rev: 1, epoch: '0', type: assetType }], embedding: vecA,
      }), GRANT);
      await seedStudioFact(tx, tick, attTrans, workbookAttemptType, makeAttempt(
        paperTrans, pTransData, 'req-trans-attempt', '2026-10-28T07:00:00.000Z',
        [{ id: 'qt', result: 'incorrect' }],
      ), GRANT);
      await seedStudioFact(tx, tick, cGhostBasis, assetType, parseAsset({
        kind: 'concept', title: 'Ghost', blocks: [], aliases: [], merged_into: null,
        basis: [{ id: id('nonexistent-parent'), rev: 1, epoch: '0', type: assetType }], embedding: vecA,
      }), GRANT);
      await seedStudioFact(tx, tick, cMerged, assetType, parseAsset({
        kind: 'concept', title: 'Merged', blocks: [], aliases: [], merged_into: cS1, embedding: vecA,
      }), GRANT);
      await seedStudioFact(tx, tick, attMerged, workbookAttemptType, makeAttempt(
        paperMerged, pMergedData, 'req-merged-attempt', '2026-10-28T07:30:00.000Z',
        [{ id: 'qm', result: 'incorrect' }],
      ), GRANT);

      await seedStudioFact(tx, tick, pageStorage, textbookPageType, parseTextbookPage({
        title: 'PS', updatedAt: '2026-10-28T23:00:00.000Z', blocks: [],
      }), STORAGE);
      await seedStudioFact(tx, tick, fHold, assetType, parseAsset({
        kind: 'concept', title: 'SH', blocks: [], aliases: [], merged_into: null, embedding: vecA,
      }), GRANT);
      await seedStudioFact(tx, tick, id('hold-c'), memoryHoldType, { target: fHold, held: true }, STORAGE);
      await seedStudioFact(tx, tick, id('hold-p'), memoryHoldType, { target: paperHeld, held: true }, STORAGE);
      await seedStudioFact(tx, tick, attViaHeldPaper, workbookAttemptType, makeAttempt(
        paperHeld, pHeldData, 'req-held-paper-att', '2026-10-28T08:00:00.000Z',
        [{ id: 'qh', result: 'incorrect' }],
      ), GRANT);
      await seedStudioFact(tx, tick, fRevoked, textbookPageType, parseTextbookPage({
        title: 'Rev', updatedAt: '2026-10-28T09:00:00.000Z', blocks: [],
      }), GRANT);
      await seedStudioFact(tx, tick, fErased, textbookPageType, parseTextbookPage({
        title: 'Era', updatedAt: '2026-10-28T09:30:00.000Z', blocks: [],
      }), GRANT);
      await seedStudioFact(tx, tick, fCuriosity, textbookPageType, parseTextbookPage({
        title: 'Cur', updatedAt: '2026-10-28T11:00:00.000Z', blocks: [],
      }), [...GRANT, 'curiosity']);
      await seedStudioFact(tx, tick, fTurnOnly, textbookPageType, parseTextbookPage({
        title: 'TO', updatedAt: '2026-10-28T11:30:00.000Z', blocks: [],
      }), [...GRANT, 'turn_only:t1']);
    }));

    await mutateFactAccess(db, fRevoked, { purpose: STORAGE });
    await eraseOriginal(
      db, { learner: studioLearner },
      {
        actor: 'learner', confirmed: true, requestId: commandId(id('erase-req')),
        root: factId(fErased), expectedRev: 1,
      },
      async () => ({ ids: [factId(fErased)], commandTypes: [], hasObject: false }),
      async () => {},
    );

    const snapshotState = () => host.snapshot(async tx => ({
      facts: (await listLiveFactRows(tx, {})).map(r => [r.id, r.currentRev]),
      derivs: (await readSlotDerivations(tx, { slotTypes: ['learner.cognition'], limit: 16 })).map(d => d.id),
    }));
    const before = await snapshotState();

    const briefing = await buildFacultyMlBriefing(db, {
      python, asOf: AS_OF, embeddings, config: { top_k_orphans: 3 },
    });
    expect(await snapshotState()).toEqual(before);
    expect(briefing.meta.truncated).toBe(false);

    const serialized = JSON.stringify(briefing);
    const secrets = [
      fStorage, pageStorage, fHold, paperHeld, attViaHeldPaper, fRevoked, fErased,
      fCuriosity, fTurnOnly, cTransMid, cTransChild, attTrans, cGhostBasis, cMerged, attMerged,
      pFuture, attFuture, miscTeachOnlyId,
    ];
    for (const secret of secrets) expect(serialized).not.toContain(secret);

    // S2 + C2: helpExposure deps and turnUses misconception must be recorded in witnessRefs.
    const witnessIds = new Set(briefing.authorization.witnessRefs.map(w => w.id));
    expect(witnessIds.has(factId(helpDisp))).toBe(true);
    expect(witnessIds.has(factId(helpFu))).toBe(true);
    expect(witnessIds.has(factId(hintAsset))).toBe(true);
    expect(witnessIds.has(miscTurnId)).toBe(true);
    expect(witnessIds.has(factId(studyTurnId))).toBe(true);

    expect(briefing.sensorium.s1_changepoint.status).toBe('observed');
    const cpS1 = briefing.sensorium.s1_changepoint.changepoints.find(
      cp => cp.target_id === cS1 && cp.kind === 'false_mastery',
    );
    expect(cpS1).toBeDefined();
    expect(cpS1?.evidence_event_ids).toContain(icS1);
    expect(briefing.sensorium.s2_coerror.status).toBe('observed');
    expect(briefing.sensorium.s2_coerror.clusters.some(
      cl => cl.entity_ids.includes(cS2a) && cl.entity_ids.includes(cS2b)
        && cl.z_score > 3 && cl.cross_chapter && cl.cross_subject,
    )).toBe(true);
    expect(briefing.sensorium.s2_coerror.clusters.some(
      cl => cl.entity_ids.length === 2 && cl.entity_ids.includes(cLinkA) && cl.entity_ids.includes(cLinkB),
    )).toBe(false);
    expect(briefing.sensorium.s3_vector_radar.orphan_gravity[0]?.page_id).toBe(pOldRel);
    expect(briefing.sensorium.s3_vector_radar.orphan_gravity.some(h => h.page_id === pLinked)).toBe(false);
    expect(briefing.sensorium.s3_vector_radar.conflict_pairs.some(
      c => c.tension_kind === 'polarity_conflict'
        && [c.left_id, c.right_id].sort().join(':') === [fragA, fragB].sort().join(':'),
    )).toBe(true);
    expect(briefing.sensorium.s3_vector_radar.merge_candidates.some(
      m => [m.left_id, m.right_id].sort().join(':') === [cDup1, cDup2].sort().join(':'),
    )).toBe(true);

    // C4: bounded edge saturation propagates truncated=true and suppresses unconfirmed S2/S3 claims.
    const edgeTrunc = await buildFacultyMlBriefing(db, {
      python, asOf: AS_OF, embeddings, maxEdges: 1,
    });
    expect(edgeTrunc.meta.truncated).toBe(true);
    expect(edgeTrunc.sensorium.s2_coerror.status).toBe('insufficient_data');
    expect(edgeTrunc.sensorium.s2_coerror.truncated).toBe(true);
    expect(edgeTrunc.sensorium.s2_coerror.clusters).toEqual([]);
    expect(edgeTrunc.sensorium.s3_vector_radar.truncated).toBe(true);
    expect(edgeTrunc.sensorium.s3_vector_radar.orphan_gravity).toEqual([]);
    expect(edgeTrunc.sensorium.s3_vector_radar.merge_candidates.every(m => m.already_linked)).toBe(true);

    // S1/S2: tamper resistance (omitted attempt/interactiveCheck/mistake witness or future tick fails closed).
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, briefing))).toMatchObject({ valid: true });
    const attemptEvFactId = cpS1!.evidence_event_ids.find(eid => eid.includes(':'))!.split(':')[0]!;
    const mistakeFactId = briefing.sensorium.s3_vector_radar.orphan_gravity[0]!.matched_mistake_ids[0]!.split(':')[0]!;
    for (const omitId of new Set([attemptEvFactId, icS1, mistakeFactId])) {
      const omitted = {
        ...briefing,
        authorization: {
          ...briefing.authorization,
          witnessRefs: briefing.authorization.witnessRefs.filter(w => w.id !== omitId),
        },
      };
      expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, omitted)))
        .toMatchObject({ valid: false, reason: 'witness_unavailable' });
    }
    const strippedWitness = {
      ...briefing,
      authorization: { ...briefing.authorization, witnessRefs: [] },
    };
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, strippedWitness)))
      .toMatchObject({ valid: false, reason: 'auth_barrier_stale' });
    const futureTick = {
      ...briefing,
      authorization: { ...briefing.authorization, authChangedTick: '999999999' as Tick },
    };
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, futureTick)))
      .toMatchObject({ valid: false, reason: 'auth_barrier_stale' });
    const emptyStaleTick = {
      ...briefing,
      authorization: {
        ...briefing.authorization, authChangedTick: '0' as Tick, witnessRefs: [], derivationIds: [],
      },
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
    };
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, emptyStaleTick)))
      .toMatchObject({ valid: false, reason: 'auth_barrier_stale' });

    // S2: revoking helpExposure dependency (hintAsset) invalidates synchronously.
    await mutateFactAccess(db, hintAsset, { purpose: STORAGE });
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, briefing))).toMatchObject({ valid: false });
    await mutateFactAccess(db, hintAsset, { purpose: GRANT });

    // 1) Synchronous revocation invalidation.
    await mutateFactAccess(db, pOldRel, { purpose: STORAGE });
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, briefing))).toMatchObject({ valid: false });
    const afterRevoke = await buildFacultyMlBriefing(db, { python, asOf: AS_OF, embeddings });
    expect(JSON.stringify(afterRevoke)).not.toContain(pOldRel);

    // 2) Synchronous memoryHold invalidation.
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id('hold-cs1'), memoryHoldType, { target: cS1, held: true }, STORAGE)));
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, afterRevoke)))
      .toMatchObject({ valid: false, reason: 'memory_hold_added' });
    const afterHold = await buildFacultyMlBriefing(db, { python, asOf: AS_OF, embeddings });
    expect(JSON.stringify(afterHold)).not.toContain(cS1);

    // 3) Mid-flight revocation during buildFacultyMlBriefing discards stale scores and recomputes cleanly.
    let midFlightTriggered = false;
    const recomputed = await buildFacultyMlBriefing(db, {
      python, asOf: AS_OF, embeddings,
      async beforeVerify() {
        midFlightTriggered = true;
        await mutateFactAccess(db, cDup1, { purpose: STORAGE });
      },
    });
    expect(midFlightTriggered).toBe(true);
    expect(JSON.stringify(recomputed)).not.toContain(cDup1);

    // S3: active companion.carePause blocks extraction & invalidates prior briefing; expires automatically.
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(
      tx, tick, stableId('care-pause', studioLearner), 'companion.carePause',
      { active: true, scope: carePauseScope, expiresAt: '2026-10-30T00:00:00.000Z' }, STORAGE,
    )));
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, recomputed)))
      .toMatchObject({ valid: false, reason: 'care_pause_active' });
    const paused = await buildFacultyMlBriefing(db, { python, asOf: AS_OF, embeddings });
    expect(paused.meta.carePaused).toBe(true);
    expect(paused.authorization.witnessRefs).toEqual([]);
    expect(paused.sensorium.event_count).toBe(0);
    expect(paused.sensorium.s1_changepoint.reason).toBe('care_pause_active');
    const afterPauseExpiry = await buildFacultyMlBriefing(db, {
      python, asOf: '2026-10-31T00:00:00.000Z', embeddings,
    });
    expect(afterPauseExpiry.meta.carePaused).toBeUndefined();
    expect(afterPauseExpiry.sensorium.event_count).toBeGreaterThan(0);
  } finally {
    await python.close();
  }
});
