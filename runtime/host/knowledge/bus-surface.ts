import { createHash, timingSafeEqual } from 'node:crypto';
import { citationSigner } from '../core/settings.ts';
import { readRecallPreview } from './recall-preview.ts';
import {
  canonicalJsonString, commandId, createBusScope, deleteSessionEffects, FactNotFoundError,
  isBusSpoilerProtected, isFactUnavailable, isKernelErrorKind, isSpoilerBlockId, isSpoilerText, listEffectRows,
  listLiveFactRows, listRevisionProvenance, readAvailable,
  projectBusSpoilers, readFactsWithRevs, readRecordedCommand, snapshotFactReaders, withoutSpoilerBlocks,
  type Db, type DbTransaction, type FactId, type FactSnapshot, type Json, type JsonObject, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { publicBusQuestionBlocks } from '@mangekyo/module-activity/views/bus-preview';
import {
  conceptForecastSignals, latestReadingEvidence, readConceptAttemptEvidence, type ConceptEvidenceRow,
} from '@mangekyo/module-activity/views/concept-evidence';
import annotationFact from '@mangekyo/module-activity/facts/passage-annotation';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { sourceReference } from '@mangekyo/module-activity/views/source-values';
import {
  INT32_MAX, isInt32Revision, memoAsync, optionalRecord, REQUEST_ID_PATTERN, tryOr,
} from '@mangekyo/module-activity/views/validation';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { captureSourceType, isExternalSourceData } from '@mangekyo/module-capture/views/source';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import {
  locateQuoteInBlocks, projectPassageLocation,
  type PassageGranularity, type PassageProjection, type PassageTextBlock,
} from '@mangekyo/module-capture/views/passage-location';
import { readMistakeCrystals } from '@mangekyo/module-companion/views/mistake-crystal-read';
import {
  restrictedReadingPreset, selectMasteredTransferBridge, type MasteredBridgeCandidate, type MasteredTransferBridge,
} from '@mangekyo/module-content/views/mastered-transfer-bridge';
import {
  projectReadingMicroPatches, selectReadingPrerequisites, type ReadingBlock, type ReadingPrerequisite,
} from '@mangekyo/module-content/views/reading-preflight';
import {
  compareReadingPassages, quoteAtOffsets, selectReadingSource, type ReadingDifference
} from '@mangekyo/module-content/views/source-reconciler';
import { materialType } from '@mangekyo/module-content/views/text-material';
import {
  AssetBasisError, assetType, checkTextbookBasis, parseAsset, parseTextbookBasis, textbookPageFrom, textbookPageType,
} from '@mangekyo/module-content/views/asset-contract';
import { extractBlockSummaryText } from '@mangekyo/module-content/views/textbook-elastic';
import { orderedBlocks, truncateSafeMath } from '@mangekyo/module-content/views/question-structure';
import {
  KnowledgeEdgeBasisError, knowledgeEdgeType, openKnowledgeWalkEdge, type KnowledgeEdge, type KnowledgeEndpoint,
} from '@mangekyo/module-content/views/knowledge-edge';
import type { QuestionConceptLink } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { projectBatchConceptMastery } from '@mangekyo/module-learner/views/knowledge-mastery';
import { arr as toList, ERROR_STAGE_META, rec as objVal, str as trimmed } from '@mangekyo/module-learner/views/mastery';
import { busFactReader, type FactReader } from '../core/read-support.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { endpointDigest, RequestError } from '../core/endpoint-kit.ts';
import { createExternalSourceReader, verifyExternalSourceFact } from '../core/external-source-host.ts';
import { stableId, storageRead, studioHost, studioLearner, studioModule, ulidExact } from '../core/identity.ts';
import { resolveSource } from './source-read.ts';
import { readAuthorizedRetention } from './learner-radar.ts';
import { isMaterialIntakePair, materialIntakeLink } from '../core/reading.ts';

import { busAssetFor, busAssetTypes, matchesBusSelector, validBusSelector, type BusSurfaceKind } from './bus-assets.ts';
import { listMemoryHolds } from './memory-holds.ts';

type PassageRefPayload = {
  readonly v: 1; readonly id: FactId; readonly rev: Revision; readonly g: PassageGranularity;
  readonly b?: string; readonly s?: number; readonly e?: number; readonly p?: number; readonly occ?: number; readonly ch?: string;
};
type PassageAnchor = Omit<PassageProjection, 'quote' | 'prefix' | 'suffix'> & { readonly quoteHash?: string };
type BusQueryItem = {
  readonly id: string; readonly kind: BusSurfaceKind; readonly title: string; readonly subtitle: string;
  readonly href: string; readonly rev?: number | undefined; readonly recordKind?: 'page' | 'attempt' | undefined; readonly score: number;
};
type BusPassage = PassageProjection & { readonly ref: string; readonly staleRevision: boolean; readonly latestRev: number };
type BusWitness = { readonly id: string; readonly type: string; readonly rev: number };
type BusPreviewResponse =
  | { readonly hidden: true; readonly reason: 'revoked' | 'not_found' }
  | {
      readonly hidden: false; readonly id: string; readonly kind: BusSurfaceKind; readonly rev: number;
      readonly pinnedRev?: number; readonly title: string; readonly summary: string; readonly href: string;
      readonly spoilerProtected: boolean; readonly witnesses: readonly BusWitness[];
      readonly payload: Record<string, unknown>; readonly passage?: BusPassage;
    };
type ReadingAidPassage = {
  readonly ref: string; readonly title: string; readonly href: string;
  readonly rev: number; readonly latestRev: number; readonly quote: string;
};
type ReadingAids = {
  readonly comparison: (ReadingDifference & { readonly passages: readonly [ReadingAidPassage, ReadingAidPassage] }) | null;
  readonly prerequisites: readonly ReadingPrerequisite<ReadingAidPassage>[];
  readonly ambientBacklinks: readonly Omit<AmbientBacklink, 'passage'>[];
  readonly ambientPassage?: ReadingAidPassage;
  readonly masteredBridge?: MasteredTransferBridge | null;
  readonly preflight?: ReturnType<typeof projectReadingMicroPatches>;
};

const ANNOTATION_OWNER = stableId('bus-passage-annotations-v1', studioLearner);
const ANNOTATION_LABEL = 'bus-passage-annotation';
const annotationCommand = 'activity.savePassageAnnotation';
const OWN_REF = 'own:';
const INTAKE_REF = 'intake:';
const HIDDEN_NOT_FOUND = { hidden: true, reason: 'not_found' } as const;
const QUICK_ACTIONS: readonly (BusQueryItem & { readonly keywords: string })[] = (
  [
    ['action:listen-only', '今天只听不考', '切换到只听讲不测验模式', '/today?mode=roam', '只听 不考 listen roam'],
    ['action:capture', '发起拍照交入', '拍卷、讲义或笔记快速入库', '/intake', '拍照 交入 capture photo'],
    ['action:directive', '新建长期嘱托', '给学习同伴写一条长期规则', '/me/memory?new=directive', '嘱托 规则 directive'],
    ['action:textbooks', '活教材书架', '打开个人活教材', '/textbooks', '教材 textbook'],
    ['action:classrooms', '近期课堂', '进入开课或回看旧课堂', '/classroom', '课堂 classroom'],
    ['action:mistakes', '错题复盘', '按规律回看错题本', '/review', '错题 mistake review'],
    ['action:graph', '概念中心', '查看知识图谱、母题与方法网络', '/materials?tab=graph', '图谱 graph 概念'],
  ] as const
).map(([id, title, subtitle, href, keywords]) => ({ id, kind: 'action', title, subtitle, href, score: 1, keywords }));
const str = (v: unknown, max = 140) => (typeof v === 'string' ? truncateSafeMath(v, max) : '');

const GRANULARITIES = new Set<PassageGranularity>(['passage', 'block', 'page', 'document']);
const REF_INT_BOUNDS = [['s', 0, 2_000_000], ['e', 1, 2_000_000], ['p', 0, 10_000], ['occ', 0, 10_000]] as const;
const digest8 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 8);
const safeInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const cleanKey = (v: unknown, max = 128) => (typeof v === 'string' && v.trim() && v.length <= max && !v.includes('\u0000') ? v : undefined);
const quoteDigest = (p: Pick<PassageProjection, 'prefix' | 'quote' | 'suffix'>) => digest8(`${p.prefix}|${p.quote}|${p.suffix}`);
export function encodePassageRef(payload: PassageRefPayload): string {
  const canonical = canonicalJsonString(payload);
  return `mkref1.${Buffer.from(canonical).toString('base64url')}.${citationSigner.sign(canonical)}`;
}

