import { listCompletedEffects, type FactId, type ReadTransaction } from '@mangekyo/kernel';

export type QuestionExposurePorts = {
  readonly learningPythonReadLabel: string;
  readonly questionNegativeRefs: (results: readonly string[]) => ReadonlySet<FactId> | undefined;
  readonly questionNegativeCurrent: (tx: ReadTransaction, id: FactId, turn: string, beforeReply: boolean) => Promise<boolean>;
};

export async function questionReceiptsCurrent(ports: QuestionExposurePorts, tx: ReadTransaction, turn: string, use: 'dispatch' | 'publish' | 'history') {
  const { rows } = await listCompletedEffects(tx,{ownerKind:'session',ownerId:turn,label:ports.learningPythonReadLabel});
  const sources = ports.questionNegativeRefs(rows.map(({result}) => result as string));
  if (!sources) return false;
  // Settlement verified the contemporaneous assertion. A later exposure
  // changes new reads, while the historical answer keeps its source authority.
  if (use === 'history') return true;
  for (const id of sources) {
    if (!await ports.questionNegativeCurrent(tx,id,turn,use === 'dispatch')) return false;
  }
  return true;
}
