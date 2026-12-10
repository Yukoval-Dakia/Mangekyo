import { commandId, factId, type FactId, type FactSnapshot, type ReadTransaction } from '@mangekyo/kernel';
import { resolveWorkPublication } from '../../../kernel/src/work/payload.ts';
import { isWorkbookMaterialAvailable, workbookAttempt, workbookAttemptType, type workbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { researchPurpose, retentionReviewPermission, retentionReviewPermissionType } from '@mangekyo/module-companion/views/research';
import { projectWorksheet, type ReviewAccess } from '@mangekyo/module-companion/views/worksheet-policy';
import { RequestError } from '../core/endpoint-kit.ts';
import { stableId, storageRead } from '../core/identity.ts';
import { readMissedPosttest } from '../knowledge/learner-radar.ts';
import { researchReader, whenAvailable } from '../knowledge/research-settings.ts';

export { reviewEvidence, retentionReviewAnchor, type ReviewEvidence } from '@mangekyo/module-companion/views/worksheet-policy';

export const retentionReviewPermissionId = (key: string) => factId(stableId('retention-review-permission', key));

export const worksheetPublication = (tx: ReadTransaction, attemptId: FactId, revision: number, epoch: string) =>
  resolveWorkPublication(
    tx, factId(stableId('research-worksheet-v1', attemptId, String(revision), epoch)),
    id => ({ factId: id, commandId: commandId(stableId('publish-worksheet', id)) }),
    (id, generation) => factId(stableId('research-worksheet-after-erasure', id, generation)),
  );

export async function workbookSource(tx: ReadTransaction, paperId: string, attemptId: string) {
  const fact = await whenAvailable(() => storageRead(tx).fact(factId(attemptId), { mode: 'following' }));
  if (fact?.type !== workbookAttemptType || workbookAttempt(fact.value).paperId !== paperId) throw new RequestError(404, '找不到这次作答。');
  return fact;
}

export const reviewMaterialAvailable = (tx: ReadTransaction, paper: ReturnType<typeof workbookPaper>) =>
  isWorkbookMaterialAvailable(storageRead(tx), paper);

export async function activeRetentionReview(tx: ReadTransaction, fact: FactSnapshot) {
  if (fact.type !== retentionReviewPermissionType || !fact.purpose.includes(researchPurpose)) return null;
  const permission = retentionReviewPermission(fact.value);
  return permission.allowed && fact.ref.id === retentionReviewPermissionId(permission.key) &&
    await readMissedPosttest(tx, permission.key, permission.resultId) ? permission : null;
}

export function reviewAccess(tx: ReadTransaction): ReviewAccess {
  return {
    read: researchReader(tx),
    storage: storageRead(tx),
    retention: source => activeRetentionReview(tx, source),
  };
}

export const readWorksheetById = (tx: ReadTransaction, id: FactId) => whenAvailable(() => projectWorksheet(
  reviewAccess(tx), id, async (...source) => (await worksheetPublication(tx, ...source)).factId,
));

export const readWorksheet = async (tx: ReadTransaction, attempt: FactSnapshot) =>
  attempt.purpose.includes(researchPurpose)
    ? readWorksheetById(tx, (await worksheetPublication(tx, attempt.ref.id, attempt.ref.rev, attempt.accessEpoch)).factId) : null;
