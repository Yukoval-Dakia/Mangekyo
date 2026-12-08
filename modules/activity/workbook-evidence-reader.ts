import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  createCommandReadContext,
  factId,
  isFactUnavailable,
  type DerivationId,
  type FactId,
  type FactRef,
  type FactSnapshot,
  type Revision,
  type Tick,
} from '@mangekyo/kernel';
import { RequestError } from '@mangekyo/module-capture/views/request';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import type { AssessmentResult, AssessmentRevisionRef } from './views/assessment-values.ts';
import {
  mountedWorkbookItemProcess,
  readActivityHelpEvents,
  readActivitySubmissionBirth,
  readControlledWorkbookHelp,
  readPosttestIssuanceBirth,
  workbookLinkCandidates,
  workbookWitnessesBy,
  type ActivityEvidenceReadScope,
  type ActivityFactReader,
} from './evidence-read.ts';
import { helpAppliesTo, type HelpPresentation, type HelpRef } from './help-exposure-values.ts';
import {
  matchesControlledSubmission,
  posttestIssuance,
  posttestIssuanceType,
  posttestSubmissionType,
  retentionPaperType,
  workbookRetentionTarget,
  workbookVariantItem,
} from './views/retention-posttest.ts';
import { sourceReference, type SourceRefV1 } from './source-values.ts';
import { asReadTx } from './validation.ts';
import { activityHelpProcess } from './views/evidence.ts';
import { projectHelpExposure } from './views/help-exposure.ts';
import { formalItemOutcome } from './views/workbook.ts';
import {
  sameWorkbookJson,
  workbookAttempt,
  workbookAttemptType,
  workbookPaper,
  workbookPaperType,
  type WorkbookAttempt,
  type WorkbookSourceQuestionRef,
} from './views/workbook-values.ts';

type Edge = Parameters<typeof workbookVariantItem>[2][number];
export type OpenedWorkbookEdge = {
  value: Edge;
  opened: readonly (readonly [FactSnapshot, ('pinned' | 'following' | undefined)?])[];
};
export type WorkbookSourceTarget =
  | { readonly kind: 'source'; readonly ref: string | SourceRefV1 }
  | { readonly kind: 'capsule'; readonly basis: NonNullable<HelpPresentation['controlledBasis']> };
export type WorkbookSourceResolver<Tx extends ActivityEvidenceReadScope = ActivityEvidenceReadScope> = (
  tx: Tx,
  read: ActivityFactReader,
  target: WorkbookSourceTarget,
) => Promise<{ content?: unknown }>;
export type WorkbookFormalAssessmentReader<Tx extends ActivityEvidenceReadScope = ActivityEvidenceReadScope> = (
  tx: Tx,
  releaseRef: AssessmentRevisionRef,
  submission: FactSnapshot,
  paper: FactSnapshot,
  cutoff?: Tick,
) => Promise<{ state: string; releaseRef: AssessmentRevisionRef; result?: AssessmentResult } | undefined>;
export type WorkbookEdgeOpener<Tx extends ActivityEvidenceReadScope = ActivityEvidenceReadScope> = (
  tx: Tx,
  id: FactId,
) => Promise<OpenedWorkbookEdge | undefined>;
export type PosttestIssuanceReader<Tx extends ActivityEvidenceReadScope = ActivityEvidenceReadScope> = (
  tx: Tx,
  read: ActivityFactReader,
  id: FactId,
) => Promise<{ fact: FactSnapshot; issuance: ReturnType<typeof posttestIssuance>; tick: Tick }>;

const isReleaseUnavailable = (error: unknown) => isFactUnavailable(error) || error instanceof RequestError;

export async function readWorkbookPosttestIssuance<Tx extends ActivityEvidenceReadScope>(
  tx: Tx,
  read: ActivityFactReader,
  id: FactId,
  readBirth = readPosttestIssuanceBirth,
) {
  const fact = await read.fact(id, { mode: 'following' });
  if (fact.type !== posttestIssuanceType || fact.ref.rev !== 1) throw new RequestError(422, '需要原始后测发放记录。');
  const issuance = posttestIssuance(fact.value);
  const birth = await readBirth(tx, id);
  if (!birth || BigInt(birth.tick) <= BigInt(issuance.effectiveTick)) {
    throw new RequestError(422, '后测缺少预测生效后的发放回执。');
  }
  return { fact, issuance, tick: birth.tick };
}

