import { sealCandidate, submitCandidate, type CandidateHooks, type CandidatePolicy } from '../../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../../kernel/src/derivations/gather.ts';
import { readCurrentSlotOutcome } from '../../../kernel/src/derivations/revalidate.ts';
import {
  commandId, createCommandReadContext, createLearnerHost, derivationId, stableId,
  type CommandHooks, type Db, type FactId, type GatherContext, type Json, type LearnerId, type ReadTransaction, type Revision,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { cancelWork, requestCatalogedWork, requestWork, type WorkRef } from '../../../kernel/src/work/index.ts';
import {
  interventionLiftType, type ExplicitPairInput, type InterventionLiftV2Input, type LiftExposureInput, type WitnessRef,
} from '../../../modules/learner/intervention-lift.ts';
import { openWitness } from '../../../modules/learner/views/memory-evidence.ts';
import { openReflection, playbook as parsePlaybook, playbookLiftSlotKey, playbookType } from '../../../modules/learner/playbook.ts';
import liftSlot from '../../../modules/learner/slots/intervention-lift.ts';
import {
  createLiftEvidenceReader, liftEvidencePurpose, reopenLiftEpisodes, reopenLiftPairs,
  type LiftArmLink, type LiftPairAssembly,
} from './playbook-lift-evidence.ts';
import { canonicalInstant, errorMessage, finiteProbability, isRecord, listLiveFacts, MS_PER_DAY, safeInstant } from './research-shared.ts';

export { liftEvidencePurpose, type LiftArmLink, type LiftPairAssembly } from './playbook-lift-evidence.ts';

export const liftV2Deriver = 'learner/intervention-lift@2';
export const liftV2Purpose = liftEvidencePurpose;
const MAX_PAIRS = 512;
const MAX_EPISODES = 512;
const V2_VERDICTS = new Set(['verified', 'anti_verified', 'demoted', 'stale_review', 'inconclusive']);
const ELIGIBLE_STATUSES = new Set(['candidate', 'verified', 'stale_review']);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

export type ReopenLiftCohortV2 = (playbookId: FactId, version: number, asOf: string) => Promise<readonly LiftPairAssembly[] | null>;
export type LiftPriorLookup = (submission: WitnessRef, occurredAt: string) => Promise<number | null>;
export type ReopenLiftEpisodes = (playbookId: FactId, version: number, asOf: string) => Promise<readonly LiftExposureInput[] | null>;
export type PlaybookLiftRunnerDeps = {
  readonly db: Db; readonly learner: LearnerId; readonly hooks: CandidateHooks;
  readonly python: { readonly derive: (deriver: string, input: unknown) => Promise<{ readonly kind: 'ok'; readonly outcome: unknown } | { readonly kind: 'failed'; readonly reason: string }> };
  readonly reopenPairs?: ReopenLiftCohortV2; readonly reopenEpisodes?: ReopenLiftEpisodes;
  readonly armLinks?: readonly LiftArmLink[]; readonly priorLookup?: LiftPriorLookup;
  readonly executeCommand: (input: { readonly type: string; readonly input: unknown; readonly actor: 'learner' | 'companion' }) => Promise<unknown>;
  readonly now?: () => Date; readonly maxPlaybooksPerRun?: number; readonly signal?: AbortSignal;
};
export type LiftLaneState = 'computed' | 'empty' | 'unknown' | 'unavailable';
export type LiftLanes = { readonly lane1: LiftLaneState; readonly lane2: LiftLaneState };
export type LiftRecomputeSkip = {
  readonly status: 'skipped'; readonly playbookId: FactId; readonly detail?: string; readonly lanes?: LiftLanes;
  readonly reason: 'no_new_evidence' | 'cohort_unknown' | 'slot_mismatch' | 'derive_failed' | 'outcome_unknown' | 'pipeline_incomplete' | 'aborted' | 'already_running';
};
export type LiftRecomputeResult =
  | { readonly status: 'applied'; readonly playbookId: FactId; readonly verdict: string; readonly derivationId: string; readonly lanes: LiftLanes }
  | { readonly status: 'computed_not_applied'; readonly playbookId: FactId; readonly verdict: string; readonly derivationId: string; readonly reason: string; readonly lanes: LiftLanes }
  | LiftRecomputeSkip;

type PlaybookIdentity = { readonly id: FactId; readonly version: number; readonly strategyId: string; readonly polarity: 'effective' | 'anti_pattern' };

export function bindLiftCommand(db: Db, learner: LearnerId, module: LoadedModule, hooks: CommandHooks): PlaybookLiftRunnerDeps['executeCommand'] {
  const command = createLearnerHost(db, learner).boundHandler([module], hooks, undefined, {
    bindCommandRead: (tx, _request, base) => ({
      ...base,
      async slot(ref, options) {
        if (ref.learner !== learner || ref.type !== interventionLiftType || options.mode !== 'following') return base.slot(ref, options);
        return await readCurrentSlotOutcome(tx, ref, liftV2Deriver, liftV2Purpose) ??
          { id: derivationId('0'.repeat(26)), slot: ref, outcome: { kind: 'unknown', reason: '当前核验槽尚无落定结果。' } };
      },
    }),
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

export function assembleLane2Pairs(assemblies: readonly LiftPairAssembly[], asOf: string): readonly ExplicitPairInput[] {
  const asOfMs = canonicalInstant(asOf);
  const seen = new Set<string>();
  const pairs: ExplicitPairInput[] = [];
  const sorted = [...assemblies].filter(r => safeInstant(r.deliveredAt) <= asOfMs).sort((a, b) => a.intervention.id.localeCompare(b.intervention.id));
  for (const row of sorted) {
    if (pairs.length >= MAX_PAIRS || seen.has(row.intervention.id)) continue;
    const deliveredMs = safeInstant(row.deliveredAt);
    const plannedMs = row.plannedAt === undefined ? Number.NaN : safeInstant(row.plannedAt);
    if (!Number.isFinite(deliveredMs) || !Number.isFinite(plannedMs) || plannedMs >= deliveredMs) continue;
    if (!nonEmpty(row.plannedBaselineItem) || !nonEmpty(row.plannedPosttestItem) || !nonEmpty(row.comparisonKey)) continue;
    const { baseline, posttest } = row;
    if ((baseline?.item !== undefined && baseline.item !== row.plannedBaselineItem) ||
        (posttest?.item !== undefined && posttest.item !== row.plannedPosttestItem) ||
        (baseline?.comparisonKey !== undefined && baseline.comparisonKey !== row.comparisonKey) ||
        (posttest?.comparisonKey !== undefined && posttest.comparisonKey !== row.comparisonKey)) continue;
    const postMs = posttest ? safeInstant(posttest.occurredAt) : Number.NaN;
    pairs.push({
      intervention: row.intervention, deliveredAt: row.deliveredAt,
      baseline: baseline === null ? null : {
        submission: baseline.submission, occurredAt: baseline.occurredAt, independent: baseline.independent,
        score: baseline.independent && safeInstant(baseline.occurredAt) < deliveredMs && finiteProbability(baseline.score) ? baseline.score : null,
      },
      posttest: posttest === null ? null : {
        submission: posttest.submission, occurredAt: posttest.occurredAt, independent: posttest.independent, novelty: posttest.novelty ?? 'same',
        score: posttest.independent && (posttest.novelty === 'isomorphic' || posttest.novelty === 'transfer') &&
          postMs >= deliveredMs + 3 * MS_PER_DAY && postMs <= deliveredMs + 14 * MS_PER_DAY && finiteProbability(posttest.score) ? posttest.score : null,
      },
    });
    seen.add(row.intervention.id);
  }
  return pairs;
}

export async function resolveLiftAttemptPriors(
  cohort: readonly LiftExposureInput[], priorLookup?: LiftPriorLookup,
): Promise<readonly LiftExposureInput[]> {
  const resolved: LiftExposureInput[] = [];
  const seen = new Set<string>();
  for (const episode of cohort) {
    if (resolved.length >= MAX_EPISODES) break;
    if (!Number.isSafeInteger(episode.coExposureCount) || episode.coExposureCount < 1 || episode.coExposureCount > 16 || !Number.isFinite(safeInstant(episode.exposedAt))) continue;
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
  const rows = await deps.db.snapshot({ learner: deps.learner }, tx => listLiveFacts(tx, { types: [playbookType], order: 'id' }));
  let yielded = 0;
  for (const row of rows) {
    if (signal?.aborted || yielded >= limit) return;
    const data = isRecord(row.value) ? row.value : undefined;
    const status = typeof data?.status === 'string' ? data.status : '';
    if (!ELIGIBLE_STATUSES.has(status)) continue;
    yielded += 1;
    yield {
      id: row.id, rev: row.rev as Revision, version: typeof data?.version === 'number' ? data.version : 1,
      strategyId: typeof data?.strategyId === 'string' ? data.strategyId : '',
      polarity: data?.polarity === 'anti_pattern' ? 'anti_pattern' : 'effective', status,
      lastEvidenceAt: isRecord(data?.lift) && typeof data.lift.lastEvidenceAt === 'string' ? data.lift.lastEvidenceAt : null,
    };
  }
}

const liftV2Policy = (): CandidatePolicy => ({
  deriver: liftV2Deriver,
  purpose: liftV2Purpose,
  slot: {
    type: liftSlot.type,
    accept(ctx, candidate, current) {
      if (candidate.kind === 'unknown') return { ok: true };
      const summary = isRecord(candidate.value) && isRecord(candidate.value.summary) ? candidate.value.summary : undefined;
      if (typeof summary?.verdict !== 'string' || !V2_VERDICTS.has(summary.verdict)) return { ok: false, reason: '实证结论不是 v2 判定摘要。' };
      return liftSlot.accept ? liftSlot.accept(ctx, candidate, current) : { ok: true };
    },
    ...(liftSlot.adopt ? { adopt: liftSlot.adopt } : {}),
  },
});

function assertPlaybookIdentity(proposal: ReturnType<typeof parsePlaybook>, expected: PlaybookIdentity) {
  if (proposal.version !== expected.version || proposal.strategyId !== expected.strategyId || proposal.polarity !== expected.polarity) {
    throw new Error('对账必须使用当前策略版本。');
  }
}

async function runLane<T>(load: () => Promise<readonly T[] | null>): Promise<{ readonly items: readonly T[]; readonly state: LiftLaneState }> {
  try {
    const items = await load();
    return items === null ? { items: [], state: 'unknown' } : { items, state: items.length ? 'computed' : 'empty' };
  } catch {
    return { items: [], state: 'unavailable' };
  }
}

async function gatherLiftInput(deps: PlaybookLiftRunnerDeps, tx: ReadTransaction, ctx: GatherContext, id: PlaybookIdentity, asOf: string) {
  // Read live fact outside gather manifest before pinning so same-version apply stamps do not self-invalidate.
  const live = await createCommandReadContext(tx, liftV2Purpose).fact(id.id, { mode: 'following' });
  if (live.type !== playbookType) throw new Error('需要待核验的策略。');
  assertPlaybookIdentity(parsePlaybook(live.value, { allowStatus: true }), id);
  const fact = await ctx.read.fact(id.id, { mode: 'pinned', rev: live.ref.rev });
  if (fact.ref.rev !== live.ref.rev || fact.accessEpoch !== live.accessEpoch) throw new Error('策略修订在冻结前已变化。');
  const proposal = parsePlaybook(fact.value, { allowStatus: true });
  assertPlaybookIdentity(proposal, id);
  await openReflection(ctx.read, proposal);

  const reader = createLiftEvidenceReader(tx, ctx.read, deps.learner, ctx.snapshotTick);
  const identity: PlaybookIdentity = { id: id.id, version: id.version, strategyId: proposal.strategyId, polarity: proposal.polarity };
  const l1 = await runLane(async () => {
    const cohort = deps.reopenEpisodes ? await deps.reopenEpisodes(id.id, id.version, asOf) : await reopenLiftEpisodes(reader, identity, asOf);
    return cohort === null ? null : resolveLiftAttemptPriors(cohort, deps.priorLookup);
  });
  const l2 = await runLane(async () =>
    deps.reopenPairs ? deps.reopenPairs(id.id, id.version, asOf) : deps.armLinks ? reopenLiftPairs(reader, deps.armLinks) : null);
  const pairs = assembleLane2Pairs(l2.items, asOf);
  const lane2: LiftLaneState = l2.state === 'computed' && !pairs.length ? 'unknown' : l2.state;
  if (deps.reopenEpisodes || deps.reopenPairs) {
    const refs = [
      ...l1.items.flatMap(ep => [ep.exposure, ...ep.attempts.map(at => at.submission)]),
      ...pairs.flatMap(p => [p.intervention, ...(p.baseline ? [p.baseline.submission] : []), ...(p.posttest ? [p.posttest.submission] : [])]),
    ];
    for (const ref of refs) await openWitness(ctx.read, ref, liftV2Purpose);
  }
  return {
    rev: live.ref.rev,
    lanes: { lane1: l1.state, lane2 } as LiftLanes,
    input: { playbookId: id.id, version: id.version, strategyId: proposal.strategyId, polarity: proposal.polarity, asOf, episodes: l1.items, pairs } as InterventionLiftV2Input,
  };
}

async function cancelOwnedWork(deps: PlaybookLiftRunnerDeps, ref: WorkRef): Promise<string | undefined> {
  try {
    await cancelWork(deps.db, ref, async tx => {
      await tx.query('DELETE FROM work_outbox WHERE learner_id=$1 AND work_id=$2 AND generation=$3', [tx.learner, ref.workId, ref.generation]);
    });
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

export async function runLiftRecompute(
  deps: PlaybookLiftRunnerDeps,
  playbook: PlaybookIdentity,
  options: { readonly asOf?: string; readonly signal?: AbortSignal } = {},
): Promise<LiftRecomputeResult> {
  const asOf = options.asOf ?? (deps.now ?? (() => new Date()))().toISOString();
  const signal = options.signal ?? deps.signal;
  if (signal?.aborted) return { status: 'skipped', playbookId: playbook.id, reason: 'aborted' };

  const slotKey = playbookLiftSlotKey(playbook.id, playbook.version);
  const scope = { learner: deps.learner };
  const policy = liftV2Policy();
  let lanes: LiftLanes = { lane1: 'unknown', lane2: 'unknown' };
  let owned: WorkRef | undefined;
  let expectedRev: Revision | undefined;
  let failureReason: LiftRecomputeSkip['reason'] = 'pipeline_incomplete';
  const skip = async (reason: LiftRecomputeSkip['reason'], detail?: string): Promise<LiftRecomputeResult> => {
    const cleanup = owned && await cancelOwnedWork(deps, owned);
    const explanation = [detail, cleanup && `cleanup failed: ${cleanup}`].filter(Boolean).join(' · ');
    return { status: 'skipped', playbookId: playbook.id, reason, lanes, ...(explanation ? { detail: explanation } : {}) };
  };
  const retrySkip = (res: { readonly kind: 'retry'; readonly ref: WorkRef; readonly reason: string } | { readonly kind: string }) => {
    if (res.kind === 'retry' && 'ref' in res) owned = res.ref;
    return skip('pipeline_incomplete', 'reason' in res ? res.reason : res.kind);
  };

  try {
    const workRef = await deps.db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      const req = { slotType: interventionLiftType, slotKey, deriver: liftV2Deriver };
      await requestCatalogedWork(tx, tick, req, '{}', { reuseSlot: true, pendingState: 'routed_pending' });
      return requestWork(tx, tick, req, 'routed_pending');
    }));
    owned = workRef;
    const gathered = await deps.db.snapshot(scope, tx =>
      gatherSnapshot({ ...deps.db, snapshot: (_s, read) => read(tx) }, { learner: deps.learner, purpose: liftV2Purpose }, async ctx => {
        const assembled = await gatherLiftInput(deps, tx, ctx, playbook, asOf);
        lanes = assembled.lanes;
        expectedRev = assembled.rev;
        return { kind: 'input' as const, data: assembled.input as unknown as Json, effects: [] };
      }),
    );
    if (gathered.plan.kind !== 'input') return skip('pipeline_incomplete', gathered.plan.kind);
    if (signal?.aborted) return skip('aborted');
    const input = gathered.plan.data as unknown as InterventionLiftV2Input;
    if (!input.episodes.length && !input.pairs.length) {
      return skip(lanes.lane1 === 'unavailable' || lanes.lane2 === 'unavailable' ? 'pipeline_incomplete' :
        lanes.lane2 === 'unknown' || lanes.lane1 === 'unknown' ? 'cohort_unknown' : 'no_new_evidence');
    }
    const sealed = await sealCandidate(deps.db, workRef, policy, gathered);
    if (sealed.kind !== 'sealed') return retrySkip(sealed);
    if (signal?.aborted) return skip('aborted');

    failureReason = 'derive_failed';
    const derived = await deps.python.derive(liftV2Deriver, sealed.plan.data);
    if (derived.kind !== 'ok') return skip('derive_failed', derived.reason);
    if (signal?.aborted) return skip('aborted');

    failureReason = 'pipeline_incomplete';
    const submitted = await submitCandidate(deps.db, workRef, policy, sealed.id, derived.outcome, deps.hooks);
    if (submitted.kind !== 'effective') return retrySkip(submitted);
    owned = undefined;
    if ((derived.outcome as { kind: string }).kind === 'unknown') return skip('outcome_unknown');

    const summary = (derived.outcome as { value: { summary?: Record<string, unknown> } }).value.summary;
    if (!summary || typeof summary.verdict !== 'string' || summary.verdict === 'inconclusive') {
      return { status: 'computed_not_applied', playbookId: playbook.id, verdict: String(summary?.verdict ?? 'inconclusive'), derivationId: sealed.id, reason: 'inconclusive_outcome', lanes };
    }
    if (signal?.aborted) return { status: 'skipped', playbookId: playbook.id, reason: 'aborted', lanes };
    await deps.executeCommand({ type: 'learner.applyPlaybookLift', actor: 'learner', input: { id: playbook.id, expectedRev, version: playbook.version, liftId: sealed.id } });
    return { status: 'applied', playbookId: playbook.id, verdict: summary.verdict, derivationId: sealed.id, lanes };
  } catch (error) {
    return skip(signal?.aborted ? 'aborted' : failureReason, errorMessage(error));
  }
}

const inFlight = new Set<string>();

export async function runWeeklyLiftV2(
  deps: PlaybookLiftRunnerDeps,
  options: { readonly asOf?: string; readonly limit?: number; readonly signal?: AbortSignal } = {},
): Promise<{ readonly asOf: string; readonly results: readonly LiftRecomputeResult[]; readonly aborted: boolean }> {
  const asOf = options.asOf ?? (deps.now ?? (() => new Date()))().toISOString();
  const signal = options.signal ?? deps.signal;
  const results: LiftRecomputeResult[] = [];
  for await (const playbook of scanLiftCandidates(deps, options.limit ?? deps.maxPlaybooksPerRun ?? 16, signal)) {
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
      results.push({ status: 'skipped', playbookId: playbook.id, reason: signal?.aborted ? 'aborted' : 'pipeline_incomplete', detail: errorMessage(error) });
    } finally {
      inFlight.delete(key);
    }
  }
  return { asOf, results, aborted: signal?.aborted ?? false };
}
