// Fixed estimates for the serialized fixtures at the introduction of this gate.
const baselines: Readonly<Record<string, number>> = {
  'companion corrects without flattery': 712,
  'companion first hint stops': 73,
  'companion checks premature closure gently': 106,
  'first-turn JIT': 780,
  'quiet healthy state': 61,
  'exam gap': 86,
  'zero question inventory': 86,
  'forgetting crossing in 24h': 86,
  'high-confidence wrong answer': 105,
  'P1 capped at twenty percent': 82,
  'foreground defers P1': 81,
  'obsolete work cancelled': 72,
  'ambiguity escalates directly': 80,
  'directive matches exact goal and intent': 86,
  'green commits with undo token': 86,
  'yellow opens gardening proposal': 82,
  'red requires confirmation': 82,
  'one when_not candidate above 15% in 14d': 61,
  'only independent variant and transfer Lift verify': 61,
  'invalid_args': 96,
  'not_found': 92,
  'access_revoked': 92,
  'basis_stale': 181,
  'version_conflict': 189,
  'evidence_not_opened': 167,
  'limit_exceeded': 835,
  'mixed batch returns warnings': 230,
  'large result handle round-trip': 482,
  'parallel reads and ordered same-ref writes': 24,
};

export function tokenBaseline(name: string) {
  const baseline = baselines[name];
  if (baseline === undefined) throw new Error(`Golden token baseline missing for ${name}`);
  return baseline;
}