export function decodePassageRef(handle: string): PassageRefPayload | undefined {
  const match = /^mkref1\.([A-Za-z0-9_-]{20,1200})\.([A-Za-z0-9_-]{16})$/.exec(handle.trim());
  if (!match) return undefined;
  const row = optionalRecord(tryOr(() => JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8'))));
  if (!row) return undefined;
  const id = cleanKey(row.id, 26);
  const g = row.g as PassageGranularity;
  if (row.v !== 1 || !id || !isInt32Revision(row.rev) || !GRANULARITIES.has(g)) return undefined;
  const payload: Record<string, unknown> = { v: 1, id, rev: row.rev, g };
  if (row.b !== undefined) {
    const b = cleanKey(row.b);
    if (!b) return undefined;
    payload.b = b;
  }
  for (const [k, min, max] of REF_INT_BOUNDS) {
    if (row[k] !== undefined) {
      if (!safeInt(row[k], min, max)) return undefined;
      payload[k] = row[k];
    }
  }
  if (row.ch !== undefined) {
    if (typeof row.ch !== 'string' || !/^[0-9a-f]{8}$/.test(row.ch)) return undefined;
    payload.ch = row.ch;
  }
  const [left, right] = [Buffer.from(match[2]!), Buffer.from(citationSigner.sign(canonicalJsonString(payload)))];
  return left.length === right.length && timingSafeEqual(left, right) ? (payload as PassageRefPayload) : undefined;
}

function mapRawBlocks(entries: readonly unknown[], knownOnly: boolean): PassageTextBlock[] {
  const indexed = entries.map((entry, index): Record<string, unknown> & { index: number } => ({ ...objVal(entry), index }));
  return withoutSpoilerBlocks(indexed).flatMap(row => {
    const body = objVal(row.body);
    if (knownOnly && body.status !== 'known') return [];
    const text = typeof body.text === 'string' ? body.text : body.latex;
    if (typeof text !== 'string' || !text.trim()) return [];
    const pageRaw = body.page ?? objVal(body.crop_ref).page;
    return [{ id: cleanKey(row.id) ?? `block-${row.index + 1}`, text, ...(safeInt(pageRaw, 1, 10_000) ? { page: pageRaw } : {}) }];
  });
}

export function extractPassageBlocks(fact: FactSnapshot): readonly PassageTextBlock[] {
  const value = objVal(fact.value);
  if (isBusSpoilerProtected(fact.type, value)) {
    if (fact.type === assetType) return mapRawBlocks(publicBusQuestionBlocks(value), false);
    if (typeof value.prompt !== 'string' || !value.prompt.trim() || isSpoilerText(value.prompt)) return [];
    return [{ id: 'prompt', text: value.prompt }];
  }
  const blocks = mapRawBlocks(toList(value.blocks), false);
  if (blocks.length) return blocks;
  const unitBlocks = mapRawBlocks(toList(objVal(value.unit).blocks), true);
  if (unitBlocks.length) return unitBlocks;
  const direct = typeof value.text === 'string' ? value.text : '';
  return direct.trim() ? [{ id: 'text', text: direct }] : [];
}

export const passagePayloadFromProjection = (id: FactId, rev: Revision, p: PassageProjection): PassageRefPayload => ({
  v: 1, id, rev, g: p.granularity,
  ...(p.blockId ? { b: p.blockId } : {}), ...(p.start !== undefined ? { s: p.start } : {}),
  ...(p.end !== undefined ? { e: p.end } : {}), ...(p.page !== undefined ? { p: p.page } : {}),
  ...(p.occurrenceIndex !== undefined ? { occ: p.occurrenceIndex } : {}), ch: quoteDigest(p),
});

const anchorFromPayload = (p: PassageRefPayload, proj: PassageProjection): PassageAnchor => ({
  granularity: p.g, degraded: proj.degraded, ...(proj.degradationReason ? { degradationReason: proj.degradationReason } : {}),
  ...(p.b ? { blockId: p.b } : {}), ...(p.p !== undefined ? { page: p.p } : {}),
  ...(p.s !== undefined ? { start: p.s } : {}), ...(p.e !== undefined ? { end: p.e } : {}),
  ...(p.occ !== undefined ? { occurrenceIndex: p.occ } : {}), ...(p.ch ? { quoteHash: p.ch } : {}),
});

export function projectionFromPayload(blocks: readonly PassageTextBlock[], payload: PassageRefPayload): PassageProjection | undefined {
  const projection = projectPassageLocation(blocks, {
    blockId: payload.b, start: payload.s, end: payload.e, page: payload.p,
    occurrenceIndex: payload.occ, granularity: payload.g,
  });
  return projection && (!payload.ch || quoteDigest(projection) === payload.ch) ? projection : undefined;
}

const isScanLikeWithoutCoordinates = (fact: FactSnapshot) =>
  ['photo', 'pdf', 'document', 'paper-return'].includes(String(objVal(fact.value).kind ?? '')) &&
  toList(objVal(objVal(fact.value).unit).blocks).length === 0;
const readAtRev = (
  read: { fact(id: FactId, opts: { mode: 'pinned'; rev: Revision }): Promise<FactSnapshot> },
  current: FactSnapshot,
  rev?: Revision,
) => (rev === undefined || rev === current.ref.rev ? current : read.fact(current.ref.id, { mode: 'pinned', rev }));
const citationInputObject = (input: Record<string, unknown>): JsonObject =>
  JSON.parse(canonicalJsonString(input, { omitUndefined: true })) as JsonObject;
const recordSourceHref = (fact: FactSnapshot, ref: Parameters<typeof sourceReference>[1]) =>
  `/materials/records/${encodeURIComponent(fact.ref.id)}?${new URLSearchParams({ ref: JSON.stringify(sourceReference(fact, ref)) })}`;

function projectFact(fact: FactSnapshot, asset = busAssetFor(fact)) {
  const raw = objVal(fact.value);
  const id = fact.ref.id;
  const kind = asset?.kind ?? 'material';
  const spoilerProtected = isBusSpoilerProtected(fact.type, raw);
  const promptBlockId = typeof raw.promptBlockId === 'string' ? raw.promptBlockId : 'prompt';
  const prompt = spoilerProtected
    ? str(extractPassageBlocks(fact).find(b => b.id === promptBlockId || b.id === 'prompt')?.text, 400) ||
      (fact.type === assetType ? str(raw.prompt, 400) : '')
    : '';
  const fields = asset?.fields;
  const metadata = fields ? Object.fromEntries(fields.filter(key => Object.hasOwn(raw, key)).map(key => [key, raw[key]])) : raw;
  const containerTitle = fact.type === captureSourceType ? objVal(raw.unit).title
    : fact.type === workbookAttemptType ? objVal(raw.paper).title : undefined;
  const safe = projectBusSpoilers(fact.type, containerTitle && !metadata.title ? { ...metadata, title: containerTitle } : metadata, prompt);
  if (spoilerProtected) {
    for (const key of ['title', 'topic', 'summary']) {
      if (key in safe) safe[key] = str(safe[key]);
    }
  }
  const title = str(safe.title) || str(safe.topic) || str(safe.prompt) || str(safe.name) || str(safe.label) ||
    str(safe.word) || str(safe.head) || str(safe.subject) || str(safe.subjectLabel) ||
    (fields ? str(safe.text) || str(safe.question) || str(toList(safe.action_how)[0]) : '') || kind;
  const summary = str(safe.summary) || str(safe.prompt) || str(safe.excerpt) || str(safe.body) || str(safe.content) ||
    str(safe.note) || (fields ? str(safe.markdown) || str(safe.text) : '') || title;
  const href = (asset?.href ?? (e => `/materials?tab=graph&focus=${e}`))(encodeURIComponent(id), raw);
  const recordKind = kind === 'textbook' || kind === 'note' ? 'page' as const : kind === 'attempt' ? 'attempt' as const : undefined;
  return { id, kind, rev: fact.ref.rev, ...(recordKind ? { recordKind } : {}), title, subtitle: summary, summary, href, spoilerProtected,
    payload: safe };
}

type BusRecipient = (fact: FactSnapshot) => boolean;
const busRecipient = (held: ReadonlySet<string>, use = 'teaching'): BusRecipient => fact => {
  if (held.has(fact.ref.id) || (use !== 'storage' && !hasBusTeachingScope(fact.purpose, fact.value))) return false;
  if (!held.size) return true;
  const raw = objVal(fact.value);
  const related = [raw.materialId, raw.conceptId, raw.paperId, objVal(raw.source).id, objVal(raw.paper).id];
  for (const refs of [raw.basis, raw.evidence, raw.evidence_refs, raw.sourceRefs]) {
    related.push(...toList(refs).map(ref => objVal(ref).id));
  }
  return !related.some(id => typeof id === 'string' && held.has(id));
};

async function isBusItemVisible(
  tx: ReadTransaction, fact: FactSnapshot, maySend: BusRecipient, use: 'storage' | 'teaching' = 'teaching',
): Promise<boolean> {
  const asset = busAssetFor(fact);
  const raw = objVal(fact.value);
  if (!asset || asset.hidden || !maySend(fact) || raw.archived === true || raw.withdrawn === true) return false;
  if (fact.type === assetType && raw.merged_into) return false;
  try {
    if (fact.type === textbookPageType && raw.basis !== undefined) {
      await checkTextbookBasis(snapshotFactReaders(tx)('storage', maySend), parseTextbookBasis(raw.basis));
    }
    if (fact.type === materialType && use === 'teaching') {
      const intake = await linkedIntake(tx, fact, use);
      if (intake && !maySend(intake)) return false;
    }
    if (fact.type === captureSourceType && isExternalSourceData(raw)) await verifyExternalSourceFact(tx, fact, use);
    return true;
  } catch (error) {
    if (isFactUnavailable(error) || error instanceof AssetBasisError || isBusBasisError(fact, error)) return false;
    throw error;
  }
}

const isBusBasisError = (fact: FactSnapshot, error: unknown) => fact.type === textbookPageType && error instanceof Error;

const previewActor = <T>(project: (fact: FactSnapshot) => T | undefined, maySend: BusRecipient) => ({
  purpose: 'teaching',
  maySend,
  actor: 'learner' as const,
  defaultPreset: 'preview' as const,
  presets: new Map([['preview' as const, project]]),
});
const mapWitnesses = (res: { witnesses: readonly BusWitness[]; expandedWitnesses?: readonly BusWitness[] }) =>
  [...res.witnesses, ...(res.expandedWitnesses ?? [])].map(({ id, type, rev }) => ({ id, type, rev }));
const previewFrom = (
  item: ReturnType<typeof projectFact>,
  witnesses: readonly BusWitness[],
  ref?: { handle: string; payload: PassageRefPayload; projection: PassageProjection; latestRev: number },
): BusPreviewResponse => {
  const { id, kind, rev, title, summary, href, spoilerProtected, payload } = item;
  const preview = { hidden: false as const, id, kind, rev, title, summary, href, spoilerProtected, witnesses, payload };
  if (!ref) return preview;
  const { handle, projection, latestRev } = ref;
  const { quoteHash: _ch, ...anchor } = anchorFromPayload(ref.payload, projection);
  const { quote, prefix, suffix } = projection;
  const pinnedRev = ref.payload.rev;
  const passage = { ref: handle, ...anchor, quote, prefix, suffix, staleRevision: latestRev > pinnedRev, latestRev };
  return { ...preview, rev: latestRev, pinnedRev, passage };
};

export function rankBusItems(items: readonly BusQueryItem[], rawQuery: string, limit = 16): BusQueryItem[] {
  const needle = rawQuery.trim().toLowerCase();
  return items
    .flatMap(item => {
      const t = item.title.toLowerCase();
      const boost = !needle ? 0
        : t === needle ? 10
        : t.startsWith(needle) ? 6
        : t.includes(needle) ? 3
        : item.subtitle.toLowerCase().includes(needle) ? 1
        : item.kind === 'action' ? 2 : -1;
      const score = item.score + boost;
      return boost >= 0 || score > 1 ? [{ ...item, score }] : [];
    })
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    .slice(0, limit);
}

export async function queryBusSurface(
  db: Db,
  rawQuery: string,
  limit = 16,
  options?: { kinds?: readonly string[] | undefined; includeActions?: boolean | undefined },
) {
  const q = rawQuery.trim().slice(0, 120);
  const needle = q.toLowerCase();
  const allowed = options?.kinds?.length ? new Set(options.kinds) : null;
  const actions: BusQueryItem[] = options?.includeActions !== false && (!allowed || allowed.has('action'))
    ? QUICK_ACTIONS.filter(a => !needle || `${a.title} ${a.subtitle} ${a.keywords}`.toLowerCase().includes(needle)).map(
        ({ keywords: _k, ...item }) => item,
      )
    : [];
  const types = busAssetTypes(allowed);
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 16));
  const visible = types.length
    ? await studioHost(db).snapshot(async tx => {
        const maySend = busRecipient(await listMemoryHolds(tx));
        const opened = new Map<FactId, FactSnapshot>();
        const actor = previewActor(fact => {
          const asset = busAssetFor(fact);
          if (!asset || !matchesBusSelector(asset, allowed)) return;
          opened.set(fact.ref.id, fact);
          return projectFact(fact, asset);
        }, maySend);
        const res = await createBusScope(tx, actor).query({
          types,
          ...(q ? { textQuery: q } : {}),
          limit: Math.min(100, Math.max(safeLimit * 3, 48)),
        });
        const kept: ReturnType<typeof projectFact>[] = [];
        for (const item of res.items) {
          const fact = opened.get(item.id);
          if (fact && await isBusItemVisible(tx, fact, maySend)) kept.push(item);
        }
        return kept;
      })
    : [];
  const facts: BusQueryItem[] = visible.map((p, i) => ({
    id: p.id, kind: p.kind, title: p.title, subtitle: p.subtitle, href: p.href, rev: p.rev,
    ...(p.recordKind ? { recordKind: p.recordKind } : {}), score: Math.max(0.1, 2 - i * 0.05),
  }));
  return { query: q, items: rankBusItems([...facts, ...actions], q, safeLimit) };
}

