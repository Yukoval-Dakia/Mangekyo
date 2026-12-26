import { stableId } from '@mangekyo/kernel';
import { mapDollarMath, splitMathExcerpt } from '@mangekyo/presentation-runtime/mkx';
import { compareId, DAY_MS } from './mastery.ts';

export type MirrorPastWitness = {
  readonly questionKey?: string;
  readonly workRefId: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly occurredAt: string;
  readonly stuckExcerpt: string;
  readonly imageUrl?: string;
  readonly href?: string;
};
export type MirrorPresentWitness = {
  readonly questionKey?: string;
  readonly workRefId: string;
  readonly conceptId: string;
  readonly occurredAt: string;
  readonly independentStepExcerpt: string;
  readonly unprompted: boolean;
  readonly href?: string;
};
export type QuietMasteryMirrorCard = {
  readonly comparison: 'same_question' | 'different_questions' | 'same_concept';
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
  return trimMirrorText(quietProse(input));
}

function quietProse(input: string) {
  return input
    .replace(EMOJI_RE, '')
    .replace(HYPE_RE, '')
    .replace(/[!！]+/g, '。')
    .replace(/。{2,}/g, '。')
    .replace(/\s{2,}/g, ' ');
}

function trimMirrorText(input: string) {
  return input.replace(/^[\s，,。、:：]+/, '')
    .trim();
}

// 摘录保留原始数学内容。只在整段首尾清理空白，避免吞掉公式两侧的文字间隔。
function quietOutsideTex(text: string) {
  let out = '', start = 0;
  for (const match of text.matchAll(/(?<!\\)(\\{1,2})(?:\([^\n]*?\1\)|\[[\s\S]*?\1\])/g)) {
    out += quietProse(text.slice(start, match.index)) + match[0];
    start = match.index + match[0].length;
  }
  return out + quietProse(text.slice(start));
}

export function sanitizeMirrorExcerpt(input: string): string {
  const runs = input.split(/(?= · 我的作答：)/).flatMap(splitMathExcerpt);
  return trimMirrorText(runs.flatMap(part => mapDollarMath(part, quietOutsideTex, span => span)).join(''));
}

function earliestByConcept(previous: readonly MirrorPastWitness[], nowMs: number) {
  const earliestPast = new Map<string, { witness: MirrorPastWitness; ms: number; excerpt: string }>();
  for (const past of previous) {
    const ms = Date.parse(past.occurredAt);
    const excerpt = sanitizeMirrorExcerpt(past.stuckExcerpt);
    if (!Number.isFinite(ms) || ms > nowMs || !excerpt) continue;
    const prev = earliestPast.get(past.conceptId);
    if (!prev || ms < prev.ms || (ms === prev.ms && past.workRefId < prev.witness.workRefId)) {
      earliestPast.set(past.conceptId, { witness: past, ms, excerpt });
    }
  }

  return earliestPast;
}

