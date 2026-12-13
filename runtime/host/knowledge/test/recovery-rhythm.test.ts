import { expect, it, vi } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { carePauseScope } from '@mangekyo/module-companion/views/care-pause';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openOrganizer } from '../organizer.ts';

type Today = Awaited<ReturnType<ReturnType<typeof openOrganizer>['today']>>;
type Overview = Awaited<ReturnType<ReturnType<typeof openTransparency>['memoryOverview']>>;

it('MAN-170 从已授权作答为概念与复习卡投影节律，并在三个安全回退下静默', { timeout: 20_000 }, async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const daytime = '2026-12-13T10:00:00.000Z';
  vi.setSystemTime(new Date(daytime));
  try {
    await withLearnerDatabase(studioLearner, async db => {
      const modules = await loadStudioTestModules('activity', 'content', 'plan');
      const [activity, , plan] = modules;
      const { send } = studioTestCommands(db, modules, 'man-170-cmd', 'storage');
      const id = (key: string) => factId(stableId('man-170', key));
      const concepts = ['limit', 'function', 'sign', 'no-fall', 'unconfirmed'];
      const conceptIds = concepts.map(id);
      const note = id('source');
      await send('activity.saveWorkspaceEntry', 'source', {
        id: note, entry: { kind: 'page', title: '课内笔记', body: '复习内容', tags: [], links: [] }, basis: [],
      }, 'teaching');
      for (const [index, title] of ['极限', '函数', '符号', '单调性', '左右极限'].entries()) {
        await send('content.createKnowledgeEntity', concepts[index]!, {
          id: conceptIds[index], purpose: 'teaching',
          entity: { kind: 'concept', canonicalName: title, aliases: [], merged_into: null },
          resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: note, rev: 1, accessEpoch: '0' }] },
        }, 'teaching');
      }

      async function paper(key: string, linked: readonly string[], savedAt: string) {
        const paperId = id(`paper-${key}`);
        const questions = linked.map((concept, index) => ({
          id: `q${index + 1}`, kind: 'exact', prompt: `${key} 的第 ${index + 1} 个概念`,
          answers: ['计算'], explanation: null, conceptIds: [concept],
        }));
        await send('activity.saveWorkbookPaper', `paper-${key}`, {
          id: paperId, data: { title: `练习 ${key}`, materialId: null, savedAt, questions },
        });
        return { paperId, items: questions.map(q => q.id) };
      }

      async function attempt(
        key: string, submittedAt: string, linked: readonly string[], correct: readonly boolean[], unconfirmedItem?: string,
      ) {
        const { paperId, items } = await paper(key, linked, submittedAt);
        const scope = { kind: 'question', paper: { id: paperId, rev: 1 }, items: items.filter(item => item !== unconfirmedItem) };
        const permit = id(`permit-${key}`);
        await send('activity.recordWorkbookPresentation', `permit-${key}`, { id: permit, data: { ...scope, phase: 'permit' } });
        await send('activity.recordWorkbookPresentation', `display-${key}`, {
          id: id(`display-${key}`), data: { ...scope, phase: 'displayed', permit },
        });
        const answers = Object.fromEntries(items.map((item, index) => [item, correct[index] ? '计算' : '绘图']));
        await send('activity.submitWorkbookAttempt', `attempt-${key}`, {
          id: id(`attempt-${key}`), data: { paperId, requestId: `man170-${key}`, submittedAt, answers },
        });
      }

      await attempt('initial', '2026-11-18T10:00:00.000Z', conceptIds, [true, true, true, true, true]);
      await attempt('fell', '2026-11-22T10:00:00.000Z', conceptIds, [false, false, false, true, false], 'q5');
      await attempt('recovered', '2026-12-06T10:00:00.000Z', conceptIds, [true, true, true, true, true]);
      await attempt('fell-again', '2026-12-07T10:00:00.000Z', conceptIds.slice(0, 1), [false]);
      await attempt('recovered-again', '2026-12-10T10:00:00.000Z', conceptIds.slice(0, 1), [true]);

      const reviewIds: string[] = [];
      for (const [index, concept] of conceptIds.entries()) {
        const { paperId } = await paper(`review-${index}`, [concept], daytime);
        reviewIds.push(`${paperId}@1`);
        await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
          seedStudioFact(tx, tick, id(`lock-${index}`), 'plan.rule',
            { kind: 'lock', activityId: `${paperId}@1`, date: '2026-12-13' }, ['storage'])));
      }

      const organizer = openOrganizer(db, activity, plan);
      const transparency = openTransparency(db);
      const { origin, close } = await startStudioHttp(db, { organizer, transparency });
      const todayApi = studioJsonApi<Today>(origin, { strict: true });
      const memoryApi = studioJsonApi<Overview>(origin, { strict: true });
      const today = async () => {
        const result = await todayApi('GET', '/api/today?timeZone=UTC');
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return result.body;
      };
      const memory = async () => {
        const result = await memoryApi('GET', '/api/memory/overview?timeZone=UTC');
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return result.body.memoryNetwork.threads;
      };
      const noRhythm = async () => {
        expect((await today()).recoveryRhythm).toBeUndefined();
        expect((await memory()).every(thread => thread.recoveryRhythm === undefined)).toBe(true);
      };
      const seed = (key: string, type: string, value: unknown, fixedId?: string) =>
        db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
          seedStudioFact(tx, tick, fixedId ?? id(key), type, value, ['storage'])));

      try {
        const plan = await today();
        const scheduled = [...plan.protectedItems, ...plan.items.map(item => item.candidate)].map(candidate => candidate.id);
        expect(scheduled).toEqual(expect.arrayContaining(reviewIds));
        const firstTwo = scheduled.filter(key => reviewIds.slice(0, 3).includes(key)).slice(0, 2);
        expect(Object.keys(plan.recoveryRhythm ?? {})).toEqual(firstTwo);
        expect(firstTwo).toHaveLength(2);
        const threads = await memory();
        expect(threads.filter(thread => thread.recoveryRhythm)).toHaveLength(3);
        expect(threads.find(thread => thread.conceptId === conceptIds[0])?.recoveryRhythm).toMatchObject({
          attemptOrdinals: [3, 4, 5], fellKind: 'incorrect', gapDays: 3, fellOrdinal: 4, recoveredOrdinal: 5,
        });
        for (const conceptId of conceptIds.slice(3)) {
          expect(threads.find(thread => thread.conceptId === conceptId)).toBeDefined();
          expect(threads.find(thread => thread.conceptId === conceptId)?.recoveryRhythm).toBeUndefined();
        }
        for (const text of [
          ...Object.values(plan.recoveryRhythm ?? {}),
          ...threads.flatMap(thread => thread.recoveryRhythm ? [thread.recoveryRhythm.text] : []),
        ]) {
          expect(text).toContain('忘了');
          expect(text).not.toMatch(/[%％]|排名|连续|打卡|落后/u);
        }

        vi.setSystemTime(new Date('2026-12-13T22:00:00.000Z'));
        await noRhythm();
        vi.setSystemTime(new Date(daytime));
        await seed('pause', 'companion.carePause',
          { active: true, scope: carePauseScope, expiresAt: '2026-12-13T11:00:00.000Z' }, stableId('care-pause', studioLearner));
        await noRhythm();
        vi.setSystemTime(new Date('2026-12-13T12:00:00.000Z'));
        expect((await today()).recoveryRhythm).toBeDefined();
        await seed('held', memoryHoldType, { target: conceptIds[2], held: true });
        await seed('rebuttal', 'learner.cognitiveRebuttal', {
          kind: 'lucky_guess', conceptId: conceptIds[1], declaredAt: daytime, targetSubmissionId: id('attempt-recovered'),
        });
        expect((await memory()).filter(thread => thread.recoveryRhythm).map(thread => thread.conceptId)).toEqual([conceptIds[0]]);
        expect(Object.keys((await today()).recoveryRhythm ?? {})).toHaveLength(1);
        await seed('shield', 'plan.campaignArc', { manualOverride: 'shield' });
        await noRhythm();
      } finally { await close(); }
    }, { postgres: false });
  } finally { vi.useRealTimers(); }
});
