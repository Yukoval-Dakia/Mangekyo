import { expect, vi } from 'vitest';
import {
  backfillCatalog, createPropagationHooks, deletionWatermark, derivationId, factId, learnerId,
  revisionsOnlyChangeGrants, storeSettledValue, type Db, type FactId, type JsonObject, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { listWorkbookCorrectionIds } from '@mangekyo/module-activity/views/workbook-operations';
import * as reader from '@mangekyo/module-activity/views/workbook-evidence-reader';
import { WorkbookEvidenceError } from '@mangekyo/module-activity/views/workbook-read-helpers';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import type { CrystalSourceRef } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { buildAuthoringBasis } from '@mangekyo/module-learner/views/authoring-basis';
import { forecastType } from '@mangekyo/module-learner/views/retention';
import * as mastery from '@mangekyo/module-learner/views/textbook-mastery';
import { extractMaintenanceInputFromFlow } from '@mangekyo/module-plan/views/maintenance-policy';
import { planTodayDeriver, type TodayInput, type TodayPlan } from '@mangekyo/module-plan/views/today';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { openMemoryManagement } from '../../companion/memory-management.ts';
import { collectCalibration } from '../../companion/metacognitive-evidence.ts';
import { selectedSource } from '../../companion/test/fixtures/selected-source.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  displayPaperItems, eraseStudioFact, expectNoLeaks, mutateFactAccess, seedMemoryHold,
  seedRubricAssessment, seedStudioBatch, seedStudioFacts, studioPgTest, type StudioFactSeed,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, saveTurnDirective, studioTestCommands } from '../../companion/test/modules.ts';
import { intakeIdFor, loadedDeriver, stableId, storageRead, studioLearner } from '../../core/identity.ts';
import * as memoryHolds from '../../core/memory-holds.ts';
import * as claimEvidence from '../../knowledge/claim-evidence.ts';
import { previewLearnerContext } from '../../knowledge/learner-context.ts';
import { learnerMisconceptions, readMisconceptions } from '../../knowledge/misconceptions.ts';
import { planningFlow } from '../../knowledge/organizer-planning.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { personalTakeaways } from '../../knowledge/personal-takeaways.ts';
import { readTodayRecoveryRhythm } from '../../knowledge/recovery-rhythm.ts';
import { createKnowledgeGraphAccess } from '../../knowledge/source-read.ts';
import { openStrategicAlignment } from '../../knowledge/strategic-alignment.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import * as workspace from '../../knowledge/workspace-read.ts';
import { createStudioPreSubmitAuthority } from '../../research/faculty-signals.ts';
import { managedClaimEvidence } from '../../research/memory-overview.ts';
import { readMaintenanceGraph } from '../../research/research-maintenance.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openTakeaway } from '../takeaway.ts';
import { w3RoutePack } from '../workbook-backtrace.ts';
import { resolveDiagnosisConcepts } from '../workbook-diagnosis.ts';
import {
  checkBookmarkEpochs, checkPending, companionHolder, conceptId, createPage, fixture, id,
  linkConfusable, linkedQuestion, linkSource, linkSubject, paperId, readCognitionEvents,
  rubricItem, scopedPython, seedPaperAttempt, sourcedQuestion, topic, weaknessFixture,
} from './workbook-evidence.ts';

type Base = Awaited<ReturnType<typeof fixture>>;
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
const noBacktrace = () => async () => null;
const readOwn = (db: Db, target: FactId) =>
  db.snapshot({ learner: studioLearner }, tx => storageRead(tx).fact(target, { mode: 'following' }));
const pyTransparency = (db: Db, python: ReturnType<typeof createPythonDeriverHost>) =>
  openTransparency(db, { python, backtrace: noBacktrace });
const pyTextbook = (db: Db, content: Base['content'], python: ReturnType<typeof createPythonDeriverHost>) =>
  openTextbook(db, content, { async onFactsChanged() {} }, { python, backtrace: noBacktrace });
async function addRefusal(
  db: Db, activity: Base['activity'], ns: string, key: string, text: string, refs?: FactId[],
) {
  const [companion] = await loadStudioTestModules('companion');
  const { sendAs } = studioTestCommands(db, [activity, companion], ns, 'teaching');
  return saveTurnDirective(sendAs, id(key), text, { kind: 'learner_request' }, refs);
}
async function editAndRevert(db: Db, target: FactId, rev: number, patch: JsonObject, seq: number, bumps = 0) {
  const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const val = (await readOwn(db, target)).value as JsonObject;
  await write([{ kind: 'correct', id: target, expectedRev: rev as Revision, data: { ...val, ...patch } }], seq);
  await write([{ kind: 'correct', id: target, expectedRev: (rev + 1) as Revision, data: val }], seq + 1);
  for (let i = 0; i < bumps; i++) await mutateFactAccess(db, target, { bumpEpoch: true });
}
const shiftIso = (iso: string, deltaMs: number) => new Date(Date.parse(iso) + deltaMs).toISOString();
const qs = (p: Record<string, string>) => new URLSearchParams(p);
const erase = (db: Db, req: string, root: FactId, expectedRev: number, cmd: string) =>
  eraseStudioFact(db, root, req, { expectedRev, commandTypes: [cmd] });
const putHold = async (db: Db, holdId: FactId, target: FactId) => {
  await seedMemoryHold(db, holdId, target);
  return holdId;
};
async function cycleTeaching(db: Db, target: FactId, verify: (enabled: boolean) => Promise<void>) {
  for (const enabled of [false, true]) {
    await mutateFactAccess(db, target, { purpose: enabled ? ['storage', 'teaching'] : ['storage'] });
    await verify(enabled);
  }
}
const orgAt = (db: Db, b: Pick<Base, 'activity' | 'plan'>, at?: () => string, py?: ReturnType<typeof scopedPython>) =>
  openOrganizer(db, b.activity, b.plan, undefined, undefined, undefined, at, py);
const setTeach = (wb: Base['workbook'], paper: string, att: string, rev: number, enabled: boolean) =>
  wb.setTeaching(paper, att, { paperRev: rev, attemptRev: rev, enabled });
const setResearch = (
  send: Base['send'], key: string, paperId: FactId, attemptId: FactId, rev: number, allowed: boolean,
) => send('activity.setWorkbookResearchUse', key, { paperId, attemptId, revision: rev, allowed });
const conceptSeed = (cid: FactId, title: string, basis: unknown[] = [], purpose = ['storage']): StudioFactSeed =>
  [cid, 'content.asset', { kind: 'concept', title, blocks: [], basis }, purpose];
const matSeed = (mid: FactId, title = '材料', text = '正文', purpose = ['storage']): StudioFactSeed =>
  [mid, 'activity.textMaterial', { title, text }, purpose];
const saveTakeaway = (
  t: ReturnType<typeof openTakeaway>, paper: FactId, attempt: FactId, reqKey: string, text: string,
  attemptRev = 1, extra: JsonObject = {},
) => t.mutate(paper, attempt, 'save', { requestId: id(reqKey), attemptRev, itemId: 'q1', text, ...extra }) as
  Promise<{ id: FactId; undo_token: string; purpose?: string }>;

function claimTeaching(db: Db, modules: Parameters<typeof studioTestCommands>[1], namespace: string) {
  const { send } = studioTestCommands(db, modules, namespace, 'storage', {
    crossModuleWrites: { 'activity.setWorkspaceTeaching': { set_purpose: ['companion.claim'] } },
  });
  return (key: string, id: FactId, expectedRev: number, enabled: boolean) =>
    send('activity.setWorkspaceTeaching', key, { id, expectedRev, enabled });
}

function saveLegacyTakeaway(
  send: Base['send'], key: string, claimId: FactId, paperId: FactId, attempt: FactId, text: string,
) {
  const binding = {
    paperId, attempt: { id: attempt, rev: 1 }, itemId: 'q1',
    requestId: id(key), text, savedAt: new Date().toISOString(),
  };
  return send('activity.saveOwnWordsTakeaway', key, { id: claimId, binding });
}

function assess(
  db: Db, paperId: FactId, attemptId: FactId, item: ReturnType<typeof rubricItem>,
  options: Omit<Parameters<typeof seedRubricAssessment>[1], 'paperId' | 'attemptId' | 'questionId' | 'rubric'>,
) {
  return seedRubricAssessment(db, { paperId, attemptId, questionId: item.id, rubric: item.rubric, ...options });
}

studioPgTest('MAN-675 题位暂缓只撤下对应作答，今天的后验信息增益随之重算', async db => {
  const base = await fixture(db);
  const { question, plan, timeZone, now } = base;
  const { attempt } = await seedPaperAttempt(base, {
    paperKey: 'pair', attemptKey: 'pair-answer', display: ['q1', 'q2'], answer: { q1: '2', q2: '1' },
    questions: [question, { ...question, id: 'q2', prompt: 'x+1=3' }],
  });
  const ref = { id: attempt, rev: 1, accessEpoch: '0', direction: 'support' };
  await seedStudioFacts(db, [
    [id('subject'), 'companion.memoryAssertion', {
      text: '复查', scope: { subject: '数学' }, links: [{ kind: 'source', id: attempt }],
      evidence: [{ ...ref, itemId: 'q2' }],
    }, ['storage']],
    [id('general'), 'companion.memoryAssertion', {
      version: 2, kind: 'observation', text: '作答', scope: { kind: 'general' }, ttl: null, sticky: false,
      undo_token: id('undo'), evidence_refs: [{ ...ref, anchor: 'q1', excerpt: '2' }],
      belief: { turn: id('turn'), supersedes: null, forgotten: false },
    }, ['storage']],
  ]);
  const hold = await companionHolder(db);
  const organizer = orgAt(db, base);
  const scheduler = loadedDeriver<unknown, TodayInput, TodayPlan>(plan, `${planTodayDeriver}@1`, 'plan.today');
  const key = `concept:${conceptId}@1`;
  const check = async (total: number, winner: string) => {
    using derive = vi.spyOn(scheduler, 'derive');
    await organizer.today(qs({ timeZone }));
    const { candidates, practice } = derive.mock.calls[0]![0];
    const target = candidates.find(c => c.id === key);
    if (!target || !practice) throw new Error('缺少概念排程输入');
    expect(practice[key]).toEqual(total ? { total, correct: 1, lastAtMs: Date.parse(now) } : undefined);
    // Beta(2,2) and Beta(2,1) straddle 0.18 bits. Hold all other ranking inputs constant.
    const probe = { ...target, minutes: 5 };
    const result = await scheduler.derive({
      now, timeZone, practice, constraints: { budget_min: 5, locks: [], deadlines: [] },
      candidates: [probe, { ...probe, id: 'control', information: 0.18 }], includeBuiltinPacks: false,
    });
    expect(result.kind === 'value' && result.value.items[0]?.candidate.id).toBe(winner);
  };
  await check(2, 'control');
  for (const [k, n, w] of [['subject', 1, key], ['general', 0, 'control']] as const) {
    await hold('hold-' + k, id(k), true);
    await check(n, w);
  }
});

studioPgTest('MAN-508 总览按题位合并题库边和直绑概念，只计可核验的独立终评', async db => {
  const base = await fixture(db);
  const linked = await linkedQuestion(base);
  const { conceptIds, ...edge } = linked;
  await expect(base.savePaper('wrong-source', id('wrong-source'), [{ ...edge, answers: ['3'] }])).rejects.toThrow();
  await expect(base.savePaper('wrong-type', id('wrong-type'), [{
    ...edge, sourceQuestionRef: { id: id('note'), rev: 1 },
  }])).rejects.toThrow();
  const essay = rubricItem('essay', '说明理由', '依据', conceptIds);
  const materialId = id('material');
  await seedStudioFacts(db, [matSeed(materialId, topic, essay.prompt)]);
  const answers = { essay: '两边同减', q1: '2', edge: '1', unseen: '1' };
  const { paper: target, attempt: attemptId } = await seedPaperAttempt(base, {
    paperKey: 'mixed', attemptKey: 'answer', materialId, display: ['essay', 'q1', 'edge'], answer: answers,
    questions: [essay, linked, { ...edge, id: 'edge' }, { ...edge, id: 'unseen' }],
  });
  const practice = (held = new Set<string>()) => db.snapshot(
    { learner: studioLearner }, async tx => (await planningFlow(tx, held)).flowSnap.practice?.get(conceptId),
  );
  const profile = async () =>
    (await openTransparency(db).memoryOverview()).conceptProfiles.find(c => c.conceptId === conceptId);
  expect([await practice(), await practice(new Set([attemptId])), await profile()]).toMatchObject([
    { correct: 1, total: 2 }, undefined, { independentCount: 2, evidenceRefs: [{ id: attemptId, rev: 1 }] },
  ]);
  await assess(db, target, attemptId, essay, { evidence: [answers.essay] });
  expect(await profile()).toMatchObject({ independentCount: 3, evidenceRefs: [{ id: attemptId, rev: 1 }] });
  await base.submit('retry', target, answers);
  expect((await profile())?.independentCount).toBe(3);
  await mutateFactAccess(db, id('source'), { purpose: ['teaching'], bumpEpoch: true });
  expect([(await profile())?.independentCount, (await practice())?.total]).toEqual([1, 1]);
  await mutateFactAccess(db, materialId, { purpose: ['teaching'], bumpEpoch: true });
  expect([await practice(), await profile()]).toMatchObject([undefined, { independentCount: 0, evidenceRefs: [] }]);
});

studioPgTest('MAN-385 成长镜和跨期回看共同遵守暂缓与恢复', async db => {
  const base = await fixture(db);
  const shared = id('shared-concept');
  const main = id('merged-concept');
  await base.createConcept('shared', shared, '等式变形');
  const item = { ...await linkedQuestion(base), conceptIds: [conceptId, shared] };
  const hold = await companionHolder(db);
  const overview = openTransparency(db).memoryOverview;
  for (const [key, answer, days] of [
    ['past', '试算！$5! = 120$，$5! < 6!$，\\(n!\\)', 28], ['present', '2', 1],
  ] as const) {
    const at = new Date(Date.now() - days * DAY_MS).toISOString();
    await seedPaperAttempt(base, {
      paperKey: key + '-paper', attemptKey: key, questions: [item],
      savedAt: at, submittedAt: at, answer, display: ['q1'], grant: true,
    });
  }
  await using server = await startStudioHttp(db, {});
  await base.createConcept('main', main, '等式的性质');
  const check = async (target: FactId, held: boolean) => {
    const res = await overview();
    const exp = held ? 0 : 2;
    expect([
      res.quietMasteryMirror.status, res.conceptProfiles.find(c => c.conceptId === target)?.independentCount,
      res.thresholdAnthology.totalEntries,
      res.conceptProfiles.find(c => c.conceptId === conceptId)?.evidenceRefs.length,
    ]).toEqual([held ? 'no_eligible_pair' : 'ready', exp, exp, exp]);
    if (res.quietMasteryMirror.status === 'ready') {
      const { past, present } = res.quietMasteryMirror.card;
      const pair = res.thresholdAnthology.quarters[0]!.entries[0]!;
      expect([past.href, present.href]).toEqual([pair.past.href, pair.present.href]);
      expect([past.stuckExcerpt, present.independentStepExcerpt])
        .toEqual(['试算。$5! = 120$，$5! < 6!$，\\(n!\\)', '2']);
      expect(pair.past.stuckExcerpt).toContain(past.stuckExcerpt);
      expect(pair.present.excerpt).toContain(present.independentStepExcerpt);
    }
    const response = await fetch(server.origin + '/api/export?format=folio');
    expect([response.status, (await response.text()).includes(item.prompt)]).toEqual([200, !held]);
  };
  const pauseResume = async (target: FactId) => {
    for (const held of [true, false]) {
      await hold(`${target}-${held}`, target, held);
      await check(target, held);
    }
  };
  await check(shared, false);
  await pauseResume(shared);
  await base.send('content.mergeKnowledgeEntity', 'merge', { id: shared, into: main, expectedRev: 1, targetRev: 1 });
  await check(main, false);
  await pauseResume(main);
  // 旧暂缓标记也可能只命中重定向见证，当前命令不再允许暂缓副概念。
  await seedMemoryHold(db, id('legacy-hold'), shared);
  await check(main, true);
});

