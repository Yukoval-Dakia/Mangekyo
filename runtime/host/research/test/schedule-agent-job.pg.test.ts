import { expect, vi } from 'vitest';
import {
  factId, listEffectRows, listPendingProposals, listWorkRows, readWork,
  relayPending, type Db, type DbTransaction, type Tick, type FactChange, type FactId, type Json,
  type Revision,
} from '@mangekyo/kernel/host-api';
import { AgentError } from '@mangekyo/executor-agent-platform';
import { mapAgentErrorToTeachingError } from '@mangekyo/teaching/authoring-shared';
import { createLanePreemptionController } from '@mangekyo/temporal';
import {
  conceptAsset, eraseStudioFact, lockedWrite as write, mapIds, mutateFactAccess,
  seedFactRows, seedMemoryHold, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost, studioLearner, teachingRead } from '../../core/identity.ts';
import {
  acceptHook, hooks, hookSlot, observeExamTaper, onLearningChanges, onMasterySignals, relayHook,
} from '../event-hooks.ts';
import { FACULTY_CRUISE_EFFECT_LABEL, openFacultyOrchestrator } from '../faculty-orchestrator.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import { MAINTENANCE_CALL_LABEL, MAINTENANCE_LABEL, saveLiveOverlays } from '../research-maintenance.ts';
import { questionMetaDraftId, questionStateId } from '@mangekyo/module-content/views/question-state';
import { openTransparency } from '../transparency.ts';
import { agentSources, schedule_agent_job } from '../schedule-agent-job.ts';
import {
  enablePaidResearch, MAINTENANCE_GRANT, maintenance, maintenanceJobs, TEACH_GRANT,
} from './fixtures/research-pg.ts';

const step = { skillId: 'maintenance', basisDigest: 'a', signal: new AbortController().signal };
const sourceId = factId(stableId('man300-source'));
const create: FactChange = {
  kind: 'create', ref: { learner: studioLearner, id: sourceId, rev: 1 as Revision }, factType: 'activity.textMaterial',
};
const workRows = (db: Db) => studioHost(db).snapshot(tx => listWorkRows(tx, { slotTypes: [hookSlot] }));
const seedConcept = (tx: DbTransaction, tick: Tick, id: FactId, title: string) =>
  seedStudioFact(tx, tick, id, 'content.asset', conceptAsset(title), [...MAINTENANCE_GRANT]);

async function seed(db: Db) {
  const host = studioHost(db);
  await write(db, (tx, tick) => seedStudioFact(tx, tick, sourceId, create.factType, { text: '仅教学的原件' }));
  return host.snapshot(async tx => agentSources([await teachingRead(tx).fact(sourceId, { mode: 'following' })]));
}

const effects = (db: Db, label: string, state?: 'done') =>
  studioHost(db).snapshot(tx => listEffectRows(tx, { label, ...(state && { state }) }));
const waitForAbort = (signal: AbortSignal) =>
  new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));

studioPgTest('MAN-300 Temporal 前台占用同步中断运行中的技能，取消不计入三击', async db => {
  const lanes = createLanePreemptionController();
  const task = lanes.registerPreemptible();
  const started = Promise.withResolvers<void>();
  const running = schedule_agent_job.execute(db, { ...step, signal: task.signal }, async signal => {
    started.resolve();
    await waitForAbort(signal);
    return performance.now();
  });
  await started.promise;
  const at = performance.now();
  const release = lanes.beginInteractive();
  try {
    expect(task.signal.aborted).toBe(true);
    await expect(running).rejects.toBe(task.signal.reason);
    expect(performance.now() - at).toBeLessThan(200);
    expect(await effects(db, 'agent-strikes-v1')).toEqual([]);
  } finally {
    task.dispose();
    release();
  }
});

studioPgTest('MAN-300 同依据连续失败与无效合计三次熔断，有效结果清零，新依据可执行', async db => {
  const execute = <T>(invoke: () => Promise<T>, basis = step) => schedule_agent_job.execute(db, basis, invoke);
  const checkBlocked = async (basis: typeof step) => {
    const invoke = vi.fn(async () => ({ output: { verdict: 'pass' }, usage: {} }));
    await expect(execute(invoke, basis), basis.basisDigest)
      .rejects.toMatchObject({ responseCode: 'circuit_breaker_open' });
    expect(invoke).not.toHaveBeenCalled();
  };
  for (const proposals of [[], ['ok'], []]) await execute(async () => ({ proposals }));
  await expect(execute(async () => { throw Error('failed'); })).rejects.toThrow('failed');
  await execute(async () => ({ proposals: [] }));
  await checkBlocked(step);
  expect(await execute(async () => true, { ...step, basisDigest: 'b' })).toBe(true);
  const wrapped = { ...step, basisDigest: 'wrapped-invalid' };
  for (const value of [
    { proposal: { shouldAct: false } }, { output: { verdict: 'rework' } }, { output: { proposals: [] } },
  ]) {
    await execute(async () => ({ ...value, usage: {} }), wrapped);
  }
  await checkBlocked(wrapped);
});

