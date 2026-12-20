import type { EnvPolicyV6 } from '@mangekyo/kernel';
import type { BlockInlineMetadata, DerivationOrigin, ElasticBlockLayer, ElasticBlockProjection, ElasticDepthState, FaultInhibitionAnchor, PhysicalPageRef } from '@mangekyo/contracts/wire';
import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { assetBlockText } from './asset-display.ts';
import { compact, safeSlice } from './parse.ts';
import type { TextbookBlock, TextbookBlockBody, TextbookPage } from './textbook-page.ts';

export type { BlockInlineMetadata, DerivationOrigin, ElasticBlockLayer, ElasticBlockProjection, ElasticDepthState, FaultInhibitionAnchor, PhysicalPageRef };

export const MAX_RETHICKEN_PER_PASS = 2;
export const THOUGHT_PIN_MAX_CHARS = 60;
export const MARGIN_ANNOTATION_MAX_CHARS = 25;
export const RETHICKEN_APPROACH_WINDOW_MS = 48 * 3_600_000;
export const PERSONAL_SEDIMENT_WINDOW_MS = 30 * 24 * 3_600_000;
export const PERSONAL_SEDIMENT_MAX_CHARS = 72;
export const SEDIMENT_STEADY_FADE_COUNT = 3;
export const ELASTIC_INTERACTION_POLICY = { tripwireMasks: 0, popupQuizzes: 0, midParagraphInterruptions: 0 } as const;

export type ElasticMasteryConceptInput = {
  readonly conceptId: string; readonly state: 'unknown' | 'steady' | 'decaying' | 'fragile';
  readonly envPolicy?: EnvPolicyV6; readonly crossingAt?: string; readonly retrievability?: number;
  readonly canonicalOrigin?: DerivationOrigin; readonly consecutiveIndependentSteady?: number;
  readonly thirdLatestIndependentSteadyAt?: string;
};
export type ElasticBlockMetadataInput = {
  readonly layer?: ElasticBlockLayer; readonly derivationOrigin?: DerivationOrigin;
  readonly thoughtPin?: string; readonly faultInhibitionAnchor?: FaultInhibitionAnchor;
  readonly physicalPageRef?: { readonly bookTitle: string; readonly pageLabel: string };
  readonly marginAnnotation?: string; readonly sticky?: boolean;
};
export type ElasticSedimentKind = 'mistake' | 'correction' | 'ink_ask' | 'voice_ask' | 'own_words';
export const SEDIMENT_SOURCE_LABELS: Readonly<Record<ElasticSedimentKind, string>> = {
  mistake: '错因', correction: '红笔订正', ink_ask: '墨迹圈问', voice_ask: '语音插话',
  own_words: '来自你的自留口诀',
};
/** D06 allowlist: only learning/teaching/all-authorized traces may ever surface as personal sediments. */
export const SEDIMENT_AUTHORIZED_PURPOSES: readonly string[] = ['learning', 'teaching', 'all'];
export type ElasticSedimentInput = {
  readonly kind: ElasticSedimentKind; readonly conceptId?: string; readonly text: string;
  readonly occurredAt: string; readonly purposes: readonly string[];
  readonly anchor?: { readonly id: string; readonly rev: number; readonly sessionId?: string };
};
export type PersonalSediment = {
  readonly kind: ElasticSedimentKind; readonly sourceLabel: string; readonly date: string;
  readonly text: string; readonly anchor?: { readonly id: string; readonly rev: number; readonly sessionId?: string };
};
export type ElasticBlockProjectionWithSediments = ElasticBlockProjection & {
  readonly personalSediments: readonly PersonalSediment[];
  readonly dogEared?: boolean;
};
export type ElasticProjectionInput = {
  readonly page: Pick<TextbookPage, 'title' | 'blocks' | 'tags'>; readonly asOf: string;
  readonly masteryByBlock?: Readonly<Record<string, readonly ElasticMasteryConceptInput[]>>;
  readonly blockMeta?: Readonly<Record<string, ElasticBlockMetadataInput>>;
  readonly expandAllOverride?: boolean; readonly preExamCalmShield?: boolean;
  readonly campaignPhase?: string; readonly maxRethicken?: number;
  readonly dogEaredBlockIds?: ReadonlySet<string>;
  readonly sedimentsByBlock?: Readonly<Record<string, readonly ElasticSedimentInput[]>>;
  readonly shadowLinesByBlock?: ReadonlyMap<string, string>;
};
export type ElasticTextbookProjection = {
  readonly asOf: string; readonly expandAllActive: boolean; readonly preExamCalmShield: boolean;
  readonly suppressDiffs: boolean; readonly rethickenedBlockIds: readonly string[];
  readonly collapsedCount: number; readonly expandedCount: number;
  readonly recommendedZoom: 0 | 1 | 2; readonly autoThinnedCount: number; readonly autoThinSummary: string;
  readonly blocks: readonly ElasticBlockProjectionWithSediments[]; readonly policy: typeof ELASTIC_INTERACTION_POLICY;
};

