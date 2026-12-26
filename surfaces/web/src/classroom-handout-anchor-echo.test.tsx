// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clickElement, flushMicrotasks, mountComponent, pressKey, scoped, setInputValue,
} from './__tests__/dom-harness.ts';
import * as transport from './api.ts';
import type { Classroom, HandoutBlock } from './classroom-contract.ts';
import { ClassroomRoom } from './classroom.tsx';
import { classroom, handoutPane, shortQuestion } from './__tests__/classroom';
import { json, mockFetch } from './__tests__/http';
import { makeEcho } from './__tests__/studio';
import { mockSessionStream } from './shell/__tests__/session-stream';
import { CuriosityEcho, type Echo } from './CuriosityEcho.tsx';
import {
  AppShell, citeToCompanionDrawer, openReferenceWorkslot,
} from './shell/AppShell.tsx';
import {
  classroomRoomIdentity, clearPendingCompanionBacktrace, clearPendingScratchAsk,
  consumePendingCompanionBacktrace, consumePendingScratchAsk, openDeskLens,
  setClassroomCuriosityAllowed, type ScratchAskPayload,
} from './shell/desk-lens-events.ts';
import { settings, stubViewport, turn, turnOnlyReceipt } from './shell/__tests__/companion-fixtures.ts';
import { DignityPivotBar } from './workbook-v2/DignityPivotBar.tsx';
import { InhibitionAnchorCard } from './workbook-v2/InhibitionAnchorCard.tsx';
import type { FaultPatternWire } from './workbook-v2/api.ts';

const ROOM_A = '01KFS4AAA0000000000000000A';
const ROOM_B = '01KFS4AAA0000000000000000B';
const CONCEPT_ID = '01KFS4AAA0000000000000000C';
const ECHO_A = {
  ...makeEcho('note-a', '为什么斜面角度越大摩擦越小', 1, '之前留过一个相关问题'),
  excerpt: '想顺着受力分解再想一步',
};
const ECHO_B = makeEcho('note-b', '为什么指数增长会超过多项式', 1, '另一节的旧日回声');

beforeEach(() => { mockFetch(() => json({})); });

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
  const room = classroom(ROOM_A, 's1', '区间最值', {
    handout: { version: 2, rev: 1, blocks: [{
      id: 'b1', kind: 'explanation', title: '例题', status: 'presented', markdown: '正文', conceptId: CONCEPT_ID,
    }] },
  });
  let returned: FaultPatternWire[] = [basePattern];
  vi.spyOn(transport, 'api').mockImplementation(async url =>
    String(url).includes('/fault-patterns') ? { patterns: returned, quietMode: true } : {},
  );
  const mountPane = async (current: Classroom) => scoped(await mountComponent(handoutPane(current)));
  await using view = await mountPane(room);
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
  await using emptyView = await mountPane({ ...room, id: ROOM_B, sessionId: 's2' });
  await flushMicrotasks(6);
  expect(emptyView.container.querySelector('.classroom-block-anchor')).toBeNull();

  stubViewport(true);
  const legacyPattern: FaultPatternWire = {
    ...basePattern,
    anchor: {
      lureCue: '区间最值', holdOldIntuition: '最后核对…', tenSecondCheck: '',
      formatted: '[区间最值] → [最后核对…] → [先核对正负号]',
    },
  };
  for (const [pattern, compact, expected] of [
    [basePattern, false, basePattern.anchor.formatted],
    [legacyPattern, true, '先核对正负号'],
  ] as const) {
    await using card = scoped(await mountComponent(<InhibitionAnchorCard pattern={pattern} compact={compact} />));
    expect(card.container.querySelector('.wbv2-inhibition-text')?.textContent).toBe(expected);
    expect(card.container.textContent).not.toMatch(/抑制锚|→|…/);
  }
});

