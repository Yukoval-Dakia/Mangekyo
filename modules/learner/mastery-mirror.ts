import { DAY_MS } from './views/mastery.ts';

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

const HYPE_RE = /(?:太棒了|真厉害|恭喜你?|加油|绝了|太强了|了不起|冲鸭|你真棒|超级棒|awesome|congrats|congratulations|great job|amazing|keep it up|well done|you nailed it)/giu;
const EMOJI_RE = /[🎉🏆🥇🥈🥉🎖🏅🔥👏✨💪🌟🙌🎊]/gu;

function sanitizeText(input: string): string {
  return input
    .replace(EMOJI_RE, '')
    .replace(HYPE_RE, '')
    .replace(/[!！]+/g, '。')
    .replace(/。{2,}/g, '。')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s，,。、:：]+/, '')
    .trim();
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
    const lastMs = Date.parse(input.lastShownAt);
    const nextMs = lastMs + cooldownDays * DAY_MS;
    if (Number.isFinite(lastMs) && nowMs < nextMs) {
      return { status: 'cooldown', nextEligibleAt: new Date(nextMs).toISOString(), remainingDays: Math.max(1, Math.ceil((nextMs - nowMs) / DAY_MS)) };
    }
  }
  if (!input.pastWitnesses.length || !input.presentWitnesses.length) return { status: 'no_eligible_pair', reason: 'missing_witness' };

  const earliestPast = new Map<string, { witness: MirrorPastWitness; ms: number; excerpt: string }>();
  for (const past of input.pastWitnesses) {
    const ms = Date.parse(past.occurredAt);
    const excerpt = sanitizeText(past.stuckExcerpt);
    if (!Number.isFinite(ms) || ms > nowMs || !excerpt) continue;
    const prev = earliestPast.get(past.conceptId);
    if (!prev || ms < prev.ms || (ms === prev.ms && past.workRefId < prev.witness.workRefId)) {
      earliestPast.set(past.conceptId, { witness: past, ms, excerpt });
    }
  }

  let sawMatching = false;
  let sawUnprompted = false;
  let best: { past: MirrorPastWitness; pastExcerpt: string; present: MirrorPresentWitness; presentExcerpt: string; presentMs: number; spanMs: number } | undefined;

  for (const present of input.presentWitnesses) {
    const pastEntry = earliestPast.get(present.conceptId);
    if (!pastEntry) continue;
    sawMatching = true;
    if (!present.unprompted) continue;
    sawUnprompted = true;
    const presentMs = Date.parse(present.occurredAt);
    const presentExcerpt = sanitizeText(present.independentStepExcerpt);
    const spanMs = presentMs - pastEntry.ms;
    if (!Number.isFinite(presentMs) || presentMs > nowMs || !presentExcerpt || spanMs < 14 * DAY_MS) continue;
    if (!best || presentMs > best.presentMs ||
        (presentMs === best.presentMs && (spanMs > best.spanMs || (spanMs === best.spanMs && present.conceptId < best.present.conceptId)))) {
      best = { past: pastEntry.witness, pastExcerpt: pastEntry.excerpt, present, presentExcerpt, presentMs, spanMs };
    }
  }

  if (!best) {
    return { status: 'no_eligible_pair', reason: !sawMatching ? 'missing_witness' : !sawUnprompted ? 'not_unprompted' : 'gap_too_short' };
  }
  const weeksAgo = Math.max(2, Math.round(best.spanMs / (7 * DAY_MS)));
  return {
    status: 'ready',
    card: {
      id: `mirror:${best.past.conceptId}:${best.past.workRefId}:${best.present.workRefId}`,
      conceptId: best.past.conceptId,
      conceptTitle: sanitizeText(best.past.conceptTitle) || best.past.conceptId,
      generatedAt: input.nowIso,
      weeksAgo,
      past: {
        workRefId: best.past.workRefId, occurredAt: best.past.occurredAt, weeksAgoLabel: `${weeksAgo} 周前卡壳原迹`,
        stuckExcerpt: best.pastExcerpt,
        ...(best.past.imageUrl ? { imageUrl: best.past.imageUrl } : {}),
        ...(best.past.href ? { href: best.past.href } : {}),
      },
      present: {
        workRefId: best.present.workRefId, occurredAt: best.present.occurredAt,
        independentStepExcerpt: best.presentExcerpt,
        ...(best.present.href ? { href: best.present.href } : {}),
      },
      badges: [],
      toneVerified: true,
    },
  };
}
