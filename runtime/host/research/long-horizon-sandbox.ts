import {
  commandId, factId, FactNotFoundError, FactReadDeniedError, KernelCommandError,
  listTombstonedIds, readRecordedCommand,
  type CommandHooks, type CommandReceipt, type Db, type FactId, type FactSnapshot,
  type Json, type LearnerId, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  createPythonDeriverHost, longHorizonMpcMethod,
  type LongHorizonMpcInput, type LongHorizonMpcResult, type PythonDeriverHost,
} from '@mangekyo/python-deriver';
import { campaignArcType } from '@mangekyo/module-plan/views/campaign-arc';
import {
  buildDriftAlignmentBrief, confirmAlignmentDecisionCommand, projectGreenLightPrep,
  projectZeroGuiltHorizon,
  type DriftAlignmentOption, type GreenLightPrepProjection,
  type RedLightDriftAlignmentBrief, type ZeroGuiltHorizonProjection,
} from '@mangekyo/module-plan/views/long-horizon-alignment';
import { StrategicInputError } from '@mangekyo/module-plan/views/strategic-alignment';
import { triagePolicyType } from '@mangekyo/module-plan/views/triage-policy';
import { asRecord, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { stableId, storageRead, studioHost, studioLearner, studioModule, ulidExact } from '../core/identity.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';
import {
  gatherSandboxInput,
  type FactGuardWitness, type LongHorizonPrivacyAudit,
} from './long-horizon-gather.ts';

export type { FactGuardWitness, LongHorizonPrivacyAudit };

const TICK_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const ALLOWED_CONFIRM_KEYS = new Set([
  'briefId', 'optionId', 'confirmed', 'requestId', 'expectedRevs', 'expectedEpochs',
]);
const ALLOWED_GUARD_KEYS = new Set(['decision', 'triage', 'goal', 'campaign']);

export type LongHorizonConfirmGuards = Readonly<{
  readonly decision: FactGuardWitness;
  readonly triage: FactGuardWitness;
  readonly campaign: FactGuardWitness;
  readonly goal: FactGuardWitness | null;
}>;

export type LongHorizonSandboxSnapshot = Readonly<{
  readonly asOf: string;
  readonly seed: number;
  readonly carePaused: boolean;
  readonly truncated: boolean;
  readonly truncationReasons: readonly string[];
  readonly mpc: LongHorizonMpcResult;
  readonly horizon: ZeroGuiltHorizonProjection;
  readonly alignmentBrief: RedLightDriftAlignmentBrief | null;
  readonly greenLightPrep: GreenLightPrepProjection;
  readonly privacyAudit: LongHorizonPrivacyAudit;
  readonly confirmGuards: LongHorizonConfirmGuards | null;
}>;

export type EvaluateSandboxOptions = Readonly<{
  readonly now?: string;
  readonly timeZone?: string;
  readonly seed?: number;
  readonly horizonWeeks?: number;
  readonly examAddedOrTightened?: boolean;
}>;

export type ConfirmAlignmentExpectedRevs = Readonly<{
  readonly decision?: number | null;
  readonly triage?: number | null;
  readonly goal?: number;
  readonly campaign?: number | null;
}>;

export type ConfirmAlignmentExpectedEpochs = Readonly<{
  readonly decision?: string | null;
  readonly triage?: string | null;
  readonly goal?: string;
  readonly campaign?: string | null;
}>;

export type ConfirmAlignmentInput = Readonly<{
  readonly briefId: string;
  readonly optionId: string;
  readonly confirmed: boolean;
  readonly requestId?: string;
  readonly expectedRevs?: ConfirmAlignmentExpectedRevs;
  readonly expectedEpochs?: ConfirmAlignmentExpectedEpochs;
}>;

export type ConfirmAlignmentInternalOptions = Readonly<{
  readonly actor?: 'learner' | 'companion';
  readonly evalOptions?: Omit<EvaluateSandboxOptions, 'now'>;
}>;

export type ConfirmAlignmentResult = Readonly<{
  readonly briefId: string;
  readonly optionId: string;
  readonly committed: boolean;
  readonly proposedOnly: boolean;
  readonly wroteCount: number;
  readonly proposalIds: readonly string[];
}>;

export type LongHorizonSandboxOptions = Readonly<{
  readonly learner?: LearnerId;
  readonly pythonHost?: PythonDeriverHost;
  readonly hooks?: CommandHooks;
  readonly now?: () => string;
}>;

type LiveGuardState = Readonly<{
  readonly rev: Revision | null;
  readonly accessEpoch: Tick | null;
  readonly hasNonEmptyData: boolean;
}>;

function buildQuietMpcResult(asOf: string, seed: number, horizonWeeks: number): LongHorizonMpcResult {
  const lambda = 0.085;
  const curve = Array.from({ length: 7 }, (_, d) => Number(Math.exp(-lambda * d).toFixed(4)));
  const weeklyHours = Array.from({ length: horizonWeeks }, (_, idx) => ({
    week_index: idx + 1,
    low: 2,
    median: 5.5,
    high: 10,
    ramp_factor: 1,
  }));
  return {
    method_version: longHorizonMpcMethod,
    as_of: asOf,
    seed,
    mutates_three_state_beliefs: false,
    capacity: {
      status: 'unknown',
      reason: 'insufficient_history',
      observed_active_days: 0,
      fatigue_decay_lambda: lambda,
      fatigue_decay_curve: curve,
      slot_bandwidth: (['morning', 'afternoon', 'evening', 'late_night'] as const).map(slot => ({
        slot,
        status: 'unknown',
        sample_days: 0,
        effective_yield: null,
        mean_minutes: null,
      })),
      weekly_hours: weeklyHours,
    },
    trajectories: [],
    prep_radar: { window_days: [7, 21], prep_candidates: [], wait_transfer_probes: [] },
    risk_ranking: [],
    bandit: {
      status: 'unknown',
      adaptive_exploration_rate: 0.5,
      cooled_tombstone_count: 0,
      arms: [],
      selected_candidate_id: null,
    },
  };
}

function parseOptionalExpectedRevs(raw: unknown): ConfirmAlignmentExpectedRevs | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RequestError(400, '期望版本号格式无效。', 'invalid_field', 'expectedRevs');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_GUARD_KEYS.has(key)) {
      throw new RequestError(400, '期望版本号包含不支持的字段。', 'invalid_field', 'expectedRevs');
    }
    const v = obj[key];
    if (v === undefined) continue;
    if (key === 'goal') {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > 2_147_483_647) {
        throw new RequestError(400, '目标期望版本号无效。', 'invalid_field', 'expectedRevs.goal');
      }
    } else if (v !== null && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > 2_147_483_647)) {
      throw new RequestError(400, '期望版本号无效。', 'invalid_field', `expectedRevs.${key}`);
    }
  }
  return obj as ConfirmAlignmentExpectedRevs;
}

