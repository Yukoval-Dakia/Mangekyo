/** 通勤五分钟零压口述音频简报（已退役盲答停顿测验）与独立迁移毕业判定。 */
import {
  buildCommuteAudioBriefing,
  verbalizeToSpokenChinese,
  type CommuteAudioBriefing,
  type CommuteAudioSegment,
} from './offline-deliverables.ts';

export { buildCommuteAudioBriefing, verbalizeToSpokenChinese };
export type { CommuteAudioBriefing, CommuteAudioSegment };

export const COMMUTE_BRIEFING_MAX_ITEMS = 4;
export const COMMUTE_GRADUATION_STREAK = 2;

export type CommuteSourceRef = {
  readonly id: string;
  readonly rev: number;
  readonly accessEpoch: string;
  readonly itemId: string;
};

export type CommuteCrystalInput = {
  readonly conceptId: string;
  readonly patternKey: string;
  readonly rule: string;
  readonly sourceRefs: readonly CommuteSourceRef[];
  readonly supersedes?: number | null | undefined;
  readonly withdrawn?: 'learner' | 'revoked' | undefined;
  readonly conceptTitle?: string | undefined;
};

export type CommuteBriefingOptions = {
  readonly day?: string | undefined;
  readonly goalText?: string | null | undefined;
  readonly maxItems?: number | undefined;
  readonly conceptTitles?: Readonly<Record<string, string>> | undefined;
};

export type CommuteTransferAttempt = {
  readonly attemptId?: string | undefined;
  readonly passed: boolean;
  readonly independence: 'independent' | 'assisted' | 'unknown';
  readonly novelty: 'same' | 'variant' | 'transfer' | 'unknown';
};

export type CommuteGraduationVerdict = {
  readonly suggestGraduation: boolean;
  readonly consecutiveIndependentTransferPasses: number;
  readonly requiredStreak: typeof COMMUTE_GRADUATION_STREAK;
  readonly reason: string;
};

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** 将错因结晶转为无盲测、无原始 LaTeX 的 5 分钟口述通勤简报。 */
export function generateCommuteAudioBriefing(
  crystals: readonly CommuteCrystalInput[],
  options?: CommuteBriefingOptions,
): CommuteAudioBriefing {
  const limit =
    typeof options?.maxItems === 'number' && Number.isFinite(options.maxItems)
      ? Math.max(0, Math.min(COMMUTE_BRIEFING_MAX_ITEMS, Math.trunc(options.maxItems)))
      : COMMUTE_BRIEFING_MAX_ITEMS;

  const eligible = crystals
    .filter((c) => !c.withdrawn && c.rule.trim().length > 0 && c.sourceRefs.length > 0)
    .sort((a, b) => b.sourceRefs.length - a.sourceRefs.length || cmp(a.conceptId, b.conceptId) || cmp(a.patternKey, b.patternKey));

  const seen = new Set<string>();
  const mistakeCrystals: { factId: string; rule: string }[] = [];
  for (const c of eligible) {
    const key = `${c.conceptId}|${c.patternKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const topic = c.conceptTitle?.trim() || options?.conceptTitles?.[c.conceptId]?.trim() || '';
    const latest = c.sourceRefs[c.sourceRefs.length - 1]!;
    mistakeCrystals.push({
      factId: latest.id,
      rule: topic ? `${topic}：${c.rule.trim()}` : c.rule.trim(),
    });
    if (mistakeCrystals.length >= limit) break;
  }

  return buildCommuteAudioBriefing({
    day: options?.day ?? new Date().toISOString().slice(0, 10),
    goalText: options?.goalText ?? null,
    mistakeCrystals,
  });
}

export function evaluateCommuteGraduation(attempts: readonly CommuteTransferAttempt[]): CommuteGraduationVerdict {
  const seen = new Set<string>();
  let streak = 0;
  for (const a of attempts) {
    if (a.attemptId !== undefined && seen.has(a.attemptId)) continue;
    if (a.attemptId !== undefined) seen.add(a.attemptId);
    if (!a.passed || a.independence !== 'independent') {
      streak = 0;
      continue;
    }
    if (a.novelty === 'transfer') streak += 1;
  }
  const suggestGraduation = streak >= COMMUTE_GRADUATION_STREAK;
  const reason = suggestGraduation
    ? `已连续 ${streak} 次独立迁移过关，建议毕业归档。`
    : `当前连续独立迁移过关 ${streak}/${COMMUTE_GRADUATION_STREAK} 次，暂保留在通勤简报中。`;
  return {
    suggestGraduation,
    consecutiveIndependentTransferPasses: streak,
    requiredStreak: COMMUTE_GRADUATION_STREAK,
    reason,
  };
}
