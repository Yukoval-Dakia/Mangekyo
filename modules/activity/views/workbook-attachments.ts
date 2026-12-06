import {
  factId, parseFactRevisionBasis,
  type FactId, type FactRevisionBasis, type FactSnapshot, type ReadContext, type Revision,
} from '@mangekyo/kernel';
import sourceFact from '@mangekyo/module-capture/facts/source';
import { storagePurpose } from '../library-values.ts';
import { QUESTION_ID_PATTERN, REQUEST_ID_PATTERN, allowsPurpose, isInt32Revision, memoAsync, openFactOrNull, optionalRecord, tryOr } from '../validation.ts';

const workbookAttachmentScopes = ['inherit', 'once'] as const;
export type WorkbookAttachmentScope = (typeof workbookAttachmentScopes)[number];
const workbookAttachmentMimeTypes = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type WorkbookAttachmentMimeType = (typeof workbookAttachmentMimeTypes)[number];

export const workbookAttachmentFileLimit = 10 * 1024 * 1024;
const perQuestionLimit = 8;
const totalLimit = 64;
const assessmentPurpose = 'workbook-assessment';
const researchPurpose = 'background-research';
const extensionByMimeType: Record<WorkbookAttachmentMimeType, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

class WorkbookAttachmentError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export class WorkbookAttachmentMediaError extends WorkbookAttachmentError {
  constructor(message: string) { super(415, message); }
}
function fail(status: number, message: string): never {
  throw new WorkbookAttachmentError(status, message);
}

export const workbookAttachmentErrorStatus = (error: unknown): number | null =>
  error instanceof WorkbookAttachmentError ? error.status : null;

type WorkbookAttachmentRef = { readonly originalId: FactId; readonly rev: Revision };
export type WorkbookQuestionAttachments = Record<string, readonly WorkbookAttachmentRef[]>;
export type WorkbookAttachmentUploadInput<TBytes extends Uint8Array = Uint8Array> = {
  readonly bytes: TBytes; readonly filename?: unknown; readonly declaredType?: unknown;
  readonly itemId?: unknown; readonly requestId?: unknown; readonly scope?: unknown;
};
type WorkbookAttachmentView = { readonly originalId: FactId; readonly rev: Revision; readonly url: string; readonly available: boolean };
export type WorkbookQuestionAttachmentViews = Record<string, readonly WorkbookAttachmentView[]>;
export type WorkbookAttachmentEvidence = Omit<WorkbookAttachmentView, 'available'> & { readonly mimeType: WorkbookAttachmentMimeType };
export type WorkbookAttachmentUploadReceipt = WorkbookAttachmentEvidence & { readonly scope: WorkbookAttachmentScope };

export const workbookAttachmentUrl = (originalId: FactId): string => `/api/materials/${originalId}/original`;
const isMimeType = (value: unknown): value is WorkbookAttachmentMimeType =>
  typeof value === 'string' && (workbookAttachmentMimeTypes as readonly string[]).includes(value);

const matchesBytes = (bytes: Uint8Array, offset: number, sig: readonly number[]): boolean =>
  bytes.byteLength >= offset + sig.length && sig.every((b, i) => bytes[offset + i] === b);
const attachmentSignatures: readonly (readonly [WorkbookAttachmentMimeType, readonly number[]])[] = [
  ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
  ['image/webp', [0x52, 0x49, 0x46, 0x46]],
];

export function detectWorkbookAttachmentMimeType(bytes: Uint8Array, declaredType?: unknown): WorkbookAttachmentMimeType {
  if (!bytes.byteLength) fail(400, '请选择要上传的图片。');
  if (bytes.byteLength > workbookAttachmentFileLimit) fail(413, '单题图片不能超过 10 MB。');
  const detected = attachmentSignatures.find(([mime, sig]) =>
    matchesBytes(bytes, 0, sig) && (mime !== 'image/webp' || matchesBytes(bytes, 8, [0x57, 0x45, 0x50, 0x50])))?.[0];
  if (!detected) throw new WorkbookAttachmentMediaError('只支持 PNG、JPEG 或 WebP 图片。');
  if (typeof declaredType === 'string') {
    const normalized = declaredType.split(';')[0]!.trim().toLowerCase();
    if (normalized !== '' && normalized !== 'application/octet-stream' && normalized !== detected) {
      throw new WorkbookAttachmentMediaError('图片声明类型与文件内容不符，仅支持 PNG、JPEG 或 WebP。');
    }
  }
  return detected;
}

