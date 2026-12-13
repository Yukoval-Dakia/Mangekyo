import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { FactNotFoundError, LifecycleError, type Db, type LoadedModule } from '@mangekyo/kernel/host-api';
import { intakeFileLimit, intakeMultiPageBodyLimit } from '@mangekyo/module-capture/views/intake-document';
import { IntakeInputError, parseIntakePrivacy, prepareIntakeAppendPages } from '@mangekyo/module-capture/views/intake-operations';
import { IntakeQuestionConfirmConflict } from '@mangekyo/module-content/views/intake-question-bank';
import { endpointRequestId, isRequestError, requestError } from '../endpoint-kit.ts';
import * as identity from '../identity.ts';
import * as lifecycle from '../intake-lifecycle.ts';
import {
  formatIntakeErrorResponse, originalDownloadHeaders, parseIntakeRoute, parseMultipartAppendPagesForm,
  parseMultipartIntakeForm, readIntakeUpload, readIntakeValue,
} from '../intake-http.ts';
import { handleIntakeRequest, openIntake, processPdfPageBatches } from '../intake.ts';

const tinyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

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
    expect(() => parseMultipartIntakeForm(mixed, false)).toThrow('不要混用');
    const duplicated = baseForm();
    duplicated.append('title', '一');
    duplicated.append('title', '二');
    duplicated.set('file', file);
    expect(() => parseMultipartIntakeForm(duplicated, false)).toThrow('title');
    const stringFile = baseForm();
    stringFile.set('file', 'not-a-file');
    expect(() => parseMultipartIntakeForm(stringFile, false)).toThrow('文件');
  });

  it('rejects unknown intents and malformed paper-return combinations as 400s', () => {
    const bad = baseForm();
    bad.set('file', file);
    bad.set('intent', 'evil-intent');
    expect(() => parseMultipartIntakeForm(bad, false)).toThrow('交入用途无效');
    const paper = baseForm();
    paper.set('file', file);
    paper.set('intent', 'paper-return');
    paper.set('purposePreset', 'learning');
    expect(() => parseMultipartIntakeForm(paper, true)).toThrow('独立的授权入口');
    const paperMulti = baseForm();
    paperMulti.set('files', file);
    paperMulti.append('files', file);
    paperMulti.set('intent', 'paper-return');
    expect(() => parseMultipartIntakeForm(paperMulti, true)).toThrow('一个文件');
    const noPapers = baseForm();
    noPapers.set('file', file);
    noPapers.set('intent', 'paper-return');
    expect(() => parseMultipartIntakeForm(noPapers, false)).toThrow('交入用途无效');
  });

  it('routes multi-file capture intents into capture-pages and enforces the six-page ceiling', () => {
    const form = baseForm();
    for (let i = 0; i < 7; i += 1) form.append('files', file);
    expect(() => parseMultipartIntakeForm(form, false)).toThrow('最多合并');
    const six = baseForm();
    for (let i = 0; i < 6; i += 1) six.append('files', file);
    expect(parseMultipartIntakeForm(six, false).kind).toBe('capture-pages');
    const one = baseForm();
    one.set('file', file);
    expect(parseMultipartIntakeForm(one, false).kind).toBe('capture');
  });

  it('fails closed when revision fields are not positive integers', () => {
    for (const bad of ['abc', '0', '1.5']) {
      const form = new FormData();
      form.set('requestId', 'request-rx');
      form.set('expectedRev', bad);
      form.set('file', new File([tinyPng], 'p.png', { type: 'image/png' }));
      const parsed = parseMultipartAppendPagesForm(form);
      expect(() => readIntakeValue(() =>
        prepareIntakeAppendPages(
          {
            materialId: 'B'.repeat(26),
            requestId: 'request-rx',
            expectedRev: parsed.expectedRev,
            pages: [{ filename: 'p.png', bytes: tinyPng }],
          },
          () => ({ kind: 'photo', mediaType: 'image/png' }),
          () => 'a'.repeat(64),
        ),
      )).toThrowError(expect.objectContaining({ status: 400 }));
    }
  });
});

