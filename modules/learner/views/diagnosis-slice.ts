import type { FactId, Manifest, Revision } from '@mangekyo/kernel';
import type { ConceptForecastSignal } from './knowledge-mastery.ts';
import type { PreSubmitPitfall, PreSubmitPitfallInput } from './pre-submit-pitfalls.ts';
import { ULID_RE } from './mastery.ts';

export const ulidCursorPattern = ULID_RE;

type PracticeEvent = {
  readonly submission: { readonly id: FactId; readonly rev: Revision };
  readonly itemId?: string;
  readonly occurredAt: string;
  readonly recordedTick: string;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly exposure: 'independent' | 'exposed' | 'unknown';
  readonly evidenceKind?: 'attempt' | 'correction';
  readonly helpLevel?: string;
};

const eventTime = (event: PracticeEvent) => Date.parse(event.occurredAt);
const byTime = (a: PracticeEvent, b: PracticeEvent) => {
  const delta = eventTime(a) - eventTime(b);
  if (delta) return delta;
  const ticks = BigInt(a.recordedTick) - BigInt(b.recordedTick);
  if (ticks) return ticks < 0n ? -1 : 1;
  return a.submission.id.localeCompare(b.submission.id) || (a.itemId ?? '').localeCompare(b.itemId ?? '');
};

export function independentObservation(row: PracticeEvent) {
  return row.exposure === 'independent' && (!row.helpLevel || row.helpLevel === 'independent') &&
    row.evidenceKind !== 'correction' && row.outcome !== 'unknown';
}

