import {
  preloadWorkbookAppeals, readWorkbookAppealGrade, workbookAppealGradeId, workbookAppealGradeType,
} from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  activeFactBatches, derivationId, factId, listErasureRequestsRows, listFactIds, listLiveFactRows,
  listRevisionProvenance, parseManifest, revisionsOnlyChangeGrants, stableId,
  type CriterionObservationV2, type EvidenceEventV1, type FactId, type FactSnapshot, type ReadTransaction,
  type Revision, type Tick,
} from '@mangekyo/kernel';
import { AssetBasisError, assetType } from '@mangekyo/module-content/views/asset-contract';
import { openKnowledgeEntity } from '@mangekyo/module-content/views/knowledge-entity';
import { currentIntakeBasis } from '@mangekyo/module-content/views/intake-question-bank';
import { paperMaterialReadable, type AuthorizedKnowledgeGraph, type QuestionConceptLink } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { independentObservation, indexLinksByQuestionRev } from '@mangekyo/module-learner/views/diagnosis-slice';
import { eventAttributedKcIds, eventKcOutcome, formalItemCriteriaV2 } from '@mangekyo/module-learner/views/evidence-slice-v2';
import { countsTowardWorkbookMastery } from './workbook-grading-rules.ts';
import { matchesSourceQuestion } from './workbook-source-question.ts';
import { extractConceptForecastSignals } from '@mangekyo/module-learner/views/knowledge-mastery';
import { masteryCrossing, projectInterference } from '@mangekyo/module-learner/views/mastery';
import { readParameterFitStatus, type RetentionForecast } from '@mangekyo/module-learner/views/retention';
import { widenedRevOr } from '@mangekyo/module-learner/views/widened-rev';
import type { FormalAssessmentValue } from './assessment-values.ts';
import {
  factBirthTick, openMountedWorkbookItems, readControlledWorkbookHelp, verifiedWorkbookBirth,
  type ActivityEvidenceReadScope, type ActivityFactReader,
} from './evidence-read.ts';
import { reopenControlledHelpBasis } from './help-exposure-basis.ts';
import { firstWorkbookBirths } from './submission-birth.ts';
import { querySlotDerivations } from './learning-attempt-read.ts';
import { workbookRubricBasis } from './workbook-rubric-basis.ts';
import { memoWorkbookFacts } from './workbook-context-read.ts';
import {
  issuedPosttestPaper, posttestIssuance, posttestIssuanceType, posttestSubmissionType,
  retentionPaperType, workbookRetentionTarget,
} from './retention-posttest.ts';
import {
  asReadTx, catchUnavailable, compareTicks, factRefMeta, isFactUnavailableOrDenied, memoAsync, openFactOrNull,
  optionalRecord, pushToMap, tryOr,
} from './validation.ts';
import { activityEvidenceEventRef, type ActivityEvidenceObservation } from './evidence.ts';
import { matchingRubricAssessment, rubricAssessmentIdentity, sameAssessmentRef } from './workbook-assessment-values.ts';
import { feedbackOutcome, questionOf } from './workbook-read-helpers.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookFormalAssessmentType, type WorkbookQuestion,
  workbookPaper, workbookPaperType, workbookRubricAssessment, workbookRubricAssessmentType, type WorkbookRubricQuestion,
} from './workbook-values.ts';
import { workbookCorrection, workbookCorrectionType } from './workbook-correction-values.ts';
import { sameWorkbookCorrectionAttempt } from './workbook-correction.ts';
import { workspaceEntryType } from './workspace-entry-values.ts';

export type ConceptEvidenceRow = {
  readonly conceptId: FactId;
  readonly submission: { readonly id: FactId; readonly rev: Revision; readonly type: string };
  readonly questionId: FactId; readonly questionRev: Revision; readonly itemId?: string;
  readonly promptKey?: string;
  readonly uncertainNovelty?: boolean;
  readonly occurredAt: string; readonly recordedTick: Tick;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly exposure: 'independent' | 'exposed' | 'unknown';
  readonly helpLevel: ActivityEvidenceObservation['helpLevel'];
  readonly evidenceKind?: 'attempt' | 'correction';
  readonly helpRefs?: readonly { id: FactId; rev: Revision }[];
  readonly scoreNorm?: number; readonly confidence?: number; readonly errorStage?: EvidenceEventV1['error_stage'];
  readonly criteria?: readonly CriterionObservationV2[];
  readonly assessment?: { slotType: string; slotKey: string; derivationId: ReturnType<typeof derivationId> };
  readonly basisRefs: readonly { readonly id: FactId; readonly rev: Revision; readonly type: string }[];
};

export function visibleConceptEvidence(
  rows: readonly ConceptEvidenceRow[], held: ReadonlySet<string>, suppressedConcepts?: ReadonlySet<string>,
  selected: readonly ConceptEvidenceRow[] = rows,
) {
  // 旧错题暂缓按整份作答存储。仅在已按生效判分核对过错题范围的复习视图保留同卷独立答对的其他题位。
  const mixed = new Set<FactId>();
  if (suppressedConcepts?.size) for (const row of selected) {
    if (held.has(row.submission.id) && suppressedConcepts.has(row.conceptId) &&
        (row.outcome === 'incorrect' || row.outcome === 'partial')) mixed.add(row.submission.id);
  }
  const visible = selected.filter(row => {
    if (held.has(row.conceptId) || held.has(row.questionId) || row.basisRefs.some(ref => held.has(ref.id))) return false;
    return !held.has(row.submission.id) || (mixed.has(row.submission.id) && !suppressedConcepts?.has(row.conceptId) &&
      row.exposure === 'independent' && row.outcome === 'correct');
  });
  if (visible.length === rows.length) return visible;
  const kept = new Set(visible);
  const gaps = new Map<string, { ms: number; tick: bigint }>();
  for (const row of rows) {
    if (kept.has(row) || row.evidenceKind === 'correction') continue;
    const gap = gaps.get(row.conceptId);
    const tick = BigInt(row.recordedTick);
    gaps.set(row.conceptId, {
      ms: Math.min(gap?.ms ?? Infinity, Date.parse(row.occurredAt)),
      tick: gap && gap.tick < tick ? gap.tick : tick,
    });
  }
  return visible.map(row => {
    const gap = gaps.get(row.conceptId);
    return gap && (Date.parse(row.occurredAt) >= gap.ms || BigInt(row.recordedTick) > gap.tick)
      ? { ...row, uncertainNovelty: true } : row;
  });
}

