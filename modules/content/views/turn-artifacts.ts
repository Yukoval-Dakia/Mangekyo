import { listLiveFactRows, type ReadTransaction } from '@mangekyo/kernel';

export const listTurnArtifactIds = async (tx: ReadTransaction, session: string, turn: string) => {
  const rows = (await listLiveFactRows(tx, { types: ['content.mountedArtifact'], order: 'id' }))
    .filter(r => {
      const d = r.data as { sessionId?: unknown; turnId?: unknown } | null;
      return d?.sessionId === session && d?.turnId === turn;
    })
    .sort((a, b) => Number(BigInt(a.createdTick) - BigInt(b.createdTick)))
    .map(r => ({ id: r.id as string }));
  return { rows };
};
