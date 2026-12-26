// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  clickElement, flushMicrotasks, mountComponent, pressKey, scoped, setInputValue,
} from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import type { HandoutBlock } from '../classroom-contract.ts';
import { classroom, shortQuestion } from '../__tests__/classroom';
import { mockSessionStream } from './__tests__/session-stream';
import { ClassroomCopilotPane } from '../ClassroomCopilotPane.tsx';
import { notifyAccessChange } from '../deletion-watermark.ts';
import { AppShell, citeToCompanionDrawer } from './AppShell.tsx';
import { AuthGate } from './AuthGate.tsx';
import { CompanionLensSlot } from './CompanionLensSlot.tsx';
import { captureSafePageSelection, MAX_SELECTION_CAPTURE_LENGTH } from './copilot-context.ts';
import {
  clearPendingCompanionDraft, consumeDirectPendingCompanionDraft, consumePendingCompanionDraft,
  FOCUS_CLASSROOM_COPILOT_EVENT, FOCUS_COMPANION_COMPOSER_EVENT, focusClassroomCopilot, openDeskLens,
  setClassroomCuriosityAllowed, setPendingCompanionDraft,
} from './desk-lens-events.ts';
import { CompanionCorePane } from './DeskLens.tsx';
import { advanceWatermark, invalidations, settings, turn } from './__tests__/companion-fixtures.ts';

const ROOM_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
const PAPER_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA2';
const CHATS = { data: [], error: false, reload: vi.fn() };
const noop = vi.fn();

const shortcut = (key = 'j') => pressKey(window, key, { metaKey: true });
const settleDrawer = async () => {
  await act(async () => { await vi.dynamicImportSettled(); });
  await flushMicrotasks(8);
};

function makeRange(text: string, node: Node | null, overrides: Partial<Range> = {}): Range {
  const fragment = document.createDocumentFragment();
  if (node) fragment.appendChild(node.cloneNode(true));
  return {
    startContainer: node, endContainer: node, commonAncestorContainer: node,
    cloneContents: () => fragment, toString: () => text, ...overrides,
  } as unknown as Range;
}

function stubSelection(text: string, node: Node | null, ranges?: readonly Range[]) {
  const list = ranges ?? [makeRange(text, node)];
  vi.spyOn(window, 'getSelection').mockReturnValue({
    isCollapsed: false, rangeCount: list.length, anchorNode: node, focusNode: node,
    getRangeAt: (index: number) => list[index]!, toString: () => text,
  } as unknown as Selection);
}

async function mountClassroom(sessionId: string, block: HandoutBlock, mode: 'shell' | 'offlinePane' = 'shell') {
  const room = classroom(ROOM_ID, sessionId, '力学', { handout: { version: 2, rev: 1, blocks: [block] } });
  vi.spyOn(transport, 'api').mockImplementation(async (_path, init) => {
    if (mode === 'offlinePane' && init?.method === 'POST') throw new Error('网络发送失败');
    return { id: sessionId, status: 'ready', turns: [] };
  });
  const pane = <ClassroomCopilotPane room={room} focusedBlock={block} onClearFocus={noop} onHandoutUpdated={noop} />;
  const shell = renderShell(`/classroom/${ROOM_ID}`, '/classroom', ['课堂'], pane);
  return scoped(await mountComponent(mode === 'shell' ? shell : pane));
}

function renderShell(route: string, active: string, breadcrumb: string[], children?: ReactNode) {
  return (
    <AppShell
      route={route} active={active} breadcrumb={breadcrumb} settings={settings} chats={CHATS}
      materials={[]} onNavigate={noop} onOpenSettings={noop} onSavedMaterial={noop} running={false}
    >
      {children ?? <p id="page-copy">电磁感应中楞次定律指出感应电流的磁场总要阻碍引起感应电流的磁通量变化。</p>}
    </AppShell>
  );
}

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); clearPendingCompanionDraft();
  setClassroomCuriosityAllowed(ROOM_ID, null);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ items: [] }))));
  mockSessionStream();
});

