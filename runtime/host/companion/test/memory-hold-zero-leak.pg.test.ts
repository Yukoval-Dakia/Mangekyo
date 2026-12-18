import { listScopedUnderstandingIds } from '../../knowledge/context-regions.ts';
import { expect, vi } from 'vitest';
import { parseManifest } from '@mangekyo/kernel';
import { readLearnerClock } from '@mangekyo/kernel/host-api';
import { teachingMemoryBasis } from '../../knowledge/teaching-memory-basis.ts';
import { workspaceInput } from '../workspace-agent.ts';
import { openTurnMemory } from '../memory-management.ts';
import { adaptWorkspaceResult } from '@mangekyo/teaching/learning-tools';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { stableId, studioLearner } from '../../core/identity.ts';
import { createLearnerContextAssembler, previewLearnerContext } from '../../knowledge/learner-context.ts';
import { recallLearnerMemory, type RegionPage } from '../../knowledge/learner-context.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import {
  createMemoryHoldScenario,
  seedMan628ChannelFixtures,
} from './fixtures/memory-hold-scenario.ts';

type Bundle = {
  data: Record<string, unknown[]>;
  omitted: { region: string; reason: string; cause?: string; count?: number; expand?: RegionPage }[];
};

studioPgTest('memory gateway memoryHold zero-leak covers management, history, planning, and tutoring expand on PG18', async db => {
  const {
    id, send, attemptId, turnId, expires, gateway,
    heldHypothesis, openHypothesis, heldMemory, openMemory,
    heldLearnerPref, openLearnerPref, heldPrefClaim, openPrefClaim, heldClaim, openClaim,
  } = await createMemoryHoldScenario(db);

  await db.snapshot({ learner: studioLearner }, async tx => {
    const result = await listScopedUnderstandingIds(tx, 'companion.memoryAssertion', null);
    expect(result.rows).toEqual([{ id: id('state-open') }]);
  });

  const bundleOf = (packet: Awaited<ReturnType<typeof recallLearnerMemory>>) => {
    expect(packet).toBeDefined();
    return packet!.bundle as Bundle;
  };
  const heldOmission = (bundle: Bundle) =>
    expect(bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'held' }));
  const regionText = (bundle: Bundle, region: string) =>
    JSON.stringify(bundle.data[region] ?? []);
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
  const { ids, text } = await seedMan628ChannelFixtures(db);
  const planCh = bundleOf(await gateway('planning', { toolRead: true, maxBytes: 16384 }));
  const execCh = bundleOf(await gateway('execution', { toolRead: true, maxBytes: 16384 }));
  const histCh = bundleOf(await gateway('history', { toolRead: true, maxBytes: 16384 }));
  expect([
    regionText(planCh, 'todo').includes(text.activeTask),
    regionText(planCh, 'inventory').includes(text.note),
    regionText(execCh, 'todo').includes(text.activeTask),
    regionText(execCh, 'chronicle').includes(text.note),
    regionText(execCh, 'verified_playbooks').includes(text.validPlay),
    regionText(histCh, 'chronicle').includes(text.note),
  ]).toEqual(Array(6).fill(true));
  const all = JSON.stringify([
    planCh.data.todo,
    planCh.data.inventory,
    planCh.data.verified_playbooks,
    execCh.data.todo,
    execCh.data.chronicle,
    execCh.data.verified_playbooks,
    execCh.data.inventory,
  ]);
  for (const banned of [
    text.privateTask,
    text.privateNote,
    text.pastTask,
    text.heldTask,
    text.expiredPlay,
    text.legacyPlay,
    text.candidatePlay,
    text.restrictedPlay,
  ]) expect(all).not.toContain(banned);
  const planningPacket = await gateway('planning', { toolRead: true, maxBytes: 16384 });
  const executionPacket = await gateway('execution', { toolRead: true, maxBytes: 16384 });
  expect([
    Object.hasOwn(planCh.data, 'verified_playbooks'),
    Object.hasOwn(execCh.data, 'inventory'),
    planningPacket!.receipt.sent.map(witness => witness.id).includes(ids.task),
    planningPacket!.receipt.sent.map(witness => witness.id).includes(ids.note),
    executionPacket!.receipt.sent.map(witness => witness.id).includes(ids.play),
  ]).toEqual([false, false, true, true, true]);
  const reflectionCh = bundleOf(await gateway('reflection', { toolRead: true, maxBytes: 16384 }));
  expect([
    regionText(reflectionCh, 'verified_playbooks').includes(text.validPlay),
    regionText(reflectionCh, 'verified_playbooks').includes(text.restrictedPlay),
    regionText(execCh, 'verified_playbooks').includes(text.restrictedPlay),
  ]).toEqual([true, false, false]);
  const tight = bundleOf(await gateway('planning', { maxBytes: 1024, toolRead: true }));
  const page = tight.omitted.find(item => item.region === 'todo' && item.reason === 'budget')?.expand;
  expect(page).toBeDefined();
  const expanded = bundleOf(
    await gateway('planning', { maxBytes: 1024, expand: page!, toolRead: true }),
  );
  expect(regionText(expanded, 'todo')).toContain(text.bulkPrefix);
  await mutateFactAccess(
    db,
    [ids.task, ids.note, ids.play, ...ids.bulk],
    { purpose: ['storage'], bumpEpoch: true },
  );
  const revokedCh = [
    await gateway('planning', { toolRead: true }),
    await gateway('execution', { toolRead: true }),
  ];
  const revokedText = JSON.stringify(revokedCh);
  expect(revokedText).not.toMatch(/MAN628活待办|MAN628获准笔记|MAN628有效教法/);
  expect(revokedText).not.toContain(ids.task);
  for (const packet of revokedCh) {
    const bundle = packet!.bundle as Bundle;
    expect(Object.hasOwn(bundle.data, 'todo')).toBe(false);
    expect(Object.hasOwn(bundle.data, 'inventory')).toBe(false);
    expect(Object.hasOwn(bundle.data, 'verified_playbooks')).toBe(false);
  }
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
