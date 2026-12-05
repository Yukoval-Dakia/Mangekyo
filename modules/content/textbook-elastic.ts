import type { EnvPolicyV6 } from '@mangekyo/kernel';
import type { TextbookBlock, TextbookBlockBody, TextbookPage } from './textbook-page.ts';

export const MAX_RETHICKEN_PER_PASS = 2;
export const THOUGHT_PIN_MAX_CHARS = 60;
export const MARGIN_ANNOTATION_MAX_CHARS = 25;
export const RETHICKEN_APPROACH_WINDOW_MS = 48 * 3_600_000;
export const ELASTIC_INTERACTION_POLICY = { tripwireMasks: 0, popupQuizzes: 0, midParagraphInterruptions: 0 } as const;

export type ElasticBlockLayer = 'skill_scaffold' | 'thought_note';
export type DerivationOrigin = 'canonical_root' | 'derived_on_fly';
export type ElasticDepthState = 'collapsed' | 'expanded' | 'rethickening';

export type FaultInhibitionAnchor = {
  readonly trigger: string;
  readonly trap: string;
  readonly check: string;
  readonly patternId?: string;
};

export type PhysicalPageRef = { readonly bookTitle: string; readonly pageLabel: string; readonly formatted: string };

export type BlockInlineMetadata = {
  readonly thoughtPin?: string;
  readonly faultInhibitionAnchor?: FaultInhibitionAnchor;
  readonly physicalPageRef?: PhysicalPageRef;
  readonly marginAnnotation?: string;
};

export type ElasticMasteryConceptInput = {
  readonly conceptId: string;
  readonly state: 'unknown' | 'steady' | 'decaying' | 'fragile';
  readonly envPolicy?: EnvPolicyV6;
  readonly crossingAt?: string;
  readonly retrievability?: number;
  readonly canonicalOrigin?: DerivationOrigin;
};

export type ElasticBlockMetadataInput = {
  readonly layer?: ElasticBlockLayer;
  readonly derivationOrigin?: DerivationOrigin;
  readonly thoughtPin?: string;
  readonly faultInhibitionAnchor?: FaultInhibitionAnchor;
  readonly physicalPageRef?: { readonly bookTitle: string; readonly pageLabel: string };
  readonly marginAnnotation?: string;
  readonly sticky?: boolean;
};

export type ElasticProjectionInput = {
  readonly page: Pick<TextbookPage, 'title' | 'blocks' | 'tags'>;
  readonly asOf: string;
  readonly masteryByBlock?: Readonly<Record<string, readonly ElasticMasteryConceptInput[]>>;
  readonly blockMeta?: Readonly<Record<string, ElasticBlockMetadataInput>>;
  readonly expandAllOverride?: boolean;
  readonly preExamCalmShield?: boolean;
  readonly campaignPhase?: string;
  readonly maxRethicken?: number;
};

export type ElasticBlockProjection = {
  readonly blockId: string;
  readonly parentId: string | null;
  readonly outlineIndex: number;
  readonly layer: ElasticBlockLayer;
  readonly depth: ElasticDepthState;
  readonly collapsedInvariantLine?: string;
  readonly derivationOrigin?: DerivationOrigin;
  readonly derivationBadgeLabel?: '母源' | '现场推';
  readonly rethickenedByClock: boolean;
  readonly crossingAt?: string;
  readonly inlineMeta: BlockInlineMetadata;
  readonly tripwireMaskCount: 0;
};

export type ElasticTextbookProjection = {
  readonly asOf: string;
  readonly expandAllActive: boolean;
  readonly preExamCalmShield: boolean;
  readonly suppressDiffs: boolean;
  readonly rethickenedBlockIds: readonly string[];
  readonly collapsedCount: number;
  readonly expandedCount: number;
  readonly blocks: readonly ElasticBlockProjection[];
  readonly policy: typeof ELASTIC_INTERACTION_POLICY;
};

