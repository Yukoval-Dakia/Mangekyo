import { expect } from 'vitest';
import {
  commandId, derivationId, factId, parseManifest, readLearnerClock, storeSettledValue, workerStorage,
  type Json,
} from '@mangekyo/kernel/host-api';
import { evaluateLinkBeforeCreate } from '@mangekyo/executor-memory-engine/link-before-create';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { openCarePause } from '../../core/care-pause.ts';
import {
  handleUnifiedProposalDecision, signClassroomUndo, textbookUndoToken, undoClassroomPatch, undoOvernight,
} from '../../core/decisions.ts';
import { methodName, slotType, stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { readTeachingTurn } from '../../core/reading.ts';
import {
  confirmStudyMethodSave, executeStudyMethodTool, studyMethodRoutePack,
} from '../../core/study-method.ts';
import { priorDiscussion } from '../../knowledge/discussion-history.ts';
import { readCurrentLearningObject } from '../../knowledge/current-learning-object.ts';
import {
  createLearnerContextAssembler, jitWitnessesCurrent, recallLearnerMemory,
} from '../../knowledge/learner-context.ts';
import { readRecallPreview } from '../../knowledge/recall-preview.ts';
import { teachingMemoryBasis } from '../../knowledge/teaching-memory-basis.ts';
import { openTurnMemory } from '../memory-management.ts';
import { workspaceInput } from '../workspace-agent.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

const id = (key: string) => factId(stableId('man621-pg', key));

studioPgTest('MAN-621 Part 1: recall/preview/assembly/pre-send matrix, management & carePause expiry', async db => {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  const { send } = studioTestCommands(db, [activity, companion], 'man621-cmd', 'teaching');
  const carePause = openCarePause(db, companion);
  const host = studioHost(db);
  const page = id('page'), authTurn = id('auth-turn'), chatTurn = id('chat-turn');
  const bareDistressTurn = id('bare-distress');
  const unknownSensTurn = id('unknown-sens'), storageOnlyTurn = id('storage-only'), holdTurn = id('held-turn');
  const currentTurn = id('current-turn'), restrictedClaim = id('restricted-claim');
  const restrictedHyp = id('restricted-hyp');
  const nowIso = new Date().toISOString();
  const base = {
    caseId: 'companion', parentId: null, model: 'm', baseUrl: 'https://example.test/v1',
    memoryVersion: 1, workspaceRevision: 'ws-1',
  };

  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, page, 'content.textbookPage', {
      title: '二次函数配方', basis: [], blocks: [],
    }, ['storage', 'teaching']);
  }));
  const opened = await host.snapshot(tx =>
    readCurrentLearningObject(tx, { kind: 'page', id: page, rev: 1 }, () => true));
  expect(opened).toBeDefined();
  const obj = { kind: 'page' as const, id: page, rev: 1, basisDigest: opened!.basisDigest };
  const authText = '书里写「他彻底崩溃了」，我并没有情绪失控，只是在问二次函数配方怎么拆项。';
  const chatText = '普通聊天提到函数方程跟读连播回听';
  const bareDistressText = '昨晚没合眼，今天看窗外发呆一整天';
  const hiddenDistress = '最近晚上总是盯着天花板到天亮，什么都提不起劲';
  const hiddenMultilingual = "Je n'en peux plus aujourd'hui";
  const hiddenHeld = '暂缓的二次函数配方笔记';

  await send('activity.submitTurn', 'bare-distress', {
    id: bareDistressTurn,
    data: { ...base, sessionId: id('sess-bare'), answer: bareDistressText, allowBackgroundUnderstanding: true },
  });
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, authTurn, 'activity.studyTurn', studyTurn({
      ...base, sessionId: id('sess-prev'), answer: authText,
      allowBackgroundUnderstanding: true, currentObject: obj, sensitivity: 'learning',
      submittedAtMs: Date.now() - 60_000,
    }), ['storage', 'teaching']);
    const manifest = parseManifest({
      version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
      inputs: [{ kind: 'fact', id: authTurn, rev: 1, accessEpoch: '0', mode: 'following' }],
    });
    await storeSettledValue(tx, tick, {
      slotType, key: authTurn,
      id: derivationId(stableId('man621-deriv', authTurn)), deriver: methodName, scope: {},
      value: { action: 'companion_reply', message: '已收到' } as Json, manifest, kind: 'publish', previous: null,
    }, { async onSlotChanged() {} });
    await seedStudioFact(tx, tick, chatTurn, 'activity.studyTurn', studyTurn({
      ...base, sessionId: id('sess-chat'), answer: chatText, submittedAtMs: Date.now() - 50_000,
    }), ['storage', 'teaching']);
    await seedStudioFact(tx, tick, unknownSensTurn, 'activity.studyTurn', studyTurn({
      ...base, sessionId: id('sess-priv'), answer: hiddenDistress,
      allowBackgroundUnderstanding: true, currentObject: obj, sensitivity: 'unknown',
      submittedAtMs: Date.now() - 40_000,
    }), ['storage', 'teaching']);
    await seedStudioFact(tx, tick, storageOnlyTurn, 'activity.studyTurn', studyTurn({
      ...base, sessionId: id('sess-store'), answer: hiddenMultilingual,
      allowBackgroundUnderstanding: true, currentObject: obj, submittedAtMs: Date.now() - 30_000,
    }), ['storage']);
    await seedStudioFact(tx, tick, holdTurn, 'activity.studyTurn', studyTurn({
      ...base, sessionId: id('sess-hold'), answer: hiddenHeld,
      allowBackgroundUnderstanding: true, currentObject: obj, submittedAtMs: Date.now() - 20_000,
    }), ['storage', 'teaching']);
    await seedStudioFact(
      tx, tick, id('hold-marker'), 'companion.memoryHold', { target: holdTurn, held: true }, ['storage'],
    );
    await seedStudioFact(tx, tick, restrictedClaim, 'companion.claim', structuredClaim({
      action: 'remember', category: 'preference', authority: 'directive', origin: 'turn',
      text: authText, sensitivity: 'unknown', scope: { kind: 'general' },
      evidence_refs: [{ id: authTurn, rev: 1, accessEpoch: '0', excerpt: authText, start: 0 }],
      supersedes: null,
    }), ['storage', 'teaching']);
    await seedStudioFact(tx, tick, restrictedHyp, 'companion.memoryAssertion', {
      version: 2, kind: 'observation', text: '受限假设不可经management外发', sensitivity: 'unknown',
      scope: { kind: 'general' }, ttl: null, sticky: false, undo_token: id('hyp-undo'),
      evidence_refs: [{ id: authTurn, rev: 1, accessEpoch: '0', anchor: 'message',
        excerpt: authText.slice(0, 10), direction: 'support' }],
      belief: { turn: authTurn, supersedes: null, forgotten: false },
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, id('allowed-claim'), 'companion.claim', structuredClaim({
      action: 'remember', category: 'preference', authority: 'directive', origin: 'turn',
      text: authText, scope: { kind: 'general' },
      evidence_refs: [{ id: authTurn, rev: 1, accessEpoch: '0', excerpt: authText, start: 0 }],
      supersedes: null,
    }), ['storage', 'teaching']);
  }));
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, currentTurn, 'activity.studyTurn', studyTurn({
      ...base, sessionId: id('sess-now'), answer: '继续看二次函数配方',
      allowBackgroundUnderstanding: true, currentObject: obj, submittedAtMs: Date.now(),
    }), ['storage', 'teaching']);
  }));

  await host.snapshot(async tx => {
    const authPrev = await readRecallPreview(tx, authTurn, 1, '0');
    expect(authPrev?.excerpt).toContain('二次函数配方');
    expect(authPrev?.excerpt).toContain('彻底崩溃');
    for (const denied of [
      chatTurn, bareDistressTurn, unknownSensTurn, storageOnlyTurn, holdTurn, restrictedClaim, restrictedHyp,
    ]) {
      expect(await readRecallPreview(tx, denied, 1, '0'), denied).toBeUndefined();
    }
    const priorOnlyDenied = await priorDiscussion(tx, currentTurn, page, new Set([authTurn, holdTurn]), () => true);
    expect(priorOnlyDenied).toEqual([]);
    const assembled = await createLearnerContextAssembler(tx, {
      companionRecall: {
        carePaused: false, maySend: () => true, sessionId: id('sess-now'), turnId: currentTurn, workspace: true,
      },
      candidates: [{ blockId: 'B7', provenance: 'system_inferred', text: '无依据注入候选', sourceLabel: '伪造', priority: 1 }],
    }).assemble({
      surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'],
      query: '二次函数配方 函数 跟读 窗外发呆', currentObject: { id: page, rev: 1, kind: 'page' },
      recipientCheck: async () => true, now: nowIso, timeZone: 'Asia/Shanghai',
    });
    const rendered = assembled.blocks.map(b => b.renderedText).join('\n');
    expect(rendered).toContain('二次函数配方');
    expect(rendered).toContain('彻底崩溃');
    for (const leak of [
      chatText, bareDistressText, hiddenDistress, hiddenMultilingual, hiddenHeld,
      '受限假设不可经management外发', '无依据注入候选',
    ]) {
      expect(rendered).not.toContain(leak);
    }
    for (const deniedTurn of [unknownSensTurn, bareDistressTurn]) {
      expect(await jitWitnessesCurrent(tx, [
        { id: deniedTurn, rev: 1, epoch: '0', type: 'activity.studyTurn', mode: 'following' },
      ], () => true), deniedTurn).toBe(false);
    }
    const gatherTick = await readLearnerClock(tx);
    for (const [fid, ftype] of [
      [restrictedClaim, 'companion.claim'], [bareDistressTurn, 'activity.studyTurn'],
    ] as const) {
      const badManifest = parseManifest({
        version: 1, learner: studioLearner, purpose: 'teaching', gatherTick,
        inputs: [workspaceInput({ id: fid, rev: 1, epoch: '0', type: ftype })],
      });
      expect(await teachingMemoryBasis(tx, badManifest, currentTurn), fid).toBeUndefined();
    }
  });

  // Security 4: management intent enforces fail-closed sensitivity & carePause suppression:
  const readMgmt = (step: string) => recallLearnerMemory({
    db, owner: { kind: 'session', id: id('mgmt-sess'), step },
    scope: { preference: {}, links: [] }, intent: 'management', beliefTools: true,
    maxBytes: 8192, maySend: () => true, authorize: async () => {},
  });
  const mgmtOpen = JSON.stringify((await readMgmt('open'))?.bundle.data ?? {});
  expect(mgmtOpen).toContain(id('allowed-claim'));
  expect(mgmtOpen).not.toContain(restrictedClaim);
  expect(mgmtOpen).not.toContain(restrictedHyp);

  await carePause.pause('man621-pause');
  await host.snapshot(async tx => {
    expect(await readRecallPreview(tx, authTurn, 1, '0')).toBeUndefined();
    expect(await priorDiscussion(tx, currentTurn, page, new Set(), () => true)).toEqual([]);
  });
  const mgmtPaused = JSON.stringify((await readMgmt('paused'))?.bundle.data ?? {});
  expect(mgmtPaused).not.toContain(id('allowed-claim'));
  expect(mgmtPaused).not.toContain(restrictedClaim);
  expect(mgmtPaused).not.toContain(restrictedHyp);
  await carePause.resume();
  await host.snapshot(async tx => {
    expect((await readRecallPreview(tx, authTurn, 1, '0'))?.excerpt).toContain('二次函数配方');
    expect(await readRecallPreview(tx, unknownSensTurn, 1, '0')).toBeUndefined();
  });

  // Security 2: naturally expired companion.carePause (expiresAt <= now) restores recall & omits B0 pause guard:
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(
    tx, tick, id('expired-pause'), 'companion.carePause',
    { active: true, scope: 'nudges_and_paid_background', expiresAt: new Date(Date.now() - 60_000).toISOString() },
    ['storage'],
  )));
  await host.snapshot(async tx => {
    expect((await readRecallPreview(tx, authTurn, 1, '0'))?.excerpt).toContain('二次函数配方');
    const afterExpiry = await createLearnerContextAssembler(tx, {
      companionRecall: {
        carePaused: false, maySend: () => true, sessionId: id('sess-now'), turnId: currentTurn, workspace: true,
      },
    }).assemble({
      surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'],
      query: '二次函数配方', currentObject: { id: page, rev: 1, kind: 'page' },
      recipientCheck: async () => true, now: new Date().toISOString(), timeZone: 'Asia/Shanghai',
    });
    const text = afterExpiry.blocks.map(b => b.renderedText).join('\n');
    expect(text).toContain('二次函数配方');
    expect(text).not.toContain('关怀暂停');
  });
});

