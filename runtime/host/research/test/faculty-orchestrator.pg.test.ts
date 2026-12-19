import { expect, vi } from 'vitest';
import { listEffectRows, listLiveFactRows } from '@mangekyo/kernel/host-api';
import { inquiryBacklogEntryType } from '@mangekyo/module-companion/views/inquiry-backlog';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { stableId, studioHost } from '../../core/identity.ts';
import { FACULTY_CRUISE_EFFECT_LABEL, openFacultyOrchestrator } from '../faculty-orchestrator.ts';

studioPgTest('MAN-675 巡航隔离仅存储、暂缓和撤回的依据，跳过轮零写入', async db => {
  const host = studioHost(db), id = (key: string) => stableId('man675-cruise', key);
  const grant = ['storage', 'background-research'], storage = ['storage'];
  const visible = id('visible'), held = id('held'), hidden = id('hidden'), gone = id('gone');
  const concept = id('concept'), name = id('name');
  const page = id('page'), title = '私密教材标题', watch = id('watch'), dismissed = id('dismissed');
  const inquiry = (key: string, subject: string) => ({
    dedupKey: key, kind: 'free_exploration', subjectIds: [subject], rationale: key,
    suggestedSmallBudget: 1, attempts: 0, status: 'queued', inquiryVersion: 1,
  });
  const now = Date.now(), pending = id('pending');
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, visible, 'content.asset', { kind: 'concept', title: '可见' }, grant);
    await seedStudioFact(tx, tick, concept, 'content.asset', { kind: 'concept', title: '仅存储' }, storage);
    await seedStudioFact(tx, tick, name, 'companion.knowledgeName', {}, grant);
    await seedStudioFact(tx, tick, id('edge'), 'content.knowledgeEdge', {
      from: { sourceUse: { id: visible } }, to: { sourceUse: { id: concept } },
    }, storage);
    await seedStudioFact(tx, tick, gone, 'companion.knowledgeName', {}, grant);
    await seedStudioFact(tx, tick, page, 'content.textbookPage', { title, text: 'x'.repeat(66000) }, storage);
    const source = id('source');
    await seedStudioFact(tx, tick, source, 'activity.organizerNote', {}, grant);
    for (const key of [held, hidden, id('peer')]) {
      await seedStudioFact(tx, tick, key, 'learner.playbook', {
        version: 1, strategyId: key, preconditions: ['a'], action_how: ['b'],
        counterexamples: [], exit_conditions: ['c'],
        reflection: { rationale: 'r', metric: 'm', evidence_refs: [{ id: source, rev: 1, accessEpoch: '0' }] },
        dedup_meta: { origin: 'system_distilled', conflictsWith: key === id('peer') ? [held, hidden] : [id('peer')] },
      }, key === hidden ? storage : grant);
    }
    for (const key of [held, watch, pending, dismissed, name]) {
      await seedStudioFact(tx, tick, id('hold' + key), 'companion.memoryHold', { target: key, held: true }, storage);
    }
    for (const key of [held, hidden, gone, page]) {
      await seedStudioFact(tx, tick, id('todo' + key), inquiryBacklogEntryType, inquiry('todo-' + key, key), grant);
    }
    await seedStudioFact(tx, tick, id('legacy'), inquiryBacklogEntryType,
      inquiry('dream-lint-orphan_page-' + held, visible), grant);
    await seedStudioFact(tx, tick, id('timer'), 'companion.orchestratorWatch', {
      dedupKey: 'dream-lint-coverage_gap-' + page, status: 'pending', trigger: { kind: 'on_timer' },
      rationale: 'revisit', fireAtMs: now - 100, expiresAtMs: now + 60000,
    }, grant);
    await seedStudioFact(tx, tick, id('cooldown'), blackboardEntryType, {
      kind: 'dismissal', summary: 'dream-lint-coverage_gap-' + gone, cooldownUntilMs: now + 60000,
    }, grant);
    await seedStudioFact(tx, tick, pending, inquiryBacklogEntryType, inquiry(pending, visible), grant);
    await seedStudioFact(tx, tick, watch, 'companion.orchestratorWatch', {
      dedupKey: watch, status: 'pending', trigger: { kind: 'on_timer' }, rationale: watch,
      fireAtMs: now - 100, expiresAtMs: now + 60000,
    }, grant);
    await seedStudioFact(tx, tick, dismissed, blackboardEntryType, {
      kind: 'dismissal', summary: dismissed, cooldownUntilMs: now + 60000,
    }, grant);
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
    seedStudioFact(tx, tick, allowed, inquiryBacklogEntryType, inquiry(allowed, visible), grant)));
  const model = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    choices: [{ finish_reason: 'stop', message: {
      role: 'assistant', content: JSON.stringify({ decisions: [], inquiryProposals: [], skipReason: 'skip' }),
    } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }));
  try {
    await advance();
    const sent = model.mock.calls.map(([, options]) => String(options?.body)).join('');
    expect(sent).toContain(allowed);
    expect(sent).toContain(visible);
    const effects = await host.snapshot(tx => listEffectRows(tx, { label: FACULTY_CRUISE_EFFECT_LABEL }));
    const written = await host.snapshot(tx => listLiveFactRows(tx, { types: [inquiryBacklogEntryType] }));
    const created = written.filter(row => !before.facts.some(([key]) => key === row.id) && row.id !== allowed);
    expect(created.map(row => row.data)).toMatchObject([{ subjectIds: [visible] }]);
    expect(effects).toHaveLength(1);
    for (const key of [held, hidden, gone, page, title, pending, watch, dismissed, concept, name]) {
      expect(sent + JSON.stringify([created, effects])).not.toContain(key);
    }
  } finally {
    model.mockRestore();
  }
});