studioPgTest('MAN-300 同一天共享支出上限，关怀和考前禁止调用', async db => {
  const companion = await enablePaidResearch(db, 'man300-config', 0.1);
  const care = openCarePause(db, companion);
  const paid = vi.fn(async () => true);
  const run = () => schedule_agent_job.execute(db, step, async () => {
    await openFacultyBudget(db, 0).reserve(60_000, false).catch(cause => {
      throw mapAgentErrorToTeachingError(new AgentError('model_failed', 'blocked', { cause }));
    });
    return paid();
  });
  await run();
  for (let i = 0; i < 4; i++) await expect(run()).rejects.toMatchObject({ responseCode: 'faculty_budget_exhausted' });
  await care.pause('man300-pause'); await expect(run()).rejects.toMatchObject({ responseCode: 'care_paused' });
  await care.resume(); const date = new Intl.DateTimeFormat('en-CA').format(Date.now());
  await write(db, (tx, tick) => seedStudioFact(tx, tick, stableId('man300-exam'), 'plan.rule',
    { kind: 'exam', date, scope: [], weights: [] }, ['storage']));
  await expect(run()).rejects.toMatchObject({ responseCode: 'exam_taper' }); expect(paid).toHaveBeenCalledTimes(1);
  expect(await observeExamTaper(db, Date.now())).toMatchObject({ stage: 'exam_day' });
  expect(await observeExamTaper(db, Date.now())).toBeUndefined();
});

for (const change of [{ retract: true }, { purpose: ['storage'], bumpEpoch: true }, 'erase'] as const) {
  studioPgTest('MAN-300 在途与排队作业取消，迟到结果不得生效 ' + JSON.stringify(change), async db => {
    const sources = await seed(db); const started = Promise.withResolvers<void>(); const publish = vi.fn();
    const run = () => schedule_agent_job.execute(db, { ...step, sources }, async signal => {
      started.resolve();
      await waitForAbort(signal);
      return 'late';
    }).then(publish);
    const running = run(); await started.promise;
    if (change === 'erase') await eraseStudioFact(db, sourceId, stableId('erase-source'), { hasObject: true });
    else await mutateFactAccess(db, sourceId, change);
    await expect(running).rejects.toMatchObject({ responseCode: 'basis_stale' });
    await expect(run()).rejects.toMatchObject({ responseCode: 'basis_stale' });
    expect(publish).not.toHaveBeenCalled();
  });
}

