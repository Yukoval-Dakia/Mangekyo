export const SCHOOL_PULSE_METHOD = 'plan/school-pulse@1';

export type RecentSchoolIngest = {
  readonly id: string;
  readonly chapterId: string;
  readonly chapterLabel?: string;
  readonly ingestedAt: string;
  readonly sourceKind?: 'paper' | 'homework' | 'notes' | 'handout';
  readonly itemCount?: number;
};

export type ChapterSequenceUnit = {
  readonly chapterId: string;
  readonly label: string;
  readonly prerequisiteIds: readonly string[];
};

export type KnownPrereqMastery = {
  readonly conceptId: string;
  readonly label: string;
  readonly state: 'observed' | 'unknown';
  readonly status: 'steady' | 'fragile' | 'fading' | 'weak' | 'unknown';
  readonly retention?: number;
};

export type RelievedSchoolChapter = {
  readonly chapterId: string;
  readonly label: string;
  readonly hitsLast5d: number;
  readonly reason: string;
};

export type LookaheadPavingItem = {
  readonly conceptId: string;
  readonly label: string;
  readonly upcomingChapterId: string;
  readonly upcomingChapterLabel: string;
  readonly leadWindow: '48h_to_7d';
  readonly reason: string;
};

export type SchoolPulseInput = {
  readonly now: string;
  readonly recentIngests10d: readonly RecentSchoolIngest[];
  readonly chapterSequence?: readonly ChapterSequenceUnit[];
  readonly knownWeakPrereqs?: readonly KnownPrereqMastery[];
  readonly highFreqThreshold?: number;
};

export type SchoolPulseResult = {
  readonly methodVersion: typeof SCHOOL_PULSE_METHOD;
  readonly activeChapterId: string | null;
  readonly nextChapterId: string | null;
  readonly autoRelievedChapterIds: readonly string[];
  readonly relievedChapters: readonly RelievedSchoolChapter[];
  readonly lookaheadPaving: readonly LookaheadPavingItem[];
};

export type SchoolPulseCandidate = {
  readonly id: string;
  readonly chapterId?: string;
  readonly kind?: string;
  readonly isExtraDrill?: boolean;
};

const DAY_MS = 86_400_000;

export function computeSchoolPulse(input: SchoolPulseInput): SchoolPulseResult {
  const nowMs = Date.parse(input.now);
  const threshold = Math.max(2, input.highFreqThreshold ?? 2);
  const cutoff10d = Number.isFinite(nowMs) ? nowMs - 10 * DAY_MS : Number.NEGATIVE_INFINITY;
  const cutoff5d = Number.isFinite(nowMs) ? nowMs - 5 * DAY_MS : Number.NEGATIVE_INFINITY;

  const hits10d = new Map<string, { count: number; latestMs: number; label: string }>();
  const hits5d = new Map<string, { count: number; label: string }>();

  for (const item of input.recentIngests10d) {
    const ts = Date.parse(item.ingestedAt);
    if (Number.isFinite(nowMs) && (!Number.isFinite(ts) || ts < cutoff10d || ts > nowMs + DAY_MS)) continue;
    const weight = Math.max(1, item.itemCount ? Math.min(3, Math.ceil(item.itemCount / 4)) : 1);
    const label = item.chapterLabel?.trim() || item.chapterId;

    const prev10 = hits10d.get(item.chapterId);
    hits10d.set(item.chapterId, {
      count: (prev10?.count ?? 0) + weight,
      latestMs: Math.max(prev10?.latestMs ?? 0, Number.isFinite(ts) ? ts : 0),
      label: prev10?.label ?? label,
    });

    if (!Number.isFinite(nowMs) || ts >= cutoff5d) {
      const prev5 = hits5d.get(item.chapterId);
      hits5d.set(item.chapterId, {
        count: (prev5?.count ?? 0) + weight,
        label: prev5?.label ?? label,
      });
    }
  }

  const relievedChapters: RelievedSchoolChapter[] = [];
  for (const [chapterId, info] of hits5d) {
    if (info.count >= threshold) {
      relievedChapters.push({
        chapterId,
        label: info.label,
        hitsLast5d: info.count,
        reason: `近 5 天校内已高频训练「${info.label}」（${info.count} 次），今日课外自动减免零加餐。`,
      });
    }
  }
  relievedChapters.sort((a, b) => b.hitsLast5d - a.hitsLast5d || a.chapterId.localeCompare(b.chapterId));

  const sequence = input.chapterSequence ?? [];
  const activeEntry = [...hits10d.entries()]
    .sort((a, b) => b[1].latestMs - a[1].latestMs || b[1].count - a[1].count)[0];
  const activeChapterId = activeEntry?.[0] ?? null;

  let nextUnit: ChapterSequenceUnit | undefined;
  if (activeChapterId && sequence.length > 0) {
    const idx = sequence.findIndex((u) => u.chapterId === activeChapterId);
    if (idx >= 0 && idx + 1 < sequence.length) {
      nextUnit = sequence[idx + 1];
    }
  }

  const lookaheadPaving: LookaheadPavingItem[] = [];
  if (nextUnit && input.knownWeakPrereqs && input.knownWeakPrereqs.length > 0) {
    const needed = new Set(nextUnit.prerequisiteIds);
    const eligible = input.knownWeakPrereqs
      .filter((p) => needed.has(p.conceptId))
      .filter((p) => p.state === 'observed' && p.status !== 'steady' && p.status !== 'unknown')
      .sort((a, b) => (a.retention ?? 0.5) - (b.retention ?? 0.5) || a.conceptId.localeCompare(b.conceptId))
      .slice(0, 2);

    for (const prereq of eligible) {
      lookaheadPaving.push({
        conceptId: prereq.conceptId,
        label: prereq.label,
        upcomingChapterId: nextUnit.chapterId,
        upcomingChapterLabel: nextUnit.label,
        leadWindow: '48h_to_7d',
        reason: `下周将进入「${nextUnit.label}」，提前垫平已知薄弱先修「${prereq.label}」。`,
      });
    }
  }

  return {
    methodVersion: SCHOOL_PULSE_METHOD,
    activeChapterId,
    nextChapterId: nextUnit?.chapterId ?? null,
    autoRelievedChapterIds: relievedChapters.map((c) => c.chapterId),
    relievedChapters,
    lookaheadPaving,
  };
}

export function applySchoolPulseRelief<T extends SchoolPulseCandidate>(
  candidates: readonly T[],
  pulse: SchoolPulseResult,
): { readonly kept: readonly T[]; readonly relieved: readonly T[] } {
  const relievedSet = new Set(pulse.autoRelievedChapterIds);
  const kept: T[] = [];
  const relieved: T[] = [];
  for (const item of candidates) {
    const isSchoolCovered = Boolean(item.chapterId && relievedSet.has(item.chapterId));
    const isExtra = item.isExtraDrill !== false && item.kind !== 'schoolwork';
    if (isSchoolCovered && isExtra) {
      relieved.push(item);
    } else {
      kept.push(item);
    }
  }
  return { kept, relieved };
}
