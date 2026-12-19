import { expect, vi } from 'vitest';
import {
  commandId, eraseOriginal, factId, listEffectRows, listPendingProposals, listWorkRows, openDurableJobs, readWork, relayPending,
  type Db, type FactChange, type FactId, type Json, type Revision,
} from '@mangekyo/kernel/host-api';
import { AgentError } from '@mangekyo/executor-agent-platform';
import { mapAgentErrorToTeachingError } from '@mangekyo/teaching/authoring-shared';
import { createLanePreemptionController } from '@mangekyo/temporal';
import { mutateFactAccess, seedStudioFact, simpleQuestionAsset, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost, studioLearner, teachingRead } from '../../core/identity.ts';
import { acceptHook, hooks, hookSlot, observeExamTaper, onLearningChanges, onMasterySignals, relayHook } from '../event-hooks.ts';
import { FACULTY_CRUISE_EFFECT_LABEL, openFacultyOrchestrator } from '../faculty-orchestrator.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import { MAINTENANCE_CALL_LABEL, MAINTENANCE_LABEL, openKnowledgeMaintenance, saveLiveOverlays } from '../research-maintenance.ts';
import { questionMetaDraftId, questionStateId } from '@mangekyo/module-content/views/question-state';
import { openResearch } from '../research.ts';
import { openTransparency } from '../transparency.ts';
import { agentSources, schedule_agent_job } from '../schedule-agent-job.ts';

const step = { skillId: 'maintenance', basisDigest: 'a', signal: new AbortController().signal };
const sourceId = factId(stableId('man300-source'));
const create: FactChange = {
  kind: 'create', ref: { learner: studioLearner, id: sourceId, rev: 1 as Revision }, factType: 'activity.textMaterial',
};
async function seed(db: Db) {
  const host = studioHost(db);
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, sourceId, create.factType, { text: '仅教学的原件' })));
  return host.snapshot(async tx => agentSources([await teachingRead(tx).fact(sourceId, { mode: 'following' })]));
}

studioPgTest('MAN-300 Temporal 前台占用同步中断运行中的技能，取消不计入三击', async db => {
  const lanes = createLanePreemptionController();
  const task = lanes.registerPreemptible();
  const started = Promise.withResolvers<void>();
  const running = schedule_agent_job.execute(db, { ...step, signal: task.signal }, async signal => {
    started.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return performance.now();
  });
  await started.promise;
  const at = performance.now();
  const release = lanes.beginInteractive();
  try {
    expect(task.signal.aborted).toBe(true);
    await expect(running).rejects.toThrow();
    expect(performance.now() - at).toBeLessThan(200);
  } finally {
    task.dispose();
    release();
  }
});

studioPgTest('MAN-300 同依据连续失败与无效合计三次熔断，有效结果清零，新依据可执行', async db => {
  const run = (value: boolean) => schedule_agent_job.execute(db, step, async () => ({ proposals: value ? ['ok'] : [] }));
  await run(false);
  await run(true);
  await run(false);
  await expect(schedule_agent_job.execute(db, step, async () => { throw Error('failed'); })).rejects.toThrow('failed');
  await run(false);
  const invoke = vi.fn(async () => true);
  await expect(schedule_agent_job.execute(db, step, invoke)).rejects.toMatchObject({ responseCode: 'circuit_breaker_open' });
  expect(invoke).not.toHaveBeenCalled();
  expect(await schedule_agent_job.execute(db, { ...step, basisDigest: 'b' }, invoke)).toBe(true);
  // 真实技能包装结构 { proposal: { shouldAct: false }, usage } 与 { output: { verdict: 'rework' }, usage } 同样计入三击熔断。
  const wrapped = { ...step, basisDigest: 'wrapped-invalid' };
  await schedule_agent_job.execute(db, wrapped, async () => ({ proposal: { shouldAct: false }, usage: {} }));
  await schedule_agent_job.execute(db, wrapped, async () => ({ output: { verdict: 'rework' }, usage: {} }));
  await schedule_agent_job.execute(db, wrapped, async () => ({ output: { proposals: [] }, usage: {} }));
  const blocked = vi.fn(async () => ({ output: { verdict: 'pass' }, usage: {} }));
  await expect(schedule_agent_job.execute(db, wrapped, blocked)).rejects.toMatchObject({ responseCode: 'circuit_breaker_open' });
  expect(blocked).not.toHaveBeenCalled();
});

studioPgTest('MAN-300 同一天共享支出上限，关怀和考前禁止调用', async db => {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  const care = openCarePause(db, companion);
  await openResearch(db, activity, companion).configure({
    revision: 0, enabled: true, requestId: 'man300-config', dailyBudgetUsd: 0.1, confirmPaidResearch: true,
  });
  const paid = vi.fn(async () => true);
  const run = () => schedule_agent_job.execute(db, step, async () => {
    await openFacultyBudget(db, 0).reserve(60_000, false).catch(cause => {
      throw mapAgentErrorToTeachingError(new AgentError('model_failed', 'blocked', { cause }));
    });
    return paid();
  });
  await run();
  for (let i = 0; i < 4; i++)
    await expect(run()).rejects.toMatchObject({ responseCode: 'faculty_budget_exhausted' });
  await care.pause('man300-pause');
  await expect(run()).rejects.toMatchObject({ responseCode: 'care_paused' });
  await care.resume();
  const date = new Intl.DateTimeFormat('en-CA').format(Date.now());
  await studioHost(db).lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, stableId('man300-exam'), 'plan.rule', { kind: 'exam', date, scope: [], weights: [] }, ['storage'])));
  await expect(run()).rejects.toMatchObject({ responseCode: 'exam_taper' });
  expect(paid).toHaveBeenCalledTimes(1);
  expect(await observeExamTaper(db, Date.now())).toMatchObject({ stage: 'exam_day' });
  expect(await observeExamTaper(db, Date.now())).toBeUndefined();
});

