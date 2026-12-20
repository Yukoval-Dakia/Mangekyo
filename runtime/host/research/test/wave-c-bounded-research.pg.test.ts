import { expect, vi } from 'vitest';
import {
  createToolResultArchive, type ToolContext, type ToolExecutionOutput, type ToolSpec, type ToolSuspension,
} from '@mangekyo/executor-agent-platform';
import {
  factId, listEffectRows, listLiveFactRows, listPendingProposals, openDurableJobs, recordCompletedEffect,
  type FactId, type FactSnapshot, type Revision,
} from '@mangekyo/kernel/host-api';
import { buildKbGardeningPlan } from '@mangekyo/module-companion/views/kb-gardening';
import { inquiryBacklogEntryType } from '@mangekyo/module-companion/views/inquiry-backlog';
import { readOffering } from '@mangekyo/module-companion/views/offering';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { recordSurfaceActivity } from '@mangekyo/module-companion/views/surface-activity';
import {
  extractRichBlockKinds, MAINTENANCE_SNAPSHOT_BOUNDS,
} from '@mangekyo/module-plan/views/maintenance-policy';
import {
  focusMaintenanceSnapshot, MAINTENANCE_SNAPSHOT_LIMITS,
} from '@mangekyo/teaching/skills/maintenance-skill';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import {
  mutateFactAccess, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import * as memoryHolds from '../../knowledge/memory-holds.ts';
import { openFacultyArtifacts } from '../faculty-artifacts.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import { openFacultyOrchestrator } from '../faculty-orchestrator.ts';
import { openOfferingArtifacts } from '../offering-artifacts.ts';
import { reconcileSurfaceOfferings, registerPreparedOffering } from '../offering-reconciliation.ts';
import { offeringTools } from '../offering-tools.ts';
import { openResearch } from '../research.ts';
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

const id = (scope: string, key: string) => factId(stableId(`wave-c-${scope}`, key));
const BG = ['storage', 'teaching', 'background-research'] as const;
const TEACH = ['storage', 'teaching'] as const;
const STORE = ['storage'] as const;

const toolCtx = (step: number): ToolContext => ({
  round: 1, step, callId: `call-${step}`, priorRead: Promise.resolve(), archive: createToolResultArchive(),
});
const toolJson = (out: string | ToolExecutionOutput | ToolSuspension) =>
  JSON.parse(typeof out === 'string' ? out : 'content' in out ? out.content : '{}');

const assistantJson = (content: unknown, usage = { prompt_tokens: 40, completion_tokens: 20 }) =>
  Response.json({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(content) } }],
    usage,
  });

const toolCallMsg = (idStr: string, name: string, args: unknown) =>
  Response.json({
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: idStr, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
    }],
    usage: { prompt_tokens: 30, completion_tokens: 15 },
  });

