import { afterEach, expect, vi } from 'vitest';
import { listEffectRows, listLiveFactRows, type Db } from '@mangekyo/kernel/host-api';
import type { DataEntropyDimension } from '@mangekyo/module-companion/views/data-entropy';
import { dreamingOutcomeState, dreamingOutcomeType } from '@mangekyo/module-companion/views/dreaming-outcome';
import { inquiryBacklogEntryType } from '@mangekyo/module-companion/views/inquiry-backlog';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { MAINTENANCE_SNAPSHOT_LIMITS } from '@mangekyo/teaching/skills/maintenance-skill';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import {
  expectNoLeaks, holdSeed, lockedWrite, mapIds, mutateFactAccess, seedFactRows, studioPgTest, type StudioFactSeed,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost } from '../../core/identity.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import {
  arbitrateDreamingProposals, FACULTY_CRUISE_EFFECT_LABEL, FACULTY_DREAMING_EFFECT_LABEL,
  openFacultyOrchestrator, selectDreamingCandidates,
} from '../faculty-orchestrator.ts';
import {
  assistantJson as respond, BG_GRANT as GRANT, effects, enablePaidResearch, priceFacultyModel,
  STORE_GRANT as STORE, TEACH_GRANT,
} from './fixtures/research-pg.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const seed = (db: Db, rows: StudioFactSeed[]) => lockedWrite(db, (tx, tick) => seedFactRows(tx, tick, rows));
const concepts = (ids: string[], title = (id: string, _i: number) => id) =>
  ids.map((id, i): StudioFactSeed => [id, 'content.asset', { kind: 'concept', title: title(id, i) }, GRANT]);
const backlog = (db: Db) => studioHost(db).snapshot(tx => listLiveFactRows(tx, { types: [inquiryBacklogEntryType] }));
const debt = (dimension: DataEntropyDimension, subjectId: string, detail: string, ageDays: number, weight: number) =>
  ({ dimension, subjectId, detail, ageDays, weight });
const propose = (id: string, rationale: string, suggestedSmallBudget = 0.1, kind = 'reverify_stale_exam_spec') =>
  ({ kind, subjectIds: [id], rationale, suggestedSmallBudget });

async function setupDreaming(db: Db, requestId: string, dailyBudgetUsd: number, model: string, now: () => number) {
  const provider = (model: string) => mockProviderSettings({
    baseUrl: 'https://models.example.com/v1', apiKey: 'paid-key', model,
  });
  const cloud = provider(model);
  priceFacultyModel(cloud);
  const companion = await enablePaidResearch(db, requestId, dailyBudgetUsd);
  const budget = openFacultyBudget(db, 0, now);
  const options = { db, modules: [companion], now, loadProvider: async () => cloud, reserveSpend: budget.reserve };
  return { companion, cloud, provider, budget, options };
}

const assistantJson = (content: unknown) => respond(content, { prompt_tokens: 20, completion_tokens: 10 });
const proposals = (...inquiryProposals: ReturnType<typeof propose>[]) => assistantJson({ inquiryProposals });

