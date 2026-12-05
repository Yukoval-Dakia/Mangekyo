// Production intervention-lift@2 runner. This module owns ONLY the compute-apply
// orchestration the maintenance host cannot express in modules: assembling
// sealed lane inputs from the production evidence adapters, driving the kernel
// candidate pipeline (enqueue → gather → seal → python derive → submit), and
// applying settled verdicts through learner.applyPlaybookLift, which re-reads
// the effective slot derivation before writing so a stale or forged summary
// can never land.
//
// Lane contracts (inherited from modules/learner/intervention-lift.ts and the
// python engine — this file implements NO statistics):
// - Lane 1 natural residue: memory_utilization(feedback='used') exposure plus
//   independent attempts closing inside 1–21 days, diluted 1/sqrt(m) for
//   co-exposures. cognition@6.1 priors must come from a forecast frozen before
//   that submission; attempts without a resolvable prior are dropped.
// - Lane 2 explicit frozen pairs: only a prospectively frozen explicit arm
//   linkage may enter. Independent baseline/posttest pairs close inside 3–14
//   days of delivery; at least 8 eligible independent pairs for promotion;
//   missing or contaminated arms stay in the denominator at their worst-case
//   bound. There is NO Monday reset — asOf is the invocation instant and
//   evidence is rolling.
//
// Lane 2 is frequently unknown in production because no authoritative frozen
// arm linkage exists yet. Unknown lane 2 contributes no pairs and is reported
// as unknown; it never blocks an independently sufficient lane 1 and is never
// claimed as a known-empty cohort.
import type {
  CommandHooks, Db, FactId, GatherContext, Json, LearnerId, ReadTransaction, Revision,
} from '../../kernel/src/host-api.ts';
import { commandId, createCommandReadContext, createLearnerHost, derivationId, stableId } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { readCurrentSlotOutcome } from '../../kernel/src/derivations/revalidate.ts';
import { openWitness } from '../../modules/learner/memory-evidence.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import { sealCandidate, submitCandidate, type CandidateHooks, type CandidatePolicy } from '../../kernel/src/derivations/candidate.ts';
import { cancelWork, requestCatalogedWork, requestWork, type WorkRef } from '../../kernel/src/work/index.ts';
import { interventionLiftType, type ExplicitPairInput, type InterventionLiftV2Input, type LiftExposureInput, type WitnessRef } from '../../modules/learner/intervention-lift.ts';
import { openReflection, playbook as parsePlaybook, playbookLiftSlotKey, playbookType } from '../../modules/learner/playbook.ts';
import liftSlot from '../../modules/learner/slots/intervention-lift.ts';
import {
  createLiftEvidenceReader,
  liftEvidencePurpose,
  reopenLiftEpisodes,
  reopenLiftPairs,
  type LiftArmLink,
  type LiftPairAssembly,
} from './playbook-lift-evidence.ts';

export { liftEvidencePurpose, type LiftArmLink, type LiftPairAssembly } from './playbook-lift-evidence.ts';

export const liftV2Deriver = 'learner/intervention-lift@2';
export const liftV2Purpose = liftEvidencePurpose;
const MS_PER_DAY = 86_400_000;
const MAX_PAIRS = 512;
const MAX_EPISODES = 512;

// Maintenance-host adapter: reopens every intervention delivered for this
// playbook version together with its prospectively frozen arms. Returning
// null means the delivered cohort cannot be authoritatively established and
// lane 2 is unknown (never silently weakened, never claimed as empty).
export type ReopenLiftCohortV2 = (
  playbookId: FactId, version: number, asOf: string,
) => Promise<readonly LiftPairAssembly[] | null>;

// cognition@6.1 expected-accuracy lookup for one attempt context. Returning
// null drops the attempt from the residue lane rather than guessing a prior.
export type LiftPriorLookup = (submission: WitnessRef, occurredAt: string) => Promise<number | null>;

