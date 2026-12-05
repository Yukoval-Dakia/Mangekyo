import type { LongBreakReentryPlanWire } from '@mangekyo/kernel';

export type ActivityRef = { kind: 'activity' | 'pack' | 'material' | 'vocab'; id: string; rev: number };
export type Duration = '3min' | '5min' | '15min' | '30min+' | '45min+';

export function todayParams(mode: string, duration?: Duration) {
  return new URLSearchParams({ mode, ...(duration && { duration }) });
}

export function openLink(ref: ActivityRef, mode: string, duration?: Duration) {
  if (ref.kind === 'material') return '/materials/saved/' + encodeURIComponent(ref.id);
  const params = todayParams(mode, duration);
  params.set('kind', ref.kind);
  params.set('id', ref.id);
  params.set('rev', String(ref.rev));
  return '/today?' + params;
}

export type ResumeBreadcrumbSnapshot = {
  readonly id: string; readonly kind?: 'paper' | 'classroom' | 'pack' | 'activity' | string | undefined;
  readonly activityTitle?: string | undefined; readonly itemId?: string | undefined;
  readonly itemLabel?: string | undefined; readonly itemIndex?: number | undefined;
  readonly openedHints?: number | undefined; readonly draftExcerpt?: string | undefined;
  readonly href?: string | undefined; readonly lastActionAt: number | string;
  readonly storageKeys?: readonly string[] | undefined; readonly packDraftKey?: string | undefined;
};

export type CurriculumTrackKey = 'memory' | 'fluency' | 'construction' | 'context_input';
export type TodayAsymmetricTrackRule = {
  readonly track: CurriculumTrackKey; readonly maxMinutes: number; readonly minMinutes?: number;
  readonly revisitDays: number; readonly enabled: boolean;
};
export type TodayAsymmetricRecipeSummary = {
  readonly recipeId: string; readonly subjectLabel: string; readonly studyStage?: string; readonly targetLevel?: string;
  readonly totalBudgetMinutes: number; readonly inScopeTopics?: readonly string[]; readonly tracks: readonly TodayAsymmetricTrackRule[];
};
export type TodayAsymmetricAllocationSummary = {
  readonly recipeId: string; readonly totalMinutesUsed: number; readonly totalBudgetMinutes: number;
  readonly minutesByTrack: Readonly<Record<CurriculumTrackKey, number>>;
  readonly supplyGapTracks: readonly CurriculumTrackKey[]; readonly itemCount: number;
};

export type TodayReentryBucketItem = {
  readonly conceptId: string; readonly title: string; readonly retentionProbability: number | null;
  readonly examWeight: number; readonly bucket: 'likelyStillSolid' | 'likelyFaded' | 'uncertainNeedsProbe';
};
export type TodayReentryProbeItem = TodayReentryBucketItem & { readonly informationGainScore: number; readonly reasonLabel: string };
export type TodayReentryPlan = {
  readonly triggered: boolean; readonly inactiveDays: number; readonly minInactiveDays: number; readonly maxProbeCount: number;
  readonly headline: string; readonly reassuranceMessage: string;
  readonly buckets: {
    readonly likelyStillSolid: readonly TodayReentryBucketItem[];
    readonly likelyFaded: readonly TodayReentryBucketItem[];
    readonly uncertainNeedsProbe: readonly TodayReentryBucketItem[];
  };
  readonly probeItems: readonly TodayReentryProbeItem[]; readonly lockedActivityIds: readonly string[];
  readonly filteredRefusedCount: number; readonly rawOverdueCount: number; readonly suppressedOverdueCount: number;
};

type _ReentryWireCheck = TodayReentryPlan extends LongBreakReentryPlanWire ? true : never;
export const _reentryWireCheck: _ReentryWireCheck = true;

export type TodayMode = 'any' | 'one-hand' | 'voice' | 'roam';

export const kindLabel = {
  review: '复习', probe: '摸底', counterexample: '反例练习', exam: '考试练习', recovery: '恢复练习', lesson: '讲义',
} as const;
export type CandidateKind = keyof typeof kindLabel;

