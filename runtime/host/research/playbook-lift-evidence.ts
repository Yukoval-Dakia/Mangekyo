import { MissingSlotInputs } from '../../../kernel/src/derivations/gather.ts';
import { readCurrentValueDerivations } from '../../../kernel/src/derivations/revalidate.ts';
import {
  readAvailable, type DerivationId, type FactId, type FactSnapshot, type LearnerId,
  type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '../../../kernel/src/host-api.ts';
import { posttestIssuance, posttestIssuanceType, posttestSubmissionType } from '../../../modules/activity/views/retention-posttest.ts';
import { workbookAttempt, workbookAttemptType } from '../../../modules/activity/views/workbook-values.ts';
import type { LiftExposureInput, WitnessRef } from '../../../modules/learner/intervention-lift.ts';
import { playbook, playbookType } from '../../../modules/learner/playbook.ts';
import { againstFrozenTarget } from '../../../modules/learner/retention-view.ts';
import type { RetentionForecast, RetentionObservation, RetentionTarget } from '../../../modules/learner/views/retention.ts';
import {
  canonicalInstant, finiteProbability, isRecord, isResearchUnavailable, listLiveFacts, MS_PER_DAY, purposeAllows, safeInstant, trySync,
} from './research-shared.ts';
import { readPosttestIssuance } from './retention-posttest.ts';
import { openRetentionTarget, readItemDimensions, readWorkbookObservation } from './retention-workbook.ts';

const MAX_EPISODES = 512;
const MAX_ATTEMPTS_PER_EPISODE = 64;
const MAX_FORECASTS = 512;
const UNAVAILABLE_STATUSES = [403, 404, 409, 422] as const;
const exposureSourceTypes = new Set([
  'activity.studyTurn', 'study.turn', 'activity.artifactAction', 'activity.organizerNote', 'activity.organizerSaveNote', 'activity.retentionPosttest',
]);
export const liftEvidencePurpose = 'background-research';

export type LiftExposureRow = { readonly factId: FactId; readonly rev: Revision; readonly eventSource: FactId; readonly recordedAt: string; readonly coExposureCount: number };
export type LiftAttemptObservation = {
  readonly submission: WitnessRef; readonly paperId: FactId; readonly paperRev: Revision; readonly itemId: string; readonly submittedAt: string;
  readonly admittedAt: Tick; readonly result: 'correct' | 'incorrect'; readonly score: number; readonly novelty: 'same' | 'isomorphic' | 'transfer'; readonly concepts: readonly string[];
};
export type LiftForecastRow = { readonly id: DerivationId; readonly key: string; readonly forecast: RetentionForecast };
export type LiftEvidenceReader = {
  readonly learner: LearnerId; readonly cutoff: Tick; readonly fact: ReadContext['fact'];
  readonly exposures: (playbookId: FactId, version: number, asOf: string) => Promise<readonly LiftExposureRow[]>;
  readonly attemptIds: (from: string, through: string) => Promise<readonly FactId[]>;
  readonly observeAttempt: (attemptId: FactId, itemId?: string) => Promise<LiftAttemptObservation | null>;
  readonly attemptItems?: (attemptId: FactId) => Promise<readonly string[]>;
  readonly observePosttest: (attemptId: FactId, forecast: LiftForecastRow) => Promise<LiftAttemptObservation | null>;
  readonly forecasts: () => Promise<readonly LiftForecastRow[]>;
  readonly forecast: (key: string) => Promise<LiftForecastRow | null>;
};
export type LiftArmLink = {
  readonly intervention: WitnessRef; readonly deliveredAt: string; readonly plannedAt: string; readonly plannedBaselineItem: string;
  readonly plannedPosttestItem: string; readonly comparisonKey: string; readonly forecastKey: string; readonly baseline: WitnessRef; readonly posttest: WitnessRef;
};
export type LiftPairArm = {
  readonly submission: WitnessRef; readonly occurredAt: string; readonly score: number | null; readonly independent: boolean;
  readonly item?: string; readonly comparisonKey?: string; readonly novelty?: 'same' | 'isomorphic' | 'transfer';
};
export type LiftPairAssembly = {
  readonly intervention: WitnessRef; readonly deliveredAt: string; readonly plannedAt?: string; readonly plannedBaselineItem: string;
  readonly plannedPosttestItem: string; readonly comparisonKey: string; readonly baseline: LiftPairArm | null; readonly posttest: LiftPairArm | null;
};

const unavailable = (error: unknown) => isResearchUnavailable(error, UNAVAILABLE_STATUSES);
const sourceWitness = (s: FactSnapshot): WitnessRef => ({ id: s.ref.id, rev: s.ref.rev, accessEpoch: s.accessEpoch });
const sameWitness = (a: { rev: number; accessEpoch: string }, b: WitnessRef) => a.rev === b.rev && a.accessEpoch === b.accessEpoch;
export const liftComparisonKey = (t: RetentionTarget): string => JSON.stringify([t.paper.id, t.paper.rev, t.itemId, t.condition, t.gradingVersion]);

const cognitionProbability = (f: RetentionForecast): number | null =>
  f.method.id === 'cognition' && f.method.version === '6.1' && f.estimate.kind === 'probabilistic' && finiteProbability(f.estimate.probability)
    ? f.estimate.probability : null;

export function selectCognitionPrior(
  rows: readonly LiftForecastRow[],
  obs: Pick<LiftAttemptObservation, 'paperId' | 'paperRev' | 'itemId' | 'submittedAt' | 'admittedAt'>,
  triggerConcepts: readonly string[],
): LiftForecastRow | null {
  const submittedMs = canonicalInstant(obs.submittedAt, 'Lift 证据时刻无效。');
  const admittedAt = BigInt(obs.admittedAt);
  const eligible = rows.filter(({ forecast }) => {
    const { target, window, observedThrough } = forecast.input;
    const requestedMs = safeInstant(window.requestedAt);
    return cognitionProbability(forecast) !== null &&
      target.paper.id === obs.paperId && target.paper.rev === obs.paperRev && target.itemId === obs.itemId && target.condition === 'same-item' &&
      Number.isFinite(requestedMs) && requestedMs <= submittedMs &&
      typeof observedThrough === 'string' && /^(0|[1-9][0-9]*)$/.test(observedThrough) && BigInt(observedThrough) < admittedAt &&
      (target.dimensions?.kcId === undefined || triggerConcepts.includes(target.dimensions.kcId));
  });
  eligible.sort((a, b) =>
    safeInstant(b.forecast.input.window.requestedAt) - safeInstant(a.forecast.input.window.requestedAt) ||
    Number(BigInt(b.forecast.input.observedThrough) > BigInt(a.forecast.input.observedThrough)) - Number(BigInt(b.forecast.input.observedThrough) < BigInt(a.forecast.input.observedThrough)) ||
    a.key.localeCompare(b.key) || a.id.localeCompare(b.id));
  return eligible[0] ?? null;
}

async function readIfAvailable<T>(load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    if (unavailable(error)) return null;
    throw error;
  }
}

