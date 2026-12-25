import { examScopeTitle } from '@mangekyo/contracts';
import { getStrategicBlankScopeIds, type TriagePolicy } from './triage-policy.ts';
import { hasActiveGoal, type PlanGoal } from './goal-values.ts';
import type { Campaign, PlanRule } from './rules.ts';
import { dayDistance, isValidIsoDay, localDay, safeTimeZone, trimmedStr } from './validation.ts';

export type CampaignPhase = 'steady' | 'sprint' | 'decompress';
export type MicroTimeBucket = '3min' | '15min' | '45min+';
export type MicroInputMode = 'one_hand' | 'any';
export type CampaignStateInput = {
  readonly now: string;
  readonly timeZone?: string;
  readonly rules?: readonly PlanRule[];
  readonly deadlines?: readonly { readonly ref: string; readonly at: string; readonly title?: string }[];
  readonly goals?: readonly Readonly<PlanGoal>[];
  readonly manualOverride?: CampaignPhase | 'recovery' | null;
  readonly sprintWindowDays?: number;
  readonly decompressWindowDays?: number;
};
export type CampaignStateView = {
  readonly phase: CampaignPhase;
  readonly source: 'manual' | 'rule' | 'deadline' | 'default';
  readonly label: string;
  readonly description: string;
  readonly daysToExam: number | null;
  readonly daysSinceExam: number | null;
  readonly activeExamRef?: string;
  readonly activeExamDate?: string;
  readonly policy: {
    readonly maxNewLoad: 'normal' | 'restricted' | 'paused';
    readonly focusKinds: readonly string[];
    readonly suppressHeavyNewTasks: boolean;
    readonly prioritizeCheatsheetAndArchetypes: boolean;
  };
};
export type MicroActivityCandidate = {
  readonly id: string;
  readonly minutes: number;
  readonly input?: 'tap' | 'voice' | 'write';
  readonly oneHandFriendly?: boolean;
  readonly kind?: string;
  readonly title?: string;
};
export type PostExamReturnReceipt = {
  readonly runId?: string;
  readonly page?: number;
  readonly materialId: string;
  readonly returnedAt: string;
  readonly subject?: string | null;
  readonly teachingAuthorized: boolean;
  readonly originalHref: string;
};
export type PostExamAutopsyInput = {
  readonly now: string;
  readonly timeZone?: string;
  readonly examDates: readonly { readonly date: string; readonly ref: string; readonly scope: readonly string[] }[];
  readonly receipts: readonly PostExamReturnReceipt[];
  readonly policy: TriagePolicy | null;
  readonly losses: readonly {
    readonly materialId: string; readonly scopeId: string; readonly correction?: { title: string; href: string };
  }[];
};
export type PostExamAutopsy = {
  readonly state: 'none' | 'window' | 'archived';
  readonly examRef: string | null;
  readonly examDate: string | null;
  readonly firstReturnedAt: string | null;
  readonly latestReturnedAt: string | null;
  readonly windowEndsAt: string | null;
  readonly returnedCount: number;
  readonly exposure: 'none' | 'consented';
  readonly originalHref: string | null;
  readonly originals: readonly { originalHref: string; exposure: 'none' | 'consented'; paper?: number; page?: number }[];
  readonly correction: { readonly title: string; readonly href: string } | null;
  readonly lossScopes?: readonly { scopeId: string }[];
};

type ExamDate = { readonly date: string; readonly ref: string; readonly priority: number };

