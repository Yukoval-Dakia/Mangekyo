import { factId, listRevisionProvenance, readFactOrigin, type ReadTransaction, type Revision } from '@mangekyo/kernel';

export async function sourcesExistedAtTurnStart(tx: ReadTransaction, turn: string, refs: readonly { id: string; rev: number }[]) {
  if (!refs.length) return true;
  const [turnOrigin, prov] = await Promise.all([
    readFactOrigin(tx, factId(turn)),
    listRevisionProvenance(
      tx,
      refs.map(r => ({ id: factId(r.id), rev: r.rev as Revision })),
    ),
  ]);
  if (!turnOrigin || prov.length !== refs.length) return false;
  const turnTick = BigInt(turnOrigin.tick);
  return prov.every(p => BigInt(p.tick) <= turnTick);
}