export async function reopenLiftEpisodes(
  reader: LiftEvidenceReader,
  identity: { readonly id: FactId; readonly version: number; readonly strategyId: string; readonly polarity: 'effective' | 'anti_pattern' },
  asOf: string,
): Promise<readonly LiftExposureInput[]> {
  const rows = [...await reader.exposures(identity.id, identity.version, asOf)]
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt) || a.eventSource.localeCompare(b.eventSource));
  const asOfMs = canonicalInstant(asOf, 'Lift 证据时刻无效。');
  const episodes: LiftExposureInput[] = [];
  const seenExposures = new Set<string>();
  const seenAttempts = new Set<string>();
  let forecastRows: readonly LiftForecastRow[] | undefined;

  for (const row of rows) {
    if (episodes.length >= MAX_EPISODES) break;
    if (seenExposures.has(row.eventSource)) continue;
    const pbFact = await readIfAvailable(() => reader.fact(identity.id, { mode: 'pinned', rev: row.rev }));
    if (!pbFact || pbFact.type !== playbookType || !purposeAllows(pbFact.purpose, liftEvidencePurpose)) continue;
    const proposal = playbook(pbFact.value, { allowStatus: true });
    if (proposal.version !== identity.version || proposal.strategyId !== identity.strategyId || proposal.polarity !== identity.polarity) continue;
    const source = await readIfAvailable(() => reader.fact(row.eventSource, { mode: 'following' }));
    if (!source || !exposureSourceTypes.has(source.type) || !purposeAllows(source.purpose, liftEvidencePurpose)) continue;
    seenExposures.add(row.eventSource);
    const exposedMs = safeInstant(row.recordedAt);
    if (!Number.isSafeInteger(row.coExposureCount) || row.coExposureCount < 1 || row.coExposureCount > 16 || !Number.isFinite(exposedMs) || exposedMs > asOfMs) continue;
    const fromMs = exposedMs + MS_PER_DAY;
    const throughMs = exposedMs + 21 * MS_PER_DAY;
    const attempts: LiftExposureInput['attempts'][number][] = [];
    for (const attemptId of await reader.attemptIds(new Date(fromMs).toISOString(), new Date(throughMs).toISOString())) {
      if (attempts.length >= MAX_ATTEMPTS_PER_EPISODE || seenAttempts.has(attemptId)) continue;
      const items: LiftExposureInput['attempts'][number][] = [];
      for (const itemId of reader.attemptItems ? await reader.attemptItems(attemptId) : [undefined]) {
        const obs = await reader.observeAttempt(attemptId, itemId);
        if (!obs) continue;
        const occurredMs = canonicalInstant(obs.submittedAt, 'Lift 证据时刻无效。');
        if (occurredMs < fromMs || occurredMs > throughMs || occurredMs > asOfMs) continue;
        if (!proposal.scope.triggerConcepts.length || !obs.concepts.some(c => proposal.scope.triggerConcepts.includes(c))) continue;
        forecastRows ??= await reader.forecasts();
        const prior = selectCognitionPrior(forecastRows, obs, proposal.scope.triggerConcepts);
        const verified = prior && await reader.forecast(prior.key);
        const pPrior = verified ? cognitionProbability(verified.forecast) : null;
        if (pPrior !== null) items.push({ submission: obs.submission, occurredAt: obs.submittedAt, score: obs.score, pPrior });
      }
      if (!items.length) continue;
      attempts.push({
        ...items[0]!, score: items.reduce((s, i) => s + i.score, 0) / items.length, pPrior: items.reduce((s, i) => s + i.pPrior, 0) / items.length,
      });
      seenAttempts.add(attemptId);
    }
    if (attempts.length) {
      episodes.push({ exposure: sourceWitness(source), exposedAt: new Date(exposedMs).toISOString(), feedback: 'used', coExposureCount: row.coExposureCount, attempts });
    }
  }
  return episodes;
}

