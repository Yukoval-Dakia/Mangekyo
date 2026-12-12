import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { getReasoningChain, queryLearnerModel } from '../../../../executors/memory-engine/dialectic.ts';
import { evaluateLinkBeforeCreate } from '../../../../executors/memory-engine/link-before-create.ts';
import {
  factId,
  openDurableJobs,
  type FactId,
  type FactSnapshot,
  type Revision,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { lockLearner } from '../../../../kernel/src/db/learner.ts';
import { recordCompletedEffect } from '../../../../kernel/src/work/effects.ts';
import { retrieveStudioContext } from '../../knowledge/studio-retrieval.ts';
import { calcArtifactFactType } from '@mangekyo/module-content/views/calc-artifact-binding';
import { persistTurnCalcArtifacts, readCalcArtifactById } from '../../classroom-workbook/presentation-store.ts';
import { externalSourceRecipient, runConfirmedEndpointEffect } from '../../core/endpoint-kit.ts';
import { intakeIdFor, stableId, studioLearner } from '../../core/identity.ts';
import { openIntakeLifecycle } from '../../core/intake-lifecycle.ts';
import { loadExposedQuestionIds } from '../../knowledge/iqdb.ts';
import { createLearnerContextAssembler } from '../../knowledge/learner-context.ts';
import { createTtsRoutePack } from '../../knowledge/tts-route.ts';
import { FACULTY_CRUISE_EFFECT_LABEL } from '../../research/faculty-orchestrator.ts';
import { loadStudioTestModules, saveTurnDirective, studioTestCommands } from './modules.ts';
import { seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';

function unitVector(dim: number, hotIndex: number): number[] {
  return Array.from({ length: dim }, (_, index) => (index === hotIndex ? 1 : 0));
}

studioPgTest(
  'P0 privacy: 200 save_only facts never starve learner-context or leak to iqdb, link-before-create, or dialectic(deep)',
  async db => {
    const id = (tag: string) => factId(stableId('p0-privacy', tag));
    const vecSaveOnly512 = unitVector(512, 0);
    const vecTeaching512 = unitVector(512, 1);
    const vecSaveOnly32 = unitVector(32, 0);
    const vecTeaching32 = unitVector(32, 1);

    // 1. Seed 5 authorized teaching facts BEFORE 200 newer save_only facts + tombstoned fact
    const allowedPrefIds = [id('allow-pref-1'), id('allow-pref-2'), id('allow-pref-3')];
    const allowedGoalId = id('allow-goal-1');
    const allowedDirectiveId = id('allow-dir-1');
    const tombstonedPrefId = id('tombstoned-pref');
    const saveOnlyTurnId = id('save-only-turn');

    // IQDB test IDs
    const qAllowedPaper = id('q-allowed-paper');
    const qSavePaper = id('q-save-paper');
    const qSaveAttempt = id('q-save-attempt');
    const qAllowedPresV1 = id('q-allowed-pres-v1');
    const qWrongRevV2 = id('q-wrong-rev-v2');
    const qSavePresPaper = id('q-save-pres-paper');
    const qSavePresFact = id('q-save-pres-fact');
    const qTombstonedPaper = id('q-tombstoned-paper');

    // Link-before-create & Dialectic test IDs
    const saveOnlyPlaybookId = id('pb-save-only');
    const teachingPlaybookId = id('pb-teaching');
    const allowedNoteId = id('dialectic-allowed-note');
    const saveOnlyNoteId = id('dialectic-save-only-note');
    const restrictedExternalId = id('dialectic-external-restricted');
    const assertionId = id('dialectic-assertion');
    let allowedRawTick = '0';
    const modules = await loadStudioTestModules('activity', 'companion');
    const { sendAs } = studioTestCommands(db, modules, 'privacy-directive', 'teaching');
    const origin = await saveTurnDirective(sendAs, allowedDirectiveId, '合法教学指令_先给几何直觉');

    await db.tx({ learner: studioLearner }, async tx => {
      await lockLearner(tx, studioLearner);
      await tx.withLearnerWrite(async tick => {
        allowedRawTick = tick;
        for (const [idx, prefId] of allowedPrefIds.entries()) {
          await seedStudioFact(
            tx,
            tick,
            prefId,
            'learner.preference',
            { text: `合法教学偏好_${idx + 1}`, tags: [], scope: {} },
            ['storage', 'teaching'],
          );
        }
        await seedStudioFact(
          tx,
          tick,
          allowedGoalId,
          'plan.goal',
          { title: '合法教学目标_高数期末' },
          ['storage', 'teaching'],
        );
        await seedStudioFact(
          tx,
          tick,
          tombstonedPrefId,
          'learner.preference',
          { text: 'SECRET_TOMBSTONED_PREF' },
          ['storage', 'teaching'],
        );
        await tx.insert('tombstones', {
          learner_id: studioLearner,
          id: tombstonedPrefId,
          kind: 'fact',
          generation: tick,
        });
      });

      // Seed 200 newer save_only preferences so their ticks are strictly newer than the 5 teaching facts
      await tx.withLearnerWrite(async tick => {
        for (let i = 0; i < 200; i += 1) {
          await seedStudioFact(
            tx,
            tick,
            id(`save-only-pref-${i}`),
            'learner.preference',
            { text: `SECRET_SAVE_ONLY_PREF_${i}`, tags: [], scope: {} },
            ['storage'],
          );
        }
        await seedStudioFact(
          tx,
          tick,
          saveOnlyTurnId,
          'activity.studyTurn',
          { sessionId: saveOnlyTurnId, caseId: 'companion', parentId: null, answer: 'SECRET_SAVE_ONLY_TURN', model: 'm', baseUrl: 'http://x' },
          ['storage'],
        );
      });

      // Seed IQDB papers, attempts, and presentations (both authorized and save_only/tombstoned/wrong-rev)
      await tx.withLearnerWrite(async tick => {
        const paperDoc = (qId: FactId, itemId = 'item-1') => ({
          title: '测验卷',
          materialId: null,
          savedAt: '2026-12-01T00:00:00.000Z',
          questions: [{ id: itemId, kind: 'bank', prompt: '题干', sourceQuestionRef: { id: qId, rev: 1 } }],
        });
        await seedStudioFact(tx, tick, id('paper-allowed'), 'activity.workbookPaper', paperDoc(qAllowedPaper), ['storage', 'teaching']);
        await seedStudioFact(tx, tick, id('paper-save'), 'activity.workbookPaper', paperDoc(qSavePaper), ['storage']);
        await seedStudioFact(
          tx,
          tick,
          id('attempt-save'),
          'activity.workbookAttempt',
          { paperId: id('paper-save'), paper: paperDoc(qSaveAttempt), answers: {}, feedback: [] },
          ['storage'],
        );

        // Multi-rev teaching paper (`activity.retentionPaper` so only `presentationQuestions` reads it):
        // rev 1 has qAllowedPresV1, rev 2 has qWrongRevV2.
        // Presentation pins rev 1 -> must NOT expose rev 2's question (guards against pr.rev = pr.rev tautology).
        const retPaperId = id('retention-paper-multi');
        await tx.insert('facts', {
          learner_id: studioLearner,
          id: retPaperId,
          type: 'activity.retentionPaper',
          current_rev: 2,
          purpose: ['storage', 'teaching'],
          created_tick: tick,
          changed_tick: tick,
        });
        await tx.insert('fact_revs', {
          learner_id: studioLearner,
          fact_id: retPaperId,
          rev: 1,
          kind: 'value',
          purpose: ['storage', 'teaching'],
          sticky: false,
          author: 'learner',
          command_id: retPaperId,
          tick,
          data: JSON.stringify(paperDoc(qAllowedPresV1, 'item-pres')),
        });
        await tx.insert('fact_revs', {
          learner_id: studioLearner,
          fact_id: retPaperId,
          rev: 2,
          kind: 'value',
          purpose: ['storage', 'teaching'],
          sticky: false,
          author: 'learner',
          command_id: retPaperId,
          tick,
          data: JSON.stringify(paperDoc(qWrongRevV2, 'item-pres')),
        });
        await seedStudioFact(
          tx,
          tick,
          id('pres-allowed'),
          'activity.workbookPresentation',
          { kind: 'question', phase: 'displayed', paper: { id: retPaperId, rev: 1 }, items: ['item-pres'] },
          ['storage', 'teaching'],
        );

        // Presentation (teaching) pointing at save_only paper -> must NOT leak
        const saveRetPaperId = id('retention-paper-save');
        await seedStudioFact(tx, tick, saveRetPaperId, 'activity.retentionPaper', paperDoc(qSavePresPaper, 'item-s'), ['storage']);
        await seedStudioFact(
          tx,
          tick,
          id('pres-to-save-paper'),
          'activity.workbookPresentation',
          { kind: 'question', phase: 'displayed', paper: { id: saveRetPaperId, rev: 1 }, items: ['item-s'] },
          ['storage', 'teaching'],
        );

        // Save_only presentation pointing at teaching retentionPaper -> must NOT leak
        const teachRetPaper2Id = id('retention-paper-teach2');
        await seedStudioFact(tx, tick, teachRetPaper2Id, 'activity.retentionPaper', paperDoc(qSavePresFact, 'item-t2'), ['storage', 'teaching']);
        await seedStudioFact(
          tx,
          tick,
          id('pres-save-only'),
          'activity.workbookPresentation',
          { kind: 'question', phase: 'displayed', paper: { id: teachRetPaper2Id, rev: 1 }, items: ['item-t2'] },
          ['storage'],
        );

        // Tombstoned teaching paper -> must NOT leak
        const tombPaperId = id('paper-tombstoned');
        await seedStudioFact(tx, tick, tombPaperId, 'activity.workbookPaper', paperDoc(qTombstonedPaper), ['storage', 'teaching']);
        await tx.insert('tombstones', {
          learner_id: studioLearner,
          id: tombPaperId,
          kind: 'fact',
          generation: tick,
        });
      });

      // Seed link-before-create + dialectic facts
      await tx.withLearnerWrite(async tick => {
        await seedStudioFact(
          tx,
          tick,
          allowedNoteId,
          'activity.organizerNote',
          { text: 'ALLOWED_UPSTREAM_NOTE_CHAIN_RULE' },
          ['storage', 'teaching'],
        );
        await seedStudioFact(
          tx,
          tick,
          saveOnlyNoteId,
          'activity.organizerNote',
          { text: 'SECRET_SAVE_ONLY_UPSTREAM_NOTE' },
          ['storage'],
        );
        await seedStudioFact(
          tx,
          tick,
          restrictedExternalId,
          'capture.source',
          { kind: 'external', title: 'SECRET_EXTERNAL_SOURCE_TITLE', text: 'SECRET_EXTERNAL_SOURCE_BODY' },
          ['storage', 'teaching'],
        );
        await seedStudioFact(
          tx,
          tick,
          teachingPlaybookId,
          'learner.playbook',
          {
            strategyId: 'chain-rule-authorized',
            status: 'verified',
            strategy_steps: ['逐层标出外层与内层函数求导'],
            reflection: { rationale: '防止漏乘内层导数', evidence_refs: [{ id: allowedNoteId, rev: 1 }] },
            embedding: { model: 'stem-512', vector: vecTeaching512 },
          },
          ['storage', 'teaching'],
        );
        await seedStudioFact(
          tx,
          tick,
          saveOnlyPlaybookId,
          'learner.playbook',
          {
            strategyId: 'secret-save-only-pb',
            status: 'verified',
            strategy_steps: ['SECRET_SAVE_ONLY_PLAYBOOK_STEP'],
            embedding: { model: 'stem-512', vector: vecSaveOnly512 },
          },
          ['storage'],
        );
        // Explicitly simulate stale/residual retrieval_index + retrieval_embeddings rows for save_only fact
        // to prove link-before-create SQL guards reject save_only on BOTH HNSW (512d) and fallback (32d) paths.
        await tx.query(
          `INSERT INTO retrieval_index (
             learner_id, fact_id, rev, fact_type, tier, alias_text, embed_text, search_tsv, tag_terms, concept_ids, basis_ids,
             occurred_at, recorded_tick, valid_at, cognitive_state, conclusion_tier, source_ids
           ) VALUES ($1,$2,1,'learner.playbook','hot','SECRET_SAVE_ONLY_PLAYBOOK_STEP','SECRET_SAVE_ONLY_PLAYBOOK_STEP',to_tsvector('simple','SECRET_SAVE_ONLY_PLAYBOOK_STEP'),'{}','{}','{}',now(),$3::bigint,now(),'active','deductive','{}')
           ON CONFLICT DO NOTHING`,
          [studioLearner, saveOnlyPlaybookId, tick],
        );
        await tx.query(
          `INSERT INTO retrieval_embeddings (learner_id, fact_id, rev, model, dim, vec)
           VALUES ($1, $2, 1, 'stem-512', 512, $3::real[])
           ON CONFLICT DO NOTHING`,
          [studioLearner, saveOnlyPlaybookId, vecSaveOnly512],
        );
        const { rows: [hvCheck] } = await tx.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM retrieval_embeddings WHERE learner_id=$1 AND fact_id=$2 AND model='stem-512' AND vec_half IS NOT NULL`,
          [studioLearner, saveOnlyPlaybookId],
        );
        expect(hvCheck?.cnt).toBe(1);
        await tx.query(
          `INSERT INTO retrieval_embeddings (learner_id, fact_id, rev, model, dim, vec)
           VALUES ($1, $2, 1, 'fallback-32', 32, $3::real[]), ($1, $4, 1, 'fallback-32', 32, $5::real[])
           ON CONFLICT DO NOTHING`,
          [studioLearner, saveOnlyPlaybookId, vecSaveOnly32, teachingPlaybookId, vecTeaching32],
        );

        await seedStudioFact(
          tx,
          tick,
          assertionId,
          'companion.memoryAssertion',
          {
            kind: 'misconception',
            text: '复合函数求导容易漏掉内层链式因子',
            source_ids: [allowedNoteId, saveOnlyNoteId, restrictedExternalId],
            evidence_refs: [
              { id: allowedNoteId, rev: 1, accessEpoch: '0', type: 'activity.organizerNote' },
            ],
            embedding: { model: 'stem-512', vector: vecTeaching512 },
          },
          ['storage', 'teaching'],
        );
      });
    });

    // Verify 1: learner-context assembler
    await db.snapshot({ learner: studioLearner }, async tx => {
      const assembled = await createLearnerContextAssembler(tx).assemble({
        surface: 'copilot',
        privacyProfile: 'standard',
        purposeMask: ['teaching'],
        recipientCheck: async () => true,
        now: new Date().toISOString(),
        timeZone: 'Asia/Shanghai',
      });
      const rendered = assembled.blocks.map(b => b.renderedText).join('\n');
      expect(rendered).toContain('合法教学偏好_1');
      expect(rendered).toContain('合法教学偏好_2');
      expect(rendered).toContain('合法教学偏好_3');
      expect(rendered).toContain('合法教学目标_高数期末');
      expect(rendered).toContain('合法教学指令_先给几何直觉');
      expect(assembled.witnesses).toContainEqual(expect.objectContaining({ id: origin, rev: 1 }));
      expect(rendered).not.toContain('复合函数求导容易漏掉内层链式因子');
      expect(rendered).not.toContain('SECRET_SAVE_ONLY_');
      expect(rendered).not.toContain('SECRET_TOMBSTONED_');
      expect(assembled.omissions).toContainEqual(
        expect.objectContaining({ cause: 'save_only', blockId: 'B2', count: 200 }),
      );
      // Staleness watermark must NOT advance to the newer save_only studyTurn
      const saveOnlyTickRow = await tx.query<{ created_tick: string }>(
        'SELECT created_tick::text FROM facts WHERE learner_id=$1 AND id=$2',
        [studioLearner, saveOnlyTurnId],
      );
      const saveOnlyTick = BigInt(saveOnlyTickRow.rows[0]!.created_tick);
      expect(BigInt(assembled.watermark[0]!.latestRawTick)).toBeLessThan(saveOnlyTick);
      expect(BigInt(assembled.watermark[0]!.latestRawTick)).toBeGreaterThanOrEqual(BigInt(allowedRawTick));

      // Verify 2: loadExposedQuestionIds
      const exposed = await loadExposedQuestionIds(tx);
      expect(exposed.has(qAllowedPaper)).toBe(true);
      expect(exposed.has(qAllowedPresV1)).toBe(true);
      expect(exposed.has(qSavePaper)).toBe(false);
      expect(exposed.has(qSaveAttempt)).toBe(false);
      expect(exposed.has(qSavePresPaper)).toBe(false);
      expect(exposed.has(qSavePresFact)).toBe(false);
      expect(exposed.has(qWrongRevV2)).toBe(false);
      expect(exposed.has(qTombstonedPaper)).toBe(false);

      // Verify 3: link-before-create (HNSW 512d + fallback 32d)
      const hnswSaveOnly = await evaluateLinkBeforeCreate(tx, {
        text: 'SECRET_SAVE_ONLY_PLAYBOOK_STEP',
        factTypes: ['learner.playbook'],
        incomingTier: 'deductive',
        embedding: { model: 'stem-512', vector: vecSaveOnly512 },
      });
      expect(hnswSaveOnly.decision).toBe('create');

      const hnswTeaching = await evaluateLinkBeforeCreate(tx, {
        text: '逐层标出外层与内层函数求导',
        factTypes: ['learner.playbook'],
        incomingTier: 'deductive',
        embedding: { model: 'stem-512', vector: vecTeaching512 },
      });
      expect(hnswTeaching).toMatchObject({ decision: 'merge', targetId: teachingPlaybookId });

      const fallbackSaveOnly = await evaluateLinkBeforeCreate(tx, {
        text: 'SECRET_SAVE_ONLY_PLAYBOOK_STEP',
        factTypes: ['learner.playbook'],
        incomingTier: 'deductive',
        embedding: { model: 'fallback-32', vector: vecSaveOnly32 },
      });
      expect(fallbackSaveOnly.decision).toBe('create');

      const fallbackTeaching = await evaluateLinkBeforeCreate(tx, {
        text: '逐层标出外层与内层函数求导',
        factTypes: ['learner.playbook'],
        incomingTier: 'deductive',
        embedding: { model: 'fallback-32', vector: vecTeaching32 },
      });
      expect(fallbackTeaching).toMatchObject({ decision: 'merge', targetId: teachingPlaybookId });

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
                  lane: 'soft',
                  topic: 'misconception',
                  text: row.terms.slice(0, 60),
                  state: 'active',
                  why: 'p0-test',
                  sourceRefs: [{ id: row.id, rev: row.rev }],
                  factRef: { id: row.id, rev: row.rev },
                  priority: 0,
                  truncated: false,
                },
              }),
            },
          );
          return { items: [], graph: { nodeCount: 0, edgeCount: 0, capped: false } };
        },
        undefined,
        new Date(),
        new Set(),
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
  'P0 erasure: eraseOriginal leaves zero residue in durable_jobs/events, studio-endpoint-effects, calcArtifacts, and TTS cache without resurrection',
  async db => {
    const id = (tag: string) => factId(stableId('p0-erasure', tag));
    const materialId = id('target-material');
    const intakeDocId = intakeIdFor(materialId);
    const turnId = id('target-turn');
    const contentCalcId = id('legacy-content-calc');

    const controlMaterialId = id('control-material');
    const controlTurnId = id('control-turn');

    // Prepare temp TTS cache dir and register it via createTtsRoutePack
    const ttsCacheDir = mkdtempSync(join(tmpdir(), 'mangekyo-p0-tts-'));
    mkdirSync(ttsCacheDir, { recursive: true });
    const ttsCacheFile = join(ttsCacheDir, 'cached-audio-entry');
    writeFileSync(ttsCacheFile, Buffer.from('SECRET_TTS_AUDIO_BYTES'));
    createTtsRoutePack({ cacheDir: ttsCacheDir });

    const jobs = openDurableJobs(db, {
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
        erasure_control: {
          run: async () => ({ keep: 'CONTROL_JOB_RESULT', controlMaterialId }),
        },
      },
    });

    try {
      // 1. Seed material, intake document, turn referencing material, legacy content.calcArtifact, and control facts
      await db.tx({ learner: studioLearner }, async tx => {
        await lockLearner(tx, studioLearner);
        await tx.withLearnerWrite(async tick => {
          await seedStudioFact(
            tx,
            tick,
            materialId,
            'activity.textMaterial',
            { title: '待擦除原件', text: 'SECRET_ORIGINAL_TEXT', source: 'intake' },
            ['storage', 'teaching'],
          );
          await seedStudioFact(
            tx,
            tick,
            intakeDocId,
            'activity.intakeDocument',
            {
              materialId,
              title: '待擦除原件',
              original: { name: 'secret.txt', mediaType: 'text/plain', size: 20, sha256: 'b'.repeat(64) },
              extraction: { status: 'ok', method: 'utf8', text: 'SECRET_ORIGINAL_TEXT', error: null, warnings: [], pages: null, truncated: false, characterCount: 20 },
            },
            ['storage', 'teaching'],
          );
          await seedStudioFact(
            tx,
            tick,
            turnId,
            'activity.studyTurn',
            {
              sessionId: turnId,
              caseId: 'companion',
              parentId: null,
              answer: '请分析这份待擦除原件',
              attachment: { id: materialId, title: '待擦除原件', text: 'SECRET_ORIGINAL_TEXT', mode: 'ask' },
              model: 'test-model',
              baseUrl: 'http://127.0.0.1:1/v1',
            },
            ['storage', 'teaching'],
          );
          await seedStudioFact(
            tx,
            tick,
            contentCalcId,
            'content.calcArtifact',
            { kind: 'calc_artifact', turnId, handle: '@calc_legacy', name: 'legacy.json', content: 'SECRET_CONTENT_CALC_PAYLOAD' },
            ['storage', 'teaching'],
          );
          await seedStudioFact(
            tx,
            tick,
            controlMaterialId,
            'activity.textMaterial',
            { title: '保留对照原件', text: 'CONTROL_KEEP_TEXT' },
            ['storage', 'teaching'],
          );
          await seedStudioFact(
            tx,
            tick,
            controlTurnId,
            'activity.studyTurn',
            { sessionId: controlTurnId, caseId: 'companion', parentId: null, answer: '对照回合', model: 'test-model', baseUrl: 'http://127.0.0.1:1/v1' },
            ['storage', 'teaching'],
          );
          // Legacy bus-passage-annotation effect under shared owner
          await recordCompletedEffect(tx, tick, {
            ownerKind: 'session',
            ownerId: stableId('bus-passage-annotations-v1', studioLearner),
            label: 'bus-passage-annotation',
            stepKey: `ann:p0:${materialId}`,
            input: { sourceId: materialId, note: 'SECRET_ANN_INPUT' },
            result: { sourceId: materialId, note: 'SECRET_ANN_RESULT' },
          });
          // Faculty cruise effect under shared studio-endpoint-effects owner
          await recordCompletedEffect(tx, tick, {
            ownerKind: 'session',
            ownerId: stableId('studio-endpoint-effects'),
            label: FACULTY_CRUISE_EFFECT_LABEL,
            stepKey: `cruise:p0:${materialId}`,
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

      // 2. Persist real activity.calcArtifact on target turn and control turn
      const [targetCalc] = await persistTurnCalcArtifacts(db, turnId, 1, [
        { name: 'secret-calc.json', value: JSON.stringify({ secret: 'SECRET_ACTIVITY_CALC_PAYLOAD' }) },
      ]);
      const [controlCalc] = await persistTurnCalcArtifacts(db, controlTurnId, 1, [
        { name: 'control-calc.json', value: JSON.stringify({ keep: 'CONTROL_CALC_PAYLOAD' }) },
      ]);
      expect((await readCalcArtifactById(db, targetCalc!.artifactId)).json?.content).toContain('SECRET_ACTIVITY_CALC_PAYLOAD');
      expect((await readCalcArtifactById(db, controlCalc!.artifactId)).json?.content).toContain('CONTROL_CALC_PAYLOAD');

      // 3. Run durable jobs (done target, running target, done control)
      const doneJob = await jobs.start('erasure_done', { requestId: 'p0-job-done', materialId });
      await jobs.executeJob(doneJob.id);
      const runningJob = await jobs.start('erasure_running', { requestId: 'p0-job-running', turnId });
      await jobs.saveCheckpoint(runningJob.id, { turnId, partial: 'SECRET_RUNNING_CP' });
      await jobs.appendEvent(runningJob.id, 'stage', { turnId, secret: 'SECRET_RUNNING_EV' });
      const controlJob = await jobs.start('erasure_control', { requestId: 'p0-job-control', controlMaterialId });
      await jobs.executeJob(controlJob.id);

      // 4. Run confirmed endpoint effects under shared studio-endpoint-effects owner + verify idempotent replay
      const snapFor = (fid: FactId): FactSnapshot => ({
        ref: { learner: studioLearner, id: fid, rev: 1 as Revision },
        type: 'activity.textMaterial',
        value: { title: 'x' },
        purpose: ['storage', 'teaching'],
        accessEpoch: '0' as Tick,
      });
      let targetEndpointCalls = 0;
      const runTargetEndpoint = () => runConfirmedEndpointEffect(
        db,
        {
          scope: 'iqdb-author',
          requestId: 'p0-ep-erase-1',
          input: { mode: 'concept_gap', provider: 'test-model' },
          facts: new Map([[materialId, snapFor(materialId)]]),
          maySend: externalSourceRecipient('p0-ep-recipient'),
          purpose: 'teaching',
          missing: () => new Error('missing'),
        },
        async () => {
          targetEndpointCalls += 1;
          return { generated: 'SECRET_ENDPOINT_PAYLOAD' };
        },
      );
      expect(await runTargetEndpoint()).toEqual({ generated: 'SECRET_ENDPOINT_PAYLOAD' });
      expect(await runTargetEndpoint()).toEqual({ generated: 'SECRET_ENDPOINT_PAYLOAD' });
      expect(targetEndpointCalls).toBe(1);

      const controlEndpoint = await runConfirmedEndpointEffect(
        db,
        {
          scope: 'iqdb-author',
          requestId: 'p0-ep-keep-1',
          input: { mode: 'concept_gap', provider: 'test-model' },
          facts: new Map([[controlMaterialId, snapFor(controlMaterialId)]]),
          maySend: externalSourceRecipient('p0-ep-recipient'),
          purpose: 'teaching',
          missing: () => new Error('missing'),
        },
        async () => ({ generated: 'CONTROL_ENDPOINT_PAYLOAD' }),
      );
      expect(controlEndpoint).toEqual({ generated: 'CONTROL_ENDPOINT_PAYLOAD' });

      // 5. Permanently erase the target material via openIntakeLifecycle (real eraseOriginal + teachingErasure + purgeTtsCache)
      const removedObjects: FactId[] = [];
      const lifecycle = openIntakeLifecycle(db, async removedId => {
        removedObjects.push(removedId);
      });
      const erased = await lifecycle.erase(materialId, {
        confirmation: 'permanently-delete-original',
        expectedRev: 1,
        requestId: 'p0-erase-req-1',
      });
      expect(erased).toMatchObject({ id: materialId, blocked: true, original: 'removed' });
      expect(removedObjects).toEqual([materialId]);

      // 6. Assert zero residue in durable_jobs & durable_job_events + zero resurrection
      expect(await jobs.get(doneJob.id)).toBeNull();
      expect(await jobs.get(runningJob.id)).toBeNull();
      expect(await jobs.readEvents(doneJob.id)).toEqual([]);
      expect(await jobs.readEvents(runningJob.id)).toEqual([]);
      expect(await jobs.get(controlJob.id)).toMatchObject({ id: controlJob.id, status: 'done' });
      // Late worker writes against the erased running job must be no-ops (cannot resurrect)
      await jobs.saveCheckpoint(runningJob.id, { resurrected: true });
      await jobs.appendEvent(runningJob.id, 'stage', { resurrected: true }, { requireRunning: true });
      expect(await jobs.complete(runningJob.id, { resurrected: true })).toBeNull();
      expect(await jobs.get(runningJob.id)).toBeNull();
      expect(await jobs.readEvents(runningJob.id)).toEqual([]);

      // 7. Assert zero residue in studio-endpoint-effects + erased_effect_receipts recorded + replay blocked
      const sharedOwner = stableId('studio-endpoint-effects');
      const remainingEffects = await db.query<{ step_key: string; label: string; result: unknown }>(
        'SELECT step_key, label, result FROM effects WHERE learner_id=$1 AND owner_id=$2',
        [studioLearner, sharedOwner],
      );
      expect(remainingEffects.rows.map(r => r.step_key)).toEqual(['iqdb-author:p0-ep-keep-1']);
      expect(JSON.stringify(remainingEffects.rows)).not.toContain('SECRET_');

      const erasedReceipts = await db.query<{ owner_id: string; step_key: string | null; label: string | null }>(
        'SELECT owner_id, step_key, label FROM erased_effect_receipts WHERE learner_id=$1 AND owner_id=$2 ORDER BY step_key',
        [studioLearner, sharedOwner],
      );
      expect(erasedReceipts.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ owner_id: sharedOwner, step_key: 'iqdb-author:p0-ep-erase-1', label: 'iqdb-author' }),
          expect.objectContaining({ owner_id: sharedOwner, step_key: `cruise:p0:${materialId}`, label: FACULTY_CRUISE_EFFECT_LABEL }),
        ]),
      );
      // Replaying erased endpoint effect must fail without re-invoking provider or resurrecting payload
      await expect(runTargetEndpoint()).rejects.toMatchObject({ status: 409, responseCode: 'effect_outcome_unknown' });
      expect(targetEndpointCalls).toBe(1);

      // Legacy bus-passage-annotation effect must also be gone
      expect(
        (await db.query("SELECT 1 FROM effects WHERE learner_id=$1 AND label='bus-passage-annotation'", [studioLearner])).rowCount,
      ).toBe(0);

      // 8. Assert zero residue in activity.calcArtifact & content.calcArtifact + tombstone prevents resurrection
      const calcRows = await db.query<{ id: string; type: string }>(
        `SELECT id, type FROM facts WHERE learner_id=$1 AND type IN ($2, 'content.calcArtifact')`,
        [studioLearner, calcArtifactFactType],
      );
      expect(calcRows.rows.map(r => r.id)).toEqual([controlCalc!.artifactId]);
      await expect(readCalcArtifactById(db, targetCalc!.artifactId)).rejects.toMatchObject({ status: 404 });
      expect((await readCalcArtifactById(db, controlCalc!.artifactId)).json?.content).toContain('CONTROL_CALC_PAYLOAD');

      const calcRevs = await db.query(
        'SELECT 1 FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[])',
        [studioLearner, [targetCalc!.artifactId, contentCalcId]],
      );
      expect(calcRevs.rowCount).toBe(0);

      // Tombstone blocks resurrecting either erased calcArtifact
      await expect(
        db.query(
          `INSERT INTO facts(learner_id, id, type, current_rev, created_tick, changed_tick)
           VALUES ($1, $2, $3, 1, 999, 999)`,
          [studioLearner, targetCalc!.artifactId, calcArtifactFactType],
        ),
      ).rejects.toThrow('Erased identity');
      await expect(
        db.query(
          `INSERT INTO facts(learner_id, id, type, current_rev, created_tick, changed_tick)
           VALUES ($1, $2, 'content.calcArtifact', 1, 999, 999)`,
          [studioLearner, contentCalcId],
        ),
      ).rejects.toThrow('Erased identity');

      // 9. Assert TTS disk cache was purged on successful erasure
      expect(existsSync(ttsCacheFile)).toBe(false);
    } finally {
      jobs.stop();
      rmSync(ttsCacheDir, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);
