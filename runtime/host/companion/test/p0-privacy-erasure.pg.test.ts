import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { getReasoningChain, queryLearnerModel } from '../../../../executors/memory-engine/dialectic.ts';
import { evaluateLinkBeforeCreate } from '../../../../executors/memory-engine/link-before-create.ts';
import type { FactId } from '@mangekyo/kernel/host-api';
import { retrieveStudioContext } from '../../knowledge/studio-retrieval.ts';
import { calcArtifactFactType } from '@mangekyo/module-content/views/calc-artifact-binding';
import { readCalcArtifactById } from '../../classroom-workbook/presentation-store.ts';
import { externalSourceRecipient } from '../../core/endpoint-kit.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openIntakeLifecycle } from '../../core/intake-lifecycle.ts';
import { loadExposedQuestionIds } from '../../knowledge/iqdb.ts';
import { createLearnerContextAssembler } from '../../knowledge/learner-context.ts';
import { createTtsRoutePack } from '../../knowledge/tts-route.ts';
import { FACULTY_CRUISE_EFFECT_LABEL } from '../../research/faculty-orchestrator.ts';
import { studioPgTest } from './fixtures/studio-pg.ts';
import {
  erasureEndpoints, erasureWorld, openErasureJobs, persistErasureCalculations, privacyWorld,
  runErasureSetupJobs, seedErasureWorld, seedPrivacyWorld,
} from './p0-fixtures.ts';

studioPgTest(
  'P0 privacy: 200 save_only facts never starve learner-context or leak to iqdb, link-before-create, or dialectic(deep)',
  async db => {
    const world = privacyWorld();
    const {
      allowedPrefIds, allowedGoalId, saveOnlyTurnId, qAllowedPaper, qAllowedPresV1, qSavePaper, qSaveAttempt,
      qSavePresPaper, qSavePresFact, qWrongRevV2, qTombstonedPaper, saveOnlyNoteId, teachingPlaybookId,
      saveOnlyPlaybookId, restrictedExternalId, assertionId, allowedNoteId, vecSaveOnly512, vecTeaching512,
      vecSaveOnly32, vecTeaching32,
    } = world;
    const { origin, allowedRawTick, hvCheck } = await seedPrivacyWorld(db, world);
    expect(hvCheck?.cnt).toBe(1);

    // Verify 1: learner-context assembler
    await db.snapshot({ learner: studioLearner }, async tx => {
      const assembled = await createLearnerContextAssembler(tx).assemble({
        surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'],
        recipientCheck: async () => true, now: new Date().toISOString(), timeZone: 'Asia/Shanghai',
      });
      const rendered = assembled.blocks.map(b => b.renderedText).join('\n');
      for (const n of [1, 2, 3]) expect(rendered).toContain('合法教学偏好_' + n);
      expect(rendered).toContain('合法教学目标_高数期末');       expect(rendered).toContain('合法教学指令_先给几何直觉');
      expect(assembled.witnesses).toContainEqual(expect.objectContaining({ id: origin, rev: 1 }));
      expect(rendered).not.toContain('复合函数求导容易漏掉内层链式因子');       expect(rendered).not.toContain('SECRET_SAVE_ONLY_');       expect(rendered).not.toContain('SECRET_TOMBSTONED_');
      expect(assembled.omissions).toContainEqual(expect.objectContaining({ cause: 'save_only', blockId: 'B2', count: 200 }));
      // Staleness watermark must NOT advance to the newer save_only studyTurn
      const saveOnlyTickRow = await tx.query<{ created_tick: string }>(
        'SELECT created_tick::text FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, saveOnlyTurnId],
      );
      const saveOnlyTick = BigInt(saveOnlyTickRow.rows[0]!.created_tick);
      expect(BigInt(assembled.watermark[0]!.latestRawTick)).toBeLessThan(saveOnlyTick);
      expect(BigInt(assembled.watermark[0]!.latestRawTick)).toBeGreaterThanOrEqual(BigInt(allowedRawTick));

      // Verify 2: loadExposedQuestionIds
      const exposed = await loadExposedQuestionIds(tx);
      for (const question of [qAllowedPaper, qAllowedPresV1]) expect(exposed.has(question)).toBe(true);
      for (const question of [
        qSavePaper, qSaveAttempt, qSavePresPaper, qSavePresFact, qWrongRevV2, qTombstonedPaper,
      ]) expect(exposed.has(question), question).toBe(false);

      // Verify 3: link-before-create (HNSW 512d + fallback 32d)
      for (const [model, privateVector, teachingVector] of [
        ['stem-512', vecSaveOnly512, vecTeaching512], ['fallback-32', vecSaveOnly32, vecTeaching32]] as const) {
        const evaluate = (text: string, vector: number[]) => evaluateLinkBeforeCreate(tx, {
          text, factTypes: ['learner.playbook'], incomingTier: 'deductive', embedding: { model, vector } });
        const saveOnly = await evaluate('SECRET_SAVE_ONLY_PLAYBOOK_STEP', privateVector);
        expect(saveOnly.decision).toBe('create');
        const teaching = await evaluate('逐层标出外层与内层函数求导', teachingVector);
        expect(teaching).toMatchObject({ decision: 'merge', targetId: teachingPlaybookId });
      }

      // Verify 4: dialectic(depth='deep') + getReasoningChain with authorization guard
      const maySend = externalSourceRecipient('recipient-p0-test', fact => fact.ref.id !== restrictedExternalId);
      let deepRes: Awaited<ReturnType<typeof queryLearnerModel>> | undefined;
      await retrieveStudioContext(
        tx,
        { scene: 'companion_turn', query: '复合函数求导 链式', anchors: [], maxBytes: 4096 },
        maySend,
        async (inner, req, driverPorts) => {
          deepRes = await queryLearnerModel(
            inner,
            { question: req.query, depth: 'deep', anchors: req.anchors },
            {
              ...driverPorts,
              embedding: { model: 'stem-512', vector: vecTeaching512 },
              openCandidate: async row => ({
                pedagogy: 0.9,
                witnesses: [{ id: row.id, rev: row.rev, epoch: row.epoch, type: row.type, mode: 'following' as const }],
                point: {
                  lane: 'soft', topic: 'misconception', text: row.terms.slice(0, 60), state: 'active',
                  why: 'p0-test', sourceRefs: [{ id: row.id, rev: row.rev }],
                  factRef: { id: row.id, rev: row.rev }, priority: 0, truncated: false,
                },
              }),
            },
          );
          return { items: [], graph: { nodeCount: 0, edgeCount: 0, capped: false } };
        },
        undefined, new Date(), new Set(),
      );
      expect(deepRes?.depth).toBe('deep');
      const chainIds = (deepRes?.reasoningChains ?? []).map(n => n.id);
      const chainText = JSON.stringify(deepRes ?? {});
      expect(chainIds).toContain(assertionId);
      expect(chainIds).toContain(allowedNoteId);
      expect(chainIds).not.toContain(saveOnlyNoteId);
      expect(chainIds).not.toContain(restrictedExternalId);
      expect(chainText).not.toContain('SECRET_SAVE_ONLY_UPSTREAM_NOTE');
      expect(chainText).not.toContain('SECRET_EXTERNAL_SOURCE_');
      // Direct getReasoningChain without checkAuthorized must STILL block save_only and external sources
      const directChain = await getReasoningChain(tx, [assertionId], { held: new Set(), maxDepth: 3 });
      expect(directChain.nodes.map(n => n.id)).toContain(allowedNoteId);
      expect(directChain.nodes.map(n => n.id)).not.toContain(saveOnlyNoteId);
      expect(directChain.nodes.map(n => n.id)).not.toContain(restrictedExternalId);
    });
  },
  { timeout: 60_000 },
);