export async function resolveBusPreview(db: Db, rawId: string): Promise<BusPreviewResponse> {
  const id = rawId.trim();
  return ulidExact.test(id) ? resolveBusItem(db, id as FactId) : HIDDEN_NOT_FOUND;
}

async function linkedIntake(
  tx: ReadTransaction, material: FactSnapshot, use: 'storage' | 'teaching', read: FactReader = busFactReader(tx, use),
) {
  const id = material.ref.id;
  if (material.type !== materialType) throw new FactNotFoundError(id);
  const link = await materialIntakeLink(tx, id);
  if (!link) return;
  if (!link.matches) throw new FactNotFoundError(id);
  const current = await read.fact(link.id, { mode: 'following' });
  if (use === 'teaching' && intakeDocument(current.value).purposePreset === 'save_only') throw new FactNotFoundError(id);
  return current;
}

async function readMaterialPassage(
  tx: ReadTransaction, id: FactId, use: 'storage' | 'teaching', rev?: Revision, legacy = false,
  read: FactReader = busFactReader(tx, use),
) {
  const material = await read.fact(id, { mode: 'following' });
  const current = await linkedIntake(tx, material, use, read);
  const sources = current ? [material, current] : [material];
  if (!current || legacy) return { material, fact: await readAtRev(read, material, rev), latestRev: material.ref.rev, pages: 0, sources };
  const docSnap = await readAtRev(read, current, rev);
  if (!isMaterialIntakePair(id, docSnap)) throw new FactNotFoundError(id);
  const doc = intakeDocument(docSnap.value);
  const pages = doc.originals?.length ?? doc.extraction.pages
    ?? (doc.original.mediaType.startsWith('image/') || doc.original.mediaType === 'application/pdf' ? 1 : 0);
  return {
    material, latestRev: current.ref.rev, pages, sources,
    fact: { ...docSnap, value: { text: doc.extraction.text } },
  };
}

async function readMaterialAnchor(
  tx: ReadTransaction, payload: PassageRefPayload, use: 'storage' | 'teaching', legacy = false, read?: FactReader,
) {
  const { fact, latestRev, pages, material, sources } = await readMaterialPassage(tx, payload.id, use, payload.rev, legacy, read);
  const projection = payload.p !== undefined && payload.p > pages ? undefined : projectionFromPayload(extractPassageBlocks(fact), payload);
  return projection && { payload, projection, latestRev, material, sources };
}

async function resolveMaterialAnchor(db: Db, ref: string, use: 'storage' | 'teaching'): Promise<BusPreviewResponse> {
  const prefix = use === 'storage' ? OWN_REF : INTAKE_REF;
  const payload = ref.startsWith(prefix) ? decodePassageRef(ref.slice(prefix.length)) : undefined;
  if (!payload) return HIDDEN_NOT_FOUND;
  const resolved = await readAvailable(() => studioHost(db).snapshot(async tx => {
    const maySend = busRecipient(await listMemoryHolds(tx), use);
    const anchor = await readMaterialAnchor(tx, payload, use, false, busFactReader(tx, use, maySend));
    if (!anchor || !anchor.sources.every(maySend) || !await isBusItemVisible(tx, anchor.material, maySend, use)) return;
    return anchor;
  }));
  return resolved ? previewFrom(projectFact(resolved.material), [], { handle: ref, ...resolved }) : HIDDEN_NOT_FOUND;
}

export async function resolveBusPassage(db: Db, handle: string): Promise<BusPreviewResponse> {
  if (handle.startsWith(INTAKE_REF)) return resolveMaterialAnchor(db, handle, 'teaching');
  const payload = decodePassageRef(handle);
  return payload ? resolveBusItem(db, payload.id, { handle, payload }) : HIDDEN_NOT_FOUND;
}

async function resolveBusItem(db: Db, id: FactId, ref?: { handle: string; payload: PassageRefPayload }): Promise<BusPreviewResponse> {
  return await readAvailable(() => studioHost(db).snapshot(async tx => {
    const maySend = busRecipient(await listMemoryHolds(tx));
    const actor = previewActor(fact => fact, maySend);
    const scope = createBusScope(tx, actor);
    const res = await scope.resolve([ref ? { id, mode: 'pinned', rev: ref.payload.rev } : { id, mode: 'following' }], 'preview', {
      expandEdges: { hops: 1 },
    });
    const fact = res.items[0];
    if (!fact || !await isBusItemVisible(tx, fact, maySend)) return HIDDEN_NOT_FOUND;
    const item = projectFact(fact);
    if (!ref) return previewFrom(item, mapWitnesses(res));
    const head = await scope.resolve([{ id, mode: 'following' }], 'preview');
    const current = head.items[0];
    if (!current || (current.ref.rev !== fact.ref.rev && !await isBusItemVisible(tx, current, maySend))) return HIDDEN_NOT_FOUND;
    if (isBusSpoilerProtected(current.type, current.value) && !item.spoilerProtected) return HIDDEN_NOT_FOUND;
    const projection = projectionFromPayload(extractPassageBlocks(fact), ref.payload);
    if (!projection) return HIDDEN_NOT_FOUND;
    return previewFrom(item, mapWitnesses(res), { ...ref, projection, latestRev: current.ref.rev });
  })) ?? { hidden: true, reason: 'revoked' };
}

const noReadingAids: ReadingAids = { comparison: null, prerequisites: [], ambientBacklinks: [] };
const alignmentKinds = ['explains', 'maps_to_chapter'] as const;
const unavailableAid = (e: unknown) => isFactUnavailable(e) || e instanceof KnowledgeEdgeBasisError || e instanceof AssetBasisError;
const quietAid = (e: unknown) => {
  if (!unavailableAid(e)) throw e;
};
const epKey = ({ sourceUse, blockId }: KnowledgeEndpoint) => JSON.stringify([sourceUse.id, sourceUse.rev, blockId]);
const otherEp = (edge: KnowledgeEdge, id: FactId) => (edge.from.sourceUse.id === id ? edge.to : edge.from);
const isAlignedBlock = (ch: KnowledgeEndpoint, co: KnowledgeEndpoint) =>
  (ch.kind === 'chapter' || ch.kind === 'source') && Boolean(ch.blockId) && co.kind === 'concept' && co.blockId === undefined;

