import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  canonicalJsonString, commandId, createBusScope, createCommandReadContext, deleteSessionEffects, FactNotFoundError,
  isFactUnavailable, isKernelErrorKind, listEffectRows, listFactIds, readAvailable, readCurrentFactValues,
  readRecordedCommand, snapshotFactReaders,
  type Db, type DbTransaction, type FactId, type FactSnapshot, type Json, type JsonObject, type ReadTransaction, type Revision,
} from '../../../kernel/src/host-api.ts';
import { readConceptAttemptEvidence } from '../../../modules/activity/concept-evidence.ts';
import annotationFact from '../../../modules/activity/facts/passage-annotation.ts';
import { sourceReference } from '../../../modules/activity/source-values.ts';
import { captureSourceType } from '../../../modules/capture/source.ts';
import { intakeDocument } from '../../../modules/capture/views/intake-document.ts';
import { selectReadingPrerequisites, type ReadingPrerequisite } from '../../../modules/content/views/reading-preflight.ts';
import {
  selectMasteredTransferBridge, type MasteredBridgeCandidate, type MasteredTransferBridge,
} from '../../../modules/content/views/mastered-transfer-bridge.ts';
import { compareReadingPassages, selectReadingSource, type ReadingDifference } from '../../../modules/content/views/source-reconciler.ts';
import { materialType } from '../../../modules/content/views/text-material.ts';
import {
  AssetBasisError, assetType, checkTextbookBasis, parseAsset, parseTextbookBasis, textbookPageFrom, textbookPageType,
} from '../../../modules/content/views/asset-contract.ts';
import { truncateSafeMath } from '../../../modules/content/views/question-structure.ts';
import {
  KnowledgeEdgeBasisError, knowledgeEdgeType, openKnowledgeWalkEdge, type KnowledgeEdge, type KnowledgeEndpoint,
} from '../../../modules/content/views/knowledge-edge.ts';
import type { QuestionConceptLink } from '../../../modules/content/views/knowledge-graph-overview.ts';
import { projectBatchConceptMastery } from '../../../modules/learner/knowledge-mastery.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { endpointDigest, RequestError } from '../core/endpoint-kit.ts';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { stableId, storageRead, studioHost, studioLearner, studioModule, teachingRead, ulidExact } from '../core/identity.ts';
import { isMaterialIntakePair, materialIntakeLink } from '../core/reading.ts';

type PassageGranularity = 'passage' | 'block' | 'page' | 'document';
type PassageRefPayload = {
  readonly v: 1; readonly id: FactId; readonly rev: Revision; readonly g: PassageGranularity;
  readonly b?: string; readonly s?: number; readonly e?: number; readonly p?: number; readonly occ?: number; readonly ch?: string;
};
type PassageTextBlock = { readonly id: string; readonly text: string; readonly page?: number | undefined };
type PassageProjection = {
  readonly granularity: PassageGranularity; readonly degraded: boolean; readonly degradationReason?: string;
  readonly blockId?: string; readonly page?: number; readonly start?: number; readonly end?: number;
  readonly occurrenceIndex?: number; readonly quote: string; readonly prefix: string; readonly suffix: string;
};
type PassageAnchor = Omit<PassageProjection, 'quote' | 'prefix' | 'suffix'> & { readonly quoteHash?: string };
type BusSurfaceKind = 'concept' | 'textbook' | 'classroom' | 'paper' | 'question' | 'material' | 'mistake' | 'note' | 'action';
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
  readonly masteredBridge?: MasteredTransferBridge | null;
};

const SPOILER_KEYS = new Set([
  'expected', 'gradingkey', 'rubric', 'solution', 'solutions', 'assessmentcontract', 'masterfirst30s', 'answer', 'answers',
  'referenceanswer', 'explanation', 'hints', 'hint', 'hintladder', 'workedexample', 'verification', 'tolerance', 'criteria',
  'keypoints', 'correct', 'iscorrect', 'canonicalanswer', 'modelanswer', 'gradingnotes',
]);
const SPOILER_BLOCK_IDS = new Set([
  'answer', 'solution', 'solutions', 'hints', 'hint', 'rubric', 'explanation', 'grading', 'worked_example',
]);
const ANNOTATION_OWNER = stableId('bus-passage-annotations-v1', studioLearner);
const ANNOTATION_LABEL = 'bus-passage-annotation';
const annotationCommand = 'activity.savePassageAnnotation';
const OWN_REF = 'own:';
const INTAKE_REF = 'intake:';
const HIDDEN_NOT_FOUND = { hidden: true, reason: 'not_found' } as const;
const BUS_KIND_FACT_TYPES: Record<Exclude<BusSurfaceKind, 'action'>, readonly string[]> = {
  material: ['activity.textMaterial'],
  textbook: ['content.textbookPage'],
  concept: ['content.asset'],
  question: ['content.asset', 'activity.workspaceEntry'],
  classroom: ['activity.classroom'],
  paper: ['activity.workbookPaper'],
  mistake: ['companion.mistakeCrystal'],
  note: ['activity.workspaceEntry'],
};
const BUS_FACT_TYPES = [...new Set(Object.values(BUS_KIND_FACT_TYPES).flat())];
const VALID_BUS_KINDS = new Set<BusSurfaceKind>([...(Object.keys(BUS_KIND_FACT_TYPES) as BusSurfaceKind[]), 'action']);
const FACT_TYPE_KIND: Record<string, BusSurfaceKind> = {
  'content.textbookPage': 'textbook',
  'content.asset': 'concept',
  'activity.classroom': 'classroom',
  'activity.workbookPaper': 'paper',
  'companion.mistakeCrystal': 'mistake',
};
const QUICK_ACTIONS: readonly (BusQueryItem & { readonly keywords: string })[] = (
  [
    ['action:listen-only', '今天只听不考', '切换到只听讲不测验模式', '/today?mode=roam', '只听 不考 listen roam'],
    ['action:capture', '发起拍照交入', '拍卷、讲义或笔记快速入库', '/intake', '拍照 交入 capture photo'],
    ['action:directive', '新建长期嘱托', '给学习同伴写一条长期规则', '/me/memory?new=directive', '嘱托 规则 directive'],
    ['action:textbooks', '活教材书架', '打开个人活教材', '/textbooks', '教材 textbook'],
    ['action:classrooms', '近期课堂', '进入开课或回看旧课堂', '/classroom', '课堂 classroom'],
    ['action:mistakes', '错题复盘', '按规律回看错题本', '/review', '错题 mistake review'],
    ['action:graph', '知识图谱', '查看概念、母题与方法网络', '/materials?tab=graph', '图谱 graph 概念'],
  ] as const
).map(([id, title, subtitle, href, keywords]) => ({ id, kind: 'action', title, subtitle, href, score: 1, keywords }));
const KIND_HREF: Partial<Record<BusSurfaceKind, (enc: string) => string>> = {
  textbook: e => `/textbooks/page#textbook=${e}`,
  classroom: e => `/classroom/${e}`,
  paper: e => `/papers/${e}`,
  mistake: e => `/review?focus=${e}`,
  note: e => `/materials/records/${e}`,
  material: e => `/materials/saved/${e}`,
};
const objVal = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown, max = 140) => (typeof v === 'string' ? truncateSafeMath(v, max) : '');

