import { expect, it, vi } from 'vitest';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { ownWordsClaimType } from '@mangekyo/module-activity/views/takeaway-values';
import { forecastType } from '@mangekyo/module-learner/views/retention';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { seedDerivationSlot, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { createHttpRouteKit, type CompiledHttpRoute } from '../../core/http-kit.ts';
import type { StudioRouteKit } from '../../core/context.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { createStudioCritiqueRoutePack, type StudioCritiqueRouteDeps } from '../studio-critique-routes.ts';

function mountHandlers(deps: StudioCritiqueRouteDeps) {
  const routes: CompiledHttpRoute[] = [];
  const kit = createHttpRouteKit(routes, { readJson: async () => ({}), parseWatermark: () => '0' });
  const getSpy = vi.spyOn(kit, 'get');
  const postSpy = vi.spyOn(kit, 'post');
  createStudioCritiqueRoutePack(deps)(kit as StudioRouteKit);
  const gets = new Map(getSpy.mock.calls.map(([p, h]) => [p, h as (params: string[], url: URL) => Promise<unknown>]));
  const posts = new Map(postSpy.mock.calls.map(([p, h]) => [p, h as (input: Record<string, unknown>) => Promise<unknown>]));
  return {
    get: (path: string, query = '') => gets.get(path)!([], new URL(`http://studio${path}${query}`)),
    post: (path: string, body: Record<string, unknown>) => posts.get(path)!(body),
  };
}

it('removes hardcoded autonomy mocks and derives readiness strictly from real cognition@6.1 evidence', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const api = mountHandlers({ db, loadProvider: async () => null });

    // Even when query string passes fake streak=4&accuracy=0.85, empty DB fails closed to full_support with zero SAMPLE_FLAWS.
    const empty = (await api.get('/api/learner/autonomy-readiness', '?streak=4&accuracy=0.85&tactics=假手艺&hour=14')) as {
      decision: { readiness: string };
      selfCheckLens: unknown[];
      cognition: { source: string; forecastCount: number; independentSolveStreak: number };
    };
    expect(empty.decision.readiness).toBe('full_support');
    expect(empty.selfCheckLens).toEqual([]);
    expect(empty.cognition).toMatchObject({ source: 'insufficient_evidence', forecastCount: 0, independentSolveStreak: 0 });

    const paperId = factId(stableId('sc-paper'));
    const tkId = factId(stableId('sc-takeaway'));
    const subIds = [1, 2, 3, 4].map(n => factId(stableId(`sc-sub-${n}`)));
    await studioHost(db).lockedTx(tx =>
      tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, tkId, ownWordsClaimType, {
          version: 1, authority: 'directive', category: 'claim', origin: 'learner', action: 'remember',
          scope: { kind: 'object', anchor: { paperId, itemId: 'q1' }, basis: [{ id: subIds[0], rev: 1, accessEpoch: '0' }] },
          evidence_refs: [], supersedes: null, sticky: true, text: '先画受力隔离体', valid_until: null,
        }, ['storage', 'teaching']);
        const observations = subIds.map((id, idx) => ({
          submission: { id, rev: 1 as Revision },
          submittedAt: `2026-12-0${idx + 1}T08:00:00.000Z`,
          admittedAt: tick,
          result: 'correct' as const,
          exposure: { kind: 'independent' as const },
        }));
        await seedDerivationSlot(tx, tick, {
          id: factId(stableId('sc-fc-1')),
          slotType: forecastType,
          slotKey: `${paperId}:q1`,
          deriver: 'learner/cognition@6.1',
          value: {
            kind: 'value',
            value: {
              method: { id: 'cognition', version: '6.1' },
              input: {
                target: {
                  activity: 'frozen-workbook-item',
                  paper: { id: paperId, rev: 1 },
                  itemId: 'q1',
                  condition: 'same-item',
                  gradingVersion: 'v1',
                },
                window: { requestedAt: '2026-12-05T08:00:00.000Z', through: '2026-12-06T08:00:00.000Z' },
                observedThrough: tick,
                observations,
              },
              estimate: {
                kind: 'probabilistic', probability: 0.9, interval: [0.8, 0.96], uncertainty: 0.08, effectiveEvidence: 4,
                controlState: {
                  mu: 1.2, var: 0.1, sigma2: 0.1, mu_dot: 0, s_long: 5, s_short: 2, r_long: 0.9, r_short: 0.95, r_mrr: 0.9,
                  i_enc: 1, i_ret: 1, n_indep: 4, max_interval_days: 7, cramming_risk: false, exam_urgency: 0.1,
                  dominant_error_stage: 'expression',
                },
                bucket: { kcId: 'c1', representation: 'text', context: 'practice', method: 'cognition@6.1' },
                basis: null,
              },
            },
          },
          manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] },
        });
      }),
    );

    const backed = (await api.get('/api/learner/autonomy-readiness', '?hour=14')) as {
      decision: { readiness: string };
      craftFirst: { enabled: boolean; tactic: string | null };
      selfCheckLens: { kind: string }[];
      cognition: { source: string; forecastCount: number; independentSolveStreak: number };
    };
    expect(backed.decision.readiness).toBe('craft_first');
    expect(backed.craftFirst).toMatchObject({ enabled: true, tactic: '先画受力隔离体' });
    expect(backed.selfCheckLens).toHaveLength(1);
    expect(backed.selfCheckLens[0]?.kind).toBe('unit');
    expect(backed.cognition).toMatchObject({ source: 'cognition@6.1', forecastCount: 1, independentSolveStreak: 4 });
  }, { postgres: false });
}, 25_000);

