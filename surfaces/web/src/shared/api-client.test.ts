import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  AUTH_REQUIRED_EVENT,
  api,
  apiFetch,
  apiJson,
  apiPost,
  describeAuthoringError,
  describeAuthoringOrigin,
  formatLearnerError,
  generatePersonalTextbook,
  issueGraphQuickPaper,
  readReadingAids,
  sanitizeLearnerText,
  submissionId,
  updateTodayGoalStatus,
} from '../api.ts';
import { attemptVerdictLabel, errorStageLabel, humanizeAgentStepLabel, recordKindLabel, relationLabel } from '../learning-labels.ts';
import { isUlid, parseQuickPaperResponse, parseStructuredBankAnswerRows } from './safe-values.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k: string) { return map.has(k) ? map.get(k)! : null; },
    key(i: number) { return [...map.keys()][i] ?? null; },
    removeItem(k: string) { map.delete(k); },
    setItem(k: string, v: string) { map.set(k, String(v)); },
  };
}

describe('api transport core & helpers', () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = globalThis.localStorage;

  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'localStorage', { value: makeMemoryStorage(), configurable: true, writable: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'localStorage', { value: originalStorage, configurable: true, writable: true });
  });

  it('sends JSON via apiJson/apiPost and parses response payload', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return jsonResponse({ ok: true, id: 'rec_1' });
    }) as typeof fetch;

    const got = await api<{ ok: boolean; id: string }>('/ping');
    expect(got).toEqual({ ok: true, id: 'rec_1' });
    expect(calls[0]?.url).toBe('/api/ping');

    const posted = await apiPost<{ ok: boolean }>('/echo', { hello: 'world' });
    expect(posted.ok).toBe(true);
    expect(calls[1]?.url).toBe('/api/echo');
    expect(calls[1]?.init?.method).toBe('POST');
    expect(calls[1]?.init?.body).toBe(JSON.stringify({ hello: 'world' }));
  });

  it('dispatches auth-required on 401 via apiFetch unless emitAuth is false', async () => {
    const events: Event[] = [];
    const fakeWindow = { dispatchEvent: (e: Event) => { events.push(e); return true; } };
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true, writable: true });
    try {
      globalThis.fetch = (async () => new Response('unauthorized', { status: 401 })) as typeof fetch;
      const silent = await apiFetch('/api/probe', { emitAuth: false });
      expect(silent.status).toBe(401);
      expect(events).toHaveLength(0);

      const loud = await apiFetch('/api/protected');
      expect(loud.status).toBe(401);
      expect(events.map(e => e.type)).toEqual([AUTH_REQUIRED_EVENT]);
    } finally {
      Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true, writable: true });
    }
  });

  it('normalizes HTTP error payloads and status fallbacks into learner-friendly ApiError', async () => {
    globalThis.fetch = (async () => jsonResponse({ error: '模型尚未配置', code: 'model_missing' }, 422)) as typeof fetch;
    let caught: unknown;
    try {
      await apiJson('/broken');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(422);
    expect((caught as ApiError).message).toBe('模型尚未配置');
    expect((caught as ApiError).code).toBe('model_missing');

    globalThis.fetch = (async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })) as typeof fetch;
    await expect(apiJson('/gateway')).rejects.toMatchObject({
      status: 502,
      message: '模型或服务暂时繁忙，可稍后重试或切换模型。',
    });

    expect(formatLearnerError(new TypeError('Failed to fetch'))).toContain('本机服务暂时连不上');
    expect(formatLearnerError(new ApiError(409, '记录已变更'))).toBe('记录已变更');
  });

  it('never leaks internal addresses, transport codes or raw JSON payloads to learners', () => {
    expect(formatLearnerError(new Error('connect ECONNREFUSED http://host.docker.internal:8420/api'))).toContain('本机服务暂时连不上');
    expect(formatLearnerError(new Error('UND_ERR_SOCKET'))).toContain('本机服务暂时连不上');
    expect(formatLearnerError(new Error('connect ETIMEDOUT 127.0.0.1:3000'))).toBe('等待响应超时了，请稍后重试。');
    expect(formatLearnerError(new ApiError(500, '请求失败：http://127.0.0.1:3000/api/settings 未响应')))
      .not.toMatch(/https?:\/\/|127\.0\.0\.1|localhost|host\.docker/i);
    expect(formatLearnerError(new Error('{"ok":false,"error":{"message":"boom"}}'))).toBe('操作暂时没有完成，请稍后重试。');
    expect(formatLearnerError(new ApiError(500, '{"error":"boom"}'))).toBe('服务遇到了一点小问题，请稍后重试。');
    expect(sanitizeLearnerText('失败 host.docker.internal:8420/api')).toBe('失败');
  });

  it('MAN-275 只翻译报错里的内部术语，保留学习材料原文和错误代码', () => {
    for (const raw of ['schema 校验失败', '找不到 fact', '无效 JSON']) {
      const error = new ApiError(400, raw, 'invalid_input');
      expect(error.code).toBe('invalid_input');
      expect(error.message).toBe('暂时读不到这份内容，请刷新后重试。');
      expect(formatLearnerError(new Error(raw))).toBe(error.message);
    }
    expect(formatLearnerError('请说明学科评估方式与客观边界。')).toBe('请检查题目和参考要点后再试。');
    expect(sanitizeLearnerText('JSON 语法笔记')).toBe('JSON 语法笔记');
  });

  it('rejects guarded POST without requestId and binds deletionWatermark when requestId is present', async () => {
    await expect(apiPost('/materials', { title: '讲义', text: '正文' })).rejects.toThrow('没能提交，请刷新后重试。');

    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/lifecycle') {
        return jsonResponse({ watermark: '0', tombstones: [] }, 200, { 'X-Deletion-Watermark': '0' });
      }
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return jsonResponse({ id: 'mat_1' }, 200, { 'X-Deletion-Watermark': '0' });
    }) as typeof fetch;

    const reqId = submissionId();
    const res = await apiPost<{ id: string }>('/materials', { requestId: reqId, title: '讲义', text: '正文' });
    expect(res.id).toBe('mat_1');
    expect(bodies[0]?.requestId).toBe(reqId);
    expect(bodies[0]?.deletionWatermark).toBe('0');
  });

  it('falls back to direct endpoint when durable /jobs returns 404/405', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url === '/api/jobs') return jsonResponse({ error: 'not found' }, 404);
      return jsonResponse({ id: 'tb_1', rev: 1, title: '牛顿定律', created: true });
    }) as typeof fetch;

    const res = await generatePersonalTextbook({ topic: '牛顿定律', requestId: submissionId() });
    expect(res.id).toBe('tb_1');
    expect(urls).toEqual(['/api/jobs', '/api/textbooks/generate']);
  });

  it('follows job receipts returned by the direct endpoint and never resubmits after acceptance', async () => {
    const job = { id: 'job_textbook', status: 'running' };
    const result = { id: 'tb_1', title: '牛顿定律' };
    const onJob = vi.fn();
    const fallback = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/jobs') return jsonResponse({ error: 'not found' }, 405);
      if (url === '/api/textbooks/generate') return jsonResponse({ job }, 202);
      return new Response(`id: 1\nevent: done\ndata: ${JSON.stringify(result)}\n\n`);
    });
    globalThis.fetch = fallback;
    const input = { topic: '牛顿定律', requestId: submissionId() };
    await expect(generatePersonalTextbook(input, { onJob })).resolves.toEqual(result);
    expect(onJob).toHaveBeenCalledWith(job);
    expect(fallback.mock.calls.map(([url]) => url)).toEqual([
      '/api/jobs', '/api/textbooks/generate', '/api/jobs/job_textbook/events?after=0',
    ]);

    const accepted = vi.fn(async (url: RequestInfo | URL) => String(url) === '/api/jobs'
      ? jsonResponse({ job }, 202) : jsonResponse({ error: '任务已移除' }, 404));
    globalThis.fetch = accepted;
    await expect(generatePersonalTextbook(input)).rejects.toMatchObject({ status: 404 });
    expect(accepted.mock.calls.map(([url]) => url)).toEqual(['/api/jobs', '/api/jobs/job_textbook/events?after=0']);
  });

  it('exposes machine-readable validation fields in ApiError', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ error: '请输入主题。', code: 'missing_field', field: 'topic' }, 400));
    await expect(apiPost('/textbooks/generate', {})).rejects.toMatchObject({
      status: 400, message: '请输入主题。', code: 'missing_field', field: 'topic',
    });
  });

  it('validates readReadingAids, issueGraphQuickPaper, updateTodayGoalStatus, and authoring helpers', async () => {
    const ulid = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/lifecycle') return jsonResponse({ watermark: '0', tombstones: [] }, 200, { 'X-Deletion-Watermark': '0' });
      if (url.startsWith('/api/bus/reading-aids?')) {
        return jsonResponse({
          comparison: { kind: 'scope_difference', passages: [], conditions: [], action: '对比范围' },
          prerequisites: [],
        });
      }
      if (url === `/api/knowledge/graph/${ulid}/quick-paper`) {
        return jsonResponse({ kind: 'paper', paperId: ulid, href: `/papers/${ulid}` });
      }
      if (url === '/api/today/goal') {
        return jsonResponse({ id: ulid, rev: 3 }, 200, { 'X-Deletion-Watermark': '0' });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const ctrl = new AbortController();
    const aids = await readReadingAids(
      { sourceId: ulid, rev: 2, blockId: 'b1' },
      ctrl.signal,
      { mode: 'comparison', refs: ['r1', 'r2'] },
    );
    expect(aids.comparison?.kind).toBe('scope_difference');

    const qp = await issueGraphQuickPaper(ulid, { count: 3 });
    expect(qp).toEqual({ kind: 'paper', paperId: ulid, href: `/papers/${ulid}` });

    const goal = await updateTodayGoalStatus({ id: ulid, expectedRev: 2, status: 'paused', requestId: submissionId() });
    expect(goal).toEqual({ id: ulid, rev: 3 });

    expect(describeAuthoringOrigin({ source: 'variant_pool', questions: [] })).toContain('已从题库选出你还没做过的同类题');
    expect(describeAuthoringOrigin({
      source: 'ai_authored',
      questions: [{ id: 'q1', prompt: 'p', href: '/q/1', verification: { status: 'verified', method: 'dual_solve', pythonChecked: true } }],
    })).toContain('Python 验算');
    expect(describeAuthoringError(new ApiError(503, 'raw', 'model_unavailable')).kind).toBe('model_unavailable');
  });
});