for (const change of [{ retract: true }, { purpose: ['storage'], bumpEpoch: true }, 'erase'] as const) {
  studioPgTest('MAN-300 在途与排队作业取消，迟到结果不得生效 ' + JSON.stringify(change), async db => {
    const sources = await seed(db);
    const started = Promise.withResolvers<void>();
    const publish = vi.fn();
    const run = () => schedule_agent_job.execute(db, { ...step, sources }, async signal => {
      started.resolve();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return 'late';
    }).then(publish);
    const running = run();
    await started.promise;
    if (change === 'erase') {
      await eraseOriginal(db, { learner: studioLearner }, {
        actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-source')), root: sourceId, expectedRev: 1,
      }, async () => ({ ids: [sourceId], commandTypes: [] }), async () => {});
    } else await mutateFactAccess(db, sourceId, change);
    await expect(running).rejects.toMatchObject({ responseCode: 'basis_stale' });
    await expect(run()).rejects.toMatchObject({ responseCode: 'basis_stale' });
    expect(publish).not.toHaveBeenCalled();
  });
}

studioPgTest('MAN-300 冷却和事件工作单同事务提交，重开宿主后仍去重，回滚不占冷却', async db => {
  await seed(db);
  const emit = (rollback = false) => studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
    await onLearningChanges(tx, tick, [create]);
    if (rollback) throw Error('rollback');
  }));
  const work = () => studioHost(db).snapshot(tx => listWorkRows(tx, { slotTypes: [hookSlot] }));
  await expect(emit(true)).rejects.toThrow('rollback');
  expect(await work()).toHaveLength(0);
  await emit();
  await emit();
  const rows = await work();
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0]!.slotKey)).toEqual({
    event: 'source.ingested', eventTrigger: 'material_ingested', sources: [{ id: sourceId, rev: 1, epoch: expect.any(String) }],
  });
  expect(JSON.stringify(rows)).not.toContain('仅教学的原件');
  // An unsupported work item gets a receipt without forwarding its payload.
  await studioHost(db).lockedTx(tx => tx.withLearnerWrite(tick => schedule_agent_job.wake(tx, tick, {
    slotType: hookSlot, deriver: 'studio/agent-hook-v1',
    slotKey: JSON.stringify({ eventTrigger: 'material_ingested', sources: [], obsoleteInstruction: 'review' }),
  })));
  expect(await work()).toHaveLength(2);
  const [content, activity] = await loadStudioTestModules('content', 'activity');
  const paused = vi.fn(async () => true);
  const agent = vi.fn();
  const { runJob } = openKnowledgeMaintenance(db, { content, activity, carePause: { paused }, agent });
  const jobs = openDurableJobs(db, {
    learner: studioLearner, handlers: { research_maintenance: { lane: 'bg-staff-speculative', run: runJob } },
  });
  try {
    await relayPending(db, async (ref, id) => {
      const row = await readWork(db, ref);
      if (row?.slotType === hookSlot) await relayHook(db, jobs, row.slotKey, ref, id);
    });
    const queued = await jobs.list();
    expect(queued).toMatchObject([{ lane: 'bg-staff-speculative', input: { eventTrigger: 'material_ingested' } }]);
    expect(JSON.stringify(queued)).not.toContain('仅教学的原件');
    const skipped = await studioHost(db).snapshot(tx => listEffectRows(tx, { label: 'event-hook-skip-v1', state: 'done' }));
    expect(skipped.map(({ input, result }) => ({ input, result }))).toEqual([
      { input: {}, result: { ran: false, reason: 'unsupported_instruction' } },
    ]);
    const old = await jobs.start('research_maintenance', { force: false, obsoleteInstruction: 'review' });
    expect(await jobs.executeJob(old.id)).toMatchObject({ status: 'done', result: { ran: false, reason: 'unsupported_instruction' } });
    expect(paused).not.toHaveBeenCalled();
    expect(await jobs.executeJob(queued[0]!.id)).toMatchObject({ result: { ran: false, reason: 'care_paused' } });
    expect(paused).toHaveBeenCalledOnce();
    expect(agent).not.toHaveBeenCalled();
    const later = Date.now() + 3_600_001;
    const next = await studioHost(db).lockedTx(tx => tx.withLearnerWrite(tick =>
      acceptHook(tx, tick, hooks.source, 'source.ingested', 1, later)));
    expect(next).toEqual(hooks.source.action);
  } finally {
    jobs.stop();
  }
});

