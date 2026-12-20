import { expect, vi } from 'vitest';
import {
  backfillCatalog, commandId, createPropagationHooks, deletionWatermark, derivationId, eraseOriginal, factId,
  learnerId, revisionsOnlyChangeGrants, storeSettledValue,
  type Db, type FactId, type JsonObject, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { listWorkbookCorrectionIds } from '@mangekyo/module-activity/views/workbook-operations';
import * as reader from '@mangekyo/module-activity/views/workbook-evidence-reader';
import { WorkbookEvidenceError } from '@mangekyo/module-activity/views/workbook-read-helpers';
import { workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';
import type { CrystalSourceRef } from '@mangekyo/module-companion/views/mistake-crystal-def';
import * as mastery from '@mangekyo/module-learner/views/textbook-mastery';
import { forecastType } from '@mangekyo/module-learner/views/retention';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  displayPaperItems, mutateFactAccess, seedRubricAssessment, seedStudioBatch, seedStudioFact, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, saveTurnDirective, studioTestCommands } from '../../companion/test/modules.ts';
import { intakeIdFor, loadedDeriver, stableId, studioLearner } from '../../core/identity.ts';
import { planTodayDeriver, type TodayInput, type TodayPlan } from '@mangekyo/module-plan/views/today';
import { planningFlow } from '../../knowledge/organizer-planning.ts';
import { personalTakeaways } from '../../knowledge/personal-takeaways.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { learnerMisconceptions, readMisconceptions } from '../../knowledge/misconceptions.ts';
import * as workspace from '../../knowledge/workspace-read.ts';
import { openStrategicAlignment } from '../../knowledge/strategic-alignment.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { openTakeaway } from '../takeaway.ts';
import { createStudioPreSubmitAuthority } from '../../research/faculty-signals.ts';
import { openTransparency } from '../../research/transparency.ts';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { readTodayRecoveryRhythm } from '../../knowledge/recovery-rhythm.ts';
import { createKnowledgeGraphAccess } from '../../knowledge/source-read.ts';
import {
  id, paperId, conceptId, topic, fixture, weaknessFixture, scopedPython, readCognitionEvents,
  createPage, saveSource, linkSource, linkedQuestion, linkConfusable, linkSubject, checkPending, checkBookmarkEpochs,
} from './workbook-evidence.ts';
import { resolveDiagnosisConcepts } from '../workbook-diagnosis.ts';
import { buildAuthoringBasis } from '@mangekyo/module-learner/views/authoring-basis';
import { extractMaintenanceInputFromFlow } from '@mangekyo/module-plan/views/maintenance-policy';
import { readMaintenanceGraph } from '../../research/research-maintenance.ts';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import { openMemoryManagement } from '../../companion/memory-management.ts';
import { selectedSource } from '../../companion/test/fixtures/selected-source.ts';
import { previewLearnerContext } from '../../knowledge/learner-context.ts';
import { managedClaimEvidence } from '../../research/memory-overview.ts';
import { collectCalibration } from '../../companion/metacognitive-evidence.ts';
import * as memoryHolds from '../../core/memory-holds.ts';
import * as claimEvidence from '../../knowledge/claim-evidence.ts';

studioPgTest('MAN-675 题位暂缓只撤下对应作答，今天的后验信息增益随之重算', async db => {
  const { savePaper, workbook, submit, question, activity, plan, timeZone, now } = await fixture(db);
  const paper = id('pair'), attempt = id('pair-answer');
  await savePaper('pair', paper, [question, { ...question, id: 'q2', prompt: 'x+1=3' }]);
  await displayPaperItems(workbook, paper, 1, ['q1', 'q2']);
  await submit('pair-answer', paper, { q1: '2', q2: '1' });
  const ref = { id: attempt, rev: 1, accessEpoch: '0', direction: 'support' };
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, id('subject'), 'companion.memoryAssertion', {
      text: '复查', scope: { subject: '数学' }, links: [{ kind: 'source', id: attempt }],
      evidence: [{ ...ref, itemId: 'q2' }],
    }, ['storage']);
    await seedStudioFact(tx, tick, id('general'), 'companion.memoryAssertion', {
      version: 2, kind: 'observation', text: '作答', scope: { kind: 'general' }, ttl: null, sticky: false,
      undo_token: id('undo'), evidence_refs: [{ ...ref, anchor: 'q1', excerpt: '2' }],
      belief: { turn: id('turn'), supersedes: null, forgotten: false },
    }, ['storage']);
  }));
  const { send } = studioTestCommands(db, await loadStudioTestModules('companion'), id, 'storage');
  const organizer = openOrganizer(db, activity, plan);
  const scheduler = loadedDeriver<unknown, TodayInput, TodayPlan>(plan, `${planTodayDeriver}@1`, 'plan.today');
  const key = `concept:${conceptId}@1`;
  const check = async (total: number, winner: string) => {
    using derive = vi.spyOn(scheduler, 'derive');
    await organizer.today(new URLSearchParams({ timeZone }));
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
  await send('companion.setMemoryHold', 'hold-subject', { target: id('subject'), held: true });
  await check(1, key);
  await send('companion.setMemoryHold', 'hold-general', { target: id('general'), held: true });
  await check(0, 'control');
});

studioPgTest('MAN-508 总览按题位合并题库边和直绑概念，只计可核验的独立终评', async db => {
  const base = await fixture(db);
  const { savePaper, workbook, submit } = base;
  const target = id('mixed'), attemptId = id('answer');
  const linked = await linkedQuestion(base);
  const { conceptIds, ...edge } = linked;
  const essay = {
    id: 'essay', kind: 'rubric', prompt: '说明理由', rubric: '依据', rubricVersion: workbookRubricVersion, conceptIds,
  };
  const materialId = id('material');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, materialId, 'activity.textMaterial', { title: topic, text: essay.prompt }, ['storage'])));
  await savePaper('mixed', target, [essay, linked, { ...edge, id: 'edge' }, { ...edge, id: 'unseen' }], { materialId });
  await displayPaperItems(workbook, target, 1, ['essay', 'q1', 'edge']);
  const answers = { essay: '两边同减', q1: '2', edge: '1', unseen: '1' };
  await submit('answer', target, answers);
  const practice = (held = new Set<string>()) => db.snapshot({ learner: studioLearner }, async tx =>
    (await planningFlow(tx, held)).flowSnap.practice?.get(conceptId));
  expect(await practice()).toMatchObject({ correct: 1, total: 2 });
  expect(await practice(new Set([attemptId]))).toBeUndefined();
  const overview = openTransparency(db).memoryOverview;
  const profile = async () => (await overview()).conceptProfiles.find(c => c.conceptId === conceptId);
  expect(await profile()).toMatchObject({ independentCount: 2, evidenceRefs: [{ id: attemptId, rev: 1 }] });
  await seedRubricAssessment(db, {
    paperId: target, attemptId, questionId: essay.id, rubric: essay.rubric, evidence: [answers.essay],
  });
  expect(await profile()).toMatchObject({ independentCount: 3, evidenceRefs: [{ id: attemptId, rev: 1 }] });
  await submit('retry', target, answers);
  expect((await profile())?.independentCount).toBe(3);
  await mutateFactAccess(db, id('source'), { purpose: ['teaching'], bumpEpoch: true });
  expect((await profile())?.independentCount).toBe(1);
  expect((await practice())?.total).toBe(1);
  await mutateFactAccess(db, materialId, { purpose: ['teaching'], bumpEpoch: true });
  expect(await practice()).toBeUndefined();
  expect(await profile()).toMatchObject({ independentCount: 0, evidenceRefs: [] });
});

studioPgTest('MAN-385 成长镜和跨期回看共同遵守暂缓与恢复', async db => {
  const base = await fixture(db);
  const { createConcept, savePaper, workbook, submit } = base;
  const shared = id('shared-concept');
  await createConcept('shared', shared, '等式变形');
  const item = { ...await linkedQuestion(base), conceptIds: [conceptId, shared] };
  const claims = studioTestCommands(db, await loadStudioTestModules('companion'), id, 'storage');
  const overview = openTransparency(db).memoryOverview;
  for (const [key, answer, days] of [['past', '试算！$5! = 120$，$5! < 6!$，\\(n!\\)', 28], ['present', '2', 1]] as const) {
    const target = id(key + '-paper');
    const at = new Date(Date.now() - days * 86_400_000).toISOString();
    await savePaper(key + '-paper', target, [item], { savedAt: at });
    await displayPaperItems(workbook, target, 1, ['q1']);
    await submit(key, target, answer, at);
    await workbook.setTeaching(target, id(key), { paperRev: 1, attemptRev: 1, enabled: true });
  }
  await using server = await startStudioHttp(db, {});
  const main = id('merged-concept');
  await createConcept('main', main, '等式的性质');
  const check = async (target: FactId, held: boolean) => {
    const result = await overview();
    expect(result.quietMasteryMirror.status).toBe(held ? 'no_eligible_pair' : 'ready');
    expect(result.conceptProfiles.find(c => c.conceptId === target)?.independentCount).toBe(held ? 0 : 2);
    expect(result.thresholdAnthology.totalEntries).toBe(held ? 0 : 2);
    if (result.quietMasteryMirror.status === 'ready') {
      const { past, present } = result.quietMasteryMirror.card;
      const pair = result.thresholdAnthology.quarters[0]!.entries[0]!;
      expect([past.stuckExcerpt, present.independentStepExcerpt]).toEqual([pair.past.stuckExcerpt, pair.present.excerpt]);
      expect(past.stuckExcerpt).toContain('试算。$5! = 120$，$5! < 6!$，\\(n!\\)');
      expect([past.href, present.href]).toEqual([pair.past.href, pair.present.href]);
    }
    expect(result.conceptProfiles.find(c => c.conceptId === conceptId)?.evidenceRefs).toHaveLength(held ? 0 : 2);
    const response = await fetch(server.origin + '/api/export?format=folio');
    expect(response.status).toBe(200);
    expect((await response.text()).includes(item.prompt)).toBe(!held);
  };
  const pauseAndResume = async (target: FactId) => {
    for (const held of [true, false]) {
      await claims.send('companion.setMemoryHold', `${target}-${held}`, { target, held });
      await check(target, held);
    }
  };
  await check(shared, false);
  await pauseAndResume(shared);
  await base.send('content.mergeKnowledgeEntity', 'merge', {
    id: shared, into: main, expectedRev: 1, targetRev: 1,
  });
  await check(main, false);
  await pauseAndResume(main);
  // 旧暂缓标记也可能只命中重定向见证，当前命令不再允许暂缓副概念。
  await base.host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, id('legacy-hold'), 'companion.memoryHold', { target: shared, held: true }, ['storage'])));
  await check(main, true);
});

studioPgTest('MAN-364 无正式判分的单题反复授权，原教材正文、雷区和历史版始终可读', async db => {
  const { content, send, workbook, savePaper, submit } = await fixture(db);
  const target = id('rubric-paper'), attemptId = id('partial');
  const item = {
    id: 'q1', kind: 'rubric', prompt: '说明移项步骤', rubric: '说明等式性质', rubricVersion: workbookRubricVersion, conceptIds: [conceptId],
  };
  const answer = '只写出第一步';
  await savePaper('rubric', target, [item]);
  await submit('partial', target, answer);
  await seedRubricAssessment(db, { paperId: target, attemptId, questionId: item.id, rubric: item.rubric, verdict: 'partial' });
  expect((await workbook.get(target)).attempts).toMatchObject([{ assessments: [{ verdict: 'partial' }] }]);
  const page = await createPage(send);
  await using python = scopedPython();
  const textbook = openTextbook(db, content, { async onFactsChanged() {} }, { python, backtrace: () => async () => null });
  await using server = await startStudioHttp(db, { textbook });
  const api = studioJsonApi(server.origin);
  const get = (suffix = '') => api('GET', `/api/textbooks/${page.id}${suffix}`);
  await textbook.linkConcept({ ...page, requestId: id('link'), conceptId, blockId: 'b' });
  const body = { id: page.id, rev: 1, blocks: [{ body: { text: topic } }] };
  const masteryPulse = { blocks: [{ concepts: [{ conceptId, state: 'unknown', reason: 'unavailable' }] }] };
  for (const [index, enabled] of [true, false, true, false].entries()) {
    await workbook.setTeaching(target, attemptId, { paperRev: index + 1, attemptRev: index + 1, enabled });
    const history = await get('?rev=1');
    expect(history).toMatchObject({ status: 200, body });
    for (let read = 0; read < 2; read++) {
      const [latest, mines] = await Promise.all([get(), get('/minefield')]);
      expect(latest).toMatchObject({ status: 200, body: { ...body, masteryPulse } });
      expect(mines).toMatchObject({ status: 200, body: { minefield: { pitfalls: [], thoughtPins: [], mistakeCrystals: [] } } });
      if (!enabled) {
        const output = JSON.stringify([history.body, latest.body, mines.body]);
        for (const secret of [target, attemptId, item.prompt, item.rubric, answer]) expect(output).not.toContain(secret);
      }
    }
  }
});

studioPgTest('MAN-364 无关概念自检题只记遗漏，保留正式判分证据并传递意外错误', async db => {
  const base = await fixture(db);
  const { send, content, question, savePaper, submit, workbook } = base;
  const page = await createPage(send);
  const formal = await linkedQuestion(base);
  const items = {
    self: { ...question, prompt: '无关题', selfCheck: true, conceptIds: [id('other')] },
    formal,
  };
  for (const [key, item] of Object.entries(items)) {
    const target = id(key + '-paper');
    await savePaper(key + '-paper', target, [item]);
    await displayPaperItems(workbook, target, 1, ['q1']);
    await submit(key, target, '2');
    await workbook.setTeaching(target, id(key), { paperRev: 1, attemptRev: 1, enabled: true });
  }
  await using python = scopedPython();
  const textbook = openTextbook(db, content, { async onFactsChanged() {} }, { python, backtrace: () => async () => null });
  using projection = vi.spyOn(mastery, 'projectTextbookMastery');
  using open = vi.spyOn(reader, 'openRetentionTarget');
  using evidence = vi.spyOn(reader, 'readWorkbookEvidence');
  await textbook.linkConcept({ ...page, requestId: id('link'), conceptId, blockId: 'b' });
  await textbook.get(page);
  const batch = projection.mock.lastCall?.[1];
  expect(batch?.slice.omissions).toContainEqual(expect.objectContaining({
    ref: expect.objectContaining({ id: id('self') }), reason: 'ineligible',
  }));
  expect(batch?.slice.events.some(event => event.ref === id('self'))).toBe(false);
  expect(batch?.completeConceptIds).toBeUndefined();
  expect(batch?.anchors).toMatchObject([{ submission: { id: id('formal') }, question: { id: formal.sourceQuestionRef.id } }]);
  await expect(evidence.mock.results.at(-1)?.value).resolves.toMatchObject({
    observation: { submission: { id: id('formal') }, result: 'correct' },
  });
  for (const error of [Object.assign(new Error(), { reason: 'ineligible' }), new WorkbookEvidenceError('missing', '')]) {
    open.mockRejectedValueOnce(error);
    await expect(textbook.get(page)).rejects.toBe(error);
  }
  const mismatch = new WorkbookEvidenceError('ineligible', '');
  evidence.mockRejectedValueOnce(mismatch);
  await expect(textbook.get(page)).rejects.toBe(mismatch);
});

