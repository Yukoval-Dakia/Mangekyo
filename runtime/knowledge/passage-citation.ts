import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJsonString, createAuthorizedFactReader, isFactUnavailable, type FactId, type FactSnapshot, type JsonObject, type ReadTransaction, type Revision } from '../../kernel/src/host-api.ts';
import { studioLearner } from '../host-core/identity.ts';

export type PassageGranularity = 'passage' | 'block' | 'page' | 'document';
export type PassageRefPayload = { readonly v: 1; readonly id: FactId; readonly rev: Revision; readonly g: PassageGranularity; readonly b?: string; readonly s?: number; readonly e?: number; readonly p?: number; readonly occ?: number; readonly ch?: string };
export type PassageTextBlock = { readonly id: string; readonly text: string; readonly page?: number | undefined };
export type PassageProjection = {
  readonly granularity: PassageGranularity; readonly degraded: boolean; readonly degradationReason?: string;
  readonly blockId?: string; readonly page?: number; readonly start?: number; readonly end?: number;
  readonly occurrenceIndex?: number; readonly quote: string; readonly prefix: string; readonly suffix: string;
};
export type PassageAnchor = Omit<PassageProjection, 'quote' | 'prefix' | 'suffix'> & { readonly quoteHash?: string };

const SCAN_DEGRADATION = '扫描原件暂无可核对段落坐标，已按页定位。';
const DOC_DEGRADATION = '原件暂无可核对文字坐标，已按整篇定位。';
const GRANULARITIES = new Set<PassageGranularity>(['passage', 'block', 'page', 'document']);
const secretFallback = createHash('sha256').update('mangekyo-passage-citation-v1').update(String(studioLearner)).digest();
const secretKey = () => process.env.MANGEKYO_CITATION_SECRET?.trim() || secretFallback;
const digest8 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 8);
const safeInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const cleanKey = (v: unknown, max = 128) => (typeof v === 'string' && v.trim() && v.length <= max && !v.includes('\u0000') ? v : undefined);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const quoteDigest = (p: Pick<PassageProjection, 'prefix' | 'quote' | 'suffix'>) => digest8(`${p.prefix}|${p.quote}|${p.suffix}`);
const signature = (payload: PassageRefPayload): string => createHmac('sha256', secretKey()).update(canonicalJsonString(payload)).digest('base64url').slice(0, 16);

export const encodePassageRef = (payload: PassageRefPayload): string =>
  `mkref1.${Buffer.from(canonicalJsonString(payload)).toString('base64url')}.${signature(payload)}`;

export function decodePassageRef(handle: string): PassageRefPayload | undefined {
  const match = /^mkref1\.([A-Za-z0-9_-]{20,1200})\.([A-Za-z0-9_-]{16})$/.exec(handle.trim());
  if (!match) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const id = cleanKey(row.id, 26);
  const g = row.g as PassageGranularity;
  if (row.v !== 1 || !id || !safeInt(row.rev, 1, 2147483647) || !GRANULARITIES.has(g)) return undefined;
  const payload: Record<string, unknown> = { v: 1, id: id as FactId, rev: row.rev as Revision, g };
  if (row.b !== undefined) {
    const b = cleanKey(row.b);
    if (!b) return undefined;
    payload.b = b;
  }
  for (const [k, min, max] of [['s', 0, 2_000_000], ['e', 1, 2_000_000], ['p', 0, 10_000], ['occ', 0, 10_000]] as const) {
    if (row[k] !== undefined) {
      if (!safeInt(row[k], min, max)) return undefined;
      payload[k] = row[k];
    }
  }
  if (row.ch !== undefined) {
    if (typeof row.ch !== 'string' || !/^[0-9a-f]{8}$/.test(row.ch)) return undefined;
    payload.ch = row.ch;
  }
  const [left, right] = [Buffer.from(match[2]!), Buffer.from(signature(payload as PassageRefPayload))];
  return left.length === right.length && timingSafeEqual(left, right) ? payload as PassageRefPayload : undefined;
}

function mapRawBlocks(entries: readonly unknown[], knownOnly: boolean): PassageTextBlock[] {
  return entries.flatMap((entry, index) => {
    const row = obj(entry);
    const body = obj(row.body);
    const text = knownOnly && body.status !== 'known' ? '' : typeof body.text === 'string' ? body.text : typeof body.latex === 'string' ? body.latex : '';
    if (!text.trim()) return [];
    const pageRaw = body.page ?? obj(body.crop_ref).page;
    return [{ id: cleanKey(row.id) ?? `block-${index + 1}`, text, ...(safeInt(pageRaw, 1, 10_000) ? { page: pageRaw } : {}) }];
  });
}

