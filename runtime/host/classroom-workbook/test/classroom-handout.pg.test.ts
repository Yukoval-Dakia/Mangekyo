import { expect, it, vi } from 'vitest';
import {
  ExternalSourceUnconfirmedError, factId, listEffectRows, listWorkRows, type Revision,
  blockWorkForSlot, ExternalSourceUncheckedError, openDurableJobs,
} from '@mangekyo/kernel/host-api';
import { buildSubQuestionAsset } from '@mangekyo/module-content/views/asset-contract';
import { acknowledgeStartedWork, relayPending, type WorkDeliveryLane } from '../../../../kernel/src/work/index.ts';
import { responseFrame, sseResponse, toolCall } from '../../../../executors/teaching/test/chat.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { learningPythonReadLabel } from '@mangekyo/teaching/question-read-receipts';
import { presentationTool } from '@mangekyo/teaching/workspace-tools';
import { presentationCatalog } from '../../../../surfaces/shared/presentation/index.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { selectedSource } from '../../companion/test/fixtures/selected-source.ts';
import {
  localTeachingModel, lockedWrite, questionAssessmentContract, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { classroomFixture, explain, withClassroom } from './classroom-fixture.ts';
import { externalSourceRecipient } from '../../core/external-source-host.ts';
import { externalTeachingRecipients } from '../../core/settings.ts';
import { openStudio, getSession } from '../../companion/sessions.ts';
import { prepareSessionEvents } from '../../companion/stream.ts';
import { teach } from '../../companion/teach.ts';
import { readCognitionEvents, saveVerifiedQuestion, verifyQuestion } from './workbook-evidence.ts';
import { allowedConcepts } from '../../knowledge/classroom-concepts.ts';
import { testDatabaseUrl } from '../../../../kernel/test/learner-database.ts';
import { classroomPaperId } from '@mangekyo/module-activity/views/classroom-handout';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { tomorrowWarmupDay } from '@mangekyo/module-plan/views/today-extras';
import { packCandidates } from '@mangekyo/module-plan/views/offline-pack';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import {
  learningToolsMethod, slotType, stableId, studioHost, studioLearner, studioModule, teachingRead,
} from '../../core/identity.ts';
import { studioTestCommands } from '../../companion/test/modules.ts';
import {
  CLASSROOM_PREP_CONTEXT_LABEL, classroomPrepSkill, isLearnerDay1FirstLesson, prepareClassroomHandout,
} from '../../knowledge/classroom-prep.ts';
import { prepareLesson } from '../classroom-start.ts';
import { executeEditHandoutBlocksTool, openClassrooms } from '../classroom.ts';
import { readClassroomFocus } from '../classroom-focus.ts';
import { hasUnansweredClassroomQuestion, sealedAssessment } from '../sealed-practice.ts';

const sampleArtifactView = {
  version: 2, id: 'optics_cls_1', revision: 'r1', title: '全反射光路实验',
  fallback: '入射角超过临界角时折射光消失，发生全反射。',
  sections: [{ id: 's1', title: '光路', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: '拖动入射角观察。' }] }],
};
type Db = Parameters<typeof openClassrooms>[0];
const lesson = (run: Parameters<typeof withClassroom>[0]) => withClassroom(run, Boolean(testDatabaseUrl));

async function currentFact(db: Db, id: string) {
  const { rows } = await studioHost(db).snapshot(tx => tx.query<{
    type: string; tick: string; data: Record<string, unknown>;
  }>(
    'SELECT f.type, r.tick, r.data FROM facts f JOIN fact_revs r ON f.learner_id=r.learner_id'
      + ' AND f.id=r.fact_id AND f.current_rev=r.rev WHERE f.learner_id=$1 AND f.id=$2',
    [studioLearner, id],
  ));
  expect(rows, id).toHaveLength(1);
  return rows[0]!;
}

const optics = {
  kind: 'question', title: '临界角计算', snapshot: { prompt: 'n=2 时 sin C 等于多少？', kind: 'short-answer' },
  gradingKey: { expected: '0.5', explanation: 'sin C = 1/n = 0.5。' },
};
const question = {
  kind: 'question', title: 'q', snapshot: { prompt: '1+1', kind: 'short-answer' }, gradingKey: { expected: '2' },
};
const holdFact = (id: ReturnType<typeof factId>, target: string) => ({
  kind: 'create' as const, id, factType: 'companion.memoryHold', purpose: ['storage'], data: { target, held: true },
});

it('MAN-672 · 仅存储或暂缓的材料不能经概念依据进入课堂，解缓后也不补记证据', () =>
  lesson(async ({ db, rooms, write }) => {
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
      holdFact(hold, targets[1]!),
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
  }));

it('MAN-672 · 课堂按真实概念取证，撤回或暂缓后不可再用', () =>
  lesson(async ({ db, rooms, write }) => {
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
    await write([holdFact(factId(stableId('s3-hold')), a), { kind: 'retract', id: b, expectedRev: 1 as Revision }], 2);
    const unlinked = await rooms.submitBlock(room.id, 'r', { requestId: 'unlinked-s3', answer: '1' });
    expect(unlinked.classroom.handout?.blocks[2]).toMatchObject({ snapshot: { conceptIds: [] } });
    expect(await readCognitionEvents(db)).toEqual([]);
  }), 30_000);

