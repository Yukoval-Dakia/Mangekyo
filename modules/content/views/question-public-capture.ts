import { factId, type Json, type JsonObject } from '@mangekyo/kernel';
import type { AssetReadContext, AssetReference, QuestionAsset } from './asset-contract.ts';
import { hasPurpose } from './parse.ts';
import { jsonObject } from './question-effects.ts';

export const intakeDiagramSourceType = 'activity.intakeDocument';
const isPublicCaptureLayer = (body: JsonObject) => body.kind === 'capture' && (body.layer === 'material' || body.layer === 'prompt');

function captureIndex(value: Json) {
  if (!jsonObject(value) || !jsonObject(value.unit) || !Array.isArray(value.unit.blocks)) return;
  const byId = new Map<string, JsonObject>();
  for (const block of value.unit.blocks) {
    if (!jsonObject(block) || typeof block.id !== 'string' || byId.has(block.id)) return undefined;
    byId.set(block.id, block);
  }
  function publicBlock(blockId: string) {
    const body = byId.get(blockId)?.body;
    if (!jsonObject(body) || typeof body.text !== 'string') return;
    const seen = new Set<string>();
    let id: Json | undefined = blockId;
    while (id !== null) {
      if (typeof id !== 'string' || seen.has(id)) return;
      seen.add(id);
      const block = byId.get(id);
      if (!block || !jsonObject(block.body) || !isPublicCaptureLayer(block.body) || block.body.status !== 'known') return;
      id = block.parentId;
    }
    return { text: body.text, crop: body.crop_ref };
  }
  return { byId, publicBlock };
}

export function projectPublicCaptureMaterial(value: Json, anchor: AssetReference['anchor']) {
  if (anchor.kind === 'path') return;
  const index = captureIndex(value);
  if (!index) return;
  const material = [];
  for (const [blockId, { body }] of index.byId) {
    if (anchor.kind === 'block' ? blockId !== anchor.blockId : !jsonObject(body) || body.layer !== 'material') continue;
    const block = index.publicBlock(blockId);
    if (!block?.text.trim()) return;
    material.push({ blockId, text: block.text });
  }
  return material.length ? material : undefined;
}

function box(value: Json | undefined, role: 'diagram' | 'photo' | 'neighbor') {
  if (!Array.isArray(value) || value.length !== 4) return;
  const [left, top, right, bottom] = role === 'diagram' ? value.map(n => typeof n === 'number' ? n / 1000 : n) : value;
  if (role !== 'neighbor' && left === 0 && top === 0 && right === 1 && bottom === 1) return;
  return typeof left === 'number' && typeof top === 'number' && typeof right === 'number' && typeof bottom === 'number' &&
    0 <= left && left < right && right <= 1 && 0 <= top && top < bottom && bottom <= 1 ? { left, top, right, bottom } : undefined;
}

export function intakeDiagramAnchors(value: Json) {
  if (!jsonObject(value) || value.blindDrop !== true || !jsonObject(value.extraction) ||
      !jsonObject(value.extraction.drafts) || !Array.isArray(value.extraction.drafts.questions)) return [];
  return value.extraction.drafts.questions.flatMap((row, index) => {
    if (!jsonObject(row) || typeof row.draftId !== 'string' || !jsonObject(row.diagramCropRef)) return [];
    if (!box(row.diagramCropRef.bbox, 'diagram')) return [];
    return [{ draftId: row.draftId, path: ['extraction', 'drafts', 'questions', String(index), 'diagramCropRef'] }];
  });
}

export async function readPublicSource(read: AssetReadContext['read'], asset: QuestionAsset, source: AssetReference) {
  const { fact: ref, type } = source;
  const basis = asset.basis?.find(entry => entry.id === ref.id && entry.rev === ref.rev && entry.type === type);
  if (!basis) return;
  const fact = await read.fact(ref.id, { mode: 'pinned', rev: ref.rev, requirePurpose: 'teaching' });
  return fact.ref.learner === ref.learner && fact.ref.id === ref.id && fact.ref.rev === ref.rev &&
    fact.type === type && fact.accessEpoch === basis.epoch && hasPurpose(fact.purpose, 'teaching') ? fact : undefined;
}

type Bounds = NonNullable<ReturnType<typeof box>>;
const overlaps = (a: Bounds, b: Bounds) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

function publicPhotoCrop(value: Json | undefined, blockId: string) {
  if (!jsonObject(value) || value.kind !== 'photo' || value.workbookAttachment || !Array.isArray(value.originals)) return;
  const index = captureIndex(value);
  if (!index) return;
  const crop = index.publicBlock(blockId)?.crop;
  if (!jsonObject(crop) || crop.page !== 1 || typeof crop.original !== 'number' || !Number.isSafeInteger(crop.original)) return;
  const bounds = box(crop.bbox, 'photo');
  const original = value.originals[crop.original];
  if (!bounds || !jsonObject(original)) return;
  const { mediaType, size, sha256, blobRef } = original;
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) || typeof size !== 'number' ||
      !Number.isSafeInteger(size) || size <= 0 || (mediaType !== 'image/png' && mediaType !== 'image/jpeg')) return;
  for (const [id, { body }] of index.byId) {
    if (id === blockId) continue;
    const other = jsonObject(body) ? body.crop_ref : undefined;
    if (!jsonObject(other)) return;
    if (other.original !== crop.original) continue;
    const area = box(other.bbox, 'neighbor');
    if (!area || (overlaps(bounds, area) && !index.publicBlock(id))) return;
  }
  return { original: { mediaType, size, sha256 }, blobRef, bounds, page: crop.original + 1 };
}

/** Resolve only a recorded question crop backed by the learner's authorized source. */
export async function publicQuestionImage(read: AssetReadContext['read'], asset: QuestionAsset, source: AssetReference) {
  const { type, anchor, fact } = source;
  const openMaterial = (match: (id: string) => boolean) => {
    const material = asset.basis?.find(entry => entry.type === 'activity.textMaterial' && match(entry.id));
    return material && readPublicSource(read, asset, {
      fact: { learner: fact.learner, id: factId(material.id), rev: material.rev }, type: material.type, anchor: { kind: 'whole' },
    });
  };
  if (type === intakeDiagramSourceType && anchor.kind === 'path') {
    const path = anchor.path;
    const document = await readPublicSource(read, asset, source);
    const value = document?.value;
    if (!document || !jsonObject(value) || typeof value.materialId !== 'string') return;
    const diagram = intakeDiagramAnchors(value).find(entry => entry.path.length === path.length && entry.path.every((p, i) => p === path[i]));
    if (!diagram || !await openMaterial(id => id === value.materialId)) return;
    return { kind: 'intake' as const, document, draftId: diagram.draftId };
  }
  if (type !== 'capture.source' || anchor.kind !== 'block') return;
  const crop = publicPhotoCrop((await readPublicSource(read, asset, source))?.value, anchor.blockId);
  if (!crop) return;
  const { original, page, bounds, blobRef } = crop;
  const owner = blobRef === fact.id && page === 1 ? fact.id
    : (await openMaterial(id => blobRef === `intake:${id}${page === 1 ? '' : `:page:${page}`}`))?.ref.id;
  return owner === undefined ? undefined : { kind: 'capture' as const, owner, page, original, bounds };
}
