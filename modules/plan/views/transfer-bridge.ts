export type TransferOutcome = 'correct' | 'partial' | 'incorrect';
export type TransferBridgeTraceTarget = {
  readonly attemptId: string;
  readonly questionId: string;
  readonly itemId?: string;
  readonly paperId?: string;
  readonly materialId?: string;
};
export type TransferBridge = {
  readonly lines: readonly [string, string];
  readonly traceLabel: '看当年那步原迹';
  readonly traceTarget: TransferBridgeTraceTarget;
};
type TransferEvidence = {
  readonly attemptId: string;
  readonly questionId: string;
  readonly itemId?: string;
  readonly paperId?: string;
  readonly materialId?: string;
  readonly questionTitle?: string;
  readonly chapterId?: string;
  readonly chapterTitle?: string;
  readonly submittedAt?: string;
  readonly ageDays?: number;
  readonly rebutted?: boolean;
};
type TransferMatch = {
  readonly evidence: TransferEvidence;
  readonly inference: {
    readonly crossChapter: boolean;
    readonly matchBasis?: readonly string[];
    readonly mechanismSummary?: string;
    readonly transferBridge?: string;
  };
};
export type TransferBridgeInput = {
  readonly submitted: boolean;
  readonly context?: 'workbook_review' | 'new_lesson_cut';
  readonly outcome?: string;
  readonly now: string;
  readonly currentPaperId?: string;
  readonly currentItemId?: string;
  readonly currentChapterId?: string;
  readonly currentMaterialId?: string;
  readonly backtrace: {
    readonly similarMistakes: readonly TransferMatch[];
    readonly independentSuccesses: readonly TransferMatch[];
  };
};

const DAY_MS = 86_400_000;
const clip = (text: string, max = 72) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};
const isOutcome = (value: string | undefined): value is TransferOutcome =>
  value === 'correct' || value === 'partial' || value === 'incorrect';
const structural = (match: TransferMatch) =>
  match.inference.matchBasis?.some(basis => basis !== 'error_stage') === true;
const ageDays = (evidence: TransferEvidence, now: string) => {
  if (evidence.ageDays !== undefined) return evidence.ageDays;
  const elapsed = Date.parse(now) - Date.parse(evidence.submittedAt ?? '');
  return Number.isFinite(elapsed) ? elapsed / DAY_MS : Number.NEGATIVE_INFINITY;
};
const crossContext = (input: TransferBridgeInput, match: TransferMatch) => {
  const { evidence } = match;
  if (input.currentPaperId !== undefined && evidence.paperId !== undefined) {
    if (input.currentPaperId !== evidence.paperId) return true;
    if (input.currentItemId === evidence.itemId) return false;
  }
  const chapter = match.inference.crossChapter ||
    (input.currentChapterId !== undefined && evidence.chapterId !== undefined && input.currentChapterId !== evidence.chapterId);
  const materialId = evidence.materialId ?? (input.currentPaperId === undefined ? evidence.paperId : undefined);
  const material = input.currentMaterialId !== undefined && materialId !== undefined && input.currentMaterialId !== materialId;
  return chapter || material;
};
const structureLabel = (match: TransferMatch) => {
  const basis = new Set(match.inference.matchBasis);
  if (basis.has('archetype') || basis.has('variant_family')) return '同一母题骨架';
  if (basis.has('concept')) return '同一核心概念关系';
  return '同一结构步骤';
};

/** Post-submission-only structural transfer projection over existing dual-backtrace evidence. */
export function projectTransferBridge(input: TransferBridgeInput): TransferBridge | null {
  if ((input.submitted !== true && input.context !== 'new_lesson_cut') || !isOutcome(input.outcome)) return null;
  const matches = input.outcome === 'correct' ? input.backtrace.independentSuccesses : input.backtrace.similarMistakes;
  const match = matches.find(item =>
    !item.evidence.rebutted && structural(item) && crossContext(input, item) && ageDays(item.evidence, input.now) >= 10,
  );
  if (!match) return null;
  const { evidence } = match;
  const place = evidence.chapterTitle?.trim() ? `「${clip(evidence.chapterTitle, 24)}」` : '当年的另一场';
  const skeleton = structureLabel(match);
  const lines: readonly [string, string] = input.outcome === 'correct'
    ? [
        `两处题面不同，都能抽象为${skeleton}；你在${place}独立走通过。`,
        '这次也可复用那条解题脚手架，不必死记任何一道题的表面形式。',
      ]
    : [
        `两处题面不同，卡住的是${skeleton}：${clip(match.inference.mechanismSummary ?? '先抓核心关系，再沿同一步推理。')}`,
        `当年在${place}也遇到这一步；只对照结构，不背题面。`,
      ];
  return {
    lines,
    traceLabel: '看当年那步原迹',
    traceTarget: {
      attemptId: evidence.attemptId,
      questionId: evidence.questionId,
      ...(evidence.itemId !== undefined ? { itemId: evidence.itemId } : {}),
      ...(evidence.paperId !== undefined ? { paperId: evidence.paperId } : {}),
      ...(evidence.materialId !== undefined ? { materialId: evidence.materialId } : {}),
    },
  };
}