async function readAidPassage(
  tx: ReadTransaction, read: ReturnType<typeof createExternalSourceReader>,
  id: FactId, targetRev: Revision, bId: string, pinnedRef?: string,
): Promise<ReadingAidPassage | undefined> {
  const current = await read.fact(id, { mode: 'following' });
  const fact = await readAtRev(read, current, targetRev);
  if (fact.type === textbookPageType) await checkTextbookBasis(read, textbookPageFrom(fact).basis ?? []);
  else if (fact.type === assetType) {
    const asset = parseAsset(fact.value);
    if (asset.kind !== 'textbook' && asset.kind !== 'capture') return;
    await checkTextbookBasis(read, asset.basis ?? []);
  } else if (fact.type === materialType) {
    const intake = await linkedIntake(tx, current, 'teaching', read);
    if (intake && restrictedReadingPreset(objVal(intake.value).purposePreset)) return;
  } else if (fact.type !== captureSourceType) return;
  if (isSpoilerBlockId(bId) || isScanLikeWithoutCoordinates(fact)) return;
  // 对读只签发唯一的完整公开块。用本次授权正文重建签名，拒绝旧坐标或旧正文。
  const [block, duplicate] = extractPassageBlocks(fact).filter(row => row.id === bId);
  if (!block || duplicate || block.text.length > 4000) return;
  const span = locateQuoteInBlocks([block], { start: 0, end: block.text.length, granularity: 'passage', occurrenceIndex: 0 });
  if (!span) return;
  const ref = encodePassageRef(passagePayloadFromProjection(id, targetRev, span));
  if ((pinnedRef && ref !== pinnedRef) || !decodePassageRef(ref)) return;
  const href = fact.type === textbookPageType
    ? '/textbooks/page#' + new URLSearchParams({ textbook: fact.ref.id, rev: String(fact.ref.rev), block: bId })
    : fact.type === materialType
      ? `/materials/saved/${encodeURIComponent(fact.ref.id)}?ref=${encodeURIComponent(ref)}`
      : recordSourceHref(fact, { kind: 'block', blockId: bId });
  return { ref, rev: targetRev, latestRev: current.ref.rev, title: projectFact(fact).title, quote: span.quote, href };
}

type AmbientBacklink = {
  ref: string; ageDays: number; relationLabel: string; excerpt: string;
  passage: ReadingAidPassage;
};
const ambientLimit = 2;
const ageInDays = (date: string) => Math.floor((Date.now() - Date.parse(date)) / 86_400_000);
const witnessKey = (fact: FactSnapshot) => [fact.ref.id, fact.ref.rev, fact.accessEpoch];
type AmbientEdge = { fact: FactSnapshot; edge: KnowledgeEdge };
const strongAlignment = ({ edge }: AmbientEdge) => edge.confidence === undefined || edge.confidence >= 0.8;
const alignmentConcept = ({ edge }: AmbientEdge) => edge.from.kind === 'concept' ? edge.from : edge.to;

function hasBusTeachingScope(purpose: readonly string[], data: unknown) {
  const value = objVal(data);
  // A scoped one-turn grant can survive a later, explicit teaching grant on a retained original.
  return !purpose.some(restrictedReadingPreset) && !restrictedReadingPreset(value.purposePreset) &&
    !restrictedReadingPreset(value.d06Tier) && value.turnOnly !== true;
}

const readingAllowed = (purpose: readonly string[], data: unknown) =>
  hasBusTeachingScope(purpose, data) && objVal(data).archived !== true;

async function ambientRef(
  tx: ReadTransaction, origin: FactSnapshot, blockId: string, evidence: FactSnapshot,
  path: readonly AmbientEdge[], sources: readonly FactId[], basis: Json,
) {
  const ids = new Set([origin.ref.id, evidence.ref.id, ...sources]);
  for (const { fact, edge } of path) {
    ids.add(fact.ref.id);
    for (const use of edge.sourceUses) ids.add(use.id);
    if (edge.verification) ids.add(edge.verification.id);
  }
  // 读取器已核验修订用途。事实层还可能单独带有限制标记，不能只看两层用途的交集。
  const rows = await readFactsWithRevs(tx, { ids: [...ids], purpose: 'teaching', order: 'id' });
  if (rows.length !== ids.size || rows.some(row => !readingAllowed(row.purpose, row.data))) return;
  const fixed = rows.map(row => [row.id, row.currentRev, row.accessEpoch]);
  const payload = ['ambient', witnessKey(origin), blockId, witnessKey(evidence), fixed, basis];
  return 'ambient1.' + citationSigner.sign(canonicalJsonString(payload));
}

function noteRelation(note: string, days: number) {
  const match = /(?:^|[。！？\n])\s*((?:边界反例|反例|类比)\s*[：:]\s*[^。！？\n]{3,}[。！？]?)/u.exec(note);
  if (!match) return;
  const excerpt = str(match[1], 180);
  const age = days < 30 ? days + ' 天' : Math.floor(days / 30) + ' 个月';
  return { excerpt, relationLabel: excerpt.startsWith('类比') ? '你 ' + age + '前的类比' : '构成边界反例' };
}

async function ambientNotes(
  tx: ReadTransaction, read: ReturnType<typeof createExternalSourceReader>, origin: FactSnapshot, blockId: string,
  aligned: readonly AmbientEdge[], anchors: ReadonlyMap<FactId, AmbientEdge>,
) {
  const targets = new Map<string, AmbientEdge[]>();
  const targetSources = new Set<FactId>();
  for (const item of aligned.filter(strongAlignment)) {
    const concept = alignmentConcept(item);
    const anchor = anchors.get(concept.sourceUse.id);
    if (!anchor || epKey(alignmentConcept(anchor)) !== epKey(concept)) continue;
    const target = otherEp(item.edge, concept.sourceUse.id);
    if (target.blockId) {
      targets.set(epKey(target), [anchor, item]);
      targetSources.add(target.sourceUse.id);
      continue;
    }
    if (target.kind !== 'source') continue;
    const intakeSnap = await read.fact(target.sourceUse.id, { mode: 'pinned', rev: target.sourceUse.rev }).catch(quietAid);
    if (intakeSnap?.type !== intakeFactType || !readingAllowed(intakeSnap.purpose, intakeSnap.value)) continue;
    const matId = intakeDocument(intakeSnap.value).materialId;
    targets.set(JSON.stringify([matId, target.sourceUse.rev, undefined]), [anchor, item]);
    targetSources.add(matId);
  }
  const backlinks: AmbientBacklink[] = [];
  if (!targets.size) return backlinks;
  const rowsBySource = await Promise.all([...targetSources].sort().map(sourceId => listLiveFactRows(tx, {
    types: [annotationFact.type], purpose: 'teaching', jsonField: ['sourceId', sourceId], order: 'id',
  })));
  const candidates = rowsBySource.flat().flatMap(row => {
    if (!readingAllowed(row.purpose, row.data)) return [];
    const note = tryOr(() => annotationFact.schema.parse(row.data));
    if (!note || note.annotationId !== row.id || note.deleted || note.kind !== 'note' || !note.note) return [];
    const ageDays = ageInDays(note.updatedAt);
    if (!(ageDays >= 21 && ageInDays(note.createdAt) >= 21)) return [];
    const relation = noteRelation(note.note, ageDays);
    if (!relation) return [];
    const payload = annotationAnchor(note.ref);
    if (!payload?.ch || payload.id !== note.sourceId || payload.rev !== note.rev) return [];
    if (payload.b && payload.b !== note.anchor.blockId) return [];
    return [{ row, note, payload, ageDays, ...relation }];
  });
  const authors = await listRevisionProvenance(
    tx, candidates.map(({ row }) => ({ id: row.id, rev: row.currentRev as Revision })),
  );
  for (const { row, note, payload, ageDays, excerpt, relationLabel } of candidates) {
    if (!authors.some(entry => entry.id === row.id && entry.author === 'learner')) continue;
    const evidence = await read.fact(row.id, { mode: 'following' }).catch(quietAid);
    if (!evidence || evidence.ref.rev !== row.currentRev || evidence.accessEpoch !== row.accessEpoch) continue;
    const sources = await Promise.all(note.basis.map(w => read.fact(w.id, { mode: 'following' }).catch(quietAid)));
    if (!note.basis.every((w, i) => sources[i]?.ref.rev === w.rev && sources[i]?.accessEpoch === w.epoch)) continue;
    const source = sources.find(item => item?.ref.id === payload.id);
    if (!source) continue;
    const path = targets.get(JSON.stringify([source.ref.id, source.ref.rev, payload.b]))
      ?? (source.type === materialType ? targets.get(JSON.stringify([source.ref.id, payload.rev, undefined])) : undefined);
    if (!path) continue;
    const prefixed = note.ref.startsWith(OWN_REF) || note.ref.startsWith(INTAKE_REF);
    let passage: ReadingAidPassage | undefined;
    let extraSources: readonly FactId[] = [];
    if (source.type === materialType) {
      if (isScanLikeWithoutCoordinates(source)) continue;
      const resolved = await readAvailable(() => readMaterialAnchor(tx, payload, 'teaching', !prefixed, read));
      if (!resolved || resolved.projection.degraded || !resolved.projection.quote.trim()) continue;
      if (resolved.sources.some(s => !readingAllowed(s.purpose, s.value))) continue;
      const aidRef = (prefixed ? INTAKE_REF : '') + encodePassageRef(payload);
      passage = {
        ref: aidRef, rev: payload.rev, latestRev: resolved.latestRev, title: projectFact(source).title,
        quote: resolved.projection.quote, href: `/materials/saved/${encodeURIComponent(source.ref.id)}?ref=${encodeURIComponent(aidRef)}`,
      };
      extraSources = resolved.sources.map(s => s.ref.id);
    } else {
      if (prefixed || !payload.b || source.ref.rev !== payload.rev) continue;
      const span = projectionFromPayload(extractPassageBlocks(source), payload);
      if (!span || span.degraded || !span.quote.trim()) continue;
      const resolved = await readAidPassage(tx, read, payload.id, payload.rev, payload.b).catch(quietAid);
      if (resolved) passage = { ...resolved, quote: span.quote };
    }
    if (!passage) continue;
    const proofSources = [...new Set([...note.basis.map(w => w.id), ...extraSources])];
    const ref = await ambientRef(tx, origin, blockId, evidence, path, proofSources, note.ref);
    if (!ref) continue;
    backlinks.push({ ref, ageDays, excerpt, relationLabel, passage });
    if (backlinks.length === ambientLimit) break;
  }
  return backlinks;
}