studioPgTest('MAN-350 / MAN-360 练习册无概念参数时新旧口诀只回流至本人，暂缓或撤回后三处同步消失', async db => {
  const { activity, content, plan, send, submit, host } = await fixture(db);
  const [companion] = await loadStudioTestModules('companion');
  const claims = studioTestCommands(db, [companion], id, 'storage');
  const hold = (target: string, held: boolean) =>
    claims.send('companion.setMemoryHold', `hold-${target}-${held}`, { target, held });
  const page = await createPage(send);
  await submit('earlier');
  await submit('first');
  const takeaways = openTakeaway(db, activity);
  const oldText = '旧口诀别回退';
  // 直接走原命令，复现旧宿主未传概念时只绑定作答的记录。
  const oldId = id('old-claim');
  await claims.send('activity.saveOwnWordsTakeaway', 'save-old', {
    id: oldId, binding: {
      paperId, attempt: { id: id('earlier'), rev: 1 }, itemId: 'q1',
      requestId: id('save-old'), text: oldText, savedAt: new Date().toISOString(),
    },
  });
  await mutateFactAccess(db, conceptId, { bumpEpoch: true });
  const text = '过桥先变号';
  const saved = await takeaways.mutate(paperId, id('first'), 'save', {
    requestId: id('save'), attemptRev: 1, itemId: 'q1', text,
  }) as { id: string };
  const claim = (key: string) => host.snapshot(tx => host.read(tx, 'storage').fact(factId(key), { mode: 'following' }));
  expect((await claim(oldId)).value).toMatchObject({ scope: { object: id('earlier') } });
  expect((await claim(saved.id)).value).toMatchObject({ scope: { object: conceptId, basis: [
    { id: conceptId, rev: 1, accessEpoch: '1' }, { id: id('first') },
  ] } });
  await studioTestCommands(db, [activity, companion], 'man350-grant', 'storage', {
    crossModuleWrites: { 'activity.setWorkspaceTeaching': { set_purpose: ['companion.claim'] } },
  }).send('activity.setWorkspaceTeaching', 'grant-old', { id: oldId, expectedRev: 1, enabled: true });
  expect(saved).toMatchObject({ purpose: 'storage' });
  await using python = scopedPython();
  using fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network'));
  const textbook = openTextbook(db, content, { async onFactsChanged() {} }, { python, backtrace: () => async () => null });
  await textbook.linkConcept({ ...page, requestId: id('link'), conceptId, blockId: 'b' });
  const organizer = openOrganizer(db, activity, plan);
  const params = new URLSearchParams({ timeZone: 'UTC' });
  const check = async (visible: boolean, shown = text) => {
    const book = await textbook.get(page);
    const strip = book.kind === 'textbook' && book.elastic?.blocks[0]?.personalSediments;
    const sheet = await organizer.pocketCheatsheet(params);
    const audio = await organizer.commuteAudio(params);
    if (visible) expect(strip).toContainEqual(expect.objectContaining({ kind: 'own_words', text: shown }));
    for (const data of [book, sheet, audio]) expect(JSON.stringify(data).includes(shown)).toBe(visible);
  };
  await check(true);
  expect(JSON.stringify(await textbook.get(page))).not.toContain(oldText);
  expect(JSON.stringify(await textbook.get({ ...page, purpose: 'teaching' }))).not.toContain(text);
  await hold(conceptId, true);
  await check(false);
  await check(false, oldText);
  await hold(conceptId, false);
  for (const target of [saved.id, id('first')]) {
    await hold(target, true);
    await check(false);
    await hold(target, false);
  }
  await check(true);
  await takeaways.mutate(paperId, undefined, 'undo', saved);
  await check(false);
  await check(true, oldText);
  expect(JSON.stringify(await textbook.get({ ...page, purpose: 'teaching' }))).not.toContain(oldText);
  await hold(id('earlier'), true);
  await check(false, oldText);
  await hold(id('earlier'), false);
  await check(true, oldText);
  await takeaways.mutate(paperId, undefined, 'undo', { undo_token: id('save-old') });
  await check(false, oldText);
  expect(fetch).not.toHaveBeenCalled();
});

studioPgTest('MAN-360 来源题仅沿本人可读的目标边绑定口诀，重试保留首次见证', async db => {
  const { activity, send, host, savePaper, createConcept, question, submit } = await fixture(db);
  const target = id('linked-paper');
  const source = await saveSource(send, question.prompt);
  const item = { ...question, conceptIds: [id('missing')], sourceQuestionRef: { id: source.id, rev: 1 } };
  await savePaper('linked', target, [item]);
  await submit('linked-attempt', target);
  const takeaways = openTakeaway(db, activity);
  const save = (text: string) => takeaways.mutate(target, id('linked-attempt'), 'save', {
    requestId: id(text), attemptRev: 1, itemId: 'q1', text,
  }) as Promise<{ id: string }>;
  const latest = () => host.snapshot(tx => personalTakeaways(tx, new Set([conceptId]), new Set()));
  const legacy = await save('旧提醒');
  expect((await latest()).size).toBe(0);
  await linkSource(send, source);
  expect(await save('旧提醒')).toEqual(legacy);
  expect((await latest()).get(conceptId)?.text).toBe('旧提醒');
  const saved = await save('新提醒');
  const claim = await host.snapshot(tx => host.read(tx, 'storage').fact(factId(saved.id), { mode: 'following' }));
  expect(claim.value).toMatchObject({ scope: { object: conceptId } });
  await takeaways.mutate(target, undefined, 'undo', saved);
  await mutateFactAccess(db, id('target'), { purpose: ['teaching'] });
  await save('不能沿此边回流');
  expect((await latest()).size).toBe(0);
  const secondaryId = id('secondary-concept'), multiPaper = id('multi-paper');
  await createConcept('secondary', secondaryId, '方程验根', id('note'), '次概念');
  await savePaper('multi', multiPaper, [{ ...question, conceptIds: [conceptId, secondaryId] }]);
  await submit('multi-attempt', multiPaper);
  const [companion] = await loadStudioTestModules('companion');
  await studioTestCommands(db, [companion], id, 'storage').send('activity.saveOwnWordsTakeaway', 'save-multi-old', {
    id: id('multi-old'), binding: {
      paperId: multiPaper, attempt: { id: id('multi-attempt'), rev: 1 }, itemId: 'q1',
      requestId: id('save-multi-old'), text: '只归主概念', savedAt: new Date().toISOString(),
    },
  });
  const onlySecondary = await host.snapshot(tx => personalTakeaways(tx, new Set([secondaryId]), new Set()));
  expect(onlySecondary.size).toBe(0);
  const both = await host.snapshot(tx => personalTakeaways(tx, new Set([conceptId, secondaryId]), new Set()));
  expect([...both.keys()]).toEqual([conceptId]);
});

studioPgTest('MAN-374 本人订正在试卷授权往返后仍可重开、去重并退出今天，反思不随卷授权', async db => {
  const { activity, plan, host, workbook, firstAnswer, evidence, timeZone } = await fixture(db);
  const attempt = await firstAnswer();
  const watermark = await host.snapshot(deletionWatermark);
  const correct = (attemptRev: number, note: string, answer?: unknown) =>
    workbook.correct(paperId, attempt, { attemptRev, itemId: 'q1', note, answer }, watermark);
  const organizer = openOrganizer(db, activity, plan);
  await using server = await startStudioHttp(db, { organizer, workbook });
  const api = studioJsonApi<Awaited<ReturnType<typeof organizer.today>>>(server.origin);
  const pending = async () => {
    const today = await api('GET', `/api/today?timeZone=${timeZone}`);
    expect(today.status).toBe(200);
    return today.body.items.some(({ candidate }) => candidate.pendingCorrection?.attemptId === attempt);
  };
  const wrong = await correct(1, '再试', '3');
  expect(wrong.verdict).toBe('incorrect');
  const toggle = (rev: number, enabled: boolean) => workbook.setTeaching(paperId, attempt, { paperRev: rev, attemptRev: rev, enabled });
  expect((await toggle(1, true)).attempts[0]?.correctedItemIds).toBeUndefined();
  expect(await pending()).toBe(true);
  await toggle(2, false);
  let saved = await correct(3, '移项漏了变号');
  const first = saved;
  for (const rev of [3, 4, 5]) {
    const enabled = rev !== 4;
    const updated = await toggle(rev, enabled);
    const view = { rev: rev + 1, correctedItemIds: ['q1'], corrections: { q1: saved } };
    expect(updated.attempts).toMatchObject([view]);
    expect(await pending()).toBe(false);
    expect(await api('GET', `/api/papers/${paperId}`)).toMatchObject({ status: 200, body: { attempts: [view] } });
    expect(await correct(rev + 1, saved.note!, saved.correctedAnswer)).toEqual(saved);
    expect((await evidence('teaching')).attempts).toMatchObject(enabled ? [{ outcome: 'incorrect', exposure: 'independent' }] : []);
    if (rev === 3) saved = await correct(4, '两边同时减四', '2');
  }
  expect(saved).toMatchObject({ verdict: 'correct' });
  expect((await evidence()).attempts).toMatchObject([{ outcome: 'incorrect', exposure: 'independent' }]);
  expect(await host.snapshot(tx => listWorkbookCorrectionIds(tx, paperId))).toEqual([wrong.id, first.id, saved.id]);
  for (const { id } of [first, saved]) {
    const reflection = await host.snapshot(tx => host.read(tx, 'storage').fact(id, { mode: 'following' }));
    expect(reflection.purpose).toEqual(['storage']);
  }
  await expect(correct(1, '旧请求')).rejects.toMatchObject({ status: 403 });
  await correct(6, '重新试算', '5');
  expect((await toggle(6, false)).attempts[0]?.correctedItemIds).toBeUndefined();
  expect(await pending()).toBe(true);
});

studioPgTest('MAN-387 本人订正随授权往返保留，原卷、今天与总览区分待订正题位和独立错答', async db => {
  const { workbook, activity, plan, target, attempt, note, saved, timeZone } = await weaknessFixture(db);
  const organizer = openOrganizer(db, activity, plan);
  await using python = scopedPython();
  const transparency = openTransparency(db, { python, backtrace: () => async () => null });
  await using server = await startStudioHttp(db, { organizer, workbook, transparency });
  const overview = studioJsonApi<Awaited<ReturnType<typeof transparency.memoryOverview>>>(server.origin);
  const today = studioJsonApi<Awaited<ReturnType<typeof organizer.today>>>(server.origin);
  for (const rev of [1, 2, 3]) {
    if (rev > 1) await workbook.setTeaching(target, attempt, { paperRev: rev - 1, attemptRev: rev - 1, enabled: rev === 2 });
    const sheet = await studioJsonApi(server.origin)('GET', `/api/papers/${target}`);
    expect(sheet).toMatchObject({ status: 200, body: { attempts: [{
      rev, correctedItemIds: ['b1', 'b2'], corrections: { b1: { note }, b2: saved },
    }] } });
    const day = await today('GET', `/api/today?timeZone=${timeZone}`);
    expect(day.status).toBe(200);
    expect(day.body.items.some(({ candidate }) => candidate.pendingCorrection)).toBe(false);
    const result = await overview('GET', '/api/memory/overview');
    expect(result.status).toBe(200);
    expect(JSON.stringify([result.body, day.body])).not.toContain(note);
    const { sampleCount, priorityConcepts } = result.body.weaknessSummary;
    expect(sampleCount).toBe(2);
    expect(priorityConcepts).toMatchObject([{
      conceptId, status: rev === 1 ? 'fading' : 'weak', uncorrectedErrorCount: 0, nextAction: 'quick_paper',
    }]);
    const refs = priorityConcepts[0]!.evidenceRefs;
    expect(refs.some(ref => ref.itemId)).toBe(false);
    expect(refs).toContainEqual({ id: attempt, rev, href: `/papers/${target}` });
    expect(refs.some(ref => ref.id === saved.id)).toBe(rev === 1);
  }
});

studioPgTest('MAN-627 两份获准历史卷的同概念错步触发交卷前提醒', async db => {
  const base = await fixture(db);
  const { workbook, savePaper, send } = base;
  for (const key of ['first', 'second', 'current']) {
    const target = id(key);
    const prompt = key + base.question.prompt;
    const source = await saveSource(send, prompt, key + '-source');
    await linkSource(send, source, key + '-edge');
    await savePaper(key, target, [{ ...base.question, prompt, sourceQuestionRef: { id: source.id, rev: 1 } }]);
    if (key === 'current') break;
    await displayPaperItems(workbook, target, 1, ['q1']);
    const { attempts: [attempt] } = await workbook.submit(target, { requestId: target, answers: { q1: '1' } });
    await db.query(`UPDATE fact_revs SET data=jsonb_set(data,'{feedback,0,errorStage}','"execution"')
      WHERE learner_id=$1 AND fact_id=$2`, [studioLearner, attempt!.id]);
    await workbook.setTeaching(target, attempt!.id, { paperRev: 1, attemptRev: 1, enabled: true });
  }
  const target = id('current');
  await send('activity.setWorkspaceTeaching', 'grant', { id: target, expectedRev: 1, enabled: true });
  const reminders = await workbook.preSubmitPitfalls(target, createStudioPreSubmitAuthority());
  expect(reminders).toMatchObject([{ anchors: [{ itemId: 'q1', number: 1 }] }]);
});

