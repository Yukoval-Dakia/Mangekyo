import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, it } from 'vitest';
import { factId, type Db, type Revision } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { studyRecordType } from '@mangekyo/module-activity/views/turn-values';
import { assetType, questionTextBlocks } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import {
  questionMetaDraftId, questionMetaDraftType, questionStateId, questionStateType,
} from '@mangekyo/module-content/views/question-state';
import { mutateFactAccess, seedDerivationSlot, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import type { StudioRouteKit } from '../../core/context.ts';
import { createHttpRouteKit, type CompiledHttpRoute } from '../../core/http-kit.ts';
import { stableId, studioLearner, submittedWatermark } from '../../core/identity.ts';
import { openOrganizer } from '../organizer.ts';
import { createKnowledgeRoutePack, type KnowledgeRouteDeps } from '../routes.ts';

function todayHttp(organizer: ReturnType<typeof openOrganizer>) {
  const routes: CompiledHttpRoute[] = [];
  let body: Record<string, unknown> = {};
  const kit = createHttpRouteKit(routes, { readJson: async () => body, parseWatermark: submittedWatermark });
  createKnowledgeRoutePack({ organizer } as KnowledgeRouteDeps)(kit as StudioRouteKit);
  return async <T>(path: string, input?: Record<string, unknown>): Promise<T> => {
    const method = input ? 'POST' : 'GET';
    const url = new URL(path, 'http://local.test');
    const route = routes.find(r => r.method === method && r.match(url.pathname))!;
    let result: T;
    let receipt: string | undefined;
    const res = {
      setHeader(key: string, value: string) { if (key === 'X-Deletion-Watermark') receipt = value; return this; },
      writeHead(status: number) { expect(status).toBe(200); return this; },
      end(value: string) { result = JSON.parse(value); },
    } as unknown as ServerResponse;
    body = input ?? {};
    await route.action({ method, url: path } as IncomingMessage, res, route.match(url.pathname)!, url);
    if (input) expect(receipt).toBe(input.deletionWatermark);
    return result!;
  };
}

const id = (key: string) => factId(stableId('man-158', key));
const grants = ['storage', 'teaching'];
const left = ['等差数列', '已知相邻项差为 2', '先作差', '固定差', '差不变', '把差改成比'];
const right = ['等比数列', '已知相邻项比为 2', '先作商', '固定比', '比不变', '把比改成差'];

async function seed(db: Db, q0Blocks?: ReturnType<typeof questionTextBlocks>) {
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const save = (key: string, type: string, data: unknown) => seedStudioFact(tx, tick, id(key), type, data, grants);
    const edge = (key: string, kind: string, a: string, b: string, from = 'concept', to = 'concept') => {
      const first = { id: id(a), rev: 1, accessEpoch: '0' };
      const second = { id: id(b), rev: 1, accessEpoch: '0' };
      return save(key, knowledgeEdgeType, parseKnowledgeEdge({
        kind, from: { kind: from, sourceUse: first }, to: { kind: to, sourceUse: second },
        sourceUses: [first, second], scope: '两题都给了相邻项的关系',
      }));
    };
    for (const [k, row] of [left, right].entries()) {
      const [chapter, prompt, method, term, before, change] = row;
      const key = String(k);
      const q = id('q' + key);
      await save(key, assetType, { kind: 'concept', title: chapter, tags: ['学科：数学'], blocks: [] });
      await save('ch' + key, assetType, { kind: 'textbook', title: '第' + (k + 1) + '章 ' + chapter, blocks: [] });
      await save('q' + key, assetType, {
        kind: 'question', title: '母题标签' + key, promptBlockId: 'prompt',
        blocks: k === 0 && q0Blocks ? q0Blocks : questionTextBlocks(prompt!),
      });
      await seedStudioFact(tx, tick, await questionStateId(q), questionStateType, {
        questionId: q, restrictions: [], last: null, recheck: 0,
      }, grants);
      await seedStudioFact(tx, tick, await questionMetaDraftId({ id: q, rev: 1 as Revision, learner: tx.learner }),
        questionMetaDraftType, {
          id: q, expectedRev: 1, sticky: true, basis: [{ id: q, rev: 1, epoch: '0', type: assetType }],
          append_metadata: {
            solutions: [{ method, explanation: before, source_ref: q }],
            tags: [{ kind: 'discriminator', term, scope: '数列', source_ref: q, contrast: { before, change, after: ['不同', '相同'] } }],
          },
        }, grants);
      await edge('target' + key, 'targets_concept', 'q' + key, key, 'question');
      await edge('chapter' + key, 'maps_to_chapter', key, 'ch' + key, 'concept', 'chapter');
    }
    await edge('pair', 'confusable', '0', '1');
    await seedDerivationSlot(tx, tick, {
      id: id('cognition'), slotType: 'learner.cognition', slotKey: 'global', deriver: 'learner/cognition@6.1',
      value: { kind: 'value', value: {
        method_version: 'cognition@6.1',
        beliefs_v2: ['0', '1'].map(key => ({
          kc_id: id(key), state: 'observed', probability: 0.9, stability_days: 5, control_state: { n_indep: 2 },
        })),
      } },
      manifest: { version: 1, learner: tx.learner, purpose: 'teaching', gatherTick: tick, inputs: [] },
    });
  }));
}