it('MAN-671 待学跳过按回执反馈、409/断网不假成功保草稿，已呈现导航不写入且末题隐藏', async () => {
  const scrollSpy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
  const qUnpresented = shortQuestion('q1', '待学题', '求速度');
  const qPresented = shortQuestion('q2', '已呈现题', '求位移', 'iq2', 'presented');
  const qFinal = shortQuestion('q3', '末题', '求加速度', 'iq3', 'presented');
  const qSkipped = shortQuestion('q4', '已跳题', '略', 'iq4', 'skipped');
  const makeRoom = (blocks: HandoutBlock[], rev = 1) => classroom(ROOM_A, 's-671', '运动学', {
    rev, handout: { version: 2, rev, blocks },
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
        {handoutPane(room, { onFocusBlock: onFocus, onRoomUpdated: setRoom, archiving })}
      </>
    );
  }

  await using view = scoped(await mountComponent(<Harness />));
  const blockEl = (id: string) => view.container.querySelector<HTMLElement>(`#handout-block-${id}`)!;
  const findPivotBtn = (id: string, label: string) =>
    [...blockEl(id).querySelectorAll<HTMLButtonElement>('.wbv2-pivot-row button')]
      .find(b => b.textContent?.includes(label));

  const finalBtns = [...blockEl('q3').querySelectorAll('.wbv2-pivot-row button')].map(b => b.textContent);
  expect(blockEl('q3').getAttribute('data-status')).toBe('presented');
  expect(finalBtns.join('')).not.toMatch(/跳过|下一段/);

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

  const footerSkip = () => [...blockEl('q1').querySelectorAll<HTMLButtonElement>('footer button')]
    .find(b => b.textContent === '跳过此块')!;
  await clickElement(view.container.querySelector('[data-archiving]')!);
  expect(findPivotBtn('q1', '先跳过')!.disabled).toBe(true);
  expect(footerSkip().disabled).toBe(true);
  await clickElement(findPivotBtn('q1', '先跳过')!);
  await clickElement(footerSkip());
  expect(writeCalls).toEqual([]);
  await clickElement(view.container.querySelector('[data-archiving]')!);

  const textarea = blockEl('q1').querySelector<HTMLTextAreaElement>('textarea')!;
  await setInputValue(textarea, '未提交草稿 v=at');
  const failures = [new transport.ApiError(409, '课堂已更新，请刷新。', 'version_conflict'),
    new TypeError('Failed to fetch')];
  for (const [index, error] of failures.entries()) {
    patchGate = Promise.withResolvers();
    const skipBtn = findPivotBtn('q1', '先跳过')!;
    await clickElement(skipBtn);
    expect(skipBtn.disabled).toBe(true);
    expect(blockEl('q1').querySelector('.wbv2-pivot-note')).toBeNull();
    await clickElement(skipBtn);
    expect(writeCalls).toHaveLength(index + 1);
    await act(async () => { patchGate.reject(error); });
    await flushMicrotasks();
    const alert = view.container.querySelector('[role="alert"]');
    expect(alert).toBeTruthy();
    if (error instanceof transport.ApiError) expect(alert?.textContent).toContain('课堂已更新');
    expect(blockEl('q1').querySelector('.wbv2-pivot-note')).toBeNull();
    expect(blockEl('q1').querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('未提交草稿 v=at');
  }

  patchGate = Promise.withResolvers();
  await clickElement(findPivotBtn('q1', '先跳过')!);
  const skippedRoom = makeRoom([{ ...qUnpresented, status: 'skipped' }, qPresented, qFinal, qSkipped], 2);
  await act(async () => {
    patchGate.resolve({ ...skippedRoom, changedBlockIds: ['q1'] });
    await Promise.resolve();
  });
  await flushMicrotasks();
  expect(writeCalls).toHaveLength(failures.length + 1);
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
  expect(blockEl('q1').getAttribute('data-status')).toBe('skipped');
  expect(blockEl('q1').querySelector('[role="status"]')?.textContent).toContain('已跳过');

});

it('MAN-671 练习册同步跳过只回调一次且显示状态', async () => {
  const wbDefer = vi.fn();
  await using wb = scoped(await mountComponent(
    <DignityPivotBar context="workbook" itemId="w1" title="第 1 题" onDefer={wbDefer} />,
  ));
  const wbSkip = [...wb.container.querySelectorAll('button')].find(b => b.textContent === '先跳过')!;
  await clickElement(wbSkip);
  expect(wbDefer).toHaveBeenCalledTimes(1);
  expect(wb.container.querySelector('.wbv2-pivot-note[role="status"]')).toBeTruthy();
});

function mockEcho(
  lookup: (id: string) => Classroom | Promise<Classroom> | undefined, sessionId: string, message: string,
) {
  mockSessionStream();
  const postCalls: Array<{ url: string; body: unknown }> = [];
  vi.spyOn(transport, 'api').mockImplementation(async (path, init) => {
    if (init?.method === 'POST') postCalls.push({ url: path, body: init.body });
    if (path.startsWith('/classrooms/')) return lookup(path.slice('/classrooms/'.length)) ?? {};
    if (path.startsWith('/sessions/')) return { id: sessionId, caseId: 'companion', status: 'ready', turns: [] };
    if (path === '/sessions') return {
      id: 's-curiosity', caseId: 'companion', status: 'ready', currentTurnId: 't1', turns: [{ ...turn, message }],
    };
    return {};
  });
  mockFetch((url, init) => {
    if (init?.method === 'POST') postCalls.push({ url, body: init.body });
    if (url.endsWith('/api/intake')) return turnOnlyReceipt(CONCEPT_ID, init);
    if (url.endsWith('/api/lifecycle')) return json({ watermark: '0', tombstones: [] }, 200, {
      'X-Deletion-Watermark': '0',
    });
    return json({});
  });
  return postCalls;
}

async function expectBlocked(container: HTMLElement, prompt: string) {
  await act(async () => { openDeskLens('companion', { curiosity: true, title: '好奇心抽屉', prompt }); });
  await flushMicrotasks();
  expect(container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
}

const roomRoute = `/classroom/${ROOM_A}`;
const roomData = (id: string, topic: string, status: Classroom['status'], curiosityEcho: Echo | null) =>
  classroom(id, `sess-${id}`, topic, { status, curiosityEcho });

async function mountShell(initialRoute = roomRoute, includeHistory = false) {
  const data = includeHistory ? [{ id: 'old-chat', title: '历史对话', caseId: 'companion' }] : [];
  const chats = { data, error: false, reload: vi.fn() };
  const navigated: string[] = [];
  let go: (href: string) => void;
  function Shell() {
    const [route, setRoute] = useState(initialRoute);
    const [navSeq, setNavSeq] = useState(0);
    go = href => {
      navigated.push(href);
      setRoute(href);
      setNavSeq(n => n + 1);
    };
    const id = [ROOM_A, ROOM_B].find(key => route === `/classroom/${key}` || route === `/classroom/session?id=${key}`);
    const textbook = route.startsWith('/textbooks/');
    return (
      <AppShell route={route} active={textbook ? '/materials' : '/classroom'} navSeq={navSeq}
        breadcrumb={['课堂']} settings={settings} chats={chats} materials={[]}
        onNavigate={go} onOpenSettings={vi.fn()} onSavedMaterial={vi.fn()} running={false}>
        {id ? <ClassroomRoom id={id} /> : textbook ? <CuriosityEcho echo={ECHO_B} context="活教材" /> : <div />}
      </AppShell>
    );
  }
  const view = scoped(await mountComponent(<Shell />));
  const drawer = () => view.container.querySelector('.product-shell')!.getAttribute('data-drawer');
  const navigate = async (target: string) => {
    await act(() => go(target));
    await flushMicrotasks(6);
    expect(drawer(), target).toBe('none');
  };
  const openEcho = async (title: string) => {
    const button = () => view.container.querySelector('.curiosity-echo button');
    await vi.waitFor(() => expect(button()).toBeTruthy());
    await clickElement(button()!);
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushMicrotasks(8);
    expect(drawer()).toBe('companion');
    expect(view.container.querySelector('aside.desk-lens-sheet')?.textContent).toContain(title);
  };
  return { ...view, navigate, drawer, openEcho, navigated };
}

it.each([
  { status: 'finished' as const, desktop: true, entry: 'id' as const },
  { status: 'archived' as const, desktop: false, entry: 'session' as const },
])('MAN-498 真实 AppShell 路由 $status / desktop=$desktop / $entry 点击回声保栏、仅本轮隔离且换课清零', async ({
  status, desktop, entry,
}) => {
  stubViewport(desktop);
  const roomUrl = (id: string) => (entry === 'id' ? `/classroom/${id}` : `/classroom/session?id=${id}`);
  const rooms: Record<string, Classroom> = {
    [ROOM_A]: roomData(ROOM_A, '力学复盘', status, ECHO_A),
    [ROOM_B]: roomData(ROOM_B, '函数对比', 'finished', ECHO_B),
  };
  const postCalls = mockEcho(id => rooms[id], 'sess', '回声专用答复');

  await using view = await mountShell(roomUrl(ROOM_A), true);
  const { drawer, openEcho, navigate } = view;
  const sheet = () => view.container.querySelector<HTMLElement>('aside.desk-lens-sheet');
  expect(view.container.querySelector('.drawer-switch')).toBeNull();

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
  expect(drawer()).toBe('none');
  expect(consumePendingScratchAsk()).toBeNull();
  expect(consumePendingCompanionBacktrace()).toBeNull();

  await openEcho('力学复盘');
  expect(sheet()?.getAttribute('data-open')).toBe('true');
  expect(sheet()?.getAttribute('role')).toBe(desktop ? 'complementary' : 'dialog');
  expect(sheet()?.getAttribute('data-docked')).toBe(desktop ? 'true' : null);
  expect(sheet()?.textContent).toContain(ECHO_A.topic);
  expect(sheet()?.querySelector('.pen-scratch-thumb')).toBeNull();
  expect(postCalls).toHaveLength(0);

  const composer = () => sheet()!.querySelector<HTMLTextAreaElement>('form[data-purpose-mode="turn_only"] textarea')!;
  await setInputValue(composer(), '补充问一下倾角临界值');
  expect(composer().value).toBe('补充问一下倾角临界值');

  await pressKey(window, 'Escape');
  await flushMicrotasks();
  expect(drawer()).toBe('none');
  await openEcho('力学复盘');
  expect(composer().value).toBe('');

  await setInputValue(composer(), '确认发送补充');
  await clickElement(composer().form!.querySelector('button[type="submit"]')!);
  await vi.waitFor(() => expect(postCalls.map(c => c.url)).toEqual(['/api/intake', '/sessions']));
  const fd = postCalls[0]!.body as FormData;
  expect(fd.get('purposePreset')).toBe('turn_only');
  expect(await (fd.get('file') as File).text()).toMatch(/力学复盘[\s\S]*斜面角度[\s\S]*确认发送补充/);
  expect(JSON.stringify(postCalls[1]!.body)).not.toMatch(/函数对比|currentObject|old-chat/);
  await vi.waitFor(() => expect(sheet()?.textContent).toContain('回声专用答复'));

  await navigate('/today');
  await clickElement(view.container.querySelector('.drawer-switch')!);
  await flushMicrotasks(6);
  expect(drawer()).toBe('companion');
  expect(sheet()?.textContent).not.toContain('回声专用答复');
  expect(sheet()?.querySelector('form[data-purpose-mode="turn_only"]')).toBeNull();
  await pressKey(window, 'Escape');
  await flushMicrotasks();

  await navigate(roomUrl(ROOM_B));
  await vi.waitFor(() => expect(view.container.textContent).toContain('函数对比'));
  await openEcho('函数对比');
  expect(sheet()?.textContent).not.toContain('力学复盘');
  expect(sheet()?.textContent).not.toContain(ECHO_A.topic);

  await navigate('/classroom');
  await navigate(roomUrl(ROOM_B));

  await act(async () => { openReferenceWorkslot({ id: CONCEPT_ID, title: '参考资料' }); });
  await flushMicrotasks();
  expect(drawer()).toBe('reference');
  await act(async () => { openDeskLens('backtrace', { title: '来源对照', summary: '对照' }); });
  await flushMicrotasks();
  expect(drawer()).toBe('backtrace');
  const companionTab = [...view.container.querySelectorAll<HTMLButtonElement>('.desk-lens-tab')]
    .find(tab => tab.textContent === '同伴')!;
  await clickElement(companionTab);
  await flushMicrotasks();
  expect(drawer()).toBe('none');

  await navigate('/today');
  await act(async () => { openDeskLens('companion', { title: '今日问题', prompt: '无关旧问题' }); });
  await flushMicrotasks();
  expect(drawer()).toBe('companion');
  await navigate(roomUrl(ROOM_A));

  await navigate(roomRoute + '/print');
  await expectBlocked(view.container, '打印页测试');

  await navigate('/textbooks/page');
  await openEcho('活教材');
});

it('MAN-498 活动课、照护暂停和无回声不展示回声且禁止打开，完整页按 MAN-494 交接', async () => {
  stubViewport(true);
  expect(classroomRoomIdentity(`/classroom/session#frag?id=${ROOM_A}`)).toEqual({
    roomKey: 'session:', isPrint: false,
  });
  expect(classroomRoomIdentity(`/classroom/session?q=a?b&id=${ROOM_A}#top`)).toEqual({
    roomKey: ROOM_A, isPrint: false,
  });
  expect(classroomRoomIdentity('/classroom#frag?session=legacy-1')).toBeNull();

  for (const route of ['/classroom/session', roomRoute + '/unknown', '/classroom?session=legacy-1']) {
    await using view = await mountShell(route);
    await expectBlocked(view.container, '未注册拦截');
  }

  let currentRoom = classroom(ROOM_A, 's-act', '活动课', { curiosityEcho: ECHO_A });
  let roomGate: PromiseWithResolvers<Classroom> | null = Promise.withResolvers<Classroom>();
  mockEcho(id => id === ROOM_A ? roomGate?.promise ?? currentRoom : undefined, 's-act', '回声已发送');

  {
    await using loadView = await mountShell();
    await expectBlocked(loadView.container, '加载中拦截');
    await act(async () => {
      roomGate!.reject(new transport.ApiError(404, 'not found', 'not_found'));
      await Promise.resolve();
    });
    await flushMicrotasks(4);
    await expectBlocked(loadView.container, '失败态拦截');
  }
  roomGate = null;

  for (const fields of [
    { status: 'active', curiosityEcho: ECHO_A },
    { status: 'finished', carePause: true, curiosityEcho: ECHO_A },
    { status: 'archived', curiosityEcho: null },
  ] as const) {
    currentRoom = classroom(ROOM_A, 's-act', '边界课', fields);
    await using view = await mountShell();
    await vi.waitFor(() => expect(view.container.textContent).toContain('边界课'));
    expect(view.container.querySelector('.curiosity-echo')).toBeNull();
    await expectBlocked(view.container, '越权打开');
  }

  currentRoom = classroom(ROOM_A, 's-fin', '结课交接', { status: 'archived', curiosityEcho: ECHO_A });
  for (const sendFirst of [false, true]) {
    await using view = await mountShell();
    const { container, navigated } = view;
    await view.openEcho('结课交接');
    const form = container.querySelector<HTMLFormElement>('form[data-purpose-mode="turn_only"]')!;
    const draft = sendFirst ? '发完再进完整页' : '带去完整页的补充';
    await setInputValue(form.querySelector('textarea')!, draft);
    if (sendFirst) {
      await clickElement(form.querySelector('button[type="submit"]')!);
      await vi.waitFor(() => expect(container.textContent).toContain('回声已发送'));
    }
    const fullBtn = [...container.querySelectorAll('.desk-lens-toolbar-actions button')]
      .find(b => b.textContent === '完整页')!;
    await clickElement(fullBtn);
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushMicrotasks(8);
    expect(container.querySelector('.product-shell')?.getAttribute('data-drawer')).toBe('none');
    if (sendFirst) expect(navigated.at(-1)).toBe('/companion?session=s-curiosity');
    else {
      expect(container.querySelector('.chat-composer .companion-quote-chip')?.textContent).toContain('结课交接');
      expect(container.querySelector<HTMLTextAreaElement>('.chat-composer textarea')?.value).toBe(draft);
    }
  }
});