studioPgTest('MAN-510 同卷错因共享评分，题源与接收限制逐项生效，撤权后重新核验', async db => {
  const { workbook, question, savePaper, send, host } = await fixture(db);
  const target = id('pair');
  const source = await saveSource(send, question.prompt);
  await savePaper('pair', target, [question, { ...question, id: 'q2', sourceQuestionRef: { id: source.id, rev: 1 } }]);
  const submitted = await workbook.submit(target, { requestId: 'pair-attempt', answers: { q1: '1', q2: '1' } });
  const attempt = submitted.attempts[0]!.id;
  await workbook.setTeaching(target, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  const read = () => host.snapshot(async tx => {
    const causes = learnerMisconceptions(tx);
    const items = async (omit?: string) => {
      const result = await readMisconceptions(tx, causes, [conceptId], { check: async f => f.ref.id !== omit });
      return result.items.flatMap(m => m.value.sourceRefs.map(r => r.itemId)).sort();
    };
    return [await items(), await items(source.id), await items(attempt), await items()];
  });
  const both = ['q1', 'q2'];
  using grades = vi.spyOn(workspace, 'readWorkspaceAttemptAssessments');
  expect(await read()).toEqual([both, ['q1'], [], both]);
  expect(grades).toHaveBeenCalledTimes(1);
  const stale = await host.snapshot(async tx => learnerMisconceptions(tx));
  await db.snapshot({ learner: learnerId(id('other')) }, async tx => {
    await expect(readMisconceptions(tx, stale)).rejects.toThrow();
    expect((await readMisconceptions(tx, learnerMisconceptions(tx))).items).toEqual([]);
  });
  await mutateFactAccess(db, source.id, { purpose: ['storage'], bumpEpoch: true });
  expect(await read()).toEqual([['q1'], ['q1'], [], ['q1']]);
  await workbook.setTeaching(target, attempt, { paperRev: 2, attemptRev: 2, enabled: false });
  expect(await read()).toEqual([[], [], [], []]);
});

studioPgTest('MAN-387 同概念逐题读取最新订正，未判定的单步修补仍待完成，题源失效即移除引用', async db => {
  const { activity, plan, workbook, question, savePaper, submit, send, watermark, timeZone } = await weaknessFixture(db);
  const target = id('mixed'), attempt = id('mixed-attempt');
  const source = await saveSource(send, question.prompt);
  const step = {
    id: 'step', kind: 'rubric', prompt: '说明推导', rubric: '等式变形', rubricVersion: workbookRubricVersion, conceptIds: [conceptId],
  };
  const questions = [question, { ...question, id: 'q2', sourceQuestionRef: { id: source.id, rev: 1 } }, step];
  await savePaper('mixed', target, questions);
  await submit('mixed-attempt', target, { q1: '1', q2: '1', step: 'x+4=6\nx=3' });
  await seedRubricAssessment(db, { paperId: target, attemptId: attempt, questionId: step.id,
    rubric: step.rubric, verdict: 'partial', feedback: '第2步（未满足）' });
  const correct = (itemId: string, answer: string) => workbook.correct(target, attempt, { attemptRev: 1, itemId, answer }, watermark);
  await correct('q1', '2');
  await correct('q2', '2');
  await correct('q2', '3');
  const repair = await workbook.repairStep(target, attempt, {
    requestId: id('repair'), attemptRev: 1, itemId: step.id, repairedStepIndex: 1, revisedStepText: 'x=2',
  }, watermark);
  expect(repair).toMatchObject({ correctionVerdict: 'pending', independentStrongEvidence: false });
  expect((await workbook.get(target)).attempts[0]).toMatchObject({ correctedItemIds: ['q1'] });
  const today = await openOrganizer(db, activity, plan).today(new URLSearchParams({ timeZone }));
  expect(today.items.map(i => i.candidate.pendingCorrection).filter(Boolean)).toMatchObject([
    { attemptId: attempt, itemIds: ['q2', 'step'], incorrectCount: 1, partialCount: 1 },
  ]);
  const pending = checkPending(db, target, attempt);
  await pending(1, 'q2', 'step');
  await mutateFactAccess(db, source.id, { purpose: ['teaching'] });
  await pending(1, 'step');
});

studioPgTest('MAN-374 / MAN-387 不延续不可读、撤回或已擦除的订正，作答代次异常和实改后改回也不能继承', async db => {
  const { host, workbook, submit, watermark } = await weaknessFixture(db);
  const attempt = id('first');
  await submit('first');
  const correct = (note: string, answer?: string) => workbook.correct(paperId, attempt, { attemptRev: 1, itemId: 'q1', note, answer }, watermark);
  const hidden = await correct('已收回');
  const withdrawn = await correct('已撤回', '3');
  const erased = await correct('已擦除');
  const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const detail = async () => (await workbook.get(paperId)).attempts[0];
  const pending = checkPending(db, paperId, attempt);
  await workbook.setTeaching(paperId, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  await pending(2);
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase')), root: erased.id, expectedRev: 1,
  }, async () => ({ ids: [erased.id], commandTypes: ['activity.recordWorkbookCorrection'], hasObject: false }), async () => {});
  expect((await detail())?.corrections?.q1?.id).toBe(withdrawn.id);
  await pending(2, 'q1');
  await write([{ kind: 'retract', id: withdrawn.id, expectedRev: 1 as Revision }], 374);
  expect((await detail())?.corrections?.q1?.id).toBe(hidden.id);
  await pending(2);
  await mutateFactAccess(db, hidden.id, { purpose: ['teaching'] });
  expect((await detail())?.corrections).toBeUndefined();
  await pending(2, 'q1');
  const claims = studioTestCommands(db, await loadStudioTestModules('companion'), id, 'storage');
  for (const target of [attempt, conceptId]) {
    await claims.send('companion.setMemoryHold', 'hold-' + target, { target, held: true });
    // 此处只有一个概念。直接暂缓或通过旧作答暂缓时，成长线不再推荐该概念做新题。
    const { weaknessSummary } = await openTransparency(db).memoryOverview();
    expect(weaknessSummary).toMatchObject({ sampleCount: 0, priorityConcepts: [], topErrorStages: [] });
    await claims.send('companion.setMemoryHold', 'release-' + target, { target, held: false });
    await pending(2, 'q1');
  }
  await mutateFactAccess(db, hidden.id, { purpose: ['storage'] });
  await mutateFactAccess(db, attempt, { bumpEpoch: true });
  expect((await detail())?.corrections).toBeUndefined();
  await pending(2, 'q1');
  const { value } = await host.snapshot(tx => host.read(tx, 'storage').fact(attempt, { mode: 'following' }));
  const changed = { ...value as JsonObject, answers: { q1: '4' } };
  await write([{ kind: 'correct', id: attempt, expectedRev: 2 as Revision, data: changed }], 375);
  await write([{ kind: 'correct', id: attempt, expectedRev: 3 as Revision, data: value }], 376);
  // 令代次差也与修订差相等，确保逐版核验能独立拒绝中途实改。
  await mutateFactAccess(db, attempt, { bumpEpoch: true });
  expect(await detail()).toMatchObject({ rev: 4, correctionItemIds: ['q1'] });
  expect((await detail())?.corrections).toBeUndefined();
  await pending(4, 'q1');
});

studioPgTest('MAN-403 本人订正反思在纯授权变更后保留，暂缓原卷/作答/依据/订正事实时立即隐藏与阻断，读取无 N+1', async db => {
  const { workbook, submit, send, savePaper, question, watermark } = await weaknessFixture(db);
  const attempt = id('hold-403');
  await submit('hold-403');
  const note = '刹车距离计算漏看初速度方向';
  const saved = await workbook.correct(paperId, attempt, { attemptRev: 1, itemId: 'q1', note }, watermark);
  const detail = async () => (await workbook.get(paperId)).attempts.find(a => a.id === attempt);
  await workbook.setTeaching(paperId, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  expect((await detail())?.corrections?.q1?.note).toBe(note);
  const claims = studioTestCommands(db, await loadStudioTestModules('companion'), id, 'storage');
  const hold = (key: string, target: string, held: boolean) =>
    claims.send('companion.setMemoryHold', key, { target, held });
  const seedHold = async (key: string, target: FactId) => {
    const holdId = id(key);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, holdId, 'companion.memoryHold', { target, held: true }, ['storage'])));
    return holdId;
  };
  await hold('hold-attempt-403', attempt, true);
  expect((await detail())?.corrections).toBeUndefined();
  expect((await detail())?.correctedItemIds).toBeUndefined();
  await expect(workbook.correct(paperId, attempt, { attemptRev: 2, itemId: 'q1' }, watermark))
    .rejects.toMatchObject({ status: 409 });
  await expect(workbook.correct(paperId, attempt, { attemptRev: 2, itemId: 'q1', note }, watermark))
    .rejects.toMatchObject({ status: 409 });
  await hold('release-attempt-403', attempt, false);
  expect((await detail())?.corrections?.q1?.note).toBe(note);
  const holdPaper = await seedHold('hold-paper-403', paperId);
  expect((await detail())?.corrections).toBeUndefined();
  await expect(workbook.correct(paperId, attempt, { attemptRev: 2, itemId: 'q1' }, watermark))
    .rejects.toMatchObject({ status: 409 });
  await mutateFactAccess(db, holdPaper, { retract: true });
  expect((await detail())?.corrections?.q1?.note).toBe(note);
  await seedHold('hold-corr-403', saved.id);
  expect((await detail())?.corrections).toBeUndefined();
  expect((await detail())?.correctedItemIds).toBeUndefined();

  const linkedPaper = id('hold-403-linked'), matId = id('hold-403-mat'), photoId = id('hold-403-photo');
  const src = await saveSource(send, question.prompt, 'hold-403-src');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, matId, 'activity.textMaterial', { title: topic, text: topic }, ['storage']);
    await seedStudioFact(tx, tick, photoId, 'capture.source', {
      kind: 'photo', retentionPolicy: 'retained', occurredAt: null, recordedAt: null,
      originals: [{ blobRef: photoId, name: 'a.png', mediaType: 'image/png', size: 8, sha256: 'a'.repeat(64) }],
      unit: { kind: 'capture', title: '照片', blocks: [] },
      workbookAttachment: { paperId: linkedPaper, itemId: 'q2', scope: 'inherit' },
    }, ['storage']);
  }));
  const q2 = {
    id: 'q2', kind: 'rubric', prompt: '写推导', rubric: '步骤完整',
    rubricVersion: workbookRubricVersion, conceptIds: [conceptId],
  };
  await savePaper('hold-403-lp', linkedPaper, [
    { ...question, sourceQuestionRef: { id: src.id, rev: 1 } }, q2,
  ], { materialId: matId });
  const sub = async (req: string) => {
    const res = await workbook.submit(linkedPaper, {
      requestId: id(req), paperRev: 1, answers: { q1: '1', q2: '见照片' },
      questionAttachments: { q2: [{ originalId: photoId, rev: 1 }] },
    });
    const attId = factId(res.attempts.find(a => a.requestId === id(req))!.id);
    await seedRubricAssessment(db, {
      paperId: linkedPaper, attemptId: attId, questionId: 'q2', rubric: q2.rubric, verdict: 'partial',
      mode: 'following', extraInputs: [{ id: photoId, rev: 1, accessEpoch: '0', mode: 'following' }],
    });
    await workbook.correct(linkedPaper, attId, { attemptRev: 1, itemId: 'q1', note: 'q1反思' }, watermark);
    await workbook.correct(linkedPaper, attId, { attemptRev: 1, itemId: 'q2', note: 'q2反思' }, watermark);
    return attId;
  };
  const att1 = await sub('hold-403-a1');
  await sub('hold-403-a2');
  for (const [label, target, itemId] of [
    ['mat', matId, 'q1'], ['src', factId(src.id), 'q1'], ['photo', photoId, 'q2'],
  ] as const) {
    const holdId = await seedHold(`hold-${label}-403`, target);
    const view = (await workbook.get(linkedPaper)).attempts.find(a => a.id === att1);
    expect(view?.corrections?.[itemId]).toBeUndefined();
    await expect(workbook.correct(linkedPaper, att1, { attemptRev: 1, itemId }, watermark))
      .rejects.toMatchObject({ status: 409 });
    await mutateFactAccess(db, holdId, { retract: true });
  }
  const origSnap = db.snapshot.bind(db);
  const holdTargets: string[] = [];
  using _snap = vi.spyOn(db, 'snapshot').mockImplementation((scope, read, opts) => origSnap(scope, tx => {
    const origQuery = tx.query;
    vi.spyOn(tx, 'query').mockImplementation((sql, params) => {
      if (sql.includes("companion.memoryHold") && typeof params?.[1] === 'string') holdTargets.push(params[1]);
      return origQuery(sql, params);
    });
    return read(tx);
  }, opts));
  const full = await workbook.get(linkedPaper);
  expect(full.attempts).toHaveLength(2);
  for (const target of [linkedPaper, matId, src.id, photoId]) {
    expect(holdTargets.filter(t => t === target)).toHaveLength(1);
  }
});

studioPgTest('MAN-388 未关联概念的待订正卷复核书签依据并按本人可读的学科别名排除', async db => {
  const { activity, plan, saveExam, savePaper, question, submit, now } = await fixture(db);
  const target = id('pending'), title = '数学练习';
  await savePaper('pending', target, [{ ...question, conceptIds: [] }], { title });
  await submit('pending-answer', target);
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id('local'),
    'content.asset', { kind: 'discipline', title: '数学', key: '数A', blocks: [] }, ['storage'])));
  await saveExam(2, []);
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now);
  const params = new URLSearchParams({ timeZone: 'UTC', format: 'html' });
  const today = await organizer.today(params);
  expect(today.examTaper?.pocketTopics).toContain(title);
  const segment = (await organizer.commuteAudio(params)).segments.find(s => s.spokenText.includes(title))!;
  await checkBookmarkEpochs(db, organizer, params, segment.segmentId, [target, id('pending-answer')]);
  const [companion] = await loadStudioTestModules('companion');
  const { sendAs } = studioTestCommands(db, [activity, companion], 'alias-388', 'teaching');
  await saveTurnDirective(sendAs, id('refusal'), '不要推数A', { kind: 'learner_request' });
  const filtered = await organizer.today(params);
  expect(filtered.items.some(i => i.candidate.open?.id === target)).toBe(false);
  expect(filtered.examTaper?.pocketTopics).not.toContain(title);
  expect(JSON.stringify([await organizer.pocketCheatsheet(params), await organizer.commuteAudio(params)])).not.toContain(title);
});

studioPgTest('MAN-388 暂缓同卷错题仍保留独立答对项，拒绝仅本人可读的上游学科后不再推荐它', async db => {
  const { activity, plan, send, workbook, createConcept, savePaper, saveExam, submit, question, now } = await fixture(db);
  const [companion] = await loadStudioTestModules('companion');
  const peer = id('peer'), target = id('mixed'), attempt = id('mixed-answer'), discipline = id('subject');
  await createConcept('peer', peer, '合并同类项');
  await linkConfusable(send, 'contrast', id('contrast'), peer);
  await savePaper('mixed', target, [
    question, { ...question, id: 'q2', prompt: '解 2x+x=6', conceptIds: [peer] },
  ]);
  await displayPaperItems(workbook, target, 1, ['q1', 'q2']);
  await submit('mixed-answer', target, { q1: '1', q2: '2' });
  const params = new URLSearchParams({ timeZone: 'UTC', format: 'html' });
  {
    await using python = scopedPython();
    const evaluated = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now, python);
    const segment = (await evaluated.commuteAudio(params)).segments.find(s => s.conceptId === peer)!;
    await checkBookmarkEpochs(db, evaluated, params, segment.segmentId, [id('contrast')]);
  }
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now);
  const items = async () => (await organizer.pocketCheatsheet(params)).data.panels[1].items.map(i => [i.id, i.tag]);
  expect(await items()).toEqual([[conceptId, '薄弱概念'], [peer, '已稳要点']]);
  await studioTestCommands(db, [companion], id, 'storage').send('companion.setMemoryHold', 'hold', { target: attempt, held: true });
  expect(await items()).toEqual([[peer, '已稳要点']]);
  await linkSubject(db, peer, discipline, id('edge'), '数学', ['storage', 'teaching']);
  await mutateFactAccess(db, discipline, { purpose: ['storage'] });
  expect(await items()).toEqual([[peer, '已稳要点']]);
  await saveExam(1, ['数学']);
  const compare = async (visible: boolean) => {
    const today = await organizer.today(params);
    expect(today.examTaper?.stableTopics).toEqual(visible ? ['合并同类项'] : []);
    expect(Boolean(today.steadyStateNote?.lines[0].includes('合并同类项'))).toBe(visible);
    expect(await items()).toEqual(visible ? [[peer, '已稳要点']] : []);
    expect((await organizer.commuteAudio(params)).segments.some(s => s.conceptId === peer)).toBe(visible);
  };
  await compare(false);
  await mutateFactAccess(db, discipline, { purpose: ['storage', 'teaching'] });
  await compare(true);
  const episode = await organizer.commuteAudio(params);
  const segmentId = episode.segments.find(s => s.conceptId === peer)!.segmentId;
  await checkBookmarkEpochs(db, organizer, params, segmentId, [discipline, id('edge'), attempt, target], discipline);
  await mutateFactAccess(db, peer, { purpose: ['storage'] });
  await compare(false);
  await mutateFactAccess(db, peer, { purpose: ['storage', 'teaching'] });
  await compare(true);
  // 复学日没有考前范围。本人可见两个上游学科，获准教学的只有数学。
  const later = new Date(Date.parse(now) + 2 * 86_400_000).toISOString();
  const resumed = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => later);
  const lastOpenedAt = new Date(Date.parse(now) - 10 * 86_400_000).toISOString();
  const checkReentry = async (visible: boolean) => {
    const today = await resumed.today(new URLSearchParams({ timeZone: 'UTC', lastOpenedAt }));
    expect(today.reentryPlan?.triggered).toBe(true);
    expect(Boolean(today.steadyStateNote?.lines[0].includes('合并同类项'))).toBe(visible);
    expect(JSON.stringify(today.reentryPlan).includes(peer)).toBe(visible);
  };
  await linkSubject(db, peer, id('physics'), id('other-edge'), '物理');
  await checkReentry(true);
  const { sendAs } = studioTestCommands(db, [activity, companion], 'refuse-388', 'teaching');
  await saveTurnDirective(sendAs, id('refusal'), '不要推数学', { kind: 'learner_request' });
  await checkReentry(false);
  await compare(false);
  await mutateFactAccess(db, discipline, { purpose: ['storage'] });
  await checkReentry(false);
  await saveExam(1, [], 'scope', 1);
  await compare(false);
  expect(JSON.stringify([await organizer.pocketCheatsheet(params), await organizer.commuteAudio(params)])).not.toContain('合并同类项');
});

