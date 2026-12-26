import type { IncomingMessage } from 'node:http';
import { isFactNotFound, isRecord, LifecycleError } from '@mangekyo/kernel/host-api';
import { intakeFileLimit, intakeMultiPageBodyLimit, maxIntakePhotoPages } from '@mangekyo/module-capture/views/intake-document';
import { IntakeInputError } from '@mangekyo/module-capture/views/intake-operations';
import { readHttpBody, requestErrorBody } from './http-kit.ts';
import { fieldError, RequestError, submittedWatermark, ulidPattern } from './identity.ts';

type IntakeRoute =
  | { readonly kind: 'lifecycle' | 'options' | 'intake' | 'voice' | 'voice-confirm' }
  | { readonly kind: 'erasure' | (typeof materialActions)[keyof typeof materialActions]['kind']; readonly id: string }
  | { readonly kind: 'original-page'; readonly id: string; readonly page: number }
  | { readonly kind: 'method-not-allowed'; readonly error: string };
const materialPathPattern = new RegExp(`^/api/materials/(${ulidPattern})(?:/([a-z-]+))?$`);
const materialPageOriginalPattern = new RegExp(`^/api/materials/(${ulidPattern})/pages/([1-9]\\d*)/original$`);
const materialActions = {
  '': { method: 'GET', kind: 'material-read', denied: '这个材料入口只接受读取。' },
  import: { method: 'GET', kind: 'material-read', denied: '这份材料的元数据只接受读取。' },
  original: { method: 'GET', kind: 'original', denied: '原件只接受下载。' },
  pages: { method: 'POST', kind: 'append-pages', denied: '续拍加页只接受提交。' },
  correction: { method: 'POST', kind: 'correction', denied: '更正只接受提交。' },
  'research-permission': { method: 'PUT', kind: 'research-permission', denied: '这个入口只接受用途设置。' },
  'receipt-concept': { method: 'POST', kind: 'receipt-concept', denied: '概念改挂只接受提交。' },
  'enable-learning': { method: 'POST', kind: 'enable-learning', denied: '学习用途只接受提交。' },
  'retry-vision': { method: 'POST', kind: 'retry-vision', denied: '视觉重识别只接受提交。' },
} as const;
export function parseIntakeRoute(pathname: string, method: string | undefined): IntakeRoute | null {
  if (pathname === '/api/lifecycle' && method === 'GET') return { kind: 'lifecycle' };
  if (pathname === '/api/intake/options' && method === 'GET') return { kind: 'options' };
  if (pathname === '/api/intake') {
    return method === 'POST' ? { kind: 'intake' } : { kind: 'method-not-allowed', error: '这个入口只接受交入请求。' };
  }
  if (pathname === '/api/intake/voice' || pathname === '/api/intake/voice/confirm') {
    if (method !== 'POST') return { kind: 'method-not-allowed', error: '这个入口只接受口述提交。' };
    return { kind: pathname.endsWith('/confirm') ? 'voice-confirm' : 'voice' };
  }
  const pageMatch = materialPageOriginalPattern.exec(pathname);
  if (pageMatch?.[1] && pageMatch[2]) {
    const page = Number(pageMatch[2]);
    if (!Number.isSafeInteger(page) || page < 1 || page > maxIntakePhotoPages) return null;
    return method === 'GET' ? { kind: 'original-page', id: pageMatch[1], page }
      : { kind: 'method-not-allowed', error: '分页原件只接受下载。' };
  }
  const match = materialPathPattern.exec(pathname);
  if (!match?.[1]) return null;
  const [, id, action = ''] = match;
  if (action === 'erasure') return method === 'POST' ? { kind: 'erasure', id } : null;
  const entry = materialActions[action as keyof typeof materialActions];
  return entry ? (method === entry.method ? { kind: entry.kind, id } : { kind: 'method-not-allowed', error: entry.denied }) : null;
}

