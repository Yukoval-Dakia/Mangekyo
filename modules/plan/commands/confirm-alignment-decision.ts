import {
  defineCommand, factId, FactNotFoundError, KernelCommandError,
  type FactId, type FactWrite, type JsonObject, type Revision,
} from '@mangekyo/kernel';
import alignmentDecisionFact from '../facts/alignment-decision.ts';
import campaignArcFact from '../facts/campaign-arc.ts';
import { boundedText, instant, object, text } from '../facts/common/fields.ts';
import goalFact from '../facts/goal.ts';
import { goalStatus } from '../facts/goal/value.ts';
import { campaignArcType } from '../views/campaign-arc.ts';
import type { GoalStatus } from '../views/goal-values.ts';
import { confirmAlignmentDecisionCommand } from '../views/long-horizon-alignment.ts';
import {
  alignmentDecisionType, extractStrategicStateFromFacts, StrategicInputError,
} from '../views/strategic-alignment.ts';
import { normalizeTriageTier, triagePolicyType, upsertTriageEntry } from '../views/triage-policy.ts';
import { integer } from '../views/validation.ts';

const GOAL_TRANSITIONS: Readonly<Record<GoalStatus, readonly GoalStatus[]>> = {
  active: ['active', 'paused', 'completed', 'exited'],
  paused: ['paused', 'active', 'completed', 'exited'],
  completed: ['completed', 'exited'],
  exited: ['exited'],
};

function validate<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new StrategicInputError(error instanceof Error ? error.message : '战略偏航确认参数无效。');
  }
}

function optionalRev(raw: unknown): Revision | null | undefined {
  if (raw === undefined || raw === null) return raw;
  return integer(raw, 1, 2_147_483_647) as Revision;
}

type TriageUpdate = Readonly<{
  readonly id: FactId;
  readonly expectedRev?: Revision | null | undefined;
  readonly scopeId: string;
  readonly tier: ReturnType<typeof normalizeTriageTier> & string;
  readonly label?: string;
  readonly capBoundary?: string;
  readonly revisitCondition?: string;
}>;

type GoalUpdate = Readonly<{
  readonly id: FactId;
  readonly expectedRev: Revision;
  readonly status: GoalStatus;
}>;

type CampaignUpdate = Readonly<{
  readonly id: FactId;
  readonly expectedRev?: Revision | null | undefined;
  readonly weeklyAvailableHours?: number;
  readonly weeksRemaining?: number;
  readonly phase?: string;
}>;

function parseTriageUpdate(raw: unknown): TriageUpdate | undefined {
  if (raw === undefined) return undefined;
  const obj = object(raw);
  const tier = normalizeTriageTier(obj.tier);
  if (!tier) throw new Error('需要有效的战略分层档位。');
  return {
    id: factId(text(obj.id)),
    expectedRev: optionalRev(obj.expectedRev),
    scopeId: text(obj.scopeId),
    tier,
    ...(typeof obj.label === 'string' && obj.label.trim() ? { label: obj.label.trim() } : {}),
    ...(typeof obj.capBoundary === 'string' && obj.capBoundary.trim()
      ? { capBoundary: obj.capBoundary.trim() } : {}),
    ...(typeof obj.revisitCondition === 'string' && obj.revisitCondition.trim()
      ? { revisitCondition: obj.revisitCondition.trim() } : {}),
  };
}

function parseGoalUpdate(raw: unknown): GoalUpdate | undefined {
  if (raw === undefined) return undefined;
  const obj = object(raw);
  return {
    id: factId(text(obj.id)),
    expectedRev: integer(obj.expectedRev, 1, 2_147_483_647) as Revision,
    status: goalStatus(obj.status),
  };
}

function parseCampaignUpdate(raw: unknown): CampaignUpdate | undefined {
  if (raw === undefined) return undefined;
  const obj = object(raw);
  const weekly = obj.weeklyAvailableHours;
  const weeks = obj.weeksRemaining;
  if (weekly !== undefined && (typeof weekly !== 'number' || !Number.isFinite(weekly) || weekly <= 0)) {
    throw new Error('周可用学时无效。');
  }
  if (weeks !== undefined && (typeof weeks !== 'number' || !Number.isFinite(weeks) || weeks <= 0)) {
    throw new Error('剩余周数无效。');
  }
  return {
    id: factId(text(obj.id)),
    expectedRev: optionalRev(obj.expectedRev),
    ...(weekly !== undefined ? { weeklyAvailableHours: weekly } : {}),
    ...(weeks !== undefined ? { weeksRemaining: weeks } : {}),
    ...(typeof obj.phase === 'string' && obj.phase.trim() ? { phase: obj.phase.trim() } : {}),
  };
}