studioPgTest('MAN-370 / MAN-524 只带入获准概念，截断后减量一次，重放不重复提议或记账', async db => {
  const modules = await loadStudioTestModules('activity', 'companion', 'content', 'plan');
  const [activity, companion, content] = modules;
  const { send } = studioTestCommands(db, modules, 'maintenance', 'teaching');
  const ids = ['测量', '单位', '仅保存'].map(key => factId(stableId('maintenance', key)));
  for (const [i, id] of ids.entries()) {
    await send('activity.saveWorkspaceEntry', 'entry-' + i, {
      id, purpose: i < 2 ? 'teaching' : 'storage', basis: [],
      entry: { kind: 'concept', title: '概念' + i, body: '记录测量结果', tags: [], links: [] },
    });
  }
  await openResearch(db, activity, companion).configure({
    revision: 0, enabled: true, requestId: 'maintenance-config', dailyBudgetUsd: 1, confirmPaidResearch: true,
  });
  const { runJob } = openKnowledgeMaintenance(db, {
    activity, content, carePause: openCarePause(db, companion), loadProvider: async () => mockProviderSettings(),
  });
  const proposal = {
    shouldAct: true, rationale: '量纲关联',
    suggestedEdges: [{ fromId: ids[0], toId: ids[1], kind: 'related_to', rationale: '量纲关联' }],
  };
  const rates = { default: { model: 'fixture-model', inputPerMillion: 1, outputPerMillion: 2 } };
  vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', JSON.stringify(rates));
  const requests: string[] = [];
  const replies = [
    { finish_reason: 'stop', content: '{}' },
    { finish_reason: 'stop', content: '{"nested":{"shouldAct":false}' },
    { finish_reason: 'length', content: '{"shouldAct":false}' },
    { finish_reason: 'stop', content: JSON.stringify(proposal) },
  ];
  const sendModel = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    requests.push(String(init?.body));
    const { finish_reason, content } = replies.shift()!;
    return Response.json({
      choices: [{ finish_reason, message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 40, completion_tokens: 12 },
    });
  });
  const read = (label: string) => studioHost(db).snapshot(tx => listEffectRows(tx, { label, state: 'done' }));
  const jobs = openDurableJobs(db, {
    learner: studioLearner, handlers: { research_maintenance: { lane: 'bg-staff-speculative', run: runJob } },
  });
  try {
    const failed = await jobs.start('research_maintenance', { force: true, requestId: 'invalid-maintenance' });
    expect(await jobs.executeJob(failed.id)).toMatchObject({ status: 'failed', error: { code: 'provider_response' } });
    expect(requests).toHaveLength(2);
    expect(await read(MAINTENANCE_CALL_LABEL)).toMatchObject([
      { result: { completed: false, outputs: ['invalid', 'invalid'] } },
    ]);
    expect(await read(MAINTENANCE_LABEL)).toMatchObject([
      { result: { failureCodes: ['provider_response'] } },
    ]);
    await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick =>
      seedStudioFact(tx, tick, factId(stableId('maintenance-signal')), 'activity.textMaterial',
        { title: '新信号', text: '新增学习材料' }, ['storage', 'teaching', 'background-research'])));
    const job = await jobs.start('research_maintenance', { force: false, eventTrigger: 'material_ingested' });
    const done = { status: 'done', result: { ran: true, proposedEdges: 1 } };
    expect(await jobs.executeJob(job.id)).toMatchObject(done);
    const reserved = await read('faculty-daily-budget-v1');
    expect(reserved).toHaveLength(1);
    expect(await jobs.executeJob(job.id)).toMatchObject(done);
    expect(await read('faculty-daily-budget-v1')).toEqual(reserved);
    expect(requests).toHaveLength(4);
    for (const body of requests) expect(ids.filter(id => body.includes(id))).toEqual(ids.slice(0, 2));
    expect(JSON.parse(requests[1]!).max_tokens).toBeLessThan(JSON.parse(requests[0]!).max_tokens);
    expect(await read(MAINTENANCE_CALL_LABEL)).toContainEqual(expect.objectContaining({
      result: expect.objectContaining({ completed: true, outputs: ['truncated', 'accepted'] }),
    }));
    expect(await read(MAINTENANCE_LABEL)).toMatchObject([
      { result: { proposedEdges: 1, inputTokens: 80, outputTokens: 24 } },
      { result: { failureCodes: ['provider_response'] } },
    ]);
    expect(await studioHost(db).snapshot(async tx => (await listPendingProposals(tx)).rows)).toHaveLength(1);
  } finally {
    sendModel.mockRestore();
    vi.unstubAllEnvs();
    jobs.stop();
  }
});

studioPgTest('MAN-300 源撤回时取消待投递的耐久任务', async db => {
  const sources = await seed(db);
  const jobs = openDurableJobs(db, {
    learner: studioLearner, handlers: { research_maintenance: { lane: 'bg-staff-speculative', run: async () => ({}) } },
  });
  try {
    const input = { requestId: 'man300-queued', sources };
    const job = await schedule_agent_job.enqueue(jobs, 'research_maintenance', input);
    await mutateFactAccess(db, sourceId, { retract: true });
    expect(await schedule_agent_job.admit(db, jobs, { id: job.id, input })).toBe(false);
    expect(await jobs.get(job.id)).toMatchObject({ status: 'cancelled' });
  } finally {
    jobs.stop();
  }
});

