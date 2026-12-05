export {
  kindLabel,
  type CandidateKind,
  type CompanionCitation,
  type Confirmable,
  type GoalStatus,
  type HandoffItem,
  type NightHandoff,
  type PlanRulePayload,
  type RuleAction,
  type StoredRule,
  type TodayCandidate,
  type TodayMode,
  type TodayPlanItem,
  type TodayPlanV2,
  type TodaySurfaceProps,
} from './TodaySurface';
export { TodaySurface, TodaySurface as default } from './TodaySurface';
export { ExamTaperSection } from './ExamTaperToday';
export { ExamTaperCard, type ExamTaperCardData } from './ExamTaperCard';
export { WorryDumpPad } from './WorryDumpPad';

// IntakeSurface 仅类型再导出：组件本体由 main.tsx 懒加载，避免静态打入主 chunk。
export type {
  IntakeFeedEntry,
  IntakePurpose,
  IntakeStatus,
  IntakeSurfaceProps,
} from './IntakeSurface';

export { type ResumeBreadcrumbSnapshot } from './today-types';

export {
  BreathDot,
  Chip,
  Dot,
  InlineToggle,
  MediaPlaceholder,
  filterHumanEvidence,
  formatFeedTime,
  formatFileSize,
  isTechnicalIdentifier,
  type ChipTone,
} from './shared';
