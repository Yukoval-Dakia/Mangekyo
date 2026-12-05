// Production MAN-23 Lift evidence adapters. This module is the read-only
// bridge between the kernel's authorized facts/slots and the frozen
// intervention-lift@2 input shape. It never invents an exposure, an attempt or
// a prior: every value comes from a memory_utilization row, an Activity
// submission adjudicated by the retention authority, or a cognition@6.1
// forecast that was frozen before that submission.
import type {
  DerivationId,
  FactId,
  FactSnapshot,
  LearnerId,
  ReadContext,
  ReadTransaction,
  Revision,
  Tick,
} from '../../kernel/src/host-api.ts';
import {
  FactReadDeniedError,
  FactNotFoundError,
  isFactNotFound,
  isFactReadDenied,
  readAvailable,
} from '../../kernel/src/host-api.ts';
import { MissingSlotInputs } from '../../kernel/src/derivations/gather.ts';
import { posttestIssuance, posttestIssuanceType, posttestSubmissionType } from '../../modules/activity/retention-posttest.ts';
import { workbookAttempt, workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import type { LiftExposureInput, WitnessRef } from '../../modules/learner/intervention-lift.ts';
import { playbook, playbookType } from '../../modules/learner/playbook.ts';
import type { RetentionForecast, RetentionObservation, RetentionTarget } from '../../modules/learner/retention.ts';
import { againstFrozenTarget } from '../../modules/learner/retention-view.ts';
import {
  openRetentionTarget,
  readItemDimensions,
  readWorkbookObservation,
} from './retention-workbook.ts';
import { readPosttestIssuance } from './retention-posttest.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';

const MS_PER_DAY = 86_400_000;
const MAX_EPISODES = 512;
const MAX_ATTEMPTS_PER_EPISODE = 64;
const MAX_FORECASTS = 512;

export const liftEvidencePurpose = 'background-research';

/** A memory_utilization(feedback='used') row discovered for one playbook revision. */
export type LiftExposureRow = {
  readonly factId: FactId;
  readonly rev: Revision;
  readonly eventSource: FactId;
  readonly recordedAt: string;
  readonly coExposureCount: number;
};

/** An Activity submission adjudicated by the existing retention authority. */
export type LiftAttemptObservation = {
  readonly submission: WitnessRef;
  readonly paperId: FactId;
  readonly paperRev: Revision;
  readonly itemId: string;
  readonly submittedAt: string;
  readonly admittedAt: Tick;
  readonly result: 'correct' | 'incorrect';
  readonly score: number;
  readonly novelty: 'same' | 'isomorphic' | 'transfer';
  readonly concepts: readonly string[];
};

export type LiftForecastRow = {
  readonly id: DerivationId;
  readonly key: string;
  readonly forecast: RetentionForecast;
};

/**
 * Read ports for the evidence assembly. The production implementation is
 * DB-backed; tests can supply deterministic fakes. Every fact/slot read goes
 * through `fact`/`forecast` so the kernel gather manifest covers the basis.
 */
export type LiftEvidenceReader = {
  readonly learner: LearnerId;
  readonly cutoff: Tick;
  readonly fact: ReadContext['fact'];
  readonly exposures: (playbookId: FactId, version: number, asOf: string) => Promise<readonly LiftExposureRow[]>;
  readonly attemptIds: (from: string, through: string) => Promise<readonly FactId[]>;
  readonly observeAttempt: (attemptId: FactId, itemId?: string) => Promise<LiftAttemptObservation | null>;
  readonly attemptItems?: (attemptId: FactId) => Promise<readonly string[]>;
  readonly observePosttest: (attemptId: FactId, forecast: LiftForecastRow) => Promise<LiftAttemptObservation | null>;
  readonly forecasts: () => Promise<readonly LiftForecastRow[]>;
  readonly forecast: (key: string) => Promise<LiftForecastRow | null>;
};

/**
 * A host-supplied explicit arm linkage. This is only a candidate: the adapter
 * reopens the forecast, the delivery issuance and both submissions before it
 * lets a pair into lane 2. No link means lane 2 is unknown, never empty-known.
 */
export type LiftArmLink = {
  readonly intervention: WitnessRef;
  readonly deliveredAt: string;
  readonly plannedAt: string;
  readonly plannedBaselineItem: string;
  readonly plannedPosttestItem: string;
  readonly comparisonKey: string;
  readonly forecastKey: string;
  readonly baseline: WitnessRef;
  readonly posttest: WitnessRef;
};

export type LiftPairArm = {
  readonly submission: WitnessRef;
  readonly occurredAt: string;
  readonly score: number | null;
  readonly independent: boolean;
  readonly item?: string;
  readonly comparisonKey?: string;
  readonly novelty?: 'same' | 'isomorphic' | 'transfer';
};

export type LiftPairAssembly = {
  readonly intervention: WitnessRef;
  readonly deliveredAt: string;
  readonly plannedAt?: string;
  readonly plannedBaselineItem: string;
  readonly plannedPosttestItem: string;
  readonly comparisonKey: string;
  readonly baseline: LiftPairArm | null;
  readonly posttest: LiftPairArm | null;
};

const exposureSourceTypes = new Set([
  'activity.studyTurn',
  'study.turn',
  'activity.artifactAction',
  'activity.organizerNote',
  'activity.organizerSaveNote',
  'activity.retentionPosttest',
]);

const purposeAllows = (purposes: readonly string[], required: string) =>
  purposes.includes(required) || purposes.includes('all');

function unavailable(error: unknown): boolean {
  return error instanceof FactReadDeniedError || error instanceof FactNotFoundError ||
    isFactReadDenied(error) || isFactNotFound(error) ||
    error instanceof RequestError && [403, 404, 409, 422].includes(error.status);
}

function canonicalInstant(value: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error('Lift 证据时刻无效。');
  return ms;
}

function safeInstant(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function exposureSourceWitness(source: FactSnapshot): WitnessRef {
  return { id: source.ref.id, rev: source.ref.rev, accessEpoch: source.accessEpoch };
}

function boundedProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Authoritative comparison key derived from the frozen forecast target. */
export function liftComparisonKey(target: RetentionTarget): string {
  return JSON.stringify([
    target.paper.id, target.paper.rev, target.itemId, target.condition, target.gradingVersion,
  ]);
}

function cognitionProbability(forecast: RetentionForecast): number | null {
  const isCognition = forecast.method.id === 'cognition' && forecast.method.version === '6.1';
  if (!isCognition || forecast.estimate.kind !== 'probabilistic' ||
      !boundedProbability(forecast.estimate.probability)) return null;
  return forecast.estimate.probability;
}

function contentBasis(triggerConcepts: readonly string[], concepts: readonly string[]): boolean {
  return triggerConcepts.length > 0 && concepts.some(concept => triggerConcepts.includes(concept));
}

/**
 * Select the latest cognition@6.1 forecast that was frozen before the attempt
 * and matches its exact paper revision and item. A forecast created at or after
 * the submission, or for another paper revision/item, is not a prior.
 */
export function selectCognitionPrior(
  rows: readonly LiftForecastRow[],
  observation: Pick<LiftAttemptObservation, 'paperId' | 'paperRev' | 'itemId' | 'submittedAt' | 'admittedAt'>,
  triggerConcepts: readonly string[],
): LiftForecastRow | null {
  const submittedMs = canonicalInstant(observation.submittedAt);
  const admittedAt = BigInt(observation.admittedAt);
  const eligible = rows.filter(({ forecast }) => {
    const { input } = forecast;
    if (cognitionProbability(forecast) === null) return false;
    if (input.target.paper.id !== observation.paperId || input.target.paper.rev !== observation.paperRev ||
        input.target.itemId !== observation.itemId || input.target.condition !== 'same-item') return false;
    const requestedMs = safeInstant(input.window.requestedAt);
    if (!Number.isFinite(requestedMs) || requestedMs > submittedMs) return false;
    if (typeof input.observedThrough !== 'string' || !/^(0|[1-9][0-9]*)$/.test(input.observedThrough) ||
        BigInt(input.observedThrough) >= admittedAt) return false;
    const forecastConcept = input.target.dimensions?.kcId;
    if (forecastConcept !== undefined && !triggerConcepts.includes(forecastConcept)) return false;
    return true;
  });
  eligible.sort((a, b) => {
    const byRequest = safeInstant(b.forecast.input.window.requestedAt) -
      safeInstant(a.forecast.input.window.requestedAt);
    if (byRequest !== 0) return byRequest;
    const aTick = BigInt(a.forecast.input.observedThrough);
    const bTick = BigInt(b.forecast.input.observedThrough);
    if (aTick !== bTick) return aTick > bTick ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return eligible[0] ?? null;
}

async function openPlaybookRevision(
  reader: LiftEvidenceReader,
  playbookId: FactId,
  version: number,
  rev: Revision,
): Promise<ReturnType<typeof playbook> | null> {
  const fact = await reader.fact(playbookId, { mode: 'pinned', rev });
  if (fact.type !== playbookType || !purposeAllows(fact.purpose, liftEvidencePurpose)) return null;
  const proposal = playbook(fact.value, { allowStatus: true });
  return proposal.version === version ? proposal : null;
}

/**
 * Lane 1: actual memory_utilization(feedback='used') rows, resolved to their
 * authoritative exposure-source revision/purpose, followed by independent
 * attempts whose cognition@6.1 prior was frozen before the submission and
 * whose item concepts share the playbook's content basis.
 */
export async function reopenLiftEpisodes(
  reader: LiftEvidenceReader,
  identity: { readonly id: FactId; readonly version: number; readonly strategyId: string; readonly polarity: 'effective' | 'anti_pattern' },
  asOf: string,
): Promise<readonly LiftExposureInput[]> {
  const rows = [...await reader.exposures(identity.id, identity.version, asOf)].sort((a, b) =>
    b.recordedAt.localeCompare(a.recordedAt) || a.eventSource.localeCompare(b.eventSource));
  const asOfMs = canonicalInstant(asOf);
  const episodes: LiftExposureInput[] = [];
  const seenExposures = new Set<string>();
  const seenAttempts = new Set<string>();
  let forecastRows: readonly LiftForecastRow[] | undefined;

  for (const row of rows) {
    if (episodes.length >= MAX_EPISODES) break;
    if (seenExposures.has(row.eventSource)) continue;
    let proposal: ReturnType<typeof playbook> | null;
    try {
      proposal = await openPlaybookRevision(reader, identity.id, identity.version, row.rev);
    } catch (error) {
      if (unavailable(error)) continue;
      throw error;
    }
    if (!proposal || proposal.strategyId !== identity.strategyId || proposal.polarity !== identity.polarity) continue;
    let source: FactSnapshot;
    try {
      source = await reader.fact(row.eventSource, { mode: 'following' });
    } catch (error) {
      if (unavailable(error)) continue;
      throw error;
    }
    if (!exposureSourceTypes.has(source.type) || !purposeAllows(source.purpose, liftEvidencePurpose)) continue;
    seenExposures.add(row.eventSource);
    if (!Number.isSafeInteger(row.coExposureCount) || row.coExposureCount < 1 || row.coExposureCount > 16) continue;
    const exposedMs = safeInstant(row.recordedAt);
    if (!Number.isFinite(exposedMs)) continue;
    const exposedAt = new Date(exposedMs).toISOString();
    if (exposedMs > asOfMs) continue;
    const from = new Date(exposedMs + 1 * MS_PER_DAY).toISOString();
    const through = new Date(exposedMs + 21 * MS_PER_DAY).toISOString();
    const attempts: LiftExposureInput['attempts'][number][] = [];

    for (const attemptId of await reader.attemptIds(from, through)) {
      if (attempts.length >= MAX_ATTEMPTS_PER_EPISODE || seenAttempts.has(attemptId)) continue;
      const items: LiftExposureInput['attempts'][number][] = [];
      for (const itemId of reader.attemptItems ? await reader.attemptItems(attemptId) : [undefined]) {
        const observation = await reader.observeAttempt(attemptId, itemId);
        if (!observation) continue;
        const occurredMs = canonicalInstant(observation.submittedAt);
        if (occurredMs < canonicalInstant(from) || occurredMs > canonicalInstant(through) || occurredMs > asOfMs) continue;
        if (!contentBasis(proposal.scope.triggerConcepts, observation.concepts)) continue;
        forecastRows ??= await reader.forecasts();
        const prior = selectCognitionPrior(forecastRows, observation, proposal.scope.triggerConcepts);
        if (!prior) continue;
        const verified = await reader.forecast(prior.key);
        if (!verified) continue;
        const pPrior = cognitionProbability(verified.forecast);
        if (pPrior === null) continue;
        items.push({ submission: observation.submission, occurredAt: observation.submittedAt, score: observation.score, pPrior });
      }
      const first = items[0];
      if (!first) continue;
      // Every eligible item contributes, with one statistical weight per submission.
      attempts.push({
        ...first,
        score: items.reduce((sum, item) => sum + item.score, 0) / items.length,
        pPrior: items.reduce((sum, item) => sum + item.pPrior, 0) / items.length,
      });
      seenAttempts.add(attemptId);
    }
    if (!attempts.length) continue;
    episodes.push({
      exposure: exposureSourceWitness(source),
      exposedAt,
      feedback: 'used',
      coExposureCount: row.coExposureCount,
      attempts,
    });
  }
  return episodes;
}

/**
 * Lane 2: only a prospectively frozen explicit arm linkage can enter. Each
 * candidate link is reopened through the forecast, delivery issuance and both
 * submissions; any missing or mismatched link is discarded. An empty result
 * with no valid link returns null so the caller reports lane 2 as unknown.
 */
export async function reopenLiftPairs(
  reader: LiftEvidenceReader,
  links: readonly LiftArmLink[],
): Promise<readonly LiftPairAssembly[] | null> {
  if (!links.length) return null;
  const pairs: LiftPairAssembly[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (seen.has(link.intervention.id)) continue;
    const plannedMs = safeInstant(link.plannedAt);
    const deliveredMs = safeInstant(link.deliveredAt);
    if (!Number.isFinite(plannedMs) || !Number.isFinite(deliveredMs) || plannedMs >= deliveredMs) continue;
    let intervention: FactSnapshot;
    try {
      intervention = await reader.fact(link.intervention.id, { mode: 'following' });
    } catch (error) {
      if (unavailable(error)) continue;
      throw error;
    }
    if (intervention.ref.rev !== link.intervention.rev ||
        intervention.accessEpoch !== link.intervention.accessEpoch ||
        !purposeAllows(intervention.purpose, liftEvidencePurpose) ||
        intervention.type !== posttestIssuanceType) continue;
    let issuance: ReturnType<typeof posttestIssuance>;
    try {
      issuance = posttestIssuance(intervention.value);
    } catch {
      continue;
    }
    if (issuance.forecastKey !== link.forecastKey || issuance.startedAt !== link.deliveredAt ||
        issuance.itemId !== link.plannedPosttestItem) continue;
    const forecastRow = await reader.forecast(link.forecastKey);
    if (!forecastRow) continue;
    const { forecast } = forecastRow;
    const target = forecast.input.target;
    if (target.paper.id !== issuance.paper.id || target.itemId !== issuance.itemId ||
        target.itemId !== link.plannedBaselineItem ||
        liftComparisonKey(target) !== link.comparisonKey ||
        safeInstant(forecast.input.window.requestedAt) > deliveredMs) continue;
    if (!forecast.input.observations.some(observation => observation.submission.id === link.baseline.id)) continue;
    const baseline = await reader.observeAttempt(link.baseline.id, link.plannedBaselineItem);
    const baselineSubmittedMs = safeInstant(baseline?.submittedAt ?? '');
    if (!baseline || baseline.submission.rev !== link.baseline.rev ||
        baseline.submission.accessEpoch !== link.baseline.accessEpoch ||
        baseline.paperId !== target.paper.id || baseline.paperRev !== target.paper.rev ||
        baseline.itemId !== link.plannedBaselineItem || baseline.novelty !== 'same' ||
        !Number.isFinite(baselineSubmittedMs) || baselineSubmittedMs >= deliveredMs) continue;
    const posttest = await reader.observePosttest(link.posttest.id, forecastRow);
    const posttestSubmittedMs = safeInstant(posttest?.submittedAt ?? '');
    if (!posttest || posttest.submission.rev !== link.posttest.rev ||
        posttest.submission.accessEpoch !== link.posttest.accessEpoch ||
        posttest.paperId !== issuance.paper.id || posttest.itemId !== issuance.itemId ||
        !Number.isFinite(posttestSubmittedMs) || posttestSubmittedMs < deliveredMs ||
        (posttest.novelty !== 'isomorphic' && posttest.novelty !== 'transfer')) continue;
    pairs.push({
      intervention: link.intervention,
      deliveredAt: link.deliveredAt,
      plannedAt: link.plannedAt,
      plannedBaselineItem: link.plannedBaselineItem,
      plannedPosttestItem: link.plannedPosttestItem,
      comparisonKey: link.comparisonKey,
      baseline: {
        submission: baseline.submission, occurredAt: baseline.submittedAt, score: baseline.score,
        independent: true, item: baseline.itemId, comparisonKey: link.comparisonKey, novelty: 'same',
      },
      posttest: {
        submission: posttest.submission, occurredAt: posttest.submittedAt, score: posttest.score,
        independent: true, item: posttest.itemId, comparisonKey: link.comparisonKey, novelty: posttest.novelty,
      },
    });
    seen.add(link.intervention.id);
  }
  return pairs.length ? pairs : null;
}

function observationToAttempt(
  fact: FactSnapshot,
  observation: RetentionObservation,
  opened: Awaited<ReturnType<typeof openRetentionTarget>>,
): LiftAttemptObservation | null {
  if (observation.exposure.kind !== 'independent' || observation.result === 'unknown') return null;
  const score = observation.scoreNorm ?? (observation.result === 'correct' ? 1 : 0);
  if (!boundedProbability(score)) return null;
  return {
    submission: exposureSourceWitness(fact),
    paperId: opened.target.paper.id,
    paperRev: opened.source.ref.rev,
    itemId: opened.target.itemId,
    submittedAt: observation.submittedAt,
    admittedAt: observation.admittedAt,
    result: observation.result,
    score,
    novelty: 'same',
    concepts: [],
  };
}

/**
 * DB-backed reader used inside one kernel gather snapshot. `tx` and `read`
 * must come from the same snapshot so every fact the retention authority opens
 * is registered in the gather manifest (basisDigest covers the actual basis).
 */
export function createLiftEvidenceReader(
  tx: ReadTransaction,
  read: ReadContext,
  learner: LearnerId,
  cutoff: Tick,
): LiftEvidenceReader {
  return {
    learner,
    cutoff,
    fact: read.fact,
    async exposures(playbookId, version, asOf) {
      const { rows } = await tx.query<{
        fact_id: string; rev: number; event_source: string; recorded_at: Date | string;
        co_exposure_count: number;
      }>(
        `SELECT u.fact_id, u.rev, u.event_source, u.recorded_at,
                COUNT(DISTINCT shared_fact.id)::int AS co_exposure_count
           FROM memory_utilization u
           JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(u.learner_id,u.fact_id,u.rev)
           LEFT JOIN memory_utilization shared
             ON shared.learner_id=u.learner_id AND shared.event_source=u.event_source AND shared.feedback='used'
           LEFT JOIN facts shared_fact
             ON shared_fact.learner_id=shared.learner_id AND shared_fact.id=shared.fact_id
            AND shared_fact.type='learner.playbook'
          WHERE u.learner_id=$1 AND u.fact_id=$2 AND u.feedback='used'
            AND r.data->>'version'=$3::text AND u.event_source IS NOT NULL
            AND u.event_source <> u.fact_id
            AND u.recorded_at <= $4::timestamptz - interval '1 day'
          GROUP BY u.learner_id,u.fact_id,u.rev,u.event_source,u.recorded_at,u.event_id
          ORDER BY u.recorded_at DESC,u.event_id DESC
          LIMIT $5`,
        [tx.learner, playbookId, String(version), asOf, MAX_EPISODES],
      );
      return rows.map(row => ({
        factId: row.fact_id as FactId,
        rev: row.rev as Revision,
        eventSource: row.event_source as FactId,
        recordedAt: new Date(row.recorded_at).toISOString(),
        coExposureCount: row.co_exposure_count,
      }));
    },
    async attemptIds(from, through) {
      const { rows } = await tx.query<{ id: string }>(
        `SELECT f.id
           FROM facts f
           JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
          WHERE f.learner_id=$1
            AND f.type IN ('activity.workbookAttempt','activity.retentionPosttestSubmission')
            AND f.retracted_rev IS NULL
            AND ($2=ANY(f.purpose) OR 'all'=ANY(f.purpose))
            AND r.data->>'submittedAt' >= $3 AND r.data->>'submittedAt' <= $4
          ORDER BY r.data->>'submittedAt' DESC, f.id
          LIMIT 256`,
        [tx.learner, liftEvidencePurpose, from, through],
      );
      return rows.map(row => row.id as FactId);
    },
    async attemptItems(attemptId) {
      const fact = await readAvailable(() => read.fact(attemptId, { mode: 'following' }));
      if (!fact) return [];
      const attempt = workbookAttempt(fact.value);
      if (fact.type === posttestSubmissionType) {
        const issued = await readAvailable(() => readPosttestIssuance(tx, read, attempt.paperId as FactId));
        return issued ? [issued.issuance.itemId] : [];
      }
      return [...new Set(attempt.feedback.flatMap(item => item.questionId ? [item.questionId] : []))];
    },
    async observeAttempt(attemptId, targetItemId) {
      try {
        const fact = await read.fact(attemptId, { mode: 'following' });
        if (fact.type !== workbookAttemptType && fact.type !== posttestSubmissionType) return null;
        const attempt = workbookAttempt(fact.value);
        const controlled = fact.type === posttestSubmissionType;
        const issued = controlled
          ? await readPosttestIssuance(tx, read, attempt.paperId as FactId)
          : null;
        const itemId = issued?.issuance.itemId ?? targetItemId;
        if (!itemId) return null;
        const paperId = issued?.issuance.paper.id ?? attempt.paperId as FactId;
        const opened = await openRetentionTarget(tx, read, paperId, itemId);
        const observation = await readWorkbookObservation(tx, read, opened, attemptId);
        const projected = observationToAttempt(fact, observation, opened);
        if (!projected) return null;
        const concepts = await readItemDimensions(tx, read, opened.question.sourceQuestionRef, cutoff);
        return { ...projected, concepts };
      } catch (error) {
        if (unavailable(error)) return null;
        throw error;
      }
    },
    async observePosttest(attemptId, forecast) {
      try {
        const fact = await read.fact(attemptId, { mode: 'following' });
        if (fact.type !== posttestSubmissionType) return null;
        const attempt = workbookAttempt(fact.value);
        const issued = await readPosttestIssuance(tx, read, attempt.paperId as FactId);
        const opened = await openRetentionTarget(tx, read, issued.issuance.paper.id, issued.issuance.itemId);
        const observation = againstFrozenTarget(
          await readWorkbookObservation(tx, read, opened, attemptId, forecast.id),
          forecast.forecast.input.target,
        );
        const projected = observationToAttempt(fact, observation, opened);
        if (!projected) return null;
        const novelty = observation.novelty === 'fresh-context' ? 'transfer'
          : observation.novelty === 'variant' ? 'isomorphic' : 'same';
        return { ...projected, novelty };
      } catch (error) {
        if (unavailable(error)) return null;
        throw error;
      }
    },
    async forecasts() {
      const { rows } = await tx.query<{ id: string; slot_key: string; value: unknown }>(
        `SELECT d.id, d.slot_key, d.value
           FROM slot_state s
           JOIN derivations d
             ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,s.current_id)
          WHERE s.learner_id=$1 AND s.slot_type='predict.forecast'
            AND d.lifecycle='effective' AND NOT d.is_shadow AND d.invalidated_tick IS NULL
            AND d.deriver='learner/retention-forecast@1'
          ORDER BY d.effective_tick DESC
          LIMIT $2`,
        [tx.learner, MAX_FORECASTS],
      );
      return rows.flatMap(row => {
        const outcome = row.value as { kind?: unknown; value?: unknown } | null;
        if (!outcome || outcome.kind !== 'value' || !outcome.value ||
            typeof outcome.value !== 'object' || Array.isArray(outcome.value)) return [];
        return [{ id: row.id as DerivationId, key: row.slot_key, forecast: outcome.value as RetentionForecast }];
      });
    },
    async forecast(key) {
      try {
        const snapshot = await read.slot({ learner, type: 'predict.forecast', key }, { mode: 'following' });
        if (snapshot.outcome.kind !== 'value' || !snapshot.outcome.value ||
            typeof snapshot.outcome.value !== 'object' || Array.isArray(snapshot.outcome.value)) return null;
        return { id: snapshot.id, key, forecast: snapshot.outcome.value as RetentionForecast };
      } catch (error) {
        if (unavailable(error) || error instanceof MissingSlotInputs) return null;
        throw error;
      }
    },
  };
}