studioPgTest('MAN-581 / MAN-675 巡航排除仅教学、仅存储、暂缓与撤回的依据，撤权后重放零调用零写入', async db => {
  const host = studioHost(db), id = (key: string) => stableId('man675-cruise', key);
  const [visible, held, hidden, gone, concept, name, teaching, dependent] =
    mapIds(['visible', 'held', 'hidden', 'gone', 'concept', 'name', 'teaching', 'dependent'], id);
  const [page, watch, dismissed, pending, source, peer] =
    mapIds(['page', 'watch', 'dismissed', 'pending', 'source', 'peer'], id);
  const title = '私密教材标题';
  const now = Date.now();
  const inquiry = (row: string, key: string, subject = visible): StudioFactSeed => [row, inquiryBacklogEntryType, {
    dedupKey: key, kind: 'free_exploration', subjectIds: [subject], rationale: key,
    suggestedSmallBudget: 1, attempts: 0, status: 'queued', inquiryVersion: 1,
  }, GRANT];
  const timer = (row: string, dedupKey: string, rationale: string): StudioFactSeed => [
    row, 'companion.orchestratorWatch', {
      dedupKey, status: 'pending', trigger: { kind: 'on_timer' }, rationale,
      fireAtMs: now - 100, expiresAtMs: now + 60000,
    }, GRANT,
  ];
  const dismissal = (row: string, summary: string): StudioFactSeed =>
    [row, blackboardEntryType, { kind: 'dismissal', summary, cooldownUntilMs: now + 60000 }, GRANT];
  const strategies = [held, hidden, peer].map((key): StudioFactSeed => [
    key, 'learner.playbook', {
      version: 1, strategyId: key, preconditions: ['a'], action_how: ['b'], counterexamples: [], exit_conditions: ['c'],
      reflection: { rationale: 'r', metric: 'm', evidence_refs: [{ id: source, rev: 1, accessEpoch: '0' }] },
      dedup_meta: { origin: 'system_distilled', conflictsWith: key === peer ? [held, hidden] : [peer] },
    }, key === hidden ? STORE : GRANT,
  ]);
  const restricted = [held, hidden, gone, page, teaching, dependent];
  await seed(db, [
    [visible, 'content.asset', { kind: 'concept', title: '可见' }, GRANT],
    [teaching, 'content.asset', { kind: 'concept' }, TEACH_GRANT],
    [dependent, 'content.asset', {
      kind: 'concept', basis: [{ type: 'content.asset', id: teaching, rev: 1, epoch: '0' }],
    }, GRANT],
    [concept, 'content.asset', { kind: 'concept', title: '仅存储' }, STORE],
    [name, 'content.knowledgeName', {}, GRANT],
    [id('edge'), 'content.knowledgeEdge', {
      from: { sourceUse: { id: visible } }, to: { sourceUse: { id: concept } },
    }, STORE],
    [gone, 'content.knowledgeName', {}, GRANT],
    [page, 'content.textbookPage', { title, text: 'x'.repeat(66000) }, STORE],
    [source, 'activity.organizerNote', {}, GRANT],
    ...strategies,
    ...[held, watch, pending, dismissed, name].map(key => holdSeed(id('hold' + key), key)),
    ...restricted.map(key => inquiry(id('todo' + key), 'todo-' + key, key)),
    inquiry(id('legacy'), 'dream-lint-orphan_page-' + held),
    timer(id('timer'), 'dream-lint-coverage_gap-' + page, 'revisit'),
    dismissal(id('cooldown'), 'dream-lint-coverage_gap-' + gone),
    inquiry(pending, pending),
    timer(watch, watch, watch),
    dismissal(dismissed, dismissed),
  ]);
  await mutateFactAccess(db, gone, { retract: true });
  const loadProvider = vi.fn(async () => mockProviderSettings({ apiKey: '' }));
  const faculty = openFacultyOrchestrator({
    db, modules: await loadStudioTestModules('companion'), now: () => now, loadProvider,
    cruiseBudgetUsd: 1, isResearchEnabled: async () => true,
  });
  const scan = () => host.snapshot(async tx => ({
    facts: (await listLiveFactRows(tx, {})).map(row => [row.id, row.currentRev]),
    effects: await listEffectRows(tx),
  }));
  const advance = (key = 'request') => faculty.advance({ orchestratorRef: id(key) }, new AbortController().signal);
  const before = await scan();
  expect(await host.snapshot(tx => faculty.scanEntropy(tx, now))).toMatchObject([{ subjectId: visible }]);
  expect(await advance()).toMatchObject({ status: 'skipped' });
  expect(loadProvider).not.toHaveBeenCalled();
  expect(await scan()).toEqual(before);

  const allowed = id('allowed');
  await seed(db, [inquiry(allowed, allowed)]);
  const revive = propose(visible, '孤立概念可挂接', 0.12, 'revive_orphaned_knowledge');
  const model = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) =>
    String(options?.body ?? '').includes('dreaming_selection')
      ? proposals(revive)
      : assistantJson({ decisions: [], inquiryProposals: [], skipReason: 'skip' }));
  await advance();
  const sent = model.mock.calls.map(([, options]) => String(options?.body)).join('');
  expect(sent).toContain(allowed);
  expect(sent).toContain(visible);
  const cruise = await effects(db, FACULTY_CRUISE_EFFECT_LABEL);
  const written = await backlog(db);
  const created = written.filter(row => !before.facts.some(([key]) => key === row.id) && row.id !== allowed);
  expect(created.map(row => row.data)).toMatchObject([{
    subjectIds: [visible], kind: 'revive_orphaned_knowledge', suggestedSmallBudget: 0.12,
  }]);
  expect(cruise).toHaveLength(1);
  expectNoLeaks([sent, created, cruise], [...restricted, title, pending, watch, dismissed, concept, name]);
  // MAN-581 旧议程仍在，但失去后台用途的唯一候选不能从旧键或重放重新进入巡航。
  await mutateFactAccess(db, visible, { purpose: ['storage', 'teaching'], bumpEpoch: true });
  const revoked = await scan();
  model.mockClear();
  expect(await host.snapshot(tx => faculty.scanEntropy(tx, now))).toEqual([]);
  await advance();
  await advance('after-revocation');
  expect(model).not.toHaveBeenCalled();
  expect(await scan()).toEqual(revoked);
});

