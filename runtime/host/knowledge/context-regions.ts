import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import {
  factId, isFactReadDenied, readAvailable, readFactOrigin, readSlotStatus, listLiveFactRows,
  type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { readGoal, readTasks, type LearningOverviewAccess } from '@mangekyo/module-activity/views/learning-overview';
import { jsonContains } from '@mangekyo/module-activity/views/evidence-read';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import type { ContextRead, MemoryRequest } from './learner-context.ts';
import type { StudioMemoryScope } from '@mangekyo/module-activity/views/current-object';
import { pushToMap, compareAscii, compareTicksDesc } from '@mangekyo/module-activity/views/validation';
import { openHypothesisEvidence, openMemoryAnswer, openReviewedMemory } from './assertion-evidence.ts';
import { claimRecallValue } from '@mangekyo/module-companion/views/belief';
import { memoryAssertion, memoryAssertionType, type MemoryLink } from '@mangekyo/module-companion/views/memory-assertion';
import {
  compressKeypointText, HARD_CHARS, type KeypointCandidate, type OmissionCause,
} from '@mangekyo/module-companion/views/memory-keypoints';
import {
  buildHypothesisRecallValue, buildUnderstandingRecallSpec, matchesMemoryAssertionScope, resolveClaimRecallRegion,
} from '@mangekyo/module-companion/views/memory-slice';
import {
  type MemoryRegion, type RecallItem, type RecallRegions,
} from '@mangekyo/module-companion/views/recall-packet';
import type { GatewayWitness, HardStudyPoint } from '@mangekyo/module-companion/views/study-context';
import { extractedUnderstanding, isExtractedUnderstanding, understandingProjection } from '@mangekyo/module-companion/views/understanding';
import { learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import { projectLearnerModelFlowSignals } from '@mangekyo/module-learner/views/record-flow';
import { trySync } from '../core/read-support.ts';
import { purpose, slotType, toWitness } from '../core/identity.ts';
import { textSlice } from '../core/reading.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';
import { misconceptionWitnesses, readMisconceptions } from './misconceptions.ts';
import { inventoryWitnesses, readCompanionInventory } from './companion-inventory.ts';
import { conversationOrigin, permitsRecallFact } from './companion-recall.ts';
import { openUnderstandingCitations } from './understanding-read.ts';
import { queryCurrentMemoryClaims, claimDeadline, openClaimBasis, parseStoredClaim } from './claim-evidence.ts';
import { retrieveStudioContext } from './studio-retrieval.ts';

const asObj = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

export const listScopedUnderstandingIds = async (
  tx: ReadTransaction, factType: string, context: string | null,
) => {
  const rows = (await listLiveFactRows(tx, { types: [factType], purpose: 'teaching', order: 'changed_desc' }))
    .filter(r => {
      const d = asObj(r.data);
      const scope = asObj(d?.scope);
      if (!d || !isExtractedUnderstanding(d) || 'belief' in d) return false;
      return scope?.kind === 'general' || (scope?.kind === 'object' && context !== null && scope.object === context);
    })
    .slice(0, 24)
    .map(r => ({ id: r.id as string }));
  return { rows };
};

function matchesScope(data: unknown, type: string, scope: StudioMemoryScope['preference'], links: readonly MemoryLink[]) {
  const d = asObj(data);
  if (!d) return false;
  if (type === learnerPreferenceType) return d.scope !== undefined && jsonContains(scope, d.scope);
  const target = asObj(d.scope);
  return typeof scope.subject === 'string' && target?.subject === scope.subject &&
    (target.activity == null || String(target.activity) === scope.activity) &&
    Array.isArray(d.links) && d.links.some(entry => links.some(link => jsonContains(entry, link)));
}

export type HardMemoryInput = { source: 'goal' | 'refusal' | 'preference'; id: string; rev: number; text: string; declared?: boolean };

const priority = { refusal: 1, preference: 2, goal: 3 };
export function hardKeypoint({ source, id, rev, text, declared }: HardMemoryInput): KeypointCandidate {
  const why = source === 'goal' ? '当前生效的学习目标是教学的硬底线。'
    : source === 'refusal' ? '学习者明确拒绝的边界，绝不越过。'
    : declared ? '学习者本人声明的核心学习偏好。' : '学习者保留的核心学习偏好。';
  return {
    state: 'active', text, truncated: false, sourceRefs: [{ id, rev }], factRef: { id, rev },
    lane: 'hard', topic: source, priority: priority[source], why,
  };
}

function keypointRequest({ scope, scene, retrievalAnchors, retrievalQuery, query }: MemoryRequest, automatic: boolean) {
  const anchors = new Set<string>();
  if (scope.attempt) anchors.add(scope.attempt.id);
  for (const link of scope.links) anchors.add(String(link.id));
  if (scope.preference.context) anchors.add(scope.preference.context);
  if (automatic) for (const id of retrievalAnchors ?? []) anchors.add(id);
  return {
    scene: automatic && scene ? scene : 'companion_turn', query: automatic ? retrievalQuery ?? '' : query ?? '',
    anchors: [...anchors], maxBytes: 2130,
  } as const;
}

export async function collectRecallRegions(
  { tx, held, readers }: ContextRead, options: MemoryRequest, requested: readonly MemoryRegion[], automatic: boolean,
) {
  const { scope, maySend, intent, ownTurn, query } = options;
  const management = intent === 'management';
  const tutoring = intent === 'tutoring';
  const filter = { management, ...(ownTurn && { ownTurn }), ...(query && { query }) };
  const at = new Date().toISOString();
  const results: RecallRegions<GatewayWitness> = new Map();
  const add = (region: MemoryRegion, entry: RecallItem<GatewayWitness>) => pushToMap(results, region, entry);
  const read = readers(purpose, maySend);
  const witness = (fact: FactSnapshot): GatewayWitness => toWitness(fact, 'following');
  const wants = (region: MemoryRegion) => requested.includes(region);
  const wantsKeypoints = wants('keypoints');
  const wantsMemory = wants('memory');
  const wantsPreferences = wants('preferences');
  const wantsScopedMemory = wantsMemory || wantsPreferences;
  const wantsCourse = wants('course_knowledge');
  const wantsAnswer = wants('current_answer');
  const canRecall: WorkspaceSourceRecipient = Object.assign(
    (fact: FactSnapshot) => maySend(fact) && (!tutoring || permitsRecallFact(fact)),
    maySend.recipientId ? { recipientId: maySend.recipientId } : {},
  );
  const dropped = new Map<OmissionCause, number>();
  const drop = (cause: OmissionCause) => {
    if (wantsKeypoints || cause === 'held') dropped.set(cause, (dropped.get(cause) ?? 0) + 1);
  };
  function heldBlocked(fact: FactSnapshot, ...groups: (readonly { id: string }[])[]) {
    if (!held.has(fact.ref.id) && !groups.some(refs => refs.some(ref => held.has(ref.id)))) return false;
    drop('held');
    return true;
  }
  const open = (id: string, reportDenial = false) => readAvailable(() =>
    read.fact(factId(id), { mode: 'following' }).catch(error => {
      if (reportDenial) drop(isFactReadDenied(error) && error.reason === 'purpose' ? 'save_only' : 'revoked');
      throw error;
    }),
  );
  // Only preload the bounded candidate window. Each open still checks the intended recipient.
  async function collectCandidates<T extends { id: string }>(
    rows: readonly T[], denied: 'skip' | 'revoked' | 'classify', collect: (fact: FactSnapshot, row: T) => Promise<void>,
  ) {
    await read.preloadFollowing(rows.map(row => factId(row.id)));
    for (const row of rows) {
      const fact = await open(row.id, denied === 'classify');
      if (fact) await collect(fact, row);
      else if (denied === 'revoked') drop('revoked');
    }
  }
  const hard: HardStudyPoint[] = [];
  const origins = new Map<string, string>();
  function conversationTag(root: FactSnapshot, sources: readonly FactSnapshot[]) {
    if (!options.sessionId) return {};
    const conversation = conversationOrigin({ sessionId: options.sessionId, turnId: options.ownTurn ?? '' },
      sources.filter(f => f.type === 'activity.studyTurn').map(f => ({
        id: f.ref.id, sessionId: (f.value as { sessionId?: unknown }).sessionId,
      })));
    if (!conversation) return {};
    origins.set(root.ref.id, conversation);
    return { conversation };
  }
  function recordHard(
    root: GatewayWitness, source: HardMemoryInput['source'], text: string,
    extra: { support?: readonly GatewayWitness[]; expiresAt?: string | null | undefined; declared?: true } = {},
  ) {
    if (!wantsKeypoints) return;
    const { id, rev } = root;
    const { support = [], expiresAt, declared = false } = extra;
    const point = hardKeypoint({ source, id, rev, text, declared });
    hard.push({ point, witnesses: [root, ...support], ...(expiresAt ? { expiresAt } : {}) });
  }

  const known = new Map<string, GatewayWitness>();
  const overview: LearningOverviewAccess = {
    callerPurpose: purpose, maySend: (_, fact) => maySend(fact), track: fact => known.set(fact.ref.id, witness(fact)),
  };
  async function collectGoal() {
    const goal = await readGoal(tx, overview);
    if (goal.state === 'unavailable') return drop('revoked');
    if (goal.state !== 'set' || goal.text === null) return;
    const root = known.get(goal.witness.id);
    if (!root) return drop('basis_stale');
    if (goal.status === 'active') recordHard(root, 'goal', goal.text);
    if (wants('goal')) add('goal', { value: { id: root.id, text: compressKeypointText(goal.text, HARD_CHARS).text }, sent: [root] });
  }

  async function collectTasks() {
    const tasks = await readTasks(tx, overview);
    if (!('items' in tasks)) return;
    for (const item of tasks.items) add('scheduled_tasks', { value: item, sent: [known.get(item.id)!] });
  }

  async function collectLearnerModel() {
    const focusIds = [
      scope.attempt?.id, ...scope.links.map(l => l.id),
      isSourceFactId(scope.preference.context) ? scope.preference.context : undefined,
    ].filter((id): id is string => Boolean(id));
    const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, {
      purpose, maySend, excludedIds: held, workbookEvidence: true,
    });
    for (const { witnessFactIds, ...signal } of projectLearnerModelFlowSignals(focusIds, snap)) {
      if (witnessFactIds.some(id => held.has(id))) {
        drop('held');
        continue;
      }
      const facts = witnessFactIds.map(id => snapshots.get(id));
      if (facts.length && facts.every(f => f != null)) add('learner_model', { value: signal, sent: facts.map(witness) });
    }
  }

  async function collectClaim(fact: FactSnapshot, row: { tick: string }) {
    const claim = parseStoredClaim(fact.value);
    if (!claim) return drop('revoked');
    const opened = await openClaimBasis(tx, claim, open, scope.preference.context, management);
    if (opened.cause) return drop(opened.cause);
    const { source, evidence, excerpt, start } = opened;
    const expiresAt = claimDeadline(claim);
    const expired = expiresAt && expiresAt <= at;
    if (expired && !management) return drop('expired');
    const region = maySend(source) ? resolveClaimRecallRegion(claim, management, at, requested) : undefined;
    if (!region) {
      if (claim.version === 1 && claim.action === 'forget') return drop('revoked');
      if (expired) drop('expired');
      return;
    }
    if (tutoring && claim.version === 1 && claim.authority !== 'directive' &&
        (!canRecall(fact) || !canRecall(source) || !opened.basis.every(canRecall))) return;
    const scopeBasis = opened.basis.map(witness);
    const origin = witness(source);
    if (heldBlocked(fact, [origin], scopeBasis)) return;
    const root = witness(fact);
    if (claim.version === 1 && claim.text && (
      claim.category === 'refusal' || (claim.category === 'preference' && (claim.sticky || claim.authority === 'directive'))
    )) {
      recordHard(root, claim.category, claim.text, { support: [origin, ...scopeBasis], expiresAt });
    }
    const quote = {
      ...origin, rev: evidence.rev, epoch: evidence.accessEpoch,
      fragment: { field: 'answer' as const, start, end: start + excerpt.length },
    };
    add(region, {
      value: { ...claimRecallValue(fact, claim, row.tick, excerpt, !!options.beliefTools), ...conversationTag(fact, [source]) },
      sent: [root, quote], basis: scopeBasis, ...(expiresAt ? { expiresAt } : {}),
    });
  }

  async function collectHypothesis(fact: FactSnapshot) {
    const data = trySync(() => extractedUnderstanding(fact.value));
    if (!data?.belief) return;
    const evidence = await openHypothesisEvidence(tx, data, purpose, maySend);
    if (!evidence) return;
    const { objectBasis, sources } = evidence;
    if (heldBlocked(fact, data.evidence_refs, objectBasis)) return;
    add('claims', {
      value: buildHypothesisRecallValue(fact, data, sources, purpose),
      sent: [witness(fact), ...sources.map(s => witness(s.fact))],
      basis: objectBasis,
    });
  }

  async function collectUnderstanding(fact: FactSnapshot) {
    if (!canRecall(fact)) return;
    const value = trySync(() => extractedUnderstanding(fact.value));
    if (!value) return drop('revoked');
    if (value.kind === 'misconception') return;
    if (value.ttl && value.ttl <= at) return drop('expired');
    const sources = await openUnderstandingCitations(tx, value.evidence_refs, purpose, canRecall);
    if (sources.length !== value.evidence_refs.length) return drop('revoked');
    const spec = buildUnderstandingRecallSpec(fact, value, sources, requested);
    if (!spec) return drop('basis_stale');
    const object = value.scope.kind === 'object' ? value.scope.object : undefined;
    const support = sources.flatMap(source => source.basis);
    if (heldBlocked(fact, object ? [{ id: object }] : [], support)) return;
    const root = witness(fact);
    if (value.kind === 'preference' && value.sticky && value.text) {
      recordHard(root, 'preference', value.text, { support, expiresAt: value.ttl });
    }
    if (object && object !== scope.preference.context) return;
    add(spec.region, {
      value: { ...spec.value, ...conversationTag(fact, sources.map(s => s.fact)) }, sent: [root, ...sources.map(s => s.basis[0]!)],
      basis: sources.flatMap(s => s.basis.slice(1)),
      ...(value.ttl ? { expiresAt: value.ttl } : {}),
    });
  }

  const matched = new Map<string, { link: MemoryLink; basis: GatewayWitness[] }>();
  const linkKey = (link: MemoryLink) => `${link.kind}:${link.id}`;
  async function collectAnswer() {
    if (!scope.attempt) return;
    const current = wantsAnswer || wantsMemory ? await openMemoryAnswer(tx, scope.attempt, maySend) : undefined;
    if (!current) return drop('revoked');
    if (wantsAnswer) {
      const origin = await readFactOrigin(tx, current.fact.ref.id);
      if (origin?.author === 'learner') {
        add('current_answer', {
          value: {
            sourceRef: current.ref, content: current.content, occurredAt: current.submittedAt,
            recordedAt: null, recordedTick: origin.tick, help: 'unknown',
          },
          sent: [current.witness], basis: current.basis,
        });
      }
    }
    if (wantsMemory) {
      const link: MemoryLink = { kind: 'source', id: current.fact.ref.id };
      matched.set(linkKey(link), { link, basis: [current.witness] });
    }
  }

  async function collectLinks() {
    for (const link of scope.links) {
      const key = linkKey(link);
      if (matched.has(key)) continue;
      const basis: GatewayWitness[] = [];
      const access = { recipient: 'workspace' as const, maySend, track: (f: FactSnapshot) => basis.push(witness(f)) };
      const source = await resolveSource(tx, link.id, access, 'pinned', read);
      if (
        !source || (link.kind === 'concept' && source.kind !== 'concept') ||
        (link.kind === 'family' && (!Array.isArray(source.tags) || !source.tags.includes('question-family')))
      )
        continue;
      matched.set(key, { link, basis });
      if (!wantsCourse || link.kind !== 'concept' || typeof source.content !== 'string') continue;
      const root = basis.find(item => item.id === link.id);
      if (!root) continue;
      add('course_knowledge', {
        value: {
          ...(source.sourceRef === undefined ? {} : { sourceRef: source.sourceRef }),
          ...(source.title === undefined ? {} : { title: source.title }),
          content: textSlice(source.content, 0, 600).content,
        },
        sent: [root], basis,
      });
    }
  }

  async function collectScopedMemory(fact: FactSnapshot, { id, type }: { id: string; type: string }) {
    if (type === learnerPreferenceType) {
      const { text, scope: s, kind, ttl, sticky, evidence_refs } = understandingProjection(fact)!;
      if (text === null || heldBlocked(fact, evidence_refs)) return;
      const root = witness(fact);
      recordHard(root, 'preference', text, { declared: true });
      add('preferences', {
        value: { id, rev: fact.ref.rev, text: textSlice(text, 0, 600).content, scope: s, kind, ttl, sticky, evidence_refs },
        sent: [root],
      });
      return;
    }
    if (isExtractedUnderstanding(fact.value)) return;
    const memory = trySync(() => memoryAssertion(fact.value));
    if (!memory || !matchesMemoryAssertionScope(memory, at, scope.preference.context, scope.conditions)) return;
    const match = memory.links.find(link => matched.has(linkKey(link)));
    if (!match) return;
    const { basis } = matched.get(linkKey(match))!;
    if (heldBlocked(fact, memory.links, memory.evidence, basis)) return;
    if (!canRecall(fact)) return;
    const reviewed = await openReviewedMemory(tx, fact, memory, canRecall);
    if (!reviewed) return;
    const { originals, value } = reviewed;
    add('memory', {
      value, sent: [witness(fact), ...originals.map(i => i.witness)],
      basis: [...basis, ...originals.flatMap(i => i.basis)],
      ...(memory.scope.validUntil ? { expiresAt: memory.scope.validUntil } : {}),
    });
  }

  async function collectLinkedMemory() {
    await collectAnswer();
    if (wantsMemory || wantsCourse) await collectLinks();
    if (!wantsScopedMemory) return;
    const types = [wantsPreferences && learnerPreferenceType, wantsMemory && memoryAssertionType].filter(t => t !== false);
    const links = [...matched.values()].map(({ link }) => link);
    const counts = new Map<string, number>();
    const live = await listLiveFactRows(tx, { types, ...(wantsKeypoints ? {} : { purpose }), order: 'changed_desc' });
    const rows = live.filter(({ type, data }) => {
      const count = counts.get(type) ?? 0;
      if (count >= 24 || !matchesScope(data, type, scope.preference, links)) return false;
      counts.set(type, count + 1);
      return true;
    }).sort((a, b) => compareTicksDesc(a.changedTick, b.changedTick) || compareAscii(a.id, b.id));
    await collectCandidates(rows, 'classify', collectScopedMemory);
  }

  async function collectExperience(id: string) {
    const turn = await open(id);
    if (turn?.type !== 'activity.studyTurn') return;
    const status = (await readSlotStatus(tx, slotType, turn.ref.id))?.lastError?.status;
    if (status === 'failed' || status === 'unknown')
      add('experience', { value: { turn: turn.ref.id, outcome: status }, sent: [witness(turn)] });
  }

  const inventory = wants('chronicle') && intent === 'history'
    ? await readCompanionInventory(tx, maySend, Date.parse(at), options.trackGrade, held) : undefined;
  if (inventory) {
    for (const item of inventory.items) {
      if (options.trackGrade) item.grades.forEach(options.trackGrade);
      const witnesses = inventoryWitnesses(item);
      const sent = witnesses.filter(w => w.id === item.value.id);
      add('chronicle', { value: item.value, sent, basis: witnesses.filter(w => w.id !== item.value.id) });
    }
  }
  if (wants('goal') || wantsKeypoints) await collectGoal();
  if (wants('scheduled_tasks')) await collectTasks();
  if (wants('learner_model') && !automatic) await collectLearnerModel();
  if (wants('experience') && isSourceFactId(scope.experienceTurn)) await collectExperience(scope.experienceTurn);
  if (wants('claims') || wantsPreferences) await collectCandidates(await queryCurrentMemoryClaims(tx, filter), 'revoked', collectClaim);
  if (management && options.beliefTools) {
    const rows = await queryCurrentMemoryClaims(tx, { ...filter, type: memoryAssertionType });
    await collectCandidates(rows, 'skip', collectHypothesis);
  }
  if (wantsScopedMemory || wants('verified_playbooks')) {
    const { rows } = await listScopedUnderstandingIds(tx, memoryAssertionType, scope.preference.context ?? null);
    await collectCandidates(rows, 'skip', collectUnderstanding);
  }
  if (wantsScopedMemory || wantsCourse || wantsAnswer) await collectLinkedMemory();
  if (wantsMemory && !management) {
    const anchors = [...scope.links.map(link => String(link.id)), ...(options.retrievalAnchors ?? [])];
    const { items } = await readMisconceptions(tx, canRecall);
    for (const item of items) {
      const { value } = item;
      const [fact, ...sources] = misconceptionWitnesses(item);
      if (!fact) continue;
      if (anchors.length && !anchors.includes(value.conceptId) && !item.sources.some(s => anchors.includes(s.ref.id))) continue;
      if (ownTurn && item.sources.some(s => s.ref.id === ownTurn)) continue;
      add('memory', {
        value: { kind: 'misconception', id: value.id, text: value.rule, status: value.status, conceptId: value.conceptId },
        sent: [witness(fact)], basis: sources.map(witness),
      });
    }
  }

  const omissions: { cause: string; count: number }[] = [...dropped].map(([cause, count]) => ({ cause, count }));
  if (!wantsKeypoints) return { results, omissions, inventoryNotice: inventory?.notice };
  const { keypoints, graph, witnesses, bytes, expiresAt, packet } = await retrieveStudioContext(
    tx, keypointRequest(options, automatic), canRecall, recallStudy, hard, new Date(at), held, ownTurn,
  );
  omissions.push(...(packet?.omissions ?? []).map(({ cause, count, reason }) => ({ cause: reason ?? cause, count })));
  const hardCount = keypoints.filter(p => p.lane === 'hard').length;
  add('keypoints', {
    value: {
      keypoints: keypoints.map(point => {
        const conversation = point.factRef && origins.get(point.factRef.id);
        return conversation ? { ...point, conversation } : point;
      }),
      graph, stats: { hardCount, softCount: keypoints.length - hardCount, bytes },
    },
    sent: [...witnesses], ...(expiresAt ? { expiresAt } : {}),
  });
  return { results, omissions, packet, keypoints };
}
