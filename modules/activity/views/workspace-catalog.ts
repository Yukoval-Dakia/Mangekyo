import { readFactsWithRevs, readFactOrigin, searchFactsLexical, type FactId, type ReadTransaction } from '@mangekyo/kernel';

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

export async function readWorkspaceAccessRow(tx: ReadTransaction, id: FactId): Promise<WorkspaceAccessRow | null> {
  const [[row], origin] = await Promise.all([readFactsWithRevs(tx, { ids: [id] }), readFactOrigin(tx, id)]);
  if (!row || !origin) return null;
  return { id, type: row.type, rev: row.currentRev, purpose: row.purpose, createdTick: row.createdTick, author: origin.author };
}