const optPatternField = (value: unknown, pattern: RegExp, msg: string): string | undefined => {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !pattern.test(value)) fail(400, msg);
  return value;
};

export function prepareWorkbookAttachmentUpload(
  input: WorkbookAttachmentUploadInput & { readonly generatedRequestId: string },
) {
  const mimeType = detectWorkbookAttachmentMimeType(input.bytes, input.declaredType);
  const rawScope = input.scope === undefined || input.scope === '' ? 'inherit' : input.scope;
  if (rawScope !== 'inherit' && rawScope !== 'once') fail(400, '附件用途范围只支持 inherit 或 once。');
  const scope: WorkbookAttachmentScope = rawScope;
  const itemId = optPatternField(input.itemId, QUESTION_ID_PATTERN, '题目标识无效。');
  const requestId = optPatternField(input.requestId, REQUEST_ID_PATTERN, '请求标识无效。') ?? input.generatedRequestId;
  const leaf = (typeof input.filename === 'string' ? input.filename : '').replace(/\\/g, '/').split('/').at(-1) ?? '';
  const name = leaf.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 180).toWellFormed() || `question-photo.${extensionByMimeType[mimeType]}`;
  const purpose = scope === 'once' ? [storagePurpose, assessmentPurpose] : [storagePurpose, assessmentPurpose, researchPurpose];
  return {
    requestId, ...(itemId ? { itemId } : {}), scope, mimeType, name,
    title: itemId ? `单题作答照片 ${itemId}` : '单题作答照片', size: input.bytes.byteLength, purpose,
  };
}

export const buildWorkbookAttachmentSourceEnvelope = (input: {
  readonly originalId: FactId; readonly paperId: FactId; readonly itemId?: string;
  readonly scope: WorkbookAttachmentScope; readonly name: string; readonly title: string;
  readonly mimeType: WorkbookAttachmentMimeType; readonly size: number; readonly sha256: string; readonly recordedAt: string;
}) => ({
  kind: 'photo' as const, retentionPolicy: 'retained' as const, occurredAt: null, recordedAt: input.recordedAt,
  originals: [{ blobRef: input.originalId, name: input.name, mediaType: input.mimeType, size: input.size, sha256: input.sha256 }],
  unit: { kind: 'capture' as const, title: input.title, blocks: [] },
  workbookAttachment: { paperId: input.paperId, ...(input.itemId === undefined ? {} : { itemId: input.itemId }), scope: input.scope },
});

export function parseWorkbookQuestionAttachments(value: unknown): WorkbookQuestionAttachments | undefined {
  if (value === undefined) return undefined;
  const row = optionalRecord(value);
  if (!row) fail(400, '单题附件格式无效。');
  const parsed: WorkbookQuestionAttachments = {};
  let total = 0;
  for (const [questionId, rawEntries] of Object.entries(row)) {
    if (!QUESTION_ID_PATTERN.test(questionId) || !Array.isArray(rawEntries)) fail(400, '单题附件题位或列表格式无效。');
    if (!rawEntries.length) continue;
    if (rawEntries.length > perQuestionLimit) fail(400, `单题最多附带 ${perQuestionLimit} 张图片。`);
    const seen = new Set<string>();
    parsed[questionId] = rawEntries.map(rawEntry => {
      const entry = optionalRecord(rawEntry);
      if (!entry) fail(400, '单题附件条目必须是 {originalId, rev}。');
      const { originalId: rawId, rev: rawRev, ...extra } = entry;
      if (Object.keys(extra).length > 0 || typeof rawId !== 'string' || !isInt32Revision(rawRev)) {
        fail(400, '单题附件原件标识或版本无效。');
      }
      const originalId = tryOr(() => factId(rawId));
      if (!originalId) fail(400, '单题附件原件标识无效。');
      if (seen.has(originalId)) fail(400, '同一题不能重复绑定同一张原件。');
      seen.add(originalId);
      if (++total > totalLimit) fail(400, `单次交卷最多附带 ${totalLimit} 张图片。`);
      return { originalId, rev: rawRev };
    });
  }
  return total > 0 ? parsed : undefined;
}

export function parseWorkbookAttemptBasis(value: unknown): readonly FactRevisionBasis[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > totalLimit) fail(400, '作答附件依据格式无效。');
  const seen = new Set<string>();
  const entries = value.map(rawEntry => {
    const parsed = parseFactRevisionBasis(rawEntry);
    if (seen.has(parsed.id)) fail(400, '作答附件依据包含重复原件。');
    seen.add(parsed.id);
    return parsed;
  });
  return entries.length > 0 ? entries : undefined;
}