studioPgTest('Wave C1: 有界只读取证、MAN-524 上限、受限子代理/沙箱与触发源用途分裁', async db => {
  const host = studioHost(db);
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  await openResearch(db, activity, companion).configure({
    requestId: 'wc1-enable', revision: 0, enabled: true, dailyBudgetUsd: 0.5, confirmPaidResearch: true,
  });

  // Seed 10 background concepts + 26 edges (MAN-524 8/3 & 24/6 caps) + 1 teaching-only + 1 storage-only.
  const cIds = Array.from({ length: 10 }, (_, i) => id('c1', `concept-${i}`));
  const teachOnlyId = id('c1', 'teach-only-page');
  const storageOnlyId = id('c1', 'storage-only-secret');
  const bgPageId = id('c1', 'bg-page');
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const [i, cid] of cIds.entries()) {
      await seedStudioFact(tx, tick, cid, 'content.asset', {
        kind: 'concept', title: `概念${i}`, summary: `摘要${i}`, blocks: [],
      }, [...BG]);
    }
    await seedStudioFact(tx, tick, bgPageId, 'content.textbookPage', {
      title: '获准后台页', updatedAt: '2027-06-05T08:00:00Z',
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '牛顿第二定律 F=ma 核验段落' } }],
    }, [...BG]);
    await seedStudioFact(tx, tick, teachOnlyId, 'content.textbookPage', {
      title: '仅教学备课材料', updatedAt: '2027-06-05T08:00:00Z',
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '主动备课专属讲义内容' } }],
    }, [...TEACH]);
    await seedStudioFact(tx, tick, storageOnlyId, 'activity.textMaterial', {
      title: '绝密私稿', text: '不可外发私稿正文',
    }, [...STORE]);
  }));

  // 1. Verify MAN-524 initial (8/24) and reduced (3/6) snapshot caps.
  const dense3 = [
    [0, 1], [1, 0], [0, 2], [2, 0], [1, 2], [2, 1], [0, 1], [1, 2],
  ].map(([a, b], i) => ({ fromId: cIds[a!]!, toId: cIds[b!]!, kind: i < 6 ? 'related_to' : 'prereq_of' }));
  const extraEdges = Array.from({ length: 20 }, (_, i) => ({
    fromId: cIds[(i % 5) + 3]!, toId: cIds[((i + 1) % 8)]!, kind: 'related_to',
  }));
  const allEdges = [...dense3, ...extraEdges];
  const focusedInit = focusMaintenanceSnapshot({
    currentDate: '2027-06-06',
    concepts: cIds.map((cid, i) => ({ id: cid, title: `概念${i}` })),
    edges: allEdges,
    recentSignals: [],
  }, false);
  const focusedRed = focusMaintenanceSnapshot(focusedInit, true);
  expect([
    focusedInit.concepts.length, focusedInit.edges.length,
    focusedRed.concepts.length, focusedRed.edges.length,
    MAINTENANCE_SNAPSHOT_LIMITS.initial.concepts, MAINTENANCE_SNAPSHOT_BOUNDS.reduced.edges,
  ]).toEqual([8, 24, 3, 6, 8, 6]);

  // 2. Verify read-only run_sandbox (passes pure expression, blocks unsafe imports & cap enforced).
  const sandbox = createReadOnlySandboxTool({ maxCalls: 2 });
  const okSand = toolJson(await sandbox.execute({ expression: '2 * 21 == 42' }, toolCtx(1)));
  const badSand = toolJson(await sandbox.execute({
    expression: '__import__("os").system("id")',
  }, toolCtx(2)));
  const cappedSand = toolJson(await sandbox.execute({ expression: '1 + 1 == 2' }, toolCtx(3)));
  expect([okSand.ran, okSand.passed, badSand.ran, cappedSand.ok]).toEqual([true, true, false, false]);

  // 3. Verify MaintenanceSkill bounded read-only tool + unauthorized ID rejection + explicit no-action + replay.
  const snaps = await host.snapshot(async tx => {
    const rows = await listLiveFactRows(tx, { ids: [cIds[0]!, bgPageId, teachOnlyId, storageOnlyId] });
    return new Map<FactId, FactSnapshot>(rows.map(r => [r.id, {
      ref: { learner: studioLearner, id: r.id, rev: r.currentRev as Revision },
      type: r.type, purpose: r.purpose, accessEpoch: r.accessEpoch, value: r.data as FactSnapshot['value'],
    }]));
  });
  const localProvider = mockProviderSettings({ apiKey: '' });
  const maintReplies = [
    toolCallMsg('call-1', 'inspect_background_evidence', { id: storageOnlyId }),
    toolCallMsg('call-2', 'inspect_background_evidence', { id: bgPageId, length: 600 }),
    assistantJson({ shouldAct: false, rationale: '查验后无需变更', verifiedEvidenceIds: [bgPageId, storageOnlyId] }),
  ];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => maintReplies.shift()!);
  try {
    const res1 = await runBoundedMaintenanceSkill({
      currentDate: '2027-06-06',
      concepts: [{ id: cIds[0]!, title: '概念0' }, { id: storageOnlyId, title: '绝密私稿' }],
      edges: [],
      recentSignals: [{ id: teachOnlyId, kind: 'material', title: '仅教学备课材料', excerpt: '不该进入后台' }],
      evidenceCatalog: [
        { id: bgPageId, rev: 1, kind: 'textbook_page', title: '获准后台页' },
        { id: teachOnlyId, rev: 1, kind: 'textbook_page', title: '仅教学备课材料' },
      ],
    }, {
      db, triggerSource: 'background_cruise', provider: localProvider, budgetUsd: 0.2,
      allowedFacts: snaps, maySend: () => true, requestId: 'wc1-maint-1', basisDigest: 'wc1-b1',
    });
    const initialSent = String(fetchSpy.mock.calls[0]?.[1]?.body ?? '');
    const allSent = fetchSpy.mock.calls.map(([, init]) => String(init?.body)).join('');
    expect(initialSent).not.toContain(storageOnlyId);
    expect(initialSent).not.toContain(teachOnlyId);
    expect(allSent).not.toContain(teachOnlyId);
    expect(allSent).not.toContain('绝密私稿');
    expect({ status: res1.status, reason: res1.reason }).toEqual({ status: 'no_action', reason: undefined });
    expect(res1.openedEvidence.map(o => o.id)).toEqual([bgPageId]);
    expect(res1.proposal?.verifiedEvidenceIds).toEqual([bgPageId]);
    const callsBeforeReplay = fetchSpy.mock.calls.length;
    const replay = await runBoundedMaintenanceSkill({
      currentDate: '2027-06-06', concepts: [{ id: cIds[0]!, title: '概念0' }], edges: [], recentSignals: [],
    }, {
      db, triggerSource: 'background_cruise', provider: localProvider, budgetUsd: 0.2,
      allowedFacts: snaps, maySend: () => true, requestId: 'wc1-maint-1', basisDigest: 'wc1-b1',
    });
    expect([replay.status, fetchSpy.mock.calls.length]).toEqual(['no_action', callsBeforeReplay]);
  } finally { fetchSpy.mockRestore(); }

  // 4. Trigger-source purpose split on classroomPrepSkill: background rejects teaching-only; active passes.
  expect([resolveResearchPurpose('background_cruise'), resolveResearchPurpose('learner_active')])
    .toEqual(['background-research', 'teaching']);
  const teachOnlyMap = new Map<FactId, FactSnapshot>([[teachOnlyId, snaps.get(teachOnlyId)!]]);
  const bgSkipped = await runBoundedClassroomPrep({
    topic: '主动备课', minutes: 15, basisDigest: 'wc1-prep-bg',
    catalog: [{ id: teachOnlyId, rev: 1, kind: 'textbook_page', title: '仅教学备课材料' }],
  }, {
    db, triggerSource: 'background_cruise', provider: localProvider, budgetUsd: 0.1,
    allowedFacts: teachOnlyMap, maySend: () => true, requestId: 'wc1-prep-bg',
  });
  expect([bgSkipped.status, bgSkipped.purpose, bgSkipped.reason])
    .toEqual(['skipped', 'background-research', 'no_authorized_subjects']);

  const learnerReplies = [
    toolCallMsg('prep-1', 'inspect_background_evidence', { id: teachOnlyId }),
    assistantJson({
      shouldAct: true,
      verifiedEvidenceIds: [teachOnlyId],
      blocks: [
        { id: 'b1', kind: 'explanation', title: '直觉', markdown: '核心讲解' },
        { id: 'b2', kind: 'question', title: '自测', snapshot: { kind: 'rubric', prompt: '请推导' } },
      ],
    }),
  ];
  const prepSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => learnerReplies.shift()!);
  try {
    const activeRes = await runBoundedClassroomPrep({
      topic: '主动备课', minutes: 15, basisDigest: 'wc1-prep-active',
      catalog: [{ id: teachOnlyId, rev: 1, kind: 'textbook_page', title: '仅教学备课材料' }],
    }, {
      db, triggerSource: 'learner_active', provider: localProvider, budgetUsd: 0,
      allowedFacts: teachOnlyMap, maySend: () => true, requestId: 'wc1-prep-active',
    });
    expect([activeRes.status, activeRes.purpose, activeRes.openedEvidence.map(o => o.id)])
      .toEqual(['prepared', 'teaching', [teachOnlyId]]);
    expect(activeRes.output?.shouldAct).toBe(true);
  } finally { prepSpy.mockRestore(); }

  // 5. Restricted runSubagent: read-only subset, depth cap, unpriced refusal, nested budget & S4-S7/C4-C5 guards.
  const cloudProvider = mockProviderSettings({
    baseUrl: 'https://cloud.example.test/v1', apiKey: 'sk-test', model: 'gpt-x',
  });
  const writeTool: ToolSpec = {
    name: 'save_page', access: 'serial', discoverable: false, label: 'w',
    description: 'w', parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: '{}' }),
  };
  const daily = openFacultyBudget(db, 0.5).reserve;
  const parentBudget = createRemainingMicroBudget(0.1, daily);
  // Depth >= 1 blocked immediately.
  await expect(runRestrictedResearchSubagent({ task: 'nested', maxMicros: 10_000 }, {
    depth: 1, parentTools: [sandbox], parentBudget, provider: localProvider, routeId: 'default',
    authorize: async () => {},
  })).rejects.toMatchObject({ responseCode: 'subagent_depth_exceeded' });
  // Unpriced cloud model conservatively refused before any network request.
  vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', '{}');
  const unpricedSpy = vi.spyOn(globalThis, 'fetch');
  try {
    await expect(runRestrictedResearchSubagent({ task: 'unpriced', maxMicros: 50_000 }, {
      depth: 0, parentTools: [sandbox, writeTool], parentBudget, provider: cloudProvider,
      routeId: cloudProvider.activeProviderId, authorize: async () => {},
    })).rejects.toThrow(/模型价格/);
    expect(unpricedSpy).not.toHaveBeenCalled();
  } finally { unpricedSpy.mockRestore(); vi.unstubAllEnvs(); }

  // Priced cloud subagent: strips writeTool, clamps budget, checks nested remaining & 4096 default max_tokens (C4).
  vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', JSON.stringify({
    [cloudProvider.activeProviderId]: { model: cloudProvider.model, inputPerMillion: 10, outputPerMillion: 20 },
  }));
  const subSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    assistantJson(
      { verdict: 'verified', verifiedEvidenceIds: [bgPageId] },
      { prompt_tokens: 100, completion_tokens: 50 },
    ));
  try {
    const beforeMicros = parentBudget.remainingMicros();
    const out = await runRestrictedResearchSubagent({
      task: 'verify formula', maxMicros: 999_999_999, maxTokens: 512,
    }, {
      depth: 0, parentTools: [sandbox, writeTool], parentBudget, provider: cloudProvider,
      routeId: cloudProvider.activeProviderId, authorize: async () => {},
    });
    expect(out.allowedTools).toEqual(['run_sandbox']);
    expect(out.allowedTools).not.toContain('save_page');
    expect(out.spentMicros).toBe(100 * 10 + 50 * 20);
    expect(parentBudget.remainingMicros()).toBe(beforeMicros - out.spentMicros);

    // C4: nested 3-level remaining reflects direct parent, and omitted max_tokens defaults to 4096.
    const rootB = createRemainingMicroBudget(0.1);
    const childB = rootB.childScope(50_000);
    const grandB = childB.childScope(30_000);
    const childT = childB.createTransport({ routeId: cloudProvider.activeProviderId, authorize: async () => {} });
    await expect(childT(
      `${cloudProvider.baseUrl}/chat/completions`,
      JSON.stringify({ model: cloudProvider.model, messages: [{ role: 'user', content: 'hi' }] }),
      cloudProvider.apiKey, 'c4-default-max', {}, cloudProvider,
    )).rejects.toThrow(/剩余支出/);
    await childT(
      `${cloudProvider.baseUrl}/chat/completions`,
      JSON.stringify({ model: cloudProvider.model, max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] }),
      cloudProvider.apiKey, 'c4-nested-spend', {}, cloudProvider,
    );
    expect(grandB.remainingMicros()).toBe(Math.min(30_000, childB.remainingMicros()));
  } finally { subSpy.mockRestore(); vi.unstubAllEnvs(); }

  // S4/S5/S6/S7/C5: fail-closed maySend, subagent watermark, universal restricted check, expand cap & hold filter.
  const claimId = id('c1', 'restricted-claim');
  const longPageId = id('c1', 'long-page');
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, claimId, 'companion.claim', { text: '隐私声明' }, [...BG]);
    await seedStudioFact(tx, tick, longPageId, 'content.textbookPage', {
      title: '长文档', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: 'A'.repeat(2000) } }],
    }, [...BG]);
  }));
  const extraSnaps = await host.snapshot(async tx => {
    const rows = await listLiveFactRows(tx, { ids: [claimId, longPageId] });
    return new Map<FactId, FactSnapshot>(rows.map(r => [r.id, {
      ref: { learner: studioLearner, id: r.id, rev: r.currentRev as Revision },
      type: r.type, purpose: r.purpose, accessEpoch: r.accessEpoch, value: r.data as FactSnapshot['value'],
    }]));
  });
  const failClosedTool = createBoundedResearchToolset({
    db, triggerSource: 'background_cruise', provider: localProvider, budgetUsd: 0.1,
    allowedFacts: new Map([[bgPageId, snaps.get(bgPageId)!]]),
    maySend: undefined as never, requestId: 'wc1-s4', expectedWatermark: '999',
  });
  expect(toolJson(await failClosedTool.evidenceRead.execute({ id: bgPageId }, toolCtx(1))).ok).toBe(false);
  expect(toolJson(await failClosedTool.subagent.execute({ task: 'check stale watermark' }, toolCtx(2))).ok)
    .toBe(false);
  const tightRead = createBoundedEvidenceReadTool({
    db, purpose: 'background-research', allowedFacts: extraSnaps, maySend: () => true,
    authorize: async () => {}, maxTotalChars: 500,
  });
  expect(toolJson(await tightRead.execute({ id: claimId }, toolCtx(1))).ok).toBe(false);
  const firstOpen = toolJson(await tightRead.execute({ id: longPageId, length: 300 }, toolCtx(2)));
  const overExpand = toolJson(await tightRead.execute({ id: longPageId, start: 400, length: 300 }, toolCtx(3)));
  expect([firstOpen.ok, overExpand.ok]).toEqual([true, false]);

  // C5: held concept is pre-filtered before maintenance prompt construction.
  const holdC0 = id('c1', 'hold-c0');
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, holdC0, 'companion.memoryHold', { target: cIds[0]!, held: true }, [...STORE])));
  const heldSkipped = await runBoundedMaintenanceSkill({
    currentDate: '2027-06-06', concepts: [{ id: cIds[0]!, title: '概念0' }], edges: [], recentSignals: [],
  }, {
    db, triggerSource: 'background_cruise', provider: localProvider, budgetUsd: 0.2,
    allowedFacts: new Map([[cIds[0]!, snaps.get(cIds[0]!)!]]),
    maySend: () => true, requestId: 'wc1-held-c5', basisDigest: 'wc1-held-c5',
  });
  expect([heldSkipped.status, heldSkipped.reason]).toEqual(['skipped', 'no_authorized_subjects']);
  await mutateFactAccess(db, holdC0, { retract: true });

  // 6. Foreground carePause / revocation halts background execution cleanly.
  const care = openCarePause(db, companion);
  await care.pause('wc1-pause');
  const paused = await runBoundedMaintenanceSkill({
    currentDate: '2027-06-06', concepts: [{ id: cIds[0]!, title: '概念0' }], edges: [], recentSignals: [],
  }, {
    db, triggerSource: 'background_cruise', provider: localProvider, budgetUsd: 0.2,
    allowedFacts: snaps, maySend: () => true, requestId: 'wc1-paused', basisDigest: 'wc1-paused',
  });
  expect([paused.status, paused.reason]).toEqual(['skipped', 'care_paused']);
  await care.resume();
  await mutateFactAccess(db, bgPageId, { bumpEpoch: true });
  const revoked = await runBoundedMaintenanceSkill({
    currentDate: '2027-06-06', concepts: [{ id: cIds[0]!, title: '概念0' }], edges: [], recentSignals: [],
  }, {
    db, triggerSource: 'background_cruise', provider: localProvider, budgetUsd: 0.2,
    allowedFacts: snaps, maySend: () => true, requestId: 'wc1-revoked', basisDigest: 'wc1-revoked',
  });
  expect([revoked.status, revoked.reason]).toEqual(['skipped', 'basis_stale']);
});

