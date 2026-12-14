import { isRecord, readArray } from './safe-values.ts';

export type InterferenceKind = 'retrieval' | 'encoding';

export function interferenceReader(source: Record<string, unknown>) {
  const decay = isRecord(source.examDecay) ? source.examDecay : {};
  const calm = source.calmShieldActive === true || decay.calmShieldActive === true;
  const shielded = new Set(readArray(decay.nodes, node =>
    isRecord(node) && node.suppressedByCalmShield === true && typeof node.id === 'string' ? node.id : null));
  return (id: string, belief: Record<string, unknown>): { interferenceKind?: InterferenceKind } => {
    if (calm || shielded.has(id) || belief.suppressedByCalmShield === true || belief.beliefState !== 'observed') return {};
    const { interferenceKind } = belief;
    return interferenceKind === 'retrieval' || interferenceKind === 'encoding' ? { interferenceKind } : {};
  };
}
