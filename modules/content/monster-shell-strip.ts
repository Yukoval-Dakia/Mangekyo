import type { FactId } from '@mangekyo/kernel';

export type ShellStripSegmentRole = 'surface_shell' | 'core_skeleton' | 'neutral';

export type ShellStripSegment = {
  readonly id: string;
  readonly text: string;
  readonly role: ShellStripSegmentRole;
  readonly reason?: string;
};

export type ShellStripTraceLink = {
  readonly id: FactId;
  readonly title: string;
  readonly href: string;
  readonly masteryStatus?: 'steady' | 'due' | 'weak' | 'unknown';
};

export type MonsterShellStripInput = {
  readonly questionId: FactId;
  readonly title: string;
  readonly prompt: string;
  readonly surfaceShellPhrases?: readonly string[];
  readonly coreSkeletonPhrases?: readonly string[];
  readonly preservedInvariants?: readonly string[];
  readonly archetypeRef?: ShellStripTraceLink | null;
  readonly archivedClassroomRef?: ShellStripTraceLink | null;
};

export type MonsterShellStripProjection = {
  readonly methodVersion: 'content/monster-shell-strip@1';
  readonly questionId: FactId;
  readonly title: string;
  readonly segments: readonly ShellStripSegment[];
  readonly surfaceShellSegments: readonly ShellStripSegment[];
  readonly coreSkeletonSegments: readonly ShellStripSegment[];
  readonly preservedInvariants: readonly string[];
  readonly archetypeRef: ShellStripTraceLink | null;
  readonly archivedClassroomRef: ShellStripTraceLink | null;
  readonly shellRatio: number;
  readonly defaultStripped: false;
  readonly generatedVariantCount: 0;
  readonly requiresTimedQuiz: false;
  readonly skeletonSummary: string;
};

const CORE_SKELETON_PATTERN =
  /(?:[=<>≤≥≠→⇒+\-*/^$]|求证|证明|求|若|当且仅当|恒成立|最大|最小|最值|守恒|方程|函数|导数|向量|概率|能量|动量|单调|临界|边界|约束|不等式|周期|极限|平衡|反证|递推|满足|条件|已知[a-zA-Z0-9])/u;

const SURFACE_SHELL_PATTERN =
  /(?:背景|情境|场景|某公司|某工厂|游乐场|航天|快递|外卖|实验小组|生活中|传说|历史上|某同学|小明|小红|在一次|为了响应|景区|商场|比赛|环保|无人机|新能源|如图所示，某|阅读以下|据统计|某研究)/u;

type SpanMatch = {
  readonly start: number;
  readonly end: number;
  readonly role: 'core_skeleton' | 'surface_shell';
  readonly reason: string;
};

function cleanTokens(items: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items ?? []) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function collectExplicitSpans(
  prompt: string,
  corePhrases: readonly string[],
  shellPhrases: readonly string[],
): SpanMatch[] {
  const claimed: SpanMatch[] = [];
  const overlaps = (start: number, end: number) =>
    claimed.some(item => start < item.end && end > item.start);

  const register = (phrases: readonly string[], role: 'core_skeleton' | 'surface_shell', reason: string) => {
    const ordered = [...phrases].sort((a, b) => b.length - a.length || a.localeCompare(b));
    for (const phrase of ordered) {
      let fromIndex = 0;
      while (fromIndex < prompt.length) {
        const idx = prompt.indexOf(phrase, fromIndex);
        if (idx === -1) break;
        const end = idx + phrase.length;
        if (!overlaps(idx, end)) {
          claimed.push({ start: idx, end, role, reason });
        }
        fromIndex = end;
      }
    }
  };

  // Core skeleton phrases take precedence so invariants are never dimmed as shell.
  register(corePhrases, 'core_skeleton', '核心结构骨架');
  register(shellPhrases, 'surface_shell', '表面情境干扰壳');
  claimed.sort((a, b) => a.start - b.start);
  return claimed;
}

