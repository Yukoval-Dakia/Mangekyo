import { afterAll, expect, vi } from 'vitest';
import {
  acknowledgeStartedWork, createAgentCheckpointStore, factId, listFactIds, listWorkRows, readWork, relayPending,
  type Db, type Revision,
} from '@mangekyo/kernel/host-api';
import { activePacks as catalog, gradingParameters } from '@mangekyo/teaching/packs';
import { workbookAssessmentPurpose, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { bindQuestionAssessment } from '@mangekyo/module-content/views/assessment';
import { bodyOf, chatReply, responseFrame, sseResponse, toolCall } from '../../../../../executors/teaching/test/chat.ts';
import { createDefaultWorkbookAssessmentHost, openWorkbookAssessment, workbookAssessmentSlot }
  from '../../../classroom-workbook/workbook-assessment.ts';
import { openWorkbook } from '../../../classroom-workbook/workbook.ts';
import { currentPrompt } from '../../../companion/interactions.ts';
import { getSession, openStudio } from '../../../companion/sessions.ts';
import { prepareSessionEvents } from '../../../companion/stream.ts';
import { teach } from '../../../companion/teach.ts';
import { openStudioTestConfig } from '../../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact, simpleQuestionAsset, studioPgTest } from '../../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../../companion/test/modules.ts';
import { openCarePause } from '../../../core/care-pause.ts';
import { stableId, studioHost, studioLearner } from '../../../core/identity.ts';
import { verifyPackReview } from './pack-review.ts';
import { dispatchPackHooks, hookSlot, onLearningChanges } from '../../event-hooks.ts';

type Example = {
  id: string; skill: string; template: string; slotId: string; answer: string | { kind: 'selection'; ids: string[] }; preset: string;
  prompt: string; unit: string | null; miss: string; check: string; calculator: boolean;
  event: 'attempt.submitted' | 'source.ingested';
};

const baseUrl = 'http://127.0.0.1:9/v1';
const model = 'm-context';
const slots = (slotId: string, kind: string) => [{ slotId, schemaVersion: '1', fields: [{ path: '', kind }] }];

export function exercisePack(example: Example) {
  afterAll(() => vi.unstubAllEnvs());
  for (const [name, run] of [
    ['read_skill 与 ask_learner 挂起和回复', interact],
    ['assess_formal 本地命中与阅卷升格', grade],
    ['事件冷却、关怀与考前静音', hooks],
  ] as const) {
    studioPgTest('MAN-304 ' + example.id + ' ' + name, async db => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
      const config = openStudioTestConfig('man304-builtin-');
      try {
        config.writeSettings({ version: 2, activeProviderId: 'default', mcpServers: [], providers: [{
          id: 'default', label: '伴学', apiKey: '', credentialRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7',
          baseUrl, protocol: 'openai', model, reasoningEffort: 'high',
        }] });
        expect(catalog.packs.map(p => p.id)).toEqual([example.id]);
        await run(db, example);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
        config.close();
      }
    });
  }
}