studioPgTest('MAN-433 中性卷名逐题核对本人拒绝的上游别名和直接学科，解除后仅恢复未订正项', async db => {
  const { activity, plan, send, workbook, savePaper, question, submit, timeZone } = await fixture(db);
  const target = id('weekly'), attempt = id('weekly-attempt'), grade = id('grade');
  const physics = id('motion'), chemistry = id('reaction'), subject = id('subject');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const concept = (title: string, tags: string[]) => ({ kind: 'concept', title, body: title, basis: [], tags, links: [] });
    await seedStudioFact(tx, tick, physics, 'activity.workspaceEntry', concept('匀速', []), ['storage']);
    await seedStudioFact(tx, tick, chemistry, 'activity.workspaceEntry', concept('置换', ['学科：化学']), ['storage', 'teaching']);
  }));
  await linkSubject(db, physics, subject, id('edge'), '物理', ['storage'], '物A');
  const q2 = { id: 'q2', kind: 'rubric', prompt: '说明反应', rubric: '解释', rubricVersion: workbookRubricVersion, conceptIds: [chemistry] };
  await savePaper('weekly', target, [{ ...question, conceptIds: [conceptId, physics] }, q2], { title: '周测一' });
  await submit('weekly-attempt', target, { q1: '1', q2: '接近' });
  await seedRubricAssessment(db, { id: grade, paperId: target, attemptId: attempt, questionId: 'q2', rubric: q2.rubric, verdict: 'partial' });
  const [companion] = await loadStudioTestModules('companion');
  const { sendAs } = studioTestCommands(db, [activity, companion], 'refuse-433', 'teaching');
  const organizer = openOrganizer(db, activity, plan);
  await using server = await startStudioHttp(db, { organizer, workbook });
  const api = studioJsonApi<Awaited<ReturnType<typeof organizer.today>>>(server.origin);
  const pending = async () => (await api('GET', `/api/today?timeZone=${timeZone}`)).body.items
    .find(i => i.candidate.id === `correction:${target}@1`)?.candidate;
  expect(await pending()).toMatchObject({ minutes: 6, pendingCorrection: { itemIds: ['q1', 'q2'], incorrectCount: 1, partialCount: 1 } });
  await saveTurnDirective(sendAs, id('omit'), '不要推物A', { kind: 'learner_request' }, [subject]);
  expect(await pending()).toMatchObject({
    minutes: 3, reason: expect.stringContaining('1 道部分正确'), evidence: [attempt + '@1', grade + '@1'],
    pendingCorrection: { itemIds: ['q2'], incorrectCount: 0, partialCount: 1, itemAttempts: [{ itemId: 'q2', attemptId: attempt, attemptRev: 1 }] },
  });
  await saveTurnDirective(sendAs, id('omit2'), '不要推化学', { kind: 'learner_request' }, [chemistry]);
  expect(await pending()).toBeUndefined();
  await send('activity.recordWorkbookCorrection', 'correct', {
    id: id('fix'), data: { paperId: target, attempt: { id: attempt, rev: 1 }, itemId: 'q1' },
  });
  await mutateFactAccess(db, [id('omit'), id('omit2')], { retract: true });
  expect((await pending())?.pendingCorrection?.itemIds).toEqual(['q2']);
});

studioPgTest('MAN-388 直接学科不遮蔽仅本人可读的上游学科拒绝', async db => {
  const { activity, plan, workbook, savePaper, question, now, submit } = await fixture(db);
  const concept = id('tagged'), target = id('tagged-paper'), title = '变化率';
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, concept, 'activity.workspaceEntry', {
      kind: 'concept', title, body: title, basis: [], tags: ['学科：数学'], links: [],
    }, ['storage', 'teaching']);
  }));
  await linkSubject(db, concept, id('physics'), id('origin'), '物理');
  await savePaper('tagged-paper', target, [{ ...question, conceptIds: [concept] }]);
  await displayPaperItems(workbook, target, 1, ['q1']);
  await submit('tagged-answer', target, '2');
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now);
  const lastOpenedAt = new Date(Date.parse(now) - 10 * 86_400_000).toISOString();
  const params = new URLSearchParams({ timeZone: 'UTC', format: 'html', lastOpenedAt });
  const check = async (visible: boolean) => {
    const today = await organizer.today(params);
    expect(Boolean(today.steadyStateNote?.lines[0].includes(title))).toBe(visible);
    expect(JSON.stringify(today.reentryPlan).includes(concept)).toBe(visible);
    const sheet = await organizer.pocketCheatsheet(params);
    expect(sheet.data.panels[1].items.some(i => i.id === concept)).toBe(visible);
    expect(sheet.html?.includes(title)).toBe(visible);
    expect((await organizer.commuteAudio(params)).segments.some(s => s.conceptId === concept)).toBe(visible);
  };
  await check(true);
  const [companion] = await loadStudioTestModules('companion');
  const { sendAs } = studioTestCommands(db, [activity, companion], 'tagged-388', 'teaching');
  await saveTurnDirective(sendAs, id('refusal'), '不要推物理', { kind: 'learner_request' });
  await check(false);
});

studioPgTest('MAN-388 考试日只有错因时仍向本人揭晓自留口诀，撤权后停止使用', async db => {
  const { activity, plan, send, saveExam, workbook, now, paper, submit, host } = await fixture(db);
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now);
  const params = new URLSearchParams({ timeZone: 'UTC' });
  const sourceRefs: CrystalSourceRef[] = [];
  for (const key of ['one', 'two', 'three']) {
    const target = id(key + '-paper'), attempt = id(key);
    await send('activity.saveWorkbookPaper', key + '-paper', { id: target, data: paper });
    await submit(key, target);
    await workbook.setTeaching(target, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
    const fact = await host.snapshot(tx => host.read(tx, 'teaching').fact(attempt, { mode: 'following' }));
    sourceRefs.push({ id: attempt, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, itemId: 'q1' });
  }
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id('crystal'),
    'companion.mistakeCrystal', { conceptId, patternKey: 'sign', rule: '检查移项符号', sourceRefs })));
  await saveExam(0);
  await submit('own');
  const text = '过桥先变号';
  const memo = await openTakeaway(db, activity).mutate(paperId, id('own'), 'save', {
    requestId: id('memo'), attemptRev: 1, itemId: 'q1', text,
  }) as { id: string };
  const check = async (visible: boolean) => {
    const sheet = await organizer.pocketCheatsheet(new URLSearchParams({ timeZone: 'UTC', format: 'html' }));
    const audio = await organizer.commuteAudio(params);
    const today = await organizer.today(params);
    expect(today.c5Summary.mistakeCrystalCount).toBe(visible ? 1 : 0);
    expect(sheet.data.panels[1].items).toEqual([]);
    if (!visible) {
      expect(sheet.data.panels[0].items).toEqual([]);
      expect(JSON.stringify([sheet, audio, today])).not.toMatch(/检查移项符号|过桥先变号/);
      return;
    }
    expect(sheet.data.panels[0].items[0]?.detail).toContain(text);
    expect(sheet.html).toContain('检查移项符号');
    const segment = audio.segments.find(s => s.sourceFactId);
    expect(segment?.spokenText).toContain('检查移项符号');
    expect(segment?.retrievalCue?.revealText).toContain(text);
    expect([segment?.spokenText, segment?.retrievalCue?.narrationText].join('')).not.toContain(text);
  };
  await check(true);
  const segment = (await organizer.commuteAudio(params)).segments.find(s => s.sourceFactId)!;
  await checkBookmarkEpochs(db, organizer, params, segment.segmentId, [memo.id]);
  await mutateFactAccess(db, conceptId, { purpose: ['storage'] });
  await check(false);
  await mutateFactAccess(db, conceptId, { purpose: ['storage', 'teaching'] });
  await check(true);
  const [companion] = await loadStudioTestModules('companion');
  const { sendAs } = studioTestCommands(db, [activity, companion], 'omit-388', 'teaching');
  await saveTurnDirective(sendAs, id('omit'), '不要推' + topic, { kind: 'learner_request' });
  await check(false);
});

studioPgTest('MAN-392 整卡按日、版次与授权核对，选项重试不重复记笔记', async db => {
  const { activity, plan, saveExam, workbook, now, submit, evidence } = await fixture(db);
  await saveExam(1);
  await displayPaperItems(workbook, paperId, 1, ['q1']);
  await submit('first');
  const before = await evidence();
  let at = now;
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => at);
  const params = new URLSearchParams({ timeZone: 'UTC', format: 'html' });
  const { data } = await organizer.pocketCheatsheet(params);
  const { version, generatedDate, timeZone } = data;
  const marks = data.panels.flatMap(p => p.items).map(({ code, title }, i) => ({ code, topic: title, mark: i ? 'flagged' : 'checked' }));
  const input = { requestId: id('pocket'), version, generatedDate, timeZone, marks, deletionWatermark: '0' };
  const save = (patch = {}) => organizer.reconcilePocketCheatsheet({ ...input, ...patch }, '0');
  for (const patch of [{ version: '' }, { generatedDate: '2000-01-01' }, { marks: [...marks, marks[0]] },
    { marks: [{ ...marks[0], topic: '另一项' }] }, { marks: [{ ...marks[0], code: 'PK-99' }] }]) {
    await expect(save(patch)).rejects.toMatchObject({ status: 409 });
  }
  at = new Date(Date.parse(now) + 86400000).toISOString();
  await expect(save()).rejects.toMatchObject({ status: 409 });
  at = now;
  expect((await organizer.snapshot()).notes).toHaveLength(0);
  const [first, retry] = await Promise.all([save(), save()]);
  expect(first).toMatchObject({ stabilizedCount: 1, flaggedCount: 1 });
  expect(retry).toEqual(first);
  expect((await organizer.snapshot()).notes.map(n => n.id).sort()).toEqual([first.acknowledgment!.id, first.notesCreated[0]!.id].sort());
  expect(await evidence()).toEqual(before);
  await mutateFactAccess(db, conceptId, { bumpEpoch: true });
  await expect(save({ requestId: id('old') })).rejects.toMatchObject({ status: 409 });
  const root = first.acknowledgment!.id;
  await eraseOriginal(db, { learner: studioLearner }, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase-pocket')), root, expectedRev: 1,
  }, async () => ({ ids: [root], commandTypes: ['activity.organizerCreateNote'], hasObject: false }), async () => {});
  await expect(save()).rejects.toMatchObject({ code: 'deletion_watermark_stale' });
  expect((await organizer.snapshot()).notes).toHaveLength(1);
});

studioPgTest('MAN-388 同一概念从未测到独立错答，日常与考前的材料、今天、纸卡和串讲一致', async db => {
  const { activity, plan, saveExam, now, firstAnswer, timeZone } = await fixture(db);
  await using python = scopedPython();
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now, python);
  const transparency = openTransparency(db, { python, backtrace: () => async () => null });
  const params = new URLSearchParams({ timeZone, format: 'html' });
  const compare = async (tested: boolean, exam: boolean) => {
    const graph = await transparency.knowledgeGraph();
    expect(graph.nodes.find(n => n.id === conceptId)?.mastery.independentCount).toBe(tested ? 1 : 0);
    const today = await organizer.today(params);
    if (exam) {
      expect(today.examTaper?.pocketTopics).toEqual(tested ? [topic] : []);
      expect(today.examTaper?.stableTopics).not.toContain(topic);
    }
    const { data, html } = await organizer.pocketCheatsheet(params);
    expect(data.panels[1].items.map(i => [i.id, i.tag])).toEqual(tested ? [[conceptId, '薄弱概念']] : []);
    expect(html?.includes(topic)).toBe(tested);
    const audio = await organizer.commuteAudio(params);
    expect(audio.segments.some(s => s.conceptId === conceptId && s.spokenText.includes(topic))).toBe(tested);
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
  const page = id('page'), linked = id('linked'), capture = id('capture');
  const grants = ['storage', 'teaching', 'background-research'];
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const blocks = [{ id: 'b', parentId: null, body: { kind: 'text', text: topic } }];
    await seedStudioFact(tx, tick, page, 'content.textbookPage', { title: topic, blocks });
    await seedStudioFact(tx, tick, capture, 'capture.source', {
      kind: 'text', retentionPolicy: 'retained', originals: [], occurredAt: null, recordedAt: null,
      unit: { kind: 'capture', title: topic, blocks: [] },
    });
    await seedStudioFact(tx, tick, material, 'activity.textMaterial', { title: topic, text: topic }, grants);
    await seedStudioFact(tx, tick, linked, 'content.textbookPage', {
      title: topic, blocks, basis: [{ id: material, type: 'activity.textMaterial', rev: 1, epoch: '0' }],
    }, grants);
    await seedStudioFact(tx, tick, doc, 'activity.intakeDocument', { materialId: material, purposePreset: 'learning' }, grants);
  }));
  const inspect = (manual: boolean, expected: boolean) => host.snapshot(async tx => {
    const nowMs = Date.now();
    const { snap, snapshots } = await readMaintenanceGraph(tx, nowMs, manual, () => true);
    const input = extractMaintenanceInputFromFlow(snap, { nowMs, currentDate: '2026-04-04' });
    const authored = buildAuthoringBasis({
      snap, conceptId, mode: 'concept_gap', heldFactIds: new Set(), prioritySourceIds: [material],
    });
    expect(snapshots.has(page)).toBe(manual);
    expect(snapshots.has(capture)).toBe(manual);
    expect(snapshots.has(linked)).toBe(expected);
    expect(snapshots.has(doc)).toBe(expected);
    expect(input.recentSignals.some(signal => signal.id === material)).toBe(expected);
    expect(authored.sourceSnippets.some(source => source.id === material)).toBe(expected);
    expect(authored.witnessFactIds.includes(material)).toBe(expected);
  });
  await inspect(false, true);
  await mutateFactAccess(db, doc, { purpose: ['storage', 'teaching'], bumpEpoch: true });
  await inspect(false, false);
  await inspect(true, true);
});

