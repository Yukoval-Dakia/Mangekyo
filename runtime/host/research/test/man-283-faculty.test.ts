import { expect, it, vi } from 'vitest';
import { factId, newUlid, readWork, relayPending, workerStorage } from '@mangekyo/kernel/host-api';
import { defaultStored, flatten } from '@mangekyo/executor-llm-transport/settings';
import { loadPacks, summarizeActivePacks } from '@mangekyo/teaching/packs';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createHostCoreHttp } from '../../companion/http.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { closeServer, freePort, listenLoopback, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { intakeIdFor, stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openIntake } from '../../core/intake.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import { openFacultyOrchestrator } from '../faculty-orchestrator.ts';
import { enqueueFacultyFactWakes, facultyWakeSlot, readFacultyWakeEvent } from '../faculty-wake.ts';
import { openMemoryNetwork } from '../memory-network.ts';
import { openResearch } from '../research.ts';
import { createResearchRoutePack, type ResearchRouteDeps } from '../routes.ts';

const database = (run: Parameters<typeof withLearnerDatabase>[1]) =>
  withLearnerDatabase(studioLearner, run, { postgres: Boolean(testDatabaseUrl) });
const coolingTimeMs = 4 * 60 * 60_000;

function temporal() {
  const signalWithStart = vi.fn(async (_workflow: string, _options: { workflowId: string; signalArgs: unknown[] }) => ({}));
  return { signalWithStart, client: { workflow: { signalWithStart } } as never };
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
    let catalog = loadPacks({});
    const research = openResearch(db, activity, companion, undefined, undefined, care, {
      loadProvider: async () => provider, readActivePacks: () => summarizeActivePacks(catalog),
    });
    const pack = createResearchRoutePack({
      db, research, retention: {} as ResearchRouteDeps['retention'],
      retentionComparison: {} as ResearchRouteDeps['retentionComparison'], transparency: {} as ResearchRouteDeps['transparency'],
    });
    const port = await freePort();
    const server = createHostCoreHttp({ port, routePacks: [pack] });
    await listenLoopback(server, port);
    try {
      const api = studioJsonApi(`http://127.0.0.1:${port}`);
      const path = '/api/research/settings';
      expect((await api('GET', path)).body).not.toHaveProperty('activePacks');
      catalog = loadPacks({ MANGEKYO_PACK_DISCIPLINE: 'physics' });
      const settings = (await api('GET', path)).body;
      expect(settings).toMatchObject({ activePacks: [{ title: '浙江物化生', disciplines: ['物理', '化学', '生物'], calculatorAllowed: false }] });
      expect(JSON.stringify(settings)).not.toMatch(
        /\/Users\/|mangekyo-pack\.yaml|digest|[a-f0-9]{64}|liftId|serverId|MANGEKYO_PACK|zj-gaokao-physics-chem-bio|zj-model-check-v1/i,
      );
      const save = (requestId: string, revision: number, enabled: boolean, update: object = {}) =>
        api('PUT', path, { requestId: 'man283-' + requestId, revision, enabled, ...update });
      const faculty = openFacultyOrchestrator({ db, modules: [companion] });
      const { client, signalWithStart } = temporal();
      const drain = () => relayPending(db, async (ref, intent) => {
        const work = await readWork(db, ref);
        if (work?.slotType === facultyWakeSlot) await faculty.relayWake(client, 'man-283', work.slotKey, ref, intent);
        else await research.relayWake(client, 'man-283', ref, intent);
      });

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

      const budget = openFacultyBudget(db, 0);
      const simultaneous = await Promise.allSettled([budget.reserve(60_000, false), budget.reserve(60_000, false)]);
      expect(simultaneous.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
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
    } finally {
      await closeServer(server);
    }
  });
});

it('MAN-283 无嘱托也能唤醒合规的错题、交入和纠偏，按库滚动冷却四小时', { timeout: 25_000 }, async ({ onTestFinished }) => {
  const config = openStudioTestConfig('man283-', {}, { intake: true });
  onTestFinished(() => config.close());
  await database(async db => {
    const [activity, companion, capture, content] = await loadStudioTestModules('activity', 'companion', 'capture', 'content');
    const research = openResearch(db, activity, companion);
    await research.configure({ requestId: 'man283-enable', revision: 0, enabled: true });
    const { client, signalWithStart } = temporal();
    let now = Date.now();
    const open = () => openFacultyOrchestrator({ db, modules: [companion], now: () => now });
    let faculty = open();
    const wake = (kind: 'on_attempt_assessed' | 'workbook.attempt', mistakes?: string, ref = newUlid()) =>
      faculty.wakeOnEvent(client, 'man-283', ref, { kind, summary: '力学', ...(mistakes && { mistakes }) });
    const signals = () => signalWithStart.mock.calls.flatMap(([, options]) =>
      options.signalArgs.length === 2 ? [options.signalArgs[1]] : []);
    const drain = () => relayPending(db, async (ref, intent) => {
      const work = await readWork(db, ref);
      if (work?.slotType === facultyWakeSlot) await faculty.relayWake(client, 'man-283', work.slotKey, ref, intent);
    });
    const miss = newUlid();
    expect(await wake('workbook.attempt')).toBe(false);
    expect(await wake('on_attempt_assessed', '力学', miss)).toBe(true);
    faculty = open();
    now += coolingTimeMs - 1;
    expect(await wake('on_attempt_assessed', '另一道错题')).toBe(false);
    expect(await wake('on_attempt_assessed', '力学', miss)).toBe(false);

    const intake = openIntake(db, capture, content, createStudioCommandHooks({ afterFactsChanged: enqueueFacultyFactWakes }));
    const note = (requestId: string, purposePreset: 'save_only' | 'learning') =>
      intake.capture({ requestId: 'man283-' + requestId, purposePreset, filename: '力学笔记.txt', bytes: Buffer.from('先检查受力方向。') });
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