studioPgTest('MAN-300 遗忘阈值和间隔后复学使用独立冷却，重复投影不追加工作', async db => {
  const now = Date.now();
  const occurredAt = new Date(now).toISOString();
  const snapshot = {
    mastery: new Map<string, { masteryCrossingAt?: string }>([['concept', {}]]),
    forecasts: [{ crossingAt: new Date(now - 2 * 3_600_000).toISOString() }],
    attempts: [{ occurredAt }, { occurredAt: new Date(now - 8 * 86_400_000).toISOString() }],
  };
  const host = studioHost(db);
  const evaluate = () => host.lockedTx(tx => onMasterySignals(tx, snapshot, now));
  await evaluate();
  const work = () => host.snapshot(tx => listWorkRows(tx, { slotTypes: [hookSlot] }));
  const pending = await work();
  expect(pending.map(row => JSON.parse(row.slotKey).event).sort())
    .toEqual(['cognition.forgetting_threshold', 'learner.reentry_after_gap']);
  await evaluate();
  expect(await work()).toEqual(pending);
});

studioPgTest('MAN-300 再解读共用提议命令，重放保留原提议且不改写历史作答', async db => {
  const [companion] = await loadStudioTestModules('companion');
  const host = studioHost(db);
  const attemptId = factId(stableId('man300-overlay'));
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, attemptId, 'activity.workbookAttempt', { answers: { q: '3' } })));
  const save = (at: number) => host.lockedTx(tx => saveLiveOverlays(tx, host.boundHandler([companion], createStudioCommandHooks(), tx), [{
    attemptId, targetSlot: 'derived_error_analysis', targetLayer: 'live_overlay', provenance: 'system_inference',
    content: '核对题目条件', rationale: '可能漏读', mutatesFrozenAttempt: false, preservesSticky: true, undo_token: 'undo',
  }], 'man300-overlay', at));
  const saved = await save(1_000);
  expect(saved).toMatchObject([{ attemptId, ref: { rev: 1, type: 'companion.liveOverlayProposal' } }]);
  expect(await save(2_000)).toEqual(saved);
  const attempt = await host.snapshot(tx => teachingRead(tx).fact(attemptId, { mode: 'following' }));
  expect(attempt).toMatchObject({ ref: { rev: 1 }, value: { answers: { q: '3' } } });
});

function gardenQuestion(title: string) {
  const asset = simpleQuestionAsset(title, '1+1');
  asset.blocks.push({ id: 'answer', parentId: null, body: { kind: 'text', text: '2' } });
  return asset;
}

studioPgTest('MAN-660 单题园艺非法引用隔离不中断维护记账与晨报', async db => {
  const [activity, content, companion] = await loadStudioTestModules('activity', 'content', 'companion');
  const [q1, q2] = ([factId(stableId('man660-q1')), factId(stableId('man660-q2'))] as [FactId, FactId]).sort();
  const host = studioHost(db), c = factId(stableId('man660-c'));
  const badId = factId(stableId('man660-bad'));
  const ref = (id: string) => JSON.stringify({ v: 1, fact: { id, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' } });
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, c, 'content.asset',
      { kind: 'concept', title: '概念', blocks: [] }, ['storage', 'teaching']);
    const draft = factId(stableId('man675-draft'));
    for (const q of [q1, q2, draft]) {
      const asset = q === draft ? simpleQuestionAsset('待完善') : gardenQuestion(q === q1 ? '题一' : '题二');
      await seedStudioFact(tx, tick, q, 'content.asset', asset, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, await questionStateId(q), 'content.questionState',
        { questionId: q, restrictions: [], last: null, recheck: 0 }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, await questionMetaDraftId({ learner: studioLearner, id: q, rev: 1 as never }),
        'content.questionMetaDraft', { id: q, expectedRev: 1, append_metadata: null, basis: [], sticky: false }, ['storage', 'teaching']);
    }
  }));
  const usage = { model: 'fixture-model', durationMs: 1, inputTokens: 10, outputTokens: 5 };
  const { run } = openKnowledgeMaintenance(db, {
    activity, content, carePause: openCarePause(db, companion), loadProvider: async () => mockProviderSettings(),
    agent: async () => ({ proposal: { shouldAct: true, rationale: '整理', suggestedEdges: [], suggestedPrepNote: {
      title: '课前笔记', focusConceptIds: [c], summary: '回顾', actionSteps: ['先读题'] } }, usage }) as never,
    gardenMeta: async input => ({ draft: { questionId: input.questionId, rationale: '园艺', solutions: [],
      tags: input.questionId === q2 ? [{ kind: 'target_skill', term: '保留', scope: '题', source_ref: ref(q2) }]
        : [{ kind: 'target_skill', term: '幻觉', scope: '题', source_ref: ref(badId) },
          { kind: 'bad', term: '坏', scope: '题', source_ref: ref(q1) }] }, usage }) as never,
  });
  const result = await run({ force: true });
  expect(result).toMatchObject({ ran: true, zeroOutputStreak: 0, failureCodes: [], gardenedQuestionMeta: 1,
    nonFatalFailures: { count: 2, reasons: ['question_meta_tags_source_ref', 'question_meta_proposal_invalid'] } });
  const pending = await host.snapshot(tx => listPendingProposals(tx, 10, ['content.proposeQuestionMeta']));
  expect(pending.rows).toMatchObject([{ input: { id: q2, append_metadata: { tags: [{ term: '保留', source_ref: ref(q2) }] } } }]);
  expect((await openTransparency(db).overnightDigest()).outcomes).toMatchObject([{ kind: 'prep_note', title: '课前笔记' }]);
  const effects = await host.snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_LABEL }));
  expect(effects).toMatchObject([{ result: { inputTokens: 30, outputTokens: 15, zeroOutputStreak: 0 } }]);
  expect(JSON.stringify([pending.rows, effects])).not.toContain(badId);
  const metaRows = await host.snapshot(tx => tx.query("SELECT data FROM fact_revs WHERE fact_id IN (SELECT id FROM facts WHERE type='content.questionMetaDraft')"));
  expect([metaRows.rows.length, JSON.stringify(metaRows.rows).includes(badId)]).toEqual([3, false]);
});

