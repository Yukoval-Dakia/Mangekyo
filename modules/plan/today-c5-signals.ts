import type { AssembledLearnerContext, ContextBlockId } from '@mangekyo/kernel';

export type TodayC5MistakeCrystal = {
  readonly factId: string;
  readonly rule: string;
};

export type TodayC5Signals = {
  readonly carePaused: boolean;
  readonly refusedTopics: readonly string[];
  readonly refusalNotices: readonly string[];
  readonly preferredFormat: 'audio' | 'reading' | 'practice' | null;
  readonly preferRoam: boolean;
  readonly eveningCutoffHour: number | null;
  readonly goalText: string | null;
  readonly ruleDirectives: readonly string[];
  readonly rubricTopics: readonly string[];
  readonly mistakeCrystals: readonly TodayC5MistakeCrystal[];
  readonly cognitionCues: readonly string[];
  readonly optimalStopMinutes: number | null;
  readonly fatigueDetected: boolean;
  readonly totalEstimatedTokens: number;
};

export type TodayC5Summary = {
  readonly totalEstimatedTokens: number;
  readonly carePaused: boolean;
  readonly refusalCount: number;
  readonly preferredFormat: 'audio' | 'reading' | 'practice' | null;
  readonly preferRoam: boolean;
  readonly eveningCutoffHour: number | null;
  readonly mistakeCrystalCount: number;
  readonly optimalStopMinutes: number | null;
  readonly fatigueDetected: boolean;
  readonly goalText: string | null;
};

const REFUSAL_PREFIX_RE = /^(?:不要再?推?|别再?推?|不想再?做?|拒绝|跳过|暂不|不推|不做|排除|屏蔽|topic\s*[:：]|主题\s*[:：])+/iu;
const AUDIO_PREF_RE = /听学|音频|语音|耳听|通勤听|播客|口述|先听|只听|\baudio\b|\bvoice\b/i;
const READING_PREF_RE = /阅读|讲义|教材|看书|精读|先看|只看|\breading\b/i;
const PRACTICE_PREF_RE = /刷题|做题|演练|实战|多练|\bpractice\b/i;
const ROAM_PREF_RE = /只听不考|漫游|不要测|不考|轻浏览|只看不测|不刷题|\broam\b/i;
const FATIGUE_RE = /疲惫|疲劳|倦怠|注意力下降|效率下降|卡顿|走神|状态差|很累|\bfatigue\b|\btired\b|\bslump\b/i;

function itemsOf(assembled: AssembledLearnerContext, id: ContextBlockId) {
  return assembled.blocks.find((block) => block.id === id)?.items ?? [];
}

function extractRefusedTopics(text: string): string[] {
  const cleaned = text.replace(/[「」『』《》""''()（）]/g, ' ').trim();
  const stripped = cleaned.replace(REFUSAL_PREFIX_RE, '').trim();
  const parts = stripped
    .split(/[、，,；;。/\n]+|\s*(?:和|以及|与)\s*/)
    .map((part) => part.replace(REFUSAL_PREFIX_RE, '').trim())
    .filter((part) => part.length >= 2);
  return [...new Set(parts.length ? parts : stripped.length >= 2 ? [stripped] : [])];
}

function parseEveningCutoffHour(text: string): number | null {
  const h24 = /(?:^|[^\d])(1[89]|2[0-3])\s*(?:[:：]\s*\d{2}|点|时)/u.exec(text);
  if (h24) return Number(h24[1]);
  const zhNight = /(?:晚上|晚|夜间)\s*([6-9]|1[01])\s*点/u.exec(text);
  if (zhNight) return Number(zhNight[1]) + 12;
  return null;
}

function parseOptimalStopMinutes(text: string): number | null {
  const match =
    /(?:专注|甜点|上限|最多|超过|止损|单次)[^\d]{0,6}(\d{2,3})\s*(?:分钟|min)/iu.exec(text) ??
    /(\d{2,3})\s*(?:分钟|min)[^\n]{0,8}(?:止损|收工|甜点|下降|上限)/iu.exec(text);
  if (!match) return null;
  const mins = Number(match[1]);
  return Number.isFinite(mins) && mins >= 15 && mins <= 120 ? mins : null;
}

export function extractTodaySignalsFromC5(assembled: AssembledLearnerContext): TodayC5Signals {
  let carePaused = false;
  const refusalNotices: string[] = [];
  const refusedSet = new Set<string>();
  for (const item of itemsOf(assembled, 'B0')) {
    const text = item.text.trim();
    if (!text) continue;
    if (item.sourceLabel === '关怀暂停' || text.includes('关怀暂停')) {
      carePaused = true;
      continue;
    }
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
    if (!preferredFormat) {
      if (AUDIO_PREF_RE.test(text)) preferredFormat = 'audio';
      else if (READING_PREF_RE.test(text)) preferredFormat = 'reading';
      else if (PRACTICE_PREF_RE.test(text)) preferredFormat = 'practice';
    }
    if (ROAM_PREF_RE.test(text)) preferRoam = true;
    if (eveningCutoffHour === null) eveningCutoffHour = parseEveningCutoffHour(text);
    if (optimalStopMinutes === null) optimalStopMinutes = parseOptimalStopMinutes(text);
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
    if (item.sourceLabel === '错因结晶') {
      mistakeCrystals.push({ factId: item.factId ?? '', rule: text });
    } else {
      cognitionCues.push(text);
    }
    if (optimalStopMinutes === null) optimalStopMinutes = parseOptimalStopMinutes(text);
    if (FATIGUE_RE.test(text)) fatigueDetected = true;
  }

  return {
    carePaused,
    refusedTopics: [...refusedSet],
    refusalNotices,
    preferredFormat,
    preferRoam,
    eveningCutoffHour,
    goalText,
    ruleDirectives,
    rubricTopics,
    mistakeCrystals,
    cognitionCues,
    optimalStopMinutes,
    fatigueDetected,
    totalEstimatedTokens: assembled.totalEstimatedTokens,
  };
}

export function matchesC5Refusal(
  candidate: { readonly title: string; readonly topic: string },
  refusedTopics: readonly string[],
): boolean {
  if (!refusedTopics.length) return false;
  const haystack = `${candidate.topic} ${candidate.title}`.toLowerCase();
  return refusedTopics.some((topic) => {
    const needle = topic.trim().toLowerCase();
    return needle.length >= 2 && haystack.includes(needle);
  });
}

export function filterCandidatesByC5Refusals<T extends { readonly title: string; readonly topic: string; readonly state?: string }>(
  candidates: readonly T[],
  signals: TodayC5Signals,
): readonly T[] {
  if (!signals.refusedTopics.length) return candidates;
  return candidates.filter((candidate) => Boolean(candidate.state) || !matchesC5Refusal(candidate, signals.refusedTopics));
}

export function summarizeTodayC5Signals(signals: TodayC5Signals): TodayC5Summary {
  return {
    totalEstimatedTokens: signals.totalEstimatedTokens,
    carePaused: signals.carePaused,
    refusalCount: signals.refusalNotices.length,
    preferredFormat: signals.preferredFormat,
    preferRoam: signals.preferRoam,
    eveningCutoffHour: signals.eveningCutoffHour,
    mistakeCrystalCount: signals.mistakeCrystals.length,
    optimalStopMinutes: signals.optimalStopMinutes,
    fatigueDetected: signals.fatigueDetected,
    goalText: signals.goalText,
  };
}
