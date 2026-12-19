import { derivationId, storeSettledValue, type Db, type Tick } from '@mangekyo/kernel/host-api';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import {
  interventionLiftType, playbookLiftMethod, playbookLiftSlotKey,
} from '@mangekyo/module-learner/views/playbook';
import { stableId, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { seedStudioFact } from './fixtures/studio-pg.ts';

export function heldMemoryWorld() {
  const id = (key: string) => factId(stableId('memory-hold-zero-leak', key));
  const turnId = id('turn'), expires = new Date(Date.now() + 86_400_000).toISOString();
  const [heldHypothesis, openHypothesis, heldMemory, openMemory, heldLearnerPref, openLearnerPref, heldPrefClaim,
    openPrefClaim, heldClaim, openClaim] = ['被冻结的假设文本不应泄漏', '可回忆的假设文本可以出现', '被冻结的旧记忆断言不应泄漏',
    '可回忆的旧记忆断言可以出现', '被冻结的偏好声明不应泄漏', '可回忆的偏好声明可以出现', '被冻结的偏好规则不应泄漏',
    '可回忆的偏好规则可以出现', '被冻结的主权断言不应泄漏', '可回忆的主权断言可以出现'];
  const turnAnswer = [heldPrefClaim, openPrefClaim, heldClaim, openClaim].join('；');
  const heldIds = {
    hypothesis: id('hypothesis-held'), memory: id('memory-held'), learnerPref: id('learner-pref-held'),
    prefClaim: id('pref-claim-held'), claim: id('claim-held'),
  };
  return {
    id, paperId: id('paper'), attemptId: id('attempt'), turnId, expires, turnAnswer, heldIds, heldHypothesis,
    openHypothesis, heldMemory, openMemory, heldLearnerPref, openLearnerPref, heldPrefClaim, openPrefClaim,
    heldClaim, openClaim,
  };
}

export type HeldMemoryWorld = ReturnType<typeof heldMemoryWorld>;

export async function seedHeldMemoryWorld(db: Db, world: HeldMemoryWorld) {
  const modules = await loadStudioTestModules('activity', 'companion', 'content', 'learner', 'plan');
  const { send } = studioTestCommands(db, modules, 'mh', 'teaching');
  const { id, paperId, attemptId } = world;
  await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: { title: '零泄漏小测', materialId: null,
    savedAt: '2026-12-11T00:00:00.000Z', questions: [{ id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?',
      answer: 2, tolerance: 0, unit: null, explanation: null }] } }, 'storage');
  await send('activity.setWorkspaceTeaching', 'paper-use', { id: paperId, expectedRev: 1, enabled: true }, 'storage');
  await send('activity.submitWorkbookAttempt', 'attempt', { id: attemptId, data: { paperId, requestId: 'mh-attempt-1',
    submittedAt: '2026-12-11T00:01:00.000Z', answers: { q1: '2' } } }, 'storage');
  await send('activity.setWorkspaceTeaching', 'attempt-use', { id: attemptId, expectedRev: 1, enabled: true }, 'storage');
  const { turnId, expires, turnAnswer, heldIds } = world;
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = seedStudioFact.bind(null, tx, tick);
    await seed(turnId, 'activity.studyTurn', { sessionId: turnId, caseId: 'companion', parentId: null,
      answer: turnAnswer, memoryVersion: 1, workspaceRevision: 'w1', allowBackgroundUnderstanding: true,
      model: 'm', baseUrl: 'http://127.0.0.1:4000/v1' }, ['storage', 'teaching', 'background-research']);
    const turnEvidence = (text: string) => ({ id: turnId, rev: 1, accessEpoch: '0',
      start: turnAnswer.indexOf(text), excerpt: text });
    for (const [key, category, text] of [['pref-claim-open', 'preference', world.openPrefClaim],
      ['pref-claim-held', 'preference', world.heldPrefClaim], ['claim-open', 'claim', world.openClaim],
      ['claim-held', 'claim', world.heldClaim]] as const) await seed(id(key), 'companion.claim', structuredClaim({
        action: 'remember', category, origin: 'turn', authority: 'directive', text, sticky: text === world.openClaim,
        scope: { kind: 'general' }, valid_until: null, supersedes: null, evidence_refs: [turnEvidence(text)],
      }), ['storage', 'teaching']);
    for (const [key, text] of [[id('learner-pref-open'), world.openLearnerPref],
      [heldIds.learnerPref, world.heldLearnerPref]] as const) await seed(key, 'learner.preference',
      { text, tags: [], scope: {} }, ['storage', 'teaching']);
    const attemptEvidence = { id: attemptId, rev: 2, accessEpoch: '1', itemId: 'q1', direction: 'support' as const };
    for (const [key, text, scope] of [[id('memory-open'), world.openMemory, { subject: '物理', validUntil: expires }],
      [id('malformed'), '缺少范围的旧断言', undefined], [heldIds.memory, world.heldMemory, { subject: '物理' }]] as const)
      await seed(key, 'companion.memoryAssertion', { text, links: [{ kind: 'source', id: attemptId }],
        evidence: [attemptEvidence], ...(scope ? { scope } : {}) }, ['storage', 'teaching']);
    const hypothesis = (key: string, text: string) => seed(id(key), 'companion.memoryAssertion', {
      version: 2, kind: 'observation', text, scope: { kind: 'general' }, ttl: null, sticky: false,
      undo_token: id(`${key}-undo`), evidence_refs: [{ id: attemptId, rev: 2, accessEpoch: '1', anchor: 'q1',
        excerpt: '2', direction: 'support' }], belief: { turn: turnId, supersedes: null, forgotten: false },
    }, ['storage', 'teaching']);
    await hypothesis('hypothesis-open', world.openHypothesis);
    await hypothesis('hypothesis-held', world.heldHypothesis);
    await seed(id('state-open'), 'companion.memoryAssertion', { version: 2, kind: 'state',
      text: '只在今天生效的临时状态', scope: { kind: 'general' }, ttl: expires, sticky: false,
      undo_token: id('state-undo'), evidence_refs: [{ id: turnId, rev: 1, accessEpoch: '0', anchor: 'message',
        excerpt: world.openClaim, direction: 'support' }] }, ['storage', 'teaching']);
    await seed(id('string-version'), 'companion.memoryAssertion', { version: '2', kind: 'state', text: '字符串版本',
      scope: { kind: 'general' }, ttl: expires }, ['storage', 'teaching']);
    for (const [key, target] of Object.entries(heldIds))
      await seed(id(`hold-${key}`), memoryHoldType, { target, held: true }, ['storage']);
  }));
  return { send };
}

