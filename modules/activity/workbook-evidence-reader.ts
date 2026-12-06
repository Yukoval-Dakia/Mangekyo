import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  factId,
  type DerivationId,
  type FactId,
  type FactRef,
  type FactSnapshot,
  type ReadContext,
  type Revision,
  type Tick,
} from '@mangekyo/kernel';
import type { AssessmentResult, AssessmentRevisionRef } from './views/assessment-values.ts';
import {
  mountedWorkbookItemProcess,
  readActivityHelpEvents,
  readActivitySubmissionBirth,
  readControlledWorkbookHelp,
  workbookLinkCandidates,
  workbookWitnessesBy,
  type ActivityEvidenceReadScope,
  type ActivityFactReader,
} from './evidence-read.ts';
import { helpAppliesTo, type HelpPresentation, type HelpRef } from './help-exposure-values.ts';
import {
  matchesControlledSubmission,
  posttestIssuance,
  posttestSubmissionType,
  retentionPaperType,
  workbookRetentionTarget,
  workbookVariantItem,
} from './views/retention-posttest.ts';
import { sourceReference, type SourceRefV1 } from './source-values.ts';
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
type OpenedEdge = { value: Edge; opened: readonly (readonly [FactSnapshot, ('pinned' | 'following' | undefined)?])[] };

