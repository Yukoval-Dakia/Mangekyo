import { readFile } from 'node:fs/promises';
import { expect } from 'vitest';
import { commandId, factId, type FactId, type Revision, type Tick } from '../../../../kernel/src/declarations/ids.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { readLearnerClock } from '@mangekyo/kernel/host-api';
import { buildSelectionEvidenceSlice } from '@mangekyo/module-learner/views/question-selection';
import { loadAuthorizedRecordFlowSnapshot } from '../../core/record-flow.ts';
import { openIqdb } from '../../knowledge/iqdb.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { w3RoutePack } from '../../classroom-workbook/workbook-backtrace.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { loadStudioTestModules, studioFactEpoch, studioTestCommands } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { mockProviderSettings } from './fixtures/studio-config.ts';
import { displayPaperItems, mutateFactAccess, questionAssessmentContract, seedStudioFact, simpleQuestionAsset as questionAsset, studioPgTest } from './fixtures/studio-pg.ts';
import { readVerificationContext, readyVerification, seedVerification } from './fixtures/question-verification.ts';

studioPgTest('W3 host: today campaign/reentry, metacognition, folding, backtrace, adversarial and near-miss verification', async db => {
  const [activity, capture, companion, content, learnerMod, plan] = await loadStudioTestModules('activity', 'capture', 'companion', 'content', 'learner', 'plan');
  const { send } = studioTestCommands(db, [activity, capture, companion, content, learnerMod, plan], 'w3-cmd', 'storage'), id = (key: string) => factId(stableId('w3', key)), noteId = id('note');
  await send('activity.organizerCreateNote', 'note', { id: noteId, title: '基础笔记', markdown: '极限与变式', materialId: null }, 'storage');
  await send('activity.setWorkspaceTeaching', 'note-teach', { id: noteId, expectedRev: 1, enabled: true }, 'storage');
  const q1 = id('q1'), q2 = id('q2'), q3 = id('q3'), qAnchor = id('qAnchor'), c1 = id('c1'), cSolid = id('cSolid');
  for (const [key, qid, asset] of [
    ['q1', q1, questionAsset('同构原题', '求 lim(x->0) sin(x)/x')], ['q2', q2, questionAsset('同概念独立迁移题', '求 lim(x->0) tan(x)/x')],
    ['qAnchor', qAnchor, questionAsset('旧稳锚点题', '计算 6/2')], ['q3', q3, { ...questionAsset('未曝光同壳变式', '求 lim(x->0) sin(2x)/2x'), ...questionAssessmentContract('1') }],
  ] as const) await send('content.saveQuestion', key, { id: qid, purpose: 'teaching', asset }, 'teaching');
  for (const [key, cid, name, reason] of [['c1', c1, '极限', '新概念'], ['cSolid', cSolid, '整数除法', '旧稳概念']] as const)
    await send('content.createKnowledgeEntity', key, { id: cid, purpose: 'teaching', entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null }, resolution: { decision: 'no-match', reason, candidates: [], sourceUses: [{ id: noteId, rev: 2, accessEpoch: '1' }] } }, 'teaching');
  await send('activity.saveWorkspaceEntry', 'wq1', { id: id('wq1'), entry: { kind: 'question', title: '极限练手题', body: '求 lim(x->0) sin(x)/x', answer: '1', tags: [], links: [] }, basis: [{ id: noteId, rev: 2, epoch: '1' }] });
  const epochOf = studioFactEpoch(db), use = async (fid: FactId) => ({ id: fid, rev: 1, accessEpoch: await epochOf(fid) });
  const [q1Use, q2Use, q3Use, c1Use, qAnchorUse, cSolidUse] = await Promise.all([q1, q2, q3, c1, qAnchor, cSolid].map(use));
  for (const [key, scope, fromUse, toUse] of [['e-q1', 'calculus', q1Use, c1Use], ['e-q2', 'calculus', q2Use, c1Use], ['e-anchor', 'arith', qAnchorUse, cSolidUse]] as const)
    await send('content.createKnowledgeEdge', key, { id: id(key), purpose: 'teaching', edge: { kind: 'targets_concept', scope, from: { kind: 'question', sourceUse: fromUse }, to: { kind: 'concept', sourceUse: toUse }, sourceUses: [fromUse, toUse] } }, 'teaching');
  await send('content.createKnowledgeEdge', 'e-v', { id: id('e-v'), purpose: 'teaching', edge: { kind: 'variant_of', scope: '同条件', from: { kind: 'question', sourceUse: q1Use }, to: { kind: 'question', sourceUse: q3Use }, sourceUses: [q1Use, q3Use], variant: { familyId: q1, relation: 'single_condition', preserved: ['p'], changed: ['c'], spoilsNext: 'none' } } }, 'teaching');

  const wb = openWorkbook(db, activity), paper1 = id('paper1'), paper2 = id('paper2'), paper3 = id('paper3');
  const numQ = (qid: string, prompt: string, answer: number, source: FactId) => ({ id: qid, kind: 'numeric', prompt, answer, tolerance: 0, unit: null, explanation: null, sourceQuestionRef: { id: source, rev: 1 } });
  const item = numQ('it1', '求 lim(x->0) sin(x)/x', 1, q1), dayAt = (daysBack: number, h: number, m = 0) => new Date(Date.now() - daysBack * 86400000 - (23 - h) * 3600000 + m * 60000).toISOString();
  for (const [key, pid, title, savedAt, questions] of [
    ['paper1', paper1, '小测一', dayAt(2, 9), [item]], ['paper2', paper2, '小测二', dayAt(1, 9), [{ ...item }]],
    ['paper3', paper3, '独立验证卷', dayAt(1, 9, 30), [numQ('it2', '求 lim(x->0) tan(x)/x', 1, q2), numQ('itA', '计算 6/2', 3, qAnchor)]],
  ] as const) await send('activity.saveWorkbookPaper', key, { id: pid, data: { title, materialId: null, savedAt, questions } }, 'storage');

  await db.tx({ learner: studioLearner }, async tx => {
    const cmdId2 = commandId(stableId('w3', 'exposure-cmd'));
    await tx.query(`INSERT INTO commands(learner_id,id,type,input,state,tick) VALUES ($1,$2,'activity.recordHelpExposure','{}'::jsonb,'done',1)`, [studioLearner, cmdId2]);
    await seedStudioFact(tx, '1' as Tick, id('exposure'), 'activity.helpExposure', { kind: 'displayed', mount: { activityId: paper1, issuance: { id: paper1, rev: 1 }, item: { itemId: 'it1' } }, alsoAppliesTo: [], content: { id: paper1, rev: 1 }, step: { kind: 'solution', order: 1 } }, ['storage'], { commandId: cmdId2 });
  });
  await displayPaperItems(wb, paper3, 1, ['it2']);
  const att1 = id('att1'), att2 = id('att2'), attE = id('attE'), attT = id('attT'), attTeachOnly = id('attTeachOnly'), attIndep = id('attIndep'), attAnchor2 = id('attAnchor2');
  for (const [key, aid, paperId, submittedAt, answers] of [
    ['att1', att1, paper1, dayAt(2, 10), { it1: '0' }], ['att2', att2, paper2, dayAt(1, 10), { it1: '0' }], ['attE', attE, paper1, dayAt(1, 11), { it1: '1' }],
    ['attIndep', attIndep, paper3, dayAt(1, 11, 30), { it2: '1', itA: '3' }], ['attAnchor2', attAnchor2, paper3, dayAt(1, 11, 45), { itA: '3' }],
    ['attT', attT, paper2, dayAt(1, 12), { it1: '0' }], ['attTeachOnly', attTeachOnly, paper2, dayAt(1, 12, 30), { it1: '0' }],
  ] as const) await send('activity.submitWorkbookAttempt', key, { id: aid, data: { paperId, requestId: 'w3-req-' + key, submittedAt, answers } }, 'storage');
  await mutateFactAccess(db, attTeachOnly, { purpose: ['teaching'] });
  for (const [key, fid] of [['p3-teach', paper3], ['attIndep-teach', attIndep], ['attAnchor2-teach', attAnchor2]] as const)
    await send('activity.setWorkspaceTeaching', key, { id: fid, expectedRev: 1, enabled: true }, 'storage');

  const { tick, recheck } = await readVerificationContext(db, studioLearner, q3), q3Ref = { id: q3, rev: 1 as Revision, accessEpoch: q3Use!.accessEpoch, recheck };
  await seedVerification(db, studioLearner, q3Ref, tick, 'content/question-verification', readyVerification(q3Ref, '1'), true);

  const injectedProvider = { ...mockProviderSettings({ id: 'w3-mock', baseUrl: 'http://127.0.0.1:3425/v1', model: 'w3-mock-model', reasoningEffort: 'low', apiKey: '' }), allowSearch: false };
  const spotPayload = { title: '找漏洞', flawedSteps: [{ statement: '第一步代入' }, { statement: '第二步错用连续性' }], plausibleConclusion: '结论 1', checkpoint: { flawedStepNumber: 2, divergencePoint: '第二步', hiddenTrapReason: '连续性未验证', correctionDirection: '先验证连续性' }, sourceIds: [q1] };
  const bridgePayload = { anchorId: cSolid, headline: '用除法理解极限比值', bridgeExplanation: '先看整数除法再过渡到极限比值', structuralMappings: [{ anchorElement: '被除数', targetElement: '分子', whyItMaps: '同作比值上项' }, { anchorElement: '除数', targetElement: '分母', whyItMaps: '同作比值下项' }], analogyLimits: ['分母趋零不能直接代入'], quickCheckPrompt: 'sin(x)/x 在 x=0 处能否直接代入？' };
  const bridgeRequests: string[] = [];
  let providerAvailable = true, isPaused = false;
  const organizer = openOrganizer(db, activity, plan, createStudioCommandHooks(), { paused: async () => isPaused }), transparency = openTransparency(db), iqdb = openIqdb(db, false, wb.issueBank, content, createStudioCommandHooks(), activity, capture);
  const pack = w3RoutePack(db, wb.issueBank, { loadProvider: async () => (providerAvailable ? injectedProvider : null), transport: async (_url, reqBody) => {
    if (reqBody.includes('masteredAnchors')) bridgeRequests.push(reqBody);
    return { content: JSON.stringify(reqBody.includes('masteredAnchors') ? bridgePayload : spotPayload) };
  } });
  const { origin: base, close } = await startStudioHttp(db, { organizer, transparency, iqdb, routePacks: [pack] });
  const api = studioJsonApi<Record<string, unknown>>(base, { strict: true }), get = (path: string) => api('GET', path), post = (path: string, input: unknown) => api('POST', path, input);
  try {
    const companionSrc = await readFile(new URL('../../../../surfaces/web/src/companion.tsx', import.meta.url), 'utf8');
    const coreTurnSrc = await readFile(new URL('../../../../surfaces/web/src/shell/CoreTurnItem.tsx', import.meta.url), 'utf8');
    expect(companionSrc).toContain('CompanionCorePane');
    const followup = /href="([^"]+)">去「今天」选独立练习<\/a>/u.exec(`${companionSrc}\n${coreTurnSrc}`)?.[1];
    expect(followup).toBe('/today?duration=3min');
    const page = await fetch(base + followup), shell = await readFile(new URL('../../../../surfaces/web/dist/index.html', import.meta.url), 'utf8').catch(e => { if (e.code !== 'ENOENT') throw e; return undefined; });
    if (shell === undefined) { expect(page.status).toBe(404); expect(await page.json()).toMatchObject({ error: '找不到页面，请先构建界面。' }); }
    else { expect(page.status).toBe(200); expect(await page.text()).toBe(shell); }

    const today = await get('/api' + followup);
    expect(today).toMatchObject({ status: 200, body: { campaignState: { phase: expect.any(String) }, reentry: null, reentryPlan: { triggered: false } } });
    expect(Object.hasOwn(today.body, 'reentry')).toBe(true);
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000).toISOString();
    expect(await get(`/api/today?lastOpenedAt=${encodeURIComponent(tenDaysAgo)}`)).toMatchObject({ status: 200, body: { reentry: null, reentryPlan: { triggered: true, inactiveDays: 10 } } });
    await send('plan.saveRule', 'defer-c1', { id: id('defer-c1'), expectedRev: null, data: { kind: 'defer', activityId: `concept:${c1}@1`, until: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10) } }, 'storage');
    const deferredReentry = await get(`/api/today?lastOpenedAt=${encodeURIComponent(tenDaysAgo)}`);
    expect((deferredReentry.body.reentryPlan as { filteredRefusedCount: number }).filteredRefusedCount).toBeGreaterThanOrEqual(1);
    expect(((deferredReentry.body.reentryPlan as { probeItems: { conceptId: string }[] }).probeItems).map(p => p.conceptId)).not.toContain(c1);
    const paperLock = id('paperLock');
    await send('activity.saveWorkbookPaper', 'paperLock', { id: paperLock, data: { title: '锁定手写卷', materialId: null, savedAt: '2026-11-26T08:00:00.000Z', questions: [1, 2, 3, 4].map(i => ({ id: `lq${i}`, kind: 'numeric', prompt: `算 ${i}+1`, answer: i + 1, tolerance: 0, unit: null, explanation: null })) } }, 'storage');
    await send('plan.saveRule', 'lock-p1', { id: id('lock-p1'), expectedRev: null, data: { kind: 'lock', date: today.body.day as string, activityId: `${paperLock}@1` } }, 'storage');
    const micro = await get('/api/today?duration=3min');
    expect(micro.status).toBe(200);
    expect((micro.body.protectedItems as { id: string }[]).map(x => x.id)).toContain(`${paperLock}@1`);
    expect((micro.body.conflicts as { constraints: string[] }[]).some(c => c.constraints.includes('锁定材料当前不可打开'))).toBe(false);
    isPaused = true;
    expect(await get(`/api/today?lastOpenedAt=${encodeURIComponent(tenDaysAgo)}`)).toMatchObject({ status: 200, body: { paused: true, reentryPlan: { triggered: false, probeItems: [] } } });
    isPaused = false;

    expect(await get('/api/memory/overview')).toMatchObject({ status: 200, body: { metacognitiveHabits: expect.any(Array), masteryIllusionAlerts: expect.any(Array), suppressedSingletonsCount: expect.any(Number) } });
    const questions = await get('/api/iqdb/questions');
    expect(questions).toMatchObject({ status: 200, body: { archetypeFolding: { cards: expect.any(Array), standaloneQuestionIds: expect.any(Array) } } });
    const leaks: string[] = [], scan = (v: unknown, p: string) => {
      if (Array.isArray(v)) v.forEach((e, i) => scan(e, `${p}[${i}]`));
      else if (v && typeof v === 'object') for (const [k, e] of Object.entries(v)) { if (k === 'answer' || k === 'solution' || k === 'rubric') leaks.push(p ? `${p}.${k}` : k); scan(e, p ? `${p}.${k}` : k); }
    };
    scan(questions.body, '');
    expect(leaks).toEqual([]);

    const backtrace = await get(`/api/papers/${paper1}/items/it1/backtrace`);
    expect(backtrace).toMatchObject({ status: 200, body: { target: { questionId: q1 } } });
    const mistakes = backtrace.body.similarMistakes as { evidence: { attemptId: string; helpExposure: string }; inference: { matchBasis: string[] } }[], successes = backtrace.body.independentSuccesses as { evidence: { attemptId: string; helpExposure: string } }[];
    expect(mistakes.map(r => r.evidence.attemptId).sort()).toEqual([att1, att2, attT].sort());
    expect(mistakes.find(r => r.evidence.attemptId === att1)?.evidence.helpExposure).toBe('solution_seen');
    expect(mistakes.find(r => r.evidence.attemptId === att2)?.evidence.helpExposure).toBe('unknown');
    expect(mistakes[0]?.inference.matchBasis).toContain('same_question');
    expect(successes.map(r => r.evidence.attemptId)).toEqual([attIndep]);
    expect(successes[0]?.evidence.helpExposure).toBe('none');
    expect(JSON.stringify(backtrace.body)).not.toContain(attE);
    expect(JSON.stringify(backtrace.body)).not.toContain(attTeachOnly);
    expect(((await get(`/api/papers/${paper1}/items/it1/backtrace?attemptId=${att1}`)).body.similarMistakes as { evidence: { attemptId: string } }[]).map(r => r.evidence.attemptId).sort()).toEqual([att2, attT].sort());
    await mutateFactAccess(db, attT, { retract: true });
    expect(((await get(`/api/papers/${paper1}/items/it1/backtrace`)).body.similarMistakes as { evidence: { attemptId: string } }[]).map(r => r.evidence.attemptId).sort()).toEqual([att1, att2].sort());
    expect((await get(`/api/papers/${paper1}/items/backtrace-missing/backtrace`)).status).toBe(404);
    expect((await get('/api/papers/0000000000000000000000000Z/items/it1/backtrace')).status).toBe(404);

    const adv = (body: unknown) => post('/api/activities/adversarial', body);
    expect((await adv({ kind: 'spot_the_flaw' })).status).toBe(400);
    expect((await adv({ requestId: 'w3-adv-bad-kind', kind: 'bogus' })).status).toBe(400);
    providerAvailable = false;
    expect((await adv({ requestId: 'w3-adv-noprov', kind: 'spot_the_flaw', questionId: q1 })).status).toBe(503);
    providerAvailable = true;
    const bridge = (requestId: string) => adv({ requestId, kind: 'mastery_bridge', targetConceptId: c1 });
    const independent = () => db.snapshot({ learner: studioLearner }, async tx => {
      const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'teaching', workbookEvidence: true });
      const { slice } = buildSelectionEvidenceSlice({
        clockWatermark: await readLearnerClock(tx), asOfAt: new Date().toISOString(), exposureLocks: [], candidates: [], snap,
      });
      return slice.events.filter(e => e.concept_ids.includes(cSolid) && e.help_level === 'independent').map(e => e.ref);
    });
    expect(await independent()).toEqual([]);
    // The two correct itA submissions above lack a displayed-question receipt.
    expect((await bridge('unwitnessed')).status).toBe(400);
    expect(bridgeRequests).toHaveLength(0);
    for (const [index, prompt, answer] of [[1, '计算 8/2', 4], [2, '计算 15/3', 5]] as const) {
      const q = id('anchor-question-' + index), paper = id('anchor-paper-' + index), attempt = id('anchor-attempt-' + index);
      await send('content.saveQuestion', q, { id: q, purpose: 'teaching', asset: questionAsset(prompt, prompt) }, 'teaching');
      const from = await use(q);
      await send('content.createKnowledgeEdge', 'link-' + index, {
        id: id('anchor-edge-' + index), purpose: 'teaching', edge: {
          kind: 'targets_concept', scope: 'arith', from: { kind: 'question', sourceUse: from },
          to: { kind: 'concept', sourceUse: cSolidUse }, sourceUses: [from, cSolidUse],
        },
      }, 'teaching');
      await send('activity.saveWorkbookPaper', paper, {
        id: paper, data: { title: prompt, materialId: null, savedAt: dayAt(1, 13), questions: [numQ('n', prompt, answer, q)] },
      }, 'storage');
      const granted = await send('activity.setWorkspaceTeaching', 'teach-' + paper, { id: paper, expectedRev: 1, enabled: true }, 'storage');
      await displayPaperItems(wb, paper, granted.wrote[0]!.rev, ['n']);
      await send('activity.submitWorkbookAttempt', attempt, {
        id: attempt, data: { paperId: paper, requestId: 'displayed-' + index, submittedAt: dayAt(1, 14, index), answers: { n: String(answer) } },
      }, 'storage');
      await send('activity.setWorkspaceTeaching', 'teach-' + attempt, { id: attempt, expectedRev: 1, enabled: true }, 'storage');
      expect(await independent()).toHaveLength(index);
      if (index === 1) expect((await bridge('only-one-independent')).status).toBe(400);
    }
    expect(await adv({ requestId: 'w3-adv-bridge-ok', kind: 'mastery_bridge', targetConceptId: c1, learnerStickingPoint: '不懂极限比值' })).toMatchObject({ status: 200, body: { analogy: { kind: 'mastery_bridge', anchorId: cSolid } } });
    expect((await adv({ requestId: 'w3-adv-bridge-ok', kind: 'mastery_bridge', targetConceptId: c1, learnerStickingPoint: '改了卡点' })).status).toBe(409);
    expect(bridgeRequests).toHaveLength(1);
    expect(bridgeRequests[0]).toContain('整数除法');
    expect((await adv({ requestId: 'w3-adv-bridge-none', kind: 'mastery_bridge', targetConceptId: cSolid })).status).toBe(400);
    expect(await adv({ requestId: 'w3-adv-spot-1', kind: 'spot_the_flaw', questionId: q1 })).toMatchObject({ status: 200, body: { activity: { kind: 'spot_the_flaw', title: '找漏洞', checkpoint: { flawedStepNumber: 2 } } } });
    expect((await adv({ requestId: 'w3-adv-spot-1', kind: 'spot_the_flaw', questionId: q1 })).status).toBe(200);
    expect((await adv({ requestId: 'w3-adv-spot-1', kind: 'mastery_bridge', targetConceptId: c1 })).status).toBe(409);
    expect((await adv({ requestId: 'w3-adv-spot-1', kind: 'spot_the_flaw', questionId: q3 })).status).toBe(409);
    expect([400, 404]).toContain((await adv({ requestId: 'w3-adv-missing', kind: 'spot_the_flaw', questionId: '0000000000000000000000000Z' })).status);

    await mutateFactAccess(db, id('anchor-attempt-2'), { purpose: ['storage'] });
    expect(await independent()).toEqual([id('anchor-attempt-1') + '#n']);
    expect((await bridge('revoked')).status).toBe(400);
    expect(bridgeRequests).toHaveLength(1);

    const nm = (p: string, body: unknown) => post(`/api/papers/${p}/items/it1/near-miss-verify`, body);
    expect((await nm(paper1, { kind: 'x' })).status).toBe(400);
    const hit = await nm(paper1, { requestId: 'w3-nm-hit-001' }), issuedPaperId = (hit.body as { paperId: string }).paperId;
    expect(hit).toMatchObject({ status: 201, watermark: '0', body: { source: 'variant_pool', questionId: q3, paperHref: expect.stringMatching(/^\/papers\//) } });
    expect(await nm(paper1, { requestId: 'w3-nm-hit-001' })).toMatchObject({ status: 201, body: { paperId: issuedPaperId } });
    expect((await nm(paper2, { requestId: 'w3-nm-hit-001' })).status).toBe(409);
    expect((await nm('0000000000000000000000000Z', { requestId: 'w3-nm-hit-001' })).status).toBe(404);
    expect((await nm(paper1, { requestId: 'w3-nm-hit-001', deletionWatermark: '999' })).status).toBe(409);
    expect(await nm(paper1, { requestId: 'w3-nm-locked01' })).toMatchObject({ status: 200, body: { source: 'pool_empty', fallback: { action: 'author_mistake_variant', scheduledFollowupHours: 24 } } });
    expect((await nm(paper1, { requestId: 'w3-nm-locked01', deletionWatermark: '999' })).status).toBe(409);
    await mutateFactAccess(db, q3, { retract: true });
    expect((await nm(paper1, { requestId: 'w3-nm-hit-001' })).status).toBe(403);
    expect((await get(`/api/papers/${issuedPaperId}/items/q1/backtrace`)).status).toBe(403);
    await mutateFactAccess(db, q1, { retract: true });
    await send('activity.setWorkspaceTeaching', 'att1-teach', { id: att1, expectedRev: 1, enabled: true }, 'storage');
    expect((await adv({ requestId: 'w3-adv-revoked-att', kind: 'spot_the_flaw', attemptId: att1 })).status).toBe(404);
  } finally {
    await close();
  }
}, { timeout: 60_000 });
