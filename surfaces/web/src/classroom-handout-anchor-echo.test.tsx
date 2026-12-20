// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clickElement, flushMicrotasks, mountComponent, pressKey, scoped, setInputValue,
} from './__tests__/dom-harness.ts';
import * as transport from './api.ts';
import type { Classroom, HandoutBlock } from './classroom-contract.ts';
import { ClassroomRoom } from './classroom.tsx';
import { ClassroomHandoutPane } from './ClassroomHandoutPane.tsx';
import { CuriosityEcho, type Echo } from './CuriosityEcho.tsx';
import {
  AppShell, citeToCompanionDrawer, openReferenceWorkslot,
} from './shell/AppShell.tsx';
import {
  classroomRoomIdentity, clearPendingCompanionBacktrace, clearPendingScratchAsk,
  consumePendingCompanionBacktrace, consumePendingScratchAsk, openDeskLens,
  setClassroomCuriosityAllowed, type ScratchAskPayload,
} from './shell/desk-lens-events.ts';
import { settings, turn } from './shell/__tests__/companion-fixtures.ts';
import { DignityPivotBar } from './workbook-v2/DignityPivotBar.tsx';
import { InhibitionAnchorCard } from './workbook-v2/InhibitionAnchorCard.tsx';
import type { FaultPatternWire } from './workbook-v2/api.ts';

const ROOM_A = '01KFS4AAA0000000000000000A';
const ROOM_B = '01KFS4AAA0000000000000000B';
const CONCEPT_ID = '01KFS4AAA0000000000000000C';
const ECHO_A = {
  sourceKind: 'open_question' as const, purpose: ['curiosity'] as const,
  noteId: 'note-a', rev: 1, topic: '为什么斜面角度越大摩擦越小',
  excerpt: '想顺着受力分解再想一步', prompt: '之前留过一个相关问题',
};
const ECHO_B = {
  sourceKind: 'open_question' as const, purpose: ['curiosity'] as const,
  noteId: 'note-b', rev: 1, topic: '为什么指数增长会超过多项式',
  prompt: '另一节的旧日回声',
};

function stubViewport(desktop: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width') ? desktop : false,
    media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
}

function mockStream() {
  const stream = Object.assign(new EventTarget(), { close() {} }) as unknown as EventSource;
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(stream);
}

beforeEach(() => {
  vi.stubGlobal('fetch', async () => new Response('{}', {
    headers: { 'content-type': 'application/json' },
  }));
});

afterEach(() => {
  setClassroomCuriosityAllowed(ROOM_A, null);
  setClassroomCuriosityAllowed(ROOM_B, null);
  clearPendingCompanionBacktrace();
  clearPendingScratchAsk();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});

