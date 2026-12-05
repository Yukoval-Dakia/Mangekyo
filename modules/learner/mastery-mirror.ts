export const MIRROR_COOLDOWN_MIN_DAYS = 14;
export const MIRROR_COOLDOWN_MAX_DAYS = 28;
export const DEFAULT_MIRROR_COOLDOWN_DAYS = 21;
export const MIRROR_MIN_CONTRAST_GAP_DAYS = 14;

const DAY_MS = 86_400_000;

export type MirrorPastWitness = {
  readonly workRefId: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly occurredAt: string;
  readonly stuckExcerpt: string;
  readonly imageUrl?: string;
  readonly href?: string;
};

export type MirrorPresentWitness = {
  readonly workRefId: string;
  readonly conceptId: string;
  readonly occurredAt: string;
  readonly independentStepExcerpt: string;
  readonly unprompted: boolean;
  readonly href?: string;
};

export type QuietMasteryMirrorCard = {
  readonly id: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly generatedAt: string;
  readonly weeksAgo: number;
  readonly past: {
    readonly workRefId: string;
    readonly occurredAt: string;
    readonly weeksAgoLabel: string;
    readonly stuckExcerpt: string;
    readonly imageUrl?: string;
    readonly href?: string;
  };
  readonly present: {
    readonly workRefId: string;
    readonly occurredAt: string;
    readonly independentStepExcerpt: string;
    readonly href?: string;
  };
  readonly badges: readonly [];
  readonly toneVerified: true;
};

export type MasteryMirrorResult =
  | { readonly status: 'ready'; readonly card: QuietMasteryMirrorCard }
  | { readonly status: 'cooldown'; readonly nextEligibleAt: string; readonly remainingDays: number }
  | { readonly status: 'no_eligible_pair'; readonly reason: 'missing_witness' | 'gap_too_short' | 'not_unprompted' };

const HYPE_PATTERN =
  /(?:太棒了|真厉害|恭喜你?|加油|绝了|太强了|了不起|冲鸭|你真棒|超级棒|awesome|congrats|congratulations|great job|amazing|keep it up|well done|you nailed it)/giu;
const CELEBRATION_EMOJI_PATTERN = /[🎉🏆🥇🥈🥉🎖🏅🔥👏✨💪🌟🙌🎊]/gu;

/**
 * Deterministic tone guard: removes exclamation marks, motivational hype, and badge emojis
 * so Quiet Mastery Mirror always stays calm and factual.
 */
export function sanitizeQuietMirrorText(input: string): string {
  const cleaned = input
    .replace(CELEBRATION_EMOJI_PATTERN, '')
    .replace(HYPE_PATTERN, '')
    .replace(/[!！]+/g, '。')
    .replace(/。{2,}/g, '。')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s，,。、:：]+/, '')
    .trim();
  return cleaned;
}

export function clampMirrorCooldownDays(days?: number): number {
  if (days === undefined || !Number.isFinite(days)) return DEFAULT_MIRROR_COOLDOWN_DAYS;
  return Math.min(MIRROR_COOLDOWN_MAX_DAYS, Math.max(MIRROR_COOLDOWN_MIN_DAYS, Math.round(days)));
}

