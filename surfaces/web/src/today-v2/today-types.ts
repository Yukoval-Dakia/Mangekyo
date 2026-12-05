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
  readonly id: string;
  readonly kind?: 'paper' | 'classroom' | 'pack' | 'activity' | string | undefined;
  readonly activityTitle?: string | undefined;
  readonly itemId?: string | undefined;
  readonly itemLabel?: string | undefined;
  readonly itemIndex?: number | undefined;
  readonly openedHints?: number | undefined;
  readonly draftExcerpt?: string | undefined;
  readonly href?: string | undefined;
  readonly lastActionAt: number | string;
  readonly storageKeys?: readonly string[] | undefined;
  readonly packDraftKey?: string | undefined;
};

export type CurriculumTrackKey = 'memory' | 'fluency' | 'construction' | 'context_input';
export type TodayAsymmetricTrackRule = { readonly track: CurriculumTrackKey; readonly maxMinutes: number; readonly minMinutes?: number; readonly revisitDays: number; readonly enabled: boolean };
export type TodayAsymmetricRecipeSummary = {
  readonly recipeId: string; readonly subjectLabel: string; readonly studyStage?: string; readonly targetLevel?: string;
  readonly totalBudgetMinutes: number; readonly inScopeTopics?: readonly string[]; readonly tracks: readonly TodayAsymmetricTrackRule[];
};
export type TodayAsymmetricAllocationSummary = {
  readonly recipeId: string; readonly totalMinutesUsed: number; readonly totalBudgetMinutes: number;
  readonly minutesByTrack: Readonly<Record<CurriculumTrackKey, number>>; readonly supplyGapTracks: readonly CurriculumTrackKey[]; readonly itemCount: number;
};

export type TodayReentryBucketItem = {
  readonly conceptId: string;
  readonly title: string;
  readonly retentionProbability: number | null;
  readonly examWeight: number;
  readonly bucket: 'likelyStillSolid' | 'likelyFaded' | 'uncertainNeedsProbe';
};

export type TodayReentryProbeItem = TodayReentryBucketItem & {
  readonly informationGainScore: number;
  readonly reasonLabel: string;
};

export type TodayReentryPlan = {
  readonly triggered: boolean;
  readonly inactiveDays: number;
  readonly minInactiveDays: number;
  readonly maxProbeCount: number;
  readonly headline: string;
  readonly reassuranceMessage: string;
  readonly buckets: {
    readonly likelyStillSolid: readonly TodayReentryBucketItem[];
    readonly likelyFaded: readonly TodayReentryBucketItem[];
    readonly uncertainNeedsProbe: readonly TodayReentryBucketItem[];
  };
  readonly probeItems: readonly TodayReentryProbeItem[];
  readonly lockedActivityIds: readonly string[];
  readonly filteredRefusedCount: number;
  readonly rawOverdueCount: number;
  readonly suppressedOverdueCount: number;
};

type _ReentryWireCheck = TodayReentryPlan extends LongBreakReentryPlanWire ? true : never;
export const _reentryWireCheck: _ReentryWireCheck = true;

export type TodayMode = 'any' | 'one-hand' | 'voice';

export const kindLabel = {
  review: '复习',
  probe: '摸底',
  counterexample: '反例练习',
  exam: '考试练习',
  recovery: '恢复练习',
  lesson: '讲义',
} as const;
export type CandidateKind = keyof typeof kindLabel;

export type TodayCandidate = {
  kind: CandidateKind;
  id: string;
  title: string;
  minutes: number;
  topic: string;
  open: ActivityRef | null;
  durationBasis: string;
  reason: string;
  evidence: string[];
  delayImpact: string;
  freshMaterial?: { savedAt: string; questionCount?: number; redPenErrorCount?: number };
  state?: 'in-progress' | 'completed';
  linkedQuestionCount?: number;
};

export type RuleAction = 'defer' | 'replace' | 'rest' | 'lock';
export type PlanRulePayload = {
  kind: string;
  date?: string;
  weekday?: number | null;
  start?: number;
  end?: number;
  activityId?: string;
  replacementId?: string;
  until?: string;
  dripId?: string;
  conceptId?: string;
  recipe?: import('../workbook-v2').TodayAsymmetricRecipeSummary;
  warmup?: {
    timeZone: string;
    open: { kind: 'activity' | 'pack'; id: string; rev: number };
  };
};

export type TomorrowWarmupSummary =
  | {
      readonly day: string;
      readonly timeZone: string;
      readonly state: 'suggested' | 'locked';
      readonly activityId: string;
      readonly title: string;
      readonly minutes: number;
      readonly open: { readonly kind: 'activity' | 'pack'; readonly id: string; readonly rev: number };
    }
  | {
      readonly day: string;
      readonly timeZone: string;
      readonly state: 'empty' | 'unavailable';
    };
export type StoredRule = { id: string; rev: number; data: PlanRulePayload };
export type GoalStatus = 'active' | 'paused' | 'completed' | 'exited';

export type HandoffItem = { summary: string; detail?: string };

export type NightHandoff = {
  items?: readonly HandoffItem[];
  summary?: string;
  count?: number;
  updatedAt?: string;
  active?: boolean;
};

export type Confirmable = {
  id?: string;
  text: string;
  confirmLabel?: string;
  dismissLabel?: string;
  onConfirm?: () => void | Promise<void>;
  onDismiss?: () => void;
};

export type TodayPlanItem = {
  candidate: TodayCandidate;
  why: string[];
  actions: RuleAction[];
};