it.each(['essay', 'research', 'project', 'code'])('MAN-339 %s 回退反馈按体裁称呼读者，读写沿用原视角枚举', async kind => {
  await withLearnerDatabase(studioLearner, async db => {
    const path = '/api/studio-critique/projects';
    const api = mountHandlers({ db, loadProvider: async () => null });
    const id = 'lens-' + kind;
    const lens = 'future_maintainer';
    await api.post(path, { op: 'create', id, kind, title: '实验设计', goal: '解释设计思路' });
    await api.post(path, { op: 'lock_spine', id, thesis: '对照实验', structureNodes: ['分组', '观察'] });
    await api.post(path, { op: 'draft', id, body: '先将样本随机分为两组。' });
    const result = await api.post(path, { op: 'lens', id, lens }) as { readerLensNote: string };
    expect(result).toMatchObject({ skillSource: 'fallback', project: { kind, activeLens: lens } });
    expect(result.readerLensNote).toContain(kind === 'code' ? '半年后维护者' : '半年后的自己');
    expect(result.readerLensNote).not.toContain(kind === 'code' ? '半年后的自己' : '半年后维护者');
    await expect(api.get(path)).resolves.toMatchObject({ projects: [{ kind, activeLens: lens }] });
  }, { postgres: false });
});

it('keeps edits made during provider lookup and rejects legacy pressure requests', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const path = '/api/studio-critique/projects';
    const manual = mountHandlers({ db, loadProvider: async () => null });
    const id = 'concurrent-project';
    const snapshots = vi.spyOn(db, 'snapshot');
    await manual.post(path, { op: 'create', id, title: '并发修改', goal: '保留手动修改' });
    await manual.post(path, { op: 'lock_spine', id, thesis: '边界', structureNodes: ['开始', '结束'] });
    await manual.post(path, { op: 'draft', id, body: '初稿' });
    const loadProvider = vi.fn(async () => {
      await manual.post(path, { op: 'draft', id, body: '并发修改' });
      return null;
    });
    const api = mountHandlers({ db, loadProvider });
    await expect(api.post(path, { op: 'pressure_test', id })).rejects.toMatchObject({ status: 400 });
    const result = await api.post(path, { op: 'lens', id, lens: 'reviewer' });
    expect(result).toMatchObject({ project: { drafts: [{ body: '初稿' }, { body: '并发修改' }], activeLens: 'reviewer' } });
    expect(loadProvider).toHaveBeenCalledTimes(1);
    expect(snapshots).toHaveBeenCalledTimes(1);
    await expect(api.get(path)).resolves.toMatchObject({ projects: [(result as { project: unknown }).project], habits: [] });
  }, { postgres: false });
}, 25_000);

it('同一毫秒内连续写入的主干和草稿按学习者时钟逐次保留', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const path = '/api/studio-critique/projects';
    const api = mountHandlers({ db, loadProvider: async () => null });
    const id = 'same-millisecond';
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(Date.parse('2026-12-12T00:00:00Z'));
    try {
      await api.post(path, { op: 'create', id, title: '并发修改', goal: '保留每一步' });
      await api.post(path, { op: 'lock_spine', id, thesis: '边界', structureNodes: ['开始', '结束'] });
      await api.post(path, { op: 'draft', id, body: '同一毫秒内的草稿' });
      await expect(api.get(path)).resolves.toMatchObject({
        projects: [{
          id, stage: 'draft',
          spine: { pinned: true }, drafts: [{ body: '同一毫秒内的草稿' }],
        }],
      });
    } finally {
      vi.useRealTimers();
    }
  }, { postgres: false });
}, 25_000);