it('课堂只读 V2 块贯穿编排、作答、收录与归档', () =>
  lesson(async ({ db, rooms, textbook }) => {
    const prepped = await rooms.prepInBackground({
      requestId: 'prep-cls-e2e-001', topic: '光的全反射与临界角', minutes: 20, jobId: 'job-prep-001',
      blocks: [
        { id: 'b1', kind: 'explanation', title: '直觉画面', markdown: '光从光密介质射向光疏介质时折射角大于入射角。' },
        { ...optics, id: 'b2' },
        { id: 'b3', kind: 'artifact', title: '全反射交互图', view: sampleArtifactView },
      ],
    });
    expect(prepped).toMatchObject({ version: 2, handout: { preparedByJobId: 'job-prep-001' } });
    expect(prepped.handout?.blocks).toHaveLength(3);
    expect((await rooms.listActive()).items.some(i => i.id === prepped.id && i.handoutReady === true)).toBe(true);
    expect(await getSession(db, prepped.sessionId)).toMatchObject({ status: 'ready', turns: [] });

    const edit = (operations: readonly object[], summary?: string) =>
      executeEditHandoutBlocksTool(db, prepped.sessionId, { operations, summary });
    const insert = {
      op: 'insert', afterBlockId: 'b3', block: explain('b4', '光疏到光密不会发生全反射。', '反例'),
    };
    expect(JSON.parse(await edit([insert], '补充常见反例'))).toMatchObject({ ok: true, changedBlockIds: ['b4'] });
    const next = { tool: 'find_tools', args: { query: 'edit_handout_blocks' } };
    const missing = { op: 'delete', targetBlockId: 'private-probe' };
    for (const [operations, code, secret] of [
      [[{ op: 'delete', targetBlockId: 'b1' }], 'access_revoked', prepped.handout!.blocks[0]!.title],
      [[missing], 'not_found'], [[{ op: 'insert' }], 'invalid_args'], [Array(9).fill(missing), 'limit_exceeded'],
    ] as const) {
      const result = await edit(operations);
      expect(result, code).not.toContain(secret ?? missing.targetBlockId);
      const error = JSON.parse(result);
      expect(error).toMatchObject({ ok: false, code, next, field: 'operations' });
      expect([...error.message].length).toBeLessThanOrEqual(60);
      if (code === 'not_found') expect(error.candidates).toEqual([]);
    }
    await expect(rooms.patchHandout(factId(prepped.id), {
      requestId: 'bad-patch-0001', operations: [{ op: 'insert' }],
    })).rejects.toMatchObject({ status: 400 });

    const submitted = await rooms.submitBlock(factId(prepped.id), 'b2', { requestId: 'sub-b2-0001', answer: '0.5' });
    const qBlock = submitted.classroom.handout?.blocks.find(b => b.id === 'b2');
    expect(qBlock).toMatchObject({ kind: 'question', status: 'answered', answerState: { result: 'correct' } });
    expect((await currentFact(db, submitted.checkId)).type).toBe(interactiveCheckType);
    const wbRows = await db.query(
      "SELECT 1 FROM facts WHERE type IN ('activity.workbookAttempt','activity.workbookPaper')",
    );
    expect(wbRows.rows).toEqual([]);
    await expect(rooms.updateBlockState(factId(prepped.id), 'b3', {
      requestId: 'state-b3-0001', patch: { theta: 30, revealed: true },
    })).rejects.toMatchObject({ status: 409 });

    await rooms.presentBlock(factId(prepped.id), 'b3', { requestId: 'present-b3-0001' });
    const distilled = await rooms.distillBlock(factId(prepped.id), 'b3', { requestId: 'distill-b3-0001' }, textbook);
    expect(distilled.href).toContain('/textbooks/page#textbook=');
    const tbPage = await textbook.get({ learner: studioLearner, id: distilled.pageId, purpose: 'storage' });
    expect(tbPage.kind).toBe('textbook');
    const tbBody = tbPage.kind === 'textbook' ? tbPage.blocks[0]?.body : undefined;
    expect(tbBody).toMatchObject({ kind: 'interaction', view: sampleArtifactView });
    expect(tbBody).not.toHaveProperty('bridgeState');

    const latest = await rooms.get(factId(prepped.id));
    const archived = await rooms.mutate(prepped.id, 'archive', { requestId: 'arch-0001', expectedRev: latest.rev });
    expect(archived.status).toBe('archived');
    expect(archived.handout?.archivedSnapshot).toBeDefined();
    await expect(rooms.updateBlockState(factId(prepped.id), 'b3', {
      requestId: 'state-after-arch', patch: { theta: 60 },
    })).rejects.toMatchObject({ status: 409 });
  }), 30_000);

it('课堂讲解推进与冻结、未答题防剧透、受助见证顺序及会话定位', () =>
  lesson(async ({ db, activity, rooms }) => {
    const bankQuestionId = factId(stableId('iqdb-q', 'total-reflection-01'));

    const prepped = await rooms.prepInBackground({
      requestId: 'prep-cls-p0-001', topic: '全反射与临界角判定', minutes: 15, jobId: 'job-prep-p0',
      blocks: [
        { id: 'e1', kind: 'explanation', title: '直觉引入', markdown: '从水下往上看水面。' },
        { id: 'e2', kind: 'explanation', title: '折射定律推导', markdown: 'n1 sin theta1 = n2 sin theta2。' },
        { ...optics, id: 'q1', title: '临界角检验', questionRef: { id: bankQuestionId, rev: 1, source: 'iqdb' } },
        { id: 'e3', kind: 'explanation', title: '工程应用', markdown: '光纤传导依赖全反射。' },
      ],
    });
    expect(await rooms.get(factId(prepped.sessionId))).toMatchObject({ id: prepped.id, sessionId: prepped.sessionId });
    expect(prepped.handout?.blocks.find(b => b.id === 'e2')?.status).toBe('unpresented');
    const presentExplanation = (requestId: string, expectedRev: number) => rooms.patchHandout(factId(prepped.id), {
      requestId, expectedRev, operations: [{ op: 'present', targetBlockId: 'e2' }],
    });
    const presented = await presentExplanation('present-e2-001', prepped.rev);
    expect(presented.changedBlockIds).toEqual(['e2']);
    const e2 = presented.handout?.blocks.find(b => b.id === 'e2');
    expect(e2?.status).toBe('presented');
    expect(e2?.frozenAtRev).toBeGreaterThan(1);
    expect(presented.steps.find(s => s.id === 'e2')?.status).toBe('active');
    const revBeforeIdem = presented.handout!.rev;
    const idem = await presentExplanation('present-e2-idem', presented.rev);
    expect(idem.changedBlockIds).toEqual([]);
    expect(idem.handout?.rev).toBe(revBeforeIdem);
    const blockedAi = JSON.parse(await executeEditHandoutBlocksTool(db, prepped.sessionId, {
      operations: [{
        op: 'replace', targetBlockId: 'e2', block: { kind: 'explanation', title: '篡改', markdown: 'x' },
      }],
    }));
    expect(blockedAi).toMatchObject({ ok: false, code: 'access_revoked', next: { tool: 'find_tools' } });
    const presentedE3 = await rooms.presentBlock(factId(prepped.id), 'e3', { requestId: 'present-e3-001' });
    expect(presentedE3.handout?.blocks.find(b => b.id === 'e3')?.status).toBe('presented');
    const activeItem = (await rooms.listActive()).items.find(item => item.id === prepped.id);
    expect(activeItem).toMatchObject({ handoutReady: true, blockCount: 4, completedBlocks: 2, minutes: 15 });
    const paperId = classroomPaperId(factId(prepped.id), 'q1');
    const assertSealed = (sealed: boolean) => studioHost(db).snapshot(async tx => {
      const refs = { room: prepped.id, session: prepped.sessionId, question: bankQuestionId, paper: paperId };
      for (const [kind, ref] of Object.entries(refs)) {
        expect(await sealedAssessment(tx, [ref]), kind).toBe(sealed);
      }
      expect(await hasUnansweredClassroomQuestion(tx, ['q1'])).toBe(sealed);
    });
    await assertSealed(true);
    const { day, timeZone } = tomorrowWarmupDay(new Date().toISOString(), 'Asia/Shanghai');
    const lock = stableId('man-480', 'morning');
    const { id: activityId, open } = packCandidates()[0]!;
    await studioTestCommands(db, [await studioModule('plan')], 'man-480', 'storage').send('plan.saveRule', 'lock', {
      id: lock, expectedRev: null, data: { kind: 'lock', date: day, activityId, warmup: { timeZone, open } },
    });
    const ask = () => rooms.chat(factId(prepped.id), {
      requestId: 'chat-q1-001', message: '这道临界角题我有点卡壳，直接告诉我答案吧', blockId: 'q1',
    });
    const chatRes = await ask();
    expect((await ask()).turnId).toBe(chatRes.turnId);
    const plans = await studioHost(db).snapshot(tx => tx.query(
      "SELECT id, current_rev FROM facts WHERE learner_id=$1 AND type LIKE 'plan.%'", [studioLearner],
    ));
    expect(plans.rows).toEqual([{ id: lock, current_rev: 1 }]);
    const qAfterChat = chatRes.classroom.handout?.blocks.find(b => b.id === 'q1');
    expect(qAfterChat).toMatchObject({ kind: 'question', helpExposed: true });
    const prompt = String((await currentFact(db, chatRes.turnId)).data.answer);
    // 未作答块必须进入保护范围，不能把可编辑块清单中的同一题误当作保护依据。
    const mentions = prompt.split('q1:临界角检验').length - 1;
    expect(mentions).toBe(qAfterChat?.status === 'unpresented' ? 2 : 1);
    expect(prompt).not.toContain(optics.gradingKey.expected);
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
    const attempt = await currentFact(db, sub.checkId);
    expect(interactiveCheck(attempt.data)).toMatchObject({
      intent: 'micro_check', evidenceTier: 'assisted', outcome: 'correct', sessionId: prepped.sessionId,
      response: { answers: [{ value: { kind: 'text', value: '0.5' } }] },
    });
    const exposureRows = await studioHost(db).snapshot(tx =>
      tx.query<{ id: string; tick: string; data: { mount?: { activityId?: string } } }>(
        'SELECT f.id, r.tick, r.data FROM facts f JOIN fact_revs r ON f.learner_id=r.learner_id'
          + ' AND f.id=r.fact_id AND f.current_rev=r.rev WHERE f.learner_id=$1 AND f.type=$2',
        [studioLearner, helpExposureType],
      ),
    );
    const matchedExposure = exposureRows.rows.find(row => row.data?.mount?.activityId === paperId);
    expect(matchedExposure).toBeDefined();
    expect(BigInt(matchedExposure!.tick)).toBeLessThan(BigInt(attempt.tick));
    await assertSealed(false);
  }), 30_000);

