import { readCommandsLog, type CommandReceipt, type FactId, type ReadTransaction } from '@mangekyo/kernel';

const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);

export async function findTextbookEditReceipt(tx: ReadTransaction, commandType: string, purpose: string, id: FactId, editSequence: string) {
  const cmds = await readCommandsLog(tx, { types: [commandType], states: ['done'], order: 'tick_asc' });
  const hit = cmds.find(c => {
    const ci = rec(typeof c.input === 'string' ? JSON.parse(c.input) : c.input);
    const inner = rec(ci?.input);
    return ci?.purpose === purpose && inner?.id === id && inner.clientEditSeq != null && String(inner.clientEditSeq) === editSequence;
  });
  return { rows: hit ? [{ id: hit.id, receipt: hit.receipt as CommandReceipt, input: hit.input }] : [] };
}
