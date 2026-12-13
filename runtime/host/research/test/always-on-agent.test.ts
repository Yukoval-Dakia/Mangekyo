import { createServer } from 'node:http';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  factId, openDurableJobs, readEffectiveDerivation, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { workbookAttemptType, workbookGradingVersion } from '@mangekyo/module-activity/views/workbook-values';
import { mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { isModelCompetitionOutput, modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { prepareClassroomHandout } from '../../knowledge/classroom-prep.ts';
import { FACULTY_CHILD_JOB_KIND, openFacultyOrchestrator, resolveCruiseBudgetUsd } from '../faculty-orchestrator.ts';
import { createModelCompetitionScheduler, createStudioPreSubmitAuthority } from '../faculty-signals.ts';

const id = (tag: string) => factId(stableId('always-on-test', tag));
const purposes = ['storage', 'teaching', 'background-research'];
const hooks = { async onFactsChanged() {}, async onSlotChanged() {} };

describe('PRD D07 cruiseBudgetUsd default', () => {
  it('defaults strictly to 0 when unset, blank, zero, or invalid and accepts explicit positive values', () => {
    expect(resolveCruiseBudgetUsd(undefined)).toBe(0);
    expect(resolveCruiseBudgetUsd('')).toBe(0);
    expect(resolveCruiseBudgetUsd('0')).toBe(0);
    expect(resolveCruiseBudgetUsd('-2')).toBe(0);
    expect(resolveCruiseBudgetUsd('not-a-number')).toBe(0);
    expect(resolveCruiseBudgetUsd('1.25')).toBe(1.25);
  });
});

describe('real LLM classroom_prep (prepareClassroomHandout)', () => {
  const localProvider = {
    activeProviderId: 'local',
    baseUrl: 'http://127.0.0.1:11434/v1',
    protocol: 'openai' as const,
    model: 'qwen-local',
    reasoningEffort: 'low',
    providers: [],
  };
  const paidCloudProvider = {
    ...localProvider,
    activeProviderId: 'cloud',
    baseUrl: 'https://api.openai.example/v1',
    apiKey: 'sk-test-secret',
    model: 'gpt-5',
  };

  it('calls the teaching model and validates explanation + question + GenUI 3.0 micro_canvas blocks', async () => {
    const transport = vi.fn(async () => ({
      model: 'qwen-local',
      content: JSON.stringify({
        blocks: [
          { id: 'exp-1', kind: 'explanation', title: '直觉与边界', markdown: '先确认参考系与受力条件。' },
          {
            id: 'q-1', kind: 'question', title: '随堂判定',
            snapshot: { prompt: '合外力为零时物体一定静止吗？', kind: 'short-answer' },
            gradingKey: { expected: '不一定', explanation: '也可能匀速直线运动。' },
          },
          {
            id: 'art-1', kind: 'artifact', title: '受力演示画布',
            view: {
              version: 2, id: 'inertia_demo', revision: 'r1', title: '惯性演示', fallback: '合外力为零保持原速度。',
              sections: [{
                id: 's1', title: '实验', layout: 'stack',
                nodes: [{
                  kind: 'micro_canvas', id: 'mc1', label: '滑块运动',
                  html: '<div><span id="v">匀速</span></div>',
                  script: 'window.MangekyoBridge?.setState({ speed: 2 });',
                  fallback: '合外力为零保持原速度。',
                }],
              }],
            },
          },
        ],
      }),
    }));

    const prepared = await prepareClassroomHandout(
      { topic: '牛顿第一定律与惯性', minutes: 20, conceptId: 'c1' },
      { loadProvider: async () => localProvider as never, transport },
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(prepared.source).toBe('model');
    expect(prepared.blocks).toHaveLength(3);
    expect(prepared.blocks.map(b => b.kind)).toEqual(['explanation', 'question', 'artifact']);
  });

  it('drops unsafe GenUI micro_canvas blocks while preserving valid explanation and question blocks', async () => {
    const transport = vi.fn(async () => ({
      model: 'qwen-local',
      content: JSON.stringify({
        blocks: [
          { id: 'exp-1', kind: 'explanation', title: '核心定义', markdown: '聚焦边界条件。' },
          {
            id: 'q-1', kind: 'question', title: '快速自测',
            snapshot: { prompt: '写出判定步骤', kind: 'rubric' },
            gradingKey: { explanation: '核对定义前提。' },
          },
          {
            id: 'bad-art', kind: 'artifact', title: '越界画布',
            view: {
              version: 2, id: 'bad_demo', revision: 'r1', title: '非法外链', fallback: '降级文本',
              sections: [{
                id: 's1', title: '非法', layout: 'stack',
                nodes: [{ kind: 'micro_canvas', id: 'mc_bad', label: 'bad', script: 'fetch("https://evil.example")', fallback: '降级' }],
              }],
            },
          },
        ],
      }),
    }));

    const prepared = await prepareClassroomHandout(
      { topic: '函数单调性', minutes: 15 },
      { loadProvider: async () => localProvider as never, transport },
    );
    expect(prepared.source).toBe('model');
    expect(prepared.blocks.map(b => b.kind)).toEqual(['explanation', 'question']);
  });

  it('degrades gracefully when offline/unconfigured and enforces PRD D07 budget=0 on background cruise', async () => {
    const unconfigured = await prepareClassroomHandout(
      { topic: '贝叶斯定理' },
      { loadProvider: async () => null },
    );
    expect(unconfigured.source).toBe('fallback');
    expect(unconfigured.reason).toBe('provider_unavailable');
    expect(unconfigured.blocks.some(b => b.kind === 'explanation')).toBe(true);
    expect(unconfigured.blocks.some(b => b.kind === 'question')).toBe(true);

    const cloudTransport = vi.fn();
    const budgetBlocked = await prepareClassroomHandout(
      { topic: '贝叶斯定理', backgroundCruise: true, budgetUsd: 0 },
      { loadProvider: async () => paidCloudProvider as never, transport: cloudTransport },
    );
    expect(cloudTransport).not.toHaveBeenCalled();
    expect(budgetBlocked.source).toBe('fallback');
    expect(budgetBlocked.reason).toBe('cruise_budget_zero');

    const failing = await prepareClassroomHandout(
      { topic: '热力学第二定律' },
      {
        loadProvider: async () => localProvider as never,
        transport: async () => {
          throw new Error('ECONNREFUSED');
        },
      },
    );
    expect(failing.source).toBe('fallback');
    expect(failing.blocks.length).toBeGreaterThanOrEqual(2);
  });

  it('MAN-140: constrains Day-1 first lesson to <=3 blocks (single aha + 1 question + optional artifact) and trims verbose multi-question quizzes', async () => {
    let sentSystemPrompt = '';
    let sentUserPayload = '';
    const transport = vi.fn(async (_ep: unknown, body: string) => {
      const parsed = JSON.parse(body) as { messages?: { role: string; content: string }[] };
      sentSystemPrompt = parsed.messages?.find(m => m.role === 'system')?.content ?? '';
      sentUserPayload = parsed.messages?.find(m => m.role === 'user')?.content ?? '';
      return {
        model: 'qwen-local',
        content: JSON.stringify({
          blocks: [
            { id: 'exp-1', kind: 'explanation', title: '直奔牛顿第一定律卡点', markdown: '先用冰面滑块极限特例点破：不受力也能匀速。' },
            { id: 'q-1', kind: 'question', title: '同骨架试手', snapshot: { prompt: '水平冰面无摩擦时推一下木块会怎样？', kind: 'short-answer' }, gradingKey: { expected: '匀速直线运动', explanation: '合外力为零保持原速度。今天这块已经打通了，明天我会挑一道换了场景的小题，花 1 分钟帮你验一下稳不稳。' } },
            { id: 'q-2', kind: 'question', title: '多余摸底题2', snapshot: { prompt: '第二题', kind: 'short-answer' }, gradingKey: { expected: 'b', explanation: 'b' } },
            { id: 'q-3', kind: 'question', title: '多余摸底题3', snapshot: { prompt: '第三题', kind: 'short-answer' }, gradingKey: { expected: 'c', explanation: 'c' } },
            { id: 'q-4', kind: 'question', title: '多余摸底题4', snapshot: { prompt: '第四题', kind: 'short-answer' }, gradingKey: { expected: 'd', explanation: 'd' } },
            {
              id: 'art-1', kind: 'artifact', title: '极简滑块对比',
              view: { version: 2, id: 'day1_slide', revision: 'r1', title: '滑块极限特例', fallback: '阻力趋零趋向匀速。', sections: [{ id: 's1', title: '特例', layout: 'stack', nodes: [{ kind: 'text', id: 't1', text: '把摩擦逐步降到 0' }] }] },
            },
          ],
        }),
      };
    });

    const day1 = await prepareClassroomHandout(
      { topic: '牛顿第一定律与惯性', minutes: 25, isDay1FirstLesson: true },
      { loadProvider: async () => localProvider as never, transport },
    );
    expect(sentSystemPrompt).toContain('isDay1FirstLesson=true');
    expect(sentSystemPrompt).toContain('≤3 块');
    expect(sentSystemPrompt).toContain('零 15 题摸底考');
    expect(sentUserPayload).toContain('"isDay1FirstLesson":true');
    expect(sentUserPayload).toContain('"maxBlocks":3');
    expect(sentUserPayload).toContain('"targetMinutes":3');
    expect(sentUserPayload).toContain('"minutes":3');
    expect(day1.source).toBe('model');
    expect(day1.isDay1FirstLesson).toBe(true);
    expect(day1.targetMinutes).toBe(3);
    expect(day1.blocks.length).toBeLessThanOrEqual(3);
    expect(day1.blocks.map(b => b.kind)).toEqual(['explanation', 'question', 'artifact']);
    expect(day1.blocks.filter(b => b.kind === 'question')).toHaveLength(1);

    const day1Fallback = await prepareClassroomHandout(
      { topic: '牛顿第一定律与惯性', isDay1FirstLesson: true },
      { loadProvider: async () => null },
    );
    expect(day1Fallback.source).toBe('fallback');
    expect(day1Fallback.isDay1FirstLesson).toBe(true);
    expect(day1Fallback.targetMinutes).toBe(3);
    expect(day1Fallback.blocks.map(b => b.kind)).toEqual(['explanation', 'question']);
    expect(JSON.stringify(day1Fallback.blocks)).toContain('自查');
    expect(JSON.stringify(day1Fallback.blocks)).not.toContain('明天我会挑一道换了场景的小题');

    // Normal lessons keep existing 2-6 block multi-question behavior untouched
    const normal = await prepareClassroomHandout(
      { topic: '牛顿第一定律与惯性', minutes: 25 },
      { loadProvider: async () => localProvider as never, transport },
    );
    expect(sentSystemPrompt).not.toContain('isDay1FirstLesson=true');
    expect(normal.isDay1FirstLesson).toBeUndefined();
    expect(normal.blocks).toHaveLength(6);
    expect(normal.blocks.filter(b => b.kind === 'question')).toHaveLength(4);
  });
});

describe('Always-On FacultyOrchestrator signal dispatch, model-competition scheduler, and preSubmit authority', () => {
  it(
    'runs model-competition@1 into slot, enforces cruiseBudgetUsd=0 for paid cloud, and dispatches all 4 signals',
    { timeout: 30_000 },
    async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const modules = await loadStudioTestModules('companion', 'content', 'activity');
      const host = studioHost(db);
      const write = factWriter(db, { learner: studioLearner, purpose: 'background-research' });
      const conceptId = id('concept-inertia');
      const questionId = id('question-inertia');
      const paperId = id('paper-inertia');
      const [a1, a2, a3] = [id('att-1'), id('att-2'), id('att-3')];
      const crystalId = id('crystal-1');
      const edgeId = id('edge-1');

      const attemptData = (aid: string) => ({
        paperId,
        requestId: `req-${aid}`,
        submittedAt: '2026-12-01T00:00:00.000Z',
        gradingVersion: workbookGradingVersion,
        paper: {
          title: '惯性与合外力',
          materialId: null,
          savedAt: '2026-12-01T00:00:00.000Z',
          questions: [{
            id: 'q1', kind: 'exact', prompt: '不受外力作用的物体做什么运动？',
            answers: ['匀速直线运动或静止'], selfCheck: false, explanation: null,
            sourceQuestionRef: { id: questionId, rev: 1 },
          }],
        },
        answers: { q1: '立即停下来' },
        feedback: [{
          questionId: 'q1', result: 'incorrect', answer: '立即停下来',
          expected: { kind: 'exact', values: ['匀速直线运动或静止'] },
          explanation: null, errorStage: 'modeling',
        }],
      });

      await write([
        { kind: 'create', id: conceptId, factType: 'content.asset', purpose: purposes,
          data: { kind: 'concept', title: '牛顿第一定律', body: '力是改变运动状态的原因' } },
        { kind: 'create', id: questionId, factType: 'content.asset', purpose: purposes,
          data: {
            kind: 'question', title: '惯性判断', promptBlockId: 'prompt',
            blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '不受外力作用的物体做什么运动？' } }],
          } },
        { kind: 'create', id: edgeId, factType: knowledgeEdgeType, purpose: purposes,
          data: {
            kind: 'targets_concept',
            from: { kind: 'question', sourceUse: { id: questionId, rev: 1, accessEpoch: '0' } },
            to: { kind: 'concept', sourceUse: { id: conceptId, rev: 1, accessEpoch: '0' } },
            sourceUses: [{ id: questionId, rev: 1, accessEpoch: '0' }, { id: conceptId, rev: 1, accessEpoch: '0' }],
            scope: '惯性',
          } },
        { kind: 'create', id: paperId, factType: 'activity.workbookPaper', purpose: purposes,
          data: { title: '惯性与合外力', materialId: null, savedAt: '2026-12-01T00:00:00.000Z', questions: [] } },
        { kind: 'create', id: a1, factType: workbookAttemptType, purpose: purposes, data: attemptData(a1) },
        { kind: 'create', id: a2, factType: workbookAttemptType, purpose: purposes, data: attemptData(a2) },
        { kind: 'create', id: a3, factType: workbookAttemptType, purpose: purposes, data: attemptData(a3) },
        { kind: 'create', id: crystalId, factType: mistakeCrystalType, purpose: purposes,
          data: {
            conceptId, patternKey: 'force_maintains_motion', rule: '总以为力维持运动而不是改变运动状态',
            supersedes: null,
            sourceRefs: [a1, a2, a3].map(aid => ({ id: aid, rev: 1 as Revision, accessEpoch: '0' as Tick, itemId: 'q1' })),
          } },
        ...[1, 2, 3].map(n => ({
          kind: 'create' as const, id: id(`note-${n}`), factType: 'activity.organizerNote', purpose: purposes,
          data: { title: `惯性笔记${n}`, markdown: `第${n}条错题复盘：合外力为零保持原速度。`, source: { id: conceptId } },
        })),
      ], 1);

      // 1. Debounced model-competition@1 scheduler populates learner.modelCompetition slot
      const scheduler = createModelCompetitionScheduler(db, { debounceMs: 20 });
      expect(scheduler.notifyFactsChanged([{ factType: workbookAttemptType, kind: 'create' }])).toBe(true);
      const derived = await scheduler.runNow();
      scheduler.stop();
      expect(derived).toContain(conceptId);
      const compSlot = await host.snapshot(tx =>
        readEffectiveDerivation(tx, { slotType: modelCompetitionType, slotKey: conceptId, requireCurrent: true }),
      );
      expect(compSlot && isModelCompetitionOutput(compSlot.value)).toBe(true);
      expect((compSlot?.value as { state?: string })?.state).toBe('observed');

      // 2. preSubmit authority discovers historical incorrect items
      const preSubmit = createStudioPreSubmitAuthority(db);
      const history = await host.snapshot(tx =>
        preSubmit.loadHistory!(tx, { learner: studioLearner, purpose: 'teaching', recipient: 'learner' }, id('other-paper')),
      );
      expect(history.length).toBeGreaterThanOrEqual(3);

      // 3. FacultyOrchestrator with cruiseBudgetUsd=0 + paid cloud provider:
      //    blocks paid LLM dispatches while still executing 0-LLM conceptual-surgery!
      const startedJobs: { kind: string; input: Record<string, unknown> }[] = [];
      const fakeJobs = openDurableJobs(db, {
        learner: studioLearner,
        handlers: {
          classroom_prep: { lane: 'user-async', run: async () => ({}) },
          adversarial_activity: { lane: 'interactive-fast', run: async () => ({}) },
          [FACULTY_CHILD_JOB_KIND]: { lane: 'bg-staff-speculative', run: async () => ({}) },
        },
      });
      onTestFinished(() => fakeJobs.stop());
      const origStart = fakeJobs.start.bind(fakeJobs);
      const spyJobs = {
        ...fakeJobs,
        start: async (kind: string, input: Record<string, unknown>) => {
          startedJobs.push({ kind, input });
          return origStart(kind, input);
        },
      };

      const facultyZeroCloud = openFacultyOrchestrator({
        db, modules, jobs: spyJobs, hooks, isResearchEnabled: async () => true,
        cruiseBudgetUsd: 0,
        loadProvider: async () => ({
          activeProviderId: 'cloud', baseUrl: 'https://api.openai.example/v1', apiKey: 'sk-paid',
          model: 'gpt-5', protocol: 'openai', reasoningEffort: 'low',
        } as never),
      });
      const zeroRes = await facultyZeroCloud.advance(
        { orchestratorRef: await facultyZeroCloud.requestOrchestratorRef(), wakeHint: { beat: 'medium', source: 'timer' } },
        new AbortController().signal,
      );
      expect(zeroRes.status).toBe('advanced');
      expect(startedJobs).toHaveLength(0);
      const blackboard = await host.snapshot(tx =>
        tx.query<{ data: { summary: string; detail: string } }>(
          'SELECT r.data FROM facts f JOIN fact_revs r ON (f.learner_id,f.id,f.current_rev)=(r.learner_id,r.fact_id,r.rev) ' +
            'WHERE f.type=$1',
          [blackboardEntryType],
        ),
      );
      expect(blackboard.rows.some(r => r.data.summary.includes('安静概念手术预案'))).toBe(true);

      // 4. FacultyOrchestrator with local zero-cost provider (even at cruiseBudgetUsd=0!)
      //    dispatches classroom_prep, adversarial_activity (spot_the_flaw), and living_mine!
      const localServer = createServer(async (req, res) => {
        for await (const _chunk of req) {
          // drain request body
        }
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            model: 'qwen-local',
            usage: { prompt_tokens: 16, completion_tokens: 12 },
            choices: [{
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  decisions: [],
                  inquiryProposals: [],
                  skipReason: 'signals_handled',
                }),
              },
            }],
          }),
        );
      });
      await new Promise<void>(resolve => localServer.listen(0, '127.0.0.1', resolve));
      onTestFinished(() => {
        localServer.closeAllConnections();
        localServer.close();
      });
      const { port } = localServer.address() as { port: number };
      let nowMs = Date.parse('2026-12-08T10:00:00.000Z');
      const facultyLocal = openFacultyOrchestrator({
        db, modules, jobs: spyJobs, hooks, isResearchEnabled: async () => true,
        cruiseBudgetUsd: 0,
        now: () => nowMs,
        loadProvider: async () => ({
          activeProviderId: 'local', baseUrl: `http://127.0.0.1:${port}/v1`,
          model: 'qwen-local', protocol: 'openai', reasoningEffort: 'low',
        } as never),
      });
      const localRes = await facultyLocal.advance(
        {
          orchestratorRef: await facultyLocal.requestOrchestratorRef(),
          cruiseAtMs: nowMs,
          wakeHint: { beat: 'medium', source: 'timer' },
        },
        new AbortController().signal,
      );
      expect(localRes.status).toBe('advanced');
      expect(startedJobs.some(j => j.kind === 'classroom_prep' && j.input.topic === '牛顿第一定律')).toBe(true);
      expect(startedJobs.some(j => j.kind === 'adversarial_activity' && j.input.kind === 'spot_the_flaw')).toBe(true);
      expect(startedJobs.some(j => j.kind === FACULTY_CHILD_JOB_KIND && j.input.targetKind === 'living_mine')).toBe(true);

      // Re-running cruise on a new tick does NOT duplicate classroom_prep / adversarial / living_mine!
      const countBefore = startedJobs.length;
      nowMs += 10 * 60_000;
      await facultyLocal.advance(
        {
          orchestratorRef: await facultyLocal.requestOrchestratorRef(),
          cruiseAtMs: nowMs,
          wakeHint: { beat: 'medium', source: 'timer' },
        },
        new AbortController().signal,
      );
      expect(startedJobs.length).toBe(countBefore);
    }, { postgres: false });
  });
});