export function checkWorkbookQuestionAttachments(questionIds: ReadonlySet<string>, attachments: WorkbookQuestionAttachments | undefined): void {
  if (attachments && Object.keys(attachments).some(id => !questionIds.has(id))) fail(400, '单题附件题位与这份试卷不匹配。');
}

export function checkWorkbookAttachmentsBasis(attachments: WorkbookQuestionAttachments | undefined, basis: readonly FactRevisionBasis[] | undefined): void {
  if (!attachments) return;
  const byId = new Map((basis ?? []).map(entry => [entry.id, entry]));
  if (Object.values(attachments).flat().some(e => byId.get(e.originalId)?.rev !== e.rev)) fail(400, '归档作答缺少单题附件对应的依据。');
}

export const uniqueWorkbookAttachmentIds = (attachments: WorkbookQuestionAttachments | undefined): FactId[] =>
  attachments ? [...new Set(Object.values(attachments).flat().map(e => e.originalId))].sort() : [];

export function matchesWorkbookAttachmentBasis(fact: FactSnapshot, basis: FactRevisionBasis): boolean {
  if (fact.ref.id !== basis.id) return false;
  if (fact.ref.rev === basis.rev) return fact.accessEpoch === basis.epoch;
  return fact.ref.rev > basis.rev && fact.equivalentSince !== undefined && basis.rev >= fact.equivalentSince.rev &&
    (BigInt(fact.accessEpoch) - BigInt(fact.ref.rev - basis.rev)).toString() === basis.epoch;
}

export function parseWorkbookAttachmentSource(
  fact: FactSnapshot, paperId: string, questionId?: string,
): { readonly mimeType: WorkbookAttachmentMimeType; readonly scope: WorkbookAttachmentScope } | null {
  const envelope = fact.type === sourceFact.type ? tryOr(() => sourceFact.schema.parse(fact.value)) : undefined;
  const original = envelope?.originals[0];
  const binding = envelope?.workbookAttachment;
  if (!envelope || envelope.kind !== 'photo' || envelope.originals.length !== 1 || !original || original.blobRef !== fact.ref.id ||
      !isMimeType(original.mediaType) || !binding || binding.paperId !== paperId ||
      (questionId !== undefined && binding.itemId !== undefined && binding.itemId !== questionId)) return null;
  return { mimeType: original.mediaType, scope: binding.scope };
}

export async function authorizeWorkbookSubmissionAttachments(
  ctx: { readonly learner: string; readonly read: Pick<ReadContext, 'fact'> }, paperId: FactId,
  attachments: WorkbookQuestionAttachments | undefined, requiredPurposes: readonly string[],
): Promise<readonly FactRevisionBasis[] | undefined> {
  if (!attachments) return undefined;
  const basisById = new Map<FactId, FactRevisionBasis>();
  for (const [questionId, entries] of Object.entries(attachments)) {
    for (const entry of entries) {
      const snapshot = await ctx.read.fact(entry.originalId, { mode: 'following' });
      if (snapshot.ref.learner !== ctx.learner) fail(403, '单题附件不属于当前学习者。');
      if (snapshot.ref.rev !== entry.rev) fail(409, '单题图片原件版本或权限已变更，请重新上传后再交卷。');
      if (!parseWorkbookAttachmentSource(snapshot, paperId, questionId)) fail(409, '所选原件不是本题有效的图片附件。');
      if (requiredPurposes.some(req => !allowsPurpose(snapshot.purpose, req))) fail(403, '单题图片原件缺少本次作答所需的用途授权。');
      const existing = basisById.get(entry.originalId);
      if (existing && (existing.rev !== entry.rev || existing.epoch !== snapshot.accessEpoch)) fail(409, '同一原件在本次提交中的版本不一致。');
      basisById.set(entry.originalId, { id: entry.originalId, rev: entry.rev, epoch: snapshot.accessEpoch });
    }
  }
  return [...basisById.values()].sort((a, b) => a.id.localeCompare(b.id));
}

type AttachmentAttemptLike = {
  readonly paperId: string; readonly questionAttachments?: WorkbookQuestionAttachments; readonly basis?: readonly FactRevisionBasis[];
};