studioPgTest('Wave C2: 显式分页发现、去 0.72 语义整理、四组输出 L1/L2 与防静默重做', async db => {
  const host = studioHost(db);
  const [content, companion] = await loadStudioTestModules('content', 'companion');
  const hooks = createStudioCommandHooks();
  const [
    srcMat, pRich, pPriv, qUnattr, cLhop1, cLhop2, cPos, cNeg, cSticky, cLearner, cHeld, holdC,
    rebId, mPitfall, eWrong, proofExplains,
  ] = [
    'srcMat', 'pRich', 'pPriv', 'qUnattr', 'cLhop1', 'cLhop2', 'cPos', 'cNeg', 'cSticky', 'cLearner', 'cHeld', 'holdC',
    'rebId', 'mPitfall', 'eWrong', 'proofExplains',
  ].map(k => id('c2', k)) as FactId[];
  const extraPageConcepts = Array.from({ length: 6 }, (_, i) => id('c2', `extra-c-${i}`));

  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, srcMat!, 'activity.textMaterial', {
      title: '微积分第3章讲义', text: '洛必达定理原件',
    }, [...TEACH]);
    // Rich orphan textbook page with formula, table, list, citation, MKX (authorized, companion-born draft).
    await seedStudioFact(tx, tick, pRich!, 'content.textbookPage', {
      title: '洛必达孤页', tags: ['studio:companion-generated'],
      basis: [{ id: srcMat!, rev: 1, epoch: '0', type: 'activity.textMaterial' }],
      blocks: [
        { id: 'b1', parentId: null, body: { kind: 'formula', latex: '\\lim_{x\\to 0}\\frac{\\sin x}{x}=1' } },
        { id: 'b2', parentId: null, body: { kind: 'table', rows: [['型', '法'], ['0/0', '求导']] } },
        { id: 'b3', parentId: null, body: { kind: 'list', order: 'bullet' } },
        { id: 'b3a', parentId: 'b3', body: { kind: 'text', text: '先验型，再求导' } },
        {
          id: 'b4', parentId: null, body: {
            kind: 'reference', role: 'citation',
            target: {
              fact: { learner: studioLearner, id: srcMat!, rev: 1 },
              type: 'activity.textMaterial', anchor: { kind: 'whole' },
            },
          },
        },
        { id: 'b5', parentId: null, body: { kind: 'mkx', source: '<Card>极限图示</Card>', fallback: '极限图示' } },
      ],
    }, [...TEACH], { author: 'companion' });
    // Unauthorized orphan page (storage-only -> excluded under teaching!).
    await seedStudioFact(tx, tick, pPriv!, 'content.textbookPage', {
      title: '仅存储孤页', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '私密' } }],
    }, [...STORE]);
    // Unattributed unclustered bank question.
    await seedStudioFact(tx, tick, qUnattr!, 'content.asset', simpleQuestionAsset('未归因错题', '求极限'), [...TEACH]);
    // Pair A (semantic same, low lexical overlap) + Pair B (lexical >0.72, opposite meaning) + sticky/learner/held.
    await seedStudioFact(tx, tick, cLhop1!, 'content.asset', {
      kind: 'concept', title: '洛必达法则', aliases: [], merged_into: null, discipline: 'math', blocks: [],
    }, [...TEACH], { author: 'companion' });
    await seedStudioFact(tx, tick, cLhop2!, 'content.asset', {
      kind: 'concept', title: "L'Hôpital求极限法", aliases: [], merged_into: null, discipline: 'math', blocks: [],
    }, [...TEACH], { author: 'companion' });
    await seedStudioFact(tx, tick, cPos!, 'content.asset', {
      kind: 'concept', title: '正反馈调节机制', aliases: [], merged_into: null, discipline: 'bio', blocks: [],
    }, [...TEACH], { author: 'companion' });
    await seedStudioFact(tx, tick, cNeg!, 'content.asset', {
      kind: 'concept', title: '负反馈调节机制', aliases: [], merged_into: null, discipline: 'bio', blocks: [],
    }, [...TEACH], { author: 'companion' });
    await seedStudioFact(tx, tick, cSticky!, 'content.asset', {
      kind: 'concept', title: '置顶核心概念', aliases: [], merged_into: null, discipline: 'math', blocks: [],
    }, [...TEACH], { sticky: true });
    await seedStudioFact(tx, tick, cLearner!, 'content.asset', {
      kind: 'concept', title: '本人原创概念', aliases: [], merged_into: null, discipline: 'math', blocks: [],
    }, [...TEACH], { author: 'learner' });
    await seedStudioFact(tx, tick, cHeld!, 'content.asset', {
      kind: 'concept', title: '暂缓保护概念', aliases: [], merged_into: null, discipline: 'math', blocks: [],
    }, [...TEACH], { author: 'companion' });
    await seedStudioFact(tx, tick, holdC!, 'companion.memoryHold', { target: cHeld!, held: true }, [...STORE]);
    for (const [i, cid] of extraPageConcepts.entries()) {
      await seedStudioFact(tx, tick, cid, 'content.asset', {
        kind: 'concept', title: `分页概念${i}`, aliases: [], merged_into: null, discipline: 'math', blocks: [],
      }, [...TEACH], { author: 'companion' });
    }
    await seedStudioFact(tx, tick, rebId!, 'learner.cognitiveRebuttal', {
      conceptId: cLhop1!, note: '忘记检验0/0型',
    }, [...TEACH]);
    await seedStudioFact(tx, tick, mPitfall!, 'learner.misconceptionPattern', {
      conceptId: cLhop1!, patternKey: 'skip-indeterminate-check', mergedIntoId: null, withdrawn: false,
      sourceRefs: [{ id: rebId!, rev: 1, accessEpoch: '0', origin: 'learner.cognitiveRebuttal', itemId: 'item-1' }],
    }, [...TEACH]);
    // Verified proof for L1 createVerifiedKnowledgeEdge (orphan_page_explains: pRich -> extraPageConcepts[0]).
    await seedStudioFact(tx, tick, proofExplains!, 'content.knowledgeEdgeEvidence', {
      method: 'trusted_source',
      edge: {
        kind: 'explains', scope: '孤页挂接讲解概念',
        from: { kind: 'chapter', sourceUse: { id: pRich!, rev: 1, accessEpoch: '0' } },
        to: { kind: 'concept', sourceUse: { id: extraPageConcepts[0]!, rev: 1, accessEpoch: '0' } },
        sourceUses: [
          { id: pRich!, rev: 1, accessEpoch: '0' },
          { id: extraPageConcepts[0]!, rev: 1, accessEpoch: '0' },
        ],
      },
    }, [...TEACH], { author: 'companion' });
    // Existing erroneous edge to withdraw (must stay L2 pending, never Green L1!).
    await seedStudioFact(tx, tick, eWrong!, 'content.knowledgeEdge', {
      kind: 'related_to', scope: '误建关联',
      from: { kind: 'concept', sourceUse: { id: cPos!, rev: 1, accessEpoch: '0' } },
      to: { kind: 'concept', sourceUse: { id: cNeg!, rev: 1, accessEpoch: '0' } },
      sourceUses: [{ id: cPos!, rev: 1, accessEpoch: '0' }, { id: cNeg!, rev: 1, accessEpoch: '0' }],
    }, [...TEACH]);
  }));

  // 1. C1: Explicit cursor-paginated discovery across > pageSize*3 AND varying pageSize without truncation.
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
  for (const cid of [...extraPageConcepts, cLhop1!, cLhop2!, cPos!, cNeg!, cSticky!, cLearner!]) {
    expect(visitedEntities.has(cid)).toBe(true);
  }
  expect(visitedEntities.has(cHeld!)).toBe(false);
  expect(allOrphans.map(p => p.pageId)).toContain(pRich!);
  expect(allOrphans.map(p => p.pageId)).not.toContain(pPriv!);
  expect(allOrphans.find(p => p.pageId === pRich!)?.richKinds)
    .toEqual(expect.arrayContaining(['formula', 'table', 'list', 'citation', 'mkx']));
  expect(extractRichBlockKinds({ blocks: [{ body: { kind: 'mkx', fallback: '图' } }] })).toEqual(['mkx']);
  expect(allUnattr.find(q => q.questionId === qUnattr!)).toMatchObject({ unclustered: true });

  // 2. Zero-0.72 ADR-0048 equivalence: opposite >0.72 NOT merged; low-lexical semantic equivalent IS Yellow L2.
  const plan = buildKbGardeningPlan({
    nowIso: '2027-06-06T00:00:00Z',
    requiredPurpose: 'teaching',
    entities: [
      { id: cPos!, kind: 'concept', canonicalName: '正反馈调节机制', discipline: 'bio', purpose: [...TEACH] },
      { id: cNeg!, kind: 'concept', canonicalName: '负反馈调节机制', discipline: 'bio', purpose: [...TEACH] },
      { id: cLhop1!, kind: 'concept', canonicalName: '洛必达法则', discipline: 'math', purpose: [...TEACH] },
      { id: cLhop2!, kind: 'concept', canonicalName: "L'Hôpital求极限法", discipline: 'math', purpose: [...TEACH] },
    ],
    semanticDuplicates: [
      { leftId: cLhop1!, rightId: cLhop2!, verdict: 'equivalent', rationale: '同一微积分求极限法则', evidenceIds: [pRich!] },
      { leftId: cPos!, rightId: cNeg!, verdict: 'opposite', rationale: '正负反馈方向相反', evidenceIds: [cPos!, cNeg!] },
    ],
  });
  expect(plan.green).toEqual([]);
  expect(plan.yellow).toHaveLength(1);
  expect(plan.yellow[0]).toMatchObject({
    proposalKind: 'merge_duplicate_concepts',
    detail: { keepEntityId: cLhop1!, mergeEntityId: cLhop2! },
  });

  // 3. S1/C3: live fact verification (sticky/learner/held/unverified edge -> L2/Red; verified draft -> L1 + undo).
  const candidates = [
    {
      proposalKey: 'fam1-alias', family: 'concept_alias_merge' as const,
      targetId: cLhop1!, targetRev: 1, alias: 'L-Hopital', rationale: '补录标准别名',
      evidenceIds: [pRich!], reversibleDraft: true,
    },
    {
      proposalKey: 'fam1-merge', family: 'concept_alias_merge' as const,
      targetId: cLhop2!, targetRev: 1, secondaryId: cLhop1!, isSemanticMerge: true,
      rationale: '语义合并同一法则', evidenceIds: [pRich!],
    },
    {
      // S1 adversarial: caller lies targetSticky: false on real sticky concept -> MUST still be blocked_red!
      proposalKey: 'fam1-sticky-spoof', family: 'concept_alias_merge' as const,
      targetId: cSticky!, targetRev: 1, secondaryId: cLhop1!, isSemanticMerge: true, targetSticky: false,
      rationale: '伪造非置顶合出', evidenceIds: [pRich!],
    },
    {
      // S1 adversarial: caller lies targetLearnerAuthored: false on learner-authored concept -> downgraded to L2!
      proposalKey: 'fam1-learner-spoof', family: 'concept_alias_merge' as const,
      targetId: cLearner!, targetRev: 1, alias: 'AI-Override', targetLearnerAuthored: false,
      rationale: '本人原创不可静默改写', evidenceIds: [pRich!], reversibleDraft: true,
    },
    {
      // S1 adversarial: held target MUST be skipped completely (neither L1 nor L2).
      proposalKey: 'fam1-held-skip', family: 'concept_alias_merge' as const,
      targetId: cHeld!, targetRev: 1, alias: 'Held-Alias',
      rationale: '暂缓不可动', evidenceIds: [pRich!], reversibleDraft: true,
    },
    {
      // Unverified edge (no proof, destructive: true) -> MUST stay Yellow L2, never spoof actor: learner!
      proposalKey: 'fam2-q-misc', family: 'question_misconception_link' as const,
      targetId: qUnattr!, targetRev: 1, secondaryId: cLhop1!, edgeKind: 'targets_concept' as const,
      rationale: '错题归因到洛必达法则', evidenceIds: [mPitfall!], reversibleDraft: true,
    },
    {
      // Verified non-destructive edge (backed by knowledgeEdgeEvidence proof) -> Green L1 with companion actor!
      proposalKey: 'fam3-orphan-explains', family: 'orphan_page_explains' as const,
      targetId: pRich!, targetRev: 1, secondaryId: extraPageConcepts[0]!, edgeKind: 'explains' as const,
      rationale: '孤页挂接讲解概念', evidenceIds: [proofExplains!], reversibleDraft: true,
    },
    {
      proposalKey: 'fam4-withdraw-wrong-edge', family: 'withdraw_erroneous_edge' as const,
      targetId: eWrong!, targetRev: 1, mutatesExistingEdge: true,
      rationale: '正负反馈误边应撤回', evidenceIds: [cPos!, cNeg!], reversibleDraft: true,
    },
  ];
  // S1 fail-closed maySend: omitted maySend writes 0 actions.
  const deniedBatch = await applySemanticGardeningBatch(db, [content, companion], hooks, {
    purpose: 'teaching', candidates: [candidates[0]!], requestPrefix: 'wc2-denied', maySend: undefined as never,
  });
  expect([deniedBatch.appliedL1Count, deniedBatch.proposedL2Count]).toEqual([0, 0]);

  const batch1 = await applySemanticGardeningBatch(db, [content, companion], hooks, {
    purpose: 'teaching', candidates, requestPrefix: 'wc2-r1', maySend: () => true,
  });
  expect([batch1.appliedL1Count, batch1.proposedL2Count, batch1.blockedRedCount]).toEqual([2, 4, 1]);
  expect(batch1.receipts.find(r => r.proposalKey === 'fam1-sticky-spoof')?.status).toBe('blocked_red');
  expect(batch1.receipts.find(r => r.proposalKey === 'fam1-learner-spoof')?.status).toBe('proposed_l2');
  expect(batch1.receipts.find(r => r.proposalKey === 'fam1-held-skip')).toBeUndefined();
  expect(batch1.receipts.find(r => r.proposalKey === 'fam2-q-misc')?.status).toBe('proposed_l2');
  const l1Receipts = batch1.receipts.filter(r => r.status === 'applied_l1');
  expect(l1Receipts.every(r => Boolean(r.undoToken && r.wroteId))).toBe(true);
  const pending = await host.snapshot(tx => listPendingProposals(tx, 32));
  expect(pending.rows.length).toBeGreaterThanOrEqual(4);
  const edgeReadback = await host.snapshot(tx => listLiveFactRows(tx, {
    ids: l1Receipts.filter(r => r.family !== 'concept_alias_merge').map(r => r.wroteId!),
  }));
  expect(edgeReadback.map(r => (r.data as { kind?: string }).kind)).toEqual(['explains']);

  // 4. C2/C3: Undo L1 via kernel undoCommand + duplicate undo idempotency + pending edge target suppression.
  const aliasToken = l1Receipts.find(r => r.proposalKey === 'fam1-alias')!.undoToken!;
  const edgeToken = l1Receipts.find(r => r.proposalKey === 'fam3-orphan-explains')!.undoToken!;
  const aliasUndo1 = await undoSemanticGardeningAction(db, [content, companion], hooks, {
    undoToken: aliasToken, requestId: 'wc2-undo-alias', reason: '学习者撤回别名',
  });
  const aliasUndo2 = await undoSemanticGardeningAction(db, [content, companion], hooks, {
    undoToken: aliasToken, requestId: 'wc2-undo-alias-repeat-different-req', reason: '重复撤回',
  });
  const edgeUndo = await undoSemanticGardeningAction(db, [content, companion], hooks, {
    undoToken: edgeToken, requestId: 'wc2-undo-edge', reason: '撤回已核验草稿边',
  });
  expect([aliasUndo1.undone, aliasUndo2.undone, edgeUndo.undone]).toEqual([true, true, true]);
  const afterUndoAlias = (await host.snapshot(tx => listLiveFactRows(tx, { ids: [cLhop1!] })))[0];
  expect((afterUndoAlias?.data as { aliases?: string[] }).aliases).toEqual([]);
  const afterUndoEdge = await host.snapshot(tx => listLiveFactRows(tx, {
    ids: [l1Receipts.find(r => r.proposalKey === 'fam3-orphan-explains')!.wroteId!],
  }));
  expect(afterUndoEdge).toEqual([]);
  await recordSemanticGardeningSuppression(db, {
    status: 'rejected', proposalKey: 'fam3-orphan-explains', revKey: `orphan_page_explains:${pRich!}@1`,
    reason: '学习者拒绝',
  });
  // C3: even a NEW proposalKey targeting qUnattr@1 is suppressed by pending createKnowledgeEdge without expectedRev!
  const c3RepeatCandidate = {
    ...candidates[5]!, proposalKey: 'fam2-q-misc-new-key',
  };
  const batch2 = await applySemanticGardeningBatch(db, [content, companion], hooks, {
    purpose: 'teaching',
    candidates: [candidates[0]!, candidates[1]!, candidates[6]!, candidates[7]!, c3RepeatCandidate],
    requestPrefix: 'wc2-r2',
    maySend: () => true,
  });
  expect([batch2.appliedL1Count, batch2.proposedL2Count, batch2.suppressedCount]).toEqual([0, 0, 5]);
  expect(batch2.receipts.every(r => r.historicalRefs.length > 0)).toBe(true);
});

