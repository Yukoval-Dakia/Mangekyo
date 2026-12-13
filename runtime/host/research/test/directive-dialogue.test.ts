import { expect, it, vi } from 'vitest';
import { acknowledgeStartedWork, factId, listLiveFactRows, newUlid, readWork, relayPending } from '@mangekyo/kernel/host-api';
import { defaultStored, flatten } from '@mangekyo/executor-llm-transport/settings';
import * as authoring from '@mangekyo/teaching/authoring-shared';
import { responseFrame, toolCall } from '../../../../executors/teaching/test/chat.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { createHostCoreHttp } from '../../companion/http.ts';
import { getSession, openStudio } from '../../companion/sessions.ts';
import { prepareSessionEvents } from '../../companion/stream.ts';
import { teach } from '../../companion/teach.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { closeServer, freePort, listenLoopback, startMockServer, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { learningToolsMethod, studioHost, studioLearner } from '../../core/identity.ts';
import { openFacultyOrchestrator, openStandingMandates, standingDirectiveType } from '../faculty-orchestrator.ts';
import { facultyWakeSlot, openResearch, readFacultyAttempt } from '../research.ts';
import { createResearchRoutePack, type ResearchRouteDeps } from '../routes.ts';

const tool = 'propose_standing_directive';
const match = { kind: 'concept_mistake', domain: '受力分析' };
const question = '以后每次受力分析出错都帮我复核符号';
const purpose = 'background-research';