const SCAN_DEGRADATION = '扫描原件暂无可核对段落坐标，已按页定位。';
const DOC_DEGRADATION = '原件暂无可核对文字坐标，已按整篇定位。';
const GRANULARITIES = new Set<PassageGranularity>(['passage', 'block', 'page', 'document']);
const REF_INT_BOUNDS = [['s', 0, 2_000_000], ['e', 1, 2_000_000], ['p', 0, 10_000], ['occ', 0, 10_000]] as const;
const secretFallback = createHash('sha256').update('mangekyo-passage-citation-v1').update(String(studioLearner)).digest();
const secretKey = () => process.env.MANGEKYO_CITATION_SECRET?.trim() || secretFallback;
const digest8 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 8);
const safeInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const cleanKey = (v: unknown, max = 128) => (typeof v === 'string' && v.trim() && v.length <= max && !v.includes('\u0000') ? v : undefined);
const toList = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const joinBlocks = (blocks: readonly PassageTextBlock[]) => blocks.map(i => i.text).join('\n\n');
const degradationReason = (g: PassageGranularity) =>
  g === 'page' ? SCAN_DEGRADATION : g === 'document' ? DOC_DEGRADATION : undefined;
const quoteDigest = (p: Pick<PassageProjection, 'prefix' | 'quote' | 'suffix'>) => digest8(`${p.prefix}|${p.quote}|${p.suffix}`);
const signature = (payload: PassageRefPayload): string =>
  createHmac('sha256', secretKey()).update(canonicalJsonString(payload)).digest('base64url').slice(0, 16);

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
  const [left, right] = [Buffer.from(match[2]!), Buffer.from(signature(payload as PassageRefPayload))];
  return left.length === right.length && timingSafeEqual(left, right) ? (payload as PassageRefPayload) : undefined;
}

function mapRawBlocks(entries: readonly unknown[], knownOnly: boolean): PassageTextBlock[] {
  return entries.flatMap((entry, index) => {
    const row = objVal(entry);
    const body = objVal(row.body);
    const text = knownOnly && body.status !== 'known'
      ? ''
      : typeof body.text === 'string'
        ? body.text
        : typeof body.latex === 'string'
          ? body.latex
          : '';
    if (!text.trim()) return [];
    const pageRaw = body.page ?? objVal(body.crop_ref).page;
    return [{ id: cleanKey(row.id) ?? `block-${index + 1}`, text, ...(safeInt(pageRaw, 1, 10_000) ? { page: pageRaw } : {}) }];
  });
}

export function extractPassageBlocks(fact: FactSnapshot): readonly PassageTextBlock[] {
  const value = objVal(fact.value);
  const blocks = mapRawBlocks(toList(value.blocks), false);
  if (blocks.length) return blocks;
  const unitBlocks = mapRawBlocks(toList(objVal(value.unit).blocks), true);
  if (unitBlocks.length) return unitBlocks;
  const direct = typeof value.text === 'string' ? value.text : '';
  return direct.trim() ? [{ id: 'text', text: direct }] : [];
}

function allOccurrences(text: string, quote: string) {
  const positions: number[] = [];
  for (let at = text.indexOf(quote); at >= 0 && positions.length < 10_000; at = text.indexOf(quote, at + Math.max(1, quote.length))) {
    positions.push(at);
  }
  return positions;
}

const selectBlocks = (blocks: readonly PassageTextBlock[], blockId?: string, page?: number) =>
  blockId
    ? blocks.filter(b => b.id === blockId)
    : page !== undefined && blocks.some(b => b.page !== undefined)
      ? blocks.filter(b => b.page === page)
      : blocks;

