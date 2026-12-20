import {
  createCommandReadContext, factId, isFactUnavailable, iterateObjectCatalog, listLiveFactRows,
  listTombstonedIds, manifestFactInputs, parseManifest, readCurrentValueDerivations, revalidateManifest,
  type DerivationId, type FactId, type LiveFactRow, type ReadContext, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { openMountedWorkbookItems } from '@mangekyo/module-activity/views/evidence-read';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import { studyRecordType } from '@mangekyo/module-activity/views/turn-values';
import { workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { parseStudioProject, studioProjectType } from '@mangekyo/module-content/views/critique-project';
import { isUnitScore, type LiftAttemptObservation } from '@mangekyo/module-learner/views/intervention-lift';
import { independentRetentionEvidence, type RetentionForecast } from '@mangekyo/module-learner/views/retention';
import { asRecord } from '@mangekyo/module-plan/views/validation';
import { RequestError } from '../core/endpoint-kit.ts';
import { stableId } from '../core/identity.ts';
import {
  openRetentionTarget, readItemDimensions, readPosttestIssuance,
  readPreSubmitIndependence, readWorkbookObservation, type studioWorkbookEvidence,
} from '../knowledge/posttest-reads.ts';
import { isRestrictedOfferingFact } from './offering-artifact-checks.ts';
import type { LiftForecastRow } from './playbook-lift-runner.ts';
import { isRecord, trySync } from './research-shared.ts';
import type { surfaceBoundary } from './surface-policy.ts';

export const MIN_COHORT = 8;
const UNAVAILABLE_STATUSES: readonly number[] = [403, 404, 409, 422];

export type SurfaceBoundary = Awaited<ReturnType<typeof surfaceBoundary>>;

export type CompletionCredential = Readonly<{
  readonly id: FactId;
  readonly rev: number;
  readonly kind: 'workbook_attempt' | 'posttest' | 'correction' | 'study_record' | 'classroom' | 'studio_draft';
  readonly occurredAt: string;
  readonly independence: 'independent' | 'assisted' | 'unknown';
}>;

export type DelayedIndependentSample = Readonly<{
  readonly submissionId: FactId;
  readonly rev: number;
  readonly lane: 'natural_residue' | 'controlled_posttest';
  readonly occurredAt: string;
  readonly score: number;
  readonly priorOrBaseline: number;
  readonly delta: number;
  readonly novelty?: 'isomorphic' | 'transfer';
}>;

export type AttemptCandidate = Readonly<{
  readonly id: FactId;
  readonly rev: number;
  readonly type: string;
  readonly paperId: FactId;
  readonly resolvedPaperId: FactId;
  readonly materialId: string | null;
  readonly submittedAt: string;
  readonly submittedMs: number;
  readonly itemIds: readonly string[];
  readonly questionIds: ReadonlySet<string>;
  readonly itemSourceQuestionIds: ReadonlyMap<string, string>;
  readonly conceptIds: ReadonlySet<string>;
  readonly hasBankOrSourceRef: boolean;
}>;

export type DomainCandidate = Readonly<{
  readonly id: FactId;
  readonly rev: number;
  readonly kind: CompletionCredential['kind'];
  readonly occurredAt: string;
  readonly occurredMs: number;
  readonly refIds: ReadonlySet<string>;
}>;

export type InspectedAttempt = Readonly<{
  readonly verified: boolean;
  readonly independence: 'independent' | 'assisted' | 'unknown';
  readonly paperId?: FactId;
  readonly sourceQuestionId?: string;
  readonly concepts: readonly string[];
  readonly obs?: LiftAttemptObservation;
}>;

export type ReconciliationEvidenceOps = Pick<
  ReturnType<typeof studioWorkbookEvidence>,
  'openRetentionTarget' | 'readItemDimensions' | 'readWorkbookObservation' | 'readPreSubmitIndependence'
>;

const defaultEvidenceOps: ReconciliationEvidenceOps = {
  openRetentionTarget, readItemDimensions, readWorkbookObservation, readPreSubmitIndependence,
};

export const safeMs = (iso: unknown): number | null => {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

const finiteEpochMs = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? value : null;

export async function available<T>(load: () => Promise<T>): Promise<T | undefined> {
  try {
    return await load();
  } catch (error) {
    if (isFactUnavailable(error)
        || (error instanceof RequestError && UNAVAILABLE_STATUSES.includes(error.status))) {
      return undefined;
    }
    throw error;
  }
}

export async function collectBoundedCatalog(
  tx: ReadTransaction,
  query: Parameters<typeof iterateObjectCatalog>[1],
  maxRows: number,
): Promise<{ readonly rows: LiveFactRow[]; readonly truncated: boolean }> {
  const rows: LiveFactRow[] = [];
  let truncated = false;
  for await (const row of iterateObjectCatalog(tx, query)) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    rows.push(row);
  }
  return { rows, truncated };
}

export async function batchTombstonedIds(tx: ReadTransaction, ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 256) {
    const found = await listTombstonedIds(tx, 'fact', unique.slice(i, i + 256));
    for (const tid of found) out.add(tid);
  }
  return out;
}

export function computeOutcomeDuplicateCounts(
  items: readonly Readonly<{
    readonly completionCredentials: readonly CompletionCredential[];
    readonly delayedIndependent: Readonly<{ readonly comparableSamples: readonly DelayedIndependentSample[] }>;
  }>[],
  delayedSamples: readonly DelayedIndependentSample[],
): Readonly<{
  readonly duplicateOutcomeCount: number;
  readonly duplicateLearningOutcomeCredits: number;
}> {
  const allCredIds = items.flatMap(item => item.completionCredentials.map(cred => cred.id));
  const duplicateCompletionCredits = allCredIds.length - new Set(allCredIds).size;
  const itemSampleIds = items.flatMap(item =>
    item.delayedIndependent.comparableSamples.map(sample => sample.submissionId));
  const duplicateItemSamples = itemSampleIds.length - new Set(itemSampleIds).size;
  const duplicateAggSamples = delayedSamples.length - new Set(delayedSamples.map(s => s.submissionId)).size;
  const duplicateOutcomeCount = Math.max(duplicateItemSamples, duplicateAggSamples);
  const duplicateLearningOutcomeCredits = duplicateCompletionCredits + duplicateOutcomeCount;
  return { duplicateOutcomeCount, duplicateLearningOutcomeCredits };
}

export function evaluateReconciliationInvariants(counts: Readonly<{
  readonly unauthorizedPresentations: number;
  readonly repushedAfterRejection: number;
  readonly focusHijacks: number;
  readonly crossDeviceDuplicateActiveExposures: number;
  readonly duplicateOutcomeCount: number;
  readonly duplicateLearningOutcomeCredits: number;
}>) {
  const duplicateCredits = Math.max(counts.duplicateLearningOutcomeCredits, counts.duplicateOutcomeCount);
  return {
    unauthorizedPresentations: counts.unauthorizedPresentations,
    repushedAfterRejection: counts.repushedAfterRejection,
    focusHijacks: counts.focusHijacks,
    crossDeviceDuplicateActiveExposures: counts.crossDeviceDuplicateActiveExposures,
    duplicateLearningOutcomeCredits: duplicateCredits,
    allZero: counts.unauthorizedPresentations === 0
      && counts.repushedAfterRejection === 0
      && counts.focusHijacks === 0
      && counts.crossDeviceDuplicateActiveExposures === 0
      && counts.duplicateOutcomeCount === 0
      && duplicateCredits === 0,
  };
}

function extractEffectTimeMs(result: unknown, input?: unknown): number | null {
  const objs: unknown[] = [];
  if (isRecord(result)) {
    objs.push(result);
    if (isRecord(result.value)) {
      objs.push(result.value);
      if (isRecord(result.value.output)) objs.push(result.value.output);
    }
  }
  if (isRecord(input)) objs.push(input);
  for (const obj of objs) {
    if (!isRecord(obj)) continue;
    for (const key of ['ranAtMs', 'at', 'recordedAtMs']) {
      const ms = finiteEpochMs(obj[key]);
      if (ms !== null) return ms;
    }
    const iso = safeMs(obj.recordedAt);
    if (iso !== null) return iso;
  }
  return null;
}

export function parseBlindReviewFailure(
  eff: Readonly<{ readonly stepKey: string; readonly input: unknown; readonly result: unknown }>,
  fromMs: number,
  now: number,
): Readonly<{ readonly at: number; readonly verdict: string; readonly dedupKeys: readonly string[] }> | undefined {
  if (!isRecord(eff.result)) return undefined;
  const value = isRecord(eff.result.value) ? eff.result.value : undefined;
  const output = value && isRecord(value.output) ? value.output : undefined;
  const verdict = output && typeof output.verdict === 'string' ? output.verdict.trim() : undefined;
  if (!verdict || verdict === 'pass') return undefined;
  const at = extractEffectTimeMs(eff.result, eff.input);
  if (at === null || at < fromMs || at > now) return undefined;
  const runId = typeof value?.runId === 'string' ? value.runId
    : isRecord(eff.input) && typeof eff.input.runId === 'string' ? eff.input.runId
      : typeof eff.result.runId === 'string' ? eff.result.runId : undefined;
  const dedupKeys = [`step:${eff.stepKey}`, eff.stepKey];
  if (runId) dedupKeys.push(`run:${runId}`, stableId('faculty-child-quality', runId));
  return { at, verdict, dedupKeys };
}

export function summarizeDelayedVerdict(samples: readonly DelayedIndependentSample[]) {
  const n = samples.length;
  if (!n) return { verdict: 'unknown' as const, mean: null, interval: null };
  const mean = Number((samples.reduce((sum, s) => sum + s.delta, 0) / n).toFixed(4));
  if (n < MIN_COHORT) return { verdict: 'unknown' as const, mean, interval: null };
  const radius = Math.sqrt((2 * Math.log(40)) / n);
  const low = Number(Math.max(-1, mean - radius).toFixed(4));
  const high = Number(Math.min(1, mean + radius).toFixed(4));
  const verdict = low > 0 ? 'positive' as const : high < 0 ? 'negative' as const : 'inconclusive' as const;
  return { verdict, mean, interval: [low, high] as const };
}

export async function inspectAttemptItem(
  tx: ReadTransaction,
  read: ReadContext,
  cutoff: Tick,
  candidate: AttemptCandidate,
  itemId: string,
  held: ReadonlySet<string>,
  boundary: SurfaceBoundary,
  evidence: ReconciliationEvidenceOps = defaultEvidenceOps,
): Promise<InspectedAttempt> {
  const unverified: InspectedAttempt = { verified: false, independence: 'unknown', concepts: [] };
  if (held.has(candidate.id) || held.has(candidate.paperId) || held.has(candidate.resolvedPaperId)) {
    return unverified;
  }
  const fact = await available(() => read.fact(candidate.id, { mode: 'following' }));
  if (!fact || held.has(fact.ref.id) || boundary?.excluded(fact.ref.id, fact.value)) return unverified;
  const attempt = trySync(() => workbookAttempt(fact.value));
  if (!attempt) return unverified;
  const issued = fact.type === posttestSubmissionType
    ? await available(() => readPosttestIssuance(tx, read, attempt.paperId as FactId))
    : undefined;
  const paperId = issued?.issuance.paper.id ?? (attempt.paperId as FactId);
  if (held.has(paperId) || boundary?.excluded(paperId, undefined)) return unverified;
  const opened = await available(() => evidence.openRetentionTarget(tx, read, paperId, itemId));
  if (!opened) return unverified;
  const sourceQId = opened.question.sourceQuestionRef?.id;
  if (
    held.has(opened.target.paper.id) || held.has(opened.source.ref.id)
    || (sourceQId && (held.has(sourceQId) || boundary?.excluded(sourceQId, undefined)))
    || boundary?.excluded(opened.source.ref.id, opened.source.value)
  ) return unverified;
  const sourceField = sourceQId ? { sourceQuestionId: sourceQId } : {};
  const concepts = await available(() =>
    evidence.readItemDimensions(tx, read, opened.question.sourceQuestionRef, cutoff)) ?? [];
  if (concepts.some(c => held.has(c) || boundary?.excluded(c, undefined))) return unverified;
  const rawObs = await available(() => evidence.readWorkbookObservation(tx, read, opened, candidate.id));
  if (!rawObs) return { verified: true, independence: 'unknown', paperId, ...sourceField, concepts };
  let resolved = rawObs;
  if (fact.type === workbookAttemptType && resolved.exposure.kind === 'unknown') {
    const paper = { id: opened.target.paper.id, rev: attempt.paperRev ?? opened.target.paper.rev };
    const pre = await available(() =>
      evidence.readPreSubmitIndependence(tx, paper, opened.target.itemId, fact.ref, resolved.admittedAt));
    if (pre) resolved = { ...resolved, exposure: pre.process.exposure, helpLevel: pre.process.helpLevel };
    // Storage-only help records may only downgrade unknown -> assisted; never promote to independent.
    if (resolved.exposure.kind === 'unknown') {
      const storageCheck = await available(() =>
        openMountedWorkbookItems(tx, createCommandReadContext(tx, 'storage'))(
          fact.ref, paper, opened.target.itemId, resolved.admittedAt,
        ));
      if (storageCheck?.process.exposure.kind === 'exposed') {
        resolved = { ...resolved, exposure: storageCheck.process.exposure, helpLevel: storageCheck.process.helpLevel };
      }
    }
  }
  const helped = resolved.exposure.kind === 'exposed'
    || (resolved.helpLevel !== 'independent' && resolved.helpLevel !== 'unknown');
  const independence: InspectedAttempt['independence'] = helped
    ? 'assisted'
    : resolved.exposure.kind === 'independent' ? 'independent' : 'unknown';
  if (independence !== 'independent' || resolved.result === 'unknown') {
    return { verified: true, independence, paperId, ...sourceField, concepts };
  }
  const score = resolved.scoreNorm ?? (resolved.result === 'correct' ? 1 : 0);
  if (!isUnitScore(score)) return { verified: true, independence, paperId, ...sourceField, concepts };
  return {
    verified: true,
    independence: 'independent',
    paperId,
    ...sourceField,
    concepts,
    obs: {
      submission: { id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch },
      paperId: opened.target.paper.id, paperRev: opened.source.ref.rev, itemId: opened.target.itemId,
      submittedAt: resolved.submittedAt, admittedAt: resolved.admittedAt,
      result: resolved.result, score, novelty: 'same', concepts,
    },
  };
}

export async function filterSafeForecasts(
  tx: ReadTransaction,
  rawForecasts: readonly Awaited<ReturnType<typeof readCurrentValueDerivations<RetentionForecast>>>[number][],
  held: ReadonlySet<string>,
  boundary: SurfaceBoundary,
): Promise<LiftForecastRow[]> {
  type ParsedForecast = {
    readonly row: (typeof rawForecasts)[number];
    readonly forecast: RetentionForecast;
    readonly manifest: ReturnType<typeof parseManifest>;
    readonly inputIds: readonly string[];
    readonly targetPaperId?: string;
    readonly kcId?: string;
    readonly evidenceIds: readonly string[];
  };
  const candidates: ParsedForecast[] = [];
  const checkIds: string[] = [];
  const paperIds: string[] = [];
  for (const r of rawForecasts) {
    if (r.value.kind !== 'value' || !isRecord(r.value.value)) continue;
    if (held.has(r.slot_key) || boundary?.excluded(r.slot_key, undefined)) continue;
    const manifest = trySync(() => parseManifest(r.manifest));
    if (!manifest) continue;
    const forecast = r.value.value as RetentionForecast;
    const inputRec = isRecord(forecast.input) ? forecast.input : undefined;
    const targetRec = inputRec && isRecord(inputRec.target) ? inputRec.target : undefined;
    const targetPaperId = targetRec && isRecord(targetRec.paper) && typeof targetRec.paper.id === 'string'
      ? targetRec.paper.id : undefined;
    const kcId = targetRec && isRecord(targetRec.dimensions) && typeof targetRec.dimensions.kcId === 'string'
      ? targetRec.dimensions.kcId : undefined;
    if (targetPaperId && (held.has(targetPaperId) || boundary?.excluded(targetPaperId, undefined))) continue;
    if (kcId && (held.has(kcId) || boundary?.excluded(kcId, undefined))) continue;
    const obsIds = inputRec && Array.isArray(inputRec.observations)
      ? inputRec.observations.flatMap(obs => {
          const sub = isRecord(obs) && isRecord(obs.submission) ? obs.submission.id : undefined;
          return typeof sub === 'string' ? [sub] : [];
        })
      : [];
    const rawEv = inputRec && (Array.isArray(inputRec.observations) || isRecord(inputRec.canonicalEvidence))
      ? trySync(() => independentRetentionEvidence(forecast.input)) ?? []
      : [];
    const evidenceIds = [
      ...obsIds,
      ...rawEv.flatMap(ev => {
        const rec = asRecord(ev);
        return ['id', 'submission_id', 'paper_id']
          .flatMap(k => (typeof rec[k] === 'string' ? [rec[k] as string] : []));
      }),
    ];
    if (evidenceIds.some(eid => held.has(eid) || boundary?.excluded(eid, undefined))) continue;
    const witnesses = await manifestFactInputs(tx, manifest.inputs);
    const inputIds = [...new Set(witnesses.map(w => w.id))];
    if (inputIds.some(iid => held.has(iid) || boundary?.excluded(iid, undefined))) continue;
    checkIds.push(r.slot_key, ...inputIds, ...evidenceIds);
    if (kcId) checkIds.push(kcId);
    if (targetPaperId) {
      checkIds.push(targetPaperId);
      paperIds.push(targetPaperId);
    }
    candidates.push({
      row: r, forecast, manifest, inputIds, evidenceIds,
      ...(targetPaperId ? { targetPaperId } : {}),
      ...(kcId ? { kcId } : {}),
    });
  }
  if (!candidates.length) return [];
  const tombstoned = await batchTombstonedIds(tx, checkIds);
  const livePapers = new Set<string>();
  const uniquePaperIds = [...new Set(paperIds)];
  for (let i = 0; i < uniquePaperIds.length; i += 256) {
    const rows = await listLiveFactRows(tx, { ids: uniquePaperIds.slice(i, i + 256), purpose: 'teaching' });
    for (const row of rows) {
      if (!held.has(row.id) && !boundary?.excluded(row.id, row.data)) livePapers.add(row.id);
    }
  }
  const safe: LiftForecastRow[] = [];
  for (const c of candidates) {
    if (tombstoned.has(c.row.slot_key) || c.inputIds.some(id => tombstoned.has(id))
        || c.evidenceIds.some(id => tombstoned.has(id))
        || (c.kcId && tombstoned.has(c.kcId))) continue;
    if (c.targetPaperId && (tombstoned.has(c.targetPaperId) || !livePapers.has(c.targetPaperId))) continue;
    const verdict = await revalidateManifest(tx, c.manifest, 'teaching');
    if (verdict.kind !== 'valid') continue;
    safe.push({
      id: c.row.id as DerivationId, key: c.row.slot_key,
      effectiveTick: c.row.effective_tick, forecast: c.forecast,
    });
  }
  return safe;
}

export async function parseAttemptCandidates(
  tx: ReadTransaction,
  teaching: ReadContext,
  rows: readonly LiveFactRow[],
  opts: Readonly<{
    readonly earliestVisibleAt: number;
    readonly now: number;
    readonly held: ReadonlySet<string>;
    readonly boundary: SurfaceBoundary;
  }>,
): Promise<AttemptCandidate[]> {
  const out: AttemptCandidate[] = [];
  const { earliestVisibleAt, now, held, boundary } = opts;
  for (const row of rows) {
    if (held.has(row.id) || boundary?.excluded(row.id, row.data)
        || isRestrictedOfferingFact({ type: row.type, value: row.data }, now)) continue;
    const parsed = trySync(() => workbookAttempt(row.data));
    const ms = parsed ? safeMs(parsed.submittedAt) : null;
    if (!parsed || ms === null || ms < earliestVisibleAt || ms > now) continue;
    const rawPaperId = factId(parsed.paperId);
    if (held.has(rawPaperId) || boundary?.excluded(rawPaperId, undefined)) continue;
    const issued = row.type === posttestSubmissionType
      ? await available(() => readPosttestIssuance(tx, teaching, rawPaperId))
      : undefined;
    const resolvedPaperId = issued?.issuance.paper.id ?? rawPaperId;
    if (held.has(resolvedPaperId) || boundary?.excluded(resolvedPaperId, undefined)) continue;
    const questionIds = new Set<string>();
    const itemSourceQuestionIds = new Map<string, string>();
    const allSourceQuestionIds = new Set<string>();
    const conceptIds = new Set<string>();
    const allConceptIds = new Set<string>();
    const selfCheckItems = new Set<string>();
    let hasBankOrSourceRef = false;
    for (const q of parsed.paper.questions) {
      const isSelfCheck = q.kind === 'exact' && q.selfCheck;
      if (q.sourceQuestionRef?.id) allSourceQuestionIds.add(q.sourceQuestionRef.id);
      for (const cid of q.conceptIds ?? []) allConceptIds.add(cid);
      if (isSelfCheck) {
        selfCheckItems.add(q.id);
        continue;
      }
      if (q.sourceQuestionRef?.id) {
        questionIds.add(q.sourceQuestionRef.id);
        itemSourceQuestionIds.set(q.id, q.sourceQuestionRef.id);
        hasBankOrSourceRef = true;
      }
      for (const cid of q.conceptIds ?? []) conceptIds.add(cid);
    }
    for (const relItem of parsed.paper.assessmentRelease?.items ?? []) {
      for (const crit of relItem.criteria) {
        for (const link of crit.kcLinks ?? []) {
          conceptIds.add(link.kcId);
          allConceptIds.add(link.kcId);
        }
      }
    }
    const materialId = parsed.paper.materialId;
    if ((materialId && (held.has(materialId) || boundary?.excluded(materialId, undefined)))
        || [...allSourceQuestionIds].some(qid => held.has(qid) || boundary?.excluded(qid, undefined))
        || [...allConceptIds].some(cid => held.has(cid) || boundary?.excluded(cid, undefined))) {
      continue;
    }
    let itemIds = [...new Set(parsed.feedback.flatMap(f =>
      (f.questionId && !selfCheckItems.has(f.questionId) ? [f.questionId] : [])))];
    if (!itemIds.length && issued && !selfCheckItems.has(issued.issuance.itemId)) {
      itemIds = [issued.issuance.itemId];
    }
    if (!itemIds.length) continue;
    out.push({
      id: row.id, rev: row.currentRev, type: row.type, paperId: rawPaperId, resolvedPaperId,
      materialId, submittedAt: parsed.submittedAt, submittedMs: ms, itemIds,
      questionIds, itemSourceQuestionIds, conceptIds, hasBankOrSourceRef,
    });
  }
  out.sort((a, b) => a.submittedMs - b.submittedMs || a.id.localeCompare(b.id));
  return out;
}

export function parseDomainCandidates(
  rows: readonly LiveFactRow[],
  opts: Readonly<{
    readonly earliestVisibleAt: number;
    readonly now: number;
    readonly held: ReadonlySet<string>;
    readonly boundary: SurfaceBoundary;
  }>,
): DomainCandidate[] {
  const out: DomainCandidate[] = [];
  const { earliestVisibleAt, now, held, boundary } = opts;
  for (const row of rows) {
    if (held.has(row.id) || boundary?.excluded(row.id, row.data)
        || isRestrictedOfferingFact({ type: row.type, value: row.data }, now)) continue;
    if (row.type === workbookCorrectionType) {
      const c = trySync(() => workbookCorrection(row.data));
      const ms = c ? safeMs(c.correctedAt) : null;
      if (!c || ms === null || ms < earliestVisibleAt || ms > now) continue;
      const refs = new Set<string>([row.id, c.attempt.id, c.paperId].filter(Boolean));
      if ([...refs].some(rid => held.has(rid) || boundary?.excluded(rid, undefined))) continue;
      out.push({
        id: row.id, rev: row.currentRev, kind: 'correction',
        occurredAt: new Date(ms).toISOString(), occurredMs: ms, refIds: refs,
      });
    } else if (row.type === studyRecordType) {
      const rec = asRecord(row.data);
      const ms = safeMs(rec.submittedAt) ?? safeMs(rec.recordedAt);
      if (ms === null || ms < earliestVisibleAt || ms > now) continue;
      const refs = new Set<string>([row.id]);
      if (typeof rec.materialId === 'string') refs.add(rec.materialId);
      if (typeof rec.targetId === 'string') refs.add(rec.targetId);
      if (isRecord(rec.offlinePack) && typeof rec.offlinePack.id === 'string') refs.add(rec.offlinePack.id);
      if ([...refs].some(rid => held.has(rid) || boundary?.excluded(rid, undefined))) continue;
      out.push({
        id: row.id, rev: row.currentRev, kind: 'study_record',
        occurredAt: new Date(ms).toISOString(), occurredMs: ms, refIds: refs,
      });
    } else if (row.type === classroomType) {
      const cls = trySync(() => classroomFact(row.data));
      const rec = asRecord(row.data);
      const ms = safeMs(rec.finishedAt);
      if (!cls || ms === null || ms < earliestVisibleAt || ms > now) continue;
      out.push({
        id: row.id, rev: row.currentRev, kind: 'classroom',
        occurredAt: new Date(ms).toISOString(), occurredMs: ms, refIds: new Set([row.id]),
      });
    } else if (row.type === studioProjectType) {
      const proj = trySync(() => parseStudioProject(row.data));
      const ms = proj ? safeMs(proj.updatedAt) : null;
      if (!proj || ms === null || ms < earliestVisibleAt || ms > now || proj.drafts.length < 2) continue;
      out.push({
        id: row.id, rev: row.currentRev, kind: 'studio_draft',
        occurredAt: proj.updatedAt, occurredMs: ms, refIds: new Set([row.id]),
      });
    }
  }
  out.sort((a, b) => a.occurredMs - b.occurredMs || a.id.localeCompare(b.id));
  return out;
}
