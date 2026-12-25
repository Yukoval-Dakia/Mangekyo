import { stableId } from '@mangekyo/kernel';
import { DAY_MS } from './validation.ts';

const METHOD = 'plan/school-pulse@1' as const;

const schoolSourceKinds = ['paper', 'homework', 'notes', 'handout'] as const;

export type RecentSchoolIngest = {
  readonly id: string; readonly chapterId: string; readonly chapterLabel?: string;
  readonly ingestedAt: string; readonly sourceKind?: (typeof schoolSourceKinds)[number]; readonly itemCount?: number;
  readonly explicitChapter?: boolean;
};
export type ChapterSequenceUnit = { readonly chapterId: string; readonly label: string; readonly prerequisiteIds: readonly string[] };
export type KnownPrereqMastery = {
  readonly conceptId: string; readonly label: string; readonly state: 'observed' | 'unknown';
  readonly status: 'steady' | 'fragile' | 'fading' | 'weak' | 'unknown'; readonly retention?: number;
};
export type RelievedSchoolChapter = {
  readonly chapterId: string; readonly label: string; readonly hitsLast5d: number; readonly reason: string;
};
export type LookaheadPavingItem = {
  readonly conceptId: string; readonly label: string; readonly upcomingChapterId: string;
  readonly upcomingChapterLabel: string; readonly leadWindow: '48h_to_7d'; readonly reason: string;
};
export type SchoolPulseInput = {
  readonly now: string; readonly recentIngests10d: readonly RecentSchoolIngest[];
  readonly chapterSequence?: readonly ChapterSequenceUnit[]; readonly knownWeakPrereqs?: readonly KnownPrereqMastery[];
  readonly highFreqThreshold?: number;
  readonly dormantChapterIds?: readonly string[];
};
export type SchoolPulseResult = {
  readonly methodVersion: typeof METHOD; readonly activeChapterId: string | null; readonly nextChapterId: string | null;
  readonly autoRelievedChapterIds: readonly string[]; readonly relievedChapters: readonly RelievedSchoolChapter[];
  readonly lookaheadPaving: readonly LookaheadPavingItem[];
  readonly jump?: {
    readonly state: 'suspended_by_jump'; readonly from: string; readonly to: string;
    readonly fromLabel: string; readonly toLabel: string; readonly undo_token: string;
  };
};
export type SchoolPulseCandidate = {
  readonly id: string; readonly chapterId?: string; readonly kind?: string; readonly isExtraDrill?: boolean;
  readonly locked?: boolean;
};

function latestJump(input: SchoolPulseInput, now: number): SchoolPulseResult['jump'] {
  const sequence = input.chapterSequence ?? [];
  const recent = input.recentIngests10d.filter(item => {
    const ts = Date.parse(item.ingestedAt);
    return item.explicitChapter !== false && item.sourceKind && schoolSourceKinds.includes(item.sourceKind) &&
      ts <= now && ts >= now - 10 * DAY_MS;
  }).sort((a, b) => Date.parse(b.ingestedAt) - Date.parse(a.ingestedAt));
  const current = recent[0];
  if (!current) return;
  const previous = recent.find(item => item.chapterId !== current.chapterId);
  if (!previous) return;
  const at = Date.parse(previous.ingestedAt);
  const first = recent.findLast(item => item.chapterId === current.chapterId && Date.parse(item.ingestedAt) > at);
  if (!first || (first.sourceKind !== 'paper' && first.sourceKind !== 'handout') ||
      recent.some(item => Date.parse(item.ingestedAt) === at && item.chapterId !== previous.chapterId)) return;
  const from = sequence.findIndex(unit => unit.chapterId === previous.chapterId);
  const to = sequence.findIndex(unit => unit.chapterId === current.chapterId);
  if (!input.dormantChapterIds?.includes(current.chapterId) &&
      (from < 0 || to < 0 || Math.abs(to - from) < 2)) return;
  return {
    state: 'suspended_by_jump', from: previous.chapterId, to: current.chapterId,
    fromLabel: sequence[from]?.label || previous.chapterLabel || previous.chapterId,
    toLabel: sequence[to]?.label || current.chapterLabel || current.chapterId,
    undo_token: stableId(METHOD, previous.id, first.id, previous.chapterId, current.chapterId),
  };
}

