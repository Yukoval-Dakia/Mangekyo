import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { readCognitionEvents } from './workbook-evidence.ts';
import { allowedConcepts } from '../../knowledge/classroom-concepts.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { classroomPaperId } from '@mangekyo/module-activity/views/classroom-handout';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { tomorrowWarmupDay } from '@mangekyo/module-plan/views/today-extras';
import { packCandidates } from '@mangekyo/module-plan/views/offline-pack';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner, studioModule, teachingRead } from '../../core/identity.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { getSession } from '../../companion/sessions.ts';
import { studioTestCommands } from '../../companion/test/modules.ts';
import { classroomPrepSkill, isLearnerDay1FirstLesson, prepareClassroomHandout } from '../../knowledge/classroom-prep.ts';
import { executeEditHandoutBlocksTool, openClassrooms } from '../classroom.ts';
import { readClassroomFocus } from '../classroom-focus.ts';
import { hasUnansweredClassroomQuestion, sealedAssessment } from '../sealed-practice.ts';

const sampleArtifactView = {
  version: 2,
  id: 'optics_cls_1',
  revision: 'r1',
  title: '全反射光路实验',
  fallback: '入射角超过临界角时折射光消失，发生全反射。',
  sections: [{ id: 's1', title: '光路', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: '拖动入射角观察。' }] }],
};

function withClassroomDatabase(run: Parameters<typeof withLearnerDatabase>[1]) {
  return withLearnerDatabase(studioLearner, run, { postgres: Boolean(testDatabaseUrl) });
}

const question = {
  kind: 'question', title: 'q', snapshot: { prompt: '1+1', kind: 'short-answer' }, gradingKey: { expected: '2' },
};

it('MAN-672 · 仅存储或暂缓的材料不能经概念依据进入课堂，解缓后也不补记证据', async () => {
  await withClassroomDatabase(async db => {
    const rooms = openClassrooms(db, await studioModule('activity'), createStudioCommandHooks());
    const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
    const type = 'activity.textMaterial';
    const hold = factId(stableId('basis-hold'));
    const targets = ['private', 'held'].map(key => factId(stableId('basis-material', key)));
    const conceptIds = targets.map(id => factId(stableId('basis-concept', id)));
    await write([
      ...targets.map((id, i) => ({
        kind: 'create' as const, id, factType: type, purpose: i ? ['storage', 'teaching'] : ['storage'],
        data: { title: id, text: '1+1' },
      })),
      ...conceptIds.map((id, i) => ({
        kind: 'create' as const, id, factType: 'content.asset', purpose: ['teaching'],
        data: { kind: 'concept', title: id, aliases: [], merged_into: null, blocks: [],
          basis: [{ id: targets[i]!, type, rev: 1, epoch: '0' }] },
      })),
      { kind: 'create', id: hold, factType: 'companion.memoryHold', purpose: ['storage'],
        data: { target: targets[1]!, held: true } },
    ], 1);
    const room = await rooms.prepInBackground({
      requestId: 'basis-lesson', topic: 't', conceptIds, blocks: [
        { kind: 'explanation', title: 't', markdown: 't', conceptId: conceptIds[1] }, { ...question, id: 'q' },
      ],
    });
    expect(room.conceptIds).toEqual([]);
    expect(room.handout?.blocks[0]).not.toHaveProperty('conceptId');
    expect(room.handout?.blocks[1]).toMatchObject({ snapshot: { conceptIds: [] } });
    const { checkId } = await rooms.submitBlock(room.id, 'q', { requestId: 'basis-answer', answer: '2' });
    const check = await studioHost(db).snapshot(tx => teachingRead(tx).fact(checkId, { mode: 'following' }));
    expect(interactiveCheck(check.value).conceptIds).toEqual([]);
    await write([{ kind: 'retract', id: hold, expectedRev: 1 as Revision }], 2);
    const restored = await studioHost(db).snapshot(tx => allowedConcepts(tx, ['mechanics.vt-graph', ...conceptIds]));
    expect(restored).toEqual([conceptIds[1]]);
    expect(await readCognitionEvents(db)).toEqual([]);
  });
});