it('MAN-72 备课展开动态输入，保留可编译 MKX，过滤伪概念与退役协议', () => {
  const prompt = classroomPrepSkill.buildPrompt({ topic: 'v-t 图像面积', minutes: 15 });
  expect(prompt[0]?.content).not.toContain('{{genui}}');
  expect(prompt[0]?.content).not.toMatch(/micro_canvas|MangekyoBridge/);
  expect(prompt.slice(1).map(m => m.content).join('\n')).toContain('v-t 图像面积');
  const parsed = classroomPrepSkill.parse({ blocks: [
    { id: 'blk-1', kind: 'explanation', title: '直觉引入', markdown: '面积表示位移。',
      conceptId: 'mechanics.vt-graph' },
    { id: 'blk-2', kind: 'mkx', title: 'v-t 交互图',
      source: '<Card>面积表示位移</Card>', fallback: '面积表示位移。' },
    { id: 'blk-3', kind: 'question', title: '随堂检验',
      snapshot: { prompt: '匀加速直线运动面积代表什么？', kind: 'short-answer', conceptId: 'fake.slug' },
      gradingKey: { expected: '位移', explanation: '面积等于位移。' } },
  ] }, '', { topic: 'v-t 图像面积', minutes: 15 });
  expect(parsed).toHaveLength(3);
  expect(parsed[0]).not.toHaveProperty('conceptId');
  expect(parsed[1]?.kind).toBe('mkx');
  expect((parsed[2]?.snapshot as Record<string, unknown>)?.conceptId).toBeUndefined();
});

const intro = { kind: 'explanation', title: 'a', markdown: 'inverse' };
const shortAnswer = (title: string, prompt: string, expected: string, explanation = prompt + '解析') => ({
  kind: 'question', title, snapshot: { kind: 'short-answer', prompt }, gradingKey: { expected, explanation },
});
const testQuestion = shortAnswer('b', 'x+4=7', '3', '3+4=7');
const contrast = {
  ...testQuestion, snapshot: { kind: 'rubric', prompt: 'compare' }, gradingKey: { explanation: 'contrast' },
};
const firstLesson = (blocks: unknown[]) => classroomPrepSkill.parse(
  { blocks, teachBack: 'why?' }, '', { topic: 'a', minutes: 3, isDay1FirstLesson: true },
);

it('MAN-569 首课允许自由编排，复述只落在讲解块', () => {
  const taught = { ...intro, teachBack: 'why?' };
  expect(firstLesson([intro, testQuestion])).toMatchObject([taught, testQuestion]);
  expect(firstLesson([testQuestion, intro, contrast])).toMatchObject([testQuestion, taught, contrast]);
  expect(firstLesson([intro, { ...intro, markdown: 'x' }, testQuestion])).toHaveLength(3);
});

it.each([
  ['缺提问', [intro, intro]],
  ['块数超限', [intro, intro, intro, testQuestion]],
  ['重复编号', [{ ...intro, id: 'x' }, { ...testQuestion, id: 'x' }]],
  ['重复提问', [intro, testQuestion, { ...testQuestion, title: 'c' }]],
  ['缺判分依据', [intro, { ...testQuestion, gradingKey: {} }]],
  ['问题附带复述', [intro, { ...testQuestion, teachBack: 'x' }]],
  ['复述与题干相同', [intro, { ...contrast, snapshot: { ...contrast.snapshot, prompt: 'why?' } }]],
  ['非法 MKX', [intro, { kind: 'mkx', title: 'm', source: '<Line points="0,0 1,1"/>', fallback: '图' }]],
] as const)('MAN-569 首课拒绝%s', (_, blocks) => {
  expect(() => firstLesson([...blocks])).toThrow();
});

