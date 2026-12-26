import { expect, vi } from 'vitest';
import { listEffectRows, listLiveFactRows } from '@mangekyo/kernel/host-api';
import { dreamingOutcomeState, dreamingOutcomeType } from '@mangekyo/module-companion/views/dreaming-outcome';
import { inquiryBacklogEntryType } from '@mangekyo/module-companion/views/inquiry-backlog';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { MAINTENANCE_SNAPSHOT_LIMITS } from '@mangekyo/teaching/skills/maintenance-skill';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost } from '../../core/identity.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import {
  arbitrateDreamingProposals, FACULTY_CRUISE_EFFECT_LABEL, FACULTY_DREAMING_EFFECT_LABEL,
  openFacultyOrchestrator, selectDreamingCandidates,
} from '../faculty-orchestrator.ts';
import { openResearch } from '../research.ts';

const GRANT = ['storage', 'background-research'] as const;
const STORE = ['storage'] as const;

const assistantJson = (content: unknown, usage = { prompt_tokens: 20, completion_tokens: 10 }) =>
  Response.json({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(content) } }],
    usage,
  });

studioPgTest('MAN-675 巡航隔离仅存储、暂缓和撤回的依据，跳过轮零写入', async db => {
  const host = studioHost(db), id = (key: string) => stableId('man675-cruise', key);
  const visible = id('visible'), held = id('held'), hidden = id('hidden'), gone = id('gone');
  const concept = id('concept'), name = id('name'), teaching = id('teaching'), dependent = id('dependent');
  const page = id('page'), title = '私密教材标题', watch = id('watch'), dismissed = id('dismissed');
  const inquiry = (key: string, subject: string) => ({
    dedupKey: key, kind: 'free_exploration', subjectIds: [subject], rationale: key,
    suggestedSmallBudget: 1, attempts: 0, status: 'queued', inquiryVersion: 1,
  });
  const now = Date.now(), pending = id('pending');
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, visible, 'content.asset', { kind: 'concept', title: '可见' }, [...GRANT]);
    await seedStudioFact(tx, tick, teaching, 'content.asset', { kind: 'concept' }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, dependent, 'content.asset', {
      kind: 'concept', basis: [{ type: 'content.asset', id: teaching, rev: 1, epoch: '0' }],
    }, [...GRANT]);
    await seedStudioFact(tx, tick, concept, 'content.asset', { kind: 'concept', title: '仅存储' }, [...STORE]);
    await seedStudioFact(tx, tick, name, 'content.knowledgeName', {}, [...GRANT]);
    await seedStudioFact(tx, tick, id('edge'), 'content.knowledgeEdge', {
      from: { sourceUse: { id: visible } }, to: { sourceUse: { id: concept } },
    }, [...STORE]);
    await seedStudioFact(tx, tick, gone, 'content.knowledgeName', {}, [...GRANT]);
    await seedStudioFact(tx, tick, page, 'content.textbookPage', { title, text: 'x'.repeat(66000) }, [...STORE]);
    const source = id('source');
    await seedStudioFact(tx, tick, source, 'activity.organizerNote', {}, [...GRANT]);
    for (const key of [held, hidden, id('peer')]) {
      await seedStudioFact(tx, tick, key, 'learner.playbook', {
        version: 1, strategyId: key, preconditions: ['a'], action_how: ['b'],
        counterexamples: [], exit_conditions: ['c'],
        reflection: { rationale: 'r', metric: 'm', evidence_refs: [{ id: source, rev: 1, accessEpoch: '0' }] },
        dedup_meta: { origin: 'system_distilled', conflictsWith: key === id('peer') ? [held, hidden] : [id('peer')] },
      }, key === hidden ? [...STORE] : [...GRANT]);
    }
    for (const key of [held, watch, pending, dismissed, name]) {
      await seedStudioFact(tx, tick, id('hold' + key), 'companion.memoryHold', { target: key, held: true }, [...STORE]);
    }
    for (const key of [held, hidden, gone, page, teaching, dependent]) {
      await seedStudioFact(
        tx, tick, id('todo' + key), inquiryBacklogEntryType, inquiry('todo-' + key, key), [...GRANT],
      );
    }
    await seedStudioFact(tx, tick, id('legacy'), inquiryBacklogEntryType,
      inquiry('dream-lint-orphan_page-' + held, visible), [...GRANT]);
    await seedStudioFact(tx, tick, id('timer'), 'companion.orchestratorWatch', {
      dedupKey: 'dream-lint-coverage_gap-' + page, status: 'pending', trigger: { kind: 'on_timer' },
      rationale: 'revisit', fireAtMs: now - 100, expiresAtMs: now + 60000,
    }, [...GRANT]);
    await seedStudioFact(tx, tick, id('cooldown'), blackboardEntryType, {
      kind: 'dismissal', summary: 'dream-lint-coverage_gap-' + gone, cooldownUntilMs: now + 60000,
    }, [...GRANT]);
    await seedStudioFact(tx, tick, pending, inquiryBacklogEntryType, inquiry(pending, visible), [...GRANT]);
    await seedStudioFact(tx, tick, watch, 'companion.orchestratorWatch', {
      dedupKey: watch, status: 'pending', trigger: { kind: 'on_timer' }, rationale: watch,
      fireAtMs: now - 100, expiresAtMs: now + 60000,
    }, [...GRANT]);
    await seedStudioFact(tx, tick, dismissed, blackboardEntryType, {
      kind: 'dismissal', summary: dismissed, cooldownUntilMs: now + 60000,
    }, [...GRANT]);
  }));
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
  const advance = () => faculty.advance({ orchestratorRef: id('request') }, new AbortController().signal);
  const before = await scan();
  expect(await host.snapshot(tx => faculty.scanEntropy(tx, now))).toMatchObject([{ subjectId: visible }]);
  expect(await advance()).toMatchObject({ status: 'skipped' });
  expect(loadProvider).not.toHaveBeenCalled();
  expect(await scan()).toEqual(before);

  const allowed = id('allowed');
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, allowed, inquiryBacklogEntryType, inquiry(allowed, visible), [...GRANT])));
  const model = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
    const body = String(options?.body ?? '');
    if (body.includes('dreaming_selection')) {
      return assistantJson({
        inquiryProposals: [{
          kind: 'revive_orphaned_knowledge', subjectIds: [visible],
          rationale: '孤立概念可挂接', suggestedSmallBudget: 0.12,
        }],
      });
    }
    return assistantJson({ decisions: [], inquiryProposals: [], skipReason: 'skip' });
  });
  try {
    await advance();
    const sent = model.mock.calls.map(([, options]) => String(options?.body)).join('');
    expect(sent).toContain(allowed);
    expect(sent).toContain(visible);
    const effects = await host.snapshot(tx => listEffectRows(tx, { label: FACULTY_CRUISE_EFFECT_LABEL }));
    const written = await host.snapshot(tx => listLiveFactRows(tx, { types: [inquiryBacklogEntryType] }));
    const created = written.filter(row => !before.facts.some(([key]) => key === row.id) && row.id !== allowed);
    expect(created.map(row => row.data)).toMatchObject([{
      subjectIds: [visible], kind: 'revive_orphaned_knowledge', suggestedSmallBudget: 0.12,
    }]);
    expect(effects).toHaveLength(1);
    const denied = [held, hidden, gone, page, title, pending, watch, dismissed, concept, name, teaching, dependent];
    for (const key of denied) {
      expect(sent + JSON.stringify([created, effects])).not.toContain(key);
    }
    // MAN-581 旧议程仍在，但失去后台用途的唯一候选不能从旧键或重放重新进入巡航。
    await mutateFactAccess(db, visible, { purpose: ['storage', 'teaching'], bumpEpoch: true });
    const revoked = await scan();
    model.mockClear();
    expect(await host.snapshot(tx => faculty.scanEntropy(tx, now))).toEqual([]);
    await advance();
    await faculty.advance({ orchestratorRef: id('after-revocation') }, new AbortController().signal);
    expect(model).not.toHaveBeenCalled();
    expect(await scan()).toEqual(revoked);
  } finally {
    model.mockRestore();
  }
});

