import { createHash } from 'node:crypto';

import type { RoutePack } from '../host-core/context.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { canonicalJsonString, createBusScope, createCommandReadContext, FactNotFoundError, isFactUnavailable, type Db, type FactId, type FactSnapshot, type ReadTransaction, type Revision } from '../../kernel/src/host-api.ts';
import { stableId, studioHost, studioLearner, ulidExact } from '../host-core/identity.ts';
import { intakeDocument } from '../../modules/capture/intake-values.ts';
import { materialType } from '../../modules/content/text-material.ts';
import { isMaterialIntakePair, materialIntakeLink } from '../host-core/reading.ts';
import {
  anchorFromPayload, citationInputObject, decodePassageRef, encodePassageRef, extractPassageBlocks,
  isScanLikeWithoutCoordinates, locateQuoteInBlocks, passagePayloadFromProjection, projectionFromPayload,
  readFollowingFactRev, readPinnedPassageFact, type PassageGranularity, type PassageProjection, type PassageRefPayload,
} from './passage-citation.ts';

export type BusSurfaceKind = 'concept' | 'textbook' | 'classroom' | 'paper' | 'question' | 'material' | 'mistake' | 'action';
export type BusQueryItem = { readonly id: string; readonly kind: BusSurfaceKind; readonly title: string; readonly subtitle: string; readonly href: string; readonly rev?: number | undefined; readonly score: number };
export type BusPassage = {
  readonly ref: string; readonly granularity: PassageGranularity; readonly degraded: boolean; readonly degradationReason?: string;
  readonly blockId?: string; readonly page?: number; readonly start?: number; readonly end?: number; readonly occurrenceIndex?: number;
  readonly quote: string; readonly prefix: string; readonly suffix: string; readonly staleRevision: boolean; readonly latestRev: number;
};
export type BusPreviewResponse =
  | { readonly hidden: true; readonly reason: 'revoked' | 'not_found' }
  | { readonly hidden: false; readonly id: string; readonly kind: BusSurfaceKind; readonly rev: number; readonly pinnedRev?: number; readonly title: string; readonly summary: string; readonly href: string; readonly spoilerProtected: boolean; readonly witnesses: readonly { readonly id: string; readonly type: string; readonly rev: number }[]; readonly payload: Record<string, unknown>; readonly passage?: BusPassage };

const SPOILER_KEYS = new Set([
  'expected', 'gradingkey', 'grading_key', 'rubric', 'solution', 'solutions',
  'assessment_contract', 'assessmentcontract', 'masterfirst30s', 'master_first_30s',
  'answer', 'answers', 'referenceanswer', 'reference_answer', 'explanation', 'hints', 'hint',
  'hint_ladder', 'hintladder', 'worked_example', 'workedexample', 'verification',
  'tolerance', 'criteria', 'key_points', 'keypoints', 'correct', 'is_correct', 'iscorrect',
  'canonical_answer', 'model_answer', 'grading_notes',
]);
const SPOILER_BLOCK_IDS = new Set(['answer', 'solution', 'solutions', 'hints', 'hint', 'rubric', 'explanation', 'grading', 'worked_example']);
const ANNOTATION_OWNER = stableId('bus-passage-annotations-v1', studioLearner);
const ANNOTATION_LABEL = 'bus-passage-annotation';
const ORBIT_OWNER = stableId('orbit-salience-v1', studioLearner);
const BUS_FACT_TYPES = ['content.textbookPage', 'content.asset', 'activity.classroom', 'activity.workbookPaper', 'activity.textMaterial', 'companion.mistakeCrystal'] as const;
const QUICK_ACTIONS: readonly (BusQueryItem & { readonly keywords: string })[] = [
  { id: 'action:listen-only', kind: 'action', title: '今天只听不考', subtitle: '切换到只听讲不测验模式', href: '/today?mode=roam', score: 1, keywords: '只听 不考 listen roam' },
  { id: 'action:capture', kind: 'action', title: '发起拍照交入', subtitle: '拍卷、讲义或笔记快速入库', href: '/intake', score: 1, keywords: '拍照 交入 capture photo' },
  { id: 'action:directive', kind: 'action', title: '新建长期嘱托', subtitle: '给学习同伴写一条长期规则', href: '/me/memory?new=directive', score: 1, keywords: '嘱托 规则 directive' },
  { id: 'action:textbooks', kind: 'action', title: '活教材书架', subtitle: '打开个人活教材', href: '/textbooks', score: 1, keywords: '教材 textbook' },
  { id: 'action:classrooms', kind: 'action', title: '近期课堂', subtitle: '进入开课或回看旧课堂', href: '/classroom', score: 1, keywords: '课堂 classroom' },
  { id: 'action:mistakes', kind: 'action', title: '错题复盘', subtitle: '按规律回看错题本', href: '/review', score: 1, keywords: '错题 mistake review' },
  { id: 'action:graph', kind: 'action', title: '知识图谱', subtitle: '查看概念、母题与方法网络', href: '/materials?tab=graph', score: 1, keywords: '图谱 graph 概念' },
];

