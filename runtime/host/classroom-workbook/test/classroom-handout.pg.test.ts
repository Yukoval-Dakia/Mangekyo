import { expect, it } from 'vitest';
import { factId } from '../../../../kernel/src/host-api.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { classroomPaperId } from '../../../../modules/activity/classroom-handout.ts';
import { helpExposureType } from '../../../../modules/activity/help-exposure-values.ts';
import { workbookAttempt, workbookAttemptType } from '../../../../modules/activity/views/workbook-values.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { buildCanonicalEvidenceSliceV2 } from '../../../../modules/learner/views/evidence-slice-v2.ts';
import { getSession } from '../../companion/sessions.ts';
import { classroomPrepSkill, isLearnerDay1FirstLesson, prepareClassroomHandout } from '../../research/classroom-prep.ts';
import { executeEditHandoutBlocksTool, openClassrooms } from '../classroom.ts';
import { hasUnansweredClassroomQuestion, sealedAssessment } from '../sealed-practice.ts';

const sampleArtifactView = {
  version: 2,
  id: 'optics_cls_1',
  revision: 'r1',
  title: '全反射光路实验',
  fallback: '入射角超过临界角时折射光消失，发生全反射。',
  sections: [{ id: 's1', title: '光路', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: '拖动入射角观察。' }] }],
};

