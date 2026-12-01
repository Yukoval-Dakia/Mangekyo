import type { FactId, FactRevisionBasis, FactSnapshot, ReadContext } from '@mangekyo/kernel';
import attemptFact from '@mangekyo/module-activity/facts/workbook-attempt';
import {
  matchesWorkbookAttachmentBasis,
  readWorkbookQuestionAttachments,
  type WorkbookAttachmentEvidence,
} from '@mangekyo/module-activity/facts/workbook-attachments';
import { readResearchSource, researchOrderType, researchWorksheetType, researchWorksheet,
  readResearchBasis, researchOrder, researchPurpose, ResearchBasisChanged, isWorksheetProfile,
  retentionReviewPermissionType, type retentionReviewPermission } from './research.ts';

const {type: workbookAttemptType, schema: {parse: workbookAttempt}} = attemptFact;
type ReviewRef = {id:FactId; revision:number; accessEpoch:string; anchor?:string | undefined};
type ReviewSpec = {sourceFactRev: ReviewRef; refs:ReviewRef[]; workerProfile:string; budgetCap:number;
  goal:string; autonomyTier:number; expiresAtMs:number; settingsRevision:number; dedupKey:string};
export type ReviewAccess = {
  read: ReadContext;
  open(id: FactId): Promise<FactSnapshot | null>;
  independent(source: FactSnapshot): Promise<boolean>;
  retention(source: FactSnapshot): Promise<ReturnType<typeof retentionReviewPermission> | null>;
  material(paper: ReturnType<typeof workbookAttempt>['paper']): Promise<boolean>;
};

import { reviewGoal } from './research-triage-policy.ts';
export { reviewGoal } from './research-triage-policy.ts';
export function reviewDedupKey({ id, revision, accessEpoch }: ReviewRef) {
  return 'review-attempt:' + id + ':' + revision + ':' + accessEpoch;
}

export function reviewEvidence(
  data: unknown,
  questionId: string,
  attachments?: readonly WorkbookAttachmentEvidence[],
) {
  const attempt = workbookAttempt(data);
  const index = attempt.paper.questions.findIndex(question => question.id === questionId);
  const question = attempt.paper.questions[index];
  const feedback = attempt.feedback.find(item => item.questionId === questionId);
  if (!question || question.sourceQuestionRef || feedback?.result !== 'incorrect' || !feedback.expected) throw new ResearchBasisChanged('原卷判题已变更。');
  return { paperId: attempt.paperId, paperTitle: attempt.paper.title, submittedAt: attempt.submittedAt,
    questionNumber: index + 1, questionId, prompt: question.prompt, feedback: { ...feedback, expected: feedback.expected },
    ...(attachments?.length ? { attachments } : {}) };
}
export type ReviewEvidence = ReturnType<typeof reviewEvidence>;

export const retentionReviewAnchor = 'retention-posttest';

export function retentionReviewEvidence(permission: ReturnType<typeof retentionReviewPermission>) {
  return { kind: 'retention_posttest_miss' as const, reconciliationKey: permission.key, resultId: permission.resultId,
    forecast: 'correct' as const, observation: 'incorrect' as const, exposure: 'independent' as const,
    href: `/api/retention/${permission.key}` };
}

export async function planReview<T extends ReviewSpec>(access: ReviewAccess, spec: T) {
  const source = await access.open(spec.sourceFactRev.id);
  if (!source) return spec;
  if (source.type === retentionReviewPermissionType) {
    if (spec.sourceFactRev.anchor !== retentionReviewAnchor || !await access.retention(source)) return spec;
    return { ...spec, refs: [], workerProfile: 'heavy_tutor_prep' };
  }
  if (!await access.independent(source)) return spec;
  return { ...spec, refs: [], workerProfile: 'heavy_tutor_prep' };
}

export async function readComparison(access: ReviewAccess, ref: ReviewRef) {
  const source = await access.open(ref.id);
  if (!source || !ref.anchor || !source.purpose.includes('background-research') || source.ref.rev !== ref.revision ||
      source.accessEpoch !== ref.accessEpoch || !await access.independent(source)) return null;
  const attempt = workbookAttempt(source.value);
  const opened = await readWorkbookQuestionAttachments(access.open, attempt, ref.anchor);
  const attachments = opened.map(({ originalId, rev, url, mimeType }) => ({ originalId, rev, url, mimeType }));
  return {
    sourceId: source.ref.id,
    attachmentBasis: opened.map(({ basis }) => basis),
    evidence: reviewEvidence(source.value, ref.anchor, attachments),
  };
}
export async function readEligibleReview(access: ReviewAccess, spec: ReviewSpec, settingsId: FactId) {
  const { id, revision, accessEpoch, anchor } = spec.sourceFactRev;
  const model = isWorksheetProfile(spec.workerProfile) || spec.workerProfile === 'deterministic_compute';
  if (!model || spec.goal !== reviewGoal || spec.autonomyTier !== 1 || spec.expiresAtMs <= Date.now() || !anchor) return null;
  // Comparison-witness refs belonged to the retired paid deep-analysis grant; only clean specs stay eligible.
  if (spec.refs.length) return null;
  if (spec.dedupKey !== reviewDedupKey(spec.sourceFactRev)) return null;
  const basis = researchOrder({ settingsId, settingsRevision: spec.settingsRevision,
    source: { attemptId: id, revision, accessEpoch, questionId: anchor } });
  const read = access.read;
  const source = await readResearchBasis(read, basis);
  const isRetention = source.type === retentionReviewPermissionType;
  const retention = isRetention && anchor === retentionReviewAnchor ? await access.retention(source) : null;
  if (isRetention && !retention) return null;
  const sourceIds = [source.ref.id];
  const attachmentBasis: FactRevisionBasis[] = [];
  if (retention) return { basis, evidence: null, retention: retentionReviewEvidence(retention), comparison: null, sourceIds, attachmentBasis };
  if (source.type !== workbookAttemptType) return null;
  const attempt = workbookAttempt(source.value);
  if (attempt.feedback.find(item => item.result === 'incorrect')?.questionId !== anchor) return null;
  if (!await access.material(attempt.paper)) return null;
  const opened = await readWorkbookQuestionAttachments(access.open, attempt, anchor);
  for (const item of opened) {
    if (!sourceIds.includes(item.originalId)) sourceIds.push(item.originalId);
    if (!attachmentBasis.some(entry => entry.id === item.basis.id)) attachmentBasis.push(item.basis);
  }
  const attachments = opened.map(({ originalId, rev, url, mimeType }) => ({ originalId, rev, url, mimeType }));
  return { basis, comparison: null, sourceIds, attachmentBasis, retention: null, evidence: reviewEvidence(source.value, anchor, attachments) };
}


