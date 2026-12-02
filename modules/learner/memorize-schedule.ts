import { factId, stableId } from '@mangekyo/kernel';

export type MemorizeTaskMode = 'recognize' | 'cloze' | 'shadow' | 'transfer';
export type MemorizeOutcome = 'correct' | 'incorrect' | 'revealed';
export type MemorizeOrigin = 'personal' | 'imported' | 'catalog';
export type MemorizeCardKind = 'vocab' | 'formula' | 'concept_pair' | 'fact';
export type MemorizeSourceContext = { readonly label: string; readonly href?: string };
export type ObjectiveMemorizeSignal = {
  readonly outcome: MemorizeOutcome;
  readonly hintUsed: boolean;
  readonly latencyMs: number;
  readonly taskMode: MemorizeTaskMode;
  readonly sourceOrigin: MemorizeOrigin;
};
export type VocabScheduleState = {
  readonly key: string;
  readonly lang: 'en' | 'zh';
  readonly level: 0 | 1 | 2 | 3 | 4;
  readonly dueDay: string;
  readonly lastOutcome: MemorizeOutcome;
  readonly updatedAt: string;
  readonly encounters: number;
  readonly stabilityDays?: number;
  readonly shortStabilityDays?: number;
  readonly difficulty?: number;
  readonly lapseStreak?: number;
  readonly lastImplicitFireAt?: string;
  readonly implicitFireCount?: number;
};

const dayMs = 86_400_000;
const EPS = 1e-9;
const R_ANCHOR = 0.9;
const DEFAULT_GAMMA = 0.45;
const GAMMA_MIN = 0.08;
const GAMMA_MAX = 0.8;
const SHORT_GAMMA = 0.5;
const SHORT_FACTOR = 19 / 81;
const OMEGA_MAX = 0.35;
const TAU_MIX = 0.25;
const INIT_S_SHORT = 0.12;
const MIN_S_SHORT = 0.005;
const MAX_S_SHORT = 1.5;
const MIN_S_LONG = 0.5;
const MAX_S_LONG = 365;
const MIN_DIFFICULTY = 0.1;
const MAX_DIFFICULTY = 0.95;
const BETA_S = 0.18;
const BETA_R = 1.05;
const ALPHA_SPACE = 6.5;
const ETA_1 = 0.55;
const ETA_2 = 0.2;
const ETA_3 = 0.15;
const ETA_CON = 0.12;
const LAPSE_CF = 1.6;
const LAPSE_DF = 0.25;
const LAPSE_NU = 0.26;
const LAPSE_RHO = 1.4;
const FIRE_MAX_WEIGHT = 0.75;

const LEVEL_SEED_STABILITY = [0.6, 2, 5, 14, 30] as const;
const LEVEL_SEED_DIFFICULTY = [0.72, 0.62, 0.45, 0.36, 0.28] as const;
const MODE_QUALITY: Record<MemorizeTaskMode, number> = { recognize: 0.8, shadow: 0.85, cloze: 0.92, transfer: 1 };
const MODE_WEIGHT: Record<MemorizeTaskMode, number> = { recognize: 0.85, shadow: 0.95, cloze: 1.05, transfer: 1.25 };

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));
const round4 = (value: number) => Math.round(value * 10_000) / 10_000;
const dayOf = (iso: string) => iso.slice(0, 10);

export const addDays = (day: string, count: number) =>
  new Date(Date.parse(day + 'T00:00:00Z') + count * dayMs).toISOString().slice(0, 10);

/** FSRS-6 正交锚定因子（与 cognition@5 同源）：使 dt = S 时长期保持率精确等于 0.90。 */
export function anchorFactor(gamma = DEFAULT_GAMMA): number {
  const g = clamp(gamma, GAMMA_MIN, GAMMA_MAX);
  return Math.pow(R_ANCHOR, -1 / g) - 1;
}

