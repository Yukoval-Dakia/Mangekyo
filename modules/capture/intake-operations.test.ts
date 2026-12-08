import { describe, expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel';
import {
  detectMagicDocument, estimatePdfPageCount, isWebpMagicBytes, MAX_LONG_PDF_PAGES, PDF_PAGE_BATCH_SIZE,
  planPdfPageBatches, prepareIntakeAppendPages, prepareIntakeCapture, prepareIntakeMultiPageCapture,
  processPdfPageBatches,
} from './intake-operations.ts';

const sha = 'b'.repeat(64);
const materialId = factId('B'.repeat(26));
const intakeId = factId('C'.repeat(26));
const makeWebp = (payload = 'VP8X\x00\x00\x00\x00') =>
  Uint8Array.from(Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'ascii'), Buffer.from(payload, 'ascii')]));
const makePdf = (pages: number, withTree = true) => {
  const tree = withTree ? `1 0 obj << /Type /Pages /Count ${pages} /Kids [] >> endobj\n` : '';
  const leaves = withTree ? '' : Array.from({ length: pages }, (_, i) => `${i + 2} 0 obj << /Type /Page >> endobj\n`).join('');
  return Uint8Array.from(Buffer.from(`%PDF-1.7\n${tree}${leaves}%%EOF`, 'latin1'));
};
const makeDeps = (identify: (b: Uint8Array, ext: string, declared: unknown) => { kind: string; mediaType: string } | null) => ({
  isBuffer: (v: unknown): boolean => v instanceof Uint8Array,
  parseWatermark: () => '0',
  materialIdFor: () => materialId,
  identify,
  sha256: () => sha,
});

describe('WebP magic-byte detection in intake-operations', () => {
  it('recognizes RIFF....WEBP magic bytes and rejects non-WebP RIFF containers', () => {
    expect(isWebpMagicBytes(makeWebp())).toBe(true);
    expect(detectMagicDocument(makeWebp())).toEqual({ kind: 'image', mediaType: 'image/webp' });
    expect(isWebpMagicBytes(Uint8Array.from(Buffer.from('RIFF\x24\x00\x00\x00WAVE', 'ascii')))).toBe(false);
    expect(isWebpMagicBytes(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0]))).toBe(false);
    expect(detectMagicDocument(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))).toBeNull();
  });

  it('detects WebP across single, multi-page, and append-pages even when local identify returns null or text', () => {
    const webp = makeWebp();
    const nullDeps = makeDeps(() => null);
    const single = prepareIntakeCapture({ requestId: 'webp-single-1', filename: 'exam.webp', bytes: webp }, nullDeps);
    expect(single.detected).toEqual({ kind: 'image', mediaType: 'image/webp' });
    expect(single.original.mediaType).toBe('image/webp');
    expect(single.pdfBatchPlan).toBeUndefined();

    const textMisclassDeps = makeDeps(() => ({ kind: 'text', mediaType: 'text/plain' }));
    const multi = prepareIntakeMultiPageCapture({
      requestId: 'webp-multi-1',
      pages: [{ filename: 'p1.webp', bytes: webp }, { filename: 'p2.webp', bytes: webp }],
    }, textMisclassDeps);
    expect(multi.originals.map(o => o.mediaType)).toEqual(['image/webp', 'image/webp']);

    const append = prepareIntakeAppendPages({
      materialId, requestId: 'webp-append-1', expectedRev: 1,
      pages: [{ filename: 'p3.webp', bytes: webp }],
    }, () => intakeId, nullDeps);
    expect(append.pages[0]?.original.mediaType).toBe('image/webp');
  });
});

describe('Long PDF (>6 pages) estimation and streaming batch processing', () => {
  it('estimates PDF page counts from /Pages /Count or leaf /Page objects and ignores non-PDF bytes', () => {
    expect(estimatePdfPageCount(makePdf(14, true))).toBe(14);
    expect(estimatePdfPageCount(makePdf(9, false))).toBe(9);
    expect(estimatePdfPageCount(makeWebp())).toBeNull();
  });

  it('plans 6-page batches, caps extreme PDFs at MAX_LONG_PDF_PAGES, and attaches pdfBatchPlan only when >6 pages', () => {
    const plan = planPdfPageBatches(14);
    expect(plan).toMatchObject({ totalPages: 14, processedPages: 14, truncated: false, batchSize: PDF_PAGE_BATCH_SIZE });
    expect(plan.batches.map(b => b.pageNumbers)).toEqual([
      [1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12], [13, 14],
    ]);

    const capped = planPdfPageBatches(MAX_LONG_PDF_PAGES + 35);
    expect(capped.processedPages).toBe(MAX_LONG_PDF_PAGES);
    expect(capped.truncated).toBe(true);
    expect(capped.batches.length).toBe(Math.ceil(MAX_LONG_PDF_PAGES / PDF_PAGE_BATCH_SIZE));
    expect(() => planPdfPageBatches(0)).toThrow(/PDF 页数无效/);

    const pdfDeps = makeDeps(() => ({ kind: 'pdf', mediaType: 'application/pdf' }));
    const shortPdf = prepareIntakeCapture({ requestId: 'pdf-short', filename: 'short.pdf', bytes: makePdf(6) }, pdfDeps);
    expect(shortPdf.pdfBatchPlan).toBeUndefined();

    const longPdf = prepareIntakeCapture({ requestId: 'pdf-long', filename: 'long.pdf', bytes: makePdf(14) }, pdfDeps);
    expect(longPdf.pdfBatchPlan?.batches.length).toBe(3);
    expect(longPdf.pdfBatchPlan?.totalPages).toBe(14);
  });

  it('processes PDF batches sequentially with failure isolation and AbortSignal cancellation', async () => {
    let active = 0;
    let peak = 0;
    const seen: number[][] = [];
    const result = await processPdfPageBatches(14, async batch => {
      active += 1;
      peak = Math.max(peak, active);
      seen.push([...batch.pageNumbers]);
      await new Promise(resolve => setTimeout(resolve, 2));
      active -= 1;
      if (batch.batchIndex === 1) throw new Error('batch-2-timeout');
      return batch.pageNumbers.map(p => `page-${p}`);
    });
    expect(peak).toBe(1);
    expect(seen).toEqual([[1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12], [13, 14]]);
    expect(result.items).toEqual(['page-1', 'page-2', 'page-3', 'page-4', 'page-5', 'page-6', 'page-13', 'page-14']);
    expect(result.failedBatches).toEqual([{ batchIndex: 1, startPage: 7, endPage: 12, error: 'batch-2-timeout' }]);

    const controller = new AbortController();
    await expect(processPdfPageBatches(14, async batch => {
      if (batch.batchIndex === 0) controller.abort(new Error('cancelled'));
      return [batch.batchIndex];
    }, { signal: controller.signal })).rejects.toThrow(/cancelled/);
  });
});
