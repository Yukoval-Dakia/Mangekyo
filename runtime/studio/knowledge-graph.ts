import type { FactId, FactSnapshot, ReadContext, ReadTransaction, snapshotFactReaders } from '../../kernel/src/index.ts';
import type { SourceRefV1 } from '../../modules/activity/source-values.ts';
import type { KnowledgeEdge, KnowledgeEdgeKind } from '../../modules/content/knowledge-edge.ts';
import type { Traversed } from '../../modules/content/knowledge-traversal.ts';
import type { CheckNotionRead } from './notion.ts';
import { graphStudioEngine, type resolveSource, type SourceAccess } from './source-read.ts';

export type WorkspaceSource = NonNullable<Awaited<ReturnType<typeof resolveSource>>>;
export type GraphQuery = {
  conceptId: string; hops: number; direction: 'inbound' | 'outbound' | 'both';
  edgeKinds: readonly KnowledgeEdgeKind[]; conceptsOnly?: boolean;
};

export const createKnowledgeGraphAccess = (
  tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, use: string,
  check?: CheckNotionRead, preloadFollowing?: (ids: readonly FactId[]) => Promise<void>,
) => graphStudioEngine.createKnowledgeGraphAccess(tx, read, use, check, preloadFollowing);

export const scopedKnowledgeEdges = (tx: ReadTransaction, access: SourceAccess, facts: ReturnType<typeof snapshotFactReaders>) =>
  graphStudioEngine.scopedKnowledgeEdges(tx, access, facts);

export const readKnowledgeSources = (
  tx: ReadTransaction, edge: KnowledgeEdge, access: SourceAccess,
  reads?: Parameters<typeof graphStudioEngine.readKnowledgeSources>[3],
) => graphStudioEngine.readKnowledgeSources(tx, edge, access, reads);

export const openKnowledgeEdgeEvidence = (tx: ReadTransaction, input: string | SourceRefV1, access: SourceAccess) =>
  graphStudioEngine.openKnowledgeEdgeEvidence(tx, input, access);

export const openKnowledgeEdge = (
  tx: ReadTransaction, input: string | SourceRefV1, access: SourceAccess,
  reads?: Parameters<typeof graphStudioEngine.openKnowledgeEdge>[3],
) => graphStudioEngine.openKnowledgeEdge(tx, input, access, reads);

type OpenedEdgeValue = NonNullable<Awaited<ReturnType<typeof openKnowledgeEdge>>>['value'];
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