export function stripSpoilerFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
        const bid = (item as Record<string, unknown>).id;
        return typeof bid !== 'string' || !SPOILER_BLOCK_IDS.has(bid.toLowerCase());
      })
      .map(item => stripSpoilerFields(item)) as T;
  }
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (!SPOILER_KEYS.has(key.toLowerCase())) out[key] = stripSpoilerFields(val);
  }
  return out as T;
}

const str = (v: unknown, max = 140) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

function extractPromptText(raw: Record<string, unknown>): string {
  const direct = str(raw.prompt, 400);
  if (direct) return direct;
  const promptBlockId = typeof raw.promptBlockId === 'string' ? raw.promptBlockId : 'prompt';
  if (Array.isArray(raw.blocks)) {
    for (const b of raw.blocks) {
      if (!b || typeof b !== 'object' || Array.isArray(b)) continue;
      const rec = b as Record<string, unknown>;
      if (rec.id !== promptBlockId && rec.id !== 'prompt') continue;
      const body = rec.body && typeof rec.body === 'object' ? (rec.body as Record<string, unknown>) : null;
      const t = str(body?.text ?? body?.latex, 400);
      if (t) return t;
    }
  }
  return '';
}

function projectFact(fact: FactSnapshot) {
  const rawObj = fact.value && typeof fact.value === 'object' && !Array.isArray(fact.value) ? (fact.value as Record<string, unknown>) : {};
  const id = fact.ref.id;
  const isQuestion = fact.type === 'content.asset' && rawObj.kind === 'question';
  const kind: BusSurfaceKind =
    fact.type === 'content.textbookPage' ? 'textbook' : isQuestion ? 'question'
    : fact.type === 'content.asset' ? 'concept' : fact.type === 'activity.classroom' ? 'classroom'
    : fact.type === 'activity.workbookPaper' ? 'paper' : fact.type === 'companion.mistakeCrystal' ? 'mistake' : 'material';
  const spoilerProtected = isQuestion || kind === 'paper';
  const safe = spoilerProtected
    ? {
        ...(typeof rawObj.kind === 'string' ? { kind: rawObj.kind } : {}),
        ...(str(rawObj.title) ? { title: str(rawObj.title) } : {}),
        ...(str(rawObj.topic) ? { topic: str(rawObj.topic) } : {}),
        ...(extractPromptText(rawObj) ? { prompt: extractPromptText(rawObj) } : {}),
        ...(str(rawObj.summary) ? { summary: str(rawObj.summary) } : {}),
      }
    : stripSpoilerFields(rawObj);
  const title = str(safe.title) || str(safe.topic) || str(safe.prompt) || str(safe.name) || str(safe.label) || kind;
  const summary = str(safe.summary) || str(safe.prompt) || str(safe.excerpt) || str(safe.note) || title;
  const enc = encodeURIComponent(id);
  const href =
    kind === 'textbook' ? `/textbooks/page#textbook=${enc}`
    : kind === 'classroom' ? `/classroom/${enc}`
    : kind === 'paper' ? `/papers/${enc}`
    : kind === 'mistake' ? `/review?focus=${enc}`
    : kind === 'material' ? `/materials/saved/${enc}`
    : `/materials?tab=graph&focus=${enc}`;
  return { id, kind, rev: fact.ref.rev, title, subtitle: summary, summary, href, spoilerProtected, payload: safe };
}