it('MAN-569 课堂追问只读当轮版本与既有作答', () =>
  lesson(async ({ db, rooms, write }) => {
    const q = (id: string, prompt: string, answer: string) => ({ id, ...shortAnswer(id, prompt, answer) });
    const prep = (requestId: string, blocks: unknown[]) =>
      rooms.prepInBackground({ requestId, topic: '同名', minutes: 10, blocks });
    const [a, b] = await Promise.all([
      prep('focus-room-a-001', [
        { ...explain('e1', '甲的讲解', '讲解'), teachBack: '请复述' },
        q('q', '甲题', '1'), q('q2', '甲题2', '9'), explain('later', '尚未展示', '后文'),
      ]),
      prep('focus-room-b-001', [explain('e1', '乙的讲解', '讲解'), q('q', '乙题', '2')]),
    ]);
    const read = (id: string, rev: number, session = a.sessionId) =>
      studioHost(db).snapshot(tx => readClassroomFocus(tx, factId(session), id, rev as Revision));
    expect((await read('e1', 1))?.data).toMatchObject({
      blockId: 'e1', handoutRev: 1, excerpt: '甲的讲解', teachBack: '请复述',
    });
    expect((await read('e1', 1, b.sessionId))?.data).toMatchObject({ excerpt: '乙的讲解' });
    expect(await read('later', 1)).toBeUndefined();
    const submit = async (blockId: string, answer: string) => {
      const { rev } = await rooms.presentBlock(a.id, blockId, { requestId: 'focus-present-' + blockId });
      if (blockId === 'q') {
        const chat = await rooms.chat(a.id, { requestId: 'focus-chat-before', blockId, message: '提示' });
        expect((await currentFact(db, chat.turnId)).data.classroom).toMatchObject({
          mode: 'chat', blockId, handoutRev: rev,
        });
        expect((await read(blockId, rev))?.data).toMatchObject({ title: 'q', status: 'presented', prompt: '甲题' });
      }
      const result = await rooms.submitBlock(a.id, blockId, { requestId: 'focus-submit-' + blockId, answer });
      expect((await read(blockId, rev))?.data).toMatchObject({ status: 'presented' });
      expect((await read(blockId, result.classroom.rev))?.data).toMatchObject({
        status: 'answered', submission: { answer, outcome: 'correct' },
      });
      return result;
    };
    const { classroom, checkId } = await submit('q', '1');
    const second = await submit('q2', '9');
    expect((await read('q', second.classroom.rev))?.data).toMatchObject({ submission: { answer: '1' } });
    const patched = await rooms.patchHandout(a.id, {
      requestId: 'focus-patch', expectedRev: (await rooms.get(a.id)).rev,
      operations: [{ op: 'replace', targetBlockId: 'later', block: explain('later', '改稿后的内容', '后文') }],
    });
    expect(await read('later', patched.rev)).toBeUndefined();
    const shown = await rooms.presentBlock(a.id, 'later', { requestId: 'focus-show-later' });
    expect((await read('later', shown.rev))?.data).toMatchObject({ excerpt: '改稿后的内容' });
    await write([{ kind: 'set_purpose', id: factId(checkId), expectedRev: 1 as Revision, purpose: ['storage'] }], 2);
    expect((await read('q', classroom.rev))?.data).toMatchObject({ submission: 'unavailable' });
    await write([holdFact(factId(stableId('man569-focus-hold')), a.id)], 3);
    expect(await read('e1', 1)).toBeUndefined();
  }), 30_000);

it('MAN-140 自动识别三分钟首课，保存受助作答，归档后退出首课模式', () =>
  lesson(async ({ db, rooms, write }) => {
    const conceptId = factId(stableId('man140-concept', 'inertia'));

    expect(await isLearnerDay1FirstLesson(db)).toBe(true);
    await write([
      { kind: 'create', id: factId(stableId('man140-goal', 'day1')), factType: 'activity.studyGoal',
        purpose: ['storage'], data: { text: '搞懂牛顿第二定律受力分析', status: 'active' } },
      { kind: 'create', id: conceptId, factType: 'content.asset', purpose: ['teaching'],
        data: { kind: 'concept', title: '惯性', aliases: [], merged_into: null, blocks: [] } },
    ], 1);
    expect(await isLearnerDay1FirstLesson(db)).toBe(true);
    const prepared = await prepareClassroomHandout(
      { topic: '牛顿第二定律受力分析', minutes: 25, conceptId }, { db, loadProvider: async () => null },
    );
    expect(prepared).toMatchObject({ isDay1FirstLesson: true, targetMinutes: 3 });
    expect(prepared.blocks.length).toBeLessThanOrEqual(3);
    expect(prepared.blocks.map(b => b.kind)).toEqual(['explanation', 'question']);
    const prepped = await rooms.prepInBackground({
      requestId: 'man140-day1-micro-001', topic: '牛顿第二定律受力分析', minutes: 25,
      jobId: 'job-man140-day1',
    }, prepared);
    expect(prepped).toMatchObject({ isDay1FirstLesson: true, minutes: 3 });
    expect(prepped.handout?.blocks).toHaveLength(2);
    const submitted = await rooms.submitBlock(factId(prepped.id), 'blk-2', {
      requestId: 'man140-day1-submit-001', answer: '先画受力图，再沿加速度方向分解合外力。',
    });
    const attempt = await currentFact(db, submitted.checkId);
    expect(attempt.type).toBe(interactiveCheckType);
    expect(interactiveCheck(attempt.data)).toMatchObject({
      checkId: submitted.checkId, conceptIds: [conceptId], evidenceTier: 'assisted', outcome: 'unknown',
    });
    const latest = await rooms.get(factId(prepped.id));
    await rooms.mutate(factId(prepped.id), 'archive', { requestId: 'man140-day1-arch-001', expectedRev: latest.rev });
    expect(await isLearnerDay1FirstLesson(db)).toBe(false);
    const nextLesson = await prepareClassroomHandout(
      { topic: '能量守恒与功能关系', minutes: 20 }, { db, loadProvider: async () => null },
    );
    expect(nextLesson.isDay1FirstLesson).toBeUndefined();
    expect(nextLesson.blocks).toHaveLength(3);
  }), 30_000);

const sseReply = (delta: Record<string, unknown>, model: string, reason: string) =>
  sseResponse(responseFrame(delta, model, reason) + 'data: [DONE]\n\n');
const m630Lesson = JSON.stringify({
  teachBack: '口述要点',
  blocks: [
    { id: 'b1', kind: 'explanation', title: '一', markdown: '首块讲解' },
    { id: 'b2', kind: 'explanation', title: '二', markdown: '次块讲解' },
    { id: 'b3', kind: 'question', title: '三', snapshot: { kind: 'short-answer', prompt: '1+1?' },
      gradingKey: { expected: '2', explanation: '等于二' } },
  ],
});
async function m630Env(
  db: Db, ns: string, model: string, acc: string, title: string,
) {
  const config = openStudioTestConfig(`${ns}-`);
  const { route, configure } = localTeachingModel(model, acc);
  configure(config, title, 'r1', 'provider');
  const { activity, content, write } = await classroomFixture(db);
  const sendContent = studioTestCommands(db, [content], ns, 'storage').send;
  const readEffects = (ownerId: string, label: string) =>
    studioHost(db).snapshot(tx => listEffectRows(tx, { ownerKind: 'session', ownerId, label }));
  return {
    config, route, configure, activity, sendContent, readEffects, write,
    mk: (k: string) => factId(stableId(ns, k)),
  };
}