studioPgTest('MAN-574 部分正确保留原分值，无分值不补零', async db => {
  const base = await fixture(db);
  const item = rubricItem('q1', '说明移项步骤', '说明等式性质');
  const answer = '两边同时减去四';
  for (const scored of [true, false]) {
    const { paper, attempt } = await seedPaperAttempt(base, {
      paperKey: 'graded-' + scored, attemptKey: 'partial-' + scored, questions: [item], display: ['q1'], answer,
    });
    await assess(db, paper, attempt, item, {
      verdict: 'partial', evidence: [answer], ...(scored && { score: { earned: 4, maximum: 5 } }),
    });
    expect((await base.workbook.get(paper)).attempts).toMatchObject([{ assessments: [{ verdict: 'partial' }] }]);
    const rows = (await base.evidence()).attempts.filter(row => row.submission.id === attempt);
    expect(rows).toMatchObject([{ outcome: 'partial', exposure: 'independent', occurredAt: base.now }]);
    expect(rows[0]?.scoreNorm).toBe(scored ? 0.8 : undefined);
  }
});

studioPgTest('MAN-364 无正式判分的单题反复授权，原教材正文、雷区和历史版始终可读', async db => {
  const base = await fixture(db);
  const { content, send, workbook } = base;
  const item = rubricItem('q1', '说明移项步骤', '说明等式性质');
  const answer = '只写出第一步';
  const { paper: target, attempt: attemptId } = await seedPaperAttempt(base, {
    paperKey: 'rubric', paper: id('rubric-paper'), attemptKey: 'partial', questions: [item], answer,
  });
  await assess(db, target, attemptId, item, { verdict: 'partial' });
  expect((await workbook.get(target)).attempts).toMatchObject([{ assessments: [{ verdict: 'partial' }] }]);
  const page = await createPage(send);
  await using python = scopedPython();
  const textbook = pyTextbook(db, content, python);
  await using server = await startStudioHttp(db, { textbook });
  const get = (suffix = '') => studioJsonApi(server.origin)('GET', `/api/textbooks/${page.id}${suffix}`);
  await textbook.linkConcept({ ...page, requestId: id('link'), conceptId, blockId: 'b' });
  const body = { id: page.id, rev: 1, blocks: [{ body: { text: topic } }] };
  const masteryPulse = { blocks: [{ concepts: [{ conceptId, state: 'unknown', reason: 'unavailable' }] }] };
  for (const [index, enabled] of [true, false, true, false].entries()) {
    await setTeach(workbook, target, attemptId, index + 1, enabled);
    const history = await get('?rev=1');
    expect(history).toMatchObject({ status: 200, body });
    for (let read = 0; read < 2; read++) {
      const [latest, mines] = await Promise.all([get(), get('/minefield')]);
      expect([latest, mines]).toMatchObject([
        { status: 200, body: { ...body, masteryPulse } },
        { status: 200, body: { minefield: { pitfalls: [], thoughtPins: [], mistakeCrystals: [] } } },
      ]);
      if (!enabled) {
        expectNoLeaks([history.body, latest.body, mines.body], [target, attemptId, item.prompt, item.rubric, answer]);
      }
    }
  }
});

studioPgTest('MAN-364 无关概念自检题只记遗漏，保留正式判分证据并传递意外错误', async db => {
  const base = await fixture(db);
  const page = await createPage(base.send);
  const formal = await linkedQuestion(base);
  for (const [key, item] of [
    ['self', { ...base.question, prompt: '无关题', selfCheck: true, conceptIds: [id('other')] }], ['formal', formal],
  ] as const) {
    await seedPaperAttempt(base, {
      paperKey: key + '-paper', attemptKey: key, questions: [item], answer: '2', display: ['q1'], grant: true,
    });
  }
  await using python = scopedPython();
  const textbook = pyTextbook(db, base.content, python);
  using projection = vi.spyOn(mastery, 'projectTextbookMastery');
  using open = vi.spyOn(reader, 'openRetentionTarget');
  using evidence = vi.spyOn(reader, 'readWorkbookEvidence');
  await textbook.linkConcept({ ...page, requestId: id('link'), conceptId, blockId: 'b' });
  await textbook.get(page);
  const batch = projection.mock.lastCall?.[1];
  expect(batch?.slice.omissions).toContainEqual(expect.objectContaining({
    ref: expect.objectContaining({ id: id('self') }), reason: 'ineligible',
  }));
  expect([batch?.slice.events.some(e => e.ref === id('self')), batch?.completeConceptIds, batch?.anchors])
    .toMatchObject([
      false, undefined, [{ submission: { id: id('formal') }, question: { id: formal.sourceQuestionRef.id } }],
    ]);
  await expect(evidence.mock.results.at(-1)?.value).resolves.toMatchObject({
    observation: { submission: { id: id('formal') }, result: 'correct' },
  });
  for (const err of [Object.assign(new Error(), { reason: 'ineligible' }), new WorkbookEvidenceError('missing', '')]) {
    open.mockRejectedValueOnce(err);
    await expect(textbook.get(page)).rejects.toBe(err);
  }
  const mismatch = new WorkbookEvidenceError('ineligible', '');
  evidence.mockRejectedValueOnce(mismatch);
  await expect(textbook.get(page)).rejects.toBe(mismatch);
});

studioPgTest('MAN-350 / MAN-360 练习册无概念参数时新旧口诀只回流至本人，暂缓或撤回后三处同步消失', async db => {
  const base = await fixture(db);
  const { activity, content, send, submit } = base;
  const [companion] = await loadStudioTestModules('companion');
  const claims = studioTestCommands(db, [companion], id, 'storage');
  const hold = (target: string, held: boolean) =>
    claims.send('companion.setMemoryHold', `hold-${target}-${held}`, { target, held });
  const page = await createPage(send);
  await submit('earlier');
  await submit('first');
  const takeaways = openTakeaway(db, activity);
  const oldText = '旧口诀别回退';
  const oldId = id('old-claim');
  const text = '过桥先变号';
  // 直接走原命令，复现旧宿主未传概念时只绑定作答的记录。
  await saveLegacyTakeaway(claims.send, 'save-old', oldId, paperId, id('earlier'), oldText);
  await mutateFactAccess(db, conceptId, { bumpEpoch: true });
  const saved = await saveTakeaway(takeaways, paperId, id('first'), 'save', text);
  expect([(await readOwn(db, oldId)).value, (await readOwn(db, saved.id)).value, saved]).toMatchObject([
    { scope: { object: id('earlier') } },
    { scope: { object: conceptId, basis: [{ id: conceptId, rev: 1, accessEpoch: '1' }, { id: id('first') }] } },
    { purpose: 'storage' },
  ]);
  const grantClaim = claimTeaching(db, [activity, companion], 'man350-grant');
  await grantClaim('grant-old', oldId, 1, true);
  await using python = scopedPython();
  using fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network'));
  const textbook = pyTextbook(db, content, python);
  const organizer = orgAt(db, base);
  const params = qs({ timeZone: 'UTC' });
  await textbook.linkConcept({ ...page, requestId: id('link'), conceptId, blockId: 'b' });
  const check = async (visible: boolean, shown = text) => {
    const [book, sheet, audio] = await Promise.all([
      textbook.get(page), organizer.pocketCheatsheet(params), organizer.commuteAudio(params),
    ]);
    const strip = book.kind === 'textbook' && book.elastic?.blocks[0]?.personalSediments;
    if (visible) expect(strip).toContainEqual(expect.objectContaining({ kind: 'own_words', text: shown }));
    for (const data of [book, sheet, audio]) expect(JSON.stringify(data).includes(shown)).toBe(visible);
  };
  await check(true);
  expectNoLeaks(await textbook.get(page), [oldText]);
  expectNoLeaks(await textbook.get({ ...page, purpose: 'teaching' }), [text]);
  for (const target of [conceptId, saved.id, id('first')]) {
    await hold(target, true);
    await check(false);
    if (target === conceptId) await check(false, oldText);
    await hold(target, false);
  }
  await check(true);
  await takeaways.mutate(paperId, undefined, 'undo', saved);
  await check(false);
  await check(true, oldText);
  expectNoLeaks(await textbook.get({ ...page, purpose: 'teaching' }), [oldText]);
  await hold(id('earlier'), true);
  await check(false, oldText);
  await hold(id('earlier'), false);
  await check(true, oldText);
  await takeaways.mutate(paperId, undefined, 'undo', { undo_token: id('save-old') });
  await check(false, oldText);
  expect(fetchSpy).not.toHaveBeenCalled();
});

studioPgTest('MAN-360 来源题仅沿本人可读的目标边绑定口诀，重试保留首次见证', async db => {
  const base = await fixture(db);
  const { activity, send, host, createConcept, question } = base;
  const { source, item } = await sourcedQuestion(base);
  const { paper: target, attempt } = await seedPaperAttempt(base, {
    paperKey: 'linked', paper: id('linked-paper'), attemptKey: 'linked-attempt',
    questions: [{ ...item, conceptIds: [id('missing')] }],
  });
  const takeaways = openTakeaway(db, activity);
  const save = (text: string) => saveTakeaway(takeaways, target, attempt, text, text);
  const latest = (ids = [conceptId]) => host.snapshot(tx => personalTakeaways(tx, new Set(ids), new Set()));
  const legacy = await save('旧提醒');
  expect((await latest()).size).toBe(0);
  await linkSource(send, source);
  expect([await save('旧提醒'), (await latest()).get(conceptId)?.text]).toEqual([legacy, '旧提醒']);
  const saved = await save('新提醒');
  expect((await readOwn(db, saved.id)).value).toMatchObject({ scope: { object: conceptId } });
  await takeaways.mutate(target, undefined, 'undo', saved);
  await mutateFactAccess(db, id('target'), { purpose: ['teaching'] });
  await save('不能沿此边回流');
  expect((await latest()).size).toBe(0);
  const secondaryId = id('secondary-concept');
  await createConcept('secondary', secondaryId, '方程验根', id('note'), '次概念');
  const { paper: multiPaper, attempt: multiAtt } = await seedPaperAttempt(base, {
    paperKey: 'multi', paper: id('multi-paper'), attemptKey: 'multi-attempt',
    questions: [{ ...question, conceptIds: [conceptId, secondaryId] }],
  });
  const [companion] = await loadStudioTestModules('companion');
  const claims = studioTestCommands(db, [companion], id, 'storage');
  await saveLegacyTakeaway(claims.send, 'save-multi-old', id('multi-old'), multiPaper, multiAtt, '只归主概念');
  expect([(await latest([secondaryId])).size, [...(await latest([conceptId, secondaryId])).keys()]])
    .toEqual([0, [conceptId]]);
});

studioPgTest('MAN-374 本人订正在试卷授权往返后仍可重开、去重并退出今天，反思不随卷授权', async db => {
  const base = await fixture(db);
  const { host, workbook, firstAnswer, evidence, timeZone } = base;
  const attempt = await firstAnswer();
  const watermark = await host.snapshot(deletionWatermark);
  const correct = (attemptRev: number, note: string, answer?: unknown) =>
    workbook.correct(paperId, attempt, { attemptRev, itemId: 'q1', note, answer }, watermark);
  const organizer = orgAt(db, base);
  await using server = await startStudioHttp(db, { organizer, workbook });
  const api = studioJsonApi<Awaited<ReturnType<typeof organizer.today>>>(server.origin);
  const pending = async () => {
    const today = await api('GET', `/api/today?timeZone=${timeZone}`);
    expect(today.status).toBe(200);
    return today.body.items.some(({ candidate }) => candidate.pendingCorrection?.attemptId === attempt);
  };
  const wrong = await correct(1, '再试', '3');
  expect(wrong.verdict).toBe('incorrect');
  expect([(await setTeach(workbook, paperId, attempt, 1, true)).attempts[0]?.correctedItemIds, await pending()])
    .toEqual([undefined, true]);
  await setTeach(workbook, paperId, attempt, 2, false);
  let saved = await correct(3, '移项漏了变号');
  const first = saved;
  for (const rev of [3, 4, 5]) {
    const enabled = rev !== 4;
    const updated = await setTeach(workbook, paperId, attempt, rev, enabled);
    const view = { rev: rev + 1, correctedItemIds: ['q1'], corrections: { q1: saved } };
    expect([
      updated.attempts, await pending(), await api('GET', `/api/papers/${paperId}`),
      await correct(rev + 1, saved.note!, saved.correctedAnswer), (await evidence('teaching')).attempts,
    ]).toMatchObject([
      [view], false, { status: 200, body: { attempts: [view] } }, saved,
      enabled ? [{ outcome: 'incorrect', exposure: 'independent' }] : [],
    ]);
    if (rev === 3) saved = await correct(4, '两边同时减四', '2');
  }
  expect([
    saved, (await evidence()).attempts, await host.snapshot(tx => listWorkbookCorrectionIds(tx, paperId)),
    (await readOwn(db, first.id)).purpose, (await readOwn(db, saved.id)).purpose,
  ]).toMatchObject([
    { verdict: 'correct' }, [{ outcome: 'incorrect', exposure: 'independent' }],
    [wrong.id, first.id, saved.id], ['storage'], ['storage'],
  ]);
  await expect(correct(1, '旧请求')).rejects.toMatchObject({ status: 403 });
  await correct(6, '重新试算', '5');
  expect([(await setTeach(workbook, paperId, attempt, 6, false)).attempts[0]?.correctedItemIds, await pending()])
    .toEqual([undefined, true]);
});

studioPgTest('MAN-387 本人订正随授权往返保留，原卷、今天与总览区分待订正题位和独立错答', async db => {
  const base = await weaknessFixture(db);
  const { workbook, target, attempt, note, saved, timeZone } = base;
  const organizer = orgAt(db, base);
  await using python = scopedPython();
  const transparency = pyTransparency(db, python);
  await using server = await startStudioHttp(db, { organizer, workbook, transparency });
  const api = studioJsonApi(server.origin);
  const overview = studioJsonApi<Awaited<ReturnType<typeof transparency.memoryOverview>>>(server.origin);
  const today = studioJsonApi<Awaited<ReturnType<typeof organizer.today>>>(server.origin);
  for (const rev of [1, 2, 3]) {
    if (rev > 1) await setTeach(workbook, target, attempt, rev - 1, rev === 2);
    const [paperRes, day, result] = await Promise.all([
      api('GET', `/api/papers/${target}`), today('GET', `/api/today?timeZone=${timeZone}`),
      overview('GET', '/api/memory/overview'),
    ]);
    expect([paperRes, day.status, result.status, day.body.items.some(({ candidate }) => candidate.pendingCorrection)])
      .toMatchObject([
        {
          status: 200,
          body: { attempts: [{ rev, correctedItemIds: ['b1', 'b2'], corrections: { b1: { note }, b2: saved } }] },
        },
        200, 200, false,
      ]);
    expectNoLeaks([result.body, day.body], [note]);
    const { sampleCount, priorityConcepts } = result.body.weaknessSummary;
    const refs = priorityConcepts[0]!.evidenceRefs;
    expect([sampleCount, priorityConcepts, refs.some(r => r.itemId), refs.some(r => r.id === saved.id)]).toMatchObject([
      2, [{ conceptId, status: rev === 1 ? 'fading' : 'weak', uncorrectedErrorCount: 0, nextAction: 'quick_paper' }],
      false, rev === 1,
    ]);
    expect(refs).toContainEqual({ id: attempt, rev, href: `/papers/${target}` });
  }
});