it('runs Classroom 2.0 end-to-end: background prep, AI handout patch, freeze guard, in-place submit, bridge state, textbook distill & archive', async () => {
  await withLearnerDatabase(
    studioLearner,
    async db => {
      const [activity, content] = await Promise.all([studioModule('activity'), studioModule('content')]);
      const hooks = createStudioCommandHooks();
      const rooms = openClassrooms(db, activity, hooks);
      const textbook = openTextbook(db, content, hooks);

      // 1. Background classroom_prep builds ready Classroom 2.0 with explanation + question + GenUI 2.0 artifact
      const prepped = await rooms.prepInBackground({
        requestId: 'prep-cls-e2e-001',
        topic: '光的全反射与临界角',
        minutes: 20,
        jobId: 'job-prep-001',
        blocks: [
          { id: 'b1', kind: 'explanation', title: '直觉画面', markdown: '光从光密介质射向光疏介质时折射角大于入射角。' },
          { id: 'b2', kind: 'question', title: '临界角计算', snapshot: { prompt: 'n=2 时 sin C 等于多少？', kind: 'short-answer' }, gradingKey: { expected: '0.5', explanation: 'sin C = 1/n = 0.5。' },
          },
          { id: 'b3', kind: 'artifact', title: '全反射交互图', view: sampleArtifactView },
        ],
      });
      expect(prepped.version).toBe(2);
      expect(prepped.handout?.preparedByJobId).toBe('job-prep-001');
      expect(prepped.handout?.blocks).toHaveLength(3);
      expect((await rooms.listActive()).items.some(i => i.id === prepped.id && i.handoutReady === true)).toBe(true);

      // MAN-72: Prepared classroom session starts immediately ready (never hangs on pending/queued)
      const session = await getSession(db, prepped.sessionId);
      expect(session.status).toBe('ready');
      expect(session.turns).toEqual([]);

      // 2. Right-pane AI tool edit_handout_blocks mutates unpresented blocks and refuses frozen presented block
      const aiOk = JSON.parse(await executeEditHandoutBlocksTool(db, prepped.sessionId, {
        summary: '补充常见反例',
        operations: [{ op: 'insert', afterBlockId: 'b3', block: { id: 'b4', kind: 'explanation', title: '常见反例', markdown: '光疏到光密不会发生全反射。' },
            },
          ],
      }),
      ) as { ok: boolean; changedBlockIds?: string[] };
      expect(aiOk).toMatchObject({ ok: true, changedBlockIds: ['b4'] });

      const aiBlocked = JSON.parse(await executeEditHandoutBlocksTool(db, prepped.sessionId, {
        operations: [{ op: 'delete', targetBlockId: 'b1' }],
      }),
      ) as { ok: boolean; error?: string };
      expect(aiBlocked.ok).toBe(false);
      expect(aiBlocked.error).toContain('冻结');

      // Malformed patch op returns HTTP 400 (never HTTP 500 TypeError)
      await expect(rooms.patchHandout(factId(prepped.id), { requestId: 'bad-patch-0001', operations: [{ op: 'insert' }] }),
      )
        .rejects.toMatchObject({ status: 400 });

      // 3. In-place question submit writes formal activity.workbookAttempt fact & freezes block
      const submitted = await rooms.submitBlock(factId(prepped.id), 'b2', { requestId: 'sub-b2-0001', answer: '0.5' });
      const qBlock = submitted.classroom.handout?.blocks.find(b => b.id === 'b2');
      expect(qBlock?.status).toBe('answered');
      expect(qBlock?.kind === 'question' ? qBlock.answerState?.result : null).toBe('correct');
      const storedAttempt = await studioHost(db).snapshot(tx =>
        tx.query<{ type: string }>('SELECT type FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, submitted.submissionId]),
      );
      expect(storedAttempt.rows[0]?.type).toBe(workbookAttemptType);

      // 4. Persist MangekyoBridge state on GenUI 2.0 artifact block
      const withState = await rooms.updateBlockState(factId(prepped.id), 'b3', { requestId: 'state-b3-0001', patch: { theta: 30, revealed: true },
      });
      const artBlock = withState.handout?.blocks.find(b => b.id === 'b3');
      expect(artBlock?.kind === 'artifact' ? artBlock.bridgeState : null).toEqual({ theta: 30, revealed: true });

      // 5. 1-click distill GenUI 2.0 artifact block into Personal Textbook (kind: 'interaction')
      const distilled = await rooms.distillBlock(factId(prepped.id), 'b3', { requestId: 'distill-b3-0001' }, textbook);
      expect(distilled.href).toContain('/textbooks/page#textbook=');
      const tbPage = await textbook.get({ learner: studioLearner, id: distilled.pageId, purpose: 'storage' });
      expect(tbPage.kind === 'textbook' && tbPage.blocks[0]?.body.kind).toBe('interaction');
      const tbBody = tbPage.kind === 'textbook' ? tbPage.blocks[0]?.body : undefined;
      expect(tbBody?.kind === 'interaction' ? tbBody.bridgeState : undefined).toEqual({ theta: 30, revealed: true });

      // 6. Archive directly from active (no forced extra probes) -> strictly freezes replay
      const latest = await rooms.get(factId(prepped.id));
      const archived = await rooms.mutate(factId(prepped.id), 'archive', { requestId: 'arch-0001', expectedRev: latest.rev });
      expect(archived.status).toBe('archived');
      expect(archived.handout?.archivedSnapshot).toBeDefined();
      await expect(rooms.updateBlockState(factId(prepped.id), 'b3', { requestId: 'state-after-arch', patch: { theta: 60 } }),
      )
        .rejects.toMatchObject({ status: 409 });
    },
    { postgres: Boolean(testDatabaseUrl) },
  );
}, 30_000);

it('unblocks explanation presentation progression, preserves helpExposed, guards unanswered spoilers & resolves sessionId', async () => {
  await withLearnerDatabase(
    studioLearner,
    async db => {
      const activity = await studioModule('activity');
      const hooks = createStudioCommandHooks();
      const rooms = openClassrooms(db, activity, hooks);
      const bankQuestionId = factId(stableId('iqdb-q', 'total-reflection-01'));

      const prepped = await rooms.prepInBackground({
        requestId: 'prep-cls-p0-001',
        topic: '全反射与临界角判定',
        minutes: 15,
        jobId: 'job-prep-p0',
        blocks: [
          { id: 'e1', kind: 'explanation', title: '直觉引入', markdown: '从水下往上看水面。' },
          { id: 'e2', kind: 'explanation', title: '折射定律推导', markdown: 'n1 sin theta1 = n2 sin theta2。' },
          {
            id: 'q1',
            kind: 'question',
            title: '临界角检验',
            questionRef: { id: bankQuestionId, rev: 1, source: 'iqdb' },
            snapshot: { prompt: 'n=2 时 sin C 等于多少？', kind: 'short-answer' },
            gradingKey: { expected: '0.5', explanation: 'sin C = 1/n = 0.5。' },
          },
          { id: 'e3', kind: 'explanation', title: '工程应用', markdown: '光纤传导依赖全反射。' },
        ],
      });

      // 1. Resolve classroom by sessionId (fixes /classroom?session=<sessionId> deep link)
      const bySession = await rooms.get(factId(prepped.sessionId));
      expect(bySession.id).toBe(prepped.id);
      expect(bySession.sessionId).toBe(prepped.sessionId);

      // 2. Second explanation block starts unpresented, then transitions via handout-patch present & freezes
      expect(prepped.handout?.blocks.find(b => b.id === 'e2')?.status).toBe('unpresented');
      const presented = await rooms.patchHandout(factId(prepped.id), {
        requestId: 'present-e2-001',
        expectedRev: prepped.rev,
        operations: [{ op: 'present', targetBlockId: 'e2' }],
      });
      expect(presented.changedBlockIds).toEqual(['e2']);
      const e2 = presented.handout?.blocks.find(b => b.id === 'e2');
      expect(e2?.status).toBe('presented');
      expect(e2?.frozenAtRev).toBeGreaterThan(1);
      expect(presented.steps.find(s => s.id === 'e2')?.status).toBe('presented');

      // Idempotent repeat present does not error or bump handout rev
      const revBeforeIdem = presented.handout!.rev;
      const idem = await rooms.patchHandout(factId(prepped.id), {
        requestId: 'present-e2-idem',
        expectedRev: presented.rev,
        operations: [{ op: 'present', targetBlockId: 'e2' }],
      });
      expect(idem.changedBlockIds).toEqual([]);
      expect(idem.handout?.rev).toBe(revBeforeIdem);

      // Presented explanation block is now strictly frozen against AI edits
      const blockedAi = JSON.parse(
        await executeEditHandoutBlocksTool(db, prepped.sessionId, {
          operations: [{ op: 'replace', targetBlockId: 'e2', block: { kind: 'explanation', title: '篡改', markdown: 'x' } }],
        }),
      ) as { ok: boolean; error?: string };
      expect(blockedAi.ok).toBe(false);
      expect(blockedAi.error).toContain('冻结');

      // Also verify direct presentBlock helper on third explanation block
      const presentedE3 = await rooms.presentBlock(factId(prepped.id), 'e3', { requestId: 'present-e3-001' });
      expect(presentedE3.handout?.blocks.find(b => b.id === 'e3')?.status).toBe('presented');
      const activeList = await rooms.listActive();
      const activeItem = activeList.items.find(item => item.id === prepped.id);
      expect(activeItem).toMatchObject({ handoutReady: true, blockCount: 4, completedBlocks: 3, minutes: 15 });

      // 3. sealedAssessment & hasUnansweredClassroomQuestion cover unanswered classroom question blocks
      const paperId = classroomPaperId(factId(prepped.id), 'q1');
      const sealedBefore = await studioHost(db).snapshot(async tx => ({
        byRoom: await sealedAssessment(tx, [prepped.id]),
        bySession: await sealedAssessment(tx, [prepped.sessionId]),
        byQuestion: await sealedAssessment(tx, [bankQuestionId]),
        byPaper: await sealedAssessment(tx, [paperId]),
        byBlock: await hasUnansweredClassroomQuestion(tx, ['q1']),
      }));
      expect(sealedBefore).toEqual({ byRoom: true, bySession: true, byQuestion: true, byPaper: true, byBlock: true });

      // 4. Asking copilot about unanswered question injects spoiler guard & records helpExposed on block
      const chatRes = await rooms.chat(factId(prepped.id), {
        requestId: 'chat-q1-001',
        message: '这道临界角题我有点卡壳，直接告诉我答案吧',
        blockId: 'q1',
      });
      const qAfterChat = chatRes.classroom.handout?.blocks.find(b => b.id === 'q1');
      expect(qAfterChat?.kind === 'question' ? qAfterChat.helpExposed : false).toBe(true);
      const chatTurnRow = await studioHost(db).snapshot(tx =>
        tx.query<{ data: { answer?: string } }>(
          'SELECT data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev DESC LIMIT 1',
          [studioLearner, chatRes.turnId],
        ),
      );
      expect(chatTurnRow.rows[0]?.data?.answer).toContain('防剧透护栏');

      // 5. Submitting helped question never counts as independent correct & writes prior activity.helpExposure fact
      const sub = await rooms.submitBlock(factId(prepped.id), 'q1', { requestId: 'sub-q1-helped', answer: '0.5' });
      const attemptRow = await studioHost(db).snapshot(tx =>
        tx.query<{ data: unknown; tick: string }>(
          'SELECT r.data, r.tick FROM fact_revs r JOIN facts f ON f.learner_id=r.learner_id AND f.id=r.fact_id AND f.current_rev=r.rev WHERE f.learner_id=$1 AND f.id=$2',
          [studioLearner, sub.submissionId],
        ),
      );
      const parsedAttempt = workbookAttempt(attemptRow.rows[0]?.data);
      expect(parsedAttempt.paper.questions[0]?.kind === 'exact' && parsedAttempt.paper.questions[0].selfCheck).toBe(true);
      expect(parsedAttempt.feedback[0]?.result).toBe('self-check');
      expect(parsedAttempt.feedback[0]?.explanation).toContain('随堂已受助');

      const exposureRows = await studioHost(db).snapshot(tx =>
        tx.query<{ id: string; tick: string; data: { mount?: { activityId?: string } } }>(
          `SELECT f.id, r.tick, r.data FROM facts f JOIN fact_revs r ON f.learner_id=r.learner_id AND f.id=r.fact_id AND f.current_rev=r.rev
           WHERE f.learner_id=$1 AND f.type=$2`,
          [studioLearner, helpExposureType],
        ),
      );
      const matchedExposure = exposureRows.rows.find(row => row.data?.mount?.activityId === paperId);
      expect(matchedExposure).toBeDefined();
      expect(BigInt(matchedExposure!.tick)).toBeLessThan(BigInt(attemptRow.rows[0]!.tick));

      // 6. Once answered, classroom question is no longer sealed
      const sealedAfter = await studioHost(db).snapshot(async tx => ({
        byRoom: await sealedAssessment(tx, [prepped.id]),
        byQuestion: await sealedAssessment(tx, [bankQuestionId]),
      }));
      expect(sealedAfter).toEqual({ byRoom: false, byQuestion: false });
    },
    { postgres: Boolean(testDatabaseUrl) },
  );
}, 30_000);

it('MAN-72 classroom-prep prompt injects GENUI capability reference, preserves valid artifacts & drops fake non-ULID conceptIds', () => {
  const prompt = classroomPrepSkill.buildPrompt({ topic: 'v-t 图像面积', minutes: 15 });
  expect(prompt[0]?.content).toContain('micro_canvas');
  expect(prompt[0]?.content).toContain('MangekyoBridge');
  const parsed = classroomPrepSkill.parse(
    {
      blocks: [
        { id: 'blk-1', kind: 'explanation', title: '直觉引入', markdown: '面积表示位移。', conceptId: 'mechanics.vt-graph' },
        {
          id: 'blk-2', kind: 'artifact', title: 'v-t 交互图',
          view: { sections: [{ id: 's1', title: '演示', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: '拖动速度滑块' }] }] },
        },
        { id: 'blk-3', kind: 'question', title: '随堂检验', snapshot: { prompt: '匀加速直线运动面积代表什么？', kind: 'short-answer', conceptId: 'fake.slug' }, gradingKey: { expected: '位移', explanation: '面积等于位移。' } },
      ],
    },
    '',
    { topic: 'v-t 图像面积', minutes: 15 },
  );
  expect(parsed).toHaveLength(3);
  expect(parsed[0]).not.toHaveProperty('conceptId');
  expect(parsed[1]?.kind).toBe('artifact');
  expect((parsed[2]?.snapshot as Record<string, unknown>)?.conceptId).toBeUndefined();
});

