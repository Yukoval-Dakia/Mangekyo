export const READING_PREFLIGHT_VERSION = 'reading_preflight@1' as const;

export type VerbatimGroundingCheck = {
  readonly grounded: boolean;
  readonly verdict: 'grounded' | 'altered' | 'ungrounded';
  readonly totalSentences: number;
  readonly matchedSentences: number;
  readonly matchRatio: number;
  readonly ungroundedSentences: readonly string[];
  readonly reason: string;
};

export type ReadingSectionInput = {
  readonly id: string;
  readonly heading: string;
  readonly density: 'high' | 'medium' | 'low';
  readonly coreClaim: string;
  readonly optionalDetail?: boolean | undefined;
  readonly jumpStep?: {
    readonly from: string;
    readonly to: string;
    readonly bridge: string;
  } | undefined;
  readonly terms?: readonly {
    readonly term: string;
    readonly symbol?: string | undefined;
    readonly plainMeaning: string;
  }[] | undefined;
  readonly prereqIds?: readonly string[] | undefined;
};

export type LearnerPrereqMastery = {
  readonly state: 'observed' | 'unknown';
  readonly status: 'weak' | 'shaky' | 'steady';
  readonly label?: string | undefined;
  readonly patchHint?: string | undefined;
};

export type ReadingPreflightInput = {
  readonly materialId: string;
  readonly title: string;
  readonly sections: readonly ReadingSectionInput[];
  readonly learnerMastery?: Readonly<Record<string, LearnerPrereqMastery>> | undefined;
};

export type SkimRouteStep = {
  readonly sectionId: string;
  readonly heading: string;
  readonly action: 'read_carefully' | 'skim' | 'reference_only';
  readonly reason: string;
};

export type TermDecoderItem = {
  readonly term: string;
  readonly symbol?: string | undefined;
  readonly plainMeaning: string;
};

export type PrereqMicroPatch = {
  readonly prereqId: string;
  readonly label: string;
  readonly status: 'weak' | 'shaky';
  readonly patch: string;
};

export type StepBridgeTapeItem = {
  readonly sectionId: string;
  readonly heading: string;
  readonly from: string;
  readonly to: string;
  readonly bridge: string;
};

export type ReadingPreflightSheet = {
  readonly methodVersion: typeof READING_PREFLIGHT_VERSION;
  readonly materialId: string;
  readonly title: string;
  readonly collapsible: true;
  readonly hasPreReadingQuiz: false;
  readonly skimRoute: readonly SkimRouteStep[];
  readonly termDecoder: readonly TermDecoderItem[];
  readonly prereqMicroPatches: readonly PrereqMicroPatch[];
  readonly stepBridgeTape: readonly StepBridgeTapeItem[];
};

const MAX_PREREQ_MICRO_PATCHES = 2;

function normalizeVerbatim(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, '')
    .trim();
}

function splitSentences(raw: string): readonly string[] {
  return raw
    .split(/[。！？!?\n]+/u)
    .map(part => part.trim())
    .filter(part => part.length >= 2);
}

/**
 * Verifies that an authored excerpt and optional cited quotes appear verbatim
 * in the fetched canonical public-domain passage. Rejects any hallucinated or
 * altered sentence before question authoring can proceed.
 */
export function verifyVerbatimGrounding(
  authoredExcerpt: string,
  canonicalPassage: string,
  citedQuotes: readonly string[] = [],
): VerbatimGroundingCheck {
  const normSource = normalizeVerbatim(canonicalPassage);
  if (!normSource) {
    return {
      grounded: false,
      verdict: 'ungrounded',
      totalSentences: 0,
      matchedSentences: 0,
      matchRatio: 0,
      ungroundedSentences: [],
      reason: '缺少可核验权威原文，拒绝凭记忆出题。',
    };
  }
  const units = [
    ...splitSentences(authoredExcerpt),
    ...citedQuotes.flatMap(quote => splitSentences(quote)),
  ];
  if (units.length === 0) {
    const trimmed = authoredExcerpt.trim();
    const ok = trimmed.length > 0 && normSource.includes(normalizeVerbatim(trimmed));
    return {
      grounded: ok,
      verdict: ok ? 'grounded' : 'ungrounded',
      totalSentences: trimmed ? 1 : 0,
      matchedSentences: ok ? 1 : 0,
      matchRatio: ok ? 1 : 0,
      ungroundedSentences: ok || !trimmed ? [] : [trimmed],
      reason: ok ? '选段与权威原文逐字一致。' : '选段为空或未命中权威原文。',
    };
  }

  const ungrounded: string[] = [];
  let matched = 0;
  for (const sentence of units) {
    const normSentence = normalizeVerbatim(sentence);
    if (normSentence && normSource.includes(normSentence)) {
      matched += 1;
    } else {
      ungrounded.push(sentence);
    }
  }
  const matchRatio = Number((matched / units.length).toFixed(4));
  if (ungrounded.length === 0) {
    return {
      grounded: true,
      verdict: 'grounded',
      totalSentences: units.length,
      matchedSentences: matched,
      matchRatio: 1,
      ungroundedSentences: [],
      reason: `全部 ${units.length} 句均通过权威原文逐字核验（0 杜撰）。`,
    };
  }
  return {
    grounded: false,
    verdict: matched > 0 ? 'altered' : 'ungrounded',
    totalSentences: units.length,
    matchedSentences: matched,
    matchRatio,
    ungroundedSentences: ungrounded,
    reason: `检测到 ${ungrounded.length}/${units.length} 句未在权威原文中逐字出现，已阻断出题。`,
  };
}