const EXPLICIT_THOUGHT_NOTE_TAG = new RegExp(
  '(?:^|\\s)#thought_note(?=$|\\s)|\\[layer:thought_note\\]|^>\\s*\\[!thought_note\\](?:\\s|$)',
  'imu',
);
const EXPLICIT_ORIGIN_TAG = /\[origin:(canonical_root|derived_on_fly)\]/u;
const KNOWLEDGE_FORM_ORIGINS: Readonly<Record<string, DerivationOrigin>> = {
  canonical: 'canonical_root', canonical_root: 'canonical_root', principle: 'canonical_root',
  invariant: 'canonical_root', plain_intuition_with_live_diagram: 'canonical_root',
  derived: 'derived_on_fly', derived_on_fly: 'derived_on_fly', procedure: 'derived_on_fly',
  corollary: 'derived_on_fly', faded_micro_drill: 'derived_on_fly',
};
const truncateChars = (value: string, maxChars: number): string => safeSlice(value.trim().replace(/\s+/g, ' '), maxChars);

export function extractBlockSummaryText(body: TextbookBlockBody): string {
  switch (body.kind) {
    case 'text':
    case 'mkx':
    case 'formula': return assetBlockText(body).trim();
    case 'table': return body.rows.map(row => row.map(cell => stripMkxToFallback(cell)).join(' / ')).join(' · ').trim();
    case 'image': return stripMkxToFallback(body.alt).trim();
    case 'interaction':
      return typeof body.view.title === 'string' && body.view.title.trim() ? stripMkxToFallback(body.view.title).trim() : '互动推演块';
    case 'reference': return `关联${body.role === 'work' ? '旧作' : body.role === 'question' ? '题目' : '引用'}`;
    case 'related': return '相关条目';
    case 'list': return body.order === 'number' ? '有序要点' : '要点列表';
  }
}

export const classifyBlockLayer = (block: TextbookBlock, explicit?: ElasticBlockLayer): ElasticBlockLayer => {
  if (explicit === 'thought_note' || explicit === 'skill_scaffold') return explicit;
  const raw = block.body.kind === 'text' ? stripMkxToFallback(block.body.text) : '';
  return EXPLICIT_THOUGHT_NOTE_TAG.test(raw) ? 'thought_note' : 'skill_scaffold';
};

export function stickyTextbookBlocks(page: TextbookPage) {
  const ids = new Set<string>();
  for (const decision of page.reflectionDecisions ?? []) {
    if (decision.decision === 'accept') ids.add(decision.blockId);
  }
  for (const block of page.blocks) {
    const pin = readBlockAnnotations(block).thoughtPin;
    if (pin || classifyBlockLayer(block) === 'thought_note') ids.add(block.id);
    // Non-text blocks store the learner's pin in a child paragraph.
    if (pin && block.parentId) ids.add(block.parentId);
  }
  return ids;
}

export function resolveDerivationOrigin(
  block: TextbookBlock, concepts: readonly ElasticMasteryConceptInput[], explicit?: DerivationOrigin,
): DerivationOrigin | undefined {
  if (explicit === 'canonical_root' || explicit === 'derived_on_fly') return explicit;
  const raw = block.body.kind === 'text' ? stripMkxToFallback(block.body.text) : '';
  const tag = EXPLICIT_ORIGIN_TAG.exec(raw)?.[1];
  if (tag === 'canonical_root' || tag === 'derived_on_fly') return tag;
  for (const concept of concepts) {
    if (concept.canonicalOrigin) return concept.canonicalOrigin;
    const form = concept.envPolicy?.knowledge_form.trim().toLowerCase() ?? '';
    const mapped = Object.hasOwn(KNOWLEDGE_FORM_ORIGINS, form) ? KNOWLEDGE_FORM_ORIGINS[form] : undefined;
    if (mapped) return mapped;
  }
  return undefined;
}

