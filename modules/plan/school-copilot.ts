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
  readonly fatigueDetected?: boolean;
};

export type DignifiedSignOffCard = {
  readonly visible: boolean;
  readonly trigger: 'late_evening' | 'optimal_stop' | 'friction' | 'all_done' | 'storm' | 'none';
  readonly line1: string;
  readonly line2: string;
  readonly bankedCount: number;
  readonly parkedCount: number;
};

export type PreClassHookBullet = {
  readonly kind: 'turning_point' | 'trap';
  readonly text: string;
};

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
  readonly unstuckTrigger: {
    readonly sentence: string;
    readonly spoilerProtected: true;
    readonly companionPrompt: string;
  };
};

export type StormRule = Extract<PlanRule, { kind: 'storm' }>;

export type ParsedStormDeclaration = {
  readonly severity: 'overload' | 'missed_class';
  readonly date: string;
  readonly until: string;
  readonly note: string;
  readonly relievedExtraMinutes: true;
  readonly rule: StormRule;
  readonly summary: string;
};

const MISSED_CLASS_RE = /缺课|缺了|缺席|没去上课|请假|漏听|补课|病假|停课|旷课|missed/i;
const MULTI_DAY_RE = /这周|本周|三天|3\s*天|几天/;
const TODAY_ONLY_RE = /今晚|今天而已|仅今天/;

function addCalendarDays(day: string, offsetDays: number): string {
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return day;
  return new Date(ms + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function localHourAt(now: string, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
    const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '12');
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
  const hasRule = rules.some((rule) => rule.kind === 'roam' && rule.date === day);
  const fromQuery = queryMode === 'roam';
  const active = hasRule || fromQuery;
  const source = hasRule ? 'rule' : fromQuery ? 'query' : 'none';
  return {
    active,
    source,
    suggested: Boolean(c5Signals?.preferRoam),
    badge: active ? '今天只听不考' : null,
  };
}

export function activeStormRule(rules: readonly PlanRule[], day: string): StormRule | null {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]!;
    if (rule.kind === 'storm' && rule.date <= day && day <= rule.until) return rule;
  }
  return null;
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
  for (const candidate of candidates) {
    const isProtected = Boolean(candidate.state) || Boolean(protectedIds?.has(candidate.id));
    if (!isProtected && (candidate.kind === 'exam' || candidate.kind === 'probe')) {
      excludedCount += 1;
      continue;
    }
    kept.push(candidate);
  }
  const rank = (c: T) =>
    c.kind === 'lesson' || c.open?.kind === 'material' || c.open?.kind === 'vocab'
      ? 0
      : c.input === 'voice' || c.input === 'tap'
        ? 1
        : 2;
  kept.sort((a, b) => rank(a) - rank(b));
  return { candidates: kept, excludedCount, badge: '今天只听不考' };
}

export function evaluateFrictionSignal(input: FrictionSignalInput): FrictionSignalResult {
  const reasons: string[] = [];
  const median = input.medianDurationMs ?? 0;
  const durations = input.recentAttemptDurationsMs ?? [];
  const hasRapidDuration = median > 0 && durations.some((ms) => Number.isFinite(ms) && ms > 0 && ms < median * 0.45);
  if ((input.consecutiveErrors ?? 0) >= 2 && hasRapidDuration) reasons.push('rapid_errors');
  if ((input.repeatedAbandons ?? 0) >= 2) reasons.push('repeated_abandons');
  if ((input.slipsLast5Min ?? 0) >= 2) reasons.push('slips_cluster');

  if (!reasons.length) {
    return {
      triggered: false,
      action: 'none',
      message: null,
      stopAddingQuestions: false,
      reasons: [],
      persistedToMastery: false,
    };
  }
  return {
    triggered: true,
    action: 'handoff_halfway',
    message: '这几步有点卡，先别硬扛。让我接手半程，或直接体面收工。',
    stopAddingQuestions: true,
    reasons,
    persistedToMastery: false,
  };
}

export function buildDignifiedSignOff(input: DignifiedSignOffInput): DignifiedSignOffCard {
  const hour = localHourAt(input.now, input.timeZone);
  const cutoff = input.eveningCutoffHour ?? 21;
  const bankedCount = input.completedTitles.length;
  const parkedCount = Math.max(0, input.remainingCount);

  let trigger: DignifiedSignOffCard['trigger'] = 'none';
  if (input.stormActive) trigger = 'storm';
  else if (input.frictionTriggered) trigger = 'friction';
  else if (hour >= cutoff) trigger = 'late_evening';
  else if (
    (input.optimalStopMinutes != null && (input.minutesCompleted ?? 0) >= input.optimalStopMinutes) ||
    (input.fatigueDetected && bankedCount > 0)
  ) {
    trigger = 'optimal_stop';
  } else if (parkedCount === 0 && bankedCount > 0) {
    trigger = 'all_done';
  }

  const firstTitle = input.completedTitles[0]?.trim();
  const bankedLabel =
    bankedCount > 0 && firstTitle
      ? `（${firstTitle}${bankedCount > 1 ? '等' : ''}）`
      : '';
  const line1 =
    bankedCount > 0
      ? `今天已稳住 ${bankedCount} 项${bankedLabel}，大脑已到高效甜点边缘。`
      : input.stormActive
        ? '今日校内负担已报备，课外额外加餐已静默清零。'
        : '今晚到点就收工，不必在疲惫时段硬加一轮。';
  const line2 =
    parkedCount > 0
      ? `剩余 ${parkedCount} 项已静默泊入明晚，现在合上书就是最好的节奏。`
      : '今日安排已妥善收口，现在合上书就是最好的节奏。';

  return {
    visible: trigger !== 'none',
    trigger,
    line1,
    line2,
    bankedCount,
    parkedCount,
  };
}

