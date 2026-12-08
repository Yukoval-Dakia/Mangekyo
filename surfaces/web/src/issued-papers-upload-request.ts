import { ApiError, apiFetch, requestId } from './api';
import { synchronizeDeletion, validWatermark, verifyGenerationReceipt } from './deletion-watermark';

export const returnPurposes = {
  storage: '仅保存原件',
  learning: '用于学习',
  teaching: '用于教学',
  'background-research': '用于后台研究',
};
export type ReturnPurpose = keyof typeof returnPurposes;
export type Upload = { issuanceId: string; page: number; retryId?: string; purpose: ReturnPurpose; file: File };
type Binding = { requestId: string; deletionWatermark: string };
export type UploadIntent = Binding & { key: string };
export type ReturnReceipt = {
  intent: 'paper-return'; id: string; revision: number; title: string; source: { id: string; rev: number };
  issuanceId: string; page: number; original: 0; runId: string; rev: number; independence: 'unknown'; created: boolean;
};

async function fingerprint(bytes: Uint8Array<ArrayBuffer>) {
  // Plain HTTP LAN lacks SubtleCrypto; local lookup never replaces server byte verification.
  if (!crypto.subtle) {
    let hash = 2166136261;
    for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
    return `${bytes.length}-${(hash >>> 0).toString(16)}`;
  }
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('');
}

export async function bindUpload(upload: Upload): Promise<UploadIntent> {
  const { issuanceId, page, retryId, purpose, file } = upload;
  const identity = [issuanceId, page, retryId ?? null, purpose, file.name, file.type, await fingerprint(new Uint8Array(await file.arrayBuffer()))];
  const key = 'mangekyo:paper-return:' + await fingerprint(new TextEncoder().encode(JSON.stringify(identity)));
  async function bind() {
    const existing = localStorage.getItem(key);
    if (existing !== null) {
      const value: Binding = JSON.parse(existing);
      if (!value?.requestId || !validWatermark(value.deletionWatermark)) throw new Error('原上传请求无法核对。');
      return { key, requestId: value.requestId, deletionWatermark: value.deletionWatermark };
    }
    const binding = { requestId: requestId(), deletionWatermark: await synchronizeDeletion() };
    localStorage.setItem(key, JSON.stringify(binding));
    return { key, ...binding };
  }
  return navigator.locks ? navigator.locks.request(key, bind) : bind();
}

export function forgetUpload(intent: UploadIntent) {
  const current = localStorage.getItem(intent.key);
  if (current && JSON.parse(current)?.requestId === intent.requestId) localStorage.removeItem(intent.key);
}

const isPositiveInt = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 1;

export async function submitUpload(upload: Upload, intent: UploadIntent): Promise<ReturnReceipt> {
  const form = new FormData();
  const fields: Record<string, string | Blob> = {
    intent: 'paper-return', file: upload.file, issuanceId: upload.issuanceId,
    page: String(upload.page), purpose: upload.purpose, requestId: intent.requestId, deletionWatermark: intent.deletionWatermark,
    ...(upload.retryId ? { retryId: upload.retryId } : {}),
  };
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  const response = await apiFetch('/api/intake', { method: 'POST', body: form });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof error?.error === 'string' ? error.error : undefined, typeof error?.code === 'string' ? error.code : undefined);
  }
  verifyGenerationReceipt(response, intent.deletionWatermark);
  const receipt: ReturnReceipt = await response.json();
  if (response.status !== 201 || receipt?.intent !== 'paper-return' || receipt.issuanceId !== upload.issuanceId ||
      receipt.page !== upload.page || receipt.original !== 0 || receipt.independence !== 'unknown' ||
      !receipt.id || receipt.source?.id !== receipt.id || !isPositiveInt(receipt.source.rev) || !isPositiveInt(receipt.revision) ||
      !receipt.runId || (upload.retryId && receipt.runId !== upload.retryId) || !isPositiveInt(receipt.rev) ||
      typeof receipt.created !== 'boolean' || typeof receipt.title !== 'string') {
    throw new Error('回执与本次上传不符，请用原请求核对。');
  }
  return receipt;
}