/** 与 cognition@5 同源的 FSRS-6 双轨遗忘保持率（长期锚定幂律 + 短期工作记忆混合）。 */
export function dualTrackRetention(
  dtDays: number,
  stabilityDays: number,
  shortStabilityDays = INIT_S_SHORT,
  gamma = DEFAULT_GAMMA,
): number {
  if (dtDays <= 0) return 1;
  const g = clamp(gamma, GAMMA_MIN, GAMMA_MAX);
  const sLong = Math.max(MIN_S_LONG, stabilityDays);
  const rLong = clamp(Math.pow(1 + anchorFactor(g) * (dtDays / sLong), -g), EPS, 1);
  if (dtDays > 7) return rLong;
  const sShort = Math.max(MIN_S_SHORT, shortStabilityDays);
  const rShort = clamp(Math.pow(1 + SHORT_FACTOR * (dtDays / sShort), -SHORT_GAMMA), EPS, 1);
  const omega = (OMEGA_MAX * sShort) / Math.max(EPS, sShort + TAU_MIX * sLong);
  return clamp((1 - omega) * rLong + omega * rShort, EPS, 1);
}

/** 反解目标保持率对应的推荐复习间隔（天）；targetRetention = 0.90 时严格等于 stabilityDays。 */
export function intervalForRetention(
  stabilityDays: number,
  targetRetention = R_ANCHOR,
  gamma = DEFAULT_GAMMA,
): number {
  const g = clamp(gamma, GAMMA_MIN, GAMMA_MAX);
  const rTarget = clamp(targetRetention, 0.5, 0.99);
  const ratio = (Math.pow(rTarget, -1 / g) - 1) / Math.max(EPS, anchorFactor(g));
  return clamp(Math.max(MIN_S_LONG, stabilityDays) * ratio, 1, MAX_S_LONG);
}

function unitRecallGain(sLong: number, difficulty: number, rPre: number): number {
  return (
    ALPHA_SPACE *
    (1.5 - difficulty) *
    Math.pow(Math.max(MIN_S_LONG, sLong), -BETA_S) *
    (Math.exp(BETA_R * Math.max(0, 1 - rPre)) - 1)
  );
}

function lapseStability(sLong: number, difficulty: number, rPre: number): number {
  return (
    LAPSE_CF *
    Math.pow(0.5 + difficulty, -LAPSE_DF) *
    (Math.pow(Math.max(MIN_S_LONG, sLong) + 1, LAPSE_NU) - 1) *
    Math.exp(LAPSE_RHO * Math.max(0, 1 - rPre))
  );
}

function shortConsolidation(sShort: number, y: number): number {
  const u = 2 * y - 1;
  return clamp(
    sShort * Math.exp(ETA_1 * (u + ETA_2) * Math.pow(Math.max(MIN_S_SHORT, sShort), -ETA_3)),
    MIN_S_SHORT,
    MAX_S_SHORT,
  );
}

function elapsedDays(fromIso: string, toIso: string, fromDay: string, toDay: string): number {
  const fromMs = Date.parse(fromIso);
  const toMs = Date.parse(toIso);
  if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs >= fromMs) return (toMs - fromMs) / dayMs;
  const diff = (Date.parse(toDay + 'T00:00:00Z') - Date.parse(fromDay + 'T00:00:00Z')) / dayMs;
  return Number.isFinite(diff) && diff > 0 ? diff : 0;
}

const seedStability = (prev: VocabScheduleState) =>
  clamp(prev.stabilityDays ?? LEVEL_SEED_STABILITY[prev.level], MIN_S_LONG, MAX_S_LONG);
const seedShortStability = (prev: VocabScheduleState) =>
  clamp(prev.shortStabilityDays ?? INIT_S_SHORT, MIN_S_SHORT, MAX_S_SHORT);
const seedDifficulty = (prev: VocabScheduleState) =>
  clamp(prev.difficulty ?? LEVEL_SEED_DIFFICULTY[prev.level], MIN_DIFFICULTY, MAX_DIFFICULTY);

function stabilityToLevel(sLong: number, outcome: MemorizeOutcome): VocabScheduleState['level'] {
  if (outcome !== 'correct') return 0;
  if (sLong >= 24) return 4;
  if (sLong >= 10) return 3;
  if (sLong >= 3.5) return 2;
  return 1;
}