export const formatPhysicalPageRef = (bookTitle: string, pageLabel: string): PhysicalPageRef => {
  const cleanBook = bookTitle.trim();
  const cleanPage = pageLabel.trim();
  return { bookTitle: cleanBook, pageLabel: cleanPage, formatted: `📖 ${cleanBook} ${cleanPage}`.trim() };
};

export const buildMarginAnnotation = (input: {
  readonly thoughtPin?: string | undefined; readonly faultInhibitionAnchor?: FaultInhibitionAnchor | undefined; readonly fallbackText?: string | undefined;
}): string => truncateChars(input.faultInhibitionAnchor?.check?.trim() || input.thoughtPin?.trim() || input.fallbackText?.trim() || '', MARGIN_ANNOTATION_MAX_CHARS);

/** 导出时须先检查完整批注，避免阅读界面的限长截断标识或链接。 */
export function readBlockAnnotations(block: TextbookBlock) {
  const text = block.body.kind === 'text' ? stripMkxToFallback(block.body.text) : '';
  return {
    thoughtPin: text.match(/\[pin:([^\]]+)\]/u)?.[1],
    marginAnnotation: text.match(/\[margin:([^\]]+)\]/u)?.[1],
  };
}

export function parseBlockInlineMetadata(block: TextbookBlock, override?: ElasticBlockMetadataInput): BlockInlineMetadata {
  const rawText = block.body.kind === 'text' ? stripMkxToFallback(block.body.text) : '';
  const annotations = readBlockAnnotations(block);
  const rawPin = override?.thoughtPin ?? annotations.thoughtPin;
  const bookMatch = rawText.match(/\[book:([^|\]]+)\|([^\]]+)\]/u);
  const rawMargin = override?.marginAnnotation ?? annotations.marginAnnotation;
  return compact({
    thoughtPin: rawPin?.trim() ? truncateChars(rawPin, THOUGHT_PIN_MAX_CHARS) : undefined,
    faultInhibitionAnchor: override?.faultInhibitionAnchor,
    physicalPageRef: override?.physicalPageRef
      ? formatPhysicalPageRef(override.physicalPageRef.bookTitle, override.physicalPageRef.pageLabel)
      : bookMatch ? formatPhysicalPageRef(bookMatch[1]!, bookMatch[2]!) : undefined,
    marginAnnotation: rawMargin?.trim() ? truncateChars(rawMargin, MARGIN_ANNOTATION_MAX_CHARS) : undefined,
  });
}

export function isApproachingOrPastCrossing(crossingAt: string | undefined, asOfMs: number, windowMs = RETHICKEN_APPROACH_WINDOW_MS): boolean {
  if (!crossingAt || !Number.isFinite(asOfMs)) return false;
  const crossingMs = Date.parse(crossingAt);
  return Number.isFinite(crossingMs) && crossingMs - asOfMs <= windowMs;
}

function buildCollapsedInvariantLine(block: TextbookBlock, meta: BlockInlineMetadata): string {
  if (meta.thoughtPin) return meta.thoughtPin;
  const raw = extractBlockSummaryText(block.body)
    .replace(/\[(?:pin|book|anchor|margin|layer|origin|def|scope):[^\]]+\]/gu, '')
    .replace(/(?:^|\s)#thought_note(?=$|\s)/gu, ' ')
    .trim();
  return truncateChars((raw.split(/\r?\n/)[0] ?? raw) || '本节核心要点', 64);
}

const SEDIMENT_KIND_RANK: Readonly<Record<ElasticSedimentKind, number>> = {
  mistake: 0, correction: 1, voice_ask: 2, ink_ask: 3, own_words: 4,
};

const temporaryPurpose = (p: string) => /^(?:save[-_]only|turn[-_]only|ephemeral[-_]24h)(?:$|:)/u.test(p);

export function allowsPersonalSediments(purposes: readonly string[]): boolean {
  return purposes.some(p => SEDIMENT_AUTHORIZED_PURPOSES.includes(p)) && !purposes.some(temporaryPurpose);
}

export function allowsPersonalTakeaway(purposes: readonly string[]): boolean {
  return (purposes.includes('storage') || purposes.includes('all')) && !purposes.some(temporaryPurpose);
}

export function recentSediment(occurredAt: string, asOfMs: number): boolean {
  const age = asOfMs - Date.parse(occurredAt);
  return age >= 0 && age <= PERSONAL_SEDIMENT_WINDOW_MS;
}

