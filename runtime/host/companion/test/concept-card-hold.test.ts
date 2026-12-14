import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { contribution, contributionId } from '@mangekyo/module-learner/views/misconception';
import { workbookAppealGradeId, workbookAppealGradeType } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { assembleTeachingContext, recallLearnerMemory } from '../../knowledge/learner-context.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openMemoryManagement } from '../memory-management.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { seedRubricAssessment, seedStudioFact } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

type Overview = Awaited<ReturnType<ReturnType<typeof openTransparency>['memoryOverview']>>;
const id = (key: string) => factId(stableId('man-335', key));

it.each([1, 2])('MAN-340 暂缓概念只移除对应错题，恢复后重新计入（%i 道错题）', async count => {
  await withLearnerDatabase(studioLearner, async db => {
    const modules = await loadStudioTestModules('activity', 'companion', 'learner', 'plan');
    const [activity, companion, , plan] = modules;
    const memory = openMemoryManagement(db, activity, companion);
    const organizer = openOrganizer(db, activity, plan);
    const workbook = openWorkbook(db, activity);
    const a = id('a'), b = id('b');
    const concepts = [a, b].slice(0, count);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      for (const concept of concepts) {
        await seedStudioFact(tx, tick, concept, 'content.knowledgeEntity', { kind: 'concept' }, ['storage']);
      }
    }));
    const paper = await workbook.save({
      requestId: 'man340-paper', title: '综合小测',
      questions: concepts.map((concept, i) => ({
        id: `q${i + 1}`, kind: 'exact', prompt: '写出结果', answers: ['正确'], conceptIds: [concept],
      })),
    });
    const attempt = await workbook.submit(paper.id, {
      requestId: 'man340-submit', answers: count === 1 ? { q1: '错' } : { q1: '错', q2: '错' },
    });
    const pending = async () => {
      const today = await organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
      const all = [...today.items.map(item => item.candidate), ...today.protectedItems, ...today.alternatives];
      return all.find(item => item.id === `correction:${paper.id}@1`)?.pendingCorrection?.itemIds;
    };
    const change = (target: string, action: 'hold' | 'unhold') =>
      memory.manage(target, { action, requestId: `man340-${action}-${target}` });
    const expected = count === 1 ? ['q1'] : ['q1', 'q2'];
    expect(await pending()).toEqual(expected);
    await change(a, 'hold');
    if (count === 2) {
      expect(await pending()).toEqual(['q2']);
      await change(b, 'hold');
    }
    expect(await pending()).toBeUndefined();
    await change(a, 'unhold');
    if (count === 2) await change(b, 'unhold');
    expect(await pending()).toEqual(expected);
    if (count === 1) {
      const target = contributionId(contribution({
        origin: 'activity.workbookAttempt', itemId: 'q1', conceptId: a,
        source: { id: attempt.attempts[0]!.id, rev: 1, accessEpoch: '0' },
      }));
      await change(target, 'hold');
      expect(await pending()).toBeUndefined();
      await change(target, 'unhold');
      expect(await pending()).toEqual(['q1']);
    }
  }, { postgres: false });
}, 30_000);

