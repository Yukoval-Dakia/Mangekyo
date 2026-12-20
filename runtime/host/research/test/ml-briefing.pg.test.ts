import { expect } from 'vitest';
import {
  commandId, createPropagationHooks, derivationId, eraseOriginal, factId, listLiveFactRows,
  readSlotDerivations, storeSettledValue, type FactId, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import {
  buildFacultyMlBriefing, computeFacultyMlBriefing, verifyFacultyMlBriefingFreshness,
} from '../ml-briefing.ts';

const GRANT = ['storage', 'background-research'];
const STORAGE = ['storage'];
const AS_OF = '2026-10-29T00:00:00.000Z';

function attemptData(
  paperId: string,
  submittedAt: string,
  items: readonly {
    id: string; conceptIds: readonly string[]; result: 'correct' | 'incorrect';
    independent?: boolean; durationMs?: number; estimatedMs?: number;
  }[],
) {
  return {
    paperId,
    requestId: submittedAt,
    submittedAt,
    gradingVersion: 'v1',
    paper: {
      title: 'p', materialId: null, savedAt: submittedAt,
      questions: items.map(it => ({
        id: it.id, kind: 'numeric', prompt: 'q', answer: 1, tolerance: 0, unit: null, explanation: null,
        conceptIds: it.conceptIds,
        ...(it.estimatedMs !== undefined ? { estimatedDurationMs: it.estimatedMs } : {}),
      })),
    },
    answers: Object.fromEntries(items.map(it => [it.id, it.result === 'correct' ? 1 : 0])),
    feedback: items.map(it => ({
      questionId: it.id, result: it.result, answer: it.result === 'correct' ? 1 : 0,
      expected: null, explanation: null,
      ...(it.independent !== undefined ? { independent: it.independent } : {}),
    })),
    pacing: {
      version: 1,
      items: items.map(it => ({
        questionId: it.id, effectiveDurationMs: it.durationMs ?? 10_000, skipped: false, returned: false,
      })),
    },
  };
}

studioPgTest('MAN-680 cold-start reports unknown and blocks forbidden briefing purposes', async db => {
  const host = studioHost(db);
  const python = createPythonDeriverHost({ maxWorkers: 1 });
  try {
    const briefing = await host.snapshot(tx => computeFacultyMlBriefing(tx, { python, asOf: AS_OF }));
    expect(briefing.meta.zeroLlmTokens).toBe(true);
    expect(briefing.sensorium.s1_changepoint.status).toBe('unknown');
    expect(briefing.sensorium.s1_changepoint.changepoints).toEqual([]);
    const [lo, hi] = briefing.sensorium.s1_changepoint.uncertainty_interval;
    expect(hi - lo).toBe(1);
    expect(briefing.sensorium.s2_coerror.status).toBe('insufficient_data');
    expect(briefing.sensorium.s2_coerror.clusters).toEqual([]);
    expect(briefing.sensorium.s3_vector_radar.status).toBe('unknown');
    for (const bad of ['storage', 'curiosity', 'turn_only:t1']) {
      await expect(buildFacultyMlBriefing(db, { python, purpose: bad, asOf: AS_OF }))
        .rejects.toMatchObject({ status: 403, code: 'ml_briefing_purpose_denied' });
    }
  } finally {
    await python.close();
  }
});

studioPgTest('MAN-680 isolates restricted facts and invalidates synchronously', async db => {
  const host = studioHost(db);
  const id = (key: string) => stableId('man680-pg', key);
  const python = createPythonDeriverHost({ maxWorkers: 1 });
  try {
    const cS1 = id('c-s1'), cS2a = id('c-s2a'), cS2b = id('c-s2b');
    const cLinkA = id('c-link-a'), cLinkB = id('c-link-b'), cDup1 = id('c-dup-1'), cDup2 = id('c-dup-2');
    const paperOk = id('paper-ok'), paperHeld = id('paper-held');
    const pOldRel = id('page-old-rel'), pNewIrrel = id('page-new-irrel'), pLinked = id('page-linked');
    const fragA = id('frag-a'), fragB = id('frag-b'), srcA = id('src-a'), srcB = id('src-b');
    // Forbidden facts that must have 0 entries in any feature, cluster, gravity, witness or output.
    const fStorage = id('secret-storage'), fHold = id('secret-hold'), fRevoked = id('secret-revoked');
    const fErased = id('secret-erased'), fCuriosity = id('secret-curiosity'), fTurnOnly = id('secret-turn-only');
    const attViaHeldPaper = id('att-via-held-paper'), pageStorage = id('page-storage');
    const vecA = { model: 'stem-4', vector: [0.99, 0.1, 0.0, 0.0] };
    const vecB = { model: 'stem-4', vector: [0.0, 0.0, 0.99, 0.1] };
    const vecIrrel = { model: 'stem-4', vector: [0.0, 0.0, 0.05, 0.998] };

    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, paperOk, 'activity.workbookPaper', { title: 'ok' }, GRANT);
      await seedStudioFact(tx, tick, paperHeld, 'activity.workbookPaper', { title: 'held-paper' }, GRANT);
      await seedStudioFact(tx, tick, cS1, 'content.asset', { kind: 'concept', title: 'S1', embedding: vecA }, GRANT);
      await seedStudioFact(tx, tick, cS2a, 'content.asset', {
        kind: 'concept', title: 'Phys', chapterId: 'ch-p1', subjectId: 'physics', embedding: vecB,
      }, GRANT);
      await seedStudioFact(tx, tick, cS2b, 'content.asset', {
        kind: 'concept', title: 'Math', chapterId: 'ch-m2', subjectId: 'math', embedding: vecB,
      }, GRANT);
      await seedStudioFact(tx, tick, cLinkA, 'content.asset', {
        kind: 'concept', title: 'LA', subjectId: 'physics',
      }, GRANT);
      await seedStudioFact(tx, tick, cLinkB, 'content.asset', {
        kind: 'concept', title: 'LB', subjectId: 'math',
      }, GRANT);
      await seedStudioFact(tx, tick, cDup1, 'content.asset', {
        kind: 'concept', title: 'D1', embedding: { model: 'stem-4', vector: [0.0, 0.99, 0.1, 0.0] },
      }, GRANT);
      await seedStudioFact(tx, tick, cDup2, 'content.asset', {
        kind: 'concept', title: 'D2', embedding: { model: 'stem-4', vector: [0.0, 0.985, 0.12, 0.0] },
      }, GRANT);
      await seedStudioFact(tx, tick, id('edge-ab'), 'content.knowledgeEdge', {
        kind: 'prereq_of', scope: 's',
        from: { kind: 'concept', sourceUse: { id: cLinkA, rev: 1, accessEpoch: '0' } },
        to: { kind: 'concept', sourceUse: { id: cLinkB, rev: 1, accessEpoch: '0' } },
        sourceUses: [{ id: cLinkA, rev: 1, accessEpoch: '0' }],
      }, GRANT);
      // Orphan pages: older relevant page vs newer irrelevant page vs linked page.
      await seedStudioFact(tx, tick, pOldRel, 'content.textbookPage', {
        title: 'OldRel', updatedAt: '2026-10-01T00:00:00.000Z', blocks: [], embedding: vecA,
      }, GRANT);
      await seedStudioFact(tx, tick, pNewIrrel, 'content.textbookPage', {
        title: 'NewIrrel', updatedAt: '2026-10-28T00:00:00.000Z', blocks: [], embedding: vecIrrel,
      }, GRANT);
      await seedStudioFact(tx, tick, pLinked, 'content.textbookPage', {
        title: 'Linked', updatedAt: '2026-10-27T00:00:00.000Z', blocks: [], embedding: vecA,
      }, GRANT);
      await seedStudioFact(tx, tick, id('edge-page'), 'content.knowledgeEdge', {
        kind: 'maps_to_chapter', scope: 's',
        from: { kind: 'concept', sourceUse: { id: cS1, rev: 1, accessEpoch: '0' } },
        to: { kind: 'chapter', sourceUse: { id: pLinked, rev: 1, accessEpoch: '0' } },
        sourceUses: [{ id: cS1, rev: 1, accessEpoch: '0' }],
      }, GRANT);
      // Cross-source conflict pair on cS1.
      await seedStudioFact(tx, tick, srcA, 'activity.textMaterial', { title: 'SA' }, GRANT);
      await seedStudioFact(tx, tick, srcB, 'activity.textMaterial', { title: 'SB' }, GRANT);
      await seedStudioFact(tx, tick, fragA, 'content.asset', {
        kind: 'capture', title: 'FA', sourceId: srcA, conceptIds: [cS1], embedding: vecA, polarity: 'affirm',
      }, GRANT);
      await seedStudioFact(tx, tick, fragB, 'content.asset', {
        kind: 'capture', title: 'FB', sourceId: srcB, conceptIds: [cS1],
        embedding: { model: 'stem-4', vector: [0.96, 0.25, 0.0, 0.0] }, polarity: 'deny',
      }, GRANT);
      // S1 false-mastery sequence on cS1 (6 assisted correct -> 4 recent independent incorrect + latency spike).
      for (let i = 0; i < 10; i += 1) {
        const assisted = i < 6;
        const ts = `2026-10-${String(18 + i).padStart(2, '0')}T10:00:00.000Z`;
        await seedStudioFact(tx, tick, id(`att-s1-${i}`), 'activity.workbookAttempt', attemptData(paperOk, ts, [{
          id: 'q1', conceptIds: [cS1], result: assisted ? 'correct' : 'incorrect',
          independent: !assisted, durationMs: assisted ? 10_000 : 75_000, estimatedMs: 10_000,
        }]), GRANT);
      }
      // S2 residual co-errors: 6 sessions co-failing (cS2a, cS2b) + linked (cLinkA, cLinkB) + 18 bg sessions.
      const bgConcepts = Array.from({ length: 6 }, (_, i) => id(`c-bg-${i}`));
      for (const cid of bgConcepts) {
        await seedStudioFact(tx, tick, cid, 'content.asset', { kind: 'concept', title: cid }, GRANT);
      }
      for (let b = 0; b < 24; b += 1) {
        const ts = `2026-10-${String(1 + (b % 25)).padStart(2, '0')}T12:${String(b).padStart(2, '0')}:00.000Z`;
        const items = b < 6
          ? [
              { id: 'qa', conceptIds: [cS2a], result: 'incorrect' as const },
              { id: 'qb', conceptIds: [cS2b], result: 'incorrect' as const },
              { id: 'ql1', conceptIds: [cLinkA], result: 'incorrect' as const },
              { id: 'ql2', conceptIds: [cLinkB], result: 'incorrect' as const },
            ]
          : [{ id: 'qg', conceptIds: [bgConcepts[b % bgConcepts.length]!], result: 'incorrect' as const }];
        await seedStudioFact(
          tx, tick, id(`att-s2-${b}`), 'activity.workbookAttempt', attemptData(paperOk, ts, items), GRANT,
        );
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
            kind: 'fact', id: paperOk as FactId, rev: 1 as Revision,
            accessEpoch: '0' as Tick, mode: 'following',
          }],
        },
        value: { kind: 'value', value: { beliefs_v2: beliefs } },
      }, createPropagationHooks([]));
      // Derivation depending on a storage-only fact must be rejected by manifest revalidation.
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

      // Seed forbidden facts across all 6 isolation classes.
      await seedStudioFact(tx, tick, fStorage, 'content.asset', {
        kind: 'concept', title: 'SS', embedding: vecA,
      }, STORAGE);
      await seedStudioFact(tx, tick, pageStorage, 'content.textbookPage', {
        title: 'PS', updatedAt: '2026-10-28T23:00:00.000Z', blocks: [], embedding: vecA,
      }, STORAGE);
      await seedStudioFact(tx, tick, fHold, 'content.asset', { kind: 'concept', title: 'SH', embedding: vecA }, GRANT);
      await seedStudioFact(tx, tick, id('hold-c'), memoryHoldType, { target: fHold, held: true }, STORAGE);
      await seedStudioFact(tx, tick, id('hold-p'), memoryHoldType, { target: paperHeld, held: true }, STORAGE);
      await seedStudioFact(tx, tick, attViaHeldPaper, 'activity.workbookAttempt', attemptData(
        paperHeld, '2026-10-28T08:00:00.000Z', [{ id: 'qh', conceptIds: [cS1], result: 'incorrect' }],
      ), GRANT);
      await seedStudioFact(tx, tick, fRevoked, 'content.textbookPage', {
        title: 'Rev', updatedAt: '2026-10-28T09:00:00.000Z', blocks: [], embedding: vecA,
      }, GRANT);
      await seedStudioFact(tx, tick, fErased, 'content.textbookPage', {
        title: 'Era', updatedAt: '2026-10-28T09:30:00.000Z', blocks: [], embedding: vecA,
      }, GRANT);
      await seedStudioFact(tx, tick, fCuriosity, 'content.textbookPage', {
        title: 'Cur', updatedAt: '2026-10-28T11:00:00.000Z', blocks: [], embedding: vecA, curiosityWilderness: true,
      }, [...GRANT, 'curiosity']);
      await seedStudioFact(tx, tick, fTurnOnly, 'content.textbookPage', {
        title: 'TO', updatedAt: '2026-10-28T11:30:00.000Z', blocks: [], embedding: vecA, turnOnly: true,
      }, [...GRANT, 'turn_only:t1']);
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

    const briefing = await buildFacultyMlBriefing(db, { python, asOf: AS_OF, config: { top_k_orphans: 3 } });
    expect(await snapshotState()).toEqual(before);

    const serialized = JSON.stringify(briefing);
    const secrets = [
      fStorage, pageStorage, fHold, paperHeld, attViaHeldPaper,
      fRevoked, fErased, fCuriosity, fTurnOnly,
    ];
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret);
    }
    expect(briefing.sensorium.s1_changepoint.status).toBe('observed');
    expect(briefing.sensorium.s1_changepoint.changepoints.some(
      cp => cp.target_id === cS1 && cp.kind === 'false_mastery',
    )).toBe(true);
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

    // 1) Synchronous revocation invalidation.
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, briefing))).toMatchObject({ valid: true });
    await mutateFactAccess(db, pOldRel, { purpose: STORAGE });
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, briefing))).toMatchObject({ valid: false });
    const afterRevoke = await buildFacultyMlBriefing(db, { python, asOf: AS_OF });
    expect(JSON.stringify(afterRevoke)).not.toContain(pOldRel);

    // 2) Synchronous memoryHold invalidation.
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id('hold-cs1'), memoryHoldType, { target: cS1, held: true }, STORAGE)));
    expect(await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, afterRevoke)))
      .toMatchObject({ valid: false, reason: 'memory_hold_added' });
    const afterHold = await buildFacultyMlBriefing(db, { python, asOf: AS_OF });
    expect(JSON.stringify(afterHold)).not.toContain(cS1);

    // 3) Mid-flight revocation during buildFacultyMlBriefing discards stale scores and recomputes cleanly.
    let midFlightTriggered = false;
    const recomputed = await buildFacultyMlBriefing(db, {
      python, asOf: AS_OF,
      async beforeVerify() {
        midFlightTriggered = true;
        await mutateFactAccess(db, cDup1, { purpose: STORAGE });
      },
    });
    expect(midFlightTriggered).toBe(true);
    expect(JSON.stringify(recomputed)).not.toContain(cDup1);
  } finally {
    await python.close();
  }
});