for (const [history, current] of [
  ['both', 'both'], ['edge', 'edge'], ['direct', 'edge'], ['edge', 'direct'], ['direct', 'direct'],
] as const) {
studioPgTest(`MAN-625/626/627 两份历史卷 ${history} 与本卷 ${current} 只触发一次交卷前提醒`, async db => {
  const base = await fixture(db);
  const { workbook, savePaper, send } = base;
  const other = id('other');
  await base.createConcept('other', other, '另一概念');
  const support: JsonObject[] = [];
  for (const key of ['first', 'second', 'current']) {
    const target = id(key);
    const prompt = key + base.question.prompt;
    const binding = key === 'current' ? current : history;
    const linked = binding === 'direct' ? undefined : await sourcedQuestion(base, key + '-source', prompt);
    if (linked) await linkSource(send, linked.source, key + '-edge');
    const { conceptIds, ...question } = linked?.item ?? { ...base.question, prompt };
    const item = {
      ...question,
      ...(binding !== 'edge' && { conceptIds: key === 'first' ? [other, ...conceptIds] : conceptIds }),
    };
    const prefix = { ...base.question, id: 'unrelated', conceptIds: [other] };
    await savePaper(key, target, key === 'current' ? [prefix, item] : [item]);
    if (key === 'current') break;
    await displayPaperItems(workbook, target, 1, ['q1']);
    const { attempts: [attempt] } = await workbook.submit(target, { requestId: target, answers: { q1: '1' } });
    await db.query(`UPDATE fact_revs SET data=jsonb_set(data,'{feedback,0,errorStage}','"execution"')
      WHERE learner_id=$1 AND fact_id=$2`, [studioLearner, attempt!.id]);
    await setTeach(workbook, target, attempt!.id, 1, true);
    const fact = await readOwn(db, factId(attempt!.id));
    support.push({ ...fact.ref, accessEpoch: fact.accessEpoch, anchor: 'q1', direction: 'support' });
  }
  await send('activity.setWorkspaceTeaching', 'grant', { id: id('current'), expectedRev: 1, enabled: true });
  const authority = createStudioPreSubmitAuthority();
  if (history === 'edge') {
    const rule = id('supported');
    await seedStudioFacts(db, [[rule, 'companion.memoryAssertion', {
      kind: 'misconception', evidence_refs: support, scope: { kind: 'object', object: conceptId },
    }, ['storage', 'teaching']]]);
    Object.assign(authority, { rules: [{
      id: rule, kind: 'misconception', stage: 'supported', errorStage: 'execution', conceptIds: [conceptId],
    }] });
  }
  const read = () => workbook.preSubmitPitfalls(id('current'), authority);
  expect(await read()).toMatchObject([{ anchors: [{ itemId: 'q1', number: 2 }] }]);
  const first = String(support[0]!.id);
  if (history === 'direct' && current === 'direct') {
    await using server = await startStudioHttp(db, { workbook, routePacks: [w3RoutePack(db, workbook.issueBank)] });
    const path = `/api/papers/${id('second')}/items/q1/backtrace?attemptId=${support[1]!.id}`;
    const trace = () => studioJsonApi(server.origin)('GET', path);
    expect(await trace()).toMatchObject({ status: 200, body: {
      target: { conceptIds: [conceptId] }, similarMistakes: [{ evidence: { attemptId: first } }],
    } });
    const hold = await companionHolder(db);
    await hold('past', first, true);
    const { threads } = (await openTransparency(db).memoryOverview()).memoryNetwork;
    const recent = threads.find(t => t.conceptId === conceptId)?.attempts;
    expect(recent).toMatchObject([{ href: expect.stringContaining(`attempt=${support[1]!.id}&item=q1`) }]);
    await hold('concept-hold', conceptId, true);
    const after = await trace();
    expect(after.status).toBe(200);
    expectNoLeaks(after.body, [first, conceptId]);
  }
  await setTeach(workbook, id('first'), first, 2, false);
  expect(await read()).toEqual([]);
});
}

studioPgTest('MAN-510 同卷错因共享评分，题源与接收限制逐项生效，撤权后重新核验', async db => {
  const base = await fixture(db);
  const { workbook, question, savePaper, host } = base;
  const target = id('pair');
  const { source, item } = await sourcedQuestion(base);
  await savePaper('pair', target, [question, { ...item, id: 'q2' }]);
  const attempt = (await workbook.submit(target, { requestId: 'pair-attempt', answers: { q1: '1', q2: '1' } }))
    .attempts[0]!.id;
  await setTeach(workbook, target, attempt, 1, true);
  const read = () => host.snapshot(async tx => {
    const causes = learnerMisconceptions(tx);
    const items = async (omit?: string) => (await readMisconceptions(tx, causes, [conceptId], {
      check: async f => f.ref.id !== omit,
    })).items.flatMap(m => m.value.sourceRefs.map(r => r.itemId)).sort();
    return [await items(), await items(source.id), await items(attempt), await items()];
  });
  using grades = vi.spyOn(workspace, 'readWorkspaceAttemptAssessments');
  expect(await read()).toEqual([['q1', 'q2'], ['q1'], [], ['q1', 'q2']]);
  expect(grades).toHaveBeenCalledTimes(1);
  const stale = await host.snapshot(async tx => learnerMisconceptions(tx));
  await db.snapshot({ learner: learnerId(id('other')) }, async tx => {
    await expect(readMisconceptions(tx, stale)).rejects.toThrow();
    expect((await readMisconceptions(tx, learnerMisconceptions(tx))).items).toEqual([]);
  });
  await mutateFactAccess(db, source.id, { purpose: ['storage'], bumpEpoch: true });
  expect(await read()).toEqual([['q1'], ['q1'], [], ['q1']]);
  await setTeach(workbook, target, attempt, 2, false);
  expect(await read()).toEqual([[], [], [], []]);
});

studioPgTest('MAN-387 同概念逐题读取最新订正，未判定的单步修补仍待完成，题源失效即移除引用', async db => {
  const base = await weaknessFixture(db);
  const { workbook, question, watermark, timeZone } = base;
  const { source, item } = await sourcedQuestion(base);
  const step = rubricItem('step', '说明推导', '等式变形');
  const { paper: target, attempt } = await seedPaperAttempt(base, {
    paperKey: 'mixed', attemptKey: 'mixed-attempt', answer: { q1: '1', q2: '1', step: 'x+4=6\nx=3' },
    questions: [question, { ...item, id: 'q2' }, step],
  });
  await assess(db, target, attempt, step, { verdict: 'partial', feedback: '第2步（未满足）' });
  for (const [itemId, answer] of [['q1', '2'], ['q2', '2'], ['q2', '3']] as const) {
    await workbook.correct(target, attempt, { attemptRev: 1, itemId, answer }, watermark);
  }
  const repair = await workbook.repairStep(target, attempt, {
    requestId: id('repair'), attemptRev: 1, itemId: step.id, repairedStepIndex: 1, revisedStepText: 'x=2',
  }, watermark);
  const corrections = async () => (await orgAt(db, base).today(qs({ timeZone }))).items
    .map(i => i.candidate).filter(c => c.pendingCorrection);
  expect([
    repair, (await workbook.get(target)).attempts[0],
    (await corrections()).map(c => c.pendingCorrection),
  ]).toMatchObject([
    { correctionVerdict: 'pending', independentStrongEvidence: false }, { correctedItemIds: ['q1'] },
    [{ attemptId: attempt, itemIds: ['q2', 'step'], incorrectCount: 1, partialCount: 1 }],
  ]);
  const pending = checkPending(db, target, attempt);
  await pending(1, 'q2', 'step');
  await mutateFactAccess(db, source.id, { purpose: ['storage'] });
  expect((await corrections())[0]?.pendingCorrection?.itemIds).toEqual(['q2', 'step']);
  await mutateFactAccess(db, source.id, { purpose: ['teaching'] });
  await pending(1, 'step');
  const detail = await workbook.get(target);
  expect(detail.attempts[0]?.correctionItemIds).toEqual(['q1', 'step']);
  expect(detail.questions.map(q => q.id)).toEqual(['q1', 'step']);
  expect(detail.attempts[0]?.feedback.map(f => f.questionId)).toEqual(['q1', 'step']);
  expect(detail.attempts[0]?.answers).not.toHaveProperty('q2');
  expect(await corrections()).toMatchObject([{ minutes: 3, open: { id: target }, pendingCorrection: {
    itemAttempts: [{ itemId: 'step', attemptId: attempt }], itemIds: ['step'], incorrectCount: 0, partialCount: 1,
  } }]);
});

studioPgTest('MAN-374 / MAN-387 不延续不可读、撤回或已擦除的订正，作答代次异常和实改后改回也不能继承', async db => {
  const { workbook, submit, watermark } = await weaknessFixture(db);
  const attempt = id('first');
  await submit('first');
  const correct = (note: string, answer?: string) =>
    workbook.correct(paperId, attempt, { attemptRev: 1, itemId: 'q1', note, answer }, watermark);
  const hidden = await correct('已收回');
  const withdrawn = await correct('已撤回', '3');
  const erased = await correct('已擦除');
  const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const detail = async () => (await workbook.get(paperId)).attempts[0];
  const pending = checkPending(db, paperId, attempt);
  await setTeach(workbook, paperId, attempt, 1, true);
  await pending(2);
  await erase(db, id('erase'), erased.id, 1, 'activity.recordWorkbookCorrection');
  expect((await detail())?.corrections?.q1?.id).toBe(withdrawn.id);
  await pending(2, 'q1');
  await write([{ kind: 'retract', id: withdrawn.id, expectedRev: 1 as Revision }], 374);
  expect((await detail())?.corrections?.q1?.id).toBe(hidden.id);
  await pending(2);
  await mutateFactAccess(db, hidden.id, { purpose: ['teaching'] });
  expect((await detail())?.corrections).toBeUndefined();
  await pending(2, 'q1');
  const hold = await companionHolder(db);
  for (const target of [attempt, conceptId]) {
    await hold('hold-' + target, target, true);
    // 此处只有一个概念。直接暂缓或通过旧作答暂缓时，成长线不再推荐该概念做新题。
    expect((await openTransparency(db).memoryOverview()).weaknessSummary)
      .toMatchObject({ sampleCount: 0, priorityConcepts: [], topErrorStages: [] });
    await hold('release-' + target, target, false);
    await pending(2, 'q1');
  }
  await mutateFactAccess(db, hidden.id, { purpose: ['storage'] });
  await mutateFactAccess(db, attempt, { bumpEpoch: true });
  expect((await detail())?.corrections).toBeUndefined();
  await pending(2, 'q1');
  // 令代次差也与修订差相等，确保逐版核验能独立拒绝中途实改。
  await editAndRevert(db, attempt, 2, { answers: { q1: '4' } }, 375, 1);
  expect([await detail(), (await detail())?.corrections]).toMatchObject([
    { rev: 4, correctionItemIds: ['q1'] }, undefined,
  ]);
  await pending(4, 'q1');
});

studioPgTest('MAN-403 本人订正反思在纯授权变更后保留，暂缓原卷/作答/依据/订正事实时立即隐藏与阻断，读取无 N+1', async db => {
  const base = await weaknessFixture(db);
  const { workbook, submit, savePaper, watermark } = base;
  const attempt = id('hold-403');
  const note = '刹车距离计算漏看初速度方向';
  await submit('hold-403');
  const saved = await workbook.correct(paperId, attempt, { attemptRev: 1, itemId: 'q1', note }, watermark);
  const detail = async () => (await workbook.get(paperId)).attempts.find(a => a.id === attempt);
  await setTeach(workbook, paperId, attempt, 1, true);
  expect((await detail())?.corrections?.q1?.note).toBe(note);
  const hold = await companionHolder(db);
  const expectBlocked = (p: FactId, a: FactId, rev: number, itemId: string, extra?: string) =>
    expect(workbook.correct(p, a, { attemptRev: rev, itemId, ...(extra ? { note: extra } : {}) }, watermark))
      .rejects.toMatchObject({ status: 409 });
  await hold('hold-attempt-403', attempt, true);
  expect([(await detail())?.corrections, (await detail())?.correctedItemIds]).toEqual([undefined, undefined]);
  await expectBlocked(paperId, attempt, 2, 'q1');
  await expectBlocked(paperId, attempt, 2, 'q1', note);
  await hold('release-attempt-403', attempt, false);
  expect((await detail())?.corrections?.q1?.note).toBe(note);
  const holdPaper = await putHold(db, id('hold-paper-403'), paperId);
  expect((await detail())?.corrections).toBeUndefined();
  await expectBlocked(paperId, attempt, 2, 'q1');
  await mutateFactAccess(db, holdPaper, { retract: true });
  expect((await detail())?.corrections?.q1?.note).toBe(note);
  await seedMemoryHold(db, id('hold-corr-403'), saved.id);
  expect([(await detail())?.corrections, (await detail())?.correctedItemIds]).toEqual([undefined, undefined]);

  const linkedPaper = id('hold-403-linked'), matId = id('hold-403-mat'), photoId = id('hold-403-photo');
  const { source: src, item } = await sourcedQuestion(base, 'hold-403-src');
  await seedStudioFacts(db, [
    matSeed(matId, topic, topic),
    [photoId, 'capture.source', {
      kind: 'photo', retentionPolicy: 'retained', occurredAt: null, recordedAt: null,
      originals: [{ blobRef: photoId, name: 'a.png', mediaType: 'image/png', size: 8, sha256: 'a'.repeat(64) }],
      unit: { kind: 'capture', title: '照片', blocks: [] },
      workbookAttachment: { paperId: linkedPaper, itemId: 'q2', scope: 'inherit' },
    }, ['storage']],
  ]);
  const q2 = rubricItem('q2', '写推导', '步骤完整');
  await savePaper('hold-403-lp', linkedPaper, [item, q2], { materialId: matId });
  const sub = async (req: string) => {
    const res = await workbook.submit(linkedPaper, {
      requestId: id(req), paperRev: 1, answers: { q1: '1', q2: '见照片' },
      questionAttachments: { q2: [{ originalId: photoId, rev: 1 }] },
    });
    const attId = factId(res.attempts.find(a => a.requestId === id(req))!.id);
    await assess(db, linkedPaper, attId, q2, {
      verdict: 'partial', mode: 'following',
      extraInputs: [{ id: photoId, rev: 1, accessEpoch: '0', mode: 'following' }],
    });
    for (const itemId of ['q1', 'q2']) {
      await workbook.correct(linkedPaper, attId, { attemptRev: 1, itemId, note: itemId + '反思' }, watermark);
    }
    return attId;
  };
  const att1 = await sub('hold-403-a1');
  await sub('hold-403-a2');
  for (const [label, target, itemId] of [
    ['mat', matId, 'q1'], ['src', factId(src.id), 'q1'], ['photo', photoId, 'q2'],
  ] as const) {
    const holdId = await putHold(db, id(`hold-${label}-403`), target);
    expect((await workbook.get(linkedPaper)).attempts.find(a => a.id === att1)?.corrections?.[itemId]).toBeUndefined();
    await expectBlocked(linkedPaper, att1, 1, itemId);
    await mutateFactAccess(db, holdId, { retract: true });
  }
  const origSnap = db.snapshot.bind(db);
  const holdTargets: string[] = [];
  using _snap = vi.spyOn(db, 'snapshot').mockImplementation((scope, read, opts) => origSnap(scope, tx => {
    const origQuery = tx.query;
    vi.spyOn(tx, 'query').mockImplementation((sql, params) => {
      if (sql.includes('companion.memoryHold') && typeof params?.[1] === 'string') holdTargets.push(params[1]);
      return origQuery(sql, params);
    });
    return read(tx);
  }, opts));
  expect((await workbook.get(linkedPaper)).attempts).toHaveLength(2);
  for (const target of [linkedPaper, matId, src.id, photoId]) {
    expect(holdTargets.filter(t => t === target)).toHaveLength(1);
  }
});