it('reads the learnerNote multipart field exactly once and rejects duplicates', () => {
  const file = new File([new Uint8Array(4)], 'p1.png', { type: 'image/png' });
  const formWith = (note?: string) => {
    const form = new FormData();
    form.set('requestId', 'r1');
    form.set('deletionWatermark', '0');
    if (note !== undefined) form.set('learnerNote', note);
    form.set('file', file);
    return form;
  };
  expect(parseMultipartIntakeForm(formWith('原话'), false).fields.learnerNote).toBe('原话');
  expect(parseMultipartIntakeForm(formWith(), false).fields.learnerNote).toBeUndefined();
  const dup = formWith();
  dup.append('learnerNote', '一');
  dup.append('learnerNote', '二');
  expect(() => parseMultipartIntakeForm(dup, false)).toThrow('learnerNote');
});

describe('intake routing, download headers and failures', () => {
  it('uses the first validation issue path and preserves a structured error from nested parsers', () => {
    const schemaError = Object.assign(new Error('格式错误。'), {
      issues: [{ path: ['items', 0, 'id'], message: '题目标识无效。' }, { path: ['title'], message: '缺少标题。' }],
    });
    const validate = () => identity.parseRequest(() => { throw schemaError; });
    expect(() => identity.parseRequest(validate)).toThrowError(expect.objectContaining({
      status: 400, message: '题目标识无效。', responseCode: 'invalid_field', field: 'items.0.id',
    }));
    expect(() => endpointRequestId({})).toThrowError(expect.objectContaining({ responseCode: 'missing_field', field: 'requestId' }));
    expect(() => readIntakeValue(() => parseIntakePrivacy({ purposePreset: 'ephemeral_24h', expiresAt: 'bad-date' })))
      .toThrowError(expect.objectContaining({ responseCode: 'invalid_field', field: 'expiresAt' }));
  });

  it('uses the same request errors for endpoint validation and erasure before any writes', async () => {
    const failure = requestError(409, '冲突', 'conflict');
    expect(failure).toBeInstanceOf(identity.RequestError);
    expect(failure.responseCode).toBe('conflict');
    expect(endpointRequestId({ requestId: '0123_A-b' })).toBe('0123_A-b');
    expect(() => endpointRequestId({ requestId: 'short' })).toThrowError(expect.objectContaining({ status: 400 }));
    expect(identity.submittedWatermark({})).toBe('0');
    expect(() => identity.submittedWatermark({ deletionWatermark: '01' })).toThrow(LifecycleError);
    const remove = vi.fn();
    const { erase } = lifecycle.openIntakeLifecycle({} as Db, remove);
    const id = 'A'.repeat(26);
    const invalid = { requestId: 'short', expectedRev: 1 };
    await expect(erase(id, invalid)).rejects.toMatchObject({ status: 403 });
    const error = await erase(id, { ...invalid, confirmation: 'permanently-delete-original' }).catch(error => error);
    expect(isRequestError(error)).toBe(true);
    expect(error).toMatchObject({ status: 400, message: '这次操作无效，请重试。' });
    expect(remove).not.toHaveBeenCalled();
  });

  it('maps domain validation failures consistently for host callers and HTTP responses', () => {
    for (const [reason, status] of [
      ['invalid', 400], ['confirmation-required', 403], ['missing', 404], ['too-large', 413], ['unsupported', 415],
    ] as const) {
      const error = new IntakeInputError(reason, '校验失败');
      expect(() => readIntakeValue(() => { throw error; })).toThrowError(expect.objectContaining({ status, message: error.message }));
      expect(formatIntakeErrorResponse(error, 'fallback')).toEqual({
        status, body: { error: error.message, ...(status === 400 ? { code: 'invalid_request' } : {}) },
      });
    }
    const unknown = new Error('internal');
    expect(() => readIntakeValue(() => { throw unknown; })).toThrow(unknown);
  });

  it('rejects out-of-range page numbers and unknown actions without routing them anywhere', () => {
    const id = 'A'.repeat(26);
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
    expect(formatIntakeErrorResponse(new identity.RequestError(409, '冲突'), 'fallback')).toEqual({ status: 409, body: { error: '冲突' } });
    expect(formatIntakeErrorResponse(new SyntaxError('bad json'), 'fallback', { syntaxMessage: 'JSON 无效' })).toEqual({
      status: 400,
      body: { error: 'JSON 无效', code: 'invalid_body' },
    });
    const unknown = formatIntakeErrorResponse(new Error('secret internals'), 'fallback');
    expect(unknown.status).toBe(500);
    expect(unknown.body.error).toBe('fallback');
    expect(JSON.stringify(unknown)).not.toContain('secret');
    const stale = new LifecycleError(409, '删除水位过期。', 'stale_watermark');
    expect(formatIntakeErrorResponse(stale, 'fallback')).toEqual({ status: 409, body: { error: stale.message } });
    expect(formatIntakeErrorResponse(stale, 'fallback', { includeCode: true }).body).toEqual({ error: stale.message, code: stale.code });
  });
});

