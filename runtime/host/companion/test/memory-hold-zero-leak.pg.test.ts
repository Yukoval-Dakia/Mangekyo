import { listScopedUnderstandingIds } from '../../knowledge/context-regions.ts';
import { expect, vi } from 'vitest';
import { parseManifest } from '@mangekyo/kernel';
import { derivationId, readLearnerClock, storeSettledValue, type Tick } from '@mangekyo/kernel/host-api';
import { teachingMemoryBasis } from '../../knowledge/teaching-memory-basis.ts';
import { workspaceInput } from '../workspace-agent.ts';
import { openTurnMemory } from '../memory-management.ts';
import { adaptWorkspaceResult } from '@mangekyo/teaching/learning-tools';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import {
  interventionLiftType, playbookLiftMethod, playbookLiftSlotKey,
} from '@mangekyo/module-learner/views/playbook';
import { stableId, studioLearner } from '../../core/identity.ts';
import {
  createLearnerContextAssembler, previewLearnerContext, recallLearnerMemory,
  type MemoryIntent, type RegionPage,
} from '../../knowledge/learner-context.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';

type Bundle = {
  data: Record<string, unknown[]>;
  omitted: { region: string; reason: string; cause?: string; count?: number; expand?: RegionPage }[];
};
type GatewayExtra = { expand?: RegionPage; beliefTools?: boolean; maxBytes?: number; toolRead?: boolean };

