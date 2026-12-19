import { playbookDistillerPrompt } from '@mangekyo/teaching/teaching-skills';
import { openModelRead } from '../core/outbound-read.ts';
import type { FacultySpendReservation } from '../core/faculty-model-budget.ts';
import { cleanText, runStructuredSkill, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import { embedTextsLocal } from '@mangekyo/executor-memory-engine/embedding-client';
import { readLinkCandidates } from '@mangekyo/executor-memory-engine/link-before-create';
import { withActivityProgressPulse } from '@mangekyo/temporal';
import type { FlywheelScheduleRequest } from '@mangekyo/kernel';
import {
  cancelWork, commandId, createCommandReadContext, deleteWorkOutboxForWork, derivationId, factId, FactReadDeniedError,
  gatherSnapshot, isUneditedCompanionDraft, listFactIds, MissingSlotInputs, readAvailable, readCoRetrievalNeighbors,
  readCurrentSlotOutcome, readCurrentValueDerivations, readRecordedCommand, readSlotDerivations, requestCatalogedWork, requestWork,
  admitBackgroundTask, sealCandidate,
  stableId, submitCandidate, type CandidateHooks, type CandidatePolicy, type CommandHooks, type Db, type DerivationId,
  type FactId, type FactSnapshot, type GatherContext, type Json, type LearnerId, type LoadedModule,
  type ReadContext, type ReadTransaction, type Revision, type Tick, type WorkRef,
} from '@mangekyo/kernel/host-api';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { turnAllowsBackgroundUnderstanding } from '@mangekyo/module-activity/views/study-values';
import { createLearnerHost, type LearnerHost } from '../core/learner-host.ts';
import {
  insideFrozenPosttestWindow, posttestIssuance, posttestIssuanceType, posttestSubmissionType,
} from '@mangekyo/module-activity/views/retention-posttest';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import {
  acceptInterventionLift, cognitionProbability, inLiftPosttestWindow, interventionLiftType, isTransferNovelty,
  liftAttemptWindow, selectCognitionPrior,
  type ExplicitPairInput, type InterventionLiftV2Input, type LiftAttemptObservation, type LiftExposureInput,
  type LiftForecastRow, type WitnessRef,
} from '@mangekyo/module-learner/views/intervention-lift';
import {
  decideLinkBeforeCreate, linkPlaybookCommand, openReflection, playbook as parsePlaybook, playbookLiftMethod, playbookLiftSlotKey,
  playbookType, playbookValidUntil, proposePlaybookCommand, protectedPlaybook,
} from '@mangekyo/module-learner/views/playbook';
import { againstFrozenTarget } from '@mangekyo/module-learner/views/retention-view';
import liftSlot from '@mangekyo/module-learner/slots/intervention-lift';
import { isAttemptEvidenceType, openWitness } from '@mangekyo/module-learner/views/memory-evidence';
import {
  independentRetentionEvidence, retentionNovelty, type RetentionForecast, type RetentionObservation, type RetentionTarget,
} from '@mangekyo/module-learner/views/retention';
import { endpointDigest, requestError, runAuthorizedModelRoute } from '../core/endpoint-kit.ts';
import { studioHost } from '../core/identity.ts';
import { backgroundBlock, schedule_agent_job } from './schedule-agent-job.ts';
import {
  canonicalInstant, errorMessage, finiteProbability, isRecord, isResearchUnavailable, listLiveFacts,
  openTrackedSource, purposeAllows, recheckFactBasis, runBudgetedFacultyEffect, safeInstant, trySync,
} from './research-shared.ts';
import {
  openRetentionTarget, posttestAttemptFor, posttestIdFor, readComparableWorkbookEvidence, readItemDimensions,
  readPosttestIssuance, readPreSubmitIndependence, readWorkbookObservation, retentionPurpose, studioWorkbookEvidence,
} from '../knowledge/posttest-reads.ts';

export { selectCognitionPrior, type LiftForecastRow };
// Controlled assessments are teaching-only. Distillation still requires background research consent.
export const liftEvidencePurpose = retentionPurpose;
const distillPurpose = 'background-research';
export const liftV2Deriver = playbookLiftMethod;
const MAX_ITEMS = 512;
const ELIGIBLE_STATUSES = new Set(['candidate', 'provisional_effective', 'verified', 'stale_review']);
const UNAVAILABLE_STATUSES = [403, 404, 409, 422] as const;
const exposureSourceTypes = new Set([
  'activity.studyTurn', 'study.turn', 'activity.artifactAction', 'content.textbookPage',
  'activity.organizerNote', 'activity.organizerSaveNote', 'activity.retentionPosttest',
]);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const validCoExposure = (n: number) => Number.isSafeInteger(n) && n >= 1 && n <= 16;
const parseExposureRow = (raw: unknown, expectedFactId: FactId): LiftExposureRow | null => {
  if (!isRecord(raw) || !nonEmpty(raw.factId) || !nonEmpty(raw.eventSource) || !nonEmpty(raw.recordedAt)) return null;
  if (typeof raw.rev !== 'number' || !Number.isSafeInteger(raw.rev) || raw.rev < 1) return null;
  if (typeof raw.coExposureCount !== 'number' || !validCoExposure(raw.coExposureCount)) return null;
  const fId = trySync(() => factId(raw.factId as string));
  const eId = trySync(() => factId(raw.eventSource as string));
  return fId === expectedFactId && eId
    ? { factId: fId, rev: raw.rev as Revision, eventSource: eId, recordedAt: raw.recordedAt, coExposureCount: raw.coExposureCount }
    : null;
};
const sourceWitness = (s: FactSnapshot): WitnessRef => ({ id: s.ref.id, rev: s.ref.rev, accessEpoch: s.accessEpoch });
const sameWitness = (a: { rev: number; accessEpoch: string }, b: WitnessRef) => a.rev === b.rev && a.accessEpoch === b.accessEpoch;
const resolveAsOf = (asOf?: string, now?: () => Date) => asOf ?? (now ?? (() => new Date()))().toISOString();
const liftComparisonKey = (t: RetentionTarget): string =>
  JSON.stringify([t.paper.id, t.paper.rev, t.itemId, t.condition, t.gradingVersion]);
const validPlannedDelivery = (plannedAt: string | undefined, deliveredAt: string): number | null => {
  const plannedMs = plannedAt === undefined ? Number.NaN : safeInstant(plannedAt);
  const deliveredMs = safeInstant(deliveredAt);
  return Number.isFinite(plannedMs) && Number.isFinite(deliveredMs) && plannedMs < deliveredMs ? deliveredMs : null;
};

async function readIfAvailable<T>(load: () => Promise<T>, statuses: readonly number[] = UNAVAILABLE_STATUSES): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    if (isResearchUnavailable(error, statuses)) return null;
    throw error;
  }
}