async function interact(db: Db, { id, skill, template, slotId, answer, calculator }: Example) {
  const [activity] = await loadStudioTestModules('activity');
  await prepareSessionEvents(db);
  const sessions = await openStudio(db, activity);
  const server = await startStudioHttp(db, {}, { sessions });
  const api = studioJsonApi<{ id: string }>(server.origin);
  const name = id + '-' + skill;
  const promptMkx = '@pack/' + id + '/' + template;
  const kind = typeof answer === 'string' ? 'text' : 'structured';
  const calls = [
    toolCall('read', 'read_skill', { name }),
    toolCall('ask', 'ask_learner', { promptMkx, slots: slots(slotId, kind), fallback: '请作答', intent: 'micro_check' }),
  ];
  const fetch = globalThis.fetch;
  const requests: ReturnType<typeof bodyOf>[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).startsWith(baseUrl)) return fetch(url, init);
    requests.push(bodyOf(init));
    const call = calls.shift();
    const frame = call ? responseFrame({ tool_calls: [{ index: 0, ...call }] }, model, 'tool_calls')
      : responseFrame({ content: '请说说你的依据。' }, model, 'stop');
    return sseResponse(frame + 'data: [DONE]\n\n');
  });
  const lane = 'pending';
  const worker = () => relayPending(db, async (_, intent) => {
    const ref = await acknowledgeStartedWork(db, intent, lane);
    if (ref) await teach(db, ref);
  }, lane);
  try {
    const start = await api('POST', '/api/sessions', { caseId: 'companion', requestId: 'builtin-session', question: '请带我做个自测。' });
    expect(start.status, JSON.stringify(start.body)).toBe(202);
    const turn = start.body.id;
    const store = createAgentCheckpointStore(db, studioLearner, turn);
    await worker();
    expect(await store.status(turn), JSON.stringify(await getSession(db, turn))).toBe('suspended');
    expect(JSON.stringify(requests[0].messages)).toContain(promptMkx);
    if (!calculator) expect(JSON.stringify(requests[0].tools)).not.toContain('"run_sandbox"');
    expect(JSON.parse(requests[1].messages.at(-1).content)).toMatchObject({ name, instructions: expect.any(String) });
    const prompt = await studioHost(db).snapshot(tx => currentPrompt(tx, turn));
    const preset = catalog.presets.find(p => p.preset.id === template)!.preset;
    expect(prompt).toMatchObject({ promptMkx: expect.stringContaining('bindSlot="' + slotId + '"'), fallback: preset.fallback });
    expect(prompt).not.toHaveProperty('check');
    const answers = [{ slotId, path: '', value: { kind, value: answer } }];
    expect((await api('POST', '/api/interactions/' + prompt!.checkId + '/respond', { answers })).status).toBe(202);
    await worker();
    const outcome = kind === 'text' ? 'correct' : 'unknown';
    expect(JSON.parse(requests[2].messages.at(-1).content)).toMatchObject({ answers, outcome });
    expect(await store.status(turn)).toBe('completed');
    expect((await getSession(db, turn)).status).toBe('ready');
  } finally {
    await server.close();
  }
}