export function workbookEvidenceReader<Tx extends ActivityEvidenceReadScope>({
  trackSource,
  reopenCapsule,
  openEdge,
  readPosttestIssuance,
  readFormalAssessment,
  createRead,
  unavailable,
  unavailableRelease,
  reject,
  edgeType,
  questionType,
}: {
  trackSource(tx: Tx, read: ActivityFactReader, ref: string | SourceRefV1): Promise<{ content: unknown }>;
  reopenCapsule(tx: Tx, read: ActivityFactReader, basis: NonNullable<HelpPresentation['controlledBasis']>): Promise<void>;
  openEdge(tx: Tx, id: FactId): Promise<OpenedEdge | undefined>;
  readPosttestIssuance(
    tx: Tx,
    read: ActivityFactReader,
    id: FactId,
  ): Promise<{ fact: FactSnapshot; issuance: ReturnType<typeof posttestIssuance>; tick: Tick }>;
  readFormalAssessment?(
    tx: Tx,
    releaseRef: AssessmentRevisionRef,
    submission: FactSnapshot,
    paper: FactSnapshot,
    cutoff?: Tick,
  ): Promise<{ state: string; releaseRef: AssessmentRevisionRef; result?: AssessmentResult } | undefined>;
  createRead(tx: Tx): ReadContext;
  unavailable(error: unknown): boolean;
  unavailableRelease(error: unknown): boolean;
  reject(status: number, message: string): Error;
  edgeType: string;
  questionType: string | readonly string[];
}) {
  async function openRetentionTarget(tx: Tx, read: ActivityFactReader, paperId: FactId, itemId: string) {
    const source = await read.fact(paperId, { mode: 'following' });
    if (source.type !== workbookPaperType && source.type !== retentionPaperType) throw reject(404, '找不到冻结试卷。');
    const paper = workbookPaper(source.value);
    const question = paper.questions.find(q => q.id === itemId);
    const formalScored = paper.assessmentRelease?.items.some(e => e.itemId === itemId && e.criteria.some(c => c.maximum !== null)) ?? false;
    if (!question || (question.kind === 'rubric' && !formalScored) || (question.kind === 'exact' && question.selfCheck))
      throw reject(422, '保持预测需要可确定性正式判分的题项。');
    if (question.sourceQuestionRef) {
      const allowed = Array.isArray(questionType) ? questionType : [questionType];
      const sourceType =
        allowed.length === 1
          ? allowed[0]!
          : (await read.fact(factId(question.sourceQuestionRef.id), { mode: 'pinned', rev: question.sourceQuestionRef.rev })).type;
      if (!allowed.includes(sourceType)) throw reject(422, '来源题面与冻结题项不匹配。');
      const resolved = await trackSource(tx, read, {
        v: 1,
        fact: { ...question.sourceQuestionRef, type: sourceType },
        anchor: { kind: 'question', itemId: 'question' },
      });
      if (resolved.content !== question.prompt) throw reject(422, '来源题面与冻结题项不匹配。');
    }
    if (paper.materialId) await trackSource(tx, read, paper.materialId);
    return {
      target: workbookRetentionTarget(paper, { id: paperId, rev: source.ref.rev }, itemId),
      paper,
      question,
      source,
      accessEpoch: source.accessEpoch,
      sealed: source.type === retentionPaperType,
    };
  }

  async function openedItemEdges(
    tx: Tx,
    source: WorkbookSourceQuestionRef | undefined,
    cutoff: Tick,
    kinds: readonly ('targets_concept' | 'variant_of')[],
    open = (id: FactId) => openEdge(tx, id),
  ) {
    if (!source) return [];
    const out: OpenedEdge[] = [];
    for (const { id } of await workbookLinkCandidates(tx, edgeType, source, cutoff, kinds)) {
      const edge = await open(id);
      if (
        edge &&
        (await workbookWitnessesBy(
          tx,
          edge.opened.map(([fact]) => fact.ref),
          cutoff,
        ))
      )
        out.push(edge);
    }
    return out;
  }

  async function readItemEdges(
    tx: Tx,
    read: ActivityFactReader,
    source: WorkbookSourceQuestionRef | undefined,
    cutoff: Tick,
    kinds: readonly ('targets_concept' | 'variant_of')[],
    open?: (id: FactId) => ReturnType<typeof openEdge>,
  ) {
    const opened = await openedItemEdges(tx, source, cutoff, kinds, open);
    for (const edge of opened) {
      for (const [fact, mode] of edge.opened)
        await read.fact(fact.ref.id, mode === 'following' ? { mode } : { mode: 'pinned', rev: fact.ref.rev });
    }
    return opened.map(edge => edge.value);
  }

  const readItemDimensions = async (
    tx: Tx,
    read: ActivityFactReader,
    source: WorkbookSourceQuestionRef | undefined,
    cutoff: Tick,
    open?: (id: FactId) => ReturnType<typeof openEdge>,
  ) => [...new Set((await readItemEdges(tx, read, source, cutoff, ['targets_concept'], open)).map(edge => edge.to.fact.id))].sort();
  const readItemConceptLinks = async (
    tx: Tx,
    source: WorkbookSourceQuestionRef | undefined,
    cutoff: Tick,
    open: (id: FactId) => ReturnType<typeof openEdge>,
  ) =>
    (await openedItemEdges(tx, source, cutoff, ['targets_concept'], open)).map(({ value, opened }) => ({
      conceptId: value.to.fact.id,
      opened,
    }));

  async function openControlledSubmission(
    tx: Tx,
    read: ActivityFactReader,
    attempt: WorkbookAttempt,
    admittedAt: Tick,
    opened?: Awaited<ReturnType<typeof openRetentionTarget>>,
    expectedForecast?: DerivationId,
  ) {
    const issued = await readPosttestIssuance(tx, read, factId(attempt.paperId));
    const root = opened ?? (await openRetentionTarget(tx, read, issued.issuance.paper.id, issued.issuance.itemId));
    if (!matchesControlledSubmission(attempt, admittedAt, issued, root, expectedForecast))
      throw reject(422, '后测交卷与原预测或发放不匹配。');
    return { issued, source: root.source };
  }

  async function readWorkbookEvidence(
    tx: Tx,
    read: ActivityFactReader,
    opened: Awaited<ReturnType<typeof openRetentionTarget>>,
    id: FactId,
    expectedForecast?: DerivationId,
    cutoff?: Tick,
  ) {
    const { target, paper } = opened;
    const submission = await read.fact(id, { mode: 'following' });
    const controlled = submission.type === posttestSubmissionType;
    if (!controlled && submission.type !== workbookAttemptType) throw reject(422, '需要正式交卷记录。');
    const attempt = workbookAttempt(submission.value);
    const birth = await readActivitySubmissionBirth(tx, submission.ref, submission.type);
    if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt || controlled !== opened.sealed)
      throw reject(422, '交卷和冻结卷面的题项或判分条件不一致。');
    const release = controlled ? await openControlledSubmission(tx, read, attempt, birth.tick, opened, expectedForecast) : undefined;
    let process: ReturnType<typeof activityHelpProcess>;
    if (release) {
      process = await readControlledWorkbookHelp(
        tx,
        read,
        { target, submission: submission.ref, issuanceId: release.issued.fact.ref.id, started: release.issued.tick, cutoff: birth.tick },
        releaseId =>
          readPosttestIssuance(tx, read, releaseId).then(
            found => found.fact.ref,
            error => {
              if (!unavailableRelease(error)) throw error;
              return undefined;
            },
          ),
        async (_, p) => {
          if (p.controlledBasis) await reopenCapsule(tx, read, p.controlledBasis);
          else
            await trackSource(
              tx,
              read,
              sourceReference(await read.fact(p.content.id, { mode: 'pinned', rev: p.content.rev }), { kind: 'whole' }),
            );
          return true;
        },
        unavailable,
      );
    } else {
      if (attempt.paperId !== target.paper.id) throw reject(422, '交卷不属于此试卷。');
      if (attempt.gradingVersion !== target.gradingVersion || !sameWorkbookJson(attempt.paper, paper))
        throw reject(422, '交卷和冻结卷面的题项或判分条件不一致。');
      const mount = { activityId: target.paper.id, issuance: { id: target.paper.id, rev: 1 as Revision }, item: { itemId: target.itemId } };
      const { events } = await readActivityHelpEvents(
        tx,
        createRead(tx),
        { activities: [target.paper.id], cutoff: birth.tick, mode: 'following' },
        async (fact, value) => {
          if (!helpAppliesTo(value, mount)) return false;
          await trackSource(tx, read, sourceReference(await read.fact(value.content.id, { mode: 'following' }), { kind: 'whole' }));
          await read.fact(fact.ref.id, { mode: 'following' });
          return true;
        },
        unavailable,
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
        if (unavailable(error) || unavailableRelease(error)) return undefined;
        throw error;
      });
      formal = formalItemOutcome(paper, target.itemId, saved);
    }
    const rawResult = attempt.feedback.find(item => item.questionId === target.itemId)?.result;
    const result = appeal
      ? appeal.verdict === 'correct'
        ? ('correct' as const)
        : ('incorrect' as const)
      : formal
        ? formal.result
        : rawResult === 'correct' || rawResult === 'incorrect'
          ? rawResult
          : ('unknown' as const);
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

  async function readComparableWorkbookEvidence(
    tx: Tx,
    read: ActivityFactReader,
    target: Awaited<ReturnType<typeof openRetentionTarget>>,
    id: FactId,
    cutoff: Tick,
  ) {
    const fact = await read.fact(id, { mode: 'following' });
    if (fact.type !== workbookAttemptType && fact.type !== posttestSubmissionType) throw reject(422, '需要正式交卷记录。');
    const attempt = workbookAttempt(fact.value);
    const paperId =
      fact.type === posttestSubmissionType
        ? (await readPosttestIssuance(tx, read, factId(attempt.paperId))).issuance.paper.id
        : factId(attempt.paperId);
    if (paperId === target.target.paper.id)
      return { evidence: await readWorkbookEvidence(tx, read, target, id, undefined, cutoff), opened: target, novelty: 'same' as const };
    const match = workbookVariantItem(
      attempt.paper,
      target.question.sourceQuestionRef,
      await readItemEdges(tx, read, target.question.sourceQuestionRef, cutoff, ['variant_of']),
    );
    if (!match) throw reject(422, '交卷与预测题项缺少可核对的无剧透变式关系。');
    const opened = await openRetentionTarget(tx, read, paperId, match.id);
    return { evidence: await readWorkbookEvidence(tx, read, opened, id, undefined, cutoff), opened, novelty: 'isomorphic' as const };
  }

  return {
    openRetentionTarget,
    openControlledSubmission,
    readWorkbookObservation: async (
      tx: Tx,
      read: ActivityFactReader,
      opened: Awaited<ReturnType<typeof openRetentionTarget>>,
      id: FactId,
      expectedForecast?: DerivationId,
    ) => (await readWorkbookEvidence(tx, read, opened, id, expectedForecast)).observation,
    readWorkbookEvidence,
    readComparableWorkbookEvidence,
    readItemDimensions,
    readItemConceptLinks,
    readPreSubmitIndependence: async (tx: Tx, paper: HelpRef, itemId: string, submission: FactRef, cutoff: Tick) => {
      const { process } = await mountedWorkbookItemProcess(tx, createRead(tx), submission, paper, itemId, cutoff, unavailable);
      return { independent: process.helpLevel === 'independent', process };
    },
  };
}
