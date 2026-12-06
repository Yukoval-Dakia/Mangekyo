import { createHash } from 'node:crypto';

import type { RoutePack } from '../host-core/context.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { canonicalJsonString, commandId, createBusScope, createCommandReadContext, FactNotFoundError, isFactUnavailable, isKernelErrorKind, snapshotFactReaders, type Db, type DbTransaction, type FactId, type FactSnapshot, type Json, type ReadTransaction, type Revision } from '../../kernel/src/host-api.ts';
import { stableId, studioHost, studioLearner, studioModule, ulidExact } from '../host-core/identity.ts';
import { readRecordedCommand } from '../../kernel/src/commands/handle.ts';
import annotationFact from '../../modules/activity/facts/passage-annotation.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { intakeDocument } from '../../modules/capture/intake-values.ts';
import { materialType } from '../../modules/content/text-material.ts';
import { isMaterialIntakePair, materialIntakeLink } from '../host-core/reading.ts';
import { AssetBasisError, assetType, checkTextbookBasis, parseAsset, textbookPageFrom, textbookPageType } from '../../modules/content/asset.ts';
import { KnowledgeEdgeBasisError, knowledgeEdgeType, openKnowledgeWalkEdge, type KnowledgeEdge, type KnowledgeEndpoint } from '../../modules/content/knowledge-edge.ts';
import type { QuestionConceptLink } from '../../modules/content/knowledge-graph-overview.ts';
import { compareReadingPassages, selectReadingSource, type ReadingDifference } from '../../modules/content/source-reconciler.ts';
import { selectReadingPrerequisites, type ReadingPrerequisite } from '../../modules/content/reading-preflight.ts';
import { readConceptAttemptEvidence } from '../../modules/activity/concept-evidence.ts';
import { sourceReference } from '../../modules/activity/source-values.ts';
import { projectBatchConceptMastery } from '../../modules/learner/knowledge-mastery.ts';
import { captureSourceType } from '../../modules/capture/source.ts';
import { createExternalSourceReader } from '../host-core/external-source-host.ts';
import {
  anchorFromPayload, citationInputObject, decodePassageRef, encodePassageRef, exactReadingPassage, extractPassageBlocks,
  isScanLikeWithoutCoordinates, locateQuoteInBlocks, passagePayloadFromProjection, projectionFromPayload,
  readFollowingFactRev, readPinnedPassageFact, type PassageGranularity, type PassageProjection, type PassageRefPayload,
} from './passage-citation.ts';

export type BusSurfaceKind = 'concept' | 'textbook' | 'classroom' | 'paper' | 'question' | 'material' | 'mistake' | 'note' | 'action';
export type BusQueryItem = { readonly id: string; readonly kind: BusSurfaceKind; readonly title: string; readonly subtitle: string; readonly href: string; readonly rev?: number | undefined; readonly recordKind?: 'page' | 'attempt' | undefined; readonly score: number };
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
const annotationCommand = 'activity.savePassageAnnotation';
const BUS_FACT_TYPES = ['content.textbookPage', 'content.asset', 'activity.classroom', 'activity.workbookPaper', 'activity.textMaterial', 'activity.workspaceEntry', 'companion.mistakeCrystal'] as const;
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
  const isWorkspaceEntry = fact.type === 'activity.workspaceEntry';
  const kind: BusSurfaceKind =
    fact.type === 'content.textbookPage' ? 'textbook'
    : isQuestion ? 'question'
    : fact.type === 'content.asset' ? 'concept'
    : fact.type === 'activity.classroom' ? 'classroom'
    : fact.type === 'activity.workbookPaper' ? 'paper'
    : fact.type === 'companion.mistakeCrystal' ? 'mistake'
    : isWorkspaceEntry ? (rawObj.kind === 'question' ? 'question' : 'note')
    : 'material';
  const spoilerProtected = isQuestion || kind === 'paper' || (isWorkspaceEntry && rawObj.kind === 'question');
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
  const summary = str(safe.summary) || str(safe.prompt) || str(safe.excerpt) || str(safe.body) || str(safe.content) || str(safe.note) || title;
  const enc = encodeURIComponent(id);
  const href =
    kind === 'textbook' ? `/textbooks/page#textbook=${enc}`
    : kind === 'classroom' ? `/classroom/${enc}`
    : kind === 'paper' ? `/papers/${enc}`
    : kind === 'mistake' ? `/review?focus=${enc}`
    : kind === 'note' ? `/materials/records/${enc}`
    : kind === 'material' ? `/materials/saved/${enc}`
    : `/materials?tab=graph&focus=${enc}`;
  const recordKind: 'page' | undefined = (kind === 'textbook' || (isWorkspaceEntry && rawObj.kind !== 'question')) ? 'page' : undefined;
  return { id, kind, rev: fact.ref.rev, ...(recordKind ? { recordKind } : {}), title, subtitle: summary, summary, href, spoilerProtected, payload: safe };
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