it('MAN-431 课堂与练习册核对提醒去工程术语、展示完整动作并避免空壳', async () => {
  stubViewport(false);
  const basePattern: FaultPatternWire = {
    id: `${CONCEPT_ID}:expression`, conceptId: CONCEPT_ID, conceptTitle: '区间最值',
    patternKey: 'stage:expression',
    anchor: {
      lureCue: '区间最值', holdOldIntuition: '先停一拍不套旧模板',
      tenSecondCheck: '最后核对单位、正负号、区间开闭与结论是否完整回应题问',
      formatted: '遇到「区间最值」时，先停一拍不套旧模板；最后核对单位、正负号、区间开闭与结论是否完整回应题问。',
    },
    competition: {
      state: 'observed', loadStatus: 'relapsed_under_load',
      quietNotice: '综合题里留意即可。', neverProactiveProbe: true,
    },
    quietMode: true,
  };
  const room: Classroom = {
    id: ROOM_A, rev: 1, topic: '区间最值', minutes: 10, status: 'active', sessionId: 's1',
    steps: [], activeStepId: null,
    handout: {
      version: 2, rev: 1,
      blocks: [{
        id: 'b1', kind: 'explanation', title: '例题',
        status: 'presented', markdown: '正文', conceptId: CONCEPT_ID,
      }],
    },
  };
  let returned: FaultPatternWire[] = [basePattern];
  vi.spyOn(transport, 'api').mockImplementation(async url =>
    String(url).includes('/fault-patterns') ? { patterns: returned, quietMode: true } : {},
  );
  await using view = scoped(await mountComponent(
    <ClassroomHandoutPane
      room={room} focusedBlockId={null} onFocusBlock={vi.fn()}
      onRoomUpdated={vi.fn()} onArchive={async () => false} archiving={false}
    />,
  ));
  await vi.waitFor(() => expect(view.container.querySelector('.wbv2-inhibition-anchor')).toBeTruthy());
  const aside = view.container.querySelector('aside.wbv2-inhibition-anchor')!;
  expect(aside.getAttribute('aria-label')).toContain('区间最值');
  expect(aside.getAttribute('aria-label')).not.toContain('抑制锚');
  expect(aside.textContent).not.toMatch(/抑制锚|→|\[.*\]|…/);
  expect(aside.querySelector('.wbv2-inhibition-text')?.textContent).toBe(basePattern.anchor.tenSecondCheck);

  returned = [{
    ...basePattern,
    anchor: { lureCue: '', holdOldIntuition: '', tenSecondCheck: '', formatted: '[区间最值] → [截断…]' },
  }];
  await using emptyView = scoped(await mountComponent(
    <ClassroomHandoutPane
      room={{ ...room, id: ROOM_B, sessionId: 's2' }} focusedBlockId={null}
      onFocusBlock={vi.fn()} onRoomUpdated={vi.fn()} onArchive={async () => false} archiving={false}
    />,
  ));
  await flushMicrotasks(6);
  expect(emptyView.container.querySelector('.classroom-block-anchor')).toBeNull();

  stubViewport(true);
  await using fullCard = scoped(await mountComponent(<InhibitionAnchorCard pattern={basePattern} />));
  expect(fullCard.container.querySelector('.wbv2-inhibition-text')?.textContent).toBe(basePattern.anchor.formatted);
  expect(fullCard.container.textContent).not.toMatch(/抑制锚|→|…/);

  const legacyPattern: FaultPatternWire = {
    ...basePattern,
    anchor: {
      lureCue: '区间最值', holdOldIntuition: '最后核对…', tenSecondCheck: '',
      formatted: '[区间最值] → [最后核对…] → [先核对正负号]',
    },
  };
  await using legacyCard = scoped(await mountComponent(<InhibitionAnchorCard pattern={legacyPattern} compact />));
  expect(legacyCard.container.querySelector('.wbv2-inhibition-text')?.textContent).toBe('先核对正负号');
  expect(legacyCard.container.textContent).not.toMatch(/抑制锚|→|…/);
});

