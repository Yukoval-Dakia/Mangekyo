import { listScopedUnderstandingIds } from '../../knowledge/context-regions.ts';
import { expect, vi } from 'vitest';
import { parseManifest } from '@mangekyo/kernel';
import { readLearnerClock } from '@mangekyo/kernel/host-api';
import { teachingMemoryBasis } from '../../knowledge/teaching-memory-basis.ts';
import { workspaceInput } from '../workspace-agent.ts';
import { openTurnMemory } from '../memory-management.ts';
import { adaptWorkspaceResult } from '@mangekyo/teaching/learning-tools';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { stableId, studioLearner } from '../../core/identity.ts';
import {
  createLearnerContextAssembler, previewLearnerContext, recallLearnerMemory,
  type MemoryIntent, type RegionPage,
} from '../../knowledge/learner-context.ts';
import { mutateFactAccess, studioPgTest } from './fixtures/studio-pg.ts';
import { seedStudio } from './companion-test-helpers.ts';
import {
  channelWorld, heldMemoryWorld, playbookHoldWorld, seedChannelWorld, seedHeldMemoryWorld, seedPlaybookHoldWorld,
} from './memory-hold-fixtures.ts';

type Bundle = {
  data: Record<string, unknown[]>;
  omitted: { region: string; reason: string; cause?: string; count?: number; expand?: RegionPage }[];
};
type GatewayExtra = { expand?: RegionPage; beliefTools?: boolean; maxBytes?: number; toolRead?: boolean };

studioPgTest('memory gateway memoryHold zero-leak covers management, history, planning, and tutoring expand on PG18', async db => {
  const world = heldMemoryWorld();
  const {
    id, attemptId, turnId, expires, heldHypothesis, openHypothesis, heldMemory, openMemory,
    heldLearnerPref, openLearnerPref, heldPrefClaim, openPrefClaim, heldClaim, openClaim,
  } = world;
  const { send } = await seedHeldMemoryWorld(db, world);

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
    expect(packet).toBeDefined(); return packet!.bundle as Bundle; };
  const heldOmission = (bundle: Bundle) => expect(bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'held' }));
  const regionText = (bundle: Bundle, region: string) => JSON.stringify(bundle.data[region] ?? []);
  const noHeldText = (bundle: Bundle, ...texts: string[]) => {
    const all = JSON.stringify(bundle.data); for (const text of texts) expect(all).not.toContain(text); };

  const management = bundleOf(await gateway('management', { beliefTools: true }));
  expect(regionText(management, 'claims')).toContain(openHypothesis);
  expect(regionText(management, 'claims')).not.toContain(heldHypothesis);
  noHeldText(management, heldHypothesis); heldOmission(management); const locked = id('claim-open');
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
    expect(found).toBeDefined(); return found!.expand!; };
  const preferencesExpanded = bundleOf(await gateway('tutoring', { expand: pageFor('preferences') }));
  for (const text of [openLearnerPref, openPrefClaim]) expect(regionText(preferencesExpanded, 'preferences')).toContain(text);
  for (const text of [heldLearnerPref, heldPrefClaim]) expect(regionText(preferencesExpanded, 'preferences')).not.toContain(text);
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
      try { expect(await basis()).toBeUndefined(); } finally { clock.mockRestore(); }
    }
  });
  await send('activity.setWorkspaceTeaching', 'attempt-off', { id: attemptId, expectedRev: 2, enabled: false }, 'storage');
  const revoked = await copilot();
  const remaining = revoked.blocks.map(b => b.renderedText).join('\n');
  expect(remaining).not.toContain(openHypothesis);
  expect(remaining).not.toContain(openMemory);
  expect(remaining).toContain(openClaim);
  expect(before.witnesses).toContainEqual(expect.objectContaining({ id: attemptId, rev: 2, epoch: '1' }));

  const recent = channelWorld();
  const { taskId, noteId, playId, bulk } = recent;
  await seedChannelWorld(db, recent);
  const planCh = bundleOf(await gateway('planning', { toolRead: true, maxBytes: 16384 }));
  const execCh = bundleOf(await gateway('execution', { toolRead: true, maxBytes: 16384 }));
  const histCh = bundleOf(await gateway('history', { toolRead: true, maxBytes: 16384 }));
  const reflectionCh = bundleOf(await gateway('reflection', { toolRead: true, maxBytes: 16384 }));
  for (const [bundle, region, text] of [
    [planCh, 'todo', 'MAN628活待办'], [planCh, 'inventory', 'MAN628获准笔记'], [execCh, 'todo', 'MAN628活待办'],
    [execCh, 'chronicle', 'MAN628获准笔记'], [execCh, 'verified_playbooks', 'MAN628有效教法'],
    [histCh, 'chronicle', 'MAN628获准笔记'], [reflectionCh, 'verified_playbooks', 'MAN628有效教法']] as const)
    expect(regionText(bundle, region)).toContain(text);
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
  const world = playbookHoldWorld();
  const { concept, book, turn, sensitiveConcept, methodText, sensitiveText } = world;
  await seedPlaybookHoldWorld(db, world);
  const assemble = (anchorIds: string[]) => db.snapshot({ learner: studioLearner }, tx =>
    createLearnerContextAssembler(tx, {
      companionRecall: { carePaused: false, maySend: () => true, scene: 'companion_turn', turnId: turn } })
      .assemble({ surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], anchorIds,
        recipientCheck: async () => true, now: new Date().toISOString(), timeZone: 'UTC' }));
  expect((await assemble([concept])).blocks.map(block => block.renderedText).join('\n')).toContain(methodText);
  expect(JSON.stringify(await assemble([sensitiveConcept]))).not.toContain(sensitiveText);
  await seedStudio(db, seed =>
    seed(stableId('pb-hold-hold'), memoryHoldType, { target: concept, held: true }, ['storage']));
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
    const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: 'teaching', gatherTick,
      inputs: [workspaceInput({ id: book, rev: 1, epoch: '0', type: 'learner.playbook' })] });
    expect(await teachingMemoryBasis(tx, manifest, turn)).toBeUndefined();
  });
});