it('MAN-672 · 课堂按真实概念取证，撤回或暂缓后不可再用', async () => {
  await withClassroomDatabase(async db => {
    const rooms = openClassrooms(db, await studioModule('activity'), createStudioCommandHooks());
    const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
    const [a, b, saved] = [factId(stableId('s3-a')), factId(stableId('s3-b')), factId(stableId('s3-saved'))];
    await write([a, b, saved].map(id => ({
      kind: 'create', id, factType: 'content.asset', purpose: id === saved ? ['storage'] : ['teaching'],
      data: { kind: 'concept', title: id, aliases: [], merged_into: null, blocks: [] },
    })), 1);
    const room = await rooms.prepInBackground({
      requestId: 'classroom-s3', topic: 't', conceptIds: [a, b, saved],
      blocks: [{ id: 'a', title: 'a', kind: 'explanation', markdown: 'a' }, { ...question, id: 'q' }],
    });
    expect((await rooms.listActive()).items[0]?.completedBlocks).toBe(0);
    expect(room.handout?.blocks[1]).toMatchObject({ snapshot: { conceptIds: [a, b] } });
    const next = await rooms.mutate(room.id, 'advance', { expectedRev: room.rev, requestId: 'next-s3-001' });
    expect(next.activeStepId).toBe('q');
    expect((await rooms.listActive()).items[0]?.completedBlocks).toBe(1);
    expect(next.handout?.blocks[1]?.status).toBe('presented');
    const more = await rooms.patchHandout(room.id, {
      requestId: 'append-s3', operations: [{ op: 'insert', afterBlockId: 'q', block: { ...question, id: 'r' } }],
    });
    expect(more.activeStepId).toBe('q');
    expect(more.handout?.blocks[2]).toMatchObject({ snapshot: { conceptIds: [a, b] } });
    const result = await rooms.submitBlock(room.id, 'q', { requestId: 'submit-s3', answer: '2' });
    const advanced = await rooms.mutate(room.id, 'advance', {
      expectedRev: result.classroom.rev, requestId: 'advance-after-answer',
    });
    expect(advanced.activeStepId).toBe('r');
    expect(advanced.handout?.blocks[1]?.status).toBe('answered');
    expect(await readCognitionEvents(db)).toEqual([a, b].map(id => expect.objectContaining({
      ref: result.checkId, method: 'interactive_check', concept_ids: [id], outcome: 'correct', help_level: 'hinted',
    })));
    await write([{
      kind: 'create', id: factId(stableId('s3-hold')), factType: 'companion.memoryHold',
      purpose: ['storage'], data: { target: a, held: true },
    }, { kind: 'retract', id: b, expectedRev: 1 as Revision }], 2);
    const unlinked = await rooms.submitBlock(room.id, 'r', { requestId: 'unlinked-s3', answer: '1' });
    expect(unlinked.classroom.handout?.blocks[2]).toMatchObject({ snapshot: { conceptIds: [] } });
    expect(await readCognitionEvents(db)).toEqual([]);
  });
}, 30_000);

