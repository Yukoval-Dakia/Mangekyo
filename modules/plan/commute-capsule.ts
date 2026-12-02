/** 早七点通勤耳边盲测胶囊：纯脚本生成（≤3 条×60s）与连续 2 次独立迁移建议毕业判定。 */
export const COMMUTE_CAPSULE_MAX_ITEMS = 3;
export const COMMUTE_CAPSULE_DURATION_SEC = 60;
export const COMMUTE_BLIND_PAUSE_SEC = 5;
export const COMMUTE_GRADUATION_STREAK = 2;

export type CommuteSourceRef = { readonly id: string; readonly rev: number; readonly accessEpoch: string; readonly itemId: string };
export type CommuteCrystalInput = {
  readonly conceptId: string; readonly patternKey: string; readonly rule: string; readonly sourceRefs: readonly CommuteSourceRef[];
  readonly supersedes?: number | null | undefined; readonly withdrawn?: 'learner' | 'revoked' | undefined; readonly conceptTitle?: string | undefined;
};
export type CommuteSourceAnchor = { readonly factId: string; readonly rev: number; readonly accessEpoch: string; readonly itemId: string; readonly sourceCount: number };
export type CommuteCapsuleSteps = readonly [
  { readonly phase: 'scenario_cue'; readonly durationSec: 15; readonly text: string },
  { readonly phase: 'blind_pause'; readonly durationSec: 5; readonly text: string },
  { readonly phase: 'mistake_compare'; readonly durationSec: 30; readonly text: string },
  { readonly phase: 'source_anchor'; readonly durationSec: 10; readonly text: string; readonly anchor: CommuteSourceAnchor },
];
export type CommuteCapsuleScript = {
  readonly conceptId: string; readonly patternKey: string; readonly durationSec: typeof COMMUTE_CAPSULE_DURATION_SEC;
  readonly pauseSec: typeof COMMUTE_BLIND_PAUSE_SEC; readonly steps: CommuteCapsuleSteps; readonly sourceAnchor: CommuteSourceAnchor;
};
export type CommuteCapsuleOptions = { readonly maxItems?: number | undefined; readonly conceptTitles?: Readonly<Record<string, string>> | undefined };
export type CommuteTransferAttempt = {
  readonly attemptId?: string | undefined; readonly passed: boolean;
  readonly independence: 'independent' | 'assisted' | 'unknown'; readonly novelty: 'same' | 'variant' | 'transfer' | 'unknown';
};
export type CommuteGraduationVerdict = {
  readonly suggestGraduation: boolean; readonly consecutiveIndependentTransferPasses: number;
  readonly requiredStreak: typeof COMMUTE_GRADUATION_STREAK; readonly reason: string;
};

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function generateCommuteCapsules(crystals: readonly CommuteCrystalInput[], options?: CommuteCapsuleOptions): readonly CommuteCapsuleScript[] {
  const limit = typeof options?.maxItems === 'number' && Number.isFinite(options.maxItems)
    ? Math.max(0, Math.min(COMMUTE_CAPSULE_MAX_ITEMS, Math.trunc(options.maxItems))) : COMMUTE_CAPSULE_MAX_ITEMS;
  if (limit === 0) return [];
  const eligible = crystals.filter(c => !c.withdrawn && c.rule.trim().length > 0 && c.sourceRefs.length > 0)
    .sort((a, b) => b.sourceRefs.length - a.sourceRefs.length || cmp(a.conceptId, b.conceptId) || cmp(a.patternKey, b.patternKey));
  const seen = new Set<string>(), scripts: CommuteCapsuleScript[] = [];
  for (const c of eligible) {
    const key = `${c.conceptId}|${c.patternKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const latest = c.sourceRefs[c.sourceRefs.length - 1]!;
    const anchor: CommuteSourceAnchor = { factId: latest.id, rev: latest.rev, accessEpoch: latest.accessEpoch, itemId: latest.itemId, sourceCount: c.sourceRefs.length };
    const topic = c.conceptTitle?.trim() || options?.conceptTitles?.[c.conceptId]?.trim() || c.conceptId;
    scripts.push({
      conceptId: c.conceptId, patternKey: c.patternKey, durationSec: COMMUTE_CAPSULE_DURATION_SEC, pauseSec: COMMUTE_BLIND_PAUSE_SEC, sourceAnchor: anchor,
      steps: [
        { phase: 'scenario_cue', durationSec: 15, text: `情景提示：遇到「${topic}」同类题时，先在脑中口述最易踩坑的关键条件。` },
        { phase: 'blind_pause', durationSec: 5, text: '盲答停顿：请先盲答 5 秒。' },
        { phase: 'mistake_compare', durationSec: 30, text: `错因对照：${c.rule.trim()}。核对刚才默答是否避开了这条错因。` },
        { phase: 'source_anchor', durationSec: 10, text: `源锚点：关联 ${anchor.sourceCount} 次原始作答，最近来源 ${anchor.factId}@v${anchor.rev}#${anchor.itemId}。`, anchor },
      ],
    });
    if (scripts.length >= limit) break;
  }
  return scripts;
}

export function evaluateCommuteGraduation(attempts: readonly CommuteTransferAttempt[]): CommuteGraduationVerdict {
  const seen = new Set<string>();
  let streak = 0;
  for (const a of attempts) {
    if (a.attemptId !== undefined && seen.has(a.attemptId)) continue;
    if (a.attemptId !== undefined) seen.add(a.attemptId);
    if (!a.passed || a.independence !== 'independent') { streak = 0; continue; }
    if (a.novelty === 'transfer') streak += 1;
  }
  const suggestGraduation = streak >= COMMUTE_GRADUATION_STREAK;
  const reason = suggestGraduation ? `已连续 ${streak} 次独立迁移过关，建议毕业归档。` : `当前连续独立迁移过关 ${streak}/${COMMUTE_GRADUATION_STREAK} 次，暂保留在通勤胶囊中。`;
  return { suggestGraduation, consecutiveIndependentTransferPasses: streak, requiredStreak: COMMUTE_GRADUATION_STREAK, reason };
}