studioPgTest('Wave C2: 六类 inquiryBacklog 全通路消费、自由探索好奇心隔离与零空单', async db => {
  const host = studioHost(db);
  const [companion] = await loadStudioTestModules('companion');
  const hooks = createStudioCommandHooks();
  const [cFail, mFail, examSpec, schoolRub, officialRub, pConflict, qNote, cOrphan, cExplore, curSecret] = [
    'cFail', 'mFail', 'examSpec', 'schoolRub', 'officialRub', 'pConflict', 'qNote', 'cOrphan', 'cExplore', 'curSecret',
  ].map(k => id('c2q', k)) as FactId[];
  const now = Date.parse('2027-06-06T10:00:00Z');

  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, cFail!, 'content.asset', { kind: 'concept', title: '电磁感应', blocks: [] }, [...BG]);
    await seedStudioFact(tx, tick, mFail!, 'learner.misconception', {
      conceptId: cFail!, patternKey: 'lenz-sign', rule: '楞次定律方向反判',
    }, [...BG]);
    await seedStudioFact(tx, tick, examSpec!, 'activity.textMaterial', { title: '2026物理考纲', text: '旧考纲' }, [...BG]);
    await seedStudioFact(tx, tick, schoolRub!, 'content.localRubricOverlay', {
      disciplineId: 'physics', rule: '校内步骤分扣2分',
    }, [...BG]);
    await seedStudioFact(tx, tick, officialRub!, 'activity.textMaterial', {
      title: '官方评分口径', text: '官方允许等价写法',
    }, [...BG]);
    await seedStudioFact(tx, tick, pConflict!, 'content.textbookPage', {
      title: '热力学教材页', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '热力学第一定律' } }],
    }, [...BG]);
    await seedStudioFact(tx, tick, qNote!, blackboardEntryType, {
      kind: 'question', summary: '符号约定冲突', refs: [{ id: pConflict!, rev: 1 }],
      ownerRunId: 'seed', entryVersion: 1,
    }, [...BG]);
    await seedStudioFact(tx, tick, cOrphan!, 'content.asset', { kind: 'concept', title: '孤立概念', blocks: [] }, [...BG]);
    await seedStudioFact(tx, tick, cExplore!, 'content.asset', {
      kind: 'concept', title: '开放探索概念', blocks: [],
    }, [...BG]);
    // Curiosity private-domain fact (MUST be strictly rejected by free_exploration!).
    await seedStudioFact(tx, tick, curSecret!, 'learner.openQuestion', {
      question: '私密好奇心灵感', notes: '绝不可入探索', createdAt: '2027-06-01T00:00:00Z',
    }, ['curiosity']);

    const mkInq = (dedupKey: string, kind: string, subjectIds: readonly string[], rationale: string) =>
      seedStudioFact(tx, tick, id('c2q-inq', dedupKey), inquiryBacklogEntryType, {
        dedupKey, kind, subjectIds, rationale,
        suggestedSmallBudget: 0.2, attempts: 0, status: 'queued', inquiryVersion: 1,
      }, [...BG]);
    await mkInq('inq-1-fail', 'investigate_repeatedly_failing_concept', [cFail!], '电磁感应连续错题');
    await mkInq('inq-2-exam', 'reverify_stale_exam_spec', [examSpec!], '考纲超过一年待复验');
    await mkInq('inq-3-rubric', 'reconcile_school_vs_official_rubric', [schoolRub!, officialRub!], '核对校内与官方口径');
    await mkInq('inq-4-conflict', 'resolve_textbook_contradiction', [pConflict!], '教材与笔记存在符号矛盾');
    await mkInq('inq-5-orphan', 'revive_orphaned_knowledge', [cOrphan!], '孤立概念无关联边');
    await mkInq('inq-6-explore', 'free_exploration', [cExplore!], '跨章节联系探索');
  }));

  const enqueued: { kind: string; input: Record<string, unknown> }[] = [];
  const jobs = openDurableJobs(db, {
    learner: studioLearner,
    handlers: {
      faculty_classroom_prep: { lane: 'bg-staff-speculative', run: async () => ({}) },
      faculty_child: { lane: 'bg-staff-speculative', run: async () => ({}) },
    },
  });
  const startSpy = vi.spyOn(jobs, 'start').mockImplementation(async (kind, input) => {
    enqueued.push({ kind, input: input as Record<string, unknown> });
    return { id: id('c2q-job', kind + enqueued.length), kind, status: 'queued' } as never;
  });

  // Unified cruise consumes all 6 authorized inquiry kinds via faculty-orchestrator.advance().
  const modelSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    assistantJson({ decisions: [], inquiryProposals: [], skipReason: '交给议程消费通路' }));
  try {
    const orchestrator = openFacultyOrchestrator({
      db, modules: [companion], jobs, hooks, now: () => now, cruiseBudgetUsd: 1,
      isResearchEnabled: async () => true,
      loadProvider: async () => mockProviderSettings({ apiKey: '' }),
    });
    const adv = await orchestrator.advance({ orchestratorRef: id('c2q', 'orch') }, new AbortController().signal);
    expect(adv.status).toBe('advanced');
  } finally { modelSpy.mockRestore(); }

  // Also directly test curiosity private-domain hard rejection on free_exploration + zero empty dispatch!
  const directCuriosity = await consumeInquiryBacklog({
    db, jobs, cruiseKey: 'wc2-curiosity',
    entries: [{
      dedupKey: 'inq-curiosity-forbidden', kind: 'free_exploration',
      subjectIds: [curSecret!], rationale: '私密探索',
    }],
    dismissedKeys: [], allowLlmDispatch: true, maintenanceUsd: 0.5, explorationUsd: 0.5, zeroCostOnly: true,
    nowMs: now, signal: new AbortController().signal,
    emit: (tx, type, input, requestId) => host.boundHandler([companion], hooks, tx)({
      actor: 'companion', purpose: 'background-research', type, input: input as never, requestId,
    }),
  });
  expect(directCuriosity.records).toEqual([expect.objectContaining({
    dedupKey: 'inq-curiosity-forbidden', kind: 'free_exploration', outcome: 'rejected',
    reason: 'curiosity_isolated', witnesses: [],
  })]);
  expect(JSON.stringify(directCuriosity)).not.toContain('私密好奇心灵感');
  expect(directCuriosity.handedOffJobs).toBe(0);

  const receipts = await host.snapshot(tx => listInquiryConsumptionReceipts(tx, 32));
  const byKind = new Map(receipts.map(r => [`${r.kind}:${r.dedupKey}`, r]));
  expect(byKind.get('investigate_repeatedly_failing_concept:inq-1-fail')).toMatchObject({ outcome: 'handed_off' });
  expect(byKind.get('reverify_stale_exam_spec:inq-2-exam')).toMatchObject({ outcome: 'handed_off' });
  expect(byKind.get('reconcile_school_vs_official_rubric:inq-3-rubric')).toMatchObject({ outcome: 'handed_off' });
  expect(byKind.get('resolve_textbook_contradiction:inq-4-conflict')).toMatchObject({ outcome: 'handed_off' });
  expect(byKind.get('revive_orphaned_knowledge:inq-5-orphan')).toMatchObject({ outcome: 'handed_off' });
  expect(byKind.get('free_exploration:inq-6-explore')).toMatchObject({ outcome: 'completed' });
  for (const key of ['inq-1-fail', 'inq-2-exam', 'inq-3-rubric', 'inq-4-conflict', 'inq-5-orphan', 'inq-6-explore']) {
    const rec = receipts.find(r => r.dedupKey === key);
    expect(rec?.witnesses.length).toBeGreaterThan(0);
  }
  // S8: multi-inquiry budget deduction stops dispatching once remainingMaintenanceUsd reaches 0.
  const beforeS8 = enqueued.length;
  const s8Entries = Array.from({ length: 4 }, (_, i) => ({
    dedupKey: `s8-budget-${i}`, kind: 'investigate_repeatedly_failing_concept' as const,
    subjectIds: [cFail!], rationale: `预算递减检验${i}`, suggestedSmallBudget: 0.2,
  }));
  const s8Res = await consumeInquiryBacklog({
    db, jobs, cruiseKey: 'wc2-s8-budget', entries: s8Entries, dismissedKeys: [],
    allowLlmDispatch: true, maintenanceUsd: 0.35, explorationUsd: 0, zeroCostOnly: false,
    nowMs: now, signal: new AbortController().signal,
    emit: (tx, type, input, requestId) => host.boundHandler([companion], hooks, tx)({
      actor: 'companion', purpose: 'background-research', type, input: input as never, requestId,
    }),
  });
  const s8Dispatched = enqueued.slice(beforeS8);
  const s8BudgetSum = s8Dispatched.reduce((s, item) => s + Number(item.input.budgetUsd ?? 0), 0);
  expect(s8Res.handedOffJobs).toBe(2);
  expect(s8BudgetSum).toBeLessThanOrEqual(0.35 + 1e-6);

  // Zero empty dispatch when no actionable items exist.
  const countBeforeEmpty = enqueued.length;
  const emptyRes = await consumeInquiryBacklog({
    db, jobs, cruiseKey: 'wc2-empty', entries: [], dismissedKeys: [],
    allowLlmDispatch: true, maintenanceUsd: 0.5, explorationUsd: 0.5, zeroCostOnly: true,
    nowMs: now, signal: new AbortController().signal,
    emit: async () => ({}),
  });
  expect([emptyRes.records.length, emptyRes.handedOffJobs, enqueued.length]).toEqual([0, 0, countBeforeEmpty]);
  startSpy.mockRestore();
});

