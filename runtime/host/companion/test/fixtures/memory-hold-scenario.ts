import { factId } from '../../../../../kernel/src/declarations/ids.ts';
import {
  derivationId,
  storeSettledValue,
  type Db,
  type DbTransaction,
  type FactId,
  type Json,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { interventionLiftType, playbookLiftMethod, playbookLiftSlotKey } from '@mangekyo/module-learner/views/playbook';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { stableId, studioLearner } from '../../../core/identity.ts';
import { recallLearnerMemory, type MemoryIntent, type RegionPage } from '../../../knowledge/learner-context.ts';
import { loadStudioTestModules, studioTestCommands } from '../modules.ts';
import { seedStudioFact } from './studio-pg.ts';

type GatewayExtra = { expand?: RegionPage; beliefTools?: boolean; maxBytes?: number; toolRead?: boolean };

export async function createMemoryHoldScenario(db: Db) {
  const modules = await loadStudioTestModules('activity', 'companion', 'content', 'learner', 'plan');
  const { send } = studioTestCommands(db, modules, 'mh', 'teaching');
  const id = (key: string) => factId(stableId('memory-hold-zero-leak', key));

  const paperId = id('paper');
  const attemptId = id('attempt');
  await send('activity.saveWorkbookPaper', 'paper', {
    id: paperId,
    data: {
      title: '零泄漏小测', materialId: null, savedAt: '2026-12-11T00:00:00.000Z',
      questions: [{
        id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null, explanation: null,
      }],
    },
  }, 'storage');
  await send('activity.setWorkspaceTeaching', 'paper-use', { id: paperId, expectedRev: 1, enabled: true }, 'storage');
  await send('activity.submitWorkbookAttempt', 'attempt', {
    id: attemptId,
    data: { paperId, requestId: 'mh-attempt-1', submittedAt: '2026-12-11T00:01:00.000Z', answers: { q1: '2' } },
  }, 'storage');
  await send(
    'activity.setWorkspaceTeaching',
    'attempt-use',
    { id: attemptId, expectedRev: 1, enabled: true },
    'storage',
  );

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
      text,
      scope: { subject: '物理', validUntil: expires },
      links: [{ kind: 'source', id: attemptId }],
      evidence: [attemptEvidence],
    }, ['storage', 'teaching']);
    await assertion('memory-open', openMemory);
    await seed(id('malformed'), 'companion.memoryAssertion', {
      text: '缺少范围的旧断言', links: [{ kind: 'source', id: attemptId }], evidence: [attemptEvidence],
    }, ['storage', 'teaching']);
    await seed(heldIds.memory, 'companion.memoryAssertion', {
      text: heldMemory,
      scope: { subject: '物理' },
      links: [{ kind: 'source', id: attemptId }],
      evidence: [attemptEvidence],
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
      evidence_refs: [{
        id: turnId, rev: 1, accessEpoch: '0', anchor: 'message', excerpt: openClaim, direction: 'support',
      }],
    }, ['storage', 'teaching']);
    await seed(id('string-version'), 'companion.memoryAssertion', {
      version: '2', kind: 'state', text: '字符串版本', scope: { kind: 'general' }, ttl: expires,
    }, ['storage', 'teaching']);
    await hypothesis('hypothesis-held', heldHypothesis);

    for (const [key, target] of Object.entries(heldIds))
      await seed(id(`hold-${key}`), memoryHoldType, { target, held: true }, ['storage']);
  }));

  let sequence = 0;
  const gateway = (intent: MemoryIntent, extra: GatewayExtra = {}) => recallLearnerMemory({
    db, owner: { kind: 'session', id: stableId('mh-session', `${intent}:${sequence++}`), step: 'memory' },
    scope: { preference: { subject: '物理' }, links: [], attempt: { id: attemptId, itemId: 'q1' } },
    intent, maxBytes: 8192, maySend: () => true, authorize: async () => {}, ...extra,
  });

  return {
    id, send, attemptId, turnId, expires, gateway,
    heldHypothesis, openHypothesis, heldMemory, openMemory,
    heldLearnerPref, openLearnerPref, heldPrefClaim, openPrefClaim, heldClaim, openClaim,
  };
}

type SeedModernPlaybook = {
  readonly playbookId: string;
  readonly evidenceId: FactId;
  readonly title: string;
  readonly steps: readonly string[];
  readonly ttlUntil: string;
};

function modernPlaybookData(input: SeedModernPlaybook) {
  const evidence = [{ id: input.evidenceId, rev: 1, accessEpoch: '0' }];
  return {
    version: 1,
    strategyId: input.title,
    category: 'craft',
    polarity: 'effective',
    status: 'verified',
    scope: { subject: '物理', triggerConcepts: [] },
    preconditions: ['先审题'],
    trigger_when: [],
    action_how: [...input.steps],
    strategy_steps: [...input.steps],
    counterexamples: [],
    exit_conditions: ['完成后复盘'],
    evidence_refs: evidence,
    dedup_meta: { origin: 'learner_explicit', mergeCount: 0, conflictsWith: [] },
    governance: { ttlUntil: input.ttlUntil },
    reflection: { rationale: '已有独立实证', metric: '正确率', evidence_refs: evidence },
  };
}