export function originalDownloadHeaders(original: { readonly name: string; readonly mediaType: string }, size: number) {
  const ascii = (original.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').replace(/\.+$/g, '_') || 'document').slice(0, 120);
  const rfc5987 = encodeURIComponent(original.name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  return {
    'Content-Type': original.mediaType, 'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987}`,
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Content-Length': String(size),
  };
}

function intakeFormText(form: FormData, field: string): string | undefined {
  const values = form.getAll(field);
  if (values.length === 0) return undefined;
  if (values.length !== 1 || typeof values[0] !== 'string') throw fieldError(field, '交入表单包含重复或无效的字段：' + field, values);
  return values[0];
}

function multipartFiles(form: FormData, allowMultiple = true): readonly File[] {
  const single = form.getAll('file');
  const multi = form.getAll('files');
  if (single.length > 0 && multi.length > 0)
    throw fieldError('files', '请统一使用 file 或 files 字段上传文件，不要混用。', multi);
  const raw = single.length > 0 ? single : multi;
  const field = single.length > 0 || !allowMultiple ? 'file' : 'files';
  if (raw.some(v => !v || typeof v === 'string')) throw fieldError(field, '文件表单字段无效。', raw);
  const files = raw as File[];
  if (files.length === 0 || (!allowMultiple && files.length !== 1)) throw fieldError(field, '请选择一个文件。', files[0]);
  return files;
}

export function parseMultipartIntakeForm(form: FormData, hasPapers: boolean, allowMultiple = true) {
  const files = multipartFiles(form, allowMultiple);
  const field = (name: string) => intakeFormText(form, name);
  const watermark = submittedWatermark({ deletionWatermark: field('deletionWatermark') });
  const intent = field('intent');
  const baseFields = {
    ...(intent === 'exam-return' && { examReturn: true as const, examReturnedAt: field('examReturnedAt') }),
    deletionWatermark: watermark, requestId: field('requestId'), title: field('title'), learnerNote: field('learnerNote'),
    extraction: field('extraction'), purposePreset: field('purposePreset'), expiresAt: field('expiresAt'),
  };
  const singleFields = (file: File) => ({ ...baseFields, filename: file.name, declaredType: file.type });
  if (intent === 'paper-return' && hasPapers) {
    if (baseFields.purposePreset !== undefined || baseFields.expiresAt !== undefined) throw new RequestError(400, '纸卷拍回使用独立的授权入口。');
    if (files.length !== 1) throw new RequestError(400, '纸卷拍回单次仅支持上传一个文件。');
    return {
      kind: 'paper-return' as const, file: files[0]!,
      fields: {
        ...singleFields(files[0]!), issuanceId: field('issuanceId'), page: field('page'),
        purpose: field('purpose'), retryId: field('retryId'),
      },
    };
  }
  if (intent === undefined || (intent === 'exam-return' && allowMultiple)) {
    if (intent === 'exam-return' && files.some(file => file.type === 'text/uri-list')) {
      throw new RequestError(400, '请提交返卷原件，不能只交链接。');
    }
    if (files.length === 1) return { kind: 'capture' as const, file: files[0]!, fields: singleFields(files[0]!) };
    if (files.length > maxIntakePhotoPages) throw new RequestError(400, `单次最多合并 ${maxIntakePhotoPages} 页试卷照片。`);
    return { kind: 'capture-pages' as const, files, fields: baseFields };
  }
  throw new RequestError(400, '交入用途无效。');
}

export function parseMultipartAppendPagesForm(form: FormData) {
  const files = multipartFiles(form);
  if (files.length >= maxIntakePhotoPages) throw new RequestError(400, `单次续拍最多追加 ${maxIntakePhotoPages - 1} 页照片。`);
  const parsePosInt = (raw: string | undefined) => (raw !== undefined && /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN);
  const expectedMaterialRevRaw = intakeFormText(form, 'expectedMaterialRev');
  return {
    files, requestId: intakeFormText(form, 'requestId'), expectedRev: parsePosInt(intakeFormText(form, 'expectedRev')),
    ...(expectedMaterialRevRaw === undefined ? {} : { expectedMaterialRev: parsePosInt(expectedMaterialRevRaw) }),
  };
}

export const readBody = (request: IncomingMessage, limit: number) =>
  readHttpBody(request, limit, () => new RequestError(413, '请求内容过长。'));

async function readMultipart(request: IncomingMessage, limit: number, invalidMessage: string) {
  const bytes = await readBody(request, limit + 512 * 1024);
  const headers = { 'Content-Type': request.headers['content-type'] ?? '' };
  try { return await new Response(new Uint8Array(bytes), { headers }).formData(); }
  catch { throw new RequestError(400, invalidMessage, 'invalid_body'); }
}

const readPages = (files: readonly File[]) => Promise.all(files.map(async file => ({
  filename: file.name, declaredType: file.type, bytes: Buffer.from(await file.arrayBuffer()),
})));

export async function readIntakeAppendPages(request: IncomingMessage) {
  const form = await readMultipart(request, intakeMultiPageBodyLimit, '续拍表单无法读取。');
  const { files, ...fields } = parseMultipartAppendPagesForm(form);
  return { ...fields, pages: await readPages(files) };
}

export const intakeContentType = (request: IncomingMessage) => request.headers['content-type']?.split(';', 1)[0] ?? '';

async function readHeaderUpload(request: IncomingMessage, declaredType: string) {
  const { headers } = request;
  const requestId = headers['x-request-id'];
  if (typeof requestId !== 'string' || requestId.trim() === '') throw fieldError('requestId', '这次操作无效，请重试。', requestId);
  const deletionWatermark = submittedWatermark({ deletionWatermark: headers['x-deletion-watermark'] });
  const decode = (value: string | string[] | undefined) => typeof value === 'string'
    ? new TextDecoder().decode(Buffer.from(value, 'latin1')) : undefined;
  return {
    requestId, deletionWatermark, title: decode(headers['x-title']), learnerNote: decode(headers['x-learner-note']),
    filename: decode(headers['x-filename']), declaredType, extraction: headers['x-intake-extraction'],
    purposePreset: headers['x-intake-purpose-preset'], expiresAt: headers['x-intake-expires-at'],
    bytes: await readBody(request, intakeFileLimit),
  };
}

export async function readIntakeUpload(request: IncomingMessage, target: 'intake' | 'with-papers' | 'blind-drop') {
  const mediaType = intakeContentType(request).toLowerCase();
  if (mediaType !== 'multipart/form-data') {
    return { kind: 'capture' as const, multipart: false, input: await readHeaderUpload(request, mediaType) };
  }
  const multiple = target !== 'blind-drop';
  const form = await readMultipart(request, multiple ? intakeMultiPageBodyLimit : intakeFileLimit, '文件表单无法读取。');
  const parsed = parseMultipartIntakeForm(form, target === 'with-papers', multiple);
  if (parsed.kind === 'capture-pages') return { kind: parsed.kind, input: { ...parsed.fields, pages: await readPages(parsed.files) } };
  const bytes = Buffer.from(await parsed.file.arrayBuffer());
  if (parsed.kind === 'paper-return') return { kind: parsed.kind, input: { ...parsed.fields, bytes } };
  return { kind: parsed.kind, multipart: true, input: { ...parsed.fields, bytes } };
}

export const isPendingVisionIntakeResult = (result: unknown): boolean =>
  isRecord(result) && result.requestedExtraction === 'vision_llm' &&
  isRecord(result.extraction) && result.extraction.status === 'pending';

export type IntakeErrorOptions = {
  readonly includeCode?: boolean;
  readonly syntaxMessage?: string | undefined;
  readonly notFoundAs404?: boolean;
};

const inputStatus = { invalid: 400, 'confirmation-required': 403, missing: 404, 'too-large': 413, unsupported: 415 };

export function readIntakeValue<T>(read: () => T): T {
  try { return read(); }
  catch (error) {
    if (error instanceof IntakeInputError) {
      throw new RequestError(inputStatus[error.reason], error.message, error.field ? 'invalid_field' : undefined, error.field);
    }
    throw error;
  }
}

export function formatIntakeErrorResponse(error: unknown, fallback: string, options?: IntakeErrorOptions) {
  if (options?.syntaxMessage && error instanceof SyntaxError) {
    return { status: 400, body: requestErrorBody(400, options.syntaxMessage, 'invalid_body') };
  }
  if (error instanceof IntakeInputError) {
    const status = inputStatus[error.reason];
    return { status, body: requestErrorBody(status, error.message, error.field ? 'invalid_field' : undefined, error.field) };
  }
  if (error instanceof RequestError) {
    const code = error.status === 400 || options?.includeCode ? error.responseCode : undefined;
    return { status: error.status, body: requestErrorBody(error.status, error.message, code, error.field) };
  }
  if (error instanceof LifecycleError) {
    const code = error.status === 400 || options?.includeCode ? error.code : undefined;
    const field = 'field' in error && typeof error.field === 'string' ? error.field : undefined;
    return { status: error.status, body: requestErrorBody(error.status, error.message, code, field) };
  }
  if (options?.notFoundAs404) {
    if (error instanceof SyntaxError) return { status: 400, body: requestErrorBody(400, error.message, 'invalid_body') };
    if (isFactNotFound(error) || (error instanceof Error && error.name === 'FactNotFoundError')) {
      return { status: 404, body: { error: error.message } };
    }
  }
  return { status: 500, body: { error: fallback } };
}
