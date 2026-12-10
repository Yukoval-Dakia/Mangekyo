import { type BusWitness, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import { allowsPurpose } from './validation.ts';

export async function reopenControlledHelpBasis(
  read: { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> }, learner: BusWitness['learner'], basis: readonly BusWitness[], teachingPurpose?: string,
) {
  for (const { id, rev, mode, type, accessEpoch, learner: owner } of basis) {
    if (owner !== learner) return false;
    const witness = await read.fact(id, mode === 'following' ? { mode } : { mode, rev });
    if (witness.type !== type || witness.ref.learner !== owner || witness.ref.rev !== rev || witness.accessEpoch !== accessEpoch) return false;
    if (teachingPurpose && (!allowsPurpose(witness.purpose, teachingPurpose) || (mode === 'pinned' && !allowsPurpose((await read.fact(id, { mode: 'following' })).purpose, teachingPurpose)))) return false;
  }
  return true;
}
