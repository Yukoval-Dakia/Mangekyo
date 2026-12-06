import { buildCanonicalEvidenceSliceV2, type EvidenceSliceAuthorizationV2 } from '@mangekyo/module-learner/views/evidence-slice-v2';
import type { WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  learnerId,
  type CanonicalEvidenceSliceV1,
  type CanonicalEvidenceSliceV2,
  type ConceptGraphNodeV2,
  type CriterionObservationV2,
  type EvidenceEventV1,
  type EvidenceEventV2,
  type FactId,
  type FactRef,
  type Revision,
  type Tick,
} from '@mangekyo/kernel';
import {
  formalItemErrorStage,
  type AssessmentResult,
  type AssessmentRevisionRef,
  type FormalAssessmentValue,
} from './assessment-values.ts';
import { helpAppliesTo, type HelpTarget } from '../help-exposure-values.ts';
import { isDurationMs, isValidScore, optionalRecord, scoreReleaseItem } from '../validation.ts';
import type { WorkbookAttempt } from './workbook-values.ts';
import { projectHelpExposure, type AdmittedHelpEvent, type HelpExposureEvidence } from './help-exposure.ts';
import { currentWorkbookScore } from './workbook.ts';

export type ActivityEvidenceObservation = {
  submission: { id: FactId; rev: Revision };
  itemId?: string;
  occurredAt: string;
  concepts: readonly string[];
  novelty: EvidenceEventV1['item_novelty'];
  helpLevel: EvidenceEventV1['help_level'] | 'unknown';
  result: EvidenceEventV1['outcome'] | 'partial';
  errorStage?: EvidenceEventV1['error_stage'];
  score?: number;
  duration?: number;
  criteria?: readonly CriterionObservationV2[];
  itemModel?: EvidenceEventV2['item_model'];
  kliProfile?: ConceptGraphNodeV2['kli_profile'];
};
export const examTimeValueMethod = 'plan/exam-pacing@2' as const;
export type ExamTimeValueRef = { readonly id: FactId; readonly rev: Revision };
export type ExamTimeValueState = 'steady' | 'fast-slip' | 'time-sink' | 'recovered-skip' | 'unknown';
export type ExamTimeValueItem = {
  readonly item_id: string;
  readonly position: number;
  readonly effective_duration_ms: number;
  readonly state: ExamTimeValueState;
};
export type ExamTimeValueView = {
  readonly paper: ExamTimeValueRef;
  readonly attempt_ref: ExamTimeValueRef;
  readonly method_version: typeof examTimeValueMethod;
} & (
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'observed';
      readonly total_duration_ms: number;
      readonly items: readonly ExamTimeValueItem[];
      readonly summary: string;
    }
);
export type ExamTimeValueEstimate = {
  readonly itemId: string;
  readonly estimatedDurationMs: number;
  readonly ref: string;
  readonly rev: Revision;
  readonly occurredAt: string;
};
export type ExamTimeValueFormalInput = {
  readonly state: string;
  readonly derivationId?: string;
  readonly releaseRef: AssessmentRevisionRef;
  readonly score: FormalAssessmentValue['score'];
  readonly result?: AssessmentResult;
  readonly assessedAt?: string;
};
export type ExamTimeValueSliceRequest = { readonly attempt_ref: ExamTimeValueRef; readonly slice: CanonicalEvidenceSliceV1 };
export type ExamTimeValueTarget = {
  readonly paperRef: ExamTimeValueRef;
  readonly attemptRef: ExamTimeValueRef;
  readonly attempt: WorkbookAttempt;
};

const blankExamEvent = { concept_ids: [], item_novelty: 'same', help_level: 'unknown', outcome: 'unknown', claim_ids: [] } as const;
const validExamStates = new Set<ExamTimeValueState>(['steady', 'fast-slip', 'time-sink', 'recovered-skip', 'unknown']);
const paperKeyOf = (ref: AssessmentRevisionRef) => JSON.stringify([ref.id, ref.rev]);
const scaleKeyOf = (ref: AssessmentRevisionRef) => JSON.stringify(['workbook-formal-assessment@1', ref.id, ref.rev]);
const wholePaperCovered = (paper: WorkbookAttempt['paper']) =>
  Boolean(
    paper.assessmentRelease?.items.length === paper.questions.length &&
      paper.questions.every(q => paper.assessmentRelease!.items.some(item => item.itemId === q.id)),
  );