const locatedSpan = (
  block: PassageTextBlock,
  start: number,
  end: number,
  granularity: PassageGranularity,
  occ?: number,
): PassageProjection => {
  const quote = block.text.slice(start, end);
  const reason = degradationReason(granularity);
  return {
    granularity,
    degraded: granularity !== 'passage',
    ...(reason ? { degradationReason: reason } : {}),
    blockId: block.id,
    ...(block.page === undefined ? {} : { page: block.page }),
    start,
    end,
    occurrenceIndex: Math.max(0, occ ?? allOccurrences(block.text, quote).indexOf(start)),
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
  blocks: readonly PassageTextBlock[],
  input: {
    readonly blockId?: string | undefined; readonly start?: number | undefined; readonly end?: number | undefined;
    readonly page?: number | undefined; readonly occurrenceIndex?: number | undefined;
    readonly quote?: string | undefined; readonly granularity?: PassageGranularity | undefined;
  },
): PassageProjection | undefined {
  const granularity = input.granularity ?? 'passage';
  const selected = selectBlocks(blocks, input.blockId, input.page);
  const exactOffsets = safeInt(input.start, 0, 2_000_000) && safeInt(input.end, 1, 2_000_000) && input.end > input.start;
  for (const block of selected) {
    if (exactOffsets && input.start! < block.text.length && input.end! <= block.text.length) {
      const quote = block.text.slice(input.start!, input.end!);
      if (input.quote !== undefined && input.quote !== quote) continue;
      return locatedSpan(block, input.start!, input.end!, granularity, input.occurrenceIndex);
    }
    if (typeof input.quote === 'string' && input.quote.length > 0 && input.quote.length <= 4000) {
      const occurrences = allOccurrences(block.text, input.quote);
      const occ = input.occurrenceIndex ?? (occurrences.length === 1 ? 0 : -1);
      if (occ >= 0 && occurrences[occ] !== undefined) {
        return locatedSpan(block, occurrences[occ]!, occurrences[occ]! + input.quote.length, granularity, occ);
      }
    }
  }
  if (!exactOffsets && typeof input.quote !== 'string' && input.blockId && selected[0] && granularity === 'block') {
    return locatedSpan(selected[0], 0, selected[0].text.length, 'block', 0);
  }
  if (granularity === 'passage' && (typeof input.quote === 'string' || exactOffsets)) return undefined;
  const page = input.page ?? selected.find(item => item.page !== undefined)?.page;
  if (page !== undefined) {
    const pageText = joinBlocks(selected.filter(i => i.page === page || i.page === undefined)) || joinBlocks(selected);
    return degradedProjection('page', pageText, { ...(input.blockId ? { blockId: input.blockId } : {}), page });
  }
  const docText = joinBlocks(blocks);
  return docText.trim() ? degradedProjection('document', docText) : undefined;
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
  const selected = selectBlocks(blocks, payload.b, payload.p);
  let projection: PassageProjection | undefined;
  if (payload.g === 'passage' && payload.s !== undefined && payload.e !== undefined) {
    const block = selected[0];
    if (!block || payload.s >= block.text.length || payload.e > block.text.length || payload.e <= payload.s) return undefined;
    projection = locatedSpan(block, payload.s, payload.e, 'passage', payload.occ);
  } else if (payload.g === 'block' && payload.b && selected[0]) {
    projection = locatedSpan(selected[0], 0, selected[0].text.length, 'block', 0);
  } else if (payload.g === 'page' && payload.p !== undefined) {
    projection = degradedProjection('page', joinBlocks(selected), { ...(payload.b ? { blockId: payload.b } : {}), page: payload.p });
  } else if (payload.g === 'document') {
    const docText = joinBlocks(blocks);
    if (docText.trim()) projection = degradedProjection('document', docText);
  }
  return projection && (!payload.ch || quoteDigest(projection) === payload.ch) ? projection : undefined;
}

function exactReadingPassage(blocks: readonly PassageTextBlock[], payload: PassageRefPayload) {
  if (
    payload.g !== 'passage' || !payload.b || !payload.ch ||
    payload.s === undefined || payload.e === undefined || payload.occ === undefined
  )
    return;
  const matches = blocks.filter(b => b.id === payload.b);
  const block = matches[0];
  if (!block || matches.length !== 1 || block.page !== payload.p) return;
  const projection = projectionFromPayload(matches, payload);
  return projection && allOccurrences(block.text, projection.quote)[payload.occ] === payload.s ? projection : undefined;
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

export function stripSpoilerFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter(i => typeof objVal(i).id !== 'string' || !SPOILER_BLOCK_IDS.has((objVal(i).id as string).toLowerCase()))
      .map(stripSpoilerFields) as T;
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([k]) => !SPOILER_KEYS.has(k.toLowerCase().replace(/_/g, '')))
      .map(([k, v]) => [k, stripSpoilerFields(v)]),
  ) as T;
}

function projectFact(fact: FactSnapshot) {
  const raw = objVal(fact.value);
  const id = fact.ref.id;
  const isEntry = fact.type === 'activity.workspaceEntry';
  const isQuestion = (fact.type === assetType || isEntry) && raw.kind === 'question';
  const kind: BusSurfaceKind = isQuestion
    ? 'question'
    : fact.type === assetType && raw.kind === 'textbook'
      ? 'textbook'
      : fact.type === assetType && raw.kind === 'capture'
        ? 'material'
        : isEntry ? 'note' : (FACT_TYPE_KIND[fact.type] ?? 'material');
  const spoilerProtected = isQuestion || kind === 'paper';
  const promptBlockId = typeof raw.promptBlockId === 'string' ? raw.promptBlockId : 'prompt';
  const prompt = spoilerProtected
    ? str(raw.prompt, 400) ||
      (toList(raw.blocks).map(objVal).filter(b => b.id === promptBlockId || b.id === 'prompt')
        .map(b => str(objVal(b.body).text ?? objVal(b.body).latex, 400)).find(Boolean) ?? '')
    : '';
  const safe = spoilerProtected
    ? Object.fromEntries([
        ...(typeof raw.kind === 'string' ? [['kind', raw.kind]] : []),
        ...(['title', 'topic', 'summary'] as const).map(k => [k, str(raw[k])] as const).filter(([, v]) => Boolean(v)),
        ...(prompt ? [['prompt', prompt]] : []),
      ])
    : stripSpoilerFields(raw);
  const title = str(safe.title) || str(safe.topic) || str(safe.prompt) || str(safe.name) || str(safe.label) || kind;
  const summary =
    str(safe.summary) || str(safe.prompt) || str(safe.excerpt) || str(safe.body) || str(safe.content) || str(safe.note) || title;
  const href = (KIND_HREF[kind] ?? (e => `/materials?tab=graph&focus=${e}`))(encodeURIComponent(id));
  const recordKind: 'page' | undefined = kind === 'textbook' || (isEntry && raw.kind !== 'question') ? 'page' : undefined;
  return {
    id, kind, rev: fact.ref.rev, ...(recordKind ? { recordKind } : {}),
    title, subtitle: summary, summary, href, spoilerProtected, payload: safe,
    factType: fact.type, archived: raw.archived === true,
    merged: fact.type === assetType && Boolean(raw.merged_into), basis: raw.basis,
  };
}

async function isBusItemVisible(tx: ReadTransaction, item: ReturnType<typeof projectFact>): Promise<boolean> {
  if (item.archived || item.merged) return false;
  if (item.factType === assetType && item.kind === 'textbook') return false;
  if (item.factType === textbookPageType && item.basis !== undefined) {
    try {
      await checkTextbookBasis(storageRead(tx), parseTextbookBasis(item.basis));
    } catch (error) {
      if (error instanceof AssetBasisError || isFactUnavailable(error) || error instanceof Error) return false;
      throw error;
    }
  }
  return true;
}

