import { expect, it, vi } from 'vitest';
import { factId, newUlid, readWork, relayPending, workerStorage, type Db } from '@mangekyo/kernel/host-api';
import { defaultStored, flatten } from '@mangekyo/executor-llm-transport/settings';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { conceptAsset, seedStudioFacts } from '../../companion/test/fixtures/studio-pg.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { intakeIdFor, stableId, studioHost } from '../../core/identity.ts';
import { openIntake } from '../../core/intake.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import { scheduleMaintenance } from '../event-hooks.ts';
import {
  MAINTENANCE_GRANT, maintenance as openMaintenance, maintenanceJobs, researchDatabase as database,
} from './fixtures/research-pg.ts';
import { openFacultyOrchestrator } from '../faculty-orchestrator.ts';
import { enqueueFacultyFactWakes, readFacultyWakeEvent } from '../faculty-wake.ts';
import { openMemoryNetwork } from '../memory-network.ts';
import { openResearch } from '../research.ts';

const coolingTimeMs = 4 * 60 * 60_000;

it('MAN-82 巡航让位、空闲去重、重放备课不重置熔断，MAN-594 手动忙碌重放', { timeout: 30_000 }, () =>
  database(async db => {
    const [companion] = await loadStudioTestModules('companion');
    const id = factId(stableId('man82-concept'));
    await seedStudioFacts(db, [[id, 'content.asset', conceptAsset('力'), MAINTENANCE_GRANT]]);
    const suggestedPrepNote = { title: '备课', focusConceptIds: [id], summary: '复习', actionSteps: ['画图'] };
    const empty = { suggestedEdges: [], suggestedSummaryUpdates: [] };
    const proposal = { ...empty, shouldAct: true, rationale: '', suggestedPrepNote };
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const agent = vi.fn(async () => {
      started.resolve();
      await finish.promise;
      return { proposal, usage: { model: 'fixture-model', durationMs: 1 } };
    });
    const start = new Date().setHours(12, 0, 0, 0);
    const maintenance = await openMaintenance(db, { agent, now: () => new Date(start) });
    const kind = 'research_maintenance';
    using jobs = maintenanceJobs(db, maintenance.runJob);
    try {
      const signal = new AbortController().signal;
      const faculty = openFacultyOrchestrator({
        db, jobs, modules: [companion], isResearchEnabled: async () => true,
        shouldAutoDispatch: maintenance.shouldAutoDispatch,
      });
      const advance = () => faculty.advance({ orchestratorRef: stableId('man82'), cruiseAtMs: start }, signal);
      const event = await scheduleMaintenance(db, jobs, {
        kind: 'event', trigger: { eventTrigger: 'paper_submitted', sources: [] }, requestId: 'man82-event',
      });
      expect(await advance()).toMatchObject({ status: 'skipped' });
      expect(await jobs.list({ kind })).toHaveLength(1);
      await jobs.cancel(event!.id);
      await advance();
      const pending = await jobs.list({ kind, status: 'running' });
      expect(pending).toHaveLength(1);
      const running = jobs.executeJob(pending[0]!.id);
      await started.promise;
      const manual = await scheduleMaintenance(db, jobs, {
        kind: 'explicit', options: { force: true, requestId: 'man594-manual' },
      });
      for (const phase of ['首次', '重放']) {
        expect(await jobs.executeJob(manual!.id), phase).toMatchObject({
          status: 'done', result: { ran: false, reason: 'maintenance_busy' },
        });
      }
      expect(agent).toHaveBeenCalledTimes(1);
      finish.resolve();
      expect(await running).toMatchObject({ result: { prepNoteId: expect.any(String) } });
      await advance();
      expect(await jobs.list({ kind })).toHaveLength(3);
      for (const zeroOutputStreak of [1, 2, 3]) {
        const now = () => new Date(start + zeroOutputStreak * 1000);
        expect(await maintenance.run({ force: true, now })).toMatchObject({ prepNoteId: null, zeroOutputStreak });
      }
      expect(await maintenance.run({ now: () => new Date(start + 7_200_000) }))
        .toMatchObject({ ran: false, reason: 'circuit_breaker_open' });
      expect(agent).toHaveBeenCalledTimes(4);
    } finally {
      finish.resolve();
    }
  }));

function temporal(db: Db, getFaculty: () => ReturnType<typeof openFacultyOrchestrator>) {
  type SignalOptions = { workflowId: string; signalArgs: unknown[] };
  const signalWithStart = vi.fn(async (_workflow: string, _options: SignalOptions) => ({}));
  const client = { workflow: { signalWithStart } } as never;
  const drain = () => relayPending(db, async (ref, intent) => {
    const work = await readWork(db, ref);
    if (work) await getFaculty().relayWake(client, 'man-283', work, ref, intent);
  });
  return { signalWithStart, client, drain };
}

