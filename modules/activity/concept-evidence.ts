import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  factId,
  isFactUnavailable,
  listFactIds,
  listRevisionProvenance,
  parseManifest,
  type CriterionObservationV2,
  type EvidenceEventV1,
  type FactId,
  type FactSnapshot,
  type Revision,
  type Tick,
} from '@mangekyo/kernel';
import type { QuestionConceptLink } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { eventAttributedKcIds, eventKcOutcome, formalItemCriteriaV2 } from '@mangekyo/module-learner/views/evidence-slice-v2';
import { widenedRevOr } from '@mangekyo/module-learner/views/widened-rev';
import type { FormalAssessmentValue } from './views/assessment-values.ts';
import {
  factBirthTick,
  mountedWorkbookItemProcess,
  readActivitySubmissionBirth,
  readControlledWorkbookHelp,
  type ActivityEvidenceReadScope,
  type ActivityFactReader,
  type WorkbookItemHelpProcess,
} from './evidence-read.ts';
import { reopenControlledHelpBasis } from './help-exposure-values.ts';
import { querySlotDerivations } from './learning-attempt-read.ts';
import {
  issuedPosttestPaper,
  posttestIssuance,
  posttestIssuanceType,
  posttestSubmissionType,
  retentionPaperType,
  workbookRetentionTarget,
} from './views/retention-posttest.ts';
import { asReadTx, factRefMeta, isDenialReason, openFactOrNull, optionalRecord, pushToMap, tryOr } from './validation.ts';
import type { ActivityEvidenceObservation } from './views/evidence.ts';
import { matchingRubricAssessment, sameAssessmentRef } from './workbook-assessment-values.ts';
import {
  sameWorkbookJson,
  workbookAttempt,
  workbookAttemptType,
  workbookFormalAssessmentType,
  workbookPaper,
  workbookPaperType,
  workbookRubricAssessment,
  workbookRubricAssessmentType,
  type WorkbookQuestion,
} from './views/workbook-values.ts';

export type ConceptEvidenceRow = {
  readonly conceptId: FactId;
  readonly submission: { readonly id: FactId; readonly rev: Revision; readonly type: string };
  readonly questionId: FactId;
  readonly questionRev: Revision;
  readonly itemId?: string;
  readonly occurredAt: string;
  readonly recordedTick: Tick;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly exposure: 'independent' | 'exposed' | 'unknown';
  readonly helpLevel: ActivityEvidenceObservation['helpLevel'];
  readonly scoreNorm?: number;
  readonly errorStage?: EvidenceEventV1['error_stage'];
  readonly criteria?: readonly CriterionObservationV2[];
  readonly basisRefs: readonly { readonly id: FactId; readonly rev: Revision; readonly type: string }[];
};

async function verifyPinnedManifestInputs(
  read: ActivityFactReader,
  rawManifest: unknown,
  unavailable: (error: unknown) => boolean,
  exactCount?: number,
): Promise<boolean> {
  const manifest = tryOr(() => parseManifest(rawManifest));
  const factInputs = manifest?.inputs.filter((input): input is Extract<typeof input, { kind: 'fact' }> => input.kind === 'fact') ?? [];
  if (!manifest || (exactCount !== undefined ? factInputs.length !== exactCount : !factInputs.length)) return false;
  for (const input of factInputs) {
    const fact = await openFactOrNull(read, input.id, { mode: 'pinned', rev: input.rev as Revision }, unavailable);
    if (!fact || fact.accessEpoch !== input.accessEpoch) return false;
  }
  return true;
}

