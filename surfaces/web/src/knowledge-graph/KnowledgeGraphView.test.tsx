// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped } from '../__tests__/dom-harness.ts';
import { KnowledgeGraphView } from './KnowledgeGraphView.tsx';
import type { KnowledgeGraphResponse } from './types.ts';

type MockRect = { top: number; bottom: number; height: number };
const mkRect = ({ top, bottom, height }: MockRect): DOMRect =>
  ({ top, bottom, height, left: 0, right: 320, width: 320, x: 0, y: top, toJSON: () => ({}) });

const makeData = (): KnowledgeGraphResponse => ({
  asOf: '2026-12-19T00:00:00.000Z',
  nodes: ['n1', 'n2', 'n3'].map((id, i) => ({
    id, rev: 1, title: `概念 ${i + 1}`, kind: 'concept', discipline: '数学',
    questions: [], textbooks: [], sources: [], mistakes: [],
    mastery: { status: i === 0 ? 'steady' : 'fragile', retrievability: 0.5, independentCount: 1, basisRefs: [] },
  })),
  edges: [{ id: 'e1', rev: 1, kind: 'prerequisite', from: 'n1', to: 'n2', status: 'accepted', basisRefs: [] }],
  pendingProposals: [],
});

function setupEnv(opts: { desktop?: boolean; reduced?: boolean; topBarBottom?: number; scrollY?: number } = {}) {
  const desktop = opts.desktop ?? true;
  const reduced = opts.reduced ?? false;
  let seq = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('min-width') ? desktop : q.includes('reduced-motion') ? reduced : false,
    media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
    const id = ++seq;
    frames.set(id, cb);
    return id;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const winScroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  Object.defineProperty(window, 'scrollY', { configurable: true, value: opts.scrollY ?? 0 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 404 }));
  const shell = document.createElement('div');
  shell.className = 'product-shell';
  const topBar = document.createElement('header');
  topBar.className = 'app-top-bar';
  const topBottom = opts.topBarBottom ?? 76;
  topBar.getBoundingClientRect = () => mkRect({ top: 0, bottom: topBottom, height: topBottom });
  shell.appendChild(topBar);
  document.body.appendChild(shell);
  const flushFrames = async () => {
    await act(async () => {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach(cb => cb(0));
    });
  };
  return { shell, winScroll, fetchSpy, flushFrames };
}

