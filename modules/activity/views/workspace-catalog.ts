import {
  listRevisionProvenance, readFactsWithRevs, searchFactsLexical, type FactId, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';

export class WorkspaceInputError extends Error {
  readonly toolCode: 'invalid_args' | 'basis_stale';
  constructor(message: string, code: WorkspaceInputError['toolCode'] = 'invalid_args') {
    super(message);
    this.toolCode = code;
  }
}
export const workspaceEntryKinds = ['question', 'page', 'concept', 'relation', 'observation', 'annotation'] as const;
export const workspaceTagLimit = 64;

export type WorkspaceAccessRow = Pick<Awaited<ReturnType<typeof searchFactsLexical>>['rows'][number],
  'id' | 'type' | 'rev' | 'purpose' | 'createdTick' | 'author'>;
export type WorkspaceAccessCatalog = {
  readonly types: readonly string[];
  readonly studyRecordType: string;
  readonly syntheticRecords: readonly string[];
  readonly workspaceEntryType: string;
  readonly assetType: string;
  readonly kind: string | null | undefined;
  readonly query: string | null | undefined;
  readonly cursor: { tick: string; id: string } | null | undefined;
  readonly limit: number;
};

export async function workspaceAccessCatalog(tx: ReadTransaction, criteria: WorkspaceAccessCatalog) {
  const { types, studyRecordType, syntheticRecords, workspaceEntryType, assetType, kind, query, cursor, limit } = criteria;
  return searchFactsLexical(tx, {
    types,
    excludeTypeIds: { type: studyRecordType, ids: syntheticRecords },
    ...(kind ? { kindFilter: { types: [workspaceEntryType, assetType], kind } } : {}),
    ...(query ? { query } : {}),
    ...(cursor ? { cursor } : {}),
    includeOriginAuthor: true,
    order: 'created_desc',
    limit: limit + 1,
  });
}

export async function readWorkspaceAccessRows(tx: ReadTransaction, ids: readonly FactId[]) {
  const result = new Map<string, WorkspaceAccessRow>();
  if (!ids.length) return result;
  const [rows, origins] = await Promise.all([
    readFactsWithRevs(tx, { ids }),
    listRevisionProvenance(tx, ids.map(id => ({ id, rev: 1 as Revision }))),
  ]);
  const authors = new Map(origins.map(row => [row.id, row.author]));
  for (const { id, type, currentRev: rev, purpose, createdTick } of rows) {
    const author = authors.get(id);
    if (author !== undefined) result.set(id, { id, type, rev, purpose, createdTick, author });
  }
  return result;
}

export async function readWorkspaceAccessRow(tx: ReadTransaction, id: FactId): Promise<WorkspaceAccessRow | null> {
  return (await readWorkspaceAccessRows(tx, [id])).get(id) ?? null;
}