export async function readConceptAttemptEvidence(
  tx: ActivityEvidenceReadScope,
  read: ActivityFactReader,
  links: readonly QuestionConceptLink[],
  isUnavailable: (error: unknown) => boolean,
): Promise<{ readonly attempts: readonly ConceptEvidenceRow[]; readonly incompleteConceptIds: ReadonlySet<string> }> {
  const unavailable = (error: unknown) =>
    isFactUnavailable(error) ||
    isUnavailable(error) ||
    isDenialReason(error) ||
    (error instanceof Error && error.name === 'FactReadDeniedError');
  const incompleteConceptIds = new Set<string>();
  const linksByQuestion = new Map<FactId, Map<Revision, QuestionConceptLink[]>>();
  for (const link of links) {
    let byRev = linksByQuestion.get(link.questionId);
    if (!byRev) linksByQuestion.set(link.questionId, (byRev = new Map()));
    pushToMap(byRev, link.questionRev, link);
  }
  const submissionIds = await listFactIds(asReadTx(tx), {
    types: links.length ? [posttestSubmissionType, workbookAttemptType] : [workbookAttemptType],
    order: 'created_desc',
    limit: 256,
  });
  const attempts: ConceptEvidenceRow[] = [];
  for (const rawId of submissionIds) {
    const submission = await openFactOrNull(read, factId(rawId), { mode: 'following' }, unavailable);
    if (!submission || (submission.type !== posttestSubmissionType && submission.type !== workbookAttemptType)) continue;
    const attempt = tryOr(() => workbookAttempt(submission.value));
    if (!attempt) continue;
    const matchedQuestions: { question: WorkbookQuestion; matched: QuestionConceptLink[] }[] = [];
    for (const question of attempt.paper.questions) {
      const hasCritKcs =
        attempt.paper.assessmentRelease?.items.find(i => i.itemId === question.id)?.criteria.some(c => Boolean(c.kcLinks?.length)) ?? false;
      const ref = question.sourceQuestionRef;
      const byRev = ref ? linksByQuestion.get(factId(ref.id)) : undefined;
      let matched = ref ? (byRev?.get(ref.rev) ?? []) : [];
      if (ref && byRev && !matched.length) {
        for (const rev of byRev.keys()) {
          if (rev > ref.rev && (await widenedRevOr(read, factId(ref.id), ref.rev, rev, unavailable))) {
            matched = byRev.get(rev)!;
            break;
          }
        }
      }
      if (matched.length || hasCritKcs) matchedQuestions.push({ question, matched });
    }
    if (!matchedQuestions.length) continue;
    const markIncomplete = () =>
      matchedQuestions.forEach(({ matched }) => matched.forEach(link => incompleteConceptIds.add(link.conceptId)));
    const birth = await readActivitySubmissionBirth(tx, submission.ref, submission.type);
    if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) {
      if (submission.type === posttestSubmissionType) markIncomplete();
      continue;
    }
    const pushRows = (
      matched: QuestionConceptLink[],
      process: WorkbookItemHelpProcess,
      outcome: ConceptEvidenceRow['outcome'],
      extra: Pick<ConceptEvidenceRow, 'itemId' | 'scoreNorm' | 'errorStage' | 'criteria'> & { recordedTick?: Tick },
      ...prefix: ConceptEvidenceRow['basisRefs']
    ) => {
      const exposure =
        process.exposure.kind === 'independent' ? 'independent' : process.exposure.kind === 'exposed' ? 'exposed' : 'unknown';
      const attributed = extra.criteria?.length ? eventAttributedKcIds({ criteria: extra.criteria }) : null;
      for (const link of matched) {
        const linkOutcome = attributed !== null ? eventKcOutcome({ criteria: extra.criteria }, link.conceptId) : outcome;
        if (attributed !== null && linkOutcome === 'unknown') continue;
        attempts.push({
          conceptId: link.conceptId,
          questionId: link.questionId,
          questionRev: link.questionRev,
          submission: factRefMeta(submission),
          occurredAt: attempt.submittedAt,
          recordedTick: extra.recordedTick ?? birth.tick,
          outcome: linkOutcome,
          exposure,
          helpLevel: process.helpLevel,
          basisRefs: [...prefix, link.edgeRef],
          ...(extra.itemId !== undefined ? { itemId: extra.itemId } : {}),
          ...(extra.scoreNorm !== undefined ? { scoreNorm: extra.scoreNorm } : {}),
          ...(extra.errorStage !== undefined ? { errorStage: extra.errorStage } : {}),
          ...(extra.criteria?.length ? { criteria: extra.criteria } : {}),
        });
      }
    };
    if (submission.type === posttestSubmissionType) {
      let opened:
        | {
            issuanceFact: FactSnapshot;
            issuance: ReturnType<typeof posttestIssuance>;
            paperFact: FactSnapshot;
            paper: ReturnType<typeof workbookPaper>;
          }
        | undefined;
      try {
        const issuanceFact = await read.fact(factId(attempt.paperId), { mode: 'following' });
        if (issuanceFact.type !== posttestIssuanceType) continue;
        const issuance = posttestIssuance(issuanceFact.value);
        const paperFact = await read.fact(issuance.paper.id, { mode: 'following' });
        if (
          paperFact.type !== retentionPaperType ||
          paperFact.ref.rev !== issuance.paper.rev ||
          paperFact.accessEpoch !== issuance.paperEpoch
        ) {
          markIncomplete();
          continue;
        }
        opened = { issuanceFact, issuance, paperFact, paper: await issuedPosttestPaper(read, issuance) };
      } catch (error) {
        if (!unavailable(error)) throw error;
        markIncomplete();
        continue;
      }
      const { issuanceFact, issuance, paperFact, paper } = opened;
      const targetMatch = matchedQuestions.find(({ question }) => question.id === issuance.itemId);
      if (!targetMatch) continue;
      const { question, matched } = targetMatch;
      const issuedBirth = await factBirthTick(tx, issuanceFact.ref.id);
      if (!issuedBirth) {
        matched.forEach(link => incompleteConceptIds.add(link.conceptId));
        continue;
      }
      const process = await readControlledWorkbookHelp(
        tx,
        read,
        {
          target: workbookRetentionTarget(paper, { id: paperFact.ref.id, rev: issuance.paper.rev }, issuance.itemId),
          submission: submission.ref,
          issuanceId: issuanceFact.ref.id,
          started: issuedBirth,
          cutoff: birth.tick,
        },
        async releaseId => {
          const earlier = await openFactOrNull(read, releaseId, { mode: 'following' }, unavailable);
          return earlier && { id: earlier.ref.id, rev: earlier.ref.rev };
        },
        async (_, presentation) =>
          presentation.controlledBasis
            ? reopenControlledHelpBasis(read, tx.learner, presentation.controlledBasis)
            : (await read.fact(presentation.content.id, { mode: 'pinned', rev: presentation.content.rev }), true),
        unavailable,
      );
      const rawResult = attempt.feedback.find(item => item.questionId === question.id)?.result;
      pushRows(
        matched,
        process,
        rawResult === 'correct' || rawResult === 'incorrect' ? rawResult : 'unknown',
        { itemId: question.id },
        factRefMeta(issuanceFact),
        factRefMeta(paperFact),
      );
      continue;
    }
    const paperFact = await openFactOrNull(read, factId(attempt.paperId), { mode: 'following' }, unavailable);
    if (!paperFact || paperFact.type !== workbookPaperType || !sameWorkbookJson(workbookPaper(paperFact.value), attempt.paper)) continue;
    const paperBirth = await factBirthTick(tx, paperFact.ref.id);
    if (!paperBirth) continue;
    let formal: FormalAssessmentValue | undefined;
    for (const formalRow of await querySlotDerivations(tx, {
      mode: 'formal',
      slotType: workbookFormalAssessmentType,
      submissionId: submission.ref.id,
    })) {
      const raw = optionalRecord(formalRow.value);
      if (raw && ['unknown', 'error', 'failed', 'rejected'].includes(String(raw.kind ?? ''))) continue;
      const val = (raw?.kind === 'value' && optionalRecord(raw.value) ? raw.value : raw) as Partial<FormalAssessmentValue> | null;
      if (
        !val?.result ||
        !Array.isArray(val.result.outcomes) ||
        !sameAssessmentRef(val.result.submissionRef, { id: submission.ref.id, rev: submission.ref.rev }) ||
        (attempt.paper.assessmentRelease?.releaseRef &&
          !sameAssessmentRef(val.result.releaseRef, attempt.paper.assessmentRelease.releaseRef)) ||
        !(await verifyPinnedManifestInputs(read, formalRow.manifest, unavailable))
      )
        continue;
      formal = val as FormalAssessmentValue;
      break;
    }
    for (const { question, matched } of matchedQuestions) {
      const { process } = await mountedWorkbookItemProcess(
        tx,
        read,
        submission.ref,
        { id: paperFact.ref.id, rev: paperFact.ref.rev },
        question.id,
        birth.tick,
        unavailable,
        paperBirth,
      );
      if (process.exposure.kind === 'unknown') continue;
      const releaseCriteria = attempt.paper.assessmentRelease?.items.find(item => item.itemId === question.id)?.criteria;
      const rawResult = attempt.feedback.find(item => item.questionId === question.id)?.result;
      let outcome: ConceptEvidenceRow['outcome'] = rawResult === 'correct' || rawResult === 'incorrect' ? rawResult : 'unknown';
      let scoreNorm: number | undefined;
      let errorStage: EvidenceEventV1['error_stage'] | undefined;
      let criteria: readonly CriterionObservationV2[] | undefined;
      const appeal = await readWorkbookAppealGrade(read, attempt.paperId, submission.ref, question.id);
      const itemOutcomes = appeal ? [] : (formal?.result.outcomes.filter(entry => entry.itemId === question.id) ?? []);
      if (appeal) {
        outcome = appeal.verdict;
        scoreNorm = appeal.score ? appeal.score.earned / appeal.score.maximum : undefined;
        for (const criterion of releaseCriteria ?? []) {
          for (const link of criterion.kcLinks ?? []) {
            if (!matched.some(match => match.conceptId === link.kcId)) incompleteConceptIds.add(link.kcId);
          }
        }
      }
      if (itemOutcomes.length) {
        const critMeta = new Map((formal!.criteria ?? []).filter(c => c.itemId === question.id).map(c => [c.criterionId, c]));
        const projected = formalItemCriteriaV2(
          itemOutcomes.map(entry => {
            const meta = critMeta.get(entry.criterionId);
            return {
              criterionId: entry.criterionId,
              state: entry.state,
              ...(entry.state === 'scored' ? { earned: entry.earned } : {}),
              ...('errorStage' in entry && entry.errorStage !== undefined ? { errorStage: entry.errorStage } : {}),
              ...(meta ? { maximum: meta.maximum, inputs: meta.inputs, evaluator: meta.evaluator } : {}),
            };
          }),
          releaseCriteria,
        );
        outcome = projected.outcome;
        scoreNorm = projected.scoreNorm ?? undefined;
        errorStage = projected.errorStage;
        criteria = projected.criteria.length ? projected.criteria : undefined;
      }
      if (!appeal && outcome === 'unknown' && !itemOutcomes.length && question.kind === 'rubric') {
        for (const row of await querySlotDerivations(tx, {
          mode: 'effective',
          slotType: workbookRubricAssessmentType,
          attemptId: submission.ref.id,
          paperId: attempt.paperId,
        })) {
          const assessment = tryOr(() => workbookRubricAssessment(row.value));
          if (
            !assessment ||
            !matchingRubricAssessment(attempt, question, assessment, submission.ref.id) ||
            !(await verifyPinnedManifestInputs(read, row.manifest, unavailable, 2))
          )
            continue;
          outcome = assessment.verdict === 'correct' ? 'correct' : 'incorrect';
          break;
        }
      }
      const attributed = criteria?.length ? eventAttributedKcIds({ criteria }) : null;
      if (outcome === 'unknown' && attributed === null) continue;
      const targets = [...matched];
      if (attributed) {
        const seen = new Set<string>(matched.map(link => link.conceptId));
        const [qId, qRev] = [
          factId(question.sourceQuestionRef?.id ?? paperFact.ref.id),
          question.sourceQuestionRef?.rev ?? paperFact.ref.rev,
        ];
        for (const kcId of attributed) {
          if (seen.has(kcId) || eventKcOutcome({ criteria }, kcId) === 'unknown') continue;
          const conceptFact = await openFactOrNull(read, factId(kcId), { mode: 'following' }, unavailable);
          if (conceptFact)
            targets.push({ conceptId: conceptFact.ref.id, questionId: qId, questionRev: qRev, edgeRef: factRefMeta(conceptFact) });
        }
      }
      const authorizedKcIds = new Set<string>(targets.map(link => link.conceptId));
      const authorizedCriteria = criteria?.flatMap(c => {
        if (!c.kc_links.length) return [c];
        const kept = c.kc_links.filter(link => authorizedKcIds.has(link.kc_id));
        return kept.length ? [{ ...c, kc_links: kept }] : [];
      });
      if (attributed && !eventAttributedKcIds({ criteria: authorizedCriteria })) continue;
      pushRows(
        targets,
        process,
        outcome,
        {
          itemId: question.id,
          ...(scoreNorm !== undefined ? { scoreNorm } : {}),
          ...(errorStage !== undefined ? { errorStage } : {}),
          ...(authorizedCriteria?.length ? { criteria: authorizedCriteria } : {}),
          ...(appeal ? { recordedTick: (await listRevisionProvenance(tx, [appeal.ref]))[0]?.tick ?? birth.tick } : {}),
        },
        factRefMeta(paperFact),
        ...(appeal ? [{ ...appeal.ref, type: 'learner.workbookAppealGrade' }, ...appeal.basisRefs] : []),
      );
    }
  }
  return { attempts, incompleteConceptIds };
}