export function computeSchoolPulse(input: SchoolPulseInput): SchoolPulseResult {
  const nowMs = Date.parse(input.now);
  const finiteNow = Number.isFinite(nowMs);
  const threshold = Math.max(2, input.highFreqThreshold ?? 2);
  const hits10d = new Map<string, { count: number; latestMs: number; label: string }>();
  const hits5d = new Map<string, { count: number; label: string }>();

  for (const item of input.recentIngests10d) {
    if (!item.sourceKind || !schoolSourceKinds.includes(item.sourceKind)) continue;
    const ts = Date.parse(item.ingestedAt);
    if (finiteNow && (!Number.isFinite(ts) || ts < nowMs - 10 * DAY_MS || ts > nowMs)) continue;
    const weight = Math.max(1, item.itemCount ? Math.min(3, Math.ceil(item.itemCount / 4)) : 1);
    const label = item.chapterLabel?.trim() || item.chapterId;
    const p10 = hits10d.get(item.chapterId);
    hits10d.set(item.chapterId, {
      count: (p10?.count ?? 0) + weight, latestMs: Math.max(p10?.latestMs ?? 0, Number.isFinite(ts) ? ts : 0),
      label: p10?.label ?? label,
    });
    if (!finiteNow || ts >= nowMs - 5 * DAY_MS) {
      const p5 = hits5d.get(item.chapterId);
      hits5d.set(item.chapterId, { count: (p5?.count ?? 0) + weight, label: p5?.label ?? label });
    }
  }

  const relievedChapters: RelievedSchoolChapter[] = [...hits5d.entries()]
    .filter(([, info]) => info.count >= threshold)
    .map(([chapterId, info]) => ({
      chapterId, label: info.label, hitsLast5d: info.count,
      reason: `参考你近 5 天交来的材料，今天少安排一些「${info.label}」的重复练习。`,
    }))
    .sort((a, b) => b.hitsLast5d - a.hitsLast5d || a.chapterId.localeCompare(b.chapterId));

  const sequence = input.chapterSequence ?? [];
  const activeChapterId = [...hits10d.entries()].sort((a, b) => b[1].latestMs - a[1].latestMs || b[1].count - a[1].count)[0]?.[0] ?? null;
  const idx = activeChapterId ? sequence.findIndex(u => u.chapterId === activeChapterId) : -1;
  const nextUnit = idx >= 0 && idx + 1 < sequence.length ? sequence[idx + 1] : undefined;

  const lookaheadPaving: LookaheadPavingItem[] = nextUnit && input.knownWeakPrereqs?.length
    ? input.knownWeakPrereqs
        .filter(p => nextUnit.prerequisiteIds.includes(p.conceptId) &&
          p.state === 'observed' && p.status !== 'steady' && p.status !== 'unknown')
        .sort((a, b) => (a.retention ?? 0.5) - (b.retention ?? 0.5) || a.conceptId.localeCompare(b.conceptId))
        .slice(0, 2)
        .map(p => ({
          conceptId: p.conceptId, label: p.label, upcomingChapterId: nextUnit.chapterId, upcomingChapterLabel: nextUnit.label,
          leadWindow: '48h_to_7d', reason: `下周将进入「${nextUnit.label}」，提前垫平已知薄弱先修「${p.label}」。`,
        }))
    : [];

  const jump = latestJump(input, nowMs);
  return {
    methodVersion: METHOD, activeChapterId, nextChapterId: nextUnit?.chapterId ?? null,
    ...(jump && jump.to === activeChapterId && { jump }),
    autoRelievedChapterIds: relievedChapters.map(c => c.chapterId), relievedChapters, lookaheadPaving,
  };
}

export function applySchoolPulseRelief<T extends SchoolPulseCandidate>(candidates: readonly T[], pulse: SchoolPulseResult) {
  const relievedSet = new Set(pulse.autoRelievedChapterIds);
  const kept: T[] = [];
  const relieved: T[] = [];
  for (const item of candidates) {
    const jumped = pulse.jump && (item.chapterId === pulse.jump.from || item.chapterId === pulse.jump.fromLabel);
    if (item.chapterId && ((jumped && item.isExtraDrill === true) || relievedSet.has(item.chapterId)) &&
        !item.locked && item.isExtraDrill !== false && item.kind !== 'schoolwork') relieved.push(item);
    else kept.push(item);
  }
  return { kept, relieved };
}
