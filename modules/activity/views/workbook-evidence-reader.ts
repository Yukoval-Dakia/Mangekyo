import { countsTowardWorkbookMastery } from './workbook-grading-rules.ts';
import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  createCommandReadContext, factId, isFactUnavailable,
  type DerivationId, type FactId, type FactRef, type FactSnapshot, type Revision, type Tick,
} from '@mangekyo/kernel';
import { WorkbookEvidenceError } from './workbook-read-helpers.ts';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import type { AssessmentResult, AssessmentRevisionRef } from './assessment-values.ts';
import {
  openMountedWorkbookItems, readActivityHelpEvents, verifiedWorkbookBirth,
  readControlledWorkbookHelp, readPosttestIssuanceBirth, workbookLinkCandidates, workbookWitnessesBy,
  type ActivityEvidenceReadScope, type ActivityFactReader,
} from './evidence-read.ts';
import { helpAppliesTo, type HelpPresentation, type HelpRef } from './help-exposure-values.ts';
import {
  matchesControlledSubmission, posttestIssuance, posttestIssuanceType, posttestSubmissionType,
  retentionPaperType, workbookRetentionTarget, workbookVariantItem,
} from './retention-posttest.ts';
import { sourceReference, type SourceRefV1 } from './source-values.ts';
import { asReadTx, catchUnavailable } from './validation.ts';
import { activityHelpProcess } from './evidence.ts';
import { projectHelpExposure } from './help-exposure.ts';
import { formalItemOutcome } from './workbook.ts';
import { feedbackOutcome, questionOf, releaseItemOf } from './workbook-read-helpers.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
  type WorkbookAttempt, type WorkbookSourceQuestionRef,
} from './workbook-values.ts';

type Edge = Parameters<typeof workbookVariantItem>[2][number];
export type OpenedWorkbookEdge = {
  value: Edge; opened: readonly (readonly [FactSnapshot, ('pinned' | 'following' | undefined)?, (true | undefined)?])[];
};
export type WorkbookSourceTarget =
  | { readonly kind: 'source'; readonly ref: string | SourceRefV1 }
  | { readonly kind: 'capsule'; readonly basis: NonNullable<HelpPresentation['controlledBasis']> };
export type WorkbookSourceResolver<Tx extends ActivityEvidenceReadScope = ActivityEvidenceReadScope> = (
  tx: Tx, read: ActivityFactReader, target: WorkbookSourceTarget,
) => Promise<{ content?: unknown }>;
export type WorkbookFormalAssessmentReader<Tx extends ActivityEvidenceReadScope = ActivityEvidenceReadScope> = (
  tx: Tx, releaseRef: AssessmentRevisionRef, submission: FactSnapshot, paper: FactSnapshot, cutoff?: Tick,
) => Promise<{ state: string; releaseRef: AssessmentRevisionRef; result?: AssessmentResult } | undefined>;
export type PosttestIssuanceReader<Tx extends ActivityEvidenceReadScope = ActivityEvidenceReadScope> = (
  tx: Tx, read: ActivityFactReader, id: FactId,
) => Promise<{ fact: FactSnapshot; issuance: ReturnType<typeof posttestIssuance>; tick: Tick }>;

const isReleaseUnavailable = (error: unknown) => isFactUnavailable(error) || error instanceof WorkbookEvidenceError;

export async function readWorkbookPosttestIssuance<Tx extends ActivityEvidenceReadScope>(
  tx: Tx, read: ActivityFactReader, id: FactId, readBirth = readPosttestIssuanceBirth,
) {
  const fact = await read.fact(id, { mode: 'following' });
  if (fact.type !== posttestIssuanceType || fact.ref.rev !== 1) throw new WorkbookEvidenceError('ineligible', '需要原始后测发放记录。');
  const issuance = posttestIssuance(fact.value);
  const birth = await readBirth(tx, id);
  if (!birth || BigInt(birth.tick) <= BigInt(issuance.effectiveTick)) throw new WorkbookEvidenceError('ineligible', '后测缺少预测生效后的发放回执。');
  return { fact, issuance, tick: birth.tick };
}