async function grade(db: Db, { id, preset, prompt, unit, miss, check, calculator }: Example) {
  const [activity] = await loadStudioTestModules('activity');
  const paperId = factId(stableId('builtin-paper'));
  const schema = slots('s', 'numeric');
  const parameters = gradingParameters('numeric-equivalence@1', { packPreset: id + '/' + preset, expected: 2 });
  const criteria = [{
    criterionId: 'result', inputs: [{ slotId: 's', path: '' }], maximum: 1, missingEvidence: 'insufficient-evidence',
    evaluator: { id: 'numeric-equivalence', version: '1' }, parameters,
  }];
  const questions = ['q1', 'q2'].map(item => ({
    id: item, kind: 'bank', prompt, sourceQuestionRef: { id: factId(stableId('builtin', item)), rev: 1 as Revision },
    sourceAccessEpoch: '0', sourceBasis: [], verification: {}, sharedMaterials: [],
  }));
  const items = questions.map(q => ({ itemId: q.id, ...bindQuestionAssessment(schema, criteria, q.sourceQuestionRef) }));
  await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const q of questions) {
      await seedStudioFact(tx, tick, q.sourceQuestionRef.id, 'content.asset', {
        ...simpleQuestionAsset(q.id, prompt), response_schema: schema, assessment_contract: criteria,
      }, ['storage', 'teaching']);
    }
    await seedStudioFact(tx, tick, paperId, workbookPaperType, {
      title: '核对数据', materialId: null, savedAt: new Date().toISOString(), questions,
      assessmentRelease: { releaseRef: { id: paperId, rev: 1 }, items },
    }, ['storage', 'teaching', workbookAssessmentPurpose]);
  }));
  const assessment = openWorkbookAssessment(db, createDefaultWorkbookAssessmentHost());
  const server = await startStudioHttp(db, { workbook: openWorkbook(db, activity, { assessment }) });
  const api = studioJsonApi<{ attempts: unknown[] }>(server.origin);
  const fetch = globalThis.fetch;
  const requests: ReturnType<typeof bodyOf>[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).startsWith(baseUrl)) return fetch(url, init);
    requests.push(bodyOf(init));
    return chatReply(JSON.stringify({ verdict: 'incorrect', checks: [{
      criterion: '数值与精度', quote: miss, status: 'incorrect', reference: '核对题目要求', earned: 0, possible: 1,
    }] }), model);
  });
  const path = '/api/papers/' + paperId;
  const response = (value: string) => JSON.stringify([{ slotId: 's', path: '', value: { kind: 'numeric', value, unit } }]);
  try {
    const submitted = await api('POST', path + '/attempts', {
      requestId: 'builtin-attempt', answers: { q1: response('2.00'), q2: response(miss) },
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    await relayPending(db, async (_, intent) => {
      const ref = await acknowledgeStartedWork(db, intent);
      if (ref && (await readWork(db, ref))?.slotType === workbookAssessmentSlot) await assessment.execute(ref);
    });
    const result = await api('GET', path);
    expect(requests, JSON.stringify(result.body.attempts)).toHaveLength(1);
    const [{ messages, tools }] = requests;
    expect(messages[0].content).toContain(check);
    expect(messages[0].content).toContain('@unknown');
    expect(JSON.parse(messages.at(-1).content).context.escalation).toBeDefined();
    expect(JSON.stringify(tools ?? [])?.includes('"python_check"')).toBe(calculator);
    expect(result.body.attempts).toMatchObject([{ formalAssessment: {
      state: 'complete', score: { earned: 1, maximum: 2 },
      result: { outcomes: [
        { itemId: 'q1', earned: 1, ...(catalog.strictPrecision && { grader_audit: { matched: true } }) },
        { itemId: 'q2', earned: 0 },
      ] },
    } }]);
  } finally {
    await server.close();
  }
}

async function hooks(db: Db, { event }: Example) {
  const [companion] = await loadStudioTestModules('companion');
  const host = studioHost(db);
  const care = openCarePause(db, companion);
  const work = () => host.snapshot(tx => listWorkRows(tx, { slotTypes: [hookSlot] }));
  const facts = () => host.snapshot(tx => listFactIds(tx, {
    types: ['content.asset', 'activity.workspaceEntry', 'content.knowledgeEdge', 'plan.rule', 'capture.source'],
  }));
  const emit = (now: number) => host.lockedTx(tx => tx.withLearnerWrite(tick =>
    dispatchPackHooks(tx, tick, { event, sources: [] }, 1, now)));
  const now = Date.now();
  await care.pause('builtin-pause');
  await emit(now);
  expect(await work()).toHaveLength(0);
  await care.resume();
  const before = await facts();
  const factType = event === 'attempt.submitted' ? 'activity.workbookAttempt' : 'activity.textMaterial';
  const ref = { learner: studioLearner, id: factId(stableId('basis')), rev: 1 as Revision };
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, ref.id, factType, { text: '私有内容' }, ['teaching', 'background-research']);
    await onLearningChanges(tx, tick, [{ kind: 'create', ref, factType }]);
  }));
  const pack = catalog.packs[0]!;
  const hook = pack.eventHooks.find(h => h.event === event)!;
  expect(hook.action).toMatchObject({ kind: 'proposal', level: 2 });
  const interval = hook.cooldownHours * 3600000;
  await emit(now + interval - 1);
  const entries = (await work()).map(row => JSON.parse(row.slotKey)).filter(record => record.packRecipe);
  expect(entries).toMatchObject([{ packRecipe: catalog.recipes[0]!.key, event, sources: [{ id: ref.id }] }]);
  expect(JSON.stringify(entries)).not.toContain('私有内容');
  expect(await facts()).toEqual(before);
  await verifyPackReview(db, entries[0]);
  const date = '2026-06-18';
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, stableId('exam'), 'plan.rule', { kind: 'exam', date, scope: [], weights: [] }, ['storage'])));
  const held = await facts();
  const queued = await work();
  await emit(now + interval);
  const taper = () => host.lockedTx(tx => tx.withLearnerWrite(tick =>
    dispatchPackHooks(tx, tick, { event: 'exam.taper_entered', sources: [] }, 1, now)));
  if (event === 'attempt.submitted') {
    expect(await taper()).toMatchObject({ date, stage: 'steady', newQuestions: 0, practice: 'old-gaps' });
  }
  expect(await taper()).toBeUndefined();
  expect(await work()).toEqual(queued);
  expect(await facts()).toEqual(held);
}