async function requestFor(body: Response, headers: IncomingMessage['headers'] = {}) {
  const request = new IncomingMessage(new Socket());
  request.headers = { 'content-type': body.headers.get('content-type') ?? '', ...headers };
  request.push(Buffer.from(await body.arrayBuffer()));
  request.push(null);
  return request;
}

describe('intake HTTP dispatch without a listening server', () => {
  const pending = { requestedExtraction: 'vision_llm', extraction: { status: 'pending' } };
  const formWithPages = (...names: string[]) => {
    const form = new FormData();
    form.set('requestId', 'test-1234');
    form.set('deletionWatermark', '17');
    for (const name of names) form.append('files', new File([tinyPng], name, { type: 'image/png' }));
    return form;
  };
  const dispatch = async (request: IncomingMessage, path = '/api/intake') => {
    const intake = {
      capture: vi.fn().mockResolvedValue({ ...pending, requestedExtraction: 'mineru' }),
      capturePages: vi.fn().mockResolvedValue(pending),
      appendPages: vi.fn().mockResolvedValue(pending),
      paperReturn: vi.fn().mockResolvedValue({ id: 'paper' }),
    };
    const response = new ServerResponse(request);
    const papers = { upload: vi.fn() };
    try {
      const stub = intake as unknown as Parameters<typeof handleIntakeRequest>[0];
      expect(await handleIntakeRequest(stub, request, response, path, 'POST', papers)).toBe(true);
      return { ...intake, response, papers };
    } finally {
      request.socket.destroy();
    }
  };

  it('uses the original request id for raw uploads and decodes UTF-8 header values', async () => {
    const encode = (value: string) => Buffer.from(value).toString('latin1');
    const req = await requestFor(new Response(tinyPng), {
      'content-type': 'IMAGE/PNG; charset=binary', 'x-request-id': 'raw-request', 'x-deletion-watermark': '31',
      'x-title': encode('原卷'), 'x-learner-note': encode('原话'), 'x-filename': encode('卷.png'),
      'x-intake-purpose-preset': 'learning', 'x-intake-extraction': 'vision_llm',
    });
    const { capture, response } = await dispatch(req);
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'raw-request', deletionWatermark: '31', declaredType: 'image/png', title: '原卷', learnerNote: '原话',
      filename: '卷.png', purposePreset: 'learning', extraction: 'vision_llm', bytes: Buffer.from(tinyPng),
    }));
    expect(response.statusCode).toBe(201);
    expect(response.getHeader('X-Deletion-Watermark')).toBe('31');
  });

  it('passes single multipart learning photos through blind drop only with explicit vision recognition', async () => {
    const form = formWithPages('paper.png');
    form.set('purposePreset', 'learning');
    const ordinary = await dispatch(await requestFor(new Response(form)));
    expect(ordinary.capture).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'test-1234' }));
    form.set('extraction', 'vision_llm');
    const blind = await dispatch(await requestFor(new Response(form)));
    expect(blind.capture).toHaveBeenCalledWith(expect.objectContaining({
      blindDrop: true, requestId: expect.stringMatching(/^blind-drop-[a-f0-9]{64}$/), deletionWatermark: '17',
    }));
  });

  it('preserves order and revision fields for initial capture and appended pages', async () => {
    const form = formWithPages('b.png', 'a.png');
    const { response, capturePages } = await dispatch(await requestFor(new Response(form)));
    const pages = ['b.png', 'a.png'].map(filename => ({ filename, declaredType: 'image/png', bytes: Buffer.from(tinyPng) }));
    expect(capturePages).toHaveBeenCalledWith(expect.objectContaining({ pages, deletionWatermark: '17' }));
    expect(response.statusCode).toBe(202);
    expect(response.getHeader('X-Deletion-Watermark')).toBe('17');
    form.set('expectedRev', '7');
    form.set('expectedMaterialRev', '3');
    const materialId = 'A'.repeat(26);
    const append = await dispatch(await requestFor(new Response(form)), `/api/materials/${materialId}/pages`);
    expect(append.appendPages).toHaveBeenCalledWith({ materialId, pages, requestId: 'test-1234', expectedRev: 7, expectedMaterialRev: 3 });
    expect(append.response.statusCode).toBe(202);
  });

  it('keeps paper returns separate from ordinary capture and blind drop', async () => {
    const form = formWithPages('paper.png');
    const fields = { purpose: 'storage', issuanceId: 'B'.repeat(26), page: '2', retryId: 'retry-1234' };
    form.set('intent', 'paper-return');
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    const { paperReturn, papers, capture, response } = await dispatch(await requestFor(new Response(form)));
    expect(paperReturn).toHaveBeenCalledWith(expect.objectContaining({ ...fields, deletionWatermark: '17' }), papers);
    expect(capture).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(201);
    const blind = await requestFor(new Response(form));
    try {
      await expect(readIntakeUpload(blind, 'blind-drop')).rejects.toThrow('交入用途无效');
    } finally {
      blind.socket.destroy();
    }
  });

  it('rejects invalid raw headers and malformed multipart bodies before capture', async () => {
    for (const req of [
      await requestFor(new Response(tinyPng)),
      await requestFor(new Response(tinyPng), { 'x-request-id': 'test-1234', 'x-deletion-watermark': '01' }),
      await requestFor(new Response(tinyPng), { 'content-type': 'multipart/form-data' }),
    ]) {
      const { capture, response } = await dispatch(req);
      expect(capture).not.toHaveBeenCalled();
      expect(response.statusCode).toBe(400);
    }
  });

  it('enforces a single file and a smaller multipart body limit for blind drop', async () => {
    const form = formWithPages('a.png', 'b.png');
    for (const [target, length, status] of [
      ['blind-drop', 200, 400],
      ['blind-drop', intakeFileLimit + 512 * 1024 + 1, 413],
      ['intake', intakeMultiPageBodyLimit + 512 * 1024 + 1, 413],
    ] as const) {
      const request = await requestFor(new Response(form), { 'content-length': String(length) });
      try {
        await expect(readIntakeUpload(request, target)).rejects.toMatchObject({ status });
      } finally {
        request.socket.destroy();
      }
    }
  });
});

