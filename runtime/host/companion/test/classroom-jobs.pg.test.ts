import pg from 'pg';
import { expect, vi } from 'vitest';
import {
  getDbNotificationBus, listEffectRows, openDurableJobs, workerStorage, WORK_OUTBOX_CHANNEL,
  type Db, type DurableJobManager,
} from '@mangekyo/kernel/host-api';
import { createLanePreemptionController } from '@mangekyo/temporal';
import { responseFrame, sseResponse } from '../../../../executors/teaching/test/chat.ts';
import { independentPgConnection } from '../../../../kernel/test/learner-database.ts';
import { openClassrooms } from '../../classroom-workbook/classroom.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openFacultyBudget } from '../../research/faculty-budget.ts';
import { dispatchFacultySignals } from '../../research/faculty-signals.ts';
import { openResearch } from '../../research/research.ts';
import { FACULTY_PREP_JOB_KIND, schedule_agent_job } from '../../research/schedule-agent-job.ts';
import { classroomJobHandlers, openStudioJobs } from '../classroom-jobs.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { localTeachingModel, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules } from './modules.ts';

const lesson = JSON.stringify({
  teachBack: '请口述加法过程。',
  blocks: [
    { kind: 'explanation', title: '加法', markdown: '一加一等于二。' },
    { kind: 'question', title: '试一试', snapshot: { kind: 'short-answer', prompt: '二加一是多少？' },
      gradingKey: { expected: '3', explanation: '二再增加一是三。' } },
  ],
});

async function setup(db: Db, maximum = 50_000) {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  const rooms = openClassrooms(db, activity, createStudioCommandHooks());
  await openResearch(db, activity, companion).configure({
    revision: 0, enabled: true, requestId: 'research-472', dailyBudgetUsd: 1, confirmPaidResearch: true,
  });
  const budget = openFacultyBudget(db, 0);
  const reserve = vi.fn(budget.reserve);
  const lanes = createLanePreemptionController();
  const openJobs = () => {
    const manager: DurableJobManager = openStudioJobs(db, {
      learner: studioLearner, handlers: classroomJobHandlers(db, rooms, () => manager, lanes, reserve),
    });
    return manager;
  };
  const jobs = openJobs();
  const { route, configure } = localTeachingModel('m-context', 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7');
  const rates = { default: { model: route.model, inputPerMillion: 0, outputPerMillion: maximum / 8192 } };
  const config = openStudioTestConfig('man472-', { MANGEKYO_FACULTY_MODEL_RATES: JSON.stringify(rates) });
  configure(config, '备课', 'r1', 'provider');
  const model = vi.fn(() => sseResponse(responseFrame({ content: lesson }, route.model, 'stop') + 'data: [DONE]\n\n'));
  const actual = globalThis.fetch;
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) =>
    String(url).startsWith(route.baseUrl) ? model() : actual(url, init));
  const ledger = () => studioHost(db).snapshot(async tx =>
    (await listEffectRows(tx, { label: 'faculty-daily-budget-v1' })).map(row => row.result));
  const dispatch = (budgetUsd: number, zeroCostOnly = false) => dispatchFacultySignals({
    db, jobs, budgetUsd, zeroCostOnly, cruiseKey: 'faculty-472', allowLlmDispatch: true,
    dismissedKeys: [], basis: [], signal: new AbortController().signal, emit: async () => {},
    inquiryBacklog: [{ kind: 'investigate_repeatedly_failing_concept', dedupKey: 'math', rationale: '加法' }],
  });
  return { jobs, openJobs, rooms, route, model, ledger, budget, reserve, lanes, dispatch, [Symbol.dispose]() {
    mock.mockRestore();
    jobs.stop();
    config.close();
  } };
}