it('MAN-335 / MAN-342 概念卡与旧错因暂缓、恢复和验真撤回均走真实路由', { timeout: 60_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const modules = await loadStudioTestModules('activity', 'content', 'companion', 'learner', 'plan');
    const [activity, , companion, , plan] = modules;
    const { send } = studioTestCommands(db, modules, 'man-335-command', 'storage');
    const wrong = id('wrong'), peer = id('peer'), plain = id('plain'), attemptId = id('attempt'), paperId = id('paper');
    await send('activity.saveWorkspaceEntry', 'source', {
      id: id('note'), entry: { kind: 'page', title: '实验笔记', body: '实验步骤', tags: [], links: [] }, basis: [],
    }, 'teaching');
    for (const [concept, title] of [[wrong, '对照实验'], [peer, '因变量'], [plain, '自变量']] as const) {
      await send('content.createKnowledgeEntity', concept, {
        id: concept, purpose: 'teaching',
        entity: { kind: 'concept', canonicalName: title, aliases: [], merged_into: null },
        resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: id('note'), rev: 1, accessEpoch: '0' }] },
      }, 'teaching');
    }
    for (const [key, concept, body] of [
      ['practice', plain, '找出自变量'],
      ['wrong-practice', wrong, '设计对照组'],
      ['peer-practice', peer, '测量因变量'],
    ] as const) {
      const from = { id: id(key), rev: 1, accessEpoch: '0' };
      const to = { id: concept, rev: 1, accessEpoch: '0' };
      await send('activity.saveWorkspaceEntry', key, {
        id: from.id, entry: { kind: 'question', title: '实验设计', body, answer: '对照', tags: [], links: [] }, basis: [],
      }, 'teaching');
      await send('content.createKnowledgeEdge', `link-${key}`, {
        id: id(`link-${key}`), purpose: 'teaching', edge: {
          kind: 'targets_concept', scope: '实验',
          from: { kind: 'question', sourceUse: from }, to: { kind: 'concept', sourceUse: to }, sourceUses: [from, to],
        },
      }, 'teaching');
    }
    const submittedAt = '2026-11-21T09:00:00.000Z';
    await send('activity.saveWorkbookPaper', 'paper', {
      id: paperId, data: {
        title: '生物小测', materialId: null, savedAt: submittedAt,
        questions: [
          { id: 'q1', kind: 'exact', prompt: '实验方法', answers: ['对照'], explanation: null, conceptIds: [wrong, peer] },
          { id: 'q2', kind: 'exact', prompt: '实验方法', answers: ['对照'], explanation: null, conceptIds: [plain] },
        ],
      },
    });
    const scope = { kind: 'question', paper: { id: paperId, rev: 1 }, items: ['q1', 'q2'] };
    await send('activity.recordWorkbookPresentation', 'permit', { id: id('permit'), data: { ...scope, phase: 'permit' } });
    await send('activity.recordWorkbookPresentation', 'display', {
      id: id('display'), data: { ...scope, phase: 'displayed', permit: id('permit') },
    });
    await send('activity.submitWorkbookAttempt', 'attempt', {
      id: attemptId, data: { paperId, requestId: 'man335-attempt', submittedAt, answers: { q1: '观察', q2: '对照' } },
    });
    for (const [key, target] of [['teach-paper', paperId], ['teach-attempt', attemptId]] as const) {
      await send('activity.setWorkspaceTeaching', key, { id: target, expectedRev: 1, enabled: true, use: 'teaching' });
    }
    await seedRubricAssessment(db, {
      paperId, paperRev: 2, attemptId, attemptRev: 2, accessEpoch: '1', questionId: 'q1',
      verdict: 'incorrect', errorStage: 'modeling', evidence: ['观察'], feedback: '应设对照组', purpose: 'teaching',
    });
    const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => '2026-11-22T10:00:00.000Z');
    const { origin, close } = await startStudioHttp(db, {
      organizer, transparency: openTransparency(db), memoryManagement: openMemoryManagement(db, activity, companion),
    });
    const overview = studioJsonApi<Overview>(origin, { strict: true });
    const post = studioJsonApi<{ ref: { id: string }; undo_token: string; status: string }>(origin);
    const thread = async (concept: string) => {
      const response = await overview('GET', '/api/memory/overview');
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body.memoryNetwork.threads.find(t => t.conceptId === concept);
    };
    const change = async (target: string, action: 'hold' | 'unhold') => {
      const result = await post('POST', `/api/memory/claims/${target}`, { action, requestId: `man335-${action}-${target}` });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body.status).toBe(action === 'hold' ? 'held' : 'unheld');
    };
    const getToday = studioJsonApi<Awaited<ReturnType<typeof organizer.today>>>(origin, { strict: true });
    const todayState = async () => {
      const { status, body: today } = await getToday('GET', '/api/today?timeZone=UTC');
      expect(status).toBe(200);
      const all = [...today.items.map(item => item.candidate), ...today.protectedItems, ...today.alternatives];
      return {
        ids: [...today.shortlist, ...all.map(item => item.id)],
        wrongCandidate: all.find(item => item.id === `concept:${wrong}@1`),
        peerCandidate: all.find(item => item.id === `concept:${peer}@1`),
        hasAttemptCorrection: all.some(item => item.pendingCorrection?.attemptId === attemptId),
      };
    };
    const getOffline = studioJsonApi<unknown>(origin, { strict: true });
    const offline = async (includeWrong: boolean) => {
      for (const path of ['pocket-cheatsheet', 'commute-audio']) {
        const response = await getOffline('GET', `/api/today/${path}?timeZone=UTC`);
        expect(response.status).toBe(200);
        const text = JSON.stringify(response.body);
        expect(text).toContain('自变量');
        expect(text.includes('对照实验')).toBe(includeWrong);
        if (!includeWrong) expect(text).not.toContain(wrong);
      }
    };
    const expectSuppressed = async (sharedCorrection: boolean) => {
      const today = await todayState();
      expect(today.ids.some(key => key.startsWith(`concept:${wrong}@`))).toBe(false);
      expect(today.hasAttemptCorrection).toBe(sharedCorrection);
      await offline(false);
      return today;
    };
    const recalledMistakes = async (conceptId: string, step: string) => {
      const packet = await recallLearnerMemory({
        db, owner: { kind: 'session', id: id('recall-session'), step },
        scope: { preference: {}, links: [{ kind: 'concept', id: wrong }, { kind: 'concept', id: peer }] },
        intent: 'planning', maxBytes: 16384, maySend: () => true, authorize: async () => {},
      });
      const signals = (packet?.bundle.data.learner_model ?? []) as { id: string; misconceptions: { id: string }[] }[];
      return signals.find(s => s.id === conceptId)?.misconceptions.map(m => m.id) ?? [];
    };
    const anchors = () => db.snapshot({ learner: studioLearner }, async tx => {
      const context = await assembleTeachingContext(tx, 'copilot', () => true, { anchorIds: [plain, wrong] });
      return context.witnesses.map(w => w.id);
    });
    try {
      const card = await thread(wrong);
      expect(card).toMatchObject({
        holdTargetId: wrong, held: false, misconceptions: [{ id: `error:${attemptId}:q1`, held: false }],
      });
      expect(await thread(plain)).toMatchObject({ holdTargetId: plain, held: false, misconceptions: [] });
      const initial = await todayState();
      expect(initial.wrongCandidate).toMatchObject({ title: '巩固薄弱概念：对照实验' });
      expect(initial.wrongCandidate?.reason).toContain('还有 1 处易错点待巩固');
      expect(initial.hasAttemptCorrection).toBe(true);
      await offline(true);
      for (const [conceptId, target] of [[wrong, card!.holdTargetId], [plain, plain]] as const) {
        const recorded = await post('POST', '/api/memory/rebuttals', {
          conceptId, kind: 'feel_solid_verify', requestId: `man335-verify-${conceptId}`,
        });
        expect(recorded.status).toBe(200);
        const undo = await post('POST', `/api/memory/rebuttals/${recorded.body.ref.id}/undo`, {
          undo_token: recorded.body.undo_token,
        });
        expect(undo.status).toBe(200);
        await change(target, 'hold');
        expect(await thread(conceptId)).toMatchObject({ holdTargetId: target, held: true });
        if (conceptId === wrong) {
          const heldToday = await expectSuppressed(false);
          expect(heldToday.peerCandidate?.title).toBe('巩固薄弱概念：因变量');
          expect(await thread(peer)).toMatchObject({ held: false });
          expect(await anchors()).not.toContain(wrong);
          expect(await recalledMistakes(wrong, 'concept-held')).toEqual([]);
          expect(await recalledMistakes(peer, 'peer-active')).toContain(`error:${attemptId}:q1`);
        } else {
          expect((await todayState()).ids).not.toContain(`concept:${plain}@1`);
          expect(await anchors()).not.toContain(plain);
          expect(await anchors()).toContain(wrong);
        }
        await change(target, 'unhold');
        expect(await thread(conceptId)).toMatchObject({ holdTargetId: target, held: false });
        expect(await anchors()).toContain(plain);
        if (conceptId === wrong) {
          const restored = await todayState();
          expect(restored.hasAttemptCorrection).toBe(true);
          expect(await anchors()).toContain(wrong);
          await offline(true);
          expect(restored.wrongCandidate?.title).toBe('巩固薄弱概念：对照实验');
          expect(restored.wrongCandidate?.reason).toContain('还有 1 处易错点待巩固');
        } else expect((await todayState()).ids).toContain(`concept:${plain}@1`);
      }
      await change(attemptId, 'hold');
      const legacyCard = await thread(wrong);
      expect(legacyCard).toMatchObject({ holdTargetId: attemptId, held: true });
      const heldAttempt = await expectSuppressed(false);
      expect(heldAttempt.ids).toContain(`concept:${plain}@1`);
      await change(legacyCard!.holdTargetId, 'unhold');
      expect(await thread(wrong)).toMatchObject({ holdTargetId: wrong, held: false });
      expect((await todayState()).hasAttemptCorrection).toBe(true);
      const appended = await send(
        'learner.appendMisconception', 'contribution', { id: attemptId, rev: 2, accessEpoch: '1' },
      );
      const wrongThread = await thread(wrong);
      const target = contributionId(contribution({
        origin: 'activity.workbookAttempt', itemId: 'q1', conceptId: wrong,
        source: { id: attemptId, rev: 2, accessEpoch: '1' },
      }));
      expect(appended.wrote.map(w => w.id)).toContain(target);
      expect(wrongThread).toMatchObject({ holdTargetId: wrong, held: false });
      await change(target, 'hold');
      expect(await thread(wrong)).toMatchObject({ holdTargetId: target, held: true, misconceptions: [{ held: true }] });
      expect(await thread(peer)).toMatchObject({ held: false });
      const heldContribToday = await expectSuppressed(true);
      expect(heldContribToday.peerCandidate?.title).toBe('巩固薄弱概念：因变量');
      expect(heldContribToday.peerCandidate?.reason).toContain('还有 1 处易错点待巩固');
      expect(await recalledMistakes(wrong, 'held-wrong')).toEqual([]);
      expect(await recalledMistakes(peer, 'held-peer')).toContain(`error:${attemptId}:q1`);
      await change(target, 'unhold');
      expect(await thread(wrong)).toMatchObject({ holdTargetId: wrong, held: false });
      expect((await todayState()).wrongCandidate?.title).toBe('巩固薄弱概念：对照实验');
      expect(await recalledMistakes(wrong, 'restored-wrong')).toContain(`error:${attemptId}:q1`);
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, id('assertion'), 'companion.memoryAssertion', {
          version: 2, kind: 'misconception', text: '没有设置对照组', scope: { kind: 'object', object: wrong },
          ttl: null, sticky: false, undo_token: id('assertion-undo'),
          evidence_refs: [{ id: attemptId, rev: 2, accessEpoch: '1', anchor: 'q1', direction: 'support', excerpt: '观察' }],
        }, ['storage', 'teaching'], { author: 'companion' });
        await seedStudioFact(tx, tick, id('legacy'), 'content.knowledgeEntity', { kind: 'concept' }, ['storage']);
        await seedStudioFact(tx, tick, id('question'), 'content.asset', { kind: 'question' }, ['storage']);
      }));
      await change(id('assertion'), 'hold');
      expect(await thread(wrong)).toMatchObject({ holdTargetId: id('assertion'), held: true });
      expect(await thread(peer)).toMatchObject({ holdTargetId: peer, held: false });
      expect((await expectSuppressed(true)).peerCandidate).toBeDefined();
      await organizer.rule({
        requestId: 'man342-exam', expectedRev: null,
        data: { kind: 'exam', date: '2026-11-23', title: '生物期中', scope: ['对照实验', '自变量'], weights: [] },
      });
      await offline(false);
      await change(id('assertion'), 'unhold');
      await offline(true);
      const heldIds = async () => (await overview('GET', '/api/memory/overview')).body.memoryNetwork.heldIds;
      await change(id('legacy'), 'hold');
      expect(await heldIds()).toContain(id('legacy'));
      await change(id('legacy'), 'unhold');
      expect(await heldIds()).not.toContain(id('legacy'));
      for (const target of [paperId, id('question'), id('missing')]) {
        const response = await post('POST', `/api/memory/claims/${target}`, { action: 'hold', requestId: `reject-${target}` });
        expect([403, 404, 409]).toContain(response.status);
      }
    } finally {
      await close();
    }
  }, { postgres: false });
});