it('requires explicit bank confirmation, forwards only domain fields and preserves conflict responses', async () => {
  const db = {} as Db;
  const execute = vi.fn();
  const host = { ...identity.studioHost(db), boundHandler: () => execute };
  const hostSpy = vi.spyOn(identity, 'studioHost').mockReturnValue(host);
  const objectSpy = vi.spyOn(lifecycle, 'openIntakeObjects').mockReturnValue({} as ReturnType<typeof lifecycle.openIntakeObjects>);
  try {
    const intake = openIntake(db, {} as LoadedModule, {} as LoadedModule);
    const materialId = 'A'.repeat(26);
    const items = [{ draftId: 'd1', title: '试题', stem: '题干' }];
    const fields = { expectedMaterialRev: 3, expectedIntakeRev: 2, purpose: 'storage', linkConcepts: false, items };
    const request = { ...fields, mode: 'bank', requestId: 'confirm-request', materialId: 'B'.repeat(26) };
    await expect(intake.confirmDrafts(materialId, request)).rejects.toMatchObject({ status: 400, message: '加入题库需要学习者显式确认。' });
    expect(execute).not.toHaveBeenCalled();
    const confirm = () => intake.confirmDrafts(materialId, { ...request, confirmedByLearner: true });
    for (const [error, status] of [
      [new FactNotFoundError(), 404],
      [new IntakeQuestionConfirmConflict('题目冲突'), 409],
      [new Error('Fact revision conflict'), 409],
      [new Error('Command ID already used with a different command identity'), 409],
      [new Error('材料版本已变化。'), 409],
    ] as const) {
      execute.mockRejectedValueOnce(error);
      await expect(confirm()).rejects.toMatchObject({ status });
    }
    expect(execute.mock.calls[0]?.[0].input).toEqual({ ...fields, confirmedByLearner: true, materialId });
    const unknown = new Error('unknown');
    execute.mockRejectedValueOnce(unknown);
    await expect(confirm()).rejects.toBe(unknown);
  } finally {
    objectSpy.mockRestore();
    hostSpy.mockRestore();
  }
});

describe('PDF batch execution', () => {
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