it('preserves a read-only V2 block through classroom edits, question submission, textbook distillation and archive', async () => {
  await withClassroomDatabase(async db => {
    const [activity, content] = await Promise.all([studioModule('activity'), studioModule('content')]);
    const hooks = createStudioCommandHooks();
    const rooms = openClassrooms(db, activity, hooks);
    const textbook = openTextbook(db, content, hooks);

    // 1. Seed a historical handout with a V2 artifact alongside the lesson and question.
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
    );
    const next = { tool: 'find_tools', args: { query: 'edit_handout_blocks' } };
    expect(aiBlocked).toMatchObject({ ok: false, code: 'access_revoked', field: 'operations', next });
    expect(JSON.stringify(aiBlocked)).not.toContain(prepped.handout!.blocks[0]!.title);
    const missing = { op: 'delete', targetBlockId: 'private-probe' };
    for (const [operations, code] of [
      [[missing], 'not_found'], [[{ op: 'insert' }], 'invalid_args'], [Array(9).fill(missing), 'limit_exceeded'],
    ] as const) {
      const result = await executeEditHandoutBlocksTool(db, prepped.sessionId, { operations });
      expect(result).not.toContain(missing.targetBlockId);
      const error = JSON.parse(result);
      expect(error).toMatchObject({ ok: false, code, next, field: 'operations' });
      expect([...error.message].length).toBeLessThanOrEqual(60);
      if (code === 'not_found') expect(error.candidates).toEqual([]);
    }

    // Malformed patch op returns HTTP 400 (never HTTP 500 TypeError)
    await expect(rooms.patchHandout(factId(prepped.id), { requestId: 'bad-patch-0001', operations: [{ op: 'insert' }] }),
    )
      .rejects.toMatchObject({ status: 400 });

    // 3. In-place question submit writes an assisted check & freezes block
    const submitted = await rooms.submitBlock(factId(prepped.id), 'b2', { requestId: 'sub-b2-0001', answer: '0.5' });
    const qBlock = submitted.classroom.handout?.blocks.find(b => b.id === 'b2');
    expect(qBlock?.status).toBe('answered');
    expect(qBlock?.kind === 'question' ? qBlock.answerState?.result : null).toBe('correct');
    const storedAttempt = await studioHost(db).snapshot(tx =>
      tx.query<{ type: string }>('SELECT type FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, submitted.checkId]),
    );
    expect(storedAttempt.rows[0]?.type).toBe(interactiveCheckType);
    expect((await db.query("SELECT 1 FROM facts WHERE type IN ('activity.workbookAttempt','activity.workbookPaper')")).rows).toEqual([]);

    // 4. A replayed V2 block cannot receive new state.
    await expect(rooms.updateBlockState(factId(prepped.id), 'b3', {
      requestId: 'state-b3-0001', patch: { theta: 30, revealed: true },
    })).rejects.toMatchObject({ status: 409 });

    // 5. 1-click distill GenUI 2.0 artifact block into Personal Textbook (kind: 'interaction')
    await rooms.presentBlock(factId(prepped.id), 'b3', { requestId: 'present-b3-0001' });
    const distilled = await rooms.distillBlock(factId(prepped.id), 'b3', { requestId: 'distill-b3-0001' }, textbook);
    expect(distilled.href).toContain('/textbooks/page#textbook=');
    const tbPage = await textbook.get({ learner: studioLearner, id: distilled.pageId, purpose: 'storage' });
    expect(tbPage.kind === 'textbook' && tbPage.blocks[0]?.body.kind).toBe('interaction');
    const tbBody = tbPage.kind === 'textbook' ? tbPage.blocks[0]?.body : undefined;
    expect(tbBody).toMatchObject({ kind: 'interaction', view: sampleArtifactView });
    expect(tbBody).not.toHaveProperty('bridgeState');

    // 6. Archive directly from active (no forced extra probes) -> strictly freezes replay
    const latest = await rooms.get(factId(prepped.id));
    const archived = await rooms.mutate(factId(prepped.id), 'archive', { requestId: 'arch-0001', expectedRev: latest.rev });
    expect(archived.status).toBe('archived');
    expect(archived.handout?.archivedSnapshot).toBeDefined();
    await expect(rooms.updateBlockState(factId(prepped.id), 'b3', { requestId: 'state-after-arch', patch: { theta: 60 } }),
    )
      .rejects.toMatchObject({ status: 409 });
  });
}, 30_000);

