import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  factId, listFactIds, listRevisionProvenance, parseManifest,
  type CriterionObservationV2, type EvidenceEventV1, type FactId, type FactSnapshot, type Revision, type Tick,
} from '@mangekyo/kernel';
import type { QuestionConceptLink } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { eventAttributedKcIds, eventKcOutcome, formalItemCriteriaV2 } from '@mangekyo/module-learner/views/evidence-slice-v2';
import { widenedRevOr } from '@mangekyo/module-learner/views/widened-rev';
import type { FormalAssessmentValue } from './assessment-values.ts';
import {
  factBirthTick, openMountedWorkbookItems, readActivitySubmissionBirth, readControlledWorkbookHelp,
  type ActivityEvidenceReadScope, type ActivityFactReader, type WorkbookItemHelpProcess,
} from './evidence-read.ts';
import { reopenControlledHelpBasis } from './help-exposure-basis.ts';
import { querySlotDerivations } from './learning-attempt-read.ts';
import {
  issuedPosttestPaper, posttestIssuance, posttestIssuanceType, posttestSubmissionType,
  retentionPaperType, workbookRetentionTarget,
} from './retention-posttest.ts';
import {
  asReadTx, catchUnavailable, compareTicks, factRefMeta, isFactUnavailableOrDenied, openFactOrNull, optionalRecord, pushToMap, tryOr,
} from './validation.ts';
import type { ActivityEvidenceObservation } from './evidence.ts';
import { matchingRubricAssessment, sameAssessmentRef } from './workbook-assessment-values.ts';
import { feedbackOf, releaseItemOf } from './workbook-read-helpers.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookFormalAssessmentType,
  workbookPaper, workbookPaperType, workbookRubricAssessment, workbookRubricAssessmentType, type WorkbookAttempt, type WorkbookQuestion,
} from './workbook-values.ts';
import { workbookCorrection, workbookCorrectionType } from './workbook-correction-values.ts';
import { sameWorkbookCorrectionAttempt } from './workbook-correction.ts';

export type ConceptEvidenceRow = {
  readonly conceptId: FactId;
  readonly submission: { readonly id: FactId; readonly rev: Revision; readonly type: string };
  readonly questionId: FactId; readonly questionRev: Revision; readonly itemId?: string;
  readonly occurredAt: string; readonly recordedTick: Tick;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly exposure: 'independent' | 'exposed' | 'unknown';
  readonly helpLevel: ActivityEvidenceObservation['helpLevel'];
  readonly evidenceKind?: 'attempt' | 'correction';
  readonly scoreNorm?: number; readonly errorStage?: EvidenceEventV1['error_stage'];
  readonly criteria?: readonly CriterionObservationV2[];
  readonly basisRefs: readonly { readonly id: FactId; readonly rev: Revision; readonly type: string }[];
};

export function latestReadingEvidence(attempts: readonly ConceptEvidenceRow[], eligible: ReadonlySet<FactId>, asOf: string) {
  const latest = new Map<FactId, ConceptEvidenceRow>();
  for (const row of attempts) {
    if (!eligible.has(row.conceptId) || !row.itemId || row.occurredAt > asOf) continue;
    if (row.exposure !== 'independent' || row.outcome === 'unknown') continue;
    const prev = latest.get(row.conceptId);
    const order = prev && (row.occurredAt.localeCompare(prev.occurredAt) ||
      compareTicks(row.recordedTick, prev.recordedTick) || row.submission.id.localeCompare(prev.submission.id));
    if (order === undefined || order > 0) latest.set(row.conceptId, row);
  }
  return latest;
}