export type TransitionPrimerConcept = {
  readonly conceptId: string;
  readonly title: string;
  readonly state: 'observed' | 'prior_belief' | 'unknown';
  readonly retrievability: number | null;
  readonly daysSinceLastTouch: number;
  readonly relation?: 'prerequisite' | 'cross_chapter_interleaving';
  readonly summary?: string;
};
export type TransitionPrimer = {
  readonly conceptId: string;
  readonly title: string;
  readonly promptLine: string;
  readonly anchorLine: string;
  readonly threeLineEssence: readonly string[];
  readonly skippable: true;
  readonly writesMastery: false;
};
export type TransitionPrimerInput = {
  readonly campaignPhase?: string;
  readonly reentry?: boolean;
  readonly openingTitle: string;
  readonly concepts: readonly TransitionPrimerConcept[];
};

/** Select one optional, zero-write recall cue at the observed forgetting inflection point. */
export function selectTransitionPrimer(input: TransitionPrimerInput): TransitionPrimer | null {
  if (input.campaignPhase === 'shield' || input.reentry === true) return null;
  const eligible = input.concepts.filter(concept =>
    concept.state === 'observed' && concept.relation !== undefined &&
    concept.retrievability !== null && Number.isFinite(concept.retrievability) &&
    concept.retrievability >= 0.45 && concept.retrievability <= 0.65 &&
    Number.isFinite(concept.daysSinceLastTouch) && concept.daysSinceLastTouch >= 7,
  );
  const concept = eligible.sort((left, right) =>
    Math.abs(left.retrievability! - 0.55) - Math.abs(right.retrievability! - 0.55) ||
    right.daysSinceLastTouch - left.daysSinceLastTouch || left.conceptId.localeCompare(right.conceptId),
  )[0];
  if (!concept) return null;
  const title = clip(concept.title, 36);
  const opening = clip(input.openingTitle, 36);
  const summary = concept.summary ? clip(concept.summary) : `先回忆「${title}」的定义、适用条件和一个例子。`;
  const connection = concept.relation === 'prerequisite' ? '先修连接' : '跨章连接';
  return {
    conceptId: concept.conceptId,
    title: concept.title,
    promptLine: `60 秒先想一句：「${title}」和「${opening}」可以怎样接上？`,
    anchorLine: `锚点：「${title}」是进入「${opening}」的一条${connection}。`,
    threeLineEssence: [
      `要义：${summary}`,
      `连接：用一句话说出「${title}」怎样支撑「${opening}」。`,
      '只补这一眼，不作答、不记对错，也不写掌握度。',
    ],
    skippable: true,
    writesMastery: false,
  };
}

export type SteadyStateConcept = {
  readonly subject?: string;
  readonly disciplineIds?: readonly string[];
  readonly conceptId: string;
  readonly title: string;
  readonly state: 'observed' | 'prior_belief' | 'unknown';
  readonly condition?: 'steady' | 'shaky';
};
// Preserve the three slots for existing /today readers. Empty strings mean no evidence for that group.
export type SteadyStateNote = { readonly lines: readonly [steady: string, watch: string, pending: string] };
type Topic = Pick<SteadyStateConcept, 'title' | 'subject'>;
const qualified = (t: Topic) => t.subject ? `${t.subject.trim()} · ${t.title.trim()}` : t.title.trim();

/** Only shorten a graph label if its bare title identifies one subject in this review. */
export function reviewTopicLabels(concepts: readonly Topic[]) {
  const titles = Map.groupBy(concepts, c => c.title.trim());
  const aliases = new Map<string, string>();
  for (const [title, group] of titles) {
    const label = qualified(group[0]!);
    if (!titles.has(label) && group.every(c => qualified(c) === label)) aliases.set(label, title);
  }
  return (topic: Topic | string) => {
    const label = typeof topic === 'string' ? topic.trim() : qualified(topic);
    return aliases.get(label) ?? label;
  };
}

/** Calm three-state language: observed steady, observed shaky, and honestly unclassified/unobserved. */
export function buildSteadyStateNote(input: {
  readonly campaignPhase?: string;
  readonly reentry?: boolean;
  readonly concepts: readonly SteadyStateConcept[];
  readonly pocketTopics?: readonly string[];
  readonly quietTopics?: readonly string[];
}): SteadyStateNote | null {
  if (!input.pocketTopics && input.campaignPhase !== 'shield' && input.reentry !== true) return null;
  const label = reviewTopicLabels(input.concepts);
  const names = (items: readonly SteadyStateConcept[]) => items.map(label).filter(Boolean).slice(0, 3).join('、');
  const pocket = new Set(input.pocketTopics?.map(label));
  const others = input.concepts.filter(concept => !pocket.has(label(concept)));
  // On the last day the exam list also drives the spoken recap. Never infer a different list from the general note.
  const steady = input.quietTopics?.join('、') ??
    names(others.filter(concept => concept.state === 'observed' && concept.condition === 'steady'));
  const watch = input.pocketTopics?.join('、') ||
    names(others.filter(concept => concept.state === 'observed' && concept.condition === 'shaky'));
  const unclassified = others.filter(c => c.title.trim() && (c.state !== 'observed' || !c.condition)).slice(0, 3);
  const uncertain = names(unclassified.filter(c => c.state !== 'unknown'));
  const untested = names(unclassified.filter(c => c.state === 'unknown'));
  const pending = [
    uncertain && `${uncertain}的测评依据还不够`,
    untested && `${untested}还没有独立测评结果`,
  ].filter(Boolean).join('，');
  if (!steady && !watch && !pending) return null;
  return {
    lines: [
      steady && `掌握得比较稳的有：${steady}。`,
      watch && `留神盘：${watch}。`,
      pending && `${pending}，暂不估分。`,
    ],
  };
}
