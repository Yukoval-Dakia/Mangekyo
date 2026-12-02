import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync } from 'fflate';

export type MineruMediaType = 'application/pdf' | 'image/png' | 'image/jpeg';

export function mineruSupports(mediaType: string): mediaType is MineruMediaType {
  return mediaType === 'application/pdf' || mediaType === 'image/png' || mediaType === 'image/jpeg';
}

export type MineruZipImage = { readonly name: string; readonly mediaType: string; readonly bytes: Uint8Array };

export type MineruReadResult =
  | { readonly state: 'pending'; readonly pages: number | null }
  | { readonly state: 'done'; readonly text: string; readonly pages: number | null; readonly layout?: unknown; readonly images?: readonly MineruZipImage[] }
  | { readonly state: 'failed'; readonly message: string };

type SubmitInput = {
  readonly token: string;
  readonly bytes: Buffer;
  readonly mediaType: MineruMediaType;
  readonly dataId: string;
  readonly beforeUpload?: (() => Promise<void>) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetch?: typeof fetch | undefined;
};

type ReadInput = {
  readonly token: string;
  readonly batchId: string;
  readonly dataId: string;
  readonly beforeDownload?: () => Promise<void>;
  readonly signal?: AbortSignal | undefined;
  readonly fetch?: typeof fetch | undefined;
};

type ApiPayload = Record<string, unknown>;
type JsonRecord = Record<string, unknown>;

const defaultApiOrigin = 'https://mineru.net';
const uploadHost = 'mineru.oss-cn-shanghai.aliyuncs.com';
const cdnHost = 'cdn-mineru.openxlab.org.cn';
const dataIdPattern = /^[A-Za-z0-9_.-]{1,128}$/;
const batchPattern = /^[A-Za-z0-9-]{1,128}$/;
const sourceLimit = 200 * 1024 * 1024;
const zipLimit = 100 * 1024 * 1024;
const markdownLimit = 20 * 1024 * 1024;
const layoutLimit = 10 * 1024 * 1024;
const zipImagesLimit = 10 * 1024 * 1024;
const maxZipImages = 32;
const zipImagePattern = /^images\/([A-Za-z0-9._-]+)\.(png|jpe?g|webp)$/i;
const processingStates = new Set(['waiting-file', 'pending', 'running', 'converting']);

function mineruApiOrigin(): string {
  const custom = process.env.MANGEKYO_MINERU_BASE_URL?.trim();
  if (!custom) return defaultApiOrigin;
  try {
    const parsed = new URL(custom);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || hasUserInfo(parsed)) throw new Error();
    return parsed.origin;
  } catch {
    throw new MineruError('MinerU 服务地址无效。');
  }
}

class MineruError extends Error {}

function extensionOf(mediaType: MineruMediaType) {
  if (mediaType === 'application/pdf') return 'pdf';
  if (mediaType === 'image/png') return 'png';
  return 'jpg';
}

function validateDataId(dataId: string) {
  if (!dataIdPattern.test(dataId)) throw new MineruError('MinerU 数据标识无效。');
}

function validateBatchId(batchId: string) {
  if (!batchPattern.test(batchId)) throw new MineruError('MinerU 批次标识无效。');
}

function hasUserInfo(url: URL) {
  return Boolean(url.username || url.password);
}

function validateUploadUrl(value: unknown) {
  if (typeof value !== 'string') throw new MineruError('MinerU 上传地址无效。');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MineruError('MinerU 上传地址无效。');
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== uploadHost ||
    hasUserInfo(url) ||
    url.port !== '' ||
    !url.pathname.startsWith('/api-upload/')
  )
    throw new MineruError('MinerU 上传地址无效。');
  return url;
}

function validateZipUrl(value: unknown) {
  if (typeof value !== 'string') throw new MineruError('MinerU 结果地址无效。');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MineruError('MinerU 结果地址无效。');
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== cdnHost ||
    hasUserInfo(url) ||
    url.port !== '' ||
    url.pathname === '/'
  )
    throw new MineruError('MinerU 结果地址无效。');
  return url;
}

function asRecord(value: unknown): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MineruError('MinerU 响应无效。');
  return value as JsonRecord;
}

async function readJson(response: Response): Promise<JsonRecord> {
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new MineruError('MinerU 响应无效。');
  }
  return asRecord(value);
}