it('MAN-140: auto-detects Day-1 first lesson, persists 3-min <=3-block micro-lesson into activity & cognition@6.1, and exits Day-1 mode after completion', async () => {
  await withLearnerDatabase(
    studioLearner,
    async db => {
      const activity = await studioModule('activity');
      const hooks = createStudioCommandHooks();
      const rooms = openClassrooms(db, activity, hooks);
      const conceptId = factId(stableId('man140-concept', 'inertia'));

      // 1. Completely empty learner (no goal, no authorized material) -> not Day-1 yet
      expect(await isLearnerDay1FirstLesson(db)).toBe(false);

      // 2. Learner enters 1-sentence study goal -> automatically eligible for Day-1 3-min micro-lesson
      await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
        kind: 'create',
        id: factId(stableId('man140-goal', 'day1')),
        factType: 'activity.studyGoal',
        purpose: ['storage'],
        data: { text: '搞懂牛顿第二定律受力分析', status: 'active' },
      }], 1);
      expect(await isLearnerDay1FirstLesson(db)).toBe(true);

      // 3. Auto-prepare via db without manual length-selector flags -> clamps to <=3 blocks & 3 minutes
      const prepared = await prepareClassroomHandout(
        { topic: '牛顿第二定律受力分析', minutes: 25, conceptId },
        { db, loadProvider: async () => null },
      );
      expect(prepared.isDay1FirstLesson).toBe(true);
      expect(prepared.targetMinutes).toBe(3);
      expect(prepared.blocks.length).toBeLessThanOrEqual(3);
      expect(prepared.blocks.map(b => b.kind)).toEqual(['explanation', 'question']);

      const prepped = await rooms.prepInBackground({
        requestId: 'man140-day1-micro-001',
        topic: '牛顿第二定律受力分析',
        minutes: prepared.targetMinutes,
        blocks: prepared.blocks,
        jobId: 'job-man140-day1',
      });
      expect(prepped.minutes).toBe(3);
      expect(prepped.handout?.blocks).toHaveLength(2);

      // 4. Submit the single Day-1 micro-lesson question -> writes formal activity.workbookAttempt carrying conceptId into cognition@6.1 evidence
      const submitted = await rooms.submitBlock(factId(prepped.id), 'blk-2', {
        requestId: 'man140-day1-submit-001',
        answer: '先画受力图，再沿加速度方向分解合外力。',
      });
      const attemptRow = await studioHost(db).snapshot(tx =>
        tx.query<{ id: string; rev: number; data: unknown }>(
          `SELECT f.id, f.current_rev AS rev, r.data FROM facts f JOIN fact_revs r ON f.learner_id=r.learner_id AND f.id=r.fact_id AND f.current_rev=r.rev
           WHERE f.learner_id=$1 AND f.id=$2 AND f.type=$3`,
          [studioLearner, submitted.submissionId, workbookAttemptType],
        ),
      );
      expect(attemptRow.rows).toHaveLength(1);
      const attempt = workbookAttempt(attemptRow.rows[0]!.data);
      expect(attempt.paper.questions[0]?.conceptIds).toEqual([conceptId]);
      const slice = buildCanonicalEvidenceSliceV2({
        clock_watermark: '1' as never,
        as_of_at: attempt.submittedAt,
        events: [{
          ref: submitted.submissionId, rev: attemptRow.rows[0]!.rev,
          fact_ref: { id: submitted.submissionId, rev: attemptRow.rows[0]!.rev },
          attribution_status: 'single_kc_fallback',
          occurred_at: attempt.submittedAt, concept_ids: attempt.paper.questions[0]!.conceptIds ?? [],
          item_novelty: 'same', help_level: 'independent', outcome: 'correct',
          claim_ids: [],
        }],
        concept_graph: { nodes: [{ kc_id: conceptId, kli_profile: 'procedural_fluency' }], edges: [] },
        constraints: { budget_min: null, locks: [], deadlines: [] },
        candidate_pool: [],
        authorization: {
          purpose: ['storage', 'teaching'], recipient_id: 'cognition@6.1',
          inputs: [{ ref: { id: submitted.submissionId, rev: attemptRow.rows[0]!.rev }, access_epoch: '1' as never, mode: 'following', sticky: false }],
        },
      });
      expect(slice.events).toHaveLength(1);
      expect(slice.events[0]?.concept_ids).toEqual([conceptId]);

      // 5. After completing/archiving first classroom, Day-1 mode exits automatically -> normal 2-6 block prep resumes
      const latest = await rooms.get(factId(prepped.id));
      await rooms.mutate(factId(prepped.id), 'archive', { requestId: 'man140-day1-arch-001', expectedRev: latest.rev });
      expect(await isLearnerDay1FirstLesson(db)).toBe(false);
      const nextLesson = await prepareClassroomHandout(
        { topic: '能量守恒与功能关系', minutes: 20 },
        { db, loadProvider: async () => null },
      );
      expect(nextLesson.isDay1FirstLesson).toBeUndefined();
      expect(nextLesson.blocks).toHaveLength(3);
    },
    { postgres: Boolean(testDatabaseUrl) },
  );
}, 30_000);