type LiftExposureRow = {
  readonly factId: FactId; readonly rev: Revision; readonly eventSource: FactId;
  readonly recordedAt: string; readonly coExposureCount: number;
};
export type LiftEvidenceReader = {
  readonly learner: LearnerId; readonly cutoff: Tick; readonly fact: ReadContext['fact'];
  readonly rememberExposure?: (row: LiftExposureRow) => void;
  readonly exposures: (playbookId: FactId, version: number, asOf: string) => Promise<readonly LiftExposureRow[]>;
  readonly attemptIds: (from: string, through: string) => Promise<readonly FactId[]>;
  readonly observeAttempt: (
    attemptId: FactId, itemId?: string, target?: RetentionTarget,
  ) => Promise<LiftAttemptObservation | null>;
  readonly attemptItems?: (attemptId: FactId) => Promise<readonly string[]>;
  readonly observePosttest: (attemptId: FactId, forecast: LiftForecastRow) => Promise<LiftAttemptObservation | null>;
  readonly forecasts: () => Promise<readonly LiftForecastRow[]>;
  readonly forecast: (key: string) => Promise<LiftForecastRow | null>;
};
type LiftPairHeader = {
  readonly intervention: WitnessRef; readonly deliveredAt: string;
  readonly plannedBaselineItem: string; readonly plannedPosttestItem: string; readonly comparisonKey: string;
};
export type LiftArmLink = LiftPairHeader & {
  readonly plannedAt: string; readonly forecastKey: string; readonly baseline: WitnessRef; readonly posttest: WitnessRef;
};
type LiftPairArm = {
  readonly submission: WitnessRef; readonly occurredAt: string; readonly score: number | null; readonly independent: boolean;
  readonly item?: string; readonly comparisonKey?: string; readonly novelty?: 'same' | 'isomorphic' | 'transfer';
};
export type LiftPairAssembly = LiftPairHeader & {
  readonly plannedAt?: string; readonly baseline: LiftPairArm | null; readonly posttest: LiftPairArm | null;
};
type LiftLaneState = 'computed' | 'empty' | 'unknown' | 'unavailable';
type LiftLanes = { readonly lane1: LiftLaneState; readonly lane2: LiftLaneState };
type LiftSkipReason =
  | 'no_new_evidence' | 'cohort_unknown' | 'slot_mismatch' | 'derive_failed'
  | 'outcome_unknown' | 'pipeline_incomplete' | 'aborted' | 'already_running';
type LiftRecomputeSkip = {
  readonly status: 'skipped'; readonly playbookId: FactId; readonly detail?: string;
  readonly lanes?: LiftLanes; readonly reason: LiftSkipReason;
};
type LiftComputedBase = {
  readonly playbookId: FactId; readonly verdict: string; readonly derivationId: string; readonly lanes: LiftLanes;
};
export type LiftRecomputeResult =
  | (LiftComputedBase & { readonly status: 'applied' })
  | (LiftComputedBase & { readonly status: 'computed_not_applied'; readonly reason: string })
  | LiftRecomputeSkip;
type PlaybookIdentity = {
  readonly id: FactId; readonly version: number; readonly strategyId: string; readonly polarity: 'effective' | 'anti_pattern';
};
type PlaybookLiftRunnerDeps = {
  readonly db: Db; readonly learner: LearnerId; readonly hooks: CandidateHooks;
  readonly python: {
    readonly derive: (
      deriver: string, input: unknown,
    ) => Promise<{ readonly kind: 'ok'; readonly outcome: unknown } | { readonly kind: 'failed'; readonly reason: string }>;
  };
  readonly reopenPairs?: (
    playbookId: FactId, version: number, asOf: string, reader: LiftEvidenceReader, proposal: ReturnType<typeof parsePlaybook>,
  ) => Promise<readonly LiftPairAssembly[] | null>;
  readonly reopenEpisodes?: (playbookId: FactId, version: number, asOf: string) => Promise<readonly LiftExposureInput[] | null>;
  readonly armLinks?: readonly LiftArmLink[];
  readonly priorLookup?: (submission: WitnessRef, occurredAt: string) => Promise<number | null>;
  readonly executeCommand: (input: {
    readonly type: string; readonly input: unknown; readonly actor: 'learner' | 'companion';
  }) => Promise<unknown>;
  readonly now?: () => Date; readonly maxPlaybooksPerRun?: number; readonly signal?: AbortSignal;
};

const samePlaybookIdentity = (proposal: ReturnType<typeof parsePlaybook>, expected: PlaybookIdentity) =>
  proposal.version === expected.version && proposal.strategyId === expected.strategyId && proposal.polarity === expected.polarity;
const skippedResult = (
  playbookId: FactId, reason: LiftSkipReason, extra?: { readonly lanes?: LiftLanes; readonly detail?: string },
): LiftRecomputeSkip => ({ status: 'skipped', playbookId, reason, ...extra });

async function* liftExposures(
  reader: LiftEvidenceReader, identity: PlaybookIdentity, asOf: string,
) {
  const rows = [...(await reader.exposures(identity.id, identity.version, asOf))].sort(
    (a, b) => b.recordedAt.localeCompare(a.recordedAt) || a.eventSource.localeCompare(b.eventSource),
  );
  const asOfMs = canonicalInstant(asOf, 'Lift 证据时刻无效。');
  const seenExposures = new Set<string>();
  for (const row of rows) {
    if (seenExposures.size >= MAX_ITEMS) break;
    if (seenExposures.has(row.eventSource)) continue;
    const pbFact = await readIfAvailable(() => reader.fact(identity.id, { mode: 'pinned', rev: row.rev }));
    if (!pbFact || pbFact.type !== playbookType || !purposeAllows(pbFact.purpose, distillPurpose)) continue;
    const proposal = parsePlaybook(pbFact.value, { allowStatus: true });
    if (!samePlaybookIdentity(proposal, identity)) continue;
    const source = await readIfAvailable(() => reader.fact(row.eventSource, { mode: 'following' }));
    if (!source || !exposureSourceTypes.has(source.type) || !purposeAllows(source.purpose, distillPurpose)) continue;
    seenExposures.add(row.eventSource);
    const exposedMs = safeInstant(row.recordedAt);
    if (!validCoExposure(row.coExposureCount) || !Number.isFinite(exposedMs) || exposedMs > asOfMs) continue;
    reader.rememberExposure?.(row);
    yield { row, proposal, source, exposedMs };
  }
}

async function reopenLiftEpisodes(
  reader: LiftEvidenceReader, identity: PlaybookIdentity, asOf: string,
): Promise<readonly LiftExposureInput[]> {
  const asOfMs = canonicalInstant(asOf);
  const episodes: LiftExposureInput[] = [];
  const seenAttempts = new Set<string>();
  let forecastRows: readonly LiftForecastRow[] | undefined;
  for await (const { row, proposal, source, exposedMs } of liftExposures(reader, identity, asOf)) {
    const window = liftAttemptWindow(exposedMs, asOfMs, proposal.scope.triggerConcepts);
    const attempts: LiftExposureInput['attempts'][number][] = [];
    for (const attemptId of await reader.attemptIds(window.from, window.through)) {
      if (attempts.length >= 64 || seenAttempts.has(attemptId)) continue;
      const items: LiftExposureInput['attempts'][number][] = [];
      for (const itemId of reader.attemptItems ? await reader.attemptItems(attemptId) : [undefined]) {
        const obs = await reader.observeAttempt(attemptId, itemId);
        if (!obs || !window.matches(obs)) continue;
        forecastRows ??= await reader.forecasts();
        const prior = selectCognitionPrior(forecastRows, obs, proposal.scope.triggerConcepts);
        const verified = prior && (await reader.forecast(prior.key));
        const pPrior = verified ? cognitionProbability(verified.forecast) : null;
        if (pPrior !== null) items.push({ submission: obs.submission, occurredAt: obs.submittedAt, score: obs.score, pPrior });
      }
      if (!items.length) continue;
      attempts.push({
        ...items[0]!,
        score: items.reduce((s, i) => s + i.score, 0) / items.length,
        pPrior: items.reduce((s, i) => s + i.pPrior, 0) / items.length,
      });
      seenAttempts.add(attemptId);
    }
    if (attempts.length) {
      episodes.push({
        exposure: sourceWitness(source), exposedAt: new Date(exposedMs).toISOString(),
        feedback: 'used', coExposureCount: row.coExposureCount, attempts,
      });
    }
  }
  return episodes;
}

