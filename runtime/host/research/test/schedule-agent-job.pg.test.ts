import { expect, vi } from 'vitest';
import {
  commandId, eraseOriginal, factId, listEffectRows, listPendingProposals, listWorkRows, openDurableJobs, readWork, relayPending,
  type Db, type FactChange, type FactId, type Revision,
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
    expect(await read(MAINTENANCE_LABEL)).toHaveLength(0);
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
    expect(await read(MAINTENANCE_LABEL)).toMatchObject([{ result: { proposedEdges: 1, inputTokens: 80, outputTokens: 24 } }]);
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

studioPgTest('MAN-660 单题园艺非法引用隔离不中断维护记账与晨报', async db => {
  const [activity, content, companion] = await loadStudioTestModules('activity', 'content', 'companion');
  const [q1, q2] = ([factId(stableId('man660-q1')), factId(stableId('man660-q2'))] as [FactId, FactId]).sort(), host = studioHost(db), c = factId(stableId('man660-c'));
  const badId = factId(stableId('man660-bad'));
  const ref = (id: string) => JSON.stringify({ v: 1, fact: { id, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' } });
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => { await seedStudioFact(tx, tick, c, 'content.asset', { kind: 'concept', title: '概念', blocks: [] }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, q1, 'content.asset', simpleQuestionAsset('题一', '1+1'), ['storage', 'teaching']);
    await seedStudioFact(tx, tick, q2, 'content.asset', simpleQuestionAsset('题二', '2+2'), ['storage', 'teaching']);
    for (const q of [q1, q2]) {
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
  expect([metaRows.rows.length, JSON.stringify(metaRows.rows).includes(badId)]).toEqual([2, false]);
});


for (const mode of ['ocr', 'retract', 'hold'] as const) studioPgTest(`MAN-662 维护并发 ${mode}：步骤依据收窄、结算拒绝可审计、用量诚实`, async db => {
  const [activity, content, companion] = await loadStudioTestModules('activity', 'content', 'companion'), host = studioHost(db), q = factId(stableId('man662-q')), c = factId(stableId('man662-c')), ocrMat = factId(stableId('man662-ocr-material')), ocrDoc = factId(stableId('intake-document', ocrMat));
  const ref = (id: string) => JSON.stringify({ v: 1, fact: { id, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' } }), usage = { model: 'fixture-model', durationMs: 1, inputTokens: 10, outputTokens: 5 }, writer = factWriter(db, { learner: studioLearner, purpose: 'teaching' }), pendingDoc = { materialId: ocrMat, title: '在途拍卷', purposePreset: 'learning', requestedExtraction: 'vision_llm', original: { name: 'paper.png', mediaType: 'image/png', size: 8, sha256: '0'.repeat(64) }, extraction: { status: 'pending', method: 'vision_llm', text: '', error: null, warnings: [], pages: null, truncated: false, characterCount: 0, stage: 'queued' } };
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => { await seedStudioFact(tx, tick, c, 'content.asset', { kind: 'concept', title: '概念', blocks: [] }, ['storage', 'teaching']); await seedStudioFact(tx, tick, q, 'content.asset', simpleQuestionAsset('题一', '1+1'), ['storage', 'teaching']); await seedStudioFact(tx, tick, await questionStateId(q), 'content.questionState', { questionId: q, restrictions: [], last: null, recheck: 0 }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, await questionMetaDraftId({ learner: studioLearner, id: q, rev: 1 as never }), 'content.questionMetaDraft', { id: q, expectedRev: 1, append_metadata: null, basis: [], sticky: false }, ['storage', 'teaching']); await seedStudioFact(tx, tick, ocrMat, 'activity.textMaterial', { title: '在途拍卷', text: '正在识别' }, ['storage', 'teaching']); await seedStudioFact(tx, tick, ocrDoc, 'activity.intakeDocument', pendingDoc, ['storage', 'teaching']); }));
  let calls = 0, upgraded = false; const { run } = openKnowledgeMaintenance(db, { activity, content, carePause: openCarePause(db, companion), loadProvider: async () => mockProviderSettings(),
    agent: async context => { calls += 1; expect(JSON.stringify(context)).not.toContain('在途拍卷'); return { proposal: { shouldAct: false, rationale: '巡查' }, usage } as never; },
    gardenMeta: async input => { calls += 1; if (mode === 'ocr' && !upgraded) { upgraded = true; await writer([{ kind: 'correct', id: ocrMat, expectedRev: 1 as Revision, data: { title: '在途拍卷', text: 'OCR 完成', savedAt: new Date().toISOString() } }, { kind: 'correct', id: ocrDoc, expectedRev: 1 as Revision, data: { ...pendingDoc, extraction: { status: 'ok', method: 'vision_llm', text: 'OCR 完成', error: null, warnings: [], pages: 1, truncated: false, characterCount: 6, stage: 'ready' } } }], 1); }
      if (mode === 'retract') await mutateFactAccess(db, q, { retract: true }); if (mode === 'hold') await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, stableId('man662-hold'), 'companion.memoryHold', { target: q, held: true }, ['storage'])));
      return { draft: { questionId: input.questionId, rationale: '园艺', solutions: [], tags: [{ kind: 'target_skill', term: mode === 'ocr' ? '保留' : '受限', scope: '题', source_ref: ref(q) }] }, usage } as never; } });
  const result = await run({ force: true }), callRows = await host.snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_CALL_LABEL })), runRows = await host.snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_LABEL })), pending = await host.snapshot(tx => listPendingProposals(tx, 10, ['content.proposeQuestionMeta'])), rejected = callRows.filter(row => row.state === 'unknown'); expect([calls, callRows.some(row => row.state === 'started')]).toEqual([2, false]);
  if (mode === 'ocr') expect([result, runRows, pending.rows.length, (await db.query('SELECT current_rev FROM facts WHERE id=ANY($1)', [[ocrMat, ocrDoc]])).rows]).toMatchObject([{ ran: true, failureCodes: [], gardenedQuestionMeta: 1 }, [{ result: { inputTokens: 20, outputTokens: 10, failureCodes: [] } }], 1, [{ current_rev: 2 }, { current_rev: 2 }]]);
  else { expect([result.ran, result.failureCodes, result.gardenedQuestionMeta, pending.rows.length]).toEqual([true, ['basis_stale'], 0, 0]); expect(rejected).toMatchObject([{ result: { rejected: true, status: 409, code: 'basis_stale' } }]); expect(JSON.stringify([rejected, pending.rows, runRows])).not.toContain('受限'); expect(runRows).toMatchObject([{ result: { inputTokens: 20, outputTokens: 10, failureCodes: ['basis_stale'] } }]); }
});
