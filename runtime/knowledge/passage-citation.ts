import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  canonicalJsonString, createAuthorizedFactReader, isFactUnavailable,
  type FactId, type FactSnapshot, type JsonObject, type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import { studioLearner } from '../host-core/identity.ts';

export type PassageGranularity = 'passage' | 'block' | 'page' | 'document';
export type PassageRefPayload = {
  readonly v: 1;
  readonly id: FactId;
  readonly rev: Revision;
  readonly g: PassageGranularity;
  readonly b?: string;
  readonly s?: number;
  readonly e?: number;
  readonly p?: number;
  readonly occ?: number;
  readonly ch?: string;
};
export type PassageTextBlock = {
  readonly id: string;
  readonly text: string;
  readonly page?: number | undefined;
};
export type PassageProjection = {
  readonly granularity: PassageGranularity;
  readonly degraded: boolean;
  readonly degradationReason?: string;
  readonly blockId?: string;
  readonly page?: number | undefined;
  readonly start?: number;
  readonly end?: number;
  readonly occurrenceIndex?: number;
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
};
export type PassageAnchor = Omit<PassageProjection, 'quote' | 'prefix' | 'suffix'> & { readonly quoteHash?: string };

const SCAN_DEGRADATION = '扫描原件暂无可核对段落坐标，已按页定位。';
const DOC_DEGRADATION = '原件暂无可核对文字坐标，已按整篇定位。';
const secretFallback = createHash('sha256').update('mangekyo-passage-citation-v1').update(String(studioLearner)).digest();
const secretKey = () => process.env.MANGEKYO_CITATION_SECRET?.trim() || secretFallback;
const b64url = (input: string | Buffer) => Buffer.from(input).toString('base64url');
const unb64url = (input: string) => Buffer.from(input, 'base64url').toString('utf8');
const digest8 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 8);
const safeInteger = (value: unknown, min: number, max: number) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const cleanKey = (value: unknown, max = 128) =>
  typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\u0000') ? value : undefined;

function signature(payload: PassageRefPayload): string {
  return createHmac('sha256', secretKey()).update(canonicalJsonString(payload)).digest('base64url').slice(0, 16);
}

export function encodePassageRef(payload: PassageRefPayload): string {
  return `mkref1.${b64url(canonicalJsonString(payload))}.${signature(payload)}`;
}