async function openLinkedForecast(reader: LiftEvidenceReader, link: LiftArmLink, deliveredMs: number) {
  const fact = await readIfAvailable(() => reader.fact(link.intervention.id, { mode: 'following' }));
  if (!fact || !sameWitness(sourceWitness(fact), link.intervention) || !purposeAllows(fact.purpose, distillPurpose)
    || fact.type !== posttestIssuanceType) return null;
  const issuance = trySync(() => posttestIssuance(fact.value));
  if (!issuance || issuance.forecastKey !== link.forecastKey || issuance.startedAt !== link.deliveredAt
    || issuance.itemId !== link.plannedPosttestItem) return null;
  const row = await reader.forecast(link.forecastKey);
  if (!row || row.id !== issuance.forecastId) return null;
  const { target, window, observations } = row.forecast.input;
  if (target.paper.id !== issuance.paper.id || target.itemId !== issuance.itemId || target.itemId !== link.plannedBaselineItem
    || liftComparisonKey(target) !== link.comparisonKey || safeInstant(window.requestedAt) > deliveredMs
    || !observations.some(o => o.submission.id === link.baseline.id)) return null;
  return row;
}

function linkedArm(
  role: 'baseline' | 'posttest', obs: LiftAttemptObservation | null, link: LiftArmLink, target: RetentionTarget, deliveredMs: number,
): LiftPairArm | null {
  if (!obs || !sameWitness(obs.submission, link[role]) || obs.paperId !== target.paper.id || obs.itemId !== target.itemId) return null;
  const submittedMs = safeInstant(obs.submittedAt);
  if (!Number.isFinite(submittedMs)) return null;
  if (role === 'baseline') {
    if (obs.paperRev !== target.paper.rev || obs.novelty !== 'same' || submittedMs >= deliveredMs) return null;
  } else if (submittedMs < deliveredMs || !isTransferNovelty(obs.novelty)) return null;
  return {
    submission: obs.submission, occurredAt: obs.submittedAt, score: obs.score,
    independent: true, item: obs.itemId, comparisonKey: link.comparisonKey, novelty: obs.novelty,
  };
}

export async function reopenLiftPairs(
  reader: LiftEvidenceReader, links: readonly LiftArmLink[],
): Promise<readonly LiftPairAssembly[] | null> {
  const pairs = new Map<FactId, LiftPairAssembly>();
  for (const link of links) {
    const { intervention, deliveredAt, plannedAt, plannedBaselineItem, plannedPosttestItem, comparisonKey } = link;
    if (pairs.has(intervention.id)) continue;
    const deliveredMs = validPlannedDelivery(plannedAt, deliveredAt);
    if (deliveredMs === null) continue;
    const row = await openLinkedForecast(reader, link, deliveredMs);
    if (!row) continue;
    const { target } = row.forecast.input;
    const before = await reader.observeAttempt(link.baseline.id, plannedBaselineItem);
    const baseline = linkedArm('baseline', before, link, target, deliveredMs);
    if (!baseline) continue;
    const posttest = linkedArm('posttest', await reader.observePosttest(link.posttest.id, row), link, target, deliveredMs);
    if (posttest) pairs.set(intervention.id, {
      intervention, deliveredAt, plannedAt, plannedBaselineItem, plannedPosttestItem, comparisonKey, baseline, posttest,
    });
  }
  return pairs.size ? [...pairs.values()] : null;
}

// A controlled variant can be answered immediately after issuance. The intervention
// clock starts when this version of the playbook was actually shown, after the
// comparison was frozen and before the learner opened the posttest.
export async function reopenRetentionPairs(
  id: FactId, version: number, asOf: string, reader: LiftEvidenceReader, proposal: ReturnType<typeof parsePlaybook>,
): Promise<readonly LiftPairAssembly[]> {
  const identity = { id, version, strategyId: proposal.strategyId, polarity: proposal.polarity };
  const deliveries = [];
  for await (const { row } of liftExposures(reader, identity, asOf)) {
    if (row.coExposureCount === 1) deliveries.push(row);
  }
  if (!deliveries.length) return [];
  deliveries.reverse(); // First eligible exposure after the plan, regardless of subsequent practice.

  const pairs: LiftPairAssembly[] = [];
  const used = new Set<FactId>();
  const plans = [...await reader.forecasts()].sort((a, b) =>
    a.forecast.input.window.requestedAt.localeCompare(b.forecast.input.window.requestedAt) || a.id.localeCompare(b.id));
  for (const candidate of plans) {
    const { target, window } = candidate.forecast.input;
    const concept = target.dimensions?.kcId;
    if (!concept || !proposal.scope.triggerConcepts.includes(concept) || target.condition === 'same-item') continue;
    const issueId = posttestIdFor(candidate.id);
    const fact = await readIfAvailable(() => reader.fact(issueId, { mode: 'following' }));
    if (!fact || fact.type !== posttestIssuanceType || fact.ref.rev !== 1) continue;
    const issuance = trySync(() => posttestIssuance(fact.value));
    if (!issuance || issuance.forecastId !== candidate.id || issuance.forecastKey !== candidate.key
      || issuance.effectiveTick !== candidate.effectiveTick
      || issuance.paper.id !== target.paper.id || issuance.paper.rev !== target.paper.rev || issuance.itemId !== target.itemId
      || issuance.gradingVersion !== target.gradingVersion || issuance.through !== window.through || issuance.startedAt > asOf) continue;
    const delivery = deliveries.find(row => row.recordedAt > window.requestedAt && row.recordedAt <= issuance.startedAt);
    if (!delivery || used.has(delivery.eventSource)) continue;
    const frozen = await reader.forecast(candidate.key);
    if (frozen?.id !== candidate.id) continue;
    // A variant's pretest is in canonicalEvidence, not the same-item observations.
    // Choose by time before opening either score. Never substitute a different attempt.
    const prior = independentRetentionEvidence(frozen.forecast.input)
      .filter(e => e.occurred_at <= window.requestedAt)
      .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at) || a.ref.localeCompare(b.ref))[0];
    if (!prior) continue;
    const beforeId = trySync(() => factId(prior.ref));
    if (!beforeId) continue;
    const afterId = posttestAttemptFor(issueId);
    if (used.has(beforeId) || used.has(afterId)) continue;
    const before = await reader.observeAttempt(beforeId, undefined, target);
    const after = await reader.observePosttest(afterId, frozen);
    const baseline = before && before.submission.rev === prior.rev && before.submittedAt === prior.occurred_at
      && before.paperId !== target.paper.id && BigInt(before.admittedAt) <= BigInt(frozen.forecast.input.observedThrough)
      ? { submission: before.submission, occurredAt: before.submittedAt, score: before.score, independent: true } : null;
    const posttest = after && after.paperId === target.paper.id && after.paperRev === target.paper.rev
      && insideFrozenPosttestWindow(after, window, issuance.effectiveTick)
      && after.itemId === target.itemId && after.submittedAt <= asOf && isTransferNovelty(after.novelty)
      ? { submission: after.submission, occurredAt: after.submittedAt, score: after.score, independent: true, novelty: after.novelty }
      : null;
    pairs.push({
      intervention: sourceWitness(fact), plannedAt: window.requestedAt, deliveredAt: delivery.recordedAt,
      plannedBaselineItem: before?.itemId ?? prior.ref, plannedPosttestItem: target.itemId,
      comparisonKey: liftComparisonKey(target), baseline, posttest,
    });
    used.add(delivery.eventSource);
    used.add(beforeId);
    used.add(afterId);
  }
  return pairs;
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