it('wires real lock_spine and studio-critique-skill with clean unconfigured fallback and real LLM path', async () => {
  const cfg = openStudioTestConfig('mangekyo-man54-sc-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
  try {
    await withLearnerDatabase(studioLearner, async db => {
      const degradedApi = mountHandlers({ db, loadProvider: async () => null });
      const created = (await degradedApi.post('/api/studio-critique/projects', {
        op: 'create', title: '缓存淘汰分析', kind: 'code', goal: '写清 LRU 并发边界与失效策略',
      })) as { project: { id: string; stage: string } };
      const pid = created.project.id;
      expect(created.project.stage).toBe('brief');

      // Cannot draft before locking pinned v0-spine
      await expect(
        degradedApi.post('/api/studio-critique/projects', { op: 'draft', id: pid, body: '直接写代码' }),
      ).rejects.toMatchObject({ status: 400 });

      // Lock v0-spine accepts newline-separated structure nodes
      const locked = (await degradedApi.post('/api/studio-critique/projects', {
        op: 'lock_spine', id: pid, thesisOrGoal: '读写分离保证 O(1) 淘汰', structureNodes: '哈希索引\n双向链表\n并发锁边界',
      })) as { project: { stage: string }; spine: { pinned: boolean; sticky: boolean; structureNodes: string[] } };
      expect(locked.project.stage).toBe('spine');
      expect(locked.spine).toMatchObject({ pinned: true, sticky: true, structureNodes: ['哈希索引', '双向链表', '并发锁边界'] });

      await degradedApi.post('/api/studio-critique/projects', {
        op: 'draft', id: pid, body: 'class LruCache {\n  get(k) { return this.map.get(k); }\n  set(k, v) { this.map.set(k, v); }\n}',
      });

      // Fallback macro critique works without model
      const fallbackCrit = (await degradedApi.post('/api/studio-critique/projects', { op: 'critique', id: pid, layer: 'macro' })) as {
        skillSource: string; degraded: boolean; project: { drafts: { annotations: { layer: string }[] }[] };
      };
      expect(fallbackCrit).toMatchObject({ skillSource: 'fallback', degraded: true });
      expect(fallbackCrit.project.drafts.at(-1)?.annotations[0]?.layer).toBe('macro');
      expect(fallbackCrit.project).toMatchObject({ allowedNextLayers: ['macro', 'meso'] });

      // Configured provider invokes real runStudioCritiqueSkill for meso critique + reader lens
      const llmApi = mountHandlers({
        db,
        loadProvider: async () => ({
          baseUrl: 'https://studio.local/v1', apiKey: 'test-key', model: 'critique-fixture', protocol: 'openai',
          activeProviderId: 'test', providers: [], allowSearch: false, exaApiKey: '',
        }) as unknown as ProviderSettings,
        transport: async (_endpoint, rawBody) => {
          const parsed = JSON.parse(rawBody) as { messages?: { role: string; content: string }[] };
          const user = parsed.messages?.find(m => m.role === 'user')?.content ?? '';
          return {
            model: 'critique-fixture',
            content: user.includes('reader_lens')
              ? JSON.stringify({ readerLensNote: '半年后维护者视角：未看到容量上限溢出处理。' })
              : JSON.stringify({
                  layer: 'meso',
                  annotations: [{ id: 'm1', quote: 'set(k, v)', observation: '缺少容量上限判断。', promptQuestion: '容量满时谁先淘汰？' }],
                }),
          };
        },
      });
      const llmCrit = (await llmApi.post('/api/studio-critique/projects', { op: 'critique', id: pid, layer: 'meso' })) as {
        skillSource: string; degraded: boolean; project: { drafts: { annotations: { id: string; layer: string }[] }[] };
      };
      expect(llmCrit).toMatchObject({ skillSource: 'llm', degraded: false });
      expect(llmCrit.project.drafts.at(-1)?.annotations[0]).toMatchObject({ id: 'm1', layer: 'meso' });
      expect(llmCrit.project).toMatchObject({ allowedNextLayers: ['macro', 'meso', 'micro'] });
      await expect(degradedApi.post('/api/studio-critique/projects', {
        op: 'critique', id: pid, layer: 'micro',
      })).resolves.toMatchObject({
        project: { drafts: [{ critiqueLayer: 'micro' }], allowedNextLayers: ['macro', 'meso', 'micro'] },
      });

      const lensRes = (await llmApi.post('/api/studio-critique/projects', { op: 'lens', id: pid, lens: 'future_maintainer' })) as {
        skillSource: string; degraded: boolean; readerLensNote: string;
      };
      expect(lensRes).toMatchObject({ skillSource: 'llm', degraded: false, readerLensNote: expect.stringContaining('半年后维护者') });

      // MAN-301: preserve all three anchored comments on a short draft through persistence.
      const shortCreated = (await degradedApi.post('/api/studio-critique/projects', {
        op: 'create', title: 'Rust 异步取消安全分析', kind: 'code', goal: '保证异步任务取消时不泄漏状态',
      })) as { project: { id: string; summaryMarkdown: string } };
      const spid = shortCreated.project.id;
      expect(shortCreated.project.summaryMarkdown).not.toMatch(/\(code\)|`draft`|v0-spine \(pinned\)|零污染/);
      await degradedApi.post('/api/studio-critique/projects', {
        op: 'lock_spine', id: spid, thesisOrGoal: '取消点前后必须满足状态不变量',
        structureNodes: '1. 状态封装\n2. Drop 兜底', counterTensions: '取消可能发生在任意 await',
      });
      const shortDraft = [
        'async fn send_once(tx: Sender) {',
        '    // transfer queued item',
        '    let item = pop();',
        '    tx.send(item).await;',
        '}',
      ].join('\n');
      await degradedApi.post('/api/studio-critique/projects', { op: 'draft', id: spid, body: shortDraft });
      const verboseApi = mountHandlers({
        db,
        loadProvider: async () => ({
          baseUrl: 'https://studio.local/v1', apiKey: 'test-key', model: 'critique-fixture', protocol: 'openai',
          activeProviderId: 'test', providers: [], allowSearch: false, exaApiKey: '',
        }) as unknown as ProviderSettings,
        transport: async () => ({
          model: 'critique-fixture',
          content: JSON.stringify({
            layer: 'macro',
            annotations: [{
              id: 'm-long', quote: 'tx.send(item).await',
              observation: '这段代码在 pop() 之后立即进入 await 挂起点，如果外部 select! 取消了当前 future，已经弹出的 item 就会永久丢失且无法回滚到原队列中。',
              promptQuestion: '你是否考虑改用 reserve() 先占坑再在同步阶段提交，从而确保在任意 await 边界被取消时队列状态仍然保持一致？',
            }, {
              id: 'm-queue', quote: 'pop()', observation: '这里已经改变队列。', promptQuestion: '取出后谁负责保留数据？',
            }, {
              id: 'm-send', quote: 'send_once', observation: '发送失败的处理尚未体现。', promptQuestion: '失败时调用者需要得到什么？',
            }],
          }),
        }),
      });
      const shortCrit = (await verboseApi.post('/api/studio-critique/projects', { op: 'critique', id: spid, layer: 'macro' })) as {
        rewriteGuardDegraded: boolean; project: { summaryMarkdown: string; drafts: { annotations: { layer: string }[] }[] };
      };
      expect(shortCrit.rewriteGuardDegraded).toBeUndefined();
      expect(shortCrit.project.drafts.at(-1)?.annotations).toMatchObject([
        { id: 'm-long', quote: 'tx.send(item).await' }, { id: 'm-queue', quote: 'pop()' }, { id: 'm-send', quote: 'send_once' },
      ]);
      expect(shortCrit.project.summaryMarkdown).toContain('已定主干');
      expect(shortCrit.project.summaryMarkdown).not.toMatch(/\(code\)|`draft`|v0-spine \(pinned\)|零污染/);
    }, { postgres: false });
  } finally {
    cfg.close();
  }
}, 25_000);

it('MAN-121 校验选段和语境，只返回一个问题，不保存作品或认知证据', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const path = '/api/studio-critique/pressure-test';
    const counterexampleQuestion = '两次写入同时到达时，先后顺序由谁决定？';
    const transport = vi.fn(async () => ({
      model: 'critique-fixture', content: JSON.stringify({ counterexampleQuestion }),
    }));
    const api = mountHandlers({
      db, transport,
      loadProvider: async () => ({
        baseUrl: 'https://studio.local/v1', apiKey: 'test-key', model: 'critique-fixture', protocol: 'openai',
        activeProviderId: 'test', providers: [], allowSearch: false, exaApiKey: '',
      }) as unknown as ProviderSettings,
    });
    const post = (span: string, draftBody = '假设' + span) => api.post(path, { draftBody, selectedSpan: '  ' + span + '  ' });
    for (const size of [9, 241]) await expect(post('字'.repeat(size))).rejects.toMatchObject({ status: 400 });
    await expect(post('句'.repeat(10), '另一份草稿')).rejects.toMatchObject({ status: 400 });
    expect(transport).not.toHaveBeenCalled();
    for (const size of [10, 240]) await expect(post('𠮷'.repeat(size))).resolves.toEqual({ counterexampleQuestion });
    expect(transport).toHaveBeenCalledTimes(2);
    await expect(api.get('/api/studio-critique/projects')).resolves.toEqual({ projects: [], habits: [] });
    await expect(api.get('/api/learner/autonomy-readiness')).resolves.toMatchObject({
      cognition: { forecastCount: 0, independentAttemptCount: 0 },
    });
  }, { postgres: false });
}, 25_000);