const busActor = {
  purpose: 'teaching',
  maySend: () => true,
  actor: 'learner' as const,
  defaultPreset: 'preview' as const,
  presets: new Map([['preview' as const, projectFact]]),
};
const mapWitnesses = (res: { witnesses: readonly BusWitness[]; expandedWitnesses?: readonly BusWitness[] }) =>
  [...res.witnesses, ...(res.expandedWitnesses ?? [])].map(({ id, type, rev }) => ({ id, type, rev }));
const passageResult = (ref: string, payload: PassageRefPayload, proj: PassageProjection, latestRev: number): BusPassage => {
  const { quoteHash: _ch, ...anchor } = anchorFromPayload(payload, proj);
  return { ref, ...anchor, quote: proj.quote, prefix: proj.prefix, suffix: proj.suffix, staleRevision: latestRev > payload.rev, latestRev };
};
const previewFrom = (
  item: ReturnType<typeof projectFact>,
  witnesses: readonly BusWitness[],
  extra?: { rev?: number; pinnedRev?: number; passage?: BusPassage },
): BusPreviewResponse => ({
  hidden: false, id: item.id, kind: item.kind, rev: extra?.rev ?? item.rev,
  ...(extra?.pinnedRev !== undefined ? { pinnedRev: extra.pinnedRev } : {}),
  title: item.title, summary: item.summary, href: item.href, spoilerProtected: item.spoilerProtected,
  witnesses, payload: stripSpoilerFields(item.payload), ...(extra?.passage ? { passage: extra.passage } : {}),
});
const withHidden = async (reason: 'revoked' | 'not_found', run: () => Promise<BusPreviewResponse>): Promise<BusPreviewResponse> => {
  try {
    return await run();
  } catch (error) {
    if (isFactUnavailable(error)) return { hidden: true, reason };
    throw error;
  }
};

export function rankBusItems(items: readonly BusQueryItem[], rawQuery: string, limit = 16): BusQueryItem[] {
  const needle = rawQuery.trim().toLowerCase();
  return items
    .map(item => {
      const t = item.title.toLowerCase();
      const boost = !needle ? 0
        : t === needle ? 10
        : t.startsWith(needle) ? 6
        : t.includes(needle) ? 3
        : item.subtitle.toLowerCase().includes(needle) ? 1
        : item.kind === 'action' ? 2 : -1;
      return { item: { ...item, score: item.score + boost }, boost };
    })
    .filter(e => !needle || e.boost >= 0 || e.item.score > 1)
    .sort((a, b) => b.item.score - a.item.score || a.item.title.localeCompare(b.item.title))
    .slice(0, limit)
    .map(e => e.item);
}

