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
      saveOnlyTurnId, qAllowedPaper, qAllowedPresV1, qSavePaper, qSaveAttempt, qSavePresPaper, qSavePresFact,
      qWrongRevV2, qTombstonedPaper, saveOnlyNoteId, teachingPlaybookId, restrictedExternalId, assertionId,
      allowedNoteId, vecSaveOnly512, vecTeaching512, vecSaveOnly32, vecTeaching32,
    } = world;
    const { origin, allowedRawTick, hvCheck } = await seedPrivacyWorld(db, world);
    expect(hvCheck?.cnt).toBe(1);

    await db.snapshot({ learner: studioLearner }, async tx => {
      const assembled = await createLearnerContextAssembler(tx).assemble({
        surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'],
        recipientCheck: async () => true, now: new Date().toISOString(), timeZone: 'Asia/Shanghai',
      });
      const rendered = assembled.blocks.map(b => b.renderedText).join('\n');
      for (const word of ['合法教学偏好_1', '合法教学偏好_2', '合法教学偏好_3', '合法教学目标_高数期末', '合法教学指令_先给几何直觉'])
        expect(rendered).toContain(word);
      for (const hidden of ['复合函数求导容易漏掉内层链式因子', 'SECRET_SAVE_ONLY_', 'SECRET_TOMBSTONED_'])
        expect(rendered).not.toContain(hidden);
      expect(assembled.witnesses).toContainEqual(expect.objectContaining({ id: origin, rev: 1 }));
      expect(assembled.omissions).toContainEqual(expect.objectContaining({ cause: 'save_only', blockId: 'B2', count: 200 }));
      const saveOnlyTickRow = await tx.query<{ created_tick: string }>(
        'SELECT created_tick::text FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, saveOnlyTurnId],
      );
      const latestRawTick = BigInt(assembled.watermark[0]!.latestRawTick);
      expect([latestRawTick < BigInt(saveOnlyTickRow.rows[0]!.created_tick), latestRawTick >= BigInt(allowedRawTick)])
        .toEqual([true, true]);

      const exposed = await loadExposedQuestionIds(tx);
      for (const question of [qAllowedPaper, qAllowedPresV1]) expect(exposed.has(question)).toBe(true);
      for (const question of [qSavePaper, qSaveAttempt, qSavePresPaper, qSavePresFact, qWrongRevV2, qTombstonedPaper])
        expect(exposed.has(question), question).toBe(false);

      for (const [model, privateVector, teachingVector] of [
        ['stem-512', vecSaveOnly512, vecTeaching512], ['fallback-32', vecSaveOnly32, vecTeaching32],
      ] as const) {
        const evaluate = (text: string, vector: number[]) => evaluateLinkBeforeCreate(tx, {
          text, factTypes: ['learner.playbook'], incomingTier: 'deductive', embedding: { model, vector },
        });
        expect([
          await evaluate('SECRET_SAVE_ONLY_PLAYBOOK_STEP', privateVector),
          await evaluate('逐层标出外层与内层函数求导', teachingVector),
        ]).toMatchObject([{ decision: 'create' }, { decision: 'merge', targetId: teachingPlaybookId }]);
      }

      const maySend = externalSourceRecipient('recipient-p0-test', fact => fact.ref.id !== restrictedExternalId);
      let deepRes: Awaited<ReturnType<typeof queryLearnerModel>> | undefined;
      await retrieveStudioContext(
        tx, { scene: 'companion_turn', query: '复合函数求导 链式', anchors: [], maxBytes: 4096 }, maySend,
        async (inner, req, driverPorts) => {
          deepRes = await queryLearnerModel(inner, { question: req.query, depth: 'deep', anchors: req.anchors }, {
            ...driverPorts, embedding: { model: 'stem-512', vector: vecTeaching512 },
            openCandidate: async row => ({
              pedagogy: 0.9,
              witnesses: [{ id: row.id, rev: row.rev, epoch: row.epoch, type: row.type, mode: 'following' as const }],
              point: {
                lane: 'soft', topic: 'misconception', text: row.terms.slice(0, 60), state: 'active',
                why: 'p0-test', sourceRefs: [{ id: row.id, rev: row.rev }],
                factRef: { id: row.id, rev: row.rev }, priority: 0, truncated: false,
              },
            }),
          });
          return { items: [], graph: { nodeCount: 0, edgeCount: 0, capped: false } };
        }, undefined, new Date(), new Set(),
      );
      const chainIds = (deepRes?.reasoningChains ?? []).map(n => n.id);
      const chainText = JSON.stringify(deepRes ?? {});
      const directChain = await getReasoningChain(tx, [assertionId], { held: new Set(), maxDepth: 3 });
      const directIds = directChain.nodes.map(n => n.id);
      expect([
        deepRes?.depth, chainIds.includes(assertionId), chainIds.includes(allowedNoteId),
        chainIds.includes(saveOnlyNoteId), chainIds.includes(restrictedExternalId),
        chainText.includes('SECRET_SAVE_ONLY_UPSTREAM_NOTE'), chainText.includes('SECRET_EXTERNAL_SOURCE_'),
        directIds.includes(allowedNoteId), directIds.includes(saveOnlyNoteId), directIds.includes(restrictedExternalId),
      ]).toEqual(['deep', true, true, false, false, false, false, true, false, false]);
    });
  },
  { timeout: 60_000 },
);

