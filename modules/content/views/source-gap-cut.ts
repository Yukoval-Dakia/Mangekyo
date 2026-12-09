import { buildReadingPreflight, type ReadingSectionInput } from './reading-preflight.ts';

export const SOURCE_GAP_CUT_VERSION = 'source_gap_cut@1' as const;
/** Weak-point signal projected by the host from cognition@6.1 / active mistake crystals. */
export type SourceGapCutSignal = {
  readonly conceptId: string; readonly label: string; readonly state: 'observed' | 'prior_belief' | 'unknown';
  readonly status: 'weak' | 'shaky' | 'steady'; readonly mistakeLabel?: string;
};
export type SourceGapCutPage = { readonly page: number; readonly text: string };
export type SourceGapCutInput = {
  readonly materialId: string; readonly materialRev: number; readonly title: string;
  readonly learningAuthorized: boolean; readonly questionCount: number; readonly proseBlockRatio: number;
  readonly text: string; readonly pages?: readonly SourceGapCutPage[];
  readonly signals?: readonly SourceGapCutSignal[]; readonly stickyQuotes?: readonly string[];
};
export type FirstCutSlice = {
  readonly id: string; readonly materialId: string; readonly materialRev: number; readonly sourceBlockIds: readonly string[];
  readonly heading: string; readonly pageFrom: number | null; readonly pageTo: number | null;
  readonly excerpt: string; readonly matchedConceptId: string | 'unknown'; readonly matchedConceptLabel: string | null;
  readonly anchorReason: string; readonly estimatedMinutes: number; readonly status: 'ready' | 'fallback_backbone';
};
export type FirstCutProjection = {
  readonly methodVersion: typeof SOURCE_GAP_CUT_VERSION; readonly materialId: string; readonly materialRev: number;
  readonly slices: readonly FirstCutSlice[]; readonly status: 'ready' | 'fallback_backbone' | 'not_applicable';
  readonly reason: string | null;
};

const MAX_CUTS = 2;
const MIN_CHARS = 1200;
const MIN_PAGES = 4;
const PROSE_RATIO = 0.6;
const MATCH_FLOOR = 0.5;
const EXCERPT_CHARS = 120;
type Section = {
  readonly id: string; readonly heading: string; readonly text: string; readonly index: number;
  readonly pageFrom: number | null; readonly pageTo: number | null;
};
const normalize = (raw: string) => raw.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
const firstLine = (text: string) => normalize(text).split('\n')[0]?.slice(0, 32).trim() ?? '';
const tokens = (raw: string) => {
  const set = new Set<string>();
  for (const match of raw.toLowerCase().matchAll(/[\p{Script=Han}]{2,}|[a-z0-9]{2,}/gu)) {
    if (/^\p{Script=Han}/u.test(match[0])) for (let i = 0; i + 1 < match[0].length; i += 1) set.add(match[0].slice(i, i + 2));
    else set.add(match[0]);
  }
  return set;
};
const overlap = (section: ReadonlySet<string>, label: string) => {
  const signal = tokens(label);
  let hit = 0;
  for (const token of signal) if (section.has(token)) hit += 1;
  return signal.size ? hit / signal.size : 0;
};
const charMinutes = (chars: number, min: number, max: number, charsPerMinute: number) =>
  Math.min(max, Math.max(min, Math.ceil(chars / charsPerMinute)));