studioPgTest('MAN-472 通用创建、专用备课、重试和旧任务恢复均不能自行取得巡航权限', async db => {
  using f = await setup(db);
  const { jobs, rooms, route } = f;
  await using http = await startStudioHttp(db, { jobs }, { sessions: { classrooms: rooms } });
  const api = studioJsonApi<{ job: Awaited<ReturnType<DurableJobManager['start']>> }>(http.origin);
  const prep = (input: object) => api('POST', '/api/classrooms/prep', input);
  const create = (input: object, kind = 'classroom_prep') => api('POST', '/api/jobs', { kind, input });
  const request = { requestId: 'learner-472', topic: '加法' };
  const fraud = { backgroundCruise: true, budgetUsd: 10, sources: [] };
  for (const fields of [{ backgroundCruise: true }, { budgetUsd: 1 }, { sources: [] }, fraud]) {
    const input = { ...request, ...fields };
    expect((await create(input)).status).toBe(409);
    expect((await prep(input)).status).toBe(409);
  }
  expect((await create({ ...request, ...fraud, scheduledPrep: request }, FACULTY_PREP_JOB_KIND)).status).toBe(403);
  expect(await jobs.list()).toEqual([]);
  const first = (await create(request)).body.job;
  expect((await prep(request)).body.job.id).toBe(first.id);
  expect((await create({ ...request, ...fraud })).status).toBe(409);
  await jobs.cancel(first.id);
  const retry = { ...request, retryOf: first.id };
  expect((await prep({ ...retry, ...fraud })).status).toBe(409);
  expect((await create({ ...retry, ...fraud, prepRequestId: request.requestId,
    requestId: stableId('classroom-prep-retry', request.requestId, first.id) })).status).toBe(409);
  const legacy = openDurableJobs(db, { learner: studioLearner, handlers: { classroom_prep: { run: async () => {} } } });
  const old = await legacy.start('classroom_prep', { ...request, requestId: 'legacy-472', ...fraud });
  legacy.stop();
  const failed = await jobs.executeByExecutionRef(old.executionRef!);
  expect(failed).toMatchObject({ status: 'failed', error: { status: 409 } });
  expect((await prep({ ...request, requestId: old.requestId, retryOf: old.id })).status).toBe(409);
  expect(await jobs.list({ status: 'running' })).toEqual([]);
  expect(f.model).not.toHaveBeenCalled();
  expect(f.reserve).not.toHaveBeenCalled();
  expect(await f.ledger()).toEqual([]);
  const next = (await prep(retry)).body.job;
  const bound = (await create({ ...request, requestId: 'bound-472', route })).body.job;
  expect(bound.input.binding).toBeTruthy();
  for (const job of [next, bound]) {
    expect(await jobs.executeJob(job.id)).toMatchObject({ status: 'done', result: { handoutReady: true } });
  }
  expect(f.model).toHaveBeenCalledTimes(2);
  expect(f.reserve).not.toHaveBeenCalled();
});

studioPgTest('MAN-472 单连接建单在锁外初始化，两类备课均唤醒原库订阅者', async parent => {
  const db = await independentPgConnection(parent);
  try {
    using f = await setup(db);
    const channel = WORK_OUTBOX_CHANNEL + '_' + (await workerStorage(db)).toLowerCase();
    const wakes: string[] = [];
    const stop = getDbNotificationBus(db).subscribe(channel, raw => wakes.push(JSON.parse(raw!).jobId));
    try {
      using queries = vi.spyOn(pg.Client.prototype, 'query');
      const request = { requestId: 'wake-472', topic: '加法' };
      const first = await f.jobs.start('classroom_prep', request);
      const scheduled = { ...request, requestId: 'faculty-472', sources: [], budgetUsd: 0.1 };
      const second = await schedule_agent_job.enqueue(f.jobs, FACULTY_PREP_JOB_KIND, scheduled);
      expect(wakes).toEqual([first.id, second.id]);
      const sql = queries.mock.calls.map(([query]) => String(query));
      const lock = sql.findIndex(query => /FROM learners .*FOR UPDATE/i.test(query));
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(sql.slice(lock).filter(query => /^\s*(CREATE|ALTER|DROP)\b/i.test(query))).toEqual([]);
      const replay = { ...request, requestId: scheduled.requestId };
      await expect(f.jobs.runAndWait('classroom_prep', replay)).rejects.toMatchObject({ status: 409 });
      await expect(f.jobs.runAndWait(FACULTY_PREP_JOB_KIND, request)).rejects.toMatchObject({ status: 403 });
    } finally {
      stop();
    }
  } finally {
    await db.close();
  }
});