it('MAN-671 待学跳过按回执反馈、409/断网不假成功保草稿，已呈现导航不写入且末题隐藏', async () => {
  const scrollSpy = vi.fn();
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  const origScroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scrollSpy;
  try {
    const qUnpresented: HandoutBlock = {
      id: 'q1', kind: 'question', title: '待学题', status: 'unpresented',
      questionRef: { id: 'iq1', rev: 1, source: 'inline' },
      snapshot: { prompt: '求速度', kind: 'short-answer' },
    };
    const qPresented: HandoutBlock = {
      id: 'q2', kind: 'question', title: '已呈现题', status: 'presented',
      questionRef: { id: 'iq2', rev: 1, source: 'inline' },
      snapshot: { prompt: '求位移', kind: 'short-answer' },
    };
    const qFinal: HandoutBlock = {
      id: 'q3', kind: 'question', title: '末题', status: 'presented',
      questionRef: { id: 'iq3', rev: 1, source: 'inline' },
      snapshot: { prompt: '求加速度', kind: 'short-answer' },
    };
    const qSkipped: HandoutBlock = {
      id: 'q4', kind: 'question', title: '已跳题', status: 'skipped',
      questionRef: { id: 'iq4', rev: 1, source: 'inline' },
      snapshot: { prompt: '略', kind: 'short-answer' },
    };
    const makeRoom = (blocks: HandoutBlock[], rev = 1): Classroom => ({
      id: ROOM_A, rev, topic: '运动学', minutes: 10, status: 'active', sessionId: 's-671',
      steps: [], activeStepId: null, handout: { version: 2, rev, blocks },
    });
    const onFocus = vi.fn();
    let patchGate = Promise.withResolvers<Classroom & { changedBlockIds: string[] }>();
    const writeCalls: string[] = [];
    vi.spyOn(transport, 'api').mockImplementation((url, init) => {
      if (init?.method === 'POST') writeCalls.push(String(url));
      if (String(url).includes('/handout-patch')) return patchGate.promise;
      return Promise.resolve({});
    });

    function Harness() {
      const [room, setRoom] = useState(() => makeRoom([qUnpresented, qPresented, qFinal, qSkipped]));
      const [archiving, setArchiving] = useState(false);
      return (
        <>
          <button type="button" data-archiving onClick={() => setArchiving(v => !v)}>切换归档中</button>
          <ClassroomHandoutPane
            room={room} focusedBlockId={null} onFocusBlock={onFocus}
            onRoomUpdated={setRoom} onArchive={async () => false} archiving={archiving}
          />
        </>
      );
    }

    await using view = scoped(await mountComponent(<Harness />));
    const blockEl = (id: string) => view.container.querySelector<HTMLElement>(`#handout-block-${id}`)!;
    const findPivotBtn = (id: string, label: string) =>
      [...blockEl(id).querySelectorAll<HTMLButtonElement>('.wbv2-pivot-row button')]
        .find(b => b.textContent?.includes(label));

    // Final presented block hides defer/nav action completely.
    const finalBtns = [...blockEl('q3').querySelectorAll('.wbv2-pivot-row button')].map(b => b.textContent);
    expect(finalBtns.some(t => t?.includes('跳过') || t?.includes('下一段'))).toBe(false);

    // Non-final presented block shows navigation only: moves focus & scrolls, zero writes, no bookmark/score copy.
    const navBtn = findPivotBtn('q2', '看下一段')!;
    expect(navBtn).toBeTruthy();
    await clickElement(navBtn);
    expect(writeCalls).toEqual([]);
    expect(onFocus).toHaveBeenCalledWith(qFinal, undefined, { skipPresent: true });
    expect(scrollSpy).toHaveBeenCalled();
    expect(document.activeElement).toBe(blockEl('q3'));
    const navNote = blockEl('q2').querySelector('[role="status"]')?.textContent ?? '';
    expect(navNote).toContain('末题');
    expect(navNote).not.toMatch(/收藏|记下|扣分|计分/);

    // Archiving disables both pivot skip and footer skip, preventing concurrent patch writes.
    const footerSkip = () => [...blockEl('q1').querySelectorAll<HTMLButtonElement>('footer button')]
      .find(b => b.textContent === '跳过此块')!;
    await clickElement(view.container.querySelector('[data-archiving]')!);
    expect(findPivotBtn('q1', '先跳过')!.disabled).toBe(true);
    expect(footerSkip().disabled).toBe(true);
    await clickElement(findPivotBtn('q1', '先跳过')!);
    await clickElement(footerSkip());
    expect(writeCalls).toEqual([]);
    await clickElement(view.container.querySelector('[data-archiving]')!);

    // Unpresented block: draft preserved, disabled while pending, 409 shows only alert (no fake status).
    const textarea = blockEl('q1').querySelector<HTMLTextAreaElement>('textarea')!;
    await setInputValue(textarea, '未提交草稿 v=at');
    const skipBtn = findPivotBtn('q1', '先跳过')!;
    await clickElement(skipBtn);
    expect(skipBtn.disabled).toBe(true);
    expect(blockEl('q1').querySelector('.wbv2-pivot-note')).toBeNull();
    await clickElement(skipBtn);
    expect(writeCalls).toHaveLength(1);

    await act(async () => {
      patchGate.reject(new transport.ApiError(409, '课堂已更新，请刷新。', 'version_conflict'));
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('课堂已更新');
    expect(blockEl('q1').querySelector('.wbv2-pivot-note')).toBeNull();
    expect(blockEl('q1').querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('未提交草稿 v=at');

    // Network error also leaves draft intact and shows no success note.
    patchGate = Promise.withResolvers();
    await clickElement(findPivotBtn('q1', '先跳过')!);
    await act(async () => {
      patchGate.reject(new TypeError('Failed to fetch'));
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(view.container.querySelector('[role="alert"]')).toBeTruthy();
    expect(blockEl('q1').querySelector('.wbv2-pivot-note')).toBeNull();
    expect(blockEl('q1').querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('未提交草稿 v=at');

    // Authoritative skip receipt updates block to skipped and shows status.
    patchGate = Promise.withResolvers();
    await clickElement(findPivotBtn('q1', '先跳过')!);
    const skippedRoom = makeRoom([{ ...qUnpresented, status: 'skipped' }, qPresented, qFinal, qSkipped], 2);
    await act(async () => {
      patchGate.resolve({ ...skippedRoom, changedBlockIds: ['q1'] });
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(blockEl('q1').getAttribute('data-status')).toBe('skipped');
    expect(blockEl('q1').querySelector('[role="status"]')?.textContent).toContain('已跳过');

    // Workbook sync onDefer keeps zero-regression behavior.
    const wbDefer = vi.fn();
    await using wb = scoped(await mountComponent(
      <DignityPivotBar context="workbook" itemId="w1" title="第 1 题" onDefer={wbDefer} />,
    ));
    const wbSkip = [...wb.container.querySelectorAll('button')].find(b => b.textContent === '先跳过')!;
    await clickElement(wbSkip);
    expect(wbDefer).toHaveBeenCalledTimes(1);
    expect(wb.container.querySelector('.wbv2-pivot-note[role="status"]')).toBeTruthy();
  } finally {
    HTMLElement.prototype.scrollIntoView = origScroll;
  }
});

it.each([
  { status: 'finished' as const, desktop: true, entry: 'id' as const },
  { status: 'archived' as const, desktop: false, entry: 'session' as const },
])('MAN-498 真实 AppShell 路由 $status / desktop=$desktop / $entry 点击回声保栏、仅本轮隔离且换课清零', async ({
  status, desktop, entry,
}) => {
  stubViewport(desktop);
  mockStream();
  const roomUrl = (id: string) => (entry === 'id' ? `/classroom/${id}` : `/classroom/session?id=${id}`);
  const roomData = (
    id: string, topic: string, roomStatus: Classroom['status'], echo: Echo | null,
  ): Classroom => ({
    id, rev: 1, topic, minutes: 10, status: roomStatus, sessionId: `sess-${id}`,
    steps: [], activeStepId: null, curiosityEcho: echo,
  });
  const rooms: Record<string, Classroom> = {
    [ROOM_A]: roomData(ROOM_A, '力学复盘', status, ECHO_A),
    [ROOM_B]: roomData(ROOM_B, '函数对比', 'finished', ECHO_B),
  };
  const postCalls: Array<{ url: string; body: unknown }> = [];
  vi.spyOn(transport, 'api').mockImplementation(async (path, init) => {
    const url = String(path);
    if (init?.method === 'POST') postCalls.push({ url, body: init.body });
    if (url === `/classrooms/${ROOM_A}`) return rooms[ROOM_A]!;
    if (url === `/classrooms/${ROOM_B}`) return rooms[ROOM_B]!;
    if (url.startsWith('/sessions/')) return { id: 'sess', caseId: 'companion', status: 'ready', turns: [] };
    if (url === '/sessions') {
      return {
        id: 's-curiosity', caseId: 'companion', status: 'ready', currentTurnId: 't1',
        turns: [{ ...turn, message: '回声专用答复' }],
      };
    }
    return {};
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method === 'POST') postCalls.push({ url, body: init?.body });
    if (url.endsWith('/api/lifecycle')) {
      return new Response(JSON.stringify({ watermark: '0', tombstones: [] }), {
        status: 200, headers: { 'content-type': 'application/json', 'X-Deletion-Watermark': '0' },
      });
    }
    if (url.endsWith('/api/intake')) {
      const fd = init?.body as FormData;
      const text = await (fd.get('file') as File).text();
      return new Response(
        JSON.stringify({ id: CONCEPT_ID, purposePreset: 'turn_only', title: '仅本轮提问', fullText: text, rev: 1 }),
        { status: 201, headers: { 'content-type': 'application/json', 'X-Deletion-Watermark': '0' } },
      );
    }
    return new Response('{}', { headers: { 'content-type': 'application/json' } });
  });

  const chats = { data: [{ id: 'old-chat', title: '历史对话', caseId: 'companion' }], error: false, reload: vi.fn() };
  function ShellHarness({ initialRoute }: { initialRoute: string }) {
    const [route, setRoute] = useState(initialRoute);
    const [navSeq, setNavSeq] = useState(0);
    const id = route.startsWith('/classroom/session')
      ? new URLSearchParams(route.split('?')[1] ?? '').get('id')
      : /^\/classroom\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(route)?.[1];
    const isTextbook = route.startsWith('/textbooks/');
    const nav = (href: string) => {
      setRoute(href);
      setNavSeq(n => n + 1);
    };
    return (
      <>
        <button type="button" data-nav="room-b" onClick={() => nav(roomUrl(ROOM_B))}>去B课</button>
        <button type="button" data-nav="back" onClick={() => nav('/classroom')}>回列表</button>
        <button type="button" data-nav="today" onClick={() => nav('/today')}>去今天</button>
        <button type="button" data-nav="room-a" onClick={() => nav(roomUrl(ROOM_A))}>去A课</button>
        <button type="button" data-nav="textbook" onClick={() => nav('/textbooks/page')}>去教材</button>
        <button type="button" data-nav="print" onClick={() => nav(`/classroom/${ROOM_A}/print`)}>打印</button>
        <AppShell
          route={route} navSeq={navSeq} active={isTextbook ? '/materials' : '/classroom'}
          breadcrumb={['课堂']} settings={settings} chats={chats} materials={[]}
          onNavigate={nav} onOpenSettings={vi.fn()} onSavedMaterial={vi.fn()} running={false}
        >
          {id ? <ClassroomRoom id={id} /> : isTextbook ? <CuriosityEcho echo={ECHO_B} context="活教材" /> : <div />}
        </AppShell>
      </>
    );
  }

  await using view = scoped(await mountComponent(<ShellHarness initialRoute={roomUrl(ROOM_A)} />));
  const shellEl = () => view.container.querySelector('.product-shell')!;
  const sheet = () => view.container.querySelector<HTMLElement>('aside.desk-lens-sheet');
  const echoBtn = () => view.container.querySelector<HTMLButtonElement>('.curiosity-echo button')!;

  await vi.waitFor(() => expect(echoBtn()).toBeTruthy());
  expect(view.container.querySelector('.drawer-switch')).toBeNull();

  // Ordinary companion open and curiosity+scratchAsk piggyback remain blocked.
  const scratchAsk: ScratchAskPayload = {
    id: 'sc-1', imageDataUrl: 'data:image/svg+xml;base64,PHN2Zy8+', mimeType: 'image/svg+xml',
    cropMode: 'ink', strokeCount: 1, bounds: { x: 0, y: 0, width: 48, height: 48 },
    context: { route: roomUrl(ROOM_A), title: '草稿' }, userBubble: '草稿提问', persisted: false,
  };
  await act(async () => {
    openDeskLens('companion', { title: '普通求助', prompt: '普通内容' });
    openDeskLens('companion', {
      backtrace: { curiosity: true, title: '好奇心抽屉', prompt: '夹带草稿' }, scratchAsk,
    });
    citeToCompanionDrawer({ title: '普通引用', text: '普通内容' });
  });
  await flushMicrotasks();
  expect(shellEl().getAttribute('data-drawer')).toBe('none');
  expect(consumePendingScratchAsk()).toBeNull();
  expect(consumePendingCompanionBacktrace()).toBeNull();

  // Cold-open curiosity echo: waits for lazy UnifiedDeskLens & effects, stays open!
  await clickElement(echoBtn());
  await act(async () => { await vi.dynamicImportSettled(); });
  await flushMicrotasks(8);
  expect(shellEl().getAttribute('data-drawer')).toBe('companion');
  expect(sheet()?.getAttribute('data-open')).toBe('true');
  expect(sheet()?.getAttribute('role')).toBe(desktop ? 'complementary' : 'dialog');
  expect(sheet()?.getAttribute('data-docked')).toBe(desktop ? 'true' : null);
  expect(sheet()?.textContent).toContain('力学复盘');
  expect(sheet()?.textContent).toContain(ECHO_A.topic);
  expect(sheet()?.querySelector('.pen-scratch-thumb')).toBeNull();
  expect(postCalls).toHaveLength(0);

  // Can input supplement and send explicitly with turn_only isolation.
  const composer = () => view.container.querySelector<HTMLTextAreaElement>(
    'form[data-purpose-mode="turn_only"] textarea',
  )!;
  await setInputValue(composer(), '补充问一下倾角临界值');
  expect(composer().value).toBe('补充问一下倾角临界值');

  // Close explicitly via Escape (or close button), then re-open already-mounted (hot-open).
  await pressKey(window, 'Escape');
  await flushMicrotasks();
  expect(shellEl().getAttribute('data-drawer')).toBe('none');
  await clickElement(echoBtn());
  await flushMicrotasks(6);
  expect(shellEl().getAttribute('data-drawer')).toBe('companion');
  expect(sheet()?.textContent).toContain('力学复盘');
  expect(composer().value).toBe('');

  // Submit explicitly -> verifies turn_only intake & session payload contain only question + topic + supplement.
  await setInputValue(composer(), '确认发送补充');
  await clickElement(composer().form!.querySelector('button[type="submit"]')!);
  await vi.waitFor(() => expect(postCalls.some(c => c.url.endsWith('/api/intake'))).toBe(true));
  await vi.waitFor(() => expect(postCalls.some(c => c.url === '/sessions')).toBe(true));
  const intakeCall = postCalls.find(c => c.url.endsWith('/api/intake'))!;
  const fd = intakeCall.body as FormData;
  expect(fd.get('purposePreset')).toBe('turn_only');
  expect(await (fd.get('file') as File).text()).toMatch(/力学复盘[\s\S]*斜面角度[\s\S]*确认发送补充/);
  const sessionCall = postCalls.find(c => c.url === '/sessions')!;
  expect(JSON.stringify(sessionCall.body)).not.toMatch(/函数对比|currentObject|old-chat/);
  await vi.waitFor(() => expect(sheet()?.textContent).toContain('回声专用答复'));

  // Closing curiosity or leaving to /today clears the exploration session before ordinary companion opens.
  await clickElement(view.container.querySelector('[data-nav="today"]')!);
  await flushMicrotasks(6);
  expect(shellEl().getAttribute('data-drawer')).toBe('none');
  await clickElement(view.container.querySelector('.drawer-switch')!);
  await flushMicrotasks(6);
  expect(shellEl().getAttribute('data-drawer')).toBe('companion');
  expect(sheet()?.textContent).not.toContain('回声专用答复');
  expect(sheet()?.querySelector('form[data-purpose-mode="turn_only"]')).toBeNull();
  await pressKey(window, 'Escape');
  await flushMicrotasks();

  // Switch room (A -> B): closes sidebar and leaves no Room A residue.
  await clickElement(view.container.querySelector('[data-nav="room-b"]')!);
  await flushMicrotasks(6);
  expect(shellEl().getAttribute('data-drawer')).toBe('none');
  await vi.waitFor(() => expect(view.container.textContent).toContain('函数对比'));
  await clickElement(echoBtn());
  await flushMicrotasks(6);
  expect(shellEl().getAttribute('data-drawer')).toBe('companion');
  expect(sheet()?.textContent).toContain('函数对比');
  expect(sheet()?.textContent).not.toContain('力学复盘');
  expect(sheet()?.textContent).not.toContain(ECHO_A.topic);

  // Returning back to /classroom closes curiosity sidebar and leaves no residue when opening companion.
  await clickElement(view.container.querySelector('[data-nav="back"]')!);
  await flushMicrotasks(6);
  expect(shellEl().getAttribute('data-drawer')).toBe('none');
  await clickElement(view.container.querySelector('[data-nav="room-b"]')!);
  await flushMicrotasks(6);

  // Reference & backtrace slots work on classroom; switching to companion tab does not bypass restriction.
  await act(async () => { openReferenceWorkslot({ id: CONCEPT_ID, title: '参考资料' }); });
  await flushMicrotasks();
  expect(shellEl().getAttribute('data-drawer')).toBe('reference');
  await act(async () => { openDeskLens('backtrace', { title: '来源对照', summary: '对照' }); });
  await flushMicrotasks();
  expect(shellEl().getAttribute('data-drawer')).toBe('backtrace');
  const companionTab = [...view.container.querySelectorAll<HTMLButtonElement>('.desk-lens-tab')]
    .find(tab => tab.textContent === '同伴')!;
  await clickElement(companionTab);
  await flushMicrotasks();
  expect(shellEl().getAttribute('data-drawer')).toBe('none');

  // Entering classroom from /today with an open companion drawer collapses the old drawer.
  await clickElement(view.container.querySelector('[data-nav="today"]')!);
  await flushMicrotasks();
  await act(async () => { openDeskLens('companion', { title: '今日问题', prompt: '无关旧问题' }); });
  await flushMicrotasks();
  expect(shellEl().getAttribute('data-drawer')).toBe('companion');
  await clickElement(view.container.querySelector('[data-nav="room-a"]')!);
  await flushMicrotasks(6);
  expect(shellEl().getAttribute('data-drawer')).toBe('none');

  // Print route blocks curiosity echo open.
  await clickElement(view.container.querySelector('[data-nav="print"]')!);
  await flushMicrotasks();
  await act(async () => {
    openDeskLens('companion', { curiosity: true, title: '好奇心抽屉', prompt: '打印页测试' });
  });
  await flushMicrotasks();
  expect(shellEl().getAttribute('data-drawer')).toBe('none');

  // Textbook echo on /textbooks/page continues working normally.
  await clickElement(view.container.querySelector('[data-nav="textbook"]')!);
  await flushMicrotasks();
  await clickElement(echoBtn());
  await flushMicrotasks(6);
  expect(shellEl().getAttribute('data-drawer')).toBe('companion');
  expect(sheet()?.textContent).toContain('活教材');
});

it('MAN-498 活动课、照护暂停和无回声不展示回声且禁止打开，完整页按 MAN-494 交接', async () => {
  stubViewport(true);
  mockStream();
  expect(classroomRoomIdentity(`/classroom/session#frag?id=${ROOM_A}`)).toEqual({
    roomKey: 'session:', isPrint: false,
  });
  expect(classroomRoomIdentity(`/classroom/session?q=a?b&id=${ROOM_A}#top`)).toEqual({
    roomKey: ROOM_A, isPrint: false,
  });
  expect(classroomRoomIdentity('/classroom#frag?session=legacy-1')).toBeNull();

  // Unmounted / non-room classroom routes fail closed.
  for (const r of ['/classroom/session', `/classroom/${ROOM_A}/unknown`, '/classroom?session=legacy-1']) {
    await using view = scoped(await mountComponent(
      <AppShell
        route={r} active="/classroom" breadcrumb={['课堂']} settings={settings}
        chats={{ data: [], error: false, reload: vi.fn() }} materials={[]}
        onNavigate={vi.fn()} onOpenSettings={vi.fn()} onSavedMaterial={vi.fn()} running={false}
      >
        <div />
      </AppShell>,
    ));
    await act(async () => {
      openDeskLens('companion', { curiosity: true, title: '好奇心抽屉', prompt: '未注册拦截' });
    });
    await flushMicrotasks();
    expect(view.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
  }

  let currentRoom: Classroom = {
    id: ROOM_A, rev: 1, topic: '活动课', minutes: 10, status: 'active',
    sessionId: 's-act', steps: [], activeStepId: null, curiosityEcho: ECHO_A,
  };
  let roomGate: PromiseWithResolvers<Classroom> | null = Promise.withResolvers<Classroom>();
  vi.spyOn(transport, 'api').mockImplementation(async path => {
    const url = String(path);
    if (url === `/classrooms/${ROOM_A}`) return roomGate ? roomGate.promise : currentRoom;
    if (url === '/sessions') {
      return {
        id: 's-curiosity', caseId: 'companion', status: 'ready', currentTurnId: 't1',
        turns: [{ ...turn, message: '回声已发送' }],
      };
    }
    if (url.startsWith('/sessions/')) return { id: 's-act', caseId: 'companion', status: 'ready', turns: [] };
    return {};
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/api/lifecycle')) {
      return new Response(JSON.stringify({ watermark: '0', tombstones: [] }), {
        status: 200, headers: { 'content-type': 'application/json', 'X-Deletion-Watermark': '0' },
      });
    }
    if (url.endsWith('/api/intake')) {
      const fd = init?.body as FormData;
      const text = await (fd.get('file') as File).text();
      return new Response(
        JSON.stringify({ id: CONCEPT_ID, purposePreset: 'turn_only', title: '仅本轮提问', fullText: text, rev: 1 }),
        { status: 201, headers: { 'content-type': 'application/json', 'X-Deletion-Watermark': '0' } },
      );
    }
    return new Response('{}', { headers: { 'content-type': 'application/json' } });
  });

  // Loading and read-failure classroom states fail closed.
  {
    await using loadView = scoped(await mountComponent(
      <AppShell
        route={`/classroom/${ROOM_A}`} active="/classroom" breadcrumb={['课堂']} settings={settings}
        chats={{ data: [], error: false, reload: vi.fn() }} materials={[]}
        onNavigate={vi.fn()} onOpenSettings={vi.fn()} onSavedMaterial={vi.fn()} running={false}
      >
        <ClassroomRoom id={ROOM_A} />
      </AppShell>,
    ));
    await act(async () => {
      openDeskLens('companion', { curiosity: true, title: '好奇心抽屉', prompt: '加载中拦截' });
    });
    await flushMicrotasks();
    expect(loadView.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
    await act(async () => {
      roomGate!.reject(new transport.ApiError(404, 'not found', 'not_found'));
      await Promise.resolve();
    });
    await flushMicrotasks(4);
    await act(async () => {
      openDeskLens('companion', { curiosity: true, title: '好奇心抽屉', prompt: '失败态拦截' });
    });
    await flushMicrotasks();
    expect(loadView.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
  }
  roomGate = null;

  for (const variant of [
    { status: 'active' as const, carePause: undefined, echo: ECHO_A },
    { status: 'finished' as const, carePause: true as const, echo: ECHO_A },
    { status: 'archived' as const, carePause: undefined, echo: null },
  ]) {
    currentRoom = {
      id: ROOM_A, rev: 1, topic: '边界课', minutes: 10, status: variant.status,
      ...(variant.carePause ? { carePause: true } : {}),
      sessionId: 's-act', steps: [], activeStepId: null, curiosityEcho: variant.echo,
    };
    await using view = scoped(await mountComponent(
      <AppShell
        route={`/classroom/${ROOM_A}`} active="/classroom" breadcrumb={['课堂']}
        settings={settings} chats={{ data: [], error: false, reload: vi.fn() }} materials={[]}
        onNavigate={vi.fn()} onOpenSettings={vi.fn()} onSavedMaterial={vi.fn()} running={false}
      >
        <ClassroomRoom id={ROOM_A} />
      </AppShell>,
    ));
    await vi.waitFor(() => expect(view.container.textContent).toContain('边界课'));
    expect(view.container.querySelector('.curiosity-echo')).toBeNull();
    await act(async () => {
      openDeskLens('companion', { curiosity: true, title: '好奇心抽屉', prompt: '越权打开' });
    });
    await flushMicrotasks();
    expect(view.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
  }

  // MAN-494 pre-send & post-send full-page handoff from archived classroom curiosity echo.
  currentRoom = {
    id: ROOM_A, rev: 1, topic: '结课交接', minutes: 10, status: 'archived',
    sessionId: 's-fin', steps: [], activeStepId: null, curiosityEcho: ECHO_A,
  };
  const navigated: string[] = [];
  function HandoffHarness() {
    const [route, setRoute] = useState(`/classroom/${ROOM_A}`);
    const [navSeq, setNavSeq] = useState(0);
    return (
      <AppShell
        route={route} navSeq={navSeq} active="/classroom" breadcrumb={['课堂']}
        settings={settings} chats={{ data: [], error: false, reload: vi.fn() }} materials={[]}
        onNavigate={href => { navigated.push(href); setRoute(href); setNavSeq(n => n + 1); }}
        onOpenSettings={vi.fn()} onSavedMaterial={vi.fn()} running={false}
      >
        {route.startsWith('/classroom/') ? <ClassroomRoom id={ROOM_A} /> : <div />}
      </AppShell>
    );
  }
  {
    await using view = scoped(await mountComponent(<HandoffHarness />));
    await vi.waitFor(() => expect(view.container.querySelector('.curiosity-echo button')).toBeTruthy());
    await clickElement(view.container.querySelector('.curiosity-echo button')!);
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushMicrotasks(6);
    const input = view.container.querySelector<HTMLTextAreaElement>('form[data-purpose-mode="turn_only"] textarea')!;
    await setInputValue(input, '带去完整页的补充');
    const fullBtn = [...view.container.querySelectorAll('.desk-lens-toolbar-actions button')]
      .find(b => b.textContent === '完整页')!;
    await clickElement(fullBtn);
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushMicrotasks(8);
    expect(view.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
    expect(view.container.querySelector('.chat-composer .companion-quote-chip')?.textContent).toContain('结课交接');
    expect(view.container.querySelector<HTMLTextAreaElement>('.chat-composer textarea')?.value).toBe('带去完整页的补充');
  }
  {
    await using sentView = scoped(await mountComponent(<HandoffHarness />));
    await vi.waitFor(() => expect(sentView.container.querySelector('.curiosity-echo button')).toBeTruthy());
    await clickElement(sentView.container.querySelector('.curiosity-echo button')!);
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushMicrotasks(6);
    const sentForm = sentView.container.querySelector<HTMLFormElement>('form[data-purpose-mode="turn_only"]')!;
    await setInputValue(sentForm.querySelector('textarea')!, '发完再进完整页');
    await clickElement(sentForm.querySelector('button[type="submit"]')!);
    await vi.waitFor(() => expect(sentView.container.textContent).toContain('回声已发送'));
    const postFullBtn = [...sentView.container.querySelectorAll('.desk-lens-toolbar-actions button')]
      .find(b => b.textContent === '完整页')!;
    await clickElement(postFullBtn);
    await flushMicrotasks(6);
    expect(navigated.at(-1)).toBe('/companion?session=s-curiosity');
    expect(sentView.container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
  }
});