studioPgTest('MAN-300 冷却和事件工作单同事务提交，重开宿主后仍去重，回滚不占冷却', async db => {
  await seed(db);
  const emit = (rollback = false) => write(db, async (tx, tick) => {
    await onLearningChanges(tx, tick, [create]);
    if (rollback) throw Error('rollback');
  });
  await expect(emit(true)).rejects.toThrow('rollback'); expect(await workRows(db)).toHaveLength(0);
  await emit(); await emit(); const rows = await workRows(db); expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0]!.slotKey)).toEqual({
    event: 'source.ingested', eventTrigger: 'material_ingested',
    sources: [{ id: sourceId, rev: 1, epoch: expect.any(String) }],
  });
  expect(JSON.stringify(rows)).not.toContain('仅教学的原件');
  // An unsupported work item gets a receipt without forwarding its payload.
  await write(db, (tx, tick) => schedule_agent_job.wake(tx, tick, {
    slotType: hookSlot, deriver: 'studio/agent-hook-v1',
    slotKey: JSON.stringify({ eventTrigger: 'material_ingested', sources: [], obsoleteInstruction: 'review' }),
  }));
  expect(await workRows(db)).toHaveLength(2); const paused = vi.fn(async () => true);
  const agent = vi.fn(); const { runJob } = await maintenance(db, { carePause: { paused }, agent });
  using jobs = maintenanceJobs(db, runJob);
  await relayPending(db, async (ref, id) => {
    const row = await readWork(db, ref);
    if (row?.slotType === hookSlot) await relayHook(db, jobs, row.slotKey, ref, id);
  });
  const queued = await jobs.list();
  expect(queued).toMatchObject([{ lane: 'bg-staff-speculative', input: { eventTrigger: 'material_ingested' } }]);
  expect(JSON.stringify(queued)).not.toContain('仅教学的原件');
  const skipped = await effects(db, 'event-hook-skip-v1');
  const unsupported = { ran: false, reason: 'unsupported_instruction' };
  expect(skipped.map(({ state, input, result }) => ({ state, input, result })))
    .toEqual([{ state: 'done', input: {}, result: unsupported }]);
  const old = await jobs.start('research_maintenance', { force: false, obsoleteInstruction: 'review' });
  expect(await jobs.executeJob(old.id)).toMatchObject({ status: 'done', result: unsupported });
  expect(paused).not.toHaveBeenCalled();
  expect(await jobs.executeJob(queued[0]!.id)).toMatchObject({ result: { ran: false, reason: 'care_paused' } });
  expect([paused, agent].map(mock => mock.mock.calls.length)).toEqual([1, 0]);
  const next = await write(db, (tx, tick) =>
    acceptHook(tx, tick, hooks.source, 'source.ingested', 1, Date.now() + 3_600_001));
  expect(next).toEqual(hooks.source.action);
});

studioPgTest('MAN-370 / MAN-524 只带入获准概念，截断后减量一次，重放不重复提议或记账', async db => {
  const modules = await loadStudioTestModules('activity', 'companion', 'content', 'plan');
  const { send } = studioTestCommands(db, modules, 'maintenance', 'teaching');
  const ids = ['测量', '单位', '仅保存', '仅教学'].map(key => factId(stableId('maintenance', key)));
  for (const [i, id] of ids.entries()) {
    if (i < 2) {
      await write(db, (tx, tick) => seedConcept(tx, tick, id, '概念' + i));
      continue;
    }
    await send('activity.saveWorkspaceEntry', 'entry-' + i, {
      id, purpose: i === 2 ? 'storage' : 'teaching', basis: [],
      entry: { kind: 'concept', title: '概念' + i, body: '记录测量结果', tags: [], links: [] },
    });
  }
  await enablePaidResearch(db, 'maintenance-config', 1);
  const { runJob } = await maintenance(db);
  const proposal = { shouldAct: true, rationale: '量纲关联',
    suggestedEdges: [{ fromId: ids[0], toId: ids[1], kind: 'related_to', rationale: '量纲关联' }] };
  const rates = { default: { model: 'fixture-model', inputPerMillion: 1, outputPerMillion: 2 } };
  vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', JSON.stringify(rates)); const requests: string[] = [];
  const replies = [
    { finish_reason: 'stop', content: '{}' }, { finish_reason: 'stop', content: '{"nested":{"shouldAct":false}' },
    { finish_reason: 'length', content: '{"shouldAct":false}' },
    { finish_reason: 'stop', content: JSON.stringify(proposal) },
  ];
  using sendModel = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    requests.push(String(init?.body)); const { finish_reason, content } = replies.shift()!;
    return Response.json({
      choices: [{ finish_reason, message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 40, completion_tokens: 12 },
    });
  });
  const read = (label: string) => effects(db, label, 'done');
  using jobs = maintenanceJobs(db, runJob);
  try {
    const failed = await jobs.start('research_maintenance', { force: true, requestId: 'invalid-maintenance' });
    expect(await jobs.executeJob(failed.id)).toMatchObject({ status: 'failed', error: { code: 'provider_response' } });
    expect(requests).toHaveLength(2);
    expect(await read(MAINTENANCE_CALL_LABEL)).toMatchObject([
      { result: { completed: false, outputs: ['invalid', 'invalid'] } },
    ]); expect(await read(MAINTENANCE_LABEL)).toMatchObject([{ result: { failureCodes: ['provider_response'] } }]);
    await write(db, (tx, tick) => seedStudioFact(tx, tick, stableId('maintenance-signal'),
      'activity.textMaterial', { title: '新信号', text: '新增学习材料' }, [...MAINTENANCE_GRANT]));
    const job = await jobs.start('research_maintenance', { force: false, eventTrigger: 'material_ingested' });
    const done = { status: 'done', result: { ran: true, proposedEdges: 1 } };
    expect(await jobs.executeJob(job.id)).toMatchObject(done); const reserved = await read('faculty-daily-budget-v1');
    expect(reserved).toHaveLength(1); expect(await jobs.executeJob(job.id)).toMatchObject(done);
    expect(await read('faculty-daily-budget-v1')).toEqual(reserved); expect(requests).toHaveLength(4);
    expect(requests.map(body => ids.filter(id => body.includes(id))))
      .toEqual(ids.map((_, i) => i < 2 ? [ids[0], ids[1], ids[3]] : ids.slice(0, 2)));
    expect(JSON.parse(requests[1]!).max_tokens).toBeLessThan(JSON.parse(requests[0]!).max_tokens);
    expect(await read(MAINTENANCE_CALL_LABEL)).toContainEqual(expect.objectContaining({
      result: expect.objectContaining({ completed: true, outputs: ['truncated', 'accepted'] }),
    }));
    expect(await read(MAINTENANCE_LABEL)).toMatchObject([
      { result: { proposedEdges: 1, inputTokens: 80, outputTokens: 24 } },
      { result: { failureCodes: ['provider_response'] } },
    ]); expect(await studioHost(db).snapshot(async tx => (await listPendingProposals(tx)).rows)).toHaveLength(1);
    for (const price of [null, 10_000_000]) {
      const rate = { ...rates.default, inputPerMillion: price };
      vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', JSON.stringify(price ? { default: rate } : {}));
      const denied = await jobs.start('research_maintenance', { force: true, requestId: 'price-' + price });
      const reason = price ? 'faculty_budget_exhausted' : 'cloud_price_unavailable';
      expect(await jobs.executeJob(denied.id)).toMatchObject({ status: 'done', result: { ran: false, reason } });
    }
    expect(requests).toHaveLength(4);
    expect(await read('faculty-daily-budget-v1')).toEqual(reserved);
  } finally {
    vi.unstubAllEnvs();
  }
});