studioPgTest('MAN-472 用户与巡航并发争用同一备课请求，只建单、调用和计费一次', async db => {
  using f = await setup(db);
  const { jobs } = f;
  const request = { requestId: 'race-472', topic: '加法', minutes: 20 };
  const scheduler = f.openJobs();
  const conflict = (error: unknown) => {
    expect(error).toMatchObject({ status: 409 });
    return null;
  };
  const scheduled = { ...request, sources: [], budgetUsd: 0.1 };
  const results = await Promise.all([
    jobs.start('classroom_prep', request).catch(conflict),
    schedule_agent_job.enqueue(scheduler, FACULTY_PREP_JOB_KIND, scheduled).catch(conflict),
  ]).finally(() => scheduler.stop());
  const rows = await jobs.list();
  expect(rows).toHaveLength(1);
  const winner = rows[0]!;
  const faculty = winner.kind === FACULTY_PREP_JOB_KIND;
  expect(results.map(job => job?.id ?? null)).toEqual(faculty ? [null, winner.id] : [winner.id, null]);
  expect(await jobs.executeJob(winner.id)).toMatchObject({ status: 'done', result: { handoutReady: true } });
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.reserve.mock.calls).toEqual(faculty ? [[50_000, false]] : []);
  expect(await f.ledger()).toEqual(faculty ? [{ reserved: 50_000 }] : []);
});

for (const [name, parent, zero, cap, maximum, spent, calls] of [
  ['零成本模式', 1, true, 0, 1, 0, 0],
  ['父额度折半', 0.1, false, 0.05, 50_000, 0, 1],
  ['超过父额度一半', 0.1, false, 0.05, 50_001, 0, 0],
  ['单次封顶', 1, false, 0.25, 250_000, 0, 1],
  ['超过单次上限', 1, false, 0.25, 250_001, 0, 0],
  ['每日余额不足', 1, false, 0.25, 50_000, 950_001, 0],
] as const) {
  studioPgTest('MAN-472 真实巡航派发与执行 · ' + name, async db => {
    using f = await setup(db, maximum);
    const { jobs } = f;
    if (spent) await f.budget.reserve(spent, false);
    expect((await f.dispatch(parent, zero)).classroomPrepDispatched).toBe(1);
    expect((await f.dispatch(5)).classroomPrepDispatched).toBe(0);
    const [job] = await jobs.list({ kind: FACULTY_PREP_JOB_KIND });
    expect(job?.input.budgetUsd).toBe(cap);
    const done = await jobs.executeByExecutionRef(job!.executionRef!);
    expect(done).toMatchObject({ status: 'done', result: calls ? { handoutReady: true } : { skipped: true } });
    expect(await jobs.executeByExecutionRef(job!.executionRef!)).toBeNull();
    expect(f.reserve.mock.calls).toEqual(calls || spent ? [[maximum, false]] : []);
    expect(f.model).toHaveBeenCalledTimes(calls);
    const reserved = spent + calls * maximum;
    expect(await f.ledger()).toEqual(reserved ? [{ reserved }] : []);
  });
}

studioPgTest('MAN-472 模型已调用而任务尚未完成时丢失工作进程，恢复不能再次预留或调用', async db => {
  using f = await setup(db);
  const { jobs, rooms, lanes, reserve } = f;
  await f.dispatch(0.1);
  const [job] = await jobs.list({ kind: FACULTY_PREP_JOB_KIND });
  await using http = await startStudioHttp(db, { jobs }, { sessions: { classrooms: rooms } });
  const post = studioJsonApi(http.origin);
  expect((await post('POST', '/api/jobs', job)).status).toBe(403);
  const replay = { topic: job!.input.topic, requestId: job!.requestId };
  expect((await post('POST', '/api/classrooms/prep', replay)).status).toBe(409);
  const lost = new AbortController();
  const handler = classroomJobHandlers(db, rooms, () => jobs, lanes, reserve)[FACULTY_PREP_JOB_KIND];
  const worker = openDurableJobs(db, { learner: studioLearner, handlers: {
    [FACULTY_PREP_JOB_KIND]: { ...handler, async run(ctx) {
      await handler.run(ctx);
      lost.abort();
      throw lost.signal.reason;
    } },
  } });
  try {
    await expect(worker.executeJob(job!.id, { signal: lost.signal })).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    worker.stop();
  }
  expect(await jobs.get(job!.id)).toMatchObject({ status: 'running', checkpoint: { reservationStarted: true } });
  expect(await jobs.executeByExecutionRef(job!.executionRef!)).toMatchObject({ status: 'done' });
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(await f.ledger()).toEqual([{ reserved: 50_000 }]);
});