describe('safe-values & learning-labels', () => {
  it('validates ULIDs, quick-paper responses, structured bank answers, and learner labels', () => {
    expect(isUlid('01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(true);
    expect(isUlid('not-a-ulid')).toBe(false);

    expect(parseQuickPaperResponse({ kind: 'empty', reason: '暂无题目' })).toEqual({ kind: 'empty', message: '暂无题目' });
    expect(parseStructuredBankAnswerRows('[{"slotId":"s1","path":"a","value":{"x":1}}]')).toHaveLength(1);
    expect(parseStructuredBankAnswerRows('invalid')).toBeNull();

    expect(errorStageLabel('modeling')).toBe('概念与建模');
    expect(errorStageLabel('unknown_slug')).toBeNull();
    expect(attemptVerdictLabel('correct')).toBe('答对');
    expect(recordKindLabel('note')).toBe('笔记');
    expect(recordKindLabel('material')).toBe('材料');
    expect(recordKindLabel('weird_internal_kind')).toBe('记录');
    expect(relationLabel('references')).toBe('引用');
    expect(humanizeAgentStepLabel('vision-ocr')).toBe('正在识别试卷内容');
    expect(humanizeAgentStepLabel('概念（1-hop）')).toBe('概念');
    expect(humanizeAgentStepLabel('引用到透镜')).toBe('引用到同伴');
    expect(humanizeAgentStepLabel('step 01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe('step');
    expect(humanizeAgentStepLabel('internal_tool_slug')).toBe('同伴正在处理…');
  });
});