studioPgTest('MAN-300 源撤回时取消待投递的耐久任务', async db => {
  const sources = await seed(db);
  using jobs = maintenanceJobs(db, async () => ({}));
  const input = { requestId: 'man300-queued', sources };
  const job = await schedule_agent_job.enqueue(jobs, 'research_maintenance', input);
  await mutateFactAccess(db, sourceId, { retract: true });
  expect(await schedule_agent_job.admit(db, jobs, { id: job.id, input })).toBe(false);
  expect(await jobs.get(job.id)).toMatchObject({ status: 'cancelled' });
});

studioPgTest('MAN-300 遗忘阈值和间隔后复学使用独立冷却，重复投影不追加工作', async db => {
  const now = Date.now(), occurredAt = new Date(now).toISOString();
  const snapshot = {
    mastery: new Map<string, { masteryCrossingAt?: string }>([['concept', {}]]),
    forecasts: [{ crossingAt: new Date(now - 2 * 3_600_000).toISOString() }],
    attempts: [{ occurredAt }, { occurredAt: new Date(now - 8 * 86_400_000).toISOString() }],
  };
  const evaluate = () => write(db, (tx) => onMasterySignals(tx, snapshot, now)); await evaluate();
  const pending = await workRows(db);
  expect(pending.map(row => JSON.parse(row.slotKey).event).sort())
    .toEqual(['cognition.forgetting_threshold', 'learner.reentry_after_gap']);
  await evaluate(); expect(await workRows(db)).toEqual(pending);
});

studioPgTest('MAN-300 再解读共用提议命令，重放保留原提议且不改写历史作答', async db => {
  const [companion] = await loadStudioTestModules('companion');
  const host = studioHost(db), attemptId = factId(stableId('man300-overlay'));
  const answers = { q: '3' };
  await write(db, (tx, tick) => seedStudioFact(tx, tick, attemptId, 'activity.workbookAttempt', { answers }));
  const save = (at: number) => host.lockedTx(tx =>
    saveLiveOverlays(tx, host.boundHandler([companion], createStudioCommandHooks(), tx), [{
      attemptId, targetSlot: 'derived_error_analysis', targetLayer: 'live_overlay', provenance: 'system_inference',
      content: '核对题目条件', rationale: '可能漏读', mutatesFrozenAttempt: false, preservesSticky: true, undo_token: 'undo',
    }], 'man300-overlay', at));
  const saved = await save(1_000);
  expect(saved).toMatchObject([{ attemptId, ref: { rev: 1, type: 'companion.liveOverlayProposal' } }]);
  expect(await save(2_000)).toEqual(saved);
  const attempt = await host.snapshot(tx => teachingRead(tx).fact(attemptId, { mode: 'following' }));
  expect(attempt).toMatchObject({ ref: { rev: 1 }, value: { answers: { q: '3' } } });
});