const BUS_KIND_FACT_TYPES: Record<Exclude<BusSurfaceKind, 'action'>, readonly (typeof BUS_FACT_TYPES)[number][]> = {
  material: ['activity.textMaterial'],
  textbook: ['content.textbookPage'],
  concept: ['content.asset'],
  question: ['content.asset', 'activity.workspaceEntry'],
  classroom: ['activity.classroom'],
  paper: ['activity.workbookPaper'],
  mistake: ['companion.mistakeCrystal'],
  note: ['activity.workspaceEntry'],
};

export async function queryBusSurface(
  db: Db,
  rawQuery: string,
  limit = 16,
  options?: { kinds?: readonly BusSurfaceKind[] | undefined; includeActions?: boolean | undefined },
) {
  const q = rawQuery.trim().slice(0, 120);
  const needle = q.toLowerCase();
  const allowedKinds = options?.kinds?.length ? new Set(options.kinds) : null;
  const includeActions = options?.includeActions !== false && (!allowedKinds || allowedKinds.has('action'));
  const actions: BusQueryItem[] = includeActions
    ? QUICK_ACTIONS
        .filter(a => !needle || `${a.title} ${a.subtitle} ${a.keywords}`.toLowerCase().includes(needle))
        .map(({ keywords: _k, ...item }) => item)
    : [];
  const queryTypes = allowedKinds
    ? [...new Set([...allowedKinds].flatMap(k => (k === 'action' ? [] : BUS_KIND_FACT_TYPES[k])))]
    : [...BUS_FACT_TYPES];
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 16));
  const fetchLimit = Math.min(100, allowedKinds ? Math.max(safeLimit * 2, 48) : safeLimit);
  const res = queryTypes.length > 0
    ? await db.snapshot({ learner: studioLearner }, tx =>
        createBusScope(tx, busActor).query({ types: queryTypes, ...(q ? { textQuery: q } : {}), limit: fetchLimit }),
      )
    : { items: [] };
  const facts: BusQueryItem[] = res.items
    .filter(p => !allowedKinds || allowedKinds.has(p.kind))
    .map((p, i) => ({
      id: p.id, kind: p.kind, title: p.title, subtitle: p.subtitle, href: p.href, rev: p.rev,
      ...(p.recordKind ? { recordKind: p.recordKind } : {}),
      score: Math.max(0.1, 2 - i * 0.05),
    }));
  return { query: q, items: rankBusItems([...facts, ...actions], q, safeLimit) };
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
  const readRevision = (source: FactSnapshot) => rev === undefined || rev === source.ref.rev ? source : read.fact(source.ref.id, { mode: 'pinned', rev });
  const material = await read.fact(id, following);
  if (material.type !== materialType) throw new FactNotFoundError(id);
  const link = await materialIntakeLink(tx, id);
  if (!link) return { material, fact: await readRevision(material), latestRev: material.ref.rev, pages: 0, sources: [material] };
  if (!link.matches) throw new FactNotFoundError(id);
  const current = await read.fact(link.id, following);
  const currentDoc = intakeDocument(current.value);
  if (use === 'teaching' && currentDoc.purposePreset === 'save_only') throw new FactNotFoundError(id);
  if (legacy) return { material, fact: await readRevision(material), latestRev: material.ref.rev, pages: 0, sources: [material, current] };
  const document = await readRevision(current);
  if (!isMaterialIntakePair(id, document)) throw new FactNotFoundError(id);
  const doc = intakeDocument(document.value);
  const pages = doc.originals?.length ?? doc.extraction.pages ??
    (doc.original.mediaType.startsWith('image/') || doc.original.mediaType === 'application/pdf' ? 1 : 0);
  return { material, latestRev: current.ref.rev, pages, sources: [material, current], fact: { ...document, value: { text: doc.extraction.text } } };
}