export async function reopenLiftPairs(reader: LiftEvidenceReader, links: readonly LiftArmLink[]): Promise<readonly LiftPairAssembly[] | null> {
  if (!links.length) return null;
  const pairs: LiftPairAssembly[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (seen.has(link.intervention.id)) continue;
    const plannedMs = safeInstant(link.plannedAt);
    const deliveredMs = safeInstant(link.deliveredAt);
    if (!Number.isFinite(plannedMs) || !Number.isFinite(deliveredMs) || plannedMs >= deliveredMs) continue;
    const intervention = await readIfAvailable(() => reader.fact(link.intervention.id, { mode: 'following' }));
    if (!intervention || !sameWitness({ rev: intervention.ref.rev, accessEpoch: intervention.accessEpoch }, link.intervention) ||
        !purposeAllows(intervention.purpose, liftEvidencePurpose) || intervention.type !== posttestIssuanceType) continue;
    const issuance = trySync(() => posttestIssuance(intervention.value));
    if (!issuance || issuance.forecastKey !== link.forecastKey || issuance.startedAt !== link.deliveredAt || issuance.itemId !== link.plannedPosttestItem) continue;
    const forecastRow = await reader.forecast(link.forecastKey);
    if (!forecastRow) continue;
    const { target, window, observations } = forecastRow.forecast.input;
    if (target.paper.id !== issuance.paper.id || target.itemId !== issuance.itemId || target.itemId !== link.plannedBaselineItem ||
        liftComparisonKey(target) !== link.comparisonKey || safeInstant(window.requestedAt) > deliveredMs ||
        !observations.some(o => o.submission.id === link.baseline.id)) continue;
    const baseline = await reader.observeAttempt(link.baseline.id, link.plannedBaselineItem);
    const baseMs = safeInstant(baseline?.submittedAt ?? '');
    if (!baseline || !sameWitness(baseline.submission, link.baseline) || baseline.paperId !== target.paper.id || baseline.paperRev !== target.paper.rev ||
        baseline.itemId !== link.plannedBaselineItem || baseline.novelty !== 'same' || !Number.isFinite(baseMs) || baseMs >= deliveredMs) continue;
    const posttest = await reader.observePosttest(link.posttest.id, forecastRow);
    const postMs = safeInstant(posttest?.submittedAt ?? '');
    if (!posttest || !sameWitness(posttest.submission, link.posttest) || posttest.paperId !== issuance.paper.id || posttest.itemId !== issuance.itemId ||
        !Number.isFinite(postMs) || postMs < deliveredMs || (posttest.novelty !== 'isomorphic' && posttest.novelty !== 'transfer')) continue;
    const toArm = (obs: LiftAttemptObservation, novelty: 'same' | 'isomorphic' | 'transfer'): LiftPairArm => ({
      submission: obs.submission, occurredAt: obs.submittedAt, score: obs.score, independent: true, item: obs.itemId, comparisonKey: link.comparisonKey, novelty,
    });
    pairs.push({
      intervention: link.intervention, deliveredAt: link.deliveredAt, plannedAt: link.plannedAt,
      plannedBaselineItem: link.plannedBaselineItem, plannedPosttestItem: link.plannedPosttestItem, comparisonKey: link.comparisonKey,
      baseline: toArm(baseline, 'same'), posttest: toArm(posttest, posttest.novelty),
    });
    seen.add(link.intervention.id);
  }
  return pairs.length ? pairs : null;
}