it('MAN-283 使用库的持久身份派生稳定且跨库隔离的工作流标识', { timeout: 20_000 }, async () => {
  await database(async db => {
    const current = openFacultyOrchestrator({ db, modules: [] });
    const reopened = openFacultyOrchestrator({ db, modules: [], storeId: await workerStorage(db) });
    const other = openFacultyOrchestrator({ db, modules: [], storeId: 'independent-database' });
    const ref = await current.requestOrchestratorRef();
    expect(await reopened.requestOrchestratorRef()).toBe(ref);
    expect(await other.requestOrchestratorRef()).not.toBe(ref);
  });
});

it('MAN-283 HTTP 设置写入热启动与更新，首次关闭和启动失败都可重试', { timeout: 25_000 }, async ({ onTestFinished }) => {
  const local = flatten(defaultStored());
  let provider = local;
  const cloud = { ...local, baseUrl: 'https://models.example.com/v1', apiKey: 'test-key' };
  vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', JSON.stringify({
    [cloud.activeProviderId]: { model: cloud.model, inputPerMillion: 1, outputPerMillion: 2 },
  }));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  await database(async db => {
    const [activity, companion] = await loadStudioTestModules('activity', 'companion');
    const care = openCarePause(db, companion);
    const research = openResearch(db, activity, companion, undefined, undefined, care, {
      loadProvider: async () => provider,
    });
    await using http = await startStudioHttp(db, { research, carePause: care });
    const api = studioJsonApi(http.origin);
    const path = '/api/research/settings';
    const save = (requestId: string, revision: number, enabled: boolean, update: object = {}) =>
      api('PUT', path, { requestId: 'man283-' + requestId, revision, enabled, ...update });
    const faculty = openFacultyOrchestrator({ db, modules: [companion] });
    const { drain, signalWithStart } = temporal(db, () => faculty);

    expect((await save('off', 0, false)).body).toMatchObject({ status: 'disabled', revision: 1 });
    const boot = vi.fn();
    expect(await faculty.ensureFacultyStarted(boot)).toBe(false);
    expect(boot).not.toHaveBeenCalled();
    await drain();
    signalWithStart.mockClear();

    expect((await save('on', 1, true)).body).toMatchObject({ status: 'local_free', revision: 2, dailyBudgetUsd: 0 });
    let firstFacultySignal = true;
    signalWithStart.mockImplementation(async workflow => {
      if (workflow === 'facultyOrchestrator' && firstFacultySignal) {
        firstFacultySignal = false;
        throw new Error('temporarily offline');
      }
      return {};
    });
    await expect(drain()).rejects.toMatchObject({ errors: [new Error('temporarily offline')] });
    await drain();
    const facultySignals = () => signalWithStart.mock.calls.filter(([workflow]) => workflow === 'facultyOrchestrator');
    expect(facultySignals()[0]?.[1]).toEqual(facultySignals()[1]?.[1]);
    expect(facultySignals()).toHaveLength(2);
    expect(await faculty.ensureFacultyStarted(boot)).toBe(false);
    expect(boot).not.toHaveBeenCalled();

    provider = cloud;
    expect((await api('GET', path)).body).toMatchObject({ status: 'cloud_budget_zero', dailyBudgetUsd: 0 });
    expect((await save('unauthorized', 2, true, { dailyBudgetUsd: 0.1 })).status).toBe(400);
    expect((await save('paid', 2, true, { dailyBudgetUsd: 0.1, confirmPaidResearch: true })).body)
      .toMatchObject({ status: 'cloud_budget_active', dailyBudgetUsd: 0.1, revision: 3 });
    await drain();
    expect(facultySignals()).toHaveLength(3);
    await research.reconcile();
    await drain();
    expect(signalWithStart.mock.calls.at(-1)).toEqual(['facultyOrchestrator', expect.objectContaining({
      workflowId: facultySignals()[0]![1].workflowId, signalArgs: [expect.any(String), { source: 'worklist' }],
    })]);

    const budget = openFacultyBudget(db, 0);
    const simultaneous = await Promise.allSettled([budget.reserve(60_000, false), budget.reserve(60_000, false)]);
    expect(simultaneous).toContainEqual({ status: 'fulfilled', value: undefined });
    expect(simultaneous).toContainEqual({
      status: 'rejected', reason: expect.objectContaining({ responseCode: 'faculty_budget_exhausted' }),
    });
    await openFacultyBudget(db, 0).reserve(40_000, false);
    expect((await api('GET', path)).body).toMatchObject({ status: 'cloud_budget_used' });
    await care.pause('pause');
    expect((await api('GET', path)).body).toMatchObject({ status: 'paused' });
    await expect(budget.reserve(0, true)).rejects.toThrow('已关闭或暂停');
    await care.resume();
    const nextDay = openFacultyBudget(db, 0, () => Date.now() + 24 * 60 * 60_000);
    await expect(nextDay.reserve(100_000, false)).resolves.toBeUndefined();
    expect((await save('remove-budget', 3, true, { dailyBudgetUsd: 0 })).body)
      .toMatchObject({ status: 'cloud_budget_zero', dailyBudgetUsd: 0 });
    await expect(nextDay.reserve(1, false)).rejects.toThrow('额度不足');
  });
});