const PHASE_META: Readonly<Record<CampaignPhase, { label: string; description: string; policy: CampaignStateView['policy'] }>> = {
  steady: {
    label: '日常稳步', description: '按当前节奏推进，保留适量新内容与巩固练习。',
    policy: {
      maxNewLoad: 'normal', focusKinds: ['review', 'practice', 'lesson'],
      suppressHeavyNewTasks: false, prioritizeCheatsheetAndArchetypes: false,
    },
  },
  sprint: {
    label: '考前聚焦', description: '收敛新内容，主攻高频失分点、母题与错题回炉。',
    policy: {
      maxNewLoad: 'restricted', focusKinds: ['archetype', 'first-aid', 'timed'],
      suppressHeavyNewTasks: false, prioritizeCheatsheetAndArchetypes: true,
    },
  },
  decompress: {
    label: '考后复盘减压', description: '先复盘预料内与意外失分，暂缓高负荷新任务，恢复稳定节奏。',
    policy: {
      maxNewLoad: 'paused', focusKinds: ['recovery', 'review', 'reflection'],
      suppressHeavyNewTasks: true, prioritizeCheatsheetAndArchetypes: false,
    },
  },
};
const TAPER_META = {
  taper: {
    label: '考前减量', description: '考前 72 小时减量：只做短平快保分回看，暂停推新课。',
    policy: {
      maxNewLoad: 'paused' as const, focusKinds: ['first-aid', 'review'],
      suppressHeavyNewTasks: true, prioritizeCheatsheetAndArchetypes: true,
    },
  },
  quiet: {
    label: '考前安静夜', description: '考前 24 小时安静回看：只留真实错因防雷卡，安心休息。',
    policy: {
      maxNewLoad: 'paused' as const, focusKinds: ['first-aid'],
      suppressHeavyNewTasks: true, prioritizeCheatsheetAndArchetypes: true,
    },
  },
};
const HEAVY_KINDS = new Set(['exam', 'simulation', 'mock', 'timed', 'lesson', 'practice', 'drill']);
const phaseOf = (value: Campaign | CampaignPhase): CampaignPhase => (value === 'recovery' ? 'decompress' : value);
const windowDays = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;

export const isOneHandAllowed = (item: Pick<MicroActivityCandidate, 'oneHandFriendly' | 'input'>) =>
  item.oneHandFriendly !== false && (item.oneHandFriendly === true || item.input === 'tap' || item.input === 'voice');
export const isHeavyForDecompress = (item: Pick<MicroActivityCandidate, 'kind' | 'minutes'>) =>
  item.kind === 'exam' || (item.kind !== undefined && HEAVY_KINDS.has(item.kind) && item.minutes > 20);