const THOUGHT_NOTE_CUE = /(?:札记|灵感|顿悟|生活观察|野生灵感|跨域|随想|#thought_note|【札记】|【灵感】)/u;
const CANONICAL_ROOT_CUE = /(?:定理|定义|公理|定律|守恒|不变量|母源|本质|核心原则)/u;

function truncateChars(value: string, maxChars: number): string {
  const chars = [...value.trim().replace(/\s+/g, ' ')];
  return chars.length <= maxChars ? chars.join('') : chars.slice(0, maxChars).join('');
}

export function extractBlockSummaryText(body: TextbookBlockBody): string {
  switch (body.kind) {
    case 'text': return body.text.trim();
    case 'formula': return body.latex.trim();
    case 'table': return body.rows.map(row => row.join(' / ')).join(' · ').trim();
    case 'image': return body.alt.trim();
    case 'interaction': return typeof body.view.title === 'string' && body.view.title.trim() ? body.view.title.trim() : '互动推演块';
    case 'reference': return `关联${body.role === 'work' ? '旧作' : body.role === 'question' ? '题目' : '引用'}`;
    case 'related': return '相关条目';
    case 'list': return body.order === 'number' ? '有序要点' : '要点列表';
  }
}

export function classifyBlockLayer(block: TextbookBlock, explicit?: ElasticBlockLayer): ElasticBlockLayer {
  if (explicit === 'thought_note' || explicit === 'skill_scaffold') return explicit;
  return THOUGHT_NOTE_CUE.test(extractBlockSummaryText(block.body)) ? 'thought_note' : 'skill_scaffold';
}

export function resolveDerivationOrigin(
  block: TextbookBlock,
  concepts: readonly ElasticMasteryConceptInput[],
  explicit?: DerivationOrigin,
): DerivationOrigin {
  if (explicit) return explicit;
  for (const concept of concepts) {
    if (concept.canonicalOrigin) return concept.canonicalOrigin;
    const form = concept.envPolicy?.knowledge_form.toLowerCase() ?? '';
    if (form.includes('derived') || form.includes('procedure') || form.includes('corollary')) return 'derived_on_fly';
    if (form.includes('canonical') || form.includes('principle') || form.includes('invariant')) return 'canonical_root';
  }
  return block.body.kind === 'formula' || CANONICAL_ROOT_CUE.test(extractBlockSummaryText(block.body))
    ? 'canonical_root'
    : 'derived_on_fly';
}

export function formatPhysicalPageRef(bookTitle: string, pageLabel: string): PhysicalPageRef {
  const cleanBook = bookTitle.trim();
  const cleanPage = pageLabel.trim();
  return { bookTitle: cleanBook, pageLabel: cleanPage, formatted: `📖 ${cleanBook} ${cleanPage}`.trim() };
}

export function buildMarginAnnotation(input: {
  readonly thoughtPin?: string | undefined;
  readonly faultInhibitionAnchor?: FaultInhibitionAnchor | undefined;
  readonly fallbackText?: string | undefined;
}): string {
  const candidate = input.faultInhibitionAnchor?.check?.trim() || input.thoughtPin?.trim() || input.fallbackText?.trim() || '';
  return truncateChars(candidate, MARGIN_ANNOTATION_MAX_CHARS);
}

export function parseBlockInlineMetadata(block: TextbookBlock, override?: ElasticBlockMetadataInput): BlockInlineMetadata {
  const rawText = block.body.kind === 'text' ? block.body.text : '';
  const pinMatch = rawText.match(/\[pin:([^\]]+)\]/u);
  const bookMatch = rawText.match(/\[book:([^|\]]+)\|([^\]]+)\]/u);
  const anchorMatch = rawText.match(/\[anchor:([^|\]]+)\|([^|\]]+)\|([^\]]+)\]/u);
  const marginMatch = rawText.match(/\[margin:([^\]]+)\]/u);

  const rawPin = override?.thoughtPin ?? pinMatch?.[1];
  const thoughtPin = rawPin?.trim() ? truncateChars(rawPin, THOUGHT_PIN_MAX_CHARS) : undefined;
  const faultInhibitionAnchor: FaultInhibitionAnchor | undefined =
    override?.faultInhibitionAnchor ??
    (anchorMatch ? { trigger: anchorMatch[1]!.trim(), trap: anchorMatch[2]!.trim(), check: anchorMatch[3]!.trim() } : undefined);
  const physicalPageRef: PhysicalPageRef | undefined = override?.physicalPageRef
    ? formatPhysicalPageRef(override.physicalPageRef.bookTitle, override.physicalPageRef.pageLabel)
    : bookMatch ? formatPhysicalPageRef(bookMatch[1]!, bookMatch[2]!) : undefined;
  const rawMargin = override?.marginAnnotation ?? marginMatch?.[1];
  const marginAnnotation = rawMargin?.trim() ? truncateChars(rawMargin, MARGIN_ANNOTATION_MAX_CHARS) : undefined;

  return {
    ...(thoughtPin ? { thoughtPin } : {}),
    ...(faultInhibitionAnchor ? { faultInhibitionAnchor } : {}),
    ...(physicalPageRef ? { physicalPageRef } : {}),
    ...(marginAnnotation ? { marginAnnotation } : {}),
  };
}

export function isApproachingOrPastCrossing(crossingAt: string | undefined, asOfMs: number, windowMs = RETHICKEN_APPROACH_WINDOW_MS): boolean {
  if (!crossingAt || !Number.isFinite(asOfMs)) return false;
  const crossingMs = Date.parse(crossingAt);
  return Number.isFinite(crossingMs) && crossingMs - asOfMs <= windowMs;
}

function earliestCrossing(concepts: readonly ElasticMasteryConceptInput[]): string | undefined {
  let best: string | undefined;
  let bestMs = Infinity;
  for (const c of concepts) {
    if (!c.crossingAt) continue;
    const ms = Date.parse(c.crossingAt);
    if (Number.isFinite(ms) && ms < bestMs) {
      bestMs = ms;
      best = c.crossingAt;
    }
  }
  return best;
}

