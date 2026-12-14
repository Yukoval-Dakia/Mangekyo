import { createHash, timingSafeEqual } from 'node:crypto';
import { citationSigner } from '../core/settings.ts';
import {
  canonicalJsonString, FactNotFoundError, isBusSpoilerProtected, isFactUnavailable, isSpoilerText, projectBusSpoilers,
  withoutSpoilerBlocks, type Db, type FactId, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { publicBusQuestionBlocks } from '@mangekyo/module-activity/views/bus-preview';
import { sourceReference } from '@mangekyo/module-activity/views/source-values';
import { INT32_MAX, isInt32Revision, optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { intakeDocument } from '@mangekyo/module-capture/views/intake-document';
import {
  locateQuoteInBlocks, projectPassageLocation, type PassageGranularity, type PassageProjection, type PassageTextBlock,
} from '@mangekyo/module-capture/views/passage-location';
import { restrictedReadingPreset } from '@mangekyo/module-content/views/mastered-transfer-bridge';
import { quoteAtOffsets } from '@mangekyo/module-content/views/source-reconciler';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { truncateSafeMath } from '@mangekyo/module-content/views/question-structure';
import { arr as toList, rec as objVal, str as trimmed } from '@mangekyo/module-learner/views/mastery';
import { busFactReader, type FactReader } from '../core/read-support.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { studioHost, ulidExact } from '../core/identity.ts';
import { isMaterialIntakePair, materialIntakeLink } from '../core/reading.ts';
import { busAssetFor } from './bus-assets.ts';
import { listMemoryHolds } from './memory-holds.ts';

export type PassageRefPayload = {
  readonly v: 1; readonly id: FactId; readonly rev: Revision; readonly g: PassageGranularity;
  readonly b?: string; readonly s?: number; readonly e?: number; readonly p?: number; readonly occ?: number; readonly ch?: string;
};
type PassageAnchor = Omit<PassageProjection, 'quote' | 'prefix' | 'suffix'> & { readonly quoteHash?: string };

export const OWN_REF = 'own:';
export const INTAKE_REF = 'intake:';
export const HIDDEN_NOT_FOUND = { hidden: true, reason: 'not_found' } as const;
export const str = (v: unknown, max = 140) => (typeof v === 'string' ? truncateSafeMath(v, max) : '');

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

export const anchorFromPayload = (p: PassageRefPayload, proj: PassageProjection): PassageAnchor => ({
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

export const isScanLikeWithoutCoordinates = (fact: FactSnapshot) =>
  ['photo', 'pdf', 'document', 'paper-return'].includes(String(objVal(fact.value).kind ?? '')) &&
  toList(objVal(objVal(fact.value).unit).blocks).length === 0;
export const readAtRev = (
  read: { fact(id: FactId, opts: { mode: 'pinned'; rev: Revision }): Promise<FactSnapshot> },
  current: FactSnapshot,
  rev?: Revision,
) => (rev === undefined || rev === current.ref.rev ? current : read.fact(current.ref.id, { mode: 'pinned', rev }));
export const recordSourceHref = (fact: FactSnapshot, ref: Parameters<typeof sourceReference>[1]) =>
  `/materials/records/${encodeURIComponent(fact.ref.id)}?${new URLSearchParams({ ref: JSON.stringify(sourceReference(fact, ref)) })}`;

export function projectBusContent(fact: FactSnapshot, asset = busAssetFor(fact)) {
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
  return { raw, id, kind, spoilerProtected, fields, safe, title };
}

export function hasBusTeachingScope(purpose: readonly string[], data: unknown) {
  const value = objVal(data);
  // A scoped one-turn grant can survive a later, explicit teaching grant on a retained original.
  return !purpose.some(restrictedReadingPreset) && !restrictedReadingPreset(value.purposePreset) &&
    !restrictedReadingPreset(value.d06Tier) && value.turnOnly !== true;
}

export type BusRecipient = (fact: FactSnapshot) => boolean;
export const busRecipient = (held: ReadonlySet<string>, use = 'teaching'): BusRecipient => fact => {
  if (held.has(fact.ref.id) || (use !== 'storage' && !hasBusTeachingScope(fact.purpose, fact.value))) return false;
  if (!held.size) return true;
  const raw = objVal(fact.value);
  const related = [raw.materialId, raw.conceptId, raw.paperId, objVal(raw.source).id, objVal(raw.paper).id];
  for (const refs of [raw.basis, raw.evidence, raw.evidence_refs, raw.sourceRefs]) {
    related.push(...toList(refs).map(ref => objVal(ref).id));
  }
  return !related.some(id => typeof id === 'string' && held.has(id));
};

export async function linkedIntake(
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

export async function readMaterialAnchor(
  tx: ReadTransaction, payload: PassageRefPayload, use: 'storage' | 'teaching', legacy = false, read?: FactReader,
) {
  const { fact, latestRev, pages, material, sources } = await readMaterialPassage(tx, payload.id, use, payload.rev, legacy, read);
  const projection = payload.p !== undefined && payload.p > pages ? undefined : projectionFromPayload(extractPassageBlocks(fact), payload);
  return projection && { payload, projection, latestRev, material, sources };
}

export const annotationAnchor = (ref: string) => decodePassageRef(ref.replace(/^(?:own:|intake:)/, ''));

export function bad(msg: string, code?: string): never {
  throw new RequestError(400, msg, code);
}
const optStr = (v: unknown, max: number) =>
  v === undefined ? undefined : typeof v === 'string' && v.length <= max ? v : bad('引用参数无效。');
const optInt = (v: unknown, min: number, max: number) =>
  v === undefined ? undefined : safeInt(v, min, max) ? v : bad('引用坐标无效。');

export async function issueBusCitation(
  db: Db, input: Record<string, unknown>, own: boolean,
  isBusItemVisible: (tx: ReadTransaction, fact: FactSnapshot, maySend: BusRecipient, use: 'storage' | 'teaching') => Promise<boolean>,
) {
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
