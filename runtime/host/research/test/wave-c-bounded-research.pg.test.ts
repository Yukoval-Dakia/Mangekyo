import { expect, vi } from 'vitest';
import {
  createToolResultArchive, type ToolContext, type ToolExecutionOutput, type ToolSpec, type ToolSuspension,
} from '@mangekyo/executor-agent-platform';
import {
  factId, listEffectRows, listLiveFactRows, listPendingProposals, openDurableJobs, recordCompletedEffect,
  type Db, type DbTransaction, type FactId, type FactSnapshot, type JsonObject,
} from '@mangekyo/kernel/host-api';
import { buildKbGardeningPlan } from '@mangekyo/module-companion/views/kb-gardening';
import { inquiryBacklogEntryType } from '@mangekyo/module-companion/views/inquiry-backlog';
import { readOffering } from '@mangekyo/module-companion/views/offering';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { recordSurfaceActivity } from '@mangekyo/module-companion/views/surface-activity';
import { extractRichBlockKinds, MAINTENANCE_SNAPSHOT_BOUNDS } from '@mangekyo/module-plan/views/maintenance-policy';
import { focusMaintenanceSnapshot, MAINTENANCE_SNAPSHOT_LIMITS } from '@mangekyo/teaching/skills/maintenance-skill';
import {
  mockProviderSettings, openStudioTestConfig, writeAuthorizedRoute,
} from '../../companion/test/fixtures/studio-config.ts';
import {
  conceptAsset, expectNoLeaks, holdSeed, knowledgeEdge, lockedWrite, mapIds, mutateFactAccess, seedFactRows,
  seedStudioFacts, simpleQuestionAsset, studioPgTest, type StudioFactSeed,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { loadFlowDirectorySnapshot } from '../../core/record-flow.ts';
import * as memoryHolds from '../../knowledge/memory-holds.ts';
import { openFacultyArtifacts } from '../faculty-artifacts.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import { openFacultyOrchestrator } from '../faculty-orchestrator.ts';
import { openOfferingArtifacts } from '../offering-artifacts.ts';
import { reconcileSurfaceOfferings, registerPreparedOffering } from '../offering-reconciliation.ts';
import { offeringTools } from '../offering-tools.ts';
import { openResearch } from '../research.ts';
import { livingMineTasks } from '../research-maintenance.ts';
import { readScheduledPrep, schedule_agent_job } from '../schedule-agent-job.ts';
import {
  createBoundedEvidenceReadTool, createBoundedResearchToolset, createReadOnlySandboxTool,
  createRemainingMicroBudget, resolveResearchPurpose, runBoundedClassroomPrep, runBoundedMaintenanceSkill,
  runRestrictedResearchSubagent,
} from '../wave-c-bounded-evidence.ts';
import { verifyBlindReviewCleared } from '../wave-c-offering-eligibility.ts';
import {
  applySemanticGardeningBatch, consumeInquiryBacklog, discoverSemanticGardeningPage,
  listInquiryConsumptionReceipts, recordSemanticGardeningSuppression, undoSemanticGardeningAction,
  type DiscoveryCursor,
} from '../wave-c-semantic-gardening.ts';
import {
  MAINTENANCE_GRANT as BG, readWitnessFacts, STORE_GRANT as STORE, tbPage, TEACH_GRANT as TEACH,
} from './fixtures/research-pg.ts';

const updatedAt = '2027-06-05T08:00:00Z';
const now = Date.parse('2027-06-06T10:00:00Z');
const id = (scope: string, key: string) => factId(stableId(`wave-c-${scope}`, key));
const use = (fid: string) => ({ id: fid, rev: 1, accessEpoch: '0' });
const tbRow = (
  fid: FactId, title: string, text: string, extra: Record<string, unknown> = {}, purpose: readonly string[] = TEACH,
): StudioFactSeed => [fid, 'content.textbookPage', tbPage(title, text, extra), purpose];
const toolCtx = (step: number): ToolContext => ({
  round: 1, step, callId: `call-${step}`, priorRead: Promise.resolve(), archive: createToolResultArchive(),
});
const toolJson = (out: string | ToolExecutionOutput | ToolSuspension) =>
  JSON.parse(typeof out === 'string' ? out : 'content' in out ? out.content : '{}');
const assistantJson = (content: unknown, usage = { prompt_tokens: 40, completion_tokens: 20 }) => Response.json({
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(content) } }], usage,
});
const toolCallMsg = (callId: string, name: string, args: unknown) => Response.json({
  choices: [{
    finish_reason: 'tool_calls',
    message: {
      role: 'assistant', content: null,
      tool_calls: [{ id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    },
  }],
  usage: { prompt_tokens: 30, completion_tokens: 15 },
});
const readSnaps = (db: Db, ids: readonly FactId[]) => studioHost(db).snapshot(async tx => {
  const facts = await readWitnessFacts(tx, ids);
  return new Map(facts.map(fact => [fact.ref.id, fact]));
});

studioPgTest('Wave C1: 有界只读取证、MAN-524 上限、受限子代理/沙箱与触发源用途分裁', async db => {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  await openResearch(db, activity, companion).configure({
    requestId: 'wc1-enable', revision: 0, enabled: true, dailyBudgetUsd: 0.5, confirmPaidResearch: true,
  });
  const cIds = Array.from({ length: 10 }, (_, i) => id('c1', `concept-${i}`));
  const [teachOnlyId, storageOnlyId, bgPageId] = mapIds(
    ['teach-only-page', 'storage-only-secret', 'bg-page'], k => id('c1', k),
  );
  await seedStudioFacts(db, [
    ...cIds.map((cid, i): StudioFactSeed => [cid, 'content.asset', conceptAsset(`概念${i}`, { summary: `摘要${i}` }), BG]),
    tbRow(bgPageId, '获准后台页', '牛顿第二定律 F=ma 核验段落', { updatedAt }, BG),
    tbRow(teachOnlyId, '仅教学备课材料', '主动备课专属讲义内容', { updatedAt }),
    [storageOnlyId, 'activity.textMaterial', { title: '绝密私稿', text: '不可外发私稿正文' }, STORE],
  ]);

  const dense3 = [[0, 1], [1, 0], [0, 2], [2, 0], [1, 2], [2, 1], [0, 1], [1, 2]].map(([a, b], i) => ({
    fromId: cIds[a!]!, toId: cIds[b!]!, kind: i < 6 ? 'related_to' : 'prereq_of',
  }));
  const extraEdges = Array.from({ length: 20 }, (_, i) => ({
    fromId: cIds[(i % 5) + 3]!, toId: cIds[(i + 1) % 8]!, kind: 'related_to',
  }));
  const focusedInit = focusMaintenanceSnapshot({
    currentDate: '2027-06-06', concepts: cIds.map((cid, i) => ({ id: cid, title: `概念${i}` })),
    edges: [...dense3, ...extraEdges], recentSignals: [],
  }, false);
  const focusedRed = focusMaintenanceSnapshot(focusedInit, true);
  expect([
    focusedInit.concepts.length, focusedInit.edges.length, focusedRed.concepts.length, focusedRed.edges.length,
    MAINTENANCE_SNAPSHOT_LIMITS.initial.concepts, MAINTENANCE_SNAPSHOT_BOUNDS.reduced.edges,
  ]).toEqual([8, 24, 3, 6, 8, 6]);

  const sandbox = createReadOnlySandboxTool({ maxCalls: 2 });
  const runSb = (expression: string, step: number) => sandbox.execute({ expression }, toolCtx(step)).then(toolJson);
  const [okSand, badSand, cappedSand] = [
    await runSb('2 * 21 == 42', 1), await runSb('__import__("os").system("id")', 2), await runSb('1 + 1 == 2', 3),
  ];
  expect([okSand.ran, okSand.passed, badSand.ran, cappedSand.ok]).toEqual([true, true, false, false]);

  const snaps = await readSnaps(db, [cIds[0]!, bgPageId, teachOnlyId, storageOnlyId]);
  const localProvider = mockProviderSettings({ apiKey: '' });
  const runMaint = (requestId: string, allowedFacts = snaps, extra = {}) => runBoundedMaintenanceSkill(
    { currentDate: '2027-06-06', concepts: [{ id: cIds[0]!, title: '概念0' }], edges: [], recentSignals: [], ...extra },
    {
      db, triggerSource: 'background_cruise', provider: localProvider, budgetUsd: 0.2,
      allowedFacts, maySend: () => true, requestId, basisDigest: requestId,
    },
  );
  using fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected model request'));
  const modelReplies = (...replies: Response[]) => {
    for (const response of replies) fetchSpy.mockResolvedValueOnce(response);
  };
  modelReplies(
    toolCallMsg('call-1', 'inspect_background_evidence', { id: storageOnlyId }),
    toolCallMsg('call-2', 'inspect_background_evidence', { id: bgPageId, length: 600 }),
    assistantJson({ shouldAct: false, rationale: '查验后无需变更', verifiedEvidenceIds: [bgPageId, storageOnlyId] }),
  );
  const res1 = await runMaint('wc1-maint-1', snaps, {
    concepts: [{ id: cIds[0]!, title: '概念0' }, { id: storageOnlyId, title: '绝密私稿' }],
    recentSignals: [{ id: teachOnlyId, kind: 'material', title: '仅教学备课材料', excerpt: '不该进入后台' }],
    evidenceCatalog: [
      { id: bgPageId, rev: 1, kind: 'textbook_page', title: '获准后台页' },
      { id: teachOnlyId, rev: 1, kind: 'textbook_page', title: '仅教学备课材料' },
    ],
  });
  expectNoLeaks(String(fetchSpy.mock.calls[0]?.[1]?.body ?? ''), [storageOnlyId, teachOnlyId]);
  expectNoLeaks(fetchSpy.mock.calls.map(([, init]) => String(init?.body)).join(''), [teachOnlyId, '绝密私稿']);
  expect([res1.status, res1.reason, res1.openedEvidence.map(o => o.id), res1.proposal?.verifiedEvidenceIds])
    .toEqual(['no_action', undefined, [bgPageId], [bgPageId]]);
  const callsBeforeReplay = fetchSpy.mock.calls.length;
  expect([(await runMaint('wc1-maint-1')).status, fetchSpy.mock.calls.length])
    .toEqual(['no_action', callsBeforeReplay]);

  expect([resolveResearchPurpose('background_cruise'), resolveResearchPurpose('learner_active')])
    .toEqual(['background-research', 'teaching']);
  const teachOnlyMap = new Map<FactId, FactSnapshot>([[teachOnlyId, snaps.get(teachOnlyId)!]]);
  const runPrep = (requestId: string, triggerSource: 'background_cruise' | 'learner_active', budgetUsd: number) =>
    runBoundedClassroomPrep({
      topic: '主动备课', minutes: 15, basisDigest: requestId,
      catalog: [{ id: teachOnlyId, rev: 1, kind: 'textbook_page', title: '仅教学备课材料' }],
    }, {
      db, triggerSource, provider: localProvider, budgetUsd, allowedFacts: teachOnlyMap, maySend: () => true, requestId,
    });
  fetchSpy.mockClear();
  const bgSkipped = await runPrep('wc1-prep-bg', 'background_cruise', 0.1);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect([bgSkipped.status, bgSkipped.purpose, bgSkipped.reason])
    .toEqual(['skipped', 'background-research', 'no_authorized_subjects']);

  modelReplies(
    toolCallMsg('prep-1', 'inspect_background_evidence', { id: teachOnlyId }),
    assistantJson({
      shouldAct: true, verifiedEvidenceIds: [teachOnlyId],
      blocks: [
        { id: 'b1', kind: 'explanation', title: '直觉', markdown: '核心讲解' },
        { id: 'b2', kind: 'question', title: '自测', snapshot: { kind: 'rubric', prompt: '请推导' } },
      ],
    }),
  );
  const activeRes = await runPrep('wc1-prep-active', 'learner_active', 0);
  expect([activeRes.status, activeRes.purpose, activeRes.openedEvidence.map(o => o.id), activeRes.output?.shouldAct])
    .toEqual(['prepared', 'teaching', [teachOnlyId], true]);

  fetchSpy.mockClear();
  const cloud = mockProviderSettings({ baseUrl: 'https://cloud.example.test/v1', apiKey: 'sk-test', model: 'gpt-x' });
  const writeTool: ToolSpec = {
    name: 'save_page', access: 'serial', discoverable: false, label: 'w', description: 'w',
    parameters: { type: 'object', properties: {} }, execute: async () => ({ content: '{}' }),
  };
  const parentBudget = createRemainingMicroBudget(0.1, openFacultyBudget(db, 0.5).reserve);
  const subCtx = (provider = cloud, depth = 0, parentTools: ToolSpec[] = [sandbox, writeTool]) => ({
    depth, parentTools, parentBudget, provider,
    routeId: provider === localProvider ? 'default' : provider.activeProviderId, authorize: async () => {},
  });
  await expect(runRestrictedResearchSubagent(
    { task: 'nested', maxMicros: 10_000 }, subCtx(localProvider, 1, [sandbox]),
  )).rejects.toMatchObject({ responseCode: 'subagent_depth_exceeded' });

  vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', '{}');
  try {
    await expect(runRestrictedResearchSubagent({ task: 'unpriced', maxMicros: 50_000 }, subCtx()))
      .rejects.toThrow(/模型价格/);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', JSON.stringify({
      [cloud.activeProviderId]: { model: cloud.model, inputPerMillion: 10, outputPerMillion: 20 },
    }));
    const verified = () => assistantJson(
      { verdict: 'verified', verifiedEvidenceIds: [bgPageId] }, { prompt_tokens: 100, completion_tokens: 50 },
    );
    modelReplies(verified(), verified());
    const beforeMicros = parentBudget.remainingMicros();
    const out = await runRestrictedResearchSubagent(
      { task: 'verify formula', maxMicros: 999_999_999, maxTokens: 512 }, subCtx(),
    );
    expect([out.allowedTools, out.spentMicros, parentBudget.remainingMicros()])
      .toEqual([['run_sandbox'], 2_000, beforeMicros - 2_000]);

    const rootB = createRemainingMicroBudget(0.1);
    const childB = rootB.childScope(50_000);
    const grandB = childB.childScope(30_000);
    const childT = childB.createTransport({ routeId: cloud.activeProviderId, authorize: async () => {} });
    const reqUrl = `${cloud.baseUrl}/chat/completions`;
    const body = (extra = {}) => JSON.stringify({
      model: cloud.model, messages: [{ role: 'user', content: 'hi' }], ...extra,
    });
    await expect(childT(reqUrl, body(), cloud.apiKey, 'c4-default-max', {}, cloud)).rejects.toThrow(/剩余支出/);
    await childT(reqUrl, body({ max_tokens: 1000 }), cloud.apiKey, 'c4-nested-spend', {}, cloud);
    expect(grandB.remainingMicros()).toBe(Math.min(30_000, childB.remainingMicros()));
  } finally { vi.unstubAllEnvs(); }
  fetchSpy.mockClear();

  const [claimId, longPageId, holdC0] = mapIds(['restricted-claim', 'long-page', 'hold-c0'], k => id('c1', k));
  await seedStudioFacts(db, [
    [claimId, 'companion.claim', { text: '隐私声明' }, BG],
    tbRow(longPageId, '长文档', 'A'.repeat(2000), {}, BG),
  ]);
  const extraSnaps = await readSnaps(db, [claimId, longPageId]);
  const failClosedTool = createBoundedResearchToolset({
    db, triggerSource: 'background_cruise', provider: localProvider, budgetUsd: 0.1,
    allowedFacts: new Map([[bgPageId, snaps.get(bgPageId)!]]),
    maySend: undefined as never, requestId: 'wc1-s4', expectedWatermark: '999',
  });
  const tightRead = createBoundedEvidenceReadTool({
    db, purpose: 'background-research', allowedFacts: extraSnaps, maySend: () => true,
    authorize: async () => {}, maxTotalChars: 500,
  });
  expect([
    toolJson(await failClosedTool.evidenceRead.execute({ id: bgPageId }, toolCtx(1))).ok,
    toolJson(await failClosedTool.subagent.execute({ task: 'check stale watermark' }, toolCtx(2))).ok,
    toolJson(await tightRead.execute({ id: claimId }, toolCtx(1))).ok,
    toolJson(await tightRead.execute({ id: longPageId, length: 300 }, toolCtx(2))).ok,
    toolJson(await tightRead.execute({ id: longPageId, start: 400, length: 300 }, toolCtx(3))).ok,
  ]).toEqual([false, false, false, true, false]);

  await seedStudioFacts(db, [holdSeed(holdC0, cIds[0]!)]);
  const heldSkipped = await runMaint('wc1-held-c5', new Map([[cIds[0]!, snaps.get(cIds[0]!)!]]));
  await mutateFactAccess(db, holdC0, { retract: true });
  const care = openCarePause(db, companion);
  await care.pause('wc1-pause');
  const paused = await runMaint('wc1-paused');
  await care.resume();
  await mutateFactAccess(db, bgPageId, { bumpEpoch: true });
  const revoked = await runMaint('wc1-revoked');
  expect([
    [heldSkipped.status, heldSkipped.reason], [paused.status, paused.reason], [revoked.status, revoked.reason],
  ]).toEqual([['skipped', 'no_authorized_subjects'], ['skipped', 'care_paused'], ['skipped', 'basis_stale']]);
  expect(fetchSpy).not.toHaveBeenCalled();
});