function lowestRetrievability(concepts: readonly ElasticMasteryConceptInput[]): number {
  let min = Infinity;
  for (const c of concepts) {
    if (c.retrievability !== undefined && Number.isFinite(c.retrievability)) min = Math.min(min, c.retrievability);
  }
  return min;
}

function buildCollapsedInvariantLine(block: TextbookBlock, meta: BlockInlineMetadata): string {
  if (meta.thoughtPin) return meta.thoughtPin;
  const raw = extractBlockSummaryText(block.body).replace(/\[(?:pin|book|anchor|margin):[^\]]+\]/gu, '').trim();
  return truncateChars((raw.split(/\r?\n/)[0] ?? raw) || '已稳不变量锚点', 64);
}

export function projectElasticTextbook(input: ElasticProjectionInput): ElasticTextbookProjection {
  const asOfMs = Date.parse(input.asOf);
  const expandAllActive = Boolean(input.expandAllOverride);
  const preExamCalmShield = Boolean(input.preExamCalmShield || input.campaignPhase === 'shield');
  const rethickenCap = Math.min(MAX_RETHICKEN_PER_PASS, Math.max(0, input.maxRethicken ?? MAX_RETHICKEN_PER_PASS));

  const rethickenCandidates: { blockId: string; index: number; crossingMs: number; retrievability: number }[] = [];
  const analyzed = input.page.blocks.map((block, index) => {
    const metaInput = input.blockMeta?.[block.id];
    const concepts = input.masteryByBlock?.[block.id] ?? [];
    const layer = classifyBlockLayer(block, metaInput?.layer);
    const inlineMeta = parseBlockInlineMetadata(block, metaInput);
    const origin = resolveDerivationOrigin(block, concepts, metaInput?.derivationOrigin);
    const crossing = earliestCrossing(concepts);
    const hasStruggle = concepts.some(c => c.state === 'fragile' || c.envPolicy?.local_scale === 'expanded');
    const wantsRethicken =
      layer === 'skill_scaffold' &&
      !hasStruggle &&
      concepts.some(c => c.envPolicy?.local_scale === 'rethickening' || c.state === 'decaying' || isApproachingOrPastCrossing(c.crossingAt, asOfMs));
    const isSteadyCollapsible =
      layer === 'skill_scaffold' &&
      !hasStruggle &&
      !wantsRethicken &&
      concepts.length > 0 &&
      concepts.every(c => c.state === 'steady' || c.envPolicy?.local_scale === 'collapsed');
    if (wantsRethicken) {
      rethickenCandidates.push({ blockId: block.id, index, crossingMs: crossing ? Date.parse(crossing) : Infinity, retrievability: lowestRetrievability(concepts) });
    }
    return { block, index, layer, inlineMeta, origin, crossing, wantsRethicken, isSteadyCollapsible };
  });

  const selectedRethicken = new Set<string>();
  if (!expandAllActive && rethickenCap > 0) {
    const sorted = [...rethickenCandidates].sort((a, b) =>
      a.crossingMs !== b.crossingMs ? a.crossingMs - b.crossingMs : a.retrievability !== b.retrievability ? a.retrievability - b.retrievability : a.index - b.index,
    );
    for (const item of sorted.slice(0, rethickenCap)) selectedRethicken.add(item.blockId);
  }

  let collapsedCount = 0;
  let expandedCount = 0;
  const rethickenedBlockIds: string[] = [];

  const blocks: ElasticBlockProjection[] = analyzed.map(item => {
    let depth: ElasticDepthState = 'expanded';
    let rethickenedByClock = false;
    if (item.layer !== 'thought_note' && !expandAllActive) {
      if (selectedRethicken.has(item.block.id)) {
        depth = 'rethickening';
        rethickenedByClock = true;
        rethickenedBlockIds.push(item.block.id);
      } else if (item.isSteadyCollapsible || item.wantsRethicken) {
        depth = 'collapsed';
      }
    }
    if (depth === 'collapsed') collapsedCount += 1;
    else expandedCount += 1;
    return {
      blockId: item.block.id,
      parentId: item.block.parentId,
      outlineIndex: item.index,
      layer: item.layer,
      depth,
      ...(depth === 'collapsed' ? { collapsedInvariantLine: buildCollapsedInvariantLine(item.block, item.inlineMeta) } : {}),
      derivationOrigin: item.origin,
      derivationBadgeLabel: item.origin === 'canonical_root' ? ('母源' as const) : ('现场推' as const),
      rethickenedByClock,
      ...(item.crossing ? { crossingAt: item.crossing } : {}),
      inlineMeta: item.inlineMeta,
      tripwireMaskCount: 0,
    };
  });

  return {
    asOf: input.asOf,
    expandAllActive,
    preExamCalmShield,
    suppressDiffs: preExamCalmShield,
    rethickenedBlockIds,
    collapsedCount,
    expandedCount,
    blocks,
    policy: ELASTIC_INTERACTION_POLICY,
  };
}