studioPgTest('MAN-388 未关联概念的待订正卷复核书签依据并按本人可读的学科别名排除', async db => {
  const base = await fixture(db);
  const { activity, saveExam, question, now } = base;
  const title = '数学练习';
  const { paper: target, attempt } = await seedPaperAttempt(base, {
    paperKey: 'pending', attemptKey: 'pending-answer', title, questions: [{ ...question, conceptIds: [] }],
  });
  await seedStudioFacts(db, [
    [id('local'), 'content.asset', { kind: 'discipline', title: '数学', key: '数A', blocks: [] }, ['storage']],
  ]);
  await saveExam(2, []);
  const organizer = orgAt(db, base, () => now);
  const params = qs({ timeZone: 'UTC', format: 'html' });
  expect((await organizer.today(params)).examTaper?.pocketTopics).toContain(title);
  const segment = (await organizer.commuteAudio(params)).segments.find(s => s.spokenText.includes(title))!;
  await checkBookmarkEpochs(db, organizer, params, segment.segmentId, [target, attempt]);
  await addRefusal(db, activity, 'alias-388', 'refusal', '不要推数A');
  const filtered = await organizer.today(params);
  expect([filtered.items.some(i => i.candidate.open?.id === target), filtered.examTaper?.pocketTopics?.includes(title)])
    .toEqual([false, false]);
  expectNoLeaks([await organizer.pocketCheatsheet(params), await organizer.commuteAudio(params)], [title]);
});

studioPgTest('MAN-388 暂缓同卷错题仍保留独立答对项，拒绝仅本人可读的上游学科后不再推荐它', async db => {
  const base = await fixture(db);
  const { activity, send, createConcept, saveExam, question, now } = base;
  const peer = id('peer');
  const discipline = id('subject');
  const params = qs({ timeZone: 'UTC', format: 'html' });
  await createConcept('peer', peer, '合并同类项');
  await linkConfusable(send, 'contrast', id('contrast'), peer);
  const { paper: target, attempt } = await seedPaperAttempt(base, {
    paperKey: 'mixed', attemptKey: 'mixed-answer', display: ['q1', 'q2'], answer: { q1: '1', q2: '2' },
    questions: [question, { ...question, id: 'q2', prompt: '解 2x+x=6', conceptIds: [peer] }],
  });
  {
    await using python = scopedPython();
    const evaluated = orgAt(db, base, () => now, python);
    const segment = (await evaluated.commuteAudio(params)).segments.find(s => s.conceptId === peer)!;
    await checkBookmarkEpochs(db, evaluated, params, segment.segmentId, [id('contrast')]);
  }
  const organizer = orgAt(db, base, () => now);
  const items = async () => (await organizer.pocketCheatsheet(params)).data.panels[1].items.map(i => [i.id, i.tag]);
  expect(await items()).toEqual([[conceptId, '薄弱概念'], [peer, '已稳要点']]);
  await (await companionHolder(db))('hold', attempt, true);
  expect(await items()).toEqual([[peer, '已稳要点']]);
  await linkSubject(db, peer, discipline, id('edge'), '数学', ['storage', 'teaching']);
  await mutateFactAccess(db, discipline, { purpose: ['storage'] });
  expect(await items()).toEqual([[peer, '已稳要点']]);
  await saveExam(1, ['数学']);
  const compare = async (visible: boolean) => {
    const [today, list, audio] = await Promise.all([
      organizer.today(params), items(), organizer.commuteAudio(params),
    ]);
    expect([
      today.examTaper?.stableTopics, Boolean(today.steadyStateNote?.lines[0].includes('合并同类项')),
      list, audio.segments.some(s => s.conceptId === peer),
    ]).toEqual([visible ? ['合并同类项'] : [], visible, visible ? [[peer, '已稳要点']] : [], visible]);
  };
  await compare(false);
  await mutateFactAccess(db, discipline, { purpose: ['storage', 'teaching'] });
  await compare(true);
  const segmentId = (await organizer.commuteAudio(params)).segments.find(s => s.conceptId === peer)!.segmentId;
  await checkBookmarkEpochs(db, organizer, params, segmentId, [discipline, id('edge'), attempt, target], discipline);
  await cycleTeaching(db, peer, compare);
  // 复学日没有考前范围。本人可见两个上游学科，获准教学的只有数学。
  const paramsAfter = qs({ timeZone: 'UTC', lastOpenedAt: shiftIso(now, -10 * DAY_MS) });
  const resumed = orgAt(db, base, () => shiftIso(now, 2 * DAY_MS));
  const dayAfter = await resumed.today(paramsAfter);
  expect(dayAfter.reentryPlan).toMatchObject({ triggered: false, inactiveDays: 12, probeItems: [] });
  // 改期后仍固定在同一个学习日，单独检验回归和权限，避免多过几天使稳定度发生变化。
  await saveExam(12, ['数学'], 'later-388', 1);
  const checkReentry = async (visible: boolean) => {
    const today = await resumed.today(paramsAfter);
    expect([
      today.reentryPlan?.triggered, Boolean(today.steadyStateNote?.lines[0].includes('合并同类项')),
      JSON.stringify(today.reentryPlan).includes(peer),
    ]).toEqual([true, visible, visible]);
  };
  await linkSubject(db, peer, id('physics'), id('other-edge'), '物理');
  await checkReentry(true);
  await addRefusal(db, activity, 'refuse-388', 'refusal', '不要推数学');
  await checkReentry(false);
  await saveExam(1, ['数学'], 'restore-388', 2);
  await compare(false);
  await mutateFactAccess(db, discipline, { purpose: ['storage'] });
  await saveExam(12, ['数学'], 'later-private-388', 3);
  await checkReentry(false);
  await saveExam(1, [], 'scope', 4);
  await compare(false);
  expectNoLeaks([await organizer.pocketCheatsheet(params), await organizer.commuteAudio(params)], ['合并同类项']);
});

studioPgTest('MAN-433 中性卷名逐题核对本人拒绝的上游别名和直接学科，解除后仅恢复未订正项', async db => {
  const base = await fixture(db);
  const { activity, send, workbook, question, timeZone } = base;
  const grade = id('grade');
  const physics = id('motion');
  const chemistry = id('reaction');
  const subject = id('subject');
  const wsConcept = (title: string, tags: string[]) =>
    ({ kind: 'concept', title, body: title, basis: [], tags, links: [] });
  await seedStudioFacts(db, [
    [physics, 'activity.workspaceEntry', wsConcept('匀速', []), ['storage']],
    [chemistry, 'activity.workspaceEntry', wsConcept('置换', ['学科：化学']), ['storage', 'teaching']],
  ]);
  await linkSubject(db, physics, subject, id('edge'), '物理', ['storage'], '物A');
  const q2 = rubricItem('q2', '说明反应', '解释', [chemistry]);
  const { paper: target, attempt } = await seedPaperAttempt(base, {
    paperKey: 'weekly', attemptKey: 'weekly-attempt', title: '周测一', answer: { q1: '1', q2: '接近' },
    questions: [{ ...question, conceptIds: [conceptId, physics] }, q2],
  });
  await assess(db, target, attempt, q2, { id: grade, verdict: 'partial' });
  const organizer = orgAt(db, base);
  await using server = await startStudioHttp(db, { organizer, workbook });
  const api = studioJsonApi<Awaited<ReturnType<typeof organizer.today>>>(server.origin);
  const pending = async () => (await api('GET', `/api/today?timeZone=${timeZone}`)).body.items
    .find(i => i.candidate.id === `correction:${target}@1`)?.candidate;
  expect(await pending())
    .toMatchObject({ minutes: 6, pendingCorrection: { itemIds: ['q1', 'q2'], incorrectCount: 1, partialCount: 1 } });
  await addRefusal(db, activity, 'refuse-433', 'omit', '不要推物A', [subject]);
  expect(await pending()).toMatchObject({
    minutes: 3, reason: expect.stringContaining('1 道部分正确'), evidence: [attempt + '@1', grade + '@1'],
    pendingCorrection: {
      itemIds: ['q2'], incorrectCount: 0, partialCount: 1,
      itemAttempts: [{ itemId: 'q2', attemptId: attempt, attemptRev: 1 }],
    },
  });
  await addRefusal(db, activity, 'refuse-433-2', 'omit2', '不要推化学', [chemistry]);
  expect(await pending()).toBeUndefined();
  await send('activity.recordWorkbookCorrection', 'correct', {
    id: id('fix'), data: { paperId: target, attempt: { id: attempt, rev: 1 }, itemId: 'q1' },
  });
  await mutateFactAccess(db, [id('omit'), id('omit2')], { retract: true });
  expect((await pending())?.pendingCorrection?.itemIds).toEqual(['q2']);
});

studioPgTest('MAN-388 直接学科不遮蔽仅本人可读的上游学科拒绝', async db => {
  const base = await fixture(db);
  const { activity, question, now } = base;
  const concept = id('tagged');
  const title = '变化率';
  await seedStudioFacts(db, [[
    concept, 'activity.workspaceEntry',
    { kind: 'concept', title, body: title, basis: [], tags: ['学科：数学'], links: [] }, ['storage', 'teaching'],
  ]]);
  await linkSubject(db, concept, id('physics'), id('origin'), '物理');
  await seedPaperAttempt(base, {
    paperKey: 'tagged-paper', attemptKey: 'tagged-answer',
    questions: [{ ...question, conceptIds: [concept] }], answer: '2', display: ['q1'],
  });
  const organizer = orgAt(db, base, () => now);
  const params = qs({ timeZone: 'UTC', format: 'html', lastOpenedAt: shiftIso(now, -10 * DAY_MS) });
  const check = async (visible: boolean) => {
    const [today, sheet, audio] = await Promise.all([
      organizer.today(params), organizer.pocketCheatsheet(params), organizer.commuteAudio(params),
    ]);
    expect([
      Boolean(today.steadyStateNote?.lines[0].includes(title)), JSON.stringify(today.reentryPlan).includes(concept),
      sheet.data.panels[1].items.some(i => i.id === concept), Boolean(sheet.html?.includes(title)),
      audio.segments.some(s => s.conceptId === concept),
    ]).toEqual(Array(5).fill(visible));
  };
  await check(true);
  await addRefusal(db, activity, 'tagged-388', 'refusal', '不要推物理');
  await check(false);
});

studioPgTest('MAN-388 考试日只有错因时仍向本人揭晓自留口诀，撤权后停止使用', async db => {
  const base = await fixture(db);
  const { activity, saveExam, now, paper, submit, host } = base;
  const organizer = orgAt(db, base, () => now);
  const params = qs({ timeZone: 'UTC' });
  const sourceRefs: CrystalSourceRef[] = [];
  for (const key of ['one', 'two', 'three']) {
    const { attempt } = await seedPaperAttempt(base, {
      paperKey: key + '-paper', attemptKey: key, questions: paper.questions, grant: true,
    });
    const fact = await host.snapshot(tx => host.read(tx, 'teaching').fact(attempt, { mode: 'following' }));
    sourceRefs.push({ id: attempt, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, itemId: 'q1' });
  }
  await seedStudioFacts(db, [
    [id('crystal'), 'companion.mistakeCrystal', { conceptId, patternKey: 'sign', rule: '检查移项符号', sourceRefs }],
  ]);
  await saveExam(0);
  await submit('own');
  const text = '过桥先变号';
  const memo = await saveTakeaway(openTakeaway(db, activity), paperId, id('own'), 'memo', text);
  const check = async (visible: boolean) => {
    const [sheet, audio, today] = await Promise.all([
      organizer.pocketCheatsheet(qs({ timeZone: 'UTC', format: 'html' })),
      organizer.commuteAudio(params), organizer.today(params),
    ]);
    expect([today.c5Summary.mistakeCrystalCount, sheet.data.panels[1].items.length]).toEqual([visible ? 1 : 0, 0]);
    if (!visible) {
      expect(sheet.data.panels[0].items).toEqual([]);
      return expectNoLeaks([sheet, audio, today], ['检查移项符号', text]);
    }
    const seg = audio.segments.find(s => s.sourceFactId);
    expect([
      sheet.data.panels[0].items[0]?.detail.includes(text), sheet.html?.includes('检查移项符号'),
      seg?.spokenText.includes('检查移项符号'), seg?.retrievalCue?.revealText.includes(text),
      [seg?.spokenText, seg?.retrievalCue?.narrationText].join('').includes(text),
    ]).toEqual([true, true, true, true, false]);
  };
  await check(true);
  const seg = (await organizer.commuteAudio(params)).segments.find(s => s.sourceFactId)!;
  await checkBookmarkEpochs(db, organizer, params, seg.segmentId, [memo.id]);
  await cycleTeaching(db, conceptId, check);
  await addRefusal(db, activity, 'omit-388', 'omit', '不要推' + topic);
  await check(false);
});

