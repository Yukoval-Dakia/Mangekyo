import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import {
  factId, isFactReadDenied, iterateObjectCatalog, readAvailable, readFactOrigin, readSlotStatus,
  type FactSnapshot, type LiveFactRow, type ReadTransaction,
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
  type MemoryRegion, type RecallCursorMeta, type RecallItem, type RecallRegions,
} from '@mangekyo/module-companion/views/recall-packet';
import type { GatewayWitness, HardStudyPoint } from '@mangekyo/module-companion/views/study-context';
import { extractedUnderstanding, isExtractedUnderstanding, understandingProjection } from '@mangekyo/module-companion/views/understanding';
import { isOnboardingMemo, learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import {
  FLOW_DERIVATION_SLOT_TYPES, projectLearnerModelFlowSignals,
} from '@mangekyo/module-learner/views/record-flow';
import { trySync } from '../core/read-support.ts';
import { purpose, slotType, toWitness } from '../core/identity.ts';
import { textSlice } from '../core/reading.ts';
import { loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';
import { misconceptionWitnesses, readMisconceptions } from './misconceptions.ts';
import { inventoryWitnesses, readCompanionInventory } from './companion-inventory.ts';
import { conversationOrigin, isRecallCarePaused, permitsRecallFact } from './companion-recall.ts';
import { priorDiscussionPage, type DiscussionCursorPoint } from './discussion-history.ts';
import {
  collectDirectivesRegion, collectHistoryDomainRecords, collectPostureRegion, collectProgressRegion,
} from './context-b1-regions.ts';
import { decodeReadCursor, encodeReadCursor, readCursorAuthority, type DecodedReadCursor } from './read-cursor.ts';
import { openUnderstandingCitations } from './understanding-read.ts';
import { queryCurrentMemoryClaims, claimDeadline, openClaimBasis, parseStoredClaim } from './claim-evidence.ts';
import { retrieveStudioContext } from './studio-retrieval.ts';
import { playbookTriggers, relevantPlaybook, teachingFocus, teachingRecipient } from './context-focus.ts';
import { readPlaybookRecall } from './context-playbooks.ts';

const asObj = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

function parseDiscussionCursor(raw: unknown): DiscussionCursorPoint | undefined {
  const row = asObj(raw);
  if (!row || Object.keys(row).some(k => k !== 't' && k !== 'i')) return undefined;
  if (typeof row.t !== 'string' || !/^(?:0|[1-9][0-9]{0,18})$/.test(row.t)) return undefined;
  if (typeof row.i !== 'string' || !isSourceFactId(row.i)) return undefined;
  return { tick: row.t, id: row.i };
}

export const listScopedUnderstandingIds = async (
  tx: ReadTransaction, factType: string, context: string | null,
) => {
  const rows: { id: string }[] = [];
  for await (const r of iterateObjectCatalog(tx, {
    types: [factType], purpose: 'teaching', order: 'changed_desc', pageSize: 32,
  })) {
    const d = asObj(r.data);
    const scope = asObj(d?.scope);
    if (!d || !isExtractedUnderstanding(d) || 'belief' in d) continue;
    if (scope?.kind === 'general' || (scope?.kind === 'object' && context !== null && scope.object === context)) {
      rows.push({ id: r.id });
      if (rows.length === 24) break;
    }
  }
  return { rows };
};

function matchesScope(data: unknown, type: string, scope: StudioMemoryScope['preference'], links: readonly MemoryLink[]) {
  const d = asObj(data);
  if (!d) return false;
  if (type === learnerPreferenceType) return !isOnboardingMemo(d) && d.scope !== undefined && jsonContains(scope, d.scope);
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

function keypointRequest({ scope, scene, retrievalAnchors, retrievalQuery, query, toolRead }: MemoryRequest, automatic: boolean) {
  const anchors = new Set<string>();
  if (scope.attempt) anchors.add(scope.attempt.id);
  for (const link of scope.links) anchors.add(String(link.id));
  if (scope.preference.context) anchors.add(scope.preference.context);
  if (automatic || toolRead) for (const id of retrievalAnchors ?? []) anchors.add(id);
  return {
    scene: scene ?? 'companion_turn', query: query ?? retrievalQuery ?? '',
    anchors: toolRead && query ? [] : [...anchors], maxBytes: 2130, requireRelevance: Boolean(toolRead),
  } as const;
}

export async function collectRecallRegions(
  { tx, held, readers }: ContextRead, options: MemoryRequest, requested: readonly MemoryRegion[], automatic: boolean,
) {
  const { scope, maySend, intent, ownTurn, query } = options;
  const management = intent === 'management';
  const tutoring = intent === 'tutoring';
  const filter = { management, ...(ownTurn && { ownTurn }), ...(management && query && { query }) };
  const at = new Date().toISOString();
  const carePaused = await isRecallCarePaused(tx, Date.parse(at));
  const results: RecallRegions<GatewayWitness> = new Map();
  const add = (region: MemoryRegion, entry: RecallItem<GatewayWitness>) => pushToMap(results, region, entry);
  const attachRecipient = (fn: (fact: FactSnapshot) => boolean): WorkspaceSourceRecipient =>
    Object.assign(fn, maySend.recipientId ? { recipientId: maySend.recipientId } : {});
  const recallGuard = attachRecipient(fact =>
    maySend(fact) && permitsRecallFact(fact, { allowShortTermState: true }),
  );
  const citedRecallGuard = attachRecipient(fact =>
    maySend(fact) && permitsRecallFact(fact, { allowShortTermState: true, allowCitedTurnSource: true }),
  );
  const canRecall = tutoring || (options.toolRead && !management)
    ? teachingRecipient(maySend)
    : recallGuard;
  const citedCanRecall = tutoring || (options.toolRead && !management)
    ? attachRecipient(fact => maySend(fact) && permitsRecallFact(fact, { allowCitedTurnSource: true }))
    : citedRecallGuard;
  const read = readers(purpose, options.toolRead ? canRecall : maySend);
  const rawRead = readers(purpose, maySend);
  const citedRead = readers(purpose, citedRecallGuard);
  const playbookSourceRead = readers(purpose, citedCanRecall);
  const witness = (fact: FactSnapshot): GatewayWitness => toWitness(fact, 'following');
  const wants = (region: MemoryRegion) => requested.includes(region);
  const wantsKeypoints = wants('keypoints');
  const wantsMemory = wants('memory');
  const wantsPreferences = wants('preferences');
  const wantsScopedMemory = wantsMemory || wantsPreferences;
  const wantsCourse = wants('course_knowledge');
  const wantsAnswer = wants('current_answer');
  const request = keypointRequest(options, automatic);
  const focus = teachingFocus(request.query, request.anchors);
  const targeted = options.toolRead && focus.scoped;
  const conceptIds = new Set(request.anchors);
  const named = new Map<string, GatewayWitness>();
  const conceptBasis = (ids: readonly string[]) => {
    if (ids.some(id => focus.direct.has(id))) return [];
    for (const id of ids) {
      const source = named.get(id);
      if (source) return [source];
    }
    return [...ranked.supportFor(ids)];
  };
  const dropped = new Map<OmissionCause, number>();
  const drop = (cause: OmissionCause) => {
    if (wantsKeypoints || cause === 'held') dropped.set(cause, (dropped.get(cause) ?? 0) + 1);
  };
  function heldBlocked(fact: FactSnapshot, ...groups: (readonly { id: string }[])[]) {
    if (!held.has(fact.ref.id) && !groups.some(refs => refs.some(ref => held.has(ref.id)))) return false;
    drop('held');
    return true;
  }
  const openWith = (reader: ReturnType<ContextRead['readers']>, id: string, reportDenial = false) => readAvailable(() =>
    reader.fact(factId(id), { mode: 'following' }).catch(error => {
      if (reportDenial) drop(isFactReadDenied(error) && error.reason === 'purpose' ? 'save_only' : 'revoked');
      throw error;
    }),
  );
  const open = (id: string, reportDenial = false) => openWith(read, id, reportDenial);
  const openRaw = (id: string, reportDenial = false) => openWith(rawRead, id, reportDenial);
  const openCited = (id: string, reportDenial = false) => openWith(citedRead, id, reportDenial);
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
    if (held.has(goal.witness.id)) return drop('held');
    const root = known.get(goal.witness.id);
    if (!root) return drop('basis_stale');
    if (goal.status === 'active') recordHard(root, 'goal', goal.text);
    if (wants('goal')) add('goal', { value: { id: root.id, text: compressKeypointText(goal.text, HARD_CHARS).text }, sent: [root] });
  }

  async function collectTasks() {
    const wantsScheduled = wants('scheduled_tasks'), wantsTodo = wants('todo');
    const scheduled = wantsScheduled ? await readTasks(tx, overview) : undefined;
    const todoTasks = wantsTodo ? await readTasks(tx, overview, null) : undefined;
    if ((!scheduled || !('items' in scheduled)) && (!todoTasks || !('items' in todoTasks))) return;
    const today = new Intl.DateTimeFormat('sv-SE', {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(Date.parse(at));
    const reportedHeld = new Set<string>();
    if (scheduled && 'items' in scheduled) for (const item of scheduled.items) {
      if (held.has(item.id)) {
        reportedHeld.add(item.id);
        drop('held');
        continue;
      }
      const knownWitness = known.get(item.id);
      if (knownWitness) add('scheduled_tasks', { value: item, sent: [knownWitness] });
    }
    if (todoTasks && 'items' in todoTasks) for (const item of todoTasks.items) {
      if (held.has(item.id)) {
        if (!reportedHeld.has(item.id)) drop('held');
        continue;
      }
      if (item.done || item.date < today) continue;
      const knownWitness = known.get(item.id);
      if (knownWitness) add('todo', { value: item, sent: [knownWitness] });
    }
  }

  async function collectLearnerModel() {
    const includeMastery = tutoring && wants('learner_model');
    const matchNames = (snaps: ReadonlyMap<string, FactSnapshot>) => {
      for (const [id, fact] of snaps) {
        const data = asObj(fact.value);
        if (['concept', 'method', 'archetype'].includes(String(data?.kind)) &&
            focus.matches(String(data?.title ?? data?.canonicalName ?? ''))) {
          conceptIds.add(id);
          named.set(id, witness(fact));
        }
      }
    };
    if (!wants('learner_model')) {
      if (targeted) {
        const { snapshots } = await loadFlowDirectorySnapshot(tx, {
          purpose, maySend: canRecall, excludedIds: held, directory: 'names',
        });
        matchNames(snapshots);
      }
      return;
    }
    if (targeted) {
      const { snapshots: nameSnaps } = await loadFlowDirectorySnapshot(tx, {
        purpose, maySend: canRecall, excludedIds: held, directory: 'names',
      });
      matchNames(nameSnaps);
      if (!conceptIds.size) return;
    }
    const { snap, snapshots } = await loadFlowDirectorySnapshot(tx, {
      purpose, maySend: canRecall, excludedIds: held, propagateHolds: true,
      directory: targeted ? { records: [...conceptIds] } : 'planning',
      includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
      workbookEvidence: includeMastery ? 'mastery' : true,
      ...(includeMastery && { learningAsOfMs: Date.parse(at) }),
    });
    for (const { witnessFactIds, ...signal } of projectLearnerModelFlowSignals([...conceptIds], snap, 3, targeted)) {
      if (witnessFactIds.some(id => held.has(id))) {
        drop('held');
        continue;
      }
      const facts = witnessFactIds.map(id => snapshots.get(id));
      if (!facts.length || !facts.every(f => f != null)) continue;
      const visible = new Set([
        signal.id, ...signal.misconceptions.map(m => m.id), ...signal.graphNeighbors.map(n => n.id),
        ...signal.recentAttempts.flatMap(a => [a.attemptId, a.paperId]), ...signal.relatedDiscussions.map(d => d.turnId),
        ...signal.provenance.map(p => p.id),
      ]);
      add('learner_model', {
        value: signal, sent: facts.filter(f => visible.has(f.ref.id)).map(witness),
        basis: [...facts.filter(f => !visible.has(f.ref.id)).map(witness), ...conceptBasis([signal.id])],
      });
    }
  }

  async function collectPlaybooks() {
    const method = options.method;
    // In a catalog-backed conversation the first pass is a title index.
    // An unrelated concept search must not implicitly open every method.
    if (options.methodCatalog && !method) return;
    async function collect(fact: FactSnapshot) {
      if (playbookTriggers(fact.value).some(id => held.has(id))) return drop('held');
      if (!permitsRecallFact(fact)) return;
      const pick = await readPlaybookRecall(fact, Date.parse(at), async ref => {
        if (held.has(ref.id)) return;
        return playbookSourceRead.reopen({ ...ref, mode: 'following' });
      }, tx);
      if (!pick?.verified || (pick.legacy && !method) || pick.antiPattern) return;
      const { title, triggers, steps, counters } = pick;
      const governance = asObj(asObj(fact.value)?.governance);
      const expiresAt = governance?.sticky === true ? undefined : governance?.ttlUntil;
      add('verified_playbooks', {
        value: { id: fact.ref.id, rev: fact.ref.rev, title, triggers, steps, counters },
        sent: [witness(fact)], basis: [...pick.basis.map(witness), ...conceptBasis(playbookTriggers(fact.value))],
        ...(typeof expiresAt === 'string' && !pick.pinned && { expiresAt }),
      });
    }
    if (method) {
      if (held.has(method.id)) return drop('held');
      const fact = await open(method.id);
      if (!fact || fact.type !== 'learner.playbook') return;
      if (playbookTriggers(fact.value).some(id => held.has(id))) return drop('held');
      if (!permitsRecallFact(fact)) return;
      const current = witness(fact);
      if (current.rev === method.rev && current.epoch === method.epoch) await collect(fact);
      return;
    }
    const eligible: LiveFactRow[] = [];
    for await (const row of iterateObjectCatalog(tx, {
      types: ['learner.playbook'], purpose, order: 'changed_desc', pageSize: 32,
    })) {
      if (held.has(row.id) || !relevantPlaybook(row.data, conceptIds)) continue;
      eligible.push(row);
      if (eligible.length === 32) break;
    }
    await collectCandidates(eligible, 'skip', collect);
  }

  async function collectClaim(fact: FactSnapshot, row: { tick: string }) {
    const claim = parseStoredClaim(fact.value);
    if (!claim) return drop('revoked');
    const isRefusal = claim.version === 1 && claim.category === 'refusal';
    const opened = await openClaimBasis(
      tx, claim, isRefusal ? openRaw : openCited, scope.preference.context, management,
    );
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
    if (!isRefusal) {
      if (carePaused) return;
      const check = claim.version === 1 && claim.authority === 'directive' ? recallGuard : canRecall;
      const sourceCheck = claim.version === 1 && claim.authority === 'directive'
        ? citedRecallGuard : citedCanRecall;
      if (!check(fact) || !sourceCheck(source) || !opened.basis.every(sourceCheck)) return;
    }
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
      fragment: {
        ...(evidence.steer ? { field: 'steer' as const, ...evidence.steer } : { field: 'answer' as const }),
        start, end: start + excerpt.length,
      },
    };
    add(region, {
      value: { ...claimRecallValue(fact, claim, row.tick, excerpt, !!options.beliefTools), ...conversationTag(fact, [source]) },
      sent: [root, quote], basis: scopeBasis, ...(expiresAt ? { expiresAt } : {}),
    });
  }

  async function collectHypothesis(fact: FactSnapshot) {
    if (carePaused || !recallGuard(fact)) return;
    const data = trySync(() => extractedUnderstanding(fact.value));
    if (!data?.belief) return;
    const evidence = await openHypothesisEvidence(tx, data, purpose, citedRecallGuard);
    if (!evidence) return;
    const { objectBasis, sources } = evidence;
    if (sources.some(s => !citedRecallGuard(s.fact))) return;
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
    const sources = await openUnderstandingCitations(tx, value.evidence_refs, purpose, citedCanRecall);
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
    if (targeted && spec.region === 'memory' &&
        focus.relevance(fact.ref.id, value.text, object, support.map(w => w.id)) === undefined) return;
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
      if (isOnboardingMemo(fact.value) || !canRecall(fact)) return;
      const { text, scope: s, kind, ttl, sticky, evidence_refs } = understandingProjection(fact)!;
      if (text === null || heldBlocked(fact, evidence_refs)) return;
      const root = witness(fact);
      // The on-demand packet already has a preferences region, including scope.
      // Reserve keypoint space for the actual question and keep later pages stable.
      if (!options.toolRead) recordHard(root, 'preference', text, { declared: true });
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
    if (targeted && focus.relevance(id, memory.text, match.id, memory.evidence.map(e => e.id)) === undefined) return;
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
    const types = [
      wantsPreferences && learnerPreferenceType,
      wantsMemory && !carePaused && memoryAssertionType,
    ].filter(t => t !== false);
    if (!types.length) return;
    const links = [...matched.values()].map(({ link }) => link);
    const counts = new Map<string, number>();
    const rows: LiveFactRow[] = [];
    for await (const row of iterateObjectCatalog(tx, {
      types, ...(wantsKeypoints ? {} : { purpose }), order: 'changed_desc', pageSize: 32,
    })) {
      const count = counts.get(row.type) ?? 0;
      if (count >= 24 || !matchesScope(row.data, row.type, scope.preference, links)) continue;
      counts.set(row.type, count + 1);
      rows.push(row);
      if (types.every(t => (counts.get(t) ?? 0) >= 24)) break;
    }
    rows.sort((a, b) => compareTicksDesc(a.changedTick, b.changedTick) || compareAscii(a.id, b.id));
    await collectCandidates(rows, 'classify', collectScopedMemory);
  }

  async function collectExperience(id: string) {
    const turn = await open(id);
    if (turn?.type !== 'activity.studyTurn') return;
    const status = (await readSlotStatus(tx, slotType, turn.ref.id))?.lastError?.status;
    if (status === 'failed' || status === 'unknown')
      add('experience', { value: { turn: turn.ref.id, outcome: status }, sent: [witness(turn)] });
  }

  const wantsChronicle = !carePaused && wants('chronicle') && ['history', 'execution', 'reflection'].includes(intent);
  const wantsInventory = !carePaused && wants('inventory');
  const objectId = scope.preference.context;
  let cursorMeta: RecallCursorMeta | undefined;
  let cursorError: Extract<DecodedReadCursor<unknown>, { ok: false }> | undefined;
  if (wantsChronicle && options.section !== 'inventory' && objectId && options.toolRead && options.owner.kind === 'session') {
    const authority = await readCursorAuthority(tx, {
      entry: 'discussion_history', purpose, recipient: `workspace:${maySend.recipientId ?? ''}`,
      query: { turnId: options.owner.id, objectId, query: query ?? null, section: options.section ?? null },
      holds: held,
    });
    let after: DiscussionCursorPoint | undefined;
    if (options.cursor !== undefined) {
      const decoded = decodeReadCursor(options.cursor, authority, parseDiscussionCursor);
      if (!decoded.ok) {
        cursorError = decoded;
        return { results, omissions: [], cursorError };
      }
      after = decoded.payload;
    }
    const page = await priorDiscussionPage(
      tx, options.owner.id, objectId, held, maySend, query ? focus.matches : undefined,
      { includePriorVersions: true, ...(after ? { after } : {}) },
    );
    for (const quote of page.items) add('chronicle', quote);
    if (page.truncated && page.nextAfter) {
      const nextCursor = encodeReadCursor(authority, { t: page.nextAfter.tick, i: page.nextAfter.id });
      cursorMeta = { truncated: true, incomplete: true, cursor: nextCursor, nextCursor };
    } else if (options.cursor !== undefined || page.items.length > 0) {
      cursorMeta = { truncated: page.truncated, incomplete: page.incomplete };
    }
    if (options.cursor !== undefined) {
      return { results, omissions: [], ...(cursorMeta ? { cursorMeta } : {}) };
    }
  } else if (options.cursor !== undefined) {
    cursorError = { ok: false, code: 'invalid_args', message: '当前视点或区域不支持 cursor 续读。' };
    return { results, omissions: [], cursorError };
  }
  const wantsChronicleInventory = wantsChronicle && options.section !== 'discussion';
  const inventory = wantsChronicleInventory || wantsInventory
    ? await readCompanionInventory(tx, maySend, Date.parse(at), options.trackGrade, held) : undefined;
  if (inventory) {
    for (const item of inventory.items) {
      const { id, title, subject, concepts, excerpt } = item.value;
      const labels = [title, subject, excerpt, ...concepts?.map(c => c.title) ?? []];
      if (query && id !== query && !concepts?.some(c => c.id === query) && !labels.some(text => focus.matches(text))) continue;
      if (options.trackGrade) item.grades.forEach(options.trackGrade);
      const witnesses = inventoryWitnesses(item);
      const sent = witnesses.filter(w => w.id === item.value.id);
      const record = { value: item.value, sent, basis: witnesses.filter(w => w.id !== item.value.id) };
      if (wantsChronicleInventory) add('chronicle', record);
      if (wantsInventory) add('inventory', record);
    }
  }
  const b1Ctx = { tx, held, maySend: canRecall, add, ...(query ? { matches: focus.matches } : {}) };
  if (wants('posture')) await collectPostureRegion(b1Ctx);
  if (wants('directives')) await collectDirectivesRegion(b1Ctx);
  if (wants('progress')) await collectProgressRegion(b1Ctx);
  const wantsHistoryRecords = wantsChronicle && options.section !== 'discussion' && options.section !== 'inventory';
  const wantsReflections = !carePaused && wants('reflections');
  if (wantsHistoryRecords || wantsReflections) {
    await collectHistoryDomainRecords(b1Ctx, wantsHistoryRecords, wantsReflections);
  }
  if (wants('goal') || wantsKeypoints) await collectGoal();
  if (wants('scheduled_tasks') || wants('todo')) await collectTasks();
  if (!carePaused && wants('experience') && isSourceFactId(scope.experienceTurn)) {
    await collectExperience(scope.experienceTurn);
  }
  if (wants('claims') || wantsPreferences) await collectCandidates(await queryCurrentMemoryClaims(tx, filter), 'revoked', collectClaim);
  if (management && options.beliefTools && !carePaused) {
    const rows = await queryCurrentMemoryClaims(tx, { ...filter, type: memoryAssertionType });
    await collectCandidates(rows, 'skip', collectHypothesis);
  }
  if (!carePaused && (wantsScopedMemory || wants('verified_playbooks'))) {
    const { rows } = await listScopedUnderstandingIds(tx, memoryAssertionType, scope.preference.context ?? null);
    await collectCandidates(rows, 'skip', collectUnderstanding);
  }
  if (wantsScopedMemory || wantsCourse || wantsAnswer) await collectLinkedMemory();
  const wantsRetrieval = wantsKeypoints ||
    (targeted && (wants('learner_model') || wants('verified_playbooks') || wantsMemory));
  const retrieved = !carePaused && wantsRetrieval
    ? await retrieveStudioContext(tx, request, canRecall, recallStudy, hard, new Date(at), held, ownTurn) : undefined;
  const ranked = teachingFocus(request.query, request.anchors, retrieved?.packet);
  if (targeted) for (const id of ranked.related) conceptIds.add(id);
  // An expansion must resolve the same named concepts as the original multi-region read.
  const wantsModel = wants('learner_model') || (targeted && (wantsMemory || wants('verified_playbooks')));
  if (!carePaused && !automatic && wantsModel) await collectLearnerModel();
  if (!carePaused && wants('verified_playbooks') && options.toolRead) await collectPlaybooks();
  if (!carePaused && wantsMemory && !management) {
    const items = retrieved ? await retrieved.allCauses() : (await readMisconceptions(tx, canRecall)).items;
    for (const item of items) {
      const { value } = item;
      const [fact, ...sources] = misconceptionWitnesses(item);
      if (!fact || held.has(value.conceptId) || sources.some(s => held.has(s.ref.id) || !canRecall(s))) continue;
      if (targeted || request.anchors.length) {
        if (!conceptIds.has(value.conceptId) &&
            ranked.relevance(fact.ref.id, value.rule, value.conceptId, sources.map(s => s.ref.id)) === undefined) continue;
      }
      if (ownTurn && sources.some(s => s.ref.id === ownTurn)) continue;
      add('memory', {
        value: {
          kind: 'misconception', id: value.id, text: value.rule, status: value.status, conceptId: value.conceptId,
          factRef: { id: fact.ref.id, rev: fact.ref.rev },
        },
        sent: [witness(fact)], basis: [...sources.map(witness), ...conceptBasis([value.conceptId])],
      });
    }
  }

  const omissions: { cause: string; count: number }[] = [...dropped].map(([cause, count]) => ({ cause, count }));
  if (!wantsKeypoints || !retrieved) {
    return {
      results, omissions,
      inventoryNotice: intent === 'history' ? inventory?.notice : undefined,
      ...(cursorMeta ? { cursorMeta } : {}),
    };
  }
  const { keypoints, graph, witnesses, bytes, expiresAt, packet } = retrieved;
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
    sent: witnesses.filter(w => keypoints.some(k => k.factRef?.id === w.id && k.factRef.rev === w.rev)),
    basis: [...witnesses], ...(expiresAt ? { expiresAt } : {}),
  });
  return { results, omissions, packet, keypoints };
}
