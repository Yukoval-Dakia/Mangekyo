import { isDeepStrictEqual } from 'node:util';
import {
  commandId, createCommandReadContext, factId, readAvailable, type FactId, type FactSnapshot, type ReadTransaction,
} from '../../kernel/src/index.ts';
import { resolveWorkPublication } from '../../kernel/src/work/payload.ts';
import { independentlyAuthoredPaper, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType } from '../../modules/activity/workbook-values.ts';
import { ResearchBasisChanged, researchPurpose, researchSettings, retentionReviewPermission, retentionReviewPermissionType } from '../../modules/companion/research.ts';
import { projectWorksheet, type ReviewAccess } from '../../modules/companion/worksheet-policy.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { researchSettingsId, stableId, storageRead } from '../host-core/identity.ts';
import { readMissedPosttest } from './learner-radar.ts';

export const researchReader = (tx: ReadTransaction) => createCommandReadContext(tx, researchPurpose);
export const settingsId = researchSettingsId;

export function initialResearchSettings() {
  const retention = process.env.MANGEKYO_RESEARCH_RETENTION_DAYS?.trim();
  return {
    retentionDays: retention && [0, 7, 30, 90].includes(Number(retention)) ? Number(retention) : 30,
    jitPrep: process.env.MANGEKYO_STUDIO_ENABLE_JIT !== '0',
  };
}

export function currentResearchSettings(tx: ReadTransaction) {
  return whenAvailable(async () => {
    const { ref, accessEpoch, value } = await researchReader(tx).fact(settingsId, { mode: 'following' });
    return { ...researchSettings(value, initialResearchSettings()), revision: ref.rev, accessEpoch };
  });
}

export async function whenAvailable<T>(read: () => Promise<T>): Promise<T | null> {
  return (await readAvailable(read).catch(error => error instanceof ResearchBasisChanged ? undefined : Promise.reject(error))) ?? null;
}

export function worksheetPublication(tx: ReadTransaction, attemptId: FactId, revision: number, epoch: string) {
  return resolveWorkPublication(
    tx,
    factId(stableId('research-worksheet-v1', attemptId, String(revision), epoch)),
    id => ({ factId: id, commandId: commandId(stableId('publish-worksheet', id)) }),
    (id, generation) => factId(stableId('research-worksheet-after-erasure', id, generation)),
  );
}

export async function workbookSource(tx: ReadTransaction, paperId: string, attemptId: string) {
  const fact = await whenAvailable(() => storageRead(tx).fact(factId(attemptId), { mode: 'following' }));
  if (fact?.type !== workbookAttemptType || workbookAttempt(fact.value).paperId !== paperId) {
    throw new RequestError(404, '找不到这次作答。');
  }
  return fact;
}

/** Paid scout titles come only from a provably independent frozen paper and its current source. */
export async function independentScoutSource(tx: ReadTransaction, fact: FactSnapshot) {
  if (fact.type !== workbookAttemptType) return false;
  const { paper, paperId } = workbookAttempt(fact.value);
  if (!independentlyAuthoredPaper(paper) || !explicitIndependentPaper(fact.value, 'paper')) return false;
  const live = await whenAvailable(() => storageRead(tx).fact(factId(paperId), { mode: 'following' }));
  return live?.type === workbookPaperType && explicitIndependentPaper(live.value) &&
    isDeepStrictEqual(workbookPaper(live.value), paper);
}

function explicitIndependentPaper(value: FactSnapshot['value'], key?: 'paper') {
  const paper = key && value && typeof value === 'object' && 'paper' in value ? value.paper : value;
  return paper !== null && typeof paper === 'object' && 'materialId' in paper && paper.materialId === null;
}

export async function reviewMaterialAvailable(tx: ReadTransaction, paper: ReturnType<typeof workbookPaper>) {
  const { materialId } = paper;
  return materialId === null || Boolean(await whenAvailable(() => storageRead(tx).fact(factId(materialId), { mode: 'following' })));
}

export { reviewEvidence, retentionReviewAnchor, type ReviewEvidence } from '../../modules/companion/worksheet-policy.ts';

export function retentionReviewPermissionId(key: string) {
  return factId(stableId('retention-review-permission', key));
}

export async function activeRetentionReview(tx: ReadTransaction, fact: FactSnapshot) {
  if (fact.type !== retentionReviewPermissionType || !fact.purpose.includes(researchPurpose)) return null;
  const permission = retentionReviewPermission(fact.value);
  if (
    !permission.allowed ||
    fact.ref.id !== retentionReviewPermissionId(permission.key) ||
    !await readMissedPosttest(tx, permission.key, permission.resultId)
  ) return null;
  return permission;
}

export function reviewAccess(tx: ReadTransaction): ReviewAccess {
  const read = researchReader(tx);
  return {
    read,
    open: id => whenAvailable(() => read.fact(id, { mode: 'following' })),
    independent: source => independentScoutSource(tx, source),
    retention: source => activeRetentionReview(tx, source),
    material: paper => reviewMaterialAvailable(tx, paper),
  };
}

export function readWorksheetById(tx: ReadTransaction, id: FactId) {
  return whenAvailable(() => projectWorksheet(
    reviewAccess(tx),
    id,
    async (...source) => (await worksheetPublication(tx, ...source)).factId,
    key => storageRead(tx).fact(key, { mode: 'following' }),
  ));
}

export async function readWorksheet(tx: ReadTransaction, attempt: FactSnapshot) {
  if (!attempt.purpose.includes(researchPurpose)) return null;
  return readWorksheetById(tx, (await worksheetPublication(tx, attempt.ref.id, attempt.ref.rev, attempt.accessEpoch)).factId);
}
