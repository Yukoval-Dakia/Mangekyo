// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import StudioTextbooks, { TEXTBOOK_POLL_INTERVAL_MS } from './StudioTextbooks.tsx';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const failure = { at: '2026-12-14T00:00:00Z' };
const retryButton = (root: Element) => Array.from(root.querySelectorAll('button')).find(b => b.textContent === '重新起草');
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it.each([false, true])('MAN-278 首屏或轮询失败后等待主动重试，成功后刷新书架（先显示进度 %s）', async preparing => {
  const submitted: unknown[] = [];
  const job = Promise.withResolvers<Response>();
  let complete = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/textbooks?shelf=1')) return Response.json({
      pages: complete ? [{ id: 'physics', title: '动量守恒', rev: 1 }] : [], enabled: true, hasLearningBasis: true,
      preparing: preparing ? { title: '动量守恒', reason: 'goal' } : null,
      bootstrapFailure: preparing || complete ? null : failure,
    });
    if (url.endsWith('/api/jobs') && init?.method === 'POST') {
      submitted.push(JSON.parse(String(init.body)));
      return job.promise;
    }
    return Response.json({ jobs: [] });
  });
  const view = await mountComponent(<StudioTextbooks editor={false} />);
  const root = view.container;
  try {
    await flushMicrotasks(6);
    if (preparing) {
      expect(root.textContent).toContain('正在整理「动量守恒」');
      expect(retryButton(root)).toBeUndefined();
      preparing = false;
      await tick(TEXTBOOK_POLL_INTERVAL_MS);
    }
    await tick(20_000);
    expect(root.textContent).toContain('首批活教材暂时没整理出来');
    expect(root.textContent).not.toContain('你可以先从已有的学习内容开始');
    expect(submitted).toEqual([]);
    await clickElement(retryButton(root)!);
    expect(submitted).toMatchObject([{ kind: 'research_maintenance', input: { force: false, retryBootstrap: true } }]);
    expect(root.textContent).toContain('正在重新起草');
    expect(retryButton(root)).toBeUndefined();
    complete = true;
    await act(async () => {
      job.resolve(Response.json({ job: { status: 'done', result: { ran: true, authoredTextbookPages: 1 } } }));
    });
    await flushMicrotasks(6);
    expect(root.textContent).toContain('动量守恒');
    expect(root.textContent).not.toContain('暂时没整理出来');
    expect(retryButton(root)).toBeUndefined();
    expect(submitted).toHaveLength(1);
  } finally { await view.unmount(); }
});

it('MAN-278 网络异常保留重试按钮，备用路由再次零产出时不泄露原因或自动重跑', async () => {
  let requests = 0;
  let fallback: unknown;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/textbooks?shelf=1')) return Response.json({
      pages: [], enabled: true, hasLearningBasis: true, bootstrapFailure: failure,
    });
    if (url.endsWith('/api/jobs') && init?.method === 'POST')
      return Response.json({ error: 'model_failed' }, { status: ++requests === 1 ? 503 : 404 });
    if (url.endsWith('/api/research/maintenance/run')) {
      fallback = JSON.parse(String(init?.body));
      return Response.json({ ran: true, reason: 'empty_textbook_bootstrap', failureCodes: ['model_failed'], authoredTextbookPages: 0 });
    }
    return Response.json({ jobs: [] });
  });
  const view = await mountComponent(<StudioTextbooks editor={false} />);
  const root = view.container;
  try {
    await flushMicrotasks(6);
    await clickElement(retryButton(root)!);
    await flushMicrotasks(6);
    expect(root.textContent).toContain('稍后可以再试');
    await clickElement(retryButton(root)!);
    await flushMicrotasks(6);
    expect(fallback).toMatchObject({ retryBootstrap: true, requestId: expect.any(String) });
    await tick(20_000);
    expect(root.textContent).toContain('首批活教材暂时没整理出来');
    expect(root.textContent).not.toMatch(/model_failed|empty_textbook_bootstrap/);
    expect(retryButton(root)).toBeDefined();
    expect(requests).toBe(2);
  } finally { await view.unmount(); }
});

it('MAN-278 首批作业耗时超过轮询上限，仍在作业结束时刷新失败回执', async () => {
  const events = Promise.withResolvers<Response>();
  let complete = false;
  let submissions = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') submissions++;
    if (url.includes('/api/textbooks?shelf=1')) return Response.json({
      pages: [], enabled: true, hasLearningBasis: true,
      preparing: complete ? null : { title: '动量守恒', reason: 'goal', jobId: 'job-278' },
      bootstrapFailure: complete ? failure : null,
    });
    if (url.includes('/api/jobs/job-278/events')) return events.promise;
    return Response.json({ jobs: [] });
  });
  const view = await mountComponent(<StudioTextbooks editor={false} />);
  try {
    await flushMicrotasks(6);
    await tick(197_000);
    complete = true;
    await act(async () => {
      events.resolve(new Response('id: 1\nevent: done\ndata: {"authoredTextbookPages":0}\n\n'));
    });
    await flushMicrotasks(6);
    expect(view.container.textContent).not.toContain('已停止自动刷新');
    expect(retryButton(view.container)).toBeDefined();
    expect(submissions).toBe(0);
  } finally { await view.unmount(); }
});

it('MAN-272 推荐主题生成失败后再次点击使用新请求标识', async () => {
  const submitted: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/textbooks?shelf=1')) return Response.json({
      pages: [], enabled: true, hasLearningBasis: true, recommendedTopics: [{ id: 'physics', title: '双杆' }],
    });
    if (url.endsWith('/api/jobs') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (body.kind !== 'textbook_generate') return Response.json({ job: { status: 'done', result: { ran: false } } });
      submitted.push(body.requestId);
      return Response.json({ job: {
        status: 'failed', error: { code: 'effect_outcome_unknown', status: 409, message: '请重新试一次。' },
      } });
    }
    return Response.json({ jobs: [] });
  });
  const view = await mountComponent(<StudioTextbooks editor={false} />);
  try {
    await flushMicrotasks(6);
    for (let i = 0; i < 2; i++) {
      await clickElement(Array.from(view.container.querySelectorAll('button')).find(b => b.textContent === '双杆')!);
      await flushMicrotasks(6);
    }
    expect(submitted).toEqual([expect.any(String), expect.any(String)]);
    expect(submitted[1]).not.toBe(submitted[0]);
  } finally {
    await view.unmount();
  }
});
