import { quoteAtOffsets } from '@mangekyo/module-content/views/source-reconciler';

export type PassageGranularity = 'passage' | 'block' | 'page' | 'document';
export type PassageTextBlock = { readonly id: string; readonly text: string; readonly page?: number | undefined };
export type PassageProjection = {
  readonly granularity: PassageGranularity; readonly degraded: boolean; readonly degradationReason?: string;
  readonly blockId?: string; readonly page?: number; readonly start?: number; readonly end?: number;
  readonly occurrenceIndex?: number; readonly quote: string; readonly prefix: string; readonly suffix: string;
};
export type PassageLocationInput = {
  readonly blockId?: string | undefined; readonly start?: number | undefined; readonly end?: number | undefined;
  readonly page?: number | undefined; readonly occurrenceIndex?: number | undefined;
  readonly quote?: string | undefined; readonly granularity?: PassageGranularity | undefined;
};

const MAX_OFFSET = 2_000_000;
const SCAN_DEGRADATION = '扫描原件暂无可核对段落坐标，已按页定位。';
const DOC_DEGRADATION = '原件暂无可核对文字坐标，已按整篇定位。';
const safeInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const joinBlocks = (blocks: readonly PassageTextBlock[]) => blocks.map(block => block.text).join('\n\n');
const degradationReason = (granularity: PassageGranularity) =>
  granularity === 'page' ? SCAN_DEGRADATION : granularity === 'document' ? DOC_DEGRADATION : undefined;

function allOccurrences(text: string, quote: string) {
  const positions: number[] = [];
  for (let at = text.indexOf(quote); at >= 0 && positions.length < 10_000; at = text.indexOf(quote, at + Math.max(1, quote.length))) {
    positions.push(at);
  }
  return positions;
}

const selectBlocks = (blocks: readonly PassageTextBlock[], blockId?: string, page?: number) =>
  blockId
    ? blocks.filter(block => block.id === blockId)
    : page !== undefined && blocks.some(block => block.page !== undefined)
      ? blocks.filter(block => block.page === page)
      : blocks;

const locatedSpan = (
  block: PassageTextBlock,
  start: number,
  quote: string,
  granularity: PassageGranularity,
  occurrenceIndex?: number,
): PassageProjection => {
  const end = start + quote.length;
  const reason = degradationReason(granularity);
  return {
    granularity,
    degraded: granularity !== 'passage',
    ...(reason ? { degradationReason: reason } : {}),
    blockId: block.id,
    ...(block.page === undefined ? {} : { page: block.page }),
    start,
    end,
    occurrenceIndex: Math.max(0, occurrenceIndex ?? allOccurrences(block.text, quote).indexOf(start)),
    quote,
    prefix: block.text.slice(Math.max(0, start - 48), start),
    suffix: block.text.slice(end, end + 48),
  };
};

const degradedProjection = (
  granularity: 'page' | 'document',
  text: string,
  extra?: { blockId?: string; page?: number },
): PassageProjection => ({
  granularity,
  degraded: true,
  degradationReason: degradationReason(granularity)!,
  ...(extra?.blockId ? { blockId: extra.blockId } : {}),
  ...(extra?.page !== undefined ? { page: extra.page } : {}),
  quote: text.slice(0, 600),
  prefix: '',
  suffix: text.slice(600, 648),
});

export function locateQuoteInBlocks(
  blocks: readonly PassageTextBlock[], input: PassageLocationInput,
): PassageProjection | undefined {
  const granularity = input.granularity ?? 'passage';
  const selected = selectBlocks(blocks, input.blockId, input.page);
  const exactOffsets = safeInt(input.start, 0, MAX_OFFSET) && safeInt(input.end, 1, MAX_OFFSET) && input.end > input.start;
  for (const block of selected) {
    const quote = exactOffsets ? quoteAtOffsets(block.text, input.start!, input.end!) : undefined;
    if (quote !== undefined) {
      if (input.quote !== undefined && input.quote !== quote) continue;
      return locatedSpan(block, input.start!, quote, granularity, input.occurrenceIndex);
    }
    if (typeof input.quote === 'string' && input.quote.length > 0 && input.quote.length <= 4000) {
      const occurrences = allOccurrences(block.text, input.quote);
      const occurrence = input.occurrenceIndex ?? (occurrences.length === 1 ? 0 : -1);
      if (occurrence >= 0 && occurrences[occurrence] !== undefined) {
        return locatedSpan(block, occurrences[occurrence]!, input.quote, granularity, occurrence);
      }
    }
  }
  if (!exactOffsets && typeof input.quote !== 'string' && input.blockId && selected[0] && granularity === 'block') {
    return locatedSpan(selected[0], 0, selected[0].text, 'block', 0);
  }
  if (granularity === 'passage' && (typeof input.quote === 'string' || exactOffsets)) return undefined;
  const page = input.page ?? selected.find(item => item.page !== undefined)?.page;
  if (page !== undefined) {
    const pageText = joinBlocks(selected.filter(item => item.page === page || item.page === undefined)) || joinBlocks(selected);
    return degradedProjection('page', pageText, { ...(input.blockId ? { blockId: input.blockId } : {}), page });
  }
  const docText = joinBlocks(blocks);
  return docText.trim() ? degradedProjection('document', docText) : undefined;
}

export function projectPassageLocation(
  blocks: readonly PassageTextBlock[], input: {
    readonly blockId?: string | undefined; readonly start?: number | undefined; readonly end?: number | undefined;
    readonly page?: number | undefined; readonly occurrenceIndex?: number | undefined;
    readonly granularity: PassageGranularity;
  },
): PassageProjection | undefined {
  const selected = selectBlocks(blocks, input.blockId, input.page);
  let projection: PassageProjection | undefined;
  if (input.granularity === 'passage' && input.start !== undefined && input.end !== undefined) {
    const block = selected[0];
    const quote = block && quoteAtOffsets(block.text, input.start, input.end);
    if (!block || quote === undefined) return undefined;
    projection = locatedSpan(block, input.start, quote, 'passage', input.occurrenceIndex);
  } else if (input.granularity === 'block' && input.blockId && selected[0]) {
    projection = locatedSpan(selected[0], 0, selected[0].text, 'block', 0);
  } else if (input.granularity === 'page' && input.page !== undefined) {
    projection = degradedProjection('page', joinBlocks(selected), {
      ...(input.blockId ? { blockId: input.blockId } : {}), page: input.page,
    });
  } else if (input.granularity === 'document') {
    const docText = joinBlocks(blocks);
    if (docText.trim()) projection = degradedProjection('document', docText);
  }
  return projection;
}
