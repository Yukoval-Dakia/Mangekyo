import { readRecallPreview } from './recall-preview.ts';
import {
  createBusScope, isBusSpoilerProtected, isFactUnavailable, readAvailable, snapshotFactReaders, type Db, type FactId,
  type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { isInt32Revision } from '@mangekyo/module-activity/views/validation';
import { captureSourceType, isExternalSourceData } from '@mangekyo/module-capture/views/source';
import type { PassageProjection } from '@mangekyo/module-capture/views/passage-location';
import { projectReadingMicroPatches } from '@mangekyo/module-content/views/reading-preflight';
import { materialType } from '@mangekyo/module-content/views/text-material';
import {
  AssetBasisError, assetType, checkTextbookBasis, parseTextbookBasis, textbookPageType,
} from '@mangekyo/module-content/views/asset-contract';
import { rec as objVal } from '@mangekyo/module-learner/views/mastery';
import { busFactReader } from '../core/read-support.ts';
import type { RoutePack } from '../core/context.ts';
import { verifyExternalSourceFact } from '../core/external-source-host.ts';
import { studioHost, ulidExact } from '../core/identity.ts';
import { busAssetFor, busAssetTypes, matchesBusSelector, validBusSelector, type BusSurfaceKind } from './bus-assets.ts';
import { listMemoryHolds } from './memory-holds.ts';
import {
  type PassageRefPayload, type BusRecipient, OWN_REF, INTAKE_REF, HIDDEN_NOT_FOUND, str, anchorFromPayload, projectBusContent,
  busRecipient, linkedIntake, readMaterialAnchor, decodePassageRef, encodePassageRef, extractPassageBlocks,
  passagePayloadFromProjection, projectionFromPayload, issueBusCitation as issueCitation,
} from './bus-passage-ref.ts';
import { readReadingAids, noReadingAids } from './bus-reading-aids.ts';
import { saveBusAnnotation, listBusAnnotations } from './bus-annotations.ts';

export {
  decodePassageRef, encodePassageRef, extractPassageBlocks, passagePayloadFromProjection, projectionFromPayload,
};
export { readReadingAids, saveBusAnnotation, listBusAnnotations };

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

function projectFact(fact: FactSnapshot, asset = busAssetFor(fact)) {
  const { raw, id, kind, spoilerProtected, fields, safe, title } = projectBusContent(fact, asset);
  const summary = str(safe.summary) || str(safe.prompt) || str(safe.excerpt) || str(safe.body) || str(safe.content) ||
    str(safe.note) || (fields ? str(safe.markdown) || str(safe.text) : '') || title;
  const href = (asset?.href ?? (e => `/materials?tab=graph&focus=${e}`))(encodeURIComponent(id), raw);
  const recordKind = kind === 'textbook' || kind === 'note' ? 'page' as const : kind === 'attempt' ? 'attempt' as const : undefined;
  return { id, kind, rev: fact.ref.rev, ...(recordKind ? { recordKind } : {}), title, subtitle: summary, summary, href, spoilerProtected,
    payload: safe };
}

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

export async function issueBusCitation(db: Db, input: Record<string, unknown>, own = false) {
  return issueCitation(db, input, own, isBusItemVisible);
}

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