studioPgTest('MAN-392 整卡按日、版次与授权核对，选项重试不重复记笔记', async db => {
  const base = await fixture(db);
  const { saveExam, workbook, now, submit, evidence } = base;
  await saveExam(1);
  await displayPaperItems(workbook, paperId, 1, ['q1']);
  await submit('first');
  const before = await evidence();
  let at = now;
  const organizer = orgAt(db, base, () => at);
  const { data } = await organizer.pocketCheatsheet(qs({ timeZone: 'UTC', format: 'html' }));
  const { version, generatedDate, timeZone } = data;
  const marks = data.panels.flatMap(p => p.items)
    .map(({ code, title }, i) => ({ code, topic: title, mark: i ? 'flagged' : 'checked' }));
  const input = { requestId: id('pocket'), version, generatedDate, timeZone, marks, deletionWatermark: '0' };
  const save = (patch = {}) => organizer.reconcilePocketCheatsheet({ ...input, ...patch }, '0');
  for (const patch of [{ version: '' }, { generatedDate: '2000-01-01' }, { marks: [...marks, marks[0]] },
    { marks: [{ ...marks[0], topic: '另一项' }] }, { marks: [{ ...marks[0], code: 'PK-99' }] }]) {
    await expect(save(patch)).rejects.toMatchObject({ status: 409 });
  }
  at = shiftIso(now, DAY_MS);
  await expect(save()).rejects.toMatchObject({ status: 409 });
  at = now;
  expect((await organizer.snapshot()).notes).toHaveLength(0);
  const [first, retry] = await Promise.all([save(), save()]);
  expect([first, retry, (await organizer.snapshot()).notes.map(n => n.id).sort(), await evidence()]).toMatchObject([
    { stabilizedCount: 1, flaggedCount: 1 }, first,
    [first.acknowledgment!.id, first.notesCreated[0]!.id].sort(), before,
  ]);
  await mutateFactAccess(db, conceptId, { bumpEpoch: true });
  await expect(save({ requestId: id('old') })).rejects.toMatchObject({ status: 409 });
  await erase(db, id('erase-pocket'), first.acknowledgment!.id, 1, 'activity.organizerCreateNote');
  await expect(save()).rejects.toMatchObject({ code: 'deletion_watermark_stale' });
  expect((await organizer.snapshot()).notes).toHaveLength(1);
});

studioPgTest('MAN-388 同一概念从未测到独立错答，日常与考前的材料、今天、纸卡和串讲一致', async db => {
  const base = await fixture(db);
  const { saveExam, now, firstAnswer, timeZone } = base;
  await using python = scopedPython();
  const organizer = orgAt(db, base, () => now, python);
  const transparency = pyTransparency(db, python);
  const params = qs({ timeZone, format: 'html' });
  const compare = async (tested: boolean, exam: boolean) => {
    const [graph, today, { data, html }, audio] = await Promise.all([
      transparency.knowledgeGraph(), organizer.today(params),
      organizer.pocketCheatsheet(params), organizer.commuteAudio(params),
    ]);
    expect([
      graph.nodes.find(n => n.id === conceptId)?.mastery.independentCount,
      data.panels[1].items.map(i => [i.id, i.tag]), Boolean(html?.includes(topic)),
      audio.segments.some(s => s.conceptId === conceptId && s.spokenText.includes(topic)),
    ]).toEqual([tested ? 1 : 0, tested ? [[conceptId, '薄弱概念']] : [], tested, tested]);
    if (exam) {
      expect(today.examTaper?.pocketTopics).toEqual(tested ? [topic] : []);
      expect(today.examTaper?.stableTopics).not.toContain(topic);
    }
  };
  await compare(false, false);
  const proposed = async () => (await organizer.today(params)).items.some(i => i.candidate.open?.id === conceptId);
  expect(await proposed()).toBe(true);
  await mutateFactAccess(db, conceptId, { purpose: ['storage'] });
  expect(await proposed()).toBe(false);
  await mutateFactAccess(db, conceptId, { purpose: ['storage', 'teaching'] });
  await saveExam(1);
  await compare(false, true);
  await firstAnswer();
  await compare(true, true);
  await saveExam(7, [topic], 'later', 1);
  await compare(true, false);
});

studioPgTest('MAN-567 仅撤回交入凭据的后台用途时，原件同步退出巡检与出题', async db => {
  const { host } = await fixture(db);
  const material = id('material'), doc = intakeIdFor(material);
  const page = id('page');
  const linked = id('linked');
  const cap = id('capture');
  const grants = ['storage', 'teaching', 'background-research'];
  const blocks = [{ id: 'b', parentId: null, body: { kind: 'text', text: topic } }];
  await seedStudioFacts(db, [
    [page, 'content.textbookPage', { title: topic, blocks }],
    [cap, 'capture.source', {
      kind: 'text', retentionPolicy: 'retained', originals: [], occurredAt: null, recordedAt: null,
      unit: { kind: 'capture', title: topic, blocks: [] },
    }],
    matSeed(material, topic, topic, grants),
    [linked, 'content.textbookPage', {
      title: topic, blocks, basis: [{ id: material, type: 'activity.textMaterial', rev: 1, epoch: '0' }],
    }, grants],
    [doc, 'activity.intakeDocument', { materialId: material, purposePreset: 'learning' }, grants],
  ]);
  const inspect = (manual: boolean, expected: boolean) => host.snapshot(async tx => {
    const nowMs = Date.now();
    const { snap, snapshots } = await readMaintenanceGraph(tx, nowMs, manual, () => true);
    const input = extractMaintenanceInputFromFlow(snap, { nowMs, currentDate: '2026-04-04' });
    const authored = buildAuthoringBasis({
      snap, conceptId, mode: 'concept_gap', heldFactIds: new Set(), prioritySourceIds: [material],
    });
    expect([
      snapshots.has(page), snapshots.has(cap), snapshots.has(linked), snapshots.has(doc),
      input.recentSignals.some(s => s.id === material), authored.sourceSnippets.some(s => s.id === material),
      authored.witnessFactIds.includes(material),
    ]).toEqual([manual, manual, ...Array(5).fill(expected)]);
  });
  await inspect(false, true);
  await mutateFactAccess(db, doc, { purpose: ['storage', 'teaching'], bumpEpoch: true });
  await inspect(false, false);
  await inspect(true, true);
});

studioPgTest('MAN-512 无认知槽时，巡检只按当前获准的独立证据选题', async db => {
  const { host, workbook, send, firstAnswer, evidence } = await fixture(db, { researchConcept: true });
  const attempt = id('first');
  const inspect = (manual: boolean, deny?: string) => host.snapshot(async tx => {
    const nowMs = Date.now();
    const { snap } = await readMaintenanceGraph(tx, nowMs, manual, f => f.ref.id !== deny);
    const input = extractMaintenanceInputFromFlow(snap, { nowMs, currentDate: '2026-04-04' });
    const authored = buildAuthoringBasis({ snap, conceptId, mode: 'concept_gap', heldFactIds: new Set() });
    const candidate = input.concepts.find(c => c.id === conceptId);
    expect([authored.mastery.level, authored.mastery.independentCount, authored.witnessFactIds.includes(attempt)])
      .toEqual([candidate?.masteryLevel, candidate?.independentCount, candidate?.beliefState === 'observed']);
    return { ...candidate, basis: snap.masteryBasisByConcept?.get(conceptId) ?? [] };
  });
  const unknown = { masteryLevel: 'unknown', beliefState: 'unknown', attemptCount: 0, basis: [] };
  const observed = {
    masteryLevel: 'fragile', beliefState: 'observed', independentCount: 1, attemptCount: 1,
    basis: expect.arrayContaining([attempt]),
  };
  const outcome = (deny?: string, localHour = 12) => host.snapshot(async tx => (await collectCalibration(tx, {
    guard: { localHour }, focusId: attempt, maySend: fact => fact.ref.id !== deny,
  }))?.recentOutcome);
  await firstAnswer();
  expect([(await evidence()).attempts, await inspect(true), await outcome()])
    .toMatchObject([[{ itemId: 'q1', exposure: 'independent', outcome: 'incorrect' }], unknown, undefined]);
  await setTeach(workbook, paperId, attempt, 1, true);
  expect([
    await outcome(), await outcome(conceptId), await outcome(paperId), await outcome(undefined, 23),
    await inspect(true), await inspect(false), await inspect(true, attempt),
  ]).toMatchObject(['incorrect', undefined, undefined, undefined, observed, unknown, unknown]);
  await setResearch(send, 'allow', paperId, attempt, 2, true);
  expect([await inspect(false), await inspect(false, paperId)]).toMatchObject([observed, { beliefState: 'unknown' }]);
  const hold = await companionHolder(db);
  await hold('pause-true', attempt, true);
  expect([await inspect(false), await inspect(true)]).toMatchObject([unknown, unknown]);
  await hold('pause-false', attempt, false);
  expect(await inspect(false)).toMatchObject(observed);
  await setResearch(send, 'withdraw', paperId, attempt, 3, false);
  expect([await inspect(false), await inspect(true)]).toMatchObject([unknown, observed]);
  await erase(db, id('erase-attempt'), attempt, 4, 'activity.submitWorkbookAttempt');
  expect([await inspect(true), await inspect(false)]).toMatchObject([unknown, unknown]);
});

studioPgTest('MAN-337 同伴授权开关和研究用途变更保留首次独立错答、概念脉络及考前留神盘', async db => {
  const base = await fixture(db);
  const { send, saveExam, workbook, now, firstAnswer, submit, evidence } = base;
  await saveExam(1);
  const attemptId = await firstAnswer();
  await using python = scopedPython();
  const organizer = orgAt(db, base, () => now, python);
  const transparency = pyTransparency(db, python);
  const assertPreserved = async (paperRev: number, attemptRev: number) => {
    const [ev, graph, overview, today] = await Promise.all([
      evidence(), transparency.knowledgeGraph(), transparency.memoryOverview(),
      organizer.today(qs({ timeZone: 'UTC' })),
    ]);
    expect([
      ev.attempts, graph.nodes.find(n => n.id === conceptId)?.mastery,
      overview.conceptProfiles.find(c => c.conceptId === conceptId),
      overview.memoryNetwork.threads.find(t => t.conceptId === conceptId),
      overview.weaknessSummary.sampleCount, today.steadyStateNote?.lines[1].includes(`留神盘：${topic}`),
      today.examTaper?.pocketTopics?.includes(topic),
    ]).toMatchObject([
      [{
        submission: { id: attemptId, rev: attemptRev }, conceptId, itemId: 'q1', exposure: 'independent',
        outcome: 'incorrect',
        basisRefs: expect.arrayContaining([expect.objectContaining({ id: paperId, rev: paperRev })]),
      }],
      { independentCount: 1 }, { independentCount: 1, evidenceRefs: [{ id: attemptId, rev: attemptRev }] },
      {
        status: 'fragile', attempts: [{ verdict: 'incorrect', occurredAt: now }],
        companionHref: `/companion?record=attempt&id=${attemptId}&rev=${attemptRev}`,
      }, 1, true, true,
    ]);
  };
  await assertPreserved(1, 1);
  for (const [rev, enabled] of [[1, true], [2, false]] as const) {
    await setTeach(workbook, paperId, attemptId, rev, enabled);
    await assertPreserved(rev + 1, rev + 1);
    expect((await evidence('teaching')).attempts).toMatchObject(enabled ? [{ exposure: 'independent' }] : []);
  }
  for (const [rev, allowed] of [[3, true], [4, false]] as const) {
    await setResearch(send, `research-${rev}`, paperId, attemptId, rev, allowed);
    await assertPreserved(3, rev + 1);
  }
  await displayPaperItems(workbook, paperId, 3, ['q1']);
  await submit('retry');
  const afterRetry = await evidence();
  expect([afterRetry.attempts, afterRetry.unassistedRetries?.has(`${id('retry')}:1:q1`)])
    .toMatchObject([[{ submission: { id: attemptId }, exposure: 'independent' }], true]);
}, { timeout: 30_000 });

studioPgTest('MAN-673 暂缓、撤权或擦除前次作答后，同题重试不升格为新题', async db => {
  const base = await fixture(db);
  const { workbook, question, firstAnswer, now } = base;
  const prior = await firstAnswer('2', shiftIso(now, -MIN_MS));
  await seedPaperAttempt(base, {
    paperKey: 'next-paper', attemptKey: 'next', questions: [question], answer: '2', display: ['q1'], grant: true,
  });
  await setTeach(workbook, paperId, prior, 1, true);
  await using python = scopedPython();
  using derive = vi.spyOn(python, 'derive');
  const transparency = pyTransparency(db, python);
  const inspect = async (hidden: boolean) => {
    derive.mockClear();
    await transparency.knowledgeGraph(qs({ purpose: 'teaching' }));
    const slice = derive.mock.calls.find(([key]) => key === 'learner/cognition@6.1')?.[1];
    expect((slice as { events: { item_novelty: string }[] }).events.map(e => e.item_novelty))
      .toEqual(hidden ? ['same'] : ['isomorphic', 'same']);
    if (hidden) expectNoLeaks(slice, [prior, paperId, question.prompt]);
  };
  await inspect(false);
  const hold = await companionHolder(db);
  for (const held of [true, false]) {
    await hold('hold-' + held, prior, held);
    await inspect(held);
  }
  await setTeach(workbook, paperId, prior, 2, false);
  await inspect(true);
  await erase(db, id('erase-prior'), prior, 3, 'activity.submitWorkbookAttempt');
  await inspect(true);
});

for (const hidden of ['source', 'edge', 'submission']) {
  studioPgTest(`MAN-673 先答题再建概念，隐藏 ${hidden} 不得使重试获得新颖性`, async db => {
    const base = await fixture(db);
    const { send, createConcept, workbook, question, now } = base;
  const { source, item } = await sourcedQuestion(base);
    const late = id('late-concept');
  const { conceptIds, ...unbound } = item;
    const { paper: old, attempt: prior } = await seedPaperAttempt(base, {
    paperKey: 'old', attemptKey: 'prior', questions: [unbound],
      answer: '2', submittedAt: shiftIso(now, -MIN_MS), display: ['q1'], grant: true,
    });
    await createConcept('late', late, '移项变号');
    await linkSource(send, source, 'edge', late);
    await seedPaperAttempt(base, {
      paperKey: 'next-paper', attemptKey: 'next', questions: [{ ...question, conceptIds: [late] }],
      answer: '2', display: ['q1'], grant: true,
    });
    const check = async (blocked: boolean) => {
      const events = await readCognitionEvents(db);
      expect.soft(events.map(e => (e as { item_novelty: string }).item_novelty))
        .toEqual(blocked ? ['same'] : ['isomorphic', 'same']);
      if (blocked) expectNoLeaks(events, [prior, old, source.id]);
    };
    await check(false);
    if (hidden !== 'submission') {
      const target = id(hidden);
      // The command no longer creates these holds, but legacy source and edge holds still apply.
      const marker = await putHold(db, factId(stableId('memory-hold', target)), target);
      await check(true);
      await mutateFactAccess(db, marker, { retract: true });
      await check(false);
      await mutateFactAccess(db, target, { purpose: ['storage'], bumpEpoch: true });
    } else {
      await setTeach(workbook, old, prior, 2, false);
      await check(true);
      await erase(db, id('erase'), prior, 3, 'activity.submitWorkbookAttempt');
    }
    await check(true);
  });
}

studioPgTest('MAN-673 判分依据失效不能为重试提供新颖性', async db => {
  const base = await fixture(db);
  const { host, workbook, question, firstAnswer, now } = base;
  const essay = rubricItem('q1', question.prompt, '说明移项步骤');
  const { paper, attempt: prior } = await seedPaperAttempt(base, {
    paperKey: 'rubric-paper', attemptKey: 'rubric-answer', questions: [essay], answer: '2',
    submittedAt: shiftIso(now, -MIN_MS), display: ['q1'], grant: true,
  });
  const witness = await host.snapshot(tx => host.read(tx, 'teaching').fact(prior, { mode: 'following' }));
  await assess(db, paper, prior, essay, {
    purpose: 'teaching', paperRev: 2, attemptRev: witness.ref.rev, accessEpoch: witness.accessEpoch, evidence: ['2'],
  });
  const retry = await firstAnswer('2');
  await setTeach(workbook, paperId, retry, 1, true);
  expect(await readCognitionEvents(db)).toMatchObject([{ item_novelty: 'isomorphic' }, { item_novelty: 'same' }]);
  await mutateFactAccess(db, prior, { bumpEpoch: true });
  expect(await readCognitionEvents(db)).toMatchObject([{ item_novelty: 'same' }]);
});

