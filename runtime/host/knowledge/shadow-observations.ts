import {
  createAuthorizedFactReader, factId, manifestFactInputs, parseManifest, readAvailable, readObjectCatalog,
  readSlotStatus, stableId,
  type ExternalSourceCheck, type FactId, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import type { ContextWitness } from '@mangekyo/contracts';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { projectShadowObservationEvidence } from '@mangekyo/module-activity/views/shadow-observation-evidence';
import {
  mountedArtifactType, shadowObservation, shadowObservationType,
} from '@mangekyo/module-activity/views/shadow-observation-values';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { artifactMount } from '@mangekyo/module-content/views/artifact';
import { knowledgeEndpointKind } from '@mangekyo/module-content/views/knowledge-edge';
import { workspaceGrantChecker } from '../core/harness.ts';
import { purpose, slotType, storageRead, teachingRead, toWitness } from '../core/identity.ts';
import { readTeachingTurn } from '../core/reading.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { createRecallTimeHorizon, permitsRecallFact } from './companion-recall.ts';
import { teachingResultAuthority } from './source-read.ts';

export async function readShadowMount(
  tx: ReadTransaction, mountId: string, check: ExternalSourceCheck, expectedSession?: string,
) {
  const reader = teachingRead(tx);
  const source = await readAvailable(() => reader.fact(factId(mountId), { mode: 'following' }));
  if (source?.type !== mountedArtifactType || source.ref.rev !== 1) return;
  const data = artifactMount(source.value);
  if (expectedSession !== undefined && data.sessionId !== expectedSession) return;
  const turn = await readAvailable(() => readTeachingTurn(tx, data.turnId));
  if (!turn) return;
  const submission = studyTurn(turn.value);
  if (submission.sessionId !== data.sessionId) return;
  const work = await readSlotStatus(tx, slotType, data.turnId);
  if (!work || work.lastError) return;
  const authority = await teachingResultAuthority(tx, data.turnId, submission, data.manifest, workspaceGrantChecker(tx), check);
  if (authority.state !== 'authorized') return { state: authority.state } as const;
  return { state: 'authorized', reader, source, data, turn, submission } as const;
}

export const shadowCarePaused = async (tx: ReadTransaction, now: number) =>
  (await readCarePause(storageRead(tx), factId(stableId('care-pause', tx.learner)), now)).active;

async function shadowConcept(
  tx: ReadTransaction, manifest: unknown, held: ReadonlySet<string>,
) {
  const read = teachingRead(tx);
  const concepts = new Map<FactId, FactSnapshot>();
  for (const input of parseManifest(manifest).inputs) {
    if (input.kind !== 'fact') continue;
    const fact = await readAvailable(() => read.fact(input.id, { mode: 'pinned', rev: input.rev as Revision }));
    if (fact && fact.accessEpoch === input.accessEpoch && knowledgeEndpointKind(fact) === 'concept') concepts.set(input.id, fact);
  }
  const concept = concepts.values().next().value;
  return concepts.size === 1 && concept && !held.has(concept.ref.id) ? concept : undefined;
}

export async function readShadowEvidence(
  tx: ReadTransaction, asOf: string, options: {
    readonly check: ExternalSourceCheck; readonly held?: ReadonlySet<string>; readonly forCognition?: boolean;
  },
) {
  const heads = await readObjectCatalog(tx, { types: [shadowObservationType], purpose, order: 'changed_desc' });
  if (!heads.length) return [];
  const held = options.held ?? await listMemoryHolds(tx);
  const read = teachingRead(tx);
  const mounts = new Map<string, ReturnType<typeof readShadowMount>>();
  const concepts = new Map<string, ReturnType<typeof shadowConcept>>();
  const results = [];
  for (const { id } of heads) {
    if (held.has(id)) continue;
    const fact = await readAvailable(() => read.fact(id, { mode: 'following' }));
    if (!fact) continue;
    const { mountId, selfAssessment } = shadowObservation(fact.value);
    if (!selfAssessment || held.has(mountId)) continue;
    let pending = mounts.get(mountId);
    if (!pending) mounts.set(mountId, pending = readShadowMount(tx, mountId, options.check));
    const mount = await pending;
    if (mount?.state !== 'authorized' || held.has(mount.turn.ref.id) || held.has(mount.data.sessionId)) continue;
    const evidence = projectShadowObservationEvidence(fact, mount.source, asOf);
    if (!evidence) continue;
    let concept: FactSnapshot | undefined;
    if (options.forCognition) {
      let candidate = concepts.get(mountId);
      if (!candidate) concepts.set(mountId, candidate = shadowConcept(tx, mount.data.manifest, held));
      concept = await candidate;
    }
    results.push({ evidence, fact, mount, concept, href: shadowHref(evidence, mount) });
  }
  return results.sort((left, right) => right.evidence.recordedAt.localeCompare(left.evidence.recordedAt));
}

export type AuthorizedShadowEvidence = Awaited<ReturnType<typeof readShadowEvidence>>[number];

async function shadowContextBasis(
  tx: ReadTransaction, item: AuthorizedShadowEvidence, recipientCheck: (fact: FactSnapshot) => Promise<boolean>,
) {
  const { fact, mount } = item;
  const basis: ContextWitness[] = [toWitness(mount.source, 'following'), toWitness(mount.turn, 'following')];
  if (!(await recipientCheck(fact)) || !(await recipientCheck(mount.source)) || !(await recipientCheck(mount.turn))) return;
  const reader = createAuthorizedFactReader(tx, purpose, () => true);
  const inputs = await manifestFactInputs(tx, parseManifest(mount.data.manifest).inputs);
  for (const { id, rev, accessEpoch, mode } of inputs) {
    const source = await readAvailable(() => reader.reopen({ id, rev: rev as Revision, accessEpoch, mode }));
    if (!source || !await recipientCheck(source)) return;
    basis.push(toWitness(source, mode));
  }
  return basis;
}

// Self assessment is testimony about one exercise. Audio and inferred
// pronunciation errors are not part of this projection.
export async function readShadowRecollection(
  tx: ReadTransaction, check: ExternalSourceCheck, recipient: (fact: FactSnapshot) => Promise<boolean>,
  query?: string,
) {
  const now = Date.now();
  if (await shadowCarePaused(tx, now)) return;
  const held = await listMemoryHolds(tx);
  const horizon = createRecallTimeHorizon(now, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const literal = query?.trim().normalize('NFC').toLowerCase();
  const checkedRecipient = async (fact: FactSnapshot) => permitsRecallFact(fact) && await recipient(fact);
  for (const item of await readShadowEvidence(tx, new Date(now).toISOString(), { check, held })) {
    const { evidence, fact } = item;
    if (literal && !evidence.sentence.normalize('NFC').toLowerCase().includes(literal)) continue;
    if (!permitsRecallFact(fact)) continue;
    const basis = await shadowContextBasis(tx, item, checkedRecipient);
    if (!basis || basis.some(b => held.has(b.id))) continue;
    const text = horizon(evidence.sentence);
    if (!text) continue;
    const characters = Array.from(text);
    return {
      basis: [toWitness(fact, 'following'), ...basis],
      observation: {
        source: 'learner_self_assessment', when: horizon(evidence.recordedAt),
        material: { visibleText: characters.slice(0, 140).join(''), truncated: characters.length > 140 },
        rating: evidence.ratingLabel, audioReviewed: false,
      },
    };
  }
  return;
}

function shadowHref(
  evidence: NonNullable<ReturnType<typeof projectShadowObservationEvidence>>,
  { submission, data }: { submission: ReturnType<typeof studyTurn>; data: ReturnType<typeof artifactMount> },
) {
  const surface = submission.classroom ? `/classroom/session?id=${data.sessionId}` : `/companion?session=${data.sessionId}`;
  return `${surface}#shadow-${evidence.mountId}-${encodeURIComponent(evidence.nodeId)}`;
}

export async function readShadowWarmup(tx: ReadTransaction, asOf: string, check: ExternalSourceCheck) {
  if (await shadowCarePaused(tx, Date.parse(asOf))) return;
  const due = (await readShadowEvidence(tx, asOf, { check })).find(item => item.evidence.needsWarmup);
  return due ? { href: due.href } : undefined;
}
