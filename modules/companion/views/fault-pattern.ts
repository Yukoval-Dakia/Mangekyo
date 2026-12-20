import type { ModelCompetitionOutputV1 } from '@mangekyo/kernel';
import { ERROR_STAGE_META, ERROR_STAGE_ORDER } from '@mangekyo/module-learner/views/mastery';
import {
  inhibitionCheck, projectModelCompetitionView, type ModelCompetitionView,
} from '@mangekyo/module-learner/views/model-competition-engine';

export const INHIBITION_ANCHOR_MAX_CHARS = 90;
const LURE_MAX_CHARS = 24;
const HOLD_MAX_CHARS = 26;
const CHECK_MAX_CHARS = 26;
const DEFAULT_LURE_CUE = '看到熟悉表象';
const DEFAULT_HOLD_INTUITION = '先停一拍不套旧模板';
const DEFAULT_CHECK = '用边界或极端情形自检';
const PROJECTED_FALLBACK_CHECK = '先核对条件，再检验自己的判断';

export type TernaryInhibitionAnchor = {
  readonly lureCue: string;
  readonly holdOldIntuition: string;
  readonly tenSecondCheck: string;
  readonly formatted: string;
};

export type FaultBacktraceMistakeSource = {
  readonly attemptId: string;
  readonly itemId: string;
  readonly verdict: 'incorrect' | 'partial';
  readonly errorStage?: string;
};

export type FaultMistakeCrystalSource = {
  readonly id: string;
  readonly conceptId: string;
  readonly patternKey: string;
  readonly rule: string;
  readonly backtraces: readonly FaultBacktraceMistakeSource[];
};

export type FaultPatternProjection = {
  readonly id: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly patternKey: string;
  readonly anchor: TernaryInhibitionAnchor;
  readonly competition: ModelCompetitionView;
  readonly sources: {
    readonly mistakeCrystalIds: readonly string[];
    readonly backtraceAttemptIds: readonly string[];
    readonly preSubmitPitfallCount: 0;
  };
  readonly quietMode: true;
};

const EMPTY_COMPETITION: ModelCompetitionOutputV1 = {
  state: 'unknown', competing_models: [], camouflage_zone: false,
  low_load_passes: 0, high_load_passes: 0, relapse_state: 'unknown',
  evidence_refs: [], reason: 'insufficient_same_signature_errors',
};

function cleanAnchorText(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/第\s*\d+\s*题/g, '')
    .replace(/[（(]\s*[)）]/g, '')
    .replace(/^[。；;，,：:、！？!?·\s]+|[。；;，,：:、！？!?·\s]+$/gu, '')
    .trim();
}

function joinFittingSegments(
  segments: readonly string[], sep: string, maxChars: number, minChars: number,
): string {
  const fitting = segments.map(cleanAnchorText).filter(part => [...part].length >= minChars);
  let acc = '';
  for (const part of fitting) {
    const candidate = acc ? `${acc}${sep}${part}` : part;
    if ([...candidate].length <= maxChars) acc = candidate;
    else if (acc) break;
  }
  if (acc) return acc;
  return fitting.find(part => [...part].length <= maxChars) ?? '';
}

function selectCompleteSegment(text: string, maxChars: number, minClauseChars = 4): string {
  const clean = cleanAnchorText(text);
  if (!clean) return '';
  if ([...clean].length <= maxChars) return clean;
  const bySentence = joinFittingSegments(clean.split(/[。；;！!？?\n]+/u), '；', maxChars, 2);
  if (bySentence) return bySentence;
  const byClause = joinFittingSegments(clean.split(/[，,：:]+/u), '，', maxChars, minClauseChars);
  if (byClause) return byClause;
  return joinFittingSegments(clean.split(/·+/u), ' · ', maxChars, minClauseChars);
}

function buildFormattedAnchor(
  lureCue: string, holdOldIntuition: string, tenSecondCheck: string,
): string {
  const cue = /^(?:遇到|看到)/u.test(lureCue) ? `${lureCue}时` : `遇到「${lureCue}」时`;
  const body = holdOldIntuition === tenSecondCheck
    ? tenSecondCheck : `${holdOldIntuition}；${tenSecondCheck}`;
  return `${cue}，${body}。`;
}

