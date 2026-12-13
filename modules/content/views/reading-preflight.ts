import { restrictedReadingPreset } from './mastered-transfer-bridge.ts';
import { compact, dedupeBy, hasPurpose, ulidPattern } from './parse.ts';

export const READING_PREFLIGHT_VERSION = 'reading_preflight@1' as const;

export type VerbatimGroundingCheck = {
  readonly grounded: boolean; readonly verdict: 'grounded' | 'altered' | 'ungrounded';
  readonly totalSentences: number; readonly matchedSentences: number; readonly matchRatio: number;
  readonly ungroundedSentences: readonly string[]; readonly reason: string;
};
export type ReadingSectionInput = {
  readonly id: string; readonly heading: string; readonly density: 'high' | 'medium' | 'low';
  readonly coreClaim: string; readonly optionalDetail?: boolean | undefined;
  readonly jumpStep?: { readonly from: string; readonly to: string; readonly bridge: string } | undefined;
  readonly terms?: readonly { readonly term: string; readonly symbol?: string | undefined; readonly plainMeaning: string }[] | undefined;
  readonly prereqIds?: readonly string[] | undefined;
};
export type LearnerPrereqMastery = {
  readonly state: 'observed' | 'unknown'; readonly status: 'weak' | 'shaky' | 'steady';
  readonly label?: string | undefined; readonly patchHint?: string | undefined;
};
export type ReadingPreflightInput = {
  readonly materialId: string; readonly title: string; readonly sections: readonly ReadingSectionInput[];
  readonly learnerMastery?: Readonly<Record<string, LearnerPrereqMastery>> | undefined;
};
export type SkimRouteStep = { readonly sectionId: string; readonly heading: string; readonly action: 'read_carefully' | 'skim' | 'reference_only'; readonly reason: string };
export type TermDecoderItem = { readonly term: string; readonly symbol?: string | undefined; readonly plainMeaning: string };
export type PrereqMicroPatch = { readonly prereqId: string; readonly label: string; readonly status: 'weak' | 'shaky'; readonly patch: string };
export type StepBridgeTapeItem = { readonly sectionId: string; readonly heading: string; readonly from: string; readonly to: string; readonly bridge: string };
export type ReadingPreflightSheet = {
  readonly methodVersion: typeof READING_PREFLIGHT_VERSION; readonly materialId: string; readonly title: string;
  readonly collapsible: true; readonly hasPreReadingQuiz: false;
  readonly skimRoute: readonly SkimRouteStep[]; readonly termDecoder: readonly TermDecoderItem[];
  readonly prereqMicroPatches: readonly PrereqMicroPatch[]; readonly stepBridgeTape: readonly StepBridgeTapeItem[];
};

const MAX_PREREQ_MICRO_PATCHES = 2;
const normalizeVerbatim = (raw: string) => raw.replace(/\r\n?/g, '\n').replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, '').trim();
const splitSentences = (raw: string) => raw.split(/[。！？!?\n]+/u).map(p => p.trim()).filter(p => p.length >= 2);
const statusOrder = (a: 'weak' | 'shaky', b: 'weak' | 'shaky') => (a === b ? 0 : a === 'weak' ? -1 : 1);