// Keep contradictory work in view even after a run of similar recent answers.
// Ticks are for stable presentation only. Simultaneous answers are a single observation window.
export function selectPracticeContrasts<T extends PracticeEvent>(
  candidates: readonly T[], asOf: string, anchor?: string,
) {
  const ceiling = Date.parse(asOf);
  const seen = new Set<string>();
  const rows = candidates.filter(row => eventTime(row) <= ceiling).sort(byTime).reverse().filter(row => {
    const key = JSON.stringify([row.submission.id, row.submission.rev, row.itemId]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const independent = rows.filter(independentObservation);
  const latest = independent[0];
  const keep = new Set<T>();
  const add = (row?: T) => { if (row && keep.size < 6) keep.add(row); };
  add(rows.find(row => row.submission.id === anchor));
  add(latest);
  if (latest) {
    const different = independent.filter(row => row.outcome !== latest.outcome);
    add(different.find(row => eventTime(row) === eventTime(latest)));
    add(different.find(row => eventTime(row) < eventTime(latest)));
  }
  const previous = latest && independent.find(row => eventTime(row) < eventTime(latest));
  add(previous);
  if (previous) add(independent.find(row => eventTime(row) === eventTime(previous) && row.outcome !== previous.outcome));
  add(rows[0]);
  add(rows.find(row => row.evidenceKind === 'correction'));
  add(rows.find(row => row.exposure === 'exposed' && row.evidenceKind !== 'correction'));
  add(independent.at(-1));
  for (const row of rows) add(row);
  return { selected: [...keep].sort(byTime), truncated: keep.size < rows.length, eligible: rows };
}

// The requester chooses the comparison. Work on the deduplicated, as-of
// window and keep simultaneous attempts together. Ticks are not dates.
export function compareIndependentMoments<T extends PracticeEvent>(
  eligible: readonly T[], contrast: 'latest' | 'previous' | 'same' | 'opposite', minDays = 0,
) {
  const independent = eligible.filter(independentObservation).sort(byTime);
  const moments = Map.groupBy(independent, eventTime);
  const latest = independent.at(-1);
  if (!latest) return { status: 'no_independent' as const, rows: [] };
  const now = eventTime(latest);
  const current = moments.get(now)!;
  if (contrast === 'latest') return { status: 'latest' as const, rows: current };
  const outcomes = new Set(current.map(row => row.outcome));
  if (contrast !== 'previous' && (outcomes.size !== 1 || (contrast === 'opposite' && outcomes.has('partial')))) {
    return { status: 'ambiguous_anchor' as const, rows: current };
  }
  const matches = (row: T) => {
    if (contrast === 'previous') return true;
    if (contrast === 'same') return row.outcome === latest.outcome;
    return row.outcome === (latest.outcome === 'correct' ? 'incorrect' : 'correct');
  };
  for (const [at, group] of [...moments].reverse()) {
    if (at >= now || now - at < minDays * 86_400_000) continue;
    const earlier = group.filter(matches);
    if (earlier.length) return { status: 'paired' as const, rows: earlier.concat(current) };
  }
  return { status: 'no_earlier_match' as const, rows: current };
}

export function describePracticeContrasts(rows: readonly PracticeEvent[]) {
  const independent = rows.filter(independentObservation).sort(byTime);
  const windows = [...Map.groupBy(independent, eventTime)].map(([time, group]) => ({
    time, outcomes: [...new Set(group.map(row => row.outcome))].sort(),
  }));
  const latest = windows.at(-1);
  return {
    independentItems: independent.length,
    independentMoments: windows.length,
    latestOutcomes: latest?.outcomes ?? [],
    ...(latest && windows.length > 1 && {
      elapsedMinutes: Math.floor((latest.time - windows[0]!.time) / 60_000),
      previousOutcomes: windows.at(-2)!.outcomes,
    }),
    mixedAtSameTime: windows.some(w => w.outcomes.length > 1),
    differingOutcomes: new Set(independent.map(row => row.outcome)).size > 1,
  };
}

export function indexLinksByQuestionRev<T extends { readonly questionId: string; readonly questionRev: Revision }>(
  links: readonly T[],
): Map<string, Map<Revision, T[]>> {
  const byQuestion = Map.groupBy(links, link => link.questionId);
  return new Map([...byQuestion].map(([id, rows]) => [id, Map.groupBy(rows, link => link.questionRev)]));
}

export function projectDiagnosisConceptHistory<T extends PracticeEvent & { readonly conceptId: FactId }>(
  conceptIds: readonly FactId[], titles: ReadonlyMap<FactId, string>, attempts: readonly T[],
) {
  if (!attempts.length) return { state: 'unknown' as const, reason: 'no-attempt-history' as const, conceptIds: [...conceptIds] };
  const byConcept = Map.groupBy(attempts, row => row.conceptId);
  const recent = (rows: readonly T[]) => [...rows].sort(byTime).reverse().slice(0, 3);
  return {
    state: 'observed' as const,
    concepts: conceptIds.filter(id => byConcept.has(id)).map(id => ({
      conceptId: id, title: titles.get(id),
      recentAttempts: recent(byConcept.get(id)!).map(r => ({
        submissionId: r.submission.id, rev: r.submission.rev, occurredAt: r.occurredAt, outcome: r.outcome, exposure: r.exposure,
        itemId: r.itemId, evidenceKind: r.evidenceKind ?? 'attempt', helpLevel: r.helpLevel,
      })),
    })),
  };
}

export function filterValidDiagnosisSignals(signals: readonly ConceptForecastSignal[], titles: ReadonlyMap<FactId, string>): ConceptForecastSignal[] {
  return signals.filter(s => Number.isFinite(s.probability) && s.probability >= 0 && s.probability <= 1 &&
    (s.crossingAt === undefined || Number.isFinite(Date.parse(s.crossingAt))) && titles.has(s.conceptId));
}

export function projectDiagnosisRetention(conceptIds: readonly FactId[], titles: ReadonlyMap<FactId, string>, signals: readonly ConceptForecastSignal[]) {
  const latest = new Map<FactId, ConceptForecastSignal>();
  for (const signal of signals) {
    const existing = latest.get(signal.conceptId);
    if (!existing || BigInt(signal.effectiveTick) > BigInt(existing.effectiveTick)) latest.set(signal.conceptId, signal);
  }
  const concepts = [...latest.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, s]) => ({
    conceptId: id, title: titles.get(id), probability: s.probability,
    ...(s.crossingAt ? { crossingAt: s.crossingAt } : {}), observedThrough: s.observedThrough,
  }));
  return concepts.length
    ? { state: 'observed' as const, concepts }
    : { state: 'unknown' as const, reason: 'no-retention-forecast' as const, conceptIds: [...conceptIds] };
}

export function projectDiagnosisMastery<TStatus extends string>(
  conceptIds: readonly FactId[],
  concepts: readonly { readonly conceptId: FactId; readonly title: string | undefined; readonly status: TStatus; readonly retrievability: number | null; readonly independentCount: number }[],
) {
  return concepts.some(({ status }) => status !== 'unknown')
    ? { state: 'observed' as const, concepts: [...concepts] }
    : { state: 'unknown' as const, reason: 'no-independent-evidence' as const, conceptIds: [...conceptIds] };
}

type PitfallRule = PreSubmitPitfallInput['rules'][number];
export function assemblePreSubmitRule(
  candidate: Omit<Extract<PitfallRule, { readonly kind: 'sticky' }>, 'ref' | 'basis'> | Omit<Exclude<PitfallRule, { readonly kind: 'sticky' }>, 'ref' | 'basis'>,
  ref: PitfallRule['ref'], basis: PitfallRule['basis'],
): PitfallRule {
  return candidate.kind === 'sticky'
    ? { kind: 'sticky', ref, errorStage: candidate.errorStage, conceptIds: candidate.conceptIds, basis }
    : { kind: candidate.kind, stage: candidate.stage, ref, errorStage: candidate.errorStage, conceptIds: candidate.conceptIds, basis };
}

export function selectAuthorizedPreSubmitItems(pitfalls: readonly PreSubmitPitfall[], candidateItemIds: readonly string[]): string[] {
  const anchors = new Set(pitfalls.flatMap(p => p.anchors.map(a => a.itemId)));
  return candidateItemIds.filter(id => anchors.has(id));
}

export function manifestEpochsMatch(
  manifest: Manifest, releaseId: string, submissionId: string,
  expected?: { readonly releaseEpoch?: string; readonly submissionEpoch?: string },
): boolean {
  const check = (id: string, epoch: string | undefined) =>
    epoch === undefined || manifest.inputs.some(i => i.kind === 'fact' && i.id === id && i.accessEpoch === epoch);
  return check(releaseId, expected?.releaseEpoch) && check(submissionId, expected?.submissionEpoch);
}

export function projectFormalAssessmentFallback<TRefs extends Record<string, unknown>>(
  slot: { readonly last_error: { readonly status: string; readonly reason: string } | null } | undefined,
  refs: TRefs, executionFailedReason: string,
) {
  if (slot?.last_error) {
    return { ...refs, state: slot.last_error.reason === executionFailedReason ? 'failed' as const : 'blocked' as const, reason: slot.last_error.reason, score: null };
  }
  return slot ? { ...refs, state: 'queued' as const, score: null } : { ...refs, state: 'blocked' as const, reason: '缺少自动评估工作记录。', score: null };
}

export function mapDisplayedQuestionNumbers(questions: readonly { readonly id: string }[], displayedItemIds: readonly string[]): number[] {
  const displayed = new Set(displayedItemIds);
  return questions.flatMap((item, index) => (displayed.has(item.id) ? [index + 1] : []));
}
