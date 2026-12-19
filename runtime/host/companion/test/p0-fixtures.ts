import {
  factId, openDurableJobs, type Db, type FactId, type FactSnapshot, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { lockLearner } from '../../../../kernel/src/db/learner.ts';
import { recordCompletedEffect } from '../../../../kernel/src/work/effects.ts';
import { persistTurnCalcArtifacts } from '../../classroom-workbook/presentation-store.ts';
import { externalSourceRecipient, runConfirmedEndpointEffect } from '../../core/endpoint-kit.ts';
import { intakeIdFor, stableId, studioLearner } from '../../core/identity.ts';
import { FACULTY_CRUISE_EFFECT_LABEL } from '../../research/faculty-orchestrator.ts';
import { loadStudioTestModules, saveTurnDirective, studioTestCommands } from './modules.ts';
import { seedStudioFact, seedStudioRevisions } from './fixtures/studio-pg.ts';

export const teaching = ['storage', 'teaching'];
const preference = (text: string) => ({ text, tags: [], scope: {} });
const studyTurn = (sessionId: FactId, answer: string, model: string, baseUrl: string) => ({
  sessionId, caseId: 'companion', parentId: null, answer, model, baseUrl,
});
export function unitVector(dim: number, hotIndex: number): number[] {
  return Array.from({ length: dim }, (_, index) => (index === hotIndex ? 1 : 0));
}

export function privacyWorld() {
  const id = (tag: string) => factId(stableId('p0-privacy', tag));
  return {
    id,
    vecSaveOnly512: unitVector(512, 0), vecTeaching512: unitVector(512, 1),
    vecSaveOnly32: unitVector(32, 0), vecTeaching32: unitVector(32, 1),
    allowedPrefIds: [1, 2, 3].map(n => id('allow-pref-' + n)),
    allowedGoalId: id('allow-goal-1'), allowedDirectiveId: id('allow-dir-1'),
    tombstonedPrefId: id('tombstoned-pref'), saveOnlyTurnId: id('save-only-turn'),
    qAllowedPaper: id('q-allowed-paper'), qSavePaper: id('q-save-paper'), qSaveAttempt: id('q-save-attempt'),
    qAllowedPresV1: id('q-allowed-pres-v1'), qWrongRevV2: id('q-wrong-rev-v2'),
    qSavePresPaper: id('q-save-pres-paper'), qSavePresFact: id('q-save-pres-fact'),
    qTombstonedPaper: id('q-tombstoned-paper'), saveOnlyPlaybookId: id('pb-save-only'),
    teachingPlaybookId: id('pb-teaching'), allowedNoteId: id('dialectic-allowed-note'),
    saveOnlyNoteId: id('dialectic-save-only-note'), restrictedExternalId: id('dialectic-external-restricted'),
    assertionId: id('dialectic-assertion'),
  };
}

export type PrivacyWorld = ReturnType<typeof privacyWorld>;

export async function seedPrivacyWorld(db: Db, world: PrivacyWorld) {
  const { id } = world;
  const modules = await loadStudioTestModules('activity', 'companion');
  const { sendAs } = studioTestCommands(db, modules, 'privacy-directive', 'teaching');
  const origin = await saveTurnDirective(sendAs, world.allowedDirectiveId, '合法教学指令_先给几何直觉');
  let allowedRawTick = '0';
  let hvCheck: { cnt: number } | undefined;
  await db.tx({ learner: studioLearner }, async tx => {
    await lockLearner(tx, studioLearner);
    const tombstone = (id: FactId, generation: Tick) => tx.insert('tombstones', {
      learner_id: studioLearner, id, kind: 'fact', generation,
    });
    await tx.withLearnerWrite(async tick => {
      const seed = seedStudioFact.bind(null, tx, tick);
      allowedRawTick = tick;
      for (const [idx, prefId] of world.allowedPrefIds.entries()) {
        await seed(prefId, 'learner.preference', preference(`合法教学偏好_${idx + 1}`), teaching);
      }
      await seed(world.allowedGoalId, 'plan.goal', { title: '合法教学目标_高数期末' }, teaching);
      await seed(world.tombstonedPrefId, 'learner.preference', { text: 'SECRET_TOMBSTONED_PREF' }, teaching);
      await tombstone(world.tombstonedPrefId, tick);
    });
    // Seed 200 newer save_only preferences so their ticks are strictly newer than the 5 teaching facts
    await tx.withLearnerWrite(async tick => {
      const seed = seedStudioFact.bind(null, tx, tick);
      for (let i = 0; i < 200; i += 1) {
        await seed(id(`save-only-pref-${i}`), 'learner.preference', preference(`SECRET_SAVE_ONLY_PREF_${i}`), ['storage']);
      }
      await seed(world.saveOnlyTurnId, 'activity.studyTurn', studyTurn(world.saveOnlyTurnId, 'SECRET_SAVE_ONLY_TURN', 'm', 'http://x'), ['storage']);
    });
    // Seed IQDB papers, attempts, and presentations (both authorized and save_only/tombstoned/wrong-rev)
    await tx.withLearnerWrite(async tick => {
      const seed = seedStudioFact.bind(null, tx, tick);
      const paperDoc = (qId: FactId, itemId = 'item-1') => ({
        title: '测验卷', materialId: null, savedAt: '2026-12-01T00:00:00.000Z',
        questions: [{ id: itemId, kind: 'bank', prompt: '题干', sourceQuestionRef: { id: qId, rev: 1 } }],
      });
      await seed(id('paper-allowed'), 'activity.workbookPaper', paperDoc(world.qAllowedPaper), teaching);
      await seed(id('paper-save'), 'activity.workbookPaper', paperDoc(world.qSavePaper), ['storage']);
      await seed(id('attempt-save'), 'activity.workbookAttempt',
        { paperId: id('paper-save'), paper: paperDoc(world.qSaveAttempt), answers: {}, feedback: [] }, ['storage']);
      // Multi-rev teaching paper: rev 1 has qAllowedPresV1, rev 2 has qWrongRevV2.
      // Presentation pins rev 1 -> must NOT expose rev 2's question (guards against pr.rev = pr.rev tautology).
      const retPaperId = id('retention-paper-multi');
      await seedStudioRevisions(tx, tick, retPaperId, 'activity.retentionPaper', [
        paperDoc(world.qAllowedPresV1, 'item-pres'), paperDoc(world.qWrongRevV2, 'item-pres'),
      ], teaching);
      const displayed = (key: string, paperId: FactId, item: string, purpose: string[]) =>
        seed(id(key), 'activity.workbookPresentation', {
          kind: 'question', phase: 'displayed', paper: { id: paperId, rev: 1 }, items: [item],
        }, purpose);
      await displayed('pres-allowed', retPaperId, 'item-pres', teaching);
      // Exposure needs teaching permission on both the paper and its presentation.
      for (const [paper, presentation, question, item, paperUse, displayUse] of [
        ['retention-paper-save', 'pres-to-save-paper', world.qSavePresPaper, 'item-s', ['storage'], teaching],
        ['retention-paper-teach2', 'pres-save-only', world.qSavePresFact, 'item-t2', teaching, ['storage']],
      ] as const) {
        await seed(id(paper), 'activity.retentionPaper', paperDoc(question, item), [...paperUse]);
        await displayed(presentation, id(paper), item, [...displayUse]);
      }
      const tombPaperId = id('paper-tombstoned');
      await seed(tombPaperId, 'activity.workbookPaper', paperDoc(world.qTombstonedPaper), teaching);
      await tombstone(tombPaperId, tick);
    });
    // Seed link-before-create + dialectic facts
    await tx.withLearnerWrite(async tick => {
      const seed = seedStudioFact.bind(null, tx, tick);
      const privateOnly = ['storage'];
      const strategy = (strategyId: string, step: string, vector: number[]) => ({
        strategyId, status: 'verified', strategy_steps: [step], embedding: { model: 'stem-512', vector },
      });
      await seed(world.allowedNoteId, 'activity.organizerNote', { text: 'ALLOWED_UPSTREAM_NOTE_CHAIN_RULE' }, teaching);
      await seed(world.saveOnlyNoteId, 'activity.organizerNote', { text: 'SECRET_SAVE_ONLY_UPSTREAM_NOTE' }, privateOnly);
      await seed(world.restrictedExternalId, 'capture.source', {
        kind: 'external', title: 'SECRET_EXTERNAL_SOURCE_TITLE', text: 'SECRET_EXTERNAL_SOURCE_BODY',
      }, teaching);
      await seed(world.teachingPlaybookId, 'learner.playbook', {
        ...strategy('chain-rule-authorized', '逐层标出外层与内层函数求导', world.vecTeaching512),
        reflection: { rationale: '防止漏乘内层导数', evidence_refs: [{ id: world.allowedNoteId, rev: 1 }] },
      }, teaching);
      await seed(world.saveOnlyPlaybookId, 'learner.playbook',
        strategy('secret-save-only-pb', 'SECRET_SAVE_ONLY_PLAYBOOK_STEP', world.vecSaveOnly512), privateOnly);
      // Explicitly simulate stale/residual retrieval_index + retrieval_embeddings rows for save_only fact
      // to prove link-before-create SQL guards reject save_only on BOTH HNSW (512d) and fallback (32d) paths.
      await tx.query(
        `INSERT INTO retrieval_index (
           learner_id, fact_id, rev, fact_type, tier, alias_text, embed_text, search_tsv, tag_terms, concept_ids, basis_ids,
           occurred_at, recorded_tick, valid_at, cognitive_state, conclusion_tier, source_ids
         ) VALUES ($1,$2,1,'learner.playbook','hot','SECRET_SAVE_ONLY_PLAYBOOK_STEP','SECRET_SAVE_ONLY_PLAYBOOK_STEP',
              to_tsvector('simple','SECRET_SAVE_ONLY_PLAYBOOK_STEP'),'{}','{}','{}',now(),$3::bigint,now(),'active','deductive','{}')
         ON CONFLICT DO NOTHING`,
        [studioLearner, world.saveOnlyPlaybookId, tick],
      );
      await tx.query(
        `INSERT INTO retrieval_embeddings (learner_id, fact_id, rev, model, dim, vec)
         VALUES ($1, $2, 1, 'stem-512', 512, $3::real[])
         ON CONFLICT DO NOTHING`,
        [studioLearner, world.saveOnlyPlaybookId, world.vecSaveOnly512],
      );
      const { rows: [check] } = await tx.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM retrieval_embeddings
           WHERE learner_id=$1 AND fact_id=$2 AND model='stem-512' AND vec_half IS NOT NULL`,
        [studioLearner, world.saveOnlyPlaybookId],
      );
      hvCheck = check;
      await tx.query(
        `INSERT INTO retrieval_embeddings (learner_id, fact_id, rev, model, dim, vec)
         VALUES ($1, $2, 1, 'fallback-32', 32, $3::real[]), ($1, $4, 1, 'fallback-32', 32, $5::real[])
         ON CONFLICT DO NOTHING`,
        [studioLearner, world.saveOnlyPlaybookId, world.vecSaveOnly32, world.teachingPlaybookId, world.vecTeaching32],
      );
      await seed(world.assertionId, 'companion.memoryAssertion', {
        kind: 'misconception', text: '复合函数求导容易漏掉内层链式因子',
        source_ids: [world.allowedNoteId, world.saveOnlyNoteId, world.restrictedExternalId],
        evidence_refs: [{ id: world.allowedNoteId, rev: 1, accessEpoch: '0', type: 'activity.organizerNote' }],
        embedding: { model: 'stem-512', vector: world.vecTeaching512 },
      }, teaching);
    });
  });
  return { origin, allowedRawTick, hvCheck };
}

export function erasureWorld() {
  const id = (tag: string) => factId(stableId('p0-erasure', tag));
  const materialId = id('target-material');
  return {
    materialId, intakeDocId: intakeIdFor(materialId), turnId: id('target-turn'), contentCalcId: id('legacy-content-calc'),
    controlMaterialId: id('control-material'), controlTurnId: id('control-turn'),
  };
}

export type ErasureWorld = ReturnType<typeof erasureWorld>;

export async function seedErasureWorld(db: Db, world: ErasureWorld) {
  const { materialId, intakeDocId, turnId, contentCalcId, controlMaterialId, controlTurnId } = world;
  await db.tx({ learner: studioLearner }, async tx => {
    await lockLearner(tx, studioLearner);
    await tx.withLearnerWrite(async tick => {
      const seedTeaching = (id: FactId, type: string, data: object) =>
        seedStudioFact(tx, tick, id, type, data, teaching);
      const turn = (sessionId: FactId, answer: string) => studyTurn(sessionId, answer, 'test-model', 'http://127.0.0.1:1/v1');
      const original = { title: '待擦除原件', text: 'SECRET_ORIGINAL_TEXT' };
      await seedTeaching(materialId, 'activity.textMaterial', { ...original, source: 'intake' });
      await seedTeaching(intakeDocId, 'activity.intakeDocument', {
        materialId, title: original.title,
        original: { name: 'secret.txt', mediaType: 'text/plain', size: 20, sha256: 'b'.repeat(64) },
        extraction: {
          status: 'ok', method: 'utf8', text: original.text, error: null, warnings: [],
          pages: null, truncated: false, characterCount: 20,
        },
      });
      await seedTeaching(turnId, 'activity.studyTurn', {
        ...turn(turnId, '请分析这份待擦除原件'), attachment: { id: materialId, ...original, mode: 'ask' },
      });
      await seedTeaching(contentCalcId, 'content.calcArtifact', {
        kind: 'calc_artifact', turnId, handle: '@calc_legacy', name: 'legacy.json', content: 'SECRET_CONTENT_CALC_PAYLOAD',
      });
      await seedTeaching(controlMaterialId, 'activity.textMaterial', { title: '保留对照原件', text: 'CONTROL_KEEP_TEXT' });
      await seedTeaching(controlTurnId, 'activity.studyTurn', turn(controlTurnId, '对照回合'));
      // Legacy bus-passage-annotation effect under shared owner
      await recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: stableId('bus-passage-annotations-v1', studioLearner),
        label: 'bus-passage-annotation', stepKey: `ann:p0:${materialId}`,
        input: { sourceId: materialId, note: 'SECRET_ANN_INPUT' },
        result: { sourceId: materialId, note: 'SECRET_ANN_RESULT' },
      });
      // Faculty cruise effect under shared studio-endpoint-effects owner
      await recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: stableId('studio-endpoint-effects'),
        label: FACULTY_CRUISE_EFFECT_LABEL, stepKey: `cruise:p0:${materialId}`,
        providerEffectId: stableId('prov-cruise', materialId),
        input: { beat: 'fast', wakeRef: null, directiveIds: [] },
        result: {
          sourceFactIds: [materialId],
          output: { decisions: [{ rationale: 'SECRET_FACULTY_CRUISE_PAYLOAD' }] },
          witnesses: [{ id: materialId, rev: 1, epoch: '0' }],
        },
      });
    });
  });
}

export function openErasureJobs(db: Db, world: ErasureWorld) {
  const { materialId, turnId, controlMaterialId } = world;
  return openDurableJobs(db, {
    learner: studioLearner,
    handlers: {
      erasure_done: {
        run: async ctx => {
          await ctx.saveCheckpoint({ secret: 'SECRET_JOB_CHECKPOINT', materialId });
          await ctx.emit('finding', { secret: 'SECRET_JOB_EVENT_PAYLOAD', materialId });
          return { secret: 'SECRET_JOB_RESULT_PAYLOAD', materialId };
        },
      },
      erasure_running: {
        run: async ctx => {
          await ctx.emit('stage', { turnId, detail: 'SECRET_RUNNING_EVENT' });
          return { never: true };
        },
      },
      erasure_control: { run: async () => ({ keep: 'CONTROL_JOB_RESULT', controlMaterialId }) },
    },
  });
}

export function persistErasureCalculations(db: Db, world: ErasureWorld) {
  return Promise.all([
    persistTurnCalcArtifacts(db, world.turnId, 1, [
      { name: 'secret-calc.json', value: JSON.stringify({ secret: 'SECRET_ACTIVITY_CALC_PAYLOAD' }) },
    ]),
    persistTurnCalcArtifacts(db, world.controlTurnId, 1, [
      { name: 'control-calc.json', value: JSON.stringify({ keep: 'CONTROL_CALC_PAYLOAD' }) },
    ]),
  ]).then(([target, control]) => [target[0]!, control[0]!] as const);
}

export async function runErasureSetupJobs(jobs: ReturnType<typeof openDurableJobs>, world: ErasureWorld) {
  const { materialId, turnId, controlMaterialId } = world;
  const doneJob = await jobs.start('erasure_done', { requestId: 'p0-job-done', materialId });
  await jobs.executeJob(doneJob.id);
  const runningJob = await jobs.start('erasure_running', { requestId: 'p0-job-running', turnId });
  await jobs.saveCheckpoint(runningJob.id, { turnId, partial: 'SECRET_RUNNING_CP' });
  await jobs.appendEvent(runningJob.id, 'stage', { turnId, secret: 'SECRET_RUNNING_EV' });
  const controlJob = await jobs.start('erasure_control', { requestId: 'p0-job-control', controlMaterialId });
  await jobs.executeJob(controlJob.id);
  return { doneJob, runningJob, controlJob };
}

export function erasureEndpoints(db: Db, materialId: FactId, controlMaterialId: FactId) {
  const snapFor = (fid: FactId): FactSnapshot => ({
    ref: { learner: studioLearner, id: fid, rev: 1 as Revision },
    type: 'activity.textMaterial', value: { title: 'x' },
    purpose: ['storage', 'teaching'], accessEpoch: '0' as Tick,
  });
  let targetCalls = 0;
  const runEndpoint = (id: FactId, requestId: string, generate: () => Promise<{ generated: string }>) =>
    runConfirmedEndpointEffect(db, {
      scope: 'iqdb-author', requestId, input: { mode: 'concept_gap', provider: 'test-model' },
      facts: new Map([[id, snapFor(id)]]), maySend: externalSourceRecipient('p0-ep-recipient'),
      purpose: 'teaching', missing: () => new Error('missing'),
    }, generate);
  const runTarget = () => runEndpoint(materialId, 'p0-ep-erase-1', async () => {
    targetCalls += 1;
    return { generated: 'SECRET_ENDPOINT_PAYLOAD' };
  });
  const runControl = () => runEndpoint(controlMaterialId, 'p0-ep-keep-1', async () => ({
    generated: 'CONTROL_ENDPOINT_PAYLOAD',
  }));
  return { runTarget, runControl, targetCalls: () => targetCalls };
}