export function mapConceptForecastInputs(
  forecasts: readonly {
    readonly effectiveTick: Tick;
    readonly observedThrough: Tick;
    readonly probability: number;
    readonly crossingAt?: string;
    readonly kcId?: string;
    readonly paperId: FactId;
    readonly itemId: string;
    readonly facts: readonly { readonly fact: FactSnapshot }[];
  }[],
  links: readonly QuestionConceptLink[],
) {
  const conceptsByQuestion = new Map<string, FactId[]>();
  for (const link of links) pushToMap(conceptsByQuestion, `${link.questionId}:${link.questionRev}`, link.conceptId);
  return {
    conceptsByQuestion,
    rows: forecasts.map(entry => {
      const paperFact = entry.facts.find(
        ({ fact }) => (fact.type === workbookPaperType || fact.type === retentionPaperType) && fact.ref.id === entry.paperId,
      )?.fact;
      const question = paperFact ? workbookPaper(paperFact.value).questions.find(q => q.id === entry.itemId) : undefined;
      return {
        effectiveTick: entry.effectiveTick,
        observedThrough: entry.observedThrough,
        probability: entry.probability,
        ...(entry.crossingAt ? { crossingAt: entry.crossingAt } : {}),
        ...(entry.kcId ? { kcId: entry.kcId } : {}),
        paperQuestionIds: question?.sourceQuestionRef ? [`${question.sourceQuestionRef.id}:${question.sourceQuestionRef.rev}`] : [],
        basisRefs: entry.facts.map(({ fact }) => factRefMeta(fact)),
      };
    }),
  };
}