export type TodayCandidate = {
  kind: CandidateKind; id: string; title: string; minutes: number; topic: string; open: ActivityRef | null;
  durationBasis: string; reason: string; evidence: string[]; delayImpact: string;
  freshMaterial?: { savedAt: string; questionCount?: number; redPenErrorCount?: number };
  state?: 'in-progress' | 'completed'; linkedQuestionCount?: number;
};

export type RuleAction = 'defer' | 'replace' | 'rest' | 'lock';
export type PlanRulePayload = {
  kind: string; date?: string; weekday?: number | null; start?: number; end?: number;
  activityId?: string; replacementId?: string; until?: string; dripId?: string; conceptId?: string;
  topic?: string; minutes?: number; note?: string; severity?: 'overload' | 'missed_class';
  recipe?: import('../workbook-v2').TodayAsymmetricRecipeSummary;
  warmup?: { timeZone: string; open: { kind: 'activity' | 'pack'; id: string; rev: number } };
};

export type TomorrowWarmupSummary =
  | {
      readonly day: string; readonly timeZone: string; readonly state: 'suggested' | 'locked';
      readonly activityId: string; readonly title: string; readonly minutes: number;
      readonly open: { readonly kind: 'activity' | 'pack'; readonly id: string; readonly rev: number };
    }
  | { readonly day: string; readonly timeZone: string; readonly state: 'empty' | 'unavailable' };

export type StoredRule = { id: string; rev: number; data: PlanRulePayload };
export type GoalStatus = 'active' | 'paused' | 'completed' | 'exited';
export type HandoffItem = { summary: string; detail?: string };
export type NightHandoff = { items?: readonly HandoffItem[]; summary?: string; count?: number; updatedAt?: string; active?: boolean };
export type Confirmable = {
  id?: string; text: string; confirmLabel?: string; dismissLabel?: string;
  onConfirm?: () => void | Promise<void>; onDismiss?: () => void;
};
export type TodayPlanItem = { candidate: TodayCandidate; why: string[]; actions: RuleAction[] };

export type TodayRoamMode = { readonly active: boolean; readonly source: 'rule' | 'query' | 'none'; readonly suggested: boolean; readonly badge: string | null };
export type TodaySchoolStorm = { readonly kind: 'storm'; readonly date: string; readonly until: string; readonly note: string; readonly severity: 'overload' | 'missed_class' };
export type TodaySignOffCard = {
  readonly visible: boolean; readonly trigger: 'late_evening' | 'optimal_stop' | 'friction' | 'all_done' | 'storm' | 'none';
  readonly line1: string; readonly line2: string; readonly bankedCount: number; readonly parkedCount: number;
};
export type TodayPreClassHook = {
  readonly durationSec: 90; readonly topic: string; readonly headline: string;
  readonly bullets: readonly { readonly kind: 'turning_point' | 'trap'; readonly text: string }[];
};
export type TodayHomeworkTriageState = { readonly activeSchoolwork: readonly { readonly topic: string; readonly minutes: number }[] };
export type TodayHomeworkTriageResponse = {
  readonly topic: string; readonly writeOffSummary: string;
  readonly unstuckTrigger: { readonly sentence: string; readonly spoilerProtected: true; readonly companionPrompt: string };
  readonly ruleId?: string; readonly rev?: number;
};
export type TodayStormResponse = {
  readonly severity: 'overload' | 'missed_class'; readonly date: string; readonly until: string;
  readonly note: string; readonly summary: string; readonly ruleId?: string; readonly rev?: number;
};
export type TodayC5Summary = {
  readonly totalEstimatedTokens: number; readonly carePaused: boolean; readonly refusalCount: number;
  readonly preferredFormat: 'audio' | 'reading' | 'practice' | null; readonly preferRoam: boolean;
  readonly eveningCutoffHour: number | null; readonly mistakeCrystalCount: number;
  readonly optimalStopMinutes: number | null; readonly fatigueDetected: boolean; readonly goalText: string | null;
};
export type TodayContextMeta = {
  readonly digest: string; readonly omissions: readonly string[]; readonly activeRefusalCount: number;
  readonly activePreferenceCount: number; readonly totalEstimatedTokens: number;
};
export type PocketCheatSheetData = {
  readonly title: string; readonly generatedDate: string; readonly goalText: string | null; readonly totalItems: number;
  readonly panels: readonly {
    readonly panelIndex: 1 | 2 | 3; readonly heading: string;
    readonly items: readonly { readonly id: string; readonly title: string; readonly detail: string; readonly tag: string }[];
  }[];
};
export type CommuteAudioSegment = {
  readonly segmentId: string; readonly kind: 'intro' | 'crystal_walkthrough' | 'closing';
  readonly title: string; readonly spokenText: string; readonly estimatedSec: number;
  readonly sourceFactId?: string; readonly conceptId?: string;
};
export type CommuteAudioBriefing = {
  readonly version: 'commute-audio@2'; readonly mode: 'calm_spoken_briefing'; readonly zeroPressure: true;
  readonly totalEstimatedSec: number; readonly totalChars: number; readonly segments: readonly CommuteAudioSegment[];
  readonly mediaSession: { readonly title: string; readonly artist: string; readonly album: string; readonly bookmarkActionLabel: string };
};

