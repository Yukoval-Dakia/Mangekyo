import type { FirstCutProjection, FirstCutSlice } from '@mangekyo/module-content/views/source-gap-cut';
import type { PlanCandidate } from './today.ts';
import { DAY_MS, instant, integer, object, text } from './validation.ts';

export const freshMaterialWindowDays = 14;

export type FreshMaterialSource = {
  id: string; rev: number; title: string; topic?: string; savedAt: string;
  hasDerivedActivity: boolean; questionCount?: number; redPenErrorCount?: number; goalId?: string;
  firstCut?: FirstCutProjection | null;
  correction?: { numbers: string; intakeRef: string };
};
export type FreshMaterialSummary = { savedAt: string; questionCount?: number; redPenErrorCount?: number };

export function freshMaterialSummary(input: unknown): FreshMaterialSummary {
  const row = object(input);
  return {
    savedAt: instant(row.savedAt),
    ...(row.questionCount === undefined ? {} : { questionCount: integer(row.questionCount, 0, Number.MAX_SAFE_INTEGER) }),
    ...(row.redPenErrorCount === undefined ? {} : { redPenErrorCount: integer(row.redPenErrorCount, 0, Number.MAX_SAFE_INTEGER) }),
  };
}

function parseSource(input: unknown): FreshMaterialSource {
  const row = object(input);
  const correction = row.correction === undefined ? undefined : object(row.correction);
  if (typeof row.hasDerivedActivity !== 'boolean') throw new Error('材料衍生状态无效。');
  return {
    id: text(row.id),
    rev: integer(row.rev, 1, Number.MAX_SAFE_INTEGER),
    title: text(row.title),
    ...(row.topic === undefined ? {} : { topic: text(row.topic) }),
    hasDerivedActivity: row.hasDerivedActivity,
    ...(correction ? { correction: { numbers: text(correction.numbers), intakeRef: text(correction.intakeRef) } } : {}),
    ...(row.goalId === undefined ? {} : { goalId: text(row.goalId) }),
    ...(row.firstCut === undefined || row.firstCut === null ? {} : { firstCut: row.firstCut as FirstCutProjection }),
    ...freshMaterialSummary(row),
  };
}

function firstCutHref(id: string, cut: FirstCutSlice) {
  const pages = cut.pageFrom === null ? null
    : `第 ${cut.pageFrom}${cut.pageTo === null || cut.pageTo === cut.pageFrom ? '' : `–${cut.pageTo}`} 页`;
  const query = new URLSearchParams({
    cut: cut.id, cutHeading: cut.heading, cutMinutes: String(cut.estimatedMinutes),
    cutReason: cut.anchorReason, cutQuote: cut.excerpt, fulltext: '1', ...(pages ? { cutPages: pages } : {}),
  });
  return `/materials/saved/${encodeURIComponent(id)}?${query}#:~:text=${encodeURIComponent(cut.excerpt.slice(0, 40))}`;
}

function firstCutTitle(title: string, cut: FirstCutSlice) {
  const pages = cut.pageFrom === null ? null
    : `第 ${cut.pageFrom}${cut.pageTo === null || cut.pageTo === cut.pageFrom ? '' : `–${cut.pageTo}`} 页`;
  return pages ? `《${title}》只先看${pages}（${cut.heading}）· 约 ${cut.estimatedMinutes} 分钟`
    : `《${title}》只先读「${cut.heading}」主干段 · 约 ${cut.estimatedMinutes} 分钟`;
}

export function projectFreshMaterialCandidates(
  sources: readonly FreshMaterialSource[], now: string, options?: { windowDays?: number },
): PlanCandidate[] {
  const nowMs = Date.parse(instant(now));
  const maxAgeMs = (options?.windowDays === undefined ? freshMaterialWindowDays : integer(options.windowDays, 1, 90)) * DAY_MS;
  const latest = new Map<string, FreshMaterialSource>();
  for (const s of sources.map(parseSource)) {
    const h = latest.get(s.id);
    if (!h || s.rev > h.rev || (s.rev === h.rev && Date.parse(s.savedAt) > Date.parse(h.savedAt))) latest.set(s.id, s);
  }
  const ordered = [...latest.values()].sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt) || a.id.localeCompare(b.id));
  const candidates: PlanCandidate[] = [];
  let cutUsed = false;
  for (const s of ordered) {
    if (s.hasDerivedActivity) continue;
    const ageMs = nowMs - Date.parse(s.savedAt);
    if (ageMs < 0 || ageMs > maxAgeMs) continue;
    const errN = s.redPenErrorCount ?? 0;
    const qN = s.questionCount ?? 0;
    const cut = cutUsed ? undefined : s.firstCut?.slices[0];
    if (cut) cutUsed = true;
    const minutes = cut?.estimatedMinutes
      ?? (errN > 0 ? Math.min(10, Math.max(5, 4 + errN * 2)) : qN > 0 ? Math.min(10, Math.max(5, Math.ceil(qN / 2) + 4)) : 6);
    const ref = `material:${s.id}@${s.rev}`;
    candidates.push({
      id: ref,
      title: cut ? firstCutTitle(s.title, cut) : errN > 0 ? `复盘刚拍《${s.title}》里的 ${errN} 道错题` : `梳理刚交入的《${s.title}》`,
      topic: s.topic ?? s.title,
      kind: 'review',
      minutes,
      durationBasis: cut ? '只切这一小段，读完就收口，不铺开整章。'
        : errN > 0 ? `原件标出 ${errN} 处错题，先安排 ${minutes} 分钟小步复盘。`
        : qN > 0 ? `原件约含 ${qN} 题，先安排 ${minutes} 分钟梳理并选切入点。`
        : '刚交入原件尚无作答估时，暂按 6 分钟快速梳理估算。',
      input: 'tap',
      open: { kind: 'material', id: s.id, rev: s.rev },
      reason: s.correction
        ? `因为你更正了第 ${s.correction.numbers} 题，原答已核验判对，这次不再安排回练。${cut?.anchorReason ?? '先梳理这份原件。'}`
        : cut?.anchorReason ?? (errN > 0 ? `刚交入的材料标出 ${errN} 处错题且尚未生成练习或对话，直接从原件切入复盘。`
        : qN > 0 ? `刚交入这份含 ${qN} 题的原件且尚未生成练习或课堂，先快速梳理再决定下一步。`
        : '刚交入的新材料尚未生成练习、课堂或对话，先从这份原件接着学。'),
      evidence: s.correction ? [ref, s.correction.intakeRef] : [ref],
      delayImpact: '推迟后，刚交入的原件会沉淀在材料库里，容易错过趁热梳理与切入练习的窗口。',
      ...(s.goalId === undefined ? {} : { goalId: s.goalId }),
      ...(cut ? { firstCut: { href: firstCutHref(s.id, cut) } } : {}),
      freshMaterial: {
        savedAt: s.savedAt,
        ...(s.questionCount === undefined ? {} : { questionCount: s.questionCount }),
        ...(s.redPenErrorCount === undefined ? {} : { redPenErrorCount: s.redPenErrorCount }),
      },
    });
  }
  return candidates;
}