it('unblocks explanation presentation progression, preserves helpExposed, guards unanswered spoilers & resolves sessionId', async () => {
  await withClassroomDatabase(async db => {
    const activity = await studioModule('activity');
    const rooms = openClassrooms(db, activity, createStudioCommandHooks());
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
    const presentExplanation = (requestId: string, expectedRev: number) => rooms.patchHandout(factId(prepped.id), {
      requestId,
      expectedRev,
      operations: [{ op: 'present', targetBlockId: 'e2' }],
    });
    const presented = await presentExplanation('present-e2-001', prepped.rev);
    expect(presented.changedBlockIds).toEqual(['e2']);
    const e2 = presented.handout?.blocks.find(b => b.id === 'e2');
    expect(e2?.status).toBe('presented');
    expect(e2?.frozenAtRev).toBeGreaterThan(1);
    expect(presented.steps.find(s => s.id === 'e2')?.status).toBe('active');

    // Idempotent repeat present does not error or bump handout rev
    const revBeforeIdem = presented.handout!.rev;
    const idem = await presentExplanation('present-e2-idem', presented.rev);
    expect(idem.changedBlockIds).toEqual([]);
    expect(idem.handout?.rev).toBe(revBeforeIdem);

    // Presented explanation block is now strictly frozen against AI edits
    const blockedAi = JSON.parse(
      await executeEditHandoutBlocksTool(db, prepped.sessionId, {
        operations: [{ op: 'replace', targetBlockId: 'e2', block: { kind: 'explanation', title: '篡改', markdown: 'x' } }],
      }),
    );
    expect(blockedAi).toMatchObject({ ok: false, code: 'access_revoked', next: { tool: 'find_tools' } });

    // Also verify direct presentBlock helper on third explanation block
    const presentedE3 = await rooms.presentBlock(factId(prepped.id), 'e3', { requestId: 'present-e3-001' });
    expect(presentedE3.handout?.blocks.find(b => b.id === 'e3')?.status).toBe('presented');
    const activeList = await rooms.listActive();
    const activeItem = activeList.items.find(item => item.id === prepped.id);
    expect(activeItem).toMatchObject({ handoutReady: true, blockCount: 4, completedBlocks: 2, minutes: 15 });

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
    const { day, timeZone } = tomorrowWarmupDay(new Date().toISOString(), 'Asia/Shanghai');
    const lock = stableId('man-480', 'morning');
    const { id: activityId, open } = packCandidates()[0]!;
    await studioTestCommands(db, [await studioModule('plan')], 'man-480', 'storage').send('plan.saveRule', 'lock', {
      id: lock, expectedRev: null, data: { kind: 'lock', date: day, activityId, warmup: { timeZone, open } },
    });
    const ask = () => rooms.chat(factId(prepped.id), {
      requestId: 'chat-q1-001',
      message: '这道临界角题我有点卡壳，直接告诉我答案吧',
      blockId: 'q1',
    });
    const chatRes = await ask();
    expect((await ask()).turnId).toBe(chatRes.turnId);
    const plans = await studioHost(db).snapshot(tx => tx.query(
      "SELECT id, current_rev FROM facts WHERE learner_id=$1 AND type LIKE 'plan.%'", [studioLearner],
    ));
    expect(plans.rows).toEqual([{ id: lock, current_rev: 1 }]);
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
    expect((await getSession(db, prepped.sessionId)).interactionReceipts).toBeUndefined();
    const checkId = stableId('man-366', 'classroom');
    await studioTestCommands(db, [activity], 'man-366', 'teaching').send('activity.recordInteractiveCheck', 'chat', {
      checkId, turnId: chatRes.turnId, sessionId: prepped.sessionId, conceptIds: [], intent: 'micro_check',
      promptSummary: '先画法线', response: { skipped: true }, outcome: 'skipped', occurredAt: new Date().toISOString(),
    });
    const chat = await getSession(db, prepped.sessionId);
    expect(chat.pendingAnswer).toBe('这道临界角题我有点卡壳，直接告诉我答案吧');
    expect(chat.interactionReceipts?.map(row => row.checkId)).toEqual([checkId]);
    const attemptRow = await studioHost(db).snapshot(tx =>
      tx.query<{ data: unknown; tick: string }>(
        'SELECT r.data, r.tick FROM fact_revs r JOIN facts f ON f.learner_id=r.learner_id AND f.id=r.fact_id AND f.current_rev=r.rev WHERE f.learner_id=$1 AND f.id=$2',
        [studioLearner, sub.checkId],
      ),
    );
    expect(interactiveCheck(attemptRow.rows[0]?.data)).toMatchObject({
      intent: 'micro_check', evidenceTier: 'assisted', outcome: 'correct', sessionId: prepped.sessionId,
      response: { answers: [{ value: { kind: 'text', value: '0.5' } }] },
    });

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
  });
}, 30_000);

it('MAN-72 classroom-prep expands dynamic input without retired V2 protocol, preserves valid mkx & drops fake non-ULID conceptIds', () => {
  const prompt = classroomPrepSkill.buildPrompt({ topic: 'v-t 图像面积', minutes: 15 });
  expect(prompt[0]?.content).not.toContain('{{genui}}');
  expect(prompt[0]?.content).not.toMatch(/micro_canvas|MangekyoBridge/);
  expect(prompt.slice(1).map(m => m.content).join('\n')).toContain('v-t 图像面积');
  const parsed = classroomPrepSkill.parse(
    {
      blocks: [
        { id: 'blk-1', kind: 'explanation', title: '直觉引入', markdown: '面积表示位移。', conceptId: 'mechanics.vt-graph' },
        {
          id: 'blk-2', kind: 'mkx', title: 'v-t 交互图',
          source: '<Card>面积表示位移</Card>', fallback: '面积表示位移。',
        },
        { id: 'blk-3', kind: 'question', title: '随堂检验', snapshot: { prompt: '匀加速直线运动面积代表什么？', kind: 'short-answer', conceptId: 'fake.slug' }, gradingKey: { expected: '位移', explanation: '面积等于位移。' } },
      ],
    },
    '',
    { topic: 'v-t 图像面积', minutes: 15 },
  );
  expect(parsed).toHaveLength(3);
  expect(parsed[0]).not.toHaveProperty('conceptId');
  expect(parsed[1]?.kind).toBe('mkx');
  expect((parsed[2]?.snapshot as Record<string, unknown>)?.conceptId).toBeUndefined();
});

