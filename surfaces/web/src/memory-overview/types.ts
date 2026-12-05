import type { ReactNode } from 'react';
import type { Settings } from '../api';

export type {
  PriorityConceptSummary,
  TopErrorStageSummary,
  WeaknessAndErrorSummaryView,
  WeaknessEvidenceRef,
  WeaknessNextAction,
} from '../../../../modules/learner/weakness-error-summary';

import type { WeaknessAndErrorSummaryView } from '../../../../modules/learner/weakness-error-summary';

/** One HTTP write action offered by the backend for a memory item. */
export type MemoryActionSpec = {
  method: 'POST';
  path: string;
  body: Record<string, unknown>;
};

export type MemoryItemActions = {
  correct?: MemoryActionSpec;
  forget?: MemoryActionSpec;
  undo?: MemoryActionSpec;
  toggleSticky?: MemoryActionSpec;
  masteredMute?: MemoryActionSpec;
};

export type MemoryBasisEntry =
  | { kind: 'turn-quote'; id: string; rev: number; accessEpoch: string; excerpt: string; start: number }
  | { kind: 'scope-object'; id: string; rev: number; accessEpoch: string; type?: string }
  | {
      kind: 'activity-citation';
      id: string;
      rev: number;
      accessEpoch: string;
      anchor: string;
      direction: 'support' | 'contradict' | 'unresolved';
      excerpt: string;
    }
  | { kind: 'learner-declaration'; id: string; rev: number; accessEpoch: string };

export type MemoryOverviewItem = {
  id: string;
  rev: number;
  accessEpoch: string;
  factType: string;
  category: 'preference' | 'claim' | 'state' | 'refusal';
  text: string;
  recordedTick: string;
  basis: readonly MemoryBasisEntry[];
  actions: MemoryItemActions;
};

export type MemoryHypothesisItem = {
  id: string;
  rev: number;
  accessEpoch: string;
  factType: string;
  kind: string;
  status: string;
  text: string;
  sticky?: boolean;
  conclusionTier?: 'explicit' | 'deductive' | 'inductive' | 'contradiction';
  cognitiveState?: string;
  provenanceLabel?: string;
  sourceIds?: readonly string[];
  review: 'supported' | 'contradicted' | 'unresolved' | 'unknown';
  basis: readonly MemoryBasisEntry[];
  actions: MemoryItemActions;
};

export type GlassBoxRuleItem = MemoryOverviewItem & {
  provenanceLabel: string;
  remainingTtlMs: number | null;
};

export type GlassBoxPlaybookItem = {
  id: string;
  rev: number;
  strategyId: string;
  steps: readonly string[];
  counterexamples: readonly string[];
  status: 'verified' | 'anti_pattern' | 'candidate';
  rationale: string;
  provenanceLabel: string;
  conclusionTier: 'explicit' | 'deductive' | 'inductive' | 'contradiction';
  held: boolean;
};

export type GlassBoxLanes = {
  rules: readonly GlassBoxRuleItem[];
  growth: readonly MemoryHypothesisItem[];
  playbooks: readonly GlassBoxPlaybookItem[];
};

export type CalibrationRecord = {
  key: string;
  status: 'confirmed' | 'missed' | string;
  conceptId: string | null;
  occurredAt: string;
};

export type CalibrationSummary = {
  status: 'available' | 'unknown';
  totalReconciliations: number;
  confirmed: number;
  missed: number;
  recent: readonly CalibrationRecord[];
};

/** Compressed keypoint exactly as the companion injection brief carries it. */
export type NetworkKeypoint = {
  lane: 'hard' | 'soft';
  topic: 'goal' | 'preference' | 'refusal' | 'misconception' | 'mastery' | 'confusion' | 'attempt' | 'context';
  text: string;
  state: string;
  why: string;
  path?: readonly string[];
  sourceRefs: readonly { id: string; rev: number }[];
  factRef?: { id: string; rev: number };
  truncated: boolean;
};

