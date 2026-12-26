import {
  readCommandsLog,
  readCurrentFactValues,
  readFactCommandBirth,
  readFactRevHistory,
  revisionsOnlyChangeGrants,
  type FactId,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel';

export const birthOf = (tx: ReadTransaction, id: FactId, factType: string, commandTypes: readonly string[], author?: string) =>
  readFactCommandBirth(tx, id, { rev: 1, factType, commandTypes, ...(author ? { author } : {}) });

/** 同一快照内批读首版，完成态命令、类型和作者约束与 birthOf 一致。 */
export async function readBirths(
  tx: ReadTransaction, ids: readonly FactId[], type: string, command: string, author?: string,
) {
  const rows = await readFactRevHistory(tx, { factIds: ids, types: [type], rev: 1, ...(author && { author }) });
  const commands = new Map((await readCommandsLog(tx, {
    ids: rows.map(r => r.commandId), types: [command], states: ['done'],
  })).map(c => [c.id, c.input]));
  return new Map(rows.flatMap(row => {
    if (!commands.has(row.commandId)) return [];
    const raw = commands.get(row.commandId);
    const commandInput: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return [[row.factId, { tick: row.tick, data: row.data, author: row.author, commandInput }] as const];
  }));
}

export async function readRevisionData(
  tx: ReadTransaction,
  id: FactId,
  rev: Revision,
  currentRev: number,
  retractedRev: number | null,
  currentData?: unknown,
): Promise<unknown> {
  const current = async () => (currentData !== undefined ? currentData : (await readCurrentFactValues(tx, [id]))[0]?.value);
  if (rev === currentRev) return current();
  const fromCmd = (await readFactCommandBirth(tx, id, { rev }))?.data;
  if (fromCmd !== undefined) return fromCmd;
  return retractedRev === null && (await revisionsOnlyChangeGrants(tx, id, rev, currentRev as Revision)) ? current() : undefined;
}