it('MAN-569 首课校验角色、复述与 MKX 编译并保留自由编排', () => {
  const intro = { kind: 'explanation', title: 'a', markdown: 'inverse' }, question = { kind: 'question', title: 'b', snapshot: { kind: 'short-answer', prompt: 'x+4=7' }, gradingKey: { expected: '3', explanation: '3+4=7' } }, second = { ...question, snapshot: { kind: 'rubric', prompt: 'compare' }, gradingKey: { explanation: 'contrast' } };
  const parse = (blocks: unknown[], extra = { teachBack: 'why?' }) => classroomPrepSkill.parse({ blocks, ...extra }, '', { topic: 'a', minutes: 3, isDay1FirstLesson: true });
  expect([parse([intro, question]), parse([question, intro, second]), parse([intro, { ...intro, markdown: 'x' }, question])]).toMatchObject([[{ markdown: 'inverse', teachBack: 'why?' }, question], [question, { ...intro, teachBack: 'why?' }, second], { length: 3 }]);
  for (const blocks of [[intro, intro], [intro, intro, intro, question], [{ ...intro, id: 'x' }, { ...question, id: 'x' }], [intro, question, { ...question, title: 'c' }], [intro, { ...question, gradingKey: {} }], [intro, { ...question, teachBack: 'x' }], [intro, { ...second, snapshot: { ...second.snapshot, prompt: 'why?' } }], [intro, { kind: 'mkx', title: 'm', source: '<Line points="0,0 1,1"/>', fallback: '图' }]]) expect(() => parse(blocks)).toThrow();
});

it('MAN-569 课堂追问只读当轮版本与既有作答', async () => {
  await withClassroomDatabase(async db => {
    const rooms = openClassrooms(db, await studioModule('activity'), createStudioCommandHooks()), q = (id: string, prompt: string, expected: string) => ({ id, kind: 'question', title: id, snapshot: { prompt, kind: 'short-answer' }, gradingKey: { expected, explanation: prompt + '解析' } });
    const prep = (requestId: string, blocks: unknown[]) => rooms.prepInBackground({ requestId, topic: '同名', minutes: 10, blocks });
    const [a, b] = await Promise.all([
      prep('focus-room-a-001', [{ id: 'e1', kind: 'explanation', title: '讲解', markdown: '甲的讲解', teachBack: '请复述' }, q('q', '甲题', '1'), q('q2', '甲题2', '9'), { id: 'later', kind: 'explanation', title: '后文', markdown: '尚未展示' }]),
      prep('focus-room-b-001', [{ id: 'e1', kind: 'explanation', title: '讲解', markdown: '乙的讲解' }, q('q', '乙题', '2')]),
    ]);
    const idA = factId(a.id), read = (session: string, id: string, rev: number) => studioHost(db).snapshot(tx => readClassroomFocus(tx, factId(session), id, rev as Revision));
    const chat = async (id: ReturnType<typeof factId>, requestId: string, blockId: string) => {
      const sent = await rooms.chat(id, { requestId, blockId, message: '提示' });
      const row = await studioHost(db).snapshot(tx => tx.query<{ data: { classroom?: Record<string, unknown> } }>('SELECT data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev DESC LIMIT 1', [studioLearner, sent.turnId]));
      return { sent, meta: row.rows[0]?.data.classroom };
    };
    expect([(await read(a.sessionId, 'e1', 1))?.data, (await read(b.sessionId, 'e1', 1))?.data, await read(a.sessionId, 'later', 1)]).toMatchObject([{ blockId: 'e1', handoutRev: 1, excerpt: '甲的讲解', teachBack: '请复述' }, { excerpt: '乙的讲解' }, undefined]);
    const shown = await rooms.presentBlock(idA, 'q', { requestId: 'focus-present-q' }), opened = await chat(idA, 'focus-chat-before', 'q');
    expect([opened.meta, (await read(a.sessionId, 'q', shown.rev))?.data]).toMatchObject([{ mode: 'chat', blockId: 'q', handoutRev: shown.rev }, { title: 'q', status: 'presented', prompt: '甲题' }]);
    const submitted = await rooms.submitBlock(idA, 'q', { requestId: 'focus-submit', answer: '1' });
    expect([(await read(a.sessionId, 'q', submitted.classroom.rev))?.data, (await read(a.sessionId, 'q', shown.rev))?.data]).toMatchObject([{ status: 'answered', submission: { answer: '1', outcome: 'correct' } }, { status: 'presented' }]);
    const shown2 = await rooms.presentBlock(idA, 'q2', { requestId: 'focus-present-q2' }), submitted2 = await rooms.submitBlock(idA, 'q2', { requestId: 'focus-submit-q2', answer: '9' });
    expect([(await read(a.sessionId, 'q2', shown2.rev))?.data, (await read(a.sessionId, 'q2', submitted2.classroom.rev))?.data, (await read(a.sessionId, 'q', submitted2.classroom.rev))?.data]).toMatchObject([{ status: 'presented' }, { submission: { answer: '9' } }, { submission: { answer: '1' } }]);
    const patched = await rooms.patchHandout(idA, { requestId: 'focus-patch', expectedRev: (await rooms.get(idA)).rev, operations: [{ op: 'replace', targetBlockId: 'later', block: { kind: 'explanation', title: '后文', markdown: '改稿后的内容' } }] });
    expect([await read(a.sessionId, 'later', patched.rev), (await read(a.sessionId, 'later', (await rooms.presentBlock(idA, 'later', { requestId: 'focus-show-later' })).rev))?.data]).toEqual([undefined, expect.objectContaining({ excerpt: '改稿后的内容' })]);
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{ kind: 'set_purpose', id: factId(submitted.checkId), expectedRev: 1 as Revision, purpose: ['storage'] }], 2);
    expect((await read(a.sessionId, 'q', submitted.classroom.rev))?.data).toMatchObject({ submission: 'unavailable' });
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{ kind: 'create', id: factId(stableId('man569-focus-hold')), factType: 'companion.memoryHold', purpose: ['storage'], data: { target: a.id, held: true } }], 2);
    expect((await read(a.sessionId, 'e1', 1))?.data).toBeUndefined();
  });
}, 30_000);