async function appendPrerequisiteSteps(
  tx: ReadTransaction, maySend: (fact: FactSnapshot) => boolean,
  read: ReturnType<typeof createExternalSourceReader>, origin: FactSnapshot, blockId: string,
  backlinks: AmbientBacklink[], attempts: readonly ConceptEvidenceRow[], local: ReadonlyMap<FactId, AmbientEdge[]>,
) {
  if (!local.size) return;
  const seen = new Set<string>();
  for (const hit of attempts) {
    if (backlinks.length >= ambientLimit) break;
    const path = local.get(hit.conceptId);
    if (!path || !hit.itemId || hit.submission.type !== workbookAttemptType) continue;
    if (hit.exposure !== 'independent' || hit.helpLevel !== 'independent' || hit.outcome !== 'correct') continue;
    const ageDays = ageInDays(hit.occurredAt);
    if (!(ageDays >= 21)) continue;
    const key = JSON.stringify([hit.submission.id, hit.itemId]);
    if (seen.has(key)) continue;
    const attempt = await read.fact(hit.submission.id, { mode: 'following' }).catch(quietAid);
    if (!attempt || attempt.ref.rev !== hit.submission.rev || attempt.type !== workbookAttemptType) continue;
    const anchor = { kind: 'answer-slot', itemId: hit.itemId, slotId: 'answer' } as const;
    const witnesses: FactId[] = [];
    const projection = await resolveSource(tx, sourceReference(attempt, anchor), {
      recipient: 'workspace', maySend, track: fact => witnesses.push(fact.ref.id),
    });
    const answer = projection?.content;
    if (typeof answer !== 'string' || answer.trim().length < 8) continue;
    const basis = await Promise.all([...hit.basisRefs, { id: hit.questionId, rev: hit.questionRev }].map(async w => {
      const current = await read.fact(w.id, { mode: 'following' }).catch(quietAid);
      return current?.ref.rev === w.rev ? witnessKey(current) : null;
    }));
    if (basis.includes(null)) continue;
    const sources = [...witnesses, ...hit.basisRefs.map(w => w.id), hit.questionId];
    const ref = await ambientRef(tx, origin, blockId, attempt, path, sources, [hit.itemId, ...basis]);
    if (!ref) continue;
    seen.add(key);
    backlinks.push({
      ref, ageDays, relationLabel: '先修根源', excerpt: str(answer.trim().split(/(?<=[。！？])|\n/u)[0], 180),
      passage: {
        ref, rev: attempt.ref.rev, latestRev: attempt.ref.rev, title: '当时的作答', quote: str(answer, 500),
        href: recordSourceHref(attempt, anchor),
      },
    });
  }
}

function bridgeDiscipline(fact: FactSnapshot) {
  const value = objVal(fact.value);
  const direct = trimmed(value.discipline) || trimmed(value.subject);
  if (direct) return direct;
  for (const tag of toList(value.tags)) {
    const label = /^(?:discipline|subject|学科)\s*[:：]\s*(.+)$/i.exec(trimmed(tag))?.[1]?.trim();
    if (label) return label;
  }
  return undefined;
}