studioPgTest('memory gateway memoryHold zero-leak covers management, history, planning, and tutoring expand on PG18', async db => {
  const modules = await loadStudioTestModules('activity', 'companion', 'content', 'learner', 'plan');
  const { send } = studioTestCommands(db, modules, 'mh', 'teaching');
  const id = (key: string) => factId(stableId('memory-hold-zero-leak', key));
  const paperId = id('paper'), attemptId = id('attempt');
  await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: { title: '零泄漏小测', materialId: null,
    savedAt: '2026-12-11T00:00:00.000Z', questions: [{ id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?',
      answer: 2, tolerance: 0, unit: null, explanation: null }] } }, 'storage');
  await send('activity.setWorkspaceTeaching', 'paper-use', { id: paperId, expectedRev: 1, enabled: true }, 'storage');
  await send('activity.submitWorkbookAttempt', 'attempt', { id: attemptId, data: { paperId, requestId: 'mh-attempt-1',
    submittedAt: '2026-12-11T00:01:00.000Z', answers: { q1: '2' } } }, 'storage');
  await send('activity.setWorkspaceTeaching', 'attempt-use', { id: attemptId, expectedRev: 1, enabled: true }, 'storage');

  const turnId = id('turn'), expires = new Date(Date.now() + 86_400_000).toISOString();
  const [heldHypothesis, openHypothesis, heldMemory, openMemory, heldLearnerPref, openLearnerPref, heldPrefClaim,
    openPrefClaim, heldClaim, openClaim] = ['被冻结的假设文本不应泄漏', '可回忆的假设文本可以出现', '被冻结的旧记忆断言不应泄漏',
    '可回忆的旧记忆断言可以出现', '被冻结的偏好声明不应泄漏', '可回忆的偏好声明可以出现', '被冻结的偏好规则不应泄漏',
    '可回忆的偏好规则可以出现', '被冻结的主权断言不应泄漏', '可回忆的主权断言可以出现'];
  const turnAnswer = [heldPrefClaim, openPrefClaim, heldClaim, openClaim].join('；');
  const heldIds = { hypothesis: id('hypothesis-held'), memory: id('memory-held'), learnerPref: id('learner-pref-held'),
    prefClaim: id('pref-claim-held'), claim: id('claim-held') };

  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = seedStudioFact.bind(null, tx, tick);
    await seed(turnId, 'activity.studyTurn', { sessionId: turnId, caseId: 'companion', parentId: null,
      answer: turnAnswer, memoryVersion: 1, workspaceRevision: 'w1', allowBackgroundUnderstanding: true,
      model: 'm', baseUrl: 'http://127.0.0.1:4000/v1' }, ['storage', 'teaching', 'background-research']);
    const turnEvidence = (text: string) => ({ id: turnId, rev: 1, accessEpoch: '0',
      start: turnAnswer.indexOf(text), excerpt: text });
    for (const [key, category, text] of [['pref-claim-open', 'preference', openPrefClaim],
      ['pref-claim-held', 'preference', heldPrefClaim], ['claim-open', 'claim', openClaim],
      ['claim-held', 'claim', heldClaim]] as const) await seed(id(key), 'companion.claim', structuredClaim({
        action: 'remember', category, origin: 'turn', authority: 'directive', text, sticky: text === openClaim,
        scope: { kind: 'general' }, valid_until: null, supersedes: null, evidence_refs: [turnEvidence(text)],
      }), ['storage', 'teaching']);
    for (const [key, text] of [[id('learner-pref-open'), openLearnerPref],
      [heldIds.learnerPref, heldLearnerPref]] as const) await seed(key, 'learner.preference',
      { text, tags: [], scope: {} }, ['storage', 'teaching']);
    const attemptEvidence = { id: attemptId, rev: 2, accessEpoch: '1', itemId: 'q1', direction: 'support' as const };
    for (const [key, text, scope] of [[id('memory-open'), openMemory, { subject: '物理', validUntil: expires }],
      [id('malformed'), '缺少范围的旧断言', undefined], [heldIds.memory, heldMemory, { subject: '物理' }]] as const)
      await seed(key, 'companion.memoryAssertion', { text, links: [{ kind: 'source', id: attemptId }],
        evidence: [attemptEvidence], ...(scope ? { scope } : {}) }, ['storage', 'teaching']);
    const hypothesis = (key: string, text: string) => seed(id(key), 'companion.memoryAssertion', {
      version: 2, kind: 'observation', text, scope: { kind: 'general' }, ttl: null, sticky: false,
      undo_token: id(`${key}-undo`), evidence_refs: [{ id: attemptId, rev: 2, accessEpoch: '1', anchor: 'q1',
        excerpt: '2', direction: 'support' }], belief: { turn: turnId, supersedes: null, forgotten: false },
    }, ['storage', 'teaching']);
    await hypothesis('hypothesis-open', openHypothesis);
    await hypothesis('hypothesis-held', heldHypothesis);
    await seed(id('state-open'), 'companion.memoryAssertion', { version: 2, kind: 'state',
      text: '只在今天生效的临时状态', scope: { kind: 'general' }, ttl: expires, sticky: false,
      undo_token: id('state-undo'), evidence_refs: [{ id: turnId, rev: 1, accessEpoch: '0', anchor: 'message',
        excerpt: openClaim, direction: 'support' }] }, ['storage', 'teaching']);
    await seed(id('string-version'), 'companion.memoryAssertion', { version: '2', kind: 'state', text: '字符串版本',
      scope: { kind: 'general' }, ttl: expires }, ['storage', 'teaching']);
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
  const heldOmission = (bundle: Bundle) => expect(bundle.omitted)
    .toContainEqual(expect.objectContaining({ cause: 'held' }));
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
  const unseen = await turnMemory.execute('save_belief',
    { action: 'forget', category: 'directive', supersedes: locked, quote_excerpt: answer }, 0);
  expect(JSON.parse(unseen)).toMatchObject({
    code: 'evidence_not_opened', next: { tool: 'read_context', args: { intent: 'management' } },
  });
  expect(turnMemory.hasPending()).toBe(false);
  turnMemory.restore({ candidates: [{ id: locked, type: 'companion.claim', rev: 1, epoch: '0' }] });
  const raw = await turnMemory.execute('save_belief',
    { action: 'forget', category: 'directive', supersedes: locked, quote_excerpt: answer }, 2);
  expect(adaptWorkspaceResult(raw, 'save_belief')).toMatchObject({
    ok: false, code: 'access_revoked', field: 'supersedes', selfHeal: { code: 'learner_confirmation' },
    next: { tool: 'read_context', args: { intent: 'management' } },
  });
  expect(turnMemory.hasPending()).toBe(false);

  const history = bundleOf(await gateway('history'));
  for (const text of [openMemory, '只在今天生效的临时状态']) expect(regionText(history, 'memory')).toContain(text);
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
  for (const text of [heldLearnerPref, heldPrefClaim]) expect(regionText(planning, 'preferences')).not.toContain(text);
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
  for (const text of [openLearnerPref, openPrefClaim]) {
    expect(regionText(preferencesExpanded, 'preferences')).toContain(text);
  }
  for (const text of [heldLearnerPref, heldPrefClaim]) {
    expect(regionText(preferencesExpanded, 'preferences')).not.toContain(text);
  }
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

  const ch = (key: string) => factId(stableId('m628-ch', key));
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const taskId = ch('task'), noteId = ch('note'), playId = ch('play'), heldTask = ch('held');
  const bulk = Array.from({ length: 12 }, (_, i) => ch(`bulk${i}`));
  const old = Array.from({ length: 50 }, (_, i) => ch(`old${i}`)), restrictedId = ch('restricted-evidence');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = seedStudioFact.bind(null, tx, tick);
    for (let i = 0; i < 50; i += 1) {
      await seed(old[i]!, 'activity.organizerTask', { title: `旧${i}`, date: '2020-01-01', done: true });
    }
    for (const [key, title, date, purpose] of [
      ['task', 'MAN628活待办', '2099-01-01', undefined], ['past', 'MAN628过期待办', '2020-01-01', undefined],
      ['private', 'MAN628私密待办', '2099-01-01', ['storage']], ['held', 'MAN628暂缓待办', '2099-01-01', undefined],
    ] as const) await seed(ch(key), 'activity.organizerTask', { title, date, done: false },
      purpose as string[] | undefined);
    for (let i = 0; i < 12; i += 1) {
      await seed(bulk[i]!, 'activity.organizerTask', { title: '待办'.repeat(60), date: '2099-01-01', done: false });
    }
    const note = (title: string) => ({ title, markdown: '正文', source: null });
    await seed(noteId, 'activity.organizerNote', note('MAN628获准笔记'));
    await seed(ch('private-note'), 'activity.organizerNote', note('MAN628私密笔记'), ['storage']);
    await seed(restrictedId, 'content.textbookPage', { title: '受限依据', basis: [], purposePreset: 'save_only',
      blocks: [{ id: 'p1', parentId: null, body: { kind: 'text', text: '受限正文' } }] }, ['storage', 'teaching']);
    const lift = (playbookId: string, evidenceId: string, title: string) => storeSettledValue(tx, tick, {
      kind: 'publish', previous: null, id: derivationId(stableId('m628-lift', playbookId)),
      key: playbookLiftSlotKey(playbookId, 1), slotType: interventionLiftType, deriver: playbookLiftMethod,
      scope: { playbookId }, value: { kind: 'value', value: { playbookId, version: 1, strategyId: title,
        polarity: 'effective', summary: { verdict: 'verified', muHat: 0.5, probPositive: 0.9, nEff: 3, distinctDays: 2,
          lastEvidenceAt: future, computedAt: future },
        verificationRefs: [{ id: evidenceId, rev: 1, accessEpoch: '0' }] } },
      manifest: { version: 1, learner: tx.learner, purpose: 'teaching', gatherTick: tick,
        inputs: [{ kind: 'fact', id: evidenceId as never, rev: 1, mode: 'following', accessEpoch: '0' as Tick }] },
    }, { onSlotChanged: async () => {} });
    for (const [key, title, ttl, evidenceId] of [['play', 'MAN628有效教法', future, turnId],
      ['expired', 'MAN628过期教法', past, turnId], ['restricted', 'MAN628受限教法', future, restrictedId]] as const) {
      const id = ch(key), evidence = [{ id: evidenceId, rev: 1, accessEpoch: '0' }];
      await seed(id, 'learner.playbook', { version: 1, strategyId: title, category: 'craft', polarity: 'effective',
        status: 'verified', scope: { triggerConcepts: [] }, preconditions: ['先审题'], trigger_when: [],
        action_how: ['有效步骤'], strategy_steps: ['有效步骤'], counterexamples: [], exit_conditions: ['复盘'],
        evidence_refs: evidence, dedup_meta: { origin: 'learner_explicit', mergeCount: 0, conflictsWith: [] },
        governance: { ttlUntil: ttl }, reflection: { rationale: '已有实证', metric: '正确率', evidence_refs: evidence } },
        ['storage', 'teaching']);
      await lift(id, evidenceId, title);
    }
    await seed(ch('legacy'), 'learner.playbook', { status: 'verified', strategyId: 'MAN628旧版教法',
      strategy_steps: ['旧版步骤'], governance: { ttlUntil: future } });
    await seed(ch('candidate'), 'learner.playbook', { status: 'candidate', strategyId: 'MAN628未验教法',
      strategy_steps: ['未验步骤'] });
    await seed(ch('hold'), memoryHoldType, { target: heldTask, held: true }, ['storage']);
  }));
  const planCh = bundleOf(await gateway('planning', { toolRead: true, maxBytes: 16384 }));
  const execCh = bundleOf(await gateway('execution', { toolRead: true, maxBytes: 16384 }));
  const histCh = bundleOf(await gateway('history', { toolRead: true, maxBytes: 16384 }));
  const reflectionCh = bundleOf(await gateway('reflection', { toolRead: true, maxBytes: 16384 }));
  for (const [bundle, region, text] of [
    [planCh, 'todo', 'MAN628活待办'], [planCh, 'inventory', 'MAN628获准笔记'], [execCh, 'todo', 'MAN628活待办'],
    [execCh, 'chronicle', 'MAN628获准笔记'], [execCh, 'verified_playbooks', 'MAN628有效教法'],
    [histCh, 'chronicle', 'MAN628获准笔记'], [reflectionCh, 'verified_playbooks', 'MAN628有效教法'],
  ] as const) expect(regionText(bundle, region)).toContain(text);
  const channelData = JSON.stringify([planCh.data.todo, planCh.data.inventory, planCh.data.verified_playbooks,
    execCh.data.todo, execCh.data.chronicle, execCh.data.verified_playbooks, execCh.data.inventory,
    reflectionCh.data.verified_playbooks]);
  for (const banned of ['MAN628私密待办', 'MAN628私密笔记', 'MAN628过期待办', 'MAN628暂缓待办',
    'MAN628过期教法', 'MAN628旧版教法', 'MAN628未验教法', 'MAN628受限教法']) {
    expect(channelData).not.toContain(banned);
  }
  const planPacket = await gateway('planning', { toolRead: true, maxBytes: 16384 });
  const execPacket = await gateway('execution', { toolRead: true, maxBytes: 16384 });
  expect([Object.hasOwn(planCh.data, 'verified_playbooks'), Object.hasOwn(execCh.data, 'inventory'),
    planPacket!.receipt.sent.some(w => w.id === taskId), planPacket!.receipt.sent.some(w => w.id === noteId),
    execPacket!.receipt.sent.some(w => w.id === playId)]).toEqual([false, false, true, true, true]);
  const tight = bundleOf(await gateway('planning', { maxBytes: 1024, toolRead: true }));
  const page = tight.omitted.find(item => item.region === 'todo' && item.reason === 'budget')?.expand;
  expect(page).toBeDefined();
  expect(regionText(bundleOf(await gateway('planning', { maxBytes: 1024, expand: page!, toolRead: true })), 'todo'))
    .toContain('待办');
  await mutateFactAccess(db, [taskId, noteId, playId, ...bulk], { purpose: ['storage'], bumpEpoch: true });
  const revokedCh = [await gateway('planning', { toolRead: true }), await gateway('execution', { toolRead: true })];
  const revokedText = JSON.stringify(revokedCh);
  expect(revokedText).not.toMatch(/MAN628活待办|MAN628获准笔记|MAN628有效教法/);
  expect(revokedText).not.toContain(taskId);
  for (const packet of revokedCh) {
    const data = (packet!.bundle as Bundle).data;
    expect([Object.hasOwn(data, 'todo'), Object.hasOwn(data, 'inventory'), Object.hasOwn(data, 'verified_playbooks')])
      .toEqual([false, false, false]);
  }
});