const pacingAnchor = (attemptRef: ExamTimeValueRef, paperKey: string, itemId: string, position: number, itemCount: number) => ({
  attempt_ref: attemptRef,
  paper_key: paperKey,
  item_id: itemId,
  position,
  item_count: itemCount,
});

export const activityEvidenceEventRef = (submission: FactRef['id'], itemId?: string) => (itemId ? `${submission}#${itemId}` : submission);
export const unknownExamTimeValue = (paper: ExamTimeValueRef, attemptRef: ExamTimeValueRef): ExamTimeValueView => ({
  method_version: examTimeValueMethod,
  paper,
  attempt_ref: attemptRef,
  kind: 'unknown',
});

export function workbookExamPacingEvent(
  { id, rev }: FactRef,
  { submittedAt, effectiveDurationMs, paper }: WorkbookAttempt,
  frozen: AssessmentRevisionRef,
  formal?: {
    state: string;
    releaseRef: AssessmentRevisionRef;
    score: FormalAssessmentValue['score'];
    result?: FormalAssessmentValue['result'];
  },
  appeals?: WorkbookAppealGrades,
) {
  const score =
    formal?.state === 'complete' && wholePaperCovered(paper) ? currentWorkbookScore(paper, formal.result, formal.score, appeals) : null;
  return {
    ref: id,
    rev,
    occurred_at: submittedAt,
    ...blankExamEvent,
    ...(effectiveDurationMs === undefined ? {} : { effective_duration_ms: effectiveDurationMs }),
    exam_pacing: {
      paper_key: paperKeyOf(frozen),
      ...(isValidScore(score) && formal
        ? { scale_key: scaleKeyOf(formal.releaseRef), score: { earned: score.earned, maximum: score.maximum } }
        : {}),
    },
  } as const;
}

function itemFormalScore(
  criteria: readonly { readonly criterionId: string; readonly maximum: number | null }[],
  outcomes: readonly { readonly itemId: string; readonly criterionId?: string; readonly state: string; readonly earned?: number }[],
  itemId: string,
  mode: 'scored-only' | 'strict',
  appeals?: WorkbookAppealGrades,
) {
  const appeal = appeals?.get(itemId);
  if (appeal) return appeal.score?.maximum === criteria.reduce((sum, c) => sum + (c.maximum ?? 0), 0) ? appeal.score : undefined;
  return scoreReleaseItem(criteria, outcomes as { itemId: string; criterionId: string; state: string; earned?: number }[], itemId, mode);
}

