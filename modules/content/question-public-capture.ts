import { factId, type Json, type JsonObject } from '@mangekyo/kernel';
import type { AssetReadContext, AssetReference, QuestionAsset } from './views/asset-contract.ts';
import { hasPurpose } from './views/parse.ts';
import { jsonObject } from './question-effects.ts';

export const intakeDiagramSourceType = 'activity.intakeDocument';
const isPublicCaptureLayer = (body: JsonObject) => body.kind === 'capture' && (body.layer === 'material' || body.layer === 'prompt');

function publicCaptureBlocks(value: Json, anchor: AssetReference['anchor']) {
  if (!jsonObject(value) || !jsonObject(value.unit) || !Array.isArray(value.unit.blocks) || anchor.kind === 'path') return undefined;
  const byId = new Map<string, JsonObject>();
  for (const block of value.unit.blocks) {
    if (!jsonObject(block) || typeof block.id !== 'string' || byId.has(block.id)) return undefined;
    byId.set(block.id, block);
  }
  const selected = anchor.kind === 'block' ? [byId.get(anchor.blockId)]
    : [...byId.values()].filter(block => jsonObject(block.body) && block.body.layer === 'material');
  const result = [];
  for (const block of selected) {
    if (!block || typeof block.id !== 'string' || !jsonObject(block.body) || !isPublicCaptureLayer(block.body) ||
        block.body.status !== 'known' || typeof block.body.text !== 'string') return undefined;
    const seen = new Set([block.id]);
    let parentId = block.parentId;
    while (parentId !== null) {
      if (typeof parentId !== 'string' || seen.has(parentId)) return undefined;
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent || !jsonObject(parent.body) || !isPublicCaptureLayer(parent.body) || parent.body.status !== 'known') return undefined;
      parentId = parent.parentId;
    }
    result.push({ blockId: block.id, text: block.body.text, crop: block.body.crop_ref });
  }
  return result.length ? result : undefined;
}

export function projectPublicCaptureMaterial(value: Json, anchor: AssetReference['anchor']) {
  const blocks = publicCaptureBlocks(value, anchor);
  return blocks?.every(block => block.text.trim()) ? blocks.map(({ blockId, text }) => ({ blockId, text })) : undefined;
}

function box(value: Json | undefined) {
  if (!Array.isArray(value) || value.length !== 4) return;
  const [left, top, right, bottom] = value;
  return typeof left === 'number' && typeof top === 'number' && typeof right === 'number' && typeof bottom === 'number' &&
    0 <= left && left < right && right <= 1 && 0 <= top && top < bottom && bottom <= 1 ? { left, top, right, bottom } : undefined;
}

export function intakeDiagramAnchors(value: Json) {
  if (!jsonObject(value) || value.blindDrop !== true || !jsonObject(value.extraction) ||
      !jsonObject(value.extraction.drafts) || !Array.isArray(value.extraction.drafts.questions)) return [];
  return value.extraction.drafts.questions.flatMap((row, index) => {
    if (!jsonObject(row) || typeof row.draftId !== 'string' || !jsonObject(row.diagramCropRef)) return [];
    const bounds = box(Array.isArray(row.diagramCropRef.bbox) ? row.diagramCropRef.bbox.map(v => (typeof v === 'number' ? v / 1000 : v)) : undefined);
    if (!bounds || (bounds.left === 0 && bounds.top === 0 && bounds.right === 1 && bounds.bottom === 1)) return [];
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

const openPublicMaterial = (read: AssetReadContext['read'], asset: QuestionAsset, learner: AssetReference['fact']['learner'], match: (entry: NonNullable<QuestionAsset['basis']>[number]) => boolean) => {
  const material = asset.basis?.find(entry => entry.type === 'activity.textMaterial' && match(entry));
  return material ? readPublicSource(read, asset, {
    fact: { learner, id: factId(material.id), rev: material.rev }, type: material.type, anchor: { kind: 'whole' },
  }).then(fact => (fact ? material : undefined)) : Promise.resolve(undefined);
};

/** Resolve only a recorded question crop backed by the learner's authorized source. */
export async function publicQuestionImage(read: AssetReadContext['read'], asset: QuestionAsset, source: AssetReference) {
  if (source.type === intakeDiagramSourceType && source.anchor.kind === 'path') {
    const path = source.anchor.path;
    const document = await readPublicSource(read, asset, source);
    const value = document?.value;
    if (!document || !jsonObject(value) || typeof value.materialId !== 'string') return;
    const diagram = intakeDiagramAnchors(value).find(entry => entry.path.length === path.length && entry.path.every((p, i) => p === path[i]));
    if (!diagram || !await openPublicMaterial(read, asset, source.fact.learner, entry => entry.id === value.materialId)) return;
    return { kind: 'intake' as const, document, draftId: diagram.draftId };
  }
  if (source.type !== 'capture.source' || source.anchor.kind !== 'block') return;
  const value = (await readPublicSource(read, asset, source))?.value;
  if (!jsonObject(value) || value.kind !== 'photo' || value.workbookAttachment || !Array.isArray(value.originals) ||
      !jsonObject(value.unit) || !Array.isArray(value.unit.blocks)) return;
  const crop = publicCaptureBlocks(value, source.anchor)?.[0]?.crop;
  if (!jsonObject(crop) || crop.page !== 1 || typeof crop.original !== 'number' || !Number.isSafeInteger(crop.original)) return;
  const bounds = box(crop.bbox);
  const original = value.originals[crop.original];
  if (!bounds || (bounds.left === 0 && bounds.top === 0 && bounds.right === 1 && bounds.bottom === 1) ||
      !jsonObject(original) || typeof original.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(original.sha256) ||
      typeof original.size !== 'number' || !Number.isSafeInteger(original.size) || original.size <= 0 ||
      (original.mediaType !== 'image/png' && original.mediaType !== 'image/jpeg')) return;
  for (const block of value.unit.blocks) {
    if (!jsonObject(block) || !jsonObject(block.body)) return;
    if (block.id === source.anchor.blockId) continue;
    const other = block.body.crop_ref;
    if (!jsonObject(other)) return;
    if (other.original !== crop.original) continue;
    const area = box(other.bbox);
    if (!area || (bounds.left < area.right && area.left < bounds.right && bounds.top < area.bottom && area.top < bounds.bottom &&
        (typeof block.id !== 'string' || !publicCaptureBlocks(value, { kind: 'block', blockId: block.id })))) return;
  }
  const page = crop.original + 1;
  let owner = source.fact.id;
  if (original.blobRef !== owner || page !== 1) {
    const material = await openPublicMaterial(read, asset, source.fact.learner,
      entry => original.blobRef === `intake:${entry.id}${page === 1 ? '' : `:page:${page}`}`);
    if (!material) return;
    owner = material.id;
  }
  const { mediaType, size, sha256 } = original;
  return { kind: 'capture' as const, owner, page, original: { mediaType, size, sha256 }, bounds };
}