studioPgTest('MAN-573 多成因/不同成本/重复去重/硬预算裁决、MAN-524 上限、明确无动作与低收益跳过', async db => {
  const host = studioHost(db), id = (k: string) => stableId('man573-select', k);
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  const now = Date.UTC(2027, 6, 10, 2, 0, 0);
  const cloud = mockProviderSettings({ baseUrl: 'https://models.example.com/v1', apiKey: 'paid-key', model: 'm-573' });
  vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', JSON.stringify({
    [cloud.activeProviderId]: { model: cloud.model, inputPerMillion: 1, outputPerMillion: 2 },
  }));
  try {
    await openResearch(db, activity, companion).configure({
      requestId: 'man573-cfg-1', revision: 0, enabled: true, dailyBudgetUsd: 0.6, confirmPaidResearch: true,
    });
    const subjects = Array.from({ length: 10 }, (_, i) => id(`s-${i}`));
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const [i, sid] of subjects.entries()) {
        await seedStudioFact(tx, tick, sid, 'content.asset', { kind: 'concept', title: `专题${i}` }, [...GRANT]);
      }
      await seedStudioFact(tx, tick, id('existing-inq'), inquiryBacklogEntryType, {
        dedupKey: `existing-${subjects[9]}`, kind: 'reverify_stale_exam_spec', subjectIds: [subjects[9]!],
        rationale: '已有待审', suggestedSmallBudget: 0.1, attempts: 0, status: 'queued', inquiryVersion: 1,
      }, [...GRANT]);
    }));

    const multiDebts = [
      { dimension: 'stale_exam_specs' as const, subjectId: subjects[0]!, detail: '考纲过期', ageDays: 40, weight: 9 },
      { dimension: 'expired_local_overlays' as const, subjectId: subjects[1]!, detail: '口径冲突', ageDays: 24, weight: 6 },
      { dimension: 'disputed_playbooks' as const, subjectId: subjects[0]!, detail: '同主题重复债务', ageDays: 10, weight: 7 },
      { dimension: 'orphan_knowledge_nodes' as const, subjectId: subjects[2]!, detail: '孤点', ageDays: 10, weight: 3.5 },
      ...subjects.slice(3, 9).map((sid, i) => ({
        dimension: 'stale_verified_playbooks' as const, subjectId: sid, detail: `陈旧方法${i}`, ageDays: 65, weight: 5,
      })),
      { dimension: 'stale_exam_specs' as const, subjectId: subjects[9]!, detail: '同因已排队', ageDays: 30, weight: 8 },
    ];
    // Verify MAN-524 initial (8) & reduced (3) snapshot caps + same-subject dedup + pending kind skip.
    const selInit = selectDreamingCandidates({
      entropy: multiDebts,
      backlog: [{
        dedupKey: `existing-${subjects[9]}`, kind: 'reverify_stale_exam_spec',
        status: 'queued', subjectIds: [subjects[9]!],
      }],
      dismissedKeys: [], activeWatchKeys: [], heldIds: new Set(),
    });
    const selRed = selectDreamingCandidates({
      entropy: multiDebts, backlog: [], dismissedKeys: [], activeWatchKeys: [], heldIds: new Set(), reduced: true,
    });
    expect(selInit.candidates).toHaveLength(MAINTENANCE_SNAPSHOT_LIMITS.initial.concepts);
    expect(selRed.candidates).toHaveLength(MAINTENANCE_SNAPSHOT_LIMITS.reduced.concepts);
    expect(selInit.candidates.filter(c => c.subjectId === subjects[0])).toHaveLength(1);
    expect(selInit.candidates.find(c => c.subjectId === subjects[0])?.duplicateCount).toBe(1);
    expect(selInit.candidates.find(c => c.subjectId === subjects[9])?.allowedKinds)
      .not.toContain('reverify_stale_exam_spec');

    // Pure arbitration rejects inflated budget, unsupported kind, unauthorized subject & duplicate subject.
    const arb = arbitrateDreamingProposals({
      candidates: selInit.candidates,
      advisory: {
        inquiryProposals: [
          { kind: 'reverify_stale_exam_spec', subjectIds: [subjects[0]!], rationale: '核对考纲', suggestedSmallBudget: 5 },
          { kind: 'reverify_stale_exam_spec', subjectIds: [subjects[0]!], rationale: '重复', suggestedSmallBudget: 0.1 },
          { kind: 'free_exploration', subjectIds: [subjects[1]!], rationale: '错配类别', suggestedSmallBudget: 0.1 },
          { kind: 'revive_orphaned_knowledge', subjectIds: ['forged'], rationale: '越界ID', suggestedSmallBudget: 0.1 },
        ],
      },
      totalCapUsd: 0.25, singleCapUsd: 0.18, backlog: [], dismissedKeys: [], activeWatchKeys: [], heldIds: new Set(),
    });
    expect(arb.proposals).toHaveLength(1);
    expect(arb.proposals[0]).toMatchObject({ kind: 'reverify_stale_exam_spec', suggestedSmallBudget: 0.18 });
    expect(arb.allocatedBudgetUsd).toBe(0.18);
    // C2: empty advisory without noAction/skipReason is rejected as failed/invalid_advisory.
    expect(arbitrateDreamingProposals({
      candidates: selInit.candidates, advisory: { inquiryProposals: [] },
      totalCapUsd: 0.25, singleCapUsd: 0.18, backlog: [], dismissedKeys: [], activeWatchKeys: [], heldIds: new Set(),
    })).toMatchObject({ terminalState: 'failed', reason: 'invalid_advisory', proposals: [] });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => assistantJson({
      inquiryProposals: [
        { kind: 'reverify_stale_exam_spec', subjectIds: [subjects[0]!], rationale: '考纲', suggestedSmallBudget: 0.18 },
        {
          kind: 'reconcile_school_vs_official_rubric', subjectIds: [subjects[1]!],
          rationale: '口径核对', suggestedSmallBudget: 0.25,
        },
        { kind: 'revive_orphaned_knowledge', subjectIds: [subjects[2]!], rationale: '超预算', suggestedSmallBudget: 0.15 },
      ],
    }));
    const faculty = openFacultyOrchestrator({
      db, modules: [companion], now: () => now, loadProvider: async () => cloud,
    });
    try {
      const r1 = await faculty.runDreaming({ nowMs: now, cycleKey: 'c-multi', entropy: multiDebts });
      expect(r1).toMatchObject({ terminalState: 'proposed', proposedCount: 2, modelCalls: 1, replayed: false });
      // Hard cycle cap = 0.6 * 0.5 = 0.30 -> 0.18 + clamped 0.12 = 0.30; 3rd item dropped!
      expect(r1.allocatedBudgetUsd).toBeLessThanOrEqual(0.3);
      const created = await host.snapshot(tx => listLiveFactRows(tx, { types: [inquiryBacklogEntryType] }));
      const dreamRows = created.filter(
        r => String((r.data as { dedupKey?: string }).dedupKey).startsWith('dream-inquiry-'),
      );
      expect(dreamRows).toHaveLength(2);
      expect(dreamRows.map(r => (r.data as { kind: string }).kind).sort()).toEqual([
        'reconcile_school_vs_official_rubric', 'reverify_stale_exam_spec',
      ]);
      expect(dreamRows.some(r => (r.data as { suggestedSmallBudget: number }).suggestedSmallBudget !== 0.2)).toBe(true);

      // Replay with same cycleKey: 0 extra model calls, 0 double write, 0 double charge!
      const callsBeforeReplay = fetchSpy.mock.calls.length;
      const rReplay = await faculty.runDreaming({ nowMs: now, cycleKey: 'c-multi', entropy: multiDebts });
      expect(rReplay).toMatchObject({ terminalState: 'proposed', proposedCount: 2, modelCalls: 0, replayed: true });
      expect(fetchSpy).toHaveBeenCalledTimes(callsBeforeReplay);

      // Explicit no-op: zero empty proposals, zero follow-up jobs & C1: zero agent-strikes!
      const orphanDebt = [
        { dimension: 'orphan_knowledge_nodes' as const, subjectId: subjects[2]!, detail: '孤点', ageDays: 2, weight: 3 },
      ];
      fetchSpy.mockImplementationOnce(async () => assistantJson({
        inquiryProposals: [], noAction: true, skipReason: '当前无高收益项',
      }));
      const rNoop = await faculty.runDreaming({ nowMs: now + 60_000, cycleKey: 'c-noop', entropy: orphanDebt });
      expect(rNoop).toMatchObject({ terminalState: 'explicit_noop', proposedCount: 0, allocatedBudgetUsd: 0 });
      const strikesAfterNoop = await host.snapshot(tx => listEffectRows(tx, { label: 'agent-strikes-v1' }));
      expect(strikesAfterNoop).toHaveLength(0);
      const afterNoop = await host.snapshot(tx => listLiveFactRows(tx, { types: [inquiryBacklogEntryType] }));
      expect(afterNoop).toHaveLength(created.length);

      // Low-benefit all-skip: 0 model calls, terminalState = zero_benefit!
      const callsBeforeLow = fetchSpy.mock.calls.length;
      const lowDebt = [{
        dimension: 'unclustered_questions' as const, subjectId: 'question-corpus',
        detail: '低收益', ageDays: 1, weight: 1.5,
      }];
      const rLow = await faculty.runDreaming({ nowMs: now + 120_000, cycleKey: 'c-low', entropy: lowDebt });
      expect(rLow).toMatchObject({ terminalState: 'zero_benefit', proposedCount: 0, modelCalls: 0 });
      expect(fetchSpy).toHaveBeenCalledTimes(callsBeforeLow);

      // Two zero-effect outcomes (explicit_noop + zero_benefit) trip dreamingAdmission zero_effect_circuit -> 0 calls!
      const rCircuit = await faculty.runDreaming({ nowMs: now + 180_000, cycleKey: 'c-circuit', entropy: orphanDebt });
      expect(rCircuit).toMatchObject({ terminalState: 'skipped', reason: 'zero_effect_circuit', modelCalls: 0 });
      expect(fetchSpy).toHaveBeenCalledTimes(callsBeforeLow);
      const ledger = await host.snapshot(tx => listEffectRows(tx, { label: FACULTY_DREAMING_EFFECT_LABEL }));
      expect(ledger.map(r => (r.result as { terminalState: string }).terminalState)).toEqual(
        expect.arrayContaining(['proposed', 'explicit_noop', 'zero_benefit']),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

studioPgTest('MAN-573 未定价拦截、每日超限、暂停、并发恢复、用户撤权、中途取消、失败与 MAN-545 复验', async db => {
  const host = studioHost(db), id = (k: string) => stableId('man573-guards', k);
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  const care = openCarePause(db, companion);
  const now = Date.UTC(2027, 6, 11, 2, 0, 0);
  const s1 = id('s1'), s2 = id('s2'), s3 = id('s3'), sExt = id('s-ext');
  const unpricedCloud = mockProviderSettings({
    baseUrl: 'https://models.example.com/v1', apiKey: 'k', model: 'unpriced-model',
  });
  const pricedCloud = mockProviderSettings({
    baseUrl: 'https://models.example.com/v1', apiKey: 'k', model: 'priced-model',
  });
  vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', JSON.stringify({
    [pricedCloud.activeProviderId]: { model: pricedCloud.model, inputPerMillion: 1, outputPerMillion: 2 },
  }));
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const sid of [s1, s2, s3, sExt]) {
      await seedStudioFact(tx, tick, sid, 'content.asset', { kind: 'concept', title: sid }, [...GRANT]);
    }
  }));
  await openResearch(db, activity, companion).configure({
    requestId: 'man573-g-cfg', revision: 0, enabled: true, dailyBudgetUsd: 0.4, confirmPaidResearch: true,
  });

  const debtFor = (sid: string) => [
    { dimension: 'stale_exam_specs' as const, subjectId: sid, detail: '考纲核对', ageDays: 30, weight: 6 },
  ];
  let activeProvider = unpricedCloud;
  let extVerifyCount = 0;
  let extAllowCommit = true;
  const fakeGuard = {
    isExternalSource: (f: { ref: { id: string } }) => f.ref.id === sExt,
    isUncheckedError: () => false,
    readScope: () => ({
      read: async <T,>(fn: (tx: never, check: never) => Promise<T>) => fn(undefined as never, undefined as never),
    }),
    verifyFact: async () => {
      extVerifyCount += 1;
      if (!extAllowCommit && extVerifyCount >= 3) throw new Error('remote_revoked');
    },
  };
  const faculty = openFacultyOrchestrator({
    db, modules: [companion], now: () => now,
    loadProvider: async () => activeProvider,
    externalSourceGuard: fakeGuard as never,
  });

  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    // 1. Unpriced cloud model: conservatively blocked with 0 fetch calls!
    const rUnpriced = await faculty.runDreaming({ nowMs: now, cycleKey: 'g-unpriced', entropy: debtFor(s1) });
    expect(rUnpriced).toMatchObject({ terminalState: 'skipped', reason: 'unpriced_model', modelCalls: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. carePause blocks with 0 fetch calls!
    activeProvider = pricedCloud;
    await care.pause('pause', now);
    const rPaused = await faculty.runDreaming({ nowMs: now, cycleKey: 'g-paused', entropy: debtFor(s1) });
    expect(rPaused).toMatchObject({ terminalState: 'skipped', reason: 'care_paused', modelCalls: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    await care.resume();

    const propFor = (sid: string, rationale: string, suggestedSmallBudget = 0.1) => ({
      inquiryProposals: [{ kind: 'reverify_stale_exam_spec', subjectIds: [sid], rationale, suggestedSmallBudget }],
    });
    // 3. Mid-flight abort -> cancelled (0 proposals, 0 failure strike).
    const ac = new AbortController();
    fetchSpy.mockImplementationOnce(async () => {
      ac.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    const rAbort = await faculty.runDreaming({
      nowMs: now, cycleKey: 'g-abort', entropy: debtFor(s1), signal: ac.signal,
    });
    expect(rAbort).toMatchObject({ terminalState: 'cancelled', proposedCount: 0 });

    // 4. User revocation (memoryHold) mid-flight before commit -> cancelled (0 proposals, 0 failure strike).
    fetchSpy.mockImplementationOnce(async () => {
      await host.lockedTx(tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, id('hold-s1'), 'companion.memoryHold', { target: s1, held: true }, [...STORE])));
      return assistantJson(propFor(s1, '被撤权'));
    });
    const rRevoked = await faculty.runDreaming({ nowMs: now, cycleKey: 'g-revoke', entropy: debtFor(s1) });
    expect(rRevoked).toMatchObject({ terminalState: 'cancelled', reason: 'basis_revoked_or_stale', proposedCount: 0 });

    // 5. MAN-545 external source re-verified before model call AND before commit; commit-time remote denial cancels!
    extAllowCommit = false;
    fetchSpy.mockImplementationOnce(async () => assistantJson(propFor(sExt, '外源')));
    const rExtDenied = await faculty.runDreaming({ nowMs: now, cycleKey: 'g-ext', entropy: debtFor(sExt) });
    expect(rExtDenied).toMatchObject({
      terminalState: 'cancelled', reason: 'external_source_revoked', proposedCount: 0,
    });
    expect(extVerifyCount).toBeGreaterThanOrEqual(3);

    // 6. Concurrent execution + recovery on same cycleKey: 1 fetch call, 1 proposal, no double-pay/double-write!
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const callsBeforeConc = fetchSpy.mock.calls.length;
    fetchSpy.mockImplementationOnce(async () => {
      await gate;
      return assistantJson(propFor(s2, '并发', 0.12));
    });
    const pA = faculty.runDreaming({ nowMs: now, cycleKey: 'g-conc', entropy: debtFor(s2) });
    const pB = faculty.runDreaming({ nowMs: now, cycleKey: 'g-conc', entropy: debtFor(s2) });
    await new Promise(r => setTimeout(r, 40));
    release();
    const [resA, resB] = await Promise.all([pA, pB]);
    expect(fetchSpy.mock.calls.length - callsBeforeConc).toBe(1);
    expect([resA.terminalState, resB.terminalState]).toContain('proposed');
    // Second retry/recovery after completion replays with 0 model calls and 0 extra writes.
    const rRecover = await faculty.runDreaming({ nowMs: now, cycleKey: 'g-conc', entropy: debtFor(s2) });
    expect(rRecover).toMatchObject({ terminalState: 'proposed', proposedCount: 1, modelCalls: 0, replayed: true });
    expect(fetchSpy.mock.calls.length - callsBeforeConc).toBe(1);
    const allInq = await host.snapshot(tx => listLiveFactRows(tx, { types: [inquiryBacklogEntryType] }));
    expect(allInq.filter(r => (r.data as { subjectIds: string[] }).subjectIds.includes(s2))).toHaveLength(1);
    expect(allInq.filter(r => (r.data as { subjectIds: string[] }).subjectIds.includes(s1))).toHaveLength(0);
    expect(allInq.filter(r => (r.data as { subjectIds: string[] }).subjectIds.includes(sExt))).toHaveLength(0);

    // 6b. S5: concurrent dismissal shifts locked arbitration to an unverified subject -> cancelled/basis_stale!
    const sDriftA = id('s-drift-a'), sDriftB = id('s-drift-b');
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const sid of [sDriftA, sDriftB]) {
        await seedStudioFact(tx, tick, sid, 'content.asset', { kind: 'concept', title: sid }, [...GRANT]);
      }
    }));
    const driftDebts = [
      { dimension: 'stale_exam_specs' as const, subjectId: sDriftA, detail: 'A', ageDays: 30, weight: 8 },
      { dimension: 'stale_exam_specs' as const, subjectId: sDriftB, detail: 'B', ageDays: 20, weight: 6 },
    ];
    fetchSpy.mockImplementationOnce(async () => {
      await host.lockedTx(tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, id('dismiss-a'), blackboardEntryType, {
          kind: 'dismissal', summary: `dream-inquiry-reverify_stale_exam_spec-${sDriftA}`,
          cooldownUntilMs: now + 600_000,
        }, [...GRANT])));
      return assistantJson({
        inquiryProposals: [
          { kind: 'reverify_stale_exam_spec', subjectIds: [sDriftA], rationale: 'A', suggestedSmallBudget: 0.2 },
          { kind: 'reverify_stale_exam_spec', subjectIds: [sDriftB], rationale: 'B', suggestedSmallBudget: 0.2 },
        ],
      });
    });
    // Cycle cap = 0.4 * 0.5 = 0.20 -> initial chosen picks only A; concurrent dismissal shifts lock to unverified B.
    const rDrift = await faculty.runDreaming({
      nowMs: now + 30_000, cycleKey: 'g-s5-drift', entropy: driftDebts, dreamingBudgetUsd: 0.4,
    });
    expect(rDrift).toMatchObject({ terminalState: 'cancelled', reason: 'basis_stale', proposedCount: 0 });
    const afterDrift = await host.snapshot(tx => listLiveFactRows(tx, { types: [inquiryBacklogEntryType] }));
    expect(afterDrift.filter(r => (r.data as { subjectIds: string[] }).subjectIds.includes(sDriftB))).toHaveLength(0);

    // 7. Transport failure records failed:true (distinct from cancelled & skipped).
    fetchSpy.mockImplementationOnce(async () => new Response('down', { status: 503 }));
    const rFail = await faculty.runDreaming({ nowMs: now + 60_000, cycleKey: 'g-fail', entropy: debtFor(s3) });
    expect(rFail.terminalState).toBe('failed');
    const outcomeRows = await host.snapshot(tx => listLiveFactRows(tx, { types: [dreamingOutcomeType] }));
    const outcomes = outcomeRows[0] ? dreamingOutcomeState(outcomeRows[0].data).outcomes : [];
    expect(outcomes.filter(o => o.failed)).toHaveLength(1);

    // 8. Daily budget exhausted -> skipped with 0 fetch calls!
    const callsBeforeExhaust = fetchSpy.mock.calls.length;
    await openFacultyBudget(db, 0, () => now).reserve(350_000, false).catch(() => undefined);
    const rExhaust = await faculty.runDreaming({
      nowMs: now + 120_000, cycleKey: 'g-exhaust', entropy: debtFor(s3), dreamingBudgetUsd: 0.001,
    });
    expect(rExhaust).toMatchObject({ terminalState: 'skipped', reason: 'budget_exhausted', modelCalls: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(callsBeforeExhaust);

    // 9. C2: empty {} or { inquiryProposals: [] } without noAction/skipReason fails cleanly (not explicit_noop).
    for (const [idx, [k, raw]] of ([['c2-empty', {}], ['c2-arr', { inquiryProposals: [] }]] as const).entries()) {
      fetchSpy.mockImplementationOnce(async () => assistantJson(raw));
      const rBad = await faculty.runDreaming({
        nowMs: now + (idx + 1) * 3 * 24 * 3_600_000, cycleKey: k, entropy: debtFor(s3), dreamingBudgetUsd: 1,
      });
      expect(rBad).toMatchObject({ terminalState: 'failed', reason: 'invalid_advisory', proposedCount: 0 });
    }
    const dreamLedger = await host.snapshot(tx => listEffectRows(tx, { label: FACULTY_DREAMING_EFFECT_LABEL }));
    expect(dreamLedger.some(r => r.stepKey === 'c2-empty' || r.stepKey === 'c2-arr')).toBe(false);
  } finally {
    fetchSpy.mockRestore();
    vi.unstubAllEnvs();
  }
});