export function workbookExamPacingItems(
  ref: FactRef,
  attempt: WorkbookAttempt,
  frozen: AssessmentRevisionRef,
  formal?: {
    state: string;
    releaseRef: AssessmentRevisionRef;
    result?: {
      outcomes: readonly {
        itemId: string;
        criterionId?: string;
        state: string;
        earned?: number;
        errorStage?: EvidenceEventV1['error_stage'];
      }[];
    };
  },
  appeals?: WorkbookAppealGrades,
): EvidenceEventV1[] {
  if (!attempt.pacing || attempt.paperRev !== frozen.rev || attempt.paperId !== frozen.id) return [];
  const paperKey = paperKeyOf(frozen);
  const release = attempt.paper.assessmentRelease;
  const scaleKey =
    formal?.state === 'complete' &&
    release?.releaseRef.id === frozen.id &&
    formal.releaseRef.id === release.releaseRef.id &&
    formal.releaseRef.rev === release.releaseRef.rev &&
    wholePaperCovered(attempt.paper)
      ? scaleKeyOf(formal.releaseRef)
      : undefined;
  const observed = new Map(attempt.pacing.items.map(item => [item.questionId, item]));
  return attempt.paper.questions.flatMap(({ id }, index) => {
    const item = observed.get(id);
    if (!item) return [];
    const anchor = pacingAnchor({ id: ref.id, rev: ref.rev }, paperKey, id, index + 1, attempt.paper.questions.length);
    const process: EvidenceEventV1[] = [
      {
        ref: JSON.stringify([ref.id, id]),
        rev: ref.rev,
        occurred_at: attempt.submittedAt,
        ...blankExamEvent,
        effective_duration_ms: item.effectiveDurationMs,
        exam_pacing_item: item.skipped ? { ...anchor, skipped: true, ...(item.returned ? { returned: true } : {}) } : anchor,
      },
    ];
    if (!scaleKey || !formal?.result) return process;
    const scored = itemFormalScore(
      release!.items.find(r => r.itemId === id)?.criteria ?? [],
      formal.result.outcomes,
      id,
      'scored-only',
      appeals,
    );
    if (!scored || scored.maximum <= 0) return process;
    const stage = appeals?.has(id) ? undefined : formalItemErrorStage(formal.result.outcomes, id);
    return [
      ...process,
      {
        ref: JSON.stringify([ref.id, id, 'formal']),
        rev: ref.rev,
        occurred_at: attempt.submittedAt,
        ...blankExamEvent,
        ...(scored.earned < scored.maximum && stage !== undefined ? { error_stage: stage } : {}),
        exam_pacing_item: { ...anchor, scale_key: scaleKey, score: { earned: scored.earned, maximum: scored.maximum } },
      } as EvidenceEventV1,
    ];
  });
}

export function activityEvidenceSlice(
  watermark: Tick,
  asOf: string,
  deadline: CanonicalEvidenceSliceV1['constraints']['deadlines'][number] | undefined,
  observations: readonly ActivityEvidenceObservation[],
  options?: { readonly conceptGraph?: CanonicalEvidenceSliceV2['concept_graph']; readonly authorization?: EvidenceSliceAuthorizationV2 },
): CanonicalEvidenceSliceV2 {
  const events: EvidenceEventV2[] = [];
  const omissions: NonNullable<CanonicalEvidenceSliceV2['omissions']>[number][] = [];
  const nodes = new Map<string, ConceptGraphNodeV2>((options?.conceptGraph?.nodes ?? []).map(n => [n.kc_id, n]));
  for (const row of observations) {
    if (row.occurredAt > asOf) throw new Error('证据晚于预测发起时间。');
    if (row.helpLevel === 'unknown') {
      omissions.push({
        ref: row.submission,
        ...(row.itemId ? { item_id: row.itemId } : {}),
        reason: 'unwitnessed-independence',
      } as NonNullable<CanonicalEvidenceSliceV2['omissions']>[number]);
      continue;
    }
    if (row.kliProfile)
      row.concepts.forEach(kc => {
        if (!nodes.has(kc)) nodes.set(kc, { kc_id: kc, kli_profile: row.kliProfile! });
      });
    const attributionStatus: EvidenceEventV2['attribution_status'] = row.criteria?.length
      ? 'criterion'
      : row.concepts.length === 1
        ? 'single_kc_fallback'
        : row.concepts.length > 1
          ? 'question_fallback'
          : 'unknown';
    events.push({
      ref: activityEvidenceEventRef(row.submission.id, row.itemId),
      rev: row.submission.rev,
      fact_ref: { id: row.submission.id, rev: row.submission.rev },
      ...(row.itemId ? { item_id: row.itemId } : {}),
      occurred_at: row.occurredAt,
      concept_ids: row.concepts,
      item_novelty: row.novelty,
      help_level: row.helpLevel,
      outcome: row.result as EvidenceEventV2['outcome'],
      claim_ids: [],
      attribution_status: attributionStatus,
      ...((row.result === 'incorrect' || row.result === 'partial') && row.errorStage !== undefined ? { error_stage: row.errorStage } : {}),
      ...(row.score === undefined ? {} : { score_norm: row.score }),
      ...(row.duration === undefined ? {} : { effective_duration_ms: row.duration }),
      ...(row.criteria?.length ? { criteria: row.criteria } : {}),
      ...(row.itemModel ? { item_model: row.itemModel } : {}),
    });
  }
  const conceptGraph =
    options?.conceptGraph || nodes.size > 0 ? { nodes: [...nodes.values()], edges: options?.conceptGraph?.edges ?? [] } : undefined;
  return buildCanonicalEvidenceSliceV2({
    clock_watermark: watermark,
    as_of_at: asOf,
    authorization: options?.authorization ?? { purpose: ['cognition'], recipient_id: 'activity-evidence', inputs: [] },
    ...(conceptGraph ? { concept_graph: conceptGraph } : {}),
    events,
    omissions,
    constraints: { budget_min: null, locks: [], deadlines: deadline ? [deadline] : [] },
    candidate_pool: [],
  });
}