export async function openRetentionTarget<Tx extends ActivityEvidenceReadScope>(
  tx: Tx, read: ActivityFactReader, paperId: FactId, itemId: string,
  resolveSource: WorkbookSourceResolver<Tx>, questionType: string | readonly string[],
) {
  const source = await read.fact(paperId, { mode: 'following' });
  if (source.type !== workbookPaperType && source.type !== retentionPaperType) throw new WorkbookEvidenceError('missing', '找不到冻结试卷。');
  const paper = workbookPaper(source.value);
  const question = questionOf(paper, itemId);
  const formalScored = releaseItemOf(paper, itemId)?.criteria.some(c => c.maximum !== null) ?? false;
  if (!question || (question.kind === 'rubric' && !formalScored) || (question.kind === 'exact' && question.selfCheck)) {
    throw new WorkbookEvidenceError('ineligible', '保持预测需要可确定性正式判分的题项。');
  }
  if (question.sourceQuestionRef) {
    const allowed = Array.isArray(questionType) ? questionType : [questionType];
    const sourceType = allowed.length === 1
      ? allowed[0]!
      : (await read.fact(factId(question.sourceQuestionRef.id), { mode: 'pinned', rev: question.sourceQuestionRef.rev })).type;
    if (!allowed.includes(sourceType)) throw new WorkbookEvidenceError('ineligible', '来源题面与冻结题项不匹配。');
    const resolved = await resolveSource(tx, read, {
      kind: 'source', ref: { v: 1, fact: { ...question.sourceQuestionRef, type: sourceType }, anchor: { kind: 'question', itemId: 'question' } },
    });
    if (resolved.content !== question.prompt) throw new WorkbookEvidenceError('ineligible', '来源题面与冻结题项不匹配。');
  }
  if (paper.materialId) await resolveSource(tx, read, { kind: 'source', ref: paper.materialId });
  return {
    target: workbookRetentionTarget(paper, { id: paperId, rev: source.ref.rev }, itemId),
    paper, question, source, accessEpoch: source.accessEpoch, sealed: source.type === retentionPaperType,
  };
}
export type OpenedRetentionTarget = Awaited<ReturnType<typeof openRetentionTarget>>;

export async function openedItemEdges<Tx extends ActivityEvidenceReadScope>(
  tx: Tx, source: WorkbookSourceQuestionRef | undefined, cutoff: Tick,
  kinds: readonly ('targets_concept' | 'variant_of')[], openEdge: (id: FactId) => Promise<OpenedWorkbookEdge | undefined>,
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
  tx: Tx, read: ActivityFactReader, source: WorkbookSourceQuestionRef | undefined, cutoff: Tick,
  kinds: readonly ('targets_concept' | 'variant_of')[], openEdge: (id: FactId) => Promise<OpenedWorkbookEdge | undefined>,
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
  tx: Tx, read: ActivityFactReader, source: WorkbookSourceQuestionRef | undefined, cutoff: Tick,
  openEdge: (id: FactId) => Promise<OpenedWorkbookEdge | undefined>,
) => [...new Set((await readItemEdges(tx, read, source, cutoff, ['targets_concept'], openEdge)).map(edge => edge.to.fact.id))].sort();

export const readItemConceptLinks = async <Tx extends ActivityEvidenceReadScope>(
  tx: Tx, source: WorkbookSourceQuestionRef | undefined, cutoff: Tick,
  openEdge: (id: FactId) => Promise<OpenedWorkbookEdge | undefined>,
) => (await openedItemEdges(tx, source, cutoff, ['targets_concept'], openEdge)).map(({ value, opened }) => ({ conceptId: value.to.fact.id, opened }));

export async function openControlledSubmission<Tx extends ActivityEvidenceReadScope>(
  tx: Tx, read: ActivityFactReader, attempt: WorkbookAttempt, admittedAt: Tick,
  resolveSource: WorkbookSourceResolver<Tx>, questionType: string | readonly string[],
  opened?: OpenedRetentionTarget, expectedForecast?: DerivationId,
  readIssuance: PosttestIssuanceReader<Tx> = readWorkbookPosttestIssuance,
) {
  const issued = await readIssuance(tx, read, factId(attempt.paperId));
  const root = opened ?? (await openRetentionTarget(tx, read, issued.issuance.paper.id, issued.issuance.itemId, resolveSource, questionType));
  if (!matchesControlledSubmission(attempt, admittedAt, issued, root, expectedForecast)) {
    throw new WorkbookEvidenceError('ineligible', '后测交卷与原预测或发放不匹配。');
  }
  return { issued, source: root.source };
}

