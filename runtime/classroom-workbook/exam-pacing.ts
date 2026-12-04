import type { CanonicalEvidenceSliceV1, Db, ReadTransaction } from '../../kernel/src/host-api.ts';
import { gatherExamPacingSlice, verifyExamPacingSlice, type ExamPacingSliceDeps } from '../../modules/activity/exam-pacing-slice.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { projectExamPacingReview, type ExamPacingResultLike, type ExamPacingReview } from '../../modules/plan/exam-pacing-and-reentry.ts';
import { endpointFactId, openStudioEndpointHost, type RoutePack } from '../host-core/endpoint-kit.ts';
import { isExternalSourceUnconfirmed, type ExternalSourceCheck } from '../../kernel/src/host-api.ts';
import { createExternalSourceReader } from '../host-core/external-source-host.ts';
import { isPracticeWorkbook } from './sealed-practice.ts';
import { readWorkbookAssessment } from './workbook-assessment.ts';

export type ExamPacingDeriver = (deriver: string, input: unknown) => Promise<
  { readonly kind: 'failed'; readonly reason: string } |
  { readonly kind: string; readonly outcome: { readonly kind: string; readonly value?: unknown } }
>;

export type { ExamPacingReview };

const emptyResult: ExamPacingResultLike = {
  method_version: 'plan/exam-pacing@1',
  attempts: [],
  strategy: { kind: 'unknown', reason: 'insufficient-comparable-attempts' },
};

export async function runExamPacingHostReview<T extends { readonly slice: CanonicalEvidenceSliceV1 }>(deps: {
  readonly gather: () => Promise<T>;
  readonly verify: (gathered: T) => Promise<boolean>;
  readonly derive?: ExamPacingDeriver;
}): Promise<ExamPacingReview> {
  const gathered = await deps.gather();
  let result: ExamPacingResultLike = emptyResult;
  if (gathered.slice.events.length && deps.derive) {
    try {
      const derived = await deps.derive('plan/exam-pacing@1', gathered.slice);
      const value = derived.kind !== 'failed' && 'outcome' in derived ? derived.outcome?.value : undefined;
      if (value !== null && typeof value === 'object' && !Array.isArray(value) &&
          (value as Record<string, unknown>).method_version === 'plan/exam-pacing@1') {
        if (await deps.verify(gathered)) result = value as ExamPacingResultLike;
      }
    } catch {
      result = emptyResult;
    }
  }
  return projectExamPacingReview(result);
}

export function examPacingRoutePack(db: Db, deps: { readonly pythonHost?: { derive: ExamPacingDeriver } } = {}): RoutePack {
  const host = openStudioEndpointHost(db, error => (isExternalSourceUnconfirmed(error)
    ? { status: 503, message: '暂时无法核对外部来源，请稍后重试。' }
    : undefined));
  const pacingDeps = (tx: ReadTransaction, check: ExternalSourceCheck): ExamPacingSliceDeps => ({
    read: createExternalSourceReader(tx, { purpose: storagePurpose, check, remoteOnly: true }),
    isPracticeWorkbook,
    readFormal: (inner, release, ref, epochs) =>
      readWorkbookAssessment(inner, release, ref, { ...epochs, purpose: storagePurpose }),
  });
  return kit => {
    kit.get('/api/papers/exam-pacing', (_params, url) => {
      const rawPaper = url.searchParams.get('paperId');
      const paperId = rawPaper ? endpointFactId(rawPaper, '试卷标识') : undefined;
      return runExamPacingHostReview({
        gather: () => host.readGuarded((tx, check) => gatherExamPacingSlice(tx, pacingDeps(tx, check), paperId)),
        verify: gathered => host.readGuarded((tx, check) => verifyExamPacingSlice(tx, pacingDeps(tx, check), gathered)),
        ...(deps.pythonHost === undefined ? {} : { derive: deps.pythonHost.derive }),
      });
    });
  };
}