it('MAN-158 从授权图谱排入今天，打开时不泄题，首答开始冷却且同包可以完成', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    await seed(db);
    const [activity, plan] = await loadStudioTestModules('activity', 'plan');
    let now = '2026-12-11T09:00:00.000Z';
    let paused = false;
    const api = openOrganizer(db, activity, plan, { onFactsChanged: async () => {} }, { paused: async () => paused }, undefined, () => now);
    const opts = { timeZone: 'UTC', duration: '3min', mode: 'one-hand' };
    const http = todayHttp(api);
    const today = (extra = {}) => http<Awaited<ReturnType<typeof api.today>>>('/api/today?' + new URLSearchParams({ ...opts, ...extra }));
    const first = await today();
    expect((await today({ reentryWeek: '1' })).items).toHaveLength(0);
    expect(first.items.map(i => i.candidate)).toMatchObject([{ focus: 'strategy_selection', minutes: 3 }]);
    expect(first.totalMinutes).toBe(3);
    expect(JSON.stringify(first.items)).not.toContain('等差数列');
    const ref = first.items[0]!.candidate.open!;
    const input = { ...opts, ...ref, kind: 'strategy_selection', consent: 'teaching' };
    const open = () => http('/api/today/open?' + new URLSearchParams({ ...input, rev: String(ref.rev) }));
    expect(await open()).toEqual({ index: 0, total: 2, prompt: left[1], choices: ['先作差', '先作商'].sort() });
    paused = true;
    expect((await today()).items).toHaveLength(0);
    await expect(open()).rejects.toMatchObject({ status: 409 });
    paused = false;
    for (const extra of [{ mode: 'roam' }, { reducedPressure: '1' }, { lastOpenedAt: '2026-11-18T05:00:00Z' }])
      expect((await today(extra)).items).toHaveLength(0);
    const meta = await questionMetaDraftId({ id: id('q0'), rev: 1 as Revision, learner: studioLearner });
    for (const target of [id('pair'), id('0'), id('q0'), id('target1'), id('ch0'), meta]) {
      await mutateFactAccess(db, target, { purpose: ['storage'] });
      expect((await today()).items).toHaveLength(0);
      await expect(open()).rejects.toMatchObject({ status: 409 });
      await mutateFactAccess(db, target, { purpose: grants });
    }
    const choice = ['先作差', '先作商'].sort().indexOf('先作差');
    const answer = (index: number) => http('/api/today/submit', {
      ...input, index, choice, requestId: 'blind-answer-' + index, deletionWatermark: '0',
    });
    await expect(answer(1)).rejects.toMatchObject({ status: 409 });
    expect(await answer(0)).toMatchObject({
      feedback: { correct: true, chapterTitle: '第1章 等差数列' }, next: { index: 1, prompt: right[1] },
    });
    expect((await today()).items).toHaveLength(0);
    now = '2026-12-11T09:01:00.000Z';
    await mutateFactAccess(db, meta, { purpose: ['storage'] });
    await expect(answer(1)).rejects.toMatchObject({ status: 409 });
    await mutateFactAccess(db, meta, { purpose: grants });
    expect(await answer(1)).toMatchObject({
      feedback: { correct: false, current: { term: '固定比' }, neighbor: { term: '固定差' } }, next: null,
    });
    now = '2026-12-18T08:59:59.999Z';
    const activeWeek = { lastOpenedAt: '2026-12-17T09:00:00.000Z' };
    expect((await today(activeWeek)).items).toHaveLength(0);
    now = '2026-12-18T09:00:00.000Z';
    const refreshed = (await today(activeWeek)).items[0]?.candidate;
    expect(refreshed?.focus).toBe('strategy_selection');
    const rule = await api.rule({ requestId: 'limit-strategy', expectedRev: null, data: { kind: 'daily_budget', minutes: 2 } }, '0');
    expect(await today(activeWeek)).toMatchObject({ budgetMinutes: 2, items: [], totalMinutes: 0 });
    await expect(api.open(new URLSearchParams({ ...input, ...activeWeek, id: refreshed!.open!.id, rev: '1' })))
      .rejects.toMatchObject({ status: 409 });
    await api.rule({ requestId: 'restore-budget', id: rule.id, expectedRev: rule.rev, data: { kind: 'daily_budget', minutes: 10 } }, '0');
    expect((await today(activeWeek)).items[0]?.candidate.focus).toBe('strategy_selection');
    await api.rule({
      requestId: 'exam-soon', expectedRev: null,
      data: { kind: 'exam', date: '2026-12-20', scope: ['数学'], weights: [] },
    }, '0');
    expect((await today(activeWeek)).items.some(i => i.candidate.focus === 'strategy_selection')).toBe(false);
  }, { postgres: false });
}, 30_000);