studioPgTest('MAN-675 无待办跳过巡航，不发请求也不创建模型效果', async db => {
  const loadProvider = vi.fn(async () => mockProviderSettings());
  const faculty = openFacultyOrchestrator({
    db, modules: [], cruiseBudgetUsd: 1, loadProvider, isResearchEnabled: async () => true,
  });
  const result = await faculty.advance({ orchestratorRef: stableId('man675') }, step.signal);
  expect(result).toMatchObject({ status: 'skipped', recheckAtMs: expect.any(Number) });
  expect(loadProvider).not.toHaveBeenCalled();
  const effects = await studioHost(db).snapshot(tx => listEffectRows(tx, { label: FACULTY_CRUISE_EFFECT_LABEL }));
  expect(effects).toEqual([]);
});

studioPgTest('MAN-675 后台维护连续三轮空决策，下一轮在模型调用前熔断', async db => {
  const [activity, content, companion] = await loadStudioTestModules('activity', 'content', 'companion');
  const host = studioHost(db);
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const title of ['单位', '量纲']) {
      const id = factId(stableId('man675', title));
      await seedStudioFact(tx, tick, id, 'content.asset', { kind: 'concept', title, blocks: [] });
    }
  }));
  const empty = { shouldAct: false, rationale: '', suggestedEdges: [], suggestedSummaryUpdates: [] };
  const usage = { model: 'fixture-model', durationMs: 1 };
  const agent = vi.fn(async () => ({ proposal: empty, usage }));
  const { run } = openKnowledgeMaintenance(db, {
    activity, content, agent, carePause: openCarePause(db, companion), loadProvider: async () => mockProviderSettings(),
  });
  const start = Date.now();
  const cruise = (i: number) => run({ now: () => new Date(start + i * 7_200_000) });
  for (const i of [1, 2, 3]) {
    expect(await cruise(i)).toMatchObject({ ran: true, zeroOutputStreak: i, failureCodes: [] });
  }
  expect(await cruise(4)).toMatchObject({ ran: false, reason: 'circuit_breaker_open' });
  expect(agent).toHaveBeenCalledTimes(3);

  const conceptId = factId(stableId('man675-new'));
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, conceptId,
    'content.asset', { kind: 'concept', title: '速度', blocks: [] }, ['storage', 'teaching'])));
  const question = { conceptId, prompt: '2+2 等于多少？', answer: '4', explanation: '相加', rationale: '检查' };
  const verifyQuestion = vi.fn(async () => ({
    status: 'verified' as const, method: 'dual_solve' as const, solverAnswers: ['4', '4'], pythonChecked: false,
  }));
  const next = openKnowledgeMaintenance(db, {
    activity, content, verifyQuestion, carePause: openCarePause(db, companion),
    loadProvider: async () => mockProviderSettings(),
    agent: async () => ({ proposal: { ...empty, shouldAct: true, suggestedQuestions: [question] }, usage }),
  });
  const retry = (days: number) => next.run({ now: () => new Date(start + days * 86_400_000) });
  expect(await retry(1)).toMatchObject({ authoredQuestions: 1, zeroOutputStreak: 0 });
  expect(await retry(5)).toMatchObject({ ran: true, authoredQuestions: 0 });
  expect(verifyQuestion).toHaveBeenCalledTimes(1);
  expect((await host.snapshot(tx => listPendingProposals(tx))).rows).toEqual([]);
});