async function readMaterialAnchor(tx: ReadTransaction, payload: PassageRefPayload, use: 'storage' | 'teaching', legacy = false) {
  const { fact, latestRev, pages, material, sources } = await readMaterialPassage(tx, payload.id, use, payload.rev, legacy);
  if (payload.p !== undefined && payload.p > pages) return;
  const projection = projectionFromPayload(extractPassageBlocks(fact), payload);
  return projection && { payload, projection, latestRev, material, sources };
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
      const res = await createBusScope(tx, busActor).resolve(
        [{ id: payload.id, mode: 'pinned', rev: payload.rev }],
        'preview',
        { expandEdges: { hops: 1 } },
      );
      const first = res.items[0];
      const resolved = first && await readPassageAtPinnedRev(tx, payload);
      if (!first || !resolved) return { hidden: true, reason: 'not_found' } as const;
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

export type ReadingAidPassage = {
  readonly ref: string; readonly title: string; readonly href: string;
  readonly rev: number; readonly latestRev: number; readonly quote: string;
};
export type ReadingAids = {
  readonly comparison: (ReadingDifference & { readonly passages: readonly [ReadingAidPassage, ReadingAidPassage] }) | null;
  readonly prerequisites: readonly ReadingPrerequisite<ReadingAidPassage>[];
};

const noReadingAids: ReadingAids = { comparison: null, prerequisites: [] };
const alignmentKinds = ['explains', 'maps_to_chapter'] as const;
const prereqKinds = ['prereq_of', 'prerequisite'] as const;
const unavailableAid = (error: unknown) => isFactUnavailable(error) ||
  error instanceof KnowledgeEdgeBasisError || error instanceof AssetBasisError;
const quietAid = (error: unknown) => { if (!unavailableAid(error)) throw error; };
const endpointKey = ({ sourceUse, blockId }: KnowledgeEndpoint) => JSON.stringify([sourceUse.id, sourceUse.rev, blockId]);
const otherEndpoint = (edge: KnowledgeEdge, concept: FactId) => edge.from.sourceUse.id === concept ? edge.to : edge.from;

function readingHref(fact: FactSnapshot, blockId: string, ref: string) {
  const id = encodeURIComponent(fact.ref.id);
  if (fact.type === textbookPageType) {
    const pinned = new URLSearchParams({ textbook: fact.ref.id, rev: String(fact.ref.rev), block: blockId });
    return '/textbooks/page#' + pinned;
  }
  if (fact.type === materialType) return '/materials/saved/' + id + '?ref=' + encodeURIComponent(ref);
  return '/materials/records/' + id + '?' +
    new URLSearchParams({ ref: JSON.stringify(sourceReference(fact, { kind: 'block', blockId })) });
}

function readingSnapshot(tx: ReadTransaction) {
  const authorized = createExternalSourceReader(tx, { purpose: 'teaching', base: snapshotFactReaders(tx)('teaching', () => true) });
  const read = { ...authorized, async fact<Value = Json>(...args: Parameters<typeof authorized.fact>) {
    const fact = await authorized.fact<Value>(...args);
    const raw = objectValue(fact.value);
    if (raw.purposePreset === 'save_only' || raw.purposePreset === 'turn_only' || raw.archived === true) {
      throw new FactNotFoundError(fact.ref.id);
    }
    return fact;
  } };
  const ctx = { learner: tx.learner, read };

  async function edges(kinds: readonly string[], endpoint: 'from' | 'to' | 'either', ids: readonly FactId[],
    acceptEdge: (edge: KnowledgeEdge) => boolean, block?: string) {
    const match = (side: 'from' | 'to') => `(r.data#>>'{${side},sourceUse,id}'=ANY($4::text[])
      AND ($5::text IS NULL OR r.data#>>'{${side},blockId}'=$5))`;
    const condition = endpoint === 'either' ? `(${match('from')} OR ${match('to')})` : match(endpoint);
    const { rows } = await tx.query<{ id: FactId }>(`
      SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL
        AND f.purpose && ARRAY['teaching','all']::text[] AND r.data->>'kind'=ANY($3::text[])
        AND ${condition} ORDER BY f.id LIMIT 129`,
    [tx.learner, knowledgeEdgeType, kinds, ids, block ?? null]);
    if (rows.length > 128) return [];
    await read.preloadFollowing(rows.map(row => row.id));
    const opened = await Promise.all(rows.map(({ id }) => openKnowledgeWalkEdge(ctx, id,
      { mode: 'pinned', acceptEdge, classifyMalformed: true }).catch(quietAid)));
    return opened.flatMap(item => item ? [{ fact: item.fact, edge: item.original }] : []);
  }

  // Every aid checks both the current authorization and the specifically cited revision.
  async function source(id: FactId, rev: Revision) {
    const current = await read.fact(id, { mode: 'following' });
    const fact = current.ref.rev === rev ? current : await read.fact(id, { mode: 'pinned', rev });
    if (fact.type === textbookPageType) await checkTextbookBasis(read, textbookPageFrom(fact).basis ?? []);
    else if (fact.type === assetType) {
      const asset = parseAsset(fact.value);
      if (asset.kind !== 'textbook' && asset.kind !== 'capture') return;
      await checkTextbookBasis(read, asset.basis ?? []);
    } else if (fact.type === materialType) {
      const material = await readMaterialPassage(tx, id, 'teaching', rev, true);
      if (material.sources.some(item => objectValue(item.value).purposePreset === 'turn_only')) return;
    } else if (fact.type !== captureSourceType) return;
    return { fact, latestRev: current.ref.rev };
  }

  async function passage(id: FactId, rev: Revision, blockId: string, pinnedRef?: string) {
    const opened = await source(id, rev);
    if (!opened || SPOILER_BLOCK_IDS.has(blockId.toLowerCase()) || isScanLikeWithoutCoordinates(opened.fact)) return;
    const blocks = extractPassageBlocks(opened.fact);
    const block = blocks.find(row => row.id === blockId);
    if (!block || block.text.length > 4000) return;
    const located = locateQuoteInBlocks(blocks, { blockId, start: 0, end: block.text.length });
    if (!located) return;
    const canonicalRef = encodePassageRef(passagePayloadFromProjection(id, rev, located));
    const ref = pinnedRef ?? canonicalRef;
    if (ref !== canonicalRef) return;
    const payload = decodePassageRef(ref);
    const verified = payload && exactReadingPassage(blocks, payload);
    if (!verified) return;
    return { ref, rev, latestRev: opened.latestRev, title: projectFact(opened.fact).title,
      quote: verified.quote, href: readingHref(opened.fact, blockId, ref) };
  }
  return { edges, passage, read };
}

const objectValue = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function isAlignedBlock(chapter: KnowledgeEndpoint, concept: KnowledgeEndpoint) {
  return ['chapter', 'source'].includes(chapter.kind) && Boolean(chapter.blockId) &&
    concept.kind === 'concept' && concept.blockId === undefined;
}

type ReadingSelection = { mode: 'comparison' | 'prerequisite'; refs: readonly string[] };

export async function readReadingAids(db: Db, sourceId: string, rev: number, blockId: string, selection?: ReadingSelection): Promise<ReadingAids> {
  if (!ulidExact.test(sourceId) || !Number.isInteger(rev) || rev < 1 || rev > 2147483647 || !blockId || blockId.length > 128) return noReadingAids;
  if (selection && selection.refs.length !== (selection.mode === 'comparison' ? 2 : 1)) return noReadingAids;
  const pinnedOther = selection?.mode === 'comparison' ? decodePassageRef(selection.refs[1]!) : undefined;
  if (selection?.mode === 'comparison' && !pinnedOther) return noReadingAids;
  try {
    return await db.snapshot({ learner: studioLearner }, async tx => {
      const { read, edges, passage } = readingSnapshot(tx);
      const id = sourceId as FactId;
      const anchors = await edges(alignmentKinds, 'either', [id], ({ from, to }) =>
        [[from, to], [to, from]].some(([a, b]) => a && b && isAlignedBlock(a, b) &&
          a.sourceUse.id === id && a.sourceUse.rev === rev && a.blockId === blockId), blockId);
      if (!anchors.length) return noReadingAids;
      const current = await passage(id, rev as Revision, blockId, selection?.mode === 'comparison' ? selection.refs[0] : undefined);
      if (!current) return noReadingAids;

      const concepts = new Map(anchors.map(({ edge }) => [otherEndpoint(edge, id).sourceUse.id, edge.scope]));
      const alignments = (ids: readonly FactId[], kinds: readonly string[] = alignmentKinds) =>
        edges(kinds, 'either', ids, ({ kind, from, to }) => {
          const touches = (a: KnowledgeEndpoint, b: KnowledgeEndpoint) => isAlignedBlock(a, b) && ids.includes(b.sourceUse.id);
          return touches(from, to) || (kind !== 'explains' && touches(to, from));
        });

      const candidates = (selection?.mode === 'prerequisite' ? [] : await alignments([...concepts.keys()])).flatMap(({ edge }) => {
        const concept = edge.from.kind === 'concept' ? edge.from : edge.to;
        const target = otherEndpoint(edge, concept.sourceUse.id);
        const alignedHeading = concepts.get(concept.sourceUse.id);
        if (!alignedHeading || (target.sourceUse.id === id && target.blockId === blockId) || (pinnedOther && (target.sourceUse.id !== pinnedOther.id ||
            target.sourceUse.rev !== pinnedOther.rev || target.blockId !== pinnedOther.b))) return [];
        return [{ conceptId: concept.sourceUse.id, target, key: endpointKey(target), heading: edge.scope, alignedHeading,
          material: { kind: target.kind === 'chapter' ? 'textbook' : 'learner_note' } as const }];
      });
      const candidate = selectReadingSource(candidates);
      const other = candidate && await passage(candidate.target.sourceUse.id, candidate.target.sourceUse.rev,
        candidate.target.blockId!, selection?.refs[1]).catch(quietAid);
      const difference = candidate && other && compareReadingPassages({ conceptId: candidate.conceptId, quote: current.quote },
        { conceptId: candidate.conceptId, quote: other.quote });
      const comparison = other && difference ? { ...difference, passages: [current, other] as const } : null;

      if (selection?.mode === 'comparison') return { comparison, prerequisites: [] };

      const incoming = await edges(prereqKinds, 'to', [...concepts.keys()], ({ from, to, verification }) =>
        Boolean(verification) && from.kind === 'concept' && to.kind === 'concept' && !from.blockId && !to.blockId &&
        concepts.has(to.sourceUse.id));
      const relations = new Map<FactId, number>();
      for (const { edge } of incoming) {
        const id = edge.from.sourceUse.id;
        relations.set(id, Math.max(relations.get(id) ?? 0, edge.weight ?? edge.confidence ?? 0));
      }
      const ids = [...relations.keys()];
      if (!ids.length) return { comparison, prerequisites: [] };

      const links: QuestionConceptLink[] = (await edges(['targets_concept'], 'to', ids, ({ from, to }) =>
        from.kind === 'question' && to.kind === 'concept' && ids.includes(to.sourceUse.id)))
        .map(({ fact, edge: { from, to } }) => ({ conceptId: to.sourceUse.id, questionId: from.sourceUse.id,
          questionRev: from.sourceUse.rev, edgeRef: { ...fact.ref, type: fact.type } }));
      if (!links.length) return { comparison, prerequisites: [] };
      const { attempts, incompleteConceptIds } = await readConceptAttemptEvidence(tx, read, links, unavailableAid);
      const asOf = new Date().toISOString();
      const mastery = projectBatchConceptMastery({ asOf, conceptIds: ids, attempts, incompleteConceptIds });
      const eligible = ids.filter(id => mastery.get(id)?.status === 'fragile' || mastery.get(id)?.status === 'fading');
      if (!eligible.length) return { comparison, prerequisites: [] };

      const explanations = await alignments(eligible, ['explains']);
      const patches = [];
      for (const prereqId of eligible) {
        const answer = attempts.filter(row => row.conceptId === prereqId && row.exposure === 'independent' &&
          row.outcome !== 'unknown' && row.itemId && row.occurredAt <= asOf)
          .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) ||
            (BigInt(b.recordedTick) > BigInt(a.recordedTick) ? 1 : BigInt(b.recordedTick) < BigInt(a.recordedTick) ? -1 : 0) ||
            b.submission.id.localeCompare(a.submission.id))[0];
        if (!answer?.itemId) continue;
        const verified = await read.fact(answer.submission.id, { mode: 'pinned', rev: answer.submission.rev }).catch(quietAid);
        if (verified?.type !== answer.submission.type) continue;
        const targets = new Map(explanations.filter(({ edge }) => edge.to.sourceUse.id === prereqId)
          .map(({ edge }) => [endpointKey(edge.from), edge.from]));
        const exact = [];
        for (const target of targets.values()) {
          const resolved = await passage(target.sourceUse.id, target.sourceUse.rev, target.blockId!).catch(quietAid);
          if (resolved) exact.push(resolved);
          if (exact.length > 1) break;
        }
        const concept = await read.fact(prereqId, { mode: 'following' }).catch(quietAid);
        if (!concept) continue;
        const evidenceHref = '/materials/records/' + encodeURIComponent(verified.ref.id) + '?' +
          new URLSearchParams({ ref: JSON.stringify(sourceReference(verified, { kind: 'whole' })) });
        patches.push({ prereqId, label: projectFact(concept).title, relation: relations.get(prereqId)!, state: 'observed' as const,
          status: mastery.get(prereqId)?.status === 'fragile' ? 'weak' as const : 'shaky' as const,
          evidence: { id: answer.submission.id, rev: answer.submission.rev, itemId: answer.itemId, href: evidenceHref }, explanations: exact });
      }
      const prerequisites = selectReadingPrerequisites(patches);
      return { comparison, prerequisites: selection?.mode === 'prerequisite'
        ? prerequisites.filter(item => item.explanation.ref === selection.refs[0]) : prerequisites };
    });
  } catch (error) {
    quietAid(error);
    return noReadingAids;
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
        fact = revInput === undefined
          ? await createCommandReadContext(tx, 'teaching').fact(rawId as FactId, { mode: 'following' })
          : await readPinnedPassageFact(tx, rawId as FactId, revInput as Revision);
        const rev = fact.ref.rev;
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

type SavedAnnotation = ReturnType<typeof annotationFact.schema.parse>;
type AnnotationRecord = Omit<SavedAnnotation, 'basis'>;
type AnnotationRequest = {
  readonly annotationId: string | null; readonly ref: string; readonly kind: AnnotationRecord['kind'];
  readonly note: string | null; readonly deleted: boolean;
};

function annotationResponse({ basis: _basis, ...record }: SavedAnnotation) {
  return { ...record, id: record.annotationId };
}

function annotationAnchor(ref: string) {
  return decodePassageRef(ref.replace(/^(?:own:|intake:)/, ''));
}

async function readAnnotationAnchor(tx: ReadTransaction, source: FactSnapshot, ref: string, payload: PassageRefPayload) {
  if (source.ref.id !== payload.id) return;
  if (source.type === materialType) {
    const resolved = await readMaterialAnchor(tx, payload, 'storage', !ref.startsWith(OWN_REF) && !ref.startsWith(INTAKE_REF));
    if (resolved) return resolved;
    return;
  }
  if (ref.startsWith(OWN_REF) || ref.startsWith(INTAKE_REF)) return;
  const fact = source.ref.rev === payload.rev ? source
    : await createCommandReadContext(tx, 'storage').fact(payload.id, { mode: 'pinned', rev: payload.rev });
  const projection = projectionFromPayload(extractPassageBlocks(fact), payload);
  return projection ? { projection, sources: [source] } : undefined;
}

async function openAnnotations(db: Db, tx: DbTransaction, sourceId: FactId) {
  const read = createCommandReadContext(tx, 'storage');
  const source = await read.fact(sourceId, { mode: 'following' });
  const send = studioHost(db).boundHandler([await studioModule('activity')], createStudioCommandHooks(), tx);
  const readAnchor = (ref: string, payload: PassageRefPayload) =>
    readAnnotationAnchor(tx, source, ref, payload).catch(error => {
      if (!isFactUnavailable(error)) throw error;
      return undefined;
    });
  const identity = (requestId: string) => commandId(stableId(annotationCommand, sourceId, requestId));
  const digest = (input: AnnotationRequest) => createHash('sha256').update(canonicalJsonString(input)).digest('hex');
  const lookup = async (id: string) => {
    const fact = await read.fact(id as FactId, { mode: 'following' }).catch(error => {
      if (!isFactUnavailable(error)) throw error;
    });
    return fact?.type === annotationFact.type ? { rev: fact.ref.rev, data: annotationFact.schema.parse(fact.value) } : undefined;
  };
  const basisFor = (sources: readonly FactSnapshot[]) => sources.map(f => ({ id: f.ref.id, rev: f.ref.rev, epoch: f.accessEpoch }));
  const commit = async (data: SavedAnnotation, expectedRev: Revision | null, input: AnnotationRequest) => {
    await send({ id: identity(data.requestId), type: annotationCommand, purpose: 'storage', input: { data, expectedRev, digest: digest(input) } });
    return data;
  };

  const { rows } = await tx.query<{ owner_id: string; step_key: string; record: unknown }>(
    `SELECT owner_id, step_key, COALESCE(result, input) AS record FROM effects
      WHERE learner_id=$1 AND owner_kind='session' AND owner_id IN ($2,$4) AND label=$3
        AND COALESCE(result->>'sourceId',input->>'sourceId')=$4
      ORDER BY started_tick, step_key`,
    [tx.learner, ANNOTATION_OWNER, ANNOTATION_LABEL, sourceId],
  );
  const retracted = new Set<string>();
  for (const row of rows) {
    const legacy = row.record as Partial<AnnotationRecord> | null;
    if (!legacy || typeof legacy.ref !== 'string' || typeof legacy.annotationId !== 'string' ||
        !ulidExact.test(legacy.annotationId) || typeof legacy.requestId !== 'string') continue;
    const payload = annotationAnchor(legacy.ref);
    const anchor = payload && await readAnchor(legacy.ref, payload);
    if (!anchor || !payload) continue;
    const prior = await lookup(legacy.annotationId);
    let record: SavedAnnotation;
    try {
      record = annotationFact.schema.parse({
        ...legacy, sourceId, rev: payload.rev, anchor: anchorFromPayload(payload, anchor.projection),
        basis: basisFor(anchor.sources),
      });
    } catch { continue; }
    if (!retracted.has(record.annotationId) && !await readRecordedCommand(tx, identity(record.requestId))) {
      await commit(record, prior?.rev ?? null, { annotationId: prior ? record.annotationId : null,
        ref: record.ref, kind: record.kind, note: record.note ?? null, deleted: record.deleted === true });
    }
    if (record.deleted) retracted.add(record.annotationId);
    await tx.query(`DELETE FROM effects WHERE learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND step_key=$3 AND label=$4`,
      [tx.learner, row.owner_id, row.step_key, ANNOTATION_LABEL]);
  }

  return {
    readAnchor, lookup, commit, basisFor,
    async replay(requestId: string, input: AnnotationRequest) {
      const recorded = await readRecordedCommand(tx, identity(requestId));
      if (!recorded) return;
      const submission = (recorded.input as { input: { digest: string; data: unknown } }).input;
      if (recorded.type !== annotationCommand || recorded.state !== 'done' || submission.digest !== digest(input)) {
        throw new RequestError(409, '请求标识已用于不同的标注内容。', 'annotation_conflict');
      }
      return annotationFact.schema.parse(submission.data);
    },
  };
}

export async function saveBusAnnotation(db: Db, input: Record<string, unknown>) {
  const sourceId = typeof input.sourceId === 'string' ? input.sourceId.trim() : '';
  if (!ulidExact.test(sourceId)) throw new RequestError(400, '标注来源标识无效。');
  const requestId = typeof input.requestId === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(input.requestId) ? input.requestId : null;
  if (!requestId) throw new RequestError(400, '请求标识无效。');
  const ref = typeof input.ref === 'string' ? input.ref.trim() : '';
  const payload = annotationAnchor(ref);
  if (!payload || payload.id !== sourceId) throw new RequestError(400, '标注引用句柄无效。');
  const deleted = input.delete === true;
  const kind = input.kind === undefined ? 'highlight' : input.kind;
  if (kind !== 'highlight' && kind !== 'note') throw new RequestError(400, '标注类型无效。');
  const note = input.note === undefined ? '' : String(input.note ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 500).toWellFormed();
  if (kind === 'note' && !deleted && !note) throw new RequestError(400, '笔记内容不能为空。');
  const annotationId = input.annotationId;
  if (annotationId !== undefined && (typeof annotationId !== 'string' || !ulidExact.test(annotationId))) throw new RequestError(400, '标注标识无效。');
  const request: AnnotationRequest = { annotationId: annotationId ?? null, ref, kind, note: note || null, deleted };
  try {
    return await studioHost(db).lockedTx(async tx => {
      const annotations = await openAnnotations(db, tx, payload.id);
      const replayed = await annotations.replay(requestId, request);
      if (replayed) return { ok: true, annotation: annotationResponse(replayed), replayed: true };
      const anchor = await annotations.readAnchor(ref, payload);
      if (!anchor) throw new RequestError(422, '标注引用已无法在固定版本中核对。', 'passage_unverified');
      const prior = annotationId && await annotations.lookup(annotationId);
      if (annotationId && (!prior || prior.data.sourceId !== sourceId)) throw new RequestError(404, '找不到要更正的标注。', 'annotation_not_found');
      const now = new Date().toISOString();
      const record: SavedAnnotation = {
        annotationId: (annotationId ?? stableId('bus-annotation', sourceId, ref, requestId)) as FactId,
        requestId, sourceId: payload.id, ref, rev: payload.rev, anchor: citationInputObject({ ...anchorFromPayload(payload, anchor.projection) }), kind,
        ...(note ? { note } : {}), ...(deleted ? { deleted: true } : {}),
        createdAt: prior ? prior.data.createdAt : now, updatedAt: now, basis: annotations.basisFor(anchor.sources),
      };
      const saved = await annotations.commit(record, prior ? prior.rev : null, request);
      return { ok: true, annotation: annotationResponse(saved), replayed: false };
    });
  } catch (error) {
    if (isFactUnavailable(error)) return { hidden: true as const, reason: 'revoked' as const, items: [] };
    if (isKernelErrorKind(error, 'already_exists') || isKernelErrorKind(error, 'revision_conflict'))
      throw new RequestError(409, '标注已有更新，请重新读取。', 'annotation_conflict');
    throw error;
  }
}

export async function listBusAnnotations(db: Db, rawSourceId: string) {
  const sourceId = rawSourceId.trim();
  if (!ulidExact.test(sourceId)) return { hidden: true as const, reason: 'not_found' as const, items: [] };
  try {
    return await studioHost(db).lockedTx(async tx => {
      const annotations = await openAnnotations(db, tx, sourceId as FactId);
      const { rows } = await tx.query<{ data: unknown }>(
        `SELECT r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL
           AND 'storage'=ANY(f.purpose) AND 'storage'=ANY(r.purpose) AND r.data->>'sourceId'=$3 ORDER BY r.tick,f.id`,
        [tx.learner, annotationFact.type, sourceId],
      );
      const opened = new Map<string, ReturnType<typeof annotations.readAnchor>>();
      const items = [];
      for (const { data } of rows) {
        const record = annotationFact.schema.parse(data);
        const payload = annotationAnchor(record.ref);
        if (record.deleted || !payload) continue;
        const anchor = opened.get(record.ref) ?? annotations.readAnchor(record.ref, payload);
        opened.set(record.ref, anchor);
        const resolved = await anchor;
        if (!resolved) continue;
        const { quote, start, end, occurrenceIndex, page } = resolved.projection;
        items.push({ ...annotationResponse(record), quote, start, end, occurrenceIndex, page });
      }
      return { hidden: false as const, sourceId, items };
    });
  } catch (error) {
    if (isFactUnavailable(error)) return { hidden: true as const, reason: 'revoked' as const, items: [] };
    throw error;
  }
}

const VALID_BUS_KINDS = new Set<BusSurfaceKind>(['concept', 'textbook', 'classroom', 'paper', 'question', 'material', 'mistake', 'note', 'action']);

export function createBusSurfaceRoutePack(db: Db): RoutePack {
  return kit => {
    kit.get('/api/bus/query', (_p, url) => {
      const parsed = Number(url.searchParams.get('limit'));
      const rawKinds = (url.searchParams.get('kinds') ?? '')
        .split(',')
        .map(s => s.trim())
        .filter((s): s is BusSurfaceKind => VALID_BUS_KINDS.has(s as BusSurfaceKind));
      const includeActions = url.searchParams.get('actions') !== '0';
      return queryBusSurface(
        db,
        url.searchParams.get('q') ?? '',
        Number.isInteger(parsed) && parsed >= 1 && parsed <= 80 ? parsed : 16,
        { ...(rawKinds.length ? { kinds: rawKinds } : {}), includeActions },
      );
    });
    kit.get('/api/bus/resolve', (_p, url) => {
      const ref = url.searchParams.get('ref');
      return ref === null ? resolveBusPreview(db, url.searchParams.get('id') ?? '') : resolveBusPassage(db, ref);
    });
    kit.get('/api/bus/reading-aids', async (_p, url) => {
      const search = url.searchParams;
      const mode = search.get('mode');
      const selection = mode === 'comparison' || mode === 'prerequisite' ? { mode, refs: search.getAll('ref') } as const : undefined;
      const aids = await readReadingAids(db, search.get('sourceId') ?? '', Number(search.get('rev')), search.get('blockId') ?? '', selection);
      if (selection) return aids;
      return { comparison: aids.comparison?.passages.map(({ ref }) => ref) ?? null,
        prerequisites: aids.prerequisites.map(({ prereqId, label, explanation }) => ({ prereqId, label, ref: explanation.ref })) };
    });
    kit.get('/api/bus/own-anchors', (_p, url) => resolveMaterialAnchor(db, url.searchParams.get('ref') ?? '', 'storage'));
    kit.post('/api/bus/own-anchors', input => issueBusCitation(db, input, true), 201);
    kit.post('/api/bus/citations/issue', input => issueBusCitation(db, input), 201);
    kit.post('/api/bus/annotations', input => saveBusAnnotation(db, input), 201);
    kit.get('/api/bus/annotations', (_p, url) => listBusAnnotations(db, url.searchParams.get('sourceId') ?? ''));
    kit.post('/api/bus/orbit-salience', async () => ({ ok: true }));
  };
}