it('MAN-283 无嘱托也能唤醒合规的错题、交入和纠偏，按库滚动冷却四小时', { timeout: 25_000 }, async ({ onTestFinished }) => {
  const config = openStudioTestConfig('man283-', {}, { intake: true });
  onTestFinished(() => config.close());
  await database(async db => {
    const [activity, companion, capture, content] = await loadStudioTestModules(
      'activity', 'companion', 'capture', 'content',
    );
    const research = openResearch(db, activity, companion);
    await research.configure({ requestId: 'man283-enable', revision: 0, enabled: true });
    let now = Date.now();
    const open = () => openFacultyOrchestrator({ db, modules: [companion], now: () => now });
    let faculty = open();
    const { client, drain, signalWithStart } = temporal(db, () => faculty);
    const wake = (kind: 'on_attempt_assessed' | 'workbook.attempt', mistakes?: string, ref = newUlid()) =>
      faculty.wakeOnEvent(client, 'man-283', ref, { kind, summary: '力学', ...(mistakes && { mistakes }) });
    const signals = () => signalWithStart.mock.calls.flatMap(([, options]) =>
      options.signalArgs.length === 2 ? [options.signalArgs[1]] : []);
    const miss = newUlid();
    expect(await wake('workbook.attempt')).toBe(false);
    expect(await wake('on_attempt_assessed', '力学', miss)).toBe(true);
    faculty = open();
    now += coolingTimeMs - 1;
    expect(await wake('on_attempt_assessed', '另一道错题')).toBe(false);
    expect(await wake('on_attempt_assessed', '力学', miss)).toBe(false);

    const hooks = createStudioCommandHooks({ afterFactsChanged: enqueueFacultyFactWakes });
    const intake = openIntake(db, capture, content, hooks);
    const note = (requestId: string, purposePreset: 'save_only' | 'learning') =>
      intake.capture({
        requestId: 'man283-' + requestId, purposePreset, filename: '力学笔记.txt', bytes: Buffer.from('先检查受力方向。'),
      });
    await note('private', 'save_only');
    await drain();
    expect(signals()).toHaveLength(1);
    now += 1;
    const learned = await note('authorized', 'learning');
    expect('id' in learned).toBe(true);
    const materialId = factId((learned as { id: string }).id);
    const host = studioHost(db);
    expect(await host.snapshot(tx => readFacultyWakeEvent(tx, 'intake.authorized', intakeIdFor(materialId))))
      .toEqual({ kind: 'intake.authorized', summary: '' });
    await drain();
    expect(signals()).toHaveLength(2);

    now += coolingTimeMs;
    const conceptId = factId(stableId('man-283-concept'));
    const network = openMemoryNetwork(db);
    const rebut = (requestId: string, research = true) => network.declareCognitiveRebuttal({
      requestId: 'man283-' + requestId, kind: 'lucky_guess', conceptId, note: '这题是蒙对的', research,
    });
    await rebut('private-correction', false);
    await drain();
    expect(signals()).toHaveLength(2);
    const eligible = await rebut('correction');
    expect(await host.snapshot(tx => readFacultyWakeEvent(tx, 'cognition.rebuttal', eligible.ref.id)))
      .toEqual({ kind: 'cognition.rebuttal', summary: '' });
    await drain();
    expect(signals()).toEqual(['on_attempt_assessed', 'intake.authorized', 'cognition.rebuttal'].map(eventKind =>
      ({ beat: 'fast', eventKind, directiveIds: [], source: 'event' })));

    now += coolingTimeMs;
    const care = openCarePause(db, companion);
    await care.pause('pause', now);
    expect(await wake('on_attempt_assessed', '力学')).toBe(false);
    await rebut('held-during-pause');
    await drain();
    expect(signals()).toHaveLength(3);
  });
});