export const retentionExposure = (observed: HelpExposureEvidence, level?: 'hint_l1' | 'hint_l2') =>
  observed.kind === 'unexposed'
    ? { kind: 'independent' as const }
    : observed.kind === 'exposed'
      ? { kind: 'exposed' as const, refs: observed.evidenceRefs.map(({ id, rev }) => ({ id, rev })), ...(level ? { level } : {}) }
      : { kind: 'unknown' as const, reason: observed.reason };

export function activityHelpProcess(observed: HelpExposureEvidence, events: readonly AdmittedHelpEvent[]) {
  const displayed = new Set(
    events.flatMap(({ ref, value }) =>
      value.kind === 'displayed' && observed.evidenceRefs.some(u => u.learner === ref.learner && u.id === ref.id && u.rev === ref.rev)
        ? [value.step.kind]
        : [],
    ),
  );
  const ungraded = ['hint', 'hint_l0', 'explanation', 'worked-example'].some(k => displayed.has(k as never));
  const level =
    ungraded || displayed.has('solution')
      ? undefined
      : displayed.has('hint_l2')
        ? 'hint_l2'
        : displayed.has('hint_l1')
          ? 'hint_l1'
          : undefined;
  const helpLevel: ActivityEvidenceObservation['helpLevel'] =
    observed.kind === 'unexposed'
      ? 'independent'
      : observed.kind === 'unknown'
        ? 'unknown'
        : displayed.has('solution')
          ? 'solution_seen'
          : (level ?? 'hinted');
  return { exposure: retentionExposure(observed, level), helpLevel };
}

export function projectMountedHelpProcess(
  ref: FactRef,
  cutoff: Tick,
  mounts: readonly HelpTarget[],
  events: readonly AdmittedHelpEvent[],
  complete: boolean,
) {
  const results = mounts.map(target =>
    projectHelpExposure({
      submission: { ref, target, cutoff },
      events,
      coverage: complete ? { submission: ref, target, through: cutoff } : null,
    }),
  );
  const evidenceRefs = results.flatMap(r => r.evidenceRefs).sort((a, b) => a.id.localeCompare(b.id));
  const exposure = evidenceRefs.length
    ? { kind: 'exposed' as const, evidenceRefs }
    : (results.find(r => r.kind === 'unknown') ?? results[0]!);
  return activityHelpProcess(exposure, events);
}

export const controlledWorkbookHelp = (
  ref: FactRef,
  cutoff: Tick,
  mounts: readonly HelpTarget[],
  events: readonly AdmittedHelpEvent[],
  omitted: boolean,
  competingSubmission: boolean,
) =>
  projectMountedHelpProcess(
    ref,
    cutoff,
    mounts,
    events,
    ref.rev === 1 &&
      !omitted &&
      !competingSubmission &&
      events.every(({ value }) => value.kind === 'displayed' && mounts.some(mount => helpAppliesTo(value, mount))),
  );

function authoritativeItemDurations(attempt: WorkbookAttempt, paperRef: ExamTimeValueRef) {
  const {
    effectiveDurationMs: total,
    pacing,
    paper: { questions },
  } = attempt;
  if (
    !questions.length ||
    attempt.paperId !== paperRef.id ||
    attempt.paperRev !== paperRef.rev ||
    !isDurationMs(total, 1) ||
    pacing?.version !== 1 ||
    pacing.items.length !== questions.length
  )
    return;
  const durations = new Map<string, number>();
  const positions = new Map(questions.map((q, index) => [q.id, index + 1] as const));
  let recorded = 0;
  for (const item of pacing.items) {
    if (!positions.has(item.questionId) || durations.has(item.questionId) || !isDurationMs(item.effectiveDurationMs, 0)) return;
    durations.set(item.questionId, item.effectiveDurationMs);
    recorded += item.effectiveDurationMs;
  }
  return recorded > 0 && recorded <= total ? { total, recorded, durations, positions } : undefined;
}