export function projectQuietMasteryMirror(input: {
  readonly pastWitnesses: readonly MirrorPastWitness[];
  readonly presentWitnesses: readonly MirrorPresentWitness[];
  readonly lastShownAt?: string;
  readonly nowIso: string;
  readonly cooldownDays?: number;
}): MasteryMirrorResult {
  const nowMs = Date.parse(input.nowIso);
  if (!Number.isFinite(nowMs)) {
    return { status: 'no_eligible_pair', reason: 'missing_witness' };
  }

  const cooldownDays = clampMirrorCooldownDays(input.cooldownDays);
  if (input.lastShownAt) {
    const lastMs = Date.parse(input.lastShownAt);
    if (Number.isFinite(lastMs)) {
      const nextEligibleMs = lastMs + cooldownDays * DAY_MS;
      if (nowMs < nextEligibleMs) {
        const remainingDays = Math.max(1, Math.ceil((nextEligibleMs - nowMs) / DAY_MS));
        return {
          status: 'cooldown',
          nextEligibleAt: new Date(nextEligibleMs).toISOString(),
          remainingDays,
        };
      }
    }
  }

  if (input.pastWitnesses.length === 0 || input.presentWitnesses.length === 0) {
    return { status: 'no_eligible_pair', reason: 'missing_witness' };
  }

  const earliestPastByConcept = new Map<string, { witness: MirrorPastWitness; ms: number }>();
  for (const past of input.pastWitnesses) {
    const ms = Date.parse(past.occurredAt);
    if (!Number.isFinite(ms) || ms > nowMs) continue;
    const excerpt = sanitizeQuietMirrorText(past.stuckExcerpt);
    if (!excerpt) continue;
    const prev = earliestPastByConcept.get(past.conceptId);
    if (!prev || ms < prev.ms || (ms === prev.ms && past.workRefId < prev.witness.workRefId)) {
      earliestPastByConcept.set(past.conceptId, { witness: past, ms });
    }
  }

  let sawMatchingConcept = false;
  let sawUnprompted = false;
  let bestPair:
    | {
        past: MirrorPastWitness;
        pastMs: number;
        present: MirrorPresentWitness;
        presentMs: number;
        spanMs: number;
      }
    | undefined;

  for (const present of input.presentWitnesses) {
    const pastEntry = earliestPastByConcept.get(present.conceptId);
    if (!pastEntry) continue;
    sawMatchingConcept = true;
    if (!present.unprompted) continue;
    sawUnprompted = true;
    const presentMs = Date.parse(present.occurredAt);
    if (!Number.isFinite(presentMs) || presentMs > nowMs) continue;
    const stepText = sanitizeQuietMirrorText(present.independentStepExcerpt);
    if (!stepText) continue;
    const spanMs = presentMs - pastEntry.ms;
    if (spanMs < MIRROR_MIN_CONTRAST_GAP_DAYS * DAY_MS) continue;
    if (
      !bestPair ||
      presentMs > bestPair.presentMs ||
      (presentMs === bestPair.presentMs && spanMs > bestPair.spanMs) ||
      (presentMs === bestPair.presentMs && spanMs === bestPair.spanMs && present.conceptId < bestPair.present.conceptId)
    ) {
      bestPair = {
        past: pastEntry.witness,
        pastMs: pastEntry.ms,
        present,
        presentMs,
        spanMs,
      };
    }
  }

  if (!bestPair) {
    if (!sawMatchingConcept) return { status: 'no_eligible_pair', reason: 'missing_witness' };
    if (!sawUnprompted) return { status: 'no_eligible_pair', reason: 'not_unprompted' };
    return { status: 'no_eligible_pair', reason: 'gap_too_short' };
  }

  const weeksAgo = Math.max(2, Math.round(bestPair.spanMs / (7 * DAY_MS)));
  const card: QuietMasteryMirrorCard = {
    id: `mirror:${bestPair.past.conceptId}:${bestPair.past.workRefId}:${bestPair.present.workRefId}`,
    conceptId: bestPair.past.conceptId,
    conceptTitle: sanitizeQuietMirrorText(bestPair.past.conceptTitle),
    generatedAt: input.nowIso,
    weeksAgo,
    past: {
      workRefId: bestPair.past.workRefId,
      occurredAt: bestPair.past.occurredAt,
      weeksAgoLabel: `${weeksAgo} 周前卡壳原迹`,
      stuckExcerpt: sanitizeQuietMirrorText(bestPair.past.stuckExcerpt),
      ...(bestPair.past.imageUrl ? { imageUrl: bestPair.past.imageUrl } : {}),
      ...(bestPair.past.href ? { href: bestPair.past.href } : {}),
    },
    present: {
      workRefId: bestPair.present.workRefId,
      occurredAt: bestPair.present.occurredAt,
      independentStepExcerpt: sanitizeQuietMirrorText(bestPair.present.independentStepExcerpt),
      ...(bestPair.present.href ? { href: bestPair.present.href } : {}),
    },
    badges: [],
    toneVerified: true,
  };

  return { status: 'ready', card };
}
