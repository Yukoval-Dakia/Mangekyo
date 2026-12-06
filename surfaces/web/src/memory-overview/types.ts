import type { ReactNode } from 'react';
import type { Settings } from '../api';

export type MemoryActionSpec = { method: 'POST'; path: string; body: Record<string, unknown> };

export type MemoryItemActions = {
  correct?: MemoryActionSpec;
  forget?: MemoryActionSpec;
  undo?: MemoryActionSpec;
  toggleSticky?: MemoryActionSpec;
  masteredMute?: MemoryActionSpec;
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

export type CalibrationSummary = {
  status: 'available' | 'unknown';
  totalReconciliations: number;
  confirmed: number;
  missed: number;
  recent: readonly { key: string; status: string; conceptId: string | null; occurredAt: string }[];
};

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
  companionHref?: string | undefined;
  history?: readonly string[];
  studyMarks?: readonly { text: string; href: string }[];
  attempts: readonly {
    ordinal: number;
    verdict: 'correct' | 'incorrect' | 'partial' | 'unknown';
    occurredAt: string | null;
    errorStage?: string;
    href?: string | undefined;
  }[];
  misconceptions: readonly {
    id: string; summary: string; status: string; supportCount: number; contradictCount: number; held: boolean; href?: string | undefined;
  }[];
  neighbors: readonly { id: string; title: string; relation: string; direction: 'in' | 'out'; href?: string | undefined }[];
  evidenceHrefs: readonly string[];
};

export type NetworkDirective = {
  id: string;
  rev: number;
  accessEpoch: string;
  kind: 'goal' | 'preference' | 'refusal';
  text: string;
  held: boolean;
  correct?: MemoryActionSpec | undefined;
  forget?: MemoryActionSpec | undefined;
};

export type MemoryNetworkView = {
  heldIds: readonly string[];
  keypoints: readonly NetworkKeypoint[];
  keypointOmissions: readonly { cause: string; count: number }[];
  graph: { nodeCount: number; edgeCount: number; capped: boolean };
  threads: readonly NetworkThread[];
  manageActions: readonly { id: string; actions: MemoryItemActions }[];
  directives: {
    goal: { text: string; witnessId: string } | null;
    items: readonly NetworkDirective[];
  };
  unknowns: { count: number; items: readonly { conceptId: string; title: string; reason: string }[] };
  recentActivity: { corrections: number; forgotten: number };
};

export type GardeningRecentItem = {
  actionId: string; undoToken: string; title: string; recordedAt: string; undone: boolean; canUndo: boolean;
};

export type GardeningHealth = {
  hotCount: number; weeklyCount: number; pendingConflicts: number; recent: readonly GardeningRecentItem[];
};

export type MemoryOverviewResponse = {
  asOf: string;
  lanes?: { rules: readonly unknown[]; playbooks: readonly GlassBoxPlaybookItem[] } | undefined;
  calibration: CalibrationSummary;
  memoryNetwork?: MemoryNetworkView | undefined;
  gardening?: GardeningHealth | undefined;
};

export type MemoryOverviewState =
  | { status: 'loading' }
  | { status: 'ready'; data: MemoryOverviewResponse }
  | { status: 'error'; message: string; code: 'not-found' | 'network' | 'parse' };

export type MemoryOverviewPanelProps = {
  fetchJson?: (path: string) => Promise<MemoryOverviewResponse>;
  initialOverview?: MemoryOverviewResponse;
  hideHeading?: boolean;
  settings?: Settings | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  renderHeaderExtra?: (() => ReactNode) | undefined;
};