async function seedVerifiedPlaybookSlot(tx: DbTransaction, tick: Tick, input: SeedModernPlaybook) {
  const liftId = derivationId(stableId('m628-lift', input.playbookId));
  const value: Json = {
    kind: 'value',
    value: {
      playbookId: input.playbookId,
      version: 1,
      strategyId: input.title,
      polarity: 'effective',
      summary: {
        verdict: 'verified',
        muHat: 0.5,
        probPositive: 0.9,
        nEff: 3,
        distinctDays: 2,
        lastEvidenceAt: input.ttlUntil,
        computedAt: input.ttlUntil,
      },
      verificationRefs: [{ id: input.evidenceId, rev: 1, accessEpoch: '0' }],
    },
  };
  await storeSettledValue(tx, tick, {
    kind: 'publish',
    previous: null,
    id: liftId,
    key: playbookLiftSlotKey(input.playbookId, 1),
    slotType: interventionLiftType,
    deriver: playbookLiftMethod,
    scope: { playbookId: input.playbookId },
    value,
    manifest: {
      version: 1,
      learner: studioLearner,
      purpose: 'teaching',
      gatherTick: tick,
      inputs: [{
        kind: 'fact',
        id: input.evidenceId,
        rev: 1,
        mode: 'following',
        accessEpoch: '0' as Tick,
      }],
    },
  }, { onSlotChanged: async () => {} });
}

export async function seedMan628ChannelFixtures(db: Db) {
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const ch = (key: string) => factId(stableId('m628-ch', key));
  const ids = {
    task: ch('task'), note: ch('note'), play: ch('play'), expiredPlay: ch('expired'),
    legacyPlay: ch('legacy'), candidatePlay: ch('bad'), restrictedPlay: ch('restricted'),
    heldTask: ch('held'), bulk: Array.from({ length: 12 }, (_, i) => ch(`bulk${i}`)),
    oldDone: Array.from({ length: 50 }, (_, i) => ch(`old-${i}`)),
    evidence: ch('play-evidence'), restrictedEvidence: ch('restricted-evidence'),
  };
  const text = {
    activeTask: 'MAN628活待办',
    privateTask: 'MAN628私密待办',
    pastTask: 'MAN628过期待办',
    heldTask: 'MAN628暂缓待办',
    note: 'MAN628获准笔记',
    privateNote: 'MAN628私密笔记',
    validPlay: 'MAN628有效教法',
    expiredPlay: 'MAN628过期教法',
    legacyPlay: 'MAN628旧版教法',
    candidatePlay: 'MAN628未验教法',
    restrictedPlay: 'MAN628受限教法',
    bulkPrefix: '待办',
  };

  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const seed = seedStudioFact.bind(null, tx, tick);
    const note = (key: string, title: string, purpose?: string[]) =>
      seed(key, 'activity.organizerNote', { title, markdown: '正文', source: null }, purpose);
    const task = (key: string, title: string, date = '2099-01-01', done = false, purpose?: string[]) =>
      seed(ch(key), 'activity.organizerTask', { title, date, done }, purpose);

    for (const [key, title, date, purpose] of [
      ['task', text.activeTask, '2099-01-01', undefined],
      ['past', text.pastTask, '2020-01-01', undefined],
      ['private', text.privateTask, '2099-01-01', ['storage']],
      ['held', text.heldTask, '2099-01-01', undefined],
    ] as const) await task(key, title, date, false, purpose as string[] | undefined);
    for (let i = 0; i < 50; i += 1) {
      await seed(ids.oldDone[i]!, 'activity.organizerTask', {
        title: `旧任务${i}`, date: '2020-01-01', done: true,
      });
    }
    for (let i = 0; i < 12; i += 1) {
      await task(`bulk${i}`, `${text.bulkPrefix}${i}${'长'.repeat(120)}`);
    }
    await note(ids.note, text.note);
    await note(ch('private-note'), text.privateNote, ['storage']);

    await seed(ids.evidence, 'content.textbookPage', {
      title: '有效教法依据', basis: [], blocks: [{ id: 'p1', parentId: null, body: { kind: 'text', text: '依据正文' } }],
    }, ['storage', 'teaching']);
    await seed(ids.restrictedEvidence, 'content.textbookPage', {
      title: '受限依据', basis: [], purposePreset: 'save_only',
      blocks: [{ id: 'p1', parentId: null, body: { kind: 'text', text: '受限正文' } }],
    }, ['storage', 'teaching']);

    const valid: SeedModernPlaybook = {
      playbookId: ids.play, evidenceId: ids.evidence,
      title: text.validPlay, steps: ['有效步骤'], ttlUntil: future,
    };
    await seed(ids.play, 'learner.playbook', modernPlaybookData(valid), ['storage', 'teaching']);
    await seedVerifiedPlaybookSlot(tx, tick, valid);

    const expired: SeedModernPlaybook = {
      playbookId: ids.expiredPlay, evidenceId: ids.evidence,
      title: text.expiredPlay, steps: ['过期步骤'], ttlUntil: past,
    };
    await seed(ids.expiredPlay, 'learner.playbook', modernPlaybookData(expired), ['storage', 'teaching']);
    await seedVerifiedPlaybookSlot(tx, tick, expired);

    await seed(ids.legacyPlay, 'learner.playbook', {
      status: 'verified', strategyId: text.legacyPlay, strategy_steps: ['旧版步骤'],
      governance: { ttlUntil: future },
    }, ['storage', 'teaching']);
    await seed(ids.candidatePlay, 'learner.playbook', {
      status: 'candidate', strategyId: text.candidatePlay, strategy_steps: ['未验步骤'],
    }, ['storage', 'teaching']);

    const restricted: SeedModernPlaybook = {
      playbookId: ids.restrictedPlay, evidenceId: ids.restrictedEvidence,
      title: text.restrictedPlay, steps: ['受限步骤'], ttlUntil: future,
    };
    await seed(ids.restrictedPlay, 'learner.playbook', modernPlaybookData(restricted), ['storage', 'teaching']);
    await seedVerifiedPlaybookSlot(tx, tick, restricted);

    await seed(ch('hold'), memoryHoldType, { target: ids.heldTask, held: true }, ['storage']);
  }));

  return { ids, text };
}