function matchWitnesses(previous: readonly MirrorPastWitness[], current: readonly MirrorPresentWitness[], nowMs: number) {
  const earliestPast = earliestByConcept(previous, nowMs);
  const latestFailure = new Map<string, number>();
  for (const { occurredAt, conceptId } of previous) {
    const ms = Date.parse(occurredAt);
    if (ms <= nowMs) latestFailure.set(conceptId, Math.max(ms, latestFailure.get(conceptId) ?? -Infinity));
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
    const independentStepExcerpt = sanitizeMirrorExcerpt(present.independentStepExcerpt);
    if ((latestFailure.get(present.conceptId) ?? -Infinity) >= presentMs) continue;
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
  const weeksAgo = Math.floor((nowMs - Date.parse(past.occurredAt)) / (7 * DAY_MS));
  return {
    status: 'ready',
    card: {
      comparison: past.questionKey && past.questionKey === present.questionKey ? 'same_question'
        : past.questionKey?.startsWith('source:') && present.questionKey?.startsWith('source:') ? 'different_questions'
        : 'same_concept',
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

type AnthologyAccess = {
  readonly privacyScope?: 'standard' | 'save_only' | 'turn_only' | 'ephemeral_24h';
  readonly teachingAllowed?: boolean;
};
export type AnthologyPastWitness = MirrorPastWitness & AnthologyAccess;
export type AnthologyPresentWitness = MirrorPresentWitness & AnthologyAccess & {
  readonly breakthrough?: 'inhibited_under_load' | 'independent';
};
type AnthologySide = { workRefId: string; occurredAt: string; monthLabel: string; href?: string };
type AnthologyPin = { text: string; href?: string };
type AnthologyPlaybook = { id: string; strategyId: string };
export type ThresholdAnthologyEntry = {
  id: string; conceptId: string; conceptTitle: string; quarterKey: string; quarterLabel: string;
  past: AnthologySide & { stuckExcerpt: string };
  present: AnthologySide & { excerpt: string; kind: 'independent' | 'inhibited_under_load' };
  pin: AnthologyPin | null;
  playbook: AnthologyPlaybook | null;
  note: string | null;
  toneVerified: true;
};
type AnthologyQuarter = { key: string; label: string; entries: ThresholdAnthologyEntry[] };
export type ThresholdAnthology = { asOf: string; quarters: AnthologyQuarter[]; totalEntries: number };

// 来信只摘取通过 model-competition 清单与原题双重核对的独立作答。
export function projectBiweeklyLetter(anthology: ThresholdAnthology, lastShownAt?: string) {
  const now = Date.parse(anthology.asOf);
  const last = lastShownAt === undefined ? -Infinity : Date.parse(lastShownAt);
  if (!Number.isFinite(now) || !(now - last >= 14 * DAY_MS)) return;
  for (const { entries } of anthology.quarters) {
    for (const { id, conceptTitle, past, present } of entries) {
      const at = Date.parse(present.occurredAt);
      if (present.kind !== 'inhibited_under_load' || !past.href || !present.href || past.href === present.href ||
          !(at > last && at <= now && now - at <= 14 * DAY_MS && at - Date.parse(past.occurredAt) >= 7 * DAY_MS)) continue;
      const title = quietLetterText(conceptTitle);
      if (!title) continue;
      return {
        id, past: past.href, present: present.href,
        first: `「${title}」曾经卡住你的地方，这次在高负荷下独立答对了。`,
      };
    }
  }
  return undefined;
}

export function quietLetterText(value: string) {
  const clean = sanitizeMirrorText(value).replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '').trim();
  return clean.length <= 36 ? clean : `${Array.from(clean).slice(0, 18).join('')}…`;
}

export type AnthologyInput = {
  readonly pastWitnesses: readonly AnthologyPastWitness[];
  readonly presentWitnesses: readonly AnthologyPresentWitness[];
  readonly nowIso: string;
  readonly pins?: readonly (AnthologyAccess & AnthologyPin & { conceptId: string })[];
  readonly playbooks?: readonly (AnthologyAccess & AnthologyPlaybook & { conceptId: string; verified: boolean })[];
  readonly notes?: readonly (AnthologyAccess & { entryId: string; text: string; recordedAt: string })[];
  readonly dismissedIds?: readonly string[];
};

const quarterMs = 90 * DAY_MS;
const allowed = (w: AnthologyAccess) =>
  w.teachingAllowed !== false && (w.privacyScope === undefined || w.privacyScope === 'standard');

function anthologySide(w: MirrorPastWitness | MirrorPresentWitness): AnthologySide {
  return {
    workRefId: w.workRefId, occurredAt: w.occurredAt, monthLabel: `${new Date(w.occurredAt).getUTCMonth() + 1} 月`,
    ...(w.href ? { href: w.href } : {}),
  };
}

function anthologyExtras(input: AnthologyInput) {
  const pins = new Map<string, AnthologyPin>();
  for (const pin of input.pins ?? []) {
    const text = sanitizeMirrorExcerpt(pin.text);
    if (allowed(pin) && text && !pins.has(pin.conceptId)) pins.set(pin.conceptId, { text, ...(pin.href ? { href: pin.href } : {}) });
  }
  const playbooks = new Map<string, AnthologyPlaybook>();
  for (const pb of input.playbooks ?? []) {
    if (allowed(pb) && pb.verified && pb.id && pb.strategyId.trim() && !playbooks.has(pb.conceptId)) {
      playbooks.set(pb.conceptId, { id: pb.id, strategyId: sanitizeMirrorText(pb.strategyId) });
    }
  }
  const notes = new Map<string, string>();
  for (const note of [...(input.notes ?? [])].sort((a, b) => compareId(b.recordedAt, a.recordedAt))) {
    const text = sanitizeMirrorText(note.text);
    if (allowed(note) && text && !notes.has(note.entryId)) notes.set(note.entryId, text);
  }
  return { pins, playbooks, notes };
}

// 以 UTC epoch 为固定起点。先按新见证时间排序，季度与条目都按时间倒序，收起后不占名额。
export function projectThresholdAnthology(input: AnthologyInput): ThresholdAnthology {
  const nowMs = Date.parse(input.nowIso);
  const empty = { asOf: input.nowIso, quarters: [], totalEntries: 0 };
  if (!Number.isFinite(nowMs)) return empty;
  const previous = earliestByConcept(input.pastWitnesses.filter(allowed), nowMs);
  if (!previous.size) return empty;
  const { pins, playbooks, notes } = anthologyExtras(input);
  const excluded = new Set(input.dismissedIds);
  const quarters = new Map<number, AnthologyQuarter>();
  const current = input.presentWitnesses.filter(allowed)
    .map(w => ({ w, ms: Date.parse(w.occurredAt) }))
    .filter(({ ms }) => Number.isFinite(ms) && ms <= nowMs)
    .sort((a, b) => b.ms - a.ms || compareId(a.w.conceptId, b.w.conceptId) || compareId(a.w.workRefId, b.w.workRefId));
  let totalEntries = 0;
  for (const { w, ms } of current) {
    const { conceptId } = w;
    const past = previous.get(conceptId);
    if (!past || past.witness.workRefId === w.workRefId || ms <= past.ms) continue;
    const inhibited = w.breakthrough === 'inhibited_under_load';
    if (!inhibited && (!w.unprompted || ms - past.ms < 21 * DAY_MS)) continue;
    const excerpt = sanitizeMirrorExcerpt(w.independentStepExcerpt);
    const start = Math.floor(ms / quarterMs) * quarterMs;
    if (!excerpt || (quarters.get(start)?.entries.length ?? 0) >= 5) continue;
    const id = `anthology:${stableId(conceptId, past.witness.workRefId, w.workRefId)}`;
    if (excluded.has(id)) continue;
    excluded.add(id);
    const quarter: AnthologyQuarter = quarters.get(start) ?? {
      key: String(start / quarterMs), label: `${dateLabel(start)} – ${dateLabel(start + quarterMs - 1)}`, entries: [],
    };
    quarter.entries.push({
      id, conceptId, conceptTitle: sanitizeMirrorText(past.witness.conceptTitle) || conceptId,
      quarterKey: quarter.key, quarterLabel: quarter.label, toneVerified: true,
      past: { ...anthologySide(past.witness), stuckExcerpt: past.excerpt },
      present: { ...anthologySide(w), excerpt, kind: inhibited ? 'inhibited_under_load' : 'independent' },
      pin: pins.get(conceptId) ?? null, playbook: playbooks.get(conceptId) ?? null, note: notes.get(id) ?? null,
    });
    quarters.set(start, quarter);
    totalEntries++;
  }
  return { asOf: input.nowIso, quarters: [...quarters.values()], totalEntries };
}

function dateLabel(ms: number) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()} 年 ${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`;
}