function observationToAttempt(
  fact: FactSnapshot, observation: RetentionObservation, opened: Awaited<ReturnType<typeof openRetentionTarget>>,
): LiftAttemptObservation | null {
  if (observation.exposure.kind !== 'independent' || observation.result === 'unknown') return null;
  const score = observation.scoreNorm ?? (observation.result === 'correct' ? 1 : 0);
  if (!finiteProbability(score)) return null;
  return {
    submission: sourceWitness(fact), paperId: opened.target.paper.id, paperRev: opened.source.ref.rev,
    itemId: opened.target.itemId, submittedAt: observation.submittedAt, admittedAt: observation.admittedAt,
    result: observation.result, score, novelty: 'same', concepts: [],
  };
}

export function createLiftEvidenceReader(tx: ReadTransaction, read: ReadContext, learner: LearnerId, cutoff: Tick): LiftEvidenceReader {
  async function openSubmissionTarget(attemptId: FactId, posttestOnly: boolean, targetItemId?: string) {
    const fact = await read.fact(attemptId, { mode: 'following' });
    if (posttestOnly ? fact.type !== posttestSubmissionType : fact.type !== workbookAttemptType && fact.type !== posttestSubmissionType) return null;
    const attempt = workbookAttempt(fact.value);
    const issued = fact.type === posttestSubmissionType ? await readPosttestIssuance(tx, read, attempt.paperId as FactId) : null;
    const itemId = issued?.issuance.itemId ?? targetItemId;
    if (!itemId) return null;
    return { fact, opened: await openRetentionTarget(tx, read, issued?.issuance.paper.id ?? (attempt.paperId as FactId), itemId) };
  }

  return {
    learner, cutoff, fact: read.fact,
    async exposures(playbookId, version, asOf) {
      const { rows } = await tx.query<{ fact_id: string; rev: number; event_source: string; recorded_at: Date | string; co_exposure_count: number }>(
        `SELECT u.fact_id, u.rev, u.event_source, u.recorded_at, COUNT(DISTINCT shared_fact.id)::int AS co_exposure_count
           FROM memory_utilization u
           JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(u.learner_id,u.fact_id,u.rev)
           LEFT JOIN memory_utilization shared ON shared.learner_id=u.learner_id AND shared.event_source=u.event_source AND shared.feedback='used'
           LEFT JOIN facts shared_fact ON shared_fact.learner_id=shared.learner_id AND shared_fact.id=shared.fact_id AND shared_fact.type='learner.playbook'
          WHERE u.learner_id=$1 AND u.fact_id=$2 AND u.feedback='used' AND r.data->>'version'=$3::text
            AND u.event_source IS NOT NULL AND u.event_source <> u.fact_id AND u.recorded_at <= $4::timestamptz - interval '1 day'
          GROUP BY u.learner_id,u.fact_id,u.rev,u.event_source,u.recorded_at,u.event_id
          ORDER BY u.recorded_at DESC,u.event_id DESC LIMIT $5`,
        [tx.learner, playbookId, String(version), asOf, MAX_EPISODES],
      );
      return rows.map(row => ({
        factId: row.fact_id as FactId, rev: row.rev as Revision, eventSource: row.event_source as FactId,
        recordedAt: new Date(row.recorded_at).toISOString(), coExposureCount: row.co_exposure_count,
      }));
    },
    async attemptIds(from, through) {
      return (await listLiveFacts(tx, { types: [workbookAttemptType, posttestSubmissionType], purpose: liftEvidencePurpose }))
        .map(row => ({ id: row.id, submittedAt: (row.value as { submittedAt?: unknown } | null)?.submittedAt }))
        .filter((row): row is { id: FactId; submittedAt: string } => typeof row.submittedAt === 'string' && row.submittedAt >= from && row.submittedAt <= through)
        .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.id.localeCompare(b.id)).slice(0, 256).map(r => r.id);
    },
    async attemptItems(attemptId) {
      const fact = await readAvailable(() => read.fact(attemptId, { mode: 'following' }));
      if (!fact) return [];
      const attempt = workbookAttempt(fact.value);
      if (fact.type === posttestSubmissionType) {
        const issued = await readAvailable(() => readPosttestIssuance(tx, read, attempt.paperId as FactId));
        return issued ? [issued.issuance.itemId] : [];
      }
      return [...new Set(attempt.feedback.flatMap(item => (item.questionId ? [item.questionId] : [])))];
    },
    observeAttempt: (attemptId, targetItemId) => readIfAvailable(async () => {
      const ctx = await openSubmissionTarget(attemptId, false, targetItemId);
      const projected = ctx && observationToAttempt(ctx.fact, await readWorkbookObservation(tx, read, ctx.opened, attemptId), ctx.opened);
      return projected && { ...projected, concepts: await readItemDimensions(tx, read, ctx!.opened.question.sourceQuestionRef, cutoff) };
    }),
    observePosttest: (attemptId, forecast) => readIfAvailable(async () => {
      const ctx = await openSubmissionTarget(attemptId, true);
      if (!ctx) return null;
      const obs = againstFrozenTarget(await readWorkbookObservation(tx, read, ctx.opened, attemptId, forecast.id), forecast.forecast.input.target);
      const projected = observationToAttempt(ctx.fact, obs, ctx.opened);
      return projected && { ...projected, novelty: obs.novelty === 'fresh-context' ? 'transfer' : obs.novelty === 'variant' ? 'isomorphic' : 'same' };
    }),
    async forecasts() {
      const rows = await readCurrentValueDerivations<RetentionForecast>(tx, 'predict.forecast', MAX_FORECASTS, undefined, undefined, 'learner/retention-forecast@1');
      return rows.flatMap(r => r.deriver === 'learner/retention-forecast@1' && r.value.kind === 'value' && isRecord(r.value.value)
        ? [{ id: r.id as DerivationId, key: r.slot_key, forecast: r.value.value as RetentionForecast }] : []);
    },
    async forecast(key) {
      try {
        const snap = await read.slot({ learner, type: 'predict.forecast', key }, { mode: 'following' });
        return snap.outcome.kind === 'value' && isRecord(snap.outcome.value) ? { id: snap.id, key, forecast: snap.outcome.value as RetentionForecast } : null;
      } catch (error) {
        if (unavailable(error) || error instanceof MissingSlotInputs) return null;
        throw error;
      }
    },
  };
}