function parseOptionalExpectedEpochs(raw: unknown): ConfirmAlignmentExpectedEpochs | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RequestError(400, '期望授权纪元格式无效。', 'invalid_field', 'expectedEpochs');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_GUARD_KEYS.has(key)) {
      throw new RequestError(400, '期望授权纪元包含不支持的字段。', 'invalid_field', 'expectedEpochs');
    }
    const v = obj[key];
    if (v === undefined) continue;
    if (key === 'goal') {
      if (typeof v !== 'string' || !TICK_PATTERN.test(v)) {
        throw new RequestError(400, '目标期望授权纪元无效。', 'invalid_field', 'expectedEpochs.goal');
      }
    } else if (v !== null && (typeof v !== 'string' || !TICK_PATTERN.test(v))) {
      throw new RequestError(400, '期望授权纪元无效。', 'invalid_field', `expectedEpochs.${key}`);
    }
  }
  return obj as ConfirmAlignmentExpectedEpochs;
}

function parseConfirmAlignmentInput(raw: unknown): ConfirmAlignmentInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RequestError(400, '确认请求格式无效。', 'invalid_body');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_CONFIRM_KEYS.has(key)) {
      throw new RequestError(400, `红灯确认请求包含不允许的字段：${key}。`, 'invalid_field', key);
    }
  }
  if (obj.confirmed !== true) {
    throw new RequestError(
      400,
      '红灯战略偏航对齐必须经学习者显式确认后才能落盘。',
      'confirmation_required',
    );
  }
  const briefId = trimmedStr(obj.briefId);
  const optionId = trimmedStr(obj.optionId);
  if (!briefId || !optionId) {
    throw new RequestError(400, '缺少偏航对齐简报或选项标识。', 'invalid_field');
  }
  let requestId: string | undefined;
  if (obj.requestId !== undefined) {
    if (typeof obj.requestId !== 'string' || !obj.requestId.trim() || obj.requestId.length > 200) {
      throw new RequestError(400, '请求标识无效。', 'invalid_field', 'requestId');
    }
    requestId = obj.requestId.trim();
  }
  const expectedRevs = parseOptionalExpectedRevs(obj.expectedRevs);
  const expectedEpochs = parseOptionalExpectedEpochs(obj.expectedEpochs);
  return {
    briefId,
    optionId,
    confirmed: true,
    ...(requestId ? { requestId } : {}),
    ...(expectedRevs ? { expectedRevs } : {}),
    ...(expectedEpochs ? { expectedEpochs } : {}),
  };
}

