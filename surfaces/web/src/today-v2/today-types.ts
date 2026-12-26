import type { CommuteBookmarkRequest, CommuteSegment } from '../shared/commute-audio';
import { defineWindowEvent } from '../ui/event-bus';

export const examReturnSaved = defineWindowEvent('mangekyo:exam-return-saved');

export type ActivityRef = { kind: 'activity' | 'pack' | 'material' | 'vocab'; id: string; rev: number };
export type Duration = '3min' | '5min' | '15min' | '30min+' | '45min+';
export type TodayMode = 'any' | 'one-hand' | 'voice' | 'roam';

export const kindLabel = {
  review: '复习', probe: '摸底', counterexample: '反例练习', exam: '考试练习', recovery: '恢复练习', lesson: '讲义',
} as const;
export type CandidateKind = keyof typeof kindLabel;

export function todayParams(mode: string, duration?: Duration) {
  return new URLSearchParams({ mode, ...(duration && { duration }) });
}

type CorrectionTarget = { readonly attemptId: string; readonly itemId: string };

export function openLink(ref: ActivityRef, mode: string, duration?: Duration, target?: CorrectionTarget) {
  if (ref.kind === 'material') return '/materials/saved/' + encodeURIComponent(ref.id);
  const params = todayParams(mode, duration);
  params.set('kind', ref.kind);
  params.set('id', ref.id);
  params.set('rev', String(ref.rev));
  if (ref.kind === 'activity' && target) {
    params.set('attempt', target.attemptId);
    params.set('item', target.itemId);
  }
  return '/today?' + params;
}

export type ResumeBreadcrumbSnapshot = {
  readonly id: string;
  readonly kind?: 'paper' | 'classroom' | 'pack' | 'activity' | string | undefined;
  readonly activityTitle?: string | undefined;
  readonly itemId?: string | undefined;
  readonly itemLabel?: string | undefined;
  readonly draftExcerpt?: string | undefined;
  readonly href?: string | undefined;
  readonly lastActionAt: number | string;
};

type WarmStartAnchor = { readonly minutes: 2 } & (
  | { readonly kind: 'shelf' }
  | { readonly kind: 'thoughtPin' | 'core'; readonly conceptId: string; readonly pageId: string; readonly blockId: string;
      readonly pageRev?: number }
);
export type TodayReentryPlan = {
  readonly inactiveDays?: number;
  readonly warmStartAnchor?: WarmStartAnchor | null;
  readonly triggered: boolean;
  readonly headline: string;
  readonly reassuranceMessage: string;
  readonly buckets: {
    readonly likelyStillSolid: readonly { readonly conceptId: string; readonly title?: string }[];
    readonly likelyFaded: readonly { readonly conceptId: string; readonly title?: string }[];
  };
  readonly probeItems: readonly { readonly conceptId: string; readonly title: string }[];
  readonly suppressedOverdueCount: number;
};

export type TodayFirstCut = { href: string };
export type TodayCandidate = {
  conceptId?: string;
  focus?: 'strategy_selection';
  kind: CandidateKind;
  id: string;
  title: string;
  minutes: number;
  topic: string;
  open: ActivityRef | null;
  reason: string;
  state?: 'in-progress' | 'completed';
  linkedQuestionCount?: number;
  compression?: { readonly motifConceptId: string; readonly coveredPrereqCount: number; readonly badgeLabel: string };
  firstCut?: TodayFirstCut;
  pendingCorrection?: { readonly itemAttempts?: readonly CorrectionTarget[] };
  freshMaterial?: { savedAt: string; redPenErrorCount?: number };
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
  note?: string;
  severity?: 'overload' | 'missed_class';
};
export type StoredRule = { id: string; rev: number; data: PlanRulePayload };
export type TodayPlanItem = { candidate: TodayCandidate; why: string[]; actions: RuleAction[] };
export type TodayRoamMode = {
  readonly active: boolean; readonly source: 'rule' | 'query' | 'none'; readonly suggested: boolean; readonly badge: string | null;
};
export type SchoolRuleRef = Pick<StoredRule, 'id' | 'rev'>;
export type TodayRollingLoad = {
  readonly methodVersion: 'plan/rolling-load-signal@1';
  readonly state: 'steady' | 'compressed' | 'ramp_up_guard';
  readonly hits: readonly { readonly kind: string; readonly detail: string }[];
  readonly compressed: boolean;
  readonly overrideActive: boolean;
  readonly headline: string;
  readonly resumeLabel: '按正常强度来' | null;
  readonly rampUp: {
    readonly baselineMinutesPerDay: number;
    readonly proposedMinutes: number;
    readonly surgeRatio: number;
    readonly steps: readonly { readonly dayIndex: number; readonly minutesCap: number; readonly label: string }[];
    readonly note: string;
  } | null;
};
export type TodaySchoolStorm = Partial<SchoolRuleRef> & {
  readonly kind: 'storm'; readonly date: string; readonly until: string;
  readonly note: string; readonly severity: 'overload' | 'missed_class';
};
export type TodaySignOffCard = {
  readonly visible: boolean;
  readonly line1: string;
  readonly line2: string;
  readonly hintLine?: string;
};
export type TodayPreClassHook = {
  readonly durationSec: 90;
  readonly topic: string;
  readonly headline: string;
  readonly bullets: readonly { readonly kind: 'turning_point' | 'trap'; readonly text: string }[];
};
export type TodayHomeworkTriageState = {
  readonly activeSchoolwork: readonly (Partial<SchoolRuleRef> & { readonly topic: string; readonly minutes: number })[];
};
export type TodayStormResponse = { readonly summary: string };
export type PocketCheatSheetData = {
  readonly version: string;
  readonly timeZone: string;
  readonly generatedDate: string;
  readonly title: string;
  readonly totalItems: number;
  readonly panels: readonly {
    readonly panelIndex: 1 | 2 | 3;
    readonly heading: string;
    readonly items: readonly {
      readonly id: string;
      readonly code: string;
      readonly title: string;
      readonly tag: string;
      readonly detail: string;
    }[];
  }[];
};
export type CommuteAudioBriefing = {
  readonly version: 'commute-audio@2';
  readonly bookmarks?: Readonly<Record<string, CommuteBookmarkRequest>>;
  readonly totalEstimatedSec: number;
  readonly segments: readonly (CommuteSegment & { readonly title: string })[];
  readonly mediaSession: { readonly title: string; readonly artist: string; readonly album: string; readonly bookmarkActionLabel: string };
};

