// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clickElement, flushMicrotasks, mountComponent, pressKey, scoped, setInputValue,
} from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import type { Classroom, HandoutBlock } from '../classroom-contract.ts';
import { ClassroomCopilotPane } from '../ClassroomCopilotPane.tsx';
import { notifyAccessChange } from '../deletion-watermark.ts';
import { AppShell, citeToCompanionDrawer } from './AppShell.tsx';
import { CompanionLensSlot } from './CompanionLensSlot.tsx';
import { MAX_SELECTION_CAPTURE_LENGTH } from './copilot-context.ts';
import {
  clearPendingCompanionDraft, consumeDirectPendingCompanionDraft, FOCUS_CLASSROOM_COPILOT_EVENT,
  FOCUS_COMPANION_COMPOSER_EVENT, openDeskLens, setClassroomCuriosityAllowed, setPendingCompanionDraft,
} from './desk-lens-events.ts';
import { CompanionCorePane } from './DeskLens.tsx';
import { settings, turn } from './__tests__/companion-fixtures.ts';

const ROOM_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
const PAPER_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA2';
const CHATS = { data: [], error: false, reload: vi.fn() };
const noop = vi.fn();

const mockStream = () => vi.spyOn(transport, 'sessionEvents')
  .mockReturnValue(Object.assign(new EventTarget(), { close() {} }) as unknown as EventSource);

function stubSelection(text: string, node: Node | null) {
  vi.spyOn(window, 'getSelection').mockReturnValue({
    isCollapsed: false,
    rangeCount: 0,
    anchorNode: node,
    focusNode: node,
    toString: () => text,
  } as unknown as Selection);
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
  localStorage.clear();
  sessionStorage.clear();
  clearPendingCompanionDraft();
  setClassroomCuriosityAllowed(ROOM_ID, null);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ items: [] }))));
  mockStream();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  clearPendingCompanionDraft();
  setClassroomCuriosityAllowed(ROOM_ID, null);
});

it('⌘J / Ctrl+J 在普通页与专注试卷页呼出收起 Copilot 并保留防剧透，HelpSheet 展示 ⌘J', async () => {
  await using view = scoped(await mountComponent(renderShell('/today', '/today', ['今天'])));
  const shell = () => view.container.querySelector('.product-shell')!;
  const btn = view.container.querySelector<HTMLButtonElement>('.drawer-switch')!;
  expect(btn.textContent).toContain('⌘J');

  await pressKey(window, 'j', { metaKey: true });
  await act(async () => { await vi.dynamicImportSettled(); });
  await flushMicrotasks(6);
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
  await pressKey(window, 'j', { metaKey: true });
  await flushMicrotasks(6);
  expect(shell().getAttribute('data-drawer')).toBe('companion');
  expect(view.container.querySelector('[data-spoiler-shield="true"]')).toBeTruthy();
});