studioPgTest('MAN-512 无认知槽时，巡检只按当前获准的独立证据选题', async db => {
  const { host, workbook, send, firstAnswer, evidence } = await fixture(db);
  const attempt = id('first');
  const inspect = (manual: boolean, deny?: string) => host.snapshot(async tx => {
    const nowMs = Date.now();
    const { snap } = await readMaintenanceGraph(tx, nowMs, manual, f => f.ref.id !== deny);
    const input = extractMaintenanceInputFromFlow(snap, { nowMs, currentDate: '2026-04-04' });
    const authored = buildAuthoringBasis({ snap, conceptId, mode: 'concept_gap', heldFactIds: new Set() });
    const candidate = input.concepts.find(c => c.id === conceptId);
    expect(authored.mastery.level).toBe(candidate?.masteryLevel);
    expect(authored.mastery.independentCount).toBe(candidate?.independentCount);
    expect(authored.witnessFactIds.includes(attempt)).toBe(candidate?.beliefState === 'observed');
    return { ...candidate, basis: snap.masteryBasisByConcept?.get(conceptId) ?? [] };
  });
  const unknown = { masteryLevel: 'unknown', beliefState: 'unknown', attemptCount: 0, basis: [] };
  const observed = { masteryLevel: 'fragile', beliefState: 'observed', independentCount: 1, attemptCount: 1,
    basis: expect.arrayContaining([attempt]) };
  const outcome = (deny?: string, localHour = 12) => host.snapshot(async tx => (await collectCalibration(tx, {
    guard: { localHour }, focusId: attempt, maySend: fact => fact.ref.id !== deny,
  }))?.recentOutcome);
  await firstAnswer();
  expect((await evidence()).attempts).toMatchObject([{ itemId: 'q1', exposure: 'independent', outcome: 'incorrect' }]);
  expect(await inspect(true)).toMatchObject(unknown);
  expect(await outcome()).toBeUndefined();
  await workbook.setTeaching(paperId, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  expect(await outcome()).toBe('incorrect');
  expect(await outcome(conceptId)).toBeUndefined();
  expect(await outcome(paperId)).toBeUndefined();
  expect(await outcome(undefined, 23)).toBeUndefined();
  expect(await inspect(true)).toMatchObject(observed);
  expect(await inspect(false)).toMatchObject(unknown);
  expect(await inspect(true, attempt)).toMatchObject(unknown);
  await send('activity.setWorkbookResearchUse', 'allow', { paperId, attemptId: attempt, revision: 2, allowed: true });
  expect(await inspect(false)).toMatchObject(observed);
  expect(await inspect(false, paperId)).toMatchObject({ beliefState: 'unknown' });
  const [companion] = await loadStudioTestModules('companion');
  const claims = studioTestCommands(db, [companion], id, 'storage');
  const hold = (held: boolean) => claims.send('companion.setMemoryHold', 'pause-' + held, { target: attempt, held });
  await hold(true);
  expect(await inspect(false)).toMatchObject(unknown);
  expect(await inspect(true)).toMatchObject(unknown);
  await hold(false);
  expect(await inspect(false)).toMatchObject(observed);
  await send('activity.setWorkbookResearchUse', 'withdraw', { paperId, attemptId: attempt, revision: 3, allowed: false });
  expect(await inspect(false)).toMatchObject(unknown);
  expect(await inspect(true)).toMatchObject(observed);
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase-attempt')), root: attempt, expectedRev: 4,
  }, async () => ({ ids: [attempt], commandTypes: ['activity.submitWorkbookAttempt'], hasObject: false }), async () => {});
  expect(await inspect(true)).toMatchObject(unknown);
  expect(await inspect(false)).toMatchObject(unknown);
});

studioPgTest('MAN-337 同伴授权开关和研究用途变更保留首次独立错答、概念脉络及考前留神盘', async db => {
  const { activity, plan, send, saveExam, workbook, now, firstAnswer, submit, evidence } = await fixture(db);
  await saveExam(1);
  const attemptId = await firstAnswer();
  await using python = scopedPython();
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now, python);
  const transparency = openTransparency(db, { python, backtrace: () => async () => null });
  const assertPreserved = async (paperRev: number, attemptRev: number) => {
    expect((await evidence()).attempts).toMatchObject([{
      submission: { id: attemptId, rev: attemptRev }, conceptId, itemId: 'q1', exposure: 'independent', outcome: 'incorrect',
      basisRefs: expect.arrayContaining([expect.objectContaining({ id: paperId, rev: paperRev })]),
    }]);
    const graph = await transparency.knowledgeGraph();
    expect(graph.nodes.find(node => node.id === conceptId)?.mastery).toMatchObject({ independentCount: 1 });
    const { memoryNetwork, weaknessSummary, conceptProfiles } = await transparency.memoryOverview();
    expect(conceptProfiles.find(c => c.conceptId === conceptId)).toMatchObject({
      independentCount: 1, evidenceRefs: [{ id: attemptId, rev: attemptRev }],
    });
    expect(memoryNetwork.threads.find(thread => thread.conceptId === conceptId)).toMatchObject({
      status: 'fragile', attempts: [{ verdict: 'incorrect', occurredAt: now }],
      companionHref: `/companion?record=attempt&id=${attemptId}&rev=${attemptRev}`,
    });
    expect(weaknessSummary.sampleCount).toBe(1);
    const today = await organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
    expect(today.steadyStateNote?.lines[1]).toContain(`留神盘：${topic}`);
    expect(today.examTaper?.pocketTopics).toContain(topic);
  };
  await assertPreserved(1, 1);
  await workbook.setTeaching(paperId, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  await assertPreserved(2, 2);
  expect((await evidence('teaching')).attempts).toMatchObject([{ exposure: 'independent' }]);
  await workbook.setTeaching(paperId, attemptId, { paperRev: 2, attemptRev: 2, enabled: false });
  await assertPreserved(3, 3);
  expect((await evidence('teaching')).attempts).toEqual([]);
  for (const [revision, allowed] of [[3, true], [4, false]] as const) {
    await send('activity.setWorkbookResearchUse', `research-${revision}`, { paperId, attemptId, revision, allowed });
    await assertPreserved(3, revision + 1);
  }
  await displayPaperItems(workbook, paperId, 3, ['q1']);
  await submit('retry');
  const afterRetry = await evidence();
  expect(afterRetry.attempts).toMatchObject([{ submission: { id: attemptId }, exposure: 'independent' }]);
  expect(afterRetry.unassistedRetries?.has(`${id('retry')}:1:q1`)).toBe(true);
}, { timeout: 30_000 });

studioPgTest('MAN-673 暂缓、撤权或擦除前次作答后，同题重试不升格为新题', async db => {
  const { host, workbook, question, savePaper, firstAnswer, submit, now } = await fixture(db);
  const prior = await firstAnswer('2', new Date(Date.parse(now) - 60_000).toISOString());
  const next = id('next-paper');
  await savePaper('next-paper', next, [question]);
  await displayPaperItems(workbook, next, 1, ['q1']);
  await submit('next', next, '2');
  for (const [paper, attempt] of [[paperId, prior], [next, id('next')]] as const) {
    await workbook.setTeaching(paper, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  }
  await using python = scopedPython();
  using derive = vi.spyOn(python, 'derive');
  const transparency = openTransparency(db, { python, backtrace: () => async () => null });
  const inspect = async (hidden: boolean) => {
    derive.mockClear();
    await transparency.knowledgeGraph(new URLSearchParams({ purpose: 'teaching' }));
    const slice = derive.mock.calls.find(([key]) => key === 'learner/cognition@6.1')?.[1];
    const events = (slice as { events: { item_novelty: string }[] }).events;
    expect(events.map(e => e.item_novelty)).toEqual(hidden ? ['same'] : ['isomorphic', 'same']);
    if (hidden) {
      for (const secret of [prior, paperId, question.prompt]) expect(JSON.stringify(slice)).not.toContain(secret);
    }
  };
  await inspect(false);
  const commands = studioTestCommands(db, await loadStudioTestModules('companion'), id, 'storage');
  for (const held of [true, false]) {
    await commands.send('companion.setMemoryHold', 'hold-' + held, { target: prior, held });
    await inspect(held);
  }
  await workbook.setTeaching(paperId, prior, { paperRev: 2, attemptRev: 2, enabled: false });
  await inspect(true);
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase-prior')), root: prior, expectedRev: 3,
  }, async () => ({
    ids: [prior], commandTypes: ['activity.submitWorkbookAttempt'], hasObject: false,
  }), async () => {});
  await inspect(true);
});

for (const hidden of ['source', 'edge', 'submission']) {
  studioPgTest(`MAN-673 先答题再建概念，隐藏 ${hidden} 不得使重试获得新颖性`, async db => {
    const { host, send, createConcept, workbook, question, savePaper, submit, now } = await fixture(db);
    const source = await saveSource(send, question.prompt);
    const old = id('old'), prior = id('prior'), late = id('late-concept');
    const { conceptIds, ...item } = question;
    await savePaper('old', old, [{ ...item, sourceQuestionRef: { id: source.id, rev: 1 } }]);
    await displayPaperItems(workbook, old, 1, ['q1']);
    await submit('prior', old, '2', new Date(Date.parse(now) - 60_000).toISOString());
    await workbook.setTeaching(old, prior, { paperRev: 1, attemptRev: 1, enabled: true });
    await createConcept('late', late, '移项变号');
    await linkSource(send, source, 'edge', late);
    const next = id('next-paper');
    await savePaper('next-paper', next, [{ ...question, conceptIds: [late] }]);
    await displayPaperItems(workbook, next, 1, ['q1']);
    await submit('next', next, '2');
    await workbook.setTeaching(next, id('next'), { paperRev: 1, attemptRev: 1, enabled: true });
    const check = async (blocked: boolean) => {
      const events = await readCognitionEvents(db);
      const novelty = events.map(e => (e as { item_novelty: string }).item_novelty);
      expect.soft(novelty).toEqual(blocked ? ['same'] : ['isomorphic', 'same']);
      if (blocked) for (const key of [prior, old, source.id]) expect(JSON.stringify(events)).not.toContain(key);
    };
    await check(false);
    if (hidden !== 'submission') {
      const target = id(hidden);
      // The command no longer creates these holds, but legacy source and edge holds still apply.
      const marker = stableId('memory-hold', target);
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, marker, 'companion.memoryHold', { target, held: true }, ['storage'])));
      await check(true);
      await mutateFactAccess(db, marker, { retract: true });
      await check(false);
      await mutateFactAccess(db, target, { purpose: ['storage'], bumpEpoch: true });
    } else {
      await workbook.setTeaching(old, prior, { paperRev: 2, attemptRev: 2, enabled: false });
      await check(true);
      await eraseOriginal(db, host.scope, {
        actor: 'learner', confirmed: true, requestId: commandId(id('erase')), root: prior, expectedRev: 3,
      }, async () => ({ ids: [prior], commandTypes: ['activity.submitWorkbookAttempt'], hasObject: false }),
      async () => {});
    }
    await check(true);
  });
}

studioPgTest('MAN-673 判分依据失效不能为重试提供新颖性', async db => {
  const { host, workbook, question, savePaper, submit, firstAnswer, now } = await fixture(db);
  const paper = id('rubric-paper'), prior = id('rubric-answer');
  const essay = {
    id: 'q1', kind: 'rubric', prompt: question.prompt, conceptIds: [conceptId],
    rubric: '说明移项步骤', rubricVersion: workbookRubricVersion,
  };
  await savePaper('rubric-paper', paper, [essay]);
  await displayPaperItems(workbook, paper, 1, ['q1']);
  await submit('rubric-answer', paper, '2', new Date(Date.parse(now) - 60_000).toISOString());
  await workbook.setTeaching(paper, prior, { paperRev: 1, attemptRev: 1, enabled: true });
  const witness = await host.snapshot(tx => host.read(tx, 'teaching').fact(prior, { mode: 'following' }));
  await seedRubricAssessment(db, {
    paperId: paper, attemptId: prior, questionId: 'q1', rubric: essay.rubric, purpose: 'teaching',
    paperRev: 2, attemptRev: witness.ref.rev, accessEpoch: witness.accessEpoch, evidence: ['2'],
  });
  const retry = await firstAnswer('2');
  await workbook.setTeaching(paperId, retry, { paperRev: 1, attemptRev: 1, enabled: true });
  expect(await readCognitionEvents(db)).toMatchObject([{ item_novelty: 'isomorphic' }, { item_novelty: 'same' }]);
  await mutateFactAccess(db, prior, { bumpEpoch: true });
  expect(await readCognitionEvents(db)).toMatchObject([{ item_novelty: 'same' }]);
});

studioPgTest('MAN-673 没有可见连边时仍盘点不可读的受控后测', async db => {
  const { workbook, firstAnswer } = await fixture(db);
  const prior = id('hidden-posttest');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, prior, 'activity.retentionPosttestSubmission', {}, ['storage'])));
  const retry = await firstAnswer('2');
  await workbook.setTeaching(paperId, retry, { paperRev: 1, attemptRev: 1, enabled: true });
  const events = await readCognitionEvents(db);
  expect(events).toMatchObject([{ item_novelty: 'same' }]);
  expect(JSON.stringify(events)).not.toContain(prior);
});

studioPgTest('MAN-337 同日错答后连续答对三卷，授权后仍提示集中突击风险', async db => {
  const { workbook, question, savePaper, firstAnswer, submit, now } = await fixture(db);
  const at = (index: number) => new Date(Date.parse(now) - (3 - index) * 60_000).toISOString();
  await firstAnswer('1', at(0));
  for (const i of [1, 2, 3]) {
    const target = id(`paper-${i}`);
    await savePaper(`paper-${i}`, target, [{ ...question, prompt: `解方程 x-${i}=${2 - i}` }]);
    await displayPaperItems(workbook, target, 1, ['q1']);
    await submit(`correct-${i}`, target, '2', at(i));
  }
  await using python = scopedPython();
  const transparency = openTransparency(db, { python, backtrace: () => async () => null });
  const assertRisk = async () => {
    const graph = await transparency.knowledgeGraph();
    expect(graph.nodes.find(node => node.id === conceptId)?.mastery).toMatchObject({ independentCount: 4, crammingRisk: true });
  };
  await assertRisk();
  await workbook.setTeaching(paperId, id('first'), { paperRev: 1, attemptRev: 1, enabled: true });
  await assertRisk();
});

studioPgTest('MAN-337 第二版的提示在第三版收权后仍阻断独立掌握度', async db => {
  const { send, workbook, submit, evidence } = await fixture(db);
  await send('activity.setWorkspaceTeaching', 'grant', { id: paperId, expectedRev: 1, enabled: true });
  await displayPaperItems(workbook, paperId, 2, ['q1']);
  const issuance = { id: paperId, rev: 2 };
  await send('activity.recordHelpExposure', 'hint', {
    id: id('hint'), data: {
      kind: 'displayed', mount: { activityId: paperId, issuance, item: { itemId: 'q1' } },
      alsoAppliesTo: [], content: issuance, step: { kind: 'hint_l1', order: 1 },
    },
  });
  await submit('helped');
  await send('activity.setWorkspaceTeaching', 'revoke', { id: paperId, expectedRev: 2, enabled: false });
  expect((await evidence()).attempts).toMatchObject([{ exposure: 'exposed', helpLevel: 'hint_l1' }]);
  const graph = await openTransparency(db).knowledgeGraph();
  expect(graph.nodes.find(node => node.id === conceptId)?.mastery.independentCount).toBe(0);
});