function segmentByClauses(prompt: string, invariants: readonly string[]): ShellStripSegment[] {
  const rawClauses = prompt.split(/(?<=[。！？；\n])/u).filter(part => part.length > 0);
  const clauses: string[] = [];
  for (const chunk of rawClauses) {
    if (chunk.length > 36 && /[，,]/u.test(chunk)) {
      clauses.push(...chunk.split(/(?<=[，,])/u).filter(part => part.length > 0));
    } else {
      clauses.push(chunk);
    }
  }
  const hasCoreIndex = clauses.findIndex(
    clause => invariants.some(inv => clause.includes(inv)) || CORE_SKELETON_PATTERN.test(clause),
  );
  return clauses.map((clause, index) => {
    const matchedInvariant = invariants.find(inv => clause.includes(inv));
    if (matchedInvariant) {
      return { id: `seg-${index}`, text: clause, role: 'core_skeleton', reason: `不变量「${matchedInvariant}」` };
    }
    if (CORE_SKELETON_PATTERN.test(clause)) {
      return { id: `seg-${index}`, text: clause, role: 'core_skeleton', reason: '结构约束与求解目标' };
    }
    if (SURFACE_SHELL_PATTERN.test(clause)) {
      return { id: `seg-${index}`, text: clause, role: 'surface_shell', reason: '表面情境包装壳' };
    }
    if (hasCoreIndex > 0 && index < hasCoreIndex && clause.trim().length >= 8) {
      return { id: `seg-${index}`, text: clause, role: 'surface_shell', reason: '前置情境铺垫' };
    }
    return { id: `seg-${index}`, text: clause, role: 'neutral' };
  });
}

function normalizeLink(link: ShellStripTraceLink | null | undefined): ShellStripTraceLink | null {
  if (!link) return null;
  const title = link.title.trim();
  const href = link.href.trim();
  if (!title || !href) return null;
  return {
    id: link.id,
    title,
    href,
    ...(link.masteryStatus !== undefined ? { masteryStatus: link.masteryStatus } : {}),
  };
}

/**
 * Pure non-destructive projection for H1 「怪物题剥壳归宗」.
 * Concatenating `segments.map(s => s.text)` always reproduces `input.prompt` verbatim.
 */
export function projectMonsterShellStrip(input: MonsterShellStripInput): MonsterShellStripProjection {
  const prompt = input.prompt;
  const preservedInvariants = cleanTokens(input.preservedInvariants);
  const explicitCore = cleanTokens(input.coreSkeletonPhrases);
  const explicitShell = cleanTokens(input.surfaceShellPhrases);
  const spans = collectExplicitSpans(prompt, explicitCore, explicitShell);

  let segments: ShellStripSegment[];
  if (spans.length > 0) {
    segments = [];
    let cursor = 0;
    let seq = 0;
    for (const span of spans) {
      if (span.start > cursor) {
        segments.push({ id: `seg-${seq++}`, text: prompt.slice(cursor, span.start), role: 'neutral' });
      }
      segments.push({
        id: `seg-${seq++}`,
        text: prompt.slice(span.start, span.end),
        role: span.role,
        reason: span.reason,
      });
      cursor = span.end;
    }
    if (cursor < prompt.length) {
      segments.push({ id: `seg-${seq++}`, text: prompt.slice(cursor), role: 'neutral' });
    }
  } else {
    segments = segmentByClauses(prompt, preservedInvariants);
  }

  const surfaceShellSegments = segments.filter(s => s.role === 'surface_shell');
  const coreSkeletonSegments = segments.filter(s => s.role === 'core_skeleton');
  const totalChars = Math.max(1, prompt.trim().length);
  const shellChars = surfaceShellSegments.reduce((sum, s) => sum + s.text.trim().length, 0);
  const shellRatio = Math.round((Math.min(shellChars, totalChars) / totalChars) * 1000) / 1000;
  const skeletonSummary = coreSkeletonSegments.length > 0
    ? coreSkeletonSegments.map(s => s.text.trim()).join(' ').slice(0, 180)
    : prompt.trim().slice(0, 180);

  return {
    methodVersion: 'content/monster-shell-strip@1',
    questionId: input.questionId,
    title: input.title.trim(),
    segments,
    surfaceShellSegments,
    coreSkeletonSegments,
    preservedInvariants,
    archetypeRef: normalizeLink(input.archetypeRef),
    archivedClassroomRef: normalizeLink(input.archivedClassroomRef),
    shellRatio,
    defaultStripped: false,
    generatedVariantCount: 0,
    requiresTimedQuiz: false,
    skeletonSummary,
  };
}