function createLiftEvidenceReader(
  tx: ReadTransaction, read: ReadContext, learner: LearnerId, cutoff: Tick, history: Map<FactId, LiftExposureRow>,
): LiftEvidenceReader {
  let exposures: readonly LiftExposureRow[] | undefined;
  let candidates: { id: FactId; submittedAt: string }[] | undefined;
  async function openSubmissionTarget(attemptId: FactId, posttestOnly: boolean, targetItemId?: string) {
    const fact = await read.fact(attemptId, { mode: 'following' });
    if (posttestOnly ? fact.type !== posttestSubmissionType : !isAttemptEvidenceType(fact.type)) return null;
    const attempt = workbookAttempt(fact.value);
    const issued = fact.type === posttestSubmissionType ? await readPosttestIssuance(tx, read, attempt.paperId as FactId) : null;
    const itemId = issued?.issuance.itemId ?? targetItemId;
    const paperId = issued?.issuance.paper.id ?? (attempt.paperId as FactId);
    return itemId ? { fact, opened: await openRetentionTarget(tx, read, paperId, itemId) } : null;
  }
  async function projectAttempt(
    fact: FactSnapshot, obs: RetentionObservation, opened: Awaited<ReturnType<typeof openRetentionTarget>>,
  ): Promise<LiftAttemptObservation | null> {
    let resolved = obs;
    if (fact.type === workbookAttemptType && obs.exposure.kind === 'unknown') {
      const paper = { id: opened.target.paper.id, rev: workbookAttempt(fact.value).paperRev ?? opened.target.paper.rev };
      const { process } = await readPreSubmitIndependence(tx, paper, opened.target.itemId, fact.ref, obs.admittedAt);
      resolved = { ...obs, exposure: process.exposure };
    }
    const projected = observationToAttempt(fact, resolved, opened);
    return projected && {
      ...projected, concepts: await readItemDimensions(tx, read, opened.question.sourceQuestionRef, cutoff),
    };
  }
  return {
    learner, cutoff, fact: read.fact,
    rememberExposure: row => history.set(row.eventSource, row),
    async exposures(playbookId, version, asOf) {
      if (exposures) return exposures;
      // Updating a playbook revision clears its retrieval index and usage rows.
      // Recover candidate delivery timestamps from prior non-shadow derivations even if one
      // unrelated attempt was later revoked; liftExposures reopens each witness individually.
      const priorRows = await readSlotDerivations(tx, {
        slotTypes: [interventionLiftType],
        slotKey: playbookLiftSlotKey(playbookId, version),
        derivers: [liftV2Deriver],
        isShadow: false,
        limit: 16,
      });
      const saved = priorRows.flatMap(row => {
        const val = isRecord(row.value) && row.value.kind === 'value' && isRecord(row.value.value)
          ? row.value.value : null;
        return Array.isArray(val?.exposureHistory)
          ? val.exposureHistory.flatMap(item => {
            const parsed = parseExposureRow(item, playbookId);
            return parsed ? [parsed] : [];
          })
          : [];
      });
      const rows = await readCoRetrievalNeighbors(tx, {
        factId: playbookId, version: String(version), asOf, limit: MAX_ITEMS, minAgeDays: 0,
      });
      const merged = new Map<string, LiftExposureRow>();
      for (const row of [...rows.map(r => ({
        factId: r.factId as FactId, rev: r.rev as Revision, eventSource: r.eventSource as FactId,
        recordedAt: new Date(r.recordedAt).toISOString(), coExposureCount: r.coExposureCount,
      })), ...saved]) {
        const prev = merged.get(row.eventSource);
        merged.set(row.eventSource, prev ? {
          ...prev, coExposureCount: Math.max(prev.coExposureCount, row.coExposureCount),
        } : row);
      }
      exposures = [...merged.values()];
      return exposures;
    },
    async attemptIds(from, through) {
      candidates ??= (await listLiveFacts(tx, { types: [workbookAttemptType, posttestSubmissionType], purpose: liftEvidencePurpose }))
        .flatMap(({ id, value }) => {
          const submittedAt = (value as { submittedAt?: unknown } | null)?.submittedAt;
          return typeof submittedAt === 'string' ? [{ id, submittedAt }] : [];
        })
        .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.id.localeCompare(b.id));
      return candidates.filter(row => row.submittedAt >= from && row.submittedAt <= through).slice(0, 256).map(row => row.id);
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
    observeAttempt: (attemptId, targetItemId, frozenTarget) =>
      readIfAvailable(async () => {
        const ctx = await openSubmissionTarget(attemptId, false, targetItemId);
        if (ctx) return projectAttempt(ctx.fact, await readWorkbookObservation(tx, read, ctx.opened, attemptId), ctx.opened);
        if (!frozenTarget) return null;
        const openedTarget = await openRetentionTarget(tx, read, frozenTarget.paper.id, frozenTarget.itemId);
        if (openedTarget.target.paper.rev !== frozenTarget.paper.rev
          || openedTarget.target.gradingVersion !== frozenTarget.gradingVersion) {
          return null;
        }
        const fact = await read.fact(attemptId, { mode: 'following' });
        if (fact.type !== workbookAttemptType) return null;
        const { evidence, opened } = await readComparableWorkbookEvidence(tx, read, openedTarget, attemptId, cutoff);
        return projectAttempt(fact, evidence.observation, opened);
      }),
    observePosttest: (attemptId, forecast) =>
      readIfAvailable(async () => {
        const ctx = await openSubmissionTarget(attemptId, true);
        if (!ctx) return null;
        const obs = againstFrozenTarget(
          await readWorkbookObservation(tx, read, ctx.opened, attemptId, forecast.id),
          forecast.forecast.input.target,
        );
        const projected = observationToAttempt(ctx.fact, obs, ctx.opened);
        const novelty = obs.novelty && Object.hasOwn(retentionNovelty, obs.novelty) ? retentionNovelty[obs.novelty] : 'same';
        return projected && { ...projected, novelty };
      }),
    async forecasts() {
      const rows = await readCurrentValueDerivations<RetentionForecast>(
        tx, 'predict.forecast', MAX_ITEMS, undefined, undefined, 'learner/retention-forecast@1',
      );
      return rows.flatMap(r =>
        r.deriver === 'learner/retention-forecast@1' && r.value.kind === 'value' && isRecord(r.value.value)
          ? [{ id: r.id as DerivationId, key: r.slot_key, effectiveTick: r.effective_tick, forecast: r.value.value as RetentionForecast }]
          : [],
      );
    },
    async forecast(key) {
      try {
        const snap = await read.slot({ learner, type: 'predict.forecast', key }, { mode: 'following' });
        return snap.outcome.kind === 'value' && isRecord(snap.outcome.value)
          ? { id: snap.id, key, forecast: snap.outcome.value as RetentionForecast }
          : null;
      } catch (error) {
        if (isResearchUnavailable(error, UNAVAILABLE_STATUSES) || error instanceof MissingSlotInputs) return null;
        throw error;
      }
    },
  };
}