export function latestReadingEvidence(attempts: readonly ConceptEvidenceRow[], eligible: ReadonlySet<FactId>, asOf: string) {
  const latest = new Map<FactId, ConceptEvidenceRow>();
  for (const row of attempts) {
    if (!eligible.has(row.conceptId) || !row.itemId || row.occurredAt > asOf) continue;
    if (!independentObservation(row)) continue;
    const prev = latest.get(row.conceptId);
    const order = prev && (row.occurredAt.localeCompare(prev.occurredAt) ||
      compareTicks(row.recordedTick, prev.recordedTick) || row.submission.id.localeCompare(prev.submission.id));
    if (order === undefined || order > 0) latest.set(row.conceptId, row);
  }
  return latest;
}

async function verifyPinnedManifestInputs(
  read: ActivityFactReader, rawManifest: unknown, unavailable: (error: unknown) => boolean,
  expected?: readonly { id: FactId; rev: Revision }[],
): Promise<boolean> {
  const manifest = tryOr(() => parseManifest(rawManifest));
  const factInputs = manifest?.inputs.filter(input => input.kind === 'fact') ?? [];
  if (!manifest || !factInputs.length) return false;
  if (expected && (manifest.inputs.length !== expected.length ||
    expected.some(ref => !factInputs.some(input => input.id === ref.id && input.rev === ref.rev)))) return false;
  for (const input of factInputs) {
    const fact = await openFactOrNull(read, input.id, { mode: 'pinned', rev: input.rev as Revision }, unavailable);
    if (!fact || fact.accessEpoch !== input.accessEpoch) return false;
  }
  return true;
}