export async function readReadingAids(
  db: Db,
  sourceId: string,
  rev: number,
  blockId: string,
  selection?: { mode: 'comparison' | 'prerequisite' | 'ambient'; refs: readonly string[] },
): Promise<ReadingAids> {
  const pinnedOther = selection?.mode === 'comparison' ? decodePassageRef(selection.refs[1] ?? '') : undefined;
  if (
    !ulidExact.test(sourceId) || !isInt32Revision(rev) || !blockId || blockId.length > 128 ||
    (selection && selection.refs.length !== (selection.mode === 'comparison' ? 2 : 1)) ||
    (selection?.mode === 'comparison' && !pinnedOther)
  )
    return noReadingAids;
  try {
    return await studioHost(db).snapshot(async tx => {
      const maySend = busRecipient(await listMemoryHolds(tx));
      const allowed = (fact: FactSnapshot) => maySend(fact) && objVal(fact.value).archived !== true;
      const read = createExternalSourceReader(tx, { purpose: 'teaching', base: snapshotFactReaders(tx)('teaching', allowed) });
      const allEdges = await listLiveFactRows(tx, { types: [knowledgeEdgeType], purpose: 'teaching', order: 'id' });
      const edges = async (
        kinds: readonly string[],
        endpoint: 'to' | 'either',
        ids: readonly FactId[],
        acceptEdge: (edge: KnowledgeEdge) => boolean,
        block?: string,
      ) => {
        const wanted = new Set<string>(ids);
        const hits = (endpoint: unknown) => {
          const value = objVal(endpoint);
          const id = objVal(value.sourceUse).id;
          return typeof id === 'string' && wanted.has(id) && (block === undefined || value.blockId === block);
        };
        const matched: FactId[] = [];
        for (const { id, data } of allEdges) {
          const value = objVal(data);
          if (typeof value.kind !== 'string' || !kinds.includes(value.kind)) continue;
          if ((endpoint === 'either' && hits(value.from)) || hits(value.to)) matched.push(id);
          if (matched.length > 128) return [];
        }
        await read.preloadFollowing(matched);
        const opened = await Promise.all(
          matched.map(id =>
            openKnowledgeWalkEdge({ learner: tx.learner, read }, id, { mode: 'pinned', acceptEdge, classifyMalformed: true })
              .catch(quietAid),
          ),
        );
        return opened.flatMap(item => (item ? [{ fact: item.fact, edge: item.original }] : []));
      };
      const targetLinksFor = async (ids: readonly FactId[]): Promise<QuestionConceptLink[]> => {
        if (!ids.length) return [];
        const targets = await edges(['targets_concept'], 'to', ids,
          ({ from, to }) => from.kind === 'question' && to.kind === 'concept' && ids.includes(to.sourceUse.id),
        );
        return targets.map(({ fact, edge: { from, to } }) => ({
          conceptId: to.sourceUse.id, questionId: from.sourceUse.id, questionRev: from.sourceUse.rev,
          edgeRef: { ...fact.ref, type: fact.type },
        }));
      };
      const readBridge = async (targets: readonly FactId[]): Promise<MasteredTransferBridge | null> => {
        const bridges = await edges(
          ['shares_motif', 'related_to', 'contrasts_with'], 'either', targets,
          ({ from, to, verification }) => Boolean(verification) && from.kind === 'concept' && to.kind === 'concept' &&
            !from.blockId && !to.blockId && targets.includes(from.sourceUse.id) !== targets.includes(to.sourceUse.id),
        );
        const pairs = bridges.map(({ fact, edge }) => {
          const target = targets.includes(edge.to.sourceUse.id) ? edge.to : edge.from;
          return { edgeId: fact.ref.id, edge, target: target.sourceUse, source: otherEp(edge, target.sourceUse.id).sourceUse };
        });
        const ids = [...new Set(pairs.map(pair => pair.source.id))];
        const links = await targetLinksFor(ids);
        if (!links.length) return null;
        const { attempts, incompleteConceptIds } = await readConceptAttemptEvidence(tx, read, links, unavailableAid);
        const asOf = new Date().toISOString();
        const latest = latestReadingEvidence(attempts, new Set(ids), asOf);
        if (!latest.size) return null;
        const retention = await readAuthorizedRetention(tx, { callerPurpose: 'teaching', maySend: () => true }, async fact =>
          !!await read.fact(fact.ref.id, { mode: 'pinned', rev: fact.ref.rev }).catch(quietAid),
        );
        // freezeCognition 只为已观测信念生成概率预测。拒绝仅凭时间衰减估出的 steady。
        const observed = retention.forecasts.filter(({ forecast: { method, estimate } }) =>
          method.id === 'cognition' && method.version === '6.1' && estimate.kind === 'probabilistic',
        );
        const forecasts = conceptForecastSignals(observed, links, ids);
        const mastery = projectBatchConceptMastery({ asOf, conceptIds: ids, attempts, incompleteConceptIds, forecasts });
        const candidates: MasteredBridgeCandidate[] = [];
        for (const { edgeId, edge, source, target } of pairs) {
          const state = mastery.get(source.id);
          const hit = latest.get(source.id);
          if (state?.status !== 'steady' || state.retrievability === null || state.independentCount < 2) continue;
          if (!hit || hit.outcome !== 'correct' || hit.evidenceKind === 'correction') continue;
          const [src, tgt, submission, question] = await Promise.all([
            read.fact(source.id, { mode: 'following' }).catch(quietAid),
            read.fact(target.id, { mode: 'following' }).catch(quietAid),
            read.fact(hit.submission.id, { mode: 'pinned', rev: hit.submission.rev }).catch(quietAid),
            read.fact(hit.questionId, { mode: 'pinned', rev: hit.questionRev }).catch(quietAid),
          ]);
          if (src?.ref.rev !== source.rev || tgt?.ref.rev !== target.rev || submission?.type !== hit.submission.type || !question) continue;
          const prompt = extractPassageBlocks(question).find(b => b.id === objVal(question.value).promptBlockId);
          if (!prompt) continue;
          const span = locateQuoteInBlocks([prompt], { start: 0, end: prompt.text.length, granularity: 'passage', occurrenceIndex: 0 });
          if (!span) continue;
          const ref = encodePassageRef(passagePayloadFromProjection(hit.questionId, hit.questionRev, span));
          if (!decodePassageRef(ref)) continue;
          candidates.push({
            edgeId, edgeKind: edge.kind, sharedSkeleton: edge.motifBridge?.sharedSkeleton ?? edge.scope,
            motifDisciplines: edge.motifBridge?.disciplines,
            sourceConceptId: source.id, sourceTitle: projectFact(src).title, sourceDiscipline: bridgeDiscipline(src),
            targetConceptId: target.id, targetTitle: projectFact(tgt).title, targetDiscipline: bridgeDiscipline(tgt),
            beliefState: 'observed', masteryStatus: state.status, masteredAt: hit.occurredAt, purpose: src.purpose,
            provenanceRef: { label: '回看原题', ref },
          });
        }
        return selectMasteredTransferBridge({ candidates, asOfIso: asOf });
      };
      const passage = (target: KnowledgeEndpoint, pinnedRef?: string) =>
        readAidPassage(tx, read, target.sourceUse.id, target.sourceUse.rev, target.blockId!, pinnedRef);
      const id = sourceId as FactId;
      const origin = await read.fact(id, { mode: 'following' });
      const concepts = new Map<FactId, string>();
      const ambientAnchors = new Map<FactId, AmbientEdge>();
      const pageTargets = new Set<FactId>();
      const blocks: ReadingBlock[] = [];
      let current: ReadingAidPassage | undefined;
      let introId: FactId | undefined;
      if (origin.type === classroomType) {
        if (selection || origin.ref.rev !== rev) return noReadingAids;
        const room = classroomFact(origin.value);
        if (room.status !== 'active' || !room.handout || room.handout.archivedSnapshot) return noReadingAids;
        for (const block of room.handout.blocks) {
          if (block.kind !== 'explanation' || block.status === 'skipped') continue;
          blocks.push({ id: block.id, text: [block.title, block.markdown].join('\n') });
          if (!block.conceptId || !ulidExact.test(block.conceptId)) continue;
          if (!introId && block.id !== blockId) return noReadingAids;
          introId ??= block.conceptId as FactId;
          pageTargets.add(block.conceptId as FactId);
        }
        if (!introId) return noReadingAids;
      } else {
        const wholePage = !selection && origin.type === textbookPageType && origin.ref.rev === rev;
        if (wholePage) {
          const page = textbookPageFrom(origin);
          await checkTextbookBasis(read, page.basis ?? []);
          if (!page.blocks.some(block => block.id === blockId)) return noReadingAids;
          for (const { id, body } of withoutSpoilerBlocks(orderedBlocks(page))) {
            if (body.kind !== 'text' && body.kind !== 'formula' && body.kind !== 'table') continue;
            blocks.push({ id, text: extractBlockSummaryText(body) });
          }
        }
        const anchors = await edges(
          alignmentKinds, 'either', [id],
          edge => {
            const chapter = edge.from.sourceUse.id === id ? edge.from : edge.to;
            const concept = otherEp(edge, id);
            if (chapter.sourceUse.rev !== rev || concept.kind !== 'concept' || concept.blockId) return false;
            return wholePage ? chapter.kind === 'chapter' : isAlignedBlock(chapter, concept) && chapter.blockId === blockId;
          },
          wholePage ? undefined : blockId,
        );
        if (!anchors.length) return noReadingAids;
        for (const anchor of anchors) {
          const { edge } = anchor;
          const target = otherEp(edge, id).sourceUse.id;
          pageTargets.add(target);
          if (otherEp(edge, target).blockId !== blockId) continue;
          concepts.set(target, edge.scope);
          if (strongAlignment(anchor)) ambientAnchors.set(target, anchor);
        }
        if (concepts.size) {
          const pin = selection?.mode === 'comparison' ? selection.refs[0] : undefined;
          current = await readAidPassage(tx, read, id, rev, blockId, pin);
          if (!current) concepts.clear();
        }
        if (!current && !wholePage) return noReadingAids;
      }
      const alignments = (ids: readonly FactId[], kinds: readonly string[] = alignmentKinds) =>
        edges(
          kinds,
          'either',
          ids,
          ({ kind, from, to }) =>
            (isAlignedBlock(from, to) && ids.includes(to.sourceUse.id)) ||
            (kind !== 'explains' && isAlignedBlock(to, from) && ids.includes(from.sourceUse.id)),
        );

      const aligned = current ? await alignments([...concepts.keys()]) : [];
      const materialAligned = current ? await edges(
        alignmentKinds, 'either', [...concepts.keys()],
        ({ kind, from, to }) =>
          (from.kind === 'source' && !from.blockId && to.kind === 'concept' && !to.blockId && concepts.has(to.sourceUse.id)) ||
          (kind !== 'explains' && to.kind === 'source' && !to.blockId && from.kind === 'concept' && !from.blockId &&
            concepts.has(from.sourceUse.id)),
      ) : [];
      const echoes = await ambientNotes(tx, read, origin, blockId, [...aligned, ...materialAligned], ambientAnchors);
      const ambientBacklinks = () => echoes.map(({ passage: _, ...summary }) => summary);
      const ambientDetail = () => {
        const match = echoes.find(item => item.ref === selection?.refs[0]);
        if (!match) return noReadingAids;
        const { passage, ...summary } = match;
        return { ...noReadingAids, ambientBacklinks: [summary], ambientPassage: passage };
      };
      if (selection?.mode === 'ambient' && (echoes.length === ambientLimit || echoes.some(e => e.ref === selection.refs[0]))) {
        return ambientDetail();
      }
      const candidate = selectReadingSource(
        (selection && selection.mode !== 'comparison' ? [] : aligned).flatMap(({ edge }) => {
          const concept = edge.from.kind === 'concept' ? edge.from : edge.to;
          const target = otherEp(edge, concept.sourceUse.id);
          const alignedHeading = concepts.get(concept.sourceUse.id);
          if (
            !alignedHeading ||
            (target.sourceUse.id === id && target.blockId === blockId) ||
            (pinnedOther &&
              (target.sourceUse.id !== pinnedOther.id || target.sourceUse.rev !== pinnedOther.rev || target.blockId !== pinnedOther.b))
          )
            return [];
          return [{
            conceptId: concept.sourceUse.id,
            target,
            key: epKey(target),
            heading: edge.scope,
            alignedHeading,
            material: { kind: target.kind === 'chapter' ? 'textbook' : 'learner_note' } as const,
          }];
        }),
      );
      const other = candidate && await passage(candidate.target, selection?.refs[1]).catch(quietAid);
      const diff = current && candidate && other &&
        compareReadingPassages(
          { conceptId: candidate.conceptId, quote: current.quote },
          { conceptId: candidate.conceptId, quote: other.quote },
        );
      const comparison = current && other && diff ? { ...diff, passages: [current, other] as const } : null;

      // 边轨仍按当前块选择。正文只在整页候选上做一次限额，滚动不改变锚点。
      const localRelations = new Map<FactId, number>();
      const relations = new Map<FactId, number>();
      const stepPaths = new Map<FactId, AmbientEdge[]>();
      for (const item of await edges(
        ['prereq_of', 'prerequisite'],
        'to',
        [...pageTargets],
        ({ from, to, verification }) =>
          Boolean(verification) && from.kind === 'concept' && to.kind === 'concept' &&
          !from.blockId && !to.blockId && pageTargets.has(to.sourceUse.id),
      )) {
        const { edge } = item;
        const source = edge.from.sourceUse.id;
        const anchor = ambientAnchors.get(edge.to.sourceUse.id);
        if (current && anchor && strongAlignment(item) && epKey(alignmentConcept(anchor)) === epKey(edge.to)) {
          stepPaths.set(source, [anchor, item]);
        }
        const weight = edge.weight ?? edge.confidence ?? 0;
        relations.set(source, Math.max(relations.get(source) ?? 0, weight));
        if (concepts.has(edge.to.sourceUse.id)) localRelations.set(source, Math.max(localRelations.get(source) ?? 0, weight));
      }
      const ids = [...relations.keys()];
      const bridgeTargets = introId ? [introId] : [...concepts.keys()];
      const masteredBridge = selection || !bridgeTargets.length ? null : await readBridge(bridgeTargets);
      const links = await targetLinksFor(ids);
      if (!links.length) {
        if (selection?.mode === 'ambient') return ambientDetail();
        if (selection?.mode === 'comparison') return { comparison, prerequisites: [], ambientBacklinks: ambientBacklinks() };
        return { comparison, prerequisites: [], masteredBridge, ambientBacklinks: ambientBacklinks() };
      }

      const { attempts, incompleteConceptIds } = await readConceptAttemptEvidence(tx, read, links, unavailableAid);
      const asOf = new Date().toISOString();
      await appendPrerequisiteSteps(tx, allowed, read, origin, blockId, echoes, attempts, stepPaths);
      if (selection?.mode === 'ambient') return ambientDetail();
      if (selection?.mode === 'comparison') return { comparison, prerequisites: [], ambientBacklinks: ambientBacklinks() };
      const mastery = projectBatchConceptMastery({ asOf, conceptIds: ids, attempts, incompleteConceptIds });
      const eligible = ids.filter(cid => mastery.get(cid)?.status === 'fragile' || mastery.get(cid)?.status === 'fading');
      if (!eligible.length) return { comparison, prerequisites: [], masteredBridge, ambientBacklinks: ambientBacklinks() };

      const explanations = Map.groupBy(await alignments(eligible, ['explains']), ({ edge }) => edge.to.sourceUse.id);
      const latest = latestReadingEvidence(attempts, new Set(eligible), asOf);
      // 找到两个不同的有效出处即已歧义，调用方不再展示单一解释。
      const openExplanations = async (links: readonly { edge: KnowledgeEdge }[]) => {
        const exact: ReadingAidPassage[] = [];
        for (const target of new Map(links.map(({ edge }) => [epKey(edge.from), edge.from])).values()) {
          const resolved = await passage(target).catch(quietAid);
          if (resolved) exact.push(resolved);
          if (exact.length > 1) break;
        }
        return exact;
      };
      const mistakes = blocks.length ? eligible.filter(cid => {
        const answer = latest.get(cid);
        return answer?.submission.type === workbookAttemptType && (answer.outcome === 'incorrect' || answer.outcome === 'partial');
      }) : [];
      const crystals = mistakes.length ? (await readMistakeCrystals(tx, allowed, mistakes)).crystals : [];
      const patches = [];
      for (const prereqId of eligible) {
        const answer = latest.get(prereqId);
        const links = explanations.get(prereqId);
        if (!answer?.itemId || !links) continue;
        const verified = await read.fact(answer.submission.id, { mode: 'pinned', rev: answer.submission.rev }).catch(quietAid);
        if (verified?.type !== answer.submission.type) continue;
        const concept = await read.fact(prereqId, { mode: 'following' }).catch(quietAid);
        if (concept?.type !== assetType) continue;
        const asset = tryOr(() => parseAsset(concept.value));
        if (asset?.kind !== 'concept' || asset.merged_into) continue;
        await checkTextbookBasis(read, asset.basis ?? []);
        const missed = answer.outcome === 'incorrect' || answer.outcome === 'partial';
        const stage = missed && answer.errorStage && ERROR_STAGE_META[answer.errorStage];
        let boundary = stage ? `上次在${stage.label}上失分，${stage.hint}` : undefined;
        const [match, ambiguous] = crystals.filter(({ value }) => value.conceptId === prereqId &&
          value.sourceRefs.some(ref => ref.id === verified.ref.id && ref.rev === verified.ref.rev &&
            ref.accessEpoch === verified.accessEpoch && ref.itemId === answer.itemId));
        if (match && !ambiguous) {
          const sources = await Promise.all(match.value.sourceRefs.map(ref => read.reopen({ ...ref, mode: 'pinned' }).catch(quietAid)));
          if (sources.every(source => source?.type === workbookAttemptType)) boundary = match.value.rule;
        }
        patches.push({
          prereqId,
          label: asset.title,
          aliases: asset.aliases,
          purpose: concept.purpose,
          purposePreset: objVal(concept.value).purposePreset,
          boundary,
          relation: relations.get(prereqId)!,
          state: 'observed' as const,
          status: mastery.get(prereqId)?.status === 'fragile' ? ('weak' as const) : ('shaky' as const),
          evidence: {
            id: answer.submission.id, rev: answer.submission.rev, itemId: answer.itemId,
            href: recordSourceHref(verified, { kind: 'whole' }),
          },
          explanations: await openExplanations(links),
        });
      }
      const prerequisites = selectReadingPrerequisites(patches.flatMap(patch => {
        const relation = localRelations.get(patch.prereqId);
        return relation === undefined ? [] : [{ ...patch, relation }];
      }));
      return {
        ...(blocks.length ? { preflight: projectReadingMicroPatches(blocks, patches) } : {}),
        comparison,
        masteredBridge,
        ambientBacklinks: ambientBacklinks(),
        prerequisites: selection?.mode === 'prerequisite'
          ? prerequisites.filter(i => i.explanation.ref === selection.refs[0])
          : prerequisites,
      };
    });
  } catch (error) {
    quietAid(error);
    return noReadingAids;
  }
}