export function bindLiftCommand(
  db: Db, learner: LearnerId, module: LoadedModule, hooks: CommandHooks,
): PlaybookLiftRunnerDeps['executeCommand'] {
  const command = createLearnerHost(db, learner).boundHandler([module], hooks, undefined, {
    bindCommandRead: (tx, _request, base) => ({
      ...base,
      async slot(ref, options) {
        if (ref.learner !== learner || ref.type !== interventionLiftType || options.mode !== 'following') return base.slot(ref, options);
        return (
          (await readCurrentSlotOutcome(tx, ref, liftV2Deriver, liftEvidencePurpose)) ?? {
            id: derivationId('0'.repeat(26)), slot: ref, outcome: { kind: 'unknown', reason: '当前核验槽尚无落定结果。' },
          }
        );
      },
    }),
  });
  return async request => {
    const receipt = await command({
      actor: request.actor, purpose: liftEvidencePurpose, type: request.type,
      id: commandId(stableId('faculty-lift-command', request.type, JSON.stringify(request.input))),
      input: request.input as Json,
    });
    if (receipt.state !== 'done') throw new Error('Lift 写入未生效。');
  };
}

function matchesPlannedArm(arm: LiftPairArm | null, item: string, key: string) {
  return (arm?.item === undefined || arm.item === item) && (arm?.comparisonKey === undefined || arm.comparisonKey === key);
}

export function assembleLane2Pairs(assemblies: readonly LiftPairAssembly[], asOf: string): readonly ExplicitPairInput[] {
  const asOfMs = canonicalInstant(asOf);
  const seen = new Set<string>();
  const pairs: ExplicitPairInput[] = [];
  const sorted = [...assemblies]
    .filter(r => safeInstant(r.deliveredAt) <= asOfMs)
    .sort((a, b) => a.intervention.id.localeCompare(b.intervention.id));
  for (const row of sorted) {
    if (pairs.length >= MAX_ITEMS || seen.has(row.intervention.id)) continue;
    const deliveredMs = validPlannedDelivery(row.plannedAt, row.deliveredAt);
    if (deliveredMs === null || !nonEmpty(row.plannedBaselineItem) || !nonEmpty(row.plannedPosttestItem) || !nonEmpty(row.comparisonKey))
      continue;
    const { baseline, posttest, comparisonKey } = row;
    if (!matchesPlannedArm(baseline, row.plannedBaselineItem, comparisonKey)
      || !matchesPlannedArm(posttest, row.plannedPosttestItem, comparisonKey)) continue;
    const arm = ({ submission, occurredAt, independent, score }: LiftPairArm, inWindow: boolean) => ({
      submission, occurredAt, independent, score: independent && inWindow && finiteProbability(score) ? score : null,
    });
    pairs.push({
      intervention: row.intervention, deliveredAt: row.deliveredAt,
      baseline: baseline && arm(baseline, safeInstant(baseline.occurredAt) < deliveredMs),
      posttest: posttest && {
        ...arm(posttest, isTransferNovelty(posttest.novelty) && inLiftPosttestWindow(deliveredMs, safeInstant(posttest.occurredAt))),
        novelty: posttest.novelty ?? 'same',
      },
    });
    seen.add(row.intervention.id);
  }
  return pairs;
}

export async function resolveLiftAttemptPriors(
  cohort: readonly LiftExposureInput[], priorLookup?: PlaybookLiftRunnerDeps['priorLookup'],
): Promise<readonly LiftExposureInput[]> {
  const resolved: LiftExposureInput[] = [];
  const seen = new Set<string>();
  for (const episode of cohort) {
    if (resolved.length >= MAX_ITEMS) break;
    if (!validCoExposure(episode.coExposureCount) || !Number.isFinite(safeInstant(episode.exposedAt))) continue;
    const attempts: LiftExposureInput['attempts'][number][] = [];
    for (const attempt of episode.attempts) {
      if (attempts.length >= 64 || seen.has(attempt.submission.id)) continue;
      if (!Number.isFinite(safeInstant(attempt.occurredAt)) || !finiteProbability(attempt.score)) continue;
      const pPrior = priorLookup ? await priorLookup(attempt.submission, attempt.occurredAt) : attempt.pPrior;
      if (!finiteProbability(pPrior)) continue;
      attempts.push({ ...attempt, pPrior });
      seen.add(attempt.submission.id);
    }
    if (attempts.length || episode.feedback === 'negative' || (episode.resistanceCount ?? 0) > 0) resolved.push({ ...episode, attempts });
  }
  return resolved;
}

export async function* scanLiftCandidates(
  deps: Pick<PlaybookLiftRunnerDeps, 'db' | 'learner'>, limit: number, signal?: AbortSignal,
): AsyncGenerator<PlaybookIdentity & { readonly rev: Revision; readonly status: string; readonly lastEvidenceAt: string | null }> {
  const rows = await deps.db.snapshot({ learner: deps.learner }, tx =>
    listLiveFacts(tx, { types: [playbookType], purpose: liftEvidencePurpose, order: 'id' }));
  let yielded = 0;
  for (const row of rows) {
    if (signal?.aborted || yielded >= limit) return;
    const data = isRecord(row.value) ? row.value : undefined;
    const status = typeof data?.status === 'string' ? data.status : '';
    if (!ELIGIBLE_STATUSES.has(status)) continue;
    yielded += 1;
    yield {
      id: row.id, rev: row.rev as Revision,
      version: typeof data?.version === 'number' ? data.version : 1,
      strategyId: typeof data?.strategyId === 'string' ? data.strategyId : '',
      polarity: data?.polarity === 'anti_pattern' ? 'anti_pattern' : 'effective',
      status,
      lastEvidenceAt: isRecord(data?.lift) && typeof data.lift.lastEvidenceAt === 'string' ? data.lift.lastEvidenceAt : null,
    };
  }
}

export const liftV2Policy = (): CandidatePolicy => ({
  deriver: liftV2Deriver,
  purpose: liftEvidencePurpose,
  slot: {
    type: liftSlot.type,
    accept: (_ctx, candidate) => acceptInterventionLift(candidate, 'v2'),
    ...(liftSlot.adopt ? { adopt: liftSlot.adopt } : {}),
  },
});

function assertPlaybookIdentity(proposal: ReturnType<typeof parsePlaybook>, expected: PlaybookIdentity) {
  if (!samePlaybookIdentity(proposal, expected)) throw new Error('对账必须使用当前策略版本。');
}

async function runLane<T>(
  load: () => Promise<readonly T[] | null>,
): Promise<{ readonly items: readonly T[]; readonly state: LiftLaneState }> {
  try {
    const items = await load();
    return items === null ? { items: [], state: 'unknown' } : { items, state: items.length ? 'computed' : 'empty' };
  } catch (error) {
    if (error instanceof FactReadDeniedError && error.reason === 'changed') throw error;
    return { items: [], state: 'unavailable' };
  }
}

