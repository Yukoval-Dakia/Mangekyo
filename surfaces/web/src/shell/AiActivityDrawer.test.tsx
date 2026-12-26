// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped } from '../__tests__/dom-harness';
import { AUTH_REQUIRED_EVENT } from '../api';
import { notifyAccessChange } from '../deletion-watermark';
import { AiActivityDrawer } from './AiActivityDrawer';
import { AppShell } from './AppShell';
import type { AiActivity, AiHandoffItem, AiPendingProposalItem, AiRunningItem } from './aiActivity';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const proposalActions = (id: string) => ({
  accept: { method: 'POST', path: `/api/proposals/${id}/accept` },
  reject: { method: 'POST', path: `/api/proposals/${id}/reject` },
});

const makeActivity = (overrides: Partial<AiActivity> = {}): AiActivity => ({
  asOf: '2026-12-20T12:00:00Z', running: [], handoffs: [], recentTools: [],
  usage: { currency: 'USD_MICROS', spentMicros: 0, recentCalls: [] }, pendingProposals: [], ...overrides,
});

const pausedBatch = (count: number): AiRunningItem[] =>
  Array.from({ length: count }, (_, i) => ({ id: `p-${i}`, kind: 'research', state: 'blocked', title: '后台教研工作单' }));

const handoffBatch = (count: number): AiHandoffItem[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `h-${i}`, channel: 'night_chain', status: 'completed',
    title: '前台学习交班', summary: `第 ${i + 1} 轮摘要`, basisCount: 2, href: `/classroom/s-${i}`,
  }));

const proposalsBatch = (count: number): AiPendingProposalItem[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `prop-${i}`, kind: i % 2 === 0 ? 'question_meta' : 'knowledge_edge',
    title: i % 2 === 0 ? `求 $f(x) = x^3 - ${i + 1}x$ 的极值` : `概念 A_${i} → 概念 B_${i}`,
    summary: `来源：第 ${i + 1} 题 · 2 条依据`, actions: proposalActions(`prop-${i}`),
  }));

const drawerRoot = () => document.querySelector<HTMLElement>('aside[aria-label="AI 运作"]')!;

beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('MAN-592 待确认建议优先置顶、紧随运行中任务，交班默认折叠分组并保留总数与原入口', async () => {
  const onNavigate = vi.fn();
  let current = makeActivity({
    running: pausedBatch(25),
    handoffs: [
      ...handoffBatch(23),
      { id: 'ext-1', channel: 'external_source', status: 'synced', title: '外部笔记', summary: '已同步', href: '/materials' },
    ],
    pendingProposals: proposalsBatch(10),
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(current));

  await using _view = scoped(await mountComponent(<AiActivityDrawer open onClose={vi.fn()} onNavigate={onNavigate} />));
  const headings = () =>
    [...(drawerRoot()?.querySelectorAll('.ai-drawer-section-head h3') ?? [])].map(n => n.textContent);
  await vi.waitFor(() => expect(headings()[0]).toBe('待确认建议'));
  expect(headings().slice(0, 3)).toEqual(['待确认建议', '已暂停任务', '后台学习整理']);

  const proposalList = () => drawerRoot().querySelector('[aria-label="待确认建议"]')!;
  expect(proposalList().querySelectorAll(':scope > li')).toHaveLength(8);
  expect(proposalList().querySelector('button')?.textContent).toBe('采纳');

  const moreBtn = [...drawerRoot().querySelectorAll('button')].find(b => b.textContent?.includes('查看更多建议'))!;
  expect(moreBtn.textContent).toContain('2 项');
  await clickElement(moreBtn);
  expect(proposalList().querySelectorAll(':scope > li')).toHaveLength(10);

  const handoffSection = [...drawerRoot().querySelectorAll('.ai-drawer-section')]
    .find(sec => sec.querySelector('h3')?.textContent === '后台学习整理')!;
  expect(handoffSection.querySelector('.ai-drawer-section-head .tnum')?.textContent).toBe('24 项');
  const triggers = [...handoffSection.querySelectorAll<HTMLButtonElement>('.m3e-disclosure-trigger')];
  expect(triggers).toHaveLength(2);
  expect(triggers.every(btn => btn.getAttribute('aria-expanded') === 'false')).toBe(true);
  expect(handoffSection.querySelectorAll('a')).toHaveLength(0);

  await clickElement(triggers[0]!);
  expect(triggers[0]!.getAttribute('aria-expanded')).toBe('true');
  const links = handoffSection.querySelectorAll<HTMLAnchorElement>('a');
  expect(links).toHaveLength(23);
  await clickElement(links[0]!);
  expect(onNavigate).toHaveBeenCalledWith('/classroom/s-0');

  // 有运行中任务时，待确认建议紧随其后；无待审时不留空位
  current = makeActivity({
    running: [{ id: 'run-1', kind: 'teaching', state: 'running', title: '同伴整理中' }, ...pausedBatch(25)],
    handoffs: handoffBatch(23),
    pendingProposals: proposalsBatch(2),
  });
  await act(notifyAccessChange);
  await vi.waitFor(() => expect(headings().slice(0, 4)).toEqual(['正在进行', '待确认建议', '已暂停任务', '后台学习整理']));

  current = makeActivity({ running: pausedBatch(25), handoffs: handoffBatch(23), pendingProposals: [] });
  await act(notifyAccessChange);
  await vi.waitFor(() => expect(headings()[0]).toBe('已暂停任务'));
  expect(headings()).not.toContain('待确认建议');
});

it('MAN-592 待审标题、摘要与关联两端行内渲染公式，截断与非公式安全回退且零原始 HTML 或额外读取', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(makeActivity({
    pendingProposals: [
      {
        id: 'qm-1', kind: 'question_meta',
        title: '求函数 $f(x) = x^3 - 3x$ 的极值点',
        summary: '标签 0 → 1（$x^2$） · 来源：已知 $f(x = x^3 · 第 1 版，2 条依据',
        actions: proposalActions('qm-1'),
      },
      {
        id: 'edge-1', kind: 'knowledge_edge',
        title: '已知 $f(x) = x^3 - 3x$ 且 $\\int_0^1 x → 极值点 $f\'(x) = 0$',
        summary: '前置关联 · 来源：知识图谱，2 条依据',
        actions: proposalActions('edge-1'),
      },
      {
        id: 'plain-1', kind: 'other',
        title: '已发题目《$g(x) = e^x$》的变更 · 预算 $5 和 $10 <img src=x onerror=alert(1)>',
        summary: '售价 $100 · 不含答案',
      },
    ],
  })));

  await using _view = scoped(await mountComponent(<AiActivityDrawer open onClose={vi.fn()} onNavigate={vi.fn()} />));
  const items = () => [...(drawerRoot()?.querySelectorAll('[aria-label="待确认建议"] > li') ?? [])];
  await vi.waitFor(() => expect(items()).toHaveLength(3));

  // 1. 有链接题目补充：标题和完整摘要公式走 KaTeX，截断残片安全回退，保留可访问名称且无嵌套交互
  const qmLink = items()[0]!.querySelector<HTMLAnchorElement>('.ai-drawer-row-head a')!;
  expect(items()[0]!.querySelectorAll('a')).toHaveLength(1);
  expect(qmLink.getAttribute('aria-label')).toBe('求函数 f(x) = x^3 - 3x 的极值点');
  expect(qmLink.querySelectorAll('.katex')).toHaveLength(1);
  expect(qmLink.querySelector('a, button')).toBeNull();
  const qmMeta = items()[0]!.querySelector('.ai-drawer-meta')!;
  expect(qmMeta.querySelectorAll('.katex')).toHaveLength(1);
  expect(qmMeta.textContent).toContain('$f(x = x^3');

  // 2. 图谱关联两端：左端截断不吞箭头，右端完整公式仍正常排版
  const edgeLink = items()[1]!.querySelector<HTMLAnchorElement>('.ai-drawer-row-head a')!;
  expect(edgeLink.querySelectorAll('.katex')).toHaveLength(2);
  expect(edgeLink.textContent).toContain(' → ');
  expect(edgeLink.textContent).toContain('$\\int_0^1 x');

  // 3. 无链接标题：strong 渲染公式，货币符号保持纯文本，严禁原始 HTML 节点，且无额外题库读取
  expect(items()[2]!.querySelector('a')).toBeNull();
  const strong = items()[2]!.querySelector('.ai-drawer-row-head strong')!;
  expect(strong.querySelectorAll('.katex')).toHaveLength(1);
  expect(strong.textContent).toContain('$5 和 $10');
  expect(items()[2]!.querySelector('img')).toBeNull();
  expect(items()[2]!.querySelector('.ai-drawer-meta .katex')).toBeNull();
  expect(fetchSpy.mock.calls.map(([u]) => String(u))).toEqual(['/api/ai/activity']);
});

