import { isFactUnavailable, type FactId, type FactRevisionBasis, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import attemptFact from '@mangekyo/module-activity/facts/workbook-attempt';
import { matchesWorkbookAttachmentBasis, readWorkbookQuestionAttachments, type WorkbookAttachmentEvidence } from '@mangekyo/module-activity/views/workbook-attachments';
import { isIndependentWorkbookAttempt, isWorkbookMaterialAvailable } from '@mangekyo/module-activity/views/workbook-values';
import {
  readResearchSource, researchWorksheetType, researchWorksheet, readResearchBasis, researchOrder,
  researchPurpose, ResearchBasisChanged, isWorksheetProfile, retentionReviewPermissionType, type retentionReviewPermission,
} from './research.ts';
import { reviewGoal } from './research-triage-policy.ts';

export { reviewGoal };
const { type: workbookAttemptType, schema: { parse: workbookAttempt } } = attemptFact;

type ReviewRef = { id: FactId; revision: number; accessEpoch: string; anchor?: string | undefined };
type ReviewSpec = {
  sourceFactRev: ReviewRef; refs: ReviewRef[]; workerProfile: string; budgetCap: number;
  goal: string; autonomyTier: number; expiresAtMs: number; settingsRevision: number; dedupKey: string;
};
export type ReviewAccess = {
  read: ReadContext;
  storage: Pick<ReadContext, 'fact'>;
  retention(source: FactSnapshot): Promise<ReturnType<typeof retentionReviewPermission> | null>;
};

const openFact = (read: Pick<ReadContext, 'fact'>, id: FactId): Promise<FactSnapshot | null> =>
  read.fact(id, { mode: 'following' })
    .then(f => f ?? null, e => (isFactUnavailable(e) || e instanceof ResearchBasisChanged ? null : Promise.reject(e)));

export const retentionReviewAnchor = 'retention-posttest';
export const reviewDedupKey = ({ id, revision, accessEpoch }: ReviewRef) => `review-attempt:${id}:${revision}:${accessEpoch}`;

export function reviewEvidence(data: unknown, questionId: string, attachments?: readonly WorkbookAttachmentEvidence[]) {
  const attempt = workbookAttempt(data);
  const index = attempt.paper.questions.findIndex(q => q.id === questionId);
  const question = attempt.paper.questions[index];
  const feedback = attempt.feedback.find(item => item.questionId === questionId);
  if (!question || question.sourceQuestionRef || feedback?.result !== 'incorrect' || !feedback.expected) {
    throw new ResearchBasisChanged('原卷判题已变更。');
  }
  return {
    paperId: attempt.paperId, paperTitle: attempt.paper.title, submittedAt: attempt.submittedAt,
    questionNumber: index + 1, questionId, prompt: question.prompt,
    feedback: { ...feedback, expected: feedback.expected },
    ...(attachments?.length ? { attachments } : {}),
  };
}
export type ReviewEvidence = ReturnType<typeof reviewEvidence>;

export const retentionReviewEvidence = (permission: ReturnType<typeof retentionReviewPermission>) => ({
  kind: 'retention_posttest_miss' as const, reconciliationKey: permission.key, resultId: permission.resultId,
  forecast: 'correct' as const, observation: 'incorrect' as const, exposure: 'independent' as const,
  href: `/api/retention/${permission.key}`,
});

async function openAttemptAttachments(access: ReviewAccess, attempt: ReturnType<typeof workbookAttempt>, questionId: string) {
  const opened = await readWorkbookQuestionAttachments(id => openFact(access.read, id), attempt, questionId);
  return { opened, attachments: opened.map(({ originalId, rev, url, mimeType }) => ({ originalId, rev, url, mimeType })) };
}

export async function planReview<T extends ReviewSpec>(access: ReviewAccess, spec: T) {
  const source = await openFact(access.read, spec.sourceFactRev.id);
  if (!source) return spec;
  const ok = source.type === retentionReviewPermissionType
    ? spec.sourceFactRev.anchor === retentionReviewAnchor && Boolean(await access.retention(source))
    : await isIndependentWorkbookAttempt(access.storage, source);
  return ok ? { ...spec, refs: [], workerProfile: 'heavy_tutor_prep' } : spec;
}

export async function readComparison(access: ReviewAccess, ref: ReviewRef) {
  const source = await openFact(access.read, ref.id);
  if (!source || !ref.anchor || !source.purpose.includes('background-research') || source.ref.rev !== ref.revision ||
      source.accessEpoch !== ref.accessEpoch || !await isIndependentWorkbookAttempt(access.storage, source)) return null;
  const { opened, attachments } = await openAttemptAttachments(access, workbookAttempt(source.value), ref.anchor);
  return { sourceId: source.ref.id, attachmentBasis: opened.map(({ basis }) => basis), evidence: reviewEvidence(source.value, ref.anchor, attachments) };
}

async function openReviewMaterial(access: ReviewAccess, source: FactSnapshot, questionId: string, phase: 'plan' | 'project') {
  if (source.type === retentionReviewPermissionType) {
    const permission = questionId === retentionReviewAnchor ? await access.retention(source) : null;
    return permission ? { retention: retentionReviewEvidence(permission), evidence: null } : null;
  }
  if (source.type !== workbookAttemptType) return null;
  const attempt = workbookAttempt(source.value);
  if (phase === 'plan' && attempt.feedback.find(item => item.result === 'incorrect')?.questionId !== questionId) return null;
  if (!await isWorkbookMaterialAvailable(access.storage, attempt.paper)) return null;
  const { opened, attachments } = await openAttemptAttachments(access, attempt, questionId);
  return { retention: null, evidence: reviewEvidence(source.value, questionId, attachments), opened };
}

export async function readEligibleReview(access: ReviewAccess, spec: ReviewSpec, settingsId: FactId) {
  const { id, revision, accessEpoch, anchor } = spec.sourceFactRev;
  if (!(isWorksheetProfile(spec.workerProfile) || spec.workerProfile === 'deterministic_compute') ||
      spec.goal !== reviewGoal || spec.autonomyTier !== 1 || spec.expiresAtMs <= Date.now() || !anchor ||
      spec.refs.length || spec.dedupKey !== reviewDedupKey(spec.sourceFactRev)) return null;
  const basis = researchOrder({ settingsId, settingsRevision: spec.settingsRevision, source: { attemptId: id, revision, accessEpoch, questionId: anchor } });
  const source = await readResearchBasis(access.read, basis);
  const material = await openReviewMaterial(access, source, anchor, 'plan');
  if (!material) return null;
  const { retention, opened, evidence } = material;
  const sourceIds = [source.ref.id];
  const attachmentBasis: FactRevisionBasis[] = [];
  if (retention) return { basis, evidence, retention, comparison: null, sourceIds, attachmentBasis };
  for (const item of opened) {
    if (!sourceIds.includes(item.originalId)) sourceIds.push(item.originalId);
    if (!attachmentBasis.some(entry => entry.id === item.basis.id)) attachmentBasis.push(item.basis);
  }
  return { basis, comparison: null, sourceIds, attachmentBasis, retention, evidence };
}

async function readWorksheetSourceRef(access: ReviewAccess, result: ReturnType<typeof researchWorksheet>) {
  for (const reference of result.references ?? []) {
    if (!await readComparison(access, reference)) return null;
  }
  for (const entry of result.attachmentBasis ?? []) {
    const live = await openFact(access.read, entry.id);
    if (!live || !live.purpose.includes(researchPurpose) || !matchesWorkbookAttachmentBasis(live, entry)) return null;
  }
  if ('todoId' in result) return result.source;
  const order = await access.read.fact(result.orderId, { mode: 'following' });
  if (order && !order.purpose.includes(researchPurpose)) return null;
  return researchOrder(order?.value).source;
}

export async function projectWorksheet(
  access: ReviewAccess, id: FactId,
  identify: (id: FactId, rev: number, epoch: string) => Promise<FactId>,
) {
  const fact = await access.read.fact(id, { mode: 'following' });
  if (fact.type !== researchWorksheetType || !fact.purpose.includes(researchPurpose)) return null;
  const result = researchWorksheet(fact.value);
  const ref = await readWorksheetSourceRef(access, result);
  if (!ref) return null;
  const source = await readResearchSource(access.read, ref);
  if (id !== await identify(ref.attemptId, ref.revision, ref.accessEpoch)) return null;
  const material = await openReviewMaterial(access, source, ref.questionId, 'project');
  if (!material) return null;
  const { evidence, retention } = material;
  if (evidence) await access.storage.fact(ref.attemptId, { mode: 'following' });
  const href = retention ? retention.href : `/api/papers/${evidence.paperId}/attempts/${ref.attemptId}/research/${id}/source`;
  return {
    fact,
    worksheet: {
      id, ...result.draft, method: result.method, deliveredAt: result.deliveredAt, tier: 1, cost: result.actualUsdMicros ?? 0,
      ...(result.references && { references: result.references, unit: 'USD_MICROS' }),
      ...('todoId' in result ? { todoId: result.todoId, digest: result.digest } : { orderId: result.orderId }),
      source: { ...ref, href },
    },
    source: evidence && { ...ref, ...evidence },
  };
}