async function gatherLiftInput(deps: PlaybookLiftRunnerDeps, tx: ReadTransaction, ctx: GatherContext, id: PlaybookIdentity, asOf: string) {
  const live = await createCommandReadContext(tx, liftEvidencePurpose).fact(id.id, { mode: 'following' });
  if (live.type !== playbookType || !purposeAllows(live.purpose, distillPurpose)) throw new Error('需要待核验的策略。');
  assertPlaybookIdentity(parsePlaybook(live.value, { allowStatus: true }), id);
  const fact = await ctx.read.fact(id.id, { mode: 'pinned', rev: live.ref.rev });
  if (fact.ref.rev !== live.ref.rev || fact.accessEpoch !== live.accessEpoch) throw new Error('策略修订在冻结前已变化。');
  const proposal = parsePlaybook(fact.value, { allowStatus: true });
  assertPlaybookIdentity(proposal, id);
  await openReflection(ctx.read, proposal);

  const history = new Map<FactId, LiftExposureRow>();
  const reader = createLiftEvidenceReader(tx, ctx.read, deps.learner, ctx.snapshotTick, history);
  const l1 = await runLane(async () => {
    const cohort = deps.reopenEpisodes ? await deps.reopenEpisodes(id.id, id.version, asOf) : await reopenLiftEpisodes(reader, id, asOf);
    return cohort === null ? null : resolveLiftAttemptPriors(cohort, deps.priorLookup);
  });
  const l2 = await runLane(async () =>
    deps.reopenPairs ? deps.reopenPairs(id.id, id.version, asOf, reader, proposal)
      : deps.armLinks ? reopenLiftPairs(reader, deps.armLinks) : null,
  );
  const pairs = assembleLane2Pairs(l2.items, asOf);
  const lane2: LiftLaneState = l2.state === 'computed' && !pairs.length ? 'unknown' : l2.state;
  if (deps.reopenEpisodes || deps.reopenPairs) {
    const refs = [
      ...l1.items.flatMap(ep => [ep.exposure, ...ep.attempts.map(at => at.submission)]),
      ...pairs.flatMap(p => [
        p.intervention, ...(p.baseline ? [p.baseline.submission] : []), ...(p.posttest ? [p.posttest.submission] : []),
      ]),
    ];
    for (const ref of refs) await openWitness(ctx.read, ref, liftEvidencePurpose);
  }
  return {
    rev: live.ref.rev, exposureHistory: [...history.values()],
    lanes: { lane1: l1.state, lane2 } as LiftLanes,
    input: {
      playbookId: id.id, version: id.version, strategyId: proposal.strategyId, polarity: proposal.polarity,
      asOf, episodes: l1.items, pairs,
    } as InterventionLiftV2Input,
  };
}