export function buildWorkbookExamTimeValueInput(
  params: ExamTimeValueTarget & {
    readonly learner: FactId | string;
    readonly watermark: Tick;
    readonly asOfAt: string;
    readonly formal?: ExamTimeValueFormalInput;
    readonly appeals?: WorkbookAppealGrades;
    readonly estimates?: readonly ExamTimeValueEstimate[];
    readonly errorStages?: Readonly<Record<string, NonNullable<EvidenceEventV1['error_stage']>>>;
  },
): { readonly request: ExamTimeValueSliceRequest; readonly recordedDurationMs: number } | undefined {
  const { paperRef, attemptRef, attempt, watermark, asOfAt, formal, estimates, errorStages } = params;
  const timing = authoritativeItemDurations(attempt, paperRef);
  const release = attempt.paper.assessmentRelease;
  if (
    !timing ||
    !release ||
    !formal?.derivationId ||
    !formal.result ||
    (formal.state !== 'complete' && formal.state !== 'partial') ||
    formal.releaseRef.id !== paperRef.id ||
    formal.releaseRef.rev !== release.releaseRef.rev ||
    formal.result.releaseRef.id !== formal.releaseRef.id ||
    formal.result.releaseRef.rev !== formal.releaseRef.rev ||
    formal.result.submissionRef.id !== attemptRef.id ||
    formal.result.submissionRef.rev > attemptRef.rev
  )
    return;
  const [paperKey, scaleKey, itemCount] = [paperKeyOf(paperRef), scaleKeyOf(formal.releaseRef), attempt.paper.questions.length];
  const processEvents = workbookExamPacingItems({ learner: learnerId(params.learner), ...attemptRef }, attempt, paperRef);
  if (processEvents.length !== itemCount) return;
  const seenProcess = new Set<string>();
  const processRefByItem = new Map<string, string>();
  for (const event of processEvents) {
    const key = JSON.stringify([event.ref, event.rev]);
    if (seenProcess.has(key) || !event.exam_pacing_item) return;
    seenProcess.add(key);
    processRefByItem.set(event.exam_pacing_item.item_id, event.ref);
  }
  const formalOccurredAt =
    formal.assessedAt && Date.parse(formal.assessedAt) >= Date.parse(attempt.submittedAt) ? formal.assessedAt : attempt.submittedAt;
  const formalEvents: EvidenceEventV1[] = [];
  const formalRefByItem = new Map<string, string>();
  for (const item of release.items) {
    const position = timing.positions.get(item.itemId);
    if (!position) continue;
    const appeal = params.appeals?.get(item.itemId);
    const rawScore = itemFormalScore(item.criteria, formal.result.outcomes, item.itemId, 'strict', params.appeals);
    if (!isValidScore(rawScore)) continue;
    const ref = JSON.stringify(['formal', appeal?.ref.id ?? formal.derivationId, item.itemId]);
    if (ref === processRefByItem.get(item.itemId)) return;
    formalRefByItem.set(item.itemId, ref);
    const errorStage = appeal ? undefined : errorStages?.[item.itemId];
    formalEvents.push({
      ref,
      rev: appeal?.ref.rev ?? (1 as Revision),
      occurred_at: appeal?.resolvedAt ?? formalOccurredAt,
      ...blankExamEvent,
      ...(errorStage ? { error_stage: errorStage } : {}),
      exam_pacing_item: { ...pacingAnchor(attemptRef, paperKey, item.itemId, position, itemCount), scale_key: scaleKey, score: rawScore },
    });
  }
  if (!formalEvents.length) return;
  const estimateEvents: EvidenceEventV1[] = [];
  const seenEstimate = new Set<string>();
  for (const entry of estimates ?? []) {
    const position = timing.positions.get(entry.itemId);
    if (
      !position ||
      seenEstimate.has(entry.itemId) ||
      !isDurationMs(entry.estimatedDurationMs, 1) ||
      !entry.ref.trim() ||
      entry.ref === processRefByItem.get(entry.itemId) ||
      entry.ref === formalRefByItem.get(entry.itemId) ||
      !(Date.parse(entry.occurredAt) <= Date.parse(attempt.submittedAt))
    )
      continue;
    seenEstimate.add(entry.itemId);
    estimateEvents.push({
      ref: entry.ref,
      rev: entry.rev,
      occurred_at: entry.occurredAt,
      ...blankExamEvent,
      exam_pacing_item: {
        ...pacingAnchor(attemptRef, paperKey, entry.itemId, position, itemCount),
        estimated_duration_ms: entry.estimatedDurationMs,
      },
    });
  }
  const wholeScore =
    formal.state === 'complete' && wholePaperCovered(attempt.paper) && isValidScore(formal.score)
      ? { earned: formal.score.earned, maximum: formal.score.maximum }
      : undefined;
  const attemptEvent: EvidenceEventV1 = {
    ref: attemptRef.id,
    rev: attemptRef.rev,
    occurred_at: attempt.submittedAt,
    ...blankExamEvent,
    effective_duration_ms: timing.total,
    exam_pacing: { paper_key: paperKey, scale_key: scaleKey, ...(wholeScore ? { score: wholeScore } : {}) },
  };
  const sliceAsOf = [asOfAt, attempt.submittedAt, formalOccurredAt].toSorted((a, b) => Date.parse(a) - Date.parse(b)).at(-1)!;
  return {
    request: {
      attempt_ref: attemptRef,
      slice: {
        clock_watermark: watermark,
        as_of_at: sliceAsOf,
        events: [attemptEvent, ...processEvents, ...formalEvents, ...estimateEvents],
        omissions: [],
        constraints: { budget_min: null, locks: [], deadlines: [] },
        candidate_pool: [],
      },
    },
    recordedDurationMs: timing.recorded,
  };
}