studioPgTest('MAN-673 没有可见连边时仍盘点不可读的受控后测', async db => {
  const { workbook, firstAnswer } = await fixture(db);
  const prior = id('hidden-posttest');
  await seedStudioFacts(db, [[prior, 'activity.retentionPosttestSubmission', {}, ['storage']]]);
  await setTeach(workbook, paperId, await firstAnswer('2'), 1, true);
  const events = await readCognitionEvents(db);
  expect(events).toMatchObject([{ item_novelty: 'same' }]);
  expectNoLeaks(events, [prior]);
});

studioPgTest('MAN-337 同日错答后连续答对三卷，授权后仍提示集中突击风险', async db => {
  const base = await fixture(db);
  const at = (i: number) => shiftIso(base.now, -(3 - i) * MIN_MS);
  await base.firstAnswer('1', at(0));
  for (const i of [1, 2, 3]) {
    await seedPaperAttempt(base, {
      paperKey: `paper-${i}`, attemptKey: `correct-${i}`, display: ['q1'], answer: '2', submittedAt: at(i),
      questions: [{ ...base.question, prompt: `解方程 x-${i}=${2 - i}` }],
    });
  }
  await using python = scopedPython();
  const transparency = pyTransparency(db, python);
  const assertRisk = async () =>
    expect((await transparency.knowledgeGraph()).nodes.find(n => n.id === conceptId)?.mastery)
      .toMatchObject({ independentCount: 4, crammingRisk: true });
  await assertRisk();
  await setTeach(base.workbook, paperId, id('first'), 1, true);
  await assertRisk();
});

studioPgTest('MAN-337 第二版的提示在第三版收权后仍阻断独立掌握度', async db => {
  const { send, workbook, submit, evidence } = await fixture(db);
  const issuance = { id: paperId, rev: 2 };
  await send('activity.setWorkspaceTeaching', 'grant', { id: paperId, expectedRev: 1, enabled: true });
  await displayPaperItems(workbook, paperId, 2, ['q1']);
  await send('activity.recordHelpExposure', 'hint', {
    id: id('hint'), data: {
      kind: 'displayed', mount: { activityId: paperId, issuance, item: { itemId: 'q1' } },
      alsoAppliesTo: [], content: issuance, step: { kind: 'hint_l1', order: 1 },
    },
  });
  await submit('helped');
  await send('activity.setWorkspaceTeaching', 'revoke', { id: paperId, expectedRev: 2, enabled: false });
  expect([
    (await evidence()).attempts,
    (await openTransparency(db).knowledgeGraph()).nodes.find(n => n.id === conceptId)?.mastery.independentCount,
  ]).toMatchObject([[{ exposure: 'exposed', helpLevel: 'hint_l1' }], 0]);
});

studioPgTest('MAN-337 展示后改题再交卷，不能用旧版见证证明新版作答独立', async db => {
  const { host, workbook, question, paper, submit, evidence } = await fixture(db);
  await displayPaperItems(workbook, paperId, 1, ['q1']);
  await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
    kind: 'correct', id: paperId, expectedRev: 1 as Revision,
    data: { ...paper, questions: [{ ...question, prompt: '解方程 x+5=7' }] },
  }], 337);
  await submit('edited');
  expect([
    await host.snapshot(tx => revisionsOnlyChangeGrants(tx, paperId, 1 as Revision, 2 as Revision)),
    (await readOwn(db, id('edited'))).value, (await evidence()).attempts,
  ]).toMatchObject([
    false, { paper: { questions: [{ prompt: '解方程 x+5=7' }] }, feedback: [{ result: 'incorrect' }] }, [],
  ]);
});

studioPgTest('MAN-349 手动战役冷静护盾与考后休整同步静默图谱和我的干扰解释', async db => {
  const base = await fixture(db);
  const peerId = id('peer-concept');
  await base.createConcept('peer-concept', peerId, '方程合并同类项');
  await linkConfusable(base.send, 'confusable', id('confusable-edge'), peerId);
  await base.firstAnswer('2');
  await seedPaperAttempt(base, {
    paperKey: 'peer-paper', attemptKey: 'peer', display: ['q1'], answer: '2',
    questions: [{ ...base.question, prompt: '解 2x+x=6', conceptIds: [peerId] }],
  });
  await using python = scopedPython();
  const transparency = pyTransparency(db, python);
  const before = await transparency.knowledgeGraph();
  expect([before.calmShieldActive, before.nodes.find(n => n.id === conceptId)?.mastery.interferenceKind])
    .toEqual([false, 'retrieval']);
  await openStrategicAlignment(db).saveCampaign({ phase: 'shield' });
  const [graph, overview] = await Promise.all([transparency.knowledgeGraph(), transparency.memoryOverview()]);
  expect([graph.calmShieldActive, graph.examDecay.calmShieldActive, overview.calmShieldActive])
    .toEqual([true, true, true]);
  expect(graph.nodes.find(n => n.id === conceptId)?.mastery).not.toHaveProperty('interferenceKind');
  expect(overview.conceptProfiles.find(c => c.conceptId === conceptId)).not.toHaveProperty('interferenceKind');
}, { timeout: 30_000 });

for (const cross of [false, true]) {
  studioPgTest(`MAN-385 ${cross ? '跨科' : '单科'}作答按会话关联，切换用途保留原答，暂缓和撤权过滤样本`, async db => {
    const base = await fixture(db);
    const { send, workbook, createConcept } = base;
    const hold = await companionHolder(db);
    const overview = openTransparency(db).memoryOverview;
    const item = rubricItem('q1', '说明移项步骤', '说明等式性质');
    const keys = cross ? ['a', 'b'] : ['a', 'b', 'c'];
    for (const key of keys) {
      if (cross || key === 'a') {
        const title = key === 'a' ? '数学' : '物理';
        const source = id('discipline-' + key);
        const concept = id('concept-' + key);
        await send('content.saveDisciplineContext', 'subject-' + key, {
          id: source, purpose: ['storage', 'teaching'], title,
          discipline_context: {
            learningScope: title, mastery: '独立作答', assessment: ['独立推导'], boundaries: ['不超纲'],
          },
        });
        await createConcept('entity-' + key, concept, title + '推导', source);
        item.conceptIds = [conceptId, concept];
      } else {
        item.conceptIds = [conceptId];
      }
      const { paper: target, attempt } = await seedPaperAttempt(base, {
        paperKey: 'paper-' + key, attemptKey: key, questions: [item], display: [item.id], answer: '只写第一步',
      });
      await assess(db, target, attempt, item, {
        mode: 'following', verdict: 'incorrect', errorStage: 'execution', evidence: ['只写第一步'],
      });
    }
    expect((await overview()).metacognitiveHabits).toEqual([]);
    await seedStudioFacts(db, keys.map(key => [
      id('session-' + key), 'activity.studyTurn', {
        sessionId: id('session-' + key), caseId: 'companion', parentId: null, answer: '一起复盘',
        currentObject: { kind: 'attempt', id: id(key), rev: 1 },
      }, ['storage'],
    ]));
    const check = async (count: number) => {
      const res = await overview();
      expect([res.metacognitiveHabits, res.metacognitivePatterns.metacognitiveHabits, res.weaknessSummary.sampleCount])
        .toMatchObject([
          count === keys.length ? [{ sessionCount: count, evidenceCount: count, crossSubject: cross }] : [],
          res.metacognitiveHabits, count,
        ]);
      if (cross && count === keys.length) expect(res.metacognitiveHabits[0]?.subjects).toEqual(['数学', '物理']);
    };
    await check(keys.length);
    if (!cross) {
      const target = id('concept-a');
      await hold('hide-shared', target, true);
      const { weaknessSummary, memoryNetwork } = await overview();
      const visible = weaknessSummary.priorityConcepts.find(c => c.conceptId === conceptId);
      const thread = memoryNetwork.threads.find(t => t.conceptId === conceptId);
      expect([
        thread?.attempts.length, memoryNetwork.threads.find(t => t.conceptId === target)?.held,
        weaknessSummary.sampleCount, visible?.uncorrectedErrorCount, visible?.evidenceRefs.map(r => r.id),
      ]).toEqual([2, true, 2, 2, expect.arrayContaining([id('b'), id('c')])]);
      expectNoLeaks([thread, weaknessSummary], [id('a'), id('paper-a')]);
      {
        await using python = scopedPython();
        const res = await pyTransparency(db, python).memoryOverview();
        const active = res.weaknessSummary.priorityConcepts.find(c => c.conceptId === conceptId);
        const profile = res.conceptProfiles.find(c => c.conceptId === conceptId);
        expect([active?.retrievability, active?.retrievability]).toEqual([expect.any(Number), profile?.retrievability]);
      }
      await hold('restore-shared', target, false);
      await check(3);
      // 旧断言的范围现已不是该题关联概念。两代证据仍指向同一作答题位。
      const ref = { id: id('b'), rev: 1, accessEpoch: '0', direction: 'support' };
      for (const version of [1, 2]) {
        const assertion = id('assertion-' + version);
        const body = version === 1 ? { evidence: [{ ...ref, itemId: 'q1' }] } : {
          version, kind: 'observation', ttl: null, sticky: false, undo_token: id('undo'),
          evidence_refs: [{ ...ref, anchor: 'q1', excerpt: '只写第一步' }],
        };
        await seedStudioFacts(db, [[
          assertion, 'companion.memoryAssertion',
          { ...body, text: '复核原题', scope: { kind: 'object', object: id('note') } }, ['storage'],
        ]]);
        await hold('hide-' + version, assertion, true);
        await check(2);
        expectNoLeaks((await overview()).weaknessSummary, [id('paper-b')]);
        await hold('restore-' + version, assertion, false);
        await check(3);
      }
    }
    // 关闭时当前生效的评分退出证据流，重新授权后仍能匹配原会话。
    for (const [i, enabled] of [true, false, true].entries()) {
      await setTeach(workbook, id('paper-a'), id('a'), i + 1, enabled);
      await check(enabled ? keys.length : keys.length - 1);
    }
    for (const held of [true, false]) {
      await hold('hold-' + held, conceptId, held);
      await check(held ? 0 : keys.length);
    }
    await mutateFactAccess(db, id('a'), { purpose: ['teaching'], bumpEpoch: true });
    await check(keys.length - 1);
  });
}

studioPgTest('MAN-607 题库撤权再授权后，存储诊断和今天按冻结题版找回历史题位', async db => {
  const base = await fixture(db);
  const { host, send, now } = base;
  const { conceptIds: _, ...question } = await linkedQuestion(base);
  for (const [i, answer] of ['2', '1', '2'].entries()) {
    await seedPaperAttempt(base, {
      paperKey: 'recovery-' + i, attemptKey: 'answer-' + i, questions: [question], answer,
      display: [question.id], submittedAt: shiftIso(now, -(3 - i) * MIN_MS),
    });
  }
  for (const [i, allowed] of [false, true].entries()) {
    await send('content.setQuestionTeaching', 'grant-' + i, { id: id('source'), expectedRev: i + 1, allowed });
  }
  await host.snapshot(async tx => {
    const read = host.read(tx, 'storage');
    const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, 'storage'));
    const frozen = [{ sourceQuestionRef: { id: id('source'), rev: 1 as Revision } }];
    const asOf = shiftIso(now, DAY_MS).slice(0, 10) + 'T12:00:00.000Z';
    const rhythm = await readTodayRecoveryRhythm(tx, async () => {}, [{
      id: 'review', title: topic, topic, kind: 'review', minutes: 5, input: 'tap', durationBasis: topic,
      reason: topic, evidence: [], delayImpact: topic, open: { kind: 'activity', id: conceptId, rev: 1 },
    }], { asOf, timeZone: 'UTC', calmShield: false, carePaused: false });
    expect([
      await resolveDiagnosisConcepts(tx, 'storage', read, graph, frozen),
      (await resolveDiagnosisConcepts(tx, 'teaching', host.read(tx, 'teaching'), graph, frozen)).conceptIds,
      Boolean(rhythm?.review),
    ]).toMatchObject([{ conceptIds: [conceptId], links: [{ questionRev: 3 }] }, [], true]);
  });
});

