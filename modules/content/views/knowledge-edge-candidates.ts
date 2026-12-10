import { listLiveFactRows, type ReadTransaction } from '@mangekyo/kernel';

export const listKnowledgeEdgeCandidateIds = async (
  tx: ReadTransaction,
  edgeType: string,
  purpose: string,
  kinds: readonly string[],
  endpointsJson: string,
  direction: string,
  conceptsOnly: boolean,
) => {
  const endpoints = JSON.parse(endpointsJson) as readonly { id: string; rev: number }[];
  const epSet = new Set(endpoints.map(e => `${e.id}:${e.rev}`));
  const kindSet = kinds.length ? new Set(kinds) : undefined;
  const rows = (await listLiveFactRows(tx, { types: [edgeType], purpose, order: 'id' }))
    .filter(r => {
      const d = r.data as {
        kind?: string;
        from?: { kind?: string; sourceUse?: { id?: string; rev?: number } };
        to?: { kind?: string; sourceUse?: { id?: string; rev?: number } };
      } | null;
      if (!d || (kindSet && (!d.kind || !kindSet.has(d.kind)))) return false;
      if (conceptsOnly && (d.from?.kind !== 'concept' || d.to?.kind !== 'concept')) return false;
      const matchFrom = direction !== 'inbound' && epSet.has(`${d.from?.sourceUse?.id}:${d.from?.sourceUse?.rev}`);
      const matchTo = direction !== 'outbound' && epSet.has(`${d.to?.sourceUse?.id}:${d.to?.sourceUse?.rev}`);
      return matchFrom || matchTo;
    })
    .map(r => ({ id: r.id as string }));
  return { rows };
};
