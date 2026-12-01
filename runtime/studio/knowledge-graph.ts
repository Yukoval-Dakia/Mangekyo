import type { FactSnapshot, ReadTransaction } from '../../kernel/src/index.ts';
import type { SourceRefV1 } from '../../modules/activity/source-values.ts';
import type { KnowledgeEdgeKind } from '../../modules/content/knowledge-edge.ts';
import type { Traversed } from '../../modules/content/knowledge-traversal.ts';
import { graphStudioEngine, type resolveSource, type SourceAccess } from './source-read.ts';
export {
  createKnowledgeGraphAccess, scopedKnowledgeEdges, readKnowledgeSources, openKnowledgeEdgeEvidence, openKnowledgeEdge,
} from './source-read.ts';

export type WorkspaceSource = NonNullable<Awaited<ReturnType<typeof resolveSource>>>;
export type GraphQuery = {
  conceptId: string; hops: number; direction: 'inbound' | 'outbound' | 'both';
  edgeKinds: readonly KnowledgeEdgeKind[]; conceptsOnly?: boolean;
};

type OpenedEdgeValue = NonNullable<Awaited<ReturnType<typeof graphStudioEngine.openKnowledgeEdge>>>['value'];
export type EdgeHit = Traversed<OpenedEdgeValue>;

export function readKnowledgeGraph<Result>(
  tx: ReadTransaction, query: GraphQuery, access: SourceAccess,
  select: (source: WorkspaceSource, fact: FactSnapshot, hop: number) => Result | undefined,
  fits?: (edge: EdgeHit, node: Result) => boolean,
) {
  return graphStudioEngine.readKnowledgeGraph(tx, query, access, select as never, fits as never) as Promise<
    { conceptRef: SourceRefV1; results: Result[]; edges: EdgeHit[]; truncated: boolean } | undefined
  >;
}
