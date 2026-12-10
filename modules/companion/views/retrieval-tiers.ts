/** Cold-eligible concepts: steady with at least two independent successes, untouched for 30 days, no error in 30 days. */
export function stableMasteryConcepts(
  mastery: ReadonlyMap<string, { readonly status: string; readonly independentCount: number }>,
  attempts: readonly { readonly conceptId: string; readonly occurredAt: string }[],
  at: Date,
): readonly string[] {
  const since = at.getTime() - 30 * 86_400_000;
  const recent = new Set(attempts.filter(attempt => Date.parse(attempt.occurredAt) >= since).map(attempt => attempt.conceptId));
  return [...mastery].filter(([id, view]) => view.status === 'steady' && view.independentCount >= 2 && !recent.has(id)).map(([id]) => id);
}