async function verifyPinnedManifestInputs(
  read: ActivityFactReader, rawManifest: unknown, unavailable: (error: unknown) => boolean, exactCount?: number,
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

function feedbackOutcome(attempt: WorkbookAttempt, id: string) {
  const result = feedbackOf(attempt, id)?.result;
  return result === 'correct' || result === 'incorrect' ? result : 'unknown';
}

async function verifiedFormalItems(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader, submission: FactSnapshot,
  release: FormalAssessmentValue['result']['releaseRef'] | undefined, unavailable: (error: unknown) => boolean,
) {
  const query = { mode: 'formal', slotType: workbookFormalAssessmentType, submissionId: submission.ref.id } as const;
  for (const row of await querySlotDerivations(tx, query)) {
    const raw = optionalRecord(row.value);
    if (!raw || ['unknown', 'error', 'failed', 'rejected'].includes(String(raw.kind))) continue;
    const val = (raw.kind === 'value' ? optionalRecord(raw.value) ?? raw : raw) as Partial<FormalAssessmentValue>;
    if (!Array.isArray(val.result?.outcomes) || !sameAssessmentRef(val.result.submissionRef, submission.ref)) continue;
    if (release && !sameAssessmentRef(val.result.releaseRef, release)) continue;
    if (!await verifyPinnedManifestInputs(read, row.manifest, unavailable)) continue;
    const byItem = Map.groupBy(val.result.outcomes, entry => entry.itemId);
    const metadata = Map.groupBy(val.criteria ?? [], c => c.itemId);
    return (id: string, criteria: Parameters<typeof formalItemCriteriaV2>[1]) => {
      const entries = byItem.get(id);
      if (!entries) return;
      const meta = new Map(metadata.get(id)?.map(c => [c.criterionId, c]));
      return formalItemCriteriaV2(entries.map(entry => {
        const c = meta.get(entry.criterionId);
        return {
          criterionId: entry.criterionId, state: entry.state,
          ...(entry.state === 'scored' ? { earned: entry.earned } : {}),
          ...('errorStage' in entry && entry.errorStage !== undefined ? { errorStage: entry.errorStage } : {}),
          ...(c && { maximum: c.maximum, inputs: c.inputs, evaluator: c.evaluator }),
        };
      }), criteria);
    };
  }
  return undefined;
}

export async function readConceptAttemptEvidence(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader, links: readonly QuestionConceptLink[], isUnavailable: (error: unknown) => boolean,
): Promise<{ readonly attempts: readonly ConceptEvidenceRow[]; readonly incompleteConceptIds: ReadonlySet<string> }> {
  const unavailable = (error: unknown) => isFactUnavailableOrDenied(error) || isUnavailable(error);
  const incompleteConceptIds = new Set<string>();
  const linksByQuestion = new Map(
    [...Map.groupBy(links, link => link.questionId)].map(([id, group]) => [id, Map.groupBy(group, link => link.questionRev)]),
  );
  const [submissionIds, correctionIds] = await Promise.all([
    listFactIds(asReadTx(tx), {
      types: links.length ? [posttestSubmissionType, workbookAttemptType] : [workbookAttemptType], order: 'created_desc', limit: 256,
    }),
    listFactIds(asReadTx(tx), { types: [workbookCorrectionType], order: 'created_desc', limit: 256 }),
  ]);
  const correctionsByAttempt = new Map<FactId, { fact: FactSnapshot; data: ReturnType<typeof workbookCorrection> }[]>();
  for (const cid of correctionIds) {
    const corrFact = await openFactOrNull(read, factId(cid), { mode: 'following' }, unavailable);
    if (!corrFact || corrFact.type !== workbookCorrectionType) continue;
    const corrData = tryOr(() => workbookCorrection(corrFact.value));
    if (!corrData || (corrData.verdict !== 'correct' && corrData.verdict !== 'incorrect' && corrData.verdict !== 'partial')) continue;
    pushToMap(correctionsByAttempt, corrData.attempt.id, { fact: corrFact, data: corrData });
  }
  const readItem = openMountedWorkbookItems(tx, read, unavailable);
  const attempts: ConceptEvidenceRow[] = [];
  for (const rawId of submissionIds) {
    const submission = await openFactOrNull(read, factId(rawId), { mode: 'following' }, unavailable);
    if (!submission || (submission.type !== posttestSubmissionType && submission.type !== workbookAttemptType)) continue;
    const attempt = tryOr(() => workbookAttempt(submission.value));
    if (!attempt) continue;
    const matchedQuestions: { question: WorkbookQuestion; matched: QuestionConceptLink[]; directConceptIds: readonly FactId[] }[] = [];
    for (const question of attempt.paper.questions) {
      const hasCritKcs = releaseItemOf(attempt.paper, question.id)?.criteria.some(c => Boolean(c.kcLinks?.length)) ?? false;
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
      const directConceptIds = question.conceptIds ?? [];
      if (matched.length || hasCritKcs || directConceptIds.length) matchedQuestions.push({ question, matched, directConceptIds });
    }
    if (!matchedQuestions.length) continue;
    const markIncomplete = () => matchedQuestions.forEach(({ matched }) => matched.forEach(link => incompleteConceptIds.add(link.conceptId)));
    const birth = await readActivitySubmissionBirth(tx, submission.ref, submission.type);
    if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) {
      if (submission.type === posttestSubmissionType) markIncomplete();
      continue;
    }
    const pushRows = (
      matched: QuestionConceptLink[], process: WorkbookItemHelpProcess, outcome: ConceptEvidenceRow['outcome'],
      extra: Pick<ConceptEvidenceRow, 'itemId' | 'scoreNorm' | 'errorStage' | 'criteria'> & { recordedTick?: Tick },
      ...prefix: ConceptEvidenceRow['basisRefs']
    ) => {
      const { recordedTick = birth.tick, ...detail } = extra;
      const exposure = process.exposure.kind;
      const attributed = eventAttributedKcIds(detail);
      for (const link of matched) {
        const linkOutcome = attributed !== null ? eventKcOutcome(detail, link.conceptId) : outcome;
        if (attributed !== null && linkOutcome === 'unknown') continue;
        attempts.push({
          conceptId: link.conceptId, questionId: link.questionId, questionRev: link.questionRev,
          submission: factRefMeta(submission), occurredAt: attempt.submittedAt, recordedTick, ...detail,
          outcome: linkOutcome, exposure, helpLevel: process.helpLevel, basisRefs: [...prefix, link.edgeRef],
        });
      }
    };
    if (submission.type === posttestSubmissionType) {
      let skipped = false;
      const opened = await catchUnavailable(async () => {
        const issuanceFact = await read.fact(factId(attempt.paperId), { mode: 'following' });
        if (issuanceFact.type !== posttestIssuanceType) { skipped = true; return; }
        const issuance = posttestIssuance(issuanceFact.value);
        const paperFact = await read.fact(issuance.paper.id, { mode: 'following' });
        if (paperFact.type !== retentionPaperType || paperFact.ref.rev !== issuance.paper.rev || paperFact.accessEpoch !== issuance.paperEpoch) return;
        return { issuanceFact, issuance, paperFact, paper: await issuedPosttestPaper(read, issuance) };
      }, unavailable);
      if (!opened) {
        if (!skipped) markIncomplete();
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
        tx, read,
        {
          target: workbookRetentionTarget(paper, { id: paperFact.ref.id, rev: issuance.paper.rev }, issuance.itemId),
          submission: submission.ref, issuanceId: issuanceFact.ref.id, started: issuedBirth, cutoff: birth.tick,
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
      pushRows(matched, process, feedbackOutcome(attempt, question.id), { itemId: question.id },
        factRefMeta(issuanceFact), factRefMeta(paperFact));
      continue;
    }
    const paperFact = await openFactOrNull(read, factId(attempt.paperId), { mode: 'following' }, unavailable);
    if (!paperFact || paperFact.type !== workbookPaperType || !sameWorkbookJson(workbookPaper(paperFact.value), attempt.paper)) continue;
    const paperBirth = await factBirthTick(tx, paperFact.ref.id);
    if (!paperBirth) continue;
    const formal = await verifiedFormalItems(tx, read, submission, attempt.paper.assessmentRelease?.releaseRef, unavailable);
    const questionCorrections = Map.groupBy(correctionsByAttempt.get(submission.ref.id) ?? [], c => c.data.itemId);
    let rubricRows: ReturnType<typeof querySlotDerivations> | undefined;
    for (const { question, matched, directConceptIds } of matchedQuestions) {
      const { process } = await readItem(submission.ref, paperFact.ref, question.id, birth.tick, paperBirth);
      if (process.exposure.kind === 'unknown') continue;
      const releaseCriteria = releaseItemOf(attempt.paper, question.id)?.criteria;
      const appeal = await readWorkbookAppealGrade(read, attempt.paperId, submission.ref, question.id);
      const projected = appeal ? undefined : formal?.(question.id, releaseCriteria);
      const scoreNorm = appeal?.score ? appeal.score.earned / appeal.score.maximum : projected?.scoreNorm;
      const criteria = projected?.criteria;
      let outcome = appeal?.verdict ?? projected?.outcome ?? feedbackOutcome(attempt, question.id);
      if (appeal) {
        const matchedIds = new Set(matched.map(link => link.conceptId));
        for (const link of releaseCriteria?.flatMap(c => c.kcLinks ?? []) ?? []) {
          if (!matchedIds.has(link.kcId)) incompleteConceptIds.add(link.kcId);
        }
      } else if (!projected && outcome === 'unknown' && question.kind === 'rubric') {
        rubricRows ??= querySlotDerivations(tx, {
          mode: 'effective', slotType: workbookRubricAssessmentType, attemptId: submission.ref.id, paperId: attempt.paperId,
        });
        for (const row of await rubricRows) {
          const assessment = tryOr(() => workbookRubricAssessment(row.value));
          if (!assessment || !matchingRubricAssessment(attempt, question, assessment, submission.ref.id)) continue;
          if (!await verifyPinnedManifestInputs(read, row.manifest, unavailable, 2)) continue;
          outcome = assessment.verdict === 'correct' ? 'correct' : 'incorrect';
          break;
        }
      }
      const attributed = criteria?.length ? eventAttributedKcIds({ criteria }) : null;
      if (outcome === 'unknown' && attributed === null) continue;
      const targets = [...matched];
      const authorizedKcIds = new Set<string>(matched.map(link => link.conceptId));
      const ref = question.sourceQuestionRef ?? paperFact.ref;
      for (const kcId of new Set([...(attributed ?? []), ...directConceptIds])) {
        if (authorizedKcIds.has(kcId) || (attributed?.includes(kcId) && eventKcOutcome({ criteria }, kcId) === 'unknown')) continue;
        const fact = await openFactOrNull(read, factId(kcId), { mode: 'following' }, unavailable);
        if (!fact || fact.ref.id !== kcId) continue;
        authorizedKcIds.add(fact.ref.id);
        targets.push({ conceptId: fact.ref.id, questionId: factId(ref.id), questionRev: ref.rev, edgeRef: factRefMeta(fact) });
      }
      const authorizedCriteria = criteria?.flatMap(c => {
        if (!c.kc_links.length) return [c];
        const kept = c.kc_links.filter(link => authorizedKcIds.has(link.kc_id));
        return kept.length ? [{ ...c, kc_links: kept }] : [];
      });
      if (attributed && !eventAttributedKcIds({ criteria: authorizedCriteria })) continue;
      pushRows(
        targets, process, outcome,
        {
          itemId: question.id,
          ...(scoreNorm != null ? { scoreNorm } : {}),
          ...(projected?.errorStage ? { errorStage: projected.errorStage } : {}),
          ...(authorizedCriteria?.length ? { criteria: authorizedCriteria } : {}),
          ...(appeal ? { recordedTick: (await listRevisionProvenance(tx, [appeal.ref]))[0]?.tick ?? birth.tick } : {}),
        },
        factRefMeta(paperFact),
        ...(appeal ? [{ ...appeal.ref, type: 'learner.workbookAppealGrade' }, ...appeal.basisRefs] : []),
      );
      for (const { fact: corrFact, data: corr } of questionCorrections.get(question.id) ?? []) {
        if (!sameWorkbookCorrectionAttempt({ ...corr, id: corrFact.ref.id }, submission)) continue;
        const corrTick = (await factBirthTick(tx, corrFact.ref.id)) ?? birth.tick;
        for (const link of targets) {
          attempts.push({
            conceptId: link.conceptId, questionId: link.questionId, questionRev: link.questionRev,
            submission: factRefMeta(corrFact), itemId: question.id, occurredAt: corr.correctedAt, recordedTick: corrTick,
            outcome: corr.verdict as 'correct' | 'incorrect' | 'partial', exposure: 'exposed', helpLevel: 'solution_seen',
            evidenceKind: 'correction', basisRefs: [factRefMeta(paperFact), factRefMeta(submission), link.edgeRef],
          });
        }
      }
    }
  }
  return { attempts, incompleteConceptIds };
}

export async function countPaperConceptQuestions(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader, unavailable: (error: unknown) => boolean,
): Promise<ReadonlyMap<FactId, ReadonlySet<string>>> {
  const byConcept = new Map<FactId, Set<string>>();
  for (const id of await listFactIds(asReadTx(tx), { types: [workbookPaperType], order: 'created_desc', limit: 256 })) {
    const fact = await openFactOrNull(read, factId(id), { mode: 'following' }, unavailable);
    const paper = fact?.type === workbookPaperType ? tryOr(() => workbookPaper(fact.value)) : undefined;
    if (!paper) continue;
    for (const q of paper.questions) {
      if (!q.conceptIds?.length) continue;
      const qKey = q.sourceQuestionRef?.id ?? `${fact!.ref.id}#${q.id}`;
      for (const cid of q.conceptIds) {
        const set = byConcept.get(cid) ?? byConcept.set(cid, new Set()).get(cid)!;
        set.add(qKey);
      }
    }
  }
  return byConcept;
}

export function mapConceptForecastInputs(
  forecasts: readonly {
    readonly effectiveTick: Tick; readonly observedThrough: Tick; readonly probability: number;
    readonly crossingAt?: string; readonly kcId?: string; readonly paperId: FactId;
    readonly itemId: string; readonly facts: readonly { readonly fact: FactSnapshot }[];
  }[],
  links: readonly QuestionConceptLink[],
) {
  const conceptsByQuestion = new Map<string, FactId[]>();
  for (const link of links) pushToMap(conceptsByQuestion, `${link.questionId}:${link.questionRev}`, link.conceptId);
  return {
    conceptsByQuestion,
    rows: forecasts.map(entry => {
      const paperFact = entry.facts.find(({ fact }) => (fact.type === workbookPaperType || fact.type === retentionPaperType) && fact.ref.id === entry.paperId)?.fact;
      const question = paperFact ? workbookPaper(paperFact.value).questions.find(q => q.id === entry.itemId) : undefined;
      return {
        effectiveTick: entry.effectiveTick, observedThrough: entry.observedThrough, probability: entry.probability,
        ...(entry.crossingAt ? { crossingAt: entry.crossingAt } : {}), ...(entry.kcId ? { kcId: entry.kcId } : {}),
        paperQuestionIds: question?.sourceQuestionRef ? [`${question.sourceQuestionRef.id}:${question.sourceQuestionRef.rev}`] : [],
        basisRefs: entry.facts.map(({ fact }) => factRefMeta(fact)),
      };
    }),
  };
}
