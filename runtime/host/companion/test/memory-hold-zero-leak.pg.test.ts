import { listScopedUnderstandingIds } from '../../knowledge/context-regions.ts';
import { expect, vi } from 'vitest';
import { parseManifest } from '@mangekyo/kernel';
import { readLearnerClock } from '@mangekyo/kernel/host-api';
import { teachingMemoryBasis } from '../../knowledge/teaching-memory-basis.ts';
import { workspaceInput } from '../workspace-agent.ts';
import { openTurnMemory } from '../memory-management.ts';
import { adaptWorkspaceResult } from '@mangekyo/teaching/learning-tools';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { stableId, studioLearner } from '../../core/identity.ts';
import { createLearnerContextAssembler, previewLearnerContext } from '../../knowledge/learner-context.ts';
import { recallLearnerMemory, type MemoryIntent, type RegionPage } from '../../knowledge/learner-context.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';

type Bundle = {
  data: Record<string, unknown[]>;
  omitted: { region: string; reason: string; cause?: string; count?: number; expand?: RegionPage }[];
};

type GatewayExtra = { expand?: RegionPage; beliefTools?: boolean };

studioPgTest('memory gateway memoryHold zero-leak covers management, history, planning, and tutoring expand on PG18', async db => {
  const modules = await loadStudioTestModules('activity', 'companion', 'content', 'learner', 'plan');
  const { send } = studioTestCommands(db, modules, 'mh', 'teaching');
  const id = (key: string) => factId(stableId('memory-hold-zero-leak', key));

  const paperId = id('paper'), attemptId = id('attempt');
  await send('activity.saveWorkbookPaper', 'paper', {
    id: paperId,
    data: {
      title: '零泄漏小测', materialId: null, savedAt: '2026-12-11T00:00:00.000Z',
      questions: [{ id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null, explanation: null }],
    },
  }, 'storage');
  await send('activity.setWorkspaceTeaching', 'paper-use', { id: paperId, expectedRev: 1, enabled: true }, 'storage');
  await send('activity.submitWorkbookAttempt', 'attempt', {
    id: attemptId,
    data: { paperId, requestId: 'mh-attempt-1', submittedAt: '2026-12-11T00:01:00.000Z', answers: { q1: '2' } },
  }, 'storage');
  await send('activity.setWorkspaceTeaching', 'attempt-use', { id: attemptId, expectedRev: 1, enabled: true }, 'storage');

  const turnId = id('turn');
  const expires = new Date(Date.now() + 86_400_000).toISOString();
  const heldHypothesis = '被冻结的假设文本不应泄漏';
  const openHypothesis = '可回忆的假设文本可以出现';
  const heldMemory = '被冻结的旧记忆断言不应泄漏';
  const openMemory = '可回忆的旧记忆断言可以出现';
  const heldLearnerPref = '被冻结的偏好声明不应泄漏';
  const openLearnerPref = '可回忆的偏好声明可以出现';
  const heldPrefClaim = '被冻结的偏好规则不应泄漏';
  const openPrefClaim = '可回忆的偏好规则可以出现';
  const heldClaim = '被冻结的主权断言不应泄漏';
  const openClaim = '可回忆的主权断言可以出现';
  const turnAnswer = [heldPrefClaim, openPrefClaim, heldClaim, openClaim].join('；');
  const heldIds = {
    hypothesis: id('hypothesis-held'), memory: id('memory-held'), learnerPref: id('learner-pref-held'),
    prefClaim: id('pref-claim-held'), claim: id('claim-held'),
  };

  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = seedStudioFact.bind(null, tx, tick);
    await seed(turnId, 'activity.studyTurn', {
      sessionId: turnId, caseId: 'companion', parentId: null, answer: turnAnswer, memoryVersion: 1,
      workspaceRevision: 'w1', allowBackgroundUnderstanding: true, model: 'm', baseUrl: 'http://127.0.0.1:4000/v1',
    }, ['storage', 'teaching', 'background-research']);
    const turnEvidence = (text: string) => ({
      id: turnId, rev: 1, accessEpoch: '0', start: turnAnswer.indexOf(text), excerpt: text,
    });
    const directive = (held: boolean, key: string, category: 'preference' | 'claim', text: string) =>
      seed(id(key), 'companion.claim', structuredClaim({
        action: 'remember', category, origin: 'turn', authority: 'directive', text, sticky: text === openClaim,
        scope: { kind: 'general' }, valid_until: null, supersedes: null, evidence_refs: [turnEvidence(text)],
      }), ['storage', 'teaching']);
    await directive(false, 'pref-claim-open', 'preference', openPrefClaim);
    await directive(true, 'pref-claim-held', 'preference', heldPrefClaim);
    await directive(false, 'claim-open', 'claim', openClaim);
    await directive(true, 'claim-held', 'claim', heldClaim);
    await seed(id('learner-pref-open'), 'learner.preference',
      { text: openLearnerPref, tags: [], scope: {} }, ['storage', 'teaching']);
    await seed(heldIds.learnerPref, 'learner.preference',
      { text: heldLearnerPref, tags: [], scope: {} }, ['storage', 'teaching']);

    const attemptEvidence = { id: attemptId, rev: 2, accessEpoch: '1', itemId: 'q1', direction: 'support' as const };
    const assertion = (key: string, text: string) => seed(id(key), 'companion.memoryAssertion', {
      text, scope: { subject: '物理', validUntil: expires }, links: [{ kind: 'source', id: attemptId }], evidence: [attemptEvidence],
    }, ['storage', 'teaching']);
    await assertion('memory-open', openMemory);
    await seed(id('malformed'), 'companion.memoryAssertion', {
      text: '缺少范围的旧断言', links: [{ kind: 'source', id: attemptId }], evidence: [attemptEvidence],
    }, ['storage', 'teaching']);
    await seed(heldIds.memory, 'companion.memoryAssertion', {
      text: heldMemory, scope: { subject: '物理' }, links: [{ kind: 'source', id: attemptId }], evidence: [attemptEvidence],
    }, ['storage', 'teaching']);

    const hypothesis = (key: string, text: string) => seed(id(key), 'companion.memoryAssertion', {
      version: 2, kind: 'observation', text, scope: { kind: 'general' }, ttl: null, sticky: false,
      undo_token: id(`${key}-undo`),
      evidence_refs: [{ id: attemptId, rev: 2, accessEpoch: '1', anchor: 'q1', excerpt: '2', direction: 'support' }],
      belief: { turn: turnId, supersedes: null, forgotten: false },
    }, ['storage', 'teaching']);
    await hypothesis('hypothesis-open', openHypothesis);
    await seed(id('state-open'), 'companion.memoryAssertion', {
      version: 2, kind: 'state', text: '只在今天生效的临时状态', scope: { kind: 'general' }, ttl: expires, sticky: false,
      undo_token: id('state-undo'),
      evidence_refs: [{ id: turnId, rev: 1, accessEpoch: '0', anchor: 'message', excerpt: openClaim, direction: 'support' }],
    }, ['storage', 'teaching']);
    await seed(id('string-version'), 'companion.memoryAssertion', {
      version: '2', kind: 'state', text: '字符串版本', scope: { kind: 'general' }, ttl: expires,
    }, ['storage', 'teaching']);
    await hypothesis('hypothesis-held', heldHypothesis);

    for (const [key, target] of Object.entries(heldIds))
      await seed(id(`hold-${key}`), memoryHoldType, { target, held: true }, ['storage']);
  }));

  await db.snapshot({ learner: studioLearner }, async tx => {
    const result = await listScopedUnderstandingIds(tx, 'companion.memoryAssertion', null);
    expect(result.rows).toEqual([{ id: id('state-open') }]);
  });

  let sequence = 0;
  const gateway = (intent: MemoryIntent, extra: GatewayExtra = {}) => recallLearnerMemory({
    db, owner: { kind: 'session', id: stableId('mh-session', `${intent}:${sequence++}`), step: 'memory' },
    scope: { preference: { subject: '物理' }, links: [], attempt: { id: attemptId, itemId: 'q1' } },
    intent, maxBytes: 8192, maySend: () => true, authorize: async () => {}, ...extra,
  });
  const bundleOf = (packet: Awaited<ReturnType<typeof recallLearnerMemory>>) => {
    expect(packet).toBeDefined();
    return packet!.bundle as Bundle;
  };
  const heldOmission = (bundle: Bundle) => expect(bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'held' }));
  const regionText = (bundle: Bundle, region: string) => JSON.stringify(bundle.data[region] ?? []);
  const noHeldText = (bundle: Bundle, ...texts: string[]) => {
    const all = JSON.stringify(bundle.data);
    for (const text of texts) expect(all).not.toContain(text);
  };

  const management = bundleOf(await gateway('management', { beliefTools: true }));
  expect(regionText(management, 'claims')).toContain(openHypothesis);
  expect(regionText(management, 'claims')).not.toContain(heldHypothesis);
  noHeldText(management, heldHypothesis);
  heldOmission(management);
  const locked = id('claim-open');
  expect(management.data.claims).toContainEqual(expect.objectContaining({ id: locked, edit: 'learner_only' }));
  const answer = '请撤回这条记录';
  const turnMemory = openTurnMemory({
    db, answer, turn: turnId, source: { rev: 1, accessEpoch: '0' },
    authorize: async () => {}, belief: { opened: () => false, maySend: () => true },
    retrieve: async () => { throw new Error('Already delivered'); },
  });
  const unseen = await turnMemory.execute('save_belief', {
    action: 'forget', category: 'directive', supersedes: locked, quote_excerpt: answer,
  }, 0);
  expect(JSON.parse(unseen)).toMatchObject({
    code: 'evidence_not_opened', next: { tool: 'read_context', args: { intent: 'management' } },
  });
  expect(turnMemory.hasPending()).toBe(false);
  turnMemory.restore({ candidates: [{ id: locked, type: 'companion.claim', rev: 1, epoch: '0' }] });
  const raw = await turnMemory.execute('save_belief', {
    action: 'forget', category: 'directive', supersedes: locked, quote_excerpt: answer,
  }, 2);
  expect(adaptWorkspaceResult(raw, 'save_belief')).toMatchObject({
    ok: false, code: 'access_revoked', field: 'supersedes', selfHeal: { code: 'learner_confirmation' },
    next: { tool: 'read_context', args: { intent: 'management' } },
  });
  expect(turnMemory.hasPending()).toBe(false);

  const history = bundleOf(await gateway('history'));
  expect(regionText(history, 'memory')).toContain(openMemory);
  expect(regionText(history, 'memory')).toContain('只在今天生效的临时状态');
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(Date.parse(expires));
  try {
    noHeldText(bundleOf(await gateway('history')), '只在今天生效的临时状态');
  } finally {
    vi.useRealTimers();
  }
  expect(regionText(history, 'memory')).not.toContain(heldMemory);
  noHeldText(history, heldMemory, '缺少范围的旧断言');
  heldOmission(history);

  const planning = bundleOf(await gateway('planning'));
  expect(regionText(planning, 'preferences')).toContain(openLearnerPref);
  expect(regionText(planning, 'preferences')).toContain(openPrefClaim);
  expect(regionText(planning, 'preferences')).not.toContain(heldLearnerPref);
  expect(regionText(planning, 'preferences')).not.toContain(heldPrefClaim);
  expect(regionText(planning, 'claims')).toContain(openClaim);
  expect(regionText(planning, 'claims')).not.toContain(heldClaim);
  noHeldText(planning, heldLearnerPref, heldPrefClaim, heldClaim);
  heldOmission(planning);

  const tutoring = bundleOf(await gateway('tutoring'));
  const pageFor = (region: string) => {
    const found = tutoring.omitted.find(item => item.region === region && item.expand);
    expect(found).toBeDefined();
    return found!.expand!;
  };
  const preferencesExpanded = bundleOf(await gateway('tutoring', { expand: pageFor('preferences') }));
  expect(regionText(preferencesExpanded, 'preferences')).toContain(openLearnerPref);
  expect(regionText(preferencesExpanded, 'preferences')).toContain(openPrefClaim);
  expect(regionText(preferencesExpanded, 'preferences')).not.toContain(heldLearnerPref);
  expect(regionText(preferencesExpanded, 'preferences')).not.toContain(heldPrefClaim);
  noHeldText(preferencesExpanded, heldLearnerPref, heldPrefClaim);
  heldOmission(preferencesExpanded);

  const memoryExpanded = bundleOf(await gateway('tutoring', { expand: pageFor('memory') }));
  expect(regionText(memoryExpanded, 'memory')).toContain(openMemory);
  expect(regionText(memoryExpanded, 'memory')).not.toContain(heldMemory);
  noHeldText(memoryExpanded, heldMemory);
  heldOmission(memoryExpanded);

  const copilot = () => previewLearnerContext(db, 'copilot');
  const before = await copilot();
  const rendered = before.blocks.map(b => b.renderedText).join('\n');
  for (const word of [heldHypothesis, heldMemory, heldClaim, heldLearnerPref, heldPrefClaim]) expect(rendered).not.toContain(word);
  for (const word of [openHypothesis, openMemory, openClaim, openPrefClaim]) expect(rendered).toContain(word);
  await db.tx({ learner: studioLearner }, async tx => {
    const gatherTick = await readLearnerClock(tx);
    for (const key of ['state-open', 'memory-open']) {
      const inputs = before.witnesses.filter(w => w.id === id(key) || w.id === (key === 'state-open' ? turnId : attemptId)).map(workspaceInput);
      const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: 'teaching', gatherTick, inputs });
      const basis = () => teachingMemoryBasis(tx, manifest, turnId);
      expect((await basis())?.ids.has(id(key)), key).toBe(true);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expires));
      try {
        expect(await basis()).toBeUndefined();
      } finally {
        clock.mockRestore();
      }
    }
  });
  await send('activity.setWorkspaceTeaching', 'attempt-off', { id: attemptId, expectedRev: 2, enabled: false }, 'storage');
  const revoked = await copilot();
  const remaining = revoked.blocks.map(b => b.renderedText).join('\n');
  expect(remaining).not.toContain(openHypothesis);
  expect(remaining).not.toContain(openMemory);
  expect(remaining).toContain(openClaim);
  expect(before.witnesses).toContainEqual(expect.objectContaining({ id: attemptId, rev: 2, epoch: '1' }));
});