export default defineCommand({
  type: confirmAlignmentDecisionCommand,
  destructive: true,
  requiredPurpose: 'storage',
  schema: {
    parse(value: unknown) {
      return validate(() => {
        const raw = object(value);
        if (raw.confirmed !== true) {
          throw new Error('红灯战略偏航对齐必须经学习者显式确认后才能落盘。');
        }
        return {
          id: factId(text(raw.id)),
          expectedRev: optionalRev(raw.expectedRev),
          briefId: text(raw.briefId),
          optionId: text(raw.optionId),
          confirmed: true as const,
          now: instant(raw.now),
          ...(raw.driftSummary !== undefined
            ? { driftSummary: boundedText(raw.driftSummary, 1000, '偏航摘要无效。') } : {}),
          ...(raw.consequencePreview !== undefined
            ? { consequencePreview: boundedText(raw.consequencePreview, 1000, '后果对比无效。') } : {}),
          ...(raw.tombstoneKey !== undefined
            ? { tombstoneKey: boundedText(raw.tombstoneKey, 200, '墓碑标识无效。') } : {}),
          triageUpdate: parseTriageUpdate(raw.triageUpdate),
          goalUpdate: parseGoalUpdate(raw.goalUpdate),
          campaignUpdate: parseCampaignUpdate(raw.campaignUpdate),
        };
      });
    },
  },
  async write(ctx, input): Promise<FactWrite[]> {
    const readOpt = async (id: FactId) =>
      ctx.read.fact(id, { mode: 'following' }).catch(error => {
        if (!(error instanceof FactNotFoundError)) throw error;
        return undefined;
      });
    const checkRev = (id: FactId, expected: Revision | null | undefined, actual: Revision | undefined) => {
      if (expected !== undefined && expected !== (actual ?? null)) {
        throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
      }
    };

    const currentDecision = await readOpt(input.id);
    if (currentDecision && currentDecision.type !== alignmentDecisionType) {
      throw new StrategicInputError('偏航确认记录类型不匹配。');
    }
    checkRev(input.id, input.expectedRev, currentDecision?.ref.rev);

    const writes: FactWrite[] = [];
    const appliedTargets: { factId: string; factType: string; change: string }[] = [];

    if (input.triageUpdate) {
      const tu = input.triageUpdate;
      const cur = await readOpt(tu.id);
      if (cur && cur.type !== triagePolicyType) throw new StrategicInputError('战略分层类型不匹配。');
      checkRev(tu.id, tu.expectedRev, cur?.ref.rev);
      const prior = cur ? object(cur.value) as JsonObject : {};
      const { triagePolicy } = extractStrategicStateFromFacts(
        [{ id: tu.id, type: triagePolicyType, data: prior }], [],
      );
      const nextPolicy = validate(() => upsertTriageEntry(triagePolicy, {
        scopeId: tu.scopeId, tier: tu.tier, source: 'stop_loss_proposal', updatedAt: input.now,
        ...(tu.label ? { label: tu.label } : {}),
        ...(tu.capBoundary ? { capBoundary: tu.capBoundary } : {}),
        ...(tu.revisitCondition ? { revisitCondition: tu.revisitCondition } : {}),
      }).policy);
      writes.push(cur
        ? { kind: 'correct', id: tu.id, expectedRev: cur.ref.rev, data: nextPolicy }
        : {
            kind: 'create', id: tu.id, factType: triagePolicyType,
            data: nextPolicy, purpose: ['storage', 'teaching'],
          });
      appliedTargets.push({ factId: tu.id, factType: triagePolicyType, change: `${tu.scopeId}:${tu.tier}` });
    }

    if (input.goalUpdate) {
      const gu = input.goalUpdate;
      const cur = await ctx.read.fact(gu.id, { mode: 'following' });
      if (cur.type !== goalFact.type) throw new StrategicInputError('目标记录类型不匹配。');
      checkRev(gu.id, gu.expectedRev, cur.ref.rev);
      const goal = validate(() => goalFact.schema.parse(cur.value));
      if (!goal.text) throw new StrategicInputError('目标内容为空，无法变更状态。');
      if (!GOAL_TRANSITIONS[goal.status].includes(gu.status)) {
        throw new StrategicInputError(`目标当前状态不支持变更为 ${gu.status}。`);
      }
      writes.push({ kind: 'correct', id: gu.id, expectedRev: cur.ref.rev, data: { ...goal, status: gu.status } });
      appliedTargets.push({ factId: gu.id, factType: goalFact.type, change: `status:${gu.status}` });
    }

    if (input.campaignUpdate) {
      const cu = input.campaignUpdate;
      const cur = await readOpt(cu.id);
      if (cur && cur.type !== campaignArcType) throw new StrategicInputError('战役周期类型不匹配。');
      checkRev(cu.id, cu.expectedRev, cur?.ref.rev);
      const prior = cur ? object(cur.value) as JsonObject : {};
      const nextArc = validate(() => campaignArcFact.schema.parse({
        ...prior,
        ...(cu.phase !== undefined ? { manualOverride: cu.phase } : {}),
        ...(cu.weeklyAvailableHours !== undefined ? { weeklyAvailableHours: cu.weeklyAvailableHours } : {}),
        ...(cu.weeksRemaining !== undefined ? { weeksRemaining: cu.weeksRemaining } : {}),
      }));
      writes.push(cur
        ? { kind: 'correct', id: cu.id, expectedRev: cur.ref.rev, data: nextArc }
        : { kind: 'create', id: cu.id, factType: campaignArcType, data: nextArc, purpose: ['storage', 'teaching'] });
      appliedTargets.push({ factId: cu.id, factType: campaignArcType, change: 'campaign_rebalanced' });
    }

    const decisionData = validate(() => alignmentDecisionFact.schema.parse({
      briefId: input.briefId,
      decision: input.optionId,
      decidedAt: input.now,
      kind: 'long_horizon_drift',
      optionId: input.optionId,
      confirmedByLearner: true,
      ...(input.driftSummary ? { driftSummary: input.driftSummary } : {}),
      ...(input.consequencePreview ? { consequencePreview: input.consequencePreview } : {}),
      ...(input.tombstoneKey ? { tombstoneKey: input.tombstoneKey } : {}),
      ...(appliedTargets.length ? { appliedTargets } : {}),
    })) as JsonObject;

    writes.unshift(currentDecision
      ? { kind: 'correct', id: input.id, expectedRev: currentDecision.ref.rev, data: decisionData }
      : {
          kind: 'create', id: input.id, factType: alignmentDecisionType,
          data: decisionData, purpose: ['storage', 'teaching'],
        });
    return writes;
  },
});
