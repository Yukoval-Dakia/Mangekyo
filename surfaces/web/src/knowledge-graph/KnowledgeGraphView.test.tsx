// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped } from '../__tests__/dom-harness.ts';
import { KnowledgeGraphView } from './KnowledgeGraphView.tsx';
import type { KnowledgeGraphResponse } from './types.ts';

const defineProp = (obj: object, key: string, value: unknown, writable = false) =>
  Object.defineProperty(obj, key, { configurable: true, value, ...(writable && { writable }) });
const bounds = (top: number, height: number) => (): DOMRect =>
  ({ top, bottom: top + height, height, left: 0, right: 320, width: 320, x: 0, y: top, toJSON: () => ({}) });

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
  const [desktop, reduced] = [opts.desktop ?? true, opts.reduced ?? false];
  let seq = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('min-width') ? desktop : q.includes('reduced-motion') ? reduced : false,
    media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => (frames.set(++seq, cb), seq));
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const winScroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  defineProp(window, 'scrollY', opts.scrollY ?? 0);
  defineProp(window, 'innerHeight', 900);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 404 }));
  const shell = Object.assign(document.createElement('div'), { className: 'product-shell' });
  const topBar = Object.assign(document.createElement('header'), { className: 'app-top-bar' });
  topBar.getBoundingClientRect = bounds(0, opts.topBarBottom ?? 76);
  shell.appendChild(topBar);
  document.body.appendChild(shell);
  const flushFrames = () => act(async () => {
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach(cb => cb(0));
  });
  const mount = async (focusNodeId?: string, inShell = true) => {
    const view = scoped(await mountComponent(
      <KnowledgeGraphView data={makeData()} fetchOnMount={false} focusNodeId={focusNodeId} />,
    ));
    if (inShell) shell.appendChild(view.container);
    return view;
  };
  return { winScroll, flushFrames, mount };
}

function mockPane(container: HTMLElement, rows: Record<string, number>, top = 88, height = 500, scrollHeight = 1200) {
  const pane = container.querySelector<HTMLElement>('.kg-list-pane')!;
  pane.style.overflowY = 'auto';
  for (const [k, v, w] of [['scrollHeight', scrollHeight], ['clientHeight', height], ['scrollTop', 0, true]] as const)
    defineProp(pane, k, v, Boolean(w));
  pane.getBoundingClientRect = bounds(top, height);
  const paneScroll = vi.fn();
  pane.scrollTo = paneScroll;
  const rowSpies = Object.entries(rows).map(([id, rowTop]) => {
    const row = container.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
    row.getBoundingClientRect = bounds(rowTop, 46);
    return vi.spyOn(row, 'scrollIntoView').mockImplementation(() => {});
  });
  return { pane, paneScroll, rowSpies };
}

const nodeBtn = (root: ParentNode, id: string) =>
  root.querySelector<HTMLButtonElement>(`[data-node-id="${id}"] .kg-tree-select`)!;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

it('桌面端仅滚动左栏容器，且标题已被顶栏遮挡时按实际顶栏高度校正', async () => {
  const env = setupEnv({ topBarBottom: 76, scrollY: 300, reduced: true });
  await using view = await env.mount();
  const { paneScroll, rowSpies } = mockPane(view.container, { n1: 100, n2: 150, n3: 820 });
  const btn = nodeBtn(view.container, 'n3');
  btn.focus();
  await clickElement(btn);
  const title = view.container.querySelector<HTMLElement>('.kg-detail-title')!;
  title.getBoundingClientRect = bounds(20, 28);
  await env.flushFrames();
  expect([document.activeElement, rowSpies.every(spy => spy.mock.calls.length === 0),
    paneScroll.mock.calls, env.winScroll.mock.calls]).toEqual([
    btn, true, [[{ top: 505, behavior: 'auto' }]], [[{ top: 232, behavior: 'auto' }]],
  ]);
  env.winScroll.mockClear();
  paneScroll.mockClear();
  defineProp(window, 'scrollY', 232);
  title.getBoundingClientRect = bounds(88, 28);
  view.container.querySelector<HTMLElement>('[data-node-id="n3"]')!.getBoundingClientRect = bounds(315, 46);
  await clickElement(btn);
  await env.flushFrames();
  expect([paneScroll.mock.calls, env.winScroll.mock.calls]).toEqual([[], []]);
});

it('快速连续切换仅执行最后一次滚动，且保留移动底部面板行为', async () => {
  const env = setupEnv({ topBarBottom: 60, scrollY: 200, reduced: false });
  await using view = await env.mount();
  const { paneScroll } = mockPane(view.container, { n1: 100, n2: 640, n3: 920 });
  for (const id of ['n1', 'n2', 'n3']) await clickElement(nodeBtn(view.container, id));
  const title = view.container.querySelector<HTMLElement>('.kg-detail-title')!;
  expect(title.textContent).toBe('概念 3');
  title.getBoundingClientRect = bounds(10, 28);
  await env.flushFrames();
  expect([paneScroll.mock.calls, env.winScroll.mock.calls])
    .toEqual([[[{ top: 605, behavior: 'smooth' }]], [[{ top: 138, behavior: 'smooth' }]]]);
});

it('短列表深链选中视口外行时滚入视口且不遮挡详情标题', async () => {
  const env = setupEnv({ topBarBottom: 76, scrollY: 0, reduced: true });
  await using view = await env.mount('n3');
  const { pane, paneScroll } = mockPane(view.container, {}, 560, 400, 400);
  const row = view.container.querySelector<HTMLElement>('[data-node-id="n3"]')!;
  const title = view.container.querySelector<HTMLElement>('.kg-detail-title')!;
  row.getBoundingClientRect = bounds(910, 46);
  title.getBoundingClientRect = bounds(560, 28);
  await env.flushFrames();
  expect([paneScroll.mock.calls, env.winScroll.mock.calls, 560 - 68 >= 76 + 12])
    .toEqual([[], [[{ top: 68, behavior: 'auto' }]], true]);
  env.winScroll.mockClear();
  defineProp(window, 'scrollY', 68);
  pane.getBoundingClientRect = bounds(492, 400);
  row.getBoundingClientRect = bounds(842, 46);
  title.getBoundingClientRect = bounds(492, 28);
  await clickElement(nodeBtn(row, 'n3') ?? row.querySelector<HTMLButtonElement>('.kg-tree-select')!);
  await env.flushFrames();
  expect([paneScroll.mock.calls, env.winScroll.mock.calls]).toEqual([[], []]);
});

it('移动端打开底部面板且不触发桌面端顶栏校正滚动', async () => {
  const mobile = setupEnv({ desktop: false });
  await using mv = await mobile.mount(undefined, false);
  await clickElement(nodeBtn(mv.container, 'n2'));
  await mobile.flushFrames();
  expect([mv.container.querySelector('.kg-detail-pane'), Boolean(document.body.querySelector('.m3-sheet--bottom')),
    mobile.winScroll.mock.calls]).toEqual([null, true, []]);
});
