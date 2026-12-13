// @vitest-environment happy-dom
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import { StudioCritiqueSurface } from '../studio-critique/StudioCritiqueSurface.tsx';
import * as deletion from '../deletion-watermark.ts';
import { WorkbookSurface } from './WorkbookSurface.tsx';
import { ConceptTraces } from '../ui/ProcessTraceAnchorPill.tsx';
import { UndoToastHost } from '../ui/UndoToast.tsx';
import { PythonTraceStepper } from './CodeSandboxCard.tsx';
import { PaperOverlay, type PaperOverlayPage } from './paper-overlay.tsx';

const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const token = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const receipt = (undo: boolean) => Response.json({ ref: { id, rev: undo ? 2 : 1 }, undo_token: token });
const undo = async (container: HTMLElement) => {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === '撤销');
  expect(button).toBeDefined();
  await clickElement(button!);
  await flushMicrotasks();
  expect(container.textContent).toContain('已撤回刚才的操作');
};

describe('MAN-159 in-place process trace anchor pill across 3 replay surfaces', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('PaperOverlay: clicking a slot hotspot reveals 0-form anchor pill and supports UndoToast retraction', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, body });
      return receipt(calls.length > 1);
    }));

    const page: PaperOverlayPage = {
      sourceId: id, traceSource: { id, rev: 3, issuanceId: id, runId: id },
      page: 1,
      width: 500,
      height: 700,
      state: 'ready',
      feedback: null,
      slots: [{ itemId: 'q1', slotId: 'slot-1', number: '1', inkMaskRef: '/ink.png', redInkRef: '/red.png' }],
      strokeHotspots: [{ slotId: 'slot-1', itemId: 'q1', kind: 'erase', durationMs: 3600, x: 0.4, y: 0.5, count: 3 }],
      assessment: { steps: [], grader_audit: [], clarification: [] },
    };

    const mounted = await mountComponent(
      createElement('div', null,
        createElement(PaperOverlay, { page, image: () => '/page.png', selectReading: () => {}, busy: false }),
        createElement(UndoToastHost, null),
      ),
    );

    // Before clicking a hotspot, no anchor pill is shown (zero automatic batch writes)
    expect(mounted.container.textContent).not.toContain('把这处卡点收成避坑锚');
    const markerBtn = mounted.container.querySelector('button[data-hotspot-kind="erase"]') as HTMLButtonElement | null;
    expect(markerBtn).not.toBeNull();
    await clickElement(markerBtn!);

    const anchorBtn = [...mounted.container.querySelectorAll('button')].find(b => b.textContent?.includes('把这处卡点收成避坑锚'));
    expect(anchorBtn).toBeDefined();
    expect(mounted.container.querySelector('form[aria-label*="反思"]')).toBeNull();

    await clickElement(anchorBtn!);
    await flushMicrotasks();
    expect(calls[0]?.url).toContain('/api/memory/preferences');
    expect(calls[0]?.body.processTrace).toEqual({ ...page.traceSource, kind: 'stroke_hotspot', index: 0 });
    expect(calls[0]?.body).not.toHaveProperty('text');
    await undo(mounted.container);
    expect(calls[1]?.url).toContain('/api/memory/preferences/01ARZ3NDEKTSV4RRFFQ69G5FAV');
    expect(calls[1]?.body).toMatchObject({ action: 'retract', undo_token: token, expectedRev: 1 });

    await mounted.unmount();
  });

  it('CodeSandboxCard PythonTraceStepper: freezes minimal failing trace frame without a client concept in 1 click', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.includes('/memory/process-traces')) return Response.json(calls.length === 1 ? ['反例 min-1'] : []);
      if (path.includes('/pre-submit-pitfalls')) return Response.json(calls.length === 1 ? [
        { text: '代码自检', anchors: [{ itemId: 'q1', number: 1 }], showBeforeAnswer: true },
        { text: '普通卷前提醒', anchors: [] },
      ] : []);
      if (!path.includes('/memory/preferences')) return Response.json({ permit: 'yes', recorded: true, items: [] });
      calls.push({ url: String(input), body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
      return receipt(calls.length > 1);
    }));

    vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
    const mounted = await mountComponent(
      createElement('div', null,
        createElement(ConceptTraces, { id }),
        createElement(WorkbookSurface, { paperId: id, initialPaper: {
          id, title: '下次练习', revision: 1, attempts: [],
          questions: [{ id: 'q1', kind: 'bank', prompt: '二分查找', codeLanguage: 'python' }],
        } }),
        createElement(PythonTraceStepper, {
          frames: [
            { caseId: 'min-1', line: 2, event: 'line', variables: { lo: 0, hi: 2 } },
            { caseId: 'min-1', line: 4, event: 'line', variables: { lo: 2, hi: 1 } },
          ],
          sourceCode: 'lo = 0\nhi = 2\nwhile lo < hi:\n  lo = hi + 1',
          breakpointLine: 4,
          anchor: { id, rev: 2, itemId: 'q1' },
        }),
        createElement(UndoToastHost, null),
      ),
    );

    expect(mounted.container.textContent).not.toContain('把这处卡点收成避坑锚');
    await clickElement([...mounted.container.querySelectorAll('button')].find(b => b.textContent === '跳到异常行')!);
    expect(calls).toHaveLength(0);
    const anchorBtn = [...mounted.container.querySelectorAll('button')].find(b => b.textContent?.includes('把这处卡点收成避坑锚'));
    expect(anchorBtn).toBeDefined();
    await clickElement(anchorBtn!);
    await flushMicrotasks();

    expect(calls[0]?.url).toContain('/api/memory/preferences');
    expect(calls[0]?.body.processTrace).toEqual({
      kind: 'code_trace_frame', id, rev: 2, itemId: 'q1', caseId: 'min-1', index: 1, line: 4,
    });
    expect(calls[0]?.body).not.toHaveProperty('tags');
    expect(mounted.container.querySelector('[aria-label="我的避坑锚"]')?.textContent).toContain('反例 min-1');
    expect(mounted.container.textContent).toContain('代码自检');
    expect(mounted.container.textContent).not.toContain('普通卷前提醒');
    await undo(mounted.container);
    expect(mounted.container.textContent).not.toContain('代码自检');
    expect(mounted.container.querySelector('[aria-label="我的避坑锚"]')).toBeNull();
    await mounted.unmount();
  });

  it.each([{ sealedPractice: true }, { examMode: true }])('整卷静默模式不请求避坑锚 %j', async flags => {
    vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return Response.json({ permit: 'yes', recorded: true, items: [] });
    }));
    const mounted = await mountComponent(createElement(WorkbookSurface, { paperId: id, initialPaper: {
      id, title: '试卷', revision: 1, attempts: [], ...flags,
      questions: [{ id: 'q1', kind: 'bank', prompt: '二分查找', codeLanguage: 'python' }],
    } }));
    await flushMicrotasks();
    expect(requests.some(url => url.includes('/pre-submit-pitfalls'))).toBe(false);
    await mounted.unmount();
  });

  it('新作品可主动定主干、提交初稿、请求红笔，全程不会自动收录', async () => {
    const calls: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        calls.push(JSON.parse(String(init.body)));
        return Response.json({});
      }
      if (!String(input).includes('studio-critique/projects')) return Response.json({});
      return Response.json({ projects: [{
        id, title: '实验', stage: calls.length > 1 ? 'draft' : calls.length ? 'spine' : 'brief',
        summaryMarkdown: '实验', brief: { goal: '分析' }, allowedNextLayers: ['macro'],
        drafts: calls.length > 1 ? [{ version: 0, body: '有误差。', annotations: [] }] : [],
      }] });
    }));
    const mounted = await mountComponent(createElement(StudioCritiqueSurface));
    const press = async (label: string) => {
      await clickElement([...mounted.container.querySelectorAll('button')].find(el => el.textContent === label)!);
      await flushMicrotasks();
    };
    const field = mounted.container.querySelector('textarea')!;
    await setInputValue(field, '误差\n现象\n原因');
    await press('确认并锁定主干');
    await setInputValue(field, '有误差。');
    await press('提交新稿');
    await press('请求结构批注');
    expect(calls).toEqual([
      { op: 'lock_spine', id, thesis: '误差', structureNodes: ['现象', '原因'] },
      { op: 'draft', id, body: '有误差。' },
      { op: 'critique', id, layer: 'macro' },
    ]);
    await mounted.unmount();
  });

  it('StudioCritiqueSurface: freezes weak quote -> revised sentence pair with 0 forms and UndoToast', async () => {
    const postCalls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        postCalls.push({ url, body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
        return receipt(postCalls.length > 1);
      }
      if (url.includes('/api/studio-critique/projects')) {
        return new Response(JSON.stringify({
          projects: [{
            id,
            revisionPairs: [{
              ref: { kind: 'critique_revision_pair', id, rev: 2, noteId: 'ann-1' },
              summary: '原句「实验结果有一点误差。」→ 改后「摩擦力引入的系统误差主导了整体偏差。」',
            }],
            title: '物理实验报告',
            stage: 'draft',
            brief: { goal: '阐述误差来源' },
            spine: { thesisOrGoal: '系统误差主导偏差' },
            drafts: [{
              version: 2,
              body: '摩擦力引入的系统误差主导了整体偏差。',
              annotations: [{
                id: 'ann-1',
                layer: 'macro',
                quote: '实验结果有一点误差。',
                observation: '未指明误差主因',
                promptQuestion: '哪一类误差起主导作用？',
              }],
            }],
            activeLens: 'reviewer',
            summaryMarkdown: '## 物理实验报告',
            latestDiff: { summary: '+1 句主因论证' },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ notes: [], questions: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    const mounted = await mountComponent(
      createElement('div', null, createElement(StudioCritiqueSurface, null), createElement(UndoToastHost, null)),
    );
    await flushMicrotasks();

    const anchorBtn = [...mounted.container.querySelectorAll('button')].find(b => b.textContent?.includes('把这处卡点收成避坑锚'));
    expect(anchorBtn).toBeDefined();
    await clickElement(anchorBtn!);
    await flushMicrotasks();

    expect(postCalls[0]?.url).toContain('/api/memory/preferences');
    expect(postCalls[0]?.body.processTrace).toEqual({ kind: 'critique_revision_pair', id, rev: 2, noteId: 'ann-1' });
    expect(mounted.container.textContent).toContain('原句「实验结果有一点误差。」→ 改后「摩擦力引入的系统误差主导了整体偏差。」');
    expect(postCalls[0]?.body).not.toHaveProperty('text');
    await undo(mounted.container);
    await mounted.unmount();
  });
});