function preserveFireMeta(prev: VocabScheduleState | undefined) {
  return {
    ...(prev?.lastImplicitFireAt !== undefined ? { lastImplicitFireAt: prev.lastImplicitFireAt } : {}),
    ...(prev?.implicitFireCount !== undefined ? { implicitFireCount: prev.implicitFireCount } : {}),
  };
}

/** FSRS-6 正交锚定双轨调度：首次 S0(y) 区分、同日短期巩固、跨日饱和增长与遗忘非线性跌落。 */
export function advanceVocabSchedule(
  prev: VocabScheduleState | undefined,
  base: { readonly key: string; readonly lang: 'en' | 'zh'; readonly day: string },
  signal: ObjectiveMemorizeSignal,
  now: string,
): VocabScheduleState {
  const bump = {
    key: base.key,
    lang: base.lang,
    lastOutcome: signal.outcome,
    updatedAt: now,
    encounters: (prev?.encounters ?? 0) + 1,
    ...preserveFireMeta(prev),
  };
  const hintOrSlow = signal.hintUsed || signal.latencyMs > 8000;
  const lapsed = signal.outcome === 'incorrect' || signal.outcome === 'revealed';
  if (!prev) {
    if (lapsed) {
      const revealed = signal.outcome === 'revealed';
      return {
        ...bump,
        level: 0,
        dueDay: addDays(base.day, 1),
        stabilityDays: revealed ? 0.5 : 0.6,
        shortStabilityDays: 0.08,
        difficulty: revealed ? 0.78 : 0.72,
        lapseStreak: 1,
      };
    }
    const init = hintOrSlow
      ? { s: 2, ss: 0.16, d: 0.62 }
      : signal.taskMode === 'transfer'
        ? { s: 30, ss: 0.45, d: 0.28 }
        : signal.taskMode === 'cloze'
          ? { s: 14, ss: 0.35, d: 0.36 }
          : { s: 5, ss: 0.25, d: 0.45 };
    return {
      ...bump,
      level: stabilityToLevel(init.s, 'correct'),
      dueDay: addDays(base.day, Math.max(1, Math.round(intervalForRetention(init.s)))),
      stabilityDays: init.s,
      shortStabilityDays: init.ss,
      difficulty: init.d,
      lapseStreak: 0,
    };
  }

  const sLong = seedStability(prev);
  const sShort = seedShortStability(prev);
  const d = seedDifficulty(prev);
  const prevStreak = prev.lapseStreak ?? (prev.lastOutcome === 'correct' ? 0 : 1);
  const dtDays = elapsedDays(prev.updatedAt, now, dayOf(prev.updatedAt), base.day);
  const rPre = dualTrackRetention(dtDays, sLong, sShort);

  if (lapsed) {
    const y = signal.outcome === 'revealed' ? 0 : 0.05;
    const errLoss = signal.outcome === 'revealed' ? 1.15 : 1;
    let sNext: number;
    let ssNext: number;
    if (dtDays < 0.5) {
      sNext = clamp(sLong * (1 - 0.15 * (1 - y) * errLoss), MIN_S_LONG, sLong);
      ssNext = shortConsolidation(sShort, y);
    } else {
      const sLapse = lapseStability(sLong, d, rPre);
      const lam = clamp((1 - y) * errLoss, 0, 1);
      sNext = clamp((1 - lam) * sLong + lam * Math.min(sLong, sLapse), MIN_S_LONG, sLong);
      ssNext = clamp(0.05 + 0.15 * y, MIN_S_SHORT, 0.25);
    }
    return {
      ...bump,
      level: 0,
      dueDay: addDays(base.day, 1),
      stabilityDays: round4(sNext),
      shortStabilityDays: round4(ssNext),
      difficulty: round4(clamp(d + 0.12 * (1 - y) * errLoss, MIN_DIFFICULTY, MAX_DIFFICULTY)),
      lapseStreak: prevStreak + 1,
    };
  }

  const y = hintOrSlow ? 0.55 : MODE_QUALITY[signal.taskMode];
  const wMode = hintOrSlow ? 0.35 : MODE_WEIGHT[signal.taskMode];
  if (hintOrSlow) {
    const sNext = clamp(Math.min(sLong * 0.65, Math.max(2, lapseStability(sLong, d, rPre))), MIN_S_LONG, MAX_S_LONG);
    const ssNext = shortConsolidation(sShort, y);
    return {
      ...bump,
      level: 1,
      dueDay: addDays(base.day, Math.max(1, Math.round(intervalForRetention(sNext)))),
      stabilityDays: round4(sNext),
      shortStabilityDays: round4(ssNext),
      difficulty: round4(clamp(d + 0.06, MIN_DIFFICULTY, MAX_DIFFICULTY)),
      lapseStreak: 0,
    };
  }

  const sameDayCorrect = dayOf(prev.updatedAt) === base.day && prev.lastOutcome === 'correct';
  let sNext: number;
  let ssNext: number;
  let dNext: number;
  if (dtDays < 0.5) {
    ssNext = shortConsolidation(sShort, y);
    const inc = ETA_CON * y * wMode * Math.pow(Math.max(MIN_S_LONG, sLong), -BETA_S);
    sNext = clamp(sLong * (1 + inc), MIN_S_LONG, MAX_S_LONG);
    dNext = clamp(d - 0.04 * (y - 0.5) + 0.02 * (0.45 - d), MIN_DIFFICULTY, MAX_DIFFICULTY);
  } else {
    const delta = unitRecallGain(sLong, d, rPre) * y * wMode;
    sNext = clamp(sLong * (1 + Math.max(0, delta)), MIN_S_LONG, MAX_S_LONG);
    ssNext = Math.min(MAX_S_SHORT, Math.max(sShort, 0.25));
    dNext = clamp(d - 0.08 * (y - 0.5) + 0.03 * (0.45 - d), MIN_DIFFICULTY, MAX_DIFFICULTY);
  }
  const candidateDue = addDays(base.day, Math.max(1, Math.round(intervalForRetention(sNext))));
  const dueDay = sameDayCorrect ? prev.dueDay : prev.dueDay > candidateDue ? prev.dueDay : candidateDue;
  return {
    ...bump,
    level: stabilityToLevel(sNext, 'correct'),
    dueDay,
    stabilityDays: round4(sNext),
    shortStabilityDays: round4(ssNext),
    difficulty: round4(dNext),
    lapseStreak: 0,
  };
}