const busActor = { purpose: 'teaching', maySend: () => true, actor: 'learner' as const, defaultPreset: 'preview' as const, presets: new Map([['preview' as const, projectFact]]) };

export function rankBusItems(items: readonly BusQueryItem[], rawQuery: string, limit = 16): BusQueryItem[] {
  const needle = rawQuery.trim().toLowerCase();
  return items
    .map(item => {
      const t = item.title.toLowerCase();
      const boost = !needle ? 0 : t === needle ? 10 : t.startsWith(needle) ? 6 : t.includes(needle) ? 3 : item.subtitle.toLowerCase().includes(needle) ? 1 : item.kind === 'action' ? 2 : -1;
      return { item: { ...item, score: item.score + boost }, boost };
    })
    .filter(e => !needle || e.boost >= 0 || e.item.score > 1)
    .sort((a, b) => b.item.score - a.item.score || a.item.title.localeCompare(b.item.title))
    .slice(0, limit)
    .map(e => e.item);
}

export async function queryBusSurface(db: Db, rawQuery: string, limit = 16) {
  const q = rawQuery.trim().slice(0, 120);
  const needle = q.toLowerCase();
  const actions: BusQueryItem[] = QUICK_ACTIONS
    .filter(a => !needle || `${a.title} ${a.subtitle} ${a.keywords}`.toLowerCase().includes(needle))
    .map(({ keywords: _k, ...item }) => item);
  const res = await db.snapshot({ learner: studioLearner }, tx =>
    createBusScope(tx, busActor).query({ types: [...BUS_FACT_TYPES], ...(q ? { textQuery: q } : {}), limit }),
  );
  const facts: BusQueryItem[] = res.items.map((p, i) => ({
    id: p.id, kind: p.kind, title: p.title, subtitle: p.subtitle, href: p.href, rev: p.rev, score: Math.max(0.1, 2 - i * 0.05),
  }));
  return { query: q, items: rankBusItems([...facts, ...actions], q, limit) };
}

export async function resolveBusPreview(db: Db, rawId: string): Promise<BusPreviewResponse> {
  const id = rawId.trim();
  if (!ulidExact.test(id)) return { hidden: true, reason: 'not_found' };
  try {
    const res = await db.snapshot({ learner: studioLearner }, tx =>
      createBusScope(tx, busActor).resolve([{ id: id as FactId, mode: 'following' }], 'preview', { expandEdges: { hops: 1 } }),
    );
    const first = res.items[0];
    if (!first) return { hidden: true, reason: 'not_found' };
    const witnesses = [...res.witnesses, ...(res.expandedWitnesses ?? [])].map(w => ({ id: w.id, type: w.type, rev: w.rev }));
    return { hidden: false, id: first.id, kind: first.kind, rev: first.rev, title: first.title, summary: first.summary, href: first.href, spoilerProtected: first.spoilerProtected, witnesses, payload: stripSpoilerFields(first.payload) };
  } catch (error) {
    if (isFactUnavailable(error)) return { hidden: true, reason: 'revoked' };
    throw error;
  }
}

type ProjectedFact = ReturnType<typeof projectFact>;
type ResolvedPassage = {
  readonly payload: PassageRefPayload;
  readonly projection: PassageProjection;
  readonly latestRev: number;
};

function passageResult(ref: string, resolved: ResolvedPassage): BusPassage {
  const { payload, projection, latestRev } = resolved;
  return {
    ref,
    granularity: payload.g,
    degraded: projection.degraded,
    ...(projection.degradationReason ? { degradationReason: projection.degradationReason } : {}),
    ...(payload.b ? { blockId: payload.b } : {}),
    ...(payload.p !== undefined ? { page: payload.p } : {}),
    ...(payload.s !== undefined ? { start: payload.s } : {}),
    ...(payload.e !== undefined ? { end: payload.e } : {}),
    ...(payload.occ !== undefined ? { occurrenceIndex: payload.occ } : {}),
    quote: projection.quote,
    prefix: projection.prefix,
    suffix: projection.suffix,
    staleRevision: latestRev > payload.rev,
    latestRev,
  };
}

