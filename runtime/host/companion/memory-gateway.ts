import { createHash } from 'node:crypto';
import type { RecallPacket } from '@mangekyo/contracts/recall';
import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import {
  factId, isFactReadDenied, listRevisionProvenance, readAvailable, readFactOrigin, readSlotStatus,
  type Db, type FactId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { readLearningOverview } from '@mangekyo/module-activity/views/learning-overview';
import { isSourceFactId, sourceReference } from '@mangekyo/module-activity/views/source-values';
import { recordLocalRead } from '@mangekyo/kernel/host-api';
import type { StudioMemoryScope } from '@mangekyo/module-activity/views/current-object';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { claimRecallValue, recallClaimEvidence, workbookRecallValue } from '@mangekyo/module-companion/views/belief';
import { memoryAssertion, memoryAssertionType, type MemoryLink } from '@mangekyo/module-companion/views/memory-assertion';
import { compressKeypointText, type OmissionCause } from '@mangekyo/module-companion/views/memory-keypoints';
import {
  buildHypothesisRecallValue, buildUnderstandingRecallSpec, matchesMemoryAssertionScope, resolveClaimRecallRegion,
} from '@mangekyo/module-companion/views/memory-slice';
import {
  recallPacket, recallRegions, type MemoryIntent, type MemoryRegion, type RecallItem, type RecallRegions,
  type RegionPage, type SentWitness,
} from '@mangekyo/module-companion/views/recall-packet';
import type { GatewayWitness } from '@mangekyo/module-companion/views/study-context';
import { extractedUnderstanding, isExtractedUnderstanding, understandingProjection } from '@mangekyo/module-companion/views/understanding';
import { learnerPreferenceType } from '@mangekyo/module-learner/views/preference-values';
import { projectLearnerModelFlowSignals } from '@mangekyo/module-learner/views/record-flow';
import { purpose, purposeReader, slotType, studioHost, studioLearner, toWitness } from '../core/identity.ts';
import { textSlice } from '../core/reading.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { openObjectiveCitations } from '@mangekyo/module-companion/views/objective-evidence';
import { resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { listScopedMemoryIds, listScopedUnderstandingIds } from '../research/research-reads.ts';
import { openUnderstandingCitations } from '../knowledge/understanding-read.ts';
import { openHypothesisObject } from '../knowledge/current-learning-object.ts';
import { hardKeypointCandidates, type HardMemoryInput } from '../research/memory-network.ts';
import { openClaimEvidence, parseStoredClaim, queryCurrentMemoryClaims, readMemoryClaimOrigin } from '../research/memory-overview.ts';
import { retrieveStudioContext } from '../knowledge/studio-retrieval.ts';

export type { GatewayWitness, MemoryIntent, RegionPage };
export { recallPacket, recallRegions };
export type MemoryScope = StudioMemoryScope;
export { memoryScopeForObject } from '@mangekyo/module-activity/views/current-object';

type CollectOptions = {
  ownTurn?: string; management?: boolean; query?: string; beliefTools?: boolean;
  retrieval?: 'companion_turn' | 'classroom_prep'; retrievalQuery?: string; retrievalAnchors?: readonly string[];
};

async function collectRecall(
  tx: ReadTransaction, scope: StudioMemoryScope, at: string, requested: readonly MemoryRegion[],
  maySend: WorkspaceSourceRecipient, options: CollectOptions, automatic: boolean,
) {
  const held = await listMemoryHolds(tx);
  const results: RecallRegions<GatewayWitness> = new Map();
  const add = (region: MemoryRegion, entry: RecallItem<GatewayWitness>) => {
    const list = results.get(region) ?? [];
    list.push(entry);
    results.set(region, list);
  };
  const read = purposeReader(tx, maySend);
  const open = (id: string) => readAvailable(() => read.fact(factId(id), { mode: 'following' }));
  const witness = (fact: FactSnapshot): GatewayWitness => toWitness(fact, 'following');
  const access = { recipient: 'workspace' as const, maySend };
  const wants = (region: MemoryRegion) => requested.includes(region);
  const wantsKeypoints = wants('keypoints');
  const wantsMemory = wants('memory');
  const wantsPreferences = wants('preferences');
  const dropped = new Map<OmissionCause, number>();
  const drop = (cause: OmissionCause, n = 1) => dropped.set(cause, (dropped.get(cause) ?? 0) + n);
  const dropKeypoint = (cause: OmissionCause) => {
    if (wantsKeypoints) drop(cause);
  };
  const heldBlocked = (self: string, refs: readonly string[] = []) => held.has(self) || refs.some(id => held.has(id));
  const keypointWitnesses = new Map<string, SentWitness<GatewayWitness>>();
  const supportingWitnesses = new Map<string, readonly GatewayWitness[]>();
  const expirations = new Map<string, string>();
  const hardInputs: HardMemoryInput[] = [];
  const rememberWitness = (item: SentWitness<GatewayWitness>) => keypointWitnesses.set(`${item.id}:${item.rev}`, item);
  const recordHard = (
    fact: FactSnapshot, source: HardMemoryInput['source'], text: string,
    extra?: { support?: readonly GatewayWitness[]; expiresAt?: string | null; declared?: true },
  ) => {
    rememberWitness(witness(fact));
    if (extra?.support) supportingWitnesses.set(fact.ref.id, extra.support);
    if (extra?.expiresAt) expirations.set(fact.ref.id, extra.expiresAt);
    hardInputs.push({ source, id: fact.ref.id, rev: fact.ref.rev, text, ...(extra?.declared ? { declared: true } : {}) });
  };

  if (wants('goal') || wants('scheduled_tasks') || wantsKeypoints) {
    const overview = await readLearningOverview(tx, { callerPurpose: purpose, maySend: (_p, fact) => maySend(fact) });
    const known = new Map(
      overview.witnesses.map(w => [w.id, { id: w.id, rev: w.rev, epoch: w.accessEpoch, type: w.type, mode: 'following' as const }]),
    );
    const { goal, tasks } = overview;
    if (wantsKeypoints && goal.state === 'set' && goal.status === 'active' && goal.text != null && goal.witness) {
      const gw = known.get(goal.witness.id);
      if (gw) {
        rememberWitness(gw);
        hardInputs.push({ source: 'goal', id: goal.witness.id, rev: gw.rev, text: goal.text });
      } else drop('basis_stale');
    }
    if (goal.state === 'unavailable') dropKeypoint('revoked');
    if (wants('goal') && goal.state === 'set' && goal.text != null && goal.witness) {
      add('goal', { value: { id: goal.witness.id, text: compressKeypointText(goal.text, 80).text }, sent: [known.get(goal.witness.id)!] });
    }
    if (wants('scheduled_tasks') && Array.isArray((tasks as { items?: unknown }).items)) {
      for (const item of (tasks as { items: readonly { id: string }[] }).items)
        add('scheduled_tasks', { value: item, sent: [known.get(item.id)!] });
    }
  }

  if (wants('learner_model') && !automatic) {
    const focusIds = [
      scope.attempt?.id, ...scope.links.map(l => l.id),
      isSourceFactId(scope.preference.context) ? scope.preference.context : undefined,
    ].filter((id): id is string => Boolean(id));
    const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose, maySend });
    for (const { witnessFactIds, ...signal } of projectLearnerModelFlowSignals(focusIds, snap)) {
      if (witnessFactIds.length && witnessFactIds.every(id => snapshots.has(id))) {
        add('learner_model', { value: signal, sent: witnessFactIds.map(id => witness(snapshots.get(id)!)) });
      }
    }
  }

  async function finalize() {
    const omissions: { cause: string; count: number }[] = [...dropped].map(([cause, count]) => ({ cause, count }));
    if (!wantsKeypoints) return { results, omissions };
    const hard = hardKeypointCandidates(hardInputs).flatMap(point => {
      const ref = point.factRef!;
      const w = keypointWitnesses.get(`${ref.id}:${ref.rev}`);
      const expiresAt = expirations.get(ref.id);
      return w ? [{ point, witnesses: [w, ...(supportingWitnesses.get(ref.id) ?? [])], ...(expiresAt ? { expiresAt } : {}) }] : [];
    });
    const anchors = [...new Set([
      ...(scope.attempt ? [scope.attempt.id] : []), ...scope.links.map(l => String(l.id)),
      ...(scope.preference.context ? [scope.preference.context] : []), ...(options.retrievalAnchors ?? []),
    ])];
    let packet: RecallPacket | undefined;
    const { keypoints, graph: retrievedGraph, witnesses, bytes, expiresAt } = await retrieveStudioContext(
      tx,
      { scene: options.retrieval ?? 'companion_turn', query: options.retrievalQuery ?? options.query ?? '', anchors, maxBytes: 2130 },
      maySend,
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
      value: { keypoints, graph: retrievedGraph, stats: { hardCount, softCount: keypoints.length - hardCount, bytes } },
      sent: [...witnesses], ...(expiresAt ? { expiresAt } : {}),
    });
    return { results, omissions, packet, keypoints };
  }

  if (wants('experience') && isSourceFactId(scope.experienceTurn)) {
    const turn = await open(scope.experienceTurn);
    if (turn?.type === 'activity.studyTurn') {
      const status = (await readSlotStatus(tx, slotType, turn.ref.id))?.lastError?.status;
      if (status === 'failed' || status === 'unknown')
        add('experience', { value: { turn: turn.ref.id, outcome: status }, sent: [witness(turn)] });
    }
  }

  if (wants('claims') || wantsPreferences) {
    for (const row of await queryCurrentMemoryClaims(tx, options)) {
      const fact = await open(row.id);
      const claim = fact && parseStoredClaim(fact.value);
      const provenance = claim ? await readMemoryClaimOrigin(claim, open) : undefined;
      if (!fact || !claim || !provenance) {
        dropKeypoint(!fact || !claim ? 'revoked' : 'basis_stale');
        continue;
      }
      const { origin, basis: predecessors } = provenance;
      const { evidence, excerpt, start } = recallClaimEvidence(origin);
      const legacy = claim.version === 0;
      const source = evidence && excerpt ? await openClaimEvidence(tx, evidence, excerpt, start) : undefined;
      if (!source) {
        dropKeypoint('revoked');
        continue;
      }
      const region = maySend(source) ? resolveClaimRecallRegion(claim, !!options.management, at, requested) : undefined;
      if (!region) {
        if (!legacy && claim.action === 'forget') dropKeypoint('revoked');
        else if (!legacy && claim.valid_until && claim.valid_until <= at) dropKeypoint('expired');
        continue;
      }
      const scopeBasis: GatewayWitness[] = [];
      if (!legacy && claim.scope.kind === 'object') {
        const objects =
          options.management || claim.scope.object === scope.preference.context
            ? await Promise.all(
                claim.scope.basis.map(async ref => {
                  const o = await open(ref.id);
                  return o && o.ref.rev === ref.rev && o.accessEpoch === ref.accessEpoch ? witness(o) : undefined;
                }),
              )
            : [];
        if (objects.length !== claim.scope.basis.length || objects.some(o => !o)) {
          dropKeypoint('basis_stale');
          continue;
        }
        scopeBasis.push(...(objects as GatewayWitness[]));
      }
      scopeBasis.push(...predecessors.map(witness));
      if (heldBlocked(fact.ref.id, [source.ref.id, ...scopeBasis.map(item => item.id)])) {
        drop('held');
        continue;
      }
      if (wantsKeypoints && !legacy && claim.action !== 'forget' && claim.text) {
        if (claim.category === 'refusal' || (claim.category === 'preference' && (claim.sticky || claim.authority === 'directive'))) {
          const reopenAt = claim.refusal?.reopen_condition.kind === 'at' ? claim.refusal.reopen_condition.at : undefined;
          if (reopenAt && reopenAt <= at) {
            drop('expired');
            continue;
          }
          recordHard(fact, claim.category === 'refusal' ? 'refusal' : 'preference', claim.text, {
            support: [witness(source), ...scopeBasis],
            expiresAt: reopenAt ?? claim.valid_until,
          });
        }
      }
      add(region, {
        value: claimRecallValue(fact, claim, row.tick, excerpt!, !!options.beliefTools),
        sent: [
          witness(fact),
          {
            ...witness(source),
            rev: evidence!.rev,
            epoch: evidence!.accessEpoch,
            fragment: { field: 'answer', start, end: start + excerpt!.length },
          },
        ],
        basis: scopeBasis,
        ...(!legacy && claim.valid_until ? { expiresAt: claim.valid_until } : {}),
      });
    }
  }

  if (options.management && options.beliefTools) {
    for (const { id } of await queryCurrentMemoryClaims(tx, { ...options, type: memoryAssertionType })) {
      const fact = await open(id);
      if (!fact) continue;
      const data = extractedUnderstanding(fact.value);
      const sources = await openObjectiveCitations(tx, data.evidence_refs, purpose, maySend);
      const objectBasis = sources.length === data.evidence_refs.length ? await openHypothesisObject(tx, data, maySend) : undefined;
      if (objectBasis) {
        if (heldBlocked(fact.ref.id, [...data.evidence_refs.map(ref => ref.id), ...objectBasis.map(item => item.id)])) {
          drop('held');
          continue;
        }
        add('claims', {
          value: buildHypothesisRecallValue(fact, data, sources, purpose),
          sent: [witness(fact), ...sources.map(s => witness(s.fact))],
          basis: objectBasis,
        });
      }
    }
  }

  if (wantsMemory || wantsPreferences || wants('verified_playbooks')) {
    const { rows } = await listScopedUnderstandingIds(tx, memoryAssertionType, scope.preference.context ?? null, []);
    for (const { id } of rows) {
      const fact = await open(id);
      if (!fact) continue;
      const value = extractedUnderstanding(fact.value);
      if (!value) {
        dropKeypoint('revoked');
        continue;
      }
      if (value.ttl && value.ttl <= at) {
        dropKeypoint('expired');
        continue;
      }
      const sources = await openUnderstandingCitations(tx, value.evidence_refs, purpose, maySend);
      const spec = sources.length === value.evidence_refs.length ? buildUnderstandingRecallSpec(fact, value, sources, requested) : null;
      if (!spec) dropKeypoint(sources.length === value.evidence_refs.length ? 'basis_stale' : 'revoked');
      if (spec && heldBlocked(fact.ref.id, [
        ...(value.scope.kind === 'object' ? [value.scope.object] : []),
        ...sources.flatMap(source => source.basis.map(item => item.id)),
      ])) {
        drop('held');
        continue;
      }
      if (wantsKeypoints && spec && value.kind === 'preference' && value.sticky && value.text) {
        recordHard(fact, 'preference', value.text, { support: sources.flatMap(s => s.basis), expiresAt: value.ttl });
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

  if (!wantsMemory && !wantsPreferences && !wants('course_knowledge') && !wants('current_answer')) return finalize();

  async function openAnswer(source: { id: string; itemId: string }) {
    const fact = await open(source.id);
    if (fact?.type !== workbookAttemptType) return undefined;
    const { submittedAt, gradingVersion, feedback } = workbookAttempt(fact.value);
    const ref = sourceReference(fact, { kind: 'answer-slot', itemId: source.itemId, slotId: 'answer' });
    const basis: GatewayWitness[] = [];
    const projection = await resolveSource(tx, ref, { ...access, track: o => basis.push(witness(o)) }, 'following');
    if (!projection || projection.content === null || projection.content === '' || projection.content === undefined) return undefined;
    const content = typeof projection.content === 'string' ? textSlice(projection.content, 0, 600).content : projection.content;
    const sourceWitness: SentWitness<GatewayWitness> = {
      ...witness(fact),
      fragment: { itemId: source.itemId, slotId: 'answer', ...(typeof content === 'string' ? { end: content.length } : {}) },
    };
    return {
      fact, ref, content: content as string | number, submittedAt, gradingVersion, witness: sourceWitness, basis,
      result: feedback?.find(e => e.questionId === source.itemId)?.result,
    };
  }

  const matched = new Map<string, { link: MemoryLink; basis: GatewayWitness[] }>();
  const current = scope.attempt && (wants('current_answer') || wantsMemory) ? await openAnswer(scope.attempt) : undefined;
  if (scope.attempt && !current) dropKeypoint('revoked');
  if (current && wants('current_answer')) {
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
  if (current && wantsMemory)
    matched.set(`source:${current.fact.ref.id}`, { link: { kind: 'source', id: current.fact.ref.id }, basis: [current.witness] });
  for (const link of wantsMemory || wants('course_knowledge') ? scope.links : []) {
    if (matched.has(`${link.kind}:${link.id}`)) continue;
    const basis: GatewayWitness[] = [];
    const source = await resolveSource(tx, link.id, { ...access, track: f => basis.push(witness(f)) });
    if (
      !source || (link.kind === 'concept' && source.kind !== 'concept') ||
      (link.kind === 'family' && (!Array.isArray(source.tags) || !source.tags.includes('question-family')))
    )
      continue;
    matched.set(`${link.kind}:${link.id}`, { link, basis });
    if (wants('course_knowledge') && link.kind === 'concept' && typeof source.content === 'string') {
      const root = basis.find(item => item.id === link.id);
      if (root) {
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
  }
  if (!wantsMemory && !wantsPreferences) return finalize();

  const { rows } = await listScopedMemoryIds(
    tx, wantsPreferences ? learnerPreferenceType : null, wantsMemory ? memoryAssertionType : null,
    JSON.stringify(scope.preference), JSON.stringify([...matched.values()].map(({ link }) => link)), wantsKeypoints,
  );
  for (const { id, type } of rows) {
    const fact = await readAvailable(() =>
      read.fact(factId(id), { mode: 'following' }).catch(error => {
        dropKeypoint(isFactReadDenied(error) && error.reason === 'purpose' ? 'save_only' : 'revoked');
        throw error;
      }),
    );
    if (!fact) continue;
    if (type === learnerPreferenceType) {
      const { text, scope: s, kind, ttl, sticky, evidence_refs } = understandingProjection(fact)!;
      if (text !== null) {
        if (heldBlocked(fact.ref.id, evidence_refs.map(ref => ref.id))) {
          drop('held');
          continue;
        }
        if (wantsKeypoints) recordHard(fact, 'preference', text, { declared: true });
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
    if (heldBlocked(fact.ref.id, [
      ...memory.links.map(item => item.id),
      ...memory.evidence.map(item => item.id),
      ...link.basis.map(item => item.id),
    ])) {
      drop('held');
      continue;
    }
    const opened = await Promise.all(memory.evidence.map(item => openAnswer(item)));
    if (
      !opened.every(
        (item, i) => item && item.fact.ref.rev === memory.evidence[i]?.rev && item.fact.accessEpoch === memory.evidence[i]?.accessEpoch,
      )
    )
      continue;
    const originals = opened as NonNullable<(typeof opened)[number]>[];
    const provenance = (
      await listRevisionProvenance(
        tx,
        originals.map(item => ({ id: item.fact.ref.id, rev: item.fact.ref.rev }) as { id: FactId; rev: FactSnapshot['ref']['rev'] }),
      )
    ).map(r => ({ fact_id: r.id, author: r.author, tick: r.tick }));
    const value = workbookRecallValue(fact, memory, originals, provenance);
    if (value) {
      add('memory', {
        value, sent: [witness(fact), ...originals.map(i => i.witness)],
        basis: [...link.basis, ...originals.flatMap(i => i.basis)],
        ...(memory.scope.validUntil ? { expiresAt: memory.scope.validUntil } : {}),
      });
    }
  }
  return finalize();
}

export async function readMemoryGateway(options: {
  db: Db; owner: { kind: 'session' | 'derivation'; id: string; step: string }; scope: MemoryScope; intent: MemoryIntent;
  maxBytes: number; expand?: RegionPage; maySend: WorkspaceSourceRecipient; authorize: (tx: ReadTransaction) => Promise<void>;
  ownTurn?: string; query?: string; beliefTools?: boolean; scene?: 'companion_turn' | 'classroom_prep';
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
        management: intent === 'management', ...queryOpts,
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
          const source = assembled.receipt.sent.find(w => w.id === ref.id && w.rev === ref.rev);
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
