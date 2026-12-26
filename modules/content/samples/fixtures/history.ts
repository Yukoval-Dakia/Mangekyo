import {
  FactNotFoundError, FactReadDeniedError, learnerId, stableId, type FactId, type FactSnapshot, type ReadContext,
  type Revision, type Tick,
} from '@mangekyo/kernel';

export const learner = learnerId('01KFS4AAA00000000000000000');
export type AssetRow = { type: string; value: unknown; purpose: readonly string[] };
const unused = async (): Promise<never> => { throw new Error('Unexpected non-fact read'); };

export function assetHistory(rows: Record<string, AssetRow | AssetRow[]>, epoch = 0, held?: FactId): ReadContext {
  if (held) rows = { ...rows, [stableId('memory-hold', held)]: {
    type: 'companion.memoryHold', value: { target: held, held: true }, purpose: ['storage'],
  } };
  async function fact<Value>(id: FactId, options: Parameters<ReadContext['fact']>[1]) {
    const history = rows[id];
    if (!history) throw new FactNotFoundError(id);
    const revisions = Array.isArray(history) ? history : [history];
    const rev = (options.mode === 'pinned' ? options.rev : revisions.length) as Revision;
    const row = revisions[rev - 1];
    if (!row) throw new FactNotFoundError(id);
    if (options.requirePurpose && !row.purpose.includes(options.requirePurpose) && !row.purpose.includes('all'))
      throw new FactReadDeniedError('purpose', 'denied');
    const ref = { learner, id, rev };
    return { ...row, ref, accessEpoch: String(epoch) as Tick } as FactSnapshot<Value>;
  }
  return { fact, slot: unused, range: unused };
}