studioPgTest('MAN-568 教法触发概念暂缓后装配、点读与发送依据均拒绝', async db => {
  const concept = factId(stableId('pb-hold-concept')), book = factId(stableId('pb-hold-book')), turn = factId(stableId('pb-hold-turn'));
  const sensitiveConcept = factId(stableId('pb-hold-sensitive-concept')), sensitiveBook = factId(stableId('pb-hold-sensitive-book'));
  const methodText = '受控教法步骤不应泄漏', sensitiveText = '高敏教法步骤不应泄漏';
  const expires = new Date(Date.now() + 86_400_000).toISOString();
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = seedStudioFact.bind(null, tx, tick);
    await seed(turn, 'activity.studyTurn', { sessionId: turn, caseId: 'companion', parentId: null,
      answer: '请用折射法', memoryVersion: 1, workspaceRevision: 'w1', model: 'm',
      baseUrl: 'http://127.0.0.1:4000/v1' }, ['storage', 'teaching']);
    for (const [id, title, body] of [[concept, '折射', '光的折射'], [sensitiveConcept, '光谱', '光的色散']] as const)
      await seed(id, 'activity.workspaceEntry', { kind: 'concept', title, body, tags: [], links: [], basis: [] },
        ['storage', 'teaching']);
    await seed(book, 'learner.playbook', { status: 'verified', strategyId: '折射法', strategy_steps: [methodText],
      scope: { triggerConcepts: [concept] }, governance: { ttlUntil: expires } }, ['storage', 'teaching']);
    await seed(sensitiveBook, 'learner.playbook', { status: 'verified', strategyId: '光谱法',
      strategy_steps: [sensitiveText], sensitivity: 'high', scope: { triggerConcepts: [sensitiveConcept] },
      governance: { ttlUntil: expires } }, ['storage', 'teaching']);
  }));
  const assemble = (anchorIds: string[]) => db.snapshot({ learner: studioLearner }, tx =>
    createLearnerContextAssembler(tx, {
      companionRecall: { carePaused: false, maySend: () => true, scene: 'companion_turn', turnId: turn },
    }).assemble({ surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], anchorIds,
      recipientCheck: async () => true, now: new Date().toISOString(), timeZone: 'UTC' }));
  expect((await assemble([concept])).blocks.map(block => block.renderedText).join('\n')).toContain(methodText);
  expect(JSON.stringify(await assemble([sensitiveConcept]))).not.toContain(sensitiveText);
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, stableId('pb-hold-hold'), memoryHoldType, { target: concept, held: true }, ['storage']),
  ));
  const after = await assemble([concept]);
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
