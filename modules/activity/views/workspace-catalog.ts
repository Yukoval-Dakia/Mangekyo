import { listFactsStatus, listLiveFactRows, readFactOrigin, searchFactsLexical, type FactId, type ReadTransaction } from '@mangekyo/kernel';

export type WorkspaceAccessRow = {
  id: string;
  type: string;
  current_rev: number;
  purpose: readonly string[];
  created_tick: string;
  author: string;
};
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
  const { rows, trigramUnavailable } = await searchFactsLexical(tx, {
    types,
    excludeTypeIds: { type: studyRecordType, ids: syntheticRecords },
    ...(kind ? { kindFilter: { types: [workspaceEntryType, assetType], kind } } : {}),
    ...(query ? { query } : {}),
    ...(cursor ? { cursor } : {}),
    includeOriginAuthor: true,
    order: 'created_desc',
    limit: limit + 1,
  });
  return {
    trigramUnavailable,
    rows: rows.map(r => ({
      id: r.id,
      type: r.type,
      current_rev: r.rev,
      purpose: r.purpose,
      created_tick: r.createdTick,
      author: r.author ?? '',
    })) as WorkspaceAccessRow[],
  };
}

export async function readWorkspaceAccessRow(tx: ReadTransaction, id: FactId) {
  const [status] = await listFactsStatus(tx, [id]);
  if (!status || status.retractedRev !== null) return { rows: [] as WorkspaceAccessRow[] };
  const [live, origin] = await Promise.all([listLiveFactRows(tx, { types: [status.type] }), readFactOrigin(tx, id)]);
  const row = live.find(r => r.id === id);
  if (!row || !origin) return { rows: [] as WorkspaceAccessRow[] };
  return {
    rows: [
      {
        id: row.id,
        type: row.type,
        current_rev: row.currentRev,
        purpose: row.purpose,
        created_tick: row.createdTick,
        author: origin.author,
      },
    ],
  };
}