/** FIRe 隐式复习压缩：实战独立做对高阶题时按早到折扣推进背诵卡稳定度与 dueDay，不污染直接作答计数。 */
export function applyImplicitFireReview(
  prev: VocabScheduleState,
  input: {
    readonly credit: number;
    readonly day: string;
    readonly now: string;
    readonly targetRetention?: number;
  },
): VocabScheduleState {
  if (!Number.isFinite(input.credit) || input.credit <= 0) return prev;
  if (prev.lastOutcome !== 'correct' || prev.lastImplicitFireAt === input.now) return prev;
  const sLong = seedStability(prev);
  const sShort = seedShortStability(prev);
  const d = seedDifficulty(prev);
  const lastAt = prev.lastImplicitFireAt && prev.lastImplicitFireAt > prev.updatedAt ? prev.lastImplicitFireAt : prev.updatedAt;
  const dtDays = elapsedDays(lastAt, input.now, dayOf(lastAt), input.day);
  const rNow = dualTrackRetention(dtDays, sLong, sShort);
  const rTarget = clamp(input.targetRetention ?? R_ANCHOR, 0.72, 0.96);
  const prematurityDiscount = clamp((1 - rNow) / Math.max(EPS, 1 - rTarget), 0, 1.15);
  const effectiveCredit = clamp(clamp(input.credit, 0, 1) * prematurityDiscount, 0, FIRE_MAX_WEIGHT);
  if (effectiveCredit <= 1e-5) return prev;
  const nextS = round4(clamp(sLong * (1 + effectiveCredit * unitRecallGain(sLong, d, rNow)), MIN_S_LONG, MAX_S_LONG));
  const nextShort = round4(Math.min(MAX_S_SHORT, Math.max(sShort, 0.25)));
  const candidateDue = addDays(input.day, Math.max(1, Math.round(intervalForRetention(nextS, rTarget))));
  const dueDay = candidateDue > prev.dueDay ? candidateDue : prev.dueDay;
  const level = Math.max(prev.level, stabilityToLevel(nextS, 'correct')) as VocabScheduleState['level'];
  return {
    ...prev,
    level,
    dueDay,
    stabilityDays: nextS,
    shortStabilityDays: nextShort,
    difficulty: round4(d),
    lapseStreak: prev.lapseStreak ?? 0,
    lastImplicitFireAt: input.now,
    implicitFireCount: (prev.implicitFireCount ?? 0) + 1,
  };
}

