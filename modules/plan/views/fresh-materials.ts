import type { FirstCutProjection, FirstCutSlice } from '@mangekyo/module-content/views/source-gap-cut';
import type { PlanCandidate } from './today.ts';
import { instant, object, text } from '../facts/common/fields.ts';
import { DAY_MS, integer } from './validation.ts';

export const freshMaterialWindowDays = 14;

export type FreshMaterialSource = {
  id: string; rev: number; title: string; topic?: string; savedAt: string;
  hasDerivedActivity: boolean; questionCount?: number; redPenErrorCount?: number; goalId?: string;
  firstCut?: FirstCutProjection | null;
  correction?: { numbers: string; intakeRef: string };
};
export type FreshMaterialSummary = { savedAt: string; questionCount?: number; redPenErrorCount?: number };

export function isFirstHourMaterial(candidate: PlanCandidate, nowMs: number): boolean {
  if (!candidate.freshMaterial) return false;
  const age = nowMs - Date.parse(candidate.freshMaterial.savedAt);
  return age >= 0 && age < 3_600_000;
}

export function freshMaterialSummary(input: unknown): FreshMaterialSummary {
  const row = object(input);
  return {
    savedAt: instant(row.savedAt),
    ...(row.questionCount === undefined ? {} : { questionCount: integer(row.questionCount, 0, Number.MAX_SAFE_INTEGER) }),
    ...(row.redPenErrorCount === undefined ? {} : { redPenErrorCount: integer(row.redPenErrorCount, 0, Number.MAX_SAFE_INTEGER) }),
  };
}

type ParsedSource = Omit<FreshMaterialSource, keyof FreshMaterialSummary> & { freshMaterial: FreshMaterialSummary; savedMs: number };

function parseSource(input: unknown): ParsedSource {
  const row = object(input);
  const correction = row.correction === undefined ? undefined : object(row.correction);
  if (typeof row.hasDerivedActivity !== 'boolean') throw new Error('材料衍生状态无效。');
  const source = {
    id: text(row.id),
    rev: integer(row.rev, 1, Number.MAX_SAFE_INTEGER),
    title: text(row.title),
    ...(row.topic === undefined ? {} : { topic: text(row.topic) }),
    hasDerivedActivity: row.hasDerivedActivity,
    ...(correction ? { correction: { numbers: text(correction.numbers), intakeRef: text(correction.intakeRef) } } : {}),
    ...(row.goalId === undefined ? {} : { goalId: text(row.goalId) }),
    ...(row.firstCut == null ? {} : { firstCut: row.firstCut as FirstCutProjection }),
  };
  const freshMaterial = freshMaterialSummary(row);
  return { ...source, freshMaterial, savedMs: Date.parse(freshMaterial.savedAt) };
}

function firstCutCard({ id, title }: ParsedSource, cut: FirstCutSlice) {
  const pages = cut.pageFrom === null ? null
    : `第 ${cut.pageFrom}${cut.pageTo === null || cut.pageTo === cut.pageFrom ? '' : `–${cut.pageTo}`} 页`;
  const query = new URLSearchParams({
    cut: cut.id, cutHeading: cut.heading, cutMinutes: String(cut.estimatedMinutes),
    cutReason: cut.anchorReason, cutQuote: cut.excerpt, fulltext: '1', ...(pages ? { cutPages: pages } : {}),
  });
  return {
    href: `/materials/saved/${encodeURIComponent(id)}?${query}#:~:text=${encodeURIComponent(cut.excerpt.slice(0, 40))}`,
    title: pages ? `《${title}》只先看${pages}（${cut.heading}）· 约 ${cut.estimatedMinutes} 分钟`
      : `《${title}》只先读「${cut.heading}」主干段 · 约 ${cut.estimatedMinutes} 分钟`,
  };
}

function materialReview(s: ParsedSource, cut?: FirstCutSlice): PlanCandidate {
  const { redPenErrorCount: errors = 0, questionCount: questions = 0 } = s.freshMaterial;
  const card = cut ? firstCutCard(s, cut) : null;
  const estimate = errors ? 4 + errors * 2 : questions ? 4 + Math.ceil(questions / 2) : 6;
  const minutes = cut?.estimatedMinutes ?? Math.min(10, estimate);
  const ref = `material:${s.id}@${s.rev}`;
  return {
    id: ref,
    title: card?.title ?? (errors ? `复盘刚拍《${s.title}》里的 ${errors} 道错题` : `梳理刚交入的《${s.title}》`),
    topic: s.topic ?? s.title,
    kind: 'review',
    minutes,
    durationBasis: cut ? '只切这一小段，读完就收口，不铺开整章。'
      : errors ? `原件标出 ${errors} 处错题，先安排 ${minutes} 分钟小步复盘。`
      : questions ? `原件约含 ${questions} 题，先安排 ${minutes} 分钟梳理并选切入点。`
      : '刚交入原件尚无作答估时，暂按 6 分钟快速梳理估算。',
    input: 'tap',
    open: { kind: 'material', id: s.id, rev: s.rev },
    reason: s.correction
      ? `因为你更正了第 ${s.correction.numbers} 题，原答已核验判对，这次不再安排回练。${cut?.anchorReason ?? '先梳理这份原件。'}`
      : cut?.anchorReason ?? (errors ? `刚交入的材料标出 ${errors} 处错题且尚未生成练习或对话，直接从原件切入复盘。`
      : questions ? `刚交入这份含 ${questions} 题的原件且尚未生成练习或课堂，先快速梳理再决定下一步。`
      : '用这份笔记出几道摸底题，看看还有哪里没弄懂。'),
    evidence: s.correction ? [ref, s.correction.intakeRef] : [ref],
    delayImpact: '推迟后，刚交入的原件会沉淀在材料库里，容易错过趁热梳理与切入练习的窗口。',
    ...(s.goalId === undefined ? {} : { goalId: s.goalId }),
    ...(card ? { firstCut: { href: card.href } } : {}),
    freshMaterial: s.freshMaterial,
  };
}

export function projectFreshMaterialCandidates(
  sources: readonly FreshMaterialSource[], now: string, options?: { windowDays?: number },
): PlanCandidate[] {
  const nowMs = Date.parse(instant(now));
  const maxAgeMs = (options?.windowDays === undefined ? freshMaterialWindowDays : integer(options.windowDays, 1, 90)) * DAY_MS;
  const latest = new Map<string, ParsedSource>();
  for (const s of sources.map(parseSource)) {
    const h = latest.get(s.id);
    if (!h || s.rev > h.rev || (s.rev === h.rev && s.savedMs > h.savedMs)) latest.set(s.id, s);
  }
  const ordered = [...latest.values()]
    .filter(s => !s.hasDerivedActivity && s.savedMs <= nowMs && nowMs - s.savedMs <= maxAgeMs)
    .sort((a, b) => b.savedMs - a.savedMs || a.id.localeCompare(b.id));
  let cutUsed = false;
  return ordered.map(s => {
    const cut = cutUsed ? undefined : s.firstCut?.slices[0];
    if (cut) cutUsed = true;
    return materialReview(s, cut);
  });
}