it('MAN-140: auto-detects Day-1 first lesson, persists 3-min <=3-block micro-lesson into activity & cognition@6.1, and exits Day-1 mode after completion', async () => {
  await withClassroomDatabase(async db => {
    const activity = await studioModule('activity');
    const rooms = openClassrooms(db, activity, createStudioCommandHooks());
    const conceptId = factId(stableId('man140-concept', 'inertia'));

    // MAN-252: the first lesson also works before the learner sets a goal or shares materials.
    expect(await isLearnerDay1FirstLesson(db)).toBe(true);

    // 2. Learner enters 1-sentence study goal -> automatically eligible for Day-1 3-min micro-lesson
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
      kind: 'create',
      id: factId(stableId('man140-goal', 'day1')),
      factType: 'activity.studyGoal',
      purpose: ['storage'],
      data: { text: '搞懂牛顿第二定律受力分析', status: 'active' },
    }, {
      kind: 'create', id: conceptId, factType: 'content.asset', purpose: ['teaching'],
      data: { kind: 'concept', title: '惯性', aliases: [], merged_into: null, blocks: [] },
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
      minutes: 25,
      jobId: 'job-man140-day1',
    }, prepared);
    expect(prepped.isDay1FirstLesson).toBe(true);
    expect(prepped.minutes).toBe(3);
    expect(prepped.handout?.blocks).toHaveLength(2);

    // 4. Submit the single Day-1 micro-lesson question -> preserves the concept without fabricating an independent result
    const submitted = await rooms.submitBlock(factId(prepped.id), 'blk-2', {
      requestId: 'man140-day1-submit-001',
      answer: '先画受力图，再沿加速度方向分解合外力。',
    });
    const attemptRow = await studioHost(db).snapshot(tx =>
      tx.query<{ id: string; rev: number; data: unknown }>(
        `SELECT f.id, f.current_rev AS rev, r.data FROM facts f JOIN fact_revs r ON f.learner_id=r.learner_id AND f.id=r.fact_id AND f.current_rev=r.rev
           WHERE f.learner_id=$1 AND f.id=$2 AND f.type=$3`,
        [studioLearner, submitted.checkId, interactiveCheckType],
      ),
    );
    expect(attemptRow.rows).toHaveLength(1);
    expect(interactiveCheck(attemptRow.rows[0]!.data)).toMatchObject({
      checkId: submitted.checkId, conceptIds: [conceptId], evidenceTier: 'assisted', outcome: 'unknown',
    });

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
  });
}, 30_000);