studioPgTest('MAN-337 展示后改题再交卷，不能用旧版见证证明新版作答独立', async db => {
  const { host, workbook, question, paper, submit, evidence } = await fixture(db);
  await displayPaperItems(workbook, paperId, 1, ['q1']);
  const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  await write([{
    kind: 'correct', id: paperId, expectedRev: 1 as Revision,
    data: { ...paper, questions: [{ ...question, prompt: '解方程 x+5=7' }] },
  }], 337);
  expect(await host.snapshot(tx => revisionsOnlyChangeGrants(tx, paperId, 1 as Revision, 2 as Revision))).toBe(false);
  await submit('edited');
  const attempt = await host.snapshot(tx => host.read(tx, 'storage').fact(id('edited'), { mode: 'following' }));
  expect(attempt.value).toMatchObject({
    paper: { questions: [{ prompt: '解方程 x+5=7' }] }, feedback: [{ result: 'incorrect' }],
  });
  expect((await evidence()).attempts).toEqual([]);
});

studioPgTest('MAN-349 手动战役冷静护盾与考后休整同步静默图谱和我的干扰解释', async db => {
  const { send, workbook, createConcept, savePaper, question, firstAnswer, submit } = await fixture(db);
  const peerId = id('peer-concept'), peerPaperId = id('peer-paper');
  await createConcept('peer-concept', peerId, '方程合并同类项');
  await linkConfusable(send, 'confusable', id('confusable-edge'), peerId);
  await savePaper('peer-paper', peerPaperId, [{ ...question, prompt: '解 2x+x=6', conceptIds: [peerId] }]);
  await firstAnswer('2');
  await displayPaperItems(workbook, peerPaperId, 1, ['q1']);
  await submit('peer', peerPaperId, '2');
  await using python = scopedPython();
  const transparency = openTransparency(db, { python, backtrace: () => async () => null });
  const before = await transparency.knowledgeGraph();
  expect(before.calmShieldActive).toBe(false);
  expect(before.nodes.find(n => n.id === conceptId)?.mastery.interferenceKind).toBe('retrieval');
  await openStrategicAlignment(db).saveCampaign({ phase: 'shield' });
  const shieldedGraph = await transparency.knowledgeGraph();
  expect(shieldedGraph.calmShieldActive).toBe(true);
  expect(shieldedGraph.examDecay.calmShieldActive).toBe(true);
  expect(shieldedGraph.nodes.find(n => n.id === conceptId)?.mastery).not.toHaveProperty('interferenceKind');
  const shieldedOverview = await transparency.memoryOverview();
  expect(shieldedOverview.calmShieldActive).toBe(true);
  expect(shieldedOverview.conceptProfiles.find(c => c.conceptId === conceptId)).not.toHaveProperty('interferenceKind');
}, { timeout: 30_000 });

for (const cross of [false, true]) studioPgTest(`MAN-385 ${cross ? '跨科' : '单科'}作答按会话关联，切换用途保留原答，暂缓和撤权过滤样本`, async db => {
  const { send, workbook, createConcept, savePaper, submit } = await fixture(db);
  const [companion] = await loadStudioTestModules('companion');
  const claims = studioTestCommands(db, [companion], id, 'storage');
  const overview = openTransparency(db).memoryOverview;
  const item = { id: 'q1', kind: 'rubric', prompt: '说明移项步骤', rubric: '说明等式性质',
    rubricVersion: workbookRubricVersion, conceptIds: [conceptId] };
  const keys = cross ? ['a', 'b'] : ['a', 'b', 'c'];
  for (const key of keys) {
    const target = id('paper-' + key);
    if (cross || key === 'a') {
      const title = key === 'a' ? '数学' : '物理';
      const source = id('discipline-' + key);
      await send('content.saveDisciplineContext', 'subject-' + key, {
        id: source, purpose: ['storage', 'teaching'], title,
        discipline_context: { learningScope: title, mastery: '独立作答', assessment: ['独立推导'], boundaries: ['不超纲'] },
      });
      const concept = id('concept-' + key);
      await createConcept('entity-' + key, concept, title + '推导', source);
      item.conceptIds = [conceptId, concept];
    } else item.conceptIds = [conceptId];
    await savePaper('paper-' + key, target, [item]);
    await displayPaperItems(workbook, target, 1, [item.id]);
    await submit(key, target, '只写第一步');
    await seedRubricAssessment(db, { paperId: target, attemptId: id(key), questionId: item.id,
      rubric: item.rubric, mode: 'following', verdict: 'incorrect', errorStage: 'execution', evidence: ['只写第一步'] });
  }
  expect((await overview()).metacognitiveHabits).toEqual([]);
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const key of keys) {
      const sessionId = id('session-' + key);
      await seedStudioFact(tx, tick, sessionId, 'activity.studyTurn', {
        sessionId, caseId: 'companion', parentId: null, answer: '一起复盘', currentObject: { kind: 'attempt', id: id(key), rev: 1 },
      }, ['storage']);
    }
  }));
  const check = async (count: number) => {
    const result = await overview();
    expect(result.metacognitiveHabits).toMatchObject(count === keys.length
      ? [{ sessionCount: count, evidenceCount: count, crossSubject: cross }] : []);
    if (cross && count === keys.length) expect(result.metacognitiveHabits[0]?.subjects).toEqual(['数学', '物理']);
    expect(result.metacognitivePatterns.metacognitiveHabits).toEqual(result.metacognitiveHabits);
    expect(result.weaknessSummary.sampleCount).toBe(count);
  };
  await check(keys.length);
  if (!cross) {
    const target = id('concept-a');
    await claims.send('companion.setMemoryHold', 'hide-shared', { target, held: true });
    const { weaknessSummary, memoryNetwork } = await overview();
    const visible = weaknessSummary.priorityConcepts.find(c => c.conceptId === conceptId);
    const thread = memoryNetwork.threads.find(t => t.conceptId === conceptId);
    expect(thread?.attempts).toHaveLength(2);
    expect(JSON.stringify(thread)).not.toContain(id('paper-a'));
    expect(memoryNetwork.threads.find(t => t.conceptId === target)?.held).toBe(true);
    {
      await using python = scopedPython();
      const result = await openTransparency(db, { python, backtrace: () => async () => null }).memoryOverview();
      const active = result.weaknessSummary.priorityConcepts.find(c => c.conceptId === conceptId);
      const profile = result.conceptProfiles.find(c => c.conceptId === conceptId);
      expect(active?.retrievability).toEqual(expect.any(Number));
      expect(active?.retrievability).toBe(profile?.retrievability);
    }
    expect(weaknessSummary.sampleCount).toBe(2);
    expect(visible?.uncorrectedErrorCount).toBe(2);
    expect(visible?.evidenceRefs.map(ref => ref.id)).toEqual(expect.arrayContaining([id('b'), id('c')]));
    expect(JSON.stringify(weaknessSummary)).not.toContain(id('a'));
    expect(JSON.stringify(weaknessSummary)).not.toContain(id('paper-a'));
    await claims.send('companion.setMemoryHold', 'restore-shared', { target, held: false });
    await check(3);
    // 旧断言的范围现已不是该题关联概念。两代证据仍指向同一作答题位。
    const ref = { id: id('b'), rev: 1, accessEpoch: '0', direction: 'support' };
    for (const version of [1, 2]) {
      const assertion = id('assertion-' + version);
      const body = version === 1 ? { evidence: [{ ...ref, itemId: 'q1' }] } : {
        version, kind: 'observation', ttl: null, sticky: false, undo_token: id('undo'),
        evidence_refs: [{ ...ref, anchor: 'q1', excerpt: '只写第一步' }],
      };
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, assertion, 'companion.memoryAssertion', {
          ...body, text: '复核原题', scope: { kind: 'object', object: id('note') },
        }, ['storage'])));
      await claims.send('companion.setMemoryHold', 'hide-' + version, { target: assertion, held: true });
      await check(2);
      const { weaknessSummary: summary } = await overview();
      expect(JSON.stringify(summary)).not.toContain(id('paper-b'));
      await claims.send('companion.setMemoryHold', 'restore-' + version, { target: assertion, held: false });
      await check(3);
    }
  }
  // 关闭时当前生效的评分退出证据流，重新授权后仍能匹配原会话。
  for (const [i, enabled] of [true, false, true].entries()) {
    await workbook.setTeaching(id('paper-a'), id('a'), { paperRev: i + 1, attemptRev: i + 1, enabled });
    await check(enabled ? keys.length : keys.length - 1);
  }
  for (const held of [true, false]) {
    await claims.send('companion.setMemoryHold', 'hold-' + held, { target: conceptId, held });
    await check(held ? 0 : keys.length);
  }
  await mutateFactAccess(db, id('a'), { purpose: ['teaching'], bumpEpoch: true });
  await check(keys.length - 1);
});

studioPgTest('MAN-607 题库撤权再授权后，存储诊断和今天按冻结题版找回历史题位', async db => {
  const base = await fixture(db);
  const { host, send, savePaper, workbook, submit, now } = base;
  const { conceptIds: _, ...question } = await linkedQuestion(base);
  for (const [i, answer] of ['2', '1', '2'].entries()) {
    const key = 'recovery-' + i;
    await savePaper(key, id(key), [question]);
    await displayPaperItems(workbook, id(key), 1, [question.id]);
    await submit('answer-' + i, id(key), answer, new Date(Date.parse(now) - (3 - i) * 60_000).toISOString());
  }
  for (const [i, allowed] of [false, true].entries()) {
    await send('content.setQuestionTeaching', 'grant-' + i, { id: id('source'), expectedRev: i + 1, allowed });
  }
  await host.snapshot(async tx => {
    const read = host.read(tx, 'storage');
    const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, 'storage'));
    const frozen = [{ sourceQuestionRef: { id: id('source'), rev: 1 as Revision } }];
    const diagnosis = await resolveDiagnosisConcepts(tx, 'storage', read, graph, frozen);
    expect(diagnosis.conceptIds).toEqual([conceptId]);
    expect(diagnosis.links).toMatchObject([{ questionRev: 3 }]);
    const teaching = await resolveDiagnosisConcepts(tx, 'teaching', host.read(tx, 'teaching'), graph, frozen);
    expect(teaching.conceptIds).toEqual([]);
    const asOf = new Date(Date.parse(now) + 86_400_000).toISOString().slice(0, 10) + 'T12:00:00.000Z';
    const rhythm = await readTodayRecoveryRhythm(tx, async () => {}, [{
      id: 'review', title: topic, topic, kind: 'review', minutes: 5, input: 'tap', durationBasis: topic,
      reason: topic, evidence: [], delayImpact: topic, open: { kind: 'activity', id: conceptId, rev: 1 },
    }], { asOf, timeZone: 'UTC', calmShield: false, carePaused: false });
    expect(rhythm?.review).toBeTruthy();
  });
});

studioPgTest('MAN-666 重度概念档案在推导器超限失败后安全兜底且不复活受限内容', async db => {
  const { workbook, savePaper, submit } = await fixture(db);
  const total = 3000;
  const conceptIds = Array.from({ length: total }, (_, i) => factId(stableId('man666-concept', String(i))));
  const learned = conceptIds.slice(0, 269);
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const concepts = conceptIds.map((cid, i) => {
      const title = i === 0 ? '机密概念标题' : `概念 ${i}`;
      return { id: cid, data: {
        kind: 'concept', title, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text: title } }],
      } };
    });
    await seedStudioBatch(tx, tick, 'content.asset', concepts, ['storage', 'teaching']);
  }));
  const groups = [learned.slice(0, 90), learned.slice(90, 180), learned.slice(180)];
  for (const [index, group] of groups.entries()) {
    const paper = factId(stableId('man666-paper', String(index)));
    const questions = group.map((cid, i) => ({
      id: `q${i}`, kind: 'exact', prompt: `解方程 ${i}+1=2`, answers: ['1'], selfCheck: false, conceptIds: [cid],
    }));
    await savePaper(`man666-${index}`, paper, questions);
    const items = questions.map(question => question.id);
    await displayPaperItems(workbook, paper, 1, items);
    await submit(`man666-attempt-${index}`, paper, Object.fromEntries(items.map(item => [item, '1'])));
  }
  const paperIds = groups.map((_, index) => factId(stableId('man666-paper', String(index))));
  await mutateFactAccess(db, paperIds, { purpose: ['storage', 'teaching'] });
  await db.tx({ learner: studioLearner }, tx => tx.query(
    'UPDATE fact_revs SET purpose=$3 WHERE learner_id=$1 AND fact_id=ANY($2::text[]) AND rev=1',
    [studioLearner, paperIds, ['storage', 'teaching']],
  ));
  const attemptIds = groups.map((_, index) => id(`man666-attempt-${index}`));
  const ticks = new Map((await db.query<{ id: string; tick: string }>(
    'SELECT id, changed_tick::text AS tick FROM facts WHERE learner_id=$1 AND id=ANY($2::text[])',
    [studioLearner, attemptIds],
  )).rows.map(row => [row.id, row.tick]));
  const paperEpochs = new Map((await db.query<{ id: string; epoch: string }>(
    'SELECT id, access_epoch::text AS epoch FROM facts WHERE learner_id=$1 AND id=ANY($2::text[])',
    [studioLearner, paperIds],
  )).rows.map(row => [row.id, row.epoch]));
  const seedForecast = async (key: string, paper: FactId, kc: string, observedThrough: string,
    probability: number, stabilityDays: number, extraInput?: { readonly id: FactId; readonly accessEpoch: Tick }) => {
    const now = new Date().toISOString();
    const forecast = {
      method: { id: 'cognition', version: '6.1' },
      input: {
        target: { activity: 'frozen-workbook-item', paper: { id: paper, rev: 1 as Revision }, itemId: 'q0',
          condition: 'same-item', gradingVersion: '1' },
        window: { requestedAt: now, through: new Date(Date.now() + 86_400_000).toISOString() },
        observedThrough, observations: [],
      },
      estimate: {
        kind: 'probabilistic', probability, interval: [0.6, 0.95], uncertainty: 0.1,
        effectiveEvidence: 2, stabilityDays,
        bucket: { kcId: kc, representation: 'unscoped', context: 'unscoped', method: 'unscoped' },
        basis: null, asOfAt: now,
      },
    };
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => storeSettledValue(tx, tick, {
      kind: 'publish', previous: null, slotType: forecastType, key,
      id: derivationId(stableId('man666-forecast', key)), deriver: 'learner/retention-forecast@1', scope: {},
      manifest: {
        version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
        inputs: [
          { kind: 'fact', id: paper, rev: 1, accessEpoch: paperEpochs.get(paper)! as Tick, mode: 'following' },
          ...(extraInput ? [{
            kind: 'fact' as const, id: extraInput.id, rev: 1, accessEpoch: extraInput.accessEpoch,
            mode: 'following' as const,
          }] : []),
        ],
      },
      value: { kind: 'value', value: forecast },
    }, createPropagationHooks([]))));
  };
  const firstPaper = paperIds[0]!, firstTick = ticks.get(attemptIds[0]!)!;
  const heldInput = learned[5]!;
  const heldInputEpoch = (await db.query<{ epoch: string }>(
    'SELECT access_epoch::text AS epoch FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, heldInput],
  )).rows[0]!.epoch as Tick;
  await seedForecast('man666-steady', firstPaper, learned[2]!, firstTick, 0.81, 12.5);
  await seedForecast('man666-stale', firstPaper, learned[3]!, (BigInt(firstTick) + 100n).toString(), 0.97, 99);
  await seedForecast('man666-held-input', firstPaper, learned[4]!, firstTick, 0.88, 21,
    { id: heldInput, accessEpoch: heldInputEpoch });
  await using python = scopedPython();
  const healthy = openTransparency(db, { python, backtrace: () => async () => null });
  const healthyGraph = await healthy.knowledgeGraph();
  expect(healthyGraph.nodes.filter(node => learned.includes(node.id) && node.mastery.status !== 'unknown'))
    .toHaveLength(learned.length);

  const warnings: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation(line => { warnings.push(String(line)); });
  const failing = createPythonDeriverHost({ maxInputBytes: 1024 });
  try {
    const degraded = openTransparency(db, { python: failing, backtrace: () => async () => null });
    const graph = await degraded.knowledgeGraph();
    const overview = await degraded.memoryOverview();
    const mastered = graph.nodes.filter(node => learned.includes(node.id) && node.mastery.status !== 'unknown');
    expect(mastered).toHaveLength(learned.length);
    expect(mastered.every(node => node.mastery.independentCount > 0)).toBe(true);
    expect(graph.nodes.find(node => node.id === learned[0]!)?.mastery.status).not.toBe('unknown');
    expect(graph.nodes.find(node => node.id === learned[2]!)?.mastery.retrievability).toBe(0.81);
    expect(graph.nodes.find(node => node.id === learned[3]!)?.mastery.retrievability).toBeNull();
    expect(overview.conceptProfiles.find(p => p.conceptId === learned[2]!))
      .toMatchObject({ retrievability: 0.81, stabilityDays: 12.5 });
    expect(overview.conceptProfiles.find(p => p.conceptId === learned[3]!))
      .toMatchObject({ retrievability: null, stabilityDays: null });
    expect(overview.conceptProfiles.filter(p => learned.includes(p.conceptId) && p.independentCount > 0))
      .toHaveLength(learned.length);
    expect(overview.memoryNetwork).toMatchObject({ threads: expect.any(Array) });
    expect(warnings.length).toBeGreaterThan(0);
    const records = warnings.map(line => JSON.parse(line) as Record<string, unknown>);
    for (const record of records) {
      expect(Object.keys(record).sort()).toEqual(['deriver', 'elapsedMs', 'maxInputBytes', 'payloadBytes', 'reason']);
    }
    expect(records.every(record => record.maxInputBytes === 1024 &&
      record.reason === 'deriver input exceeds the protocol limit' && Number(record.payloadBytes) > 1024)).toBe(true);
    expect(warnings.join('\n')).not.toContain('机密概念标题');
    expect(warnings.join('\n')).not.toContain(learned[0]!);

    const [companion] = await loadStudioTestModules('companion');
    const claims = studioTestCommands(db, [companion], id, 'storage');
    await claims.send('companion.setMemoryHold', 'man666-hold', { target: learned[0]!, held: true });
    const heldGraph = await degraded.knowledgeGraph();
    const heldNode = heldGraph.nodes.find(node => node.id === learned[0]!);
    expect(heldNode === undefined || (heldNode.mastery.status === 'unknown' && heldNode.mastery.independentCount === 0))
      .toBe(true);
    const heldOverview = await degraded.memoryOverview();
    const heldProfile = heldOverview.conceptProfiles.find(profile => profile.conceptId === learned[0]!);
    expect(heldProfile === undefined || heldProfile.independentCount === 0).toBe(true);
    expect(heldGraph.nodes.find(node => node.id === learned[1]!)?.mastery.status).not.toBe('unknown');
    await claims.send('companion.setMemoryHold', 'man666-hold-input', { target: heldInput, held: true });
    const heldInputOverview = await degraded.memoryOverview();
    expect(heldInputOverview.conceptProfiles.find(profile => profile.conceptId === learned[4]!))
      .toMatchObject({ retrievability: null, stabilityDays: null });
  } finally {
    await failing.close();
    warn.mockRestore();
  }
}, { timeout: 120_000 });