// Lane 1 residue cohort adapter: reopens memory_utilization(feedback) exposure
// episodes for this playbook version with their in-window independent attempts.
// Attempts whose cognition@6.1 prior the host cannot resolve are dropped by the
// runner rather than guessed. Returning null means lane 1 is unknown; an empty
// array means the host authoritatively found no exposure.
export type ReopenLiftEpisodes = (
  playbookId: FactId, version: number, asOf: string,
) => Promise<readonly LiftExposureInput[] | null>;

export type PlaybookLiftRunnerDeps = {
  readonly db: Db;
  readonly learner: LearnerId;
  readonly python: {
    readonly derive: (deriver: string, input: unknown) => Promise<
      { readonly kind: 'ok'; readonly outcome: unknown } |
      { readonly kind: 'failed'; readonly reason: string }
    >;
  };
  readonly hooks: CandidateHooks;
  readonly reopenPairs?: ReopenLiftCohortV2;
  readonly reopenEpisodes?: ReopenLiftEpisodes;
  readonly armLinks?: readonly LiftArmLink[];
  readonly priorLookup?: LiftPriorLookup;
  readonly executeCommand: (input: {
    readonly type: string;
    readonly input: unknown;
    readonly actor: 'learner' | 'companion';
  }) => Promise<unknown>;
  readonly now?: () => Date;
  readonly maxPlaybooksPerRun?: number;
  readonly signal?: AbortSignal;
};

export function bindLiftCommand(db: Db, learner: LearnerId, module: LoadedModule, hooks: CommandHooks): PlaybookLiftRunnerDeps['executeCommand'] {
  const host = createLearnerHost(db, learner);
  const command = host.boundHandler([module], hooks, undefined, {
    bindCommandRead: (tx, _request, base) => ({ ...base, async slot(ref, options) {
      if (ref.learner !== learner || ref.type !== interventionLiftType || options.mode !== 'following')
        return base.slot(ref, options);
      return await readCurrentSlotOutcome(tx, ref, liftV2Deriver, liftV2Purpose) ??
        { id: derivationId('0'.repeat(26)), slot: ref, outcome: { kind: 'unknown', reason: '当前核验槽尚无落定结果。' } };
    } }),
  });
  return async request => {
    const receipt = await command({
      actor: request.actor, purpose: liftV2Purpose, type: request.type,
      id: commandId(stableId('faculty-lift-command', request.type, JSON.stringify(request.input))),
      input: request.input as Json,
    });
    if (receipt.state !== 'done') throw new Error('Lift 写入未生效。');
  };
}

export type LiftLaneState = 'computed' | 'empty' | 'unknown' | 'unavailable';
export type LiftLanes = {
  readonly lane1: LiftLaneState;
  readonly lane2: LiftLaneState;
};

export type LiftRecomputeSkip =
  | {
      readonly status: 'skipped';
      readonly playbookId: FactId;
      readonly reason: 'no_new_evidence' | 'cohort_unknown' | 'slot_mismatch' | 'derive_failed' |
        'outcome_unknown' | 'pipeline_incomplete' | 'aborted' | 'already_running';
      readonly detail?: string;
      readonly lanes?: LiftLanes;
    };

export type LiftRecomputeResult =
  | { readonly status: 'applied'; readonly playbookId: FactId; readonly verdict: string; readonly derivationId: string; readonly lanes: LiftLanes }
  | { readonly status: 'computed_not_applied'; readonly playbookId: FactId; readonly verdict: string; readonly derivationId: string; readonly reason: string; readonly lanes: LiftLanes }
  | LiftRecomputeSkip;

function canonicalInstant(value: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error('实证时刻无效。');
  return ms;
}