export async function projectWorksheet(access: ReviewAccess, id: FactId, identify: (id: FactId, rev: number, epoch: string) => Promise<FactId>, openStored: (id: FactId) => Promise<unknown>) {
  const read = access.read;
  const fact = await read.fact(id, { mode: 'following' });
  if (fact.type !== researchWorksheetType || !fact.purpose.includes(researchPurpose)) return null;
  const result = researchWorksheet(fact.value);
  for (const reference of result.references ?? []) if (!await readComparison(access, reference)) return null;
  for (const entry of result.attachmentBasis ?? []) {
    const live = await access.open(entry.id);
    if (!live || !live.purpose.includes(researchPurpose) || !matchesWorkbookAttachmentBasis(live, entry)) return null;
  }
  const order = 'todoId' in result ? null : await read.fact(result.orderId, { mode: 'following' });
  if (order && (order.type !== researchOrderType || !order.purpose.includes(researchPurpose))) return null;
  const ref = 'todoId' in result ? result.source : researchOrder(order?.value).source;
  const source = await readResearchSource(read, ref);
  if (id !== await identify(ref.attemptId, ref.revision, ref.accessEpoch)) return null;
  const retention = source.type === retentionReviewPermissionType && ref.questionId === retentionReviewAnchor
    ? await access.retention(source) : null;
  if (source.type !== workbookAttemptType && !retention) return null;
  const attempt = retention ? null : workbookAttempt(source.value);
  if (attempt && !await access.material(attempt.paper)) return null;
  const opened = attempt ? await readWorkbookQuestionAttachments(access.open, attempt, ref.questionId) : [];
  const attachments = opened.map(({ originalId, rev, url, mimeType }) => ({ originalId, rev, url, mimeType }));
  const evidence = retention ? null : reviewEvidence(source.value, ref.questionId, attachments);
  if (evidence) await openStored(ref.attemptId);
  const href = retention ? `/api/retention/${retention.key}`
    : `/api/papers/${evidence!.paperId}/attempts/${ref.attemptId}/research/${id}/source`;
  return {
    fact,
    worksheet: {
      id, ...result.draft, method: result.method, deliveredAt: result.deliveredAt, tier: 1, cost: result.actualUsdMicros === undefined ? 0 : result.actualUsdMicros,
      ...(result.references && {references:result.references, unit:'USD_MICROS'}),
      ...('todoId' in result ? { todoId: result.todoId, digest: result.digest } : { orderId: result.orderId }),
      source: { ...ref, href },
    },
    source: evidence && { ...ref, ...evidence },
  };
}

type OpenWorksheet = NonNullable<Awaited<ReturnType<typeof projectWorksheet>>>;

export function completedWorksheetEvent(fact: FactSnapshot, worksheet: OpenWorksheet['worksheet'], digest: string,
  todo: {id: string; chainId: string; hopCount: number}) {
  return { event_id: fact.ref.id, kind: 'work_completed', fact_ref: fact.ref.id, fact_rev: fact.ref.rev,
    payload: { todo_id: todo.id, chain_id: todo.chainId, hop_count: todo.hopCount, digest,
      source_fact_id: worksheet.source.attemptId, source_fact_rev: worksheet.source.revision,
      source_access_epoch: worksheet.source.accessEpoch } };
}

export function worksheetInventoryItem(opened: OpenWorksheet, title: string) {
  const { fact, worksheet: { source } } = opened;
  return { inventory_id: fact.ref.id, kind: 'research_worksheet', status: 'ready', usage: 'unknown',
    revision: fact.ref.rev, access_epoch: fact.accessEpoch, title,
    source_fact_id: source.attemptId, source_fact_rev: String(source.revision), source_access_epoch: source.accessEpoch,
    href: opened.source ? `/api/papers/${opened.source.paperId}/attempts/${source.attemptId}/research` : source.href };
}

export function summarizeReviewAttempt(fact: FactSnapshot, attempt: ReturnType<typeof workbookAttempt> | undefined,
  anchor: string | undefined, title: string | undefined) {
  return { id: fact.ref.id, rev: fact.ref.rev, fact_type: fact.type, access_epoch: fact.accessEpoch, retracted_rev: 0,
    purpose: researchPurpose, data: attempt && title !== undefined
      ? { submitted_at: attempt.submittedAt, title,
        first_incorrect_question: anchor ? attempt.paper.questions.findIndex(item => item.id === anchor) + 1 : null }
      : { status: 'missed', observation: 'independent' } };
}