studioPgTest('MAN-606 本人口诀三端读取一致、纯授权升版保留且不扩大权限或恢复异常记录', async db => {
  const { activity, host, workbook, question, savePaper, submit, send } = await fixture(db);
  const [companion] = await loadStudioTestModules('companion');
  const { externalHost, connectorId, ingest } = await selectedSource(db);
  const takeaways = openTakeaway(db, activity), memoryManagement = openMemoryManagement(db, activity, companion);
  const transparency = openTransparency(db), write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const { sendAs } = studioTestCommands(db, [activity, companion], 'man606', 'storage');
  const privA = id('m606-pa'), privB = id('m606-pb'), extC = id('m606-ext');
  const badTypeC = id('m606-bt'), badEpochC = id('m606-be');
  const matId = id('m606-mat'), ibId = id('m606-ib'), srcQ = await saveSource(send, question.prompt, 'm606-srcq');
  const readOwn = (fid: FactId) => host.snapshot(tx => host.read(tx, 'storage').fact(fid, { mode: 'following' }));
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const mid of [matId, ibId]) {
      await seedStudioFact(tx, tick, mid, 'activity.textMaterial', { title: '材料', text: '正文' }, ['storage']);
    }
    for (const [cid, basis] of [[privA, []], [privB, []],
      [extC, [{ id: ingest.id, rev: 1, epoch: '0', type: captureSourceType }]],
      [badTypeC, [{ id: ingest.id, rev: 1, epoch: '0', type: 'activity.textMaterial' }]],
      [badEpochC, [{ id: ingest.id, rev: 1, epoch: '9', type: captureSourceType }]]] as const) {
      await seedStudioFact(tx, tick, cid, 'content.asset',
        { kind: 'concept', title: '受控概念', blocks: [], basis }, ['storage']);
    }
  }));
  type Case = { key: string; paper: FactId; attempt: FactId; claimId: FactId; undo: string; text: string };
  const cases: Record<string, Case> = {}, badCases: Case[] = [];
  const shared = (source: JsonObject) => [{ blockId: 's', title: '共享', source, pieces: [{ blockId: 'p', text: 't' }] }];
  const specs: readonly (readonly [string, FactId | undefined, boolean,
    readonly (readonly [number, 't' | 'r', boolean])[], JsonObject?, FactId?])[] = [
    ['base', conceptId, true, []], ['onlyPriv', privA, false, []], ['ext', extC, false, []],
    ['afterSave', conceptId, false, [[1, 't', true], [2, 't', false], [3, 'r', true], [4, 'r', false]]],
    ['beforeSave', conceptId, true, [[2, 't', false], [3, 'r', true]]],
    ['both', privB, false, [[1, 't', true], [2, 't', false], [3, 'r', true]]],
    ['noConcept', undefined, false, [[1, 't', true], [2, 't', false]]],
    ['rich', privA, false, [], {
      sourceQuestionRef: { id: srcQ.id, rev: 1 },
      intakeBasis: [{ id: ibId, rev: 1, epoch: '0', type: 'activity.textMaterial' }],
      sharedMaterials: shared({ id: extC, rev: 1, epoch: '0', type: 'content.asset' }),
    }, matId],
    ['badType', badTypeC, false, []],
    ['badEpoch', badEpochC, false, []],
  ];
  for (const [key, c, pre, ops, patch, materialId] of specs) {
    const paper = id('m606-p-' + key), attempt = id('m606-a-' + key), text = '口诀-' + key;
    const bad = key.startsWith('bad');
    await savePaper('m606-p-' + key, paper, [{ ...question, ...patch, conceptIds: c && !bad ? [c] : [] }],
      materialId ? { materialId } : {});
    await submit('m606-a-' + key, paper);
    if (pre) await workbook.setTeaching(paper, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
    const saved = await takeaways.mutate(paper, attempt, 'save', {
      requestId: id('m606-r-' + key), attemptRev: pre ? 2 : 1, itemId: 'q1', text,
      ...(bad && c ? { concept: { id: c, rev: 1, accessEpoch: '0' } } : {}),
    }) as { id: FactId; undo_token: string };
    for (const [rev, kind, on] of ops) {
      if (kind === 't') await workbook.setTeaching(paper, attempt, { paperRev: rev, attemptRev: rev, enabled: on });
      else await send('activity.setWorkbookResearchUse', `${key}-${rev}-${on}`,
        { paperId: paper, attemptId: attempt, revision: rev, allowed: on });
    }
    const entry = { key, paper, attempt, claimId: saved.id, undo: saved.undo_token, text };
    if (bad) badCases.push(entry);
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
  const baseVal = (await readOwn(cases.onlyPriv!.claimId)).value as JsonObject;
  const drifted = { ...(baseVal.scope as JsonObject), anchor: { paperId: cases.base!.paper, itemId: 'q1' } };
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, forged[0], 'companion.claim', { ...baseVal, scope: drifted }, ['storage']);
    await seedStudioFact(tx, tick, forged[1], 'companion.claim', baseVal, ['storage'], { author: 'companion' });
    await seedStudioFact(tx, tick, forged[4], 'companion.claim', baseVal, ['storage']);
    for (const [k, scope, author, head] of [
      ['c', baseVal.scope, 'companion', forged[2]], ['s', drifted, 'learner', forged[3]],
    ] as const) {
      const orig = id('m606-o-' + k), mid = id('m606-m-' + k);
      await seedStudioFact(tx, tick, orig, 'companion.claim', baseVal, ['storage']);
      await seedStudioFact(tx, tick, mid, 'companion.claim', {
        ...baseVal, action: 'correct', scope, supersedes: { id: orig, rev: 1, accessEpoch: '0' }, text: '中转',
      }, ['storage'], { author });
      await seedStudioFact(tx, tick, head, 'companion.claim', {
        ...baseVal, action: 'correct', supersedes: { id: mid, rev: 1, accessEpoch: '0' }, text: '再改',
      }, ['storage']);
    }
  }));
  await write([{ kind: 'correct', id: forged[4], expectedRev: 1 as Revision,
    data: { ...baseVal, scope: drifted } }], 614);
  await write([{ kind: 'correct', id: forged[4], expectedRev: 2 as Revision, data: baseVal }], 615);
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
    expect(row).toMatchObject(visible
      ? { state: 'current', evidenceState: 'unknown', claim: { text: c.text, evidence_refs: [] } }
      : { state: 'current', evidenceState: 'unavailable', claim: null });
    expect([cat.length, sticky.length]).toEqual(visible ? [1, 1] : [0, 0]);
    if (!visible) return;
    expect(await takeaways.read(c.paper, c.attempt, 'q1')).toMatchObject({ text: c.text });
    expect(cat[0]).toMatchObject({ id: c.claimId, text: c.text, mayTeach: false });
    expect(cat[0]!.basis.some(b => b.kind === 'turn-quote')).toBe(false);
  };
  for (const c of Object.values(cases)) await check(c, true);
  for (const c of badCases) await check(c, false);
  {
    using fullScan = vi.spyOn(memoryHolds, 'listMemoryHolds');
    expect((await api('GET', '/api/memory/claims')).status).toBe(200);
    expect(fullScan).not.toHaveBeenCalled();
  }
  for (const dep of [matId, srcQ.id, ibId, privA]) {
    await mutateFactAccess(db, dep, { purpose: ['teaching'] });
    await check(cases.rich!, false);
    await mutateFactAccess(db, dep, { purpose: ['storage'] });
    await check(cases.rich!, true);
  }
  const { claims, over } = await readAll();
  expect(claims.find(i => i.ref.id === turnClaim)).toMatchObject({ claim: null, evidenceState: 'unavailable' });
  expect(forged.every(f => {
    const row = claims.find(i => i.ref.id === f);
    return row?.claim === null && row.evidenceState === 'unavailable';
  })).toBe(true);
  expect(over.categories.claim.some(i => [turnClaim, ...forged].includes(i.id as FactId))).toBe(false);
  expect(JSON.stringify([over.memoryNetwork.directives.items, over.memoryNetwork.keypoints,
    over.thresholdAnthology, await previewLearnerContext(db, 'copilot')])).not.toContain('口诀-');
  expect(await host.snapshot(async tx => [await managedClaimEvidence(tx, baseVal as never),
    (await currentTakeaways(tx, 'teaching')).length, (await currentTakeaways(tx, 'background-research')).length]))
    .toEqual(['unavailable', 0, 0]);
  for (const target of [cases.both!.claimId, cases.both!.attempt, privB]) {
    for (const held of [true, false]) {
      await sendAs('companion.setMemoryHold', `h-${target}-${held}`, { target, held });
      await check(cases.both!, !held);
    }
  }
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id('m606-ext-hold'),
    'companion.memoryHold', { target: ingest.id, held: true }, ['storage'])));
  for (const c of [cases.ext!, cases.rich!]) await check(c, false);
  await mutateFactAccess(db, id('m606-ext-hold'), { retract: true });
  for (const c of [cases.ext!, cases.rich!]) await check(c, true);
  await externalHost.mutate!(connectorId, 'revoke',
    { requestId: 'm606-ext-rev', deletionWatermark: '0', selectionId: 'ext-sel-1', expectedEpoch: '1' });
  for (const c of [cases.ext!, cases.rich!]) await check(c, false);
  for (const [c, target, rev, patch, bumps, seq] of [
    [cases.afterSave!, cases.afterSave!.attempt, 5, { answers: { q1: '9' } }, 2, 608],
    [cases.both!, privB, 3, { title: '改过' }, 0, 610],
    [cases.beforeSave!, cases.beforeSave!.paper, 3, { title: '改卷' }, 0, 612],
  ] as [Case, FactId, number, JsonObject, number, number][]) {
    const val = (await readOwn(target)).value as JsonObject;
    await write([{ kind: 'correct', id: target, expectedRev: rev as Revision, data: { ...val, ...patch } }], seq);
    await write([{ kind: 'correct', id: target, expectedRev: (rev + 1) as Revision, data: val }], seq + 1);
    for (let i = 0; i < bumps; i++) await mutateFactAccess(db, target, { bumpEpoch: true });
    await check(c, false);
  }
  await mutateFactAccess(db, cases.noConcept!.attempt, { bumpEpoch: true });
  await check(cases.noConcept!, false);
  await mutateFactAccess(db, cases.onlyPriv!.paper, { purpose: ['teaching'] });
  await check(cases.onlyPriv!, false);
  await mutateFactAccess(db, cases.onlyPriv!.paper, { purpose: ['storage'] });
  await mutateFactAccess(db, cases.onlyPriv!.claimId, { purpose: ['teaching'] });
  await check(cases.onlyPriv!, false, true);
  await mutateFactAccess(db, cases.onlyPriv!.claimId, { purpose: ['storage'] });
  await takeaways.mutate(cases.onlyPriv!.paper, undefined, 'undo', { undo_token: cases.onlyPriv!.undo });
  await check(cases.onlyPriv!, false, true);
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('m606-erase')),
    root: cases.base!.claimId, expectedRev: 1,
  }, async () => ({ ids: [cases.base!.claimId], commandTypes: ['activity.saveOwnWordsTakeaway'], hasObject: false }),
  async () => {});
  await check(cases.base!, false, true);
});