it('MAN-158 排除依赖图式块的题目，并允许含参考答案的纯文本题入选', async () => {
  const [activity, plan] = await loadStudioTestModules('activity', 'plan');
  const opts = new URLSearchParams({ timeZone: 'UTC', duration: '3min', mode: 'one-hand' });
  const textWithAnswer = questionTextBlocks(left[1]!, '参考答案：先作差', '评分要点：写出公差');
  await withLearnerDatabase(studioLearner, async db => {
    await seed(db, [
      ...textWithAnswer,
      {
        id: 'diagram', parentId: 'prompt',
        body: {
          kind: 'image', alt: '电路图',
          source: { fact: { learner: studioLearner, id: id('ch0'), rev: 1 as Revision }, type: assetType, anchor: { kind: 'whole' } },
        },
      },
    ]);
    const api = openOrganizer(db, activity, plan, { onFactsChanged: async () => {} }, undefined, undefined, () => '2026-12-11T09:00:00.000Z');
    expect((await api.today(opts)).items).toHaveLength(0);
  }, { postgres: false });
  await withLearnerDatabase(studioLearner, async db => {
    await seed(db, textWithAnswer);
    const api = openOrganizer(db, activity, plan, { onFactsChanged: async () => {} }, undefined, undefined, () => '2026-12-11T09:00:00.000Z');
    expect((await api.today(opts)).items.map(i => i.candidate.focus)).toEqual(['strategy_selection']);
  }, { postgres: false });
}, 30_000);

it('MAN-158 盲选作答的 recordedAt 计入活跃日与最近活动，用于回归首周静默', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    await seed(db);
    const [activity, plan] = await loadStudioTestModules('activity', 'plan');
    let now = '2026-12-01T09:00:00.000Z';
    const api = openOrganizer(db, activity, plan, { onFactsChanged: async () => {} }, undefined, undefined, () => now);
    const opts = { timeZone: 'UTC', duration: '3min', mode: 'one-hand' };
    const http = todayHttp(api);
    const today = () => http<Awaited<ReturnType<typeof api.today>>>('/api/today?' + new URLSearchParams(opts));
    const first = await today();
    const ref = first.items[0]!.candidate.open!;
    await http('/api/today/submit', {
      ...opts, ...ref, kind: 'strategy_selection', consent: 'teaching',
      index: 0, choice: 0, requestId: 'blind-activity-day-0', deletionWatermark: '0',
    });
    // 断档 15 天后回到 12-16（无 lastOpenedAt），latestActivityAt 识别长断档回归并自动静默。
    now = '2026-12-16T09:00:00.000Z';
    expect((await today()).items).toHaveLength(0);
    // 12-10 回归学习后，次日 12-11 虽仅间隔 1 天，但因 12-01 已计入 activityDays 仍处于回归首周。
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id('return-day'), studyRecordType, {
        title: '回归日复盘', text: '继续练习', submittedAt: '2026-12-10T09:00:00.000Z',
      }, grants);
    }));
    now = '2026-12-11T09:00:00.000Z';
    expect((await today()).items).toHaveLength(0);
    // 12-15 继续学习，满 7 天后的 12-18 解除首周静默，盲选恢复出现。
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id('steady-day'), studyRecordType, {
        title: '保持节奏', text: '继续练习', submittedAt: '2026-12-15T09:00:00.000Z',
      }, grants);
    }));
    now = '2026-12-18T09:00:00.000Z';
    expect((await today()).items.map(i => i.candidate.focus)).toEqual(['strategy_selection']);
  }, { postgres: false });
}, 30_000);
