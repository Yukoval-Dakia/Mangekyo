import { factId, type ReadContext } from '@mangekyo/kernel';
import { captureObject, captureText, sha256, sha256Hex } from './parse.ts';

export const freezeAnchoredPdf = 'capture.freezeAnchoredPdf';
const pdfArchive = Symbol.for('@mangekyo/module-capture/clean-pdf');
type ArchiveRead = ReadContext & { readonly [pdfArchive]?: string };
const maxPdfBytes = 8 * 1024 * 1024;

export function bindCleanPdf(read: ReadContext, data: string): ReadContext {
  return Object.assign({}, read, { [pdfArchive]: data }) as ArchiveRead;
}

export function cleanPdfInput(input: unknown) {
  const row = captureObject(input);
  return { issuanceId: factId(captureText(row.issuanceId, '发卷标识', 26)), layoutHash: sha256(row.layoutHash), sha256: sha256(row.sha256) };
}

export function storedCleanPdf(input: unknown) {
  const { data, sha256: hash } = captureObject(input);
  if (typeof data !== 'string' || !data.startsWith('JVBERi0') || data.length > Math.ceil(maxPdfBytes / 3) * 4) {
    throw new Error('冻结 PDF 无效。');
  }
  return { data, sha256: sha256(hash) };
}

export async function cleanPdfBytes(read: ReadContext, hash: string) {
  const { data } = storedCleanPdf({ data: (read as ArchiveRead)[pdfArchive], sha256: hash });
  const decoded = atob(data);
  if (decoded.length > maxPdfBytes || !decoded.startsWith('%PDF-')) throw new Error('没有可冻结的干净 PDF。');
  const actual = await sha256Hex(Uint8Array.from(decoded, byte => byte.charCodeAt(0)));
  if (actual !== hash) throw new Error('干净 PDF 摘要不符。');
  return { data, sha256: actual };
}