it('MAN-342 旧作答暂缓按生效判分过滤，已批对评分标准题与申诉改对题的概念保留在今天候选中', { timeout: 30_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const modules = await loadStudioTestModules('activity', 'content', 'companion', 'learner', 'plan');
    const [activity, , companion, , plan] = modules;
    const { send } = studioTestCommands(db, modules, 'man-342-eff-cmd', 'storage');
    const memory = openMemoryManagement(db, activity, companion);
    const organizer = openOrganizer(db, activity, plan);
    const workbook = openWorkbook(db, activity);
    const failed = id('eff-failed'), rubricOk = id('eff-rubric-ok'), appealedOk = id('eff-appeal-ok');
    await send('activity.saveWorkspaceEntry', 'eff-source', {
      id: id('eff-note'), entry: { kind: 'page', title: '力学笔记', body: '牛顿与守恒定律', tags: [], links: [] }, basis: [],
    }, 'teaching');
    for (const [cid, title, qKey] of [
      [failed, '受力分析', 'eff-q1'], [rubricOk, '能量守恒', 'eff-q2'], [appealedOk, '动量守恒', 'eff-q3'],
    ] as const) {
      await send('content.createKnowledgeEntity', cid, {
        id: cid, purpose: 'teaching',
        entity: { kind: 'concept', canonicalName: title, aliases: [], merged_into: null },
        resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: id('eff-note'), rev: 1, accessEpoch: '0' }] },
      }, 'teaching');
      const from = { id: id(qKey), rev: 1, accessEpoch: '0' };
      await send('activity.saveWorkspaceEntry', qKey, {
        id: from.id, entry: { kind: 'question', title, body: `${title}练习`, answer: '参考', tags: [], links: [] }, basis: [],
      }, 'teaching');
      await send('content.createKnowledgeEdge', `link-${qKey}`, {
        id: id(`link-${qKey}`), purpose: 'teaching', edge: {
          kind: 'targets_concept', scope: '物理',
          from: { kind: 'question', sourceUse: from }, to: { kind: 'concept', sourceUse: { id: cid, rev: 1, accessEpoch: '0' } },
          sourceUses: [from, { id: cid, rev: 1, accessEpoch: '0' }],
        },
      }, 'teaching');
    }
    const paper = await workbook.save({
      requestId: 'man342-eff-paper', title: '综合评估卷',
      questions: [
        { id: 'q1', kind: 'exact', prompt: '写出合力方向', answers: ['向右'], conceptIds: [failed] },
        { id: 'q2', kind: 'rubric', prompt: '说明机械能守恒条件', rubric: '说明只有重力做功', conceptIds: [rubricOk] },
        { id: 'q3', kind: 'exact', prompt: '写出动量表达式', answers: ['mv'], conceptIds: [appealedOk] },
      ],
    });
    const submitted = await workbook.submit(paper.id, {
      requestId: 'man342-eff-submit', answers: { q1: '向左', q2: '只有重力做功', q3: 'm*v' },
    });
    const attemptId = submitted.attempts[0]!.id;
    const rev = submitted.attempts[0]!.rev as Revision;
    await seedRubricAssessment(db, {
      paperId: factId(paper.id), attemptId: factId(attemptId), attemptRev: rev, questionId: 'q2',
      verdict: 'correct', assessedAt: '2026-11-20T09:00:00.000Z',
    });
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      const appealId = workbookAppealGradeId({ paperId: factId(paper.id), attemptId: factId(attemptId), itemId: 'q3' }, rev);
      await seedStudioFact(tx, tick, appealId, workbookAppealGradeType, {
        paperId: paper.id, attemptId, attemptRev: rev, itemId: 'q3', verdict: 'correct',
        score: { earned: 1, maximum: 1 }, resolvedAt: '2026-11-20T09:05:00.000Z',
        basis: {
          version: 1, learner: studioLearner, purpose: 'storage', gatherTick: String(tick),
          inputs: [{ kind: 'fact', id: attemptId, rev, accessEpoch: '0', mode: 'following' }],
        },
      }, ['storage', 'teaching']);
    }));
    await memory.manage(attemptId, { action: 'hold', requestId: 'man342-hold-eff-attempt' });
    const today = await organizer.today(new URLSearchParams({ timeZone: 'UTC', now: '2026-11-21T08:00:00.000Z' }));
    const ids = [...today.shortlist, ...today.items.map(i => i.candidate.id), ...today.protectedItems.map(i => i.id),
      ...today.alternatives.map(i => i.id)];
    expect(ids).not.toContain(`concept:${failed}@1`);
    expect(ids).toContain(`concept:${rubricOk}@1`);
    expect(ids).toContain(`concept:${appealedOk}@1`);
  }, { postgres: false });
});