studioPgTest('MAN-621 Part 2: study-method confirmation, hold/revoke/epoch guards & replay', async db => {
  const host = studioHost(db);
  const draft = {
    templateId: 'man621_predict_flow', version: 1, name: '预测反例法', goal: '先预测再反例核验',
    disciplineTags: ['数学'], observationRequirements: ['先写直觉'],
    steps: [
      { stepId: 's1', kind: 'predict', title: '先猜结论', promptHint: '先猜',
        observationRequired: true, blocksSpoiler: true },
      { stepId: 's2', kind: 'counterexample', title: '找反例', promptHint: '反例',
        observationRequired: true, blocksSpoiler: false },
    ],
    author: 'co_created' as const,
  };
  const nonTriggerTurns = [
    ['t-prefix', '请保存预测反例法', 'learner'],
    ['t-question', '保存预测反例法？会覆盖原版本吗？', 'learner'],
    ['t-negate', '不要保存预测反例法，先别存', 'learner'],
    ['t-quote', '书上说「请保存预测反例法」作为例子', 'learner'],
    ['t-other', '同桌让我说保存预测反例法', 'companion'],
  ] as const;

  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const [k, answer, author] of nonTriggerTurns) {
      await seedStudioFact(tx, tick, id(k), 'activity.studyTurn', {
        sessionId: id('sm-sess'), caseId: 'companion', parentId: null, answer,
        model: 'm', baseUrl: 'https://example.test/v1',
      }, ['storage', 'teaching'], { author });
    }
  }));

  for (const [k, answer] of nonTriggerTurns) {
    const turn = id(k);
    const res = await executeStudyMethodTool(host, {
      turn, step: 1, args: { ...draft, confirmedExcerpt: answer },
      authorize: async () => {}, readTurn: tx => readTeachingTurn(tx, turn),
    });
    expect(res).toMatchObject({ ok: false, code: 'access_revoked' });
  }
  type RouteHandler = (body: Record<string, unknown>, params: readonly string[],
    req: { headers: Record<string, unknown> }) => Promise<unknown>;
  const routes = new Map<string, RouteHandler>();
  studyMethodRoutePack(db)({
    get: () => {},
    post: (path: string, handler: RouteHandler) => { routes.set(path, handler); },
  } as unknown as Parameters<ReturnType<typeof studyMethodRoutePack>>[0]);
  const postSave = routes.get('/api/study-method-templates')!;
  await expect(postSave({ template: draft }, [], { headers: {} })).rejects.toMatchObject({
    status: 403, responseCode: 'learner_confirmation_required',
  });
  // Security 3: forged inline confirmation & confirmOnly without contentDigest/turn binding must fail closed:
  await expect(postSave({
    template: draft,
    confirmation: {
      confirmedByLearner: true, action: 'create', templateId: draft.templateId, version: 1, replacesVersion: null,
    },
  }, [], { headers: {} })).rejects.toMatchObject({ status: 403, responseCode: 'learner_confirmation_mismatch' });
  await expect(postSave({
    confirmOnly: true, confirmedByLearner: true, action: 'create',
    templateId: draft.templateId, version: 1, template: draft, requestId: 'forged-confirm',
  }, [], { headers: {} })).rejects.toMatchObject({ status: 403, responseCode: 'learner_confirmation_mismatch' });

  const learnerTurn = id('t-prefix');
  const receipt1 = await host.lockedTx(tx => confirmStudyMethodSave(tx, {
    confirmedByLearner: true, action: 'create', templateId: draft.templateId, version: 1,
    template: draft, requestId: 'confirm-req-1', turnId: learnerTurn, confirmedExcerpt: '请保存预测反例法',
  }));
  const receipt2 = await host.lockedTx(tx => confirmStudyMethodSave(tx, {
    confirmedByLearner: true, action: 'create', templateId: draft.templateId, version: 1,
    template: draft, requestId: 'confirm-req-1', turnId: learnerTurn, confirmedExcerpt: '请保存预测反例法',
  }));
  expect(receipt2).toEqual(receipt1);
  await expect(host.lockedTx(tx => confirmStudyMethodSave(tx, {
    confirmedByLearner: true, action: 'create', templateId: draft.templateId, version: 1,
    template: { ...draft, name: '改名模板' }, requestId: 'confirm-req-1',
    turnId: learnerTurn, confirmedExcerpt: '请保存预测反例法',
  }))).rejects.toMatchObject({ status: 409, responseCode: 'duplicate_request_conflict' });

  // Mismatched content or turn must fail closed:
  const wrongDraft = await executeStudyMethodTool(host, {
    turn: learnerTurn, step: 1,
    args: { ...draft, name: '篡改名称', confirmationId: receipt1.confirmationId, confirmedExcerpt: '请保存预测反例法' },
    authorize: async () => {}, readTurn: tx => readTeachingTurn(tx, learnerTurn),
  });
  expect(wrongDraft).toMatchObject({ ok: false, code: 'access_revoked' });

  // Matching confirmation succeeds and replays idempotently across steps:
  const saved1 = await executeStudyMethodTool(host, {
    turn: learnerTurn, step: 1,
    args: { ...draft, confirmationId: receipt1.confirmationId, confirmedExcerpt: '请保存预测反例法' },
    authorize: async () => {}, readTurn: tx => readTeachingTurn(tx, learnerTurn),
  });
  const saved2 = await executeStudyMethodTool(host, {
    turn: learnerTurn, step: 2,
    args: { ...draft, confirmationId: receipt1.confirmationId, confirmedExcerpt: '请保存预测反例法' },
    authorize: async () => {}, readTurn: tx => readTeachingTurn(tx, learnerTurn),
  });
  expect(saved1).toMatchObject({ ok: true, data: { template: { templateId: draft.templateId, version: 1 } } });
  expect(saved2).toEqual(saved1);

  // Access epoch bump invalidates BOTH tool AND HTTP confirmationId paths:
  await mutateFactAccess(db, [learnerTurn], { bumpEpoch: true });
  const staleEpoch = await executeStudyMethodTool(host, {
    turn: learnerTurn, step: 3,
    args: { ...draft, confirmationId: receipt1.confirmationId, confirmedExcerpt: '请保存预测反例法' },
    authorize: async () => {}, readTurn: tx => readTeachingTurn(tx, learnerTurn),
  });
  expect(staleEpoch).toMatchObject({ ok: false, code: 'access_revoked' });
  await expect(postSave({ template: draft, confirmationId: receipt1.confirmationId }, [], { headers: {} }))
    .rejects.toMatchObject({ status: 403, responseCode: 'learner_confirmation_mismatch' });

  // Revoking teaching purpose OR adding memoryHold invalidates turn-bound confirmation on both paths:
  const draft2 = { ...draft, templateId: 'man621_hold_flow' };
  const turn2 = id('t-question');
  const r2 = await host.lockedTx(tx => confirmStudyMethodSave(tx, {
    confirmedByLearner: true, action: 'create', templateId: draft2.templateId, version: 1,
    template: draft2, requestId: 'confirm-req-2', turnId: turn2, confirmedExcerpt: '保存预测反例法',
  }));
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, id('hold-sm-turn'), 'companion.memoryHold', { target: turn2, held: true }, ['storage']),
  ));
  expect(await executeStudyMethodTool(host, {
    turn: turn2, step: 1,
    args: { ...draft2, confirmationId: r2.confirmationId, confirmedExcerpt: '保存预测反例法' },
    authorize: async () => {}, readTurn: tx => readTeachingTurn(tx, turn2),
  })).toMatchObject({ ok: false, code: 'access_revoked' });
  await expect(postSave({ template: draft2, confirmationId: r2.confirmationId }, [], { headers: {} }))
    .rejects.toMatchObject({ status: 403, responseCode: 'learner_confirmation_mismatch' });
  const draft3 = { ...draft, templateId: 'man621_revoke_flow' };
  const turn3 = id('t-negate');
  const r3 = await host.lockedTx(tx => confirmStudyMethodSave(tx, {
    confirmedByLearner: true, action: 'create', templateId: draft3.templateId, version: 1,
    template: draft3, requestId: 'confirm-req-3', turnId: turn3, confirmedExcerpt: '不要保存预测反例法',
  }));
  await mutateFactAccess(db, [turn3], { purpose: ['storage'] });
  await expect(postSave({ template: draft3, confirmationId: r3.confirmationId }, [], { headers: {} }))
    .rejects.toMatchObject({ status: 403, responseCode: 'learner_confirmation_mismatch' });
});