function bad(msg: string, code?: string): never {
  throw new RequestError(400, msg, code);
}
const optStr = (v: unknown, max: number) =>
  v === undefined ? undefined : typeof v === 'string' && v.length <= max ? v : bad('引用参数无效。');
const optInt = (v: unknown, min: number, max: number) =>
  v === undefined ? undefined : safeInt(v, min, max) ? v : bad('引用坐标无效。');

export async function issueBusCitation(db: Db, input: Record<string, unknown>, own = false) {
  const rawId = trimmed(input.id);
  if (!ulidExact.test(rawId)) bad('引用对象标识无效。');
  const revInput = optInt(input.rev, 1, INT32_MAX);
  const g = input.granularity ?? 'passage';
  if (typeof g !== 'string' || !GRANULARITIES.has(g as PassageGranularity)) bad('引用粒度无效。');
  const request = {
    blockId: optStr(input.blockId, 128),
    start: optInt(input.start, 0, 2_000_000),
    end: optInt(input.end, 1, 2_000_000),
    page: optInt(input.page, 1, 10_000),
    occurrenceIndex: optInt(input.occurrenceIndex, 0, 10_000),
    quote: optStr(input.quote, 4000),
    granularity: g as PassageGranularity,
  };
  let issued;
  try {
    issued = await studioHost(db).snapshot(async tx => {
      const use = own ? 'storage' : 'teaching';
      const maySend = busRecipient(await listMemoryHolds(tx), use);
      const read = busFactReader(tx, use, maySend);
      const materialAnchor = own || input.intake === true;
      const source = materialAnchor
        ? await readMaterialPassage(tx, rawId as FactId, use, revInput as Revision | undefined, false, read)
        : undefined;
      if (source && request.page !== undefined && request.page > source.pages) return null;
      const fact = source
        ? source.fact
        : await read.fact(
            rawId as FactId,
            revInput === undefined ? { mode: 'following' } : { mode: 'pinned', rev: revInput as Revision },
          );
      if (source && !source.sources.every(maySend)) return null;
      if (!await isBusItemVisible(tx, source?.material ?? fact, maySend, use)) return null;
      if (!source && revInput !== undefined) {
        const current = await read.fact(fact.ref.id, { mode: 'following' });
        if (current.ref.rev !== fact.ref.rev && !await isBusItemVisible(tx, current, maySend, use)) return null;
        if (isBusSpoilerProtected(current.type, current.value) && !isBusSpoilerProtected(fact.type, fact.value)) return null;
      }
      const blocks = extractPassageBlocks(fact);
      const { start, end, quote } = request;
      if (materialAnchor && start !== undefined && (
        end === undefined || quote === undefined || !blocks.some(b => quoteAtOffsets(b.text, start, end) === quote)
      )) return null;
      let projection = locateQuoteInBlocks(blocks, request);
      if (isScanLikeWithoutCoordinates(fact) && (!projection || (projection.granularity === 'passage' && request.quote !== undefined))) {
        projection = locateQuoteInBlocks(blocks, {
          ...request, granularity: request.page !== undefined ? 'page' : 'document',
          quote: undefined, start: undefined, end: undefined,
        }) ?? projection;
      }
      if (!projection) return null;
      const payload = passagePayloadFromProjection(rawId as FactId, fact.ref.rev, projection);
      const ref = (own ? OWN_REF : materialAnchor ? INTAKE_REF : '') + encodePassageRef(payload);
      return {
        ref,
        href: own ? `/materials/saved/${rawId}?ownRef=${encodeURIComponent(ref)}` : `/api/bus/resolve?ref=${encodeURIComponent(ref)}`,
        id: rawId,
        rev: payload.rev,
        ...(source ? { materialRev: source.material.ref.rev } : {}),
        granularity: payload.g,
        degraded: projection.degraded,
        ...(projection.degradationReason ? { degradationReason: projection.degradationReason } : {}),
        anchor: anchorFromPayload(payload, projection),
        preview: projection.quote.replace(/\s+/g, ' ').trim().slice(0, 160),
      };
    });
  } catch (error) {
    if (isFactUnavailable(error)) {
      throw own
        ? new RequestError(404, '找不到可打开的原件。')
        : new RequestError(403, '这份材料当前设为「仅保存」或未开放学习使用，暂不可签发引文。', 'storage_only');
    }
    throw error;
  }
  if (issued === undefined) throw new RequestError(404, '找不到可引用的学习材料。', 'not_found');
  if (issued === null) throw new RequestError(422, '无法在材料固定版本中核对这段文字。', 'passage_unverified');
  return issued;
}

type SavedAnnotation = ReturnType<typeof annotationFact.schema.parse>;
type AnnotationRequest = {
  readonly annotationId: string | null; readonly ref: string;
  readonly kind: SavedAnnotation['kind']; readonly note: string | null; readonly deleted: boolean;
};
const annotationResponse = ({ basis: _basis, ...record }: SavedAnnotation) => ({ ...record, id: record.annotationId });
const annotationAnchor = (ref: string) => decodePassageRef(ref.replace(/^(?:own:|intake:)/, ''));
const annotationDigest = (input: AnnotationRequest) => endpointDigest(input as unknown as Json);

