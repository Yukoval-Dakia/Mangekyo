import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { assembleTeachingContext } from '../../knowledge/learner-context.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openMemoryManagement } from '../memory-management.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { seedRubricAssessment, seedStudioFact } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

type Overview = Awaited<ReturnType<ReturnType<typeof openTransparency>['memoryOverview']>>;
const id = (key: string) => factId(stableId('man-335', key));

it('MAN-335 概念脉络只持有可见事实，暂缓、恢复和验真撤回均走真实路由', { timeout: 30_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const modules = await loadStudioTestModules('activity', 'content', 'companion', 'learner', 'plan');
    const [activity, , companion, , plan] = modules;
    const { send } = studioTestCommands(db, modules, 'man-335-command', 'storage');
    const wrong = id('wrong'), plain = id('plain'), attemptId = id('attempt'), paperId = id('paper');
    await send('activity.saveWorkspaceEntry', 'source', {
      id: id('note'), entry: { kind: 'page', title: '实验笔记', body: '实验步骤', tags: [], links: [] }, basis: [],
    }, 'teaching');
    for (const [concept, title] of [[wrong, '对照实验'], [plain, '自变量']] as const) {
      await send('content.createKnowledgeEntity', concept, {
        id: concept, purpose: 'teaching',
        entity: { kind: 'concept', canonicalName: title, aliases: [], merged_into: null },
        resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: id('note'), rev: 1, accessEpoch: '0' }] },
      }, 'teaching');
    }
    const from = { id: id('practice'), rev: 1, accessEpoch: '0' };
    const to = { id: plain, rev: 1, accessEpoch: '0' };
    await send('activity.saveWorkspaceEntry', 'practice', {
      id: from.id, entry: { kind: 'question', title: '实验设计', body: '找出自变量', answer: '光照', tags: [], links: [] }, basis: [],
    }, 'teaching');
    await send('content.createKnowledgeEdge', 'link', {
      id: id('link'), purpose: 'teaching', edge: {
        kind: 'targets_concept', scope: '实验',
        from: { kind: 'question', sourceUse: from }, to: { kind: 'concept', sourceUse: to }, sourceUses: [from, to],
      },
    }, 'teaching');
    const submittedAt = '2026-11-21T09:00:00.000Z';
    await send('activity.saveWorkbookPaper', 'paper', {
      id: paperId, data: {
        title: '生物小测', materialId: null, savedAt: submittedAt,
        questions: [wrong, plain].map((concept, index) => ({
          id: `q${index + 1}`, kind: 'exact', prompt: '实验方法', answers: ['对照'], explanation: null, conceptIds: [concept],
        })),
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
    await seedRubricAssessment(db, {
      paperId, attemptId, questionId: 'q1', verdict: 'incorrect', errorStage: 'modeling', evidence: ['观察'], feedback: '应设对照组',
    });
    const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => '2026-11-22T10:00:00.000Z');
    const { origin, close } = await startStudioHttp(db, {
      transparency: openTransparency(db), memoryManagement: openMemoryManagement(db, activity, companion),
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
    const recommended = async () => {
      const today = await organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
      return [...today.shortlist, ...today.items.map(item => item.candidate.id), ...today.protectedItems.map(item => item.id)];
    };
    const anchors = () => db.snapshot({ learner: studioLearner }, async tx => {
      const context = await assembleTeachingContext(tx, 'copilot', () => true, { anchorIds: [plain, wrong] });
      return context.witnesses.map(w => w.id);
    });
    try {
      expect(await thread(wrong)).toMatchObject({
        holdTargetId: attemptId, held: false, misconceptions: [{ id: `error:${attemptId}:q1`, held: false }],
      });
      expect(await thread(plain)).toMatchObject({ holdTargetId: plain, held: false, misconceptions: [] });
      for (const [conceptId, target] of [[wrong, attemptId], [plain, plain]] as const) {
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
        if (conceptId === plain) {
          expect(await recommended()).not.toContain(`concept:${plain}@1`);
          expect(await anchors()).not.toContain(plain);
          expect(await anchors()).toContain(wrong);
        }
        await change(target, 'unhold');
        expect(await thread(conceptId)).toMatchObject({ holdTargetId: target, held: false });
        expect(await anchors()).toContain(plain);
        if (conceptId === plain) expect(await recommended()).toContain(`concept:${plain}@1`);
      }
      const contribution = await send('learner.appendMisconception', 'contribution', { id: attemptId, rev: 1, accessEpoch: '0' });
      const target = contribution.wrote[0]!.id;
      expect(await thread(wrong)).toMatchObject({ holdTargetId: target, held: false });
      await change(target, 'hold');
      expect(await thread(wrong)).toMatchObject({ holdTargetId: target, held: true, misconceptions: [{ held: true }] });
      await change(target, 'unhold');
      expect(await thread(wrong)).toMatchObject({ holdTargetId: target, held: false });
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, id('legacy'), 'content.knowledgeEntity', { kind: 'concept' }, ['storage']);
        await seedStudioFact(tx, tick, id('question'), 'content.asset', { kind: 'question' }, ['storage']);
      }));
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