export async function readWorkbookQuestionAttachments(
  open: (id: FactId) => Promise<FactSnapshot | null>, attempt: AttachmentAttemptLike, questionId: string,
): Promise<readonly (WorkbookAttachmentEvidence & { readonly basis: FactRevisionBasis })[]> {
  const refs = attempt.questionAttachments?.[questionId];
  if (!refs?.length) return [];
  const basisById = new Map((attempt.basis ?? []).map(entry => [entry.id, entry]));
  const results: (WorkbookAttachmentEvidence & { readonly basis: FactRevisionBasis })[] = [];
  for (const entry of refs) {
    const basis = basisById.get(entry.originalId);
    if (!basis || basis.rev !== entry.rev) continue;
    const snapshot = await open(entry.originalId);
    const parsed = snapshot && matchesWorkbookAttachmentBasis(snapshot, basis)
      ? parseWorkbookAttachmentSource(snapshot, attempt.paperId, questionId) : null;
    if (parsed) results.push({ originalId: entry.originalId, rev: entry.rev, url: workbookAttachmentUrl(entry.originalId), mimeType: parsed.mimeType, basis });
  }
  return results;
}

export async function projectWorkbookAttemptAttachments(
  read: Pick<ReadContext, 'fact'>, attempt: AttachmentAttemptLike, unavailable: (error: unknown) => boolean,
): Promise<WorkbookQuestionAttachmentViews | undefined> {
  if (!attempt.questionAttachments) return undefined;
  const open = memoAsync((id: FactId) => openFactOrNull(read, id, { mode: 'following' }, unavailable).then(fact => fact ?? null));
  const projected: WorkbookQuestionAttachmentViews = {};
  let count = 0;
  for (const questionId of Object.keys(attempt.questionAttachments)) {
    const items = await readWorkbookQuestionAttachments(open, attempt, questionId);
    if (!items.length) continue;
    projected[questionId] = items.map(({ originalId, rev, url }) => ({ originalId, rev, url, available: true }));
    count += items.length;
  }
  return count > 0 ? projected : undefined;
}

function formTextField(form: FormData, field: string): string | undefined {
  const values = form.getAll(field);
  if (!values.length) return undefined;
  if (values.length !== 1 || typeof values[0] !== 'string') fail(400, `表单字段无效或重复：${field}`);
  return values[0];
}

export async function parseWorkbookAttachmentMultipart(
  rawBody: Uint8Array, contentType: string | undefined, headerWatermark?: string,
) {
  if (contentType?.split(';')[0]?.trim().toLowerCase() !== 'multipart/form-data') throw new WorkbookAttachmentMediaError('需要 multipart/form-data 请求。');
  let form: FormData;
  try { form = await new Response(new Uint8Array(rawBody), { headers: { 'Content-Type': contentType } }).formData(); }
  catch { fail(400, '文件表单无法读取。'); }
  const file = form.get('file');
  if (!file || typeof file === 'string' || form.getAll('file').length !== 1) fail(400, '请选择一张图片。');
  const itemId = formTextField(form, 'itemId');
  const requestId = formTextField(form, 'requestId');
  const scope = formTextField(form, 'scope');
  const deletionWatermark = formTextField(form, 'deletionWatermark') ?? headerWatermark;
  return {
    bytes: new Uint8Array(await file.arrayBuffer()), filename: file.name, declaredType: file.type,
    ...(itemId === undefined ? {} : { itemId }), ...(requestId === undefined ? {} : { requestId }),
    ...(scope === undefined ? {} : { scope }), ...(deletionWatermark === undefined ? {} : { deletionWatermark }),
  };
}

export const workbookAttachmentRecordedAt = (fact: FactSnapshot): string | null =>
  tryOr(() => sourceFact.schema.parse(fact.value).recordedAt) ?? null;

export async function verifyWorkbookAttachmentManifestInputs(
  read: Pick<ReadContext, 'fact'>,
  inputs: readonly { readonly kind: string; readonly id?: string; readonly rev?: number; readonly accessEpoch?: string; readonly mode?: string }[],
  unavailable: (error: unknown) => boolean,
): Promise<boolean> {
  for (const input of inputs) {
    if (input.kind !== 'fact' || input.mode !== 'following' || typeof input.id !== 'string' ||
        typeof input.rev !== 'number' || typeof input.accessEpoch !== 'string') return false;
    const basis = parseFactRevisionBasis({ id: input.id, rev: input.rev, epoch: input.accessEpoch });
    const live = await openFactOrNull(read, basis.id, { mode: 'following' }, unavailable);
    if (!live || !matchesWorkbookAttachmentBasis(live, basis)) return false;
  }
  return true;
}
