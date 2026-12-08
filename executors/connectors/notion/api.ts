import { isJson, isRecord, type Json, type JsonObject, type LearnerId } from '@mangekyo/kernel';

export const notionVersion = '2026-03-11';
export type NotionCursor = { readonly pageId: string; readonly lastEditedTime: string };
export type NotionRoot = { readonly kind: 'page'; readonly id: string } | { readonly kind: 'data-source'; readonly id: string };
export type NotionSelectionWitness = { readonly learner: LearnerId; readonly selectionId: string; readonly selectionEpoch: string };
export type NotionReadRequest =
  | { readonly method: 'GET'; readonly path: `/v1/pages/${string}` | `/v1/blocks/${string}/children${string}` }
  | { readonly method: 'POST'; readonly path: `/v1/data_sources/${string}/query`; readonly body: Json };
export type NotionReadResponse = { readonly status: number; readonly body: unknown };
export type NotionInvalidatedSource = { readonly kind: 'selection' } | { readonly kind: 'page'; readonly pageId: string };
export type NotionProjectedBlock = { readonly id: string; readonly parentId: string | null; readonly text: string; readonly body: JsonObject };

export class NotionSourceUnavailable extends Error {
  constructor(message: string, readonly invalidated?: NotionInvalidatedSource) { super(message); }
}
export class NotionSourceChanged extends Error {}
export class NotionSourceUnconfirmed extends Error {}
export class NotionTemporaryFailure extends NotionSourceUnconfirmed {
  constructor(readonly status: number) { super(`Notion 暂时不可读（HTTP ${status}）。`); }
}
export class NotionChildUnavailable extends Error {}

export function notionId(input: unknown): string {
  if (typeof input !== 'string' || !/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(input)) {
    throw new Error('Notion 标识无效。');
  }
  return input.replaceAll('-', '').toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

export function notionTimestamp(input: unknown): string {
  if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(input)) {
    throw new Error('Notion 编辑时间无效。');
  }
  const exact = !input.includes('.') ? input.replace('Z', '.000Z') : input.replace(/\.(\d{1,3})Z$/, (_, ms: string) => '.' + ms.padEnd(3, '0') + 'Z');
  const parsed = new Date(input);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== exact) throw new Error('Notion 编辑时间无效。');
  return exact;
}

export function notionRecord(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw new Error('Notion 记录格式无效。');
  return input;
}
function response({ status, body }: NotionReadResponse, sourceBoundary?: NotionInvalidatedSource) {
  const invalidated = status === 401 ? { kind: 'selection' } as const : status === 403 || status === 404 ? sourceBoundary : undefined;
  if (invalidated) throw new NotionSourceUnavailable('Notion 来源已不可用。', invalidated);
  if (status === 408 || status === 429 || (status >= 500 && status < 600)) throw new NotionTemporaryFailure(status);
  if (status !== 200) throw new Error(`Notion 读取失败（HTTP ${status}）。`);
  return notionRecord(body);
}
function pagination(value: NotionReadResponse, seen: Set<string>, sourceBoundary?: NotionInvalidatedSource) {
  const { object, results, has_more, next_cursor, request_status } = response(value, sourceBoundary);
  if (request_status !== undefined && notionRecord(request_status).type === 'incomplete') throw new Error('Notion 查询结果不完整。');
  if (object !== 'list' || !Array.isArray(results) ||
      (has_more === false ? next_cursor !== null : has_more !== true || typeof next_cursor !== 'string' || !next_cursor)) {
    throw new Error('Notion 分页响应无效。');
  }
  const next = next_cursor as string | null;
  if (next !== null) {
    if (seen.has(next)) throw new Error('Notion 分页游标重复。');
    seen.add(next);
  }
  return { results, next };
}
function richText(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value.map(item => {
    const part = notionRecord(item);
    if (typeof part.plain_text !== 'string') throw new Error('Notion 富文本响应无效。');
    return part.plain_text;
  }).join('');
}
const pageBoundary = (root: NotionRoot, pageId: string): NotionInvalidatedSource =>
  root.kind === 'page' ? { kind: 'selection' } : { kind: 'page', pageId };

function pageMetadata(value: unknown, root: NotionRoot, expectedId?: string) {
  const page = notionRecord(value);
  const pageId = notionId(page.id);
  if (page.object !== 'page') throw new Error('Notion 响应不是页面。');
  if (expectedId !== undefined && pageId !== expectedId) throw new Error('Notion 页面响应标识不匹配。');
  if (page.in_trash === true || page.is_archived === true || page.archived === true || (root.kind === 'page' && pageId !== root.id)) {
    throw new NotionSourceUnavailable('Notion 页面不在获准来源内。', pageBoundary(root, pageId));
  }
  if (root.kind === 'data-source') {
    const parent = notionRecord(page.parent);
    if (parent.type !== 'data_source_id' || notionId(parent.data_source_id) !== root.id) {
      throw new NotionSourceUnavailable('Notion 数据行已移出获准来源。', { kind: 'page', pageId });
    }
  }
  const properties = Object.entries(notionRecord(page.properties)).map(([name, property]) => ({ name, value: notionRecord(property) }));
  const title = richText(properties.find(({ value }) => value.type === 'title')?.value.title);
  return { pageId, lastEditedTime: notionTimestamp(page.last_edited_time), title, properties };
}