for (const mode of ['ocr', 'retract', 'hold', 'erase'] as const) {
  studioPgTest(`MAN-662 维护并发 ${mode}：步骤依据收窄、结算拒绝可审计、用量诚实`, async db => {
    const [activity, content, companion] = await loadStudioTestModules('activity', 'content', 'companion');
    const host = studioHost(db);
    const q = factId(stableId('man662-q'));
    const c = factId(stableId('man662-c'));
    const ocrMat = factId(stableId('man662-ocr-material'));
    const ocrDoc = factId(stableId('intake-document', ocrMat));
    const metaId = await questionMetaDraftId({ learner: studioLearner, id: q, rev: 1 as never });
    const ref = (id: string) => JSON.stringify({
      v: 1, fact: { id, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' },
    });
    const usage = { model: 'fixture-model', durationMs: 1, inputTokens: 10, outputTokens: 5 };
    const writer = factWriter(db, { learner: studioLearner, purpose: 'teaching' });
    const pendingDoc = {
      materialId: ocrMat,
      title: '在途拍卷',
      purposePreset: 'learning',
      requestedExtraction: 'vision_llm',
      original: { name: 'paper.png', mediaType: 'image/png', size: 8, sha256: '0'.repeat(64) },
      extraction: {
        status: 'pending', method: 'vision_llm', text: '', error: null, warnings: [],
        pages: null, truncated: false, characterCount: 0, stage: 'queued',
      },
    };
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, c, 'content.asset',
        { kind: 'concept', title: '概念', blocks: [] }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, q, 'content.asset',
        gardenQuestion('题一'), ['storage', 'teaching']);
      await seedStudioFact(tx, tick, await questionStateId(q), 'content.questionState',
        { questionId: q, restrictions: [], last: null, recheck: 0 }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, metaId, 'content.questionMetaDraft',
        { id: q, expectedRev: 1, append_metadata: null, basis: [], sticky: false }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, ocrMat, 'activity.textMaterial',
        { title: '在途拍卷', text: '正在识别' }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, ocrDoc, 'activity.intakeDocument', pendingDoc, ['storage', 'teaching']);
    }));
    let calls = 0;
    let upgraded = false;
    const { run } = openKnowledgeMaintenance(db, {
      activity,
      content,
      carePause: openCarePause(db, companion),
      loadProvider: async () => mockProviderSettings(),
      agent: async context => {
        calls += 1;
        expect(JSON.stringify(context)).not.toContain('在途拍卷');
        return { proposal: { shouldAct: false, rationale: '巡查' }, usage } as never;
      },
      gardenMeta: async input => {
        calls += 1;
        if (mode === 'ocr' && !upgraded) {
          upgraded = true;
          await writer([
            {
              kind: 'correct', id: ocrMat, expectedRev: 1 as Revision,
              data: { title: '在途拍卷', text: 'OCR 完成', savedAt: new Date().toISOString() },
            },
            {
              kind: 'correct', id: ocrDoc, expectedRev: 1 as Revision,
              data: {
                ...pendingDoc,
                extraction: {
                  status: 'ok', method: 'vision_llm', text: 'OCR 完成', error: null, warnings: [],
                  pages: 1, truncated: false, characterCount: 6, stage: 'ready',
                },
              },
            },
          ], 1);
        } else if (mode === 'retract') {
          await mutateFactAccess(db, q, { retract: true });
        } else if (mode === 'hold') {
          await host.lockedTx(tx => tx.withLearnerWrite(tick =>
            seedStudioFact(tx, tick, stableId('man662-hold'), 'companion.memoryHold',
              { target: q, held: true }, ['storage'])));
        } else if (mode === 'erase') {
          await eraseOriginal(db, { learner: studioLearner }, {
            actor: 'learner', confirmed: true, requestId: commandId(stableId('man662-erase')),
            root: metaId, expectedRev: 1,
          }, async () => ({ ids: [metaId], commandTypes: [], hasObject: false }), async () => {});
        }
        return {
          draft: {
            questionId: input.questionId,
            rationale: '园艺',
            solutions: [],
            tags: [{
              kind: 'target_skill', term: mode === 'ocr' ? '保留' : '受限', scope: '题',
              source_ref: ref(input.questionId),
            }],
          },
          usage,
        } as never;
      },
    });
    const result = await run({ force: true });
    const callRows = await host.snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_CALL_LABEL }));
    const runRows = await host.snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_LABEL }));
    const pending = await host.snapshot(tx => listPendingProposals(tx, 10, ['content.proposeQuestionMeta']));
    expect(calls).toBe(2);
    expect(callRows.some(row => row.state === 'started')).toBe(false);
    if (mode === 'ocr') {
      expect(result).toMatchObject({ ran: true, failureCodes: [], gardenedQuestionMeta: 1 });
      expect(runRows).toMatchObject([{ result: { inputTokens: 20, outputTokens: 10, failureCodes: [] } }]);
      expect(pending.rows).toHaveLength(1);
      expect((await db.query('SELECT current_rev FROM facts WHERE id=ANY($1)', [[ocrMat, ocrDoc]])).rows)
        .toEqual([{ current_rev: 2 }, { current_rev: 2 }]);
    } else if (mode === 'erase') {
      expect(result).toMatchObject({ ran: true, failureCodes: ['basis_stale'], gardenedQuestionMeta: 0 });
      expect(runRows).toMatchObject([{ result: { inputTokens: 20, outputTokens: 10, failureCodes: ['basis_stale'] } }]);
      expect(pending.rows).toHaveLength(0);
      const receipts = await host.snapshot(tx => tx.query<{
        settlement: string; owner_kind: string; step_key: string;
      }>('SELECT settlement, owner_kind, step_key FROM erased_effect_receipts WHERE learner_id=$1', [studioLearner]));
      expect(receipts.rows).toMatchObject([{
        settlement: 'unknown', owner_kind: 'session', step_key: expect.stringContaining('garden:'),
      }]);
      expect(callRows.filter(row => row.state === 'unknown')).toHaveLength(0);
    } else {
      const rejected = callRows.filter(row => row.state === 'unknown');
      expect(result).toMatchObject({ ran: true, failureCodes: ['basis_stale'], gardenedQuestionMeta: 0 });
      expect(rejected).toMatchObject([{ result: { rejected: true, status: 409, code: 'basis_stale' } }]);
      expect(JSON.stringify([rejected, pending.rows, runRows])).not.toContain('受限');
      expect(runRows).toMatchObject([{ result: { inputTokens: 20, outputTokens: 10, failureCodes: ['basis_stale'] } }]);
      expect(pending.rows).toHaveLength(0);
    }
  });
}

