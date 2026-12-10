import { describe, expect, it } from 'vitest';
import { factId, stableId, type FactId } from '@mangekyo/kernel';
import {
  estimatePdfPageCount,
  formatIntakeErrorResponse,
  isExpectedCloudCompletion,
  matchesCaptureReplay,
  matchesMultiPageCaptureReplay,
  mergeLocalPageExtractions,
  originalDownloadHeaders,
  parseIntakeErasureRequest,
  parseIntakeRoute,
  parseMultipartAppendPagesForm,
  parseMultipartIntakeForm,
  planIntakeErasureTarget,
  planPdfPageBatches,
  prepareIntakeAppendPages,
  prepareIntakeCapture,
  prepareIntakeMultiPageCapture,
  prepareIntakeCorrection,
  prepareIntakeVisionRetry,
  processPdfPageBatches,
  resolveCaptureExtraction,
  isBlindDropMedia,
  isBlindDropUpload,
} from './views/intake-operations.ts';
import { RequestError } from './views/request.ts';
import { retainedWithoutExtraction, type IntakeExtraction } from './views/intake-document.ts';
import { alignBlindDropRegion } from './views/blind-drop-alignment.ts';
import { bindBlindDropDiagramCrops, parseBlindDropOcr } from './views/blind-drop.ts';
import { examPostmortem } from './views/exam-postmortem.ts';
import type { PaperProcessPage, PaperProcessStep } from './views/paper-process.ts';
import { paperBox, paperPageItems, paperProcessPages, paperRedLoss } from './views/paper-process.ts';
import {
  inferSchoolPulseMetadataFromText,
  normalizeSchoolPulseMeta,
  parseStructuredPaperOcr,
  renderStructuredPaperMarkdown,
  structuredPaperToDrafts,
  validateStructuredPaperDrafts,
} from './views/vision-paper-ocr.ts';
import {
  extractionWorkKey,
  parseExtractionKey,
  parseExtractionWorkKey,
  settleExtraction,
  adaptAnkiSource,
  adaptLocalSource,
  adaptPublicLinkSource,
  adaptVisualSource,
} from './views/extraction-pipeline.ts';
import type { Revision } from '@mangekyo/kernel';
import { resolvePaperReturnSelection } from './views/intake-operations.ts';
import { assessPaperProcess, executionFingerprint, wisePaperFeedback } from './views/paper-process-assessment.ts';