async function readLiveGuard(tx: ReadTransaction, id: FactId): Promise<LiveGuardState> {
  let snap: FactSnapshot | undefined;
  try {
    snap = await storageRead(tx).fact(id, { mode: 'following' });
  } catch (error) {
    if (error instanceof FactNotFoundError) {
      return { rev: null, accessEpoch: null, hasNonEmptyData: false };
    }
    throw error;
  }
  const data = asRecord(snap.value);
  return {
    rev: snap.ref.rev,
    accessEpoch: snap.accessEpoch,
    hasNonEmptyData: Object.keys(data).length > 0,
  };
}

async function readOptionalLiveGuard(tx: ReadTransaction, id: FactId): Promise<LiveGuardState | null> {
  try {
    return await readLiveGuard(tx, id);
  } catch (error) {
    if (error instanceof FactReadDeniedError) return null;
    throw error;
  }
}

function receiptToConfirmResult(
  briefId: string,
  optionId: string,
  receipt: CommandReceipt,
): ConfirmAlignmentResult {
  const proposalIds = receipt.proposals.map(p => String(p));
  return {
    briefId,
    optionId,
    committed: receipt.wrote.length > 0,
    proposedOnly: receipt.wrote.length === 0 && proposalIds.length > 0,
    wroteCount: receipt.wrote.length,
    proposalIds,
  };
}

function collectReplayFactIds(decisionId: FactId, receipt: unknown): readonly string[] {
  const ids = new Set<string>([decisionId]);
  const wrote = asRecord(receipt).wrote;
  if (Array.isArray(wrote)) {
    for (const ref of wrote) {
      const id = trimmedStr(asRecord(ref).id);
      if (id && ulidExact.test(id)) ids.add(id);
    }
  }
  return [...ids];
}

function checkRecordedReplay(
  recorded: { readonly type: string; readonly input: unknown; readonly state: string; readonly receipt: unknown },
  expected: { readonly actor: 'learner' | 'companion'; readonly briefId: string; readonly optionId: string },
): ConfirmAlignmentResult {
  const env = asRecord(recorded.input);
  const inp = asRecord(env.input);
  if (recorded.type !== confirmAlignmentDecisionCommand
    || env.actor !== expected.actor
    || inp.briefId !== expected.briefId
    || inp.optionId !== expected.optionId) {
    throw new RequestError(409, '请求标识已被其他确认操作占用。', 'duplicate_command');
  }
  if (recorded.state !== 'done' && recorded.state !== 'proposed') {
    const code = recorded.state === 'undone' ? 'command_already_undone' : 'command_not_active';
    throw new RequestError(409, '该确认请求已撤回或失效，请使用新的请求标识重新确认。', code);
  }
  return receiptToConfirmResult(expected.briefId, expected.optionId, recorded.receipt as CommandReceipt);
}