function previewFromProjection(item: ProjectedFact, witnesses: readonly { readonly id: string; readonly type: string; readonly rev: number }[], passage?: BusPassage): BusPreviewResponse {
  return {
    hidden: false,
    id: item.id,
    kind: item.kind,
    rev: item.rev,
    title: item.title,
    summary: item.summary,
    href: item.href,
    spoilerProtected: item.spoilerProtected,
    witnesses,
    payload: stripSpoilerFields(item.payload),
    ...(passage ? { passage } : {}),
  };
}

const OWN_REF = 'own:';
const INTAKE_REF = 'intake:';

async function readMaterialPassage(tx: ReadTransaction, id: FactId, use: 'storage' | 'teaching', rev?: Revision, legacy = false) {
  const read = createCommandReadContext(tx, use);
  const following = { mode: 'following' } as const;
  const options = rev === undefined ? following : { mode: 'pinned' as const, rev };
  const material = await read.fact(id, following);
  if (material.type !== materialType) throw new FactNotFoundError(id);
  const link = await materialIntakeLink(tx, id);
  if (!link) return { material, fact: await read.fact(id, options), latestRev: material.ref.rev, pages: 0 };
  if (!link.matches) throw new FactNotFoundError(id);
  const current = await read.fact(link.id, following);
  const currentDoc = intakeDocument(current.value);
  if (use === 'teaching' && currentDoc.purposePreset === 'save_only') throw new FactNotFoundError(id);
  if (legacy) return { material, fact: await read.fact(id, options), latestRev: material.ref.rev, pages: 0 };
  const document = await read.fact(link.id, options);
  if (!isMaterialIntakePair(id, document)) throw new FactNotFoundError(id);
  const doc = intakeDocument(document.value);
  const pages = doc.originals?.length ?? doc.extraction.pages ??
    (doc.original.mediaType.startsWith('image/') || doc.original.mediaType === 'application/pdf' ? 1 : 0);
  return { material, latestRev: current.ref.rev, pages, fact: { ...document, value: { text: doc.extraction.text } } };
}

async function readMaterialAnchor(tx: ReadTransaction, payload: PassageRefPayload, use: 'storage' | 'teaching', legacy = false) {
  const { fact, latestRev, pages, material } = await readMaterialPassage(tx, payload.id, use, payload.rev, legacy);
  if (payload.p !== undefined && payload.p > pages) return;
  const projection = projectionFromPayload(extractPassageBlocks(fact), payload);
  return projection && { payload, projection, latestRev, material };
}

async function resolveMaterialAnchor(db: Db, ref: string, use: 'storage' | 'teaching') {
  const prefix = use === 'storage' ? OWN_REF : INTAKE_REF;
  const payload = ref.startsWith(prefix) ? decodePassageRef(ref.slice(prefix.length)) : undefined;
  try {
    const resolved = payload && await db.snapshot({ learner: studioLearner }, tx => readMaterialAnchor(tx, payload, use));
    if (resolved) return {
      ...previewFromProjection(projectFact(resolved.material), [], passageResult(ref, resolved)),
      rev: resolved.latestRev, pinnedRev: resolved.payload.rev,
    };
  } catch (error) {
    if (!isFactUnavailable(error)) throw error;
  }
  return { hidden: true, reason: 'not_found' } as const;
}

async function readPassageAtPinnedRev(tx: ReadTransaction, payload: PassageRefPayload): Promise<ResolvedPassage | undefined> {
  const busRead = createBusScope(tx, busActor);
  const opened = await busRead.resolve([{ id: payload.id, mode: 'pinned', rev: payload.rev }], 'preview');
  if (!opened.items[0] || !opened.witnesses[0]) return undefined;
  const fact = await readPinnedPassageFact(tx, payload.id, payload.rev);
  if (fact.type === materialType) await readMaterialPassage(tx, payload.id, 'teaching', payload.rev, true);
  const projection = projectionFromPayload(extractPassageBlocks(fact), payload);
  if (!projection) return undefined;
  const latestRev = (await readFollowingFactRev(tx, payload.id)) ?? payload.rev;
  return { payload, projection, latestRev };
}