studioPgTest('MAN-621 Parts 3 & 4: memory non-overwrite on PG & typed decision/undo boundaries', async db => {
  const host = studioHost(db);
  const oldClaim = id('old-claim'), turn = id('mem-turn');
  const vec = { model: 'fixture', vector: [1, 1, 1] };
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, oldClaim, 'companion.claim', {
      version: 1, action: 'remember', category: 'preference', authority: 'directive', origin: 'learner',
      text: '我每天早上背单词', scope: { kind: 'general' }, evidence_refs: [], supersedes: null, embedding: vec,
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, turn, 'activity.studyTurn', {
      sessionId: id('mem-sess'), caseId: 'companion', parentId: null, answer: '我每天不背单词',
      model: 'm', baseUrl: 'https://example.test/v1',
    }, ['storage', 'teaching']);
  }));
  await host.snapshot(async tx => {
    const decision = await evaluateLinkBeforeCreate(tx, {
      text: '我每天不背单词', factTypes: ['companion.claim'], incomingTier: 'explicit',
      embedding: vec, generalPreference: true,
    });
    expect(decision.decision).toBe('create');
  });
  const turnMem = openTurnMemory({
    db, answer: '我每天不背单词', turn, source: { rev: 1, accessEpoch: '0' },
    authorize: async () => {}, retrieve: async () => { throw new Error('unused'); },
  });
  const staged = await turnMem.execute('save_belief', {
    action: 'remember', category: 'directive', kind: 'preference', scope: 'general',
    text: '我每天不背单词', quote_excerpt: '我每天不背单词',
  }, 1);
  expect(JSON.parse(staged)).toMatchObject({ ok: true, status: 'pending' });
  expect(turnMem.snapshot().pending[0]?.data.supersedes).toBeNull();

  // Part 4: strict retirePlaybook protocol validation & undo typed error boundaries
  const pb = id('playbook');
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, pb, 'learner.playbook', { strategy_steps: ['先画图'], version: 1 }, ['storage']);
  }));
  const dummyHandlers = {
    canAcceptQuestionChange: async () => false,
    relationReview: { accept: async () => ({}), reject: async () => ({}) },
    textbook: { proposal: async () => ({}) },
  };
  await expect(handleUnifiedProposalDecision(
    db, dummyHandlers, `yellow:retire_playbook:retire-playbook/${pb}/notanumber`, 'accept',
  )).rejects.toMatchObject({ status: 400, responseCode: 'invalid_request' });

  const missingCmd = commandId(stableId('man621-missing-cmd'));
  await expect(undoOvernight(
    db, studioLearner, { undo_token: missingCmd }, () => Date.now(),
    async () => ({ changedAt: new Date().toISOString() }),
  )).rejects.toMatchObject({ status: 404, responseCode: 'command_not_found' });

  const page = id('tb-page');
  const exp = Date.now() + 60_000;
  const sig = await host.snapshot(async tx =>
    signClassroomUndo(await workerStorage(tx), studioLearner, page, missingCmd, exp));
  const parsed = textbookUndoToken(sig);
  if (typeof parsed !== 'string') {
    await expect(undoClassroomPatch(db, createStudioCommandHooks(), studioLearner, page, parsed))
      .rejects.toMatchObject({ status: 404 });
  }
});
