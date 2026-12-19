import { createHash } from 'node:crypto';
import type { AgentTurnMessage } from '@mangekyo/executor-agent-platform';
import { derivationId, isRecord, type DerivationId, type FactId, type Json, type JsonObject, type ManifestInput, type Tick } from '@mangekyo/kernel';
import type { ClassroomModelEvidence } from './skills/classroom-skill.ts';
import type { TeachingModelStep } from './index.ts';

export type TurnFactInput = { kind: 'fact'; id: FactId; rev: number; accessEpoch: Tick; mode: 'pinned' | 'following' };
export type TurnSlotInput = {
  kind: 'slot';
  slotType: string;
  slotKey: string;
  derivationId: DerivationId;
  mode: 'pinned' | 'following' | 'asof';
};
export type TurnRangeInput = Extract<ManifestInput, { kind: 'range' }>;
export type TurnManifestInput = TurnFactInput | TurnSlotInput | TurnRangeInput;
export type TurnFactWitness = { ref: { id: FactId; rev: number }; accessEpoch: Tick };
export type TurnWorkspaceWitness = {
  id: string;
  rev: number;
  epoch: string;
  type: string;
  mode?: 'pinned' | 'following';
  writeBasis?: true;
  jitBasis?: true;
};

export type TurnContextReceipt = {
  digest: string;
  refs: readonly TurnWorkspaceWitness[];
  fragments: readonly TurnWorkspaceWitness[];
  /** Only primary B5 titles rendered without their steps. Absence on older receipts grants nothing. */
  methodRefs?: readonly string[];
  recalledIds: readonly string[];
  stopQuestions?: true;
};
/** Turn-local names are bound to the original receipt order, including after a checkpoint. */
export function methodLocator(refs: TurnContextReceipt['methodRefs'], id: string) {
  const index = refs?.indexOf(id) ?? -1;
  return index < 0 ? undefined : 'm' + (index + 1);
}

type MethodUse = 'quote' | 'paraphrase' | 'apply';
export type PreparedRecall = {
  excerpts: ReadonlyMap<string, readonly string[]>;
  uses: ReadonlyMap<string, MethodUse>;
  titles: ReadonlyMap<string, string>;
};

function deliveredBundle(output: string) {
  try {
    const result: unknown = JSON.parse(output);
    if (isRecord(result) && result.ok === true && isRecord(result.data) && typeof result.data.intent === 'string' &&
        isRecord(result.data.data)) return { context: result.data, use: result.methodUse };
  } catch {
    // Archive fragments and unrelated tools have no complete, verifiable context packet.
  }
  return;
}

const bundleDigest = (context: string) => createHash('sha256').update(context).digest('hex');
export type TurnMemoryRead = readonly [string, readonly TurnWorkspaceWitness[]];
type RecallDelivery = (w: TurnWorkspaceWitness, excerpts?: readonly string[], title?: string) => void;

/** Match only primary items in the delivered packet. A shared supporting witness is not another recommendation. */
export function exposeRecalledItems(
  data: Record<string, unknown>, basis: readonly TurnWorkspaceWitness[], expose: RecallDelivery,
) {
  const entries = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];
  const remember = (ref: unknown, ...values: unknown[]) => {
    if (!isRecord(ref)) return;
    const texts = values.flat().filter((v): v is string => typeof v === 'string' && !!v.trim());
    for (const root of basis) if (root.id === ref.id && root.rev === ref.rev) {
      if (root.type === 'learner.playbook' && typeof ref.title === 'string') expose(root, texts, ref.title);
      else if (texts.length) expose(root, texts);
      else expose(root);
    }
  };
  for (const group of entries(data.keypoints)) {
    for (const point of entries(group.keypoints)) {
      if (point.lane === 'soft' || (point.lane === 'hard' && point.topic === 'preference' && !point.truncated)) {
        remember(point.factRef, point.text);
      }
    }
  }
  for (const item of entries(data.verified_playbooks)) remember(item, item.steps, item.counters);
  for (const item of entries(data.memory)) {
    if (item.factRef) remember(item.factRef, item.text);
    else remember(item, item.text, isRecord(item.assertion) ? item.assertion.text : undefined);
  }
  for (const item of [...entries(data.claims), ...entries(data.preferences)]) {
    if (item.authority === 'directive' && item.kind !== 'refusal' && typeof item.text === 'string') {
      remember(item, item.text);
    }
  }
}
export type TurnSlotBasis<TSlot extends TurnSlotInput = TurnSlotInput> = { slot: TSlot; facts: readonly TurnFactInput[] };
export type TurnMemoryPacket<TWitness extends TurnWorkspaceWitness = TurnWorkspaceWitness> = {
  context?: string | undefined;
  receipt: { digest: string; expiresAt?: string | null | undefined; basis: readonly TWitness[]; sent: readonly TWitness[] };
};
export type TurnTrackedReply<TWitness extends TurnWorkspaceWitness = TurnWorkspaceWitness> = {
  id: string;
  interrupted?: true;
  manifest: { inputs: readonly TurnManifestInput[] };
  memoryBasis: { ids: ReadonlySet<string>; objects: readonly TWitness[] };
};
export type ObservedClassroomItem<TWitness extends TurnWorkspaceWitness = TurnWorkspaceWitness> = {
  snapshot: { stateRev: number; prediction: ClassroomModelEvidence['prediction'] };
  source: TurnFactWitness;
  basis: readonly TurnManifestInput[];
  externalWitnesses: readonly TWitness[];
  history: readonly { id: string; witness: TurnFactWitness; action: ClassroomModelEvidence['action'] }[];
  assessment?: { score: ClassroomModelEvidence['assessment']; derivationId?: string } | null | undefined;
  assessmentSlot?: { slot_type: string; slot_key: string; derivationId: string } | undefined;
};

