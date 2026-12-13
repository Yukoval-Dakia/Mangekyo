import type { ModelCompetitionOutputV1 } from '@mangekyo/kernel';
import {
  inhibitionCheck, projectModelCompetitionView, type ModelCompetitionView,
} from '@mangekyo/module-learner/views/model-competition-engine';

export const INHIBITION_ANCHOR_MAX_CHARS = 90;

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

function trimCodePoints(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').replace(/第\s*\d+\s*题/g, '').trim();
  const chars = [...clean];
  return chars.length <= maxChars ? clean : chars.slice(0, maxChars - 1).join('').trimEnd() + '…';
}

export function formatInhibitionAnchor(parts: Omit<TernaryInhibitionAnchor, 'formatted'>): TernaryInhibitionAnchor {
  const lureCue = trimCodePoints(parts.lureCue, 24) || '看到熟悉表象';
  const holdOldIntuition = trimCodePoints(parts.holdOldIntuition, 26) || '先停一拍不套旧模板';
  const tenSecondCheck = trimCodePoints(parts.tenSecondCheck, 26) || '用边界或极端情形自检';
  return { lureCue, holdOldIntuition, tenSecondCheck, formatted: `[${lureCue}] → [${holdOldIntuition}] → [${tenSecondCheck}]` };
}

// Only an explicit check in the learner's supported rule is usable before submission.
export function faultPatternCheck(rule: string) {
  return rule.split(/[。；;：:，,\n]/u).map(inhibitionCheck).find(Boolean);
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
    const { conceptId, patternKey, rule } = crystals[0]!;
    const conceptTitle = input.conceptTitles?.[conceptId] ?? conceptId;
    const competition = projectModelCompetitionView(input.competitions?.[conceptId] ?? EMPTY_COMPETITION);
    const backtraces = crystals.flatMap(crystal => crystal.backtraces);
    const anchor = formatInhibitionAnchor({
      lureCue: input.conceptTitles?.[conceptId] ?? '遇到熟悉的题面',
      holdOldIntuition: rule,
      tenSecondCheck: faultPatternCheck(rule) ?? '先核对条件，再检验自己的判断',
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
