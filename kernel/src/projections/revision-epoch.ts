import { queryRows } from '../db/insert.ts';
import type { ReadTransaction } from '../db/types.ts';
import type { Tick } from '../declarations/ids.ts';

type EpochHistoryRow = {
  fact_id: string; rev: number; kind: string; purpose: string[] | null; write_kind: string | null;
  revision_epoch: string | null; current_rev: number; access_epoch: string;
};

const samePurposes = (a: readonly string[] | null, b: readonly string[] | null) =>
  a !== null && b !== null && a.length === b.length && a.every((value, index) => value === b[index]);

// Legacy revisions predate revision_epoch. Only derive an epoch when the recorded
// purpose/retraction/restore transitions up to the nearest known anchor sum exactly to it.
// If the ledger has an unexplained epoch jump we keep the revision unproven (null) instead
// of borrowing the current fact access_epoch, so revoked/regranted history cannot revive.
export async function loadRevisionEpochs(tx: ReadTransaction, factIds: readonly string[]) {
  const result = new Map<string, Map<number, Tick | null>>();
  if (!factIds.length) return result;
  const rows = await queryRows<EpochHistoryRow>(tx,
    `SELECT r.fact_id,r.rev,r.kind,r.purpose,r.write_kind,r.revision_epoch::text,
       f.current_rev,f.access_epoch::text
     FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
     WHERE r.learner_id=$1 AND r.fact_id=ANY($2::text[]) ORDER BY r.fact_id,r.rev`,
    [tx.learner, [...new Set(factIds)]]);
  const chains = new Map<string, EpochHistoryRow[]>();
  for (const row of rows) {
    const chain = chains.get(row.fact_id) ?? [];
    chain.push(row);
    chains.set(row.fact_id, chain);
  }
  for (const [id, chain] of chains) {
    if (chain.some((row, index) => row.rev !== index + 1)) continue;
    const steps: { rev: number; known: string | null; inferred: bigint }[] = [];
    let inferred = 0n;
    for (const [index, row] of chain.entries()) {
      if (index > 0) {
        const prior = chain[index - 1]!;
        if (row.kind === 'retraction' || prior.kind === 'retraction' ||
            row.write_kind === 'restore' || row.write_kind === 'set_purpose' || row.write_kind === 'retract' ||
            !samePurposes(row.purpose, prior.purpose)) inferred += 1n;
      }
      const known = row.revision_epoch ?? (row.rev === row.current_rev ? row.access_epoch : null);
      steps.push({ rev: row.rev, known, inferred });
    }
    const epochs = new Map<number, Tick | null>();
    for (const [index, step] of steps.entries()) {
      let epoch = step.known;
      if (epoch === null) {
        const anchor = steps.slice(index + 1).find(entry => entry.known !== null);
        if (anchor && BigInt(anchor.known!) === anchor.inferred) epoch = step.inferred.toString();
      }
      epochs.set(step.rev, epoch as Tick | null);
    }
    result.set(id, epochs);
  }
  return result;
}