type VocabScheduleExtras = Pick<
  VocabScheduleState,
  'stabilityDays' | 'shortStabilityDays' | 'difficulty' | 'lapseStreak' | 'lastImplicitFireAt' | 'implicitFireCount'
>;

/** 校验并提取 FSRS-6 与 FIRe 可选字段，供事实 schema 与命令读取复用，兼容历史旧事实。 */
export function parseVocabScheduleExtras(input: unknown): VocabScheduleExtras {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const row = input as Record<string, unknown>;
  const numIn = (key: string, lo: number, hi: number): number | undefined => {
    const val = row[key];
    if (val === undefined) return undefined;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < lo || val > hi) throw new Error(`记忆排程 ${key} 无效。`);
    return val;
  };
  const intMin0 = (key: string): number | undefined => {
    const val = row[key];
    if (val === undefined) return undefined;
    if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) throw new Error(`记忆排程 ${key} 无效。`);
    return val;
  };
  const stabilityDays = numIn('stabilityDays', MIN_S_LONG, MAX_S_LONG);
  const shortStabilityDays = numIn('shortStabilityDays', MIN_S_SHORT, MAX_S_SHORT);
  const difficulty = numIn('difficulty', 0.05, 1);
  const lapseStreak = intMin0('lapseStreak');
  const implicitFireCount = intMin0('implicitFireCount');
  const rawFireAt = row.lastImplicitFireAt;
  if (rawFireAt !== undefined && (typeof rawFireAt !== 'string' || rawFireAt.length === 0 || rawFireAt.length > 40)) {
    throw new Error('记忆排程 lastImplicitFireAt 无效。');
  }
  return {
    ...(stabilityDays !== undefined ? { stabilityDays } : {}),
    ...(shortStabilityDays !== undefined ? { shortStabilityDays } : {}),
    ...(difficulty !== undefined ? { difficulty } : {}),
    ...(lapseStreak !== undefined ? { lapseStreak } : {}),
    ...(typeof rawFireAt === 'string' ? { lastImplicitFireAt: rawFireAt } : {}),
    ...(implicitFireCount !== undefined ? { implicitFireCount } : {}),
  };
}

export type SessionCard = {
  readonly key: string;
  readonly head: string;
  readonly lang: 'en' | 'zh';
  readonly gloss: string;
  readonly kind?: MemorizeCardKind;
  readonly conceptId?: string;
  readonly sourceContext?: MemorizeSourceContext;
  readonly phonetic?: string;
  readonly example?: string;
  readonly cloze?: { readonly target: string; readonly hint?: string };
  readonly audioKey?: string;
  readonly deckId?: string;
  readonly origin: MemorizeOrigin;
  readonly mode: MemorizeTaskMode;
  readonly distractors?: readonly string[];
  readonly backtrace?: readonly string[];
  readonly lapseStreak?: number;
  readonly implicitFireCount?: number;
};
export type SessionRow = Omit<SessionCard, 'mode' | 'distractors'>;
export const vocabScheduleType = 'learner.vocabSchedule';
export const vocabScheduleId = (key: string) => factId(stableId('vocab-schedule', key));
