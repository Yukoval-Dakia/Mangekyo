import { isJson } from '@mangekyo/kernel';
import { captureId, captureInt, captureObject as object, captureRev, captureText as text, compact, onlyKeys, opt, sha256 } from '../../views/parse.ts';
import { externalEpoch } from '../../views/external-selection.ts';
import { externalRoot } from '../external/selection.ts';
import type { Block, SourceEnvelope } from '../../views/source.ts';

type SourceKind = SourceEnvelope['kind'];
type Original = SourceEnvelope['originals'][number];
type Crop = NonNullable<Block['body']['crop_ref']>;
type Location = Omit<Block['body'], 'status'>;
export const blockLayers = ['source', 'material', 'prompt', 'handwriting', 'correction', 'annotation', 'reference-answer', 'rubric'] as const;
const workbookAttachmentMediaTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const workbookItemPattern = /^[A-Za-z0-9_-]{1,40}$/;

export function parseWorkbookAttachment(input: unknown, kind: SourceKind, originals: readonly Original[]): NonNullable<SourceEnvelope['workbookAttachment']> {
  const row = object(input);
  onlyKeys(row, ['paperId', 'itemId', 'scope'], '单题照片附件元数据无效。');
  const { paperId, itemId, scope } = row;
  if (scope !== 'inherit' && scope !== 'once') throw new Error('单题照片附件元数据无效。');
  if (kind !== 'photo' || originals.length !== 1 || !workbookAttachmentMediaTypes.has(originals[0]!.mediaType)) {
    throw new Error('单题照片附件必须是单张 PNG、JPEG 或 WebP 图片。');
  }
  const parsedItemId = opt(itemId, value => text(value, '题目标识', 40));
  if (parsedItemId !== undefined && !workbookItemPattern.test(parsedItemId)) throw new Error('单题照片题目标识无效。');
  return { paperId: captureId(paperId, '试卷标识'), scope, ...compact({ itemId: parsedItemId }) };
}

export function timestamp(value: unknown, kind: SourceKind): string | null {
  if (value === null && kind !== 'external') return null;
  const iso = text(value, '原件时间', 24);
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso) throw new Error('原件时间无效。');
  return iso;
}

export function intakeBlob(input: unknown): Original {
  const row = object(input);
  return {
    blobRef: text(row.blobRef, '原件句柄', 500), name: text(row.name, '原件名称', 180),
    mediaType: text(row.mediaType, '原件类型', 180),
    size: captureInt(row.size, 1, Number.MAX_SAFE_INTEGER, '原件大小'), sha256: sha256(row.sha256),
  };
}

function cropRef(input: unknown): Crop {
  const { original, page, bbox } = object(input);
  if (typeof original !== 'number' || !Number.isSafeInteger(original) || original < 0 ||
      typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 ||
      !Array.isArray(bbox) || bbox.length !== 4 ||
      !bbox.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1)) {
    throw new Error('原图坐标无效。');
  }
  const [left, top, right, bottom] = bbox as [number, number, number, number];
  if (left >= right || top >= bottom) throw new Error('原图范围为空。');
  return { original, page, bbox: [left, top, right, bottom] };
}

function legacyField(row: Record<string, unknown>, primary: string, suffix: string): unknown {
  if (row[primary] !== undefined) return row[primary];
  return Object.entries(row).find(([key, value]) => key.endsWith(suffix) && value !== undefined)?.[1];
}

export function captureBlockBody(input: unknown): Block['body'] {
  const row = object(input);
  const layer = row.layer as Block['body']['layer'];
  if (row.kind !== 'capture' || !blockLayers.includes(layer)) throw new Error('内容块层无效。');
  const location: Location = compact({
    kind: 'capture' as const, layer,
    itemId: opt(row.itemId, value => text(value, '题目标识', 200)),
    slotId: opt(row.slotId, value => text(value, '作答位标识', 200)),
    contentHash: opt(row.contentHash, value => sha256(value)),
    crop_ref: opt(row.crop_ref, cropRef),
  });
  if (location.slotId && !location.itemId) throw new Error('作答位必须关联题目。');
  const rawExternalBody = legacyField(row, 'externalBody', 'Body');
  if (row.status === 'unknown') {
    if (!location.crop_ref || row.text !== undefined || row.sticky !== undefined ||
        row.author !== undefined || rawExternalBody !== undefined) {
      throw new Error('未知内容必须保留局部原图，不得附确定文字。');
    }
    const candidates = row.candidates ?? [];
    if (!Array.isArray(candidates) || candidates.length > 8) throw new Error('澄清候选无效。');
    if (row.clarification !== undefined && row.clarification !== 'pending' && row.clarification !== 'asked') throw new Error('澄清状态无效。');
    return {
      ...location, status: 'unknown', crop_ref: location.crop_ref,
      candidates: candidates.map(item => text(item, '澄清候选', 500)),
      clarification: row.clarification ?? 'pending',
    };
  }
  const edited = row.sticky !== undefined || row.author !== undefined;
  if (row.status !== 'known' || (edited && (row.sticky !== true || row.author !== 'learner'))) {
    throw new Error('内容块状态或作者无效。');
  }
  const externalBody = opt(rawExternalBody, object);
  if (externalBody !== undefined && !isJson(externalBody)) throw new Error('外部原块语义无效。');
  return compact({
    ...location, status: 'known' as const, text: text(row.text, '块正文', 2_000_000, true),
    ...(edited ? { sticky: true, author: 'learner' } as const : {}),
    externalBody,
  });
}

export const hasLearnerEdit = ({ body }: Block) => body.status === 'known' ? body.sticky : body.clarification === 'asked';

export function consent(value: unknown, required: boolean, message: string): true | undefined {
  if (required && value !== true) throw new Error(message);
  return value === true ? true : undefined;
}

export function externalMetadata(row: Record<string, unknown>, kind: SourceKind, blocks: readonly Block[]) {
  const externalId = opt(row.externalId, value => text(value, '外部来源标识', 200));
  const sourceSelectionId = opt(row.sourceSelectionId, value => text(value, '选源标识', 200));
  const sourceSelectionEpoch = opt(row.sourceSelectionEpoch, externalEpoch);
  const sourceRoot = opt(row.sourceRoot, externalRoot);
  if ((sourceSelectionEpoch === undefined) !== (sourceRoot === undefined) || (sourceRoot && kind !== 'external')) {
    throw new Error('原件选源见证无效。');
  }
  if (kind === 'external' && (!externalId || !sourceSelectionId)) throw new Error('外部快照缺少获准来源标识。');
  const externalBlockRevisions = opt(legacyField(row, 'externalBlockRevisions', 'BlockRevisions'), value => {
    const revisions = object(value);
    const message = '外部块版本见证无效。';
    if (kind !== 'external' || Object.keys(revisions).length !== blocks.length) throw new Error(message);
    for (const { id } of blocks) captureRev(revisions[id], message);
    return revisions as Record<string, number>;
  });
  return { externalId, sourceSelectionId, sourceRoot, sourceSelectionEpoch, externalBlockRevisions };
}