function mapCommandError(error: unknown): never {
  if (error instanceof RequestError) throw error;
  if (error instanceof StrategicInputError) throw new RequestError(400, error.message, 'invalid_field');
  if (error instanceof KernelCommandError) {
    if (error.kind === 'purpose_write_denied' || error.kind === 'denied') {
      throw new RequestError(403, error.message, error.kind);
    }
    if (error.kind === 'revision_conflict' || error.kind === 'already_exists'
      || error.kind === 'duplicate_command' || error.kind === 'retracted' || error.kind === 'not_found') {
      throw new RequestError(409, error.message, error.kind);
    }
  }
  if (error instanceof FactReadDeniedError || error instanceof FactNotFoundError) {
    throw new RequestError(409, error.message, 'fact_unavailable');
  }
  throw error;
}

function assertGuardMatches(
  expectedRev: number | null | undefined,
  expectedEpoch: string | null | undefined,
  actual: LiveGuardState,
): void {
  if (expectedRev !== undefined && expectedRev !== actual.rev) {
    throw new RequestError(409, '目标状态版本已变化，请刷新后重试。', 'revision_conflict');
  }
  if (expectedEpoch !== undefined && expectedEpoch !== actual.accessEpoch) {
    throw new RequestError(409, '目标授权纪元已变化，请刷新后重试。', 'revision_conflict');
  }
}