/**
 * Builds a collapsible chapter-top reading preflight sheet with zero pre-reading quizzes
 * and strictly <= 2 prereq micro-patches drawn only from observed weak/shaky prerequisites.
 */
export function buildReadingPreflight(input: ReadingPreflightInput): ReadingPreflightSheet {
  const skimRoute: SkimRouteStep[] = input.sections.map(sec => {
    if (sec.optionalDetail) {
      return {
        sectionId: sec.id,
        heading: sec.heading,
        action: 'reference_only',
        reason: '拓展细节或证明附录，首遍可跳过，需要时查表。',
      };
    }
    if (sec.density === 'high') {
      return {
        sectionId: sec.id,
        heading: sec.heading,
        action: 'read_carefully',
        reason: `核心高密段：${sec.coreClaim}`,
      };
    }
    return {
      sectionId: sec.id,
      heading: sec.heading,
      action: 'skim',
      reason: `主干过渡段：抓结论「${sec.coreClaim}」即可快速推进。`,
    };
  });

  const seenTerms = new Set<string>();
  const termDecoder: TermDecoderItem[] = [];
  for (const sec of input.sections) {
    for (const item of sec.terms ?? []) {
      const key = `${item.term.trim().toLowerCase()}|${(item.symbol ?? '').trim()}`;
      if (!item.term.trim() || seenTerms.has(key)) continue;
      seenTerms.add(key);
      termDecoder.push({
        term: item.term.trim(),
        ...(item.symbol ? { symbol: item.symbol.trim() } : {}),
        plainMeaning: item.plainMeaning.trim(),
      });
    }
  }

  const masteryMap = input.learnerMastery ?? {};
  const prereqCandidates: PrereqMicroPatch[] = [];
  const seenPrereqs = new Set<string>();
  for (const sec of input.sections) {
    for (const prereqId of sec.prereqIds ?? []) {
      if (seenPrereqs.has(prereqId)) continue;
      const mastery = masteryMap[prereqId];
      // Strict quiet-evidence gate: NEVER probe `unknown` or steady prerequisites.
      if (!mastery || mastery.state !== 'observed' || mastery.status === 'steady') continue;
      seenPrereqs.add(prereqId);
      prereqCandidates.push({
        prereqId,
        label: mastery.label?.trim() || prereqId,
        status: mastery.status,
        patch: mastery.patchHint?.trim() || `阅读「${sec.heading}」前用 30 秒回看「${mastery.label ?? prereqId}」的定义与边界条件。`,
      });
    }
  }
  prereqCandidates.sort((a, b) => (a.status === b.status ? 0 : a.status === 'weak' ? -1 : 1));
  const prereqMicroPatches = prereqCandidates.slice(0, MAX_PREREQ_MICRO_PATCHES);

  const stepBridgeTape: StepBridgeTapeItem[] = input.sections
    .filter(sec => sec.jumpStep !== undefined)
    .map(sec => ({
      sectionId: sec.id,
      heading: sec.heading,
      from: sec.jumpStep!.from,
      to: sec.jumpStep!.to,
      bridge: sec.jumpStep!.bridge,
    }));

  return {
    methodVersion: READING_PREFLIGHT_VERSION,
    materialId: input.materialId,
    title: input.title,
    collapsible: true,
    hasPreReadingQuiz: false,
    skimRoute,
    termDecoder,
    prereqMicroPatches,
    stepBridgeTape,
  };
}

export type ReadingAnswerWitness = {
  readonly id: string; readonly rev: number; readonly itemId: string; readonly href?: string;
};

export type ReadingPrerequisite<T> = Omit<PrereqMicroPatch, 'patch'> & {
  readonly evidence: ReadingAnswerWitness;
  readonly explanation: T;
};

/** Select only grounded micro-patches. The host supplies one exact explanation per candidate. */
export function selectReadingPrerequisites<T>(candidates: readonly (Pick<PrereqMicroPatch, 'prereqId' | 'label'> & {
  readonly relation: number;
  readonly state: 'observed' | 'prior_belief' | 'unknown';
  readonly status: LearnerPrereqMastery['status'];
  readonly evidence?: ReadingAnswerWitness | undefined; readonly explanations: readonly T[];
})[]): readonly ReadingPrerequisite<T>[] {
  const eligible = candidates.flatMap(({ prereqId, label, relation, state, status, evidence, explanations }) =>
    state === 'observed' && (status === 'weak' || status === 'shaky') && evidence && explanations.length === 1
      ? [{ prereqId, label, status, evidence, explanation: explanations[0]!, relation }] : []);
  eligible.sort((a, b) => (a.status === b.status ? 0 : a.status === 'weak' ? -1 : 1) ||
    b.relation - a.relation || a.prereqId.localeCompare(b.prereqId));
  const seen = new Set<string>();
  return eligible.filter(({ prereqId }) => !seen.has(prereqId) && seen.add(prereqId))
    .slice(0, MAX_PREREQ_MICRO_PATCHES).map(({ relation: _relation, ...row }) => row);
}