export function extractPassageBlocks(fact: FactSnapshot): readonly PassageTextBlock[] {
  const value = obj(fact.value);
  const blocks = mapRawBlocks(list(value.blocks), false);
  if (blocks.length) return blocks;
  const unitBlocks = mapRawBlocks(list(obj(value.unit).blocks), true);
  if (unitBlocks.length) return unitBlocks;
  const direct = typeof value.text === 'string' ? value.text : '';
  return direct.trim() ? [{ id: 'text', text: direct }] : [];
}

function allOccurrences(text: string, quote: string) {
  const positions: number[] = [];
  for (let at = text.indexOf(quote); at >= 0 && positions.length < 10_000; at = text.indexOf(quote, at + Math.max(1, quote.length))) positions.push(at);
  return positions;
}

const selectBlocks = (blocks: readonly PassageTextBlock[], blockId?: string, page?: number) =>
  blockId ? blocks.filter(b => b.id === blockId) : page !== undefined && blocks.some(b => b.page !== undefined) ? blocks.filter(b => b.page === page) : blocks;

const located = (block: PassageTextBlock, start: number, end: number, occurrenceIndex: number, quote: string, granularity: PassageGranularity): PassageProjection => ({
  granularity, degraded: granularity !== 'passage',
  ...(granularity === 'page' ? { degradationReason: SCAN_DEGRADATION } : granularity === 'document' ? { degradationReason: DOC_DEGRADATION } : {}),
  blockId: block.id, ...(block.page === undefined ? {} : { page: block.page }), start, end, occurrenceIndex, quote,
  prefix: block.text.slice(Math.max(0, start - 48), start), suffix: block.text.slice(end, end + 48),
});

const degradedProjection = (granularity: 'page' | 'document', text: string, extra?: { blockId?: string; page?: number }): PassageProjection => ({
  granularity, degraded: true, degradationReason: granularity === 'page' ? SCAN_DEGRADATION : DOC_DEGRADATION,
  ...(extra?.blockId ? { blockId: extra.blockId } : {}), ...(extra?.page !== undefined ? { page: extra.page } : {}),
  quote: text.slice(0, 600), prefix: '', suffix: text.slice(600, 648),
});

export function locateQuoteInBlocks(
  blocks: readonly PassageTextBlock[],
  input: { readonly blockId?: string | undefined; readonly start?: number | undefined; readonly end?: number | undefined; readonly page?: number | undefined; readonly occurrenceIndex?: number | undefined; readonly quote?: string | undefined; readonly granularity?: PassageGranularity | undefined },
): PassageProjection | undefined {
  const granularity = input.granularity ?? 'passage';
  const selected = selectBlocks(blocks, input.blockId, input.page);
  const exactOffsets = safeInt(input.start, 0, 2_000_000) && safeInt(input.end, 1, 2_000_000) && input.end > input.start;
  for (const block of selected) {
    if (exactOffsets && input.start! < block.text.length && input.end! <= block.text.length) {
      const quote = block.text.slice(input.start!, input.end!);
      if (input.quote !== undefined && input.quote !== quote) continue;
      return located(block, input.start!, input.end!, Math.max(0, input.occurrenceIndex ?? allOccurrences(block.text, quote).indexOf(input.start!)), quote, granularity);
    }
    if (typeof input.quote === 'string' && input.quote.length > 0 && input.quote.length <= 4000) {
      const occurrences = allOccurrences(block.text, input.quote);
      const occ = input.occurrenceIndex ?? (occurrences.length === 1 ? 0 : -1);
      if (occ >= 0 && occurrences[occ] !== undefined) return located(block, occurrences[occ]!, occurrences[occ]! + input.quote.length, occ, input.quote, granularity);
    }
  }
  if (!exactOffsets && typeof input.quote !== 'string' && input.blockId && selected[0] && granularity === 'block') {
    return located(selected[0], 0, selected[0].text.length, 0, selected[0].text, 'block');
  }
  if (granularity === 'passage' && (typeof input.quote === 'string' || exactOffsets)) return undefined;
  const page = input.page ?? selected.find(item => item.page !== undefined)?.page;
  if (page !== undefined) {
    const pageText = selected.filter(i => i.page === page || i.page === undefined).map(i => i.text).join('\n\n') || selected.map(i => i.text).join('\n\n');
    return degradedProjection('page', pageText, { ...(input.blockId ? { blockId: input.blockId } : {}), page });
  }
  const docText = blocks.map(item => item.text).join('\n\n');
  return docText.trim() ? degradedProjection('document', docText) : undefined;
}

