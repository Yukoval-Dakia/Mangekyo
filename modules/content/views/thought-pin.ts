import { factId, type BusWitness, type FactId, type FactRef, type Tick } from '@mangekyo/kernel';
import { assetType } from './asset-contract.ts';
import {
  knowledgeEdgeType, knowledgeEndpointKind, knowledgeUseKey, readKnowledgeUse, sourceUse, walkKnowledgeEdges,
  type KnowledgeEndpoint, type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import { openKnowledgeEntity } from './knowledge-entity.ts';
import {
  isKnowledgeUnavailable, proofReader, validPurposes, type KnowledgeReadAccess, type ProofDependencyAccess,
} from './knowledge-reads.ts';
import { compact, hasPurpose, isPlainObject } from './parse.ts';

export const thoughtPinPurpose = 'storage' as const;
export const thoughtPinTextLimit = 60;

export type ThoughtPinRetention = { readonly createdAt: string; readonly source?: KnowledgeSourceUse };
export type ThoughtPinProof = { readonly note: BusWitness; readonly edge: BusWitness; readonly basis: readonly BusWitness[] };
export type ThoughtPinNote = { readonly ref: FactRef; readonly text: string; readonly retention: ThoughtPinRetention; readonly proof: ThoughtPinProof };
/** Host-checked storage status for one pinned learner note revision. */
export type ThoughtPinNoteSnapshot = {
  readonly ref: FactRef; readonly text: string; readonly sticky: boolean; readonly purpose: readonly string[];
  readonly accessEpoch: Tick; readonly createdAt: string; readonly source?: KnowledgeSourceUse | null;
};
export type ThoughtPinReadGate =
  | { readonly kind: 'blind' }
  | { readonly kind: 'explicit-l0' | 'post-submit'; readonly authorization: string };
export type ThoughtPinReadAccess = KnowledgeReadAccess & ProofDependencyAccess;
export type ThoughtPinNoteReader = (input: {
  readonly source: KnowledgeSourceUse; readonly purpose: string; readonly recipient: string;
}) => Promise<ThoughtPinNoteSnapshot | undefined>;
export type ThoughtPinAuthorizer = (input: {
  readonly conceptId: FactId; readonly gate: Exclude<ThoughtPinReadGate, { readonly kind: 'blind' }>;
  readonly purpose: string; readonly recipient: string;
}) => Promise<boolean>;
export type ThoughtPinConceptQuery = {
  readonly conceptId: FactId; readonly concept: KnowledgeSourceUse;
  readonly edgeIds: readonly FactId[]; readonly gate: ThoughtPinReadGate;
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u;

export function parseThoughtPinText(input: unknown): string {
  if (typeof input !== 'string' || !input.isWellFormed() || CONTROL_CHARS.test(input)) throw new Error('口诀必须是可保存的文字。');
  const value = input.trim();
  if (!value) throw new Error('口诀不能为空。');
  if ([...value].length > thoughtPinTextLimit) throw new Error('口诀最多 60 字。');
  return value;
}

const tryParse = <T>(fn: () => T): T | undefined => { try { return fn(); } catch { return undefined; } };
const validFactId = (input: unknown): input is FactId => typeof input === 'string' && tryParse(() => factId(input)) !== undefined;
const whole = (endpoint: KnowledgeEndpoint, kind: 'note' | 'concept') => endpoint.kind === kind && endpoint.blockId === undefined;
const validText = (value: unknown): value is string => typeof value === 'string' && value.isWellFormed() && value.trim() !== '';
const validCreatedAt = (value: unknown) => validText(value) && !CONTROL_CHARS.test(value) && !Number.isNaN(Date.parse(value));
const witnessFor = (proof: readonly BusWitness[], ref: FactRef, mode: BusWitness['mode'], type: string) =>
  proof.find(w => w.id === ref.id && w.rev === ref.rev && w.mode === mode && w.type === type);

function disclosureGate(input: ThoughtPinConceptQuery) {
  const { gate } = input;
  if (!isPlainObject(gate) || (gate.kind !== 'explicit-l0' && gate.kind !== 'post-submit')) return;
  if (!validText(gate.authorization) || gate.authorization.length > 200) return;
  return validFactId(input.conceptId) && tryParse(() => sourceUse(input.concept)) && input.concept.id === input.conceptId &&
    Array.isArray(input.edgeIds) && input.edgeIds.length <= 128 && input.edgeIds.every(validFactId) ? gate : undefined;
}

/** Read the learner's own thought pins for one concept after a real disclosure gate. Blind
 * recall returns before opening any note or Edge. The host must verify the actual L0 click
 * or post-submit receipt, and independently authorize every note read for purpose, recipient,
 * access epoch, sticky status, and revocation. */
export async function readThoughtPinsByConcept(
  access: ThoughtPinReadAccess,
  input: ThoughtPinConceptQuery,
  readNote: ThoughtPinNoteReader,
  authorize?: ThoughtPinAuthorizer,
): Promise<readonly ThoughtPinNote[]> {
  const gate = isPlainObject(access) && isPlainObject(input) && disclosureGate(input);
  if (!gate || !validText(access.purpose) || !validText(access.recipient)) return [];
  const authorizeConcept = (conceptId: FactId) => authorize
    ? authorize({ conceptId, gate, purpose: access.purpose, recipient: access.recipient }) : Promise.resolve(true);
  if (!await authorizeConcept(input.conceptId)) return [];

  async function openPin(
    ctx: ThoughtPinReadAccess, use: KnowledgeSourceUse, proof: ReadonlyMap<string, BusWitness>, edge: BusWitness,
  ): Promise<ThoughtPinNote | undefined> {
    const fact = await readKnowledgeUse(ctx, use, access.purpose);
    if (knowledgeEndpointKind(fact) !== 'note' || ('sticky' in fact && fact.sticky !== undefined && fact.sticky !== true)) return;
    const basis = [...proof.values()];
    const note = witnessFor(basis, fact.ref, 'pinned', fact.type);
    if (!note) return;
    const snapshot = await readNote({ source: use, purpose: access.purpose, recipient: access.recipient });
    if (!isPlainObject(snapshot) || !isPlainObject(snapshot.ref)) return;
    const { ref, createdAt, source } = snapshot;
    if (ref.learner !== access.learner || ref.id !== use.id || ref.rev !== use.rev || snapshot.accessEpoch !== use.accessEpoch ||
        snapshot.sticky !== true || ![snapshot.purpose, fact.purpose].every(p => validPurposes(p) && hasPurpose(p, access.purpose)) ||
        !validCreatedAt(createdAt)) return;
    return tryParse(() => ({
      ref: fact.ref, text: parseThoughtPinText(snapshot.text),
      retention: { createdAt, ...compact({ source: source == null ? undefined : sourceUse(source) }) },
      proof: { note, edge, basis },
    }));
  }

  const notes = new Map<string, ThoughtPinNote>();
  const scopedRead = proofReader(access, true);
  const rootProof = new Map<string, BusWitness>();
  const rootCtx: ThoughtPinReadAccess = { ...access, read: scopedRead(rootProof) };
  try {
    const concept = await readKnowledgeUse(rootCtx, input.concept, access.purpose);
    if (knowledgeEndpointKind(concept) !== 'concept' || concept.type !== assetType) return [];
    const canonical = await openKnowledgeEntity(rootCtx.read, concept.ref.id);
    if (canonical.entity.kind !== 'concept' || canonical.snapshot.ref.learner !== access.learner) return [];
    if (canonical.snapshot.ref.id !== input.conceptId && !await authorizeConcept(canonical.snapshot.ref.id)) return [];
    const root: KnowledgeEndpoint = { kind: 'concept', sourceUse: input.concept };
    for (const edgeId of new Set(input.edgeIds)) {
      const edgeProof = new Map(rootProof);
      const edgeCtx: ThoughtPinReadAccess = { ...access, read: scopedRead(edgeProof) };
      try {
        const { paths } = await walkKnowledgeEdges(edgeCtx, {
          root, edgeIds: [edgeId], mode: 'following', direction: 'inbound', hops: 1,
          unavailable: error => isKnowledgeUnavailable(access, error),
          acceptEdge: edge => edge.kind === 'explains' && whole(edge.from, 'note') && whole(edge.to, 'concept'),
        });
        for (const { endpoint, via, edge } of paths) {
          if (!whole(endpoint, 'note') || !whole(edge.to, 'concept')) continue;
          const witness = witnessFor([...edgeProof.values()], via, 'following', knowledgeEdgeType);
          const key = knowledgeUseKey(endpoint.sourceUse);
          if (!witness || notes.has(key)) continue;
          const pin = await openPin(edgeCtx, endpoint.sourceUse, edgeProof, witness);
          if (pin) notes.set(key, pin);
        }
      } catch (error) {
        if (!isKnowledgeUnavailable(access, error)) throw error;
      }
    }
    return [...notes.values()];
  } catch (error) {
    if (!isKnowledgeUnavailable(access, error)) throw error;
    return [];
  }
}