studioPgTest('MAN-630 课堂按需取证、瘦身挂载、常驻讲义编辑与账户边界', async db => {
  const acc1 = 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7', acc2 = 'c4df7eb1-b223-4bd2-b890-0d06118c7408';
  const { config, route, activity, write, sendContent, readEffects, mk } =
    await m630Env(db, 'm630', 'm-cls', acc1, '课堂');
  const noteId = mk('note'), privId = mk('priv'), heldId = mk('held'), qOk = mk('qok'), qBad = mk('qbad');
  await write([
    ...([
      [noteId, '力学推导秘诀', ['teaching']], [privId, '绝密私有推导秘诀', ['storage']],
      [heldId, '暂缓推导秘诀', ['teaching']],
    ] as const).map(([id, title, purpose]) => ({
      kind: 'create' as const, id, factType: 'content.asset', purpose: [...purpose],
      data: { kind: 'concept', title, aliases: [], merged_into: null, blocks: [] },
    })),
    holdFact(mk('h'), heldId),
  ], 1);
  await saveVerifiedQuestion(db, sendContent, qOk, '求 6×7', { key: 'qok', answer: '42' });
  await sendContent('content.saveQuestion', 'qbad', {
    id: qBad, purpose: 'storage', asset: { ...simpleQuestionAsset('未授题'), ...questionAssessmentContract('99') },
  });
  const capturedTools: { function: { name: string } }[][] = [];
  const toolReplies: Record<string, string> = {};
  let chatRound = 0;
  const actualFetch = globalThis.fetch;
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).startsWith(route.baseUrl)) return actualFetch(url, init);
    const req = JSON.parse(String(init?.body));
    if (!req.tools?.length) return sseReply({ content: m630Lesson }, route.model, 'stop');
    capturedTools.push(req.tools);
    for (const m of req.messages) if (m.role === 'tool') toolReplies[m.tool_call_id] = m.content;
    const step = chatRound++;
    const calls = step === 0 ? [
      { index: 0, ...toolCall('t1', 'find_tools', { query: 'mount_artifact', example: 'stroke' }) },
      { index: 1, ...toolCall('t2', 'search_learning', { query: '推导秘诀' }) },
      { index: 2, ...toolCall('t3', 'open_learning', { refs: [noteId, qOk] }) },
      { index: 3, ...toolCall('t4', 'read_context', { intent: 'tutoring', query: '力学' }) },
      { index: 4, ...toolCall('t5', 'run_sandbox', {
        code: 'print(6*7)', reads: [{ method: 'questions', args: { kc_ids: [noteId] } }],
      }) },
    ] : step === 1 ? [{
      index: 0, ...toolCall('t6', 'edit_handout_blocks', { operations: [
        { op: 'move', targetBlockId: 'b3', afterBlockId: 'b1' },
        { op: 'reorder', blockIds: ['b2', 'b3'] },
        { op: 'insert', afterBlockId: 'b3', questionRef: { id: qOk, rev: 1 } },
      ] }),
    }] : null;
    return sseReply(
      calls ? { tool_calls: calls } : { content: '<Card>核验完成</Card>' },
      route.model, calls ? 'tool_calls' : 'stop',
    );
  });
  try {
    await prepareSessionEvents(db);
    const rooms = (await openStudio(db, activity)).classrooms;
    const readTurnData = async (id: string) => (await currentFact(db, id)).data;
    const first = await rooms.start({ requestId: 'm630-first', topic: '首课', minutes: 10, route });
    const prepped = await rooms.prep({ requestId: 'm630-prep', topic: '力学', minutes: 15, route });
    const room = prepped.mode === 'ready' ? prepped.classroom : undefined;
    for (const sid of [first.sessionId, room!.sessionId]) {
      expect(await readTurnData(sid)).toMatchObject({ learningToolsVersion: 1, workspaceRevision: 'r1' });
    }
    const chat = await rooms.chat(factId(room!.id), { requestId: 'm630-chat', message: '帮我查笔记并插例题' });
    expect((await studioHost(db).snapshot(tx => listWorkRows(tx, { slotKey: chat.turnId })))[0]?.deriver)
      .toBe(learningToolsMethod);
    const lane: WorkDeliveryLane = { deriver: learningToolsMethod };
    await relayPending(db, async (_, intent) => {
      const w = await acknowledgeStartedWork(db, intent, lane);
      if (w) await teach(db, w);
    }, lane);
    const names = capturedTools[0]!.map(t => t.function.name);
    expect(names).toEqual(expect.arrayContaining([
      'search_learning', 'open_learning', 'read_context', 'run_sandbox',
      'find_tools', 'mount_artifact', 'edit_handout_blocks',
    ]));
    for (const ban of [
      'save_page', 'save_belief', 'save_question', 'manage_activity', 'external_source_read', 'query_learner_model',
    ]) expect(names).not.toContain(ban);
    const fullDef = presentationTool(presentationCatalog.schema, presentationCatalog.bindings);
    const slimDef = capturedTools[0]!.find(t => t.function.name === 'mount_artifact');
    expect(Buffer.byteLength(JSON.stringify(fullDef))).toBeGreaterThan(13_000);
    expect(Buffer.byteLength(JSON.stringify(slimDef))).toBeLessThan(3_000);
    expect(JSON.parse(toolReplies.t1!)).toMatchObject({
      ok: true, data: { tool: 'mount_artifact', example: 'stroke' },
    });
    expect(toolReplies.t2).toContain('力学推导秘诀');
    expect(toolReplies.t2).not.toMatch(/绝密私有|暂缓推导/);
    expect(toolReplies.t3).toContain('力学推导秘诀');
    expect(toolReplies.t3).toContain('求 6×7');
    expect(toolReplies.t3).not.toContain('42');
    expect(JSON.parse(toolReplies.t4!)).toMatchObject({ ok: true });
    for (const label of [learningPythonReadLabel, 'tool:run_sandbox']) {
      expect(await readEffects(chat.turnId, label)).toMatchObject([{ state: 'done' }]);
    }
    const t5 = JSON.parse(toolReplies.t5!);
    expect(t5).toMatchObject(t5.ok
      ? { ok: true, data: { text: expect.stringContaining('42') } }
      : { ok: false, code: 'not_found', retryable: false,
          message: expect.stringMatching(/python unavailable|无法启动 Python 沙箱/) });
    if (t5.ok) expect(t5.data).not.toHaveProperty('calcArtifacts');
    expect((await db.query("SELECT 1 FROM facts WHERE type='activity.calcArtifact'")).rows).toEqual([]);
    expect(JSON.parse(toolReplies.t6!)).toMatchObject({ ok: true });
    expect(toolReplies.t6).not.toContain('42');
    const updated = await rooms.get(factId(room!.id));
    expect(updated).toMatchObject({ started: true, completedBlocks: 0 });
    expect(updated.handout?.blocks.map(b => b.id).slice(0, 3)).toEqual(['b1', 'b2', 'b3']);
    expect(updated.handout?.blocks[3]).toMatchObject({
      kind: 'question', questionRef: { id: qOk, rev: 1, source: 'iqdb' },
    });
    expect(updated.handout?.blocks[3]).not.toHaveProperty('gradingKey');
    expect((await getSession(db, room!.sessionId)).turns.at(-1)?.message).toBe('<Card>核验完成</Card>');
    await using http = await startStudioHttp(db, {}, { sessions: { classrooms: rooms } });
    const post = studioJsonApi(http.origin);
    for (const src of ['iqdb', 'inline'] as const) {
      expect((await post('POST', `/api/classrooms/${room!.id}/handout-patch`, {
        requestId: `m630-forge-${src}`,
        operations: [{ op: 'insert', afterBlockId: 'b1', block: {
          kind: 'question', title: '伪造', questionRef: { id: qBad, rev: 1, source: src },
          snapshot: { kind: 'short-answer', prompt: '伪造题干' }, gradingKey: { expected: '假' },
        } }],
      })).status).toBe(400);
    }
    const qParent = mk('qparent'), qSub = mk('qsub');
    await sendContent('content.saveQuestion', 'qparent', { id: qParent, purpose: 'teaching', asset: {
      kind: 'question', title: '共用材料', promptBlockId: 'prompt',
      blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '共用题干材料' } }],
    } });
    await sendContent('content.saveQuestion', 'qsub', { id: qSub, purpose: 'teaching', asset: {
      ...buildSubQuestionAsset({
        learner: studioLearner, parent: { id: qParent, rev: 1 as Revision, accessEpoch: '0' },
        title: '子题', prompt: '求值', answer: '7',
      }), ...questionAssessmentContract('7'),
    } });
    await verifyQuestion(db, qSub, '7');
    const tracked: { id: string }[] = [];
    const edit = (args: Record<string, unknown>, opts?: Parameters<typeof executeEditHandoutBlocksTool>[3]) =>
      executeEditHandoutBlocksTool(db, room!.sessionId, args, opts).then(r => JSON.parse(r));
    expect(await edit(
      { operations: [{ op: 'insert', afterBlockId: 'b1', questionRef: { id: qSub, rev: 1 } }] },
      { requestId: 'm630-sub', track: w => tracked.push(w) },
    )).toMatchObject({ ok: true });
    expect(tracked.map(w => w.id)).toEqual(expect.arrayContaining([qSub, qParent]));
    for (const [args, code] of [
      [{ operations: [{ op: 'present', targetBlockId: 'b2' }] }, 'invalid_args'],
      [{ operations: Array.from({ length: 9 }, () => ({ op: 'skip', targetBlockId: 'b2' })) }, 'limit_exceeded'],
      [{ expectedRev: 99, operations: [{ op: 'skip', targetBlockId: 'b2' }] }, 'version_conflict'],
      [{ operations: [{ op: 'insert', afterBlockId: 'b1', questionRef: { id: qBad, rev: 1 } }] }, 'access_revoked'],
      [{ operations: [{ op: 'insert', afterBlockId: 'b1', questionRef: { id: qOk, rev: 9 } }] }, 'basis_stale'],
    ] as [Record<string, unknown>, string][]) expect(await edit(args)).toMatchObject({ ok: false, code });
    const replayOps = { operations: [{ op: 'skip', targetBlockId: 'b2' }] }, repOpt = { requestId: 'm630-rep' };
    for (const [args, expected] of [
      [replayOps, { ok: true }], [replayOps, { ok: true, replayed: true }],
      [{ operations: [{ op: 'delete', targetBlockId: 'b3' }] }, { ok: false, code: 'version_conflict' }],
    ] as const) expect(await edit(args, repOpt)).toMatchObject(expected);
    const holdRoom = mk('hold-room');
    await write([holdFact(holdRoom, room!.id)], 2);
    expect(await edit(replayOps, repOpt)).toMatchObject({ ok: false, code: 'access_revoked' });
    await write([{ kind: 'retract', id: holdRoom, expectedRev: 1 as Revision }], 3);
    const curRev = (await rooms.get(factId(room!.id))).rev as Revision;
    await write([{ kind: 'retract', id: factId(room!.id), expectedRev: curRev }], 4);
    expect(await edit({ operations: [{ op: 'skip', targetBlockId: 'b3' }] }))
      .toMatchObject({ ok: false, code: 'not_found' });
    const unauth = await rooms.start({ requestId: 'm630-unauth', topic: '无授权', minutes: 10, blocks: [
      { id: 'u1', kind: 'explanation', title: '一', markdown: '旧版' },
    ] });
    const legChat = await rooms.chat(factId(unauth.id), { requestId: 'm630-leg', message: '继续' });
    for (const tid of [unauth.sessionId, legChat.turnId]) {
      expect((await readTurnData(tid)).learningToolsVersion).toBeUndefined();
    }
    localTeachingModel('m-cls', acc2).configure(config, '新账户', 'r2', 'provider');
    await expect(rooms.chat(factId(first.id), { requestId: 'm630-acc', message: '换账户追问' }))
      .rejects.toMatchObject({ status: 404 });
  } finally { mock.mockRestore(); config.close(); }
}, { timeout: 30_000 });