function examDates(input: CampaignStateInput, timeZone: string): ExamDate[] {
  const byDate = new Map<string, ExamDate>();
  const add = (entry: ExamDate) => {
    const prev = byDate.get(entry.date);
    if (!prev || entry.priority > prev.priority || (entry.priority === prev.priority && entry.ref < prev.ref))
      byDate.set(entry.date, entry);
  };
  for (const r of input.rules ?? [])
    if (r.kind === 'exam' && isValidIsoDay(r.date)) add({ date: r.date, ref: `exam:${r.date}`, priority: 3 });
  for (const d of input.deadlines ?? []) {
    const date = localDay(d.at, timeZone);
    if (date) add({ date, ref: trimmedStr(d.ref) || `deadline:${date}`, priority: 2 });
  }
  for (const g of input.goals ?? []) {
    if (!hasActiveGoal(g)) continue;
    const date = g.text.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
    if (date && isValidIsoDay(date)) add({ date, ref: `goal:${g.id || date}`, priority: 1 });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export function campaignWindow(
  input: Pick<CampaignStateInput, 'rules' | 'manualOverride' | 'sprintWindowDays' | 'decompressWindowDays'>,
  daysToExam: number | null, daysSinceExam: number | null,
): Pick<CampaignStateView, 'phase' | 'source'> {
  if (input.manualOverride != null) return { phase: phaseOf(input.manualOverride), source: 'manual' };
  const saved = input.rules?.findLast(r => r.kind === 'campaign')?.campaign;
  const recovering = daysSinceExam !== null && daysSinceExam >= 1 && daysSinceExam <= windowDays(input.decompressWindowDays, 2);
  const stale = (daysToExam !== null && daysToExam <= 3 && saved === 'steady') ||
    (daysToExam === null && daysSinceExam !== null && saved === 'sprint');
  if (saved && !stale) return { phase: phaseOf(saved), source: 'rule' };
  if (daysToExam !== null && daysToExam <= windowDays(input.sprintWindowDays, 14)) return { phase: 'sprint', source: 'deadline' };
  return recovering ? { phase: 'decompress', source: 'deadline' } : { phase: 'steady', source: 'default' };
}

// 调用方已按日期升序排列。保留同日考试的顺序，待考取首场，已考取末场。
export function examClock<T extends { date: string }>(dates: readonly T[], today: string | undefined) {
  const upcoming = today ? dates.find(e => e.date >= today) : undefined;
  const previous = today ? dates.findLast(e => e.date < today) : undefined;
  const daysToExam = today && upcoming ? dayDistance(today, upcoming.date) : null;
  const daysSinceExam = today && previous ? dayDistance(previous.date, today) : null;
  return { upcoming, previous, daysToExam, daysSinceExam };
}

export function resolveCampaignState(input: CampaignStateInput): CampaignStateView {
  const timeZone = safeTimeZone(input.timeZone, 'Asia/Shanghai');
  const today = localDay(input.now, timeZone);
  const dates = examDates(input, timeZone);
  const { upcoming, previous, daysToExam, daysSinceExam } = examClock(dates, today);
  // 冲刺状态只在没有下场考试时减压。今天的排程在远期考试前仍可安排考后复盘。
  const { phase, source } = campaignWindow(input, daysToExam, upcoming ? null : daysSinceExam);
  const inTaperWindow = daysToExam !== null && daysToExam <= 3;
  const active = phase === 'sprint' ? upcoming : phase === 'decompress' ? previous : (upcoming ?? previous);
  const meta = phase === 'sprint' && inTaperWindow ? (daysToExam <= 1 ? TAPER_META.quiet : TAPER_META.taper) : PHASE_META[phase];
  const description = phase === 'sprint' && daysToExam !== null && daysToExam >= 4 && daysToExam <= 14
    ? `距考 4–14 天：${meta.description}`
    : meta.description;
  return {
    phase, source, ...meta, description, daysToExam, daysSinceExam,
    ...(active ? { activeExamRef: active.ref, activeExamDate: active.date } : {}),
  };
}

export function projectPostExamAutopsy(input: PostExamAutopsyInput): PostExamAutopsy {
  const timeZone = safeTimeZone(input.timeZone, 'Asia/Shanghai');
  const today = localDay(input.now, timeZone);
  const none: PostExamAutopsy = {
    state: 'none',
    examRef: null,
    examDate: null,
    firstReturnedAt: null,
    latestReturnedAt: null,
    windowEndsAt: null,
    returnedCount: 0,
    exposure: 'none',
    originalHref: null,
    originals: [],
    correction: null,
  };
  if (!today || !input.receipts.length || !input.examDates.length) return none;
  const nowMs = Date.parse(input.now);
  const rows = input.receipts
    .map(r => ({ ...r, ms: Date.parse(r.returnedAt) }))
    .filter(r => Number.isFinite(r.ms) && r.ms <= nowMs)
    .sort((a, b) => a.ms - b.ms);
  if (!rows.length) return none;
  const exams = input.examDates.filter(e => isValidIsoDay(e.date) && e.date <= today).sort((a, b) => b.date.localeCompare(a.date));
  const canMatchReturn = (examDate: string, day: string) => examDate <= day && dayDistance(examDate, day) <= 8;
  const batches = Map.groupBy(rows, r => r.runId ? 'run:' + r.runId : 'source:' + r.materialId);
  const grouped = [...batches.values()].flatMap(pages => {
    const first = pages[0]!;
    const day = localDay(first.returnedAt, timeZone);
    const exam = day && exams.find(e => canMatchReturn(e.date, day));
    return exam ? [{ first, pages, exam }] : [];
  });
  const exam = grouped.at(-1)?.exam;
  if (!exam) return none;
  const papers = grouped.filter(entry => entry.exam === exam);
  const inGroup = papers.flatMap(paper => paper.pages);
  const first = papers[0]!.first;
  const latest = papers.at(-1)!.first;
  const windowEndsMs = latest.ms + 48 * 3_600_000;
  const inWindow = nowMs <= windowEndsMs;
  // The original can still be opened when overlapping return windows make attribution ambiguous.
  const scope = new Set(exam.scope.map(examScopeTitle));
  const materials = new Map(inGroup.filter(r => r.teachingAuthorized).map(r => [r.materialId, localDay(r.returnedAt, timeZone)]));
  const losses = inWindow ? input.losses.filter(r => {
    const day = materials.get(r.materialId), subject = examScopeTitle(r.scopeId);
    if (!day || !scope.has(subject)) return false;
    return !exams.some(other => other !== exam && canMatchReturn(other.date, day) &&
      (!other.scope.length || other.scope.some(value => examScopeTitle(value) === subject)));
  }) : [];
  const planned = input.policy && new Set([...getStrategicBlankScopeIds(input.policy)].map(examScopeTitle));
  const corrections = new Map<string, NonNullable<PostExamAutopsy['correction']>>();
  for (const loss of losses) {
    if (loss.correction && planned && !planned.has(examScopeTitle(loss.scopeId)) && !corrections.has(loss.materialId)) {
      corrections.set(loss.materialId, loss.correction);
    }
  }
  // 旧客户端只有一个原件入口，让它和订正来自同一卷。窗口仍按最后一次返卷计算。
  const primary = inGroup.findLast(r => corrections.has(r.materialId)) ?? inGroup.findLast(r => r.teachingAuthorized) ?? latest;
  return {
    state: inWindow ? 'window' : 'archived',
    examRef: exam.ref,
    examDate: exam.date,
    firstReturnedAt: new Date(first.ms).toISOString(),
    latestReturnedAt: new Date(latest.ms).toISOString(),
    windowEndsAt: new Date(windowEndsMs).toISOString(),
    returnedCount: papers.length,
    originals: papers.flatMap(({ pages }, index) =>
      pages.toSorted((a, b) => (a.page ?? 0) - (b.page ?? 0)).map(r => ({
        originalHref: r.originalHref, exposure: r.teachingAuthorized ? 'consented' as const : 'none' as const,
        ...(r.page && { page: r.page }), ...(inGroup.length > papers.length && { paper: index + 1 }),
      }))),
    exposure: primary.teachingAuthorized ? 'consented' : 'none',
    originalHref: primary.originalHref,
    correction: corrections.get(primary.materialId) ?? null,
    ...(losses.length && { lossScopes: losses.map(({ scopeId }) => ({ scopeId })) }),
  };
}

export function filterMicroActivities<T extends MicroActivityCandidate>(
  candidates: readonly T[],
  filter: { readonly bucket?: MicroTimeBucket; readonly inputMode: MicroInputMode; readonly campaignPhase?: CampaignPhase },
) {
  const limit = filter.bucket === '3min' ? 3 : filter.bucket === '15min' ? 15 : Number.POSITIVE_INFINITY;
  const filteredOut: { id: string; reason: 'over_duration' | 'requires_writing' | 'paused_by_decompress'; reasonLabel: string }[] = [];
  const admitted: T[] = [];
  for (const c of candidates) {
    const reason =
      filter.bucket !== undefined && (!Number.isFinite(c.minutes) || c.minutes <= 0)
        ? { reason: 'over_duration' as const, reasonLabel: '时长无效' }
        : filter.bucket === '45min+' && c.minutes < 45
          ? { reason: 'over_duration' as const, reasonLabel: '不足 45 分钟长时段' }
          : filter.inputMode === 'one_hand' && !isOneHandAllowed(c)
            ? { reason: 'requires_writing' as const, reasonLabel: '需手写或完整输入' }
            : c.minutes > limit
              ? { reason: 'over_duration' as const, reasonLabel: '超出当前碎片时长' }
              : filter.campaignPhase === 'decompress' && isHeavyForDecompress(c)
                ? { reason: 'paused_by_decompress' as const, reasonLabel: '考后减压期暂缓高负荷新任务' }
                : undefined;
    if (reason) filteredOut.push({ id: c.id, ...reason });
    else admitted.push(c);
  }
  return {
    admitted,
    filteredOut,
    bucketLabel: filter.bucket === undefined ? '不限时长'
      : filter.bucket === '3min' ? '3 分钟碎片' : filter.bucket === '15min' ? '15 分钟碎片' : '45 分钟以上',
    inputModeLabel: filter.inputMode === 'one_hand' ? '单手点选/口述' : '不限输入方式',
  };
}