afterEach(() => {
  vi.unstubAllGlobals(); vi.restoreAllMocks();
  localStorage.clear(); sessionStorage.clear(); clearPendingCompanionDraft();
  setClassroomCuriosityAllowed(ROOM_ID, null);
});

it('⌘J / Ctrl+J 在普通页与专注试卷页呼出收起 Copilot 并保留防剧透，HelpSheet 展示 ⌘J', async () => {
  await using view = scoped(await mountComponent(renderShell('/today', '/today', ['今天'])));
  const shell = () => view.container.querySelector('.product-shell')!;
  const btn = view.container.querySelector<HTMLButtonElement>('.drawer-switch')!;
  expect(btn.textContent).toContain('⌘J');

  await shortcut();
  await settleDrawer();
  expect(shell().getAttribute('data-drawer')).toBe('companion');
  const composer = view.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!;
  expect(document.activeElement).toBe(composer);

  await pressKey(window, 'j', { ctrlKey: true });
  await flushMicrotasks();
  expect(shell().getAttribute('data-drawer')).toBe('none');

  await pressKey(window, '/', { metaKey: true });
  expect(view.container.querySelector('dialog[open]')?.textContent).toContain('⌘J');
  await pressKey(window, 'Escape');

  await view.rerender(renderShell(`/papers/${PAPER_ID}`, '/materials', ['材料', '试卷']));
  expect(view.container.querySelector('.drawer-switch')).toBeTruthy();
  await shortcut();
  await flushMicrotasks(6);
  expect(shell().getAttribute('data-drawer')).toBe('companion');
  expect(view.container.querySelector('[data-spoiler-shield="true"]')).toBeTruthy();
});

it.each(['同伴', '课堂'])('⌘J 聚焦%s输入框且禁止旁路开栏', async place => {
  const companion = place === '同伴';
  const event = companion ? FOCUS_COMPANION_COMPOSER_EVENT : FOCUS_CLASSROOM_COPILOT_EVENT;
  const onFocus = vi.fn();
  window.addEventListener(event, onFocus);
  onTestFinished(() => window.removeEventListener(event, onFocus));
  await using view = companion
    ? scoped(await mountComponent(renderShell('/companion', '/companion', ['同伴'],
        <CompanionCorePane mode="page" active settings={settings} />)))
    : await mountClassroom('sess-room', shortQuestion('b1', '牛顿第二定律', '求加速度', 'q1'));
  const { container } = view;
  await shortcut();
  await flushMicrotasks();
  expect(onFocus).toHaveBeenCalledTimes(1);
  const drawer = () => container.querySelector('.product-shell')?.getAttribute('data-drawer');
  expect(drawer()).toBe('none');
  const selector = companion ? '.chat-composer textarea' : '.classroom-copilot-form textarea';
  expect(document.activeElement).toBe(container.querySelector(selector));
  if (!companion) {
    expect(container.querySelector('.classroom-copilot-pane')?.getAttribute('data-spoiler-shield')).toBe('true');
    await act(() => { openDeskLens('companion', { curiosity: true, title: '越权打开', prompt: '禁止绕过' }); });
    expect(drawer()).toBe('none');
  }
});