export async function queryBusSurface(
  db: Db,
  rawQuery: string,
  limit = 16,
  options?: { kinds?: readonly BusSurfaceKind[] | undefined; includeActions?: boolean | undefined },
) {
  const q = rawQuery.trim().slice(0, 120);
  const needle = q.toLowerCase();
  const allowed = options?.kinds?.length ? new Set(options.kinds) : null;
  const actions: BusQueryItem[] = options?.includeActions !== false && (!allowed || allowed.has('action'))
    ? QUICK_ACTIONS.filter(a => !needle || `${a.title} ${a.subtitle} ${a.keywords}`.toLowerCase().includes(needle)).map(
        ({ keywords: _k, ...item }) => item,
      )
    : [];
  const types = allowed ? [...new Set([...allowed].flatMap(k => (k === 'action' ? [] : BUS_KIND_FACT_TYPES[k])))] : BUS_FACT_TYPES;
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 16));
  const visible = types.length
    ? await studioHost(db).snapshot(async tx => {
        const res = await createBusScope(tx, busActor).query({
          types,
          ...(q ? { textQuery: q } : {}),
          limit: Math.min(100, Math.max(safeLimit * 3, 48)),
        });
        const kept: ReturnType<typeof projectFact>[] = [];
        for (const p of res.items) {
          if ((!allowed || allowed.has(p.kind)) && (await isBusItemVisible(tx, p))) kept.push(p);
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
  if (!ulidExact.test(id)) return HIDDEN_NOT_FOUND;
  return withHidden('revoked', () =>
    studioHost(db).snapshot(async tx => {
      const res = await createBusScope(tx, busActor).resolve([{ id: id as FactId, mode: 'following' }], 'preview', { expandEdges: { hops: 1 } });
      const item = res.items[0];
      return item && (await isBusItemVisible(tx, item)) ? previewFrom(item, mapWitnesses(res)) : HIDDEN_NOT_FOUND;
    }),
  );
}

async function readMaterialPassage(tx: ReadTransaction, id: FactId, use: 'storage' | 'teaching', rev?: Revision, legacy = false) {
  const read = createCommandReadContext(tx, use);
  const material = await read.fact(id, { mode: 'following' });
  if (material.type !== materialType) throw new FactNotFoundError(id);
  const link = await materialIntakeLink(tx, id);
  if (!link) return { material, fact: await readAtRev(read, material, rev), latestRev: material.ref.rev, pages: 0, sources: [material] };
  if (!link.matches) throw new FactNotFoundError(id);
  const current = await read.fact(link.id, { mode: 'following' });
  if (use === 'teaching' && intakeDocument(current.value).purposePreset === 'save_only') throw new FactNotFoundError(id);
  if (legacy) {
    return { material, fact: await readAtRev(read, material, rev), latestRev: material.ref.rev, pages: 0, sources: [material, current] };
  }
  const docSnap = await readAtRev(read, current, rev);
  if (!isMaterialIntakePair(id, docSnap)) throw new FactNotFoundError(id);
  const doc = intakeDocument(docSnap.value);
  const pages = doc.originals?.length ?? doc.extraction.pages
    ?? (doc.original.mediaType.startsWith('image/') || doc.original.mediaType === 'application/pdf' ? 1 : 0);
  return {
    material, latestRev: current.ref.rev, pages, sources: [material, current],
    fact: { ...docSnap, value: { text: doc.extraction.text } },
  };
}

async function readMaterialAnchor(tx: ReadTransaction, payload: PassageRefPayload, use: 'storage' | 'teaching', legacy = false) {
  const { fact, latestRev, pages, material, sources } = await readMaterialPassage(tx, payload.id, use, payload.rev, legacy);
  const projection = payload.p !== undefined && payload.p > pages ? undefined : projectionFromPayload(extractPassageBlocks(fact), payload);
  return projection && { payload, projection, latestRev, material, sources };
}

async function resolveMaterialAnchor(db: Db, ref: string, use: 'storage' | 'teaching'): Promise<BusPreviewResponse> {
  const prefix = use === 'storage' ? OWN_REF : INTAKE_REF;
  const payload = ref.startsWith(prefix) ? decodePassageRef(ref.slice(prefix.length)) : undefined;
  if (!payload) return HIDDEN_NOT_FOUND;
  return withHidden('not_found', async () => {
    const resolved = await studioHost(db).snapshot(tx => readMaterialAnchor(tx, payload, use));
    return resolved
      ? previewFrom(projectFact(resolved.material), [], {
          rev: resolved.latestRev,
          pinnedRev: payload.rev,
          passage: passageResult(ref, payload, resolved.projection, resolved.latestRev),
        })
      : HIDDEN_NOT_FOUND;
  });
}

export async function resolveBusPassage(db: Db, handle: string): Promise<BusPreviewResponse> {
  if (handle.startsWith(INTAKE_REF)) return resolveMaterialAnchor(db, handle, 'teaching');
  const payload = decodePassageRef(handle);
  if (!payload) return HIDDEN_NOT_FOUND;
  return withHidden('revoked', () =>
    studioHost(db).snapshot(async tx => {
      const res = await createBusScope(tx, busActor).resolve([{ id: payload.id, mode: 'pinned', rev: payload.rev }], 'preview', {
        expandEdges: { hops: 1 },
      });
      if (!res.items[0]) return HIDDEN_NOT_FOUND;
      const read = teachingRead(tx);
      const fact = await read.fact(payload.id, { mode: 'pinned', rev: payload.rev });
      if (fact.type === materialType) await readMaterialPassage(tx, payload.id, 'teaching', payload.rev, true);
      const projection = projectionFromPayload(extractPassageBlocks(fact), payload);
      if (!projection) return HIDDEN_NOT_FOUND;
      const latestRev = (await readAvailable(() => read.fact(payload.id, { mode: 'following' })))?.ref.rev ?? payload.rev;
      return previewFrom({ ...res.items[0], rev: payload.rev }, mapWitnesses(res), {
        rev: latestRev,
        pinnedRev: payload.rev,
        passage: passageResult(handle, payload, projection, latestRev),
      });
    }),
  );
}

const noReadingAids: ReadingAids = { comparison: null, prerequisites: [], masteredBridge: null };
const alignmentKinds = ['explains', 'maps_to_chapter'] as const;
const unavailableAid = (e: unknown) => isFactUnavailable(e) || e instanceof KnowledgeEdgeBasisError || e instanceof AssetBasisError;
const quietAid = (e: unknown) => {
  if (!unavailableAid(e)) throw e;
};
const epKey = ({ sourceUse, blockId }: KnowledgeEndpoint) => JSON.stringify([sourceUse.id, sourceUse.rev, blockId]);
const otherEp = (edge: KnowledgeEdge, id: FactId) => (edge.from.sourceUse.id === id ? edge.to : edge.from);
const isAlignedBlock = (ch: KnowledgeEndpoint, co: KnowledgeEndpoint) =>
  (ch.kind === 'chapter' || ch.kind === 'source') && Boolean(ch.blockId) && co.kind === 'concept' && co.blockId === undefined;

export async function readReadingAids(
  db: Db,
  sourceId: string,
  rev: number,
  blockId: string,
  selection?: { mode: 'comparison' | 'prerequisite'; refs: readonly string[] },
): Promise<ReadingAids> {
  const pinnedOther = selection?.mode === 'comparison' ? decodePassageRef(selection.refs[1] ?? '') : undefined;
  if (
    !ulidExact.test(sourceId) || !safeInt(rev, 1, 2147483647) || !blockId || blockId.length > 128 ||
    (selection && selection.refs.length !== (selection.mode === 'comparison' ? 2 : 1)) ||
    (selection?.mode === 'comparison' && !pinnedOther)
  )
    return noReadingAids;
  try {
    return await studioHost(db).snapshot(async tx => {
      const authorized = createExternalSourceReader(tx, { purpose: 'teaching', base: snapshotFactReaders(tx)('teaching', () => true) });
      const read = {
        ...authorized,
        async fact<Value = Json>(...args: Parameters<typeof authorized.fact>) {
          const fact = await authorized.fact<Value>(...args);
          if (['save_only', 'turn_only', 'ephemeral_24h'].includes(String(objVal(fact.value).purposePreset)) || objVal(fact.value).archived === true)
            throw new FactNotFoundError(fact.ref.id);
          return fact;
        },
      };
      let allEdges: Promise<readonly { id: FactId; value: Record<string, unknown> }[]> | undefined;
      const edges = async (
        kinds: readonly string[],
        endpoint: 'from' | 'to' | 'either',
        ids: readonly FactId[],
        acceptEdge: (edge: KnowledgeEdge) => boolean,
        block?: string,
      ) => {
        const wanted = new Set<string>(ids);
        const hits = (v: Record<string, unknown>, s: 'from' | 'to') =>
          typeof objVal(objVal(v[s]).sourceUse).id === 'string' &&
          wanted.has(objVal(objVal(v[s]).sourceUse).id as string) &&
          (block === undefined || objVal(v[s]).blockId === block);
        const list = await (allEdges ??= (async () => {
          const edgeIds = await listFactIds(tx, { types: [knowledgeEdgeType], purpose: 'teaching', order: 'id' });
          const byId = new Map((await readCurrentFactValues(tx, edgeIds)).map(r => [r.id, objVal(r.value)]));
          return edgeIds.map(id => ({ id, value: byId.get(id) ?? {} }));
        })());
        const matched = list.filter(({ value }) =>
          typeof value.kind === 'string' && kinds.includes(value.kind) &&
          (endpoint === 'either' ? hits(value, 'from') || hits(value, 'to') : hits(value, endpoint)),
        ).slice(0, 129);
        if (matched.length > 128) return [];
        await read.preloadFollowing(matched.map(r => r.id));
        const opened = await Promise.all(
          matched.map(({ id }) =>
            openKnowledgeWalkEdge({ learner: tx.learner, read }, id, { mode: 'pinned', acceptEdge, classifyMalformed: true }).catch(quietAid),
          ),
        );
        return opened.flatMap(item => (item ? [{ fact: item.fact, edge: item.original }] : []));
      };
      const passage = async (id: FactId, targetRev: Revision, bId: string, pinnedRef?: string) => {
        const current = await read.fact(id, { mode: 'following' });
        const fact = await readAtRev(read, current, targetRev);
        if (fact.type === textbookPageType) await checkTextbookBasis(read, textbookPageFrom(fact).basis ?? []);
        else if (fact.type === assetType) {
          const asset = parseAsset(fact.value);
          if (asset.kind !== 'textbook' && asset.kind !== 'capture') return;
          await checkTextbookBasis(read, asset.basis ?? []);
        } else if (fact.type === materialType) {
          const mp = await readMaterialPassage(tx, id, 'teaching', targetRev, true);
          if (mp.sources.some(s => objVal(s.value).purposePreset === 'turn_only')) return;
        } else if (fact.type !== captureSourceType) return;
        if (SPOILER_BLOCK_IDS.has(bId.toLowerCase()) || isScanLikeWithoutCoordinates(fact)) return;
        const blocks = extractPassageBlocks(fact);
        const block = blocks.find(r => r.id === bId);
        const located = block && block.text.length <= 4000
          ? locateQuoteInBlocks(blocks, { blockId: bId, start: 0, end: block.text.length })
          : undefined;
        const ref = located ? encodePassageRef(passagePayloadFromProjection(id, targetRev, located)) : undefined;
        const payload = ref && (!pinnedRef || ref === pinnedRef) ? decodePassageRef(ref) : undefined;
        const verified = payload && exactReadingPassage(blocks, payload);
        if (!ref || !verified) return;
        const href = fact.type === textbookPageType
          ? '/textbooks/page#' + new URLSearchParams({ textbook: fact.ref.id, rev: String(fact.ref.rev), block: bId })
          : fact.type === materialType
            ? `/materials/saved/${encodeURIComponent(fact.ref.id)}?ref=${encodeURIComponent(ref)}`
            : recordSourceHref(fact, { kind: 'block', blockId: bId });
        return { ref, rev: targetRev, latestRev: current.ref.rev, title: projectFact(fact).title, quote: verified.quote, href };
      };

      const id = sourceId as FactId;
      const anchors = await edges(
        alignmentKinds,
        'either',
        [id],
        ({ from, to }) =>
          [[from, to], [to, from]].some(
            ([a, b]) => a && b && isAlignedBlock(a, b) && a.sourceUse.id === id && a.sourceUse.rev === rev && a.blockId === blockId,
          ),
        blockId,
      );
      const current = anchors.length
        ? await passage(id, rev as Revision, blockId, selection?.mode === 'comparison' ? selection.refs[0] : undefined)
        : undefined;
      if (!current) return noReadingAids;
      const concepts = new Map(anchors.map(({ edge }) => [otherEp(edge, id).sourceUse.id, edge.scope]));
      const alignments = (ids: readonly FactId[], kinds: readonly string[] = alignmentKinds) =>
        edges(
          kinds,
          'either',
          ids,
          ({ kind, from, to }) =>
            (isAlignedBlock(from, to) && ids.includes(to.sourceUse.id)) ||
            (kind !== 'explains' && isAlignedBlock(to, from) && ids.includes(from.sourceUse.id)),
        );

      const candidate = selectReadingSource(
        (selection?.mode === 'prerequisite' ? [] : await alignments([...concepts.keys()])).flatMap(({ edge }) => {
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
      const other = candidate &&
        (await passage(candidate.target.sourceUse.id, candidate.target.sourceUse.rev, candidate.target.blockId!, selection?.refs[1]).catch(
          quietAid,
        ));
      const diff = candidate && other &&
        compareReadingPassages(
          { conceptId: candidate.conceptId, quote: current.quote },
          { conceptId: candidate.conceptId, quote: other.quote },
        );
      const comparison = other && diff ? { ...diff, passages: [current, other] as const } : null;
      if (selection?.mode === 'comparison') return { comparison, prerequisites: [] };

      const asOf = new Date().toISOString();
      const targetLinksFor = async (conceptIds: readonly FactId[]): Promise<QuestionConceptLink[]> =>
        conceptIds.length
          ? (await edges(['targets_concept'], 'to', conceptIds, ({ from, to }) =>
              from.kind === 'question' && to.kind === 'concept' && conceptIds.includes(to.sourceUse.id),
            )).map(({ fact, edge: { from, to } }) => ({
              conceptId: to.sourceUse.id, questionId: from.sourceUse.id, questionRev: from.sourceUse.rev,
              edgeRef: { ...fact.ref, type: fact.type },
            }))
          : [];
      const readBridge = async (): Promise<MasteredTransferBridge | null> => {
        if (selection) return null;
        const bridgeEdges = await edges(
          ['shares_motif', 'related_to', 'contrasts_with'], 'either', [...concepts.keys()],
          ({ from, to, verification }) =>
            Boolean(verification) && from.kind === 'concept' && to.kind === 'concept' && !from.blockId && !to.blockId,
        );
        const pairs = bridgeEdges.flatMap(({ fact, edge }) => {
          const tgtId = concepts.has(edge.to.sourceUse.id) ? edge.to.sourceUse.id : edge.from.sourceUse.id;
          const srcId = tgtId === edge.to.sourceUse.id ? edge.from.sourceUse.id : edge.to.sourceUse.id;
          return srcId !== tgtId ? [{ fact, edge, srcId, tgtId }] : [];
        });
        const srcIds = [...new Set(pairs.map(p => p.srcId))];
        const qLinks = await targetLinksFor(srcIds);
        if (!qLinks.length) return null;
        const ev = await readConceptAttemptEvidence(tx, read, qLinks, unavailableAid);
        const srcMastery = projectBatchConceptMastery({ asOf, conceptIds: srcIds, attempts: ev.attempts, incompleteConceptIds: ev.incompleteConceptIds });
        const candidates: MasteredBridgeCandidate[] = [];
        for (const { fact, edge, srcId, tgtId } of pairs) {
          if (srcMastery.get(srcId)?.status !== 'steady') continue;
          const hit = ev.attempts
            .filter(r => r.conceptId === srcId && r.exposure === 'independent' && r.outcome === 'correct' && r.occurredAt <= asOf)
            .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
          if (!hit) continue;
          const [srcFact, tgtFact, subFact] = await Promise.all([
            read.fact(srcId, { mode: 'following' }).catch(quietAid),
            read.fact(tgtId, { mode: 'following' }).catch(quietAid),
            read.fact(hit.submission.id, { mode: 'pinned', rev: hit.submission.rev }).catch(quietAid),
          ]);
          if (!srcFact || !tgtFact) continue;
          const [srcVal, tgtVal] = [objVal(srcFact.value), objVal(tgtFact.value)];
          const disc = (v: Record<string, unknown>) => typeof v.discipline === 'string' ? v.discipline : typeof v.subject === 'string' ? v.subject : undefined;
          const provHref = subFact ? recordSourceHref(subFact, { kind: 'whole' }) : undefined;
          candidates.push({
            edgeId: fact.ref.id, edgeKind: edge.kind,
            targetConceptId: tgtId, targetTitle: projectFact(tgtFact).title, targetDiscipline: disc(tgtVal),
            sourceConceptId: srcId, sourceTitle: projectFact(srcFact).title, sourceDiscipline: disc(srcVal),
            sharedSkeleton: edge.motifBridge?.sharedSkeleton ?? edge.scope,
            beliefState: 'observed', masteryStatus: 'steady', masteredAt: hit.occurredAt,
            purpose: srcFact.purpose, d06Tier: typeof srcVal.purposePreset === 'string' ? srcVal.purposePreset : undefined,
            ...(provHref ? { provenanceRef: { label: '回看当年原题', href: provHref, sourceId: hit.submission.id, sourceRev: hit.submission.rev } } : {}),
          });
        }
        return selectMasteredTransferBridge({ candidates, asOfIso: asOf });
      };
      const masteredBridge = await readBridge();

      const relations = new Map<FactId, number>();
      for (const { edge } of await edges(
        ['prereq_of', 'prerequisite'],
        'to',
        [...concepts.keys()],
        ({ from, to, verification }) =>
          Boolean(verification) && from.kind === 'concept' && to.kind === 'concept' &&
          !from.blockId && !to.blockId && concepts.has(to.sourceUse.id),
      )) {
        relations.set(edge.from.sourceUse.id, Math.max(relations.get(edge.from.sourceUse.id) ?? 0, edge.weight ?? edge.confidence ?? 0));
      }
      const ids = [...relations.keys()];
      const links = await targetLinksFor(ids);
      if (!links.length) return { comparison, prerequisites: [], masteredBridge };

      const { attempts, incompleteConceptIds } = await readConceptAttemptEvidence(tx, read, links, unavailableAid);
      const mastery = projectBatchConceptMastery({ asOf, conceptIds: ids, attempts, incompleteConceptIds });
      const eligible = ids.filter(cid => mastery.get(cid)?.status === 'fragile' || mastery.get(cid)?.status === 'fading');
      if (!eligible.length) return { comparison, prerequisites: [], masteredBridge };

      const explanations = await alignments(eligible, ['explains']);
      const patches = [];
      for (const prereqId of eligible) {
        const answer = attempts
          .filter(
            r => r.conceptId === prereqId && r.exposure === 'independent' && r.outcome !== 'unknown' && r.itemId && r.occurredAt <= asOf,
          )
          .sort(
            (a, b) =>
              b.occurredAt.localeCompare(a.occurredAt) ||
              (BigInt(b.recordedTick) > BigInt(a.recordedTick) ? 1 : BigInt(b.recordedTick) < BigInt(a.recordedTick) ? -1 : 0) ||
              b.submission.id.localeCompare(a.submission.id),
          )[0];
        const verified = answer?.itemId
          ? await read.fact(answer.submission.id, { mode: 'pinned', rev: answer.submission.rev }).catch(quietAid)
          : undefined;
        const concept = verified?.type === answer?.submission.type
          ? await read.fact(prereqId, { mode: 'following' }).catch(quietAid)
          : undefined;
        if (!verified || !concept || !answer?.itemId) continue;
        const exact = [];
        for (const target of new Map(
          explanations.filter(({ edge }) => edge.to.sourceUse.id === prereqId).map(({ edge }) => [epKey(edge.from), edge.from]),
        ).values()) {
          const resolved = await passage(target.sourceUse.id, target.sourceUse.rev, target.blockId!).catch(quietAid);
          if (resolved) exact.push(resolved);
          if (exact.length > 1) break;
        }
        patches.push({
          prereqId,
          label: projectFact(concept).title,
          relation: relations.get(prereqId)!,
          state: 'observed' as const,
          status: mastery.get(prereqId)?.status === 'fragile' ? ('weak' as const) : ('shaky' as const),
          evidence: {
            id: answer.submission.id, rev: answer.submission.rev, itemId: answer.itemId,
            href: recordSourceHref(verified, { kind: 'whole' }),
          },
          explanations: exact,
        });
      }
      const prerequisites = selectReadingPrerequisites(patches);
      return {
        comparison,
        prerequisites: selection?.mode === 'prerequisite'
          ? prerequisites.filter(i => i.explanation.ref === selection.refs[0])
          : prerequisites,
        masteredBridge,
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
  const rawId = typeof input.id === 'string' ? input.id.trim() : '';
  if (!ulidExact.test(rawId)) bad('引用对象标识无效。');
  const revInput = optInt(input.rev, 1, 2147483647);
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
      const materialAnchor = own || input.intake === true;
      const source = materialAnchor
        ? await readMaterialPassage(tx, rawId as FactId, own ? 'storage' : 'teaching', revInput as Revision | undefined)
        : undefined;
      if (source && request.page !== undefined && request.page > source.pages) return null;
      const fact = source
        ? source.fact
        : await teachingRead(tx).fact(
            rawId as FactId,
            revInput === undefined ? { mode: 'following' } : { mode: 'pinned', rev: revInput as Revision },
          );
      if (!source && fact.type === materialType) await readMaterialPassage(tx, fact.ref.id, 'teaching', fact.ref.rev, true);
      const blocks = extractPassageBlocks(fact);
      if (
        materialAnchor &&
        request.start !== undefined &&
        !blocks.some(
          b =>
            request.end !== undefined && request.end > request.start! &&
            request.end <= b.text.length && b.text.slice(request.start, request.end) === request.quote,
        )
      )
        return null;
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
    let record: SavedAnnotation;
    try {
      record = annotationFact.schema.parse({
        ...legacy, sourceId, rev: payload.rev,
        anchor: anchorFromPayload(payload, anchor.projection),
        basis: basisFor(anchor.sources),
      });
    } catch {
      continue;
    }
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
        throw new RequestError(409, '请求标识已用于不同的标注内容。', 'annotation_conflict');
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
    typeof input.sourceId === 'string' ? input.sourceId.trim() : '',
    typeof input.requestId === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(input.requestId) ? input.requestId : '',
    typeof input.ref === 'string' ? input.ref.trim() : '',
  ];
  const payload = annotationAnchor(ref);
  const deleted = input.delete === true;
  const kind = input.kind ?? 'highlight';
  const annotationId = input.annotationId;
  const note = input.note === undefined
    ? ''
    : String(input.note ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 500).toWellFormed();
  if (!ulidExact.test(sourceId)) bad('标注来源标识无效。');
  if (!requestId) bad('请求标识无效。');
  if (!payload || payload.id !== sourceId) bad('标注引用句柄无效。');
  if (kind !== 'highlight' && kind !== 'note') bad('标注类型无效。');
  if (kind === 'note' && !deleted && !note) bad('笔记内容不能为空。');
  if (annotationId !== undefined && (typeof annotationId !== 'string' || !ulidExact.test(annotationId))) bad('标注标识无效。');
  const request: AnnotationRequest = { annotationId: annotationId ?? null, ref, kind, note: note || null, deleted };
  return runAnnotationTx(db, async tx => {
    const ann = await openAnnotations(db, tx, payload!.id);
    const replayed = await ann.replay(requestId, request);
    if (replayed) return { ok: true, annotation: annotationResponse(replayed), replayed: true };
    const anchor = await ann.readAnchor(ref, payload!);
    if (!anchor) throw new RequestError(422, '标注引用已无法在固定版本中核对。', 'passage_unverified');
    const prior = annotationId && (await ann.lookup(annotationId));
    if (annotationId && (!prior || prior.data.sourceId !== sourceId))
      throw new RequestError(404, '找不到要更正的标注。', 'annotation_not_found');
    const now = new Date().toISOString();
    const saved = await ann.commit(
      {
        annotationId: (annotationId ?? stableId('bus-annotation', sourceId, ref, requestId)) as FactId,
        requestId, sourceId: payload!.id, ref, rev: payload!.rev,
        anchor: citationInputObject({ ...anchorFromPayload(payload!, anchor.projection) }),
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
    const ids = (
      await listFactIds(tx, { types: [annotationFact.type], purpose: 'storage', jsonField: ['sourceId', sourceId], order: 'changed_desc' })
    ).reverse();
    const byId = new Map((await readCurrentFactValues(tx, ids)).map(r => [r.id, r.value]));
    const opened = new Map<string, ReturnType<typeof ann.readAnchor>>();
    const items = [];
    for (const id of ids) {
      const record = byId.has(id) ? annotationFact.schema.parse(byId.get(id)) : undefined;
      const payload = record && !record.deleted ? annotationAnchor(record.ref) : undefined;
      if (!record || !payload) continue;
      let anchor = opened.get(record.ref);
      if (!anchor) opened.set(record.ref, (anchor = ann.readAnchor(record.ref, payload)));
      const resolved = await anchor;
      if (resolved) {
        const { quote, start, end, occurrenceIndex, page } = resolved.projection;
        items.push({ ...annotationResponse(record), quote, start, end, occurrenceIndex, page });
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
        .filter((s): s is BusSurfaceKind => VALID_BUS_KINDS.has(s as BusSurfaceKind));
      return queryBusSurface(db, sp.get('q') ?? '', Number.isInteger(parsed) && parsed >= 1 && parsed <= 80 ? parsed : 16, {
        ...(kinds.length ? { kinds } : {}), includeActions: sp.get('actions') !== '0',
      });
    });
    kit.get('/api/bus/resolve', (_p, { searchParams: sp }) =>
      sp.get('ref') === null ? resolveBusPreview(db, sp.get('id') ?? '') : resolveBusPassage(db, sp.get('ref')!),
    );
    kit.get('/api/bus/reading-aids', async (_p, { searchParams: sp }) => {
      const mode = sp.get('mode');
      const selection = mode === 'comparison' || mode === 'prerequisite' ? ({ mode, refs: sp.getAll('ref') } as const) : undefined;
      const aids = await readReadingAids(db, sp.get('sourceId') ?? '', Number(sp.get('rev')), sp.get('blockId') ?? '', selection);
      return selection
        ? aids
        : {
            comparison: aids.comparison?.passages.map(({ ref }) => ref) ?? null,
            prerequisites: aids.prerequisites.map(({ prereqId, label, explanation }) => ({ prereqId, label, ref: explanation.ref })),
            masteredBridge: aids.masteredBridge ?? null,
          };
    });
    kit.get('/api/bus/own-anchors', (_p, url) => resolveMaterialAnchor(db, url.searchParams.get('ref') ?? '', 'storage'));
    kit.post('/api/bus/own-anchors', input => issueBusCitation(db, input, true), 201);
    kit.post('/api/bus/citations/issue', input => issueBusCitation(db, input), 201);
    kit.post('/api/bus/annotations', input => saveBusAnnotation(db, input), 201);
    kit.get('/api/bus/annotations', (_p, url) => listBusAnnotations(db, url.searchParams.get('sourceId') ?? ''));
  };
