import { expect, it, vi } from 'vitest';
import {
  acknowledgeStartedWork, factId, finishWork, listLiveFactRows, newUlid, readWork, relayPending,
  type Revision, type WorkRef,
} from '@mangekyo/kernel/host-api';
import { defaultStored, flatten } from '@mangekyo/executor-llm-transport/settings';
import * as authoring from '@mangekyo/teaching/authoring-shared';
import { responseFrame, toolCall } from '../../../../executors/teaching/test/chat.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { openWorkbookAssessment, workbookAssessmentSlot } from '../../classroom-workbook/workbook-assessment.ts';
import { createHostCoreHttp } from '../../companion/http.ts';
import { getSession, openStudio } from '../../companion/sessions.ts';
import { prepareSessionEvents } from '../../companion/stream.ts';
import { teach } from '../../companion/teach.ts';
import { readVerificationContext, readyVerification, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { closeServer, freePort, listenLoopback, startMockServer, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess, questionAssessmentContract, simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioFactEpoch, studioTestCommands } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { learningToolsMethod, stableId, studioHost, studioLearner } from '../../core/identity.ts';
import {
  matchStandingDirectives, openFacultyOrchestrator, openStandingMandates, standingDirectiveType,
} from '../faculty-orchestrator.ts';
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
    expect(pending.filter(key => !key.startsWith('settings:'))).toEqual(['workbook.attempt:' + attempt]);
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
    const check = async () => faculty.advance({ orchestratorRef: await faculty.requestOrchestratorRef() }, new AbortController().signal);
    expect(await check()).toMatchObject({ status: 'waiting' });
    expect(skill).not.toHaveBeenCalled();
    await care.resume();
    expect(await trigger()).toBe(true);
    const signal = wake.mock.calls[0] as unknown as [string, { signalArgs: [string, { directiveIds: string[] }] }];
    const wakeHint = signal[1].signalArgs[1];
    expect(wakeHint.directiveIds).toEqual([mandateId]);
    expect(JSON.stringify(wakeHint)).not.toContain('受力分析');
    await faculty.advance({ orchestratorRef: await faculty.requestOrchestratorRef(), wakeRef, wakeHint }, new AbortController().signal);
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

it('MAN-245 题库正式评阅判错后（先授权后评阅 & 先评阅后授权）均能匹配错题嘱托并唤醒教研', { timeout: 30_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, companion, content] = await loadStudioTestModules('activity', 'companion', 'content');
    const host = studioHost(db);
    const care = openCarePause(db, companion);
    const research = openResearch(db, activity, companion, undefined, undefined, care);
    await research.reconcile();
    const assessment = openWorkbookAssessment(db, { onCompleted: research.assessmentCompleted });
    const workbook = openWorkbook(db, activity, { assessment, onResearchFactsChanged: research.workbookChanged });
    const { send } = studioTestCommands(db, [activity, companion, content], 'man245-bank', 'storage');
    const mandateId = factId(stableId('man245-bank-mandate'));
    const paperMandateId = factId(stableId('man245-bank-paper-mandate'));
    await send('companion.manageStandingDirective', 'mandate', {
      action: 'create', id: mandateId, text: '受力分析错题复核', match,
    }, 'background-research');
    await send('companion.manageStandingDirective', 'paper-mandate', {
      action: 'create', id: paperMandateId, text: '交卷后整理受力分析', match: { kind: 'paper_returned', domain: '受力分析' },
    }, 'background-research');
    const qid = factId(stableId('man245-bank-q'));
    await send('content.saveQuestion', 'bank-q', {
      id: qid, purpose: 'teaching',
      asset: { ...simpleQuestionAsset('受力分析', '受力分析：斜面物块加速度？'), ...questionAssessmentContract('5') },
    }, 'teaching');
    const { tick, recheck } = await readVerificationContext(db, studioLearner, qid);
    const ref = { id: qid, rev: 1 as Revision, accessEpoch: await studioFactEpoch(db)(qid), recheck };
    await seedVerification(db, studioLearner, ref, tick, 'content/question-verification', readyVerification(ref, '5'), true);
    const bank = await host.lockedTx(tx => workbook.issueBank(tx, {
      requestId: 'man245-bank-paper',
      draft: { title: '力学题库卷', questions: [{ sourceQuestionRef: { id: qid, rev: 1 as Revision } }] },
    }));
    const drain = async () => {
      const wakes: string[] = [];
      const grades: WorkRef[] = [];
      await relayPending(db, async (workRef, intent) => {
        const work = await readWork(db, workRef);
        if (work?.slotType === facultyWakeSlot) {
          wakes.push(work.slotKey);
          await acknowledgeStartedWork(db, intent);
          await finishWork(db, workRef);
        } else if (work?.slotType === workbookAssessmentSlot) {
          const started = await acknowledgeStartedWork(db, intent);
          if (started) grades.push(started);
        }
      });
      return { wakes, grades };
    };
    const directives = await openStandingMandates(db, companion).read();
    // 路径 1：提交时已带教研用途，评阅前仅命中交卷嘱托；正式评阅生效时只投递 on_attempt_assessed，仅命中错题嘱托不重复触发交卷嘱托。
    const firstSub = await workbook.submit(bank.id, { requestId: 'man245-bank-a1', answers: { q1: '9' } });
    const a1 = factId(firstSub.attempts[0]!.id);
    const fullPurposes = ['storage', 'workbook-assessment', purpose];
    await mutateFactAccess(db, a1, { purpose: fullPurposes });
    await db.query('UPDATE fact_revs SET purpose=$1 WHERE learner_id=$2 AND fact_id=$3', [fullPurposes, studioLearner, a1]);
    const beforeGrade = await host.snapshot(tx => readFacultyAttempt(tx, a1));
    expect(beforeGrade).toMatchObject({ kind: 'workbook.attempt' });
    expect(beforeGrade?.mistakes).toBeUndefined();
    expect(matchStandingDirectives(directives, beforeGrade!).map(r => r.directiveId)).toEqual([paperMandateId]);
    const batch1 = await drain();
    expect(batch1.grades).toHaveLength(1);
    await assessment.execute(batch1.grades[0]!);
    const afterGrade = await drain();
    expect(afterGrade.wakes).toContain('on_attempt_assessed:' + a1);
    expect(afterGrade.wakes).not.toContain('workbook.attempt:' + a1);
    const ev1 = await host.snapshot(tx => readFacultyAttempt(tx, a1, 'on_attempt_assessed'));
    expect(ev1?.mistakes).toContain('受力分析');
    expect(matchStandingDirectives(directives, ev1!).map(r => r.directiveId)).toEqual([mandateId]);
    // 即使最初的 workbook.attempt 唤醒延迟到正式评阅完成后才被转发，也只匹配交卷嘱托，不会与 on_attempt_assessed 重复触发错题嘱托。
    const delayedAttempt = await host.snapshot(tx => readFacultyAttempt(tx, a1, 'workbook.attempt'));
    expect(delayedAttempt?.mistakes).toBeUndefined();
    expect(matchStandingDirectives(directives, delayedAttempt!).map(r => r.directiveId)).toEqual([paperMandateId]);
    // 路径 2：先完成正式评阅再授权教研 -> 未授权时不唤醒；授权后按交卷与评阅拆投两类不重叠事件，各触发一次。
    const secondSub = await workbook.submit(bank.id, { requestId: 'man245-bank-a2', answers: { q1: '8' } });
    const a2 = factId(secondSub.attempts[0]!.id);
    const batch2 = await drain();
    expect(batch2.wakes).not.toContain('workbook.attempt:' + a2);
    expect(batch2.grades).toHaveLength(1);
    await assessment.execute(batch2.grades[0]!);
    expect((await drain()).wakes).toEqual([]);
    await research.allow(bank.id, a2, { requestId: 'man245-bank-allow2', revision: 1, allowed: true });
    const allowWakes = (await drain()).wakes;
    expect(allowWakes).toEqual(expect.arrayContaining(['workbook.attempt:' + a2, 'on_attempt_assessed:' + a2]));
    const ev2Attempt = await host.snapshot(tx => readFacultyAttempt(tx, a2, 'workbook.attempt'));
    expect(ev2Attempt?.mistakes).toBeUndefined();
    expect(matchStandingDirectives(directives, ev2Attempt!).map(r => r.directiveId)).toEqual([paperMandateId]);
    const ev2Assessed = await host.snapshot(tx => readFacultyAttempt(tx, a2, 'on_attempt_assessed'));
    expect(ev2Assessed?.mistakes).toContain('受力分析');
    expect(matchStandingDirectives(directives, ev2Assessed!).map(r => r.directiveId)).toEqual([mandateId]);
  }, { postgres: false });
});
