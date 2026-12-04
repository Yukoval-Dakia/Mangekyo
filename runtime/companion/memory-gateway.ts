import { createHash } from 'node:crypto';
import { withOptionalQueryEmbedding } from '../../executors/memory-engine/embedding-client.ts';
import { recallStudyCandidates } from '../../executors/memory-engine/retrieve.ts';
import {
  factId, isFactReadDenied, listRevisionProvenance, listScopedMemoryIds,
  listScopedUnderstandingIds, readAvailable, readFactOrigin, readSlotStatus,
  type Db, type FactId, type FactSnapshot, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import { type StudioMemoryScope } from '../../modules/activity/current-object-basis.ts';
import { readLearningOverview } from '../../modules/activity/learning-overview.ts';
import { isSourceFactId, sourceReference } from '../../modules/activity/source-values.ts';
import { workbookAttempt, workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { claimRecallValue, recallClaimEvidence, workbookRecallValue } from '../../modules/companion/belief.ts';
import { memoryAssertion, memoryAssertionType, type MemoryLink } from '../../modules/companion/memory-assertion.ts';
import {
  compressKeypointText, listMemoryHolds, walkMemoryGraph,
  type KeypointCandidate, type OmissionCause,
} from '../../modules/companion/memory-keypoints.ts';
import { buildKeypointBrief, hardKeypointCandidates, type HardMemoryInput } from '../../modules/companion/memory-network.ts';
import { readMemoryClaimOrigin } from '../../modules/companion/memory-overview.ts';
import { buildHypothesisRecallValue, buildUnderstandingRecallSpec, matchesMemoryAssertionScope, resolveClaimRecallRegion } from '../../modules/companion/memory-slice.ts';
import {
  recallPacket, recallRegions,
  type MemoryIntent, type MemoryRegion, type RecallItem, type RecallRegions, type RegionPage, type SentWitness,
} from '../../modules/companion/recall-packet.ts';
import { retrieveStudioContext } from '../../modules/companion/studio-retrieval.ts';
import type { GatewayWitness } from '../../modules/companion/study-context.ts';
import { extractedUnderstanding, isExtractedUnderstanding, understandingProjection } from '../../modules/companion/understanding.ts';
import { learnerPreferenceType } from '../../modules/learner/preference-values.ts';
import { memoryGraphNeighbors, projectLearnerModelFlowSignals } from '../../modules/learner/record-flow.ts';
import { registerStudioService } from '../host-core/context.ts';
import { purpose, purposeReader, slotType, studioHost, studioLearner, toWitness } from '../host-core/identity.ts';
import { textSlice } from '../host-core/reading.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../host-core/record-flow.ts';
import { openObjectiveCitations } from '../host-core/studio-reads.ts';
import { checkStudioExternalFact } from '../host-core/external-source-host.ts';
import { openKnowledgeEdge, resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { openUnderstandingCitations } from '../research/research-understanding.ts';
import { openHypothesisObject } from './hypothesis-object.ts';
import { currentMemoryClaims, openClaimEvidence, readClaimValue } from './memory-claims.ts';

export type { GatewayWitness, MemoryIntent, RegionPage };
export { recallPacket, recallRegions };
export type MemoryScope = StudioMemoryScope;
export { memoryScopeForObject } from '../../modules/activity/current-object-basis.ts';

export const studioRetrieval = (tx: ReadTransaction, maySend: WorkspaceSourceRecipient | 'learner') => ({
  reader: purposeReader(tx, maySend === 'learner' ? () => true : maySend),
  checkRecipient: (fact: FactSnapshot) => checkStudioExternalFact(tx, fact, purpose, maySend),
  openEdge: async (id: string) => (await openKnowledgeEdge(tx, id, maySend === 'learner' ? { recipient: 'learner' } : { recipient: 'workspace', maySend }))?.opened.map(([fact, mode]) => toWitness(fact, mode)),
  openCitations: (refs: Parameters<typeof openUnderstandingCitations>[1]) => openUnderstandingCitations(tx, refs, purpose, maySend === 'learner' ? () => true : maySend),
  openObject: (data: Parameters<typeof openHypothesisObject>[1]) => openHypothesisObject(tx, data, maySend === 'learner' ? () => true : maySend),
  openSource: (id: string, track: (fact: FactSnapshot) => void) => resolveSource(tx, id, maySend === 'learner' ? { recipient: 'learner', track } : { recipient: 'workspace', maySend, track }, 'following'),
});

async function collectRecall(
  tx: ReadTransaction,
  scope: StudioMemoryScope,
  at: string,
  requested: readonly MemoryRegion[],
  maySend: WorkspaceSourceRecipient,
  options: {
    ownTurn?: string;
    management?: boolean;
    query?: string;
    beliefTools?: boolean;
    retrieval?: 'companion_turn' | 'classroom_prep';
    retrievalQuery?: string;
    retrievalAnchors?: readonly string[];
  },
  automatic: boolean,
) {
  const results: RecallRegions<GatewayWitness> = new Map();
  let briefOmissions: { cause: string; count: number }[] = [];
  const finish = () => ({ results, omissions: briefOmissions });
  const add = (region: MemoryRegion, entry: RecallItem<GatewayWitness>) => {
    const list = results.get(region) ?? [];
    list.push(entry);
    results.set(region, list);
  };
  const read = purposeReader(tx, maySend);
  const open = (id: string) => readAvailable(() => read.fact(factId(id), { mode: 'following' }));
  const witness = (fact: FactSnapshot): GatewayWitness => toWitness(fact, 'following');
  const access = { recipient: 'workspace' as const, maySend };
  const wantsKeypoints = requested.includes('keypoints');
  const dropped = new Map<OmissionCause, number>();
  const drop = (cause: OmissionCause, n = 1) => dropped.set(cause, (dropped.get(cause) ?? 0) + n);
  const keypointWitnesses = new Map<string, SentWitness<GatewayWitness>>();
  const supportingWitnesses = new Map<string, readonly GatewayWitness[]>();
  const expirations = new Map<string, string>();
  const rememberWitness = (item: SentWitness<GatewayWitness>) => keypointWitnesses.set(`${item.id}:${item.rev}`, item);
  const hardInputs: HardMemoryInput[] = [];
  const softExtraCandidates: KeypointCandidate[] = [];

  if (requested.includes('goal') || requested.includes('scheduled_tasks') || wantsKeypoints) {
    const overview = await readLearningOverview(tx, { callerPurpose: purpose, maySend: (_p, fact) => maySend(fact) });
    const known = new Map(
      overview.witnesses.map(w => [w.id, { id: w.id, rev: w.rev, epoch: w.accessEpoch, type: w.type, mode: 'following' as const }]),
    );
    if (wantsKeypoints && overview.goal.state === 'set' && overview.goal.status === 'active' && overview.goal.text != null && overview.goal.witness) {
      const goalWitness = known.get(overview.goal.witness.id);
      if (goalWitness) {
        rememberWitness(goalWitness);
        hardInputs.push({ source: 'goal', id: overview.goal.witness.id, rev: goalWitness.rev, text: overview.goal.text });
      } else drop('basis_stale');
    }
    if (wantsKeypoints && overview.goal.state === 'unavailable') drop('revoked');
    if (requested.includes('goal') && overview.goal.state === 'set' && overview.goal.text != null && overview.goal.witness) {
      add('goal', {
        value: { id: overview.goal.witness.id, text: compressKeypointText(overview.goal.text, 80).text },
        sent: [known.get(overview.goal.witness.id)!],
      });
    }
    if (requested.includes('scheduled_tasks') && Array.isArray((overview.tasks as { items?: unknown }).items)) {
      for (const item of (overview.tasks as { items: readonly { id: string }[] }).items) {
        add('scheduled_tasks', { value: item, sent: [known.get(item.id)!] });
      }
    }
  }

  let graph: Awaited<ReturnType<typeof walkMemoryGraph<GatewayWitness>>> | undefined;
  const useHybrid = Boolean(wantsKeypoints && options.retrieval);
  if (!useHybrid && (requested.includes('learner_model') || wantsKeypoints)) {
    const focusIds = [
      scope.attempt?.id,
      ...scope.links.map(l => l.id),
      isSourceFactId(scope.preference.context) ? scope.preference.context : undefined,
    ].filter((id): id is string => Boolean(id));
    if (!focusIds.length && wantsKeypoints) {
      const goal = hardInputs.find(input => input.source === 'goal');
      if (goal) focusIds.push(goal.id);
    }
    const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose, maySend });
    const signals = automatic ? [] : projectLearnerModelFlowSignals(focusIds, snap);
    if (wantsKeypoints) {
      const walk = await walkMemoryGraph<GatewayWitness>(focusIds, {
        neighbors: id => memoryGraphNeighbors(snap, id),
        async open(id) {
          const fact = await open(id);
          if (!fact) return;
          const value = fact.value as { kind?: string; title?: string; canonicalName?: string; head?: string; withdrawn?: boolean };
          if (fact.type === 'learner.studyMark' && value.withdrawn) return;
          const label = value?.kind === 'concept' ? compressKeypointText(value.title ?? value.canonicalName ?? '', 24).text
            : fact.type === 'learner.studyMark' ? compressKeypointText(value.head ?? '', 20).text
            : fact.type === workbookAttemptType ? '当前作答' : '学习对象';
          const ref = witness(fact);
          rememberWitness(ref);
          return { ref, label: label || '知识点' };
        },
        async verify(_id, edge) {
          if (edge.edgeFactId) {
            const verified = (await openKnowledgeEdge(tx, edge.edgeFactId, access))?.opened.map(([f, m]) => toWitness(f, m));
            if (!verified?.length) return;
            const witnesses = [];
            for (const expected of verified) {
              const current = await open(expected.id);
              if (!current || current.ref.rev !== expected.rev || current.accessEpoch !== expected.epoch) return;
              witnesses.push(witness(current));
            }
            return witnesses;
          }
          if (edge.relation === 'study_mark') {
            const mark = await open(edge.targetId);
            const value = mark?.value as { materialId?: string; materialRev?: number; paperId?: string; paperRev?: number; attemptId?: string; withdrawn?: boolean } | undefined;
            const id = value?.materialId ?? value?.paperId;
            const basis = id ? await open(id) : undefined;
            if (!mark || !basis || basis.ref.rev !== (value?.materialRev ?? value?.paperRev) || value?.withdrawn) return;
            const proof: GatewayWitness[] = [];
            const source = await resolveSource(tx, basis.ref.id, { recipient: 'workspace', maySend, track: f => proof.push(witness(f)) }, 'following');
            return source ? [witness(mark), witness(basis), ...proof] : undefined;
          }
          const source = edge.sourceId && await resolveSource(tx, edge.sourceId, { recipient: 'workspace', maySend, track: f => rememberWitness(witness(f)) }, 'following');
          return source ? [...keypointWitnesses.values()].filter(ref => ref.id === edge.sourceId) : undefined;
        },
      });
      graph = walk;
      if (walk.omitted) drop('basis_stale', walk.omitted);
      softExtraCandidates.push(...walk.candidates);
      for (const ref of walk.witnesses) rememberWitness(ref);
    }
    for (const { witnessFactIds, ...signal } of signals) {
      if (requested.includes('learner_model') && witnessFactIds.length && witnessFactIds.every(id => snapshots.has(id))) {
        const sent = witnessFactIds.map(id => witness(snapshots.get(id)!));
        add('learner_model', { value: signal, sent });
      }
    }
  }

  const wantsMemory = requested.includes('memory');
  const wantsPreferences = requested.includes('preferences');
  const wantsCourse = requested.includes('course_knowledge');
  const wantsAnswer = requested.includes('current_answer');

  async function addKeypointsRegion() {
    const held = await listMemoryHolds(tx);
    const linkIds = scope.links.map(link => String(link.id));
    if (useHybrid && options.retrieval) {
      const hard = hardKeypointCandidates(hardInputs).flatMap(point => {
        const ref = point.factRef!;
        const w = keypointWitnesses.get(`${ref.id}:${ref.rev}`);
        const expiresAt = expirations.get(ref.id);
        return w ? [{ point, witnesses: [w, ...(supportingWitnesses.get(ref.id) ?? [])], ...(expiresAt ? { expiresAt } : {}) }] : [];
      });
      for (const entry of hard) if (entry.witnesses.some(ref => held.has(ref.id))) drop('held');
      const retrieved = await retrieveStudioContext(
        tx,
        {
          scene: options.retrieval,
          query: options.retrievalQuery ?? options.query ?? '',
          anchors: [...new Set([
            ...(scope.attempt ? [scope.attempt.id] : []),
            ...linkIds,
            ...(scope.preference.context ? [scope.preference.context] : []),
            ...(options.retrievalAnchors ?? []),
          ])],
          maxBytes: 2130,
        },
        studioRetrieval(tx, maySend),
        withOptionalQueryEmbedding(recallStudyCandidates),
        hard,
        new Date(at),
        held,
      );
      const { keypoints, graph: retrievedGraph, witnesses, bytes, expiresAt, skipped } = retrieved;
      if (skipped) drop('budget', skipped);
      briefOmissions = [...dropped].map(([cause, count]) => ({ cause, count }));
      const hardCount = keypoints.filter(point => point.lane === 'hard').length;
      add('keypoints', {
        value: { keypoints, graph: retrievedGraph, stats: { hardCount, softCount: keypoints.length - hardCount, bytes } },
        sent: [...witnesses],
        ...(expiresAt ? { expiresAt } : {}),
      });
      return;
    }
    const brief = buildKeypointBrief({
      hard: hardInputs,
      extraSoft: softExtraCandidates,
      signals: [],
      scopeLinkIds: linkIds,
      held,
      dropped: [...dropped.entries()].map(([cause, count]) => ({ cause, count })),
      byteBudget: 3200,
    });
    briefOmissions = brief.omissions.map(entry => ({ cause: entry.cause, count: entry.count }));
    const sent: SentWitness<GatewayWitness>[] = [];
    const seen = new Set<string>();
    const basis: GatewayWitness[] = [];
    const pushWitness = (item: SentWitness<GatewayWitness> | undefined) => {
      if (!item || seen.has(item.id)) return;
      seen.add(item.id);
      sent.push(item);
    };
    for (const point of brief.keypoints) {
      for (const ref of point.sourceRefs) pushWitness(keypointWitnesses.get(`${ref.id}:${ref.rev}`));
      if (point.factRef) {
        pushWitness(keypointWitnesses.get(`${point.factRef.id}:${point.factRef.rev}`));
        basis.push(...(supportingWitnesses.get(point.factRef.id) ?? []));
      }
    }
    const expiresAt = brief.keypoints.flatMap(point => {
      const expires = point.factRef && expirations.get(point.factRef.id);
      return expires ? [expires] : [];
    }).sort()[0];
    add('keypoints', {
      value: { keypoints: brief.keypoints, graph: graph?.graph ?? brief.graph, stats: brief.stats },
      sent,
      basis,
      ...(expiresAt ? { expiresAt } : {}),
    });
  }

  if (requested.includes('experience') && isSourceFactId(scope.experienceTurn)) {
    const turn = await open(scope.experienceTurn);
    if (turn?.type === 'activity.studyTurn') {
      const status = (await readSlotStatus(tx, slotType, turn.ref.id))?.lastError?.status;
      if (status === 'failed' || status === 'unknown') {
        add('experience', { value: { turn: turn.ref.id, outcome: status }, sent: [witness(turn)] });
      }
    }
  }

  if (requested.includes('claims') || wantsPreferences) {
    for (const row of await currentMemoryClaims(tx, options)) {
      const fact = await open(row.id);
      const claim = fact && readClaimValue(fact.value);
      if (!fact || !claim) {
        if (wantsKeypoints) drop('revoked');
        continue;
      }
      const provenance = await readMemoryClaimOrigin(claim, open);
      if (!provenance) {
        if (wantsKeypoints) drop('basis_stale');
        continue;
      }
      const { origin, basis: predecessors } = provenance;
      const { evidence, excerpt, start } = recallClaimEvidence(origin);
      const legacy = claim.version === 0;
      const source = evidence && excerpt ? await openClaimEvidence(tx, evidence, excerpt, start, origin.version === 0) : undefined;
      const region = source && maySend(source) ? resolveClaimRecallRegion(claim, !!options.management, at, requested) : undefined;
      if (!source) {
        if (wantsKeypoints) drop('revoked');
        continue;
      }
      if (!region) {
        if (wantsKeypoints) {
          if (!legacy && claim.action === 'forget') drop('revoked');
          else if (!legacy && claim.valid_until && claim.valid_until <= at) drop('expired');
        }
        continue;
      }
      const scopeBasis: GatewayWitness[] = [];
      if (!legacy && claim.scope.kind === 'object') {
        if (!options.management && claim.scope.object !== scope.preference.context) {
          if (wantsKeypoints) drop('basis_stale');
          continue;
        }
        for (const ref of claim.scope.basis) {
          const object = await open(ref.id);
          if (object && object.ref.rev === ref.rev && object.accessEpoch === ref.accessEpoch) scopeBasis.push(witness(object));
        }
        if (scopeBasis.length !== claim.scope.basis.length) {
          if (wantsKeypoints) drop('basis_stale');
          continue;
        }
      }
      scopeBasis.push(...predecessors.map(witness));
      if (wantsKeypoints && !legacy && claim.action !== 'forget' && claim.text) {
        const factWitness = witness(fact);
        rememberWitness(factWitness);
        const corePreference = claim.category === 'preference' && (claim.sticky || claim.authority === 'directive');
        if (claim.category === 'refusal' || corePreference) {
          if (claim.refusal?.reopen_condition.kind === 'at' && claim.refusal.reopen_condition.at <= at) {
            drop('expired');
            continue;
          }
          supportingWitnesses.set(fact.ref.id, [witness(source), ...scopeBasis]);
          const expires = claim.refusal?.reopen_condition.kind === 'at' ? claim.refusal.reopen_condition.at : claim.valid_until;
          if (expires) expirations.set(fact.ref.id, expires);
          hardInputs.push(claim.category === 'refusal'
            ? { source: 'refusal', id: fact.ref.id, rev: fact.ref.rev, text: claim.text }
            : { source: 'preference', id: fact.ref.id, rev: fact.ref.rev, text: claim.text });
        }
      }
      add(region, {
        value: claimRecallValue(fact, claim, row.tick, excerpt!, !!options.beliefTools),
        sent: [
          witness(fact),
          { ...witness(source), rev: evidence!.rev, epoch: evidence!.accessEpoch, fragment: { field: 'answer', start, end: start + excerpt!.length } },
        ],
        basis: scopeBasis,
        ...(!legacy && claim.valid_until ? { expiresAt: claim.valid_until } : {}),
      });
    }
  }

  if (options.management && options.beliefTools) {
    for (const { id } of await currentMemoryClaims(tx, { ...options, type: memoryAssertionType })) {
      const fact = await open(id);
      if (!fact) continue;
      const data = extractedUnderstanding(fact.value);
      const sources = await openObjectiveCitations(tx, data.evidence_refs, purpose, maySend);
      const objectBasis = sources.length === data.evidence_refs.length ? await openHypothesisObject(tx, data, maySend) : undefined;
      if (objectBasis) {
        add('claims', {
          value: buildHypothesisRecallValue(fact, data, sources, purpose),
          sent: [witness(fact), ...sources.map(s => witness(s.fact))],
          basis: objectBasis,
        });
      }
    }
  }

  if (wantsMemory || wantsPreferences || requested.includes('verified_playbooks')) {
    const { rows } = await listScopedUnderstandingIds(tx, memoryAssertionType, scope.preference.context ?? null, [...(graph?.nodes.keys() ?? [])]);
    for (const { id } of rows) {
      const fact = await open(id);
      const value = fact && extractedUnderstanding(fact.value);
      if (!fact) continue;
      if (!value) {
        if (wantsKeypoints) drop('revoked');
        continue;
      }
      if (value.ttl && value.ttl <= at) {
        if (wantsKeypoints) drop('expired');
        continue;
      }
      const sources = await openUnderstandingCitations(tx, value.evidence_refs, purpose, maySend);
      const spec = sources.length === value.evidence_refs.length ? buildUnderstandingRecallSpec(fact, value, sources, requested) : null;
      if (!spec && wantsKeypoints) drop(sources.length === value.evidence_refs.length ? 'basis_stale' : 'revoked');
      if (wantsKeypoints && spec && value.kind === 'preference' && value.sticky && value.text) {
        rememberWitness(witness(fact));
        supportingWitnesses.set(fact.ref.id, sources.flatMap(source => source.basis));
        if (value.ttl) expirations.set(fact.ref.id, value.ttl);
        hardInputs.push({ source: 'preference', id: fact.ref.id, rev: fact.ref.rev, text: value.text });
      }
      const path = value.scope.kind === 'object' ? graph?.nodes.get(value.scope.object) : undefined;
      if (wantsKeypoints && path && spec && value.kind === 'misconception') {
        const basis = [...path.refs, ...sources.flatMap(source => source.basis)];
        const ref = witness(fact);
        rememberWitness(ref);
        for (const source of basis) rememberWitness(source);
        supportingWitnesses.set(ref.id, basis);
        if (value.ttl) expirations.set(ref.id, value.ttl);
        softExtraCandidates.push({
          lane: 'soft', topic: 'misconception', priority: 5, text: value.text, state: 'tentative',
          why: '关联作答支持继续核对这个错因。', path: path.labels,
          sourceRefs: basis.map(({ id: bid, rev }) => ({ id: bid, rev })), factRef: { id: ref.id, rev: ref.rev }, truncated: false,
        });
      }
      if (spec && (value.scope.kind === 'general' || value.scope.object === scope.preference.context)) {
        add(spec.region, {
          value: spec.value,
          sent: [witness(fact), ...sources.map(s => s.basis[0]!)],
          basis: sources.flatMap(s => s.basis.slice(1)),
          ...(value.ttl ? { expiresAt: value.ttl } : {}),
        });
      }
    }
  }

  if (!wantsMemory && !wantsPreferences && !wantsCourse && !wantsAnswer) {
    if (wantsKeypoints) await addKeypointsRegion();
    return finish();
  }

  async function openAnswer(source: { id: string; itemId: string }) {
    const fact = await open(source.id);
    if (fact?.type !== workbookAttemptType) return undefined;
    const { submittedAt, gradingVersion, feedback } = workbookAttempt(fact.value);
    const ref = sourceReference(fact, { kind: 'answer-slot', itemId: source.itemId, slotId: 'answer' });
    const basis: GatewayWitness[] = [];
    const projection = await resolveSource(tx, ref, { recipient: 'workspace', maySend, track: opened => basis.push(witness(opened)) }, 'following');
    if (!projection || projection.content === null || projection.content === '' || projection.content === undefined) return undefined;
    const content = typeof projection.content === 'string' ? textSlice(projection.content, 0, 600).content : projection.content;
    const sourceWitness: SentWitness<GatewayWitness> = {
      ...witness(fact),
      fragment: { itemId: source.itemId, slotId: 'answer', ...(typeof content === 'string' ? { end: content.length } : {}) },
    };
    return {
      fact, ref, content: content as string | number, submittedAt, gradingVersion, witness: sourceWitness, basis,
      result: feedback?.find(entry => entry.questionId === source.itemId)?.result,
    };
  }

  const matched = new Map<string, { link: MemoryLink; basis: GatewayWitness[] }>();
  const current = scope.attempt && (wantsAnswer || wantsMemory) ? await openAnswer(scope.attempt) : undefined;
  if (wantsKeypoints && scope.attempt && !current) drop('revoked');
  if (current && wantsAnswer) {
    const origin = await readFactOrigin(tx, current.fact.ref.id);
    if (origin?.author === 'learner') {
      if (wantsKeypoints) {
        rememberWitness(witness(current.fact));
        supportingWitnesses.set(current.fact.ref.id, current.basis);
        const text = current.result === 'incorrect' ? '当前题这次作答有误'
          : current.result === 'correct' ? '当前题这次作答正确' : '当前题已有本人作答';
        softExtraCandidates.push({
          lane: 'soft', topic: 'attempt', priority: 8, text, state: 'observed',
          why: '只反映当前这次作答。', sourceRefs: [{ id: current.fact.ref.id, rev: current.fact.ref.rev }],
          factRef: { id: current.fact.ref.id, rev: current.fact.ref.rev }, truncated: false,
        });
      }
      add('current_answer', {
        value: { sourceRef: current.ref, content: current.content, occurredAt: current.submittedAt, recordedAt: null, recordedTick: origin.tick, help: 'unknown' },
        sent: [current.witness], basis: current.basis,
      });
    }
  }
  if (current && wantsMemory) {
    matched.set(`source:${current.fact.ref.id}`, { link: { kind: 'source', id: current.fact.ref.id }, basis: [current.witness] });
  }
  for (const link of wantsMemory || wantsCourse ? scope.links : []) {
    if (matched.has(`${link.kind}:${link.id}`)) continue;
    const basis: GatewayWitness[] = [];
    const source = await resolveSource(tx, link.id, { recipient: 'workspace', maySend, track: f => basis.push(witness(f)) });
    if (!source || (link.kind === 'concept' && source.kind !== 'concept') || (link.kind === 'family' && (!Array.isArray(source.tags) || !source.tags.includes('question-family')))) continue;
    matched.set(`${link.kind}:${link.id}`, { link, basis });
    if (wantsCourse && link.kind === 'concept' && typeof source.content === 'string') {
      const root = basis.find(item => item.id === link.id);
      if (root) {
        add('course_knowledge', {
          value: { ...(source.sourceRef === undefined ? {} : { sourceRef: source.sourceRef }), ...(source.title === undefined ? {} : { title: source.title }), content: textSlice(source.content, 0, 600).content },
          sent: [root],
          basis,
        });
      }
    }
  }
  if (!wantsMemory && !wantsPreferences) {
    if (wantsKeypoints) await addKeypointsRegion();
    return finish();
  }

  const { rows } = await listScopedMemoryIds(tx, wantsPreferences ? learnerPreferenceType : null, wantsMemory ? memoryAssertionType : null, JSON.stringify(scope.preference), JSON.stringify([...matched.values()].map(({ link }) => link)), wantsKeypoints);
  for (const { id, type } of rows) {
    const fact = await readAvailable(() => read.fact(factId(id), { mode: 'following' }).catch(error => {
      if (wantsKeypoints) drop(isFactReadDenied(error) && error.reason === 'purpose' ? 'save_only' : 'revoked');
      throw error;
    }));
    if (!fact) continue;
    if (type === learnerPreferenceType) {
      const { text, scope: s, kind, ttl, sticky, evidence_refs } = understandingProjection(fact)!;
      if (text !== null) {
        if (wantsKeypoints) {
          rememberWitness(witness(fact));
          hardInputs.push({ source: 'preference', id: fact.ref.id, rev: fact.ref.rev, text, declared: true });
        }
        add('preferences', {
          value: { id, rev: fact.ref.rev, text: textSlice(text, 0, 600).content, scope: s, kind, ttl, sticky, evidence_refs },
          sent: [witness(fact)],
        });
      }
      continue;
    }
    if (isExtractedUnderstanding(fact.value)) continue;
    const memory = memoryAssertion(fact.value);
    const link = matchesMemoryAssertionScope(memory, at, scope.preference.context, scope.conditions)
      ? memory.links.map(l => matched.get(`${l.kind}:${l.id}`)).find(Boolean)
      : undefined;
    if (!link) continue;
    const opened = await Promise.all(memory.evidence.map(item => openAnswer(item)));
    if (!opened.every((item, i) => item && item.fact.ref.rev === memory.evidence[i]?.rev && item.fact.accessEpoch === memory.evidence[i]?.accessEpoch)) {
      continue;
    }
    const originals = opened.filter((item): item is NonNullable<typeof item> => item !== undefined);
    const provenance = (await listRevisionProvenance(tx, originals.map(item => ({ id: item.fact.ref.id, rev: item.fact.ref.rev } as { id: FactId; rev: FactSnapshot['ref']['rev'] })))).map(row => ({
      fact_id: row.id,
      author: row.author,
      tick: row.tick,
    }));
    const value = workbookRecallValue(fact, memory, originals, provenance);
    if (value) {
      if (wantsKeypoints) {
        rememberWitness(witness(fact));
        supportingWitnesses.set(fact.ref.id, [...link.basis, ...originals.flatMap(item => [item.witness, ...item.basis])]);
        if (memory.scope.validUntil) expirations.set(fact.ref.id, memory.scope.validUntil);
        softExtraCandidates.push({
          lane: 'soft', topic: 'misconception', priority: 5, text: memory.text, state: 'observed',
          why: '依据本人作答，可回看核对。',
          factRef: { id: fact.ref.id, rev: fact.ref.rev },
          sourceRefs: originals.map(item => ({ id: item.fact.ref.id, rev: item.fact.ref.rev })), truncated: false,
        });
        for (const item of originals) rememberWitness(item.witness);
      }
      add('memory', {
        value,
        sent: [witness(fact), ...originals.map(item => item.witness)],
        basis: [...link.basis, ...originals.flatMap(item => item.basis)],
        ...(memory.scope.validUntil ? { expiresAt: memory.scope.validUntil } : {}),
      });
    }
  }
  if (wantsKeypoints) await addKeypointsRegion();
  return finish();
}

export async function readMemoryGateway(options: {
  db: Db;
  owner: { kind: 'session' | 'derivation'; id: string; step: string };
  scope: MemoryScope;
  intent: MemoryIntent;
  maxBytes: number;
  expand?: RegionPage;
  maySend: WorkspaceSourceRecipient;
  authorize: (tx: ReadTransaction) => Promise<void>;
  ownTurn?: string;
  query?: string;
  beliefTools?: boolean;
  scene?: 'companion_turn' | 'classroom_prep';
  retrievalQuery?: string;
  retrievalAnchors?: readonly string[];
}) {
  const { db, owner, scope, intent, maxBytes, expand, maySend, authorize, ownTurn, query } = options;
  const host = studioHost(db);
  const regions = recallRegions(intent, maxBytes, expand);
  const queryOpts = { ...(options.beliefTools ? { beliefTools: true } : {}), ...(ownTurn ? { ownTurn } : {}), ...(query ? { query } : {}) };
  const automatic = !expand && intent === 'tutoring';
  const collect = async (tx: ReadTransaction) => {
    const collected = await collectRecall(
      tx, scope, new Date().toISOString(), regions, maySend,
      {
        management: intent === 'management',
        ...queryOpts,
        ...(automatic ? { retrieval: options.scene ?? 'companion_turn', retrievalQuery: options.retrievalQuery ?? '', retrievalAnchors: options.retrievalAnchors ?? [] } : {}),
      },
      automatic,
    );
    return recallPacket(
      intent, regions, collected.results, automatic ? Math.min(3200, maxBytes) : maxBytes,
      text => createHash('sha256').update(text).digest('hex'), expand, collected.omissions, automatic,
    );
  };
  let recall: Awaited<ReturnType<typeof collect>> | undefined;
  const receipt = await recordLocalRead(db, {
    learner: studioLearner, ownerKind: owner.kind, ownerId: owner.id, stepKey: owner.step, label: 'local:learning-memory',
    input: { purpose, intent, maxBytes, scope, ...queryOpts, ...(options.scene ? { scene: options.scene, anchors: options.retrievalAnchors ?? [] } : {}), ...(expand ? { expand } : {}) },
  }, async tx => {
    recall = await collect(tx);
    return JSON.stringify(recall.audit);
  }, authorize);
  recall ??= await host.snapshot(async tx => {
    await authorize(tx);
    return collect(tx);
  });
  return JSON.stringify(recall.audit) === receipt ? recall : undefined;
}

registerStudioService('studioRetrieval', (tx, maySend) => studioRetrieval(tx, maySend));
