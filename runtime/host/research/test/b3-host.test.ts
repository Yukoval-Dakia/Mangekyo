import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { factId, openDurableJobs, type Json } from '@mangekyo/kernel/host-api';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createPythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { prepareFirstTurnJit, studioJitCounter } from '../../knowledge/learner-context.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { studioHost, studioLearner, stableId } from '../../core/identity.ts';
import { readPlaybookRecall } from '../../knowledge/learner-context.ts';
import { openFacultyArtifacts, openFacultyDraftShelf } from '../faculty-artifacts.ts';
import { FACULTY_CHILD_JOB_KIND, openFacultyOrchestrator } from '../faculty-orchestrator.ts';
import { bindLiftCommand, runLiftRecompute } from '../playbook-lift-runner.ts';

const purpose = 'background-research';
const date = '2026-01-20T00:00:00.000Z';
const id = (key: string) => factId(stableId('b3-host', key));
const purposes = ['storage', 'teaching', purpose];
const hooks = { async onFactsChanged() {}, async onSlotChanged() {} };

it('runs Lift, expired Watch and matched mandate through the host and retains a failed-review draft', { timeout: 30_000 }, async ({ onTestFinished }) => {
  await withLearnerDatabase(studioLearner, async db => {
    const modules = await loadStudioTestModules('companion', 'learner', 'content');
    const [companion, learner, content] = modules;
    const host = studioHost(db);
    const { send, sendAs } = studioTestCommands(db, modules, 'b3-host', purpose);
    const write = factWriter(db, { learner: studioLearner, purpose });
    const source = id('raw');
    const anti = id('anti');
    const mandate = id('matched');
    const watch = id('watch');
    await write([{ kind: 'create', id: source, factType: 'activity.organizerNote', purpose: purposes,
      data: { title: '边界笔记', markdown: '两处边界需要分别检查。', source: null } }], 1);
    const sourceFact = await host.snapshot(tx => host.read(tx, purpose).fact(source, { mode: 'following' }));
    const ref = { id: source, rev: sourceFact.ref.rev, accessEpoch: sourceFact.accessEpoch };
    const create = (target: typeof anti, polarity: string) => send('learner.proposePlaybook', target, {
      id: target, data: { version: 1, strategyId: target, polarity, preconditions: ['区间题'], strategy_steps: ['画图'],
        counterexamples: ['漏边界'], exit_conditions: ['验算'], reflection: { rationale: '原始笔记', metric: '独立变式', evidence_refs: [ref] } },
    });
    await create(anti, 'anti_pattern');
    const worker = createPythonDeriverHost();
    onTestFinished(() => worker.close());
    const identity = { id: anti, version: 1, strategyId: anti, polarity: 'anti_pattern' as const };
    let armFacts: typeof sourceFact[] = [];
    const recompute = (negative: boolean, python = worker) => runLiftRecompute({
      db, learner: studioLearner, python, hooks, executeCommand: bindLiftCommand(db, studioLearner, learner, hooks),
      reopenEpisodes: async () => negative ? [{ exposure: ref, exposedAt: date, coExposureCount: 1, feedback: 'negative', attempts: [] }] : [],
      ...(negative ? {} : { reopenPairs: async () => {
        const at = (i: number) => ({ id: armFacts[i]!.ref.id, rev: armFacts[i]!.ref.rev, accessEpoch: armFacts[i]!.accessEpoch });
        return Array.from({ length: 8 }, (_, i) => ({
          intervention: at(3*i), deliveredAt: '2026-01-02T00:00:00.000Z', plannedAt: '2026-01-01T00:00:00.000Z',
          plannedBaselineItem: 'a', plannedPosttestItem: 'b', comparisonKey: 'bounds',
          baseline: { submission: at(3*i+1), occurredAt: '2026-01-01T00:00:00.000Z', score: 0, independent: true },
          posttest: { submission: at(3*i+2), occurredAt: '2026-01-05T00:00:00.000Z', score: 1, independent: true, novelty: 'transfer' as const },
        }));
      } }),
    }, identity, { asOf: date });
    const recall = (target: typeof anti) => host.snapshot(async tx => {
      const read = host.read(tx, 'teaching');
      return readPlaybookRecall(await read.fact(target, { mode: 'following' }), Date.parse(date),
        opened => read.fact(opened.id, { mode: 'following' }), tx);
    });
    expect(await recompute(true, { ...worker, async derive() { throw new Error('python transport error'); } }))
      .toMatchObject({ status: 'skipped', reason: 'derive_failed', detail: 'python transport error' });
    expect((await db.query("SELECT state FROM work WHERE slot_type='learner.interventionLift'")).rows)
      .toEqual([{ state: 'cancelled' }]);
    const confirmed = await recompute(true);
    expect(confirmed, JSON.stringify(confirmed)).toMatchObject({ status: 'applied', verdict: 'anti_verified' });
    expect(await recall(anti)).toMatchObject({ status: 'verified', antiPattern: true });
    await write(Array.from({ length: 24 }, (_, i) => ({
      kind: 'create' as const, id: id(`arm-${i}`), factType: 'activity.organizerNote', purpose: purposes, data: {},
    })), 2);
    armFacts = await host.snapshot(tx => Promise.all(Array.from({ length: 24 }, (_, i) =>
      host.read(tx, purpose).fact(id(`arm-${i}`), { mode: 'following' }))));
    const demoted = await recompute(false);
    expect(demoted, JSON.stringify(demoted)).toMatchObject({ status: 'applied', verdict: 'demoted' });
    expect(await recall(anti)).toBeUndefined();
    const pin = id('pin');
    await create(pin, 'effective');
    await send('learner.governPlaybook', 'pin', { id: pin, expectedRev: 1, action: { action: 'pin' } });
    await send('learner.governPlaybook', 'edit', { id: pin, expectedRev: 2, action: { action: 'edit', action_how: ['先查端点'] } });
    expect(await recall(pin)).toMatchObject({ status: 'candidate', pinned: true, steps: ['先查端点'] });
    const turn = id('turn');
    await write([{ kind: 'create', id: turn, factType: 'activity.studyTurn', purpose: purposes, data: {} }], 4);
    const settings = { activeProviderId: 'local', baseUrl: 'http://127.0.0.1:9901/v1', protocol: 'openai' as const, model: 'b3-test' };
    const jit = await prepareFirstTurnJit(db, studioLearner, turn, { workspaceRevision: 'w', accountRevision: 'a' } as never,
      settings, studioJitCounter([], settings)!, { maySend: () => true, authorize: async () => {} });
    expect(jit?.exposedPlaybooks).toContainEqual(expect.objectContaining({ ref: pin, text: '你的偏好：先查端点' }));

    for (const target of [...Array.from({ length: 13 }, (_, i) => id(`old-${i}`)), mandate])
      await send('companion.manageStandingDirective', target, { id: target, action: 'create',
        text: target === mandate ? '旧正文' : '旧嘱托',
        match: { kind: 'event_kinds', eventKinds: [target === mandate ? 'connector.delta' : 'unrelated'] },
      });
    await send('companion.manageStandingDirective', 'edit-mandate', { id: mandate, action: 'revise', expectedRev: 1, text: '复核区间边界' });
    let now = Date.parse(date);
    await sendAs('companion.upsertOrchestratorWatch', 'watch', {
      id: watch, dedupKey: 'bounds-due', trigger: { kind: 'on_timer' }, fireAtMs: now - 1_000,
      expiresAtMs: now + 60_000, rationale: '到期复核边界',
    }, 'companion');
    const packets: string[] = [];
    const provider = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      packets.push(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'b3-test', usage: { prompt_tokens: 100, completion_tokens: 25 }, choices: [{
        finish_reason: 'stop', message: { content: JSON.stringify({
          decisions: packets.length === 1 ? [] : [{ decision: 'Now', dedupKey: 'bounds-due', goal: '复核边界',
            scopeKey: 'textbook-bounds', targetKind: 'textbook_page', budgetUsd: 0.1, rationale: '已到期', mandateId: mandate }],
          inquiryProposals: [],
        }) },
      }] }));
    });
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => { provider.closeAllConnections(); provider.close(); vi.unstubAllEnvs(); });
    const address = provider.address() as { port: number };
    vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', JSON.stringify({ local: { model: 'b3-test', inputPerMillion: 0.5, outputPerMillion: 1 } }));
    const enabled = async () => true;
    const artifacts = openFacultyArtifacts(db, content, companion, hooks, enabled);
    const pageId = id('page');
    const page = { title: '区间边界', blocks: [], basis: [{ id: source, rev: ref.rev, epoch: ref.accessEpoch, type: sourceFact.type }] };
    const quiz = { kind: 'micro_canvas', id: 'quiz', markup: '<input type=radio>' };
    const view = { version: 2, id: 'demo', title: '教材演示', sections: [{ id: 's', nodes: [quiz] }] };
    const blocks = [{ id: 'lab', parentId: null, body: { kind: 'interaction', view } }];
    const rejected = await artifacts.reviewChildArtifact(
      { goal: page.title, scopeKey: 'bounds', cruiseKey: 'bounds', budgetUsd: 1 },
      { id: pageId, input: { page: { ...page, blocks } } },
      { runId: 'man96', signal: new AbortController().signal },
    );
    expect(rejected).toMatchObject({
      verdict: 'rework', findings: [{ severity: 'blocker', category: 'presentation_clarity', detail: expect.stringContaining('quiz') }],
    });
    expect(packets).toHaveLength(0);
    const review = vi.fn(async () => { throw new Error('review transport failed'); });
    const jobs = openDurableJobs(db, { learner: studioLearner, handlers: {
      [FACULTY_CHILD_JOB_KIND]: { lane: 'bg-staff-speculative', run: ctx => faculty.durableHandlers[FACULTY_CHILD_JOB_KIND]!.run(ctx) },
    } });
    const faculty = openFacultyOrchestrator({ db, modules, jobs, hooks, isResearchEnabled: enabled, cruiseBudgetUsd: 1,
      now: () => now, loadProvider: async () => ({
        activeProviderId: 'local', baseUrl: `http://127.0.0.1:${address.port}/v1`, model: 'b3-test', protocol: 'openai', reasoningEffort: 'low',
      } as never),
      ...artifacts, childExecutor: async () => ({
        summary: page.title, wroteFactRefs: [], draft: { id: pageId, input: { id: pageId, page } as Record<string, Json> },
      }),
      reviewChildArtifact: review,
    });
    const wake = vi.fn(async () => ({}));
    await expect(faculty.wakeOnEvent({ workflow: { signalWithStart: wake } } as never, 'b3-host', id('matched-wake'),
      { kind: 'connector.delta', summary: '新的区间笔记' })).resolves.toBe(true);
    const signalArgs = (wake.mock.calls as unknown as [string, { signalArgs: [string, { directiveIds: string[] }] }][])
      [0]![1].signalArgs;
    expect(signalArgs[1].directiveIds).toEqual([mandate]);
    const request = { orchestratorRef: await faculty.requestOrchestratorRef(), wakeHint: signalArgs[1] };
    const signal = new AbortController().signal;
    const status = async (fact: typeof watch) => host.snapshot(async tx => (await host.read(tx, purpose).fact(fact, { mode: 'following' })).value);
    const advance = (key: string) => faculty.advance({ ...request, wakeRef: id(key) }, signal);
    await advance('empty');
    expect(await status(watch)).toMatchObject({ status: 'pending' });
    const outcome = await advance('matched-wake');
    expect(outcome, JSON.stringify((await db.query('SELECT state,result FROM effects')).rows)).toMatchObject({ status: 'advanced' });
    now += 1_100;
    await advance('matched-wake');
    now += 300_000;
    await advance('matched-wake');
    expect(packets).toHaveLength(2);
    expect(packets[1]).toContain('复核区间边界');
    expect(packets[1]).not.toContain('旧嘱托');
    expect(await status(watch)).toMatchObject({ status: 'fired' });
    const [job] = await jobs.list({ kind: FACULTY_CHILD_JOB_KIND });
    await jobs.executeByExecutionRef(job!.executionRef!, { signal });
    expect(review).toHaveBeenCalledTimes(1);
    expect(await status(mandate)).toMatchObject({ lastFiredAt: new Date(now).toISOString(), fireCount: 1 });
    const shelf = openFacultyDraftShelf(db, jobs);
    const { drafts: [draft] } = await shelf.list();
    expect(await shelf.read(draft!.id)).toMatchObject({ status: '已有草稿，待复查', page: { title: page.title } });
    expect(await shelf.retry(draft!.id, { requestId: 'retry-failed-review' })).toMatchObject({ kind: FACULTY_CHILD_JOB_KIND });
    await write([{ kind: 'retract', id: source, expectedRev: ref.rev }], 3);
    await expect(shelf.read(draft!.id)).rejects.toMatchObject({ status: 404 });
    expect(await recall(pin)).toBeUndefined();
  }, { postgres: false });
});