for (const mode of ['hold', 'epoch'] as const) {
  const name = `MAN-662 传递上游依赖在途 ${mode === 'hold' ? '暂缓' : '访问代次变更'} 时拦截发布`;
  studioPgTest(name, async db => {
    const [activity, content, companion] = await loadStudioTestModules('activity', 'content', 'companion');
    const host = studioHost(db);
    const q = factId(stableId('man662-transitive-q'));
    const m = factId(stableId('man662-transitive-m'));
    const ref = (id: string) => JSON.stringify({
      v: 1, fact: { id, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' },
    });
    const usage = { model: 'fixture-model', durationMs: 1, inputTokens: 10, outputTokens: 5 };
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, m, 'content.asset',
        { kind: 'concept', title: '上游材料', blocks: [] }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, q, 'content.asset', {
        ...gardenQuestion('依赖上游的题目'),
        basis: [{ id: m, rev: 1, epoch: '0', type: 'content.asset' }],
      }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, await questionStateId(q), 'content.questionState',
        { questionId: q, restrictions: [], last: null, recheck: 0 }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, await questionMetaDraftId({ learner: studioLearner, id: q, rev: 1 as never }),
        'content.questionMetaDraft',
        { id: q, expectedRev: 1, append_metadata: null, basis: [], sticky: false }, ['storage', 'teaching']);
    }));
    const { run } = openKnowledgeMaintenance(db, {
      activity,
      content,
      carePause: openCarePause(db, companion),
      loadProvider: async () => mockProviderSettings(),
      agent: async () => ({ proposal: { shouldAct: false, rationale: '巡查' }, usage }) as never,
      gardenMeta: async input => {
        if (mode === 'hold') {
          const { send } = studioTestCommands(db, [companion], 'man662-transitive-hold', 'storage');
          await send('companion.setMemoryHold', 'hold-upstream', { target: m, held: true });
        } else {
          await mutateFactAccess(db, m, { bumpEpoch: true });
        }
        return {
          draft: {
            questionId: input.questionId,
            rationale: '园艺',
            solutions: [],
            tags: [{ kind: 'target_skill', term: '受限', scope: '题', source_ref: ref(input.questionId) }],
          },
          usage,
        } as never;
      },
    });
    const result = await run({ force: true });
    const callRows = await host.snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_CALL_LABEL }));
    const runRows = await host.snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_LABEL }));
    const pending = await host.snapshot(tx => listPendingProposals(tx, 10, ['content.proposeQuestionMeta']));
    const rejected = callRows.filter(row => row.state === 'unknown');
    expect(result).toMatchObject({ ran: true, failureCodes: ['basis_stale'], gardenedQuestionMeta: 0 });
    expect(callRows.some(row => row.state === 'started')).toBe(false);
    expect(rejected).toMatchObject([{ result: { rejected: true, status: 409, code: 'basis_stale' } }]);
    expect(JSON.stringify([rejected, pending.rows, runRows])).not.toContain('受限');
    expect(runRows).toMatchObject([{
      result: { inputTokens: 20, outputTokens: 10, failureCodes: ['basis_stale'] },
    }]);
    expect(pending.rows).toHaveLength(0);
  });
}


studioPgTest('MAN-662 多题园艺撞 basis_stale 后立即早退，不再调用第二题', async db => {
  const [activity, content, companion] = await loadStudioTestModules('activity', 'content', 'companion');
  const host = studioHost(db);
  const [first, second] = ([
    factId(stableId('man662-garden-a')),
    factId(stableId('man662-garden-b')),
  ] as [FactId, FactId]).sort();
  const c = factId(stableId('man662-garden-c'));
  const ref = (id: string) => JSON.stringify({
    v: 1, fact: { id, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' },
  });
  const usage = { model: 'fixture-model', durationMs: 1, inputTokens: 10, outputTokens: 5 };
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, c, 'content.asset',
      { kind: 'concept', title: '概念', blocks: [] }, ['storage', 'teaching']);
    for (const q of [first, second]) {
      await seedStudioFact(tx, tick, q, 'content.asset',
        gardenQuestion('题-' + q.slice(-4)), ['storage', 'teaching']);
      await seedStudioFact(tx, tick, await questionStateId(q), 'content.questionState',
        { questionId: q, restrictions: [], last: null, recheck: 0 }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, await questionMetaDraftId({ learner: studioLearner, id: q, rev: 1 as never }),
        'content.questionMetaDraft',
        { id: q, expectedRev: 1, append_metadata: null, basis: [], sticky: false }, ['storage', 'teaching']);
    }
  }));
  const gardenCalls: string[] = [];
  const { run } = openKnowledgeMaintenance(db, {
    activity,
    content,
    carePause: openCarePause(db, companion),
    loadProvider: async () => mockProviderSettings(),
    agent: async () => ({ proposal: { shouldAct: false, rationale: '巡查' }, usage }) as never,
    gardenMeta: async input => {
      gardenCalls.push(input.questionId);
      if (input.questionId === first) await mutateFactAccess(db, first, { retract: true });
      return {
        draft: {
          questionId: input.questionId,
          rationale: '园艺',
          solutions: [],
          tags: [{ kind: 'target_skill', term: '受限', scope: '题', source_ref: ref(input.questionId) }],
        },
        usage,
      } as never;
    },
  });
  const result = await run({ force: true });
  const callRows = await host.snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_CALL_LABEL }));
  const runRows = await host.snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_LABEL }));
  expect(gardenCalls).toEqual([first]);
  expect(result).toMatchObject({ ran: true, failureCodes: ['basis_stale'], gardenedQuestionMeta: 0 });
  expect(callRows.some(row => row.stepKey.includes(second))).toBe(false);
  expect(runRows).toMatchObject([{ result: { inputTokens: 20, outputTokens: 10, failureCodes: ['basis_stale'] } }]);
});