/** Verifies that an authored excerpt and cited quotes appear verbatim in the canonical passage. */
export function verifyVerbatimGrounding(authoredExcerpt: string, canonicalPassage: string, citedQuotes: readonly string[] = []): VerbatimGroundingCheck {
  const normSource = normalizeVerbatim(canonicalPassage);
  if (!normSource) {
    return { grounded: false, verdict: 'ungrounded', totalSentences: 0, matchedSentences: 0, matchRatio: 0, ungroundedSentences: [], reason: '缺少可核验权威原文，拒绝凭记忆出题。' };
  }
  const units = [...splitSentences(authoredExcerpt), ...citedQuotes.flatMap(splitSentences)];
  if (!units.length) {
    const trimmed = authoredExcerpt.trim();
    const ok = Boolean(trimmed) && normSource.includes(normalizeVerbatim(trimmed));
    return {
      grounded: ok, verdict: ok ? 'grounded' : 'ungrounded', totalSentences: trimmed ? 1 : 0,
      matchedSentences: ok ? 1 : 0, matchRatio: ok ? 1 : 0, ungroundedSentences: ok || !trimmed ? [] : [trimmed],
      reason: ok ? '选段与权威原文逐字一致。' : '选段为空或未命中权威原文。',
    };
  }
  const ungrounded = units.filter(s => !normalizeVerbatim(s) || !normSource.includes(normalizeVerbatim(s)));
  const matched = units.length - ungrounded.length;
  const grounded = ungrounded.length === 0;
  return {
    grounded, verdict: grounded ? 'grounded' : matched > 0 ? 'altered' : 'ungrounded',
    totalSentences: units.length, matchedSentences: matched, matchRatio: grounded ? 1 : Number((matched / units.length).toFixed(4)),
    ungroundedSentences: ungrounded,
    reason: grounded ? `全部 ${units.length} 句均通过权威原文逐字核验（0 杜撰）。` : `检测到 ${ungrounded.length}/${units.length} 句未在权威原文中逐字出现，已阻断出题。`,
  };
}

/** Builds a collapsible chapter-top reading preflight sheet with zero pre-reading quizzes. */
export function buildReadingPreflight(input: ReadingPreflightInput): ReadingPreflightSheet {
  const skimRoute: SkimRouteStep[] = input.sections.map(sec => sec.optionalDetail
    ? { sectionId: sec.id, heading: sec.heading, action: 'reference_only', reason: '拓展细节或证明附录，首遍可跳过，需要时查表。' }
    : sec.density === 'high'
      ? { sectionId: sec.id, heading: sec.heading, action: 'read_carefully', reason: `核心高密段：${sec.coreClaim}` }
      : { sectionId: sec.id, heading: sec.heading, action: 'skim', reason: `主干过渡段：抓结论「${sec.coreClaim}」即可快速推进。` });
  const masteryMap = input.learnerMastery ?? {};
  const termDecoder = dedupeBy(
    input.sections.flatMap(sec => (sec.terms ?? []).flatMap(item => {
      const term = item.term.trim();
      return term ? [{ term, ...compact({ symbol: item.symbol ? item.symbol.trim() : undefined }), plainMeaning: item.plainMeaning.trim() }] : [];
    })),
    item => `${item.term.toLowerCase()}|${item.symbol ?? ''}`, true,
  );
  const prereqMicroPatches = dedupeBy(
    input.sections.flatMap(sec => (sec.prereqIds ?? []).flatMap(prereqId => {
      const m = masteryMap[prereqId];
      return m && m.state === 'observed' && (m.status === 'weak' || m.status === 'shaky') ? [{
        prereqId, label: m.label?.trim() || prereqId, status: m.status,
        patch: m.patchHint?.trim() || `阅读「${sec.heading}」前用 30 秒回看「${m.label ?? prereqId}」的定义与边界条件。`,
      }] : [];
    })),
    item => item.prereqId, true,
  ).sort((a, b) => statusOrder(a.status, b.status)).slice(0, MAX_PREREQ_MICRO_PATCHES);
  const stepBridgeTape: StepBridgeTapeItem[] = input.sections.flatMap(sec =>
    sec.jumpStep ? [{ sectionId: sec.id, heading: sec.heading, ...sec.jumpStep }] : []);
  return {
    methodVersion: READING_PREFLIGHT_VERSION, materialId: input.materialId, title: input.title,
    collapsible: true, hasPreReadingQuiz: false, skimRoute, termDecoder, prereqMicroPatches, stepBridgeTape,
  };
}

export type ReadingAnswerWitness = { readonly id: string; readonly rev: number; readonly itemId: string; readonly href?: string };
export type ReadingPrerequisite<T> = Omit<PrereqMicroPatch, 'patch'> & { readonly evidence: ReadingAnswerWitness; readonly explanation: T };

type ReadingCandidate<T> = Pick<PrereqMicroPatch, 'prereqId' | 'label'> & {
  readonly relation: number; readonly state: 'observed' | 'prior_belief' | 'unknown';
  readonly status: LearnerPrereqMastery['status']; readonly evidence?: ReadingAnswerWitness | undefined; readonly explanations: readonly T[];
};

