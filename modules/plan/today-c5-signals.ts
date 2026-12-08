import type { AssembledLearnerContext, ContextBlockId } from '@mangekyo/kernel';

export type TodayC5MistakeCrystal = { readonly factId: string; readonly rule: string };
export type TodayC5Signals = {
  readonly carePaused: boolean; readonly refusedTopics: readonly string[]; readonly refusalNotices: readonly string[];
  readonly preferredFormat: 'audio' | 'reading' | 'practice' | null; readonly preferRoam: boolean;
  readonly eveningCutoffHour: number | null; readonly goalText: string | null;
  readonly ruleDirectives: readonly string[]; readonly rubricTopics: readonly string[];
  readonly mistakeCrystals: readonly TodayC5MistakeCrystal[]; readonly cognitionCues: readonly string[];
  readonly optimalStopMinutes: number | null; readonly fatigueDetected: boolean; readonly totalEstimatedTokens: number;
  readonly restWeekdays?: readonly number[]; readonly restDayNotices?: readonly string[];
};
export type TodayC5Summary = {
  readonly totalEstimatedTokens: number; readonly carePaused: boolean; readonly refusalCount: number;
  readonly preferredFormat: 'audio' | 'reading' | 'practice' | null; readonly preferRoam: boolean;
  readonly eveningCutoffHour: number | null; readonly mistakeCrystalCount: number;
  readonly optimalStopMinutes: number | null; readonly fatigueDetected: boolean; readonly goalText: string | null;
  readonly restWeekdays?: readonly number[];
};

const REFUSAL_PREFIX_RE = /^(?:不要再?推?|别再?推?|不想再?做?|拒绝|跳过|暂不|不推|不做|排除|屏蔽|topic\s*[:：]|主题\s*[:：])+/iu;
const FORMAT_PATTERNS: readonly [RegExp, 'audio' | 'reading' | 'practice'][] = [
  [/听学|音频|语音|耳听|通勤听|播客|口述|先听|只听|\baudio\b|\bvoice\b/i, 'audio'],
  [/阅读|讲义|教材|看书|精读|先看|只看|\breading\b/i, 'reading'],
  [/刷题|做题|演练|实战|多练|\bpractice\b/i, 'practice'],
];
const ROAM_PREF_RE = /只听不考|漫游|不要测|不考|轻浏览|只看不测|不刷题|\broam\b/i;
const FATIGUE_RE = /疲惫|疲劳|倦怠|注意力下降|效率下降|卡顿|走神|状态差|很累|\bfatigue\b|\btired\b|\bslump\b/i;
const REST_INTENT_RE =
  /(?:彻底|完全|全面|全天)?休息|休整|放假|不排(?:任何)?(?:课|学习|任务)|不(?:要|想)?(?:排课|排任务|安排学习|学习|刷题)|暂停学习|停学|\b(?:rest\s*day|no\s+study|day\s+off|off\s+day)\b/i;
const REST_NEGATED_RE = /(?:不|别|不要|取消|解除)休息|照常(?:学习|排课)/;
const ZH_DAY_MAP: Readonly<Record<string, number>> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
const EN_DAY_MAP: Readonly<Record<string, readonly number[]>> = {
  sunday: [0], monday: [1], tuesday: [2], wednesday: [3], thursday: [4], friday: [5], saturday: [6], weekend: [0, 6],
};

export function parseRestWeekdays(text: string): number[] {
  if (!REST_INTENT_RE.test(text) || REST_NEGATED_RE.test(text)) return [];
  const days = new Set<number>();
  for (const m of text.matchAll(/(?:周|星期|礼拜)([一二三四五六日天末])/g)) {
    const token = m[1]!;
    if (token === '末') { days.add(6); days.add(0); }
    else if (token in ZH_DAY_MAP) days.add(ZH_DAY_MAP[token]!);
  }
  if (/双休日/.test(text)) { days.add(6); days.add(0); }
  for (const m of text.matchAll(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|weekend)s?\b/gi)) {
    for (const d of EN_DAY_MAP[m[1]!.toLowerCase()] ?? []) days.add(d);
  }
  return [...days].sort((a, b) => a - b);
}

const itemsOf = (assembled: AssembledLearnerContext, id: ContextBlockId) =>
  assembled.blocks.find(b => b.id === id)?.items ?? [];

function extractRefusedTopics(text: string): string[] {
  const stripped = text.replace(/[「」『』《》""''()（）]/g, ' ').trim().replace(REFUSAL_PREFIX_RE, '').trim();
  const parts = stripped.split(/[、，,；;。/\n]+|\s*(?:和|以及|与)\s*/).map(p => p.replace(REFUSAL_PREFIX_RE, '').trim()).filter(p => p.length >= 2);
  return [...new Set(parts.length ? parts : stripped.length >= 2 ? [stripped] : [])];
}

function parseEveningCutoffHour(text: string): number | null {
  const h24 = /(?:^|[^\d])(1[89]|2[0-3])\s*(?:[:：]\s*\d{2}|点|时)/u.exec(text);
  if (h24) return Number(h24[1]);
  const zh = /(?:晚上|晚|夜间)\s*([6-9]|1[01])\s*点/u.exec(text);
  return zh ? Number(zh[1]) + 12 : null;
}