// 只有这次追问或踩坑之后的独立迁移才算。块级追问须等相关概念全部稳过。
function projectPersonalSediments(
  asOfMs: number, concepts: readonly ElasticMasteryConceptInput[], sediments: readonly ElasticSedimentInput[] = [],
): readonly PersonalSediment[] {
  const admitted = sediments.flatMap(sediment => {
    const occurredMs = Date.parse(sediment.occurredAt);
    const text = truncateChars(sediment.text, PERSONAL_SEDIMENT_MAX_CHARS);
    if (!text) return [];
    if (sediment.kind === 'own_words') {
      if (!allowsPersonalTakeaway(sediment.purposes) || !(occurredMs <= asOfMs) ||
          !sediment.conceptId || !concepts.some(c => c.conceptId === sediment.conceptId)) return [];
      return [{ sediment, occurredMs, text }];
    }
    if (!allowsPersonalSediments(sediment.purposes) || !recentSediment(sediment.occurredAt, asOfMs)) return [];
    const linked = sediment.conceptId ? concepts.filter(c => c.conceptId === sediment.conceptId) : concepts;
    if (!linked.length && (sediment.conceptId || sediment.kind === 'mistake' || sediment.kind === 'correction')) return [];
    const faded = linked.length && linked.every(c => c.state === 'steady' &&
      (c.consecutiveIndependentSteady ?? 0) >= SEDIMENT_STEADY_FADE_COUNT &&
      (!c.thirdLatestIndependentSteadyAt || Date.parse(c.thirdLatestIndependentSteadyAt) > occurredMs));
    return faded ? [] : [{ sediment, occurredMs, text }];
  });
  admitted.sort((a, b) => (b.occurredMs - a.occurredMs) || (SEDIMENT_KIND_RANK[a.sediment.kind] - SEDIMENT_KIND_RANK[b.sediment.kind]));
  // 每块各留一条最近的普通痕迹和亲笔口诀，互不挤占。
  const trace = admitted.find(item => item.sediment.kind !== 'own_words');
  const takeaway = admitted.find(item => item.sediment.kind === 'own_words');
  return [trace, takeaway].flatMap(chosen => {
    if (!chosen) return [];
    const { sediment, occurredMs, text } = chosen;
    return [compact({
      kind: sediment.kind, sourceLabel: SEDIMENT_SOURCE_LABELS[sediment.kind],
      date: new Date(occurredMs).toISOString().slice(0, 10), text, anchor: sediment.anchor,
    })];
  });
}

/** Zero-switch thickness: full detail while concepts are mostly unknown, guided thinning once foundations
 * are observed, and a dense trunk-plus-pitfalls page during the exam campaign converge/shield phases. */
export function resolveRecommendedZoom(input: {
  readonly expandAllActive: boolean; readonly campaignPhase?: string | undefined;
  readonly conceptCount: number; readonly unknownConceptCount: number;
}): 0 | 1 | 2 {
  if (input.expandAllActive) return 0;
  if (input.campaignPhase === 'converge' || input.campaignPhase === 'shield') return 2;
  const mostlyUnknown = input.conceptCount === 0 || input.unknownConceptCount * 2 > input.conceptCount;
  return mostlyUnknown ? 0 : 1;
}