export type NetworkThread = {
  conceptId: string;
  title: string;
  status: 'fragile' | 'shaky' | 'steady' | 'unknown';
  statusText: string;
  companionHref?: string;
  history?: readonly string[];
  studyMarks?: readonly { text: string; href: string }[];
  attempts: readonly {
    ordinal: number;
    verdict: 'correct' | 'incorrect' | 'partial' | 'unknown';
    occurredAt: string | null;
    errorStage?: string;
    href?: string;
  }[];
  misconceptions: readonly {
    id: string; summary: string; status: string; supportCount: number; contradictCount: number; held: boolean; href?: string;
  }[];
  neighbors: readonly { id: string; title: string; relation: string; direction: 'in' | 'out'; href?: string }[];
  evidenceHrefs: readonly string[];
  memoryRef?: { id: string; rev: number };
};

export type NetworkDirective = {
  id: string;
  rev: number;
  accessEpoch: string;
  kind: 'goal' | 'preference' | 'refusal';
  text: string;
  held: boolean;
  correct?: MemoryActionSpec;
  forget?: MemoryActionSpec;
};

export type NetworkUnknown = {
  conceptId: string;
  title: string;
  reason: string;
};

export type MemoryNetworkView = {
  heldIds: readonly string[];
  keypoints: readonly NetworkKeypoint[];
  keypointOmissions: readonly { cause: string; count: number }[];
  graph: { nodeCount: number; edgeCount: number; capped: boolean };
  threads: readonly NetworkThread[];
  /** Manageable memory entries with their write actions, exactly as the server projects them. */
  manageActions: readonly {
    id: string;
    rev: number;
    accessEpoch: string;
    factType: string;
    kind?: string;
    category?: string;
    text: string;
    recordedTick: string;
    actions: MemoryItemActions;
  }[];
  directives: {
    goal: { text: string; witnessId: string } | null;
    items: readonly NetworkDirective[];
  };
  unknowns: { count: number; items: readonly NetworkUnknown[] };
  recentActivity: { corrections: number; forgotten: number };
};

export type MemoryOverviewResponse = {
  asOf: string;
  categories: {
    preference: readonly MemoryOverviewItem[];
    claim: readonly MemoryOverviewItem[];
    state: readonly MemoryOverviewItem[];
    refusal: readonly MemoryOverviewItem[];
  };
  stickyDirectives: readonly MemoryOverviewItem[];
  hypotheses: readonly MemoryHypothesisItem[];
  lanes?: GlassBoxLanes | undefined;
  calibration: CalibrationSummary;
  weaknessSummary?: WeaknessAndErrorSummaryView | undefined;
  memoryNetwork?: MemoryNetworkView | undefined;
  gardening?: GardeningHealth | undefined;
};

export type GardeningRecentItem = {
  actionId: string; undoToken: string; title: string; recordedAt: string; undone: boolean; canUndo: boolean;
};
export type GardeningHealth = {
  hotCount: number; weeklyCount: number; pendingConflicts: number; recent: readonly GardeningRecentItem[];
};

export type MemoryActionKind = 'correct' | 'forget' | 'undo' | 'hold' | 'unhold';

export type MemoryOverviewState =
  | { status: 'loading' }
  | { status: 'ready'; data: MemoryOverviewResponse }
  | { status: 'error'; message: string; code: 'not-found' | 'network' | 'parse' };

export type MemoryOverviewPanelProps = {
  fetchJson?: (path: string) => Promise<MemoryOverviewResponse>;
  initialOverview?: MemoryOverviewResponse;
  hideHeading?: boolean;
  /** Model settings used when a weakness action starts a classroom. */
  settings?: Settings | undefined;
  /** SPA navigation; falls back to location.assign when absent. */
  onNavigate?: ((href: string) => void) | undefined;
  /** Optional slot rendered above the content (e.g. extra controls). */
  renderHeaderExtra?: (() => ReactNode) | undefined;
};