export type TodayPlanV2 = {
  day: string; openedAt: string; returning: boolean;
  overview: { retained: string[]; faded: string[]; unknown: string[] } | null;
  campaign: string; goal: { id: string; rev: number; text: string | null; status: GoalStatus } | null;
  protectedItems: TodayCandidate[]; items: TodayPlanItem[]; rules: StoredRule[]; alternatives: TodayCandidate[];
  conflicts: { constraints: string[]; options: string[] }[]; resting: boolean; paused?: boolean;
  asymmetricRecipe?: import('../workbook-v2').TodayAsymmetricRecipeSummary;
  asymmetricAllocation?: import('../workbook-v2').TodayAsymmetricAllocationSummary;
  tomorrowWarmup?: TomorrowWarmupSummary;
  faultMicrocardDrips?: readonly import('../workbook-v2').FaultMicrocardDrip[];
  reentryPlan?: TodayReentryPlan | null; continuity?: { completedTitle: string; nextTitle: string } | null;
  roamMode?: TodayRoamMode; schoolStorm?: TodaySchoolStorm | null; signOffCard?: TodaySignOffCard;
  preClassHook?: TodayPreClassHook | null; homeworkTriage?: TodayHomeworkTriageState;
  c5Summary?: TodayC5Summary; contextMeta?: TodayContextMeta;
  totalMinutes: number; budgetMinutes: number; budgetBasis: string; schoolMinutes: number; actions: RuleAction[];
  handoff?: NightHandoff | null; pendingConfirmations?: readonly Confirmable[]; reentry?: ResumeBreadcrumbSnapshot | null;
};

export type CompanionCitation = { title: string; text: string; topic?: string };
export type TodaySurfaceProps = {
  mode?: TodayMode; duration?: Duration; handoff?: NightHandoff | null; reentry?: ResumeBreadcrumbSnapshot | null;
  onNavigate?: (href: string) => void; onFocusDraft?: (snapshot: ResumeBreadcrumbSnapshot) => void;
  onOpenOnboarding?: () => void; onOpenAiActivity?: () => void;
  onCiteToCompanion?: (citation: CompanionCitation) => void; confirmables?: readonly Confirmable[]; emptyLibrary?: boolean;
};

export type PendingOperation = { path: '/today/rules' | '/today/goal'; payload: object; requestId: string };
export type ScheduledEntry = TodayPlanItem & { isProtected: boolean };
export type ActiveRoom = { id: string; topic: string; activeStepTitle?: string; handoutReady?: boolean; blockCount?: number; preparedByJobId?: string };

export function isConceptCandidate(candidate: TodayCandidate): boolean {
  return candidate.id.startsWith('concept:') && candidate.open?.kind === 'activity';
}

export function conceptRecordHref(candidate: TodayCandidate): string {
  return '/materials/records/' + encodeURIComponent(candidate.open!.id);
}

export function formatDayLabel(day: string | undefined): string {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });
  }
  const date = new Date(day + 'T00:00:00');
  return Number.isFinite(date.getTime())
    ? date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' })
    : day;
}

export function actionVerb(candidate: TodayCandidate): string {
  if (candidate.open?.kind === 'vocab') return '读原句';
  if (candidate.state === 'in-progress') return '继续';
  if (candidate.state === 'completed') return '再做一次';
  return '开始';
}