const orderedIds = (...keys: [string, string]) => mapIds(keys, key => factId(stableId(key))).sort();
function gardenQuestion(title: string) {
  const asset = simpleQuestionAsset(title, '1+1');
  asset.blocks.push({ id: 'answer', parentId: null, body: { kind: 'text', text: '2' } });
  return asset;
}
const ref = (id: string) => JSON.stringify({
  v: 1, fact: { id, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' },
});
const gardenUsage = { model: 'fixture-model', durationMs: 1, inputTokens: 10, outputTokens: 5 };
const metaDraftId = (id: FactId) => questionMetaDraftId({ learner: studioLearner, id, rev: 1 as Revision });
async function seedGardenQuestion(
  tx: DbTransaction, tick: Tick, id: FactId, asset: object, purpose: readonly string[] = TEACH_GRANT,
) {
  const state = { questionId: id, restrictions: [], last: null, recheck: 0 };
  const draft = { id, expectedRev: 1, append_metadata: null, basis: [], sticky: false };
  await seedFactRows(tx, tick, [
    [id, 'content.asset', asset, purpose],
    [await questionStateId(id), 'content.questionState', state, purpose],
    [await metaDraftId(id), 'content.questionMetaDraft', draft, purpose],
  ]);
}

studioPgTest('MAN-660 单题园艺非法引用隔离不中断维护记账与晨报', async db => {
  const [q1, q2] = orderedIds('man660-q1', 'man660-q2');
  const host = studioHost(db), c = factId(stableId('man660-c')), badId = factId(stableId('man660-bad'));
  await write(db, async (tx, tick) => {
    await seedConcept(tx, tick, c, '概念'); const draft = factId(stableId('man675-draft'));
    for (const q of [q1, q2, draft]) {
      const asset = q === draft ? simpleQuestionAsset('待完善') : gardenQuestion(q === q1 ? '题一' : '题二');
      await seedGardenQuestion(tx, tick, q, asset);
    }
  });
  const prepNote = { title: '课前笔记', focusConceptIds: [c], summary: '回顾', actionSteps: ['先读题'] };
  const { run } = await maintenance(db, {
    agent: async () => ({
      proposal: { shouldAct: true, rationale: '整理', suggestedEdges: [], suggestedPrepNote: prepNote },
      usage: gardenUsage,
    }) as never,
    gardenMeta: async input => ({ draft: { questionId: input.questionId, rationale: '园艺', solutions: [],
      tags: input.questionId === q2 ? [{ kind: 'target_skill', term: '保留', scope: '题', source_ref: ref(q2) }]
        : [{ kind: 'target_skill', term: '幻觉', scope: '题', source_ref: ref(badId) },
          { kind: 'bad', term: '坏', scope: '题', source_ref: ref(q1) }] }, usage: gardenUsage }) as never,
  });
  const result = await run({ force: true });
  expect(result).toMatchObject({ ran: true, zeroOutputStreak: 0, failureCodes: [], gardenedQuestionMeta: 1,
    nonFatalFailures: { count: 2, reasons: ['question_meta_tags_source_ref', 'question_meta_proposal_invalid'] } });
  const pending = await host.snapshot(tx => listPendingProposals(tx, 10, ['content.proposeQuestionMeta']));
  expect(pending.rows).toMatchObject([{
    input: { id: q2, append_metadata: { tags: [{ term: '保留', source_ref: ref(q2) }] } },
  }]);
  expect((await openTransparency(db).overnightDigest()).outcomes).toMatchObject([{ kind: 'prep_note', title: '课前笔记' }]);
  const runs = await effects(db, MAINTENANCE_LABEL);
  expect(runs).toMatchObject([{ result: { inputTokens: 30, outputTokens: 15, zeroOutputStreak: 0 } }]);
  expect(JSON.stringify([pending.rows, runs])).not.toContain(badId);
  const metaRows = await host.snapshot(tx => tx.query(
    "SELECT data FROM fact_revs WHERE fact_id IN (SELECT id FROM facts WHERE type='content.questionMetaDraft')"));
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
  expect(await effects(db, FACULTY_CRUISE_EFFECT_LABEL)).toEqual([]);
});

studioPgTest('MAN-675 后台维护连续三轮空决策，下一轮在模型调用前熔断', async db => {
  const host = studioHost(db);
  await write(db, async (tx, tick) => {
    for (const title of ['单位', '量纲']) await seedConcept(tx, tick, factId(stableId('man675', title)), title);
  });
  const empty = { shouldAct: false, rationale: '', suggestedEdges: [], suggestedSummaryUpdates: [] };
  const usage = { model: 'fixture-model', durationMs: 1 };
  const agent = vi.fn(async () => ({ proposal: empty, usage })); const { run } = await maintenance(db, { agent });
  const start = Date.now(), cruise = (i: number) => run({ now: () => new Date(start + i * 7_200_000) });
  for (const i of [1, 2, 3]) {
    expect(await cruise(i)).toMatchObject({ ran: true, zeroOutputStreak: i, failureCodes: [] });
  }
  expect(await cruise(4)).toMatchObject({ ran: false, reason: 'circuit_breaker_open' });
  expect(agent).toHaveBeenCalledTimes(3);

  const conceptId = factId(stableId('man675-new'));
  await write(db, (tx, tick) => seedConcept(tx, tick, conceptId, '速度'));
  const question = {
    conceptId, prompt: '2+2 等于多少？', answer: '4', explanation: '相加', rationale: '检查',
    completeness: { answerable: true, requiresDiagram: false, referents: [] },
  };
  const verifyQuestion = vi.fn(async () => ({
    status: 'verified' as const, method: 'dual_solve' as const, solverAnswers: ['4', '4'], pythonChecked: false,
  }));
  const next = await maintenance(db, {
    verifyQuestion, agent: async () =>
      ({ proposal: { ...empty, shouldAct: true, suggestedQuestions: [question] }, usage }),
  });
  const retry = (days: number) => next.run({ now: () => new Date(start + days * 86_400_000) });
  expect(await retry(1)).toMatchObject({ authoredQuestions: 1, zeroOutputStreak: 0 });
  expect(await retry(5)).toMatchObject({ ran: true, authoredQuestions: 0 });
  expect(verifyQuestion).toHaveBeenCalledTimes(1);
  expect((await host.snapshot(tx => listPendingProposals(tx))).rows).toEqual([]);
});

const original = { name: 'paper.png', mediaType: 'image/png', size: 8, sha256: '0'.repeat(64) };
const pendingOcr = {
  status: 'pending', method: 'vision_llm', text: '', error: null, warnings: [],
  pages: null, truncated: false, characterCount: 0, stage: 'queued',
};

function intakePair(db: Db, materialId: FactId, title: string) {
  const docId = factId(stableId('intake-document', materialId));
  const doc = (extraction: Json, vision = true) => ({
    materialId, title, purposePreset: 'learning', original, extraction,
    ...(vision ? { requestedExtraction: 'vision_llm' } : {}),
  });
  return {
    docId,
    seed(tx: DbTransaction, tick: Tick, grants: readonly string[], initial?: typeof textExtraction) {
      const data = { title, text: initial?.text || '正在识别', ...(initial && { savedAt: new Date().toISOString() }) };
      return seedFactRows(tx, tick, [
        [materialId, 'activity.textMaterial', data, grants],
        [docId, 'activity.intakeDocument', doc(initial ?? pendingOcr, initial?.method !== 'utf8'), grants],
      ]);
    },
    settle(text: string, extraction: Json) {
      const writeFacts = factWriter(db, { learner: studioLearner, purpose: 'teaching' });
      const correct = { kind: 'correct', expectedRev: 1 as Revision } as const;
      return writeFacts([
        { ...correct, id: materialId, data: { title, text, savedAt: new Date().toISOString() } },
        { ...correct, id: docId, data: doc(extraction) },
      ], 1);
    },
  };
}
const textExtraction = {
  status: 'ok', method: 'utf8', text: '纯文本内容', error: null, warnings: [],
  pages: null, truncated: false, characterCount: 5,
};

async function runGarden(db: Db, duringDraft?: (id: string) => Promise<void>, term = '受限', force = true) {
  const agent = vi.fn(async (_context: unknown) =>
    ({ proposal: { shouldAct: false, rationale: '巡查' }, usage: gardenUsage }) as never);
  const gardenCalls: string[] = [];
  const { run } = await maintenance(db, {
    agent,
    gardenMeta: async ({ questionId }) => {
      gardenCalls.push(questionId);
      await duringDraft?.(questionId);
      const tags = [{ kind: 'target_skill', term, scope: '题', source_ref: ref(questionId) }];
      return { draft: { questionId, rationale: '园艺', solutions: [], tags }, usage: gardenUsage } as never;
    },
  });
  const result = await run({ force });
  const callRows = await effects(db, MAINTENANCE_CALL_LABEL);
  const runRows = await effects(db, MAINTENANCE_LABEL);
  const pending = await studioHost(db).snapshot(tx => listPendingProposals(tx, 10, ['content.proposeQuestionMeta']));
  expect(agent, JSON.stringify(result)).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(agent.mock.calls[0]![0])).not.toContain('在途拍卷');
  expect(callRows.some(row => row.state === 'started')).toBe(false);
  return { result, callRows, runRows, pending, gardenCalls };
}