// A8-10: a hostile or huge source must not drive unbounded request/memory growth.
const MAX_ROW_PAGES = 40, MAX_ROWS = 4_000, MAX_BLOCK_PAGES = 40, MAX_BLOCKS = 20_000, MAX_BLOCK_DEPTH = 12;

export function* notionReadRows(
  root: Extract<NotionRoot, { kind: 'data-source' }>,
  since?: NotionCursor,
): Generator<NotionReadRequest, readonly NotionCursor[], NotionReadResponse> {
  const selected = { ...root, id: notionId(root.id) };
  const cursors = new Set<string>(), rows = new Map<string, NotionCursor>();
  let cursor: string | null = null, pages = 0;
  do {
    if (++pages > MAX_ROW_PAGES || rows.size > MAX_ROWS) throw new Error('Notion 数据源规模超出本轮同步上限。');
    const reply = yield {
      method: 'POST', path: `/v1/data_sources/${selected.id}/query`,
      body: {
        page_size: 100, result_type: 'page', sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }],
        ...(cursor === null ? {} : { start_cursor: cursor }),
      },
    };
    const page = pagination(reply, cursors, { kind: 'selection' });
    for (const result of page.results) {
      const { pageId, lastEditedTime } = pageMetadata(result, selected);
      const previous = rows.get(pageId);
      if (!previous || previous.lastEditedTime < lastEditedTime) rows.set(pageId, { pageId, lastEditedTime });
    }
    cursor = page.next;
  } while (cursor !== null);
  // A8-11: `since` is not a watermark — joining a data source does not bump last_edited_time,
  // so a server-side on_or_after filter would hide moved-in pages forever.
  if (since === undefined) return [...rows.values()];
  const floor = notionTimestamp(since.lastEditedTime);
  return [...rows.values()].filter(row => row.pageId === since.pageId || row.lastEditedTime >= floor);
}

function blockText(kind: string, data: Record<string, unknown>): string {
  if (Array.isArray(data.cells)) return data.cells.map(richText).join(' | ');
  if (kind === 'unsupported') return '[Notion 未返回该块正文]';
  if (typeof data.title === 'string') return data.title;
  if (kind === 'equation' && typeof data.expression === 'string') return data.expression;
  const text = richText(data.rich_text ?? data.caption);
  return text || (['audio', 'embed', 'file', 'image', 'pdf', 'video'].includes(kind) ? `[Notion ${kind}]` : '');
}

function semanticBody(value: Json): Json {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(semanticBody);
  const item = value as Record<string, Json>;
  const signedFile = item.type === 'file';
  // Signed file URLs are reduced to an unsigned origin+path locator so expiring signatures never persist.
  const locator = (child: Json): Json => {
    const url = child !== null && typeof child === 'object' && !Array.isArray(child) ? (child as JsonObject).url : undefined;
    if (typeof url !== 'string') return null;
    try {
      const location = new URL(url);
      return location.protocol === 'https:' && !location.username && !location.password ? { origin: location.origin, path: location.pathname } : null;
    } catch { return null; }
  };
  return Object.fromEntries(Object.entries(item)
    .filter(([key]) => key !== 'expiry_time')
    .map(([key, child]) => [key, signedFile && key === 'file' ? locator(child) : semanticBody(child)]));
}

function* notionReadChildren(
  pageId: string, parentId: string | null, seenBlocks: Set<string>, blocks: NotionProjectedBlock[], boundary: NotionInvalidatedSource,
  depth = 0, budget: { pages: number } = { pages: 0 },
): Generator<NotionReadRequest, void, NotionReadResponse> {
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    if (++budget.pages > MAX_BLOCK_PAGES || blocks.length > MAX_BLOCKS) throw new Error('Notion 页面块规模超出本轮同步上限。');
    const query: string = cursor === null ? 'page_size=100' : `page_size=100&start_cursor=${encodeURIComponent(cursor)}`;
    const reply = yield { method: 'GET', path: `/v1/blocks/${parentId ?? pageId}/children?${query}` };
    if (parentId !== null && (reply.status === 403 || reply.status === 404)) throw new NotionChildUnavailable('Notion 子块已不可用。');
    const page = pagination(reply, cursors, parentId === null ? boundary : undefined);
    for (const entry of page.results) {
      const block = notionRecord(entry);
      const id = notionId(block.id);
      const type = block.type;
      if (block.object !== 'block' || typeof type !== 'string' || typeof block.has_children !== 'boolean' || id === pageId || seenBlocks.has(id)) {
        throw new Error('Notion 块响应无效。');
      }
      seenBlocks.add(id);
      if (block.in_trash === true || block.archived === true) continue;
      const data = notionRecord(block[type] ?? (type === 'unsupported' ? {} : null));
      if (!isJson(data)) throw new Error('Notion 块内容无效。');
      blocks.push({ id, parentId, text: blockText(type, data), body: { type, data: semanticBody(data), ...(type === 'unsupported' ? { availability: 'unavailable' } : {}) } });
      if (block.has_children && type !== 'child_page' && type !== 'child_database') {
        if (depth + 1 >= MAX_BLOCK_DEPTH) throw new Error('Notion 块嵌套深度超出本轮同步上限。');
        yield* notionReadChildren(pageId, id, seenBlocks, blocks, boundary, depth + 1, budget);
      }
    }
    cursor = page.next;
  } while (cursor !== null);
}

