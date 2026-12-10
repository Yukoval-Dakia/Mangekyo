import {
  isFactUnavailable, listCurrentSlotFacts, parseManifest, readSlotStatus,
  type ExternalSourceCheck, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel';
import { unavailableReply, type TeachingFeedback } from '@mangekyo/teaching/session-feedback';
import type { WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import type { ForegroundDigest } from '@mangekyo/module-activity/views/foreground-digest';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { turnResearchAccess } from '@mangekyo/module-activity/views/study-values';
import type { WorkspaceWitness } from '../core/context.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { workspaceGrantChecker } from '../core/harness.ts';
import { attachmentCurrent, readOwnStudyTurn } from '../core/reading.ts';
import { slotType } from '../core/identity.ts';
import { teachingMemoryBasis } from './teaching-memory-basis.ts';
import { teachingResultAuthority } from './source-read.ts';

export type DisplayTurn = TeachingFeedback & {
  writes?: WorkspaceWriteReceipt[];
  workspaceBasis?: (WorkspaceWitness & { readonly title?: string; readonly kind?: string })[];
  learningMemoryDigest?: string;
  memoryManagement?: true;
  foregroundDigest?: ForegroundDigest;
  answer?: string;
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
};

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
  return (await teachingMemoryBasis(tx, parseManifest(manifest), turnId)) ? 'authorized' : 'withdrawn';
}

export async function requireSessionTurn(tx: ReadTransaction, id: string) {
  try {
    return await readOwnStudyTurn(tx, id);
  } catch (error) {
    if (isFactUnavailable(error)) throw new RequestError(409, '本次教学引用的依据已经变更。请重新开始一轮。');
    throw error;
  }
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
    const authority = row.value ? await resolveTurnAuthority(tx, row.id, stored, row.manifest, allowed, grantCurrent, check) : 'withdrawn';
    let feedback = authority === 'authorized' ? (row.value as DisplayTurn | null) : null;
    if (!feedback && row.settled && !row.error) feedback = unavailableReply(submission.model, authority === 'unconfirmed') as DisplayTurn;
    const isCrisis = Boolean(((row.value ?? feedback) as { carePause?: unknown } | null)?.carePause);
    const isPreparedSeed =
      stored.classroom?.mode === 'prepared' ||
      (!row.derivationId && !row.settled && !row.error && stored.classroom?.mode === 'start' && !(await readSlotStatus(tx, slotType, row.id)));
    result.push({
      id: row.id,
      submission,
      feedback,
      derivationId: row.derivationId,
      status: row.error?.status ?? (feedback || isPreparedSeed ? 'ready' : 'pending'),
      ...(submission.caseId === 'companion' && !isCrisis ? { backgroundUnderstanding: turnResearchAccess(snapshot) } : {}),
      ...(row.error ? { error: row.error.message } : {}),
    });
  }
  return result;
}