studioPgTest('MAN-666 重度概念档案在推导器超限失败后安全兜底且不复活受限内容', async db => {
  const base = await fixture(db);
  const conceptIds = Array.from({ length: 3000 }, (_, i) => factId(stableId('man666-concept', String(i))));
  const learned = conceptIds.slice(0, 269);
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioBatch(
    tx, tick, 'content.asset', conceptIds.map((cid, i) => {
      const title = i === 0 ? '机密概念标题' : `概念 ${i}`;
      return {
        id: cid,
        data: { kind: 'concept', title, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: title } }] },
      };
    }), ['storage', 'teaching'],
  )));
  const paperIds: FactId[] = [];
  const attemptIds: FactId[] = [];
  for (const [index, group] of [learned.slice(0, 90), learned.slice(90, 180), learned.slice(180)].entries()) {
    const paper = factId(stableId('man666-paper', String(index)));
    const questions = group.map((cid, i) => ({
      id: `q${i}`, kind: 'exact', prompt: `解方程 ${i}+1=2`, answers: ['1'], selfCheck: false, conceptIds: [cid],
    }));
    const items = questions.map(q => q.id);
    await seedPaperAttempt(base, {
      paperKey: `man666-${index}`, paper, attemptKey: `man666-attempt-${index}`, questions,
      display: items, answer: Object.fromEntries(items.map(item => [item, '1'])),
    });
    paperIds.push(paper);
    attemptIds.push(id(`man666-attempt-${index}`));
  }
  await mutateFactAccess(db, paperIds, { purpose: ['storage', 'teaching'] });
  await db.tx({ learner: studioLearner }, tx => tx.query(
    'UPDATE fact_revs SET purpose=$3 WHERE learner_id=$1 AND fact_id=ANY($2::text[]) AND rev=1',
    [studioLearner, paperIds, ['storage', 'teaching']],
  ));
  const queryMap = async (col: string, ids: FactId[]) => new Map((await db.query<{ id: string; v: string }>(
    `SELECT id, ${col}::text AS v FROM facts WHERE learner_id=$1 AND id=ANY($2::text[])`, [studioLearner, ids],
  )).rows.map(r => [r.id, r.v]));
  const [ticks, paperEpochs] = await Promise.all([
    queryMap('changed_tick', attemptIds), queryMap('access_epoch', paperIds),
  ]);
  const seedForecast = async (
    key: string, paper: FactId, kc: string, observedThrough: string,
    probability: number, stabilityDays: number, extra?: { readonly id: FactId; readonly accessEpoch: Tick },
  ) => {
    const now = new Date().toISOString();
    const forecast = {
      method: { id: 'cognition', version: '6.1' },
      input: {
        target: {
          activity: 'frozen-workbook-item', paper: { id: paper, rev: 1 as Revision }, itemId: 'q0',
          condition: 'same-item', gradingVersion: '1',
        },
        window: { requestedAt: now, through: shiftIso(now, DAY_MS) }, observedThrough, observations: [],
      },
      estimate: {
        kind: 'probabilistic', probability, interval: [0.6, 0.95], uncertainty: 0.1, effectiveEvidence: 2,
        stabilityDays, bucket: { kcId: kc, representation: 'unscoped', context: 'unscoped', method: 'unscoped' },
        basis: null, asOfAt: now,
      },
    };
    const fIn = (fid: FactId, accessEpoch: Tick) =>
      ({ kind: 'fact' as const, id: fid, rev: 1 as Revision, accessEpoch, mode: 'following' as const });
    const inputs = [
      fIn(paper, paperEpochs.get(paper)! as Tick),
      ...(extra ? [fIn(extra.id, extra.accessEpoch)] : []),
    ];
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => storeSettledValue(tx, tick, {
      kind: 'publish', previous: null, slotType: forecastType, key, id: derivationId(stableId('man666-forecast', key)),
      deriver: 'learner/retention-forecast@1', scope: {}, value: { kind: 'value', value: forecast },
      manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs },
    }, createPropagationHooks([]))));
  };
  const firstPaper = paperIds[0]!;
  const firstTick = ticks.get(attemptIds[0]!)!;
  const heldInput = learned[5]!;
  const heldEpoch = (await queryMap('access_epoch', [heldInput])).get(heldInput)! as Tick;
  await seedForecast('man666-steady', firstPaper, learned[2]!, firstTick, 0.81, 12.5);
  await seedForecast('man666-stale', firstPaper, learned[3]!, (BigInt(firstTick) + 100n).toString(), 0.97, 99);
  await seedForecast('man666-held-input', firstPaper, learned[4]!, firstTick, 0.88, 21,
    { id: heldInput, accessEpoch: heldEpoch });
  await using python = scopedPython();
  expect((await pyTransparency(db, python).knowledgeGraph()).nodes
    .filter(n => learned.includes(n.id) && n.mastery.status !== 'unknown')).toHaveLength(learned.length);

  const warnings: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation(line => { warnings.push(String(line)); });
  const failing = createPythonDeriverHost({ maxInputBytes: 1024 });
  try {
    const degraded = pyTransparency(db, failing);
    const [graph, overview] = await Promise.all([degraded.knowledgeGraph(), degraded.memoryOverview()]);
    const mastered = graph.nodes.filter(n => learned.includes(n.id) && n.mastery.status !== 'unknown');
    expect([
      mastered.length, mastered.every(n => n.mastery.independentCount > 0),
      graph.nodes.find(n => n.id === learned[0]!)?.mastery.status !== 'unknown',
      graph.nodes.find(n => n.id === learned[2]!)?.mastery.retrievability,
      graph.nodes.find(n => n.id === learned[3]!)?.mastery.retrievability,
      overview.conceptProfiles.find(p => p.conceptId === learned[2]!),
      overview.conceptProfiles.find(p => p.conceptId === learned[3]!),
      overview.conceptProfiles.filter(p => learned.includes(p.conceptId) && p.independentCount > 0).length,
      overview.memoryNetwork, warnings.length > 0,
    ]).toMatchObject([
      learned.length, true, true, 0.81, null, { retrievability: 0.81, stabilityDays: 12.5 },
      { retrievability: null, stabilityDays: null }, learned.length, { threads: expect.any(Array) }, true,
    ]);
    for (const r of warnings.map(l => JSON.parse(l) as Record<string, unknown>)) {
      expect([Object.keys(r).sort(), r.maxInputBytes, r.reason, Number(r.payloadBytes) > 1024])
        .toEqual([['deriver', 'elapsedMs', 'maxInputBytes', 'payloadBytes', 'reason'],
          1024, 'deriver input exceeds the protocol limit', true]);
    }
    expectNoLeaks(warnings, ['机密概念标题', learned[0]!]);

    const hold = await companionHolder(db);
    await hold('man666-hold', learned[0]!, true);
    const [heldGraph, heldOverview] = await Promise.all([degraded.knowledgeGraph(), degraded.memoryOverview()]);
    const heldNode = heldGraph.nodes.find(n => n.id === learned[0]!);
    const heldProf = heldOverview.conceptProfiles.find(p => p.conceptId === learned[0]!);
    expect([
      heldNode === undefined || (heldNode.mastery.status === 'unknown' && heldNode.mastery.independentCount === 0),
      heldProf === undefined || heldProf.independentCount === 0,
      heldGraph.nodes.find(n => n.id === learned[1]!)?.mastery.status !== 'unknown',
    ]).toEqual([true, true, true]);
    await hold('man666-hold-input', heldInput, true);
    expect((await degraded.memoryOverview()).conceptProfiles.find(p => p.conceptId === learned[4]!))
      .toMatchObject({ retrievability: null, stabilityDays: null });
  } finally {
    await failing.close();
    warn.mockRestore();
  }
}, { timeout: 120_000 });

type PinOptions = {
  concept?: FactId;
  reportedConcept?: FactId;
  preTeach?: boolean;
  materialId?: FactId;
  expectedIntakeRev?: number;
  patch?: JsonObject;
};

async function takeawayFixture(db: Db, prefix: string) {
  const base = await fixture(db);
  const [companion] = await loadStudioTestModules('companion');
  const takeaways = openTakeaway(db, base.activity);
  const memoryManagement = openMemoryManagement(db, base.activity, companion);
  const savePin = async (key: string, text: string, options: PinOptions = {}) => {
    const { concept, reportedConcept, preTeach = false, patch, ...paperOptions } = options;
    const { paper, attempt } = await seedPaperAttempt(base, {
      paperKey: prefix + '-p-' + key, attemptKey: prefix + '-a-' + key,
      ...paperOptions, grant: preTeach,
      questions: [{ ...base.question, ...patch, conceptIds: concept ? [concept] : [] }],
    });
    const extra = reportedConcept ? { concept: { id: reportedConcept, rev: 1, accessEpoch: '0' } } : {};
    const saved = await saveTakeaway(takeaways, paper, attempt, prefix + '-r-' + key, text, preTeach ? 2 : 1, extra);
    return { paper, attempt, claimId: saved.id, undo: saved.undo_token, text };
  };
  return { ...base, companion, takeaways, memoryManagement, savePin };
}

studioPgTest('MAN-606 本人口诀三端读取一致、纯授权升版保留且不扩大权限或恢复异常记录', async db => {
  const base = await takeawayFixture(db, 'm606');
  const { activity, host, workbook, send, companion, takeaways, memoryManagement, savePin } = base;
  const { externalHost, connectorId, ingest } = await selectedSource(db);
  const transparency = openTransparency(db), write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const { sendAs } = studioTestCommands(db, [activity, companion], 'man606', 'storage');
  const privA = id('m606-pa'), privB = id('m606-pb'), extC = id('m606-ext');
  const badTypeC = id('m606-bt'), badEpochC = id('m606-be');
  const matId = id('m606-mat'), ibId = id('m606-ib');
  const { source: srcQ, item } = await sourcedQuestion(base, 'm606-srcq');
  const docId = intakeIdFor(matId);
  const text = item.prompt;
  const intake: StudioFactSeed[] = [
    matSeed(matId, topic, text), matSeed(ibId),
    [docId, 'activity.intakeDocument', {
      materialId: matId, title: topic,
      original: { name: 'pin.txt', mediaType: 'text/plain', size: Buffer.byteLength(text), sha256: 'a'.repeat(64) },
      extraction: {
        status: 'ok', method: 'utf8', text, error: null, warnings: [], pages: null,
        truncated: false, characterCount: text.length,
      },
    }, ['storage']],
  ];
  await seedStudioFacts(db, [
    ...intake, conceptSeed(privA, '受控概念'), conceptSeed(privB, '受控概念'),
    conceptSeed(extC, '受控概念', [{ id: ingest.id, rev: 1, epoch: '0', type: captureSourceType }]),
    conceptSeed(badTypeC, '受控概念', [{ id: ingest.id, rev: 1, epoch: '0', type: 'activity.textMaterial' }]),
    conceptSeed(badEpochC, '受控概念', [{ id: ingest.id, rev: 1, epoch: '9', type: captureSourceType }]),
  ]);
  type Case = Awaited<ReturnType<typeof savePin>>;
  const cases: Record<string, Case> = {}, badCases: Case[] = [];
  const shared = (source: JsonObject) => [{ blockId: 's', title: '共享', source, pieces: [{ blockId: 'p', text: 't' }] }];
  type Change = readonly [number, 't' | 'r', boolean];
  const roundTrip: Change[] = [[1, 't', true], [2, 't', false]];
  const specs: [string, PinOptions, Change[]?][] = [
    ['base', { concept: conceptId, preTeach: true }],
    ['onlyPriv', { concept: privA }], ['ext', { concept: extC }],
    ['afterSave', { concept: conceptId }, [...roundTrip, [3, 'r', true], [4, 'r', false]]],
    ['beforeSave', { concept: conceptId, preTeach: true }, [[2, 't', false], [3, 'r', true]]],
    ['both', { concept: privB }, [...roundTrip, [3, 'r', true]]],
    ['noConcept', {}, roundTrip],
    ['rich', {
      concept: privA, materialId: matId, expectedIntakeRev: 1,
      patch: {
        sourceQuestionRef: item.sourceQuestionRef,
        intakeBasis: intake.map(([id, type]) => ({ id, type, rev: 1, epoch: '0' })),
        sharedMaterials: shared({ id: extC, rev: 1, epoch: '0', type: 'content.asset' }),
      },
    }],
    ['badType', { reportedConcept: badTypeC }], ['badEpoch', { reportedConcept: badEpochC }],
  ];
  for (const [key, options, ops = []] of specs) {
    const entry = await savePin(key, '口诀-' + key, options);
    const { paper, attempt } = entry;
    for (const [rev, kind, on] of ops) {
      if (kind === 't') await setTeach(workbook, paper, attempt, rev, on);
      else await setResearch(send, `${key}-${rev}-${on}`, paper, attempt, rev, on);
    }
    if (options.reportedConcept) badCases.push(entry);
    else cases[key] = entry;
  }
  for (const [rev, p] of [[1, ['storage', 'teaching']], [2, ['storage']]] as const) {
    await write([{ kind: 'set_purpose', id: privB, expectedRev: rev as Revision, purpose: [...p] }], 605 + rev);
  }
  const turnClaim = id('m606-turn-claim'), turnId = await saveTurnDirective(sendAs, turnClaim, '一般对话主张');
  await sendAs('activity.setWorkspaceTeaching', 'm606-t-off',
    { id: turnId, expectedRev: 1, enabled: false }, 'learner', 'storage');
  const forged = [
    id('m606-bad-p'), id('m606-bad-a'), id('m606-head-c'), id('m606-head-s'), id('m606-mid-drift'),
  ] as const;
  const baseVal = (await readOwn(db, cases.onlyPriv!.claimId)).value as JsonObject;
  const drifted = { ...(baseVal.scope as JsonObject), anchor: { paperId: cases.base!.paper, itemId: 'q1' } };
  await seedStudioFacts(db, [
    [forged[0], 'companion.claim', { ...baseVal, scope: drifted }, ['storage']],
    [forged[1], 'companion.claim', baseVal, ['storage'], { author: 'companion' }],
    [forged[4], 'companion.claim', baseVal, ['storage']],
    ...([['c', baseVal.scope, 'companion', forged[2]], ['s', drifted, 'learner', forged[3]]] as const)
      .flatMap(([k, scope, author, head]): StudioFactSeed[] => {
        const orig = id('m606-o-' + k);
        const mid = id('m606-m-' + k);
        return [
          [orig, 'companion.claim', baseVal, ['storage']],
          [mid, 'companion.claim', {
            ...baseVal, action: 'correct', scope, supersedes: { id: orig, rev: 1, accessEpoch: '0' }, text: '中转',
          }, ['storage'], { author }],
          [head, 'companion.claim', {
            ...baseVal, action: 'correct', supersedes: { id: mid, rev: 1, accessEpoch: '0' }, text: '再改',
          }, ['storage']],
        ];
      }),
  ]);
  await editAndRevert(db, forged[4], 1, { scope: drifted }, 614);
  await using server = await startStudioHttp(db, { memoryManagement, transparency });
  const api = studioJsonApi<Record<string, unknown>>(server.origin);
  type Row = { ref: { id: string }; state: string; evidenceState: string; claim: JsonObject | null };
  const readAll = async () => {
    const [cr, or] = await Promise.all([api('GET', '/api/memory/claims'), api('GET', '/api/memory/overview')]);
    expect([cr.status, or.status]).toEqual([200, 200]);
    return { claims: cr.body.items as Row[], over: or.body as Awaited<ReturnType<typeof transparency.memoryOverview>> };
  };
  const check = async (c: Case, visible: boolean, gone = false) => {
    const { claims, over } = await readAll();
    const row = claims.find(i => i.ref.id === c.claimId);
    const cat = over.categories.claim.filter(i => i.id === c.claimId);
    const sticky = over.stickyDirectives.filter(i => i.id === c.claimId);
    if (gone) return expect([row, cat.length, sticky.length]).toEqual([undefined, 0, 0]);
    expect([row, cat.length, sticky.length]).toMatchObject([
      visible
        ? { state: 'current', evidenceState: 'unknown', claim: { text: c.text, evidence_refs: [] } }
        : { state: 'current', evidenceState: 'unavailable', claim: null },
      visible ? 1 : 0, visible ? 1 : 0,
    ]);
    if (!visible) return;
    expect([
      await takeaways.read(c.paper, c.attempt, 'q1'), cat[0], cat[0]!.basis.some(b => b.kind === 'turn-quote'),
    ]).toMatchObject([{ text: c.text }, { id: c.claimId, text: c.text, mayTeach: false }, false]);
  };
  for (const c of Object.values(cases)) await check(c, true);
  for (const c of badCases) await check(c, false);
  {
    using fullScan = vi.spyOn(memoryHolds, 'listMemoryHolds');
    expect((await api('GET', '/api/memory/claims')).status).toBe(200);
    expect(fullScan).not.toHaveBeenCalled();
  }
  for (const dep of [matId, srcQ.id, ibId, privA, docId]) {
    for (const [purpose, visible] of [[['teaching'], false], [['storage'], true]] as const) {
      await mutateFactAccess(db, dep, { purpose: [...purpose] });
      await check(cases.rich!, visible);
    }
  }
  const { claims, over } = await readAll();
  expect([
    claims.find(i => i.ref.id === turnClaim),
    forged.every(f => {
      const r = claims.find(i => i.ref.id === f);
      return r?.claim === null && r.evidenceState === 'unavailable';
    }),
    over.categories.claim.some(i => [turnClaim, ...forged].includes(i.id as FactId)),
    await host.snapshot(async tx => [
      await managedClaimEvidence(tx, baseVal as never),
      (await currentTakeaways(tx, 'teaching')).length, (await currentTakeaways(tx, 'background-research')).length,
    ]),
  ]).toMatchObject([{ claim: null, evidenceState: 'unavailable' }, true, false, ['unavailable', 0, 0]]);
  expectNoLeaks([
    over.memoryNetwork.directives.items, over.memoryNetwork.keypoints,
    over.thresholdAnthology, await previewLearnerContext(db, 'copilot'),
  ], ['口诀-']);
  for (const target of [cases.both!.claimId, cases.both!.attempt, privB]) {
    for (const held of [true, false]) {
      await sendAs('companion.setMemoryHold', `h-${target}-${held}`, { target, held });
      await check(cases.both!, !held);
    }
  }
  const extHold = await putHold(db, id('m606-ext-hold'), ingest.id);
  for (const c of [cases.ext!, cases.rich!]) await check(c, false);
  await mutateFactAccess(db, extHold, { retract: true });
  for (const c of [cases.ext!, cases.rich!]) await check(c, true);
  await externalHost.mutate!(connectorId, 'revoke',
    { requestId: 'm606-ext-rev', deletionWatermark: '0', selectionId: 'ext-sel-1', expectedEpoch: '1' });
  for (const c of [cases.ext!, cases.rich!]) await check(c, false);
  for (const [c, target, rev, patch, bumps, seq] of [
    [cases.afterSave!, cases.afterSave!.attempt, 5, { answers: { q1: '9' } }, 2, 608],
    [cases.both!, privB, 3, { title: '改过' }, 0, 610],
    [cases.beforeSave!, cases.beforeSave!.paper, 3, { title: '改卷' }, 0, 612],
  ] as [Case, FactId, number, JsonObject, number, number][]) {
    await editAndRevert(db, target, rev, patch, seq, bumps);
    await check(c, false);
  }
  await mutateFactAccess(db, cases.noConcept!.attempt, { bumpEpoch: true });
  await check(cases.noConcept!, false);
  const privatePin = cases.onlyPriv!;
  for (const [target, gone] of [[privatePin.paper, false], [privatePin.claimId, true]] as const) {
    await mutateFactAccess(db, target, { purpose: ['teaching'] });
    await check(privatePin, false, gone);
    await mutateFactAccess(db, target, { purpose: ['storage'] });
  }
  await takeaways.mutate(privatePin.paper, undefined, 'undo', { undo_token: privatePin.undo });
  await check(privatePin, false, true);
  await erase(db, id('m606-erase'), cases.base!.claimId, 1, 'activity.saveOwnWordsTakeaway');
  await check(cases.base!, false, true);
});