export function channelWorld() {
  const ch = (key: string) => factId(stableId('m628-ch', key));
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const taskId = ch('task'), noteId = ch('note'), playId = ch('play'), heldTask = ch('held');
  const bulk = Array.from({ length: 12 }, (_, i) => ch(`bulk${i}`));
  const old = Array.from({ length: 50 }, (_, i) => ch(`old${i}`)), restrictedId = ch('restricted-evidence');
  const turnId = factId(stableId('memory-hold-zero-leak', 'turn'));
  return { ch, future, past, taskId, noteId, playId, heldTask, bulk, old, restrictedId, turnId };
}

export type ChannelWorld = ReturnType<typeof channelWorld>;

export async function seedChannelWorld(db: Db, world: ChannelWorld) {
  const { ch, future, past, taskId, noteId, playId, heldTask, bulk, old, restrictedId } = world;
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = seedStudioFact.bind(null, tx, tick);
    for (let i = 0; i < 50; i += 1) {
      await seed(old[i]!, 'activity.organizerTask', { title: `旧${i}`, date: '2020-01-01', done: true });
    }
    for (const [key, title, date, purpose] of [
      ['task', 'MAN628活待办', '2099-01-01', undefined], ['past', 'MAN628过期待办', '2020-01-01', undefined],
      ['private', 'MAN628私密待办', '2099-01-01', ['storage']], ['held', 'MAN628暂缓待办', '2099-01-01', undefined],
    ] as const) await seed(ch(key), 'activity.organizerTask', { title, date, done: false }, purpose as string[] | undefined);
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
    for (const [key, title, ttl, evidenceId] of [['play', 'MAN628有效教法', future, world.turnId],
      ['expired', 'MAN628过期教法', past, world.turnId], ['restricted', 'MAN628受限教法', future, restrictedId]] as const) {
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
}

export function playbookHoldWorld() {
  const concept = factId(stableId('pb-hold-concept')), book = factId(stableId('pb-hold-book'));
  const turn = factId(stableId('pb-hold-turn'));
  const sensitiveConcept = factId(stableId('pb-hold-sensitive-concept')), sensitiveBook = factId(stableId('pb-hold-sensitive-book'));
  return {
    concept, book, turn, sensitiveConcept, sensitiveBook,
    methodText: '受控教法步骤不应泄漏', sensitiveText: '高敏教法步骤不应泄漏',
    expires: new Date(Date.now() + 86_400_000).toISOString(),
  };
}

export type PlaybookHoldWorld = ReturnType<typeof playbookHoldWorld>;

export async function seedPlaybookHoldWorld(db: Db, world: PlaybookHoldWorld) {
  const { concept, book, turn, sensitiveConcept, sensitiveBook, methodText, sensitiveText, expires } = world;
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
}