async function queueLesson(db: Db, rooms: ReturnType<typeof openClassrooms>, input: Record<string, unknown>) {
  const jobs = openDurableJobs(db, {
    learner: studioLearner, handlers: { classroom_prep: { run: rooms.runPreparation } },
  });
  const queued = await rooms.prep(input, jobs);
  if (queued.mode !== 'queued') throw new Error('未进入备课队列');
  return { input: queued.job.input, run: () => jobs.executeJob(queued.job.id) };
}

studioPgTest('MAN-427/546 等待时结课保持首课时长，普通课堂仅已失败首备可在原课幂等恢复', async db => {
  const { config, route, activity, mk, write } = await m630Env(
    db, 'retry', 'm-retry', 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7', '重试',
  );
  const rooms = (await openStudio(db, activity)).classrooms;
  let content = m630Lesson;
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => sseReply({ content }, route.model, 'stop'));
  try {
    const topic = { topic: '数', minutes: 10, route };
    const first = await rooms.start({ ...topic, requestId: 'first-427' });
    const second = await rooms.start({ ...topic, requestId: 'second-427', minutes: 20 });
    const unopened = { minutes: 3, started: false, completedBlocks: 0 };
    expect((await rooms.listActive()).items).toMatchObject([unopened, unopened]);
    expect(await rooms.get(factId(second.id))).toMatchObject({ ...unopened, rev: 1 });
    const { input } = await rooms.prepareJob({ ...topic, minutes: 35, requestId: 'waiting-427' });
    expect(input).toMatchObject({ minutes: 35, effectiveMinutes: 3 });
    expect(first).toMatchObject(unopened);
    await rooms.mutate(factId(first.id), 'finish', { expectedRev: first.rev, requestId: 'finish-427' });
    expect(await rooms.prepInBackground(input)).toMatchObject({ minutes: 3, completedBlocks: 0 });
    const page = mk('page'), hold = mk('hold');
    await write([{ kind: 'create', id: page, factType: 'activity.workspaceEntry', purpose: ['teaching'],
      data: { kind: 'page', title: '加法', body: '1+1', tags: [], links: [], basis: [] } }], 1);
    const lesson = { ...topic, currentObject: { kind: 'page', id: page, rev: 1 }, minutes: 20 };
    const empty = await rooms.start({ ...lesson, requestId: 'empty-546',
      studyMethodTemplateId: 'worked_faded_independent', studyMethodTemplateVersion: 1 });
    const id = factId(empty.id);
    const retry = (requestId = 'retry-546') => rooms.reprepareHandout(id, { expectedRev: empty.rev, requestId });
    const calls = mock.mock.calls.length;
    for (const status of ['pending', 'unknown', 'failed']) {
      if (status !== 'pending') {
        await lockedWrite(db, (tx, tick) => blockWorkForSlot(tx, tick, slotType, empty.sessionId, { status }));
      }
      const view = await rooms.get(id);
      expect(view, status).toMatchObject({ rev: empty.rev, steps: [] });
      if (status === 'failed') {
        expect(view).toMatchObject({ generation: 'failed', canRetryStart: true });
      } else {
        expect(view, status).not.toHaveProperty('canRetryStart');
        await expect(retry()).rejects.toMatchObject({ status: 409 });
        expect(mock.mock.calls, status).toHaveLength(calls);
      }
    }
    await write([holdFact(hold, page)], 2);
    await expect(retry()).rejects.toMatchObject({ status: 404 });
    await write([{ kind: 'retract', id: hold, expectedRev: 1 as Revision }], 3);
    const parallel = await Promise.allSettled([retry(), retry('other-tab-546')]);
    expect(parallel.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(parallel.find(r => r.status === 'rejected')?.reason).toMatchObject({ status: 409 });
    const recovered = await rooms.get(id);
    expect(empty.studyMethodPlan).toBeDefined();
    expect(recovered).not.toHaveProperty('canRetryStart');
    expect(recovered.studyMethodPlan).toEqual(empty.studyMethodPlan);
    expect(recovered.material).toMatchObject({ title: '加法', content: expect.stringContaining('1+1') });
    expect(recovered).toMatchObject({ id, rev: 2, topic: topic.topic, minutes: 20, handoutReady: true });
    expect(await retry(parallel[0].status === 'fulfilled' ? 'retry-546' : 'other-tab-546')).toEqual(recovered);
    await expect(retry('stale-546')).rejects.toMatchObject({ status: 409 });
    expect(mock.mock.calls.length).toBe(calls + 1);
    const prep = await queueLesson(db, rooms, { ...topic, requestId: 'long-523', minutes: 35 });
    content = '{}';
    expect(await prep.run()).toMatchObject({ status: 'done', result: {
      minutes: 35, handoutDegraded: true, handoutReady: false, delivery: 'fallback', reason: 'draft_layout',
    } });
    const count = mock.mock.calls.length;
    const draft = await rooms.prepInBackground(prep.input);
    expect(mock.mock.calls.length).toBe(count);
    expect(draft).toMatchObject({ handoutDegraded: true, started: false, completedBlocks: 0 });
    const q = draft.handout!.blocks.find(b => b.kind === 'question')!;
    const { classroom } = await rooms.submitBlock(factId(draft.id), q.id, { requestId: 'self-523', answer: '2' });
    content = m630Lesson;
    const ready = await rooms.reprepareHandout(factId(draft.id), {
      expectedRev: classroom.rev, requestId: 'reprepare-523',
    });
    expect(ready.handout?.blocks.find(b => b.id === q.id)).toMatchObject({ status: 'answered' });
    expect((await rooms.listActive()).items.find(r => r.id === draft.id)).toMatchObject({ handoutReady: true });
    const again = await rooms.start({ ...lesson, requestId: 'another-546' });
    await lockedWrite(db, (tx, tick) => blockWorkForSlot(tx, tick, slotType, again.sessionId, { status: 'failed' }));
    const recover = (expectedRev: number) =>
      rooms.reprepareHandout(again.id, { expectedRev, requestId: 'recover-546' });
    content = '{}';
    const fallback = await recover(again.rev);
    expect(fallback).toMatchObject({ handoutDegraded: true, generation: 'ready', material: again.material });
    content = m630Lesson;
    expect(await recover(fallback.rev)).toMatchObject({ id: again.id, handoutReady: true, material: again.material });
  } finally { mock.mockRestore(); config.close(); }
});

