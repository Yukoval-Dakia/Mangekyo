import type { ResolvedWorkspaceSource } from './source-read.ts';
export {
  createKnowledgeGraphAccess,
  openKnowledgeEdge,
  openKnowledgeEdgeEvidence,
  readKnowledgeGraph,
  readKnowledgeSources,
  scopedKnowledgeEdges,
  type EdgeHit,
  type GraphQuery,
} from './source-read.ts';

export type WorkspaceSource = ResolvedWorkspaceSource;