export function matchConceptLinks(
  read: ActivityFactReader, links: readonly QuestionConceptLink[], unavailable: (error: unknown) => boolean,
  personalStorage?: ActivityEvidenceReadScope,
) {
  const grantContinuation = memoAsync(async (id: FactId, from: Revision, to: Revision) => {
    if (!personalStorage) return false;
    const current = await openFactOrNull(read, id, { mode: 'following' }, unavailable);
    if (current?.type !== 'content.asset' || current.ref.rev !== to || optionalRecord(current.value)?.kind !== 'question') return false;
    const original = await openFactOrNull(read, id, { mode: 'pinned', rev: from }, unavailable);
    return !!original && revisionsOnlyChangeGrants(asReadTx(personalStorage), id, from, to);
  });
  const byQuestion = indexLinksByQuestionRev(links);
  return async (ref: WorkbookQuestion['sourceQuestionRef'], widened: 'first' | 'all' = 'first') => {
    const byRev = ref && byQuestion.get(ref.id);
    if (!ref || !byRev) return [];
    const exact = byRev.get(ref.rev);
    if (exact) return exact;
    // 证据只归属一组，诊断收集所有可核对的后续版本。每次匹配都重验授权链。
    const matches: QuestionConceptLink[] = [];
    for (const [rev, group] of byRev) {
      if (rev <= ref.rev) continue;
      const id = factId(ref.id);
      if (!await grantContinuation(id, ref.rev, rev) && !await widenedRevOr(read, id, ref.rev, rev, unavailable)) continue;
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
  const seen = new Set<FactId>();
  for (const { conceptId, questionId, questionRev, edgeRef } of links) {
    if (seen.has(conceptId)) continue;
    seen.add(conceptId);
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
    const payload = raw.kind === 'value' && optionalRecord(raw.value);
    const val = (payload || raw) as Partial<FormalAssessmentValue>;
    if (!Array.isArray(val.result?.outcomes) || !sameAssessmentRef(val.result.submissionRef, submission.ref)) continue;
    if (release && !sameAssessmentRef(val.result.releaseRef, release)) continue;
    if (!await verifyPinnedManifestInputs(read, row.manifest, unavailable)) continue;
    const byItem = Map.groupBy(val.result.outcomes, entry => entry.itemId);
    const metadata = Map.groupBy(val.criteria ?? [], c => c.itemId);
    const project = (id: string, criteria: Parameters<typeof formalItemCriteriaV2>[1]) => {
      const entries = byItem.get(id);
      if (!entries) return;
      const meta = new Map(metadata.get(id)?.map(c => [c.criterionId, c]));
      const relevant = criteria ? entries.filter(entry => criteria.some(c => c.criterionId === entry.criterionId)) : entries;
      return formalItemCriteriaV2(relevant.map(entry => {
        const c = meta.get(entry.criterionId);
        return {
          criterionId: entry.criterionId, state: entry.state,
          ...(entry.state === 'scored' ? { earned: entry.earned } : {}),
          ...('errorStage' in entry && entry.errorStage !== undefined ? { errorStage: entry.errorStage } : {}),
          ...(c && { maximum: c.maximum, inputs: c.inputs, evaluator: c.evaluator }),
        };
      }), criteria);
    };
    return { project, ref: { slotType: workbookFormalAssessmentType, slotKey: row.slot_key, derivationId: derivationId(row.id) } };
  }
  return undefined;
}

function conceptReader(
  read: ActivityFactReader, held: ReadonlySet<string> | undefined, unavailable: (error: unknown) => boolean,
) {
  return memoAsync(async (id: string) => {
    const fact = await openFactOrNull(read, factId(id), { mode: 'following' }, unavailable);
    if (!fact || fact.ref.id !== id || held?.has(id)) return;
    const value = optionalRecord(fact.value);
    if (value?.kind !== 'concept') return;
    if (fact.type === workspaceEntryType) return { snapshot: fact, redirects: [] };
    if (fact.type !== assetType) return;
    try {
      const opened = await openKnowledgeEntity({
        async fact(target, options) {
          // 未传暂缓集时保留重定向见证，供上层先排除整道共享题。
          if (held?.has(target)) throw new AssetBasisError();
          return read.fact(target, options);
        },
      }, fact.ref.id);
      if (opened.entity.kind === 'concept') return opened;
    } catch (error) {
      if (!(error instanceof AssetBasisError) && !unavailable(error)) throw error;
    }
    return undefined;
  });
}

async function authorizeConceptTargets(
  open: ReturnType<typeof conceptReader>, matched: QuestionConceptLink[], question: WorkbookQuestion,
  paper: FactSnapshot['ref'], outcome: ConceptEvidenceRow['outcome'], criteria: ConceptEvidenceRow['criteria'],
) {
  const attributed = eventAttributedKcIds({ criteria });
  if (outcome === 'unknown' && !attributed) return;
  const targets = [...matched];
  const redirects = new Map<string, FactId>();
  const witnesses: ConceptEvidenceRow['basisRefs'][number][] = [];
  const authorizedKcIds = new Set<string>(matched.map(link => link.conceptId));
  // 同一题位的边和直绑概念共用已核验的冻结题版，授权变更后的卷版本不是题版。
  const source = matched.length && question.sourceQuestionRef ? question.sourceQuestionRef : paper;
  const labels = question.sourceQuestionRef && !matched.length && !intakeBasisOf(question) ? [] : question.conceptIds ?? [];
  for (const kcId of new Set(attributed ?? labels)) {
    if (authorizedKcIds.has(kcId) || (attributed?.includes(kcId) && eventKcOutcome({ criteria }, kcId) === 'unknown')) continue;
    const opened = await open(kcId);
    if (!opened) continue;
    const { snapshot } = opened;
    const id = snapshot.ref.id;
    if (id !== kcId) redirects.set(kcId, id);
    for (const hop of opened.redirects) witnesses.push({ id: hop.id, rev: hop.rev, type: snapshot.type });
    if (authorizedKcIds.has(id)) continue;
    authorizedKcIds.add(id);
    targets.push({
      conceptId: id, questionId: factId(source.id), questionRev: source.rev, edgeRef: factRefMeta(snapshot),
    });
  }
  const authorizedCriteria = criteria?.flatMap(c => {
    if (!c.kc_links.length) return [c];
    const kept = c.kc_links.map(link => ({ ...link, kc_id: redirects.get(link.kc_id) ?? link.kc_id }))
      .filter(link => authorizedKcIds.has(link.kc_id));
    return kept.length ? [{ ...c, kc_links: kept }] : [];
  });
  if (attributed && !eventAttributedKcIds({ criteria: authorizedCriteria })) return;
  const complete = [attributed, question.conceptIds].every(ids => !ids ||
    ids.every(id => authorizedKcIds.has(redirects.get(id) ?? id)));
  return { targets, authorizedCriteria, witnesses, complete };
}

async function gradedCorrections(ids: readonly FactId[], following: (id: string) => Promise<FactSnapshot | undefined>) {
  const corrections = [];
  for (const id of ids) {
    const fact = await following(id);
    if (fact?.type !== workbookCorrectionType) continue;
    const data = tryOr(() => workbookCorrection(fact.value));
    if (!data || (data.verdict !== 'correct' && data.verdict !== 'incorrect' && data.verdict !== 'partial')) continue;
    corrections.push({ fact, data: { ...data, id: fact.ref.id, verdict: data.verdict } });
  }
  return Map.groupBy(corrections, ({ data }) => activityEvidenceEventRef(data.attempt.id, data.itemId));
}

function intakeBasisOf(question: WorkbookQuestion) {
  return question.kind === 'bank' ? undefined : question.intakeBasis;
}

function workbookTargets(concepts: ReadonlySet<FactId>, links: readonly QuestionConceptLink[]) {
  return { concepts: [...concepts], questions: [...new Set(links.map(link => link.questionId))] };
}

// 合并后的旧概念仍可能被冻结题面引用，证据候选选择需沿重定向找回这些别名。
async function expandConceptScope(lookup: ReadTransaction, purpose: string, topics: ReadonlySet<FactId>) {
  if (!topics.size) return topics;
  const expanded = new Set(topics);
  let frontier = [...topics];
  for (let depth = 0; depth < 8 && frontier.length; depth++) {
    const queries = ['merged_into', 'mergedInto'].map(field => listLiveFactRows(lookup, {
      types: [assetType, workspaceEntryType], purpose, order: 'id',
      jsonClauses: [{ field, op: 'in', values: frontier }],
    }));
    const next: FactId[] = [];
    for (const row of (await Promise.all(queries)).flat()) {
      if (expanded.has(row.id)) continue;
      expanded.add(row.id);
      next.push(row.id);
    }
    frontier = next;
  }
  return expanded;
}

// A denied submission has no authorized concept list. Use only its birth tick, never its body.
// A question may have been answered before it acquired a concept link. Erasure removes even the answer's tick.
async function guardNovelty(
  tx: ActivityEvidenceReadScope, links: readonly QuestionConceptLink[], readable: ReadonlySet<FactId>,
  attempts: ConceptEvidenceRow[], missing: ReadonlySet<string>, unresolved: ReadonlySet<FactId>,
  scoped = false,
) {
  if (!attempts.length) return attempts;
  const scope = asReadTx(tx);
  const [inventory, [erasure]] = await Promise.all([
    listFactIds(scope, { types: [posttestSubmissionType, workbookAttemptType], includeRetracted: true }),
    listErasureRequestsRows(scope, { limit: 1 }),
  ]);
  const hidden = inventory.filter(id => !readable.has(id));
  if (!hidden.length && !erasure) {
    if (!missing.size) return attempts;
    return attempts.map(row => missing.has(row.conceptId) ? { ...row, uncertainNovelty: true } : row);
  }
  const concepts = new Set(attempts.map(row => row.conceptId));
  const related = links.filter(link => concepts.has(link.conceptId));
  const ids = new Set([...concepts, ...hidden, ...related.map(link => link.questionId)]);
  const origins = await listRevisionProvenance(tx, [...ids].map(id => ({ id, rev: 1 as Revision })));
  if (origins.length !== ids.size) return attempts.map(row => ({ ...row, uncertainNovelty: true }));
  const birth = new Map(origins.map(row => [row.id, BigInt(row.tick)]));
  const starts = new Map([...concepts].map(id => [id, birth.get(id)!]));
  for (const { questionId, conceptId } of related) {
    const tick = birth.get(questionId)!;
    if (tick < starts.get(conceptId)!) starts.set(conceptId, tick);
  }
  // When the source or its edge is hidden, the current graph cannot bound how early it was answered.
  let unresolvedFrom: bigint | undefined;
  const gaps = hidden.map(id => {
    const tick = birth.get(id)!;
    if ((scoped || unresolved.has(id)) && (unresolvedFrom === undefined || tick < unresolvedFrom)) unresolvedFrom = tick;
    return tick;
  }).sort(compareTicks);
  const erasedThrough = BigInt(erasure?.generation ?? 0);
  const firstGap = new Map<FactId, bigint>();
  let index = 0;
  for (const [id, start] of [...starts].sort((a, b) => compareTicks(a[1], b[1]))) {
    while (index < gaps.length && gaps[index]! < start) index++;
    if (start <= erasedThrough) firstGap.set(id, 0n);
    else if (index < gaps.length) firstGap.set(id, gaps[index]!);
  }
  return attempts.map(row => {
    const gap = firstGap.get(row.conceptId);
    const tick = BigInt(row.recordedTick);
    return missing.has(row.conceptId) || (gap !== undefined && gap < tick) ||
      (unresolvedFrom !== undefined && unresolvedFrom < tick)
      ? { ...row, uncertainNovelty: true } : row;
  });
}

export async function readConceptAttemptEvidence(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader, links: readonly QuestionConceptLink[],
  isUnavailable: (error: unknown) => boolean,
  window?: {
    readonly purpose: string; readonly limit?: number;
    readonly maxRelevantSubmissions?: number;
    readonly omitNovelty?: boolean;
    readonly checkStandalone?: boolean;
    readonly appendedSubmissionIds?: readonly FactId[];
    readonly prefixSubmissionIds?: readonly FactId[];
    readonly concepts?: ReadonlySet<FactId>; readonly held?: ReadonlySet<string>;
  },
): Promise<{
  readonly attempts: readonly ConceptEvidenceRow[];
  readonly incompleteConceptIds: ReadonlySet<string>;
  readonly unassistedRetries?: ReadonlySet<string>;
  readonly windowTruncated?: boolean;
  readonly standalone?: boolean;
}> {
  const unavailable = (error: unknown) => isFactUnavailableOrDenied(error) || isUnavailable(error);
  const incompleteConceptIds = new Set<string>();
  const topics = window?.concepts;
  const scoped = topics ? links.filter(link => topics.has(link.conceptId)) : links;
  const match = matchConceptLinks(read, scoped, unavailable, window?.purpose === 'storage' ? tx : undefined);
  const following = (id: string) => openFactOrNull(read, factId(id), { mode: 'following' }, unavailable);
  const gradeReader = memoWorkbookFacts((id, options) => read.fact(id, options));
  const paperTicks = new Map<FactId, Tick>();
  const paperTick = memoAsync(async (id: FactId) => paperTicks.get(id) ?? factBirthTick(tx, id));
  const limit = window?.limit;
  const types = scoped.length ? [posttestSubmissionType, workbookAttemptType] : [workbookAttemptType];
  const scope = window && { purpose: window.purpose };
  const lookup = asReadTx(tx);
  let windowTruncated = false;
  const appended = window?.appendedSubmissionIds;
  async function* pages() {
    if (appended) {
      windowTruncated = limit !== undefined && appended.length > limit;
      yield* factIdBatches(limit !== undefined ? appended.slice(0, limit) : appended);
      return;
    }
    if (window && topics && limit === undefined) {
      if (!topics.size) return;
      const concepts = await expandConceptScope(lookup, window.purpose, topics);
      yield* activeFactBatches(lookup, {
        types, purpose: window.purpose, workbookTargets: workbookTargets(concepts, scoped),
      });
      return;
    }
    const ids = await listFactIds(lookup, {
      types, order: 'created_desc', ...scope, ...(limit !== undefined && { limit: limit + 1 }),
    });
    windowTruncated = limit !== undefined && ids.length > limit;
    yield* factIdBatches(ids.slice(0, limit));
  }
  type Corrections = Awaited<ReturnType<typeof gradedCorrections>>;
  const unscoped = window ? undefined : await gradedCorrections(
    await listFactIds(lookup, { types: [workbookCorrectionType], order: 'created_desc' }), following,
  );
  const hasCorrections = !!window?.checkStandalone && (await listFactIds(lookup, {
    types: [workbookCorrectionType], order: 'created_desc', ...scope, limit: 1,
  })).length > 0;
  const readItem = openMountedWorkbookItems(tx, read, unavailable, !!appended);
  const attempts: ConceptEvidenceRow[] = [];
  // Prefix attempts were already accounted for when the standalone checkpoint was published.
  const readable = new Set<FactId>(window?.prefixSubmissionIds ?? []);
  const unresolved = new Set<FactId>();
  const missing = new Set<string>();
  let relevant = 0;
  const unassistedRetries = new Set<string>();
  const openConcept = conceptReader(read, window?.held, unavailable);
  const matchesTopic = async (ids: readonly FactId[], topics: ReadonlySet<FactId>) => {
    for (const id of ids) {
      const target = await openConcept(id);
      if (target && topics.has(target.snapshot.ref.id)) return true;
    }
    return false;
  };
  const readAttempt = async (id: FactId) => {
    const submission = await following(id);
    if (!submission || (submission.type !== posttestSubmissionType && submission.type !== workbookAttemptType)) return;
    const attempt = tryOr(() => workbookAttempt(submission.value));
    return attempt && { submission, attempt };
  };
  type Submission = NonNullable<Awaited<ReturnType<typeof readAttempt>>>;
  const preparePage = async (page: readonly Submission[]) => {
    const papers = new Set<FactId>(), inline = new Set<FactId>(), refs = new Set<FactId>();
    const first: FactId[] = [];
    for (const { submission, attempt } of page) {
      if (submission.type !== workbookAttemptType) continue;
      if (submission.ref.rev === 1 && submission.ref.learner === tx.learner) first.push(submission.ref.id);
      const paperId = factId(attempt.paperId);
      papers.add(paperId);
      for (const q of attempt.paper.questions) {
        if (!q.sourceQuestionRef) inline.add(paperId);
        for (const id of q.conceptIds ?? []) refs.add(id);
        refs.add(workbookAppealGradeId({ paperId, attemptId: submission.ref.id, itemId: q.id }, submission.ref.rev));
      }
    }
    await read.preloadFollowing?.([...papers, ...refs]);
    const origins = await listRevisionProvenance(tx, [...papers].map(id => ({ id, rev: 1 as Revision })));
    for (const row of origins) paperTicks.set(row.id, row.tick);
    await readItem.preload([...inline]);
    return first.length ? firstWorkbookBirths(tx, first) : undefined;
  };
  const openAttempt = async (
    { submission, attempt }: Submission, births: Awaited<ReturnType<typeof preparePage>>,
  ) => {
    const id = submission.ref.id;
    const { paper } = attempt;
    const releases = Map.groupBy(paper.assessmentRelease?.items ?? [], item => item.itemId);
    const questions = [];
    for (const question of paper.questions) {
      const basis = intakeBasisOf(question);
      if (basis && (!question.conceptIds?.length || !await currentIntakeBasis(read, basis, window?.held))) {
        question.conceptIds?.forEach(id => missing.add(id));
        continue;
      }
      const matched = basis ? [] : await match(question.sourceQuestionRef);
      if (question.kind !== 'bank' && question.sourceQuestionRef) {
        const ref = question.sourceQuestionRef;
        const source = await openFactOrNull(read, factId(ref.id), { mode: 'pinned', rev: ref.rev }, unavailable);
        if (!source || window?.held?.has(ref.id) || !matchesSourceQuestion(source, question)) {
          unresolved.add(id);
          continue;
        }
      }
      if (question.sourceQuestionRef && !matched.length && !question.conceptIds?.length) unresolved.add(id);
      const releaseCriteria = releases.get(question.id)?.[0]?.criteria;
      const masteryCriteria = releaseCriteria?.filter(countsTowardWorkbookMastery);
      if (masteryCriteria?.length === 0) continue;
      const topics = window?.concepts;
      if (topics && !matched.some(link => topics.has(link.conceptId)) && !await matchesTopic([
        ...(question.conceptIds ?? []),
        ...(masteryCriteria?.flatMap(c => c.kcLinks?.map(link => link.kcId) ?? []) ?? []),
      ], topics)) continue;
      if (matched.length || question.conceptIds?.length || masteryCriteria?.some(c => c.kcLinks?.length)) {
        const excluded = releaseCriteria?.length !== masteryCriteria?.length;
        questions.push({ question, matched, releaseCriteria: masteryCriteria, excluded });
      }
    }
    if (!questions.length) return;
    const cached = births?.get(id);
    const birth = cached && cached.submittedAt === attempt.submittedAt
      ? cached : await verifiedWorkbookBirth(tx, submission, attempt.submittedAt);
    const resolved = !unresolved.has(id) && questions.length === paper.questions.length;
    return { submission, attempt, questions, birth, resolved };
  };
  type ConceptAttempt = NonNullable<Awaited<ReturnType<typeof openAttempt>>>;
  const appendPosttest = async ({ submission, attempt, questions, birth, resolved }: ConceptAttempt) => {
    const markIncomplete = (items: typeof questions) => {
      for (const { matched } of items) for (const link of matched) incompleteConceptIds.add(link.conceptId);
    };
    if (!birth) return markIncomplete(questions);
    const cutoff = birth.tick;
    const opened = await catchUnavailable(async () => {
      const issuanceFact = await read.fact(factId(attempt.paperId), { mode: 'following' });
      if (issuanceFact.type !== posttestIssuanceType) return null;
      const issuance = posttestIssuance(issuanceFact.value);
      const paperFact = await read.fact(issuance.paper.id, { mode: 'following' });
      if (paperFact.type !== retentionPaperType || paperFact.ref.rev !== issuance.paper.rev ||
          paperFact.accessEpoch !== issuance.paperEpoch) return;
      return { issuanceFact, issuance, paperFact, paper: await issuedPosttestPaper(read, issuance) };
    }, unavailable);
    if (opened === undefined) return markIncomplete(questions);
    if (!opened) return;
    const { issuanceFact, issuance, paperFact, paper } = opened;
    const item = questions.find(({ question }) => question.id === issuance.itemId);
    if (!item) return;
    const issuanceId = issuanceFact.ref.id;
    const started = await factBirthTick(tx, issuanceId);
    if (!started) return markIncomplete([item]);
    const target = workbookRetentionTarget(paper, { id: paperFact.ref.id, rev: issuance.paper.rev }, issuance.itemId);
    const process = await readControlledWorkbookHelp(
      tx, read, { target, submission: submission.ref, issuanceId, started, cutoff },
      async releaseId => (await following(releaseId))?.ref,
      async (_, { controlledBasis, content }) => {
        if (controlledBasis) return reopenControlledHelpBasis(read, tx.learner, controlledBasis);
        await read.fact(content.id, { mode: 'pinned', rev: content.rev });
        return true;
      },
      unavailable,
    );
    const outcome = feedbackOutcome(attempt, issuance.itemId);
    if (resolved && questions.length === 1 && item.matched.length && outcome !== 'unknown' &&
        process.exposure.kind !== 'unknown') readable.add(submission.ref.id);
    appendEvidence(attempts, item.matched, {
      ...(item.question.prompt.trim() && { promptKey: stableId(item.question.prompt.normalize('NFC').trim()) }),
      submission: factRefMeta(submission), occurredAt: attempt.submittedAt, recordedTick: cutoff,
      itemId: issuance.itemId, outcome,
      ...(process.exposure.kind === 'exposed' && { helpRefs: process.exposure.refs }),
      exposure: process.exposure.kind, helpLevel: process.helpLevel, basisRefs: [factRefMeta(issuanceFact), factRefMeta(paperFact)],
    });
  };
  const appendWorkbook = async (
    { submission, attempt, questions, birth, resolved }: ConceptAttempt, correctionsByItem: Corrections,
  ) => {
    let complete = resolved;
    const markMissing = (items: typeof questions) => {
      complete = false;
      for (const { question, matched, releaseCriteria } of items) {
        question.conceptIds?.forEach(id => missing.add(id));
        matched.forEach(link => missing.add(link.conceptId));
        releaseCriteria?.forEach(c => c.kcLinks?.forEach(link => missing.add(link.kcId)));
      }
    };
    if (!birth) return markMissing(questions);
    const original = { submission: factRefMeta(submission), occurredAt: attempt.submittedAt, recordedTick: birth.tick };
    const paperFact = await following(attempt.paperId);
    if (paperFact?.type !== workbookPaperType || !sameWorkbookJson(workbookPaper(paperFact.value), attempt.paper)) {
      return markMissing(questions);
    }
    const paperBirth = await paperTick(paperFact.ref.id);
    if (!paperBirth) return markMissing(questions);
    const assessments = new Map<string, NonNullable<ConceptEvidenceRow['assessment']>>();
    const formal = window?.concepts && !attempt.paper.assessmentRelease ? undefined :
      await verifiedFormalItems(tx, read, submission, attempt.paper.assessmentRelease?.releaseRef, unavailable);
    const rubricRows = memoAsync(() => querySlotDerivations(tx, {
      mode: 'effective', slotType: workbookRubricAssessmentType, attemptId: submission.ref.id, paperId: attempt.paperId,
      ...(window?.concepts && { slotKeys: questions.flatMap(({ question }) => question.kind === 'rubric'
        ? [stableId(...rubricAssessmentIdentity(submission.ref.id, question))] : []) }),
    }));
    const rubricOutcome = async (question: WorkbookRubricQuestion) => {
      for (const row of await rubricRows()) {
        const assessment = tryOr(() => workbookRubricAssessment(row.value));
        if (!assessment || !matchingRubricAssessment(attempt, question, assessment, submission.ref.id) ||
            row.slot_key !== stableId(...rubricAssessmentIdentity(submission.ref.id, question))) continue;
        const basis = await workbookRubricBasis(gradeReader, paperFact.ref.id, submission.ref.id, question.id, lookup);
        if (!basis || basis.inputs.some(input => window?.held?.has(input.id)) ||
            !await verifyPinnedManifestInputs(read, row.manifest, unavailable, basis.inputs)) continue;
        assessments.set(question.id, {
          slotType: workbookRubricAssessmentType, slotKey: row.slot_key, derivationId: derivationId(row.id),
        });
        const scoreNorm = assessment.score && assessment.score.earned / assessment.score.maximum;
        return { outcome: assessment.verdict, scoreNorm };
      }
      return undefined;
    };
    const itemGrade = async ({ question, matched, releaseCriteria, excluded }: typeof questions[number]) => {
      const appeal = excluded ? undefined : await readWorkbookAppealGrade(read, attempt.paperId, submission.ref, question.id);
      if (appeal) {
        const matchedIds = new Set(matched.map(link => link.conceptId));
        const links = releaseCriteria?.flatMap(c => c.kcLinks ?? []) ?? [];
        for (const { kcId } of links) {
          if (!matchedIds.has(kcId) && (!topics || topics.has(kcId))) incompleteConceptIds.add(kcId);
        }
        const scoreNorm = appeal.score && appeal.score.earned / appeal.score.maximum;
        return { outcome: appeal.verdict, scoreNorm, projected: undefined, appeal };
      }
      const projected = formal?.project(question.id, releaseCriteria);
      if (projected && formal) assessments.set(question.id, formal.ref);
      const outcome = projected?.outcome ?? feedbackOutcome(attempt, question.id);
      if (!projected && outcome === 'unknown' && question.kind === 'rubric') {
        const grade = await rubricOutcome(question);
        if (grade) return { ...grade, projected, appeal };
      }
      return { outcome, scoreNorm: projected?.scoreNorm, projected, appeal };
    };
    await preloadWorkbookAppeals(read, attempt.paperId, submission.ref, questions.filter(q => !q.excluded).map(q => q.question));
    for (const item of questions) {
      const { question, matched } = item;
      const { process, unassistedRetry } = await readItem(
        submission.ref, paperFact.ref, question.id, birth.tick, paperBirth,
        window?.concepts || window?.appendedSubmissionIds ? question : undefined,
      );
      if (unassistedRetry) unassistedRetries.add(`${submission.ref.id}:${submission.ref.rev}:${question.id}`);
      if (process.exposure.kind === 'unknown') {
        markMissing([item]);
        continue;
      }
      const { outcome, scoreNorm, projected, appeal } = await itemGrade(item);
      const authorized = await authorizeConceptTargets(
        openConcept, matched, question, paperFact.ref, outcome, projected?.criteria,
      );
      if (!authorized?.targets.length) {
        markMissing([item]);
        continue;
      }
      const { targets, authorizedCriteria } = authorized;
      if (!authorized.complete) complete = false;
      const sources = [factRefMeta(paperFact), ...authorized.witnesses];
      if (question.kind !== 'bank' && question.intakeBasis) {
        for (const { id, rev, type } of question.intakeBasis) {
          if (!question.conceptIds?.includes(id)) sources.push({ id, rev, type });
        }
      }
      const basisRefs = [...sources];
      if (appeal) basisRefs.push({ ...appeal.ref, type: workbookAppealGradeType }, ...appeal.basisRefs);
      appendEvidence(attempts, targets, {
        ...(question.prompt.trim() && { promptKey: stableId(question.prompt.normalize('NFC').trim()) }),
        ...original, itemId: question.id, outcome, exposure: process.exposure.kind, helpLevel: process.helpLevel, basisRefs,
        ...(process.exposure.kind === 'exposed' && { helpRefs: process.exposure.refs }),
        ...(assessments.has(question.id) && { assessment: assessments.get(question.id)! }),
        ...(scoreNorm != null && { scoreNorm }),
        ...(projected?.errorStage && { errorStage: projected.errorStage }),
        ...(authorizedCriteria?.length && { criteria: authorizedCriteria }),
        ...(appeal && { recordedTick: (await listRevisionProvenance(tx, [appeal.ref]))[0]?.tick ?? birth.tick }),
      });
      const corrections = correctionsByItem.get(activityEvidenceEventRef(submission.ref.id, question.id)) ?? [];
      for (const { fact, data } of corrections.filter(row => sameWorkbookCorrectionAttempt(row.data, submission))) {
        appendEvidence(attempts, targets, {
          submission: factRefMeta(fact), itemId: question.id, occurredAt: data.correctedAt,
          recordedTick: (await factBirthTick(tx, fact.ref.id)) ?? birth.tick, outcome: data.verdict,
          exposure: 'exposed', helpLevel: 'solution_seen', evidenceKind: 'correction',
          basisRefs: [...sources, original.submission],
        });
      }
    }
    if (complete) readable.add(submission.ref.id);
  };
  // A complete prefix of local, automatically scored items has no external or later grading dependencies.
  let standalone = !!window?.checkStandalone && !hasCorrections && !windowTruncated;
  scan: for await (const ids of pages()) {
    await read.preloadFollowing?.(ids);
    const corrections: FactId[] = [];
    if (window) {
      for await (const batch of activeFactBatches(lookup, {
        types: [workbookCorrectionType], purpose: window.purpose, correctionAttempts: ids,
      })) corrections.push(...batch);
    }
    for (const batch of factIdBatches(corrections)) await read.preloadFollowing?.(batch);
    const correctionsByItem = unscoped ?? await gradedCorrections(corrections, following);
    const page = new Map<FactId, Submission>();
    const batch = ids.length > 1 && window?.maxRelevantSubmissions === undefined && (window?.concepts || appended);
    if (batch) for (const id of ids) {
      const row = await readAttempt(id);
      if (row) page.set(id, row);
    }
    const births = page.size ? await preparePage([...page.values()]) : undefined;
    for (const id of ids) {
      const row = batch ? page.get(id) : await readAttempt(id);
      const opened = row && await openAttempt(row, births);
      if (!opened) {
        standalone = false;
        continue;
      }
      if (window?.maxRelevantSubmissions !== undefined && ++relevant > window.maxRelevantSubmissions) {
        windowTruncated = true;
        break scan;
      }
      const offset = attempts.length;
      if (opened.submission.type === posttestSubmissionType) await appendPosttest(opened);
      else await appendWorkbook(opened, correctionsByItem);
      if (!standalone) continue;
      const { paper } = opened.attempt;
      const local = attempts.slice(offset);
      standalone = opened.submission.type === workbookAttemptType && !paper.assessmentRelease &&
        !paper.materialId && local.length > 0 &&
        local.every(row => row.exposure === 'independent' && !row.assessment &&
          row.basisRefs.length === 2 && row.basisRefs[1]?.id === row.conceptId) &&
        paper.questions.every(q => (q.kind === 'exact' || q.kind === 'numeric') && !q.sourceQuestionRef &&
          !q.intakeBasis && !q.sharedMaterials?.length && !!q.conceptIds?.length &&
          q.conceptIds.every(kc => local.some(row => row.itemId === q.id && row.conceptId === kc)));
    }
  }
  const guarded = window?.omitNovelty || windowTruncated ? attempts.map(row => ({ ...row, uncertainNovelty: true }))
    : limit === undefined
    ? await guardNovelty(tx, links, readable, attempts, missing, unresolved, topics !== undefined) : attempts;
  return {
    attempts: guarded, incompleteConceptIds, windowTruncated, unassistedRetries,
    ...(standalone && { standalone }),
  };
}

type PaperSlot = {
  index: number; id: string; conceptIds: readonly FactId[];
  source: WorkbookQuestion['sourceQuestionRef']; basis: ReturnType<typeof intakeBasisOf>;
};
type PaperCandidate = { rev: Revision; title: string; materialId: string | null; slots: PaperSlot[] };
export type PaperCandidates = ReadonlyMap<FactId, PaperCandidate>;

function* factIdBatches(ids: readonly FactId[]) {
  for (let i = 0; i < ids.length; i += 256) yield ids.slice(i, i + 256);
}

export async function readPaperConceptQuestions(
  tx: ActivityEvidenceReadScope, read: ActivityFactReader, unavailable: (error: unknown) => boolean,
  purpose: string, graph: Pick<AuthorizedKnowledgeGraph, 'nodes' | 'questionConceptLinks' | 'redirects'>,
  held: ReadonlySet<string>,
  candidates?: PaperCandidates,
) {
  const concepts = new Set(graph.nodes.map(node => node.id));
  const canonicalId = (id: FactId) => graph.redirects.get(id) ?? id;
  const links = graph.questionConceptLinks;
  const match = matchConceptLinks(read, links, unavailable, purpose === 'storage' ? tx : undefined);
  const byConcept = new Map<FactId, { id: string; title: string; paperId: string }[]>();
  const selected = new Map<FactId, PaperCandidate>();
  if (!concepts.size) return { byConcept, selected };
  const batches = candidates ? factIdBatches([...candidates.keys()])
    : activeFactBatches(asReadTx(tx), {
      types: [workbookPaperType], purpose, workbookTargets: workbookTargets(concepts, links),
    });
  for await (const paperIds of batches) {
    await read.preloadFollowing?.(paperIds);
    const batch = new Map<FactId, PaperCandidate>();
    const sources = new Set<FactId>();
    for (const id of paperIds) {
      if (held.has(id)) continue;
      const fact = await openFactOrNull(read, id, { mode: 'following' }, unavailable);
      if (fact?.type !== workbookPaperType) continue;
      // 同一快照只复用命中的冻结题位。教学读取仍须重开原卷，核对材料、依据和教学图的边。
      const cached = candidates?.get(id);
      if (cached && cached.rev !== fact.ref.rev) continue;
      const paper = cached ?? tryOr(() => workbookPaper(fact.value));
      if (!paper || (paper.materialId && held.has(paper.materialId))) continue;
      const items = 'slots' in paper ? paper.slots : paper.questions.flatMap((q, index) => q.conceptIds?.length
        ? [{ index, id: q.id, conceptIds: q.conceptIds, source: q.sourceQuestionRef, basis: intakeBasisOf(q) }] : []);
      const slots: PaperSlot[] = [];
      for (const item of items) {
        const visible = item.conceptIds.filter(id => !held.has(id) && concepts.has(canonicalId(id)));
        if (!visible.length) continue;
        const authorized = item.source && new Set((await match(item.source)).map(link => link.conceptId));
        // 缓存原始 ID，切换用途后必须经新图谱重新授权。
        const conceptIds = visible.filter(id => !authorized || authorized.has(canonicalId(id)));
        if (!conceptIds.length || item.basis?.some(ref => held.has(ref.id))) continue;
        for (const ref of item.basis ?? []) sources.add(ref.id);
        slots.push({ ...item, conceptIds });
      }
      if (!slots.length) continue;
      batch.set(id, { rev: fact.ref.rev, title: paper.title, materialId: paper.materialId, slots });
      if (paper.materialId) sources.add(factId(paper.materialId));
    }
    await read.preloadFollowing?.([...sources]);
    for (const [id, paper] of batch) {
      if (!await paperMaterialReadable(read, held, paper.materialId, unavailable)) continue;
      const accepted: PaperSlot[] = [];
      for (const slot of paper.slots) {
        if (slot.basis && !await currentIntakeBasis(read, slot.basis, held)) continue;
        const item = {
          id: slot.source?.id ?? `${id}#${slot.id}`, paperId: id, title: `${paper.title} · 第 ${slot.index + 1} 题`,
        };
        const canonical = new Set(slot.conceptIds.map(canonicalId));
        for (const cid of canonical) pushToMap(byConcept, cid, item);
        if (!candidates) accepted.push(slot);
      }
      if (accepted.length) selected.set(id, { ...paper, slots: accepted });
    }
  }
  return { byConcept, selected };
}

export function conceptForecastSignals(
  entries: readonly {
    readonly view: { readonly kind: string; readonly effectiveTick: Tick };
    readonly forecast: RetentionForecast;
    readonly facts: readonly {
      readonly fact: FactSnapshot;
      readonly input?: { readonly mode: 'pinned' | 'following' };
    }[];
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
    const fitStatus = readParameterFitStatus(estimate.fitStatus);
    return [{
      effectiveTick: view.effectiveTick, observedThrough: input.observedThrough, probability: estimate.probability,
      interval: estimate.interval,
      ...(estimate.controlState?.cramming_risk === true ? { crammingRisk: true } : {}),
      ...projectInterference(estimate.controlState),
      ...(crossingAt ? { crossingAt } : {}), ...(estimate.bucket?.kcId ? { kcId: estimate.bucket.kcId } : {}),
      ...(fitStatus ? { fitStatus } : {}),
      ...(typeof estimate.stabilityDays === 'number' ? { stabilityDays: estimate.stabilityDays } : {}),
      paperQuestionIds: ref ? [`${ref.id}:${ref.rev}`] : [],
      basisRefs: facts.map(({ fact }) => factRefMeta(fact)),
      basisWitnesses: facts.map(({ fact, input }) => ({
        ...fact.ref, type: fact.type, accessEpoch: fact.accessEpoch, mode: input?.mode ?? 'following',
      })),
    }];
  });
  return extractConceptForecastSignals(rows, new Set(conceptIds), conceptsByQuestion);
}