it('MAN-245 起草零授权 → 本人 HTTP 确认 → 已授权错题唤醒 → 执行计数与撤回', { timeout: 40_000 }, async ({ onTestFinished }) => {
  await withLearnerDatabase(studioLearner, async db => {
    const modules = await loadStudioTestModules('activity', 'companion');
    const [activity, companion] = modules;
    const host = studioHost(db);
    const care = openCarePause(db, companion);
    const research = openResearch(db, activity, companion, undefined, undefined, care);
    const mandates = openStandingMandates(db, companion);
    const pack = createResearchRoutePack({
      db, research, mandates, retention: {} as ResearchRouteDeps['retention'],
      retentionComparison: {} as ResearchRouteDeps['retentionComparison'], transparency: {} as ResearchRouteDeps['transparency'],
    });
    const port = await freePort();
    const server = createHostCoreHttp({ port, routePacks: [pack] });
    await listenLoopback(server, port);
    onTestFinished(() => closeServer(server));
    const api = studioJsonApi<{ undo_token: string }>(`http://127.0.0.1:${port}`);
    let sequence = 0;
    const post = (body: object) => api('POST', '/api/research/standing-directives', {
      ...body, requestId: 'man245-' + ++sequence, deletionWatermark: '0',
    });
    const config = openStudioTestConfig('man245-');
    onTestFinished(() => config.close());
    const catalogs: boolean[] = [];
    const model = await startMockServer((_req, res, raw) => {
      const { messages, tools, stream } = JSON.parse(raw);
      if (!stream) {
        res.end(JSON.stringify({ choices: [{ message: { content: '{"title":"受力分析"}' } }] }));
        return;
      }
      const available = Boolean(tools?.some((d: { function: { name: string } }) => d.function.name === tool));
      catalogs.push(available);
      const propose = available && messages.at(-1)?.role !== 'tool';
      const delta = propose ? { tool_calls: [{ index: 0, ...toolCall('draft', tool, { ...match, text: '复核符号' }) }] }
        : { content: '请看下面的草案。' };
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(responseFrame(delta, 'test-model', propose ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
    });
    onTestFinished(() => model.close());
    const accountRevision = 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7';
    const settings = mockProviderSettings({ baseUrl: model.origin, model: 'test-model', credentialRevision: accountRevision });
    const { activeProviderId: providerId, baseUrl, protocol, reasoningEffort } = settings;
    const route = { providerId, baseUrl, protocol, reasoningEffort, accountRevision, model: settings.model };
    config.writeSettings({ version: 2, ...settings });
    config.writeAccess({ version: 1, routes: {
      [providerId]: { enabled: true, baseUrl, protocol, credentialRevision: accountRevision, revision: 'grant-1' },
    } });
    const studio = await openStudio(db, activity);
    await prepareSessionEvents(db);
    const chat = async () => {
      const { id } = await studio.start('companion', 'man245-chat-' + ++sequence, question, undefined, undefined, route);
      await relayPending(db, async (_, intent) => {
        const ref = await acknowledgeStartedWork(db, intent, { deriver: learningToolsMethod });
        await teach(db, ref!, undefined, undefined, undefined, care);
      }, { deriver: learningToolsMethod });
      const session = await getSession(db, id);
      const draft = session.turns[0]?.standingDirectiveDraft;
      return { sessionId: id, turnId: id, draftId: draft && 'draftId' in draft ? draft.draftId : undefined, draft };
    };
    const first = await chat();
    expect(catalogs).toContain(true);
    expect(first.draft).toMatchObject({ match, text: expect.stringContaining('复核符号') });
    const facts = () => host.snapshot(tx => listLiveFactRows(tx, { types: [standingDirectiveType] }));
    expect(await facts()).toEqual([]);
    expect(await host.snapshot(tx => listLiveFactRows(tx, { types: ['activity.studyTurn'], purposes: [purpose] }))).toEqual([]);
    expect((await post({ action: 'create', text: '跳过确认', match })).status).toBe(400);
    expect((await post({ ...first, action: 'dismiss' })).status).toBe(200);
    expect((await post({ ...first, action: 'create' })).status).toBe(409);
    expect((await getSession(db, first.sessionId)).turns[0]?.standingDirectiveDraft).toBeUndefined();
    const expired = await chat();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_001);
    try {
      expect((await getSession(db, expired.sessionId)).turns[0]?.standingDirectiveDraft).toBeUndefined();
      expect((await post({ ...expired, action: 'create' })).status).toBe(409);
      expect(await facts()).toEqual([]);
    } finally { clock.mockRestore(); }
    const second = await chat();
    await care.pause('man245-pause');
    expect((await post({ ...second, action: 'create' })).status).toBe(409);
    expect((await chat()).draft).toBeUndefined();
    expect(catalogs.at(-1)).toBe(false);
    await care.resume();
    const created = await post({ ...second, action: 'create', text: '伪造', match: { kind: 'any_delta' } });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.undo_token).toBeTruthy();
    expect((await mandates.read())[0]?.directive).toMatchObject({ match, text: first.draft?.text });
    expect((await post({ ...second, action: 'create' })).status).toBe(409);
    expect((await post({ action: 'undo', undo_token: created.body.undo_token })).status).toBe(200);
    expect(await mandates.read()).toEqual([]);
    const third = await chat();
    const responses = await Promise.all([post({ ...third, action: 'create' }), post({ ...third, action: 'create' })]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await facts()).toHaveLength(1);
    const [row] = await mandates.read();
    expect(row?.directive).toMatchObject({ match, fireCount: 0, status: 'active' });
    const mandateId = row!.id;
    const fact = await host.snapshot(tx => host.read(tx, purpose).fact(mandateId, { mode: 'following' }));
    expect(fact.purpose).toEqual(expect.arrayContaining(['storage', purpose]));
    await research.reconcile();
    const workbook = openWorkbook(db, activity, { onResearchFactsChanged: research.workbookChanged });
    const paper = await workbook.save({
      requestId: 'man245-paper', title: '力学', questions: [{ kind: 'exact', prompt: '受力分析：合力方向？', answers: ['向上'] }],
    });
    const submitted = await workbook.submit(paper.id, { requestId: 'man245-wrong', answers: { q1: '向下' } });
    const attempt = factId(submitted.attempts[0]!.id);
    const event = () => host.snapshot(tx => readFacultyAttempt(tx, attempt));
    expect(await event()).toBeUndefined();
    await research.allow(paper.id, attempt, { requestId: 'man245-allow', revision: 1, allowed: true });
    const pending: string[] = [];
    await relayPending(db, async ref => {
      const work = await readWork(db, ref);
      if (work?.slotType === facultyWakeSlot) pending.push(work.slotKey);
    });
    expect(pending).toEqual(['workbook.attempt:' + attempt]);
    const schedule = vi.fn(async () => true);
    const faculty = openFacultyOrchestrator({ db, modules, flywheel: { schedule }, loadProvider: async () => flatten(defaultStored()) });
    const skill = vi.spyOn(authoring, 'runBackgroundSkill').mockResolvedValue({
      usage: { model: 'offline', durationMs: 1 },
      output: { decisions: [{
        decision: 'Now', dedupKey: 'sign', goal: '复核符号', scopeKey: 'mechanics', budgetUsd: 0.1,
        rationale: '受力分析错题', mandateId, entrypoint: 'playbook-distiller',
      }], inquiryProposals: [] },
    });
    onTestFinished(() => skill.mockRestore());
    const wake = vi.fn(async () => ({}));
    const wakeRef = newUlid();
    const client = { workflow: { signalWithStart: wake } } as never;
    const trigger = async () => faculty.wakeOnEvent(client, 'man245', wakeRef, (await event())!);
    await care.pause('man245-held');
    expect(await trigger()).toBe(false);
    const check = () => faculty.advance({ orchestratorRef: faculty.requestOrchestratorRef() }, new AbortController().signal);
    expect(await check()).toMatchObject({ status: 'waiting' });
    expect(skill).not.toHaveBeenCalled();
    await care.resume();
    expect(await trigger()).toBe(true);
    const signal = wake.mock.calls[0] as unknown as [string, { signalArgs: [string, { directiveIds: string[] }] }];
    const wakeHint = signal[1].signalArgs[1];
    expect(wakeHint.directiveIds).toEqual([mandateId]);
    expect(JSON.stringify(wakeHint)).not.toContain('受力分析');
    await faculty.advance({ orchestratorRef: faculty.requestOrchestratorRef(), wakeRef, wakeHint }, new AbortController().signal);
    expect(skill).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      mandates: [expect.objectContaining({ id: mandateId, text: third.draft?.text })],
    }), expect.anything());
    expect(schedule).toHaveBeenCalledOnce();
    expect((await mandates.read())[0]?.directive.fireCount).toBe(1);
    const manage = async (action: string) => post({ action, id: mandateId, expectedRev: (await mandates.read())[0]!.rev });
    expect((await manage('mark_fired')).status).toBe(400);
    expect((await manage('pause')).status).toBe(200);
    expect(await trigger()).toBe(false);
    expect((await manage('resume')).status).toBe(200);
    const cancelled = await manage('cancel');
    expect(await trigger()).toBe(false);
    expect(await mandates.read()).toEqual([]);
    expect((await post({ action: 'undo', undo_token: cancelled.body.undo_token })).status).toBe(200);
    expect((await mandates.read())[0]?.directive).toMatchObject({ fireCount: 1, status: 'active' });
    await research.allow(paper.id, attempt, { requestId: 'man245-revoke', revision: 2, allowed: false });
    expect(await event()).toBeUndefined();
  }, { postgres: Boolean(testDatabaseUrl) });
});