studioPgTest('MAN-609 手账仅在显式许可时收录本人置顶口诀，严守逐版核验、暂缓、更正与零泄密', async db => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const setDay = (day: string) => vi.setSystemTime(new Date(`${day}T08:00:00.000Z`));
    setDay('2026-04-01');
    const { activity, host, workbook, send, companion, takeaways, memoryManagement, savePin: save } =
      await takeawayFixture(db, 'm609');
    const { externalHost, connectorId, ingest } = await selectedSource(db);
    const { sendAs } = studioTestCommands(db, [activity, companion], 'man609', 'storage');
    const grantClaim = claimTeaching(db, [activity, companion], 'man609-grant');
    const privC = id('m609-privc'), extC = id('m609-extc'), matId = id('m609-mat');
    await seedStudioFacts(db, [
      matSeed(matId), conceptSeed(privC, '仅存储概念'),
      conceptSeed(extC, '外部来源概念', [{ id: ingest.id, rev: 1, epoch: '0', type: captureSourceType }]),
    ]);
    const savePin = (key: string, day: string, text: string, opts?: PinOptions) => {
      setDay(day);
      return save(key, text, opts);
    };
    const teachPin = await savePin('teach', '2026-04-10', '已授教学口诀', { concept: conceptId, preTeach: true });
    await grantClaim('t-pin', teachPin.claimId, 1, true);
    const priv1 = await savePin('priv1', '2026-05-11', '先配平 CO_2 系数', { concept: privC });
    await savePin('priv2', '2026-05-18', '同概念第二条口诀', { concept: privC });
    const corrOrig = await savePin('corr', '2026-05-20', '更正前旧口诀', { concept: privC });
    const extPin = await savePin('ext', '2026-05-25', '外部来源口诀', { concept: extC, materialId: matId });
    const noC = await savePin('noc', '2026-06-03', '无概念升版口诀');
    for (const [rev, enabled] of [[1, true], [2, false]] as const) {
      await setTeach(workbook, noC.paper, noC.attempt, rev, enabled);
    }
    await setResearch(send, 'noc-r', noC.paper, noC.attempt, 3, true);
    const roundtrip = await savePin('rt', '2026-06-05', '纯授权往返口诀', { concept: conceptId, preTeach: true });
    await setTeach(workbook, roundtrip.paper, roundtrip.attempt, 2, false);
    for (const [rev, enabled] of [[1, true], [2, false]] as const) {
      await grantClaim('rt-' + enabled, roundtrip.claimId, rev, enabled);
    }
    setDay('2026-06-10');
    const corrId = factId((await memoryManagement.manage(corrOrig.claimId, {
      requestId: id('m609-corr-req'), action: 'correct', rev: 1, accessEpoch: '0', text: '更正后现口诀',
    }) as { id: string }).id);
    const toUndo = await savePin('undo', '2026-09-01', '已撤回口诀', { concept: privC });
    const toForget = await savePin('forget', '2026-09-02', '已遗忘口诀', { concept: privC });
    const toErase = await savePin('erase', '2026-09-03', '已擦除口诀', { concept: privC });
    const midMut = await savePin('midmut', '2026-09-04', '中途实改口诀', { concept: privC });
    await takeaways.mutate(toUndo.paper, undefined, 'undo', { undo_token: toUndo.undo });
    await memoryManagement.manage(toForget.claimId, {
      requestId: id('m609-fgt'), action: 'forget', rev: 1, accessEpoch: '0',
    });
    await erase(db, id('m609-erase'), toErase.claimId, 1, 'activity.saveOwnWordsTakeaway');
    await editAndRevert(db, midMut.claimId, 1, { text: '篡改一次' }, 680, 2);
    const baseVal = (await readOwn(db, priv1.claimId)).value as JsonObject;
    const badScope = { ...(baseVal.scope as JsonObject), anchor: { paperId: teachPin.paper, itemId: 'q1' } };
    await seedStudioFacts(db, [
      [id('m609-note-unpin'), 'activity.organizerNote', { markdown: '普通未置顶手记' }, ['storage'], { sticky: false }],
      [id('m609-note-pin'), 'activity.organizerNote', { markdown: '仅存储置顶手记' }, ['storage'], { sticky: true }],
      ...([
        ['nonsticky', { sticky: false, text: '非置顶主张', savedAt: '2026-09-05T08:00:00.000Z' }, ['storage']],
        ['turnonly', { text: '仅本轮口诀', savedAt: '2026-09-06T08:00:00.000Z' }, ['storage', 'turn_only:t']],
        ['temp', { text: '临时口诀', savedAt: '2026-09-07T08:00:00.000Z' }, ['storage', 'temporary']],
        ['comp', { text: '非本人写入口诀', savedAt: '2026-09-08T08:00:00.000Z' }, ['storage'], { author: 'companion' }],
        ['forged', { scope: badScope, text: '伪造范围口诀', savedAt: '2026-09-09T08:00:00.000Z' }, ['storage']],
      ] as const).map(([k, patch, purpose, options]): StudioFactSeed => (
        options
          ? [id('m609-' + k), 'companion.claim', { ...baseVal, ...patch }, purpose, options]
          : [id('m609-' + k), 'companion.claim', { ...baseVal, ...patch }, purpose]
      )),
    ]);
    await using server = await startStudioHttp(db, { memoryManagement });
    const getFolio = async (query = '') => {
      const res = await fetch(`${server.origin}/api/export?format=folio${query}`);
      return {
        status: res.status, md: await res.text(),
        cd: decodeURIComponent(res.headers.get('Content-Disposition') ?? ''),
      };
    };
    const countOf = (md: string, needle: string) => md.split(needle).length - 1;
    for (const q of ['', '&includePersonalTakeaways=0', '&includePersonalTakeaways=false']) {
      const def = await getFolio(q);
      expect([
        def.status, countOf(def.md, '已授教学口诀'),
        def.md.includes('# 学习手账 · 2026-04-10'), def.cd.includes('学习手账-2026-04-10.md'),
      ]).toEqual([200, 1, true, true]);
      expectNoLeaks(def.md, [
        'CO\\_2', '同概念第二条口诀', '无概念升版口诀', '纯授权往返口诀',
        '更正后现口诀', '外部来源口诀', '2026-05', '2026-06', '2026-09',
      ]);
    }
    for (const bad of ['&includePersonalTakeaways=yes', '&includePersonalTakeaways=1&includePersonalTakeaways=0']) {
      expect((await getFolio(bad)).status).toBe(400);
    }
    const admitted = [
      '已授教学口诀', '先配平 CO\\_2 系数', '同概念第二条口诀', '无概念升版口诀',
      '纯授权往返口诀', '更正后现口诀', '外部来源口诀',
    ];
    const rejected = [
      '更正前旧口诀', '已撤回口诀', '已遗忘口诀', '已擦除口诀', '中途实改口诀', '普通未置顶手记',
      '仅存储置顶手记', '非置顶主张', '仅本轮口诀', '临时口诀', '非本人写入口诀', '伪造范围口诀', '2026-09',
    ];
    for (const q of ['&includePersonalTakeaways=1', '&includePersonalTakeaways=true']) {
      const opt = await getFolio(q);
      expect([
        opt.status, opt.md.includes('# 学习手账 · 2026-04-10 至 2026-06-10'),
        opt.cd.includes('学习手账-2026-04-10至2026-06-10.md'), ...admitted.map(t => countOf(opt.md, t)),
      ]).toEqual([200, true, true, ...admitted.map(() => 1)]);
      expectNoLeaks(opt.md, rejected);
    }
    const optFolio = () => getFolio('&includePersonalTakeaways=1');
    for (const [target, hidden] of [
      [corrId, '更正后现口诀'], [corrOrig.claimId, '更正后现口诀'],
      [extPin.attempt, '外部来源口诀'], [privC, '先配平 CO\\_2 系数'],
    ] as const) {
      await sendAs('companion.setMemoryHold', `m609-h-${target}-1`, { target, held: true });
      const heldFolio = await optFolio();
      expect(heldFolio.md).not.toContain(hidden);
      if (target === corrId || target === corrOrig.claimId) expectNoLeaks(heldFolio.md, ['更正前旧口诀', '2026-06-10']);
      await sendAs('companion.setMemoryHold', `m609-h-${target}-0`, { target, held: false });
      expect((await optFolio()).md).toContain(hidden);
    }
    for (const [key, target] of [['paper', extPin.paper], ['mat', matId], ['ext', ingest.id]] as const) {
      const holdId = await putHold(db, id('m609-dh-' + key), target);
      expect((await optFolio()).md).not.toContain('外部来源口诀');
      await mutateFactAccess(db, holdId, { retract: true });
      expect((await optFolio()).md).toContain('外部来源口诀');
    }
    await externalHost.mutate!(connectorId, 'revoke', {
      requestId: 'm609-ext-rev', deletionWatermark: await host.snapshot(deletionWatermark),
      selectionId: 'ext-sel-1', expectedEpoch: '1',
    });
    expect((await optFolio()).md).not.toContain('外部来源口诀');
    for (const [target, rev, patch, hidden, seq] of [
      [noC.attempt, 4, { answers: { q1: '9' } }, '无概念升版口诀', 682],
      [roundtrip.paper, 3, { title: '改卷' }, '纯授权往返口诀', 684],
      [privC, 1, { title: '改概念' }, '先配平 CO\\_2 系数', 686],
    ] as [FactId, number, JsonObject, string, number][]) {
      await editAndRevert(db, target, rev, patch, seq);
      expect((await optFolio()).md).not.toContain(hidden);
    }
    const archiveRes = await fetch(`${server.origin}/api/export`);
    expect([
      archiveRes.status, archiveRes.headers.get('Content-Type')?.includes('application/json'),
      archiveRes.headers.get('X-Deletion-Watermark'),
      await host.snapshot(async tx => [
        (await currentTakeaways(tx, 'teaching')).map(r => r.id),
        (await currentTakeaways(tx, 'background-research')).length,
      ]),
    ]).toEqual([200, true, await host.snapshot(deletionWatermark), [[teachPin.claimId], 0]]);
    expectNoLeaks(await previewLearnerContext(db, 'copilot'),
      ['CO_2', '同概念第二条口诀', '纯授权往返口诀', '更正后现口诀']);
  } finally {
    vi.useRealTimers();
  }
});

studioPgTest('MAN-609 本人置顶口诀按页遍历目录，跨页替代准确排除且非置顶候选不触发依据核验', async db => {
  const { host, memoryManagement, savePin: save } = await takeawayFixture(db, 'm609p');
  const privC = id('m609p-privc');
  await seedStudioFacts(db, [conceptSeed(privC, '跨页概念')]);
  const savePin = async (key: string, text: string) => (await save(key, text, { concept: privC })).claimId;
  const oldKeep = await savePin('old-keep', '跨页保留旧口诀');
  const oldCorr = await savePin('old-corr', '跨页被替代旧口诀');
  const oldFgt = await savePin('old-fgt', '跨页被遗忘旧口诀');
  const baseVal = (await readOwn(db, oldKeep)).value as JsonObject;
  const sameTickOld = factId('0'.repeat(26)), sameTickFgt = factId('7' + 'Z'.repeat(25));
  const filler = Array.from({ length: 128 }, (_, i) => ({
    id: factId('0100000000000000000000' + String(i + 1).padStart(4, '0')),
    data: { ...baseVal, sticky: false, text: `非置顶占位${i}` },
  }));
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioBatch(tx, tick, 'companion.claim', [
    { id: sameTickOld, data: { ...baseVal, text: '同刻跨页被忘口诀' } },
    { id: factId('01000000000000000000000201'), data: { ...baseVal, ttl: '2020-01-01T00:00:00.000Z', text: '过期口诀' } },
    { id: factId('01000000000000000000000202'), data: { ...baseVal, temporary: true, text: '临时口诀' } },
    ...filler,
    { id: sameTickFgt, data: {
      ...baseVal, action: 'forget', sticky: false,
      supersedes: { id: sameTickOld, rev: 1, accessEpoch: '0' }, text: '',
    } },
  ], ['storage'])));
  const corr = await memoryManagement.manage(oldCorr, {
    requestId: id('m609p-corr'), action: 'correct', rev: 1, accessEpoch: '0', text: '跨页更正新口诀',
  }) as { id: string };
  await memoryManagement.manage(oldFgt, {
    requestId: id('m609p-fgt'), action: 'forget', rev: 1, accessEpoch: '0',
  });
  const newKeep = await savePin('new-keep', '跨页保留新口诀');
  await using server = await startStudioHttp(db, { memoryManagement });
  const verifyExport = async () => {
    using scopeSpy = vi.spyOn(claimEvidence, 'openPersonalTakeawayScope');
    const res = await fetch(`${server.origin}/api/export?format=folio&includePersonalTakeaways=1`);
    const md = await res.text();
    expect([
      res.status, ...['跨页保留新口诀', '跨页更正新口诀', '跨页保留旧口诀'].map(k => md.split(k).length - 1),
      scopeSpy.mock.calls.map(call => call[2].claimId),
    ]).toEqual([200, 1, 1, 1, [newKeep, factId(corr.id), oldKeep]]);
    expectNoLeaks(md, ['跨页被替代旧口诀', '跨页被遗忘旧口诀', '同刻跨页被忘口诀', '过期口诀', '临时口诀', '非置顶占位']);
  };
  await verifyExport();
  await backfillCatalog(db, host.scope);
  await verifyExport();
});