studioPgTest('MAN-573 多成因裁决、硬预算、MAN-524 上限、明确无动作与低收益跳过', async db => {
  const id = (k: string) => stableId('man573-select', k);
  const now = Date.UTC(2027, 6, 10, 2);
  const { options } = await setupDreaming(db, 'man573-cfg-1', 0.6, 'm-573', () => now);
  const subjects = Array.from({ length: 10 }, (_, i) => id(`s-${i}`));
  const pending = {
    dedupKey: `existing-${subjects[9]}`, kind: 'reverify_stale_exam_spec' as const,
    status: 'queued' as const, subjectIds: [subjects[9]!],
  };
  await seed(db, [
    ...concepts(subjects, (_, i) => `专题${i}`),
    [id('existing-inq'), inquiryBacklogEntryType, {
      ...pending, rationale: '已有待审', suggestedSmallBudget: 0.1, attempts: 0, inquiryVersion: 1,
    }, GRANT],
  ]);
  const multiDebts = [
    debt('stale_exam_specs', subjects[0]!, '考纲过期', 40, 9),
    debt('expired_local_overlays', subjects[1]!, '口径冲突', 24, 6),
    debt('disputed_playbooks', subjects[0]!, '同主题重复债务', 10, 7),
    debt('orphan_knowledge_nodes', subjects[2]!, '孤点', 10, 3.5),
    ...subjects.slice(3, 9).map((sid, i) => debt('stale_verified_playbooks', sid, `陈旧方法${i}`, 65, 5)),
    debt('stale_exam_specs', subjects[9]!, '同因已排队', 30, 8),
  ];
  const empty = { backlog: [], dismissedKeys: [], activeWatchKeys: [], heldIds: new Set<string>() };
  const selection = { ...empty, entropy: multiDebts };
  const { candidates } = selectDreamingCandidates({ ...selection, backlog: [pending] });
  const reduced = selectDreamingCandidates({ ...selection, reduced: true });
  expect(candidates).toHaveLength(MAINTENANCE_SNAPSHOT_LIMITS.initial.concepts);
  expect(reduced.candidates).toHaveLength(MAINTENANCE_SNAPSHOT_LIMITS.reduced.concepts);
  expect(candidates.filter(c => c.subjectId === subjects[0])).toMatchObject([{ duplicateCount: 1 }]);
  expect(candidates.find(c => c.subjectId === subjects[9])?.allowedKinds)
    .toEqual(['reconcile_school_vs_official_rubric']);

  const arbitrate = (...inquiryProposals: ReturnType<typeof propose>[]) => arbitrateDreamingProposals({
    ...empty, candidates, advisory: { inquiryProposals }, totalCapUsd: 0.25, singleCapUsd: 0.18,
  });
  expect(arbitrate(
    propose(subjects[0]!, '核对考纲', 5), propose(subjects[0]!, '重复'),
    propose(subjects[1]!, '错配类别', 0.1, 'free_exploration'),
    propose('forged', '越界ID', 0.1, 'revive_orphaned_knowledge'),
  )).toMatchObject({ proposals: [propose(subjects[0]!, '核对考纲', 0.18)], allocatedBudgetUsd: 0.18 });
  expect(arbitrate()).toMatchObject({ terminalState: 'failed', reason: 'invalid_advisory', proposals: [] });

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => proposals(
    propose(subjects[0]!, '考纲', 0.18),
    propose(subjects[1]!, '口径核对', 0.25, 'reconcile_school_vs_official_rubric'),
    propose(subjects[2]!, '超预算', 0.15, 'revive_orphaned_knowledge'),
  ));
  const faculty = openFacultyOrchestrator(options);
  const multi = () => faculty.runDreaming({ nowMs: now, cycleKey: 'c-multi', entropy: multiDebts });
  expect(await multi()).toMatchObject({
    terminalState: 'proposed', proposedCount: 2, allocatedBudgetUsd: 0.3, modelCalls: 1, replayed: false,
  });
  const created = await backlog(db);
  const dreamRows = created.filter(r =>
    String((r.data as { dedupKey?: string }).dedupKey).startsWith('dream-inquiry-'));
  expect(dreamRows).toHaveLength(2);
  expect(dreamRows.map(r => r.data)).toEqual(expect.arrayContaining([
    expect.objectContaining(propose(subjects[0]!, '考纲', 0.18)),
    expect.objectContaining(propose(subjects[1]!, '口径核对', 0.12, 'reconcile_school_vs_official_rubric')),
  ]));
  const budget = await effects(db, 'faculty-daily-budget-v1');
  expect(budget).toHaveLength(1);
  expect(await multi()).toMatchObject({ terminalState: 'proposed', proposedCount: 2, modelCalls: 0, replayed: true });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(await effects(db, 'faculty-daily-budget-v1')).toEqual(budget);
  expect(await backlog(db)).toEqual(created);

  const orphanDebt = [debt('orphan_knowledge_nodes', subjects[2]!, '孤点', 2, 3)];
  fetchSpy.mockImplementationOnce(async () => assistantJson({
    inquiryProposals: [], noAction: true, skipReason: '当前无高收益项',
  }));
  const rNoop = await faculty.runDreaming({ nowMs: now + 60_000, cycleKey: 'c-noop', entropy: orphanDebt });
  expect(rNoop).toMatchObject({ terminalState: 'explicit_noop', proposedCount: 0, allocatedBudgetUsd: 0 });
  expect(await effects(db, 'agent-strikes-v1')).toEqual([]);
  expect(await backlog(db)).toEqual(created);
  expect(fetchSpy).toHaveBeenCalledTimes(2);

  const lowDebt = [debt('unclustered_questions', 'question-corpus', '低收益', 1, 1.5)];
  for (const [cycleKey, delay, entropy, expected] of [
    ['c-low', 120_000, lowDebt, { terminalState: 'zero_benefit', proposedCount: 0 }],
    ['c-circuit', 180_000, orphanDebt, { terminalState: 'skipped', reason: 'zero_effect_circuit' }],
  ] as const) {
    const result = await faculty.runDreaming({ nowMs: now + delay, cycleKey, entropy });
    expect(result, cycleKey).toMatchObject({ ...expected, modelCalls: 0 });
    expect(fetchSpy, cycleKey).toHaveBeenCalledTimes(2);
  }
  const ledger = await effects(db, FACULTY_DREAMING_EFFECT_LABEL);
  expect(ledger.map(r => (r.result as { terminalState: string }).terminalState).sort())
    .toEqual(['explicit_noop', 'proposed', 'zero_benefit']);
});