export async function resolveBusPassage(db: Db, handle: string): Promise<BusPreviewResponse> {
  if (handle.startsWith(INTAKE_REF)) return resolveMaterialAnchor(db, handle, 'teaching');
  const payload = decodePassageRef(handle);
  if (!payload) return { hidden: true, reason: 'not_found' };
  try {
    return await db.snapshot({ learner: studioLearner }, async tx => {
      const resolved = await readPassageAtPinnedRev(tx, payload);
      if (!resolved) return { hidden: true, reason: 'not_found' } as const;
      const res = await createBusScope(tx, busActor).resolve(
        [{ id: payload.id, mode: 'pinned', rev: payload.rev }],
        'preview',
        { expandEdges: { hops: 1 } },
      );
      const first = res.items[0];
      if (!first) return { hidden: true, reason: 'not_found' } as const;
      const passage = passageResult(handle, resolved);
      const witnesses = [...res.witnesses, ...(res.expandedWitnesses ?? [])].map(w => ({ id: w.id, type: w.type, rev: w.rev }));
      const item: ProjectedFact = { ...first, rev: payload.rev };
      const base = previewFromProjection(item, witnesses, passage);
      return { ...base, rev: resolved.latestRev, pinnedRev: payload.rev } as BusPreviewResponse;
    });
  } catch (error) {
    if (isFactUnavailable(error)) return { hidden: true, reason: 'revoked' };
    throw error;
  }
}

function optionalString(input: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) throw new RequestError(400, '引用参数无效。');
  return value;
}

function optionalInteger(input: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new RequestError(400, '引用坐标无效。');
  return value;
}

function requestedGranularity(input: Record<string, unknown>): PassageGranularity {
  const value = input.granularity;
  if (value === undefined) return 'passage';
  if (value === 'passage' || value === 'block' || value === 'page' || value === 'document') return value;
  throw new RequestError(400, '引用粒度无效。');
}

export async function issueBusCitation(db: Db, input: Record<string, unknown>, own = false) {
  const rawId = typeof input.id === 'string' ? input.id.trim() : '';
  if (!ulidExact.test(rawId)) throw new RequestError(400, '引用对象标识无效。');
  const revInput = optionalInteger(input, 'rev', 1, 2147483647);
  const request = {
    blockId: optionalString(input, 'blockId', 128),
    start: optionalInteger(input, 'start', 0, 2_000_000),
    end: optionalInteger(input, 'end', 1, 2_000_000),
    page: optionalInteger(input, 'page', 1, 10_000),
    occurrenceIndex: optionalInteger(input, 'occurrenceIndex', 0, 10_000),
    quote: optionalString(input, 'quote', 4000),
    granularity: requestedGranularity(input),
  };
  let issued;
  try {
    issued = await db.snapshot({ learner: studioLearner }, async tx => {
      const materialAnchor = own || input.intake === true;
      let fact, materialRev: number | undefined, pages = 0;
      if (materialAnchor) {
        const source = await readMaterialPassage(tx, rawId as FactId, own ? 'storage' : 'teaching', revInput as Revision | undefined);
        fact = source.fact;
        materialRev = source.material.ref.rev;
        pages = source.pages;
        if (request.page !== undefined && request.page > pages) return null;
      } else {
        const following = await createBusScope(tx, busActor).resolve([{ id: rawId as FactId, mode: 'following' }], 'preview');
        const first = following.items[0];
        if (!first) return undefined;
        const rev = (revInput ?? first.rev) as Revision;
        const pinned = await createBusScope(tx, busActor).resolve([{ id: rawId as FactId, mode: 'pinned', rev }], 'preview');
        if (!pinned.items[0]) return undefined;
        fact = await readPinnedPassageFact(tx, rawId as FactId, rev);
        if (fact.type === materialType) await readMaterialPassage(tx, fact.ref.id, 'teaching', rev, true);
      }
      const blocks = extractPassageBlocks(fact);
      if (materialAnchor && request.start !== undefined &&
          !blocks.some(block => block.text.slice(request.start, request.end) === request.quote &&
            request.end !== undefined && request.end > request.start! && request.end <= block.text.length)) return null;
      let projection = locateQuoteInBlocks(blocks, request);
      if (!projection && isScanLikeWithoutCoordinates(fact)) {
        projection = locateQuoteInBlocks(blocks, { ...request, granularity: request.page !== undefined ? 'page' : 'document', quote: undefined, start: undefined, end: undefined });
      }
      if (!projection) return null;
      if (projection.granularity === 'passage' && isScanLikeWithoutCoordinates(fact) && request.quote !== undefined) {
        projection = locateQuoteInBlocks(blocks, { ...request, granularity: request.page !== undefined ? 'page' : 'document', quote: undefined, start: undefined, end: undefined }) ?? projection;
      }
      const payload = passagePayloadFromProjection(rawId as FactId, fact.ref.rev, projection);
      const ref = (own ? OWN_REF : materialAnchor ? INTAKE_REF : '') + encodePassageRef(payload);
      const previewText = projection.quote.replace(/\s+/g, ' ').trim().slice(0, 160);
      return {
        ref,
        href: own ? `/materials/saved/${rawId}?ownRef=${encodeURIComponent(ref)}` : `/api/bus/resolve?ref=${encodeURIComponent(ref)}`,
        id: rawId,
        rev: payload.rev,
        ...(materialRev === undefined ? {} : { materialRev }),
        granularity: payload.g,
        degraded: projection.degraded,
        ...(projection.degradationReason ? { degradationReason: projection.degradationReason } : {}),
        anchor: anchorFromPayload(payload, projection),
        preview: previewText,
      };
    });
  } catch (error) {
    if (own && isFactUnavailable(error)) throw new RequestError(404, '找不到可打开的原件。');
    if (isFactUnavailable(error)) throw new RequestError(403, '这份材料当前设为「仅保存」或未开放学习使用，暂不可签发引文。', 'storage_only');
    throw error;
  }
  if (issued === undefined) throw new RequestError(404, '找不到可引用的学习材料。', 'not_found');
  if (issued === null) throw new RequestError(422, '无法在材料固定版本中核对这段文字。', 'passage_unverified');
  return issued;
}

