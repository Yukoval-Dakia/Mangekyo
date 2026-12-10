import { listLiveFactRows, readCommandsLog, readFactCommandBirth, type CommandReceipt, type ReadTransaction } from '@mangekyo/kernel';

export async function listArtifactActionReceipts(tx: ReadTransaction, mountId: string, through: number | null) {
  const live = (await listLiveFactRows(tx, { types: ['activity.artifactAction'] }))
    .filter(r => {
      const d = r.data as { mountId?: unknown; stateRev?: unknown } | null;
      return d?.mountId === mountId && (through === null || BigInt(String(d.stateRev ?? 0)) <= BigInt(through));
    })
    .sort((a, b) => {
      const diff = BigInt(a.createdTick) - BigInt(b.createdTick);
      return diff === 0n ? 0 : diff < 0n ? -1 : 1;
    });
  const rows = await Promise.all(
    live.map(async r => {
      const birth = await readFactCommandBirth(tx, r.id, { rev: r.currentRev });
      const [cmd] = birth ? await readCommandsLog(tx, { ids: [birth.commandId] }) : [];
      return { id: r.id as string, receipt: (cmd?.receipt ?? null) as CommandReceipt | null };
    }),
  );
  return { rows };
}