studioPgTest('MAN-609 手账仅在显式许可时收录本人置顶口诀，严守逐版核验、暂缓、更正与零泄密', async db => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const setDay = (day: string) => vi.setSystemTime(new Date(`${day}T08:00:00.000Z`));
    setDay('2026-04-01');
    const { activity, host, workbook, question, savePaper, submit, send } = await fixture(db);
    const [companion] = await loadStudioTestModules('companion');
    const { externalHost, connectorId, ingest } = await selectedSource(db);
    const takeaways = openTakeaway(db, activity), memoryManagement = openMemoryManagement(db, activity, companion);
    const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
    const { sendAs } = studioTestCommands(db, [activity, companion], 'man609', 'storage');
    const grantClaim = studioTestCommands(db, [activity, companion], 'man609-grant', 'storage', {
      crossModuleWrites: { 'activity.setWorkspaceTeaching': { set_purpose: ['companion.claim'] } },
    });
    const privC = id('m609-privc'), extC = id('m609-extc'), matId = id('m609-mat');
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, matId, 'activity.textMaterial', { title: '材料', text: '正文' }, ['storage']);
      await seedStudioFact(tx, tick, privC, 'content.asset',
        { kind: 'concept', title: '仅存储概念', blocks: [], basis: [] }, ['storage']);
      await seedStudioFact(tx, tick, extC, 'content.asset', {
        kind: 'concept', title: '外部来源概念', blocks: [],
        basis: [{ id: ingest.id, rev: 1, epoch: '0', type: captureSourceType }],
      }, ['storage']);
    }));
    const savePin = async (
      key: string, day: string, text: string, opts: { concept?: FactId; preTeach?: boolean; materialId?: FactId } = {},
    ) => {
      setDay(day);
      const paper = id('m609-p-' + key), attempt = id('m609-a-' + key);
      await savePaper('m609-p-' + key, paper, [{ ...question, conceptIds: opts.concept ? [opts.concept] : [] }],
        opts.materialId ? { materialId: opts.materialId } : {});
      await submit('m609-a-' + key, paper);
      if (opts.preTeach) await workbook.setTeaching(paper, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
      const saved = await takeaways.mutate(paper, attempt, 'save', {
        requestId: id('m609-r-' + key), attemptRev: opts.preTeach ? 2 : 1, itemId: 'q1', text,
      }) as { id: FactId; undo_token: string };
      return { paper, attempt, claimId: saved.id, undo: saved.undo_token, text };
    };
    const teachPin = await savePin('teach', '2026-04-10', '已授教学口诀', { concept: conceptId, preTeach: true });
    await grantClaim.send('activity.setWorkspaceTeaching', 't-pin',
      { id: teachPin.claimId, expectedRev: 1, enabled: true });
    const priv1 = await savePin('priv1', '2026-05-11', '先配平 CO_2 系数', { concept: privC });
    const priv2 = await savePin('priv2', '2026-05-18', '同概念第二条口诀', { concept: privC });
    const corrOrig = await savePin('corr', '2026-05-20', '更正前旧口诀', { concept: privC });
    const extPin = await savePin('ext', '2026-05-25', '外部来源口诀', { concept: extC, materialId: matId });
    const noC = await savePin('noc', '2026-06-03', '无概念升版口诀');
    for (const [rev, enabled] of [[1, true], [2, false]] as const) {
      await workbook.setTeaching(noC.paper, noC.attempt, { paperRev: rev, attemptRev: rev, enabled });
    }
    await send('activity.setWorkbookResearchUse', 'noc-r', {
      paperId: noC.paper, attemptId: noC.attempt, revision: 3, allowed: true,
    });
    const roundtrip = await savePin('rt', '2026-06-05', '纯授权往返口诀', { concept: conceptId, preTeach: true });
    await workbook.setTeaching(roundtrip.paper, roundtrip.attempt, { paperRev: 2, attemptRev: 2, enabled: false });
    await grantClaim.send('activity.setWorkspaceTeaching', 'rt-on',
      { id: roundtrip.claimId, expectedRev: 1, enabled: true });
    await grantClaim.send('activity.setWorkspaceTeaching', 'rt-off',
      { id: roundtrip.claimId, expectedRev: 2, enabled: false });
    setDay('2026-06-10');
    const corrRes = await memoryManagement.manage(corrOrig.claimId, {
      requestId: id('m609-corr-req'), action: 'correct', rev: 1, accessEpoch: '0', text: '更正后现口诀',
    }) as { id: string };
    const corrId = factId(corrRes.id);
    const toUndo = await savePin('undo', '2026-09-01', '已撤回口诀', { concept: privC });
    const toForget = await savePin('forget', '2026-09-02', '已遗忘口诀', { concept: privC });
    const toErase = await savePin('erase', '2026-09-03', '已擦除口诀', { concept: privC });
    const midMut = await savePin('midmut', '2026-09-04', '中途实改口诀', { concept: privC });
    await takeaways.mutate(toUndo.paper, undefined, 'undo', { undo_token: toUndo.undo });
    await memoryManagement.manage(toForget.claimId, {
      requestId: id('m609-fgt'), action: 'forget', rev: 1, accessEpoch: '0',
    });
    await eraseOriginal(db, host.scope, {
      actor: 'learner', confirmed: true, requestId: commandId(id('m609-erase')), root: toErase.claimId, expectedRev: 1,
    }, async () => ({ ids: [toErase.claimId], commandTypes: ['activity.saveOwnWordsTakeaway'], hasObject: false }),
    async () => {});
    const readOwn = (fid: FactId) => host.snapshot(tx => host.read(tx, 'storage').fact(fid, { mode: 'following' }));
    const midVal = (await readOwn(midMut.claimId)).value as JsonObject;
    await write([{ kind: 'correct', id: midMut.claimId, expectedRev: 1 as Revision,
      data: { ...midVal, text: '篡改一次' } }], 680);
    await write([{ kind: 'correct', id: midMut.claimId, expectedRev: 2 as Revision, data: midVal }], 681);
    await mutateFactAccess(db, midMut.claimId, { bumpEpoch: true });
    await mutateFactAccess(db, midMut.claimId, { bumpEpoch: true });
    const baseVal = (await readOwn(priv1.claimId)).value as JsonObject;
    const badScope = { ...(baseVal.scope as JsonObject), anchor: { paperId: teachPin.paper, itemId: 'q1' } };
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id('m609-note-unpin'), 'activity.organizerNote',
        { markdown: '普通未置顶手记' }, ['storage'], { sticky: false });
      await seedStudioFact(tx, tick, id('m609-note-pin'), 'activity.organizerNote',
        { markdown: '仅存储置顶手记' }, ['storage'], { sticky: true });
      await seedStudioFact(tx, tick, id('m609-nonsticky'), 'companion.claim',
        { ...baseVal, sticky: false, text: '非置顶主张', savedAt: '2026-09-05T08:00:00.000Z' }, ['storage']);
      await seedStudioFact(tx, tick, id('m609-turnonly'), 'companion.claim',
        { ...baseVal, text: '仅本轮口诀', savedAt: '2026-09-06T08:00:00.000Z' }, ['storage', 'turn_only:t']);
      await seedStudioFact(tx, tick, id('m609-temp'), 'companion.claim',
        { ...baseVal, text: '临时口诀', savedAt: '2026-09-07T08:00:00.000Z' }, ['storage', 'temporary']);
      await seedStudioFact(tx, tick, id('m609-comp'), 'companion.claim',
        { ...baseVal, text: '非本人写入口诀', savedAt: '2026-09-08T08:00:00.000Z' }, ['storage'], { author: 'companion' });
      await seedStudioFact(tx, tick, id('m609-forged'), 'companion.claim',
        { ...baseVal, scope: badScope, text: '伪造范围口诀', savedAt: '2026-09-09T08:00:00.000Z' }, ['storage']);
    }));
    await using server = await startStudioHttp(db, { memoryManagement });
    const getFolio = async (query = '') => {
      const res = await fetch(`${server.origin}/api/export?format=folio${query}`);
      return {
        status: res.status, md: await res.text(),
        cd: decodeURIComponent(res.headers.get('Content-Disposition') ?? ''),
        wm: res.headers.get('X-Deletion-Watermark'),
      };
    };
    const countOf = (md: string, needle: string) => md.split(needle).length - 1;
    for (const q of ['', '&includePersonalTakeaways=0', '&includePersonalTakeaways=false']) {
      const def = await getFolio(q);
      expect(def.status).toBe(200);
      expect(countOf(def.md, '已授教学口诀')).toBe(1);
      expect(def.md).toContain('# 学习手账 · 2026-04-10');
      expect(def.cd).toContain('学习手账-2026-04-10.md');
      for (const secret of [
        'CO\\_2', '同概念第二条口诀', '无概念升版口诀', '纯授权往返口诀', '更正后现口诀', '外部来源口诀', '2026-05', '2026-06', '2026-09',
      ]) expect(def.md).not.toContain(secret);
    }
    for (const bad of ['&includePersonalTakeaways=yes', '&includePersonalTakeaways=1&includePersonalTakeaways=0']) {
      expect((await getFolio(bad)).status).toBe(400);
    }
    const expectedAdmitted = [
      '已授教学口诀', '先配平 CO\\_2 系数', '同概念第二条口诀', '无概念升版口诀', '纯授权往返口诀', '更正后现口诀', '外部来源口诀',
    ];
    const neverAdmitted = [
      '更正前旧口诀', '已撤回口诀', '已遗忘口诀', '已擦除口诀', '中途实改口诀', '普通未置顶手记', '仅存储置顶手记',
      '非置顶主张', '仅本轮口诀', '临时口诀', '非本人写入口诀', '伪造范围口诀', '2026-09',
    ];
    for (const q of ['&includePersonalTakeaways=1', '&includePersonalTakeaways=true']) {
      const opt = await getFolio(q);
      expect(opt.status).toBe(200);
      expect(opt.md).toContain('# 学习手账 · 2026-04-10 至 2026-06-10');
      expect(opt.cd).toContain('学习手账-2026-04-10至2026-06-10.md');
      for (const text of expectedAdmitted) expect(countOf(opt.md, text)).toBe(1);
      for (const bad of neverAdmitted) expect(opt.md).not.toContain(bad);
    }
    for (const [target, hidden] of [
      [corrId, '更正后现口诀'], [corrOrig.claimId, '更正后现口诀'],
      [extPin.attempt, '外部来源口诀'], [privC, '先配平 CO\\_2 系数'],
    ] as const) {
      await sendAs('companion.setMemoryHold', `m609-h-${target}-1`, { target, held: true });
      const heldFolio = await getFolio('&includePersonalTakeaways=1');
      expect(heldFolio.md).not.toContain(hidden);
      if (target === corrId || target === corrOrig.claimId) {
        expect(heldFolio.md).not.toContain('更正前旧口诀');
        expect(heldFolio.md).not.toContain('2026-06-10');
      }
      await sendAs('companion.setMemoryHold', `m609-h-${target}-0`, { target, held: false });
      expect((await getFolio('&includePersonalTakeaways=1')).md).toContain(hidden);
    }
    for (const [key, target] of [['paper', extPin.paper], ['mat', matId], ['ext', ingest.id]] as const) {
      const holdId = id('m609-dh-' + key);
      await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, holdId,
        'companion.memoryHold', { target, held: true }, ['storage'])));
      expect((await getFolio('&includePersonalTakeaways=1')).md).not.toContain('外部来源口诀');
      await mutateFactAccess(db, holdId, { retract: true });
      expect((await getFolio('&includePersonalTakeaways=1')).md).toContain('外部来源口诀');
    }
    await externalHost.mutate!(connectorId, 'revoke', {
      requestId: 'm609-ext-rev', deletionWatermark: await host.snapshot(deletionWatermark),
      selectionId: 'ext-sel-1', expectedEpoch: '1',
    });
    expect((await getFolio('&includePersonalTakeaways=1')).md).not.toContain('外部来源口诀');
    for (const [target, rev, patch, hidden, seq] of [
      [noC.attempt, 4, { answers: { q1: '9' } }, '无概念升版口诀', 682],
      [roundtrip.paper, 3, { title: '改卷' }, '纯授权往返口诀', 684],
      [privC, 1, { title: '改概念' }, '先配平 CO\\_2 系数', 686],
    ] as [FactId, number, JsonObject, string, number][]) {
      const val = (await readOwn(target)).value as JsonObject;
      await write([{ kind: 'correct', id: target, expectedRev: rev as Revision, data: { ...val, ...patch } }], seq);
      await write([{ kind: 'correct', id: target, expectedRev: (rev + 1) as Revision, data: val }], seq + 1);
      expect((await getFolio('&includePersonalTakeaways=1')).md).not.toContain(hidden);
    }
    const archiveRes = await fetch(`${server.origin}/api/export`);
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.headers.get('Content-Type')).toContain('application/json');
    expect(archiveRes.headers.get('X-Deletion-Watermark')).toBe(await host.snapshot(deletionWatermark));
    expect(await host.snapshot(async tx => [
      (await currentTakeaways(tx, 'teaching')).map(r => r.id),
      (await currentTakeaways(tx, 'background-research')).length,
    ])).toEqual([[teachPin.claimId], 0]);
    const copilotCtx = JSON.stringify(await previewLearnerContext(db, 'copilot'));
    for (const secret of ['CO_2', '同概念第二条口诀', '纯授权往返口诀', '更正后现口诀']) {
      expect(copilotCtx).not.toContain(secret);
    }
  } finally {
    vi.useRealTimers();
  }
});

studioPgTest('MAN-609 本人置顶口诀按页遍历目录，跨页替代准确排除且非置顶候选不触发依据核验', async db => {
  const { activity, host, question, savePaper, submit } = await fixture(db);
  const [companion] = await loadStudioTestModules('companion');
  const takeaways = openTakeaway(db, activity), memoryManagement = openMemoryManagement(db, activity, companion);
  const privC = id('m609p-privc');
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, privC, 'content.asset',
    { kind: 'concept', title: '跨页概念', blocks: [], basis: [] }, ['storage'])));
  const savePin = async (key: string, text: string) => {
    const paper = id('m609p-p-' + key), attempt = id('m609p-a-' + key);
    await savePaper('m609p-p-' + key, paper, [{ ...question, conceptIds: [privC] }]);
    await submit('m609p-a-' + key, paper);
    const saved = await takeaways.mutate(paper, attempt, 'save', {
      requestId: id('m609p-r-' + key), attemptRev: 1, itemId: 'q1', text,
    }) as { id: FactId };
    return saved.id;
  };
  const oldKeep = await savePin('old-keep', '跨页保留旧口诀');
  const oldCorr = await savePin('old-corr', '跨页被替代旧口诀');
  const oldFgt = await savePin('old-fgt', '跨页被遗忘旧口诀');
  const baseVal = (await host.snapshot(
    tx => host.read(tx, 'storage').fact(oldKeep, { mode: 'following' }),
  )).value as JsonObject;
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
    { id: sameTickFgt, data: { ...baseVal, action: 'forget', sticky: false,
      supersedes: { id: sameTickOld, rev: 1, accessEpoch: '0' }, text: '' } },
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
    expect(res.status).toBe(200);
    const md = await res.text();
    for (const kept of ['跨页保留新口诀', '跨页更正新口诀', '跨页保留旧口诀']) {
      expect(md.split(kept).length - 1).toBe(1);
    }
    for (const drop of ['跨页被替代旧口诀', '跨页被遗忘旧口诀', '同刻跨页被忘口诀', '过期口诀', '临时口诀', '非置顶占位']) {
      expect(md).not.toContain(drop);
    }
    expect(scopeSpy.mock.calls.map(call => call[2].claimId)).toEqual([newKeep, factId(corr.id), oldKeep]);
  };
  await verifyExport();
  await backfillCatalog(db, host.scope);
  await verifyExport();
});