export function openLongHorizonSandbox(db: Db, options: LongHorizonSandboxOptions = {}) {
  const learner = options.learner ?? studioLearner;
  const hooks = options.hooks ?? createStudioCommandHooks();
  const nowFn = options.now ?? (() => new Date().toISOString());
  const singletonId = (type: string) => factId(stableId('strategic-singleton', learner, type));
  const decisionIdFor = (briefId: string) => factId(stableId('decision', learner, briefId));

  async function runMpc(input: LongHorizonMpcInput): Promise<LongHorizonMpcResult> {
    const localPython = options.pythonHost ? null : createPythonDeriverHost({ maxWorkers: 1 });
    const python = options.pythonHost ?? localPython!;
    let derived: Awaited<ReturnType<PythonDeriverHost['derive']>>;
    try {
      derived = await python.derive(longHorizonMpcMethod, input);
    } finally {
      if (localPython) await localPython.close();
    }
    if (derived.kind !== 'ok' || derived.outcome.kind !== 'value') {
      throw new RequestError(
        502,
        derived.kind === 'failed' ? derived.reason : '远期沙盘推演未返回有效结果。',
        'mpc_deriver_failed',
      );
    }
    return derived.outcome.value as LongHorizonMpcResult;
  }

  async function evaluate(evalOptions: EvaluateSandboxOptions = {}): Promise<LongHorizonSandboxSnapshot> {
    const asOfIso = evalOptions.now ?? nowFn();
    const timeZone = evalOptions.timeZone ?? 'Asia/Shanghai';
    const seed = Math.max(0, Math.floor(evalOptions.seed ?? 42));
    const horizonWeeks = Math.max(1, Math.min(12, Math.floor(evalOptions.horizonWeeks ?? 4)));
    const triageId = singletonId(triagePolicyType);
    const campaignId = singletonId(campaignArcType);

    const snapData = await db.snapshot({ learner }, async tx => {
      const gathered = await gatherSandboxInput(
        tx, asOfIso, timeZone, seed, horizonWeeks, evalOptions.examAddedOrTightened === true,
      );
      if (gathered.carePaused) return { gathered, triageGuard: null, campaignGuard: null };
      const [triageGuard, campaignGuard] = await Promise.all([
        readOptionalLiveGuard(tx, triageId),
        readOptionalLiveGuard(tx, campaignId),
      ]);
      return { gathered, triageGuard, campaignGuard };
    });

    const { gathered } = snapData;
    if (gathered.carePaused) {
      return {
        asOf: asOfIso,
        seed,
        carePaused: true,
        truncated: false,
        truncationReasons: [],
        mpc: buildQuietMpcResult(asOfIso, seed, horizonWeeks),
        horizon: {
          asOf: asOfIso,
          rescheduleMode: 'silent_smooth',
          guiltFree: true,
          overdueCount: 0,
          overdueBadges: [],
          inactiveDays: 0,
          quietReweightSummary: '安心暂停生效中，已静默保持休整状态。',
          nextSteps: [],
        },
        alignmentBrief: null,
        greenLightPrep: {
          autonomyColor: 'green',
          autonomyLevel: 1,
          interruptive: false,
          preparedCandidates: [],
          waitTransferInquiries: [],
        },
        privacyAudit: gathered.privacyAudit,
        confirmGuards: null,
      };
    }

    const mpc = await runMpc(gathered.mpcInput);
    const rawHorizon = projectZeroGuiltHorizon({
      asOf: asOfIso,
      inactiveDays: gathered.inactiveDays,
      compressed: gathered.compressed,
      triagePolicy: gathered.triagePolicy,
      riskRanking: mpc.risk_ranking,
      banditArms: mpc.bandit.arms,
      conceptTitles: gathered.conceptTitles,
      earlyMasteryCompleted: gathered.earlyMasteryCompleted,
    });
    const safetyBlocked = gathered.safetyTruncated || gathered.unscopedRefusalBlocked;
    const horizon: ZeroGuiltHorizonProjection = safetyBlocked
      ? {
          ...rawHorizon,
          quietReweightSummary: gathered.unscopedRefusalBlocked
            ? '检测到未界定范围的活跃拒绝声明，已保守暂停前台推荐。'
            : '部分拒绝或决策历史已截断，已保守暂停前台推荐。',
          nextSteps: [],
        }
      : rawHorizon;
    const alignmentBrief = safetyBlocked
      ? null
      : buildDriftAlignmentBrief({
          asOf: asOfIso,
          inactiveDays: gathered.inactiveDays,
          capacity: mpc.capacity,
          trajectories: mpc.trajectories,
          goalTitles: gathered.goalTitles,
          scopeLabels: gathered.scopeLabels,
          decidedBriefIds: gathered.decidedBriefIds,
        });
    const greenLightPrep = safetyBlocked
      ? {
          autonomyColor: 'green' as const,
          autonomyLevel: 1 as const,
          interruptive: false as const,
          preparedCandidates: [],
          waitTransferInquiries: [],
        }
      : projectGreenLightPrep(mpc.prep_radar);

    const confirmGuards: LongHorizonConfirmGuards | null = alignmentBrief
      ? {
          decision: { rev: null, accessEpoch: null },
          triage: {
            rev: snapData.triageGuard?.rev ?? null,
            accessEpoch: snapData.triageGuard?.accessEpoch ?? null,
          },
          campaign: {
            rev: snapData.campaignGuard?.rev ?? null,
            accessEpoch: snapData.campaignGuard?.accessEpoch ?? null,
          },
          goal: gathered.factWitnesses.get(alignmentBrief.goalId) ?? null,
        }
      : null;

    return {
      asOf: asOfIso,
      seed,
      carePaused: false,
      truncated: gathered.truncated,
      truncationReasons: gathered.truncationReasons,
      mpc,
      horizon,
      alignmentBrief,
      greenLightPrep,
      privacyAudit: gathered.privacyAudit,
      confirmGuards,
    };
  }

  function deriveCommandMutation(
    selected: DriftAlignmentOption,
    targetGuard: LiveGuardState,
    triageId: FactId,
    campaignId: FactId,
  ): Record<string, Json> {
    const m = selected.mutation;
    if (m.kind === 'triage_peripheral') {
      return {
        triageUpdate: {
          id: triageId,
          expectedRev: targetGuard.rev,
          expectedAccessEpoch: targetGuard.accessEpoch,
          scopeId: m.scopeId,
          tier: m.suggestedTier,
          label: m.label,
          ...(m.capBoundary ? { capBoundary: m.capBoundary } : {}),
          revisitCondition: m.revisitCondition,
        },
      };
    }
    if (m.kind === 'rebalance_weekly_cap') {
      return {
        campaignUpdate: {
          id: campaignId,
          expectedRev: targetGuard.rev,
          expectedAccessEpoch: targetGuard.accessEpoch,
          weeklyAvailableHours: m.weeklyAvailableHours,
          phase: m.phase,
        },
      };
    }
    if (targetGuard.rev === null || targetGuard.accessEpoch === null) {
      throw new RequestError(409, '学习目标不存在或已失效，无法确认偏航对齐。', 'fact_unavailable');
    }
    return {
      goalUpdate: {
        id: m.goalId,
        expectedRev: targetGuard.rev,
        expectedAccessEpoch: targetGuard.accessEpoch,
        status: m.targetStatus,
      },
    };
  }

  async function confirmAlignment(
    rawInput: ConfirmAlignmentInput,
    internal?: ConfirmAlignmentInternalOptions,
  ): Promise<ConfirmAlignmentResult> {
    const input = parseConfirmAlignmentInput(rawInput);
    const actor = internal?.actor ?? 'learner';
    const now = nowFn();
    const asOfMs = Date.parse(now);
    const evalOpts = internal?.evalOptions;
    const timeZone = evalOpts?.timeZone ?? 'Asia/Shanghai';
    const seed = Math.max(0, Math.floor(evalOpts?.seed ?? 42));
    const horizonWeeks = Math.max(1, Math.min(12, Math.floor(evalOpts?.horizonWeeks ?? 4)));
    const decisionId = decisionIdFor(input.briefId);
    const triageId = singletonId(triagePolicyType);
    const campaignId = singletonId(campaignArcType);
    const cmdId = commandId(stableId(
      confirmAlignmentDecisionCommand,
      input.requestId ?? `${input.briefId}:${input.optionId}:${actor}:${now}`,
    ));

    const preCheck = await db.snapshot({ learner }, async tx => {
      const carePause = await readCarePauseStatus(tx, asOfMs);
      if (carePause.active) return { kind: 'care_paused' as const };
      if (input.requestId) {
        const recorded = await readRecordedCommand(tx, cmdId);
        if (recorded) {
          const checkIds = collectReplayFactIds(decisionId, recorded.receipt);
          const [held, tombstoned, burnedCmd] = await Promise.all([
            listMemoryHolds(tx),
            listTombstonedIds(tx, 'fact', checkIds),
            listTombstonedIds(tx, 'command', [cmdId]),
          ]);
          if (checkIds.some(id => held.has(id))) return { kind: 'held' as const };
          if (checkIds.some(id => tombstoned.has(id)) || burnedCmd.has(cmdId)) {
            return { kind: 'tombstoned' as const };
          }
          return { kind: 'replay' as const, recorded };
        }
      }
      const [gathered, snapDecision, snapTriage, snapCampaign] = await Promise.all([
        gatherSandboxInput(tx, now, timeZone, seed, horizonWeeks, evalOpts?.examAddedOrTightened === true),
        readOptionalLiveGuard(tx, decisionId),
        readOptionalLiveGuard(tx, triageId),
        readOptionalLiveGuard(tx, campaignId),
      ]);
      return { kind: 'ready' as const, gathered, snapDecision, snapTriage, snapCampaign };
    });

    if (preCheck.kind === 'care_paused') {
      throw new RequestError(409, '安心暂停生效中，暂不执行红灯偏航确认写入。', 'care_paused');
    }
    if (preCheck.kind === 'held') {
      throw new RequestError(409, '目标对象处于记忆暂缓状态，拒绝写入。', 'memory_held');
    }
    if (preCheck.kind === 'tombstoned') {
      throw new RequestError(410, '目标对象已擦除入墓碑，拒绝写入。', 'fact_tombstoned');
    }
    if (preCheck.kind === 'replay') {
      return checkRecordedReplay(preCheck.recorded, {
        actor, briefId: input.briefId, optionId: input.optionId,
      });
    }
    if (preCheck.gathered.carePaused) {
      throw new RequestError(409, '安心暂停生效中，暂不执行红灯偏航确认写入。', 'care_paused');
    }
    if (preCheck.gathered.safetyTruncated) {
      throw new RequestError(409, '关键拒绝或决策历史已截断，已保守暂停确认写入。', 'safety_history_truncated');
    }
    if (preCheck.gathered.unscopedRefusalBlocked) {
      throw new RequestError(409, '存在未界定范围的活跃拒绝声明，已保守暂停确认写入。', 'unscoped_refusal_active');
    }

    const mpc = await runMpc(preCheck.gathered.mpcInput);
    const alignmentBrief = buildDriftAlignmentBrief({
      asOf: now,
      inactiveDays: preCheck.gathered.inactiveDays,
      capacity: mpc.capacity,
      trajectories: mpc.trajectories,
      goalTitles: preCheck.gathered.goalTitles,
      scopeLabels: preCheck.gathered.scopeLabels,
      decidedBriefIds: preCheck.gathered.decidedBriefIds,
    });
    if (preCheck.snapDecision?.hasNonEmptyData) {
      throw new RequestError(409, '该战略偏航简报已确认，不可重复覆写。', 'already_exists');
    }
    if (!alignmentBrief || alignmentBrief.briefId !== input.briefId) {
      throw new RequestError(409, '战略偏航简报已变更或不再有效，请重新评估后再确认。', 'brief_mismatch');
    }
    const selected = alignmentBrief.options.find(o => o.optionId === input.optionId);
    if (!selected) {
      throw new RequestError(400, '所选偏航对齐选项不属于当前有效简报。', 'invalid_option');
    }

    const mutation = selected.mutation;
    const targetKind = mutation.kind === 'triage_peripheral'
      ? 'triage' : mutation.kind === 'rebalance_weekly_cap' ? 'campaign' : 'goal';
    const targetFactId = mutation.kind === 'triage_peripheral'
      ? triageId : mutation.kind === 'rebalance_weekly_cap' ? campaignId : factId(mutation.goalId);
    const snapTargetGuard: LiveGuardState | null = mutation.kind === 'triage_peripheral'
      ? preCheck.snapTriage
      : mutation.kind === 'rebalance_weekly_cap'
        ? preCheck.snapCampaign
        : (() => {
            const w = preCheck.gathered.factWitnesses.get(mutation.goalId);
            return w ? { rev: w.rev, accessEpoch: w.accessEpoch, hasNonEmptyData: true } : null;
          })();

    const planModule = await studioModule('plan');
    const host = studioHost(db, { learner, actor });

    try {
      return await host.lockedTx(async tx => {
        if ((await readCarePauseStatus(tx, asOfMs)).active) {
          throw new RequestError(409, '安心暂停生效中，暂不执行红灯偏航确认写入。', 'care_paused');
        }
        if (input.requestId) {
          const recorded = await readRecordedCommand(tx, cmdId);
          if (recorded) {
            const checkIds = collectReplayFactIds(decisionId, recorded.receipt);
            const [held, tombstoned, burnedCmd] = await Promise.all([
              listMemoryHolds(tx),
              listTombstonedIds(tx, 'fact', checkIds),
              listTombstonedIds(tx, 'command', [cmdId]),
            ]);
            if (checkIds.some(id => held.has(id))) {
              throw new RequestError(409, '目标对象处于记忆暂缓状态，拒绝写入。', 'memory_held');
            }
            if (checkIds.some(id => tombstoned.has(id)) || burnedCmd.has(cmdId)) {
              throw new RequestError(410, '目标对象已擦除入墓碑，拒绝写入。', 'fact_tombstoned');
            }
            return checkRecordedReplay(recorded, {
              actor, briefId: input.briefId, optionId: input.optionId,
            });
          }
        }
        const idsToCheck: string[] = [decisionId, targetFactId];
        if (ulidExact.test(alignmentBrief.goalId)) idsToCheck.push(alignmentBrief.goalId);
        if (mutation.kind === 'triage_peripheral' && ulidExact.test(mutation.scopeId)) {
          idsToCheck.push(mutation.scopeId);
        }
        const [held, tombstoned] = await Promise.all([
          listMemoryHolds(tx),
          listTombstonedIds(tx, 'fact', idsToCheck),
        ]);
        if (idsToCheck.some(id => held.has(id))) {
          throw new RequestError(409, '目标对象处于记忆暂缓状态，拒绝写入。', 'memory_held');
        }
        if (idsToCheck.some(id => tombstoned.has(id))) {
          throw new RequestError(410, '目标对象已擦除入墓碑，拒绝写入。', 'fact_tombstoned');
        }

        const [liveDecision, liveTarget] = await Promise.all([
          readLiveGuard(tx, decisionId),
          readLiveGuard(tx, targetFactId),
        ]);
        if (liveDecision.hasNonEmptyData) {
          throw new RequestError(409, '该战略偏航简报已确认，不可重复覆写。', 'already_exists');
        }
        if (preCheck.snapDecision) {
          assertGuardMatches(preCheck.snapDecision.rev, preCheck.snapDecision.accessEpoch, liveDecision);
        }
        if (snapTargetGuard) {
          assertGuardMatches(snapTargetGuard.rev, snapTargetGuard.accessEpoch, liveTarget);
        }
        assertGuardMatches(input.expectedRevs?.decision, input.expectedEpochs?.decision, liveDecision);
        assertGuardMatches(input.expectedRevs?.[targetKind], input.expectedEpochs?.[targetKind], liveTarget);

        const commandInput: Record<string, Json> = {
          id: decisionId,
          expectedRev: liveDecision.rev,
          expectedAccessEpoch: liveDecision.accessEpoch,
          briefId: input.briefId,
          optionId: input.optionId,
          confirmed: true,
          now,
          driftSummary: alignmentBrief.summary,
          consequencePreview: selected.consequence,
          ...deriveCommandMutation(selected, liveTarget, triageId, campaignId),
        };
        const receipt = await host.boundHandler([planModule], hooks, tx)({
          id: cmdId,
          actor,
          type: confirmAlignmentDecisionCommand,
          purpose: 'storage',
          input: commandInput,
        });
        return receiptToConfirmResult(input.briefId, input.optionId, receipt);
      });
    } catch (error) {
      mapCommandError(error);
    }
  }

  function confirmAlignmentFromHttp(rawInput: unknown): Promise<ConfirmAlignmentResult> {
    return confirmAlignment(rawInput as ConfirmAlignmentInput, { actor: 'learner' });
  }

  function readQuery(params?: URLSearchParams) {
    const rawSeed = params?.get('seed')?.trim();
    const rawWeeks = params?.get('horizonWeeks')?.trim();
    const timeZone = params?.get('timeZone') ?? undefined;
    const parsedSeed = rawSeed ? Number(rawSeed) : Number.NaN;
    const parsedWeeks = rawWeeks ? Number(rawWeeks) : Number.NaN;
    const seed = Number.isSafeInteger(parsedSeed) && parsedSeed >= 0 ? parsedSeed : undefined;
    const horizonWeeks = Number.isSafeInteger(parsedWeeks) && parsedWeeks >= 1 && parsedWeeks <= 12
      ? parsedWeeks : undefined;
    return evaluate({
      ...(timeZone ? { timeZone } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(horizonWeeks !== undefined ? { horizonWeeks } : {}),
    });
  }

  return { evaluate, readQuery, confirmAlignment, confirmAlignmentFromHttp };
}

export type LongHorizonSandboxService = ReturnType<typeof openLongHorizonSandbox>;