export function formatInhibitionAnchor(
  parts: Omit<TernaryInhibitionAnchor, 'formatted'>,
): TernaryInhibitionAnchor {
  const lureCue = selectCompleteSegment(parts.lureCue, LURE_MAX_CHARS, 2) || DEFAULT_LURE_CUE;
  const holdOldIntuition =
    selectCompleteSegment(parts.holdOldIntuition, HOLD_MAX_CHARS) || DEFAULT_HOLD_INTUITION;
  const tenSecondCheck =
    selectCompleteSegment(parts.tenSecondCheck, CHECK_MAX_CHARS) || DEFAULT_CHECK;
  return {
    lureCue, holdOldIntuition, tenSecondCheck,
    formatted: buildFormattedAnchor(lureCue, holdOldIntuition, tenSecondCheck),
  };
}

const DANGLING_CLAUSE_TAIL = /(?:是否|的|与|和|及|或|并|、)$/u;

function fitCheckedClause(checked: string, maxChars: number): string | undefined {
  const chars = [...checked];
  if (chars.length <= maxChars) return DANGLING_CLAUSE_TAIL.test(checked) ? undefined : checked;
  for (let i = Math.min(maxChars, chars.length - 1); i >= 2; i -= 1) {
    if (!['、', '与', '和'].includes(chars[i]!)) continue;
    const candidate = inhibitionCheck(chars.slice(0, i).join(''));
    if (candidate && [...candidate].length <= maxChars && !DANGLING_CLAUSE_TAIL.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

// Only an explicit check in the learner's supported rule is usable before submission.
export function faultPatternCheck(rule: string) {
  let fallback: string | undefined;
  for (const clause of rule.split(/[。；;：:，,！!？?\n]/u)) {
    const checked = inhibitionCheck(clause);
    if (!checked) continue;
    if ([...checked].length <= CHECK_MAX_CHARS) {
      if (!DANGLING_CLAUSE_TAIL.test(checked)) return checked;
      continue;
    }
    fallback ??= fitCheckedClause(checked, CHECK_MAX_CHARS);
  }
  return fallback;
}

function matchSafeStageHint(rule: string): string | undefined {
  const direct = cleanAnchorText(rule);
  if (ERROR_STAGE_ORDER.some(s => cleanAnchorText(ERROR_STAGE_META[s].hint) === direct)) return direct;
  for (const clause of rule.split(/[。；;！!？?\n]+/u)) {
    const cleaned = cleanAnchorText(clause);
    if (ERROR_STAGE_ORDER.some(s => cleanAnchorText(ERROR_STAGE_META[s].hint) === cleaned)) {
      return cleaned;
    }
  }
  return undefined;
}

export function projectFaultPatterns(input: {
  readonly conceptId?: string;
  readonly conceptTitles?: Readonly<Record<string, string>>;
  readonly mistakeCrystals: readonly FaultMistakeCrystalSource[];
  readonly competitions?: Readonly<Record<string, ModelCompetitionOutputV1>>;
}): readonly FaultPatternProjection[] {
  const groups = new Map<string, FaultMistakeCrystalSource[]>();
  for (const crystal of input.mistakeCrystals) {
    if (input.conceptId && crystal.conceptId !== input.conceptId) continue;
    const key = `${crystal.conceptId}:${crystal.patternKey}`;
    const group = groups.get(key);
    if (group) group.push(crystal);
    else groups.set(key, [crystal]);
  }

  return [...groups].map(([id, crystals]): FaultPatternProjection => {
    const { conceptId, patternKey } = crystals[0]!;
    const conceptTitle = input.conceptTitles?.[conceptId] ?? conceptId;
    const competition = projectModelCompetitionView(input.competitions?.[conceptId] ?? EMPTY_COMPETITION);
    const backtraces = crystals.flatMap(crystal => crystal.backtraces);
    const safeCheck = crystals.map(c => faultPatternCheck(c.rule)).find(Boolean)
      ?? crystals.map(c => matchSafeStageHint(c.rule)).find(Boolean);
    const anchor = formatInhibitionAnchor({
      lureCue: input.conceptTitles?.[conceptId] ?? '遇到熟悉的题面',
      holdOldIntuition: DEFAULT_HOLD_INTUITION,
      tenSecondCheck: safeCheck ?? PROJECTED_FALLBACK_CHECK,
    });
    return {
      id, conceptId, conceptTitle, patternKey, anchor, competition,
      sources: {
        mistakeCrystalIds: crystals.map(c => c.id),
        backtraceAttemptIds: [...new Set(backtraces.map(b => b.attemptId))],
        preSubmitPitfallCount: 0,
      },
      quietMode: true,
    };
  });
}
