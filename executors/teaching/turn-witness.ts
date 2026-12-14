import { derivationId, type DerivationId, type FactId, type Json, type JsonObject, type ManifestInput, type Tick } from '@mangekyo/kernel';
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
export type TurnSlotBasis<TSlot extends TurnSlotInput = TurnSlotInput> = { slot: TSlot; facts: readonly TurnFactInput[] };
export type TurnMemoryPacket<TWitness extends TurnWorkspaceWitness = TurnWorkspaceWitness> = {
  context?: string | undefined;
  receipt: { digest: string; expiresAt?: string | null | undefined; basis: readonly TWitness[]; sent: readonly { id: string }[] };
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
  let protectWorkspaceDispatch = false;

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
    for (const e of packet.receipt.basis) trackWitness(`learning-memory:${e.id}:${e.rev}`, e);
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
    ...(hasMemorySend ? { memoryBasis: memoryPackets.flatMap(p => p.receipt.basis) as unknown as Json } : {}),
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
    !step.learningMemory || !learningMemoryContext
      ? undefined
      : {
          purpose,
          recipient: { id: providerId, endpoint: step.provider, protocol, model: step.model, workspaceRevision: workspaceRevision! },
          requestDigest: step.requestDigest,
          fragments: memoryPackets.flatMap(p => p.receipt.sent) as unknown as Json,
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
    trackAssessment,
    trackRetention,
    trackFact,
    trackFeedback,
    trackWorkspace,
    trackMemory,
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