studioPgTest('MAN-630 独立备课接入 C5 classroom_start 掩码、预算省略与失权降级', async db => {
  const { config, route, configure, activity, write, sendContent, readEffects, mk } = await m630Env(
    db, 'm630-c5', 'm-c5', 'd5e08fc2-c334-4ce3-a9a1-1e17229d8519', '备课C5',
  );
  const rooms = openClassrooms(db, activity, createStudioCommandHooks());
  const gOk = mk('gok'), gPriv = mk('gpriv'), gHeld = mk('gheld'), topic = { topic: '电磁感应', minutes: 15 };
  await write([
    ...([
      [gOk, '冲刺电磁感应专题', ['teaching']], [gPriv, '仅存储私密目标', ['storage']],
      [gHeld, '暂缓备课目标', ['teaching']],
    ] as const).map(([id, text, purpose]) => ({
      kind: 'create' as const, id, factType: 'plan.goal', purpose: [...purpose], data: { text, status: 'active' },
    })),
    holdFact(mk('ghold'), gHeld),
  ], 1);
  const seenPrompts: string[] = [];
  await using http = await startStudioHttp(db, {}, { sessions: { classrooms: rooms } });
  const loopback = globalThis.fetch;
  let onFetch: (() => Promise<void>) | undefined;
  let failFetches = 0;
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (String(_url).startsWith(http.origin + '/')) return loopback(_url, init);
    seenPrompts.push(JSON.stringify(JSON.parse(String(init?.body)).messages));
    if (onFetch) { const fn = onFetch; onFetch = undefined; await fn(); }
    if (failFetches > 0) { failFetches--; return sseReply({ content: 'bad-json' }, route.model, 'stop'); }
    return sseReply({ content: m630Lesson }, route.model, 'stop');
  });
  try {
    const ok = await prepareClassroomHandout(topic, { db });
    expect(ok).toMatchObject({ source: 'model', context: { surface: 'classroom_start' } });
    expect(seenPrompts[0]).toContain('冲刺电磁感应专题');
    expect(seenPrompts[0]).not.toMatch(/仅存储私密目标|暂缓备课目标/);
    expect(ok.context?.witnesses.some(w => w.id === gOk && w.rev === 1)).toBe(true);
    expect(ok.context?.omissions.map(o => o.cause)).toEqual(expect.arrayContaining(['save_only', 'held']));
    const tight = await prepareClassroomHandout(topic, { db, tokenBudgetOverride: 10 });
    expect(tight.context?.omissions.some(o => o.cause === 'budget')).toBe(true);
    const noDb = await prepareClassroomHandout({ topic: '无库备课', minutes: 15 }, { loadProvider: async () => null });
    expect(noDb.source).toBe('fallback');
    const holdOk = mk('hold-ok');
    onFetch = () => write([holdFact(holdOk, gOk)], 2).then(() => {});
    expect(await prepareClassroomHandout(topic, { db }))
      .toMatchObject({ source: 'fallback', reason: 'context_invalidated' });
    await write([{ kind: 'retract', id: holdOk, expectedRev: 1 as Revision }], 3);
    const readReceipt = (sid: string) =>
      readEffects(sid, CLASSROOM_PREP_CONTEXT_LABEL).then(r => r[0]?.result as Record<string, unknown>);
    const expectHandout = async (
      room: { sessionId: string; handout?: { source?: string } }, source: string, receipt: Record<string, unknown>,
    ) => {
      expect(room.handout?.source).toBe(source);
      expect(await readReceipt(room.sessionId)).toMatchObject(receipt);
    };
    const extRecId = (await externalTeachingRecipients())[0]!.id;
    const ext = await selectedSource(db, extRecId);
    const extPage = mk('ext-page'), qExt = mk('q-ext');
    const extBasis = [{ id: ext.ingest.id, rev: 2, epoch: '1', type: 'capture.source' }];
    await write([
      { kind: 'set_purpose', id: ext.ingest.id, expectedRev: 1 as Revision, purpose: ['storage', 'teaching'] },
      { kind: 'create', id: extPage, factType: 'activity.workspaceEntry', purpose: ['teaching'],
        data: { kind: 'page', title: '外部页', body: '电磁感应定律', tags: [], links: [], basis: extBasis } },
    ], 4);
    await saveVerifiedQuestion(db, sendContent, qExt, '外源题', {
      key: 'qext', answer: '5', extraAsset: { basis: extBasis },
    });
    const extSpy = vi.spyOn(ext.connector, 'confirmResourceAccess').mockResolvedValue('authorized');
    const selected = { ...topic, currentObject: { kind: 'page', id: extPage, rev: 1 }, route };
    const unconfirmed = { status: 503, responseCode: 'external_source_unconfirmed' };
    const expire = async () => { extSpy.mockResolvedValue('unconfirmed'); };
    for (const phase of ['before', 'after']) {
      const queued = await queueLesson(db, rooms, { ...selected, requestId: 'queue-' + phase });
      for (const mode of ['start', 'ready', 'job']) {
        const sent = seenPrompts.length;
        if (phase === 'before') extSpy.mockResolvedValue('temporary-failure');
        else onFetch = expire;
        if (mode === 'job') {
          expect(await queued.run()).toMatchObject({
            status: 'failed', error: { status: 503, code: unconfirmed.responseCode },
          });
        } else {
          const input = { ...selected, requestId: mode + '-' + phase };
          await expect(mode === 'start' ? rooms.start(input) : rooms.prep(input)).rejects.toMatchObject(unconfirmed);
        }
        expect(seenPrompts.length).toBe(sent + Number(phase === 'after'));
        extSpy.mockResolvedValue('authorized');
      }
      expect((await rooms.listActive()).items).toEqual([]);
    }
    const extOk = await prepareLesson(db, 'm630-c5-ext-ok', { ...topic, conceptIds: [ext.ingest.id] }, route);
    expect(extOk?.source).toBe('model');
    await expect(studioHost(db).snapshot(tx =>
      extOk!.check(tx, async () => { throw new ExternalSourceUnconfirmedError(); }),
    )).rejects.toMatchObject({ status: 503, responseCode: 'external_source_unconfirmed' });
    const expectedReceipt = {
      surface: 'classroom_start',
      witnesses: expect.arrayContaining([expect.objectContaining({ id: gOk })]),
      omissions: expect.arrayContaining([
        expect.objectContaining({ cause: 'save_only' }), expect.objectContaining({ cause: 'held' }),
      ]),
    };
    const started = await rooms.start({ requestId: 'm630-c5-start', ...topic, conceptIds: [ext.ingest.id], route });
    await expectHandout(started, 'model', {
      path: 'start', outcome: 'model', ...expectedReceipt,
      witnesses: expect.arrayContaining([expect.objectContaining({ id: ext.ingest.id })]),
    });
    await expectHandout(
      await rooms.prepInBackground({ requestId: 'm630-c5-ext-prep', ...topic }, extOk),
      'model', { path: 'prep', outcome: 'model' },
    );
    failFetches = 2;
    const extPrepFb = await rooms.prep({ ...selected, requestId: 'm630-c5-ext-fb', topic: '重备' });
    const extFb = extPrepFb.mode === 'ready' ? extPrepFb.classroom : undefined;
    expect(extFb?.handout?.source).toBe('fallback');
    const print = () => rooms.print(factId(extFb!.id));
    const calls = seenPrompts.length;
    let generation = 0;
    const race = () => extSpy.mockImplementationOnce(async () => {
      const suffix = String(++generation);
      await lockedWrite(db, (tx, tick) => tx.insert('erasure_requests', {
        learner_id: studioLearner, request_id: mk('erase' + suffix), root_id: mk('unrelated' + suffix),
        expected_rev: 1, generation: tick, object_removed: true,
      }));
      return 'authorized';
    });
    race();
    await expect(print()).rejects.toMatchObject({ ...unconfirmed, cause: expect.any(ExternalSourceUncheckedError) });
    const preview = () => studioJsonApi(http.origin)('GET', `/api/classrooms/${extFb!.id}/print`);
    race();
    const refused = await preview();
    expect(refused).toMatchObject({ status: 503, body: { code: unconfirmed.responseCode } });
    expect(JSON.stringify(refused.body)).not.toMatch(new RegExp([extFb!.id, extPage, '电磁感应', '等于二'].join('|')));
    expect(await preview()).toMatchObject({ status: 200, body: { classroom: { rev: extFb!.rev } } });
    extSpy.mockResolvedValue('unconfirmed');
    await expect(print()).rejects.toMatchObject(unconfirmed);
    const retry = () => rooms.reprepareHandout(factId(extFb!.id), {
      requestId: 'm630-c5-ext-rep', expectedRev: extFb!.rev,
    });
    await expect(retry()).rejects.toMatchObject(unconfirmed);
    expect(seenPrompts.length).toBe(calls);
    extSpy.mockResolvedValue('authorized');
    onFetch = expire;
    await expect(retry()).rejects.toMatchObject(unconfirmed);
    expect(seenPrompts.length).toBe(calls + 1);
    extSpy.mockResolvedValue('authorized');
    expect(await rooms.get(factId(extFb!.id))).toMatchObject({ rev: extFb!.rev, handoutDegraded: true });
    const upgraded = await retry();
    await expectHandout(upgraded, 'model', { path: 'reprepare', outcome: 'model', ...expectedReceipt });
    expect(seenPrompts.length).toBe(calls + 1);
    const editExt = (requestId: string) => executeEditHandoutBlocksTool(db, started.sessionId, {
      operations: [{ op: 'insert', afterBlockId: 'b1', questionRef: { id: qExt, rev: 1 } }],
    }, { requestId, maySend: externalSourceRecipient(extRecId) }).then(r => JSON.parse(r));
    expect(await editExt('m630-qext-ok')).toMatchObject({ ok: true });
    extSpy.mockResolvedValue('withdrawn');
    await expect(print()).rejects.toMatchObject({ status: 404 });
    await expectHandout(
      await rooms.prepInBackground({ requestId: 'm630-c5-ext-wd', ...topic }, extOk),
      'fallback', { path: 'prep', outcome: 'fallback', reason: 'context_invalidated' },
    );
    const beforeFail = seenPrompts.length;
    expect(await prepareLesson(db, 'm630-c5-init-fail', { ...topic, conceptIds: [ext.ingest.id] }, route))
      .toMatchObject({ source: 'fallback', reason: 'context_invalidated' });
    expect(seenPrompts.length).toBe(beforeFail);
    expect(await editExt('m630-qext-wd')).toMatchObject({ ok: false, code: 'basis_stale' });
    extSpy.mockRestore();
    config.writeAccess({ routes: {} });
    await expectHandout(
      await rooms.prepInBackground({ requestId: 'm630-c5-norev', topic: '失权', minutes: 15 }, ok),
      'fallback', { path: 'prep', outcome: 'fallback', reason: 'context_invalidated', digest: ok.context!.digest },
    );
    configure(config, '备课C5', 'r1', 'provider');
    const prep = await queueLesson(db, rooms, { ...topic, requestId: 'm630-c5-job' });
    expect(await prep.run()).toMatchObject({ status: 'done', result: {
      handoutReady: true, handoutDegraded: false, delivery: 'model', reason: 'completed',
    } });
    const room = await rooms.prepInBackground(prep.input);
    await expectHandout(room, 'model', { path: 'prep', outcome: 'model', ...expectedReceipt });
    expect(seenPrompts.at(-1)).toContain('冲刺电磁感应专题');
  } finally { mock.mockRestore(); config.close(); }
}, { timeout: 30_000 });
