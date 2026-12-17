import type { Material } from '../workspace';
import type { Settings } from '../api.ts';
import type { InterferenceKind } from '../shared/interference.ts';

export type MasteryStatus = 'steady' | 'fading' | 'fragile' | 'unknown';
export type MasteryFilter = 'all' | 'steady' | 'needs-work' | 'unknown';

export type ConceptResource = {
  id: string; title: string; paperId?: string | undefined; factType?: string | undefined; targetSubmissionId?: string | undefined;
};

export type EvolutionRef = ConceptResource & {
  kind: 'textbook' | 'source' | 'question' | 'mistake';
  blockId?: string; rev?: number;
};
export type EvolutionStep = {
  kind: 'notation' | 'scope' | 'milestone'; month: string; text: string; refs: readonly EvolutionRef[];
};
export type ConceptEvolutionCompression = { mode: 'compact' } | {
  mode: 'compressed';
  idea: { text: string | null; canEditInPlace: boolean; target?: EvolutionRef };
  steps: readonly EvolutionStep[];
  active: readonly EvolutionRef[]; settled: readonly EvolutionRef[];
};

export type HomedFragment = {
  id: string; title: string; kind: string; capturedAt: string; excerpt: string; href: string; factType: string;
};
export type KnowledgeGraphNode = {
  recentHomedFragments?: { items: readonly HomedFragment[] };
  id: string;
  rev: number;
  title: string;
  kind: 'concept';
  evolution?: ConceptEvolutionCompression;
  mastery: {
    status: MasteryStatus;
    readonly crammingRisk?: boolean;
    readonly interferenceKind?: InterferenceKind;
    retrievability: number | null;
    independentCount: number;
    basisRefs: readonly unknown[];
    recentPaperReview?: { correct: number; incorrect: number; basisRefs: readonly unknown[] };
  };
  discipline: string;
  questions: readonly ConceptResource[];
  textbooks: readonly ConceptResource[];
  sources: readonly ConceptResource[];
  mistakes: readonly ConceptResource[];
};

export type KnowledgeGraphEdge = {
  id: string;
  rev: number;
  kind: string;
  from: string;
  to: string;
  status: 'verified' | 'accepted';
  basisRefs: readonly unknown[];
};

export type KnowledgeGraphPendingProposal = {
  id: string;
  kind: string;
  from: string;
  to: string;
  summary: string;
  basisRefs: readonly unknown[];
};

export type KnowledgeGraphResponse = {
  asOf: string;
  nodes: readonly KnowledgeGraphNode[];
  edges: readonly KnowledgeGraphEdge[];
  pendingProposals: readonly KnowledgeGraphPendingProposal[];
};

export type KnowledgeGraphViewProps = {
  data?: KnowledgeGraphResponse | null;
  materials?: readonly Material[] | undefined;
  initialMode?: 'graph' | 'list';
  loading?: boolean;
  error?: string | null;
  fetchOnMount?: boolean;
  settings?: Settings | null | undefined;
  onNavigate?: (href: string) => void;
  onCaptureMaterial?: () => void;
  onSelectQuestion?: (questionId: string) => void;
  onCiteToCompanion?: (node: KnowledgeGraphNode, context?: 'homed') => void;
  focusNodeId?: string | null | undefined;
};