studioPgTest(
  'P0 erasure: jobs, events, endpoint effects, calc artifacts and TTS cache stay purged after replay',
  async db => {
    const world = erasureWorld();
    const { materialId, turnId, controlMaterialId, controlTurnId, contentCalcId } = world;
    // Prepare temp TTS cache dir and register it via createTtsRoutePack
    const ttsCacheDir = mkdtempSync(join(tmpdir(), 'mangekyo-p0-tts-'));
    const ttsCacheFile = join(ttsCacheDir, 'cached-audio-entry');
    writeFileSync(ttsCacheFile, Buffer.from('SECRET_TTS_AUDIO_BYTES'));
    createTtsRoutePack({ cacheDir: ttsCacheDir });
    const jobs = openErasureJobs(db, world);
    try {
      await seedErasureWorld(db, world);
      const [targetCalc, controlCalc] = await persistErasureCalculations(db, world);
      expect((await readCalcArtifactById(db, targetCalc.artifactId)).json?.content).toContain('SECRET_ACTIVITY_CALC_PAYLOAD');
      expect((await readCalcArtifactById(db, controlCalc.artifactId)).json?.content).toContain('CONTROL_CALC_PAYLOAD');

      const { doneJob, runningJob, controlJob } = await runErasureSetupJobs(jobs, world);
      const { runTarget, runControl, targetCalls } = erasureEndpoints(db, materialId, controlMaterialId);
      expect(await runTarget()).toEqual({ generated: 'SECRET_ENDPOINT_PAYLOAD' });
      expect(await runTarget()).toEqual({ generated: 'SECRET_ENDPOINT_PAYLOAD' });
      expect(targetCalls()).toBe(1);
      const controlEndpoint = await runControl();
      expect(controlEndpoint).toEqual({ generated: 'CONTROL_ENDPOINT_PAYLOAD' });

      // Permanently erase the target material via openIntakeLifecycle (real eraseOriginal + teachingErasure + purgeTtsCache)
      const removedObjects: FactId[] = [];
      const lifecycle = openIntakeLifecycle(db, async removedId => { removedObjects.push(removedId); });
      const erased = await lifecycle.erase(materialId, {
        confirmation: 'permanently-delete-original', expectedRev: 1, requestId: 'p0-erase-req-1',
      });
      expect(erased).toMatchObject({ id: materialId, blocked: true, original: 'removed' });
      expect(removedObjects).toEqual([materialId]);

      // Assert zero residue in durable_jobs & durable_job_events + zero resurrection
      const expectPurged = async (id: typeof doneJob.id) => {
        expect(await jobs.get(id)).toBeNull(); expect(await jobs.readEvents(id)).toEqual([]); };
      await expectPurged(doneJob.id);
      await expectPurged(runningJob.id);
      expect(await jobs.get(controlJob.id)).toMatchObject({ id: controlJob.id, status: 'done' });
      // Late worker writes against the erased running job must be no-ops (cannot resurrect)
      await jobs.saveCheckpoint(runningJob.id, { resurrected: true });
      await jobs.appendEvent(runningJob.id, 'stage', { resurrected: true }, { requireRunning: true });
      expect(await jobs.complete(runningJob.id, { resurrected: true })).toBeNull();
      await expectPurged(runningJob.id);

      // Assert zero residue in studio-endpoint-effects + erased_effect_receipts recorded + replay blocked
      const sharedOwner = stableId('studio-endpoint-effects');
      const remainingEffects = await db.query<{ step_key: string; label: string; result: unknown }>(
        'SELECT step_key, label, result FROM effects WHERE learner_id=$1 AND owner_id=$2',
        [studioLearner, sharedOwner],
      );
      expect(remainingEffects.rows.map(r => r.step_key)).toEqual(['iqdb-author:p0-ep-keep-1']);
      expect(JSON.stringify(remainingEffects.rows)).not.toContain('SECRET_');
      const erasedReceipts = await db.query<{ owner_id: string; step_key: string | null; label: string | null }>(
        'SELECT owner_id, step_key, label FROM erased_effect_receipts WHERE learner_id=$1 AND owner_id=$2 ORDER BY step_key',
        [studioLearner, sharedOwner]);
      expect(erasedReceipts.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ owner_id: sharedOwner, step_key: 'iqdb-author:p0-ep-erase-1', label: 'iqdb-author' }),
        expect.objectContaining({ owner_id: sharedOwner, step_key: `cruise:p0:${materialId}`, label: FACULTY_CRUISE_EFFECT_LABEL }),
      ]));
      // Replaying erased endpoint effect must fail without re-invoking provider or resurrecting payload
      await expect(runTarget()).rejects.toMatchObject({ status: 409, responseCode: 'effect_outcome_unknown' });
      expect(targetCalls()).toBe(1);
      // Legacy bus-passage-annotation effect must also be gone
      expect((await db.query("SELECT 1 FROM effects WHERE learner_id=$1 AND label='bus-passage-annotation'", [studioLearner])).rowCount)
        .toBe(0);

      // Assert zero residue in activity.calcArtifact & content.calcArtifact + tombstone prevents resurrection
      const calcRows = await db.query<{ id: string; type: string }>(
        `SELECT id, type FROM facts WHERE learner_id=$1 AND type IN ($2, 'content.calcArtifact')`, [studioLearner, calcArtifactFactType]);
      expect(calcRows.rows.map(r => r.id)).toEqual([controlCalc.artifactId]);
      await expect(readCalcArtifactById(db, targetCalc.artifactId)).rejects.toMatchObject({ status: 404 });
      expect((await readCalcArtifactById(db, controlCalc.artifactId)).json?.content).toContain('CONTROL_CALC_PAYLOAD');
      const calcRevs = await db.query('SELECT 1 FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[])', [
        studioLearner, [targetCalc.artifactId, contentCalcId]]);
      expect(calcRevs.rowCount).toBe(0);
      // Tombstone blocks resurrecting either erased calcArtifact
      for (const [id, type] of [
        [targetCalc.artifactId, calcArtifactFactType], [contentCalcId, 'content.calcArtifact'],
      ] as const) {
        await expect(db.query(
          `INSERT INTO facts(learner_id, id, type, current_rev, created_tick, changed_tick)
           VALUES ($1, $2, $3, 1, 999, 999)`,
          [studioLearner, id, type],
        )).rejects.toThrow('Erased identity');
      }
      // Assert TTS disk cache was purged on successful erasure
      expect(existsSync(ttsCacheFile)).toBe(false);
    } finally {
      jobs.stop();
      rmSync(ttsCacheDir, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);