export const passagePayloadFromProjection = (id: FactId, rev: Revision, p: PassageProjection): PassageRefPayload => ({
  v: 1, id, rev, g: p.granularity, ...(p.blockId ? { b: p.blockId } : {}), ...(p.start !== undefined ? { s: p.start } : {}),
  ...(p.end !== undefined ? { e: p.end } : {}), ...(p.page !== undefined ? { p: p.page } : {}),
  ...(p.occurrenceIndex !== undefined ? { occ: p.occurrenceIndex } : {}), ch: quoteDigest(p),
});

export const anchorFromPayload = (p: PassageRefPayload, proj: PassageProjection): PassageAnchor => ({
  granularity: p.g, degraded: proj.degraded, ...(proj.degradationReason ? { degradationReason: proj.degradationReason } : {}),
  ...(p.b ? { blockId: p.b } : {}), ...(p.p !== undefined ? { page: p.p } : {}), ...(p.s !== undefined ? { start: p.s } : {}),
  ...(p.e !== undefined ? { end: p.e } : {}), ...(p.occ !== undefined ? { occurrenceIndex: p.occ } : {}), ...(p.ch ? { quoteHash: p.ch } : {}),
});

export function projectionFromPayload(blocks: readonly PassageTextBlock[], payload: PassageRefPayload): PassageProjection | undefined {
  const selected = selectBlocks(blocks, payload.b, payload.p);
  let projection: PassageProjection | undefined;
  if (payload.g === 'passage' && payload.s !== undefined && payload.e !== undefined) {
    const block = selected[0];
    if (!block || payload.s >= block.text.length || payload.e > block.text.length || payload.e <= payload.s) return undefined;
    const quote = block.text.slice(payload.s, payload.e);
    projection = located(block, payload.s, payload.e, Math.max(0, payload.occ ?? allOccurrences(block.text, quote).indexOf(payload.s)), quote, 'passage');
  } else if (payload.g === 'block' && payload.b && selected[0]) {
    projection = located(selected[0], 0, selected[0].text.length, 0, selected[0].text, 'block');
  } else if (payload.g === 'page' && payload.p !== undefined) {
    projection = degradedProjection('page', selected.map(i => i.text).join('\n\n'), { ...(payload.b ? { blockId: payload.b } : {}), page: payload.p });
  } else if (payload.g === 'document') {
    const docText = blocks.map(i => i.text).join('\n\n');
    if (docText.trim()) projection = degradedProjection('document', docText);
  }
  return projection && (!payload.ch || quoteDigest(projection) === payload.ch) ? projection : undefined;
}

/** Reading aids require the complete pinned passage anchor and a unique block identity. */
export function exactReadingPassage(blocks: readonly PassageTextBlock[], payload: PassageRefPayload) {
  if (payload.g !== 'passage' || !payload.b || !payload.ch || payload.s === undefined || payload.e === undefined || payload.occ === undefined) return;
  const matches = blocks.filter(b => b.id === payload.b);
  const block = matches[0];
  if (!block || matches.length !== 1 || block.page !== payload.p) return;
  const projection = projectionFromPayload(matches, payload);
  return projection && allOccurrences(block.text, projection.quote)[payload.occ] === payload.s ? projection : undefined;
}

export const isScanLikeWithoutCoordinates = (fact: FactSnapshot) =>
  ['photo', 'pdf', 'document', 'paper-return'].includes(String(obj(fact.value).kind ?? '')) && list(obj(obj(fact.value).unit).blocks).length === 0;

export const readPinnedPassageFact = (tx: ReadTransaction, id: FactId, rev: Revision) =>
  createAuthorizedFactReader(tx, 'teaching', () => true).fact(id, { mode: 'pinned', rev });

export const readFollowingFactRev = (tx: ReadTransaction, id: FactId) =>
  createAuthorizedFactReader(tx, 'teaching', () => true).fact(id, { mode: 'following' })
    .then(fact => fact.ref.rev, error => (isFactUnavailable(error) ? undefined : Promise.reject(error)));

export const citationInputObject = (input: Record<string, unknown>): JsonObject =>
  JSON.parse(canonicalJsonString(input, { omitUndefined: true })) as JsonObject;