export function buildPreClassHook(input: {
  readonly schoolPulse?: SchoolPulseResult | null;
  readonly mistakeCrystals?: readonly TodayC5MistakeCrystal[];
  readonly activeTopic?: string | null;
  readonly progressTopics?: readonly string[];
}): PreClassHook | null {
  const paving = input.schoolPulse?.lookaheadPaving ?? [];
  const relieved = input.schoolPulse?.relievedChapters ?? [];
  const topic =
    paving[0]?.upcomingChapterLabel ||
    relieved[0]?.label ||
    input.schoolPulse?.activeChapterId ||
    input.progressTopics?.[0] ||
    input.activeTopic?.trim() ||
    null;
  const crystals = input.mistakeCrystals ?? [];
  if (!topic && !crystals.length) return null;

  const focusTopic = topic ?? '本节核心内容';
  const tp1 = paving[0]
    ? `转折点 1：听清「${paving[0].upcomingChapterLabel}」如何衔接你的先修「${paving[0].label}」。`
    : `转折点 1：老师引入「${focusTopic}」定义或前提条件时，顺手标出适用边界。`;
  const tp2 = paving[1]
    ? `转折点 2：留意「${paving[1].label}」在例题变形里的第一次出现。`
    : `转折点 2：第一个典型例题从已知跳到结论的那一步，就是今天最值得记的转折。`;
  const matchedCrystal =
    crystals.find((c) => focusTopic && c.rule.includes(focusTopic)) ?? crystals[0];
  const trap = matchedCrystal
    ? `曾踩过的坑：${matchedCrystal.rule}`
    : `易错提醒：遇到「${focusTopic}」多条件联立时，先检查隐含范围再下笔。`;

  return {
    durationSec: 90,
    topic: focusTopic,
    headline: '听课抓手：今天上课盯住这 2 个转折点 + 1 个你曾踩过的坑',
    bullets: [
      { kind: 'turning_point', text: tp1 },
      { kind: 'turning_point', text: tp2 },
      { kind: 'trap', text: trap },
    ],
  };
}

export function buildHomeworkTriage(input: HomeworkTriageInput): HomeworkTriageResult {
  const topic = input.topic.trim() || '今日校内作业';
  const minutes = Math.max(5, Math.min(240, Math.round(input.minutes ?? 30)));
  const writeOffRule: Extract<PlanRule, { kind: 'schoolwork' }> = {
    kind: 'schoolwork',
    date: input.day,
    topic,
    minutes,
  };
  const stuck = input.stuckPrompt?.trim() ?? '';
  const crystal = input.mistakeCrystals?.find(
    (c) => c.rule.includes(topic) || (stuck.length >= 2 && c.rule.includes(stuck.slice(0, 6))),
  ) ?? input.mistakeCrystals?.[0];

  const sentence = crystal
    ? `先别翻答案：回查「${topic}」里那条前提——${crystal.rule.slice(0, 48)}，看看题干哪句话还没用上？`
    : stuck
      ? `先别看解法：把「${stuck.slice(0, 28)}」里最关键的已知条件圈出来，第一步只写它能直接推出的那个等式或关系。`
      : `先别翻答案：把「${topic}」这题的已知量和目标量并排写下，先问哪条公式同时连着这两头？`;

  return {
    topic,
    writeOffRule,
    writeOffSummary: `已核销今日校内作业「${topic}」（${minutes} 分钟），同主题课外重复刷题已自动免除。`,
    unstuckTrigger: {
      sentence,
      spoilerProtected: true,
      companionPrompt: `我在做校内作业「${topic}」${stuck ? `（卡在：${stuck.slice(0, 80)}）` : ''}。请严格防剧透，只给我 1 句启动思路提示，不要直接给答案或完整步骤。`,
    },
  };
}

export function parseStormDeclaration(sentence: string, day: string): ParsedStormDeclaration {
  const note = sentence.replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!note) throw new Error('请用一句话说明今天的校内突发情况。');
  const severity: 'overload' | 'missed_class' = MISSED_CLASS_RE.test(note) ? 'missed_class' : 'overload';
  const offsetDays = MULTI_DAY_RE.test(note) ? 2 : TODAY_ONLY_RE.test(note) ? 0 : 1;
  const until = addCalendarDays(day, offsetDays);
  const rule: StormRule = { kind: 'storm', date: day, until, note, severity };
  const label = severity === 'missed_class' ? '缺课补位保护' : '作业过载保护';
  return {
    severity,
    date: day,
    until,
    note,
    relievedExtraMinutes: true,
    rule,
    summary: `已开启${label}（至 ${until}）：课外加餐预算已降为 0 分钟，只保留最低限度恢复项。`,
  };
}

export function parseHomeworkTriageInput(
  raw: Record<string, unknown>,
  fallbackDay: string,
): { readonly day: string; readonly topic: string; readonly minutes: number; readonly stuckPrompt?: string } {
  const topic = typeof raw.topic === 'string' ? raw.topic.trim() : '';
  if (!topic) throw new Error('请填写今日校内作业主题。');
  const day = typeof raw.date === 'string' && raw.date.trim() ? raw.date.trim() : fallbackDay;
  const minutes = typeof raw.minutes === 'number' && Number.isFinite(raw.minutes) ? raw.minutes : 30;
  const stuckPrompt = typeof raw.stuckPrompt === 'string' && raw.stuckPrompt.trim() ? raw.stuckPrompt.trim() : undefined;
  return { day, topic, minutes, ...(stuckPrompt ? { stuckPrompt } : {}) };
}