for (const mode of ['text', 'failed'] as const) {
  studioPgTest(`MAN-662 交入边界：${mode === 'text' ? '纯文本立即唤醒' : 'OCR 失败终态后唤醒'}`,
    async db => {
    const host = studioHost(db);
    const materialId = factId(stableId('man662-boundary-material-' + mode));
    const docId = factId(stableId('intake-document', materialId));
    const original = { name: 'paper.png', mediaType: 'image/png', size: 8, sha256: '0'.repeat(64) };
    const pending = {
      status: 'pending', method: 'vision_llm', text: '', error: null, warnings: [],
      pages: null, truncated: false, characterCount: 0, stage: 'queued',
    };
    const failed = {
      status: 'failed', method: 'vision_llm', text: '', error: '视觉识别失败。', warnings: [],
      pages: null, truncated: false, characterCount: 0, stage: 'failed',
    };
    const text = {
      status: 'ok', method: 'utf8', text: '纯文本内容', error: null, warnings: [],
      pages: null, truncated: false, characterCount: 5,
    };
    const doc = (extraction: object, requested: boolean) => ({
      materialId,
      title: '边界原件',
      purposePreset: 'learning',
      ...(requested ? { requestedExtraction: 'vision_llm' } : {}),
      original,
      extraction,
    });
    const hooks = () => host.snapshot(tx => listWorkRows(tx, { slotTypes: [hookSlot] }));
    const emit = async (changes: readonly FactChange[]) => host.lockedTx(tx => tx.withLearnerWrite(tick =>
      onLearningChanges(tx, tick, changes)));
    if (mode === 'text') {
      await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, materialId, 'activity.textMaterial', {
          title: '边界原件', text: '纯文本内容', savedAt: new Date().toISOString(),
        }, ['storage', 'teaching', 'background-research']);
        await seedStudioFact(tx, tick, docId, 'activity.intakeDocument', doc(text, false),
          ['storage', 'teaching', 'background-research']);
      }));
      await emit([
        {
          kind: 'create', ref: { learner: studioLearner, id: materialId, rev: 1 as Revision },
          factType: 'activity.textMaterial',
        },
        {
          kind: 'create', ref: { learner: studioLearner, id: docId, rev: 1 as Revision },
          factType: 'activity.intakeDocument',
        },
      ]);
    } else {
      await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, materialId, 'activity.textMaterial',
          { title: '边界原件', text: '正在识别', savedAt: new Date().toISOString() },
          ['storage', 'teaching', 'background-research']);
        await seedStudioFact(tx, tick, docId, 'activity.intakeDocument', doc(pending, true),
          ['storage', 'teaching', 'background-research']);
      }));
      await emit([
        {
          kind: 'create', ref: { learner: studioLearner, id: materialId, rev: 1 as Revision },
          factType: 'activity.textMaterial',
        },
        {
          kind: 'create', ref: { learner: studioLearner, id: docId, rev: 1 as Revision },
          factType: 'activity.intakeDocument',
        },
      ]);
      expect(await hooks()).toHaveLength(0);
      const writer = factWriter(db, { learner: studioLearner, purpose: 'teaching' });
      await writer([
        {
          kind: 'correct', id: materialId, expectedRev: 1 as Revision,
          data: { title: '边界原件', text: '识别失败', savedAt: new Date().toISOString() },
        },
        { kind: 'correct', id: docId, expectedRev: 1 as Revision, data: doc(failed, true) as unknown as Json },
      ], 1);
      await emit([
        {
          kind: 'correct', ref: { learner: studioLearner, id: materialId, rev: 2 as Revision },
          factType: 'activity.textMaterial',
        },
        {
          kind: 'correct', ref: { learner: studioLearner, id: docId, rev: 2 as Revision },
          factType: 'activity.intakeDocument',
        },
      ]);
    }
    const rows = await hooks();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.slotKey)).toMatchObject({
      eventTrigger: 'material_ingested',
      sources: [
        { id: materialId, rev: mode === 'text' ? 1 : 2 },
        { id: docId, rev: mode === 'text' ? 1 : 2 },
      ],
    });
  });
}
