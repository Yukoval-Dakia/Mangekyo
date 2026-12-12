import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  factId, listFactIds, listRevisionProvenance, parseManifest,
  type CriterionObservationV2, type EvidenceEventV1, type FactId, type FactSnapshot, type Revision, type Tick,
} from '@mangekyo/kernel';
import type { QuestionConceptLink } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { indexLinksByQuestionRev } from '@mangekyo/module-learner/views/diagnosis-slice';
import { eventAttributedKcIds, eventKcOutcome, formalItemCriteriaV2 } from '@mangekyo/module-learner/views/evidence-slice-v2';
import { extractConceptForecastSignals } from '@mangekyo/module-learner/views/knowledge-mastery';
import { masteryCrossing } from '@mangekyo/module-learner/views/mastery';
import type { RetentionForecast } from '@mangekyo/module-learner/views/retention';
import { widenedRevOr } from '@mangekyo/module-learner/views/widened-rev';
import type { FormalAssessmentValue } from './assessment-values.ts';
import {
  factBirthTick, openMountedWorkbookItems, readControlledWorkbookHelp, verifiedWorkbookBirth,
  type ActivityEvidenceReadScope, type ActivityFactReader,
} from './evidence-read.ts';
import { reopenControlledHelpBasis } from './help-exposure-basis.ts';
import { querySlotDerivations } from './learning-attempt-read.ts';
import {
  issuedPosttestPaper, posttestIssuance, posttestIssuanceType, posttestSubmissionType,
  retentionPaperType, workbookRetentionTarget,
} from './retention-posttest.ts';
import {
  asReadTx, catchUnavailable, compareTicks, factRefMeta, isFactUnavailableOrDenied, memoAsync, openFactOrNull,
  optionalRecord, pushToMap, tryOr,
} from './validation.ts';
import type { ActivityEvidenceObservation } from './evidence.ts';
import { matchingRubricAssessment, sameAssessmentRef } from './workbook-assessment-values.ts';
import { feedbackOutcome, questionOf, releaseItemOf } from './workbook-read-helpers.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookFormalAssessmentType,
  workbookPaper, workbookPaperType, workbookRubricAssessment, workbookRubricAssessmentType, type WorkbookQuestion,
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
  const factInputs = manifest?.inputs.filter(input => input.kind === 'fact') ?? [];
  if (!manifest || (exactCount !== undefined ? factInputs.length !== exactCount : !factInputs.length)) return false;
  for (const input of factInputs) {
    const fact = await openFactOrNull(read, input.id, { mode: 'pinned', rev: input.rev as Revision }, unavailable);
    if (!fact || fact.accessEpoch !== input.accessEpoch) return false;
  }
  return true;
}

export function matchConceptLinks(
  read: ActivityFactReader, links: readonly QuestionConceptLink[], unavailable: (error: unknown) => boolean,
) {
  const byQuestion = indexLinksByQuestionRev(links);
  return async (ref: WorkbookQuestion['sourceQuestionRef'], widened: 'first' | 'all' = 'first') => {
    const byRev = ref && byQuestion.get(ref.id);
    if (!ref || !byRev) return [];
    const exact = byRev.get(ref.rev);
    if (exact) return exact;
    // 证据只归属一组，诊断收集所有可核对的后续版本。每次匹配都重验授权链。
    const matches: QuestionConceptLink[] = [];
    for (const [rev, group] of byRev) {
      if (rev <= ref.rev || !await widenedRevOr(read, factId(ref.id), ref.rev, rev, unavailable)) continue;
      if (widened === 'first') return group;
      matches.push(...group);
    }
    return matches;
  };
}