it('MAN-82 合并确认提交双方版本，撤边识别已确认回执', async () => {
  const diff = { op: 'merge', targetIds: ['a', 'b'], targetRevisions: [2, 4] };
  const pendingProposals = proposalsBatch(2);
  Object.assign(pendingProposals[0]!, { kind: 'graph_evolution', diff, targetRef: { id: 'a', rev: 2 } });
  pendingProposals[1]!.commandType = 'content.withdrawKnowledgeEdge';
  const bodies: unknown[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    if (init?.method !== 'POST') return json(makeActivity({ pendingProposals }));
    bodies.push(JSON.parse(String(init.body)));
    return json({ status: 'confirmed' });
  });
  await using _view = scoped(await mountComponent(<AiActivityDrawer open onClose={vi.fn()} onNavigate={vi.fn()} />));
  const button = (text: string) => [...drawerRoot().querySelectorAll('button')].find(b => b.textContent === text)!;
  await vi.waitFor(() => expect(button('合并概念')).toBeTruthy());
  for (const step of ['合并概念', '确认合并', '采纳', '确认采纳']) await clickElement(button(step));
  await vi.waitFor(() => expect(bodies).toEqual([{ targetIds: ['a', 'b'], targetRevisions: [2, 4] }, {}]));
  expect(drawerRoot().textContent).toContain('已采纳这条建议。');
});

it('MAN-592 确认前不写、重复点击不重复提交，权限变化后同步更新动作与计数', async () => {
  const posts: string[] = [];
  const pendingPost = Promise.withResolvers<Response>();
  let proposals: AiPendingProposalItem[] = proposalsBatch(2);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') {
      posts.push(url);
      return pendingPost.promise;
    }
    return json(makeActivity({ pendingProposals: proposals }));
  });

  await using _view = scoped(await mountComponent(<AiActivityDrawer open onClose={vi.fn()} onNavigate={vi.fn()} />));
  const groups = () => [...(drawerRoot()?.querySelectorAll('[role="group"]') ?? [])];
  await vi.waitFor(() => expect(groups()).toHaveLength(2));

  // 确认前不写：点采纳再取消
  await clickElement([...groups()[0]!.querySelectorAll('button')].find(b => b.textContent === '采纳')!);
  expect(posts).toEqual([]);
  const confirmAccept = [...groups()[0]!.querySelectorAll('button')].find(b => b.textContent === '确认采纳')!;
  expect(document.activeElement).toBe(confirmAccept);
  await clickElement([...groups()[0]!.querySelectorAll('button')].find(b => b.textContent === '取消')!);
  expect(posts).toEqual([]);

  // 拒绝并快速双击确认：只发 1 次 POST，完成后刷新计数
  await clickElement([...groups()[0]!.querySelectorAll('button')].find(b => b.textContent === '拒绝')!);
  const confirmReject = [...groups()[0]!.querySelectorAll('button')].find(b => b.textContent === '确认拒绝')!;
  await act(async () => {
    confirmReject.click();
    confirmReject.click();
  });
  expect(posts).toEqual(['/api/proposals/prop-0/reject']);

  const { actions: _revoked, ...withoutActions } = proposals[1]!;
  proposals = [withoutActions];
  await act(async () => { pendingPost.resolve(json({ status: 'rejected' })); });
  await flushMicrotasks(8);
  await vi.waitFor(() => expect(drawerRoot().querySelectorAll('[aria-label="待确认建议"] > li')).toHaveLength(1));
  // 权限变化撤去 actions 后不再展示采纳/拒绝操作
  expect(groups()).toHaveLength(0);
});