async function openAnnotations(db: Db, tx: DbTransaction, sourceId: FactId) {
  const read = storageRead(tx);
  const source = await read.fact(sourceId, { mode: 'following' });
  const send = studioHost(db).boundHandler([await studioModule('activity')], createStudioCommandHooks(), tx);
  const readAnchor = (ref: string, payload: PassageRefPayload) =>
    readAvailable(async () => {
      if (source.ref.id !== payload.id) return;
      if (source.type === materialType)
        return readMaterialAnchor(tx, payload, 'storage', !ref.startsWith(OWN_REF) && !ref.startsWith(INTAKE_REF));
      if (ref.startsWith(OWN_REF) || ref.startsWith(INTAKE_REF)) return;
      const fact = await readAtRev(read, source, payload.rev);
      const projection = projectionFromPayload(extractPassageBlocks(fact), payload);
      return projection ? { projection, sources: [source] } : undefined;
    });
  const identity = (reqId: string) => commandId(stableId(annotationCommand, sourceId, reqId));
  const lookup = async (id: string) => {
    const fact = await readAvailable(() => read.fact(id as FactId, { mode: 'following' }));
    return fact?.type === annotationFact.type ? { rev: fact.ref.rev, data: annotationFact.schema.parse(fact.value) } : undefined;
  };
  const basisFor = (sources: readonly FactSnapshot[]) => sources.map(f => ({ id: f.ref.id, rev: f.ref.rev, epoch: f.accessEpoch }));
  const commit = async (data: SavedAnnotation, expectedRev: Revision | null, input: AnnotationRequest) => {
    await send({
      id: identity(data.requestId), type: annotationCommand, purpose: 'storage',
      input: { data, expectedRev, digest: annotationDigest(input) },
    });
    return data;
  };

  const rows = (await listEffectRows(tx, {
    ownerKind: 'session', ownerIds: [ANNOTATION_OWNER, sourceId], label: ANNOTATION_LABEL, order: 'started_asc',
  })).filter(row => (objVal(row.result).sourceId ?? objVal(row.input).sourceId) === sourceId);
  const retracted = new Set<string>();
  for (const row of rows) {
    const legacy = (row.result ?? row.input) as Partial<Omit<SavedAnnotation, 'basis'>> | null;
    if (
      !legacy || typeof legacy.ref !== 'string' || typeof legacy.annotationId !== 'string' ||
      !ulidExact.test(legacy.annotationId) || typeof legacy.requestId !== 'string'
    )
      continue;
    const payload = annotationAnchor(legacy.ref);
    const anchor = payload && (await readAnchor(legacy.ref, payload));
    if (!anchor || !payload) continue;
    const prior = await lookup(legacy.annotationId);
    const record = tryOr(() => annotationFact.schema.parse({
      ...legacy, sourceId, rev: payload.rev,
      anchor: anchorFromPayload(payload, anchor.projection),
      basis: basisFor(anchor.sources),
    }));
    if (!record) continue;
    if (!retracted.has(record.annotationId) && !(await readRecordedCommand(tx, identity(record.requestId)))) {
      await commit(record, prior?.rev ?? null, {
        annotationId: prior ? record.annotationId : null, ref: record.ref, kind: record.kind,
        note: record.note ?? null, deleted: record.deleted === true,
      });
    }
    if (record.deleted) retracted.add(record.annotationId);
    await deleteSessionEffects(tx, { ownerId: row.ownerId, stepKey: row.stepKey, label: ANNOTATION_LABEL });
  }
  return {
    readAnchor, lookup, commit, basisFor,
    async replay(requestId: string, input: AnnotationRequest) {
      const recorded = await readRecordedCommand(tx, identity(requestId));
      if (!recorded) return;
      const sub = (recorded.input as { input: { digest: string; data: unknown } }).input;
      if (recorded.type !== annotationCommand || recorded.state !== 'done' || sub.digest !== annotationDigest(input))
        throw new RequestError(409, '标注内容和上次不同，请刷新后重试。', 'annotation_conflict');
      return annotationFact.schema.parse(sub.data);
    },
  };
}

const runAnnotationTx = <T>(db: Db, fn: (tx: DbTransaction) => Promise<T>) =>
  studioHost(db).lockedTx(fn).catch(error => {
    if (isFactUnavailable(error)) return { hidden: true as const, reason: 'revoked' as const, items: [] };
    if (isKernelErrorKind(error, 'already_exists') || isKernelErrorKind(error, 'revision_conflict'))
      throw new RequestError(409, '标注已有更新，请重新读取。', 'annotation_conflict');
    throw error;
  });

export async function saveBusAnnotation(db: Db, input: Record<string, unknown>) {
  const [sourceId, requestId, ref] = [
    trimmed(input.sourceId),
    typeof input.requestId === 'string' && REQUEST_ID_PATTERN.test(input.requestId) ? input.requestId : '',
    trimmed(input.ref),
  ];
  const payload = annotationAnchor(ref);
  const deleted = input.delete === true;
  const kind = input.kind ?? 'highlight';
  const annotationId = input.annotationId;
  const note = input.note === undefined
    ? ''
    : String(input.note ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 500).toWellFormed();
  if (!ulidExact.test(sourceId)) bad('标注来源标识无效。');
  if (!requestId) bad('这次操作无效，请重试。');
  if (!payload || payload.id !== sourceId) bad('标注引用句柄无效。');
  if (kind !== 'highlight' && kind !== 'note') bad('标注类型无效。');
  if (kind === 'note' && !deleted && !note) bad('笔记内容不能为空。');
  if (annotationId !== undefined && (typeof annotationId !== 'string' || !ulidExact.test(annotationId))) bad('标注标识无效。');
  const request: AnnotationRequest = { annotationId: annotationId ?? null, ref, kind, note: note || null, deleted };
  return runAnnotationTx(db, async tx => {
    const ann = await openAnnotations(db, tx, payload.id);
    const replayed = await ann.replay(requestId, request);
    if (replayed) return { ok: true, annotation: annotationResponse(replayed), replayed: true };
    const anchor = await ann.readAnchor(ref, payload);
    if (!anchor) throw new RequestError(422, '标注引用已无法在固定版本中核对。', 'passage_unverified');
    const prior = annotationId && (await ann.lookup(annotationId));
    if (annotationId && (!prior || prior.data.sourceId !== sourceId))
      throw new RequestError(404, '找不到要更正的标注。', 'annotation_not_found');
    const now = new Date().toISOString();
    const saved = await ann.commit(
      {
        annotationId: (annotationId ?? stableId('bus-annotation', sourceId, ref, requestId)) as FactId,
        requestId, sourceId: payload.id, ref, rev: payload.rev,
        anchor: citationInputObject({ ...anchorFromPayload(payload, anchor.projection) }),
        kind, ...(note ? { note } : {}), ...(deleted ? { deleted: true } : {}),
        createdAt: prior ? prior.data.createdAt : now, updatedAt: now, basis: ann.basisFor(anchor.sources),
      },
      prior ? prior.rev : null,
      request,
    );
    return { ok: true, annotation: annotationResponse(saved), replayed: false };
  });
}

export async function listBusAnnotations(db: Db, rawSourceId: string) {
  const sourceId = rawSourceId.trim();
  if (!ulidExact.test(sourceId)) return { ...HIDDEN_NOT_FOUND, items: [] };
  return runAnnotationTx(db, async tx => {
    const ann = await openAnnotations(db, tx, sourceId as FactId);
    const rows = await listLiveFactRows(tx, {
      types: [annotationFact.type], purpose: 'storage', jsonField: ['sourceId', sourceId], order: 'changed_desc',
    });
    const openAnchor = memoAsync(ann.readAnchor);
    const items = [];
    for (const { currentRev, purpose, data } of rows.toReversed()) {
      const record = annotationFact.schema.parse(data);
      const payload = !record.deleted && annotationAnchor(record.ref);
      if (!payload) continue;
      const resolved = await openAnchor(record.ref, payload);
      if (resolved) {
        const { quote, start, end, occurrenceIndex, page } = resolved.projection;
        const teaching = purpose.includes('teaching');
        items.push({ ...annotationResponse(record), factRev: currentRev, teaching, quote, start, end, occurrenceIndex, page });
      }
    }
    return { hidden: false as const, sourceId, items };
  });
}

export const createBusSurfaceRoutePack =
  (db: Db): RoutePack =>
  kit => {
    kit.get('/api/bus/query', (_p, { searchParams: sp }) => {
      const parsed = Number(sp.get('limit'));
      const kinds = (sp.get('kinds') ?? '').split(',').map(s => s.trim())
        .filter(validBusSelector);
      return queryBusSurface(db, sp.get('q') ?? '', Number.isInteger(parsed) && parsed >= 1 && parsed <= 80 ? parsed : 16, {
        ...(kinds.length ? { kinds } : {}), includeActions: sp.get('actions') !== '0',
      });
    });
    kit.get('/api/bus/resolve', async (_p, { searchParams: sp }) => {
      const ref = sp.get('ref');
      if (ref !== null) return resolveBusPassage(db, ref);
      const id = sp.get('id') ?? '';
      if (sp.get('view') !== 'recall') return resolveBusPreview(db, id);
      const rev = Number(sp.get('rev'));
      const epoch = sp.get('epoch') ?? '';
      if (!ulidExact.test(id) || !isInt32Revision(rev) || !/^\d{1,20}$/.test(epoch)) return HIDDEN_NOT_FOUND;
      const preview = await studioHost(db).snapshot(tx => readRecallPreview(tx, id as FactId, rev, epoch));
      return preview ? { hidden: false as const, ...preview } : HIDDEN_NOT_FOUND;
    });
    kit.get('/api/bus/reading-aids', async (_p, { searchParams: sp }) => {
      const mode = sp.get('mode');
      if (mode !== null && mode !== 'comparison' && mode !== 'prerequisite' && mode !== 'ambient') return noReadingAids;
      const selection = mode ? { mode, refs: sp.getAll('ref') } as const : undefined;
      const aids = await readReadingAids(db, sp.get('sourceId') ?? '', Number(sp.get('rev')), sp.get('blockId') ?? '', selection);
      return selection
        ? aids
        : {
            ...(aids.preflight ?? projectReadingMicroPatches([], [])),
            masteredBridge: aids.masteredBridge ?? null,
            ambientBacklinks: aids.ambientBacklinks,
            comparison: aids.comparison?.passages.map(({ ref }) => ref) ?? null,
            prerequisites: aids.prerequisites.map(({ prereqId, label, explanation }) => ({ prereqId, label, ref: explanation.ref })),
          };
    });
    kit.get('/api/bus/own-anchors', (_p, url) => resolveMaterialAnchor(db, url.searchParams.get('ref') ?? '', 'storage'));
    kit.post('/api/bus/own-anchors', input => issueBusCitation(db, input, true), 201);
    kit.post('/api/bus/citations/issue', input => issueBusCitation(db, input), 201);
    kit.post('/api/bus/annotations', input => saveBusAnnotation(db, input), 201);
    kit.get('/api/bus/annotations', (_p, url) => listBusAnnotations(db, url.searchParams.get('sourceId') ?? ''));
  };