export async function openRetentionTarget<Tx extends ActivityEvidenceReadScope>(
  tx: Tx,
  read: ActivityFactReader,
  paperId: FactId,
  itemId: string,
  resolveSource: WorkbookSourceResolver<Tx>,
  questionType: string | readonly string[],
) {
  const source = await read.fact(paperId, { mode: 'following' });
  if (source.type !== workbookPaperType && source.type !== retentionPaperType) throw new RequestError(404, '找不到冻结试卷。');
  const paper = workbookPaper(source.value);
  const question = paper.questions.find(q => q.id === itemId);
  const formalScored = paper.assessmentRelease?.items.some(e => e.itemId === itemId && e.criteria.some(c => c.maximum !== null)) ?? false;
  if (!question || (question.kind === 'rubric' && !formalScored) || (question.kind === 'exact' && question.selfCheck)) {
    throw new RequestError(422, '保持预测需要可确定性正式判分的题项。');
  }
  if (question.sourceQuestionRef) {
    const allowed = Array.isArray(questionType) ? questionType : [questionType];
    const sourceType =
      allowed.length === 1
        ? allowed[0]!
        : (await read.fact(factId(question.sourceQuestionRef.id), { mode: 'pinned', rev: question.sourceQuestionRef.rev })).type;
    if (!allowed.includes(sourceType)) throw new RequestError(422, '来源题面与冻结题项不匹配。');
    const resolved = await resolveSource(tx, read, {
      kind: 'source',
      ref: { v: 1, fact: { ...question.sourceQuestionRef, type: sourceType }, anchor: { kind: 'question', itemId: 'question' } },
    });
    if (resolved.content !== question.prompt) throw new RequestError(422, '来源题面与冻结题项不匹配。');
  }
  if (paper.materialId) await resolveSource(tx, read, { kind: 'source', ref: paper.materialId });
  return {
    target: workbookRetentionTarget(paper, { id: paperId, rev: source.ref.rev }, itemId),
    paper,
    question,
    source,
    accessEpoch: source.accessEpoch,
    sealed: source.type === retentionPaperType,
  };
}
export type OpenedRetentionTarget = Awaited<ReturnType<typeof openRetentionTarget>>;

export async function openedItemEdges<Tx extends ActivityEvidenceReadScope>(
  tx: Tx,
  source: WorkbookSourceQuestionRef | undefined,
  cutoff: Tick,
  kinds: readonly ('targets_concept' | 'variant_of')[],
  openEdge: (id: FactId) => Promise<OpenedWorkbookEdge | undefined>,
) {
  if (!source) return [];
  const out: OpenedWorkbookEdge[] = [];
  for (const { id } of await workbookLinkCandidates(tx, knowledgeEdgeType, source, cutoff, kinds)) {
    const edge = await openEdge(id);
    if (edge && (await workbookWitnessesBy(tx, edge.opened.map(([fact]) => fact.ref), cutoff))) out.push(edge);
  }
  return out;
}

export async function readItemEdges<Tx extends ActivityEvidenceReadScope>(
  tx: Tx,
  read: ActivityFactReader,
  source: WorkbookSourceQuestionRef | undefined,
  cutoff: Tick,
  kinds: readonly ('targets_concept' | 'variant_of')[],
  openEdge: (id: FactId) => Promise<OpenedWorkbookEdge | undefined>,
) {
  const opened = await openedItemEdges(tx, source, cutoff, kinds, openEdge);
  for (const edge of opened) {
    for (const [fact, mode] of edge.opened) {
      await read.fact(fact.ref.id, mode === 'following' ? { mode } : { mode: 'pinned', rev: fact.ref.rev });
    }
  }
  return opened.map(edge => edge.value);
}

export const readItemDimensions = async <Tx extends ActivityEvidenceReadScope>(
  tx: Tx,
  read: ActivityFactReader,
  source: WorkbookSourceQuestionRef | undefined,
  cutoff: Tick,
  openEdge: (id: FactId) => Promise<OpenedWorkbookEdge | undefined>,
) => [...new Set((await readItemEdges(tx, read, source, cutoff, ['targets_concept'], openEdge)).map(edge => edge.to.fact.id))].sort();

export const readItemConceptLinks = async <Tx extends ActivityEvidenceReadScope>(
  tx: Tx,
  source: WorkbookSourceQuestionRef | undefined,
  cutoff: Tick,
  openEdge: (id: FactId) => Promise<OpenedWorkbookEdge | undefined>,
) =>
  (await openedItemEdges(tx, source, cutoff, ['targets_concept'], openEdge)).map(({ value, opened }) => ({
    conceptId: value.to.fact.id,
    opened,
  }));

