import { canonicalJsonString, readFactRevHistory, readFactsWithRevs, type FactSnapshot, type ReadTransaction } from '@mangekyo/kernel';

const hasTeaching = (p: readonly string[]) => p.includes('teaching') || p.includes('all');
const sameJson = (left: unknown, right: unknown) =>
  canonicalJsonString(left, { omitUndefined: true }) === canonicalJsonString(right, { omitUndefined: true });

export async function listPinnedTeachingMetadata(tx: ReadTransaction, ids: readonly string[], revisions: readonly number[]) {
  type Row = { id: string; type: string; purpose: readonly string[]; epoch: string; rev: number; data: FactSnapshot['value'] };
  if (!ids.length) return { rows: [] as Row[] };
  const uniqueIds = [...new Set(ids)];
  const [facts, revs] = await Promise.all([
    readFactsWithRevs(tx, { ids: uniqueIds, includeTombstoned: true }),
    readFactRevHistory(tx, { factIds: uniqueIds, kind: 'value' }),
  ]);
  const factById = new Map(facts.filter(f => hasTeaching(f.purpose)).map(f => [f.id as string, f]));
  const revByKey = new Map(revs.map(r => [`${r.factId}:${r.rev}`, r]));
  const rows: Row[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    const f = factById.get(ids[i]!);
    const r = f ? revByKey.get(`${ids[i]!}:${revisions[i]!}`) : undefined;
    if (!f || !r) continue;
    const cur = revByKey.get(`${ids[i]!}:${f.currentRev}`);
    if (!hasTeaching(r.purpose) && !(cur && hasTeaching(cur.purpose) && sameJson(cur.data, r.data))) continue;
    rows.push({ id: f.id, type: f.type, purpose: f.purpose, epoch: f.accessEpoch, rev: r.rev, data: r.data as FactSnapshot['value'] });
  }
  return { rows };
}
