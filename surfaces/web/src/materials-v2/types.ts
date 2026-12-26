import type { ReactNode } from 'react';
import type { ArchetypeClusterProjectionWire } from '@mangekyo/kernel';
import type { QuestionStructureWire } from '../iqdb.tsx';
import type { ErrorCluster } from '../recurring-error-strip';

export type MaterialsTabId = 'papers' | 'originals' | 'textbooks' | 'graph' | 'memorize';
export interface MaterialsTabMeta { readonly id: MaterialsTabId; readonly label: string; readonly description: string }
export type NormalizedMasteryState = 'steady' | 'due' | 'weak' | 'unknown';
export type BankQuestionStatus =
  | 'draft' | 'needs_verification' | 'waiting' | 'answer_conflict'
  | 'restricted' | 'stopped' | 'withdrawn' | 'release_ready';

export interface QuestionVersionRef { readonly id: string; readonly rev: number }
export interface PracticeHandle { readonly kind: 'activity'; readonly id: string; readonly rev: number; readonly [key: string]: unknown }

export interface RawBankQuestion {
  readonly sourceTeachingRequired?: boolean;
  readonly practiceReady?: boolean;
  readonly verificationStatus?: string;
  readonly sourceMaterialId?: string;
  readonly exposureCount?: number;
  readonly conceptIds?: readonly string[];
  readonly id: string;
  readonly rev: number;
  readonly title: string;
  readonly prompt: string;
  readonly status: BankQuestionStatus | string;
  readonly verificationSummary?: string;
  readonly mastery?: string;
  readonly state?: string;
  readonly sourceLabel?: string;
  readonly date?: string;
  readonly revoked?: boolean;
  readonly authorized?: boolean;
  readonly teachingAuthorized?: boolean;
  readonly compound?: { readonly key: string; readonly partCount: number; readonly practiceRefs?: readonly QuestionVersionRef[]; readonly readyCount?: number } | null;
  readonly structure?: QuestionStructureWire | null;
  readonly partOf?: { readonly id: string; readonly rev: number; readonly order: number } | null;
}

export interface RawQuestionCatalogResponse {
  readonly questions: readonly RawBankQuestion[];
  readonly archetypeFolding: ArchetypeClusterProjectionWire;
}

export interface RawMistakeEntry {
  readonly attemptId?: string;
  readonly conceptIds?: readonly string[];
  readonly paperId: string;
  readonly title: string;
  readonly questionId: string;
  readonly prompt: string;
  readonly recurringErrorCluster?: ErrorCluster;
  readonly answer: string;
  readonly expected: string;
  readonly explanation: string | null;
  readonly occurredAt?: string;
  readonly sourceRef?: QuestionVersionRef;
}

export interface NormalizedMasteryCounts {
  readonly steady: number;
  readonly due: number;
  readonly weak: number;
  readonly unknown: number;
  readonly unsteady: number;
}

export interface NormalizedBankQuestion {
  readonly sourceTeachingRequired?: boolean;
  readonly sourceMaterialId?: string;
  readonly rejected?: boolean;
  readonly exposureCount?: number;
  readonly key: string;
  readonly sourceRef: QuestionVersionRef;
  readonly title: string;
  readonly prompt: string;
  readonly status: BankQuestionStatus;
  readonly statusLabel: string;
  readonly verificationSummary?: string;
  readonly canPractice: boolean;
  readonly teachingAuthorized: boolean;
  readonly mastery?: NormalizedMasteryState;
  readonly sourceLabel?: string;
  readonly dateLabel?: string;
  readonly compound?: { readonly key: string; readonly partCount: number; readonly practiceRefs: readonly QuestionVersionRef[]; readonly readyCount: number };
  readonly structure?: QuestionStructureWire;
  readonly summary?: string;
}

export interface NormalizedMistakeItem {
  readonly conceptId?: string;
  readonly attemptId?: string;
  readonly key: string;
  readonly paperId: string;
  readonly questionId: string;
  readonly title: string;
  readonly prompt: string;
  readonly answer: string;
  readonly expected: string;
  readonly explanation: string | null;
  readonly occurredAt: string | null;
  readonly recurringCount: number | null;
  readonly recurringErrorCluster?: ErrorCluster;
  readonly sourceRef?: QuestionVersionRef;
  readonly retryHref: string;
}

export interface NormalizedArchetypeCluster {
  readonly key: string;
  readonly title: string;
  readonly originalCount: number;
  readonly counts: NormalizedMasteryCounts;
  readonly variationDimensions: readonly string[];
  readonly members: readonly { readonly id: string; readonly title: string; readonly mastery: NormalizedMasteryState; readonly sourceLabel: string }[];
}

export interface PracticeQuestionPayload {
  readonly kind: 'archetype-representative' | 'cluster-member' | 'bank-question' | 'bank-compound' | 'mistake-retry';
  readonly questionRefs?: readonly QuestionVersionRef[];
  readonly title: string;
  readonly prompt?: string;
  readonly archetypeTitle?: string;
  readonly mastery?: NormalizedMasteryState;
  readonly practice?: PracticeHandle;
  readonly sourceRef?: QuestionVersionRef;
  readonly paperId?: string;
  readonly questionId?: string;
  readonly anchorLabel?: string;
}

export interface CompanionCitationPayload {
  readonly kind: 'archetype' | 'question' | 'mistake';
  readonly title: string;
  readonly prompt?: string;
  readonly archetypeTitle?: string;
  readonly sourceLabel?: string;
  readonly mastery?: NormalizedMasteryState;
  readonly lastAnswer?: string;
  readonly expected?: string;
  readonly questionRef?: QuestionVersionRef;
  readonly paperId?: string;
}

export interface QuestionBankTabProps {
  readonly onPracticeQuestion?: (payload: PracticeQuestionPayload) => void | Promise<void>;
  readonly onCiteToCompanion?: (payload: CompanionCitationPayload) => void | Promise<void>;
  readonly onNavigate?: (href: string) => void;
  readonly headerAction?: ReactNode;
}

export interface MaterialsSurfaceProps {
  readonly activeTab?: MaterialsTabId;
  readonly defaultTab?: MaterialsTabId;
  readonly onTabChange?: (tab: MaterialsTabId) => void;
  readonly syncUrl?: boolean;
  readonly historyMode?: 'replace' | 'push';
  readonly title?: string;
  readonly subtitle?: string;
  readonly headerAction?: ReactNode;
  readonly theme?: 'light' | 'dark';
  readonly renderGraph?: () => ReactNode;
  readonly renderTextbooks?: () => ReactNode;
  readonly renderPapers?: () => ReactNode;
  readonly renderOriginals?: () => ReactNode;
  readonly renderMemorize?: () => ReactNode;
  readonly bankProps?: QuestionBankTabProps;
  readonly onCaptureMaterial?: () => void;
  readonly onNavigate?: (href: string) => void;
}