it('⌘J 在 /companion 聚焦主页输入框，在活跃课堂派发聚焦事件且严守 fail-closed 守卫', async () => {
  const onPageFocus = vi.fn();
  window.addEventListener(FOCUS_COMPANION_COMPOSER_EVENT, onPageFocus);
  try {
    await using comp = scoped(await mountComponent(
      renderShell('/companion', '/companion', ['同伴'], <CompanionCorePane mode="page" active settings={settings} />),
    ));
    await pressKey(window, 'j', { metaKey: true });
    expect(onPageFocus).toHaveBeenCalledTimes(1);
    expect(comp.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
    expect(document.activeElement).toBe(comp.container.querySelector('.chat-composer textarea'));
  } finally {
    window.removeEventListener(FOCUS_COMPANION_COMPOSER_EVENT, onPageFocus);
  }

  const block: HandoutBlock = {
    id: 'b1', kind: 'question', title: '牛顿第二定律', status: 'unpresented',
    questionRef: { id: 'q1', rev: 1, source: 'inline' },
    snapshot: { prompt: '求加速度', kind: 'short-answer' },
  };
  const room: Classroom = {
    id: ROOM_ID, sessionId: 'sess-room', topic: '力学', status: 'active', rev: 1, minutes: 15,
    activeStepId: null, steps: [], handout: { version: 2, rev: 1, blocks: [block] },
  };
  vi.spyOn(transport, 'api').mockResolvedValue({ id: room.sessionId, status: 'ready', turns: [] });
  const onRoomFocus = vi.fn();
  window.addEventListener(FOCUS_CLASSROOM_COPILOT_EVENT, onRoomFocus);
  try {
    await using view = scoped(await mountComponent(renderShell(
      `/classroom/${ROOM_ID}`, '/classroom', ['课堂'],
      <ClassroomCopilotPane room={room} focusedBlock={block} onClearFocus={noop} onHandoutUpdated={noop} />,
    )));
    await pressKey(window, 'j', { metaKey: true });
    await flushMicrotasks(4);
    expect(onRoomFocus).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
    expect(document.activeElement).toBe(view.container.querySelector('.classroom-copilot-form textarea'));
    expect(view.container.querySelector('.classroom-copilot-pane')?.getAttribute('data-spoiler-shield')).toBe('true');

    await act(async () => {
      openDeskLens('companion', { curiosity: true, title: '越权打开', prompt: '禁止绕过' });
    });
    expect(view.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
  } finally {
    window.removeEventListener(FOCUS_CLASSROOM_COPILOT_EVENT, onRoomFocus);
  }
});

it('⌘K Omnibox 空查询置顶呼出项，任意无匹配指令回车直达 Copilot 或课堂讲师', async () => {
  vi.spyOn(transport, 'api').mockResolvedValue({ items: [] });
  {
    await using view = scoped(await mountComponent(renderShell('/materials', '/materials', ['材料'])));
    await pressKey(window, 'k', { metaKey: true });
    const firstOpt = view.container.querySelector('#cmd-opt-0');
    expect(firstOpt?.textContent).toContain('呼出 Copilot 随时协助（⌘J）');

    const search = view.container.querySelector<HTMLInputElement>('.cmd-palette-input')!;
    const query = '帮我针对动量守恒出一套 3 题微卷';
    await setInputValue(search, query);
    expect(view.container.querySelector('#cmd-opt-0')?.textContent).toContain(`直接交给 Copilot：${query}`);

    await pressKey(search, 'Enter');
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushMicrotasks(8);
    expect(view.container.querySelector('.cmd-palette')).toBeNull();
    expect(view.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('companion');
    const composer = view.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!;
    expect(composer.value).toBe(query);
    expect(document.activeElement).toBe(composer);
  }

  const block: HandoutBlock = {
    id: 'b2', kind: 'explanation', title: '讲解', status: 'presented', markdown: '先看受力。',
  };
  const room: Classroom = {
    id: ROOM_ID, sessionId: 'sess-omni', topic: '力学', status: 'active', rev: 1, minutes: 10,
    activeStepId: null, steps: [], handout: { version: 2, rev: 1, blocks: [block] },
  };
  vi.spyOn(transport, 'api').mockResolvedValue({ id: room.sessionId, status: 'ready', turns: [] });
  await using cls = scoped(await mountComponent(renderShell(
    `/classroom/${ROOM_ID}`, '/classroom', ['课堂'],
    <ClassroomCopilotPane room={room} focusedBlock={block} onClearFocus={noop} onHandoutUpdated={noop} />,
  )));
  await pressKey(window, 'k', { metaKey: true });
  const clsSearch = cls.container.querySelector<HTMLInputElement>('.cmd-palette-input')!;
  await setInputValue(clsSearch, '把这步换个例子讲');
  await pressKey(clsSearch, 'Enter');
  await flushMicrotasks(4);
  expect(cls.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
  const clsInput = cls.container.querySelector<HTMLTextAreaElement>('.classroom-copilot-form textarea')!;
  expect(clsInput.value).toBe('把这步换个例子讲');
  expect(document.activeElement).toBe(clsInput);
});

it('划词后按 ⌘J 附带截断选区且守住既有草稿与显式引用，严禁抓取密码框或 Copilot 自身选区', async () => {
  localStorage.setItem('mangekyo:draft:drawer:new', '我保留的既有草稿');
  await using view = scoped(await mountComponent(renderShell(
    '/materials', '/materials', ['材料'],
    <div>
      <p id="safe-text">安全正文片段</p>
      <input id="pw" type="password" defaultValue="super-secret-password" />
      <input id="key" type="text" autoComplete="new-password" defaultValue="sk-live-secret" />
    </div>,
  )));
  const pw = view.container.querySelector<HTMLInputElement>('#pw')!;
  pw.focus();
  stubSelection('super-secret-password', pw);
  await pressKey(window, 'j', { metaKey: true });
  await act(async () => { await vi.dynamicImportSettled(); });
  await flushMicrotasks(6);
  expect(view.container.querySelector('.companion-quote-chip')).toBeNull();
  expect(view.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!.value)
    .toBe('我保留的既有草稿');
  await pressKey(window, 'j', { metaKey: true });

  const keyInput = view.container.querySelector<HTMLInputElement>('#key')!;
  keyInput.focus();
  stubSelection('sk-live-secret', keyInput);
  await pressKey(window, 'j', { metaKey: true });
  await flushMicrotasks(4);
  expect(view.container.querySelector('.companion-quote-chip')).toBeNull();

  const lensSheet = view.container.querySelector('.desk-lens-sheet')!;
  await pressKey(window, 'j', { metaKey: true });
  keyInput.blur();
  stubSelection('侧栏内部文本', lensSheet);
  await pressKey(window, 'j', { metaKey: true });
  await flushMicrotasks(4);
  expect(view.container.querySelector('.companion-quote-chip')).toBeNull();
  await pressKey(window, 'j', { metaKey: true });
  keyInput.blur();

  const longText = '楞次定律'.repeat(220);
  const safeNode = view.container.querySelector('#safe-text')!.firstChild!;
  stubSelection(longText, safeNode);
  await pressKey(window, 'j', { metaKey: true });
  await flushMicrotasks(6);
  const chip = view.container.querySelector('.companion-quote-chip')!;
  expect(chip.textContent).toContain('楞次定律');
  expect(chip.textContent!.length).toBeLessThanOrEqual(MAX_SELECTION_CAPTURE_LENGTH + 32);
  expect(view.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!.value)
    .toBe('我保留的既有草稿');

  for (const fire of [
    notifyAccessChange,
    () => {
      localStorage.setItem('mangekyo:lifecycle-watermark', '2');
      window.dispatchEvent(new Event('mangekyo:lifecycle-watermark'));
    },
    () => window.dispatchEvent(new Event(transport.AUTH_REQUIRED_EVENT)),
    () => window.dispatchEvent(new Event(transport.AUTH_RESTORED_EVENT)),
  ]) {
    setPendingCompanionDraft({ title: '待清', draft: '待清直达', direct: true });
    await act(async () => fire());
    expect(view.container.querySelector('.companion-quote-chip')).toBeNull();
    expect(consumeDirectPendingCompanionDraft()).toBeNull();
  }

  await act(async () => { citeToCompanionDrawer({ title: '显式引用题', text: '保持显式引用不被覆盖' }); });
  await flushMicrotasks(4);
  await pressKey(window, 'j', { metaKey: true });
  stubSelection('新的普通选区', safeNode);
  await pressKey(window, 'j', { metaKey: true });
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
    ['/today', '今天', '帮我重排今天计划'],
    ['/materials', '材料', '针对薄弱点出一套微卷'],
    ['/textbooks/page', '活教材', '从材料写一章活教材'],
    ['/classroom', '课堂', '帮我备一节新课'],
    ['/me', '我', '更新目标与同伴风格'],
    ['/me/memory', '记忆网络', '更新目标与同伴风格'],
    ['/studio-critique', '精修工作室', '帮我压测当前稿件'],
    ['/review', '错题回看', '给我讲清最早走偏的一步'],
    [`/papers/${PAPER_ID}`, '试卷', '给我讲清最早走偏的一步'],
    ['/onboarding', '开始建档', '一句话帮我建档开局'],
  ];
  await using view = scoped(await mountComponent(
    <CompanionLensSlot open route="/today" pageLabel="今天" settings={settings} chats={CHATS}
      onOpenCompanion={noop} onOpenSettings={noop} />,
  ));
  for (const [route, label, expectedChip] of cases) {
    await view.rerender(
      <CompanionLensSlot open route={route} pageLabel={label} settings={settings} chats={CHATS}
        onOpenCompanion={noop} onOpenSettings={noop} />,
    );
    const chips = [...view.container.querySelectorAll<HTMLButtonElement>('.copilot-intent-chip')];
    expect(chips.length).toBeGreaterThanOrEqual(2);
    expect(chips.length).toBeLessThanOrEqual(3);
    expect(chips.some(c => c.textContent === expectedChip)).toBe(true);
    expect(view.container.querySelector('.copilot-context-strip')).toBeTruthy();
  }
  await view.rerender(
    <CompanionLensSlot open route="/today" pageLabel="今天" settings={settings} chats={CHATS}
      onOpenCompanion={noop} onOpenSettings={noop} />,
  );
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