export function projectElasticTextbook(input: ElasticProjectionInput): ElasticTextbookProjection {
  const asOfMs = Date.parse(input.asOf);
  const expandAllActive = Boolean(input.expandAllOverride);
  const preExamCalmShield = Boolean(input.preExamCalmShield || input.campaignPhase === 'shield');
  const rethickenCap = Math.min(MAX_RETHICKEN_PER_PASS, Math.max(0, input.maxRethicken ?? MAX_RETHICKEN_PER_PASS));
  const analyzed = input.page.blocks.map((block, index) => {
    const metaInput = input.blockMeta?.[block.id];
    const concepts = input.masteryByBlock?.[block.id] ?? [];
    const layer = classifyBlockLayer(block, metaInput?.layer);
    const inlineMeta = parseBlockInlineMetadata(block, metaInput);
    const origin = resolveDerivationOrigin(block, concepts, metaInput?.derivationOrigin);
    const earliest = concepts.map(c => ({ at: c.crossingAt, ms: c.crossingAt ? Date.parse(c.crossingAt) : NaN }))
      .filter(c => Number.isFinite(c.ms)).sort((a, b) => a.ms - b.ms)[0];
    const retrievability = concepts.reduce((best, c) =>
      c.retrievability !== undefined && Number.isFinite(c.retrievability) ? Math.min(best, c.retrievability) : best, Infinity);
    const hasStruggle = concepts.some(c => c.state === 'fragile' || c.envPolicy?.local_scale === 'expanded');
    const wantsRethicken = layer === 'skill_scaffold' && !hasStruggle &&
      concepts.some(c => c.envPolicy?.local_scale === 'rethickening' || c.state === 'decaying' || isApproachingOrPastCrossing(c.crossingAt, asOfMs));
    const isSteadyCollapsible = layer === 'skill_scaffold' && !hasStruggle && !wantsRethicken &&
      concepts.length > 0 && concepts.every(c => c.state === 'steady');
    const shadowLine = layer === 'skill_scaffold' && !metaInput?.sticky && !hasStruggle && !wantsRethicken
      ? input.shadowLinesByBlock?.get(block.id) : undefined;
    return {
      block, index, concepts, layer, inlineMeta, origin, crossing: earliest?.at,
      dogEared: input.dogEaredBlockIds?.has(block.id),
      crossingMs: earliest?.ms ?? Infinity, retrievability, wantsRethicken, isSteadyCollapsible, shadowLine,
    };
  });
  const distinct = new Map(analyzed.flatMap(item => item.concepts.map(c => [c.conceptId, c] as const)));
  const allConcepts = [...distinct.values()];
  const baselineZoom = resolveRecommendedZoom({
    expandAllActive, campaignPhase: input.campaignPhase,
    conceptCount: allConcepts.length, unknownConceptCount: allConcepts.filter(c => c.state === 'unknown').length,
  });
  const recommendedZoom = baselineZoom === 0 && !expandAllActive && analyzed.some(block => block.shadowLine) ? 1 : baselineZoom;
  const selectedRethicken = new Set(
    expandAllActive || rethickenCap <= 0 ? [] : analyzed.filter(item => item.wantsRethicken && !item.dogEared)
      .sort((a, b) => (a.crossingMs - b.crossingMs) || (a.retrievability - b.retrievability) || (a.index - b.index))
      .slice(0, rethickenCap).map(item => item.block.id),
  );
  const blocks: ElasticBlockProjectionWithSediments[] = analyzed.map(item => {
    const rethickenedByClock = item.layer !== 'thought_note' && !expandAllActive && selectedRethicken.has(item.block.id);
    const shouldCollapse = item.isSteadyCollapsible || item.wantsRethicken || Boolean(item.shadowLine);
    const depth: ElasticDepthState = item.dogEared ? 'expanded' : rethickenedByClock ? 'rethickening'
      : item.layer !== 'thought_note' && !expandAllActive && shouldCollapse ? 'collapsed'
      : 'expanded';
    const personalSediments = projectPersonalSediments(asOfMs, item.concepts, input.sedimentsByBlock?.[item.block.id]);
    return compact({
      blockId: item.block.id, parentId: item.block.parentId, outlineIndex: item.index, layer: item.layer, depth,
      collapsedInvariantLine: depth === 'collapsed'
        ? item.shadowLine ?? buildCollapsedInvariantLine(item.block, item.inlineMeta) : undefined,
      derivationOrigin: item.origin,
      derivationBadgeLabel: item.origin === 'canonical_root' ? ('母源' as const)
        : item.origin === 'derived_on_fly' ? ('现场推' as const) : undefined,
      rethickenedByClock, crossingAt: item.crossing, inlineMeta: item.inlineMeta, tripwireMaskCount: 0 as const,
      personalSediments, dogEared: item.dogEared || undefined,
    });
  });
  const collapsedCount = blocks.filter(b => b.depth === 'collapsed').length;
  const steadyCollapsed = analyzed.filter((item, i) => item.isSteadyCollapsible && blocks[i]?.depth === 'collapsed').length;
  const autoThinnedCount = recommendedZoom === 0 ? 0 : steadyCollapsed;
  const autoThinSummary = autoThinnedCount > 0 ? `已按你的掌握进度收薄了 ${autoThinnedCount} 段已稳基础` : '';
  return {
    asOf: input.asOf, expandAllActive, preExamCalmShield, suppressDiffs: preExamCalmShield,
    rethickenedBlockIds: blocks.filter(b => b.rethickenedByClock).map(b => b.blockId),
    collapsedCount, expandedCount: blocks.length - collapsedCount, recommendedZoom, autoThinnedCount, autoThinSummary,
    blocks, policy: ELASTIC_INTERACTION_POLICY,
  };
}
