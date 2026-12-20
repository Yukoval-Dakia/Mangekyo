import { factId, listSlotStates, readAvailable, readTurnStreamEvents, stableId, type FactSnapshot, type Revision } from '@mangekyo/kernel/host-api';
import issuanceFact from '@mangekyo/module-activity/facts/recall-issuance';
import submissionFact from '@mangekyo/module-activity/facts/recall-submission';
import { findLatestRecallSubmission } from '@mangekyo/module-activity/views/recall-submission';
import {
  isFactNotFound, isFactUnavailable, listCurrentSlotFacts, parseManifest, readEffectReceipt, readSlotStatus,
  type ExternalSourceCheck, type ReadTransaction,
} from '@mangekyo/kernel';
import { unavailableReply, type TeachingFeedback } from '@mangekyo/teaching/session-feedback';
import { turnFailureView } from '@mangekyo/teaching/turn-errors';
import type { WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import type { ForegroundDigest } from '@mangekyo/module-activity/views/foreground-digest';
import { motifCheckText } from '@mangekyo/module-content/views/knowledge-edge';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { turnResearchAccess } from '@mangekyo/module-activity/views/study-values';
import type { WorkspaceWitness } from '../core/context.ts';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { workspaceGrantChecker } from '../core/harness.ts';
import { attachmentCurrent, readOwnStudyTurn } from '../core/reading.ts';
import { purpose, slotType, storageRead, teachingRead, ulidExact } from '../core/identity.ts';
import { explicitTurnFocus, teachingMemoryBasis } from './teaching-memory-basis.ts';
import { teachingResultAuthority } from './source-read.ts';

export type WitnessMetadata = { readonly title?: string; readonly kind?: string; readonly materialId?: string };
export type DisplayTurn = TeachingFeedback & {
  recall?: Awaited<ReturnType<typeof readStudyKitHistory>>;
  writes?: WorkspaceWriteReceipt[];
  workspaceBasis?: (WorkspaceWitness & WitnessMetadata)[];
  learningMemoryDigest?: string;
  memoryManagement?: true;
  foregroundDigest?: ForegroundDigest;
  answer?: string;
  endReason?: 'user_cancel' | 'interaction_ended';
};
export type SessionTurnStatus = 'pending' | 'ready' | 'failed' | 'unknown';
export type SessionTurnView = {
  id: string;
  submission: ReturnType<typeof studyTurn>;
  backgroundUnderstanding?: ReturnType<typeof turnResearchAccess>;
  feedback: DisplayTurn | null;
  derivationId: string | null;
  status: SessionTurnStatus;
  error?: string;
  failureKind?: ReturnType<typeof turnFailureView>['failureKind'];
};

// undefined keeps private drafts local. null explicitly withdraws a previously displayed server draft.
export async function readInterruptedReply(tx: ReadTransaction, id: string, check: ExternalSourceCheck) {
  // Display projections can omit a revoked attachment, and routing strips the root's turnOnly flag.
  const submission = studyTurn((await requireSessionTurn(tx, id)).value);
  const origin = submission.parentId ? studyTurn((await requireSessionTurn(tx, submission.sessionId)).value) : submission;
  if (submission.turnOnly || origin.turnOnly) return;
  if (submission.classroom || submission.caseId !== 'companion') return null;
  const [slot] = await listSlotStates(tx, { slotTypes: [slotType], slotKey: id, limit: 1 });
  const error = slot?.lastError as { status?: string; code?: string } | null;
  if (slot?.pending !== 'none' || slot.currentId || !error ||
      (error.status !== 'failed' && error.status !== 'unknown') || (error.code !== 'length' && error.code !== 'transport')) return null;
  const [stream] = await readTurnStreamEvents(tx, { turnId: id, ifTableMissing: 'empty' });
  if (stream?.phase !== 'replying' || !stream.message) return null;
  const authority = await teachingResultAuthority(tx, id, submission, stream.manifest, workspaceGrantChecker(tx), check, origin, 'history');
  if (authority.state !== 'authorized' || !authority.memoryBasis) return null;
  const manifest = parseManifest(stream.manifest);
  if (!manifest.inputs.some(i => i.kind === 'fact' && i.id === id)) return null;
  return {
    id, interrupted: true as const, manifest, memoryBasis: authority.memoryBasis,
    value: { action: 'companion_reply', message: stream.message, reads: [] },
  };
}

export async function resolveTurnAuthority(
  tx: ReadTransaction,
  turnId: string,
  submission: ReturnType<typeof studyTurn>,
  manifest: unknown,
  allowed: boolean,
  grantCurrent: ReturnType<typeof workspaceGrantChecker>,
  check?: ExternalSourceCheck,
  use: 'publish' | 'history' = 'history',
): Promise<'authorized' | 'unconfirmed' | 'withdrawn'> {
  if (!allowed) return 'withdrawn';
  if (!manifest) return 'authorized';
  if (check) return (await teachingResultAuthority(tx, turnId, submission, manifest, grantCurrent, check, undefined, use)).state;
  return (await teachingMemoryBasis(tx, parseManifest(manifest), turnId, undefined, explicitTurnFocus(submission)))
    ? 'authorized'
    : 'withdrawn';
}

export async function requireSessionTurn(tx: ReadTransaction, id: string) {
  try {
    return await readOwnStudyTurn(tx, id);
  } catch (error) {
    if (isFactUnavailable(error)) throw new RequestError(409, '本次教学引用的依据已经变更。请重新开始一轮。');
    throw error;
  }
}

export const directiveDecisionKey = (turnId: string, draftId: string) => ({
  ownerKind: 'session' as const, ownerId: turnId, stepKey: draftId, label: 'standing-directive-decision',
});

export const directiveDraftLifetimeMs = 86_400_000;

// Only after resolveTurnAuthority. A historical read must never issue questions or reveal the answer key.
export async function readStudyKitHistory(
  tx: ReadTransaction, turn: FactSnapshot, row: { manifest: unknown; derivationId: string | null }, raw: unknown,
) {
  const version = row.derivationId;
  if (!version || !row.manifest || !raw || typeof raw !== 'object') return;
  const manifest = parseManifest(row.manifest);
  if (manifest.purpose !== purpose || !manifest.inputs.some(i => i.kind === 'fact' && i.id === turn.ref.id &&
    (i.mode === 'following' || (i.rev === turn.ref.rev && i.accessEpoch === turn.accessEpoch)))) return;
  const { lesson, title, questions } = raw as Record<string, unknown>;
  if (typeof lesson !== 'string' || typeof title !== 'string' || !Array.isArray(questions) ||
    questions.length < 2 || questions.length > 4 || questions.some(q => typeof q?.prompt !== 'string')) return;
  const items: { prompt: string; learnerAnswer?: string }[] = questions.map(q => ({ prompt: q.prompt }));
  const read = storageRead(tx);
  const pinned = { mode: 'pinned', rev: 1 as Revision } as const;
  const id = factId(stableId('recall-issuance', turn.ref.id, version));
  const issued = await read.fact(id, pinned).catch(error => {
    if (isFactNotFound(error)) return undefined;
    if (isFactUnavailable(error)) return null;
    throw error;
  });
  if (issued === null) return;
  if (issued) {
    if (issued.type !== issuanceFact.type) return;
    const issuance = issuanceFact.schema.parse(issued.value);
    if (issuance.turn.id !== turn.ref.id || issuance.turn.rev !== turn.ref.rev || issuance.version !== version) return;
    for (const { ref, accessEpoch } of issuance.materials) {
      const material = await readAvailable(() => read.fact(ref.id, { mode: 'pinned', rev: ref.rev }));
      if (material?.accessEpoch !== accessEpoch) return;
    }
    for (const [i, item] of items.entries()) {
      const itemId = factId(stableId('recall-item', turn.ref.id, version, String(i)));
      if (!issuance.items.some(q => q.itemId === itemId && q.prompt === item.prompt)) continue;
      const latest = await findLatestRecallSubmission(tx, { id, rev: pinned.rev }, itemId);
      const answer = latest && await readAvailable(() => read.fact(factId(latest), pinned));
      if (answer && answer.type === submissionFact.type) item.learnerAnswer = submissionFact.schema.parse(answer.value).answer;
    }
  }
  return { lesson, title, items };
}

export async function readTurnState(
  tx: ReadTransaction, row: Awaited<ReturnType<typeof listCurrentSlotFacts>>[number], classroom: ReturnType<typeof studyTurn>['classroom'],
) {
  const value = row.value as DisplayTurn | null;
  const message = typeof value?.message === 'string' ? value.message : null;
  const isPreparedSeed = classroom?.mode === 'prepared' ||
    (classroom?.mode === 'start' && !row.derivationId && !row.settled && !row.error && !(await readSlotStatus(tx, slotType, row.id)));
  const status = row.error?.status ?? (row.settled || message !== null || isPreparedSeed ? 'ready' : 'pending');
  return { value, message, isPreparedSeed, status } as const;
}

export async function readSessionHistory(tx: ReadTransaction, session: string, check?: ExternalSourceCheck): Promise<SessionTurnView[]> {
  const rows = await listCurrentSlotFacts(tx, {
    factType: 'activity.studyTurn',
    slotType,
    keyField: 'sessionId',
    keyValue: session,
    limit: 1000,
  });
  const result: SessionTurnView[] = [];
  const grantCurrent = workspaceGrantChecker(tx);
  const attachmentAllowed = async (t: ReturnType<typeof studyTurn>) => (await attachmentCurrent(tx, t)) && (await grantCurrent(t));
  let materialAvailable = true;
  for (const row of rows) {
    const snapshot = await requireSessionTurn(tx, row.id);
    const stored = studyTurn(snapshot.value);
    if (!stored.parentId && stored.attachment && !stored.turnOnly) materialAvailable = await attachmentAllowed(stored);
    const allowed = stored.turnOnly ? await attachmentAllowed(stored) : materialAvailable;
    const { attachment: _attachment, ...withoutAttachment } = stored;
    const submission = stored.classroom ? { ...withoutAttachment, answer: null } : allowed ? stored : withoutAttachment;
    const { value, status, isPreparedSeed } = await readTurnState(tx, row, stored.classroom);
    const authority = value ? await resolveTurnAuthority(tx, row.id, stored, row.manifest, allowed, grantCurrent, check) : 'withdrawn';
    let feedback = authority === 'authorized' ? value : null;
    if (feedback?.studyKit !== undefined) {
      const recall = await readStudyKitHistory(tx, snapshot, row, feedback.studyKit);
      const { studyKit: _kit, ...safe } = feedback;
      feedback = recall ? { ...safe, message: recall.lesson, recall } : null;
    }
    if (!feedback && status === 'ready' && !isPreparedSeed) {
      feedback = unavailableReply(submission.model, authority === 'unconfirmed') as DisplayTurn;
    }
    const isCrisis = Boolean(((row.value ?? feedback) as { carePause?: unknown } | null)?.carePause);
    if (feedback?.motif?.checkId) {
      const { checkId, learnerQuote } = feedback.motif;
      const source = ulidExact.test(checkId) && await readAvailable(() => teachingRead(tx).fact(factId(checkId), { mode: 'following' }));
      if (!source || motifCheckText(source, row.id) !== learnerQuote) {
        const { motif: _report, ...rest } = feedback;
        feedback = rest;
      }
    }
    if (feedback?.standingDirectiveDraft) {
      const age = Date.now() - (feedback.repliedAtMs ?? 0);
      if (isCrisis || !row.derivationId || age < 0 || age >= directiveDraftLifetimeMs ||
          await readEffectReceipt(tx, directiveDecisionKey(row.id, row.derivationId)) || (await readCarePauseStatus(tx)).active) {
        const { standingDirectiveDraft: _draft, ...rest } = feedback;
        feedback = rest;
      }
    }
    result.push({
      id: row.id,
      submission,
      feedback,
      derivationId: row.derivationId,
      status,
      ...(submission.caseId === 'companion' && !isCrisis ? { backgroundUnderstanding: turnResearchAccess(snapshot) } : {}),
      ...(row.error ? turnFailureView(row.error) : {}),
    });
  }
  return result;
}