export function decodePassageRef(handle: string): PassageRefPayload | undefined {
  const match = /^mkref1\.([A-Za-z0-9_-]{20,1200})\.([A-Za-z0-9_-]{16})$/.exec(handle.trim());
  if (!match) return undefined;
  let value: unknown;
  try { value = JSON.parse(unb64url(match[1]!)); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const id = cleanKey(row.id, 26);
  const rev = row.rev;
  const g = row.g;
  if (row.v !== 1 || !id || !safeInteger(rev, 1, 2147483647) ||
      (g !== 'passage' && g !== 'block' && g !== 'page' && g !== 'document')) return undefined;
  const payload: PassageRefPayload = { v: 1, id: id as FactId, rev: rev as Revision, g };
  if (row.b !== undefined) {
    const b = cleanKey(row.b);
    if (!b) return undefined;
    (payload as { b?: string }).b = b;
  }
  for (const [key, target, max] of [['s', 's', 2_000_000], ['e', 'e', 2_000_000], ['p', 'p', 10_000], ['occ', 'occ', 10_000]] as const) {
    if (row[key] !== undefined) {
      if (!safeInteger(row[key], key === 'e' ? 1 : key === 'p' || key === 'occ' ? 0 : 0, max)) return undefined;
      (payload as Record<string, unknown>)[target] = row[key];
    }
  }
  if (row.ch !== undefined) {
    if (typeof row.ch !== 'string' || !/^[0-9a-f]{8}$/.test(row.ch)) return undefined;
    (payload as { ch?: string }).ch = row.ch;
  }
  const expected = signature(payload);
  const actual = match[2]!;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return undefined;
  return payload;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function pageOf(body: Record<string, unknown>, fallback?: number): number | undefined {
  const crop = obj(body.crop_ref);
  const direct = body.page ?? crop.page;
  return safeInteger(direct, 1, 10_000) ? direct as number : fallback;
}

function textOfBody(body: Record<string, unknown>): string {
  if (typeof body.text === 'string') return body.text;
  if (typeof body.latex === 'string') return body.latex;
  return '';
}

export function extractPassageBlocks(fact: FactSnapshot): readonly PassageTextBlock[] {
  const value = obj(fact.value);
  const blocks = list(value.blocks).flatMap((entry, index) => {
    const row = obj(entry);
    const body = obj(row.body);
    const text = textOfBody(body);
    if (!text.trim()) return [];
    return [{
      id: cleanKey(row.id) ?? `block-${index + 1}`,
      text,
      ...(pageOf(body) === undefined ? {} : { page: pageOf(body) }),
    }];
  });
  if (blocks.length) return blocks;
  const unit = obj(value.unit);
  const unitBlocks = list(unit.blocks).flatMap((entry, index) => {
    const row = obj(entry);
    const body = obj(row.body);
    if (body.status !== 'known') return [];
    const text = textOfBody(body);
    if (!text.trim()) return [];
    return [{
      id: cleanKey(row.id) ?? `block-${index + 1}`,
      text,
      ...(pageOf(body) === undefined ? {} : { page: pageOf(body) }),
    }];
  });
  if (unitBlocks.length) return unitBlocks;
  const direct = typeof value.text === 'string' ? value.text : '';
  return direct.trim() ? [{ id: 'text', text: direct }] : [];
}

const allOccurrences = (text: string, quote: string) => {
  const positions: number[] = [];
  let at = text.indexOf(quote);
  while (at >= 0 && positions.length < 10_000) {
    positions.push(at);
    at = text.indexOf(quote, at + Math.max(1, quote.length));
  }
  return positions;
};

function located(block: PassageTextBlock, start: number, end: number, occurrenceIndex: number, quote: string,
  granularity: PassageGranularity, extra: Partial<PassageProjection> = {}): PassageProjection {
  return {
    granularity,
    degraded: granularity !== 'passage',
    ...(granularity === 'page' ? { degradationReason: SCAN_DEGRADATION } : {}),
    ...(granularity === 'document' ? { degradationReason: DOC_DEGRADATION } : {}),
    blockId: block.id,
    ...(block.page === undefined ? {} : { page: block.page }),
    start,
    end,
    occurrenceIndex,
    quote,
    prefix: block.text.slice(Math.max(0, start - 48), start),
    suffix: block.text.slice(end, end + 48),
    ...extra,
  };
}

export function locateQuoteInBlocks(
  blocks: readonly PassageTextBlock[],
  input: {
    readonly blockId?: string | undefined;
    readonly start?: number | undefined;
    readonly end?: number | undefined;
    readonly page?: number | undefined;
    readonly occurrenceIndex?: number | undefined;
    readonly quote?: string | undefined;
    readonly granularity?: PassageGranularity | undefined;
  },
): PassageProjection | undefined {
  const requestedGranularity = input.granularity ?? 'passage';
  const selected = input.blockId ? blocks.filter(block => block.id === input.blockId)
    : input.page !== undefined && blocks.some(block => block.page !== undefined)
      ? blocks.filter(block => block.page === input.page)
      : blocks;
  const exactOffsets = safeInteger(input.start, 0, 2_000_000) && safeInteger(input.end, 1, 2_000_000) && input.end! > input.start!;
  for (const block of selected) {
    if (exactOffsets && input.start! < block.text.length && input.end! <= block.text.length) {
      const quote = block.text.slice(input.start!, input.end!);
      if (input.quote !== undefined && input.quote !== quote) continue;
      const occurrenceIndex = input.occurrenceIndex ?? allOccurrences(block.text, quote).indexOf(input.start!);
      return located(block, input.start!, input.end!, Math.max(0, occurrenceIndex), quote, requestedGranularity === 'passage' ? 'passage' : requestedGranularity);
    }
    if (typeof input.quote === 'string' && input.quote.length > 0 && input.quote.length <= 4000) {
      const occurrences = allOccurrences(block.text, input.quote);
      const occurrenceIndex = input.occurrenceIndex ?? (occurrences.length === 1 ? 0 : -1);
      const start = occurrenceIndex >= 0 ? occurrences[occurrenceIndex] : undefined;
      if (start !== undefined) {
        return located(block, start, start + input.quote.length, occurrenceIndex, input.quote,
          requestedGranularity === 'passage' ? 'passage' : requestedGranularity);
      }
    }
  }
  if (!exactOffsets && typeof input.quote !== 'string') {
    const block = input.blockId ? selected[0] : undefined;
    if (block && requestedGranularity === 'block') {
      return located(block, 0, block.text.length, 0, block.text, 'block');
    }
  }
  const page = input.page ?? selected.find(item => item.page !== undefined)?.page;
  const wantsPassage = requestedGranularity === 'passage' && (typeof input.quote === 'string' || exactOffsets);
  if (!wantsPassage && page !== undefined) {
    const pageText = selected.filter(item => item.page === page || item.page === undefined).map(item => item.text).join('\n\n') || selected.map(item => item.text).join('\n\n');
    return {
      granularity: 'page', degraded: true, degradationReason: SCAN_DEGRADATION,
      ...(input.blockId ? { blockId: input.blockId } : {}), page,
      quote: pageText.slice(0, 600), prefix: '', suffix: pageText.slice(600, 648),
    };
  }
  const documentText = blocks.map(item => item.text).join('\n\n');
  if (wantsPassage) return undefined;
  if (!documentText.trim()) return undefined;
  return {
    granularity: 'document', degraded: true, degradationReason: DOC_DEGRADATION,
    quote: documentText.slice(0, 600), prefix: '', suffix: documentText.slice(600, 648),
  };
}

export function passagePayloadFromProjection(id: FactId, rev: Revision, projection: PassageProjection): PassageRefPayload {
  const context = `${projection.prefix}|${projection.quote}|${projection.suffix}`;
  return {
    v: 1, id, rev, g: projection.granularity,
    ...(projection.blockId ? { b: projection.blockId } : {}),
    ...(projection.start !== undefined ? { s: projection.start } : {}),
    ...(projection.end !== undefined ? { e: projection.end } : {}),
    ...(projection.page !== undefined ? { p: projection.page } : {}),
    ...(projection.occurrenceIndex !== undefined ? { occ: projection.occurrenceIndex } : {}),
    ch: digest8(context),
  };
}

export function anchorFromPayload(payload: PassageRefPayload, projection: PassageProjection): PassageAnchor {
  return {
    granularity: payload.g,
    degraded: projection.degraded,
    ...(projection.degradationReason ? { degradationReason: projection.degradationReason } : {}),
    ...(payload.b ? { blockId: payload.b } : {}),
    ...(payload.p !== undefined ? { page: payload.p } : {}),
    ...(payload.s !== undefined ? { start: payload.s } : {}),
    ...(payload.e !== undefined ? { end: payload.e } : {}),
    ...(payload.occ !== undefined ? { occurrenceIndex: payload.occ } : {}),
    ...(payload.ch ? { quoteHash: payload.ch } : {}),
  };
}

export function projectionFromPayload(blocks: readonly PassageTextBlock[], payload: PassageRefPayload): PassageProjection | undefined {
  const selected = payload.b ? blocks.filter(block => block.id === payload.b)
    : payload.p !== undefined && blocks.some(block => block.page !== undefined)
      ? blocks.filter(block => block.page === payload.p)
      : blocks;
  let projection: PassageProjection | undefined;
  if (payload.g === 'passage' && payload.s !== undefined && payload.e !== undefined) {
    const block = selected[0];
    if (!block || payload.s >= block.text.length || payload.e > block.text.length || payload.e <= payload.s) return undefined;
    const quote = block.text.slice(payload.s, payload.e);
    const occurrences = allOccurrences(block.text, quote);
    const occurrenceIndex = payload.occ ?? occurrences.indexOf(payload.s);
    projection = located(block, payload.s, payload.e, Math.max(0, occurrenceIndex), quote, 'passage');
  } else if (payload.g === 'block') {
    const block = payload.b ? selected[0] : undefined;
    if (block) projection = located(block, 0, block.text.length, 0, block.text, 'block');
  } else if (payload.g === 'page') {
    const page = payload.p;
    if (page === undefined) return undefined;
    const pageText = selected.map(item => item.text).join('\n\n');
    projection = {
      granularity: 'page', degraded: true, degradationReason: SCAN_DEGRADATION,
      ...(payload.b ? { blockId: payload.b } : {}), page,
      quote: pageText.slice(0, 600), prefix: '', suffix: pageText.slice(600, 648),
    };
  } else if (payload.g === 'document') {
    const documentText = blocks.map(item => item.text).join('\n\n');
    if (documentText.trim()) projection = {
      granularity: 'document', degraded: true, degradationReason: DOC_DEGRADATION,
      quote: documentText.slice(0, 600), prefix: '', suffix: documentText.slice(600, 648),
    };
  }
  if (!projection) return undefined;
  if (payload.ch && digest8(`${projection.prefix}|${projection.quote}|${projection.suffix}`) !== payload.ch) return undefined;
  return projection;
}

/** Reading aids require the complete pinned passage anchor and a unique block identity. */
export function exactReadingPassage(blocks: readonly PassageTextBlock[], payload: PassageRefPayload) {
  if (payload.g !== 'passage' || !payload.b || !payload.ch ||
      payload.s === undefined || payload.e === undefined || payload.occ === undefined) return;
  const matches = blocks.filter(block => block.id === payload.b);
  const block = matches[0];
  if (!block || matches.length !== 1 || block.page !== payload.p) return;
  const projection = projectionFromPayload(matches, payload);
  if (!projection || allOccurrences(block.text, projection.quote)[payload.occ] !== payload.s) return;
  return projection;
}

export function isScanLikeWithoutCoordinates(fact: FactSnapshot): boolean {
  const value = obj(fact.value);
  const unit = obj(value.unit);
  return ['photo', 'pdf', 'document', 'paper-return'].includes(String(value.kind ?? '')) && list(unit.blocks).length === 0;
}

export async function readPinnedPassageFact(tx: ReadTransaction, id: FactId, rev: Revision) {
  return createAuthorizedFactReader(tx, 'teaching', () => true).fact(id, { mode: 'pinned', rev });
}

export async function readFollowingFactRev(tx: ReadTransaction, id: FactId) {
  try {
    return (await createAuthorizedFactReader(tx, 'teaching', () => true).fact(id, { mode: 'following' })).ref.rev;
  } catch (error) {
    if (isFactUnavailable(error)) return undefined;
    throw error;
  }
}

export function citationInputObject(input: Record<string, unknown>): JsonObject {
  return JSON.parse(canonicalJsonString(input, { omitUndefined: true })) as JsonObject;
}
