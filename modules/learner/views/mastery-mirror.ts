import { compareId, DAY_MS } from './mastery.ts';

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
  readonly past: { readonly workRefId: string; readonly occurredAt: string; readonly weeksAgoLabel: string; readonly stuckExcerpt: string; readonly imageUrl?: string; readonly href?: string };
  readonly present: { readonly workRefId: string; readonly occurredAt: string; readonly independentStepExcerpt: string; readonly href?: string };
  readonly badges: readonly [];
  readonly toneVerified: true;
};
export type MasteryMirrorResult =
  | { readonly status: 'ready'; readonly card: QuietMasteryMirrorCard }
  | { readonly status: 'cooldown'; readonly nextEligibleAt: string; readonly remainingDays: number }
  | { readonly status: 'no_eligible_pair'; readonly reason: 'missing_witness' | 'gap_too_short' | 'not_unprompted' };

export const HYPE_RE =
  /(?:太棒了|真厉害|恭喜你?|加油|绝了|太强了|了不起|冲鸭|你真棒|超级棒|awesome|congrats|congratulations|great job|amazing|keep it up|well done|you nailed it)/giu;
export const EMOJI_RE = /[🎉🏆🥇🥈🥉🎖🏅🔥👏✨💪🌟🙌🎊]/gu;

/** Shared anti-hype sanitizer for quiet memory views (mastery mirror and first-week arc). */
export function sanitizeMirrorText(input: string): string {
  return input
    .replace(EMOJI_RE, '')
    .replace(HYPE_RE, '')
    .replace(/[!！]+/g, '。')
    .replace(/。{2,}/g, '。')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s，,。、:：]+/, '')
    .trim();
}

function matchWitnesses(previous: readonly MirrorPastWitness[], current: readonly MirrorPresentWitness[], nowMs: number) {
  const earliestPast = new Map<string, { witness: MirrorPastWitness; ms: number; excerpt: string }>();
  for (const past of previous) {
    const ms = Date.parse(past.occurredAt);
    const excerpt = sanitizeMirrorText(past.stuckExcerpt);
    if (!Number.isFinite(ms) || ms > nowMs || !excerpt) continue;
    const prev = earliestPast.get(past.conceptId);
    if (!prev || ms < prev.ms || (ms === prev.ms && past.workRefId < prev.witness.workRefId)) {
      earliestPast.set(past.conceptId, { witness: past, ms, excerpt });
    }
  }

  let reason: Extract<MasteryMirrorResult, { status: 'no_eligible_pair' }>['reason'] = 'missing_witness';
  let best: {
    past: MirrorPastWitness; present: MirrorPresentWitness; presentMs: number; spanMs: number;
    stuckExcerpt: string; independentStepExcerpt: string;
  } | undefined;
  for (const present of current) {
    const pastEntry = earliestPast.get(present.conceptId);
    if (!pastEntry) continue;
    if (reason === 'missing_witness') reason = 'not_unprompted';
    if (!present.unprompted) continue;
    reason = 'gap_too_short';
    const presentMs = Date.parse(present.occurredAt);
    const independentStepExcerpt = sanitizeMirrorText(present.independentStepExcerpt);
    const spanMs = presentMs - pastEntry.ms;
    if (!Number.isFinite(presentMs) || presentMs > nowMs || !independentStepExcerpt || spanMs < 14 * DAY_MS) continue;
    if (!best || (presentMs - best.presentMs || spanMs - best.spanMs || compareId(best.present.conceptId, present.conceptId)) > 0) {
      best = { past: pastEntry.witness, present, presentMs, spanMs, stuckExcerpt: pastEntry.excerpt, independentStepExcerpt };
    }
  }
  return { best, reason };
}

export function projectQuietMasteryMirror(input: {
  readonly pastWitnesses: readonly MirrorPastWitness[];
  readonly presentWitnesses: readonly MirrorPresentWitness[];
  readonly lastShownAt?: string;
  readonly nowIso: string;
  readonly cooldownDays?: number;
}): MasteryMirrorResult {
  const nowMs = Date.parse(input.nowIso);
  if (!Number.isFinite(nowMs)) return { status: 'no_eligible_pair', reason: 'missing_witness' };

  const cooldownDays = input.cooldownDays === undefined || !Number.isFinite(input.cooldownDays)
    ? 21 : Math.min(28, Math.max(14, Math.round(input.cooldownDays)));
  if (input.lastShownAt) {
    const nextMs = Date.parse(input.lastShownAt) + cooldownDays * DAY_MS;
    if (nowMs < nextMs) {
      return { status: 'cooldown', nextEligibleAt: new Date(nextMs).toISOString(), remainingDays: Math.ceil((nextMs - nowMs) / DAY_MS) };
    }
  }
  if (!input.pastWitnesses.length || !input.presentWitnesses.length) return { status: 'no_eligible_pair', reason: 'missing_witness' };
  const { best, reason } = matchWitnesses(input.pastWitnesses, input.presentWitnesses, nowMs);
  if (!best) return { status: 'no_eligible_pair', reason };
  const { past, present } = best;
  const weeksAgo = Math.max(2, Math.round(best.spanMs / (7 * DAY_MS)));
  return {
    status: 'ready',
    card: {
      id: `mirror:${past.conceptId}:${past.workRefId}:${present.workRefId}`,
      conceptId: past.conceptId,
      conceptTitle: sanitizeMirrorText(past.conceptTitle) || past.conceptId,
      generatedAt: input.nowIso,
      weeksAgo,
      past: {
        workRefId: past.workRefId, occurredAt: past.occurredAt, weeksAgoLabel: `${weeksAgo} 周前卡壳原迹`,
        stuckExcerpt: best.stuckExcerpt,
        ...(past.imageUrl ? { imageUrl: past.imageUrl } : {}),
        ...(past.href ? { href: past.href } : {}),
      },
      present: {
        workRefId: present.workRefId, occurredAt: present.occurredAt,
        independentStepExcerpt: best.independentStepExcerpt,
        ...(present.href ? { href: present.href } : {}),
      },
      badges: [],
      toneVerified: true,
    },
  };
}