async function apiRequest(
  fetcher: typeof fetch,
  path: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<JsonRecord> {
  let response: Response;
  try {
    response = await fetcher(new URL(path, mineruApiOrigin()), {
      ...init,
      redirect: 'error',
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (error instanceof MineruError) throw error;
    if (signal?.aborted) throw error;
    throw new MineruError('无法连接 MinerU。');
  }
  if (!response.ok) throw new MineruError('MinerU 请求失败。');
  const payload = await readJson(response);
  if (payload.code !== 0) throw new MineruError('MinerU 请求失败。');
  return asRecord(payload.data);
}

function pagesOf(result: JsonRecord) {
  const progress = result.extract_progress;
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) return null;
  const pages = (progress as JsonRecord).total_pages;
  return typeof pages === 'number' && Number.isSafeInteger(pages) && pages >= 0 && pages <= 1000 ? pages : null;
}

function failedMessage(value: unknown) {
  return 'MinerU 解析失败。';
}

function selectedResult(data: JsonRecord, dataId: string): JsonRecord | null {
  const value = data.extract_result;
  if (!Array.isArray(value)) throw new MineruError('MinerU 批次结果无效。');
  if (value.length !== 1 || !value[0] || typeof value[0] !== 'object' || Array.isArray(value[0]))
    throw new MineruError('MinerU 批次结果无效。');
  const result = value[0] as JsonRecord;
  if (result.data_id === undefined && processingStates.has(String(result.state))) return null;
  if (result.data_id !== dataId) throw new MineruError('MinerU 批次结果无效。');
  return result;
}

async function downloadZip(
  fetcher: typeof fetch,
  url: URL,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: 'GET',
      redirect: 'error',
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new MineruError('无法下载 MinerU 结果。');
  }
  if (!response.ok) throw new MineruError('无法下载 MinerU 结果。');
  if (!response.body) throw new MineruError('无法下载 MinerU 结果。');
  const declared = Number(response.headers.get('content-length'));
  if (Number.isSafeInteger(declared) && declared > zipLimit)
    throw new MineruError('MinerU 结果过大。');

  const reader = response.body.getReader();
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > zipLimit) {
        await reader.cancel().catch(() => undefined);
        throw new MineruError('MinerU 结果过大。');
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (signal?.aborted) throw error;
    if (error instanceof MineruError) throw error;
    throw new MineruError('无法下载 MinerU 结果。');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  const zip = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    zip.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return zip;
}

function readBundle(zip: Uint8Array): { readonly text: string; readonly layout?: unknown; readonly images?: readonly MineruZipImage[] } {
  let selected = false;
  let layoutName: string | null = null;
  let imageBytes = 0;
  let imageCount = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zip, {
      filter(file) {
        const validCompression = file.compression === 0 || file.compression === 8;
        if (file.name === 'full.md') {
          if (selected || !validCompression || file.size > zipLimit || file.originalSize === 0 || file.originalSize > markdownLimit)
            throw new MineruError('MinerU 结果包无效。');
          selected = true;
          return true;
        }
        if ((file.name === 'content_list.json' || file.name === 'middle.json') && !layoutName && validCompression &&
            file.size <= zipLimit && file.originalSize > 0 && file.originalSize <= layoutLimit) {
          layoutName = file.name;
          return true;
        }
        if (zipImagePattern.test(file.name) && validCompression && imageCount < maxZipImages &&
            file.originalSize > 0 && imageBytes + file.originalSize <= zipImagesLimit) {
          imageCount += 1;
          imageBytes += file.originalSize;
          return true;
        }
        return false;
      },
    });
  } catch (error) {
    if (error instanceof MineruError) throw error;
    throw new MineruError('MinerU 结果包无效。');
  }
  const markdown = files['full.md'];
  if (!markdown) throw new MineruError('MinerU 结果缺少 full.md。');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(markdown);
  } catch {
    throw new MineruError('MinerU 结果不是有效的 UTF-8。');
  }
  let layout: unknown;
  if (layoutName && files[layoutName]) {
    try { layout = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files[layoutName]!)); } catch { /* 忽略损坏布局文件 */ }
  }
  const images: MineruZipImage[] = [];
  for (const [name, bytes] of Object.entries(files)) {
    const match = zipImagePattern.exec(name);
    if (!match) continue;
    const ext = match[2]!.toLowerCase();
    images.push({ name, mediaType: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg', bytes });
  }
  return { text, ...(layout !== undefined ? { layout } : {}), ...(images.length > 0 ? { images } : {}) };
}

export async function submitMineru(input: SubmitInput): Promise<string> {
  const { token, bytes, mediaType, dataId, beforeUpload, signal, fetch: providedFetch } = input;
  validateDataId(dataId);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > sourceLimit)
    throw new MineruError('MinerU 文件无效或超过大小限制。');
  const filename = `document.${extensionOf(mediaType)}`;
  const fetcher = providedFetch ?? fetch;
  const data = await apiRequest(
    fetcher,
    '/api/v4/file-urls/batch',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: [{ name: filename, data_id: dataId, is_ocr: true }],
        model_version: 'vlm',
      }),
    },
    signal,
  );
  const batchId = data.batch_id;
  if (typeof batchId !== 'string') throw new MineruError('MinerU 批次标识无效。');
  validateBatchId(batchId);
  const fileUrls = data.file_urls;
  if (!Array.isArray(fileUrls) || fileUrls.length !== 1)
    throw new MineruError('MinerU 上传响应无效。');
  const uploadUrl = validateUploadUrl(fileUrls[0]);
  if (beforeUpload) await beforeUpload();

  let response: Response;
  try {
    response = await fetcher(uploadUrl, {
      method: 'PUT',
      body: new Uint8Array(bytes),
      redirect: 'error',
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new MineruError('MinerU 文件上传失败。');
  }
  if (!response.ok) throw new MineruError('MinerU 文件上传失败。');
  return batchId;
}

export async function readMineru(input: ReadInput): Promise<MineruReadResult> {
  const { token, batchId, dataId, signal, fetch: providedFetch } = input;
  validateBatchId(batchId);
  validateDataId(dataId);
  const fetcher = providedFetch ?? fetch;
  const data = await apiRequest(
    fetcher,
    `/api/v4/extract-results/batch/${encodeURIComponent(batchId)}`,
    { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
    signal,
  );
  if (data.batch_id !== batchId) throw new MineruError('MinerU 批次结果无效。');
  const result = selectedResult(data, dataId);
  if (!result) return { state: 'pending', pages: null };
  const pages = pagesOf(result);
  if (processingStates.has(String(result.state))) return { state: 'pending', pages };
  if (result.state === 'failed') return { state: 'failed', message: failedMessage(result.err_msg) };
  if (result.state !== 'done') throw new MineruError('MinerU 批次状态无效。');
  const zipUrl = validateZipUrl(result.full_zip_url);
  await input.beforeDownload?.();
  const zip = await downloadZip(fetcher, zipUrl, signal);
  if (zip.byteLength === 0 || zip.byteLength > zipLimit) throw new MineruError('MinerU 结果过大。');
  const bundle = readBundle(zip);
  if (bundle.text.length > markdownLimit) throw new MineruError('MinerU 结果过大。');
  return { state: 'done', ...bundle, pages };
}

export { MineruError };

/** Poll the existing batch. The caller confirms that its original authority is current before each read. */
export async function pollMineru(read: typeof readMineru, input: Pick<ReadInput, 'token' | 'batchId' | 'dataId' | 'beforeDownload'>,
  isCurrent: () => Promise<boolean>, intervalMs: number) {
  const signal = AbortSignal.timeout(120_000);
  while (await isCurrent()) {
    const result = await read({ ...input, signal });
    if (result.state !== 'pending') return await isCurrent() ? result : undefined;
    await delay(intervalMs, undefined, { signal });
  }
  return undefined;
}

export function mineruSubmissionFailure(
  submission: { readonly kind: 'unverified' } | { readonly kind: 'unknown' } | { readonly kind: 'done'; readonly result: unknown },
): string | null {
  if (submission.kind === 'unverified') return '旧上传记录缺少核对删除范围的依据，已停止轮询和重传。';
  if (submission.kind === 'unknown') return '无法确认 MinerU 是否收到原件，已停止自动重传。你可以查看原件或手动更正。';
  if (submission.result === null) return '本地原件无法读取，未发送给 MinerU。';
  if (submission.result === false) return '任务已中止，未向 MinerU 发送原件。';
  return null;
}

export async function submitMineruChecked(
  submit: typeof submitMineru,
  input: {
    readonly token: string;
    readonly dataId: string;
    readonly mediaType: MineruMediaType;
    readonly readBytes: () => Promise<Buffer | null>;
    readonly checkCurrent: () => Promise<void>;
    readonly isStopped: (error: unknown) => boolean;
  },
): Promise<string | null | false> {
  const bytes = await input.readBytes();
  if (bytes === null) return null;
  let stoppedBeforeUpload = false;
  const beforeUpload = async () => {
    try { await input.checkCurrent(); }
    catch (error) { stoppedBeforeUpload = input.isStopped(error); throw error; }
  };
  try {
    await beforeUpload();
    return await submit({ token: input.token, dataId: input.dataId, bytes, mediaType: input.mediaType, beforeUpload, signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    if (stoppedBeforeUpload) return false;
    throw error;
  }
}