studioPgTest('MAN-573 未定价、每日超限、暂停、并发恢复、撤权、中途取消、失败与 MAN-545 复验', async db => {
  const host = studioHost(db);
  const id = (k: string) => stableId('man573-guards', k);
  let now = Date.UTC(2027, 6, 11, 2);
  const { companion, cloud, provider, budget, options } =
    await setupDreaming(db, 'man573-g-cfg', 0.4, 'priced-model', () => now);
  const care = openCarePause(db, companion);
  const [s1, s2, s3, sExt] = mapIds(['s1', 's2', 's3', 's-ext'], id);
  await seed(db, concepts([s1, s2, s3, sExt]));

  const debtFor = (sid: string) => [debt('stale_exam_specs', sid, '考纲核对', 30, 6)];
  let activeProvider = provider('unpriced-model');
  const verifyFact = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('remote_revoked'))
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
  const fakeGuard = {
    isExternalSource: (f: { ref: { id: string } }) => f.ref.id === sExt,
    isUncheckedError: () => false,
    readScope: () => ({
      read: async <T,>(fn: (tx: never, check: never) => Promise<T>) => fn(undefined as never, undefined as never),
    }),
    verifyFact,
  };
  const faculty = openFacultyOrchestrator({
    ...options, loadProvider: async () => activeProvider, externalSourceGuard: fakeGuard as never,
  });

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected model call'));
  const run = (cycleKey: string, sid: string, signal?: AbortSignal) =>
    faculty.runDreaming({ nowMs: now, cycleKey, entropy: debtFor(sid), ...(signal && { signal }) });
  const skipped = (reason: string) => ({ terminalState: 'skipped', reason, modelCalls: 0 });
  expect(await run('g-unpriced', s1)).toMatchObject(skipped('unpriced_model'));
  expect(fetchSpy).not.toHaveBeenCalled();
  activeProvider = cloud;
  await care.pause('pause', now);
  expect(await run('g-paused', s1)).toMatchObject(skipped('care_paused'));
  expect(fetchSpy).not.toHaveBeenCalled();
  await care.resume();

  const ac = new AbortController();
  fetchSpy.mockImplementationOnce(async () => {
    ac.abort();
    throw new DOMException('aborted', 'AbortError');
  });
  expect(await run('g-abort', s1, ac.signal)).toMatchObject({ terminalState: 'cancelled', proposedCount: 0 });

  fetchSpy.mockImplementationOnce(async () => {
    await seed(db, [holdSeed(id('hold-s1'), s1)]);
    return proposals(propose(s1, '被撤权'));
  });
  const cancelled = (reason: string) => ({ terminalState: 'cancelled', reason, proposedCount: 0 });
  expect(await run('g-revoke', s1)).toMatchObject(cancelled('basis_revoked_or_stale'));

  fetchSpy.mockResolvedValueOnce(proposals(propose(sExt, '外源')));
  expect(await run('g-ext', sExt)).toMatchObject(cancelled('external_source_revoked'));
  expect(verifyFact.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(fetchSpy).toHaveBeenCalledTimes(3);

  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  fetchSpy.mockImplementationOnce(async () => {
    entered.resolve();
    await gate.promise;
    return proposals(propose(s2, '并发', 0.12));
  });
  const concurrent = () => run('g-conc', s2);
  const first = concurrent();
  await entered.promise;
  const second = concurrent();
  gate.resolve();
  const results = await Promise.all([first, second]);
  expect(fetchSpy).toHaveBeenCalledTimes(4);
  expect(results.map(r => r.terminalState)).toContain('proposed');
  expect(await concurrent())
    .toMatchObject({ terminalState: 'proposed', proposedCount: 1, modelCalls: 0, replayed: true });
  expect(fetchSpy).toHaveBeenCalledTimes(4);
  expect(await backlog(db)).toMatchObject([{ data: { subjectIds: [s2] } }]);

  // 发布前否决 A，锁内裁决会转向尚未复核的 B。
  const [sDriftA, sDriftB] = mapIds(['s-drift-a', 's-drift-b'], id);
  await seed(db, concepts([sDriftA, sDriftB]));
  const driftDebts = [
    debt('stale_exam_specs', sDriftA, 'A', 30, 8),
    debt('stale_exam_specs', sDriftB, 'B', 20, 6),
  ];
  fetchSpy.mockImplementationOnce(async () => {
    await seed(db, [[id('dismiss-a'), blackboardEntryType, {
      kind: 'dismissal', summary: `dream-inquiry-reverify_stale_exam_spec-${sDriftA}`, cooldownUntilMs: now + 600_000,
    }, GRANT]]);
    return proposals(propose(sDriftA, 'A', 0.2), propose(sDriftB, 'B', 0.2));
  });
  const rDrift = await faculty.runDreaming({
    nowMs: now + 30_000, cycleKey: 'g-s5-drift', entropy: driftDebts, dreamingBudgetUsd: 0.4,
  });
  expect(rDrift).toMatchObject(cancelled('basis_stale'));
  expect(await backlog(db)).toMatchObject([{ data: { subjectIds: [s2] } }]);

  fetchSpy.mockImplementationOnce(async () => new Response('down', { status: 503 }));
  const rFail = await faculty.runDreaming({ nowMs: now + 60_000, cycleKey: 'g-fail', entropy: debtFor(s3) });
  expect(rFail.terminalState).toBe('failed');
  const outcomeRows = await host.snapshot(tx => listLiveFactRows(tx, { types: [dreamingOutcomeType] }));
  const outcomes = outcomeRows[0] ? dreamingOutcomeState(outcomeRows[0].data).outcomes : [];
  expect(outcomes.filter(o => o.failed)).toHaveLength(1);

  const callsBeforeExhaust = fetchSpy.mock.calls.length;
  const [reservation] = await effects(db, 'faculty-daily-budget-v1');
  const { reserved } = reservation!.result as { reserved: number };
  await budget.reserve(400_000 - reserved, false);
  expect(await effects(db, 'faculty-daily-budget-v1')).toMatchObject([{ result: { reserved: 400_000 } }]);
  expect(await run('g-exhaust', s3)).toMatchObject(skipped('budget_exhausted'));
  expect(fetchSpy).toHaveBeenCalledTimes(callsBeforeExhaust);

  for (const [k, raw] of [['c2-empty', {}], ['c2-arr', { inquiryProposals: [] }]] as const) {
    now += 3 * 86_400_000;
    fetchSpy.mockImplementationOnce(async () => assistantJson(raw));
    const rBad = await faculty.runDreaming({
      nowMs: now, cycleKey: k, entropy: debtFor(s3), dreamingBudgetUsd: 1,
    });
    expect(rBad, k).toMatchObject({ terminalState: 'failed', reason: 'invalid_advisory', proposedCount: 0 });
  }
  const dreamLedger = await effects(db, FACULTY_DREAMING_EFFECT_LABEL);
  expect(dreamLedger.some(r => r.stepKey === 'c2-empty' || r.stepKey === 'c2-arr')).toBe(false);
});
