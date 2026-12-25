import type { PlanRule } from './rules.ts';
import type { SchoolPulseResult } from './school-pulse.ts';
import type { TodayC5MistakeCrystal, TodayC5Signals } from './today-c5-signals.ts';

export type RoamModeState = {
  readonly active: boolean;
  readonly source: 'rule' | 'query' | 'none';
  readonly suggested: boolean;
  readonly badge: string | null;
};
export type FrictionSignalInput = {
  readonly recentAttemptDurationsMs?: readonly number[];
  readonly medianDurationMs?: number;
  readonly consecutiveErrors?: number;
  readonly repeatedAbandons?: number;
  readonly slipsLast5Min?: number;
};
export type FrictionSignalResult = {
  readonly triggered: boolean;
  readonly action: 'handoff_halfway' | 'none';
  readonly message: string | null;
  readonly stopAddingQuestions: boolean;
  readonly reasons: readonly string[];
  readonly persistedToMastery: false;
};
export type DignifiedSignOffInput = {
  readonly now: string;
  readonly timeZone: string;
  readonly completedTitles: readonly string[];
  readonly remainingCount: number;
  readonly minutesCompleted?: number;
  readonly optimalStopMinutes?: number | null;
  readonly eveningCutoffHour?: number | null;
  readonly frictionTriggered?: boolean;
  readonly stormActive?: boolean;
  readonly fatigue?: TodayC5Signals['fatigue'];
  readonly calmShieldActive?: boolean;
  readonly carePaused?: boolean;
};
export type DignifiedSignOffCard = {
  readonly visible: boolean;
  readonly trigger: 'optimal_stop_fatigue_rush' | 'optimal_stop_fatigue_slow' | 'optimal_stop_clear'
    | 'late_evening' | 'friction' | 'all_done' | 'storm' | 'none';
  readonly line1: string;
  readonly line2: string;
  readonly hintLine?: string;
  readonly bankedCount: number;
  readonly parkedCount: number;
};
export type PreClassHookBullet = { readonly kind: 'turning_point' | 'trap'; readonly text: string };
export type PreClassHook = {
  readonly durationSec: 90;
  readonly topic: string;
  readonly headline: string;
  readonly bullets: readonly PreClassHookBullet[];
};
export type HomeworkTriageInput = {
  readonly day: string;
  readonly topic: string;
  readonly minutes?: number;
  readonly stuckPrompt?: string;
  readonly mistakeCrystals?: readonly TodayC5MistakeCrystal[];
};
export type HomeworkTriageResult = {
  readonly topic: string;
  readonly writeOffRule: Extract<PlanRule, { kind: 'schoolwork' }>;
  readonly writeOffSummary: string;
  readonly unstuckTrigger: { readonly sentence: string; readonly spoilerProtected: true; readonly companionPrompt: string };
};
export type StormRule = Extract<PlanRule, { kind: 'storm' }>;
export type StormDeclarationField = 'severity' | 'date' | 'until' | 'appliesToLearner' | 'sentence';
export class StormDeclarationError extends Error {
  readonly field: StormDeclarationField;
  constructor(field: StormDeclarationField, message: string) {
    super(message);
    this.field = field;
  }
}
export type ParsedStormDeclaration = {
  readonly severity: 'overload' | 'missed_class';
  readonly date: string;
  readonly until: string;
  readonly note: string;
  readonly relievedExtraMinutes: true;
  readonly rule: StormRule;
  readonly summary: string;
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoCalendarDate(value: unknown, field: 'date' | 'until', label: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!ISO_DATE_RE.test(raw)) throw new StormDeclarationError(field, `请明确提供有效的${label}（YYYY-MM-DD）。`);
  const ms = Date.parse(`${raw}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== raw) {
    throw new StormDeclarationError(field, `${label}不是合法日历日期。`);
  }
  return raw;
}

function localHourAt(now: string, timeZone: string): number {
  try {
    const hour = Number(
      new Intl.DateTimeFormat('en-CA', { timeZone, hour: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date(now))
        .find(p => p.type === 'hour')?.value ?? '12',
    );
    return Number.isFinite(hour) ? hour : 12;
  } catch {
    return 12;
  }
}

export function isRoamModeActive(
  rules: readonly PlanRule[],
  day: string,
  queryMode?: string | null,
  c5Signals?: TodayC5Signals,
): RoamModeState {
  const hasRule = rules.some(r => r.kind === 'roam' && r.date === day);
  const fromQuery = queryMode === 'roam';
  const active = hasRule || fromQuery;
  return {
    active,
    source: hasRule ? 'rule' : fromQuery ? 'query' : 'none',
    suggested: Boolean(c5Signals?.preferRoam),
    badge: active ? '今天只听不考' : null,
  };
}

export function activeStormRule<T extends PlanRule>(rules: readonly T[], day: string): (T & StormRule) | null {
  return rules.findLast((r): r is T & StormRule => r.kind === 'storm' && r.date <= day && day <= r.until) ?? null;
}

export function applyRoamMode<
  T extends {
    readonly id: string;
    readonly kind: string;
    readonly input?: string;
    readonly open?: { readonly kind: string } | null;
    readonly state?: string;
  },
>(
  candidates: readonly T[],
  active: boolean,
  protectedIds?: ReadonlySet<string>,
): { readonly candidates: readonly T[]; readonly excludedCount: number; readonly badge: string | null } {
  if (!active) return { candidates, excludedCount: 0, badge: null };
  const kept: T[] = [];
  let excludedCount = 0;
  for (const c of candidates) {
    if (!c.state && !protectedIds?.has(c.id) && (c.kind === 'exam' || c.kind === 'probe')) excludedCount += 1;
    else kept.push(c);
  }
  const rank = (c: T) =>
    c.kind === 'lesson' || c.open?.kind === 'material' || c.open?.kind === 'vocab' ? 0 : c.input === 'voice' || c.input === 'tap' ? 1 : 2;
  kept.sort((a, b) => rank(a) - rank(b));
  return { candidates: kept, excludedCount, badge: '今天只听不考' };
}

export function evaluateFrictionSignal(input: FrictionSignalInput): FrictionSignalResult {
  const reasons: string[] = [];
  const median = input.medianDurationMs ?? 0;
  const rapid = median > 0 && (input.recentAttemptDurationsMs ?? []).some(ms => Number.isFinite(ms) && ms > 0 && ms < median * 0.45);
  if ((input.consecutiveErrors ?? 0) >= 2 && rapid) reasons.push('rapid_errors');
  if ((input.repeatedAbandons ?? 0) >= 2) reasons.push('repeated_abandons');
  if ((input.slipsLast5Min ?? 0) >= 2) reasons.push('slips_cluster');
  const triggered = reasons.length > 0;
  return {
    triggered,
    action: triggered ? 'handoff_halfway' : 'none',
    message: triggered ? '这几步有点卡，先别硬扛。让我接手半程，或直接体面收工。' : null,
    stopAddingQuestions: triggered,
    reasons,
    persistedToMastery: false,
  };
}

export function buildDignifiedSignOff(input: DignifiedSignOffInput): DignifiedSignOffCard {
  const hour = localHourAt(input.now, input.timeZone);
  const bankedCount = input.completedTitles.length;
  const parkedCount = Math.max(0, input.remainingCount);
  const fatigue = bankedCount > 0 ? input.fatigue : null;
  const reachedTimeLimit = input.optimalStopMinutes != null && (input.minutesCompleted ?? 0) >= input.optimalStopMinutes;
  const fatigueKind = input.calmShieldActive || input.carePaused || reachedTimeLimit ? undefined : fatigue?.kind;
  const optimalStop = fatigueKind ? `optimal_stop_fatigue_${fatigueKind}` as const : 'optimal_stop_clear';
  const trigger: DignifiedSignOffCard['trigger'] = input.stormActive
    ? 'storm'
    : input.frictionTriggered
      ? 'friction'
      : hour >= (input.eveningCutoffHour ?? 21) && bankedCount + parkedCount > 0
        ? 'late_evening'
        : fatigue || reachedTimeLimit
          ? optimalStop
          : parkedCount === 0 && bankedCount > 0
            ? 'all_done'
            : 'none';
  const firstTitle = input.completedTitles[0]?.trim();
  const bankedLabel = bankedCount > 0 && firstTitle ? `（${firstTitle}${bankedCount > 1 ? '等' : ''}）` : '';
  const genericLine =
    bankedCount > 0
      ? `今天完成了 ${bankedCount} 项${bankedLabel}，辛苦啦。`
      : input.stormActive
        ? '已经记下今天的校内安排，课外就不再加练了。'
        : '今晚到点就收工，不必在疲惫时段硬加一轮。';
  const line1 = trigger === 'optimal_stop_fatigue_rush'
    ? '刚才连着 3 题都是一两秒内答的、都没对——先停一下，比再刷两题管用。'
    : trigger === 'optimal_stop_fatigue_slow'
      ? '后半段每题花的时间是前面的近两倍，错了 2 题——今天到这儿，剩下的明天更快。'
      : genericLine;
  const line2 =
    parkedCount > 0 ? `剩下的 ${parkedCount} 项已顺延到明晚，现在合上书就是最好的节奏。` : '今天就到这里，现在合上书就是最好的节奏。';
  return {
    visible: trigger !== 'none', trigger, line1, line2, bankedCount, parkedCount,
    ...(trigger === 'optimal_stop_fatigue_rush' ? { hintLine: '下次先在心里过一遍再答' } : {}),
  };
}

export function buildPreClassHook(input: {
  readonly schoolPulse?: SchoolPulseResult | null;
  readonly mistakeCrystals?: readonly TodayC5MistakeCrystal[];
  readonly activeTopic?: string | null;
  readonly activeConceptIds?: readonly string[];
  readonly progressTopics?: readonly string[];
}): PreClassHook | null {
  const paving = (input.schoolPulse?.lookaheadPaving ?? []).filter(p => p.upcomingChapterLabel.trim() && p.label.trim());
  const crystals = input.mistakeCrystals ?? [];
  const focus = paving[0]?.upcomingChapterLabel.trim() || input.activeTopic?.trim() || input.progressTopics?.[0]?.trim();
  if (!focus) return null;
  const concepts = new Set(paving.length ? paving.map(p => p.conceptId) : input.activeConceptIds);
  const matched = crystals.find(c => c.conceptId && concepts.has(c.conceptId) && c.rule.trim());
  const bullets = [
    paving[0] && {
      kind: 'turning_point' as const,
      text: `转折点 1：听清「${paving[0].upcomingChapterLabel}」如何衔接你的先修「${paving[0].label}」。`,
    },
    paving[1] && {
      kind: 'turning_point' as const,
      text: `转折点 2：留意「${paving[1].label}」在例题变形里的第一次出现。`,
    },
    matched && {
      kind: 'trap' as const,
      text: `曾踩过的坑：${matched.rule}`,
    },
  ].filter((b): b is PreClassHookBullet => Boolean(b));
  if (!bullets.length) return null;
  const turns = bullets.filter(b => b.kind === 'turning_point').length;
  const groups = [turns && `${turns} 个转折点`, matched && '1 个你曾踩过的坑'].filter(Boolean);
  return {
    durationSec: 90,
    topic: focus,
    headline: `今天上课留意${groups.join('和')}`,
    bullets,
  };
}

export function buildHomeworkTriage(input: HomeworkTriageInput): HomeworkTriageResult {
  const topic = input.topic.trim() || '今日校内作业';
  const minutes = Math.max(5, Math.min(240, Math.round(input.minutes ?? 30)));
  const stuck = input.stuckPrompt?.trim() ?? '';
  const crystal =
    input.mistakeCrystals?.find(c => c.rule.includes(topic) || (stuck.length >= 2 && c.rule.includes(stuck.slice(0, 6)))) ??
    input.mistakeCrystals?.[0];
  const sentence = crystal
    ? `先别翻答案：回查「${topic}」里那条前提——${crystal.rule.slice(0, 48)}，看看题干哪句话还没用上？`
    : stuck
      ? `先别看解法：把「${stuck.slice(0, 28)}」里最关键的已知条件圈出来，第一步只写它能直接推出的那个等式或关系。`
      : `先别翻答案：把「${topic}」这题的已知量和目标量并排写下，先问哪条公式同时连着这两头？`;
  return {
    topic,
    writeOffRule: { kind: 'schoolwork', date: input.day, topic, minutes },
    writeOffSummary: `已记录今日校内作业「${topic}」（${minutes} 分钟），今天不用额外练习这个主题，锁定项、订正和到期任务仍保留。`,
    unstuckTrigger: {
      sentence,
      spoilerProtected: true,
      companionPrompt: `我在做校内作业「${topic}」${stuck ? `（卡在：${stuck.slice(0, 80)}）` : ''}。请严格防剧透，只给我 1 句启动思路提示，不要直接给答案或完整步骤。`,
    },
  };
}

export function parseStormDeclaration(input: Record<string, unknown>): ParsedStormDeclaration {
  if (input.appliesToLearner !== true) {
    throw new StormDeclarationError('appliesToLearner', '仅在明确确认属于学习者本人时才可登记过载或缺课保护。');
  }
  const severity = input.severity;
  if (severity !== 'overload' && severity !== 'missed_class') {
    throw new StormDeclarationError('severity', '请明确指定突发类型为 overload 或 missed_class，不得从正文猜测。');
  }
  const date = parseIsoCalendarDate(input.date, 'date', '开始日期');
  const until = parseIsoCalendarDate(input.until, 'until', '结束日期');
  if (until < date) {
    throw new StormDeclarationError('until', '结束日期不能早于开始日期。');
  }
  if ((input.sentence !== undefined && typeof input.sentence !== 'string') ||
      (input.note !== undefined && typeof input.note !== 'string')) {
    throw new StormDeclarationError('sentence', '过载或缺课说明必须为文本。');
  }
  const sentence = typeof input.sentence === 'string' ? input.sentence.replace(/\s+/g, ' ').trim() : '';
  const rawNote = typeof input.note === 'string' ? input.note.replace(/\s+/g, ' ').trim() : '';
  if (sentence && rawNote && sentence !== rawNote) {
    throw new StormDeclarationError('sentence', '说明字段存在冲突，请提供一致的说明文本。');
  }
  const note = (rawNote || sentence).slice(0, 240);
  if (!note) throw new StormDeclarationError('sentence', '请用一句话说明本次校内突发情况。');
  const rule: StormRule = { kind: 'storm', date, until, note, severity };
  const label = severity === 'missed_class' ? '缺课补位保护' : '作业过载保护';
  return {
    severity,
    date,
    until,
    note,
    relievedExtraMinutes: true,
    rule,
    summary: `已开启${label}（${date} 至 ${until}）：课外加餐预算已降为 0 分钟，只保留最低限度恢复项。`,
  };
}

export function parseHomeworkTriageInput(raw: Record<string, unknown>, fallbackDay: string) {
  const topic = typeof raw.topic === 'string' ? raw.topic.trim() : '';
  if (!topic) throw new Error('请填写今日校内作业主题。');
  const day = typeof raw.date === 'string' && raw.date.trim() ? raw.date.trim() : fallbackDay;
  const minutes = typeof raw.minutes === 'number' && Number.isFinite(raw.minutes) ? raw.minutes : 30;
  const stuckPrompt = typeof raw.stuckPrompt === 'string' && raw.stuckPrompt.trim() ? raw.stuckPrompt.trim() : undefined;
  return { day, topic, minutes, ...(stuckPrompt ? { stuckPrompt } : {}) };
}
