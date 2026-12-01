import type { FactSnapshot, ReadTransaction } from '@mangekyo/kernel';
import { planReview, readEligibleReview, reviewDedupKey } from './worksheet-policy.ts';

type WorksheetPorts = {
  reviewAccess: (tx: ReadTransaction) => Parameters<typeof planReview>[0];
  readWorksheet: (tx: ReadTransaction, source: FactSnapshot) => Promise<{worksheet: any} | null | undefined>;
  readLatestTodoUnavailable: (tx: ReadTransaction, dedupKey: string, settingsRevision: number) => Promise<string | null | undefined>;
  researchPurpose: string;
};

export function createWorksheetReads(ports: WorksheetPorts) {
  const modelReviewSpec = (tx: ReadTransaction, spec: Parameters<typeof planReview>[1]) => planReview(ports.reviewAccess(tx), spec);
  const eligibleBasis = (tx: ReadTransaction, spec: Parameters<typeof planReview>[1], settingsId: Parameters<typeof readEligibleReview>[2],
    whenAvailable: <T>(read: () => Promise<T>) => Promise<T | null>) =>
    whenAvailable(() => readEligibleReview(ports.reviewAccess(tx), spec, settingsId));
  async function worksheetView(tx: ReadTransaction, source: FactSnapshot | null, settingsRevision?: number) {
    const worksheet = (source && await ports.readWorksheet(tx, source))?.worksheet ?? null;
    if (worksheet || !source?.purpose.includes(ports.researchPurpose) || settingsRevision === undefined) return { worksheet };
    const reason = await ports.readLatestTodoUnavailable(tx, reviewDedupKey({ id: source.ref.id, revision: source.ref.rev, accessEpoch: source.accessEpoch }),
      settingsRevision);
    return { worksheet, ...(reason === 'model_unavailable' && { failure: reason }) };
  }
  return { modelReviewSpec, eligibleBasis, worksheetView };
}