function safeInstant(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function finiteProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

// Lane 2 assembly with the v2 rolling-window contract: pairs close inside
// 3–14 days after delivery. A pair only enters the denominator when its
// explicit arm linkage was prospectively frozen before delivery; rows without
// that linkage are not a cohort at all and are dropped, never counted as
// missing. Known deliveries with contaminated or out-of-window arms stay in
// the denominator with a null score.
export function assembleLane2Pairs(assemblies: readonly LiftPairAssembly[], asOf: string): readonly ExplicitPairInput[] {
  const asOfMs = canonicalInstant(asOf);
  const seen = new Set<string>();
  const pairs: ExplicitPairInput[] = [];
  const sorted = [...assemblies]
    .filter(row => safeInstant(row.deliveredAt) <= asOfMs)
    .sort((a, b) => a.intervention.id < b.intervention.id ? -1 : a.intervention.id > b.intervention.id ? 1 : 0);
  for (const row of sorted) {
    if (pairs.length >= MAX_PAIRS || seen.has(row.intervention.id)) continue;
    const deliveredMs = safeInstant(row.deliveredAt);
    const plannedMs = row.plannedAt === undefined ? Number.NaN : safeInstant(row.plannedAt);
    if (!Number.isFinite(deliveredMs) || !Number.isFinite(plannedMs) || plannedMs >= deliveredMs) continue;
    if (typeof row.plannedBaselineItem !== 'string' || !row.plannedBaselineItem.trim() ||
        typeof row.plannedPosttestItem !== 'string' || !row.plannedPosttestItem.trim() ||
        typeof row.comparisonKey !== 'string' || !row.comparisonKey.trim()) continue;
    const baseline = row.baseline;
    const posttest = row.posttest;
    if (baseline?.item !== undefined && baseline.item !== row.plannedBaselineItem) continue;
    if (posttest?.item !== undefined && posttest.item !== row.plannedPosttestItem) continue;
    if (baseline?.comparisonKey !== undefined && baseline.comparisonKey !== row.comparisonKey) continue;
    if (posttest?.comparisonKey !== undefined && posttest.comparisonKey !== row.comparisonKey) continue;
    const inWindow = (at: string) => {
      const ms = safeInstant(at);
      return ms >= deliveredMs + 3 * MS_PER_DAY && ms <= deliveredMs + 14 * MS_PER_DAY;
    };
    pairs.push({
      intervention: row.intervention,
      deliveredAt: row.deliveredAt,
      baseline: baseline === null ? null : {
        submission: baseline.submission,
        occurredAt: baseline.occurredAt,
        // Baselines before delivery are in-window by construction; a baseline
        // at or after delivery leaks the intervention and degrades to missing.
        score: baseline.independent && safeInstant(baseline.occurredAt) < deliveredMs &&
          finiteProbability(baseline.score) ? baseline.score : null,
        independent: baseline.independent,
      },
      posttest: posttest === null ? null : {
        submission: posttest.submission,
        occurredAt: posttest.occurredAt,
        score: posttest.independent && (posttest.novelty === 'isomorphic' || posttest.novelty === 'transfer') &&
          inWindow(posttest.occurredAt) && finiteProbability(posttest.score) ? posttest.score : null,
        independent: posttest.independent,
        novelty: posttest.novelty ?? 'same',
      },
    });
    seen.add(row.intervention.id);
  }
  return pairs;
}

// Apply the optional host prior lookup to an already reopened lane-1 cohort and
// validate the frozen wire shape. A missing prior lookup keeps the adapter's
// authoritative pPrior; a lookup returning null drops that attempt.
export async function resolveLiftAttemptPriors(
  cohort: readonly LiftExposureInput[],
  priorLookup?: LiftPriorLookup,
): Promise<readonly LiftExposureInput[]> {
  const resolved: LiftExposureInput[] = [];
  const seen = new Set<string>();
  for (const episode of cohort) {
    if (resolved.length >= MAX_EPISODES) break;
    if (!Number.isSafeInteger(episode.coExposureCount) || episode.coExposureCount < 1 || episode.coExposureCount > 16) continue;
    if (!Number.isFinite(safeInstant(episode.exposedAt))) continue;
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

// Scan playbook facts eligible for recompute: a v2 fact whose lift is missing,
// stale_review, or whose lastEvidenceAt predates the newest sealed evidence
// the host adapter reports. Deterministic ordering, bounded batch.
export async function* scanLiftCandidates(
  deps: Pick<PlaybookLiftRunnerDeps, 'db' | 'learner'>,
  limit: number,
  signal?: AbortSignal,
): AsyncGenerator<{ readonly id: FactId; readonly rev: Revision; readonly version: number; readonly strategyId: string; readonly polarity: 'effective' | 'anti_pattern'; readonly status: string; readonly lastEvidenceAt: string | null }> {
  const rows = await deps.db.snapshot({ learner: deps.learner }, async tx => {
    const { rows: found } = await tx.query<{
      id: string; current_rev: number; data: unknown;
    }>(
      `SELECT f.id, f.current_rev, r.data FROM facts f
       JOIN fact_revs r ON (r.learner_id, f.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
       WHERE f.learner_id = $1 AND f.type = $2 AND f.retracted_rev IS NULL
         AND r.data->>'status' IN ('candidate', 'verified', 'stale_review')
       ORDER BY f.id LIMIT $3`,
      [tx.learner, playbookType, limit],
    );
    return found;
  });
  for (const row of rows) {
    if (signal?.aborted) return;
    const data = row.data as Record<string, unknown>;
    const lift = (data.lift ?? null) as { lastEvidenceAt?: string } | null;
    yield {
      id: row.id as FactId,
      rev: row.current_rev as Revision,
      version: typeof data.version === 'number' ? data.version : 1,
      strategyId: typeof data.strategyId === 'string' ? data.strategyId : '',
      polarity: data.polarity === 'anti_pattern' ? 'anti_pattern' : 'effective',
      status: typeof data.status === 'string' ? data.status : 'candidate',
      lastEvidenceAt: lift?.lastEvidenceAt ?? null,
    };
  }
}

function isV2OutcomeShape(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const summary = record.summary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return false;
  const verdict = (summary as Record<string, unknown>).verdict;
  return verdict === 'verified' || verdict === 'anti_verified' || verdict === 'demoted' || verdict === 'stale_review' || verdict === 'inconclusive';
}

// The module slot still admits legacy v1-shaped values for read-only history.
// The production v2 candidate pipeline must never let one of those become the
// current value, so this policy narrows acceptance to the v2 summary shape.
function liftV2Policy(): CandidatePolicy {
  return {
    deriver: liftV2Deriver,
    purpose: liftV2Purpose,
    slot: {
      type: liftSlot.type,
      accept(ctx, candidate, current) {
        if (candidate.kind === 'unknown') return { ok: true };
        if (!isV2OutcomeShape(candidate.value)) {
          return { ok: false, reason: '实证结论不是 v2 判定摘要。' };
        }
        return liftSlot.accept ? liftSlot.accept(ctx, candidate, current) : { ok: true };
      },
      ...(liftSlot.adopt ? { adopt: liftSlot.adopt } : {}),
    },
  };
}

type AssembledLanes = {
  readonly episodes: readonly LiftExposureInput[];
  readonly pairs: readonly ExplicitPairInput[];
  readonly lanes: LiftLanes;
};

type GatheredLiftInput = AssembledLanes & {
  readonly input: InterventionLiftV2Input;
  readonly rev: Revision;
};

async function gatherLiftInput(
  deps: PlaybookLiftRunnerDeps,
  tx: ReadTransaction,
  ctx: GatherContext,
  playbookIdentity: { readonly id: FactId; readonly version: number; readonly strategyId: string; readonly polarity: 'effective' | 'anti_pattern' },
  asOf: string,
): Promise<GatheredLiftInput> {
  // Read the live fact through a plain command reader so the gather manifest
  // does not record a following witness that the apply command's same-version
  // stamp would immediately invalidate. After the live version checks, pin the
  // exact as-gathered revision in the manifest.
  const live = await createCommandReadContext(tx, liftV2Purpose).fact(playbookIdentity.id, { mode: 'following' });
  if (live.type !== playbookType) throw new Error('需要待核验的策略。');
  const liveProposal = parsePlaybook(live.value, { allowStatus: true });
  if (liveProposal.version !== playbookIdentity.version || liveProposal.strategyId !== playbookIdentity.strategyId ||
      liveProposal.polarity !== playbookIdentity.polarity) throw new Error('对账必须使用当前策略版本。');
  const fact = await ctx.read.fact(playbookIdentity.id, { mode: 'pinned', rev: live.ref.rev });
  if (fact.ref.rev !== live.ref.rev || fact.accessEpoch !== live.accessEpoch) {
    throw new Error('策略修订在冻结前已变化。');
  }
  const proposal = parsePlaybook(fact.value, { allowStatus: true });
  if (proposal.version !== playbookIdentity.version || proposal.strategyId !== playbookIdentity.strategyId ||
      proposal.polarity !== playbookIdentity.polarity) throw new Error('对账必须使用当前策略版本。');
  await openReflection(ctx.read, proposal);
  const assembled = await assembleLanes(
    deps, tx, ctx,
    { id: playbookIdentity.id, version: playbookIdentity.version, strategyId: proposal.strategyId, polarity: proposal.polarity },
    asOf,
  );
  return {
    ...assembled,
    rev: live.ref.rev,
    input: {
      playbookId: playbookIdentity.id,
      version: playbookIdentity.version,
      strategyId: proposal.strategyId,
      polarity: proposal.polarity,
      asOf,
      episodes: assembled.episodes,
      pairs: assembled.pairs,
    },
  };
}

async function cancelOwnedWork(deps: PlaybookLiftRunnerDeps, ref: WorkRef): Promise<string | undefined> {
  try {
    await cancelWork(deps.db, ref, async tx => {
      await tx.query(
        'DELETE FROM work_outbox WHERE learner_id=$1 AND work_id=$2 AND generation=$3',
        [tx.learner, ref.workId, ref.generation],
      );
    });
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function assembleLanes(
  deps: PlaybookLiftRunnerDeps,
  tx: Parameters<typeof createLiftEvidenceReader>[0],
  ctx: { readonly read: Parameters<typeof createLiftEvidenceReader>[1]; readonly snapshotTick: Parameters<typeof createLiftEvidenceReader>[3] },
  playbookIdentity: { readonly id: FactId; readonly version: number; readonly strategyId: string; readonly polarity: 'effective' | 'anti_pattern' },
  asOf: string,
): Promise<AssembledLanes> {
  const reader = createLiftEvidenceReader(tx, ctx.read, deps.learner, ctx.snapshotTick);
  let episodes: readonly LiftExposureInput[] = [];
  let lane1: LiftLaneState = 'empty';
  try {
    const cohort = deps.reopenEpisodes
      ? await deps.reopenEpisodes(playbookIdentity.id, playbookIdentity.version, asOf)
      : await reopenLiftEpisodes(reader, playbookIdentity, asOf);
    if (cohort === null) lane1 = 'unknown';
    else {
      episodes = await resolveLiftAttemptPriors(cohort, deps.priorLookup);
      lane1 = episodes.length ? 'computed' : 'empty';
    }
  } catch {
    lane1 = 'unavailable';
  }

  let assemblies: readonly LiftPairAssembly[] = [];
  let lane2: LiftLaneState = 'unknown';
  try {
    const cohort = deps.reopenPairs
      ? await deps.reopenPairs(playbookIdentity.id, playbookIdentity.version, asOf)
      : deps.armLinks ? await reopenLiftPairs(reader, deps.armLinks) : null;
    if (cohort === null) lane2 = 'unknown';
    else {
      assemblies = cohort;
      lane2 = cohort.length ? 'computed' : 'empty';
    }
  } catch {
    lane2 = 'unavailable';
  }
  const pairs = assembleLane2Pairs(assemblies, asOf);
  // A non-empty host cohort that loses every pair to the prospective-freeze
  // check is not a known-empty lane 2; it is an unknown cohort.
  if (lane2 === 'computed' && pairs.length === 0) lane2 = 'unknown';
  if (deps.reopenEpisodes || deps.reopenPairs) {
    const refs = [...episodes.flatMap(ep => [ep.exposure, ...ep.attempts.map(at => at.submission)]),
      ...pairs.flatMap(pair => [pair.intervention, ...(pair.baseline ? [pair.baseline.submission] : []),
        ...(pair.posttest ? [pair.posttest.submission] : [])])];
    for (const ref of refs) await openWitness(ctx.read, ref, liftV2Purpose);
  }
  return { episodes, pairs, lanes: { lane1, lane2 } };
}

// One rolling recompute for one playbook version through the real kernel
// candidate pipeline. The evidence is assembled inside the gather snapshot so
// every fact/slot the adapters open is part of the sealed manifest and its
// basisDigest. The Python engine computes outside the snapshot;
// submitCandidate settles the derivation; then the apply command re-reads that
// exact derivation before mutating the fact. Anything short of a fully settled
// outcome leaves the fact untouched.
export async function runLiftRecompute(
  deps: PlaybookLiftRunnerDeps,
  playbook: { readonly id: FactId; readonly version: number; readonly strategyId: string; readonly polarity: 'effective' | 'anti_pattern' },
  options: { readonly asOf?: string; readonly signal?: AbortSignal } = {},
): Promise<LiftRecomputeResult> {
  const asOf = options.asOf ?? (deps.now ?? (() => new Date()))().toISOString();
  const signal = options.signal ?? deps.signal;
  const slotKey = playbookLiftSlotKey(playbook.id, playbook.version);
  const scope = { learner: deps.learner };
  const policy = liftV2Policy();
  if (signal?.aborted) {
    return { status: 'skipped', playbookId: playbook.id, reason: 'aborted' };
  }

  let lanes: LiftLanes = { lane1: 'unknown', lane2: 'unknown' };
  let owned: WorkRef | undefined;
  let expectedRev: Revision | undefined;
  let failureReason: LiftRecomputeSkip['reason'] = 'pipeline_incomplete';
  const skip = async (reason: LiftRecomputeSkip['reason'], detail?: string): Promise<LiftRecomputeResult> => {
    const cleanup = owned && await cancelOwnedWork(deps, owned);
    const explanation = [detail, cleanup && `cleanup failed: ${cleanup}`].filter(Boolean).join(' · ');
    return { status: 'skipped', playbookId: playbook.id, reason, lanes, ...(explanation ? { detail: explanation } : {}) };
  };
  try {
    const workRef = await deps.db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      const request = { slotType: interventionLiftType, slotKey, deriver: liftV2Deriver };
      await requestCatalogedWork(tx, tick, request, '{}', { reuseSlot: true, pendingState: 'routed_pending' });
      return requestWork(tx, tick, request, 'routed_pending');
    }));
    owned = workRef;
    const gathered = await deps.db.snapshot(scope, tx =>
      gatherSnapshot(
        { ...deps.db, snapshot: (_scope, read) => read(tx) },
        { learner: deps.learner, purpose: liftV2Purpose },
        async ctx => {
          const assembled = await gatherLiftInput(deps, tx, ctx, playbook, asOf);
          lanes = assembled.lanes;
          expectedRev = assembled.rev;
          return {
            kind: 'input' as const,
            data: assembled.input as unknown as Json,
            effects: [],
          };
        },
      ),
    );

    if (gathered.plan.kind !== 'input') return skip('pipeline_incomplete', gathered.plan.kind);
    if (signal?.aborted) return skip('aborted');
    const input = gathered.plan.data as unknown as InterventionLiftV2Input;
    if (!input.episodes.length && !input.pairs.length) {
      return skip(lanes.lane1 === 'unavailable' || lanes.lane2 === 'unavailable' ? 'pipeline_incomplete' :
        lanes.lane2 === 'unknown' || lanes.lane1 === 'unknown' ? 'cohort_unknown' : 'no_new_evidence');
    }
    const sealed = await sealCandidate(deps.db, workRef, policy, gathered);
    if (sealed.kind === 'retry') {
      owned = sealed.ref;
      return skip('pipeline_incomplete', sealed.reason);
    }
    if (sealed.kind !== 'sealed') return skip('pipeline_incomplete', sealed.kind);
    if (signal?.aborted) return skip('aborted');

    failureReason = 'derive_failed';
    const derived = await deps.python.derive(liftV2Deriver, sealed.plan.data);
    if (derived.kind !== 'ok') return skip('derive_failed', derived.reason);
    if (signal?.aborted) return skip('aborted');

    failureReason = 'pipeline_incomplete';
    const submitted = await submitCandidate(deps.db, workRef, policy, sealed.id, derived.outcome, deps.hooks);
    if (submitted.kind === 'retry') {
      owned = submitted.ref;
      return skip('pipeline_incomplete', submitted.reason);
    }
    if (submitted.kind !== 'effective') return skip('pipeline_incomplete', submitted.kind);
    owned = undefined;
    if ((derived.outcome as { kind: string }).kind === 'unknown') return skip('outcome_unknown');

    const value = (derived.outcome as { value: Record<string, unknown> }).value;
    const summary = value.summary as Record<string, unknown> | undefined;
    if (!summary || typeof summary.verdict !== 'string' || summary.verdict === 'inconclusive') {
      return {
        status: 'computed_not_applied',
        playbookId: playbook.id,
        verdict: String(summary?.verdict ?? 'inconclusive'),
        derivationId: sealed.id,
        reason: 'inconclusive_outcome',
        lanes,
      };
    }
    if (signal?.aborted) {
      return { status: 'skipped', playbookId: playbook.id, reason: 'aborted', lanes };
    }
      await deps.executeCommand({
        type: 'learner.applyPlaybookLift',
        actor: 'learner',
        input: {
          id: playbook.id,
          expectedRev,
          version: playbook.version,
          liftId: sealed.id,
        },
      });
    return { status: 'applied', playbookId: playbook.id, verdict: summary.verdict, derivationId: sealed.id, lanes };
  } catch (error) {
    return skip(signal?.aborted ? 'aborted' : failureReason, error instanceof Error ? error.message : String(error));
  }
}

const inFlight = new Set<string>();

// Batch entry the maintenance host calls on its existing cadence. Returns
// per-playbook outcomes without throwing so one failure never poisons the run.
// A lane-2 adapter failure is lane-2 unknown, never a lane-1 failure.
export async function runWeeklyLiftV2(
  deps: PlaybookLiftRunnerDeps,
  options: { readonly asOf?: string; readonly limit?: number; readonly signal?: AbortSignal } = {},
): Promise<{ readonly asOf: string; readonly results: readonly LiftRecomputeResult[]; readonly aborted: boolean }> {
  const asOf = options.asOf ?? (deps.now ?? (() => new Date()))().toISOString();
  const limit = options.limit ?? deps.maxPlaybooksPerRun ?? 16;
  const signal = options.signal ?? deps.signal;
  const results: LiftRecomputeResult[] = [];
  for await (const playbook of scanLiftCandidates(deps, limit, signal)) {
    if (signal?.aborted) {
      results.push({ status: 'skipped', playbookId: playbook.id, reason: 'aborted' });
      break;
    }
    const key = `${deps.learner}:${playbook.id}:${playbook.version}`;
    if (inFlight.has(key)) {
      results.push({ status: 'skipped', playbookId: playbook.id, reason: 'already_running' });
      continue;
    }
    inFlight.add(key);
    try {
      results.push(await runLiftRecompute(deps, playbook, { asOf, ...(signal ? { signal } : {}) }));
    } catch (error) {
      results.push({
        status: 'skipped',
        playbookId: playbook.id,
        reason: signal?.aborted ? 'aborted' : 'pipeline_incomplete',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      inFlight.delete(key);
    }
  }
  return { asOf, results, aborted: signal?.aborted ?? false };
}
