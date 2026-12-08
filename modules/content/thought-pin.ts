import { factId, type BusWitness, type FactId, type FactRef, type FactSnapshot, type Tick } from '@mangekyo/kernel';
import { assetType } from './views/asset-contract.ts';
import {
  knowledgeEdgeType, knowledgeEndpointKind, knowledgeUseKey, readKnowledgeUse, sourceUse, walkKnowledgeEdges,
  type KnowledgeEndpoint, type KnowledgeSourceUse,
} from './views/knowledge-edge.ts';
import { openKnowledgeEntity } from './views/knowledge-entity.ts';
import {
  isKnowledgeUnavailable, proofReader, validPurposes, type KnowledgeReadAccess, type ProofDependencyAccess,
} from './views/knowledge-reads.ts';
import { compact, hasPurpose, isPlainObject } from './views/parse.ts';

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
const isWholeConcept = (endpoint: KnowledgeEndpoint) => endpoint.kind === 'concept' && endpoint.blockId === undefined;
const validCreatedAt = (value: unknown): value is string =>
  typeof value === 'string' && value.isWellFormed() && !CONTROL_CHARS.test(value) && value.trim() !== '' && !Number.isNaN(Date.parse(value));
const validGate = (input: ThoughtPinReadGate): input is Exclude<ThoughtPinReadGate, { readonly kind: 'blind' }> =>
  isPlainObject(input) && (input.kind === 'explicit-l0' || input.kind === 'post-submit') &&
  typeof input.authorization === 'string' && input.authorization.isWellFormed() && input.authorization.trim().length > 0 && input.authorization.length <= 200;

const witnessFor = (proof: readonly BusWitness[], ref: { readonly id: FactId; readonly rev: number; readonly mode: BusWitness['mode']; readonly type?: string }) =>
  proof.find(w => w.id === ref.id && w.rev === ref.rev && w.mode === ref.mode && (ref.type === undefined || w.type === ref.type));

function parseAuthorizedNote(
  note: unknown, access: ThoughtPinReadAccess, use: KnowledgeSourceUse, noteFact: FactSnapshot,
): { readonly text: string; readonly retention: ThoughtPinRetention } | undefined {
  if (!isPlainObject(note) || !isPlainObject(note.ref)) return undefined;
  const ref = note.ref;
  if (ref.learner !== access.learner || ref.id !== use.id || ref.rev !== use.rev ||
      note.accessEpoch !== use.accessEpoch || note.sticky !== true ||
      !validPurposes(note.purpose) || !hasPurpose(note.purpose, access.purpose) ||
      !validPurposes(noteFact.purpose) || !hasPurpose(noteFact.purpose, access.purpose) ||
      !validCreatedAt(note.createdAt)) return undefined;
  const text = tryParse(() => parseThoughtPinText(note.text));
  if (text === undefined) return undefined;
  const hasSource = note.source !== undefined && note.source !== null;
  const source = hasSource ? tryParse(() => sourceUse(note.source)) : undefined;
  if (hasSource && !source) return undefined;
  return { text, retention: { createdAt: note.createdAt, ...compact({ source }) } };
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
  if (!isPlainObject(access) || !isPlainObject(input) || !isPlainObject(input.gate) || input.gate.kind === 'blind' ||
      !validGate(input.gate) || !validFactId(input.conceptId) || tryParse(() => sourceUse(input.concept)) === undefined ||
      input.concept.id !== input.conceptId || !Array.isArray(input.edgeIds) ||
      input.edgeIds.length > 128 || !input.edgeIds.every(validFactId) ||
      typeof access.purpose !== 'string' || !access.purpose.isWellFormed() || !access.purpose.trim() ||
      typeof access.recipient !== 'string' || !access.recipient.isWellFormed() || !access.recipient.trim()) return [];
  const authorizeConcept = (conceptId: FactId) =>
    authorize
      ? authorize({ conceptId, gate: input.gate as Exclude<ThoughtPinReadGate, { readonly kind: 'blind' }>, purpose: access.purpose, recipient: access.recipient })
      : Promise.resolve(true);
  if (!await authorizeConcept(input.conceptId)) return [];
  const notes: ThoughtPinNote[] = [];
  const seen = new Set<string>();
  const scopedRead = proofReader(access, true);
  const rootProof = new Map<string, BusWitness>();
  const rootCtx: ThoughtPinReadAccess = { ...access, read: scopedRead(rootProof) };
  try {
    const concept = await readKnowledgeUse(rootCtx, input.concept, access.purpose);
    if (knowledgeEndpointKind(concept) !== 'concept' || concept.type !== assetType) return [];
    const canonical = await openKnowledgeEntity(rootCtx.read, concept.ref.id);
    if (canonical.entity.kind !== 'concept' || canonical.snapshot.ref.learner !== access.learner) return [];
    if (canonical.snapshot.ref.id !== input.conceptId && !await authorizeConcept(canonical.snapshot.ref.id)) return [];
    const uniqueEdgeIds = [...new Set(input.edgeIds)];
    if (!uniqueEdgeIds.length) return [];
    const root: KnowledgeEndpoint = { kind: 'concept', sourceUse: input.concept };
    for (const edgeId of uniqueEdgeIds) {
      const edgeProof = new Map(rootProof);
      const edgeCtx: ThoughtPinReadAccess = { ...access, read: scopedRead(edgeProof) };
      try {
        const { paths } = await walkKnowledgeEdges(edgeCtx, {
          root, edgeIds: [edgeId], mode: 'following', direction: 'inbound', hops: 1,
          unavailable: error => isKnowledgeUnavailable(access, error),
          acceptEdge: edge => edge.kind === 'explains' && edge.from.kind === 'note' && edge.from.blockId === undefined && isWholeConcept(edge.to),
        });
        for (const path of paths) {
          const noteEndpoint = path.endpoint;
          const edge = witnessFor([...edgeProof.values()], { id: path.via.id, rev: path.via.rev, mode: 'following', type: knowledgeEdgeType });
          if (noteEndpoint.kind !== 'note' || noteEndpoint.blockId !== undefined || !isWholeConcept(path.edge.to) || !edge) continue;
          const use = noteEndpoint.sourceUse;
          const key = knowledgeUseKey(use);
          if (seen.has(key)) continue;
          const noteFact = await readKnowledgeUse(edgeCtx, use, access.purpose);
          const sticky = (noteFact as { readonly sticky?: unknown }).sticky;
          if (knowledgeEndpointKind(noteFact) !== 'note' || (sticky !== undefined && sticky !== true)) continue;
          const updatedProof = [...edgeProof.values()];
          const noteWitness = witnessFor(updatedProof, { id: noteFact.ref.id, rev: noteFact.ref.rev, mode: 'pinned', type: noteFact.type });
          const parsed = noteWitness
            ? parseAuthorizedNote(await readNote({ source: use, purpose: access.purpose, recipient: access.recipient }), access, use, noteFact)
            : undefined;
          if (!noteWitness || !parsed) continue;
          seen.add(key);
          notes.push({ ref: noteFact.ref, text: parsed.text, retention: parsed.retention, proof: { note: noteWitness, edge, basis: updatedProof } });
        }
      } catch (error) {
        if (!isKnowledgeUnavailable(access, error)) throw error;
      }
    }
    return notes;
  } catch (error) {
    if (!isKnowledgeUnavailable(access, error)) throw error;
    return [];
  }
}
