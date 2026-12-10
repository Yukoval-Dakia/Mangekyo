import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, uploadAttachment } from './api.ts';

function fakeRequest() {
  return {
    status: 0,
    response: null as unknown,
    upload: {
      onprogress: null as ((event: Pick<ProgressEvent, 'lengthComputable' | 'loaded' | 'total'>) => void) | null,
    },
    onload: null as (() => void) | null,
    onerror: null as (() => void) | null,
    onabort: null as (() => void) | null,
    open: vi.fn(),
    send: vi.fn(),
    abort: vi.fn(),
  };
}

describe('卷册附件上传', () => {
  const file = new File(['image'], 'answer.png', { type: 'image/png' });
  let xhr: ReturnType<typeof fakeRequest>;

  beforeEach(() => {
    xhr = fakeRequest();
    xhr.abort.mockImplementation(() => xhr.onabort?.());
    vi.stubGlobal('XMLHttpRequest', function () { return xhr; });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('sends multipart data, reports progress, and normalizes the receipt', async () => {
    const signal = new AbortController();
    const progress = vi.fn();
    const upload = uploadAttachment('paper/id', {
      file,
      itemId: 'item1',
      scope: 'once',
      requestId: 'request1',
      signal: signal.signal,
    }, progress);

    expect(xhr.open).toHaveBeenCalledWith('POST', '/api/papers/paper%2Fid/attachments');
    const form = xhr.send.mock.calls[0]?.[0] as FormData;
    expect(form.get('file')).toMatchObject({ name: file.name, type: file.type });
    expect(form.get('itemId')).toBe('item1');
    expect(form.get('scope')).toBe('once');
    expect(form.get('requestId')).toBe('request1');
    xhr.upload.onprogress?.({ lengthComputable: false, loaded: 2, total: 4 });
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 4 });
    expect(progress.mock.calls).toEqual([[0.5]]);

    xhr.status = 201;
    xhr.response = { originalId: 'asset1', rev: 2, scope: 'once' };
    xhr.onload?.();
    await expect(upload).resolves.toEqual({
      originalId: 'asset1', rev: 2, url: '', mimeType: 'image/png', scope: 'once',
    });
    signal.abort();
    expect(xhr.abort).not.toHaveBeenCalled();
  });

  it.each([
    [409, { error: '原件已变更。', code: 'stale_original' }, { code: 'stale_original', message: '原件已变更。' }],
    [201, { originalId: 'asset1' }, {}],
  ])('rejects unusable HTTP %s receipts as ApiError', async (status, response, error) => {
    const upload = uploadAttachment('paper1', { file }, vi.fn());
    xhr.status = status;
    xhr.response = response;
    xhr.onload?.();
    await expect(upload).rejects.toBeInstanceOf(ApiError);
    await expect(upload).rejects.toMatchObject({ status, ...error });
  });

  it('preserves the network failure message', async () => {
    const upload = uploadAttachment('paper1', { file }, vi.fn());
    xhr.onerror?.();
    await expect(upload).rejects.toMatchObject({ status: 0, message: '网络异常，未能上传图片。' });
  });

  it('aborts an in-flight upload and skips sending a pre-cancelled upload', async () => {
    const controller = new AbortController();
    const upload = uploadAttachment('paper1', { file, signal: controller.signal }, vi.fn());
    expect(xhr.send).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(upload).rejects.toMatchObject({ status: 0, code: 'aborted' });
    expect(xhr.abort).toHaveBeenCalledTimes(1);

    const cancelled = uploadAttachment('paper1', { file, signal: controller.signal }, vi.fn());
    await expect(cancelled).rejects.toMatchObject({ status: 0, code: 'aborted' });
    expect(xhr.send).toHaveBeenCalledTimes(1);
  });
});