export type TodayExamTaper = {
  readonly pocketNotes?: readonly {
    readonly id: string; readonly title?: string; readonly detail: string; readonly tag?: '错因结晶' | '考前防雷';
  }[];
  readonly longBreakReentry?: boolean;
  readonly stage: 'steady' | 'quiet' | 'exam_day';
  readonly date: string;
  readonly title: string | null;
  readonly stableTopics: readonly string[];
  readonly pocketTopics: readonly string[];
  readonly reviews: readonly { readonly title: string; readonly open: ActivityRef; readonly target?: CorrectionTarget }[];
};

export type TodayFirstWeekArc = {
  readonly active: boolean;
  readonly accountAgeDays?: number;
  readonly day2?: {
    readonly conceptTitle: string;
    readonly workMinutes?: number;
    readonly memoryReason: string;
    readonly conceptId?: string;
    readonly href?: string;
  } | null;
  readonly day4?: {
    readonly quietLine: string;
    readonly override: {
      readonly label: string;
      readonly undoToken: string;
      readonly standardLine: string;
    };
  } | null;
  readonly day7?: {
    readonly sentence: string;
    readonly evidence: readonly { readonly label: string; readonly href: string }[];
  } | null;
};

export type ExamOriginal = { originalHref: string; exposure: 'none' | 'consented'; paper?: number; page?: number };
export type TodayPlanV2 = {
  day: string;
  recoveryRhythm?: Readonly<Record<string, string>>;
  firstWeekArc?: TodayFirstWeekArc | null;
  firstLessonReview?: { title: string; prompt: string; classroomId: string } | null;
  openedAt: string;
  overview: { retained: string[]; faded: string[]; unknown: string[] } | null;
  goal: { id: string; rev: number; text: string | null; status: string } | null;
  protectedItems: TodayCandidate[];
  items: TodayPlanItem[];
  rules: StoredRule[];
  alternatives: TodayCandidate[];
  resting: boolean;
  paused?: boolean;
  reentryPlan?: TodayReentryPlan | null;
  steadyStateNote?: { readonly lines: readonly [steady: string, watch: string, pending: string] } | null;
  shadowWarmup?: { readonly href: string };
  roamMode?: TodayRoamMode;
  rollingLoad?: TodayRollingLoad | null;
  examTaper?: TodayExamTaper | null;
  anxious?: boolean;
  schoolStorm?: TodaySchoolStorm | null;
  signOffCard?: TodaySignOffCard;
  preClassHook?: TodayPreClassHook | null;
  homeworkTriage?: TodayHomeworkTriageState;
  manualItems?: TodayPlanItem[];
  assumedMinutes?: number | null;
  postExamAutopsy?: {
    originals: readonly ExamOriginal[];
    state: 'none' | 'window' | 'archived'; exposure: 'none' | 'consented'; originalHref: string | null;
    windowEndsAt: string | null; correction: { title: string; href: string } | null;
  } | null;
  reentryConstraint?: { active: boolean; maxExtraItems: number; maxMinutes: number; restOffered: boolean } | null;
  totalMinutes: number;
  budgetMinutes: number;
  budgetBasis: string;
  actions: RuleAction[];
  reentry?: ResumeBreadcrumbSnapshot | null;
};

export type CompanionCitation = { title: string; text: string; topic?: string };
export type TodaySurfaceProps = {
  posttests?: import('react').ReactNode;
  mode?: TodayMode;
  duration?: Duration;
  reentry?: ResumeBreadcrumbSnapshot | null;
  onNavigate?: (href: string) => void;
  onFocusDraft?: (snapshot: ResumeBreadcrumbSnapshot) => void;
  hasModel?: boolean | undefined;
  onOpenSettings?: (() => void) | undefined;
  onLibrarySaved?: (() => void) | undefined;
  onCiteToCompanion?: (citation: CompanionCitation) => void;
  emptyLibrary?: boolean;
};

export type ScheduledEntry = TodayPlanItem & { isProtected: boolean; recoveryRhythm?: string };
export type ActiveRoom = import('../classroom-contract').HandoutStatus & {
  id: string; topic: string; activeStepTitle?: string; blockCount?: number; preparedByJobId?: string;
};

export const isConceptCandidate = (c: TodayCandidate) => c.id.startsWith('concept:') && c.open?.kind === 'activity';
export const conceptRecordHref = (c: TodayCandidate) => '/materials/records/' + encodeURIComponent(c.open!.id);

export function formatDayLabel(day: string | undefined): string {
  const date = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(day + 'T00:00:00') : new Date();
  return Number.isFinite(date.getTime())
    ? date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' })
    : day ?? '';
}

export function actionVerb(candidate: TodayCandidate): string {
  if (candidate.open?.kind === 'vocab') return '读原句';
  if (candidate.state === 'in-progress') return '继续';
  return candidate.state === 'completed' ? '再做一次' : '开始';
}