export function projectWorkbookExamTimeValue({
  paperRef,
  attemptRef,
  attempt,
  rawResult,
}: ExamTimeValueTarget & { readonly rawResult: unknown }): ExamTimeValueView {
  const fallback = unknownExamTimeValue(paperRef, attemptRef);
  const timing = authoritativeItemDurations(attempt, paperRef);
  const candidate = optionalRecord(rawResult);
  const ref = optionalRecord(candidate?.attempt_ref);
  if (
    !timing ||
    !candidate ||
    candidate.method_version !== examTimeValueMethod ||
    candidate.kind !== 'observed' ||
    ref?.id !== attemptRef.id ||
    ref?.rev !== attemptRef.rev ||
    candidate.total_duration_ms !== timing.recorded ||
    typeof candidate.summary !== 'string' ||
    !candidate.summary.trim() ||
    !Array.isArray(candidate.items) ||
    candidate.items.length !== attempt.paper.questions.length
  )
    return fallback;
  const items: ExamTimeValueItem[] = [];
  for (let i = 0; i < attempt.paper.questions.length; i++) {
    const question = attempt.paper.questions[i]!;
    const row = optionalRecord(candidate.items[i]);
    if (
      !row ||
      row.position !== i + 1 ||
      row.item_id !== question.id ||
      row.effective_duration_ms !== timing.durations.get(question.id) ||
      typeof row.state !== 'string' ||
      !validExamStates.has(row.state as ExamTimeValueState)
    )
      return fallback;
    items.push({
      item_id: question.id,
      position: i + 1,
      effective_duration_ms: row.effective_duration_ms as number,
      state: row.state as ExamTimeValueState,
    });
  }
  return {
    method_version: examTimeValueMethod,
    paper: paperRef,
    attempt_ref: attemptRef,
    kind: 'observed',
    total_duration_ms: timing.recorded,
    items,
    summary: candidate.summary,
  };
}