function expectSettlement(run: Awaited<ReturnType<typeof runGarden>>, outcome: 'accepted' | 'stale' | 'erased') {
  expect(run.gardenCalls).toHaveLength(1);
  const count = outcome === 'accepted' ? 1 : 0, failureCodes = count ? [] : ['basis_stale'];
  expect(run.result).toMatchObject({ ran: true, failureCodes, gardenedQuestionMeta: count });
  expect(run.runRows).toMatchObject([{ result: { inputTokens: 20, outputTokens: 10, failureCodes } }]);
  expect(run.pending.rows).toHaveLength(count);
  const rejected = run.callRows.filter(row => row.state === 'unknown');
  if (outcome !== 'stale') expect(rejected).toHaveLength(0);
  if (outcome === 'stale') {
    expect(rejected).toMatchObject([{ result: { rejected: true, status: 409, code: 'basis_stale' } }]);
    expect(JSON.stringify([rejected, run.pending.rows, run.runRows])).not.toContain('受限');
  }
}

for (const mode of ['ocr', 'retract', 'hold', 'erase'] as const) {
  studioPgTest(`MAN-662 维护并发 ${mode}：步骤依据收窄、结算拒绝可审计、用量诚实`, async db => {
    const host = studioHost(db); const q = factId(stableId('man662-q')), c = factId(stableId('man662-c'));
    const ocrMat = factId(stableId('man662-ocr-material'));
    const intake = intakePair(db, ocrMat, '在途拍卷');
    const metaId = await metaDraftId(q);
    await write(db, async (tx, tick) => {
      await seedConcept(tx, tick, c, '概念');
      await seedGardenQuestion(tx, tick, q, gardenQuestion('题一'));
      await intake.seed(tx, tick, TEACH_GRANT);
    });
    const garden = await runGarden(db, async () => {
      if (mode === 'ocr') {
        await intake.settle('OCR 完成', {
          ...pendingOcr, status: 'ok', text: 'OCR 完成', pages: 1, characterCount: 6, stage: 'ready',
        });
      } else if (mode === 'retract') await mutateFactAccess(db, q, { retract: true });
      else if (mode === 'hold') await seedMemoryHold(db, stableId('man662-hold'), q);
      else await eraseStudioFact(db, metaId, stableId('man662-erase'));
    }, mode === 'ocr' ? '保留' : '受限');
    expectSettlement(garden, mode === 'ocr' ? 'accepted' : mode === 'erase' ? 'erased' : 'stale');
    if (mode === 'ocr') {
      expect((await db.query('SELECT current_rev FROM facts WHERE id=ANY($1)', [[ocrMat, intake.docId]])).rows)
        .toEqual([{ current_rev: 2 }, { current_rev: 2 }]);
    } else if (mode === 'erase') {
      const receipts = await host.snapshot(tx => tx.query<{ settlement: string; owner_kind: string; step_key: string }>(
        'SELECT settlement, owner_kind, step_key FROM erased_effect_receipts WHERE learner_id=$1', [studioLearner]));
      expect(receipts.rows).toMatchObject([{
        settlement: 'unknown', owner_kind: 'session', step_key: expect.stringContaining('garden:'),
      }]);
    }
  });
}