export async function readWorkbookEvidence<Tx extends ActivityEvidenceReadScope>(
  tx: Tx, read: ActivityFactReader, purpose: string, opened: OpenedRetentionTarget, id: FactId,
  resolveSource: WorkbookSourceResolver<Tx>, questionType: string | readonly string[],
  readFormalAssessment?: WorkbookFormalAssessmentReader<Tx>, expectedForecast?: DerivationId,
  cutoff?: Tick, readIssuance: PosttestIssuanceReader<Tx> = readWorkbookPosttestIssuance,
) {
  const { target, paper } = opened;
  const submission = await read.fact(id, { mode: 'following' });
  const controlled = submission.type === posttestSubmissionType;
  if (!controlled && submission.type !== workbookAttemptType) throw new WorkbookEvidenceError('ineligible', '需要正式交卷记录。');
  const attempt = workbookAttempt(submission.value);
  if (!controlled && attempt.focusIds && !attempt.focusIds.includes(target.itemId)) {
    throw new WorkbookEvidenceError('ineligible', '这次局部练习未包含该题位。');
  }
  const birth = await verifiedWorkbookBirth(tx, submission, attempt.submittedAt);
  if (!birth || controlled !== opened.sealed) {
    throw new WorkbookEvidenceError('ineligible', '交卷和冻结卷面的题项或判分条件不一致。');
  }
  const release = controlled
    ? await openControlledSubmission(tx, read, attempt, birth.tick, resolveSource, questionType, opened, expectedForecast, readIssuance)
    : undefined;
  let process: ReturnType<typeof activityHelpProcess>;
  if (release) {
    process = await readControlledWorkbookHelp(
      tx, read,
      { target, submission: submission.ref, issuanceId: release.issued.fact.ref.id, started: release.issued.tick, cutoff: birth.tick },
      releaseId => catchUnavailable(() => readIssuance(tx, read, releaseId).then(found => found.fact.ref), isReleaseUnavailable),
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
    if (attempt.paperId !== target.paper.id) throw new WorkbookEvidenceError('ineligible', '交卷不属于此试卷。');
    if (attempt.gradingVersion !== target.gradingVersion || !sameWorkbookJson(attempt.paper, paper)) {
      throw new WorkbookEvidenceError('ineligible', '交卷和冻结卷面的题项或判分条件不一致。');
    }
    const mount = { activityId: target.paper.id, issuance: { id: target.paper.id, rev: 1 as Revision }, item: { itemId: target.itemId } };
    const { events } = await readActivityHelpEvents(
      tx, createCommandReadContext(asReadTx(tx), purpose),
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
  const item = releaseItemOf(paper, target.itemId);
  const excludesFormative = item?.criteria.some(c => !countsTowardWorkbookMastery(c));
  const appeal = controlled || excludesFormative
    ? undefined
    : await readWorkbookAppealGrade(
        read, attempt.paperId, submission.ref, target.itemId,
        cutoff === undefined ? undefined : ref => workbookWitnessesBy(tx, [ref], cutoff),
      );
  let formal: ReturnType<typeof formalItemOutcome>;
  if (!appeal && !controlled && paper.assessmentRelease && readFormalAssessment) {
    const saved = await catchUnavailable(
      () => readFormalAssessment(tx, paper.assessmentRelease!.releaseRef, submission, opened.source, cutoff),
      isReleaseUnavailable,
    );
    formal = formalItemOutcome(paper, target.itemId, saved);
  }
  const result = appeal
    ? appeal.verdict === 'correct' ? ('correct' as const) : ('incorrect' as const)
    : formal?.result ?? feedbackOutcome(attempt, target.itemId);
  const scoreNorm = appeal?.score ? appeal.score.earned / appeal.score.maximum : formal?.scoreNorm;
  return {
    observation: {
      submission: { id, rev: submission.ref.rev }, itemId: target.itemId, helpLevel: process.helpLevel,
      admittedAt: birth.tick, submittedAt: attempt.submittedAt, result, exposure: process.exposure,
      ...(scoreNorm === undefined ? {} : { scoreNorm }),
      ...((result === 'incorrect' || result === 'partial') && formal?.errorStage !== undefined ? { errorStage: formal.errorStage } : {}),
    },
    process, issuance: release?.issued, recordedAt: birth.recordedAt, duration: attempt.effectiveDurationMs,
  };
}

export async function readComparableWorkbookEvidence<Tx extends ActivityEvidenceReadScope>(
  tx: Tx, read: ActivityFactReader, purpose: string, target: OpenedRetentionTarget, id: FactId, cutoff: Tick,
  resolveSource: WorkbookSourceResolver<Tx>, openEdge: (id: FactId) => Promise<OpenedWorkbookEdge | undefined>,
  questionType: string | readonly string[], readFormalAssessment?: WorkbookFormalAssessmentReader<Tx>,
  readIssuance: PosttestIssuanceReader<Tx> = readWorkbookPosttestIssuance,
) {
  const fact = await read.fact(id, { mode: 'following' });
  if (fact.type !== workbookAttemptType && fact.type !== posttestSubmissionType) throw new WorkbookEvidenceError('ineligible', '需要正式交卷记录。');
  const attempt = workbookAttempt(fact.value);
  const paperId = fact.type === posttestSubmissionType
    ? (await readIssuance(tx, read, factId(attempt.paperId))).issuance.paper.id
    : factId(attempt.paperId);
  const samePaper = paperId === target.target.paper.id;
  let opened = target;
  if (!samePaper) {
    const edges = await readItemEdges(tx, read, target.question.sourceQuestionRef, cutoff, ['variant_of'], openEdge);
    const match = workbookVariantItem(attempt.paper, target.question.sourceQuestionRef, edges);
    if (!match) throw new WorkbookEvidenceError('ineligible', '交卷与预测题项缺少可核对的无剧透变式关系。');
    opened = await openRetentionTarget(tx, read, paperId, match.id, resolveSource, questionType);
  }
  const evidence = await readWorkbookEvidence(
    tx, read, purpose, opened, id, resolveSource, questionType, readFormalAssessment, undefined, cutoff, readIssuance,
  );
  return { evidence, opened, novelty: samePaper ? ('same' as const) : ('isomorphic' as const) };
}

export async function readPreSubmitIndependence<Tx extends ActivityEvidenceReadScope>(
  tx: Tx, purpose: string, paper: HelpRef, itemId: string, submission: FactRef, cutoff: Tick,
) {
  const readItem = openMountedWorkbookItems(tx, createCommandReadContext(asReadTx(tx), purpose));
  const { process } = await readItem(submission, paper, itemId, cutoff);
  return { independent: process.helpLevel === 'independent', process };
}