type AnnotationRecord = {
  readonly annotationId: string;
  readonly requestId: string;
  readonly sourceId: string;
  readonly rev: number;
  readonly ref: string;
  readonly anchor: unknown;
  readonly kind: 'highlight' | 'note';
  readonly note?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deleted?: true;
};

function parseAnnotationRecord(value: unknown): AnnotationRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.annotationId !== 'string' || typeof row.sourceId !== 'string' || typeof row.ref !== 'string' ||
      typeof row.requestId !== 'string' || typeof row.createdAt !== 'string' || typeof row.updatedAt !== 'string' ||
      !Number.isSafeInteger(row.rev)) return undefined;
  return row as unknown as AnnotationRecord;
}

async function readAnnotationRows(tx: ReadTransaction, sourceId: string) {
  const { rows } = await tx.query<{ step_key: string; input: unknown; result: unknown; started_tick: string | number | bigint }>(
    `SELECT step_key, input, result, started_tick FROM effects
      WHERE learner_id=$1 AND owner_kind='session' AND owner_id IN ($2, $4) AND label=$3
        AND COALESCE(result->>'sourceId', input->>'sourceId')=$4
      ORDER BY started_tick ASC, step_key ASC`,
    [tx.learner, ANNOTATION_OWNER, ANNOTATION_LABEL, sourceId],
  );
  return rows.flatMap(row => {
    const record = parseAnnotationRecord(row.result ?? row.input);
    return record ? [{ row, record }] : [];
  });
}

function collapseAnnotations(rows: readonly { row: { step_key: string; started_tick: string | number | bigint }; record: AnnotationRecord }[]) {
  const byId = new Map<string, { record: AnnotationRecord; order: bigint }>();
  for (const item of rows) {
    const key = item.record.annotationId;
    const order = BigInt(String(item.row.started_tick));
    const prior = byId.get(key);
    if (!prior || order >= prior.order) byId.set(key, { record: item.record, order });
  }
  return [...byId.values()]
    .sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : a.record.annotationId.localeCompare(b.record.annotationId))
    .map(({ record }) => record);
}

function annotationResponse(record: AnnotationRecord) {
  return { ...record, id: record.annotationId };
}

function annotationAnchor(ref: string) {
  return decodePassageRef(ref.replace(/^(?:own:|intake:)/, ''));
}

async function readAnnotationAnchor(tx: ReadTransaction, ref: string, payload: PassageRefPayload) {
  if (ref.startsWith(OWN_REF) || ref.startsWith(INTAKE_REF)) return readMaterialAnchor(tx, payload, 'storage');
  return await readMaterialAnchor(tx, payload, 'storage', true).catch(error => {
    if (!isFactUnavailable(error)) throw error;
    return readPassageAtPinnedRev(tx, payload);
  });
}