studioPgTest('Wave C2: 显式分页发现、去 0.72 语义整理、四组输出 L1/L2 与防静默重做', async db => {
  const host = studioHost(db);
  const hooks = createStudioCommandHooks();
  const [content, companion] = await loadStudioTestModules('content', 'companion');
  const [
    srcMat, pRich, pPriv, qUnattr, cLhop1, cLhop2, cPos, cNeg, cSticky, cLearner, cHeld, holdC,
    rebId, mPitfall, eWrong, proofExplains,
  ] = mapIds([
    'srcMat', 'pRich', 'pPriv', 'qUnattr', 'cLhop1', 'cLhop2', 'cPos', 'cNeg', 'cSticky', 'cLearner', 'cHeld', 'holdC',
    'rebId', 'mPitfall', 'eWrong', 'proofExplains',
  ], k => id('c2', k));
  const extraPageConcepts = Array.from({ length: 6 }, (_, i) => id('c2', `extra-c-${i}`));
  const equivalents = [[cLhop1, '洛必达法则', 'math'], [cLhop2, "L'Hôpital求极限法", 'math']] as const;
  const opposites = [[cPos, '正反馈调节机制', 'bio'], [cNeg, '负反馈调节机制', 'bio']] as const;
  const cRow = (fid: FactId, title: string, discipline: string, opts: { author?: string; sticky?: boolean } = {}):
    StudioFactSeed => [
      fid, 'content.asset', conceptAsset(title, { aliases: [], merged_into: null, discipline }), TEACH, opts,
    ];
  await seedStudioFacts(db, [
    [srcMat, 'activity.textMaterial', { title: '微积分第3章讲义', text: '洛必达定理原件' }, TEACH],
    [pRich, 'content.textbookPage', {
      title: '洛必达孤页', tags: ['studio:companion-generated'],
      basis: [{ id: srcMat, rev: 1, epoch: '0', type: 'activity.textMaterial' }],
      blocks: [
        { id: 'b1', parentId: null, body: { kind: 'formula', latex: '\\lim_{x\\to 0}\\frac{\\sin x}{x}=1' } },
        { id: 'b2', parentId: null, body: { kind: 'table', rows: [['型', '法'], ['0/0', '求导']] } },
        { id: 'b3', parentId: null, body: { kind: 'list', order: 'bullet' } },
        { id: 'b3a', parentId: 'b3', body: { kind: 'text', text: '先验型，再求导' } },
        {
          id: 'b4', parentId: null, body: {
            kind: 'reference', role: 'citation', target: {
              fact: { learner: studioLearner, id: srcMat, rev: 1 },
              type: 'activity.textMaterial', anchor: { kind: 'whole' },
            },
          },
        },
        { id: 'b5', parentId: null, body: { kind: 'mkx', source: '<Card>极限图示</Card>', fallback: '极限图示' } },
      ],
    }, TEACH, { author: 'companion' }],
    tbRow(pPriv, '仅存储孤页', '私密', {}, STORE),
    [qUnattr, 'content.asset', simpleQuestionAsset('未归因错题', '求极限'), TEACH],
    ...[...equivalents, ...opposites].map(([fid, title, discipline]) =>
      cRow(fid, title, discipline, { author: 'companion' })),
    cRow(cSticky, '置顶核心概念', 'math', { sticky: true }),
    cRow(cLearner, '本人原创概念', 'math', { author: 'learner' }),
    cRow(cHeld, '暂缓保护概念', 'math', { author: 'companion' }),
    holdSeed(holdC, cHeld),
    ...extraPageConcepts.map((cid, i) => cRow(cid, `分页概念${i}`, 'math', { author: 'companion' })),
    [rebId, 'learner.cognitiveRebuttal', { conceptId: cLhop1, note: '忘记检验0/0型' }, TEACH],
    [mPitfall, 'learner.misconceptionPattern', {
      conceptId: cLhop1, patternKey: 'skip-indeterminate-check', mergedIntoId: null, withdrawn: false,
      sourceRefs: [{ ...use(rebId), origin: 'learner.cognitiveRebuttal', itemId: 'item-1' }],
    }, TEACH],
    [proofExplains, 'content.knowledgeEdgeEvidence', {
      method: 'trusted_source',
      edge: knowledgeEdge('explains', 'chapter', pRich, 'concept', extraPageConcepts[0]!, { scope: '孤页挂接讲解概念' }),
    }, TEACH, { author: 'companion' }],
    [eWrong, 'content.knowledgeEdge', knowledgeEdge(
      'related_to', 'concept', cPos, 'concept', cNeg, { scope: '误建关联' },
    ), TEACH],
  ]);

  const sizes = [2, 3, 2, 1, 16];
  const visitedEntities = new Set<FactId>();
  const allOrphans = [];
  const allUnattr = [];
  let cursor: DiscoveryCursor | undefined;
  let pages = 0;
  for (;;) {
    const page = await host.snapshot(tx => discoverSemanticGardeningPage(tx, {
      purpose: 'teaching', pageSize: sizes[Math.min(pages, sizes.length - 1)]!, ...(cursor ? { cursor } : {}),
    }));
    pages += 1;
    allOrphans.push(...page.orphanTextbookPages);
    allUnattr.push(...page.unattributedQuestions);
    for (const cl of page.candidateClusters) for (const eid of cl.entityIds) visitedEntities.add(eid);
    if (!page.hasMore || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
  expect(pages).toBeGreaterThanOrEqual(4);
  for (const cid of [...extraPageConcepts, cLhop1, cLhop2, cPos, cNeg, cSticky, cLearner]) {
    expect(visitedEntities.has(cid)).toBe(true);
  }
  const orphanIds = allOrphans.map(p => p.pageId);
  expect([
    visitedEntities.has(cHeld), orphanIds.includes(pRich), orphanIds.includes(pPriv),
    extractRichBlockKinds({ blocks: [{ body: { kind: 'mkx', fallback: '图' } }] }),
    allOrphans.find(p => p.pageId === pRich)?.richKinds, allUnattr.find(q => q.questionId === qUnattr),
  ]).toMatchObject([
    false, true, false, ['mkx'],
    expect.arrayContaining(['formula', 'table', 'list', 'citation', 'mkx']), { unclustered: true },
  ]);

  const plan = buildKbGardeningPlan({
    nowIso: '2027-06-06T00:00:00Z', requiredPurpose: 'teaching',
    entities: [...opposites, ...equivalents].map(([eid, canonicalName, discipline]) => ({
      id: eid, kind: 'concept' as const, canonicalName, discipline, purpose: [...TEACH],
    })),
    semanticDuplicates: [
      { leftId: cLhop1, rightId: cLhop2, verdict: 'equivalent', rationale: '同一微积分求极限法则', evidenceIds: [pRich] },
      { leftId: cPos, rightId: cNeg, verdict: 'opposite', rationale: '正负反馈方向相反', evidenceIds: [cPos, cNeg] },
    ],
  });
  expect([plan.green, plan.yellow]).toMatchObject([
    [], [{ proposalKind: 'merge_duplicate_concepts', detail: { keepEntityId: cLhop1, mergeEntityId: cLhop2 } }],
  ]);

  type Cand = Parameters<typeof applySemanticGardeningBatch>[3]['candidates'][number];
  const cand = (
    proposalKey: string, family: Cand['family'], targetId: FactId, rationale: string,
    extra: Partial<Cand> = {},
  ): Cand => ({ proposalKey, family, targetId, targetRev: 1, rationale, evidenceIds: [pRich], ...extra });
  const candidates: Cand[] = [
    cand('fam1-alias', 'concept_alias_merge', cLhop1, '补录标准别名', { alias: 'L-Hopital', reversibleDraft: true }),
    cand('fam1-merge', 'concept_alias_merge', cLhop2, '语义合并同一法则', { secondaryId: cLhop1, isSemanticMerge: true }),
    cand('fam1-sticky-spoof', 'concept_alias_merge', cSticky, '伪造非置顶合出', {
      secondaryId: cLhop1, isSemanticMerge: true, targetSticky: false,
    }),
    cand('fam1-learner-spoof', 'concept_alias_merge', cLearner, '本人原创不可静默改写', {
      alias: 'AI-Override', targetLearnerAuthored: false, reversibleDraft: true,
    }),
    cand('fam1-held-skip', 'concept_alias_merge', cHeld, '暂缓不可动', { alias: 'Held-Alias', reversibleDraft: true }),
    cand('fam2-q-misc', 'question_misconception_link', qUnattr, '错题归因到洛必达法则', {
      secondaryId: cLhop1, edgeKind: 'targets_concept', evidenceIds: [mPitfall], reversibleDraft: true,
    }),
    cand('fam3-orphan-explains', 'orphan_page_explains', pRich, '孤页挂接讲解概念', {
      secondaryId: extraPageConcepts[0]!, edgeKind: 'explains', evidenceIds: [proofExplains], reversibleDraft: true,
    }),
    cand('fam4-withdraw-wrong-edge', 'withdraw_erroneous_edge', eWrong, '正负反馈误边应撤回', {
      mutatesExistingEdge: true, evidenceIds: [cPos, cNeg], reversibleDraft: true,
    }),
  ];
  const runBatch = (requestPrefix: string, batchCands: Cand[], maySend?: () => boolean) =>
    applySemanticGardeningBatch(db, [content, companion], hooks, {
      purpose: 'teaching', candidates: batchCands, requestPrefix, maySend: maySend as never,
    });
  const deniedBatch = await runBatch('wc2-denied', [candidates[0]!]);
  const batch1 = await runBatch('wc2-r1', candidates, () => true);
  const statusOf = (key: string) => batch1.receipts.find(r => r.proposalKey === key)?.status;
  const l1Receipts = batch1.receipts.filter(r => r.status === 'applied_l1');
  expect([
    deniedBatch.appliedL1Count, deniedBatch.proposedL2Count,
    batch1.appliedL1Count, batch1.proposedL2Count, batch1.blockedRedCount,
    statusOf('fam1-sticky-spoof'), statusOf('fam1-learner-spoof'),
    statusOf('fam1-held-skip'), statusOf('fam2-q-misc'),
    l1Receipts.every(r => Boolean(r.undoToken && r.wroteId)),
  ]).toEqual([0, 0, 2, 4, 1, 'blocked_red', 'proposed_l2', undefined, 'proposed_l2', true]);
  expect((await host.snapshot(tx => listPendingProposals(tx, 32))).rows.length).toBeGreaterThanOrEqual(4);
  const edgeReadback = await host.snapshot(tx => listLiveFactRows(tx, {
    ids: l1Receipts.filter(r => r.family !== 'concept_alias_merge').map(r => r.wroteId!),
  }));
  expect(edgeReadback.map(r => (r.data as { kind?: string }).kind)).toEqual(['explains']);

  const aliasToken = l1Receipts.find(r => r.proposalKey === 'fam1-alias')!.undoToken!;
  const edgeReceipt = l1Receipts.find(r => r.proposalKey === 'fam3-orphan-explains')!;
  const undo = (undoToken: string, requestId: string, reason: string) =>
    undoSemanticGardeningAction(db, [content, companion], hooks, { undoToken, requestId, reason });
  expect([
    (await undo(aliasToken, 'wc2-undo-alias', '学习者撤回别名')).undone,
    (await undo(aliasToken, 'wc2-undo-alias-repeat-different-req', '重复撤回')).undone,
    (await undo(edgeReceipt.undoToken!, 'wc2-undo-edge', '撤回已核验草稿边')).undone,
    ((await host.snapshot(tx => listLiveFactRows(tx, { ids: [cLhop1] })))[0]?.data as { aliases?: string[] }).aliases,
    await host.snapshot(tx => listLiveFactRows(tx, { ids: [edgeReceipt.wroteId!] })),
  ]).toEqual([true, true, true, [], []]);

  await recordSemanticGardeningSuppression(db, {
    status: 'rejected', proposalKey: 'fam3-orphan-explains',
    revKey: `orphan_page_explains:${pRich}@1`, reason: '学习者拒绝',
  });
  const batch2 = await runBatch('wc2-r2', [
    candidates[0]!, candidates[1]!, candidates[6]!, candidates[7]!,
    { ...candidates[5]!, proposalKey: 'fam2-q-misc-new-key' },
  ], () => true);
  expect([
    batch2.appliedL1Count, batch2.proposedL2Count, batch2.suppressedCount,
    batch2.receipts.every(r => r.historicalRefs.length > 0),
  ]).toEqual([0, 0, 5, true]);
});

studioPgTest('Wave C2: 六类 inquiryBacklog 全通路消费、自由探索好奇心隔离与零空单', async db => {
  const host = studioHost(db);
  const hooks = createStudioCommandHooks();
  const [companion] = await loadStudioTestModules('companion');
  const [cFail, mFail, examSpec, schoolRub, officialRub, pConflict, qNote, cOrphan, cExplore, curSecret] = mapIds([
    'cFail', 'mFail', 'examSpec', 'schoolRub', 'officialRub', 'pConflict', 'qNote', 'cOrphan', 'cExplore', 'curSecret',
  ], k => id('c2q', k));
  const inqs = [
    ['inq-1-fail', 'investigate_repeatedly_failing_concept', [cFail], '电磁感应连续错题'],
    ['inq-2-exam', 'reverify_stale_exam_spec', [examSpec], '考纲超过一年待复验'],
    ['inq-3-rubric', 'reconcile_school_vs_official_rubric', [schoolRub, officialRub], '核对校内与官方口径'],
    ['inq-4-conflict', 'resolve_textbook_contradiction', [pConflict], '教材与笔记存在符号矛盾'],
    ['inq-5-orphan', 'revive_orphaned_knowledge', [cOrphan], '孤立概念无关联边'],
    ['inq-6-explore', 'free_exploration', [cExplore], '跨章节联系探索'],
  ] as const;
  await seedStudioFacts(db, [
    [cFail, 'content.asset', conceptAsset('电磁感应'), BG],
    ...['a', 'b', 'c'].map(key => [
      id('man82-note', key), 'activity.organizerNote', { source: { id: cFail }, markdown: key }, BG,
    ] as const),
    [mFail, 'learner.misconception', { conceptId: cFail, patternKey: 'lenz-sign', rule: '楞次定律方向反判' }, BG],
    [examSpec, 'activity.textMaterial', { title: '2026物理考纲', text: '旧考纲' }, BG],
    [schoolRub, 'content.localRubricOverlay', { disciplineId: 'physics', rule: '校内步骤分扣2分' }, BG],
    [officialRub, 'activity.textMaterial', { title: '官方评分口径', text: '官方允许等价写法' }, BG],
    tbRow(pConflict, '热力学教材页', '热力学第一定律', {}, BG),
    [qNote, blackboardEntryType, {
      kind: 'question', summary: '符号约定冲突', refs: [{ id: pConflict, rev: 1 }],
      ownerRunId: 'seed', entryVersion: 1,
    }, BG],
    [cOrphan, 'content.asset', conceptAsset('孤立概念'), BG],
    [cExplore, 'content.asset', conceptAsset('开放探索概念'), BG],
    [curSecret, 'learner.openQuestion', {
      question: '私密好奇心灵感', notes: '绝不可入探索', createdAt: '2027-06-01T00:00:00Z',
    }, ['curiosity']],
    ...inqs.map(([dedupKey, kind, subjectIds, rationale]): StudioFactSeed => [
      id('c2q-inq', dedupKey), inquiryBacklogEntryType, {
        dedupKey, kind, subjectIds: [...subjectIds], rationale,
        suggestedSmallBudget: 0.2, attempts: 0, status: 'queued', inquiryVersion: 1,
      }, BG,
    ]),
  ]);

  const jobs = openDurableJobs(db, {
    learner: studioLearner,
    handlers: {
      faculty_classroom_prep: {
        lane: 'bg-staff-speculative', run: async () => ({}),
        prepare: async raw => {
          const input = readScheduledPrep(raw);
          return { requestId: String(input.requestId), input };
        },
      },
      faculty_child: { lane: 'bg-staff-speculative', run: async () => ({}) },
    },
  });

  const modelSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    assistantJson({ decisions: [], inquiryProposals: [], skipReason: '交给议程消费通路' }));
  try {
    const orchestrator = openFacultyOrchestrator({
      db, modules: [companion], jobs, hooks, now: () => now, cruiseBudgetUsd: 1,
      isResearchEnabled: async () => true, loadProvider: async () => mockProviderSettings({ apiKey: '' }),
    });
    expect((await orchestrator.advance({ orchestratorRef: id('c2q', 'orch') }, new AbortController().signal)).status)
      .toBe('advanced');
  } finally { modelSpy.mockRestore(); }

  const emitBg = (tx: DbTransaction, type: string, input: unknown, requestId: string) =>
    host.boundHandler([companion], hooks, tx)({
      actor: 'companion', purpose: 'background-research', type, input: input as never, requestId,
    });
  const runConsume = (opts: Partial<Parameters<typeof consumeInquiryBacklog>[0]> & { cruiseKey: string }) =>
    consumeInquiryBacklog({
      db, jobs, dismissedKeys: [], allowLlmDispatch: true, maintenanceUsd: 0.5, explorationUsd: 0.5,
      zeroCostOnly: true, nowMs: now, signal: new AbortController().signal, emit: emitBg, entries: [], ...opts,
    });
  const directCuriosity = await runConsume({
    cruiseKey: 'wc2-curiosity',
    entries: [{
      dedupKey: 'inq-curiosity-forbidden', kind: 'free_exploration', subjectIds: [curSecret], rationale: '私密探索',
    }],
  });
  expect([directCuriosity.handedOffJobs, directCuriosity.records]).toMatchObject([0, [{
    dedupKey: 'inq-curiosity-forbidden', kind: 'free_exploration', outcome: 'rejected',
    reason: 'curiosity_isolated', witnesses: [],
  }]]);
  expectNoLeaks(directCuriosity, ['私密好奇心灵感']);

  const receipts = await host.snapshot(tx => listInquiryConsumptionReceipts(tx, 32));
  const byKind = new Map(receipts.map(r => [`${r.kind}:${r.dedupKey}`, r]));
  for (const [key, kind] of inqs) {
    const rec = byKind.get(`${kind}:${key}`);
    expect([rec?.outcome, (rec?.witnesses.length ?? 0) > 0])
      .toEqual([kind === 'free_exploration' ? 'completed' : 'handed_off', true]);
  }

  const dispatched = await jobs.list();
  // MAN-82 同一份反复出错议题只能交接一次备课。
  expect(dispatched.filter(job => job.kind === 'faculty_classroom_prep' && job.input?.conceptId === cFail)).toHaveLength(1);
  const beforeS8 = new Set(dispatched.map(job => job.id));
  const s8Res = await runConsume({
    cruiseKey: 'wc2-s8-budget', maintenanceUsd: 0.35, explorationUsd: 0, zeroCostOnly: false,
    entries: Array.from({ length: 4 }, (_, i) => ({
      dedupKey: `s8-budget-${i}`, kind: 'investigate_repeatedly_failing_concept' as const,
      subjectIds: [cFail], rationale: `预算递减检验${i}`, suggestedSmallBudget: 0.2,
    })),
  });
  const added = (await jobs.list()).filter(job => !beforeS8.has(job.id));
  const reserved = added.reduce((s, job) => s + Number(job.input?.budgetUsd), 0);
  expect([s8Res.handedOffJobs, added.length, reserved]).toEqual([2, 2, 0.35]);

  const emptyRes = await runConsume({ cruiseKey: 'wc2-empty', emit: async () => ({}) });
  expect([emptyRes.records.length, emptyRes.handedOffJobs]).toEqual([0, 0]);
  const pending = await jobs.list();
  expect(pending).toHaveLength(beforeS8.size + 2);
  const child = pending.find(job => job.input?.livingMineKind === 'emergency_card');
  expect(child?.input).toMatchObject({ targetArtifactId: cFail, needsBlindReview: true });
  for (let i = 0; i < 21; i++) await jobs.start('faculty_child', { requestId: String(i) });
  expect(await schedule_agent_job.enqueueOnce(db, jobs, 'faculty_child', { requestId: child!.requestId })).toBe(0);
  const reopen = (source: 'maintenance' | 'child') => host.snapshot(async tx => {
    const purpose = source === 'child' ? 'background-research' : 'teaching';
    const { snapshots } = await loadFlowDirectorySnapshot(tx, { purpose, directory: 'livingMine' });
    return (await livingMineTasks(tx, snapshots, purpose, new Set(), source)).card?.candidate.targetId;
  });
  expect([await reopen('maintenance'), await reopen('child')]).toEqual([undefined, cFail]);
  jobs.stop();
});

studioPgTest('Wave C3: 四类新增 Offering 呈递全生命周期与草稿/盲审/待审/过期/失权拦截', async db => {
  const host = studioHost(db);
  const hooks = createStudioCommandHooks();
  const mods = await loadStudioTestModules('activity', 'companion', 'content', 'plan');
  const [comp, store] = [
    studioTestCommands(db, mods, 'wc3-comp', 'teaching'), studioTestCommands(db, mods, 'wc3-store', 'storage'),
  ];
  const dev = { online: true, supports: ['reminder', 'evidence', 'compare', 'mkx', 'transcript', 'paper'] as const };
  const [
    goalId, srcConcept, approvedTb, cardId, clsId, surgeryId, draftBbId, draftTbId, failReviewTbId,
    fallbackClsId, pendingTbId, storageCardId, holdId, unreviewedAiTb, noRevPassTb, realReviewedTb, realSrc,
  ] = mapIds([
    'g', 'src', 'appTb', 'card', 'cls', 'surg', 'drBb', 'drTb', 'failTb', 'fbCls', 'pendTb', 'stCard', 'hold',
    'unreviewed-ai-tb', 'no-rev-pass-tb', 'real-reviewed-tb', 'real-src-mat',
  ], k => id('c3', k));
  const srcBasis = [{ id: srcConcept, rev: 1, epoch: '0', type: 'content.asset' }];
  const clsRow = (
    fid: FactId, topic: string, sess: string, turn: string, stepTitle: string, handout: object, extra = {},
  ): StudioFactSeed => [fid, 'activity.classroom', {
    version: 2, topic, minutes: 15, status: 'active', sessionId: id('c3', sess), lastTurnId: id('c3', turn),
    steps: [{ id: 's1', title: stepTitle, status: 'pending' }], plans: [], handout, ...extra,
  }, TEACH];
  const generatedPage = { tags: ['studio:companion-generated'], updatedAt, basis: srcBasis };
  await lockedWrite(db, async (tx, tick) => {
    const brEffect = (owner: string, stepKey: string, input: JsonObject, verdict: 'pass' | 'rework') =>
      recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: stableId(owner), stepKey, label: 'faculty-blind-review-v1', input,
        result: { value: { output: { verdict, findings: verdict === 'rework' ? [{ severity: 'blocker' }] : [] } } },
      });
    await seedFactRows(tx, tick, [
      [goalId, 'activity.studyGoal', { text: '物理期中', status: 'active' }, STORE],
      [srcConcept, 'content.asset', conceptAsset('动量守恒'), TEACH],
      tbRow(approvedTb, '动量守恒新讲', '系统合外力为零时动量守恒', {
        ...generatedPage, tags: [...generatedPage.tags, 'requires_blind_review'],
      }),
      tbRow(cardId, '动量考前急救卡', '3分钟检查：先画受力再定系统', {
        tags: ['kb-gardening-emergency-card'], updatedAt, basis: srcBasis,
      }),
      clsRow(clsId, '动量碰撞微课', 'sess', 'turn', '直觉', {
        version: 2, rev: 1, source: 'model', preparedByJobId: 'job-wc3',
        blocks: [
          { id: 's1', kind: 'explanation', title: '直觉', status: 'unpresented', markdown: '内力不改总动量' },
          {
            id: 's2', kind: 'question', title: '小测', status: 'unpresented',
            questionRef: { id: id('c3', 'q-inline'), rev: 1, source: 'inline' },
            snapshot: { kind: 'rubric', prompt: '判断系统动量是否守恒' },
            gradingKey: { expected: '保密判据不可泄漏' },
          },
        ],
      }, { conceptIds: [srcConcept], prepRationale: '高频错题补课' }),
      [surgeryId, blackboardEntryType, {
        kind: 'finding', summary: '安静概念手术预案：动量守恒',
        detail: '用反例辨析外力冲量与系统内力，纠正动量与动能混淆。',
        refs: [{ id: srcConcept, rev: 1 }], ownerRunId: 'wc3-run', entryVersion: 1,
      }, TEACH],
      [draftBbId, blackboardEntryType, {
        kind: 'question', summary: '草稿待审', draft: { pageId: approvedTb, input: { title: '草稿' } },
        refs: [{ id: srcConcept, rev: 1 }], ownerRunId: 'wc3-run', entryVersion: 1,
      }, TEACH],
      tbRow(draftTbId, '草稿教材', '草稿正文', { tags: ['status:draft'] }),
      tbRow(failReviewTbId, '未过盲审教材', '未过盲审正文', { tags: ['studio:companion-generated'] }),
      clsRow(fallbackClsId, '降级课堂', 'sess2', 'turn2', '降级', {
        version: 2, rev: 1, source: 'fallback',
        blocks: [{ id: 's1', kind: 'explanation', title: '降级', status: 'unpresented', markdown: '默认模板' }],
      }),
      tbRow(pendingTbId, '待审教材', '等待本人确认'),
      tbRow(storageCardId, '仅存储急救卡', '未授权教学', { tags: ['kb-gardening-emergency-card'] }, STORE),
      [realSrc, 'activity.textMaterial', { title: '牛顿力学原件', text: '合外力等于动量变化率，用于真实盲审。' }, BG],
      tbRow(unreviewedAiTb, '未盲审AI教材', '无盲审记录的 AI 教材', generatedPage),
      tbRow(noRevPassTb, '缺失rev盲审教材', '旧格式无 targetRev 盲审', generatedPage),
    ]);
    await brEffect('wc3-br', 'pass-appTb', { targetArtifactId: approvedTb, targetRev: 1 }, 'pass');
    await brEffect('wc3-br', 'rework-failTb', { targetArtifactId: failReviewTbId, targetRev: 1 }, 'rework');
    await brEffect('wc3-br', 'pass-no-rev', { targetArtifactId: noRevPassTb }, 'pass');
    for (let i = 0; i < 35; i += 1) {
      await brEffect('wc3-decoy', `decoy-${i}`, { targetArtifactId: id('c3', `decoy-art-${i}`), targetRev: 1 }, 'pass');
    }
  });
  await comp.sendAs('content.reviseTextbookPage', 'pend-prop', {
    id: pendingTbId, expectedRev: 1, clientEditSeq: 1,
    edits: [{ kind: 'rewrite', blockId: 'b1', body: { kind: 'text', text: '待审改稿' } }],
  }, 'companion');

  const [, compMod, contentMod] = mods;
  const brCfg = openStudioTestConfig('wc3-br-cfg-');
  writeAuthorizedRoute(brCfg, {
    name: '本地盲审', baseUrl: 'http://127.0.0.1:9/v1', apiKey: '', model: 'local-br',
    reasoningEffort: 'low', credentialRevision: 'rev-1',
  }, 'ws-br-1');
  const reviewFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => assistantJson({
    verdict: 'pass', summary: '结构清晰', findings: [],
    checkedSources: [{ id: realSrc, quote: '合外力等于动量变化率' }],
  }));
  try {
    const artifacts = openFacultyArtifacts(db, contentMod!, compMod!, hooks, async () => true);
    const verdict = await artifacts.reviewChildArtifact(
      {
        goal: '动量新讲', scopeKey: `textbook_page:${realReviewedTb}`,
        cruiseKey: 'wc3-br-real', budgetUsd: 0, zeroCostOnly: true,
      },
      {
        id: realReviewedTb,
        input: {
          page: tbPage('实测盲审教材', '合外力冲量等于动量增量。', {
            tags: ['studio:companion-generated'],
            basis: [{ id: realSrc, rev: 1, epoch: '0', type: 'activity.textMaterial' }],
          }),
        },
      },
      { runId: 'wc3-real-br-run', signal: new AbortController().signal },
    );
    expect(verdict.verdict).toBe('pass');
  } finally { reviewFetch.mockRestore(); brCfg.close(); }

  const brEffects = await host.snapshot(tx => listEffectRows(tx, {
    label: 'faculty-blind-review-v1', state: 'done', order: 'started_desc', limit: 5,
  }));
  expect(brEffects.some(r => {
    const val = (r.result as { value?: Record<string, unknown> } | null)?.value;
    return val?.targetArtifactId === realReviewedTb && val?.targetRev === 1;
  })).toBe(true);
  for (const [artId, rev, tags, expected] of [
    [realReviewedTb, 1, ['studio:companion-generated'], true],
    [realReviewedTb, 2, ['studio:companion-generated'], false],
    [unreviewedAiTb, 1, ['studio:companion-generated'], false],
    [noRevPassTb, 1, ['studio:companion-generated'], false],
    [approvedTb, 1, ['studio:companion-generated', 'requires_blind_review'], true],
  ] as const) {
    expect(await host.snapshot(tx => verifyBlindReviewCleared(tx, artId, rev, { tags: [...tags] }))).toBe(expected);
  }

  const svc = openOfferingArtifacts(db, { probeAudio: async () => ({ ready: false }) });
  for (const badId of [
    draftBbId, draftTbId, failReviewTbId, fallbackClsId, pendingTbId, storageCardId, unreviewedAiTb, noRevPassTb,
  ]) expect(await svc.composeDraft({ target: badId, anchor: 'inline', now })).toBeUndefined();

  const known = new Set<string>([approvedTb, cardId, clsId, surgeryId]);
  const [inspectTool, manageTool] = offeringTools(db, {
    run: 'wc3-tool-run', background: false, known: k => known.has(k), maySend: () => true,
    authorize: async () => {}, track: () => {},
  });
  const inspTb = toolJson(await inspectTool!.execute({ target: approvedTb }, toolCtx(1)));
  expect([
    inspTb,
    toolJson(await manageTool!.execute({
      op: 'upsert', target: approvedTb, intent: 'resume', expectedRev: 0,
      basis: inspTb.data.basis, anchor: 'focus', hours: 24,
    }, toolCtx(2))),
  ]).toMatchObject([
    { ok: true, data: { target: approvedTb, intent: 'resume', expectedRev: 0 } },
    { ok: true, data: { op: 'upsert', revision: 1 } },
  ]);

  const holdSpy = vi.spyOn(memoryHolds, 'listMemoryHolds');
  const registered: { id: FactId; role: string; artifactClass: string }[] = [];
  try {
    const preloadedHeld = new Set<string>();
    for (const [target, role, artifactClass] of [
      [cardId, 'emergency_card', 'emergency_card'],
      [clsId, 'classroom', 'prepared_classroom'],
      [surgeryId, 'surgery_plan', 'conceptual_surgery_plan'],
    ] as const) {
      const reg = await host.lockedTx(tx => registerPreparedOffering(db, tx, mods, hooks, {
        target, anchor: 'inline', hours: 24, source: 'faculty', now, held: preloadedHeld,
        requestKey: `wc3-reg-${target}`,
      }));
      expect(reg.status).toBe('registered');
      if (reg.status === 'registered') registered.push({ id: reg.id, role, artifactClass });
    }
    expect(holdSpy).not.toHaveBeenCalled();
  } finally { holdSpy.mockRestore(); }

  const liveCount = () => host.snapshot(tx => listLiveFactRows(tx, { limit: 200 })).then(r => r.length);
  const factCountBeforeView = await liveCount();
  for (const item of registered) {
    const view = (await svc.resolveOffering(item.id, { now, device: dev, manual: true }))!;
    expect(view.view.entries[0]).toMatchObject({ role: item.role, artifactClass: item.artifactClass });
    expectNoLeaks(view, ['保密判据不可泄漏']);
    if (item.role === 'classroom') expect(view.actions.some(a => a.kind === 'classroom')).toBe(true);
  }
  expect(await liveCount()).toBe(factCountBeforeView);

  const leaseId = id('c3', 'lease-card');
  const cardOff = registered[0]!;
  for (const [key, action, at, dg] of [
    ['act-c', 'claim', now, 'dg1'], ['act-v', 'visible', now + 1000, 'dg2'],
  ] as const) {
    await store.send(recordSurfaceActivity, `${action}-card`, {
      id: id('c3', key), data: {
        action, at, digest: id('c3', dg), watermark: '0', surface: 'today', id: cardOff.id,
        revision: 1, planRevision: id('c3', 'pr1'), leaseId, until: now + 60_000, reservation: true,
      },
    });
  }
  const report = await host.snapshot(tx => reconcileSurfaceOfferings(tx, { now: now + 2000 }));
  const inspWithdraw = toolJson(await inspectTool!.execute({ target: approvedTb }, toolCtx(3)));
  expect([
    report.denominators.confirmedVisibleExposures, report.invariants.allZero,
    toolJson(await manageTool!.execute({
      op: 'withdraw', target: approvedTb, intent: 'resume', expectedRev: 1, basis: inspWithdraw.data.basis,
    }, toolCtx(4))),
  ]).toMatchObject([1, true, { ok: true, data: { op: 'withdraw', revision: 2 } }]);

  await seedStudioFacts(db, [holdSeed(holdId, srcConcept)]);
  for (const item of registered) {
    expect([
      await svc.resolveOffering(item.id, { now: now + 3000, device: dev, manual: true }),
      Boolean(await host.snapshot(tx => readOffering(tx, item.id, now + 3000))),
    ]).toEqual([undefined, true]);
  }
});