function sectionize(input: SourceGapCutInput): Section[] {
  const pages = input.pages?.filter(page => normalize(page.text)) ?? [];
  const sections: Section[] = [];
  if (pages.length >= 2) {
    for (let i = 0; i < pages.length; i += 2) {
      const group = pages.slice(i, i + 2);
      sections.push({
        id: `${input.materialId}:p${group[0]!.page}`,
        heading: firstLine(group[0]!.text) || `第 ${group[0]!.page}${group[1] ? `–${group[1].page}` : ''} 页`,
        text: normalize(group.map(page => page.text).join('\n')),
        index: sections.length, pageFrom: group[0]!.page, pageTo: group.at(-1)!.page,
      });
    }
    return sections;
  }
  const text = normalize(input.text);
  const chunks = text.split(/\n(?=#{1,3}\s)/u).filter(chunk => normalize(chunk));
  const grouped: string[][] = [];
  for (const line of text.split('\n')) {
    const heading = /^(?:#{1,3}\s|第[一二三四五六七八九十百\d]+[章节讲部]|chapter\s+\d+)/iu.test(line.trim());
    if (heading) grouped.push([line]);
    else if (grouped.length) grouped.at(-1)!.push(line);
  }
  const raw = chunks.length >= 2 ? chunks
    : grouped.length >= 2 ? grouped.map(lines => lines.join('\n'))
    : text.split(/\n{2,}/u).filter(chunk => normalize(chunk));
  for (const chunk of raw) {
    const clean = normalize(chunk.replace(/^#{1,3}\s*/u, ''));
    if (!clean) continue;
    sections.push({
      id: `${input.materialId}:s${sections.length}`, heading: firstLine(clean) || `第 ${sections.length + 1} 段`,
      text: clean, index: sections.length, pageFrom: pages[0]?.page ?? null, pageTo: pages.at(-1)?.page ?? null,
    });
  }
  return sections;
}

function sliceOf(
  section: Section, input: SourceGapCutInput, status: FirstCutSlice['status'], matchedConceptId: string | 'unknown',
  anchorReason: string, matchedConceptLabel?: string,
) {
  return {
    id: `${section.id}:${status}`, materialId: input.materialId, materialRev: input.materialRev,
    sourceBlockIds: [section.id], heading: section.heading, pageFrom: section.pageFrom, pageTo: section.pageTo,
    excerpt: normalize(section.text).slice(0, EXCERPT_CHARS), matchedConceptId,
    matchedConceptLabel: matchedConceptLabel ?? null, anchorReason, status,
    estimatedMinutes: status === 'ready' ? charMinutes(section.text.length, 8, 12, 380) : charMinutes(section.text.length, 4, 8, 450),
  } satisfies FirstCutSlice;
}

function stickySection(sections: readonly Section[], quotes: readonly string[] | undefined) {
  for (const quote of quotes ?? []) {
    const needle = normalize(quote).slice(0, 40);
    if (needle.length >= 4) {
      const hit = sections.find(section => section.text.includes(needle));
      if (hit) return hit;
    }
  }
  return undefined;
}

function matchedSection(sections: readonly Section[], signals: readonly SourceGapCutSignal[]) {
  let best: { section: Section; signal: SourceGapCutSignal; score: number } | undefined;
  for (const section of sections) {
    const bag = tokens(section.text);
    for (const signal of signals) {
      const weight = signal.status === 'weak' ? 1 : signal.status === 'shaky' ? 0.8 : 0;
      if (signal.state !== 'observed' || weight === 0) continue;
      const score = weight * overlap(bag, signal.label) + (signal.mistakeLabel ? 0.3 * overlap(bag, signal.mistakeLabel) : 0);
      if (score < MATCH_FLOOR) continue;
      if (!best || score > best.score || (score === best.score && section.index < best.section.index)) best = { section, signal, score };
    }
  }
  return best;
}

/** 0-LLM gap-anchored first cut: structure first, match weak concepts/mistakes, hard cap at two slices. */
export function projectFirstCut(input: SourceGapCutInput): FirstCutProjection {
  const base = { methodVersion: SOURCE_GAP_CUT_VERSION, materialId: input.materialId, materialRev: input.materialRev };
  const sections = sectionize(input);
  if (!input.learningAuthorized) return { ...base, slices: [], status: 'not_applicable', reason: '这份原件当前仅保存，未获准学习使用，不切取任何内容。' };
  if (!(input.questionCount === 0 || input.proseBlockRatio >= PROSE_RATIO))
    return { ...base, slices: [], status: 'not_applicable', reason: '这是题册型原件，交给大包划题，不走大块阅读首切。' };
  if (!sections.length || (input.text.length < MIN_CHARS && (input.pages?.length ?? 0) < MIN_PAGES))
    return { ...base, slices: [], status: 'not_applicable', reason: '篇幅还不到大块阅读的切口门槛。' };
  const signals = (input.signals ?? []).filter(signal => signal.state === 'observed' && signal.status !== 'steady');
  const slices: FirstCutSlice[] = [];
  const sticky = stickySection(sections, input.stickyQuotes);
  if (sticky) slices.push(sliceOf(sticky, input, 'ready', 'unknown', '你已亲手标注过这一段，这次不跳走，仍从这里往下读。'));
  const best = matchedSection(sections.filter(section => section.id !== sticky?.id), signals);
  if (best) {
    const mistake = best.signal.mistakeLabel ? `，也接上上次「${best.signal.mistakeLabel}」的错因` : '';
    const reason = best.signal.status === 'weak'
      ? `正好补你「${best.signal.label}」的薄弱缺口${mistake}。`
      : `「${best.signal.label}」还不稳，这一小段能把它重新钉住${mistake}。`;
    slices.push(sliceOf(best.section, input, 'ready', best.signal.conceptId, reason, best.signal.label));
  }
  if (slices.length) return { ...base, slices: slices.slice(0, MAX_CUTS), status: 'ready', reason: null };
  const readingSections: ReadingSectionInput[] = sections.map((section, i) => ({
    id: section.id, heading: section.heading, density: i === 0 ? 'high' : 'low',
    coreClaim: section.text.slice(0, 60), optionalDetail: i > 0,
  }));
  const route = buildReadingPreflight({ materialId: input.materialId, title: input.title, sections: readingSections }).skimRoute;
  const backbone = route.find(step => step.action === 'read_carefully') ?? route[0];
  const section = sections.find(item => item.id === backbone?.sectionId) ?? sections[0]!;
  const reason = `还没找到和你当前薄弱点的交集，先圈住「${section.heading}」这个主干定义段，8 分钟内只读它。`;
  return { ...base, slices: [sliceOf(section, input, 'fallback_backbone', 'unknown', reason)], status: 'fallback_backbone', reason: null };
}

export type SourceGapCutMaterial = {
  readonly materialId: string; readonly materialRev: number; readonly title: string; readonly purpose: readonly string[];
  readonly text: string; readonly pages?: readonly SourceGapCutPage[]; readonly questionCount: number;
  readonly questionChars: number; readonly stickyQuotes?: readonly string[];
};
/** Material-level adapter: purpose gating stays here so {storage} originals never reach the cutter. */
export function sourceGapCutInputForMaterial(material: SourceGapCutMaterial, signals: readonly SourceGapCutSignal[]): SourceGapCutInput {
  return {
    materialId: material.materialId, materialRev: material.materialRev, title: material.title,
    learningAuthorized: material.purpose.includes('teaching') || material.purpose.includes('all'),
    questionCount: material.questionCount,
    proseBlockRatio: material.questionCount === 0 ? 1 : Math.max(0, 1 - material.questionChars / Math.max(1, material.text.length)),
    text: material.text, ...(material.pages === undefined ? {} : { pages: material.pages }),
    ...(signals.length ? { signals } : {}), ...(material.stickyQuotes === undefined ? {} : { stickyQuotes: material.stickyQuotes }),
  };
}