it('后台教研编排面板展示代际租期水位、活跃假设、可展开轮换历史并在关怀暂停时脱敏', async () => {
  const asOfMs = Date.parse('2026-12-20T12:00:00Z');
  const baseSess = {
    generation: 3, status: 'active' as const, wakeCount: 5, maxWakes: 12,
    startedAtMs: asOfMs - 90 * 60_000, lastWakeAtMs: asOfMs - 12 * 60_000,
    maxAgeMs: 6 * 3600_000, idleTtlMs: 45 * 60_000, contextPercent: 48, contextCeilingPercent: 60,
    activeHypotheses: [{ id: 'h-1', text: '链式法则漏乘内层导数', bornGen: 2, remainingGens: 1 }],
    openThreads: ['三角换元复盘'],
    recentRotations: [
      { fromGen: 2, toGen: 3, reason: 'context_ceiling' as const, atMs: asOfMs - 90 * 60_000, hardReset: false },
      { fromGen: 1, toGen: 2, reason: 'auth_changed' as const, atMs: asOfMs - 180 * 60_000, hardReset: true },
    ],
  };
  let current = makeActivity({ orchestratorSession: baseSess });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(current));

  await using _view = scoped(await mountComponent(<AiActivityDrawer open onClose={vi.fn()} onNavigate={vi.fn()} />));
  const panel = () => drawerRoot()?.querySelector<HTMLElement>('section[aria-label^="后台教研编排"]');
  await vi.waitFor(() => expect(panel()?.textContent).toContain('后台教研编排 · 第 3 代'));
  const text = panel()!.textContent ?? '';
  for (const needle of ['活跃跟学', '5 / 12', '48% / 60%', '12 分钟前活跃 · 33 分钟后空闲换代',
    '链式法则漏乘内层导数', '第 2 代提出 · 剩 1 代验证', '三角换元复盘']) expect(text).toContain(needle);

  const toggle = panel()!.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  const histList = () => panel()!.querySelector('[aria-label="最近轮换记录"]');
  expect([toggle.getAttribute('aria-expanded'), histList()]).toEqual(['false', null]);
  await clickElement(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  for (const needle of ['上下文水位', '撤权/隐私硬复位', '安全硬复位']) expect(histList()?.textContent).toContain(needle);

  const bar = (l: string) => panel()!.querySelector<HTMLElement>(`[role="progressbar"][aria-label="${l}"]`)!;
  const meter = (l: string) => [bar(l).getAttribute('aria-valuenow'),
    bar(l).querySelector<HTMLElement>('.ai-session-bar-fill')?.style.width];
  current = makeActivity({ orchestratorSession: { ...baseSess, wakeCount: -2, contextPercent: -5 } });
  await act(notifyAccessChange);
  await vi.waitFor(() => expect(bar('唤醒次数').getAttribute('aria-valuenow')).toBe('0'));
  expect([meter('唤醒次数'), meter('上下文水位')]).toEqual([['0', '0%'], ['0', '0%']]);

  let inFlightSignal: AbortSignal | undefined;
  fetchMock.mockImplementation((_url, init) => (inFlightSignal = init?.signal ?? undefined, new Promise(() => {})));
  await act(() => { drawerRoot().querySelector<HTMLButtonElement>('button[aria-label="刷新状态"]')!.click(); });
  await act(async () => { window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT)); });
  expect([inFlightSignal?.aborted, panel(), /链式法则|三角换元/.test(drawerRoot().textContent ?? '')])
    .toEqual([true, null, false]);

  current = makeActivity({ orchestratorSession: { ...baseSess, status: 'paused', contextPercent: 95,
    activeHypotheses: [{ id: 'leak', text: '绝不展示的假设', bornGen: 3, remainingGens: 2 }], openThreads: ['绝不展示的线索'] } });
  fetchMock.mockImplementation(async () => json(current));
  await act(notifyAccessChange);
  await vi.waitFor(() => expect(panel()?.textContent).toContain('关怀暂停'));
  expect([meter('上下文水位'), /绝不展示/.test(panel()!.textContent ?? '')]).toEqual([['60', '100%'], false]);

  await using shell = scoped(await mountComponent(<AppShell route="/today" active="/today" breadcrumb={['今天']}
    settings={undefined} chats={{ data: [], error: false, reload: vi.fn() }} materials={[]} running={false}
    onNavigate={vi.fn()} onOpenSettings={vi.fn()} onSavedMaterial={vi.fn()} aiActivityRequest={1}><div /></AppShell>));
  const drawer = () => shell.container.querySelector('.product-shell')?.getAttribute('data-drawer');
  await vi.waitFor(() => expect(drawer()).toBe('ai'));
  await act(async () => { window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT)); });
  expect(drawer()).toBe('none');
});