studioPgTest(
  'P0 erasure: jobs, events, endpoint effects, calc artifacts and TTS cache stay purged after replay',
  async db => {
    const world = erasureWorld();
    const { materialId, controlMaterialId, contentCalcId } = world;
    const ttsCacheDir = mkdtempSync(join(tmpdir(), 'mangekyo-p0-tts-'));
    const ttsCacheFile = join(ttsCacheDir, 'cached-audio-entry');
    writeFileSync(ttsCacheFile, Buffer.from('SECRET_TTS_AUDIO_BYTES'));
    createTtsRoutePack({ cacheDir: ttsCacheDir });
    const jobs = openErasureJobs(db, world);
    try {
      await seedErasureWorld(db, world);
      const [targetCalc, controlCalc] = await persistErasureCalculations(db, world);
      const { doneJob, runningJob, controlJob } = await runErasureSetupJobs(jobs, world);
      const { runTarget, runControl, targetCalls } = erasureEndpoints(db, materialId, controlMaterialId);
      expect([
        (await readCalcArtifactById(db, targetCalc.artifactId)).json?.content,
        (await readCalcArtifactById(db, controlCalc.artifactId)).json?.content,
        await runTarget(), await runTarget(), targetCalls(), await runControl(),
      ]).toEqual([
        expect.stringContaining('SECRET_ACTIVITY_CALC_PAYLOAD'), expect.stringContaining('CONTROL_CALC_PAYLOAD'),
        { generated: 'SECRET_ENDPOINT_PAYLOAD' }, { generated: 'SECRET_ENDPOINT_PAYLOAD' }, 1,
        { generated: 'CONTROL_ENDPOINT_PAYLOAD' },
      ]);

      const removedObjects: FactId[] = [];
      const lifecycle = openIntakeLifecycle(db, async removedId => { removedObjects.push(removedId); });
      const erased = await lifecycle.erase(materialId, {
        confirmation: 'permanently-delete-original', expectedRev: 1, requestId: 'p0-erase-req-1',
      });
      const expectPurged = async (id: typeof doneJob.id) =>
        expect([await jobs.get(id), await jobs.readEvents(id)]).toEqual([null, []]);
      expect([erased, removedObjects, await jobs.get(controlJob.id)]).toMatchObject([
        { id: materialId, blocked: true, original: 'removed' }, [materialId], { id: controlJob.id, status: 'done' },
      ]);
      await expectPurged(doneJob.id);
      await expectPurged(runningJob.id);
      await jobs.saveCheckpoint(runningJob.id, { resurrected: true });
      await jobs.appendEvent(runningJob.id, 'stage', { resurrected: true }, { requireRunning: true });
      expect(await jobs.complete(runningJob.id, { resurrected: true })).toBeNull();
      await expectPurged(runningJob.id);

      const sharedOwner = stableId('studio-endpoint-effects');
      const remainingEffects = await db.query<{ step_key: string; label: string; result: unknown }>(
        'SELECT step_key, label, result FROM effects WHERE learner_id=$1 AND owner_id=$2', [studioLearner, sharedOwner],
      );
      const erasedReceipts = await db.query<{ owner_id: string; step_key: string | null; label: string | null }>(
        'SELECT owner_id, step_key, label FROM erased_effect_receipts WHERE learner_id=$1 AND owner_id=$2 ORDER BY step_key',
        [studioLearner, sharedOwner],
      );
      await expect(runTarget()).rejects.toMatchObject({ status: 409, responseCode: 'effect_outcome_unknown' });
      const calcRows = await db.query<{ id: string; type: string }>(
        `SELECT id, type FROM facts WHERE learner_id=$1 AND type IN ($2, 'content.calcArtifact')`,
        [studioLearner, calcArtifactFactType],
      );
      const calcRevs = await db.query('SELECT 1 FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[])',
        [studioLearner, [targetCalc.artifactId, contentCalcId]]);
      const legacyCount = (await db.query(
        "SELECT 1 FROM effects WHERE learner_id=$1 AND label='bus-passage-annotation'", [studioLearner],
      )).rowCount;
      await expect(readCalcArtifactById(db, targetCalc.artifactId)).rejects.toMatchObject({ status: 404 });
      expect([
        remainingEffects.rows.map(r => r.step_key), JSON.stringify(remainingEffects.rows).includes('SECRET_'),
        erasedReceipts.rows, targetCalls(), legacyCount, calcRows.rows.map(r => r.id),
        (await readCalcArtifactById(db, controlCalc.artifactId)).json?.content,
        calcRevs.rowCount, existsSync(ttsCacheFile),
      ]).toEqual([
        ['iqdb-author:p0-ep-keep-1'], false,
        expect.arrayContaining([
          expect.objectContaining({ owner_id: sharedOwner, step_key: 'iqdb-author:p0-ep-erase-1', label: 'iqdb-author' }),
          expect.objectContaining({ owner_id: sharedOwner, step_key: `cruise:p0:${materialId}`, label: FACULTY_CRUISE_EFFECT_LABEL }),
        ]),
        1, 0, [controlCalc.artifactId], expect.stringContaining('CONTROL_CALC_PAYLOAD'), 0, false,
      ]);
      for (const [id, type] of [
        [targetCalc.artifactId, calcArtifactFactType], [contentCalcId, 'content.calcArtifact'],
      ] as const) {
        await expect(db.query(
          'INSERT INTO facts(learner_id, id, type, current_rev, created_tick, changed_tick) VALUES ($1,$2,$3,1,999,999)',
          [studioLearner, id, type],
        )).rejects.toThrow('Erased identity');
      }
    } finally {
      jobs.stop();
      rmSync(ttsCacheDir, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);