studioPgTest('MAN-568 教法触发概念暂缓后装配、点读与发送依据均拒绝', async db => {
  const concept = factId(stableId('pb-hold-concept')), book = factId(stableId('pb-hold-book')), turn = factId(stableId('pb-hold-turn'));
  const sensitiveConcept = factId(stableId('pb-hold-sensitive-concept')), sensitiveBook = factId(stableId('pb-hold-sensitive-book'));
  const methodText = '受控教法步骤不应泄漏', sensitiveText = '高敏教法步骤不应泄漏';
  const expires = new Date(Date.now() + 86_400_000).toISOString();
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = seedStudioFact.bind(null, tx, tick);
    await seed(turn, 'activity.studyTurn', {
      sessionId: turn, caseId: 'companion', parentId: null, answer: '请用折射法', memoryVersion: 1,
      workspaceRevision: 'w1', model: 'm', baseUrl: 'http://127.0.0.1:4000/v1',
    }, ['storage', 'teaching']);
    await seed(concept, 'activity.workspaceEntry', {
      kind: 'concept', title: '折射', body: '光的折射', tags: [], links: [], basis: [],
    }, ['storage', 'teaching']);
    await seed(book, 'learner.playbook', {
      status: 'verified', strategyId: '折射法', strategy_steps: [methodText],
      scope: { triggerConcepts: [concept] }, governance: { ttlUntil: expires },
    }, ['storage', 'teaching']);
    await seed(sensitiveConcept, 'activity.workspaceEntry', {
      kind: 'concept', title: '光谱', body: '光的色散', tags: [], links: [], basis: [],
    }, ['storage', 'teaching']);
    await seed(sensitiveBook, 'learner.playbook', {
      status: 'verified', strategyId: '光谱法', strategy_steps: [sensitiveText], sensitivity: 'high',
      scope: { triggerConcepts: [sensitiveConcept] }, governance: { ttlUntil: expires },
    }, ['storage', 'teaching']);
  }));
  const assemble = () => db.snapshot({ learner: studioLearner }, tx => createLearnerContextAssembler(tx, {
    companionRecall: { carePaused: false, maySend: () => true, scene: 'companion_turn', turnId: turn },
  }).assemble({
    surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], anchorIds: [concept],
    recipientCheck: async () => true, now: new Date().toISOString(), timeZone: 'UTC',
  }));
  const before = await assemble();
  expect(before.blocks.map(block => block.renderedText).join('\n')).toContain(methodText);
  const sensitive = await db.snapshot({ learner: studioLearner }, tx => createLearnerContextAssembler(tx, {
    companionRecall: { carePaused: false, maySend: () => true, scene: 'companion_turn', turnId: turn },
  }).assemble({
    surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], anchorIds: [sensitiveConcept],
    recipientCheck: async () => true, now: new Date().toISOString(), timeZone: 'UTC',
  }));
  expect(JSON.stringify(sensitive)).not.toContain(sensitiveText);
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, stableId('pb-hold-hold'), memoryHoldType, { target: concept, held: true }, ['storage']),
  ));
  const after = await assemble();
  expect(JSON.stringify(after)).not.toContain(methodText);
  expect(after.omissions).toContainEqual(expect.objectContaining({ blockId: 'B5', cause: 'held' }));
  const packet = await recallLearnerMemory({
    db, owner: { kind: 'session', id: stableId('pb-hold-read'), step: 'memory' },
    scope: { preference: {}, links: [], conditions: [] }, intent: 'tutoring', maxBytes: 8192,
    maySend: () => true, authorize: async () => {}, toolRead: true, scene: 'companion_turn',
    retrievalQuery: '折射', retrievalAnchors: [concept], method: { id: book, rev: 1, epoch: '0' },
  });
  expect(packet).toBeDefined();
  expect(JSON.stringify(packet!.bundle)).not.toContain(methodText);
  expect(JSON.stringify(packet!.bundle.omitted)).toContain('held');
  await db.snapshot({ learner: studioLearner }, async tx => {
    const gatherTick = await readLearnerClock(tx);
    const manifest = parseManifest({
      version: 1, learner: tx.learner, purpose: 'teaching', gatherTick,
      inputs: [workspaceInput({ id: book, rev: 1, epoch: '0', type: 'learner.playbook' })],
    });
    expect(await teachingMemoryBasis(tx, manifest, turn)).toBeUndefined();
  });
});