/** Select only grounded micro-patches. The host supplies one exact explanation per candidate. */
export function selectReadingPrerequisites<T>(candidates: readonly ReadingCandidate<T>[]): readonly ReadingPrerequisite<T>[] {
  const eligible = candidates.flatMap(({ prereqId, label, relation, state, status, evidence, explanations }) =>
    state === 'observed' && (status === 'weak' || status === 'shaky') && evidence && explanations.length === 1
      ? [{ prereqId, label, status, evidence, explanation: explanations[0]!, relation }] : []);
  eligible.sort((a, b) => statusOrder(a.status, b.status) || b.relation - a.relation || a.prereqId.localeCompare(b.prereqId));
  return dedupeBy(eligible, r => r.prereqId, true).slice(0, MAX_PREREQ_MICRO_PATCHES).map(({ relation: _relation, ...row }) => row);
}

export type ReadingBlock = { readonly id: string; readonly text: string };
type InlineCandidate = ReadingCandidate<{ readonly quote: string; readonly href?: string }> & {
  readonly aliases?: readonly string[];
  readonly purpose: readonly string[];
  readonly purposePreset?: unknown;
  readonly boundary?: string | undefined;
};

const visibleProse = (text: string) => text
  .replace(/<!--[\s\S]*?-->|\[pin:[^\]]+\]/gu, ' ')
  .replace(/!?\[([^\]]*)\]\([^)]+\)/gu, '$1')
  .trim();

export function readingSentence(quote: string) {
  const prose = visibleProse(quote);
  if (/^>\s*\[!|^\s*[[{`]|"(?:[^"]+)"\s*:|\b(?:blockId|sourceUse|accessEpoch|factId|prereqId)\b/u.test(prose)) return;
  const line = prose.split(/\r?\n/u).find(row => row.trim() && !/^\s*#/u.test(row))?.trim();
  const sentence = line?.split(/(?<=[。！？!?])|(?<=\.)\s+/u)[0]?.trim();
  return sentence && sentence.length <= 140 ? sentence : undefined;
}

// Keep Latin terms and TeX commands whole (e.g. "sin" must not match "sinh").
function mentions(text: string, name: string) {
  if (!name) return false;
  const word = /[a-zA-Z0-9_]/;
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    if (word.test(name[0]!) && word.test(text[at - 1] ?? '')) continue;
    if (word.test(name.at(-1)!) && word.test(text[at + name.length] ?? '')) continue;
    return true;
  }
  return false;
}

/** One page-wide selection, in rendered reading order. Never use proximity as a substitute for a reference. */
export function projectReadingMicroPatches(blocks: readonly ReadingBlock[], candidates: readonly InlineCandidate[]) {
  const displayBlocks = blocks.flatMap((block, index) => {
    const text = visibleProse(block.text);
    return !text || /^>\s*\[!(?:check|example)\]/iu.test(text) ? [] : [{ id: block.id, index, text }];
  });
  const anchored = candidates.flatMap(c => {
    if (ulidPattern.test(c.label) || readingSentence(c.label) !== c.label || !hasPurpose(c.purpose, 'teaching') ||
      c.purpose.some(restrictedReadingPreset) || restrictedReadingPreset(c.purposePreset)) return [];
    const first = displayBlocks.find(block => [c.label, ...(c.aliases ?? [])].some(name => mentions(block.text, name.trim())));
    if (!first) return [];
    const explanations = c.explanations.flatMap(source => {
      const definition = readingSentence(source.quote);
      return definition ? [{
        blockId: first.id, blockIndex: first.index, definition,
        boundary: c.boundary && readingSentence(c.boundary), href: source.href,
      }] : [];
    });
    return explanations.length === c.explanations.length ? [{ ...c, explanations }] : [];
  });
  const prereqMicroPatches = [...selectReadingPrerequisites(anchored)]
    .sort((a, b) => a.explanation.blockIndex - b.explanation.blockIndex)
    .map(({ prereqId, label, explanation: { blockId, definition, boundary, href } }) => ({
      blockId, prereqId, label, definition, ...compact({ boundary, href }),
    }));
  return { hasPreReadingQuiz: false, neverWritesMastery: true, prereqMicroPatches } as const;
}
