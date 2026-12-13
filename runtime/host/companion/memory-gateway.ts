import { createHash } from 'node:crypto';
import type { RecallPacket } from '@mangekyo/contracts/recall';
import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import {
  factId, isFactReadDenied, readAvailable, readFactOrigin, readSlotStatus, recordLocalRead, snapshotFactReaders,
  type Db, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { readGoal, readTasks, type LearningOverviewAccess } from '@mangekyo/module-activity/views/learning-overview';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import type { StudioMemoryScope } from '@mangekyo/module-activity/views/current-object';
import { pushToMap, sameRevisionRef } from '@mangekyo/module-activity/views/validation';
import { openHypothesisEvidence, openMemoryAnswer, openReviewedMemory } from '../knowledge/assertion-evidence.ts';
import { claimRecallValue } from '@mangekyo/module-companion/views/belief';
import { memoryAssertion, memoryAssertionType, type MemoryLink } from '@mangekyo/module-companion/views/memory-assertion';
import { compressKeypointText, HARD_CHARS, type OmissionCause } from '@mangekyo/module-companion/views/memory-keypoints';
import {
  buildHypothesisRecallValue, buildUnderstandingRecallSpec, matchesMemoryAssertionScope, resolveClaimRecallRegion,
} from '@mangekyo/module-companion/views/memory-slice';
import {
  recallPacket, recallRegions, type MemoryIntent, type MemoryRegion, type RecallItem, type RecallRegions,
  type RegionPage,
} from '@mangekyo/module-companion/views/recall-packet';
import type { GatewayWitness, HardStudyPoint } from '@mangekyo/module-companion/views/study-context';
import { extractedUnderstanding, isExtractedUnderstanding, understandingProjection } from '@mangekyo/module-companion/views/understanding';
import { learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import { projectLearnerModelFlowSignals } from '@mangekyo/module-learner/views/record-flow';
import { trySync } from '../core/read-support.ts';
import { purpose, slotType, studioHost, studioLearner, toWitness } from '../core/identity.ts';
import { textSlice } from '../core/reading.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { inventoryWitnesses, readCompanionInventory, type TrackGrade } from '../knowledge/companion-inventory.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { conversationOrigin, permitsRecallFact } from '../knowledge/companion-recall.ts';
import { listScopedMemoryIds, listScopedUnderstandingIds } from '../research/research-reads.ts';
import { openUnderstandingCitations } from '../knowledge/understanding-read.ts';
import { hardKeypointCandidates, type HardMemoryInput } from '../research/memory-network.ts';
import { claimDeadline, openClaimBasis, parseStoredClaim } from '../knowledge/claim-evidence.ts';
import { queryCurrentMemoryClaims } from '../research/memory-overview.ts';
import { retrieveStudioContext } from '../knowledge/studio-retrieval.ts';

export type { MemoryIntent, RegionPage };
export type MemoryPacket = NonNullable<Awaited<ReturnType<typeof readMemoryGateway>>>;

type CollectOptions = {
  trackGrade?: TrackGrade | undefined; sessionId?: string; ownTurn?: string; management?: boolean; query?: string; beliefTools?: boolean;
  retrieval?: 'companion_turn' | 'classroom_prep'; retrievalQuery?: string; retrievalAnchors?: readonly string[];
  tutoring?: boolean; history?: boolean;
};

function keypointRequest(scope: StudioMemoryScope, options: CollectOptions) {
  const anchors = new Set<string>();
  if (scope.attempt) anchors.add(scope.attempt.id);
  for (const link of scope.links) anchors.add(String(link.id));
  if (scope.preference.context) anchors.add(scope.preference.context);
  for (const id of options.retrievalAnchors ?? []) anchors.add(id);
  return {
    scene: options.retrieval ?? 'companion_turn', query: options.retrievalQuery ?? options.query ?? '',
    anchors: [...anchors], maxBytes: 2130,
  } as const;
}

async function collectRecall(
  tx: ReadTransaction, scope: StudioMemoryScope, at: string, requested: readonly MemoryRegion[],
  maySend: WorkspaceSourceRecipient, options: CollectOptions, automatic: boolean,
) {
  const held = await listMemoryHolds(tx);
  const results: RecallRegions<GatewayWitness> = new Map();
  const add = (region: MemoryRegion, entry: RecallItem<GatewayWitness>) => pushToMap(results, region, entry);
  const read = snapshotFactReaders(tx)(purpose, maySend);
  const witness = (fact: FactSnapshot): GatewayWitness => toWitness(fact, 'following');
  const wants = (region: MemoryRegion) => requested.includes(region);
  const wantsKeypoints = wants('keypoints');
  const wantsMemory = wants('memory');
  const wantsPreferences = wants('preferences');
  const wantsScopedMemory = wantsMemory || wantsPreferences;
  const wantsCourse = wants('course_knowledge');
  const wantsAnswer = wants('current_answer');
  const canRecall: WorkspaceSourceRecipient = Object.assign(
    (fact: FactSnapshot) => maySend(fact) && (!options.tutoring || permitsRecallFact(fact)),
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
    for (const point of hardKeypointCandidates([{ source, id, rev, text, declared }])) {
      hard.push({ point, witnesses: [root, ...support], ...(expiresAt ? { expiresAt } : {}) });
    }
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
    const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose, maySend });
    for (const { witnessFactIds, ...signal } of projectLearnerModelFlowSignals(focusIds, snap)) {
      const facts = witnessFactIds.map(id => snapshots.get(id));
      if (facts.length && facts.every(f => f != null)) add('learner_model', { value: signal, sent: facts.map(witness) });
    }
  }

  async function collectClaim(fact: FactSnapshot, row: { tick: string }) {
    const claim = parseStoredClaim(fact.value);
    if (!claim) return drop('revoked');
    const opened = await openClaimBasis(tx, claim, open, scope.preference.context, options.management);
    if (opened.cause) return drop(opened.cause);
    const { source, evidence, excerpt, start } = opened;
    const expiresAt = claimDeadline(claim);
    const expired = expiresAt && expiresAt <= at;
    if (expired && !options.management) return drop('expired');
    const region = maySend(source) ? resolveClaimRecallRegion(claim, !!options.management, at, requested) : undefined;
    if (!region) {
      if (claim.version === 1 && claim.action === 'forget') return drop('revoked');
      if (expired) drop('expired');
      return;
    }
    if (options.tutoring && claim.version === 1 && claim.authority !== 'directive' &&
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
    const { rows } = await listScopedMemoryIds(
      tx, wantsPreferences ? learnerPreferenceType : null, wantsMemory ? memoryAssertionType : null,
      JSON.stringify(scope.preference), JSON.stringify([...matched.values()].map(({ link }) => link)), wantsKeypoints,
    );
    await collectCandidates(rows, 'classify', collectScopedMemory);
  }

  async function collectExperience(id: string) {
    const turn = await open(id);
    if (turn?.type !== 'activity.studyTurn') return;
    const status = (await readSlotStatus(tx, slotType, turn.ref.id))?.lastError?.status;
    if (status === 'failed' || status === 'unknown')
      add('experience', { value: { turn: turn.ref.id, outcome: status }, sent: [witness(turn)] });
  }

  if (wants('chronicle') && options.history) {
    for (const item of await readCompanionInventory(tx, maySend, Date.parse(at), options.trackGrade, held)) {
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
  if (wants('claims') || wantsPreferences) await collectCandidates(await queryCurrentMemoryClaims(tx, options), 'revoked', collectClaim);
  if (options.management && options.beliefTools) {
    const rows = await queryCurrentMemoryClaims(tx, { ...options, type: memoryAssertionType });
    await collectCandidates(rows, 'skip', collectHypothesis);
  }
  if (wantsScopedMemory || wants('verified_playbooks')) {
    const { rows } = await listScopedUnderstandingIds(tx, memoryAssertionType, scope.preference.context ?? null);
    await collectCandidates(rows, 'skip', collectUnderstanding);
  }
  if (wantsScopedMemory || wantsCourse || wantsAnswer) await collectLinkedMemory();

  const omissions: { cause: string; count: number }[] = [...dropped].map(([cause, count]) => ({ cause, count }));
  if (!wantsKeypoints) return { results, omissions };
  let packet: RecallPacket | undefined;
  const { keypoints, graph: retrievedGraph, witnesses, bytes, expiresAt } = await retrieveStudioContext(
    tx, keypointRequest(scope, options), canRecall,
    async (inner, request, ports) => {
      const result = await recallStudy(inner, request, ports);
      packet = result.packet;
      return result;
    },
    hard, new Date(at), held,
  );
  omissions.push(...(packet?.omissions ?? []).map(({ cause, count, reason }) => ({ cause: reason ?? cause, count })));
  const hardCount = keypoints.filter(p => p.lane === 'hard').length;
  add('keypoints', {
    value: {
      keypoints: keypoints.map(point => {
        const conversation = point.factRef && origins.get(point.factRef.id);
        return conversation ? { ...point, conversation } : point;
      }),
      graph: retrievedGraph, stats: { hardCount, softCount: keypoints.length - hardCount, bytes },
    },
    sent: [...witnesses], ...(expiresAt ? { expiresAt } : {}),
  });
  return { results, omissions, packet, keypoints };
}

export async function readMemoryGateway(options: {
  db: Db; owner: { kind: 'session' | 'derivation'; id: string; step: string }; scope: StudioMemoryScope; intent: MemoryIntent;
  maxBytes: number; expand?: RegionPage; maySend: WorkspaceSourceRecipient; authorize: (tx: ReadTransaction) => Promise<void>;
  trackGrade?: TrackGrade | undefined; sessionId?: string; ownTurn?: string; query?: string; beliefTools?: boolean;
  scene?: 'companion_turn' | 'classroom_prep';
  retrievalQuery?: string; retrievalAnchors?: readonly string[];
}) {
  const { db, owner, scope, intent, maxBytes, expand, maySend, authorize, ownTurn, query } = options;
  const regions = recallRegions(intent, maxBytes, expand);
  const queryOpts = { ...(options.beliefTools ? { beliefTools: true } : {}), ...(ownTurn ? { ownTurn } : {}), ...(query ? { query } : {}) };
  const automatic = !expand && intent === 'tutoring';
  const collect = async (tx: ReadTransaction) => {
    const collected = await collectRecall(
      tx, scope, new Date().toISOString(), regions, maySend,
      {
        management: intent === 'management', tutoring: intent === 'tutoring', history: intent === 'history', ...queryOpts,
        trackGrade: options.trackGrade, ...(options.sessionId && { sessionId: options.sessionId }),
        ...(automatic
          ? {
              retrieval: options.scene ?? 'companion_turn', retrievalQuery: options.retrievalQuery ?? '',
              retrievalAnchors: options.retrievalAnchors ?? [],
            }
          : {}),
      },
      automatic,
    );
    const assembled = recallPacket(
      intent, regions, collected.results, automatic ? Math.min(3200, maxBytes) : maxBytes,
      text => createHash('sha256').update(text).digest('hex'), expand, collected.omissions, automatic,
    );
    const packet = collected.packet;
    // Only the single keypoint group that survived packing will be visible in the automatic user message.
    const sentPreferences = automatic && assembled.bundle.data.keypoints?.length === 1
      ? (collected.keypoints ?? []).flatMap(point => {
          if (point.topic !== 'preference' || point.lane !== 'hard' || point.truncated || !point.factRef) return [];
          const ref = point.factRef;
          const source = assembled.receipt.sent.find(w => sameRevisionRef(w, ref));
          return source ? [{ ...source, text: point.text }] : [];
        })
      : [];
    if (!packet) return { ...assembled, sentPreferences };
    const recall = { receipt: packet.receipt, degraded: packet.degraded, omissions: packet.omissions };
    return { ...assembled, sentPreferences, receipt: { ...assembled.receipt, recall }, audit: { ...assembled.audit, recall } };
  };
  let recall: Awaited<ReturnType<typeof collect>> | undefined;
  const receipt = await recordLocalRead(
    db,
    {
      learner: studioLearner, ownerKind: owner.kind, ownerId: owner.id, stepKey: owner.step, label: 'local:learning-memory',
      input: {
        purpose, intent, maxBytes, scope, ...queryOpts,
        ...(options.scene ? { scene: options.scene, anchors: options.retrievalAnchors ?? [] } : {}),
        ...(expand ? { expand } : {}),
      },
    },
    async tx => JSON.stringify((recall = await collect(tx)).audit),
    authorize,
  );
  recall ??= await studioHost(db).snapshot(async tx => {
    await authorize(tx);
    return collect(tx);
  });
  return JSON.stringify(recall.audit) === receipt ? recall : undefined;
}