for (const mode of ['hold', 'epoch'] as const) {
  studioPgTest(`MAN-662 传递上游依赖在途 ${mode === 'hold' ? '暂缓' : '访问代次变更'} 时拦截发布`, async db => {
    const [companion] = await loadStudioTestModules('companion');
    const q = factId(stableId('man662-transitive-q')), m = factId(stableId('man662-transitive-m'));
    await write(db, async (tx, tick) => {
      await seedConcept(tx, tick, m, '上游材料');
      await seedGardenQuestion(tx, tick, q, {
        ...gardenQuestion('依赖上游的题目'), basis: [{ id: m, rev: 1, epoch: '0', type: 'content.asset' }],
      });
    });
    const garden = await runGarden(db, async () => {
      if (mode === 'hold') {
        const { send } = studioTestCommands(db, [companion], 'man662-transitive-hold', 'storage');
        await send('companion.setMemoryHold', 'hold-upstream', { target: m, held: true });
      } else await mutateFactAccess(db, m, { bumpEpoch: true });
    });
    expectSettlement(garden, 'stale');
  });
}

function seedGardenQueue(db: Db, concept: string, questions: FactId[], purpose: readonly string[] = TEACH_GRANT) {
  return write(db, async (tx, tick) => {
    await seedConcept(tx, tick, factId(stableId(concept)), '概念');
    for (const q of questions) await seedGardenQuestion(tx, tick, q, gardenQuestion('题-' + q.slice(-4)), purpose);
  });
}