export async function openControlledSubmission<Tx extends ActivityEvidenceReadScope>(
  tx: Tx,
  read: ActivityFactReader,
  attempt: WorkbookAttempt,
  admittedAt: Tick,
  resolveSource: WorkbookSourceResolver<Tx>,
  questionType: string | readonly string[],
  opened?: OpenedRetentionTarget,
  expectedForecast?: DerivationId,
  readIssuance: PosttestIssuanceReader<Tx> = readWorkbookPosttestIssuance,
) {
  const issued = await readIssuance(tx, read, factId(attempt.paperId));
  const root = opened ?? (await openRetentionTarget(tx, read, issued.issuance.paper.id, issued.issuance.itemId, resolveSource, questionType));
  if (!matchesControlledSubmission(attempt, admittedAt, issued, root, expectedForecast)) {
    throw new RequestError(422, '后测交卷与原预测或发放不匹配。');
  }
  return { issued, source: root.source };
}

export async function readWorkbookEvidence<Tx extends ActivityEvidenceReadScope>(
  tx: Tx,
  read: ActivityFactReader,
  purpose: string,
  opened: OpenedRetentionTarget,
  id: FactId,
  resolveSource: WorkbookSourceResolver<Tx>,
  questionType: string | readonly string[],
  readFormalAssessment?: WorkbookFormalAssessmentReader<Tx>,
  expectedForecast?: DerivationId,
  cutoff?: Tick,
  readIssuance: PosttestIssuanceReader<Tx> = readWorkbookPosttestIssuance,
) {
  const { target, paper } = opened;
  const submission = await read.fact(id, { mode: 'following' });
  const controlled = submission.type === posttestSubmissionType;
  if (!controlled && submission.type !== workbookAttemptType) throw new RequestError(422, '需要正式交卷记录。');
  const attempt = workbookAttempt(submission.value);
  const birth = await readActivitySubmissionBirth(tx, submission.ref, submission.type);
  if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt || controlled !== opened.sealed) {
    throw new RequestError(422, '交卷和冻结卷面的题项或判分条件不一致。');
  }
  const release = controlled
    ? await openControlledSubmission(tx, read, attempt, birth.tick, resolveSource, questionType, opened, expectedForecast, readIssuance)
    : undefined;
  let process: ReturnType<typeof activityHelpProcess>;
  if (release) {
    process = await readControlledWorkbookHelp(
      tx,
      read,
      { target, submission: submission.ref, issuanceId: release.issued.fact.ref.id, started: release.issued.tick, cutoff: birth.tick },
      releaseId =>
        readIssuance(tx, read, releaseId).then(
          found => found.fact.ref,
          error => {
            if (!isReleaseUnavailable(error)) throw error;
            return undefined;
          },
        ),
      async (_, p) => {
        if (p.controlledBasis) await resolveSource(tx, read, { kind: 'capsule', basis: p.controlledBasis });
        else {
          const ref = sourceReference(await read.fact(p.content.id, { mode: 'pinned', rev: p.content.rev }), { kind: 'whole' });
          await resolveSource(tx, read, { kind: 'source', ref });
        }
        return true;
      },
      isFactUnavailable,
    );
  } else {
    if (attempt.paperId !== target.paper.id) throw new RequestError(422, '交卷不属于此试卷。');
    if (attempt.gradingVersion !== target.gradingVersion || !sameWorkbookJson(attempt.paper, paper)) {
      throw new RequestError(422, '交卷和冻结卷面的题项或判分条件不一致。');
    }
    const mount = { activityId: target.paper.id, issuance: { id: target.paper.id, rev: 1 as Revision }, item: { itemId: target.itemId } };
    const { events } = await readActivityHelpEvents(
      tx,
      createCommandReadContext(asReadTx(tx), purpose),
      { activities: [target.paper.id], cutoff: birth.tick, mode: 'following' },
      async (fact, value) => {
        if (!helpAppliesTo(value, mount)) return false;
        const ref = sourceReference(await read.fact(value.content.id, { mode: 'following' }), { kind: 'whole' });
        await resolveSource(tx, read, { kind: 'source', ref });
        await read.fact(fact.ref.id, { mode: 'following' });
        return true;
      },
      isFactUnavailable,
    );
    process = activityHelpProcess(
      projectHelpExposure({ submission: { ref: submission.ref, target: mount, cutoff: birth.tick }, events, coverage: null }),
      events,
    );
  }
  const appeal = controlled
    ? undefined
    : await readWorkbookAppealGrade(
        read,
        attempt.paperId,
        submission.ref,
        target.itemId,
        cutoff === undefined ? undefined : ref => workbookWitnessesBy(tx, [ref], cutoff),
      );
  let formal: ReturnType<typeof formalItemOutcome>;
  if (!appeal && !controlled && paper.assessmentRelease && readFormalAssessment) {
    const saved = await readFormalAssessment(tx, paper.assessmentRelease.releaseRef, submission, opened.source, cutoff).catch(error => {
      if (isReleaseUnavailable(error)) return undefined;
      throw error;
    });
    formal = formalItemOutcome(paper, target.itemId, saved);
  }
  const rawResult = attempt.feedback.find(item => item.questionId === target.itemId)?.result;
  const result = appeal
    ? appeal.verdict === 'correct' ? ('correct' as const) : ('incorrect' as const)
    : formal
      ? formal.result
      : rawResult === 'correct' || rawResult === 'incorrect' ? rawResult : ('unknown' as const);
  const scoreNorm = appeal?.score ? appeal.score.earned / appeal.score.maximum : formal?.scoreNorm;
  return {
    observation: {
      submission: { id, rev: submission.ref.rev },
      itemId: target.itemId,
      helpLevel: process.helpLevel,
      admittedAt: birth.tick,
      submittedAt: attempt.submittedAt,
      result,
      exposure: process.exposure,
      ...(scoreNorm === undefined ? {} : { scoreNorm }),
      ...(result === 'incorrect' && formal?.errorStage !== undefined ? { errorStage: formal.errorStage } : {}),
    },
    process,
    issuance: release?.issued,
    recordedAt: birth.recordedAt,
    duration: attempt.effectiveDurationMs,
  };
}