function appendEvidence(
  rows: ConceptEvidenceRow[], links: readonly QuestionConceptLink[],
  row: Omit<ConceptEvidenceRow, 'conceptId' | 'questionId' | 'questionRev'>,
) {
  const attributed = eventAttributedKcIds(row);
  for (const { conceptId, questionId, questionRev, edgeRef } of links) {
    const outcome = attributed ? eventKcOutcome(row, conceptId) : row.outcome;
    if (attributed && outcome === 'unknown') continue;
    rows.push({ conceptId, questionId, questionRev, ...row, outcome, basisRefs: [...row.basisRefs, edgeRef] });
  }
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

async function authorizeConceptTargets(
  following: (id: string) => Promise<FactSnapshot | undefined>, matched: QuestionConceptLink[], question: WorkbookQuestion,
  paper: FactSnapshot['ref'], outcome: ConceptEvidenceRow['outcome'], criteria: ConceptEvidenceRow['criteria'],
) {
  const attributed = eventAttributedKcIds({ criteria });
  if (outcome === 'unknown' && !attributed) return;
  const targets = [...matched];
  const authorizedKcIds = new Set<string>(matched.map(link => link.conceptId));
  const ref = question.sourceQuestionRef ?? paper;
  for (const kcId of new Set([...(attributed ?? []), ...(question.conceptIds ?? [])])) {
    if (authorizedKcIds.has(kcId) || (attributed?.includes(kcId) && eventKcOutcome({ criteria }, kcId) === 'unknown')) continue;
    const fact = await following(kcId);
    if (!fact || fact.ref.id !== kcId) continue;
    authorizedKcIds.add(fact.ref.id);
    targets.push({ conceptId: fact.ref.id, questionId: factId(ref.id), questionRev: ref.rev, edgeRef: factRefMeta(fact) });
  }
  const authorizedCriteria = criteria?.flatMap(c => {
    if (!c.kc_links.length) return [c];
    const kept = c.kc_links.filter(link => authorizedKcIds.has(link.kc_id));
    return kept.length ? [{ ...c, kc_links: kept }] : [];
  });
  if (attributed && !eventAttributedKcIds({ criteria: authorizedCriteria })) return;
  return { targets, authorizedCriteria };
}

export async function readConceptAttemptEvidence(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader, links: readonly QuestionConceptLink[], isUnavailable: (error: unknown) => boolean,
): Promise<{ readonly attempts: readonly ConceptEvidenceRow[]; readonly incompleteConceptIds: ReadonlySet<string> }> {
  const unavailable = (error: unknown) => isFactUnavailableOrDenied(error) || isUnavailable(error);
  const incompleteConceptIds = new Set<string>();
  const match = matchConceptLinks(read, links, unavailable);
  const following = (id: string) => openFactOrNull(read, factId(id), { mode: 'following' }, unavailable);
  const paperTick = memoAsync((id: FactId) => factBirthTick(tx, id));
  const [submissionIds, correctionIds] = await Promise.all([
    listFactIds(asReadTx(tx), {
      types: links.length ? [posttestSubmissionType, workbookAttemptType] : [workbookAttemptType], order: 'created_desc', limit: 256,
    }),
    listFactIds(asReadTx(tx), { types: [workbookCorrectionType], order: 'created_desc', limit: 256 }),
  ]);
  const corrections = [];
  for (const cid of correctionIds) {
    const corrFact = await following(cid);
    if (!corrFact || corrFact.type !== workbookCorrectionType) continue;
    const corrData = tryOr(() => workbookCorrection(corrFact.value));
    if (!corrData || (corrData.verdict !== 'correct' && corrData.verdict !== 'incorrect' && corrData.verdict !== 'partial')) continue;
    corrections.push({ fact: corrFact, data: { ...corrData, id: corrFact.ref.id, verdict: corrData.verdict } });
  }
  const correctionsByAttempt = Map.groupBy(corrections, c => c.data.attempt.id);
  const readItem = openMountedWorkbookItems(tx, read, unavailable);
  const attempts: ConceptEvidenceRow[] = [];
  for (const rawId of submissionIds) {
    const submission = await following(rawId);
    if (!submission || (submission.type !== posttestSubmissionType && submission.type !== workbookAttemptType)) continue;
    const attempt = tryOr(() => workbookAttempt(submission.value));
    if (!attempt) continue;
    const matchedQuestions = [];
    for (const question of attempt.paper.questions) {
      const matched = await match(question.sourceQuestionRef);
      const releaseCriteria = releaseItemOf(attempt.paper, question.id)?.criteria;
      if (matched.length || question.conceptIds?.length || releaseCriteria?.some(c => c.kcLinks?.length)) {
        matchedQuestions.push({ question, matched, releaseCriteria });
      }
    }
    if (!matchedQuestions.length) continue;
    const birth = await verifiedWorkbookBirth(tx, submission, attempt.submittedAt);
    const markIncomplete = (items: { matched: QuestionConceptLink[] }[]) => {
      for (const { matched } of items) for (const link of matched) incompleteConceptIds.add(link.conceptId);
    };
    if (!birth) {
      if (submission.type === posttestSubmissionType) markIncomplete(matchedQuestions);
      continue;
    }
    const original = { submission: factRefMeta(submission), occurredAt: attempt.submittedAt, recordedTick: birth.tick };
    if (submission.type === posttestSubmissionType) {
      const opened = await catchUnavailable(async () => {
        const issuanceFact = await read.fact(factId(attempt.paperId), { mode: 'following' });
        if (issuanceFact.type !== posttestIssuanceType) return null;
        const issuance = posttestIssuance(issuanceFact.value);
        const paperFact = await read.fact(issuance.paper.id, { mode: 'following' });
        if (paperFact.type !== retentionPaperType || paperFact.ref.rev !== issuance.paper.rev ||
            paperFact.accessEpoch !== issuance.paperEpoch) return;
        return { issuanceFact, issuance, paperFact, paper: await issuedPosttestPaper(read, issuance) };
      }, unavailable);
      if (!opened) {
        if (opened === undefined) markIncomplete(matchedQuestions);
        continue;
      }
      const { issuanceFact, issuance, paperFact, paper } = opened;
      const targetMatch = matchedQuestions.find(({ question }) => question.id === issuance.itemId);
      if (!targetMatch) continue;
      const { question, matched } = targetMatch;
      const issuedBirth = await factBirthTick(tx, issuanceFact.ref.id);
      if (!issuedBirth) {
        markIncomplete([targetMatch]);
        continue;
      }
      const process = await readControlledWorkbookHelp(
        tx, read,
        {
          target: workbookRetentionTarget(paper, { id: paperFact.ref.id, rev: issuance.paper.rev }, issuance.itemId),
          submission: submission.ref, issuanceId: issuanceFact.ref.id, started: issuedBirth, cutoff: birth.tick,
        },
        async releaseId => (await following(releaseId))?.ref,
        async (_, presentation) =>
          presentation.controlledBasis
            ? reopenControlledHelpBasis(read, tx.learner, presentation.controlledBasis)
            : (await read.fact(presentation.content.id, { mode: 'pinned', rev: presentation.content.rev }), true),
        unavailable,
      );
      appendEvidence(attempts, matched, {
        ...original, itemId: question.id, outcome: feedbackOutcome(attempt, question.id),
        exposure: process.exposure.kind, helpLevel: process.helpLevel, basisRefs: [factRefMeta(issuanceFact), factRefMeta(paperFact)],
      });
      continue;
    }
    const paperFact = await following(attempt.paperId);
    if (!paperFact || paperFact.type !== workbookPaperType || !sameWorkbookJson(workbookPaper(paperFact.value), attempt.paper)) continue;
    const paperBirth = await paperTick(paperFact.ref.id);
    if (!paperBirth) continue;
    const formal = await verifiedFormalItems(tx, read, submission, attempt.paper.assessmentRelease?.releaseRef, unavailable);
    const questionCorrections = Map.groupBy(correctionsByAttempt.get(submission.ref.id) ?? [], c => c.data.itemId);
    let rubricRows: ReturnType<typeof querySlotDerivations> | undefined;
    for (const { question, matched, releaseCriteria } of matchedQuestions) {
      const { process } = await readItem(submission.ref, paperFact.ref, question.id, birth.tick, paperBirth);
      if (process.exposure.kind === 'unknown') continue;
      const appeal = await readWorkbookAppealGrade(read, attempt.paperId, submission.ref, question.id);
      const projected = appeal ? undefined : formal?.(question.id, releaseCriteria);
      const scoreNorm = appeal?.score ? appeal.score.earned / appeal.score.maximum : projected?.scoreNorm;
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
      const authorized = await authorizeConceptTargets(following, matched, question, paperFact.ref, outcome, projected?.criteria);
      if (!authorized) continue;
      const { targets, authorizedCriteria } = authorized;
      const basisRefs = [factRefMeta(paperFact)];
      if (appeal) basisRefs.push({ ...appeal.ref, type: 'learner.workbookAppealGrade' }, ...appeal.basisRefs);
      appendEvidence(attempts, targets, {
        ...original, itemId: question.id, outcome, exposure: process.exposure.kind, helpLevel: process.helpLevel, basisRefs,
        ...(scoreNorm != null ? { scoreNorm } : {}),
        ...(projected?.errorStage ? { errorStage: projected.errorStage } : {}),
        ...(authorizedCriteria?.length ? { criteria: authorizedCriteria } : {}),
        ...(appeal ? { recordedTick: (await listRevisionProvenance(tx, [appeal.ref]))[0]?.tick ?? birth.tick } : {}),
      });
      for (const { fact, data } of questionCorrections.get(question.id) ?? []) {
        if (!sameWorkbookCorrectionAttempt(data, submission)) continue;
        appendEvidence(attempts, targets, {
          submission: factRefMeta(fact), itemId: question.id, occurredAt: data.correctedAt,
          recordedTick: (await factBirthTick(tx, fact.ref.id)) ?? birth.tick, outcome: data.verdict,
          exposure: 'exposed', helpLevel: 'solution_seen', evidenceKind: 'correction',
          basisRefs: [factRefMeta(paperFact), original.submission],
        });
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

export function conceptForecastSignals(
  entries: readonly {
    readonly view: { readonly kind: string; readonly effectiveTick: Tick };
    readonly forecast: RetentionForecast;
    readonly facts: readonly { readonly fact: FactSnapshot }[];
  }[],
  links: readonly QuestionConceptLink[],
  conceptIds: readonly FactId[],
) {
  const conceptsByQuestion = new Map<string, FactId[]>();
  for (const link of links) pushToMap(conceptsByQuestion, `${link.questionId}:${link.questionRev}`, link.conceptId);
  const rows = entries.flatMap(({ view, forecast: { estimate, input }, facts }) => {
    if (view.kind !== 'forecast' || estimate.kind !== 'probabilistic') return [];
    const { paper, itemId } = input.target;
    const source = facts.find(({ fact }) =>
      (fact.type === workbookPaperType || fact.type === retentionPaperType) && fact.ref.id === paper.id);
    const ref = source && questionOf(workbookPaper(source.fact.value), itemId)?.sourceQuestionRef;
    const crossingAt = masteryCrossing(estimate.crossingAt, estimate.controlState?.r_mrr);
    return [{
      effectiveTick: view.effectiveTick, observedThrough: input.observedThrough, probability: estimate.probability,
      ...(crossingAt ? { crossingAt } : {}), ...(estimate.bucket?.kcId ? { kcId: estimate.bucket.kcId } : {}),
      paperQuestionIds: ref ? [`${ref.id}:${ref.rev}`] : [],
      basisRefs: facts.map(({ fact }) => factRefMeta(fact)),
    }];
  });
  return extractConceptForecastSignals(rows, new Set(conceptIds), conceptsByQuestion);
}