export function createTurnWitnessLedger<
  TWitness extends TurnWorkspaceWitness,
  TAssessment extends TurnSlotBasis,
  TRetention extends TurnSlotBasis,
  TMemoryPacket extends TurnMemoryPacket<TWitness>,
>(options: {
  slotType: string;
  toInput: (witness: TWitness) => TurnFactInput;
  proofKey: (witness: TWitness) => string;
  canonicalKey: (input: TurnManifestInput) => string;
}) {
  const { slotType, toInput, proofKey, canonicalKey } = options;
  const inputs = new Map<string, TurnManifestInput>(),
    assessments = new Map<string, TAssessment>();
  const retention = new Map<string, TRetention>(),
    externalWitnesses = new Map<string, TWitness>();
  const memoryPackets: TMemoryPacket[] = [],
    learningReadBasis = new Map<string, TWitness>();
  const reads = new Map<string, readonly TurnWorkspaceWitness[]>();
  const visible = new Set<string>();
  let protectWorkspaceDispatch = false;
  let context: TurnContextReceipt | undefined;

  const trackExternal = (w: TWitness) => {
    if (w.type === 'capture.source') externalWitnesses.set(`${w.id}:${w.rev}`, w);
  };
  const trackWitness = (key: string, w: TWitness) => {
    trackExternal(w);
    inputs.set(key, toInput(w));
  };
  const trackSlotBasis = <T extends TurnSlotBasis>(map: Map<string, T>, prefix: string, basis: T) => {
    map.set(basis.slot.derivationId, basis);
    inputs.set(`${prefix}:${basis.slot.derivationId}`, basis.slot);
    for (const f of basis.facts) inputs.set(`${prefix}-fact:${f.id}:${f.rev}:${f.accessEpoch}:${f.mode}`, f);
  };
  const trackAssessment = (basis: TAssessment) => trackSlotBasis(assessments, 'assessment', basis);
  const trackRetention = (basis: TRetention) => trackSlotBasis(retention, 'retention', basis);
  const trackFact = (id: string, fact: TurnFactWitness, mode: 'pinned' | 'following' = 'following') => {
    inputs.set(id, { kind: 'fact', id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, mode });
  };
  const trackFeedback = (id: string, reply: TurnTrackedReply<TWitness>) => {
    // Drafts have no derivation. Carry every original dependency forward for revalidation and erasure.
    if (reply.interrupted) {
      for (const input of reply.manifest.inputs) inputs.set('partial:' + canonicalKey(input), input);
    } else inputs.set('feedback:' + id, { kind: 'slot', slotType, slotKey: id, derivationId: derivationId(reply.id), mode: 'following' });
    for (const i of reply.manifest.inputs) {
      if (i.kind === 'fact' && reply.memoryBasis.ids.has(i.id)) inputs.set(`feedback-basis:${i.id}:${i.rev}:${i.accessEpoch}:${i.mode}`, i);
    }
    for (const w of reply.memoryBasis.objects) trackWitness(`feedback-object:${w.id}:${w.rev}:${w.mode}`, w);
    if (reply.memoryBasis.ids.size) protectWorkspaceDispatch = true;
  };
  const trackWorkspace = (w: TWitness, checkAtDispatch?: true) => {
    trackWitness('workspace:' + proofKey(w), w);
    if (checkAtDispatch) protectWorkspaceDispatch = true;
  };
  const trackMemory = (packet: TMemoryPacket) => {
    memoryPackets.push(packet);
    if (packet.context) reads.set(bundleDigest(packet.context), packet.receipt.sent);
    for (const e of packet.receipt.basis) trackWitness('learning-memory:' + canonicalKey(toInput(e)), e);
  };
  // The committed window can omit or truncate earlier tools. Only an intact payload
  // previously opened by the memory gateway proves delivery of that packet.
  const prepareMemorySend = (messages: readonly AgentTurnMessage[]) => {
    visible.clear();
    if (!reads.size) return;
    const excerpts = new Map<string, string[]>();
    const uses = new Map<string, MethodUse>();
    const titles = new Map<string, string>();
    for (const message of messages) {
      if (message.role !== 'tool' || message.is_error || typeof message.content !== 'string') continue;
      const packet = deliveredBundle(message.content);
      if (!packet) continue;
      const { context: data, use } = packet;
      const digest = bundleDigest(JSON.stringify(data));
      const basis = reads.get(digest);
      if (!basis || visible.has(digest)) continue;
      visible.add(digest);
      if (data.intent !== 'tutoring' || !isRecord(data.data)) continue;
      // Only for checking drafts against this exact provider window. Do
      // not promote a planned send to an exposure or checkpoint the text.
      exposeRecalledItems(data.data, basis, ({ id, type }, strings, title) => {
        if (strings?.length) excerpts.set(id, [...excerpts.get(id) ?? [], ...strings]);
        if (title) titles.set(id, title);
        if (type === 'learner.playbook' && (use === 'quote' || use === 'paraphrase' || use === 'apply')) uses.set(id, use);
      });
    }
    return excerpts.size ? { excerpts, uses, titles } : undefined;
  };
  const exposeDeliveredRead = (output: string, expose: RecallDelivery) => {
    const data = deliveredBundle(output)?.context;
    if (data?.intent !== 'tutoring' || !isRecord(data.data)) return;
    const digest = bundleDigest(JSON.stringify(data));
    if (visible.has(digest)) exposeRecalledItems(data.data, reads.get(digest) ?? [], expose);
  };
  const trackJitBasis = (basis: readonly TWitness[]) => {
    for (const item of basis) {
      trackExternal(item);
      const input = toInput(item);
      inputs.set('jit:' + canonicalKey(input), input);
    }
  };
  const trackClassroomSources = (basis: readonly TWitness[]) => {
    for (const w of basis) inputs.set('classroom-source:' + w.id, toInput(w));
  };
  const trackClassroomAdjust = (observed: readonly ObservedClassroomItem<TWitness>[]): ClassroomModelEvidence[] => {
    protectWorkspaceDispatch = true;
    return observed.map(item => {
      trackFact(item.source.ref.id, item.source, 'pinned');
      for (const i of item.basis) inputs.set('classroom:' + canonicalKey(i), i);
      item.externalWitnesses.forEach(trackExternal);
      for (const row of item.history) trackFact(row.id, row.witness, 'pinned');
      if (item.assessmentSlot) {
        inputs.set('classroom-score:' + item.assessmentSlot.derivationId, {
          kind: 'slot',
          slotType: item.assessmentSlot.slot_type,
          slotKey: item.assessmentSlot.slot_key,
          derivationId: derivationId(item.assessmentSlot.derivationId),
          mode: 'following',
        });
      }
      return {
        mountId: item.source.ref.id,
        stateRev: item.snapshot.stateRev,
        action: item.history.at(-1)?.action,
        prediction: item.snapshot.prediction,
        assessment: item.assessment?.score ?? null,
      };
    });
  };

  const keepLearningBasis = (witness: TWitness) => {
    learningReadBasis.set(proofKey(witness), witness);
  };
  const draftBasis = () => [...inputs.values()].flatMap(i => (i.kind === 'fact' ? [{ id: i.id, rev: i.rev, epoch: i.accessEpoch }] : []));
  const pageBasis = (turnKey: string, memoryBasis: readonly TWitness[] = [], jitBasis: readonly TWitness[] = []) => {
    const turnInput = inputs.get(turnKey);
    return [
      ...(turnInput?.kind === 'fact'
        ? [{ id: turnInput.id, rev: turnInput.rev, epoch: turnInput.accessEpoch, type: 'activity.studyTurn' }]
        : []),
      ...memoryBasis,
      ...jitBasis,
    ];
  };
  const mergedWorkspaceBasis = (workspaceBasis?: readonly TWitness[]) =>
    !workspaceBasis?.length && !externalWitnesses.size
      ? undefined
      : [...new Map([...externalWitnesses.values(), ...(workspaceBasis ?? [])].map(w => [proofKey(w), w])).values()];
  const sourceIdsForDigest = (workspaceBasis: readonly { id: string }[] | undefined, memoryId?: string) =>
    [...(workspaceBasis ?? []).filter(i => !memoryId || i.id !== memoryId), ...memoryPackets.flatMap(p => p.receipt.sent)].map(i => i.id);
  const hasExpiredMemory = (nowIso: string) => memoryPackets.some(i => i.receipt.expiresAt && i.receipt.expiresAt <= nowIso);
  const buildStepBasis = ({
    step,
    jitReceipt,
    selectionReceipt,
    hasMemorySend,
  }: {
    step: TeachingModelStep;
    jitReceipt?: Json | undefined;
    selectionReceipt: readonly JsonObject[];
    hasMemorySend: boolean;
  }): JsonObject => ({
    ...(step.jitContext && jitReceipt !== undefined ? { jitBasis: jitReceipt } : {}),
    ...(selectionReceipt.length ? { externalBasis: [...selectionReceipt] } : {}),
    ...(hasMemorySend ? { memoryBasis: [...context?.refs ?? [], ...memoryPackets.flatMap(p => p.receipt.basis)] as Json } : {}),
    ...(assessments.size ? { assessmentBasis: [...assessments.values()] as unknown as Json } : {}),
    ...(retention.size ? { retentionBasis: [...retention.values()] as unknown as Json } : {}),
  });
  const buildMemorySend = ({
    step,
    learningMemoryContext,
    purpose,
    providerId,
    protocol,
    workspaceRevision,
  }: {
    step: TeachingModelStep;
    learningMemoryContext?: string | undefined;
    purpose: string;
    providerId: string;
    protocol: string;
    workspaceRevision?: string | undefined;
  }): JsonObject | undefined =>
    step.provider.startsWith('tool:') || step.provider.startsWith('turn:') ||
      (!context && (!step.learningMemory || !learningMemoryContext))
      ? undefined
      : {
          purpose,
          recipient: { id: providerId, endpoint: step.provider, protocol, model: step.model, workspaceRevision: workspaceRevision! },
          requestDigest: step.requestDigest,
          ...(context && { contextDigest: context.digest }),
          fragments: context
            ? [...context.fragments, ...[...visible].flatMap(digest => reads.get(digest) ?? [])] as Json
            : memoryPackets.flatMap(p => p.receipt.sent) as unknown as Json,
        };

  return {
    inputs,
    assessments,
    retention,
    externalWitnesses,
    memoryPackets,
    learningReadBasis,
    get protectWorkspaceDispatch() {
      return protectWorkspaceDispatch;
    },
    markWorkspaceDispatch() {
      protectWorkspaceDispatch = true;
    },
    needsFreshEvidence: (hasJit: boolean, hasMemorySend: boolean) =>
      Boolean(hasJit || externalWitnesses.size || protectWorkspaceDispatch || assessments.size || retention.size || hasMemorySend),
    trackExternal,
    trackContext(receipt: TurnContextReceipt) {
      context = receipt;
      protectWorkspaceDispatch = true;
    },
    trackAssessment,
    trackRetention,
    trackFact,
    trackFeedback,
    trackWorkspace,
    trackMemory,
    prepareMemorySend,
    exposeDeliveredRead,
    memoryReads: (): TurnMemoryRead[] => [...reads],
    restoreMemoryReads(saved: readonly TurnMemoryRead[]) {
      for (const [digest, sent] of saved) reads.set(digest, sent);
    },
    trackJitBasis,
    trackClassroomSources,
    trackClassroomAdjust,
    keepLearningBasis,
    draftBasis,
    pageBasis,
    mergedWorkspaceBasis,
    sourceIdsForDigest,
    hasExpiredMemory,
    buildStepBasis,
    buildMemorySend,
  };
}

export type TurnWitnessLedger<
  TWitness extends TurnWorkspaceWitness = TurnWorkspaceWitness,
  TAssessment extends TurnSlotBasis = TurnSlotBasis,
  TRetention extends TurnSlotBasis = TurnSlotBasis,
  TMemoryPacket extends TurnMemoryPacket<TWitness> = TurnMemoryPacket<TWitness>,
> = ReturnType<typeof createTurnWitnessLedger<TWitness, TAssessment, TRetention, TMemoryPacket>>;