const SHA = 'a'.repeat(64);
const hash = () => SHA;
const ulid = (ch: string) => ch.repeat(26);
const pngIdentify = () => ({ kind: 'photo', mediaType: 'image/png' });
const textIdentify = () => ({ kind: 'text', mediaType: 'text/plain' });
const tinyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe('adversarial PDF estimation and batching', () => {
  const pdfBytes = (body: string) => Uint8Array.from(Buffer.from(`%PDF-1.7\n${body}\n%%EOF`, 'latin1'));

  it('prefers the largest page-tree count over naive leaf counts and ignores malformed trees', () => {
    const mixed = pdfBytes([
      '1 0 obj << /Type /Pages /Count 3 /Kids [] >> endobj',
      '2 0 obj << /Type /Page >> endobj',
      '3 0 obj << /Type /Page >> endobj',
    ].join('\n'));
    expect(estimatePdfPageCount(mixed)).toBe(3);
    const noCount = pdfBytes('1 0 obj << /Type /Pages /Kids [] >> endobj\n2 0 obj << /Type /Page >> endobj');
    expect(estimatePdfPageCount(noCount)).toBe(1);
    const empty = pdfBytes('1 0 obj << /Type /Catalog >> endobj');
    expect(estimatePdfPageCount(empty)).toBeNull();
    expect(estimatePdfPageCount(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBeNull();
    expect(estimatePdfPageCount(new Uint8Array([1, 2, 3, 4, 5, 6]))).toBeNull();
    const deep = pdfBytes('1 0 obj << /Type /Pages /Count 2 /Kids [2 0 R] >>\n2 0 obj << /Type /Pages /Count 9 /Kids [] >>');
    expect(estimatePdfPageCount(deep)).toBe(9);
  });

  it('clamps batch options into safe bounds and rejects invalid totals', () => {
    const clamped = planPdfPageBatches(20, { batchSize: 999, maxPages: 999 });
    expect(clamped.batchSize).toBe(6);
    expect(clamped.processedPages).toBe(20);
    const tiny = planPdfPageBatches(20, { batchSize: 0, maxPages: 0 });
    expect(tiny.batchSize).toBe(1);
    expect(tiny.truncated).toBe(true);
    expect(tiny.processedPages).toBe(1);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => planPdfPageBatches(bad)).toThrow(RequestError);
    }
  });

  it('isolates non-Error batch failures and aborts immediately without running later batches', async () => {
    const result = await processPdfPageBatches(9, async batch => {
      if (batch.batchIndex === 0) throw 'string-failure';
      return batch.pageNumbers;
    });
    expect(result.failedBatches).toEqual([{ batchIndex: 0, startPage: 1, endPage: 6, error: 'string-failure' }]);
    expect(result.items).toEqual([7, 8, 9]);

    const controller = new AbortController();
    const seen: number[] = [];
    controller.abort();
    await expect(
      processPdfPageBatches(9, async batch => {
        seen.push(batch.batchIndex);
        return [];
      }, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(seen).toEqual([]);
  });
});

describe('adversarial intake prepare pipelines', () => {
  it('rejects empty, oversized, and undetectable uploads with precise status codes', () => {
    expect(() =>
      prepareIntakeCapture({ requestId: 'request-r1', filename: 'x.png', bytes: new Uint8Array(0) }, pngIdentify, hash),
    ).toThrowError(expect.objectContaining({ status: 400 }));
    const over = new Uint8Array(25 * 1024 * 1024 + 1);
    expect(() =>
      prepareIntakeCapture({ requestId: 'request-r2', filename: 'big.png', bytes: over }, pngIdentify, hash),
    ).toThrowError(expect.objectContaining({ status: 413 }));
    expect(() =>
      prepareIntakeCapture({ requestId: 'request-r3', filename: 'mystery.bin', bytes: tinyPng }, () => null, hash),
    ).toThrowError(expect.objectContaining({ status: 415 }));
  });

  it('accepts text for single capture but requires vision-compatible media for multi-page merges', () => {
    const single = prepareIntakeCapture(
      { requestId: 'request-r4', filename: 'note.txt', bytes: new TextEncoder().encode('汉字内容') },
      textIdentify,
      hash,
    );
    expect(single.detected.mediaType).toBe('text/plain');
    const onePage = prepareIntakeMultiPageCapture(
      { requestId: 'request-r5', pages: [{ filename: 'note.txt', bytes: new TextEncoder().encode('内容') }] },
      textIdentify,
      hash,
    );
    expect(onePage.originals).toHaveLength(1);
    expect(() =>
      prepareIntakeMultiPageCapture(
        {
          requestId: 'request-r6',
          pages: [
            { filename: 'p1.txt', bytes: new TextEncoder().encode('一') },
            { filename: 'p2.txt', bytes: new TextEncoder().encode('二') },
          ],
        },
        textIdentify,
        hash,
      ),
    ).toThrowError(expect.objectContaining({ status: 415 }));
    expect(() =>
      prepareIntakeMultiPageCapture({ requestId: 'request-r7', pages: [] }, pngIdentify, hash),
    ).toThrowError(expect.objectContaining({ status: 400 }));
  });

  it('enforces the photo-page ceiling on initial merge and append operations', () => {
    const pages = Array.from({ length: 6 }, (_, i) => ({ filename: `p${i}.png`, bytes: tinyPng }));
    expect(() =>
      prepareIntakeMultiPageCapture({ requestId: 'request-r8', pages }, pngIdentify, hash),
    ).not.toThrow();
    expect(() =>
      prepareIntakeMultiPageCapture(
        { requestId: 'request-r9', pages: [...pages, { filename: 'p7.png', bytes: tinyPng }] },
        pngIdentify,
        hash,
      ),
    ).toThrowError(expect.objectContaining({ status: 400 }));
    expect(() =>
      prepareIntakeAppendPages(
        { materialId: ulid('B'), requestId: 'request-ra', expectedRev: 1, pages },
        pngIdentify,
        hash,
      ),
    ).toThrowError(expect.objectContaining({ status: 400 }));
    expect(() =>
      prepareIntakeAppendPages(
        { materialId: 'not-a-ulid', requestId: 'request-rb', expectedRev: 1, pages: [{ filename: 'p.png', bytes: tinyPng }] },
        pngIdentify,
        hash,
      ),
    ).toThrowError(expect.objectContaining({ status: 400 }));
  });

  it('fails closed when revision fields are not positive integers', () => {
    for (const bad of ['abc', '0', '1.5']) {
      const form = new FormData();
      form.set('requestId', 'request-rx');
      form.set('expectedRev', bad);
      form.set('file', new File([tinyPng], 'p.png', { type: 'image/png' }));
      const parsed = parseMultipartAppendPagesForm(form);
      expect(() =>
        prepareIntakeAppendPages(
          {
            materialId: ulid('B'),
            requestId: 'request-rx',
            expectedRev: parsed.expectedRev,
            pages: [{ filename: 'p.png', bytes: tinyPng }],
          },
          pngIdentify,
          hash,
        ),
      ).toThrowError(expect.objectContaining({ status: 400 }));
    }
  });

  it('treats any metadata drift as a different batch in replay matching', () => {
    const original = { name: 'p1.png', mediaType: 'image/png' as const, size: 10, sha256: SHA };
    const prior = {
      id: ulid('A'), title: '卷', text: '', characterCount: 0, truncated: false, fullText: null,
      extraction: retainedWithoutExtraction, intakeStatus: 'ready' as const, original, pageCount: 1,
      retryableVisionPages: [], corrected: false, canRetryVision: false, revision: 1,
    };
    expect(matchesCaptureReplay(prior, original, '卷', 'image/png', 'local')).toBe(true);
    expect(matchesCaptureReplay(prior, original, '卷', 'image/png', 'mineru')).toBe(false);
    expect(matchesCaptureReplay(prior, { ...original, size: 11 }, '卷', 'image/png', 'local')).toBe(false);
    expect(matchesCaptureReplay(prior, original, '别的', 'image/png', 'local')).toBe(false);
    expect(matchesCaptureReplay(prior, original, '卷', 'image/jpeg', 'local')).toBe(false);
    const twoPages = [
      { ...original, page: 1 },
      { ...original, page: 2 },
    ];
    const pagedPrior = { ...prior, originals: twoPages };
    expect(matchesMultiPageCaptureReplay(pagedPrior, twoPages, '卷', 'local')).toBe(true);
    expect(matchesMultiPageCaptureReplay(pagedPrior, [twoPages[0]!], '卷', 'local')).toBe(false);
    expect(matchesMultiPageCaptureReplay(pagedPrior, [twoPages[1]!, twoPages[0]!], '卷', 'local')).toBe(false);
    expect(matchesMultiPageCaptureReplay(pagedPrior, [{ ...twoPages[0]!, page: 3 }, twoPages[1]!], '卷', 'local')).toBe(false);
  });
});

describe('adversarial multipart form parsing', () => {
  const file = new File([tinyPng], 'p.png', { type: 'image/png' });
  const baseForm = () => {
    const form = new FormData();
    form.set('requestId', 'request-r1');
    form.set('deletionWatermark', '0');
    return form;
  };

  it('rejects mixed file/files fields and duplicated scalar fields', () => {
    const mixed = baseForm();
    mixed.set('file', file);
    mixed.set('files', file);
    expect(() => parseMultipartIntakeForm(mixed, false, () => '0')).toThrow('不要混用');
    const duplicated = baseForm();
    duplicated.append('title', '一');
    duplicated.append('title', '二');
    duplicated.set('file', file);
    expect(() => parseMultipartIntakeForm(duplicated, false, () => '0')).toThrow('title');
    const stringFile = baseForm();
    stringFile.set('file', 'not-a-file');
    expect(() => parseMultipartIntakeForm(stringFile, false, () => '0')).toThrow('文件');
  });

  it('rejects unknown intents and malformed paper-return combinations as 400s', () => {
    const bad = baseForm();
    bad.set('file', file);
    bad.set('intent', 'evil-intent');
    expect(() => parseMultipartIntakeForm(bad, false, () => '0')).toThrow('交入用途无效');
    const paper = baseForm();
    paper.set('file', file);
    paper.set('intent', 'paper-return');
    paper.set('purposePreset', 'learning');
    expect(() => parseMultipartIntakeForm(paper, true, () => '0')).toThrow('独立的授权入口');
    const paperMulti = baseForm();
    paperMulti.set('files', file);
    paperMulti.append('files', file);
    paperMulti.set('intent', 'paper-return');
    expect(() => parseMultipartIntakeForm(paperMulti, true, () => '0')).toThrow('一个文件');
    const noPapers = baseForm();
    noPapers.set('file', file);
    noPapers.set('intent', 'paper-return');
    expect(() => parseMultipartIntakeForm(noPapers, false, () => '0')).toThrow('交入用途无效');
  });

  it('routes multi-file capture intents into capture-pages and enforces the six-page ceiling', () => {
    const form = baseForm();
    for (let i = 0; i < 7; i += 1) form.append('files', file);
    expect(() => parseMultipartIntakeForm(form, false, () => '0')).toThrow('最多合并');
    const six = baseForm();
    for (let i = 0; i < 6; i += 1) six.append('files', file);
    expect(parseMultipartIntakeForm(six, false, () => '0').kind).toBe('capture-pages');
    const one = baseForm();
    one.set('file', file);
    expect(parseMultipartIntakeForm(one, false, () => '0').kind).toBe('capture');
  });
});

describe('adversarial routing, erasure and header defenses', () => {
  it('rejects out-of-range page numbers and unknown actions without routing them anywhere', () => {
    const id = ulid('A');
    expect(parseIntakeRoute(`/api/materials/${id}/pages/0/original`, 'GET')).toBeNull();
    expect(parseIntakeRoute(`/api/materials/${id}/pages/1/original`, 'GET')).toMatchObject({ kind: 'original-page', page: 1 });
    expect(parseIntakeRoute(`/api/materials/${id}/pages/6/original`, 'GET')).toMatchObject({ kind: 'original-page', page: 6 });
    expect(parseIntakeRoute(`/api/materials/${id}/pages/7/original`, 'GET')).toBeNull();
    expect(parseIntakeRoute(`/api/materials/${id}/pages/1/original`, 'POST')).toMatchObject({ kind: 'method-not-allowed' });
    expect(parseIntakeRoute(`/api/materials/${id}/unknown-action`, 'GET')).toBeNull();
    expect(parseIntakeRoute(`/api/materials/${'I'.repeat(26)}`, 'GET')).toBeNull();
    expect(parseIntakeRoute(`/api/materials/${id}`, 'DELETE')).toMatchObject({ kind: 'method-not-allowed' });
    expect(parseIntakeRoute('/api/intake', 'GET')).toMatchObject({ kind: 'method-not-allowed' });
    expect(parseIntakeRoute(`/api/materials/${id}/erasure`, 'POST')).toMatchObject({ kind: 'erasure' });
    expect(parseIntakeRoute(`/api/materials/${id}/erasure`, 'GET')).toBeNull();
  });

  it('requires explicit confirmation and valid revisions before planning erasure', () => {
    const id = factId(ulid('A'));
    expect(() => parseIntakeErasureRequest(ulid('A'), { confirmation: 'delete', expectedRev: 1, requestId: 'request-r' }))
      .toThrowError(expect.objectContaining({ status: 403 }));
    expect(() =>
      parseIntakeErasureRequest(ulid('A'), {
        confirmation: 'permanently-delete-original',
        expectedRev: 0,
        requestId: 'request-r',
      }),
    ).toThrowError(expect.objectContaining({ status: 400 }));
    expect(parseIntakeErasureRequest(ulid('A'), {
      confirmation: 'permanently-delete-original',
      expectedRev: 2,
      requestId: 'request-req-1',
    })).toMatchObject({ root: id, rev: 2, requestKey: 'request-req-1' });
  });

  it('plans erasure targets only when revisions match exactly and fails closed otherwise', () => {
    const root = factId(ulid('A'));
    const intakeId = factId(stableId('intake-document', root));
    const materialValue = { title: '卷', text: 'raw' };
    const docValue = {
      materialId: root,
      title: '卷',
      original: { name: 'p.png', mediaType: 'image/png', size: 3, sha256: SHA },
      extraction: retainedWithoutExtraction,
    };
    const material = { type: 'activity.textMaterial', rev: 4, value: materialValue };
    const document = { id: intakeId, type: 'activity.intakeDocument', rev: 4, value: docValue };
    expect(planIntakeErasureTarget(root, 4, material, document)).toMatchObject({ kind: 'ok' });
    expect(planIntakeErasureTarget(root, 3, material, document)).toMatchObject({ kind: 'conflict' });
    expect(() => planIntakeErasureTarget(root, 4, material, { ...document, value: { ...docValue, materialId: factId(ulid('C')) } }))
      .toThrowError(expect.objectContaining({ status: 404 }));
    expect(() => planIntakeErasureTarget(root, 4, material)).toThrowError(expect.objectContaining({ status: 404 }));
    expect(() => planIntakeErasureTarget(root, 4, { type: 'weird.type', rev: 4, value: {} }, document))
      .toThrowError(expect.objectContaining({ status: 404 }));
  });

  it('requires exact correct+rev increments for expected cloud completions', () => {
    const docRef = { id: 'd', rev: 3 };
    const matRef = { id: 'm', rev: 7 };
    const work = { slotType: 'capture.extraction', slotKey: 'd' };
    const good = [
      { kind: 'correct', ref: { id: 'd', rev: 4 } },
      { kind: 'correct', ref: { id: 'm', rev: 8 } },
    ];
    expect(isExpectedCloudCompletion(work, 'capture.extraction', docRef, matRef, good)).toBe(true);
    expect(isExpectedCloudCompletion(null, 'capture.extraction', docRef, matRef, good)).toBe(false);
    expect(isExpectedCloudCompletion({ ...work, slotKey: 'other' }, 'capture.extraction', docRef, matRef, good)).toBe(false);
    expect(isExpectedCloudCompletion(work, 'capture.extraction', docRef, matRef, [
      { kind: 'correct', ref: { id: 'd', rev: 5 } },
      { kind: 'correct', ref: { id: 'm', rev: 8 } },
    ])).toBe(false);
    expect(isExpectedCloudCompletion(work, 'capture.extraction', docRef, matRef, [
      { kind: 'create', ref: { id: 'd', rev: 4 } },
      { kind: 'correct', ref: { id: 'm', rev: 8 } },
    ])).toBe(false);
  });

  it('sanitizes download filenames against header injection and control characters', () => {
    const headers = originalDownloadHeaders({ name: 'evil"\r\nContent-Type: text/html\\', mediaType: 'image/png' }, 42);
    expect(headers['Content-Disposition']).not.toMatch(/[\r\n]/);
    expect(headers['Content-Disposition']).toContain('filename=');
    expect(headers['Content-Disposition']).toContain("filename*=UTF-8''");
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Cache-Control']).toBe('private, no-store');
    expect(headers['Content-Length']).toBe('42');
    const dotted = originalDownloadHeaders({ name: '...', mediaType: 'image/png' }, 1);
    expect(dotted['Content-Disposition']).not.toMatch(/filename="\./);
    const emptyNamed = originalDownloadHeaders({ name: '', mediaType: 'image/png' }, 1);
    expect(emptyNamed['Content-Disposition']).toContain('filename="document"');
    const unicode = originalDownloadHeaders({ name: '试卷 第一页.png', mediaType: 'image/png' }, 1);
    const encodedName = encodeURIComponent('试卷 第一页.png')
      .replace(/[()']/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    expect(unicode['Content-Disposition']).toContain(encodedName);
  });

  it('maps error classes to correct status codes without leaking internals', () => {
    expect(formatIntakeErrorResponse(new RequestError(409, '冲突'), 'fallback')).toEqual({ status: 409, body: { error: '冲突' } });
    expect(formatIntakeErrorResponse(new SyntaxError('bad json'), 'fallback', { syntaxMessage: 'JSON 无效' })).toEqual({
      status: 400,
      body: { error: 'JSON 无效' },
    });
    const unknown = formatIntakeErrorResponse(new Error('secret internals'), 'fallback');
    expect(unknown.status).toBe(500);
    expect(unknown.body.error).toBe('fallback');
    expect(JSON.stringify(unknown)).not.toContain('secret');
  });

  it('enforces extraction compatibility matrices at hard boundaries', () => {
    const mineruSupports = (mediaType: string) => ['application/pdf', 'image/png', 'image/jpeg'].includes(mediaType);
    expect(resolveCaptureExtraction(undefined, 'image/png', mineruSupports)).toMatchObject({ requested: 'local', asyncVision: false });
    expect(resolveCaptureExtraction(undefined, 'image/png', mineruSupports, { asyncPhotoDefault: true }))
      .toMatchObject({ requested: 'vision_llm', asyncVision: true });
    expect(() => resolveCaptureExtraction('vision_llm', 'image/gif', mineruSupports))
      .toThrowError(expect.objectContaining({ status: 415 }));
    expect(() => resolveCaptureExtraction('mineru', 'image/tiff', mineruSupports)).toThrowError(expect.objectContaining({ status: 415 }));
    expect(() => resolveCaptureExtraction('ocr-plus', 'image/png', mineruSupports)).toThrowError(expect.objectContaining({ status: 400 }));
    expect(resolveCaptureExtraction('mineru', 'application/pdf', mineruSupports)).toMatchObject({ cloud: true });
  });
});

describe('adversarial blind-drop alignment', () => {
  const corners = [[100, 100], [900, 100], [700, 900], [300, 900]];

  it('rejects non-integer or out-of-range corner coordinates entirely', () => {
    expect(alignBlindDropRegion([[100.5, 100], ...corners.slice(1)], [0, 0, 100, 100])).toBeUndefined();
    expect(alignBlindDropRegion([[100, 100], [900, 100], [700, 900]], [0, 0, 100, 100])).toBeUndefined();
    expect(alignBlindDropRegion('not-an-array', [0, 0, 100, 100])).toBeUndefined();
    expect(alignBlindDropRegion(corners, [500, 500, 100, 100])).toBeUndefined();
    expect(alignBlindDropRegion(corners, [0, 0, 100, 100, 200])).toBeUndefined();
    expect(alignBlindDropRegion(corners, [-5, 0, 100, 100])).toBeUndefined();
  });

  it('rejects self-intersecting or near-degenerate quads that would invert the projection', () => {
    const bowtie = [corners[0], corners[2], corners[1], corners[3]];
    expect(alignBlindDropRegion(bowtie, [250, 250, 750, 750])).toBeUndefined();
    const collinear = [[0, 0], [1000, 0], [500, 1], [0, 2]];
    expect(alignBlindDropRegion(collinear, [0, 0, 500, 500])).toBeUndefined();
  });

  it('handles axis-aligned identity projections at exact boundaries', () => {
    const axis = [[0, 1000], [1000, 1000], [1000, 0], [0, 0]];
    const mapped = alignBlindDropRegion(axis, [100, 200, 300, 400]);
    expect(mapped).toEqual([100, 600, 300, 800]);
  });

  it('throws on malformed JSON strings and strips model-forged crop references', () => {
    expect(() => parseBlindDropOcr('{not json')).toThrow('JSON');
    expect(() => parseBlindDropOcr('')).toThrow();
    expect(() => parseBlindDropOcr('   ')).toThrow();
    const forged = {
      sha256: SHA,
      page: 1,
      bbox: [0, 0, 100, 100],
    };
    const parsed = parseBlindDropOcr({
      questions: [{
        stem: '题目内容',
        questionType: 'calculation',
        diagramCropRef: forged,
      }],
    });
    expect(parsed.ocr.questions[0]?.diagramCropRef).toBeUndefined();
  });

  it('prefers aligned scratch regions over raw diagram boxes when all corners are visible', () => {
    const recognized = parseBlindDropOcr({
      alignmentCorners: [[0, 1000], [1000, 1000], [1000, 0], [0, 0]],
      questions: [
        { stem: '有草图', questionType: 'other', scratchBox: [100, 100, 300, 300], diagramBox: [500, 500, 900, 900] },
        { stem: '无草图', questionType: 'other', diagramBox: [500, 500, 900, 900] },
        { stem: '都没有', questionType: 'other' },
      ],
    });
    const [scratch, diagram, none] = recognized.regions;
    expect(scratch).toBeDefined();
    expect(scratch).not.toEqual([500, 500, 900, 900]);
    expect(diagram).toEqual([500, 500, 900, 900]);
    expect(none).toBeUndefined();
  });

  it('binds crops with server identity and mirrors bboxes for EXIF orientation 6', () => {
    const recognized = parseBlindDropOcr({
      alignmentCorners: [[0, 1000], [1000, 1000], [1000, 0], [0, 0]],
      questions: [
        { stem: 'q1', questionType: 'other', scratchBox: [100, 100, 200, 200] },
        { stem: 'q2', questionType: 'other' },
      ],
    });
    const source = { sha256: SHA, page: 2 };
    const bound = bindBlindDropDiagramCrops(recognized, source, 6);
    const [first, second] = bound.questions;
    expect(first?.diagramCropRef).toMatchObject({ sha256: SHA, page: 2 });
    const bbox = first?.diagramCropRef?.bbox;
    expect(bbox).toBeDefined();
    expect(bbox).toEqual([800, 800, 900, 900]);
    expect(second?.diagramCropRef).toBeUndefined();
    const unrotated = bindBlindDropDiagramCrops(recognized, source, null);
    expect(unrotated.questions[0]?.diagramCropRef?.bbox).toEqual([100, 800, 200, 900]);
  });
});

describe('adversarial exam postmortem analysis', () => {
  type Item = NonNullable<PaperProcessPage['items']>[number];
  const item = (index: number, result: Item['result'], observedLoss?: Item['observedLoss']): Item => ({
    index,
    number: String(index),
    bbox: [10, 10, 30, 40],
    result,
    ...(observedLoss ? { observedLoss } : {}),
  });
  const page = (items: readonly Item[]): PaperProcessPage => ({
    page: 1,
    sha256: 'b'.repeat(64),
    width: 800,
    height: 1000,
    state: 'ready',
    questions: [],
    items,
  });

  it('ignores blank tails of length one and non-consecutive blank gaps', () => {
    const single = examPostmortem({
      complete: true,
      assessments: [],
      pages: [page([item(1, 'correct'), item(2, 'blank')])],
    });
    expect(single.tailItems).toEqual([]);
    const gapped = examPostmortem({
      complete: true,
      assessments: [],
      pages: [page([item(1, 'correct'), item(2, 'blank'), item(3, 'correct'), item(4, 'blank')])],
    });
    expect(gapped.tailItems).toEqual([]);
    const clean = examPostmortem({
      complete: true,
      assessments: [],
      pages: [page([item(1, 'correct'), item(2, 'blank'), item(3, 'blank')])],
      tailReason: 'no_time',
    });
    expect(clean.tailItems).toEqual([2, 3]);
    expect(clean.tailReason).toBe('no_time');
    expect(clean.contracts[0]?.id).toBe('time');
  });

  it('drops inconsistent cross-page loss observations from the evidence base', () => {
    const consistent = examPostmortem({
      complete: true,
      assessments: [],
      pages: [
        {
          ...page([]),
          page: 1,
          items: [item(1, 'incorrect', { kind: 'concept', points: 3 })],
        },
        {
          ...page([]),
          page: 2,
          sha256: 'c'.repeat(64),
          items: [item(1, 'incorrect', { kind: 'concept', points: 3 })],
        },
      ],
    });
    expect(consistent.layers.find(l => l.kind === 'concept')?.points).toBe(3);
    const inconsistent = examPostmortem({
      complete: true,
      assessments: [],
      pages: [
        { ...page([]), items: [item(1, 'incorrect', { kind: 'concept', points: 3 })] },
        { ...page([]), page: 2, sha256: 'c'.repeat(64), items: [item(1, 'incorrect', { kind: 'concept', points: 2 })] },
      ],
    });
    expect(inconsistent.layers.find(l => l.kind === 'concept')?.points).toBe(0);
    const kindMismatch = examPostmortem({
      complete: true,
      assessments: [],
      pages: [
        { ...page([]), items: [item(1, 'incorrect', { kind: 'concept', points: 3 })] },
        { ...page([]), page: 2, sha256: 'c'.repeat(64), items: [item(1, 'incorrect', { kind: 'partial_credit', points: 3 })] },
      ],
    });
    expect(kindMismatch.layers.every(l => l.points === 0)).toBe(true);
  });

  it('excludes losses on questions with unverified handwriting from the evidence base', () => {
    const report = examPostmortem({
      complete: true,
      assessments: [{
        independence: 'unknown',
        competence_evidence: [],
        grader_audit: [],
        clarification: [],
        steps: [{
          id: 'x',
          question: 1,
          text: 't',
          evidenceCropRef: { page: 1, sha256: 'b'.repeat(64), bbox: [0, 0, 1, 1] },
          track: 'unverified_hypothesis',
          ekfWeight: 0,
        }],
      } as never],
      pages: [page([item(1, 'incorrect', { kind: 'concept', points: 5 })])],
    });
    expect(report.layers.every(l => l.points === 0)).toBe(true);
  });

  it('suppresses contracts and reconciliation while the exam is incomplete', () => {
    const input = {
      assessments: [],
      pages: [page([item(1, 'incorrect', { kind: 'concept', points: 5 })])],
      previous: [{ id: 'concept' as const, text: '写适用条件' }],
    };
    const open = examPostmortem({ ...input, complete: false });
    expect(open.contracts).toEqual([]);
    expect(open.reconciled).toEqual([]);
    const closed = examPostmortem({ ...input, complete: true });
    expect(closed.reconciled).toEqual([{ id: 'concept', text: '写适用条件', state: 'recurs' }]);
  });

  it('injects the transcription check for calculation tails only when quick recovery is absent', () => {
    const base = {
      assessments: [],
      pages: [page([item(1, 'correct'), item(2, 'blank'), item(3, 'blank')])],
      tailReason: 'calculation' as const,
    };
    const withInjection = examPostmortem({ ...base, complete: true });
    expect(withInjection.contracts[0]?.id).toBe('quick_recovery');
    expect(withInjection.tailReason).toBe('calculation');
    const alreadyPresent = examPostmortem({
      complete: true,
      assessments: [],
      tailReason: 'calculation',
      pages: [page([
        item(1, 'incorrect', { kind: 'quick_recovery', points: 6 }),
        item(2, 'blank'),
        item(3, 'blank'),
      ])],
    });
    const quickContracts = alreadyPresent.contracts.filter(c => c.id === 'quick_recovery');
    expect(quickContracts).toHaveLength(1);
    expect(alreadyPresent.contracts.length).toBeLessThanOrEqual(2);
  });
});

describe('adversarial paper process parsing boundaries', () => {
  const size = { width: 800, height: 1000 };

  it('rejects degenerate, inverted, and out-of-canvas boxes', () => {
    expect(() => paperBox([0, 0, 0, 100], 800, 1000)).toThrow('为空');
    expect(() => paperBox([100, 100, 50, 200], 800, 1000)).toThrow('为空');
    expect(() => paperBox([0, 0, 801, 100], 800, 1000)).toThrow();
    expect(() => paperBox([0, 0, 800, 1000], 800, 1000)).not.toThrow();
    expect(() => paperBox([0, 0, 1, 1], 800, 1000)).not.toThrow();
    expect(() => paperBox([0.5, 0, 100, 100], 800, 1000)).toThrow();
    expect(() => paperBox([-1, 0, 100, 100], 800, 1000)).toThrow();
  });

  it('parses red-pen loss quotes strictly and rejects forged point mismatches', () => {
    expect(paperRedLoss({ kind: 'concept', quote: '扣 3 分', bbox: [0, 0, 10, 10] }, 800, 1000))
      .toMatchObject({ points: 3, kind: 'concept' });
    expect(paperRedLoss({ kind: 'concept', quote: '-3', bbox: [0, 0, 10, 10] }, 800, 1000)).toMatchObject({ points: 3 });
    expect(paperRedLoss({ kind: 'concept', quote: '−3', bbox: [0, 0, 10, 10] }, 800, 1000)).toMatchObject({ points: 3 });
    expect(paperRedLoss({ kind: 'concept', quote: '扣 3.5 分', bbox: [0, 0, 10, 10] }, 800, 1000)).toMatchObject({ points: 3.5 });
    expect(paperRedLoss({ kind: 'concept', quote: '扣 3 分', points: 4, bbox: [0, 0, 10, 10] }, 800, 1000)).toBeUndefined();
    expect(paperRedLoss({ kind: 'concept', quote: '扣 1001 分', bbox: [0, 0, 10, 10] }, 800, 1000)).toBeUndefined();
    expect(paperRedLoss({ kind: 'concept', quote: '做得不好', bbox: [0, 0, 10, 10] }, 800, 1000)).toBeUndefined();
    expect(paperRedLoss({ kind: 'not-a-kind', quote: '扣 3 分', bbox: [0, 0, 10, 10] }, 800, 1000)).toBeUndefined();
    expect(paperRedLoss({ kind: 'concept', quote: '扣 3 分', bbox: [0, 0, 0, 10] }, 800, 1000)).toBeUndefined();
    expect(paperRedLoss(null, 800, 1000)).toBeUndefined();
  });

  it('rejects blurred pages carrying items or questions and duplicate page numbers', () => {
    const basePage = {
      page: 1,
      sha256: SHA,
      width: 800,
      height: 1000,
      state: 'blurred',
      questions: [],
    };
    expect(() => paperProcessPages([{ ...basePage, items: [{ index: 1, bbox: [0, 0, 10, 10], result: 'blank' }] }])).toThrow('模糊页');
    expect(() => paperProcessPages([
      basePage,
      { ...basePage },
    ])).toThrow();
    expect(() => paperProcessPages(Array.from({ length: 17 }, (_, i) => ({ ...basePage, page: i + 1, state: 'ready' })))).toThrow('页数');
    expect(paperProcessPages([basePage])).toHaveLength(1);
  });

  it('rejects steps whose evidence crops reference another page or sha256', () => {
    const step = (cropSha: string, cropPage: number) => ({
      text: 'x',
      ink: 'student',
      trace: 'clear',
      evidenceCropRef: { page: cropPage, sha256: cropSha, bbox: [0, 0, 10, 10] },
      changesConclusion: false,
      downstreamResolves: true,
    });
    const pageInput = (steps: readonly unknown[]) => ({
      page: 1,
      sha256: SHA,
      width: 800,
      height: 1000,
      state: 'ready',
      questions: [{ index: 1, steps, audits: [] }],
      items: [{ index: 1, bbox: [0, 0, 10, 10], result: 'incorrect' }],
    });
    expect(() => paperProcessPages([pageInput([step('f'.repeat(64), 1)])])).toThrow('不匹配');
    expect(() => paperProcessPages([pageInput([step(SHA, 2)])])).toThrow('不匹配');
    expect(() => paperProcessPages([pageInput([step(SHA, 1)])])).not.toThrow();
  });

  it('drops NFKC-identical alternative readings and throws on out-of-range audit steps', () => {
    const baseStep = {
      text: 'x',
      ink: 'student',
      trace: 'ambiguous',
      evidenceCropRef: { page: 1, sha256: SHA, bbox: [0, 0, 10, 10] },
      changesConclusion: true,
      downstreamResolves: false,
    };
    const withAlternatives = (alternatives: readonly string[]) => ({
      page: 1,
      sha256: SHA,
      width: 800,
      height: 1000,
      state: 'ready',
      questions: [{ index: 1, steps: [{ ...baseStep, alternatives }], audits: [] }],
      items: [{ index: 1, bbox: [0, 0, 10, 10], result: 'incorrect' }],
    });
    const identical = paperProcessPages([withAlternatives(['0', '０'])]);
    expect(identical[0]?.questions[0]?.steps[0]?.alternatives).toBeUndefined();
    const distinct = paperProcessPages([withAlternatives(['0', '6'])]);
    expect(distinct[0]?.questions[0]?.steps[0]?.alternatives).toEqual(['0', '6']);
    const badAudit = {
      page: 1,
      sha256: SHA,
      width: 800,
      height: 1000,
      state: 'ready',
      questions: [{ index: 1, steps: [baseStep], audits: [{ kind: 'domain', step: 5 }] }],
      items: [{ index: 1, bbox: [0, 0, 10, 10], result: 'incorrect' }],
    };
    expect(() => paperProcessPages([badAudit])).toThrow();
  });

  it('sorts page items by index and rejects duplicate question positions', () => {
    const items = paperPageItems(
      [
        { index: 3, bbox: [0, 0, 10, 10], result: 'correct' },
        { index: 1, bbox: [0, 0, 10, 10], result: 'incorrect', observedLoss: { kind: 'concept', points: 2 } },
      ],
      size,
    );
    expect(items.map(i => i.index)).toEqual([1, 3]);
    expect(items[0]?.observedLoss).toMatchObject({ points: 2, kind: 'concept' });
    expect(() =>
      paperPageItems(
        [
          { index: 1, bbox: [0, 0, 10, 10], result: 'correct' },
          { index: 1, bbox: [0, 0, 10, 10], result: 'blank' },
        ],
        size,
      ),
    ).toThrow('重复');
    const unknownResult = paperPageItems([{ index: 5, bbox: [0, 0, 10, 10], result: 'garbage' }], size);
    expect(unknownResult[0]?.result).toBe('unknown');
  });
});

describe('adversarial vision OCR normalization', () => {
  const baseQuestion = {
    stem: '计算 x 的值',
    questionType: 'calculation',
  };

  it('recognizes all unclear-marker dialects and keeps partially legible answers present', () => {
    for (const text of ['看不清', '【无法辨认】', '(illegible)', '[unclear]', '???', '看不清（后半模糊）']) {
      const ocr = parseStructuredPaperOcr({
        questions: [{ ...baseQuestion, studentAnswer: { status: 'present', text } }],
      });
      expect(ocr.questions[0]?.studentAnswer.status).toBe('unclear');
      expect(ocr.questions[0]?.studentAnswer.text).toBeNull();
    }
    const partial = parseStructuredPaperOcr({
      questions: [{ ...baseQuestion, studentAnswer: { status: 'present', text: 'x=5（后半看不清）' } }],
    });
    expect(partial.questions[0]?.studentAnswer).toMatchObject({ status: 'present', text: 'x=5（后半看不清）' });
  });

  it('records model-marked-but-unclear content in the note instead of trusting it', () => {
    const ocr = parseStructuredPaperOcr({
      questions: [{ ...baseQuestion, studentAnswer: { status: 'present', text: '看不清' } }],
    });
    expect(ocr.questions[0]?.studentAnswer.note).toContain('模型曾标记作答');
    const drafts = structuredPaperToDrafts(ocr);
    expect(drafts.questions[0]?.needsClarification).toBe(true);
  });

  it('coerces red ink with marks but no verdict into unclear rather than ungraded', () => {
    const ocr = parseStructuredPaperOcr({
      questions: [{ ...baseQuestion, redInk: { verdict: 'none', marks: ['圈出了符号'], correction: null, score: null } }],
    });
    expect(ocr.questions[0]?.redInk.verdict).toBe('unclear');
    const clean = parseStructuredPaperOcr({
      questions: [{ ...baseQuestion, redInk: { verdict: 'none', marks: [], correction: null, score: null } }],
    });
    expect(clean.questions[0]?.redInk.verdict).toBe('none');
  });

  it('enforces learner-corrected answer invariants only in stored drafts', () => {
    const corrected = (extra: Record<string, unknown>) => ({
      version: 'vision-paper-drafts-v1',
      confirmationRequired: true,
      pendingConfirmationCount: 1,
      questions: [{
        draftId: 'd1',
        index: 1,
        confirmationStatus: 'pending_confirmation',
        stem: 's',
        questionType: 'calculation',
        studentAnswer: { status: 'present', text: 'x=3', learnerCorrected: true, ...extra },
      }],
    });
    expect(validateStructuredPaperDrafts(corrected({})).questions[0]?.studentAnswer.learnerCorrected).toBe(true);
    expect(() => validateStructuredPaperDrafts(corrected({ status: 'unclear', text: null }))).toThrow('更正');
    expect(() => validateStructuredPaperDrafts(corrected({ status: 'absent', text: '残留' }))).toThrow('更正');
    const validAbsent = validateStructuredPaperDrafts(corrected({ status: 'absent', text: null }));
    expect(validAbsent.questions[0]?.studentAnswer.status).toBe('absent');
  });

  it('enforces strict concept-tag validation on stored drafts but deduplicates leniently on fresh OCR', () => {
    const fresh = parseStructuredPaperOcr({
      questions: [{ ...baseQuestion, conceptTags: ['守恒', ' 守恒 ', '能量', '动量', '圆周'] }],
    });
    expect(fresh.questions[0]?.conceptTags).toEqual(['守恒', '能量', '动量']);
    const strictDraft = (tags: unknown) => ({
      version: 'vision-paper-drafts-v1',
      confirmationRequired: true,
      pendingConfirmationCount: 1,
      questions: [{
        draftId: 'd1',
        index: 1,
        confirmationStatus: 'pending_confirmation',
        stem: 's',
        questionType: 'calculation',
        conceptTags: tags,
      }],
    });
    expect(() => validateStructuredPaperDrafts(strictDraft('not-an-array'))).toThrow('标签');
    expect(() => validateStructuredPaperDrafts(strictDraft(Array.from({ length: 7 }, (_, i) => `t${i}`)))).toThrow('上限');
    expect(() => validateStructuredPaperDrafts(strictDraft([42]))).toThrow('标签');
    expect(validateStructuredPaperDrafts(strictDraft(['守恒', '能量'])).questions[0]?.conceptTags).toHaveLength(2);
  });

  it('maps question type aliases only for fresh OCR input, never for stored drafts', () => {
    const fresh = parseStructuredPaperOcr({ questions: [{ ...baseQuestion, questionType: 'choice' }] });
    expect(fresh.questions[0]?.questionType).toBe('single_choice');
    const stored = {
      version: 'vision-paper-drafts-v1',
      confirmationRequired: true,
      pendingConfirmationCount: 1,
      questions: [{
        draftId: 'd1',
        index: 1,
        confirmationStatus: 'pending_confirmation',
        stem: 's',
        questionType: 'choice',
      }],
    };
    expect(() => validateStructuredPaperDrafts(stored)).toThrow('题型');
  });

  it('hard-fails unsupported versions, empty payloads and oversize question lists', () => {
    expect(() => parseStructuredPaperOcr({ version: 'vision-paper-ocr-v2', questions: [baseQuestion] })).toThrow('版本');
    expect(() => parseStructuredPaperOcr({ questions: [], freeformText: null })).toThrow('既无题目');
    expect(() =>
      parseStructuredPaperOcr({ questions: Array.from({ length: 121 }, () => baseQuestion) }),
    ).toThrow('上限');
    expect(() => parseStructuredPaperOcr({ questions: 'not-array' })).toThrow('上限');
    expect(() => parseStructuredPaperOcr(null)).toThrow();
  });

  it('rejects sub-questions with duplicate part ids or shared material without text', () => {
    const parts = [
      { partId: 'p1', label: '(1)', prompt: '问一' },
      { partId: 'p1', label: '(2)', prompt: '问二' },
    ];
    expect(() => parseStructuredPaperOcr({ questions: [{ ...baseQuestion, parts }] })).toThrow('重复');
    expect(() =>
      parseStructuredPaperOcr({ questions: [{ ...baseQuestion, sharedMaterial: { title: '材料' } }] }),
    ).toThrow('材料');
    expect(() =>
      parseStructuredPaperOcr({
        questions: [{
          ...baseQuestion,
          parts: Array.from({ length: 21 }, (_, i) => ({ partId: `p${i}`, label: 'x', prompt: 'y' })),
        }],
      }),
    ).toThrow('小题');
  });

  it('requires explicit pending confirmation counts in stored drafts', () => {
    const drafts = structuredPaperToDrafts(parseStructuredPaperOcr({ questions: [baseQuestion] }));
    expect(drafts.pendingConfirmationCount).toBe(1);
    const validated = validateStructuredPaperDrafts(drafts);
    expect(validated.confirmationRequired).toBe(true);
    expect(() => validateStructuredPaperDrafts({ ...drafts, pendingConfirmationCount: 0 })).toThrow('待确认');
    expect(() => validateStructuredPaperDrafts({ ...drafts, confirmationRequired: false })).toThrow('确认');
  });

  it('never repeats shared material banners for consecutive questions using the same material', () => {
    const material = { id: 'm1', title: '阅读材料', text: '共同的阅读材料正文。' };
    const ocr = parseStructuredPaperOcr({
      questions: [
        { ...baseQuestion, sharedMaterial: material },
        { ...baseQuestion, sharedMaterial: material },
        { ...baseQuestion },
        { ...baseQuestion, sharedMaterial: material },
      ],
    });
    const md = renderStructuredPaperMarkdown(ocr);
    expect(md.match(/## 阅读材料/g)).toHaveLength(2);
    expect(md).toContain('共同的阅读材料正文');
  });
});

describe('adversarial school pulse inference', () => {
  it('rejects implausible ranges, time-like numbers, and out-of-range pages', () => {
    const impossible = inferSchoolPulseMetadataFromText('作业', '练习册 P32 第 1-20 题');
    expect(impossible.paperPageRoute).toBeUndefined();
    const timeLike = inferSchoolPulseMetadataFromText('作业', '晚上 7 点到 9 点，用时 40 分钟');
    expect(timeLike.paperPageRoute).toBeUndefined();
    expect(timeLike.schoolScene).toBeUndefined();
    const zeroPage = inferSchoolPulseMetadataFromText('作业', 'P0 第 2 题');
    expect(zeroPage.paperPageRoute).toBeUndefined();
    const hugePage = inferSchoolPulseMetadataFromText('作业', 'P2001 第 2 题');
    expect(hugePage.paperPageRoute).toBeUndefined();
  });

  it('expands legitimate ranges up to fifteen items and merges repeated mentions per page', () => {
    const inferred = inferSchoolPulseMetadataFromText('作业', 'P10 第 3-5 题；P10 第 7 题');
    expect(inferred.paperPageRoute).toEqual([{ pageNumber: 10, items: ['3', '4', '5', '7'] }]);
    const exact16 = inferSchoolPulseMetadataFromText('作业', 'P10 第 1-16 题');
    expect(exact16.paperPageRoute?.[0]?.items).toHaveLength(16);
    const tooWide = inferSchoolPulseMetadataFromText('作业', 'P10 第 1-17 题');
    expect(tooWide.paperPageRoute).toBeUndefined();
  });

  it('extracts bracketed notes and prefers TOC classification over other scenes', () => {
    const noted = inferSchoolPulseMetadataFromText('作业单', 'P32 第 2 题（必做）；P33 第 4 题（选做）');
    expect(noted.paperPageRoute).toEqual([
      { pageNumber: 32, items: ['2'], note: '必做' },
      { pageNumber: 33, items: ['4'], note: '选做' },
    ]);
    const tocWithHomework = inferSchoolPulseMetadataFromText(
      '教学进度与作业安排',
      '第1章 函数 .... 1\n第2章 数列 .... 24\n今日作业 P32 第 2 题',
    );
    expect(tocWithHomework.schoolScene).toBe('syllabus_toc');
  });

  it('deduplicates chapter entries by canonical id regardless of repeated TOC lines', () => {
    const inferred = inferSchoolPulseMetadataFromText(
      '目录',
      '第1章 函数基础 ...... 1\n第1章 函数基础 ...... 2\n第2章 数列 ...... 24',
    );
    expect(inferred.chapterSequence).toHaveLength(2);
    expect(inferred.chapterSequence?.[0]?.id).toBe('函数基础');
    expect(inferred.chapterSequence?.[0]?.title).toBe('第1章 函数基础');
  });

  it('drops malformed explicit metadata rows instead of trusting them', () => {
    const normalized = normalizeSchoolPulseMeta({
      schoolScene: 'nonexistent-scene',
      chapterSequence: [
        { id: '', title: '第1章 函数' },
        { id: 'x' },
        { id: 'ok', title: '第2章 数列' },
      ],
      paperPageRoute: [
        { pageNumber: 0, items: ['1'] },
        { pageNumber: 32, items: [] },
        { pageNumber: 33, items: ['2'] },
      ],
    });
    expect(normalized.schoolScene).toBeUndefined();
    expect(normalized.chapterSequence).toEqual([
      { id: '函数', title: '第1章 函数' },
      { id: 'ok', title: '第2章 数列' },
    ]);
    expect(normalized.paperPageRoute).toEqual([{ pageNumber: 33, items: ['2'] }]);
    const fallback = normalizeSchoolPulseMeta({}, { schoolScene: 'blackboard', chapterTitle: '第3章' });
    expect(fallback.schoolScene).toBe('blackboard');
  });
});

describe('adversarial extraction pipeline key handling', () => {
  const sourceId = factId('01J00000000000000000000004');

  it('rejects invalid modes, malformed epochs and out-of-range revisions in keys', () => {
    const base = { sourceId, sourceRev: 1, accessEpoch: '0', mode: 'local' };
    expect(parseExtractionKey(base)).toMatchObject({ mode: 'local' });
    for (const bad of [
      { ...base, mode: 'quantum-ocr' },
      { ...base, accessEpoch: '01' },
      { ...base, accessEpoch: '-1' },
      { ...base, sourceRev: 0 },
      { ...base, sourceRev: 1.5 },
      { ...base, scopeKey: 'x'.repeat(257) },
    ]) {
      expect(() => parseExtractionKey(bad)).toThrow();
    }
    expect(() => parseExtractionWorkKey('not json')).toThrow();
  });

  it('canonicalizes work keys so semantically identical keys serialize identically', () => {
    const key = { sourceId, sourceRev: 1 as Revision, accessEpoch: '0', mode: 'vision_llm' as const };
    const first = extractionWorkKey(key);
    const second = extractionWorkKey({
      mode: key.mode,
      accessEpoch: key.accessEpoch,
      sourceRev: key.sourceRev,
      sourceId: key.sourceId,
    });
    expect(first).toBe(second);
    expect(parseExtractionWorkKey(first)).toEqual(key);
    const scoped = extractionWorkKey({ ...key, scopeKey: 'page-1', params: { dpi: 300 } });
    const roundTrip = parseExtractionWorkKey(scoped);
    expect(roundTrip.scopeKey).toBe('page-1');
    expect(roundTrip.params).toEqual({ dpi: 300 });
  });

  it('refuses mismatched or missing receipts instead of inventing extraction values', () => {
    const key = { sourceId, sourceRev: 1 as Revision, accessEpoch: '0', mode: 'local' as const };
    const effect = { label: 'capture.extract:local', stepKey: 'local', input: {} };
    const plan = { key, kind: 'text' as const, originals: [], effect };
    expect(settleExtraction(plan as never, [])).toMatchObject({ kind: 'unknown' });
    expect(settleExtraction(plan as never, [{ request: effect, state: 'unknown' }])).toMatchObject({ kind: 'unknown' });
    const wrongLabel = settleExtraction(plan as never, [
      { request: { ...effect, label: 'capture.extract:vision_llm' }, state: 'done', result: { blocks: [] } },
    ]);
    expect(wrongLabel).toMatchObject({ kind: 'unknown' });
    const wrongStep = settleExtraction(plan as never, [
      { request: { ...effect, stepKey: 'other' }, state: 'done', result: { blocks: [] } },
    ]);
    expect(wrongStep).toMatchObject({ kind: 'unknown' });
    const ok = settleExtraction(plan as never, [
      { request: effect, state: 'done', result: { blocks: [], metadata: { engine: 'mineru' } } },
    ]);
    expect(ok).toMatchObject({ kind: 'value', value: { metadata: { engine: 'mineru' } } });
  });

  it('drops non-array blocks and non-object metadata rather than trusting malformed receipts', () => {
    const key = { sourceId, sourceRev: 1 as Revision, accessEpoch: '0', mode: 'local' as const };
    const effect = { label: 'capture.extract:local', stepKey: 'local', input: {} };
    const plan = { key, kind: 'text' as const, originals: [], effect };
    const malformed = settleExtraction(plan as never, [
      { request: effect, state: 'done', result: { blocks: 'not-array', metadata: 'not-object' } },
    ]);
    expect(malformed).toMatchObject({ kind: 'value', value: { blocks: [] } });
    expect((malformed as { value: { metadata?: unknown } }).value.metadata).toBeUndefined();
  });
});

describe('adversarial paper-return resolution', () => {
  const materialId = factId('01J00000000000000000000005');

  it('rejects text uploads, extraction options and invalid page selections', () => {
    const valid = { issuanceId: '01J00000000000000000000006', page: '2', purpose: 'storage' };
    expect(() => resolvePaperReturnSelection(valid, materialId, 'text')).toThrowError(expect.objectContaining({ status: 415 }));
    expect(() => resolvePaperReturnSelection({ ...valid, extraction: 'local' }, materialId, 'photo'))
      .toThrowError(expect.objectContaining({ status: 400 }));
    for (const bad of [
      { ...valid, page: '0' },
      { ...valid, page: '-1' },
      { ...valid, page: 'abc' },
      { ...valid, purpose: 'everywhere' },
      { ...valid, issuanceId: 'not-a-ulid' },
    ]) {
      expect(() => resolvePaperReturnSelection(bad, materialId, 'photo')).toThrowError(expect.objectContaining({ status: 400 }));
    }
    expect(resolvePaperReturnSelection(valid, materialId, 'photo')).toMatchObject({ page: 2, purpose: 'storage' });
    expect(resolvePaperReturnSelection(valid, materialId, 'pdf')).toMatchObject({ page: 2 });
  });
});

describe('adversarial local page extraction merging', () => {
  const extraction = (over: Partial<IntakeExtraction>): IntakeExtraction => ({
    status: 'ok',
    method: 'vision',
    text: 'text',
    error: null,
    warnings: [],
    pages: 1,
    truncated: false,
    characterCount: 4,
    ...over,
  });

  it('reports full failure when no page produces text, preferring real errors over defaults', () => {
    const empty = mergeLocalPageExtractions([extraction({ text: '' }), extraction({ text: '  ' })], 2);
    expect(empty).toMatchObject({ status: 'failed', pages: 2 });
    expect(empty.error).toContain('未得到可读文字');
    const withError = mergeLocalPageExtractions([
      extraction({ text: '', error: 'OCR 引擎崩溃' }),
      extraction({ text: '' }),
    ], 2);
    expect(withError.error).toBe('OCR 引擎崩溃');
    expect(withError.method).toBe('vision');
  });

  it('marks partial when any page is missing text or carries warnings', () => {
    const merged = mergeLocalPageExtractions([
      extraction({ text: '第一页' }),
      extraction({ text: '' }),
    ], 2);
    expect(merged.status).toBe('partial');
    expect(merged.text).toBe('第一页');
    expect(merged.warnings.some(w => w.includes('部分页面'))).toBe(true);
    const warned = mergeLocalPageExtractions([extraction({ text: 't', warnings: ['低置信度'] })], 1);
    expect(warned.status).toBe('partial');
    expect(warned.warnings).toContain('低置信度');
  });

  it('propagates truncation flags and caps total warnings at eight', () => {
    const noisy = Array.from({ length: 6 }, () => extraction({ text: 'x', warnings: ['w1', 'w2', 'w3'] }));
    const merged = mergeLocalPageExtractions(noisy, 6);
    expect(merged.warnings.length).toBeLessThanOrEqual(8);
    expect(merged.truncated).toBe(false);
    const trunc = mergeLocalPageExtractions([extraction({ text: 'x', truncated: true })], 1);
    expect(trunc.truncated).toBe(true);
    expect(trunc.status).toBe('partial');
  });

  it('joins multi-page text with blank-line separators in page order', () => {
    const merged = mergeLocalPageExtractions([
      extraction({ text: '甲' }),
      extraction({ text: '乙' }),
      extraction({ text: '丙' }),
    ], 3);
    expect(merged.text).toBe('甲\n\n乙\n\n丙');
    expect(merged.status).toBe('ok');
    expect(merged.characterCount).toBe('甲\n\n乙\n\n丙'.length);
  });
});

describe('adversarial source envelope adapters', () => {
  const NOW = '2026-12-01T09:00:00.000Z';

  it('creates no source blocks for whitespace-only local text but keeps them for real content', () => {
    const empty = adaptLocalSource({ kind: 'text', title: '空白', text: '   \n  ', recordedAt: NOW });
    expect(empty.unit.blocks).toEqual([]);
    const real = adaptLocalSource({ kind: 'text', title: '笔记', text: '  内容  ', recordedAt: NOW });
    expect(real.unit.blocks).toHaveLength(1);
    expect(real.retentionPolicy).toBe('retained');
    expect(real.originals).toEqual([]);
  });

  it('caps anki card ids at forty characters of key material without collisions in shape', () => {
    const longKey = 'k'.repeat(100);
    const anki = adaptAnkiSource({
      title: 'deck',
      lang: 'en',
      entries: [{ key: longKey, term: 'a', meaning: 'b' }],
      recordedAt: NOW,
    });
    const block = anki.unit.blocks[0]!;
    expect(block.id.length).toBeLessThanOrEqual('card-1-'.length + 40);
    expect(JSON.stringify(block.body)).toContain(longKey.slice(0, 10));
  });

  it('omits urlReadConfirmed unless explicitly confirmed and passes through paper-return envelopes', () => {
    const unconfirmed = adaptPublicLinkSource({ title: 't', url: 'https://x.example', recordedAt: NOW });
    expect(unconfirmed.urlReadConfirmed).toBeUndefined();
    const confirmed = adaptPublicLinkSource({ title: 't', url: 'https://x.example', confirmed: true, recordedAt: NOW });
    expect(confirmed.urlReadConfirmed).toBe(true);
    const visual = adaptVisualSource({
      kind: 'paper-return',
      title: '卷',
      originals: [{ blobRef: 'blob://x/1', name: 'p.png', mediaType: 'image/png', size: 10, sha256: SHA }],
      recordedAt: NOW,
      paperReturn: { issuanceId: factId('01J00000000000000000000006'), page: 1, original: 0 } as never,
    });
    expect(visual.paperReturn).toMatchObject({ page: 1 });
    expect(visual.unit.blocks).toEqual([]);
  });
});

describe('adversarial paper process assessment guards', () => {
  const crop = { page: 1, sha256: SHA, bbox: [20, 30, 110, 70] as const };
  const studentStep: PaperProcessStep = {
    text: 'x > 0',
    ink: 'student' as const,
    trace: 'clear' as const,
    evidenceCropRef: crop,
    changesConclusion: false,
    downstreamResolves: true,
  };
  const makePage = (steps: readonly PaperProcessStep[], audits: readonly { kind: 'domain'; step: number }[] = []) => ({
    page: 1,
    sha256: SHA,
    width: 800,
    height: 1000,
    state: 'ready' as const,
    questions: [{ index: 1, number: '1', steps, audits }],
  });

  it('keeps audit anchors only for legible student steps and drops red or illegible ones', () => {
    const page = makePage(
      [
        studentStep,
        { ...studentStep, ink: 'red' as const },
        { ...studentStep, trace: 'altered' as const },
        { ...studentStep, text: '' },
      ],
      [
        { kind: 'domain', step: 0 },
        { kind: 'domain', step: 1 },
        { kind: 'domain', step: 2 },
        { kind: 'domain', step: 3 },
        { kind: 'domain', step: 99 },
      ],
    );
    const assessment = assessPaperProcess(page as never);
    expect(assessment.grader_audit).toHaveLength(1);
    expect(assessment.grader_audit[0]?.step).toBe(0);
  });

  it('strips conceptual causes and slip types from unverified or grader tracks', () => {
    const page = makePage([
      { ...studentStep, execution_slip_type: 'copied_symbol' as const, conceptual_cause: '误用定理' },
      { ...studentStep, trace: 'ambiguous' as const, execution_slip_type: 'carryover' as const, conceptual_cause: '误用定理' },
      { ...studentStep, ink: 'red' as const, execution_slip_type: 'missed_negation' as const, conceptual_cause: '误用定理' },
    ]);
    const assessment = assessPaperProcess(page as never);
    const [clean, ambiguous, red] = assessment.steps;
    expect(clean?.execution_slip_type).toBe('copied_symbol');
    expect(clean?.conceptual_cause).toBe('误用定理');
    expect(ambiguous?.execution_slip_type).toBeUndefined();
    expect(ambiguous?.conceptual_cause).toBeUndefined();
    expect(red?.execution_slip_type).toBeUndefined();
    expect(red?.track).toBe('grader_annotation');
  });

  it('gates pause hotspots above 2500ms and erase rework at two counts or one long erase', () => {
    const page = makePage([studentStep]);
    const below = assessPaperProcess(page as never, {
      strokeHotspots: [
        { itemId: 'q', slotId: 'a', kind: 'pause', durationMs: 2500, x: 0.5, y: 0.5, count: 1, bbox: [0, 0, 1, 1] },
        { itemId: 'q', slotId: 'a', kind: 'erase', durationMs: 999, x: 0.5, y: 0.5, count: 1, bbox: [0, 0, 1, 1] },
      ],
    });
    expect(below.processSignals).toBeUndefined();
    const pauseHit = assessPaperProcess(page as never, {
      strokeHotspots: [{ itemId: 'q', slotId: 'a', kind: 'pause', durationMs: 2501, x: 0.5, y: 0.5, count: 1, bbox: [0, 0, 1, 1] }],
    });
    expect(pauseHit.processSignals).toEqual(['hesitation_hotspot']);
    const countHit = assessPaperProcess(page as never, {
      strokeHotspots: [{ itemId: 'q', slotId: 'a', kind: 'erase', durationMs: 300, x: 0.5, y: 0.5, count: 2, bbox: [0, 0, 1, 1] }],
    });
    expect(countHit.processSignals).toEqual(['erase_rework']);
    const longErase = assessPaperProcess(page as never, {
      strokeHotspots: [{ itemId: 'q', slotId: 'a', kind: 'erase', durationMs: 1000, x: 0.5, y: 0.5, count: 1, bbox: [0, 0, 1, 1] }],
    });
    expect(longErase.processSignals).toEqual(['erase_rework']);
  });

  it('excludes past exams and single-paper slips from pre-exam checklists', () => {
    const page = makePage([{ ...studentStep, execution_slip_type: 'copied_symbol' as const }]);
    const assessed = assessPaperProcess(page as never);
    const oneRun = executionFingerprint([{ id: 'r1', pages: [assessed] }], {
      now: Date.UTC(2026, 11, 8),
      examAt: Date.UTC(2026, 11, 9),
    });
    expect(oneRun.preExamChecks).toEqual([]);
    const twoRuns = executionFingerprint(
      [
        { id: 'r1', pages: [assessed] },
        { id: 'r2', pages: [assessed] },
      ],
      { now: Date.UTC(2026, 11, 8), examAt: Date.UTC(2026, 11, 9) },
    );
    expect(twoRuns.preExamChecks).toHaveLength(1);
    const pastExam = executionFingerprint(
      [
        { id: 'r1', pages: [assessed] },
        { id: 'r2', pages: [assessed] },
      ],
      { now: Date.UTC(2026, 11, 10), examAt: Date.UTC(2026, 11, 9) },
    );
    expect(pastExam.preExamChecks).toEqual([]);
    const sameSlipTwiceInOnePaper = executionFingerprint(
      [{ id: 'r1', pages: [assessed, assessed] }],
      { now: Date.UTC(2026, 11, 8), examAt: Date.UTC(2026, 11, 9) },
    );
    expect(sameSlipTwiceInOnePaper.preExamChecks).toEqual([]);
  });

  it('composes feedback without fabricating errors and prefers slip guidance over audit patches', () => {
    const slipPage = makePage([{ ...studentStep, execution_slip_type: 'copied_symbol' as const }], [{ kind: 'domain', step: 0 }]);
    const slipAssessed = assessPaperProcess(slipPage as never);
    const feedback = wisePaperFeedback(slipAssessed);
    expect(feedback).toContain('誊写后回对原式符号');
    expect(feedback).not.toContain('取值范围');
    const auditOnly = assessPaperProcess(makePage([studentStep], [{ kind: 'domain', step: 0 }]) as never);
    expect(wisePaperFeedback(auditOnly)).toContain('取值范围');
    const unclearOnly = assessPaperProcess(makePage([{ ...studentStep, trace: 'ambiguous' as const }]) as never);
    expect(wisePaperFeedback(unclearOnly)).toContain('读不准');
    const clean = assessPaperProcess(makePage([studentStep]) as never);
    expect(wisePaperFeedback(clean)).toBeUndefined();
  });

  it('caps clarification choices at two dismissible readings per page', () => {
    const ambiguousStep = {
      ...studentStep,
      trace: 'ambiguous' as const,
      alternatives: ['0', '6'] as const,
      changesConclusion: true,
      downstreamResolves: false,
    };
    const page = makePage([ambiguousStep, ambiguousStep, ambiguousStep]);
    const assessment = assessPaperProcess(page as never);
    expect(assessment.clarification).toHaveLength(2);
    expect(assessment.clarification.every(c => c.state === 'optional')).toBe(true);
    const nonFlipping = makePage([{ ...ambiguousStep, changesConclusion: false }]);
    expect(assessPaperProcess(nonFlipping as never).clarification).toEqual([]);
    const resolvable = makePage([{ ...ambiguousStep, downstreamResolves: true }]);
    expect(assessPaperProcess(resolvable as never).clarification).toEqual([]);
  });
});

describe('adversarial intake correction and retry preparation', () => {
  const materialId = factId('01J00000000000000000000007');

  it('wraps invalid correction payloads as 400s and keeps valid ones intact', () => {
    const identity = (id: FactId) => id;
    const valid = prepareIntakeCorrection(
      { materialId, requestId: 'request-cr1', expectedRev: 2, text: '更正后的文字' },
      identity,
    );
    expect(valid.materialId).toBe(materialId);
    expect(valid.data).toMatchObject({ materialId, expectedRev: 2 });
    for (const bad of [
      { materialId, requestId: 'request-cr2', expectedRev: 0, text: 'x' },
      { materialId, requestId: 'request-cr3', expectedRev: 2, text: '' },
    ]) {
      expect(() => prepareIntakeCorrection(bad as never, identity)).toThrowError(expect.objectContaining({ status: 400 }));
    }
    expect(() =>
      prepareIntakeCorrection({ materialId, requestId: 'x', expectedRev: 2, text: 't' } as never, identity),
    ).toThrowError(expect.objectContaining({ status: 400 }));
  });

  it('wraps invalid vision-retry payloads as 400s and keeps valid ones intact', () => {
    const identity = (id: FactId) => id;
    const valid = prepareIntakeVisionRetry(
      { materialId, requestId: 'request-vr1', expectedRev: 3 },
      identity,
    );
    expect(valid.data).toMatchObject({ materialId, expectedRev: 3 });
    const withPages = prepareIntakeVisionRetry(
      { materialId, requestId: 'request-vr2', expectedRev: 3, expectedMaterialRev: 1, pages: [1, 2] },
      identity,
    );
    expect(withPages.data).toMatchObject({ expectedMaterialRev: 1 });
    expect(() =>
      prepareIntakeVisionRetry({ materialId, requestId: 'request-vr3', expectedRev: 0 } as never, identity),
    ).toThrowError(expect.objectContaining({ status: 400 }));
  });

  it('detects blind-drop uploads only for the exact learning+vision combination with compatible media', () => {
    expect(isBlindDropMedia('application/pdf')).toBe(true);
    expect(isBlindDropMedia('image/png')).toBe(true);
    expect(isBlindDropMedia('image/jpeg')).toBe(true);
    expect(isBlindDropMedia('image/webp')).toBe(false);
    expect(isBlindDropMedia('text/plain')).toBe(false);
    const upload = (over: Record<string, unknown>) => ({
      purposePreset: 'learning',
      extraction: 'vision_llm',
      declaredType: 'image/png',
      ...over,
    });
    expect(isBlindDropUpload(upload({}))).toBe(true);
    expect(isBlindDropUpload(upload({ declaredType: 'image/gif' }))).toBe(false);
    expect(isBlindDropUpload(upload({ declaredType: undefined, filename: 'scan.PDF' }))).toBe(true);
    expect(isBlindDropUpload(upload({ declaredType: undefined, filename: 'scan.heic' }))).toBe(false);
    expect(isBlindDropUpload(upload({ purposePreset: 'save_only' }))).toBe(false);
    expect(isBlindDropUpload(upload({ extraction: 'mineru' }))).toBe(false);
    expect(isBlindDropUpload(upload({ extraction: undefined }))).toBe(false);
  });
});