export type TodayPlanV2 = {
  day: string;
  openedAt: string;
  returning: boolean;
  overview: { retained: string[]; faded: string[]; unknown: string[] } | null;
  campaign: string;
  goal: { id: string; rev: number; text: string | null; status: GoalStatus } | null;
  protectedItems: TodayCandidate[];
  items: TodayPlanItem[];
  rules: StoredRule[];
  alternatives: TodayCandidate[];
  conflicts: { constraints: string[]; options: string[] }[];
  resting: boolean;
  paused?: boolean;
  asymmetricRecipe?: import('../workbook-v2').TodayAsymmetricRecipeSummary;
  asymmetricAllocation?: import('../workbook-v2').TodayAsymmetricAllocationSummary;
  tomorrowWarmup?: TomorrowWarmupSummary;
  faultMicrocardDrips?: readonly import('../workbook-v2').FaultMicrocardDrip[];
  reentryPlan?: TodayReentryPlan | null;
  continuity?: { completedTitle: string; nextTitle: string } | null;
  totalMinutes: number;
  budgetMinutes: number;
  budgetBasis: string;
  schoolMinutes: number;
  actions: RuleAction[];
  handoff?: NightHandoff | null;
  pendingConfirmations?: readonly Confirmable[];
  reentry?: ResumeBreadcrumbSnapshot | null;
};

export type CompanionCitation = { title: string; text: string; topic?: string };

export type TodaySurfaceProps = {
  mode?: TodayMode;
  duration?: Duration;
  handoff?: NightHandoff | null;
  reentry?: ResumeBreadcrumbSnapshot | null;
  onNavigate?: (href: string) => void;
  onFocusDraft?: (snapshot: ResumeBreadcrumbSnapshot) => void;
  onOpenOnboarding?: () => void;
  onOpenAiActivity?: () => void;
  onCiteToCompanion?: (citation: CompanionCitation) => void;
  confirmables?: readonly Confirmable[];
  emptyLibrary?: boolean;
};

export type PendingOperation = {
  path: '/today/rules' | '/today/goal';
  payload: object;
  requestId: string;
};

export type ScheduledEntry = TodayPlanItem & { isProtected: boolean };
export type ActiveRoom = { id: string; topic: string; activeStepTitle?: string; handoutReady?: boolean; blockCount?: number; preparedByJobId?: string };

export const FREE_TIME_OPTIONS: readonly { value: Duration | undefined; label: string }[] = [
  { value: undefined, label: '不限' },
  { value: '3min', label: '5分' },
  { value: '15min', label: '15分' },
  { value: '45min+', label: '30分+' },
];

export const ANSWER_MODE_OPTIONS: readonly { value: TodayMode; label: string }[] = [
  { value: 'any', label: '常规' },
  { value: 'one-hand', label: '单手点选' },
  { value: 'voice', label: '语音作答' },
];

export const GOAL_LABELS: Record<GoalStatus, string> = {
  active: '进行中',
  paused: '暂停',
  completed: '已完成',
  exited: '已退出',
};

export const CAMPAIGN_LABELS: Record<string, string> = {
  sprint: '考前冲刺',
  decompress: '考后复盘减压',
  recovery: '考后复盘减压',
  return: '回来热身',
};

export function answerModeLabel(mode: TodayMode): string {
  return ANSWER_MODE_OPTIONS.find((option) => option.value === mode)?.label ?? '常规';
}

// 图谱概念候选：id 形如 concept:<ulid>@<rev> 且 open 指向 activity 时，可 1 键抽题直达书桌。
export function isConceptCandidate(candidate: TodayCandidate): boolean {
  return candidate.id.startsWith('concept:') && candidate.open?.kind === 'activity';
}

export function conceptRecordHref(candidate: TodayCandidate): string {
  return '/materials/records/' + encodeURIComponent(candidate.open!.id);
}

export function freshMaterialChip(candidate: TodayCandidate): string | null {
  const fresh = candidate.freshMaterial;
  if (!fresh) return null;
  const parts = ['刚交入'];
  if (typeof fresh.questionCount === 'number' && fresh.questionCount > 0) parts.push(`含 ${fresh.questionCount} 题`);
  if (typeof fresh.redPenErrorCount === 'number' && fresh.redPenErrorCount > 0) parts.push(`${fresh.redPenErrorCount} 处错题`);
  return parts.join(' · ');
}

export function formatDayLabel(day: string | undefined): string {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });
  }
  const date = new Date(day + 'T00:00:00');
  if (!Number.isFinite(date.getTime())) return day;
  return date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });
}

export function actionVerb(candidate: TodayCandidate): string {
  if (candidate.open?.kind === 'vocab') return '读原句';
  if (candidate.state === 'in-progress') return '继续';
  if (candidate.state === 'completed') return '再做一次';
  return '开始';
}

export function ruleHelpersFor(
  plan: TodayPlanV2,
  usableAlternatives: readonly TodayCandidate[],
  candidate: TodayCandidate,
) {
  const lockRule = plan.rules.find(
    (rule) => rule.data.kind === 'lock' && rule.data.date === plan.day && rule.data.activityId === candidate.id,
  );
  const swapAlternatives = usableAlternatives.filter(
    (alternative) =>
      alternative.id !== candidate.id &&
      alternative.open &&
      !plan.protectedItems.some((held) => held.id === alternative.id) &&
      !plan.items.some((item) => item.candidate.id === alternative.id),
  );
  const replacementRule = plan.rules.find(
    (rule) => rule.data.kind === 'replace' && rule.data.date === plan.day && rule.data.activityId === candidate.id,
  );
  return { lockRule, swapAlternatives, replacementRule };
}
