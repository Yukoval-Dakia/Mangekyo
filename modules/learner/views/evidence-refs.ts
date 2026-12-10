export type ParsedEventRefKey = { readonly baseId: string; readonly itemId: string | null };

export function parseEventRefKey(ref: string): ParsedEventRefKey {
  if (ref.startsWith('["')) {
    try {
      const parsed: unknown = JSON.parse(ref);
      if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        return { baseId: parsed[0], itemId: parsed[1] };
      }
    } catch { /* plain form fallback */ }
  }
  const sep = ref.indexOf('#');
  return sep >= 0 ? { baseId: ref.slice(0, sep), itemId: ref.slice(sep + 1) } : { baseId: ref, itemId: null };
}

export type SliceOmission = {
  readonly ref: { readonly id: string; readonly rev: number };
  readonly item_id?: string;
  readonly reason: string;
};

export type OmissionMatchableEvent = {
  readonly ref: string;
  readonly rev: number;
  readonly item_id?: string;
  readonly fact_ref?: { readonly id: string; readonly rev: number };
};

export function eventRefCandidates(event: OmissionMatchableEvent): readonly { readonly id: string; readonly rev: number; readonly itemId: string | null }[] {
  const candidates: { id: string; rev: number; itemId: string | null }[] = [];
  const parsed = parseEventRefKey(event.ref);
  const effectiveItem = typeof event.item_id === 'string' && event.item_id.length > 0 ? event.item_id : parsed.itemId;
  if (event.fact_ref && typeof event.fact_ref.id === 'string') {
    candidates.push({ id: event.fact_ref.id, rev: event.fact_ref.rev, itemId: effectiveItem });
  }
  candidates.push({ id: parsed.baseId, rev: event.rev, itemId: effectiveItem });
  if (parsed.itemId !== null) candidates.push({ id: event.ref, rev: event.rev, itemId: null });
  return candidates;
}

export function omissionMatchesEvent(event: OmissionMatchableEvent, omission: SliceOmission): boolean {
  return eventRefCandidates(event).some(c =>
    c.id === omission.ref.id && c.rev === omission.ref.rev && (omission.item_id === undefined || c.itemId === omission.item_id));
}

export function eventSourceKey(event: OmissionMatchableEvent): string {
  const parsed = parseEventRefKey(event.ref);
  const factId = event.fact_ref && typeof event.fact_ref.id === 'string' ? event.fact_ref.id : parsed.baseId;
  const factRev = event.fact_ref && Number.isInteger(event.fact_ref.rev) ? event.fact_ref.rev : event.rev;
  const itemId = typeof event.item_id === 'string' && event.item_id.length > 0 ? event.item_id : parsed.itemId;
  return JSON.stringify([factId, factRev, itemId ?? '']);
}

export const eventIsOmitted = (event: OmissionMatchableEvent, omissions: readonly SliceOmission[]): boolean =>
  omissions.some(omission => omissionMatchesEvent(event, omission));

export type CriterionKcLinkLike = { readonly kc_id: string; readonly weight?: number };
export type CriterionLike = {
  readonly outcome?: string;
  readonly maximum?: number | null;
  readonly earned?: number | null;
  readonly score_norm?: number;
  readonly kc_links?: readonly CriterionKcLinkLike[];
};
export type KcOutcome = 'correct' | 'incorrect' | 'partial' | 'unknown';

const isScoredOutcome = (value: unknown): value is Exclude<KcOutcome, 'unknown'> =>
  value === 'correct' || value === 'incorrect' || value === 'partial';
const isPositiveKcLink = (link: CriterionKcLinkLike, kcId: string) =>
  link.kc_id === kcId && (typeof link.weight !== 'number' || !Number.isFinite(link.weight) || link.weight > 0);
const criteriaOf = (event: unknown): readonly CriterionLike[] | null => {
  if (typeof event !== 'object' || event === null) return null;
  const criteria = (event as { readonly criteria?: readonly CriterionLike[] }).criteria;
  return Array.isArray(criteria) ? criteria : null;
};