async function cancelOwnedWork(deps: PlaybookLiftRunnerDeps, ref: WorkRef): Promise<string | undefined> {
  try {
    await cancelWork(deps.db, ref, async tx => {
      await deleteWorkOutboxForWork(tx, [{ workId: ref.workId, generation: ref.generation }]);
    });
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

export async function runLiftRecompute(
  deps: PlaybookLiftRunnerDeps,
  playbook: PlaybookIdentity,
  options: { readonly asOf?: string; readonly signal?: AbortSignal; readonly retry?: boolean } = {},
): Promise<LiftRecomputeResult> {
  const asOf = resolveAsOf(options.asOf, deps.now);
  const signal = options.signal ?? deps.signal;
  if (signal?.aborted) return skippedResult(playbook.id, 'aborted');

  const slotKey = playbookLiftSlotKey(playbook.id, playbook.version);
  const scope = { learner: deps.learner };
  const policy = liftV2Policy();
  let lanes: LiftLanes = { lane1: 'unknown', lane2: 'unknown' };
  let owned: WorkRef | undefined;
  let expectedRev: Revision | undefined;
  let exposureHistory: readonly LiftExposureRow[] = [];
  let failureReason: LiftSkipReason = 'pipeline_incomplete';
  const skip = async (reason: LiftSkipReason, detail?: string): Promise<LiftRecomputeResult> => {
    const cleanup = owned && (await cancelOwnedWork(deps, owned));
    const explanation = [detail, cleanup && `cleanup failed: ${cleanup}`].filter(Boolean).join(' · ');
    return skippedResult(playbook.id, reason, { lanes, ...(explanation ? { detail: explanation } : {}) });
  };
  const retrySkip = (res: { readonly kind: 'retry'; readonly ref: WorkRef; readonly reason: string } | { readonly kind: string }) => {
    if (res.kind === 'retry' && 'ref' in res) owned = res.ref;
    return skip('pipeline_incomplete', 'reason' in res ? res.reason : res.kind);
  };

  try {
    const workRef = await deps.db.tx(scope, tx =>
      tx.withLearnerWrite(async tick => {
        const req = { slotType: interventionLiftType, slotKey, deriver: liftV2Deriver };
        await requestCatalogedWork(tx, tick, req, '{}', { reuseSlot: true, pendingState: 'routed_pending' });
        return requestWork(tx, tick, req, 'routed_pending');
      }),
    );
    owned = workRef;
    const gathered = await deps.db.snapshot(scope, tx =>
      gatherSnapshot(
        { ...deps.db, snapshot: (_s, read) => read(tx) }, { learner: deps.learner, purpose: liftEvidencePurpose }, async ctx => {
        const assembled = await gatherLiftInput(deps, tx, ctx, playbook, asOf);
        lanes = assembled.lanes;
        expectedRev = assembled.rev;
        exposureHistory = assembled.exposureHistory;
        return { kind: 'input' as const, data: assembled.input as unknown as Json, effects: [] };
      }),
    );
    if (gathered.plan.kind !== 'input') return skip('pipeline_incomplete', gathered.plan.kind);
    if (signal?.aborted) return skip('aborted');
    const input = gathered.plan.data as unknown as InterventionLiftV2Input;
    if (!input.episodes.length && !input.pairs.length) {
      const reason =
        lanes.lane1 === 'unavailable' || lanes.lane2 === 'unavailable'
          ? 'pipeline_incomplete'
          : lanes.lane2 === 'unknown' || lanes.lane1 === 'unknown'
            ? 'cohort_unknown'
            : 'no_new_evidence';
      return skip(reason);
    }
    const sealed = await sealCandidate(deps.db, workRef, policy, gathered);
    if (sealed.kind !== 'sealed') return retrySkip(sealed);
    if (signal?.aborted) return skip('aborted');

    failureReason = 'derive_failed';
    const derived = await deps.python.derive(liftV2Deriver, sealed.plan.data);
    if (derived.kind !== 'ok') return skip('derive_failed', derived.reason);
    if (signal?.aborted) return skip('aborted');

    failureReason = 'pipeline_incomplete';
    const { outcome } = derived;
    const projection = exposureHistory.length && isRecord(outcome) && outcome.kind === 'value' && isRecord(outcome.value)
      ? { ...outcome, value: { ...outcome.value, exposureHistory } } : outcome;
    const submitted = await submitCandidate(deps.db, workRef, policy, sealed.id, projection, deps.hooks);
    // Revocation can invalidate the previous current during submission. Regather once
    // under the new permissions so a fresh stop-loss need not wait another week.
    if (submitted.kind === 'retry' && options.retry !== false) {
      owned = submitted.ref;
      const cleanup = await cancelOwnedWork(deps, owned);
      if (cleanup) return skip('pipeline_incomplete', cleanup);
      return runLiftRecompute(deps, playbook, { ...options, asOf, retry: false });
    }
    if (submitted.kind !== 'effective') return retrySkip(submitted);
    owned = undefined;
    if ((derived.outcome as { kind: string }).kind === 'unknown') return skip('outcome_unknown');

    const summary = (derived.outcome as { value: { summary?: Record<string, unknown> } }).value.summary;
    if (!summary || typeof summary.verdict !== 'string' || summary.verdict === 'inconclusive') {
      return {
        status: 'computed_not_applied', playbookId: playbook.id, verdict: String(summary?.verdict ?? 'inconclusive'),
        derivationId: sealed.id, reason: 'inconclusive_outcome', lanes,
      };
    }
    if (signal?.aborted) return skippedResult(playbook.id, 'aborted', { lanes });
    await deps.executeCommand({
      type: 'learner.applyPlaybookLift', actor: 'learner',
      input: { id: playbook.id, expectedRev, version: playbook.version, liftId: sealed.id },
    });
    return { status: 'applied', playbookId: playbook.id, verdict: summary.verdict, derivationId: sealed.id, lanes };
  } catch (error) {
    if (error instanceof FactReadDeniedError && error.reason === 'changed') {
      if (owned) await cancelOwnedWork(deps, owned);
      throw error;
    }
    return skip(signal?.aborted ? 'aborted' : failureReason, errorMessage(error));
  }
}

export async function runWeeklyLiftV2(
  deps: PlaybookLiftRunnerDeps,
  options: { readonly asOf?: string; readonly limit?: number; readonly signal?: AbortSignal } = {},
): Promise<{ readonly asOf: string; readonly results: readonly LiftRecomputeResult[]; readonly aborted: boolean }> {
  const asOf = resolveAsOf(options.asOf, deps.now);
  const signal = options.signal ?? deps.signal;
  return withActivityProgressPulse(async () => {
    const results: LiftRecomputeResult[] = [];
    for await (const playbook of scanLiftCandidates(deps, options.limit ?? deps.maxPlaybooksPerRun ?? 16, signal)) {
      if (signal?.aborted) {
        results.push(skippedResult(playbook.id, 'aborted'));
        break;
      }
      const release = await admitBackgroundTask(deps.db, { learner: deps.learner }, {
        kind: 'weekly-lift', ownerId: playbook.id, version: playbook.version,
      });
      if (!release) {
        results.push(skippedResult(playbook.id, 'already_running'));
        continue;
      }
      try {
        results.push(await runLiftRecompute(deps, playbook, { asOf, ...(signal ? { signal } : {}) }));
      } catch (error) {
        if (error instanceof FactReadDeniedError && error.reason === 'changed') throw error;
        results.push(skippedResult(playbook.id, signal?.aborted ? 'aborted' : 'pipeline_incomplete', { detail: errorMessage(error) }));
      } finally {
        await release();
      }
    }
    return { asOf, results, aborted: signal?.aborted ?? false };
  }, { ...(signal ? { signal } : {}) });
}

const distillRawTypes = [
  'activity.studyTurn', 'activity.workbookAttempt', 'activity.organizerNote', 'activity.retentionPosttestSubmission',
  'content.textbookPage', 'activity.artifactAction',
];
type DistillSource = { readonly id: FactId; readonly text: string; readonly conceptIds: readonly string[]; readonly witness: WitnessRef };

const distillerSkill: StructuredSkillSpec<readonly DistillSource[], { readonly candidate: ReturnType<typeof parsePlaybook> | null }> = {
  id: 'faculty-playbook-distiller-v1',
  mode: 'background_deep',
  cacheTtl: '5m',
  retryOnEmpty: 1,
  retryOnTruncated: true,
  autoRepairRounds: 0,
  buildPrompt: sources => [
    { role: 'system', content: playbookDistillerPrompt },
    { role: 'user', content: JSON.stringify(sources.map(({ id, text, conceptIds }) => ({ id, text, conceptIds }))) },
  ],
  parse(raw, _text, sources) {
    if (raw.status === 'unknown') return { candidate: null };
    if (!Array.isArray(raw.evidence) || !raw.evidence.length || raw.evidence.length > 4) throw new Error('提炼需携带 1–4 条原作引文。');
    const evidence = raw.evidence.map(item => {
      const source = sources.find(s => s.id === item?.id);
      const quote = typeof item?.quote === 'string' ? item.quote : '';
      if (!source || quote.trim().length < 8 || quote.length > 120 || !source.text.includes(quote)) throw new Error('引文与原作不符。');
      return source.witness;
    });
    const allowed = new Set(sources.filter(s => evidence.some(ref => ref.id === s.id)).flatMap(s => s.conceptIds));
    const triggerConcepts = Array.isArray(raw.triggerConcepts)
      ? [...new Set(raw.triggerConcepts.filter((id): id is string => typeof id === 'string' && allowed.has(id)))]
      : [];
    if (!triggerConcepts.length) return { candidate: null };
    const rationale = cleanText(raw.rationale, 240);
    return {
      candidate: parsePlaybook({
        version: 1,
        strategyId: stableId('distilled-craft', ...evidence.map(e => e.id).sort(), rationale),
        category: 'craft', polarity: raw.polarity, preconditions: raw.preconditions, scope: { triggerConcepts },
        trigger_when: raw.trigger_when, action_how: raw.action_how, counterexamples: raw.counterexamples,
        exit_conditions: raw.exit_conditions, dedup_meta: { origin: 'system_distilled' },
        reflection: { rationale, metric: cleanText(raw.metric, 120), evidence_refs: [...new Map(evidence.map(e => [e.id, e])).values()] },
      }),
    };
  },
};

function distillBlockText(block: unknown) {
  if (!isRecord(block) || !isRecord(block.body)) return '';
  const { body } = block;
  if (body.kind === 'text' && typeof body.text === 'string') return body.text.slice(0, 160);
  if (body.kind !== 'interaction' || !isRecord(body.view)) return '';
  const { title, sectionLayout, fallback } = body.view;
  return `[交互:${String(title ?? '')}|${String(sectionLayout ?? 'stack')}|${String(fallback ?? '').slice(0, 120)}]`;
}

const distillConceptIds = (source: unknown): string[] =>
  isRecord(source) && Array.isArray(source.conceptIds) ? source.conceptIds.filter(nonEmpty) : [];

async function readDistillSample(fact: FactSnapshot, openSource: () => ReturnType<typeof openTrackedSource>) {
  const raw = isRecord(fact.value) ? fact.value : {};
  const blocks = fact.type === 'content.textbookPage' && Array.isArray(raw.blocks) ? raw.blocks : [];
  let text: unknown;
  if (fact.type === 'activity.studyTurn') {
    if (!turnAllowsBackgroundUnderstanding(fact)) return;
    text = studyTurn(fact.value).answer;
  } else if (fact.type === 'content.textbookPage') {
    const title = typeof raw.title === 'string' && raw.title;
    text = [title, ...blocks.slice(0, 12).map(distillBlockText)].filter(Boolean).join('\n');
  } else if (fact.type === 'activity.artifactAction') {
    const steps = isRecord(raw.trace) && raw.trace.steps;
    const trace = Array.isArray(steps) ? steps.length : 0;
    text = `[交互操作:${String(raw.artifactId ?? '')}|${String(raw.intent ?? '')}|steps=${trace}]`;
  } else {
    text = (await openSource())?.content;
  }
  if (typeof text !== 'string' || text.trim().length < 16) return;
  const conceptIds = new Set([raw, ...blocks].flatMap(distillConceptIds));
  return { text: text.slice(0, 1400), conceptIds };
}

async function collectDistillSources(
  tx: ReadTransaction, host: LearnerHost, subjectIds: readonly FactId[] | undefined, maySend: (fact: FactSnapshot) => boolean,
) {
  const ids = subjectIds?.length
    ? subjectIds.slice(0, 8)
    : await listFactIds(tx, { types: distillRawTypes, purpose: distillPurpose, order: 'created_desc', limit: 8 });
  const facts = new Map<FactId, FactSnapshot>();
  const { read, maySend: permitted } = await openModelRead(tx, distillPurpose, maySend);
  const workbook = studioWorkbookEvidence(distillPurpose, permitted);
  const sources: DistillSource[] = [];
  for (const id of ids) {
    const fact = await readAvailable(() => read.fact(id, { mode: 'following' }));
    if (!fact || !distillRawTypes.includes(fact.type)) continue;
    const basis = new Map<FactId, FactSnapshot>();
    const sample = await readDistillSample(fact, () =>
      openTrackedSource(tx, id, distillPurpose, permitted, f => basis.set(f.ref.id, f)));
    if (!sample) continue;
    const { text, conceptIds } = sample;
    if (fact.type === 'activity.workbookAttempt') {
      const attempt = workbookAttempt(fact.value);
      const trackedRead = {
        async fact(...a: Parameters<typeof read.fact>) {
          const o = await read.fact(...a);
          basis.set(o.ref.id, o);
          return o;
        },
      };
      for (const itemId of new Set(attempt.feedback.map(i => i.questionId).filter(Boolean))) {
        const opened = await readIfAvailable(
          () => workbook.openRetentionTarget(tx, trackedRead, factId(attempt.paperId), itemId!), [404, 422],
        );
        if (!opened) continue;
        const dimensions = await workbook.readItemDimensions(tx, trackedRead, opened.question.sourceQuestionRef, await host.clock(tx));
        for (const concept of dimensions) conceptIds.add(concept);
      }
    }
    facts.set(id, fact);
    for (const [k, item] of basis) facts.set(k, item);
    sources.push({ id, text, conceptIds: [...conceptIds], witness: sourceWitness(fact) });
    if (sources.length >= 4) break;
  }
  return { facts, sources };
}

export function openPlaybookDistiller(
  db: Db, learner: LoadedModule, hooks: CommandHooks, enabled: (tx: ReadTransaction) => Promise<boolean>,
  reserveSpend?: FacultySpendReservation,
) {
  const host = studioHost(db);
  return (request: FlywheelScheduleRequest): Promise<boolean> =>
    withActivityProgressPulse(async () => {
      if (request.budgetUsd < 0) return false;
      const active = async (tx: ReadTransaction) => {
        request.signal.throwIfAborted();
        if (!(await enabled(tx)) || (await backgroundBlock(tx)))
          throw requestError(409, '教法提炼已让路或已暂停。', 'yielded_to_foreground');
      };
      const budget = schedule_agent_job.budget(db, request.budgetUsd, reserveSpend);
      const planned = await runAuthorizedModelRoute('authoring', async (route, audit) => {
        const { sources, facts } = await host.snapshot(async tx => {
          await active(tx);
          return collectDistillSources(tx, host, request.subjectIds, route.maySend);
        });
        if (!sources.some(s => s.conceptIds.length)) return { result: null };
        const basisDigest = endpointDigest({
          samples: sources.map(({ id, text, conceptIds }) => ({ id, text, conceptIds })),
          witnesses: [...facts.values()].map(f => [f.ref.id, f.ref.rev, f.accessEpoch]),
        });
        const result = await runBudgetedFacultyEffect(db, {
          scope: distillerSkill.id, key: basisDigest, input: { basisDigest }, facts, purpose: distillPurpose,
          signal: request.signal, budget, route, audit, checkActive: active, staleMessage: '教法依据已变更。',
          missing: () => requestError(502, '提炼模型未给出确定回执。', 'effect_outcome_unknown'),
        }, async (requestId, transport, signal) => {
          const { output, usage } = await runStructuredSkill(distillerSkill, sources, {
            provider: route.provider, requestId, signal, transport,
          });
          return { output, usage };
        });
        return {
          result: { result: result.output.candidate, basisDigest, facts },
          ...(result.usage.reportedModel ? { servedModel: result.usage.reportedModel } : {}),
        };
      }, { signal: request.signal });
      if (!planned?.result) return false;
      const incoming = planned.result;
      request.signal.throwIfAborted();
      const embedded = await embedTextsLocal([[...incoming.trigger_when, ...incoming.action_how].join('\n')], {
        inputType: 'query', task: 'dedup',
      }).catch(() => undefined);
      return host.lockedTx(async tx => {
        await active(tx);
        await recheckFactBasis(tx, distillPurpose, planned.facts.values(), () => true, { message: '教法依据已变更。' });
        const read = host.read(tx, distillPurpose);
        const id = commandId(stableId('playbook-distill', planned.basisDigest));
        if ((await readRecordedCommand(tx, id))?.state === 'done') return false;
        await openReflection(read, incoming);
        const embedding = embedded?.vectors[0];
        const candidates = embedding && embedded
          ? await readLinkCandidates(tx, [playbookType], { model: embedded.model, vector: embedding }) : [];
        const links = [];
        for (const row of candidates) {
          const fact = await readAvailable(() => read.fact(factId(row.id), { mode: 'following' }));
          if (!fact || fact.ref.rev !== row.rev) continue;
          const prev = parsePlaybook(fact.value, { allowStatus: true });
          const expires = playbookValidUntil(prev);
          if (prev.status === 'demoted' || (expires && Date.parse(expires) <= Date.now())
            || !(await readAvailable(() => openReflection(read, prev))))
            continue;
          links.push({
            id: fact.ref.id, rev: fact.ref.rev, polarity: prev.polarity, learnerExplicit: prev.dedup_meta.learnerAuthored === true,
            protected: protectedPlaybook(prev) || !(await isUneditedCompanionDraft(tx, fact.ref.id)), cosine: row.similarity,
          });
        }
        const decision = decideLinkBeforeCreate({ polarity: incoming.polarity, learnerExplicit: false }, links);
        request.signal.throwIfAborted();
        const newId = stableId('distilled-craft', planned.basisDigest);
        const data = decision.kind === 'create'
          ? { id: newId, data: incoming }
          : {
              targetId: decision.targetId, targetRev: decision.targetRev, incoming,
              mode: decision.kind === 'merge' ? 'merge' : 'mark_disputed',
              ...(decision.kind === 'dispute'
                ? { newId, preserveTarget: links.find(l => l.id === decision.targetId)?.protected === true } : {}),
            };
        const receipt = await host.boundHandler([learner], hooks, tx)({
          actor: 'companion', purpose: distillPurpose,
          type: decision.kind === 'create' ? proposePlaybookCommand : linkPlaybookCommand, id, input: data as unknown as Json,
        });
        return receipt.state === 'done' && receipt.wrote.length > 0;
      });
    }, { signal: request.signal });
}