function rowPropertyText(type: string, value: unknown): string {
  if (type === 'rich_text') return richText(value);
  if (value == null) return '';
  if (typeof value !== 'object') return String(value);
  if (type === 'multi_select' && Array.isArray(value)) {
    return value.map(item => notionRecord(item).name).filter(n => typeof n === 'string').join(', ');
  }
  if (type === 'select' || type === 'status') {
    const name = notionRecord(value).name;
    return typeof name === 'string' ? name : '';
  }
  if (type === 'date') {
    const { start, end, time_zone } = notionRecord(value);
    return [start, end, time_zone].filter(v => typeof v === 'string').join(' / ');
  }
  return '';
}

async function notionRowProperties(page: ReturnType<typeof pageMetadata>): Promise<NotionProjectedBlock[]> {
  const blocks: NotionProjectedBlock[] = [];
  for (const { name, value: entry } of page.properties) {
    const { id, type } = entry;
    if (typeof type !== 'string' || typeof id !== 'string') throw new Error('Notion 数据行属性标识无效。');
    const raw = entry[type];
    const available = isJson(raw);
    const value = type === 'title' ? richText(raw) : rowPropertyText(type, raw);
    const hashed = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['notion-property', page.pageId, id])));
    const uid = [...new Uint8Array(hashed)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
    blocks.push({
      id: notionId(uid), parentId: null, text: `${name}: ${value || (available ? '' : '[Notion 未返回值]')}`,
      body: { type: 'property', propertyType: type, id, name, value: available ? semanticBody(raw) : null, availability: !available ? 'unavailable' : entry.has_more === true ? 'partial' : 'available' },
    });
  }
  return blocks.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function* notionConfirmPageAccess(
  root: NotionRoot, requestedPage: string,
): Generator<NotionReadRequest, ReturnType<typeof pageMetadata>, NotionReadResponse> {
  const selected = { ...root, id: notionId(root.id) };
  const pageId = notionId(requestedPage);
  if (selected.kind === 'page' && selected.id !== pageId) throw new NotionSourceUnavailable('Notion 页面不在获准来源内。');
  try {
    const reply = yield { method: 'GET', path: `/v1/pages/${pageId}` };
    return pageMetadata(response(reply, pageBoundary(selected, pageId)), selected, pageId);
  } catch (error) {
    if (error instanceof NotionSourceUnavailable || error instanceof NotionTemporaryFailure) throw error;
    throw new NotionSourceUnconfirmed('无法确认 Notion 页面授权。', { cause: error });
  }
}

export async function* notionReadPage(
  root: NotionRoot, requestedPage: string, dispatch?: NotionSelectionWitness,
): AsyncGenerator<NotionReadRequest, { pageId: string; lastEditedTime: string; title: string; root: NotionRoot; dispatch?: NotionSelectionWitness; blocks: NotionProjectedBlock[] }, NotionReadResponse> {
  const selected = { ...root, id: notionId(root.id) };
  const witness = dispatch && { learner: dispatch.learner, selectionId: dispatch.selectionId, selectionEpoch: dispatch.selectionEpoch };
  const first = yield* notionConfirmPageAccess(selected, requestedPage);
  const pageId = first.pageId;
  const blocks: NotionProjectedBlock[] = [];
  try { yield* notionReadChildren(pageId, null, new Set(), blocks, pageBoundary(selected, pageId)); }
  catch (error) {
    if (error instanceof NotionChildUnavailable) yield* notionConfirmPageAccess(selected, pageId);
    throw error;
  }
  const last = yield* notionConfirmPageAccess(selected, pageId);
  if (first.lastEditedTime !== last.lastEditedTime || first.title !== last.title) throw new NotionSourceChanged('拉取期间 Notion 页面有更新，请重试。');
  const properties = selected.kind === 'data-source' ? await notionRowProperties(last) : [];
  return { root: selected, ...(witness ? { dispatch: witness } : {}), pageId, lastEditedTime: last.lastEditedTime, title: last.title, blocks: [...properties, ...blocks] };
}
