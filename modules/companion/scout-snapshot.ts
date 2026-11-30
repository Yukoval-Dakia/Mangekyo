import { decideScoutWork, type ScoutWork } from '@mangekyo/module-plan/facts/scout-work';
import { selectWarmBackfillBatch, type LivingMineRadar } from './living-mine-radar.ts';

const day = 86_400_000;
export const scoutTokenCeiling = 1200;

/** Stable estimator for the regression gate and the bounded Scout wire. */
export function estimateScoutTokens(text: string): number {
  let tenths = 0;
  for (const char of text) tenths += char.codePointAt(0)! > 127 ? 15 : 4;
  return Math.ceil(tenths / 10);
}

type RadarInput = Parameters<typeof decideScoutWork>[0];
type RadarScoutInput = Omit<RadarInput, 'candidates' | 'carePaused' | 'maintenanceBudget'> & {
  readonly radar: LivingMineRadar;
  readonly forgetting: readonly { ref: string; crossingAt: string }[];
  readonly ambiguousRef?: string;
  readonly requestedWork?: ScoutWork;
  readonly backgroundSlots: number;
  readonly maintenanceUsed: number;
  readonly inFlight: readonly string[];
  readonly inventoryCount: number;
  readonly fragile: readonly string[];
  readonly memo: readonly { text: string; expiresAt: string }[];
  readonly digest: string;
};
const cards = {
  reactive: '高信心错答需要定向复习。',
  prep: '按考纲缺口、题量和遗忘水位备课。',
  maintenance: '维护遵守配额，学习时让路。',
  deep_analyst: '证据不足时交给深度分析。',
} satisfies Record<ScoutWork['family'], string>;

const short = (value: string, cap: number) => Array.from(value).slice(0, cap).join('');

export function prepareScoutTriage(input: RadarScoutInput) {
  const { now, radar, foregroundActive } = input;
  const metrics = radar.metrics;
  const nowMs = Date.parse(now);
  const forgetting = input.forgetting.filter(({ crossingAt }) => {
    const crossing = Date.parse(crossingAt);
    return nowMs < crossing && crossing <= nowMs + day;
  });
  const batch = selectWarmBackfillBatch(metrics.warm_backfill_queue.candidates, {
    foregroundActive: false, includeHot: false, totalSlotBudget: input.backgroundSlots,
  });
  const maintenanceBudget = Math.max(0, batch.budgetCap - input.maintenanceUsed);
  const make = (refs: readonly string[], goal: string, family: ScoutWork['family'], gardening = false) =>
    refs.map((ref): ScoutWork => ({
      ref, goal, intent_key: `${goal}/${ref}`, family,
      priority: family === 'maintenance' ? 'P1' : 'P0', autonomyTier: 2, ...(gardening && { gardening }),
    }));
  const refs = (key: keyof typeof metrics) => metrics[key].topHandles.map(handle => handle.refId ?? handle.id);
  const candidates = [
    ...(input.requestedWork ? [input.requestedWork] : []),
    ...make(refs('high_conf_misses'), 'review', 'reactive'),
    ...make(refs('unknown_exam_gaps'), 'exam_gap', 'prep'),
    ...make(refs('supply_shortages'), 'supply', 'prep'),
    ...make(forgetting.map(risk => risk.ref), 'forgetting', 'prep'),
    ...make(input.ambiguousRef ? [input.ambiguousRef] : [], 'investigate', 'deep_analyst'),
    ...make(batch.selected.map(item => item.id), 'backfill', 'maintenance'),
    ...make(refs('asset_entropy_candidates'), 'gardening', 'maintenance', true),
  ];
  const decision = decideScoutWork({ ...input, carePaused: radar.carePaused, candidates, maintenanceBudget });
  const families = [...new Set(candidates.map(candidate => candidate.family))].slice(0, 2);
  const snapshot = JSON.stringify({
    radar: [
      input.fragile.slice(0, 3).map(value => short(value, 40)),
      forgetting.length,
      metrics.high_conf_misses.count,
      metrics.unknown_exam_gaps.count,
      metrics.supply_shortages.count,
      metrics.warm_backfill_queue.warmCount,
      metrics.asset_entropy_candidates.count,
      { work: input.inFlight.slice(0, 3).map(value => short(value, 40)), stock: input.inventoryCount },
    ],
    memo: input.memo.filter(memo => Date.parse(memo.expiresAt) > nowMs).slice(0, 3)
      .map(memo => ({ text: short(memo.text, 30), until: new Date(memo.expiresAt).toISOString() })),
    digest: short(input.digest, 120),
    cards: families.map(family => cards[family]),
    foreground: foregroundActive,
    maintenanceBudget,
  });
  const tokens = estimateScoutTokens(snapshot);
  if (tokens > scoutTokenCeiling) throw new RangeError('Scout snapshot exceeds its token ceiling');
  return { snapshot, tokens, decision };
}