function mockPane(container: HTMLElement, rows: Record<string, MockRect>, paneScrollTop = 0) {
  const pane = container.querySelector<HTMLElement>('.kg-list-pane')!;
  pane.style.overflowY = 'auto';
  Object.defineProperty(pane, 'scrollHeight', { configurable: true, value: 1200 });
  Object.defineProperty(pane, 'clientHeight', { configurable: true, value: 500 });
  Object.defineProperty(pane, 'scrollTop', { configurable: true, value: paneScrollTop, writable: true });
  pane.getBoundingClientRect = () => mkRect({ top: 88, bottom: 588, height: 500 });
  const paneScroll = vi.fn();
  pane.scrollTo = paneScroll;
  const rowSpies = Object.entries(rows).map(([id, rect]) => {
    const row = container.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
    row.getBoundingClientRect = () => mkRect(rect);
    const spy = vi.spyOn(row, 'scrollIntoView').mockImplementation(() => {});
    return spy;
  });
  return { pane, paneScroll, rowSpies };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

it('桌面端仅滚动左栏容器，且标题已被顶栏遮挡时按实际顶栏高度校正', async () => {
  const env = setupEnv({ topBarBottom: 76, scrollY: 300, reduced: true });
  await using view = scoped(await mountComponent(<KnowledgeGraphView data={makeData()} fetchOnMount={false} />));
  env.shell.appendChild(view.container);
  const { paneScroll, rowSpies } = mockPane(view.container, {
    n1: { top: 100, bottom: 146, height: 46 },
    n2: { top: 150, bottom: 196, height: 46 },
    n3: { top: 820, bottom: 866, height: 46 },
  });
  const btn = view.container.querySelector<HTMLButtonElement>('[data-node-id="n3"] .kg-tree-select')!;
  btn.focus();
  await clickElement(btn);
  const title = view.container.querySelector<HTMLElement>('.kg-detail-title')!;
  title.getBoundingClientRect = () => mkRect({ top: 20, bottom: 48, height: 28 });
  await env.flushFrames();
  expect(document.activeElement).toBe(btn);
  expect(rowSpies.every(spy => spy.mock.calls.length === 0)).toBe(true);
  expect(paneScroll).toHaveBeenCalledWith({ top: 505, behavior: 'auto' });
  expect(env.winScroll).toHaveBeenCalledWith({ top: 232, behavior: 'auto' });
  env.winScroll.mockClear();
  paneScroll.mockClear();
  Object.defineProperty(window, 'scrollY', { configurable: true, value: 232 });
  title.getBoundingClientRect = () => mkRect({ top: 88, bottom: 116, height: 28 });
  view.container.querySelector<HTMLElement>('[data-node-id="n3"]')!.getBoundingClientRect =
    () => mkRect({ top: 315, bottom: 361, height: 46 });
  await clickElement(btn);
  await env.flushFrames();
  expect(paneScroll).not.toHaveBeenCalled();
  expect(env.winScroll).not.toHaveBeenCalled();
});

it('快速连续切换仅执行最后一次滚动，且保留移动底部面板行为', async () => {
  const env = setupEnv({ topBarBottom: 60, scrollY: 200, reduced: false });
  await using view = scoped(await mountComponent(<KnowledgeGraphView data={makeData()} fetchOnMount={false} />));
  env.shell.appendChild(view.container);
  const { paneScroll } = mockPane(view.container, {
    n1: { top: 100, bottom: 146, height: 46 },
    n2: { top: 640, bottom: 686, height: 46 },
    n3: { top: 920, bottom: 966, height: 46 },
  });
  await clickElement(view.container.querySelector('[data-node-id="n1"] .kg-tree-select')!);
  await clickElement(view.container.querySelector('[data-node-id="n2"] .kg-tree-select')!);
  await clickElement(view.container.querySelector('[data-node-id="n3"] .kg-tree-select')!);
  const title = view.container.querySelector<HTMLElement>('.kg-detail-title')!;
  expect(title.textContent).toBe('概念 3');
  title.getBoundingClientRect = () => mkRect({ top: 10, bottom: 38, height: 28 });
  await env.flushFrames();
  expect(paneScroll).toHaveBeenCalledTimes(1);
  expect(paneScroll).toHaveBeenCalledWith({ top: 605, behavior: 'smooth' });
  expect(env.winScroll).toHaveBeenCalledTimes(1);
  expect(env.winScroll).toHaveBeenCalledWith({ top: 138, behavior: 'smooth' });
});

it('短列表深链选中视口外行时滚入视口且不遮挡详情标题', async () => {
  const env = setupEnv({ topBarBottom: 76, scrollY: 0, reduced: true });
  await using view = scoped(
    await mountComponent(<KnowledgeGraphView data={makeData()} fetchOnMount={false} focusNodeId="n3" />),
  );
  env.shell.appendChild(view.container);
  const pane = view.container.querySelector<HTMLElement>('.kg-list-pane')!;
  pane.style.overflowY = 'auto';
  Object.defineProperty(pane, 'scrollHeight', { configurable: true, value: 400 });
  Object.defineProperty(pane, 'clientHeight', { configurable: true, value: 400 });
  Object.defineProperty(pane, 'scrollTop', { configurable: true, value: 0, writable: true });
  pane.getBoundingClientRect = () => mkRect({ top: 560, bottom: 960, height: 400 });
  const paneScroll = vi.fn();
  pane.scrollTo = paneScroll;
  const row = view.container.querySelector<HTMLElement>('[data-node-id="n3"]')!;
  row.getBoundingClientRect = () => mkRect({ top: 910, bottom: 956, height: 46 });
  const title = view.container.querySelector<HTMLElement>('.kg-detail-title')!;
  title.getBoundingClientRect = () => mkRect({ top: 560, bottom: 588, height: 28 });
  await env.flushFrames();
  expect(paneScroll).not.toHaveBeenCalled();
  expect(env.winScroll).toHaveBeenCalledTimes(1);
  expect(env.winScroll).toHaveBeenCalledWith({ top: 68, behavior: 'auto' });
  expect(560 - 68).toBeGreaterThanOrEqual(76 + 12);
  env.winScroll.mockClear();
  Object.defineProperty(window, 'scrollY', { configurable: true, value: 68 });
  pane.getBoundingClientRect = () => mkRect({ top: 492, bottom: 892, height: 400 });
  row.getBoundingClientRect = () => mkRect({ top: 842, bottom: 888, height: 46 });
  title.getBoundingClientRect = () => mkRect({ top: 492, bottom: 520, height: 28 });
  await clickElement(row.querySelector<HTMLButtonElement>('.kg-tree-select')!);
  await env.flushFrames();
  expect(paneScroll).not.toHaveBeenCalled();
  expect(env.winScroll).not.toHaveBeenCalled();
});

it('移动端打开底部面板且不触发桌面端顶栏校正滚动', async () => {
  const mobile = setupEnv({ desktop: false });
  await using mv = scoped(await mountComponent(<KnowledgeGraphView data={makeData()} fetchOnMount={false} />));
  await clickElement(mv.container.querySelector('[data-node-id="n2"] .kg-tree-select')!);
  await mobile.flushFrames();
  expect(mv.container.querySelector('.kg-detail-pane')).toBeNull();
  expect(document.body.querySelector('.m3-sheet--bottom')).toBeTruthy();
  expect(mobile.winScroll).not.toHaveBeenCalled();
});