it.each(['材料', '课堂'])('⌘K 在%s将无匹配指令交给当前讲师并聚焦输入框', async place => {
  const lesson = place === '课堂';
  vi.spyOn(transport, 'api').mockResolvedValue({ items: [] });
  await using view = lesson
    ? await mountClassroom('sess-omni', {
        id: 'b2', kind: 'explanation', title: '讲解', status: 'presented', markdown: '先看受力。',
      })
    : scoped(await mountComponent(renderShell('/materials', '/materials', ['材料'])));
  const { container } = view;
  await shortcut('k');
  const first = () => container.querySelector('#cmd-opt-0')?.textContent;
  if (!lesson) expect(first()).toContain('呼出 Copilot 随时协助（⌘J）');
  const search = container.querySelector<HTMLInputElement>('.cmd-palette-input')!;
  const query = lesson ? '把这步换个例子讲' : '帮我针对动量守恒出一套 3 题微卷';
  await setInputValue(search, query);
  if (!lesson) expect(first()).toContain(`直接交给 Copilot：${query}`);
  await pressKey(search, 'Enter');
  await settleDrawer();
  expect(container.querySelector('.cmd-palette')).toBeNull();
  expect(container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe(lesson ? 'none' : 'companion');
  const selector = lesson ? '.classroom-copilot-form textarea' : '.companion-drawer-composer textarea';
  const input = container.querySelector<HTMLTextAreaElement>(selector)!;
  expect(input.value).toBe(query);
  expect(document.activeElement).toBe(input);
});

async function selectedPage() {
  localStorage.setItem('mangekyo:draft:drawer:new', '我保留的既有草稿');
  return scoped(await mountComponent(renderShell(
    '/materials', '/materials', ['材料'],
    <div>
      <p id="safe-text">安全正文片段</p>
      <input id="pw" type="password" defaultValue="super-secret-password" />
      <input id="key" type="text" autoComplete="new-password" defaultValue="sk-live-secret" />
    </div>,
  )));
}

it('⌘J 严禁抓取密码框或 Copilot 自身选区，保留原稿', async () => {
  await using view = await selectedPage();
  const composer = () => view.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!;
  for (const [selector, value] of [
    ['#pw', 'super-secret-password'], ['#key', 'sk-live-secret'], ['.desk-lens-sheet', '侧栏内部文本'],
  ] as const) {
    const node = view.container.querySelector<HTMLElement>(selector)!;
    if (node instanceof HTMLInputElement) node.focus();
    stubSelection(value, node);
    await shortcut();
    await settleDrawer();
    expect(view.container.querySelector('.companion-quote-chip'), selector).toBeNull();
    expect(composer().value, selector).toBe('我保留的既有草稿');
    await shortcut();
    node.blur();
  }
});

it.each(Object.entries(invalidations))('⌘J 截断划词，%s 清空选区与直达草稿', async (cause, fire) => {
  await using view = await selectedPage();
  const composer = () => view.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!;
  const longText = '楞次定律'.repeat(220);
  const safeNode = view.container.querySelector('#safe-text')!.firstChild!;
  stubSelection(longText, safeNode);
  await shortcut();
  await settleDrawer();
  const chip = view.container.querySelector('.companion-quote-chip')!;
  expect(chip.textContent).toContain('楞次定律');
  expect(chip.textContent!.length).toBeLessThanOrEqual(MAX_SELECTION_CAPTURE_LENGTH + 32);
  expect(composer().value).toBe('我保留的既有草稿');
  setPendingCompanionDraft({ title: '待清', draft: '待清直达', direct: true });
  await act(async () => fire());
  expect(view.container.querySelector('.companion-quote-chip'), cause).toBeNull();
  expect(consumeDirectPendingCompanionDraft(), cause).toBeNull();
});

it('⌘J 新选区不覆盖显式引用', async () => {
  await using view = await selectedPage();
  const safeNode = view.container.querySelector('#safe-text')!.firstChild!;

  await act(async () => { citeToCompanionDrawer({ title: '显式引用题', text: '保持显式引用不被覆盖' }); });
  await settleDrawer();
  await shortcut();
  stubSelection('新的普通选区', safeNode);
  await shortcut();
  await flushMicrotasks(4);
  expect(view.container.querySelector('.companion-quote-chip')?.textContent).toContain('保持显式引用不被覆盖');
});

it('全站路由展示对应语境与 1-Tap 意图芯片，点击即填输入框并平滑带入页面语境', async () => {
  const sent: Array<Record<string, unknown>> = [];
  vi.spyOn(transport, 'api').mockImplementation(async (path, init) => {
    const body = (init?.body ?? {}) as Record<string, unknown>;
    if (path === '/sessions') {
      sent.push(body);
      return {
        id: 's-ctx', caseId: 'companion', status: 'ready', currentTurnId: 't1',
        turns: [{ ...turn, answer: String(body.question ?? ''), message: '好的。' }],
      };
    }
    return {};
  });
  const cases: readonly [string, string, string][] = [
    ['/today', '今天', '帮我重排今天计划'], ['/materials', '材料', '针对薄弱点出一套微卷'],
    ['/textbooks/page', '活教材', '从材料写一章活教材'], ['/classroom', '课堂', '帮我备一节新课'],
    ['/me', '我', '更新目标与同伴风格'], ['/me/memory', '记忆网络', '更新目标与同伴风格'],
    ['/studio-critique', '精修工作室', '帮我压测当前稿件'], ['/review', '错题回看', '给我讲清最早走偏的一步'],
    [`/papers/${PAPER_ID}`, '试卷', '给我讲清最早走偏的一步'], ['/onboarding', '开始建档', '一句话帮我建档开局'],
  ];
  const lens = (route = '/today', label = '今天') => (
    <CompanionLensSlot open route={route} pageLabel={label} settings={settings} chats={CHATS}
      onOpenCompanion={noop} onOpenSettings={noop} />
  );
  await using view = scoped(await mountComponent(lens()));
  for (const [route, label, expectedChip] of cases) {
    await view.rerender(lens(route, label));
    const chips = [...view.container.querySelectorAll<HTMLButtonElement>('.copilot-intent-chip')];
    expect(chips.length).toBeGreaterThanOrEqual(2);
    expect(chips.length).toBeLessThanOrEqual(3);
    expect(chips.map(c => c.textContent), route).toContain(expectedChip);
    expect(view.container.querySelector('.copilot-context-strip')).toBeTruthy();
  }
  await view.rerender(lens());
  const replanBtn = [...view.container.querySelectorAll<HTMLButtonElement>('.copilot-intent-chip')]
    .find(b => b.textContent === '帮我重排今天计划')!;
  await clickElement(replanBtn);
  const input = view.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!;
  expect(input.value).toContain('重新排一下今天的学习安排');
  expect(document.activeElement).toBe(input);

  await act(async () => view.container.querySelector('form')!.requestSubmit());
  await flushMicrotasks(6);
  expect(String(sent.at(-1)?.question ?? '')).toContain('【引用当前页面：今天】');
  expect(String(sent.at(-1)?.question ?? '')).toContain('重新排一下今天的学习安排');
});

it('安全回归 S1–S4：AuthGate 排除、多 Range fail-closed、顶栏按钮防焦点绕过与水位关闭 ⌘K', async () => {
  await using gate = scoped(await mountComponent(
    <div>
      <AuthGate onUnlocked={noop} />
      <div aria-labelledby="auth-gate-title"><p id="fallback-gate">兜底提示</p></div>
      <div id="mix"><p id="safe-a">安全段A</p><span data-secret="1" id="sec">绝密</span><p id="safe-b">安全段B</p></div>
    </div>,
  ));
  expect(gate.container.querySelector('.m3-scrim.auth-gate')).toBeTruthy();
  gate.container.querySelector<HTMLInputElement>('input')?.blur();
  const safeA = gate.container.querySelector('#safe-a')!.firstChild!;
  const safeB = gate.container.querySelector('#safe-b')!.firstChild!;
  const secNode = gate.container.querySelector('#sec')!.firstChild!;
  const spanning = document.createRange();
  spanning.setStart(safeA, 0);
  spanning.setEnd(safeB, 2);
  const safe = makeRange('安全段A', safeA);
  const failed = makeRange('安全段A', safeA, { cloneContents: () => { throw new Error('clone failed'); } });
  for (const [label, node, ranges] of [
    ['配对提示', gate.container.querySelector('.auth-gate .field-help')!.firstChild!, undefined],
    ['兜底提示', gate.container.querySelector('#fallback-gate')!.firstChild!, undefined],
    ['safe + secret', safeA, [safe, makeRange('绝密', secNode)]],
    ['throws', safeA, [failed]],
    ['spanning', safeA, [spanning]],
  ] as const) {
    stubSelection(label, node, ranges);
    expect(captureSafePageSelection('/today'), label).toBeNull();
  }
  stubSelection('raw-sel-ignored', safeA, [safe, makeRange('安全段B', safeB)]);
  expect(captureSafePageSelection('/today')).toBe('安全段A\n安全段B');

  await using view = scoped(await mountComponent(renderShell(
    '/materials', '/materials', ['材料'],
    <div><p id="s3-safe">安全引用内容</p><input id="s3-pw" type="password" defaultValue="secret" /></div>,
  )));
  const pw = view.container.querySelector<HTMLInputElement>('#s3-pw')!;
  const btn = view.container.querySelector<HTMLButtonElement>('.drawer-switch')!;
  const safeNode = view.container.querySelector('#s3-safe')!.firstChild!;
  pw.focus();
  stubSelection('安全引用内容', safeNode);
  await act(async () => { btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
  pw.blur();
  btn.focus();
  await clickElement(btn);
  await settleDrawer();
  expect(view.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('companion');
  expect(view.container.querySelector('.companion-quote-chip')).toBeNull();

  await clickElement(btn);
  await flushMicrotasks(4);
  expect(view.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
  await clickElement(btn);
  await flushMicrotasks(6);
  expect(view.container.querySelector('.companion-quote-chip')?.textContent).toContain('安全引用内容');

  for (const change of [notifyAccessChange, () => advanceWatermark('99')]) {
    await shortcut('k');
    expect(view.container.querySelector('.cmd-palette')).toBeTruthy();
    await act(async () => change());
    expect(view.container.querySelector('.cmd-palette')).toBeNull();
  }
});

it('行为回归 C1–C3：课堂无变化聚焦保错、direct 草稿隔离、锁定态保护 suggestedDraft.force', async () => {
  const block: HandoutBlock = { id: 'b-c1', kind: 'explanation', title: '例题', status: 'presented', markdown: '推导' };
  await using cls = await mountClassroom('sess-c1', block, 'offlinePane');
  await act(async () => focusClassroomCopilot({ quote: '已有引用' }));
  await act(async () => cls.container.querySelector('form')!.requestSubmit());
  await flushMicrotasks(6);
  expect(cls.container.textContent).toContain('网络发送失败');
  await act(async () => focusClassroomCopilot({ quote: '不会生效的新引用' }));
  expect(cls.container.textContent).toContain('网络发送失败');

  setPendingCompanionDraft({ title: '材料', topic: '/materials', draft: '直达问题', direct: true });
  await using lens = scoped(await mountComponent(
    <CompanionLensSlot
      open route="/materials" pageLabel="材料" settings={settings} chats={CHATS}
      onOpenCompanion={noop} onOpenSettings={noop}
      pendingCitation={{ title: '材料', topic: '/materials', text: '显式引用内容', seq: 1 }}
    />,
  ));
  expect(lens.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!.value).toBe('');
  expect(consumeDirectPendingCompanionDraft()?.draft).toBe('直达问题');

  setPendingCompanionDraft({ title: '普通', draft: '上下文草稿' });
  setPendingCompanionDraft({ title: '直达', draft: '直达草稿', direct: true });
  expect(consumePendingCompanionDraft()?.draft).toBe('上下文草稿');
  expect(consumeDirectPendingCompanionDraft()?.draft).toBe('直达草稿');
  setPendingCompanionDraft({ title: '普通2', draft: '上下文2' });
  setPendingCompanionDraft({ title: '直达2', draft: '直达2', direct: true });
  await act(async () => notifyAccessChange());
  expect(consumePendingCompanionDraft()).toBeNull();
  expect(consumeDirectPendingCompanionDraft()).toBeNull();

  localStorage.setItem('mangekyo:draft:drawer:new', '锁定前草稿');
  const paneEl = (s: typeof settings | undefined, text: string, seq: number) => (
    <CompanionCorePane mode="lens" active settings={s} suggestedDraft={{ text, seq, force: true }} />
  );
  await using pane = scoped(await mountComponent(paneEl(undefined, '锁定时不应写入', 1)));
  const ta = () => pane.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!;
  expect(ta().value).toBe('锁定前草稿');
  await pane.rerender(paneEl(settings, '锁定时不应写入', 1));
  expect(ta().value).toBe('锁定前草稿');
  await pane.rerender(paneEl(settings, '解锁后直达', 2));
  expect(ta().value).toBe('锁定前草稿\n解锁后直达');
});