function parseOptimalStopMinutes(text: string): number | null {
  const m = /(?:专注|甜点|上限|最多|超过|止损|单次)[^\d]{0,6}(\d{2,3})\s*(?:分钟|min)/iu.exec(text) ??
    /(\d{2,3})\s*(?:分钟|min)[^\n]{0,8}(?:止损|收工|甜点|下降|上限)/iu.exec(text);
  const mins = m ? Number(m[1]) : Number.NaN;
  return Number.isFinite(mins) && mins >= 15 && mins <= 120 ? mins : null;
}

export function extractTodaySignalsFromC5(assembled: AssembledLearnerContext): TodayC5Signals {
  let carePaused = false;
  const refusalNotices: string[] = [];
  const refusedSet = new Set<string>();
  const restWeekdaySet = new Set<number>();
  const restDayNotices: string[] = [];
  const recordRestDays = (text: string): boolean => {
    const matched = parseRestWeekdays(text);
    if (!matched.length) return false;
    for (const d of matched) restWeekdaySet.add(d);
    if (!restDayNotices.includes(text)) restDayNotices.push(text);
    return true;
  };
  for (const item of itemsOf(assembled, 'B0')) {
    const text = item.text.trim();
    if (!text) continue;
    if (item.sourceLabel === '关怀暂停' || text.includes('关怀暂停')) { carePaused = true; continue; }
    if (recordRestDays(text)) continue;
    refusalNotices.push(text);
    for (const topic of extractRefusedTopics(text)) refusedSet.add(topic);
  }

  let preferredFormat: 'audio' | 'reading' | 'practice' | null = null;
  let preferRoam = false;
  let eveningCutoffHour: number | null = null;
  let optimalStopMinutes: number | null = null;
  let fatigueDetected = false;
  for (const item of itemsOf(assembled, 'B2')) {
    const text = item.text.trim();
    if (!text) continue;
    recordRestDays(text);
    preferredFormat ??= FORMAT_PATTERNS.find(([re]) => re.test(text))?.[1] ?? null;
    if (ROAM_PREF_RE.test(text)) preferRoam = true;
    eveningCutoffHour ??= parseEveningCutoffHour(text);
    optimalStopMinutes ??= parseOptimalStopMinutes(text);
    if (FATIGUE_RE.test(text)) fatigueDetected = true;
  }

  let goalText: string | null = null;
  const ruleDirectives: string[] = [];
  const rubricTopics: string[] = [];
  for (const item of itemsOf(assembled, 'B3')) {
    const text = item.text.trim();
    if (!text) continue;
    if (item.sourceLabel === '学习目标' && goalText === null) goalText = text;
    else if (item.sourceLabel === '计划规则') ruleDirectives.push(text);
    else if (item.sourceLabel === '考纲与评分规则') {
      const topic = text.split(/[：:]/)[0]?.trim() || text;
      if (topic) rubricTopics.push(topic);
    }
  }

  const mistakeCrystals: TodayC5MistakeCrystal[] = [];
  const cognitionCues: string[] = [];
  for (const item of itemsOf(assembled, 'B6')) {
    const text = item.text.trim();
    if (!text) continue;
    if (item.sourceLabel === '错因结晶') mistakeCrystals.push({ factId: item.factId ?? '', rule: text });
    else cognitionCues.push(text);
    optimalStopMinutes ??= parseOptimalStopMinutes(text);
    if (FATIGUE_RE.test(text)) fatigueDetected = true;
  }

  const restWeekdays = [...restWeekdaySet].sort((a, b) => a - b);
  return {
    carePaused, refusedTopics: [...refusedSet], refusalNotices, preferredFormat, preferRoam, eveningCutoffHour,
    goalText, ruleDirectives, rubricTopics, mistakeCrystals, cognitionCues, optimalStopMinutes, fatigueDetected,
    totalEstimatedTokens: assembled.totalEstimatedTokens, restWeekdays, restDayNotices,
  };
}

export function matchesC5Refusal(candidate: { readonly title: string; readonly topic: string }, refusedTopics: readonly string[]): boolean {
  if (!refusedTopics.length) return false;
  const haystack = `${candidate.topic} ${candidate.title}`.toLowerCase();
  return refusedTopics.some(t => { const n = t.trim().toLowerCase(); return n.length >= 2 && haystack.includes(n); });
}

export function filterCandidatesByC5Refusals<T extends { readonly title: string; readonly topic: string; readonly state?: string }>(candidates: readonly T[], signals: TodayC5Signals): readonly T[] {
  return signals.refusedTopics.length ? candidates.filter(c => Boolean(c.state) || !matchesC5Refusal(c, signals.refusedTopics)) : candidates;
}

export function summarizeTodayC5Signals(signals: TodayC5Signals): TodayC5Summary {
  return {
    totalEstimatedTokens: signals.totalEstimatedTokens, carePaused: signals.carePaused,
    refusalCount: signals.refusalNotices.length, preferredFormat: signals.preferredFormat,
    preferRoam: signals.preferRoam, eveningCutoffHour: signals.eveningCutoffHour,
    mistakeCrystalCount: signals.mistakeCrystals.length, optimalStopMinutes: signals.optimalStopMinutes,
    fatigueDetected: signals.fatigueDetected, goalText: signals.goalText,
    ...(signals.restWeekdays?.length ? { restWeekdays: signals.restWeekdays } : {}),
  };
}