/** Criterion-first attribution targets: returns null when event has no criterion kc_links. */
export function eventAttributedKcIds(event: unknown): readonly string[] | null {
  const criteria = criteriaOf(event);
  if (!criteria) return null;
  const targets = new Set<string>();
  for (const criterion of criteria) {
    for (const link of Array.isArray(criterion?.kc_links) ? criterion.kc_links : []) {
      if (link && typeof link.kc_id === 'string' && link.kc_id) targets.add(link.kc_id);
    }
  }
  return targets.size ? [...targets].sort() : null;
}

/** Effective scored outcome for `kcId`, matching `cognition.py` criterion-first attribution. */
export function eventKcOutcome(event: unknown, kcId: string): KcOutcome {
  if (typeof event !== 'object' || event === null) return 'unknown';
  if (eventAttributedKcIds(event) === null) {
    const outcome = (event as { readonly outcome?: string }).outcome;
    return isScoredOutcome(outcome) ? outcome : 'unknown';
  }
  const outcomes = new Set<Exclude<KcOutcome, 'unknown'>>();
  for (const c of criteriaOf(event) ?? []) {
    if (isScoredOutcome(c.outcome) && c.maximum != null && (c.kc_links ?? []).some(l => isPositiveKcLink(l, kcId))) {
      outcomes.add(c.outcome);
    }
  }
  return outcomes.size === 0 ? 'unknown' : outcomes.size === 1 ? [...outcomes][0]! : 'partial';
}

export function eventHasPositiveKcLink(event: unknown, kcId: string): boolean {
  if (typeof event !== 'object' || event === null) return false;
  if (eventAttributedKcIds(event) === null) {
    const concepts = (event as { readonly concept_ids?: readonly string[] }).concept_ids;
    return Array.isArray(concepts) && concepts.includes(kcId);
  }
  return (criteriaOf(event) ?? []).some(c => (c.kc_links ?? []).some(l => isPositiveKcLink(l, kcId)));
}

export const eventHasScoredKcOutcome = (event: unknown, kcId: string): boolean => eventKcOutcome(event, kcId) !== 'unknown';

export function eventKcPartialScore(event: unknown, kcId: string): number {
  if (typeof event !== 'object' || event === null) return 0.5;
  let num = 0;
  let den = 0;
  for (const c of criteriaOf(event) ?? []) {
    if (!isScoredOutcome(c.outcome) || c.maximum == null) continue;
    const w = (c.kc_links ?? []).filter(l => isPositiveKcLink(l, kcId))
      .reduce((s, l) => s + (typeof l.weight === 'number' && Number.isFinite(l.weight) ? l.weight : 1), 0);
    if (w <= 0) continue;
    const score = typeof c.score_norm === 'number' && Number.isFinite(c.score_norm) ? Math.max(0, Math.min(1, c.score_norm))
      : typeof c.earned === 'number' && typeof c.maximum === 'number' && c.maximum > 0 ? Math.max(0, Math.min(1, c.earned / c.maximum))
      : c.outcome === 'correct' ? 1 : c.outcome === 'incorrect' ? 0 : 0.5;
    num += score * w;
    den += w;
  }
  if (den > 0) return num / den;
  const raw = event as { readonly score_norm?: unknown; readonly scoreNorm?: unknown };
  const scoreNorm = typeof raw.score_norm === 'number' && Number.isFinite(raw.score_norm) ? raw.score_norm
    : typeof raw.scoreNorm === 'number' && Number.isFinite(raw.scoreNorm) ? raw.scoreNorm : null;
  return scoreNorm === null ? 0.5 : Math.max(0, Math.min(1, scoreNorm));
}

export function eventKcIsWeak(event: unknown, kcId: string, threshold = 0.6): boolean {
  const outcome = eventKcOutcome(event, kcId);
  return outcome === 'incorrect' || (outcome === 'partial' && eventKcPartialScore(event, kcId) < threshold);
}