studioPgTest('Wave C3: 四类新增 Offering 呈递全生命周期与草稿/盲审/待审/过期/失权拦截', async db => {
  const host = studioHost(db);
  const mods = await loadStudioTestModules('activity', 'companion', 'content', 'plan');
  const hooks = createStudioCommandHooks();
  const comp = studioTestCommands(db, mods, 'wc3-comp', 'teaching');
  const store = studioTestCommands(db, mods, 'wc3-store', 'storage');
  const now = Date.parse('2027-06-06T10:00:00Z');
  const dev = { online: true, supports: ['reminder', 'evidence', 'compare', 'mkx', 'transcript', 'paper'] as const };
  const [
    goalId, srcConcept, approvedTb, cardId, clsId, surgeryId,
    draftBbId, draftTbId, failReviewTbId, fallbackClsId, pendingTbId, storageCardId, holdId,
  ] = [
    'g', 'src', 'appTb', 'card', 'cls', 'surg', 'drBb', 'drTb', 'failTb', 'fbCls', 'pendTb', 'stCard', 'hold',
  ].map(k => id('c3', k)) as FactId[];

  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, goalId!, 'activity.studyGoal', { text: '物理期中', status: 'active' }, [...STORE]);
    await seedStudioFact(tx, tick, srcConcept!, 'content.asset', {
      kind: 'concept', title: '动量守恒', blocks: [],
    }, [...TEACH]);
    // 1. Approved new textbook (requires blind review + passed effect).
    await seedStudioFact(tx, tick, approvedTb!, 'content.textbookPage', {
      title: '动量守恒新讲', tags: ['studio:companion-generated', 'requires_blind_review'],
      updatedAt: '2027-06-05T08:00:00Z',
      basis: [{ id: srcConcept!, rev: 1, epoch: '0', type: 'content.asset' }],
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '系统合外力为零时动量守恒' } }],
    }, [...TEACH]);
    await recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: stableId('wc3-br'), stepKey: 'pass-appTb',
      label: 'faculty-blind-review-v1', input: { targetArtifactId: approvedTb!, targetRev: 1 },
      result: { value: { output: { verdict: 'pass', findings: [] } } },
    });
    // 2. Approved emergency card.
    await seedStudioFact(tx, tick, cardId!, 'content.textbookPage', {
      title: '动量考前急救卡', tags: ['kb-gardening-emergency-card'], updatedAt: '2027-06-05T08:00:00Z',
      basis: [{ id: srcConcept!, rev: 1, epoch: '0', type: 'content.asset' }],
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '3分钟检查：先画受力再定系统' } }],
    }, [...TEACH]);
    // 3. Prepared classroom (active, non-fallback handout, verified conceptId).
    await seedStudioFact(tx, tick, clsId!, 'activity.classroom', {
      version: 2, topic: '动量碰撞微课', minutes: 15, status: 'active', conceptIds: [srcConcept!],
      sessionId: id('c3', 'sess'), lastTurnId: id('c3', 'turn'), prepRationale: '高频错题补课',
      steps: [{ id: 's1', title: '直觉', status: 'pending' }], plans: [],
      handout: {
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
      },
    }, [...TEACH]);
    // 4. Conceptual surgery plan (finding blackboardEntry with verified refs).
    await seedStudioFact(tx, tick, surgeryId!, blackboardEntryType, {
      kind: 'finding', summary: '安静概念手术预案：动量守恒',
      detail: '用反例辨析外力冲量与系统内力，纠正动量与动能混淆。',
      refs: [{ id: srcConcept!, rev: 1 }], ownerRunId: 'wc3-run', entryVersion: 1,
    }, [...TEACH]);

    // Negative controls: draft-only blackboard, draft textbook, failed blind review, fallback classroom, storage card.
    await seedStudioFact(tx, tick, draftBbId!, blackboardEntryType, {
      kind: 'question', summary: '草稿待审', draft: { pageId: approvedTb!, input: { title: '草稿' } },
      refs: [{ id: srcConcept!, rev: 1 }], ownerRunId: 'wc3-run', entryVersion: 1,
    }, [...TEACH]);
    await seedStudioFact(tx, tick, draftTbId!, 'content.textbookPage', {
      title: '草稿教材', tags: ['status:draft'],
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '草稿正文' } }],
    }, [...TEACH]);
    await seedStudioFact(tx, tick, failReviewTbId!, 'content.textbookPage', {
      title: '未过盲审教材', tags: ['studio:companion-generated'],
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '未过盲审正文' } }],
    }, [...TEACH]);
    await recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: stableId('wc3-br'), stepKey: 'rework-failTb',
      label: 'faculty-blind-review-v1', input: { targetArtifactId: failReviewTbId!, targetRev: 1 },
      result: { value: { output: { verdict: 'rework', findings: [{ severity: 'blocker' }] } } },
    });
    await seedStudioFact(tx, tick, fallbackClsId!, 'activity.classroom', {
      version: 2, topic: '降级课堂', minutes: 15, status: 'active',
      sessionId: id('c3', 'sess2'), lastTurnId: id('c3', 'turn2'),
      steps: [{ id: 's1', title: '降级', status: 'pending' }], plans: [],
      handout: {
        version: 2, rev: 1, source: 'fallback',
        blocks: [{ id: 's1', kind: 'explanation', title: '降级', status: 'unpresented', markdown: '默认模板' }],
      },
    }, [...TEACH]);
    await seedStudioFact(tx, tick, pendingTbId!, 'content.textbookPage', {
      title: '待审教材', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '等待本人确认' } }],
    }, [...TEACH]);
    await seedStudioFact(tx, tick, storageCardId!, 'content.textbookPage', {
      title: '仅存储急救卡', tags: ['kb-gardening-emergency-card'],
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '未授权教学' } }],
    }, [...STORE]);
  }));
  // Create a pending proposal targeting pendingTbId (exposure must NOT substitute for pending approval!).
  await comp.sendAs('content.reviseTextbookPage', 'pend-prop', {
    id: pendingTbId!, expectedRev: 1, clientEditSeq: 1,
    edits: [{ kind: 'rewrite', blockId: 'b1', body: { kind: 'text', text: '待审改稿' } }],
  }, 'companion');

  // S2: real faculty-artifacts blind review persists targetArtifactId/targetRev; reject stale/missing rev & >32 scan.
  const [, compMod, contentMod] = mods;
  const unreviewedAiTb = id('c3', 'unreviewed-ai-tb');
  const noRevPassTb = id('c3', 'no-rev-pass-tb');
  const realReviewedTb = id('c3', 'real-reviewed-tb');
  const realSrc = id('c3', 'real-src-mat');
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, realSrc, 'activity.textMaterial', {
      title: '牛顿力学原件', text: '合外力等于动量变化率，用于真实盲审。',
    }, [...BG]);
    await seedStudioFact(tx, tick, unreviewedAiTb, 'content.textbookPage', {
      title: '未盲审AI教材', tags: ['studio:companion-generated'], updatedAt: '2027-06-05T08:00:00Z',
      basis: [{ id: srcConcept!, rev: 1, epoch: '0', type: 'content.asset' }],
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '无盲审记录的 AI 教材' } }],
    }, [...TEACH]);
    await seedStudioFact(tx, tick, noRevPassTb, 'content.textbookPage', {
      title: '缺失rev盲审教材', tags: ['studio:companion-generated'], updatedAt: '2027-06-05T08:00:00Z',
      basis: [{ id: srcConcept!, rev: 1, epoch: '0', type: 'content.asset' }],
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '旧格式无 targetRev 盲审' } }],
    }, [...TEACH]);
    await recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: stableId('wc3-br'), stepKey: 'pass-no-rev',
      label: 'faculty-blind-review-v1', input: { targetArtifactId: noRevPassTb },
      result: { value: { output: { verdict: 'pass', findings: [] } } },
    });
    // Push approvedTb pass past global 32-row window with 35 decoy blind reviews!
    for (let i = 0; i < 35; i += 1) {
      await recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: stableId('wc3-decoy'), stepKey: `decoy-${i}`,
        label: 'faculty-blind-review-v1',
        input: { targetArtifactId: id('c3', `decoy-art-${i}`), targetRev: 1 },
        result: { value: { output: { verdict: 'pass', findings: [] } } },
      });
    }
  }));
  // Run real openFacultyArtifacts().reviewChildArtifact and verify persisted targetArtifactId + targetRev.
  const brCfg = openStudioTestConfig('wc3-br-cfg-');
  brCfg.writeSettings({
    version: 2, activeProviderId: 'default', mcpServers: [],
    providers: [{
      id: 'default', label: '本地盲审', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: '', model: 'local-br', reasoningEffort: 'low', credentialRevision: 'rev-1',
    }],
  });
  brCfg.writeAccess({
    version: 1, routes: {
      default: {
        enabled: true, baseUrl: 'http://127.0.0.1:9/v1', protocol: 'openai',
        revision: 'ws-br-1', credentialRevision: 'rev-1',
      },
    },
  });
  const reviewFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    assistantJson({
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
          page: {
            title: '实测盲审教材', tags: ['studio:companion-generated'],
            basis: [{ id: realSrc, rev: 1, epoch: '0', type: 'activity.textMaterial' }],
            blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '合外力冲量等于动量增量。' } }],
          },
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
  // Check strict targetRev matching: rev=1 passes, rev=2 (stale pass) fails; missing targetRev fails; >32 scan passes!
  expect(await host.snapshot(tx => verifyBlindReviewCleared(
    tx, realReviewedTb, 1, { tags: ['studio:companion-generated'] },
  ))).toBe(true);
  expect(await host.snapshot(tx => verifyBlindReviewCleared(
    tx, realReviewedTb, 2, { tags: ['studio:companion-generated'] },
  ))).toBe(false);
  expect(await host.snapshot(tx => verifyBlindReviewCleared(
    tx, unreviewedAiTb, 1, { tags: ['studio:companion-generated'] },
  ))).toBe(false);
  expect(await host.snapshot(tx => verifyBlindReviewCleared(
    tx, noRevPassTb, 1, { tags: ['studio:companion-generated'] },
  ))).toBe(false);
  expect(await host.snapshot(tx => verifyBlindReviewCleared(
    tx, approvedTb!, 1, { tags: ['studio:companion-generated', 'requires_blind_review'] },
  ))).toBe(true);

  const svc = openOfferingArtifacts(db, { probeAudio: async () => ({ ready: false }) });
  // All 8 negative controls MUST be rejected (including unreviewed AI textbook & missing-targetRev pass).
  for (const badId of [
    draftBbId!, draftTbId!, failReviewTbId!, fallbackClsId!, pendingTbId!, storageCardId!,
    unreviewedAiTb, noRevPassTb,
  ]) {
    expect(await svc.composeDraft({ target: badId, anchor: 'inline', now })).toBeUndefined();
  }

  // Test inspect_surface, manage_offering, registerPreparedOffering, visible, manual view & exit for all 4!
  const known = new Set<string>([approvedTb!, cardId!, clsId!, surgeryId!]);
  const [inspectTool, manageTool] = offeringTools(db, {
    run: 'wc3-tool-run', background: false, known: k => known.has(k), maySend: () => true,
    authorize: async () => {}, track: () => {},
  });
  const inspTb = toolJson(await inspectTool!.execute({ target: approvedTb! }, toolCtx(1)));
  expect(inspTb).toMatchObject({ ok: true, data: { target: approvedTb!, intent: 'resume', expectedRev: 0 } });
  const upTb = toolJson(await manageTool!.execute({
    op: 'upsert', target: approvedTb!, intent: 'resume', expectedRev: 0,
    basis: inspTb.data.basis, anchor: 'focus', hours: 24,
  }, toolCtx(2)));
  expect(upTb).toMatchObject({ ok: true, data: { op: 'upsert', revision: 1 } });

  // Register the other 3 via registerPreparedOffering with #980 single-snapshot preloadedHeld verification.
  const holdSpy = vi.spyOn(memoryHolds, 'listMemoryHolds');
  const registered: { id: FactId; role: string; artifactClass: string }[] = [];
  try {
    const preloadedHeld = new Set<string>();
    for (const [target, role, artifactClass] of [
      [cardId!, 'emergency_card', 'emergency_card'],
      [clsId!, 'classroom', 'prepared_classroom'],
      [surgeryId!, 'surgery_plan', 'conceptual_surgery_plan'],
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

  // Verify manual view & zero original copying & zero gradingKey leakage for all 4 offerings.
  const factCountBeforeView = (await host.snapshot(tx => listLiveFactRows(tx, { limit: 200 }))).length;
  for (const item of registered) {
    const view = (await svc.resolveOffering(item.id, { now, device: dev, manual: true }))!;
    expect(view.view.entries[0]).toMatchObject({ role: item.role, artifactClass: item.artifactClass });
    expect(JSON.stringify(view)).not.toContain('保密判据不可泄漏');
    if (item.role === 'classroom') expect(view.actions.some(a => a.kind === 'classroom')).toBe(true);
  }
  expect((await host.snapshot(tx => listLiveFactRows(tx, { limit: 200 }))).length).toBe(factCountBeforeView);

  // Record confirmed visible exposure on emergency card & verify reconciliation stays clean.
  const leaseId = id('c3', 'lease-card');
  const cardOff = registered[0]!;
  await store.send(recordSurfaceActivity, 'claim-card', {
    id: id('c3', 'act-c'), data: {
      action: 'claim', at: now, digest: id('c3', 'dg1'), watermark: '0', surface: 'today',
      id: cardOff.id, revision: 1, planRevision: id('c3', 'pr1'), leaseId, until: now + 60_000, reservation: true,
    },
  });
  await store.send(recordSurfaceActivity, 'vis-card', {
    id: id('c3', 'act-v'), data: {
      action: 'visible', at: now + 1000, digest: id('c3', 'dg2'), watermark: '0', surface: 'today',
      id: cardOff.id, revision: 1, planRevision: id('c3', 'pr1'), leaseId, until: now + 60_000, reservation: true,
    },
  });
  const report = await host.snapshot(tx => reconcileSurfaceOfferings(tx, { now: now + 2000 }));
  expect(report.denominators.confirmedVisibleExposures).toBe(1);
  expect(report.invariants.allZero).toBe(true);

  // Withdraw via manage_offering -> immediate exit!
  const inspWithdraw = toolJson(await inspectTool!.execute({ target: approvedTb! }, toolCtx(3)));
  const wd = toolJson(await manageTool!.execute({
    op: 'withdraw', target: approvedTb!, intent: 'resume', expectedRev: 1, basis: inspWithdraw.data.basis,
  }, toolCtx(4)));
  expect(wd).toMatchObject({ ok: true, data: { op: 'withdraw', revision: 2 } });

  // Memory hold on shared source concept immediately exits emergency card, prepared classroom & surgery plan!
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, holdId!, 'companion.memoryHold', { target: srcConcept!, held: true }, [...STORE])));
  for (const item of registered) {
    expect(await svc.resolveOffering(item.id, { now: now + 3000, device: dev, manual: true })).toBeUndefined();
    expect(await host.snapshot(tx => readOffering(tx, item.id, now + 3000))).toBeDefined();
  }
});