export async function saveBusAnnotation(db: Db, input: Record<string, unknown>) {
  const sourceIdRaw = typeof input.sourceId === 'string' ? input.sourceId.trim() : '';
  if (!ulidExact.test(sourceIdRaw)) throw new RequestError(400, '标注来源标识无效。');
  const requestId = typeof input.requestId === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(input.requestId) ? input.requestId : null;
  if (!requestId) throw new RequestError(400, '请求标识无效。');
  const ref = typeof input.ref === 'string' ? input.ref.trim() : '';
  const payload = annotationAnchor(ref);
  if (!payload || payload.id !== sourceIdRaw) throw new RequestError(400, '标注引用句柄无效。');
  const deleteRequested = input.delete === true;
  const kind = input.kind === undefined ? 'highlight' : input.kind;
  if (kind !== 'highlight' && kind !== 'note') throw new RequestError(400, '标注类型无效。');
  const note = input.note === undefined ? undefined : String(input.note ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 500);
  if (kind === 'note' && !deleteRequested && !note) throw new RequestError(400, '笔记内容不能为空。');
  try {
    return await studioHost(db).lockedTx(async tx => {
      const resolved = await readAnnotationAnchor(tx, ref, payload);
      if (!resolved) throw new RequestError(422, '标注引用已无法在固定版本中核对。', 'passage_unverified');
      const verifiedProjection = resolved.projection;
      const existingRows = await readAnnotationRows(tx, sourceIdRaw);
      const byRequest = existingRows.filter(item => item.record.requestId === requestId);
      if (byRequest.length) {
        const latest = collapseAnnotations(byRequest).at(-1)!;
        return { ok: true, annotation: annotationResponse(latest), replayed: true };
      }
      const collapsed = collapseAnnotations(existingRows);
      const annotationInputId = typeof input.annotationId === 'string' ? input.annotationId : undefined;
      if (input.annotationId !== undefined && annotationInputId === undefined) throw new RequestError(400, '标注标识无效。');
      const existing = annotationInputId === undefined ? undefined : collapsed.find(item => item.annotationId === annotationInputId);
      if (annotationInputId !== undefined && !existing) throw new RequestError(404, '找不到要更正的标注。', 'annotation_not_found');
      const annotationId = existing?.annotationId ?? stableId('bus-annotation', sourceIdRaw, ref, requestId).slice(0, 26);
      const now = new Date().toISOString();
      const priorDeleted = existing?.deleted === true;
      const record: AnnotationRecord = {
        annotationId,
        requestId,
        sourceId: sourceIdRaw,
        rev: payload.rev,
        ref,
        anchor: anchorFromPayload(payload, verifiedProjection),
        kind,
        ...(note ? { note } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        ...(deleteRequested || priorDeleted ? { deleted: true as const } : {}),
      };
      const json = canonicalJsonString(citationInputObject(record as unknown as Record<string, unknown>));
      const digest = createHash('sha256').update(json).digest('hex');
      const stepKey = `ann:${requestId}:${annotationId}`.slice(0, 180);
      await tx.withLearnerWrite(async tick => {
        await tx.query(
          `INSERT INTO effects (learner_id, owner_kind, owner_id, step_key, label, input_digest, input,
             provider_effect_id, state, result, started_tick, ended_tick, budget_route, reserved_usd_micros, actual_usd_micros)
           VALUES ($1,'session',$2,$3,$4,$5,$6,NULL,'done',$6,$7,$7,NULL,NULL,NULL)
           ON CONFLICT (learner_id, owner_kind, owner_id, step_key, label) DO NOTHING`,
          [tx.learner, sourceIdRaw, stepKey, ANNOTATION_LABEL, digest, json, String(tick)],
        );
      });
      return { ok: true, annotation: annotationResponse(record), replayed: false };
    });
  } catch (error) {
    if (isFactUnavailable(error)) return { hidden: true as const, reason: 'revoked' as const, items: [] };
    throw error;
  }
}

export async function listBusAnnotations(db: Db, rawSourceId: string) {
  const sourceId = rawSourceId.trim();
  if (!ulidExact.test(sourceId)) return { hidden: true as const, reason: 'not_found' as const, items: [] };
  try {
    return await db.snapshot({ learner: studioLearner }, async tx => {
      await readMaterialPassage(tx, sourceId as FactId, 'storage').catch(error => {
        if (!isFactUnavailable(error)) throw error;
        return createBusScope(tx, busActor).resolve([{ id: sourceId as FactId, mode: 'following' }], 'preview');
      });
      const rows = await readAnnotationRows(tx, sourceId);
      const items = [];
      for (const record of collapseAnnotations(rows).filter(item => item.deleted !== true)) {
        const payload = annotationAnchor(record.ref);
        if (!payload || payload.id !== sourceId) continue;
        const resolved = await readAnnotationAnchor(tx, record.ref, payload).catch(error => {
          if (!isFactUnavailable(error)) throw error;
        });
        const projection = resolved?.projection;
        if (!projection) continue;
        const { deleted: _deleted, ...annotation } = record;
        items.push({
          ...annotation,
          id: record.annotationId,
          quote: projection.quote,
          ...(projection.start !== undefined ? { start: projection.start } : {}),
          ...(projection.end !== undefined ? { end: projection.end } : {}),
          ...(projection.occurrenceIndex !== undefined ? { occurrenceIndex: projection.occurrenceIndex } : {}),
          ...(projection.page !== undefined ? { page: projection.page } : {}),
        });
      }
      return { hidden: false as const, sourceId, items };
    });
  } catch (error) {
    if (isFactUnavailable(error)) return { hidden: true as const, reason: 'revoked' as const, items: [] };
    throw error;
  }
}

export function createBusSurfaceRoutePack(db: Db): RoutePack {
  return kit => {
    kit.get('/api/bus/query', (_p, url) => {
      const parsed = Number(url.searchParams.get('limit'));
      return queryBusSurface(db, url.searchParams.get('q') ?? '', Number.isInteger(parsed) && parsed >= 1 && parsed <= 40 ? parsed : 16);
    });
    kit.get('/api/bus/resolve', (_p, url) => {
      const ref = url.searchParams.get('ref');
      return ref === null ? resolveBusPreview(db, url.searchParams.get('id') ?? '') : resolveBusPassage(db, ref);
    });
    kit.get('/api/bus/own-anchors', (_p, url) => resolveMaterialAnchor(db, url.searchParams.get('ref') ?? '', 'storage'));
    kit.post('/api/bus/own-anchors', input => issueBusCitation(db, input, true), 201);
    kit.post('/api/bus/citations/issue', input => issueBusCitation(db, input), 201);
    kit.post('/api/bus/annotations', input => saveBusAnnotation(db, input), 201);
    kit.get('/api/bus/annotations', (_p, url) => listBusAnnotations(db, url.searchParams.get('sourceId') ?? ''));
    kit.post('/api/bus/orbit-salience', async input => {
      const blockId = str(input.blockId, 80);
      const promptId = str(input.promptId, 80);
      const outcome = input.outcome === 'recalled' || input.outcome === 'shaky' || input.outcome === 'skipped' ? input.outcome : null;
      if (!blockId || !promptId || !outcome) throw new RequestError(400, '自检回执参数不完整。');
      const recordedAt = new Date().toISOString();
      const record = { blockId, promptId, outcome, target: 'cognition@6.1', recordedAt };
      const json = canonicalJsonString(record);
      const digest = createHash('sha256').update(json).digest('hex');
      const stepKey = stableId('orbit', blockId, promptId, recordedAt);
      await db.tx({ learner: studioLearner }, tx =>
        tx.withLearnerWrite(async tick => {
          await tx.query(
            `INSERT INTO effects (learner_id, owner_kind, owner_id, step_key, label, input_digest, input,
               provider_effect_id, state, result, started_tick, ended_tick, budget_route, reserved_usd_micros, actual_usd_micros)
             VALUES ($1,'session',$2,$3,'orbit-salience',$4,$5,NULL,'done',$5,$6,$6,NULL,NULL,NULL)
             ON CONFLICT (learner_id, owner_kind, owner_id, step_key, label) DO NOTHING`,
            [tx.learner, ORBIT_OWNER, stepKey, digest, json, String(tick)],
          );
        }),
      );
      return { ok: true, ...record };
    });
  };
}