export async function readComparableWorkbookEvidence<Tx extends ActivityEvidenceReadScope>(
  tx: Tx,
  read: ActivityFactReader,
  purpose: string,
  target: OpenedRetentionTarget,
  id: FactId,
  cutoff: Tick,
  resolveSource: WorkbookSourceResolver<Tx>,
  openEdge: (id: FactId) => Promise<OpenedWorkbookEdge | undefined>,
  questionType: string | readonly string[],
  readFormalAssessment?: WorkbookFormalAssessmentReader<Tx>,
  readIssuance: PosttestIssuanceReader<Tx> = readWorkbookPosttestIssuance,
) {
  const fact = await read.fact(id, { mode: 'following' });
  if (fact.type !== workbookAttemptType && fact.type !== posttestSubmissionType) throw new RequestError(422, '需要正式交卷记录。');
  const attempt = workbookAttempt(fact.value);
  const paperId = fact.type === posttestSubmissionType
    ? (await readIssuance(tx, read, factId(attempt.paperId))).issuance.paper.id
    : factId(attempt.paperId);
  if (paperId === target.target.paper.id) {
    const evidence = await readWorkbookEvidence(
      tx, read, purpose, target, id, resolveSource, questionType, readFormalAssessment, undefined, cutoff, readIssuance,
    );
    return { evidence, opened: target, novelty: 'same' as const };
  }
  const edges = await readItemEdges(tx, read, target.question.sourceQuestionRef, cutoff, ['variant_of'], openEdge);
  const match = workbookVariantItem(attempt.paper, target.question.sourceQuestionRef, edges);
  if (!match) throw new RequestError(422, '交卷与预测题项缺少可核对的无剧透变式关系。');
  const opened = await openRetentionTarget(tx, read, paperId, match.id, resolveSource, questionType);
  const evidence = await readWorkbookEvidence(
    tx, read, purpose, opened, id, resolveSource, questionType, readFormalAssessment, undefined, cutoff, readIssuance,
  );
  return { evidence, opened, novelty: 'isomorphic' as const };
}

export async function readPreSubmitIndependence<Tx extends ActivityEvidenceReadScope>(
  tx: Tx,
  purpose: string,
  paper: HelpRef,
  itemId: string,
  submission: FactRef,
  cutoff: Tick,
) {
  const { process } = await mountedWorkbookItemProcess(
    tx, createCommandReadContext(asReadTx(tx), purpose), submission, paper, itemId, cutoff, isFactUnavailable,
  );
  return { independent: process.helpLevel === 'independent', process };
}