for (const [mode, count] of [['手动', 3], ['自动转手动', 5]] as const) {
  studioPgTest(`MAN-538 同版待审题让出模型名额，${mode}巡检 ${count} 题`, async db => {
    const ids = Array.from({ length: count }, (_, i) => factId(stableId('man538', String(i)))).sort();
    const automatic = mode === '自动转手动';
    await seedGardenQueue(db, 'man538-c', ids, automatic ? MAINTENANCE_GRANT : TEACH_GRANT);
    for (const offset of [0, 2, 4]) {
      const expected = ids.slice(offset, offset + 2);
      const phase = `第 ${offset / 2 + 1} 轮`;
      const { gardenCalls, result, pending } = await runGarden(db, undefined, '技能', !automatic || offset > 0);
      expect(gardenCalls, phase).toEqual(expected);
      expect(result, phase).toMatchObject({ ran: true, gardenedQuestionMeta: expected.length, failureCodes: [] });
      const proposed = pending.rows.map(row => (row.input as { id: string }).id).sort();
      expect(proposed, phase).toEqual(ids.slice(0, offset + 2));
    }
  });
}

studioPgTest('MAN-662 多题园艺撞 basis_stale 后立即早退，不再调用第二题', async db => {
  const [first, second] = orderedIds('man662-garden-a', 'man662-garden-b');
  await seedGardenQueue(db, 'man662-garden-c', [first, second]);
  const garden = await runGarden(db, async id => {
    if (id === first) await mutateFactAccess(db, first, { retract: true });
  });
  expect(garden.gardenCalls).toEqual([first]);
  expectSettlement(garden, 'stale');
  const secondKey = stableId('knowledge-maintenance-garden', second, '1', '1');
  expect(garden.callRows.some(row => row.stepKey.includes(secondKey) || row.stepKey.includes(second))).toBe(false);
});

for (const mode of ['text', 'failed'] as const) {
  studioPgTest(`MAN-662 交入边界：${mode === 'text' ? '纯文本立即唤醒' : 'OCR 失败终态后唤醒'}`, async db => {
    const materialId = factId(stableId('man662-boundary-material-' + mode));
    const intake = intakePair(db, materialId, '边界原件');
    const { docId } = intake;
    const emit = (kind: 'create' | 'correct', rev: Revision) => {
      const change = (id: FactId, factType: string): FactChange =>
        ({ kind, ref: { learner: studioLearner, id, rev }, factType });
      return write(db, (tx, tick) => onLearningChanges(tx, tick, [
        change(materialId, 'activity.textMaterial'), change(docId, 'activity.intakeDocument')]));
    };
    const vision = mode === 'failed';
    await write(db, (tx, tick) => intake.seed(tx, tick, MAINTENANCE_GRANT, vision ? pendingOcr : textExtraction));
    await emit('create', 1 as Revision);
    if (vision) {
      expect(await workRows(db)).toHaveLength(0);
      await intake.settle('识别失败', { ...pendingOcr, status: 'failed', error: '视觉识别失败。', stage: 'failed' });
      await emit('correct', 2 as Revision);
    }
    const rows = await workRows(db);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.slotKey)).toMatchObject({
      eventTrigger: 'material_ingested',
      sources: [{ id: materialId, rev: mode === 'text' ? 1 : 2 }, { id: docId, rev: mode === 'text' ? 1 : 2 }],
    });
  });
}
