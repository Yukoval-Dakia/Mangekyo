// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import type { Session } from '../api.ts';
import { exploreCuriosity } from '../CuriosityEcho.tsx';
import { notifyAccessChange, recordNewSubmission } from '../deletion-watermark.ts';
import { purposeCapsuleLabel } from '../intake-purpose.ts';
import { saveBookmark } from '../offline/commute-bookmarks.ts';
import { TodayCommuteAudio } from '../today-v2/TodayCommuteAudio.tsx';
import type { CompanionCitationPayload } from './AppShell.tsx';
import * as deskEvents from './desk-lens-events.ts';
import { CompanionCorePane, CompanionLensSlot, UnifiedDeskLens } from './DeskLens.tsx';
import { settings, turn } from './__tests__/companion-fixtures.ts';

const MATERIAL = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
const RECORD_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA2';
const P1 = '第一段：先划定系统边界。';
const P2 = '第二段：检查非保守力是否做功。';
const MULTI = `${P1}\n\n${P2}`;
const CHATS = { data: [], error: false, reload: vi.fn() };
const LENS = { settings, chats: CHATS, onOpenCompanion: vi.fn(), onOpenSettings: vi.fn() };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'X-Deletion-Watermark': '0' },
});
const mockStream = () => vi.spyOn(transport, 'sessionEvents')
  .mockReturnValue(Object.assign(new EventTarget(), { close() {} }) as unknown as EventSource);

async function seedBookmark(id: string, title: string, spokenText: string) {
  recordNewSubmission(id);
  const commute = { segmentId: id, timeZone: 'Asia/Shanghai', at: '2026-12-20T08:00:00Z', basis: `b:${id}` };
  await saveBookmark({ requestId: id, deletionWatermark: '0', commute },
    { title, spokenText, savedAt: '08:00', persisted: 'queued' });
}

const clean = () => { localStorage.clear(); sessionStorage.clear(); deskEvents.clearPendingCompanionDraft(); };
beforeEach(() => { clean(); vi.stubGlobal('indexedDB', new IDBFactory()); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); clean(); });

it('MAN-414 通勤引用与默认草稿分离：四情形预览/载荷/pendingAnswer/气泡/历史一致且守住草稿与边界', async () => {
  mockStream();
  await seedBookmark('seg-multi', '能量守恒', MULTI);
  await seedBookmark('seg-empty', '空白摘录', '');
  const sent: Array<Record<string, unknown>> = [];
  const handoffs: Array<[string, string, string | undefined]> = [];
  let seq = 0;
  vi.spyOn(transport, 'api').mockImplementation(async (path, init) => {
    const body = (init?.body ?? {}) as Record<string, unknown>;
    if (path !== '/sessions') return {};
    sent.push(body);
    return {
      id: `s-${sent.length}`, caseId: 'companion', status: 'ready', currentTurnId: 't1',
      turns: [{ ...turn, answer: String(body.question ?? ''), message: '收到。' }],
    };
  });
  function Harness({ sessionKey = 0, x }: { sessionKey?: number; x?: CompanionCitationPayload & { seq: number } }) {
    const [cite, setCite] = useState<(CompanionCitationPayload & { seq: number }) | undefined>();
    return <>
      <TodayCommuteAudio timeZone="Asia/Shanghai" offline={false} generation="0"
        onCompanionHandoff={(title, text, topic) => {
          handoffs.push([title, text, topic]);
          setCite({ title, text, ...(topic ? { topic } : {}), seq: ++seq });
        }} />
      <CompanionLensSlot key={sessionKey} open route="/today" pageLabel="今天" {...LENS} pendingCitation={x ?? cite} />
    </>;
  }
  await using view = scoped(await mountComponent(<Harness />));
  const toggle = view.container.querySelector<HTMLButtonElement>('button[aria-expanded]');
  if (toggle) await clickElement(toggle);
  await vi.waitFor(() => expect(view.container.querySelectorAll('.tv2-commute-ask')).toHaveLength(2));
  const askBtn = (label: string) => [...view.container.querySelectorAll<HTMLButtonElement>('.tv2-commute-ask')]
    .find(b => b.textContent?.includes(label))!;
  const chip = () => view.container.querySelector('.companion-quote-chip');
  const input = () => view.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!;
  const submit = () => act(async () => view.container.querySelector('form')!.requestSubmit());
  const assertBubble = (root: ParentNode, wantText: string | null, excerpt: boolean) => {
    const b = root.querySelector('.companion-drawer-user, .learner-message')!;
    expect(b.textContent).toContain('引用 · 通勤标记 · ');
    expect(b.textContent).not.toMatch(/【引用学习项：|(^|\n)> /);
    expect([b.querySelector('blockquote')?.textContent ?? null, b.querySelector('p')?.textContent ?? null])
      .toEqual([excerpt ? MULTI : null, wantText]);
  };

  await clickElement(askBtn('能量守恒'));
  const defaultDraft = input().value;
  expect(handoffs[0]).toEqual(['通勤标记 · 能量守恒', MULTI, '能量守恒']);
  expect(defaultDraft).toContain('能量守恒');
  expect(chip()?.textContent).toContain(MULTI);
  expect(chip()?.textContent).not.toContain(defaultDraft);
  expect(chip()?.textContent).not.toMatch(/【引用学习项：|(^|\n)> /);
  expect([sent.length, localStorage.getItem('mangekyo:draft:drawer:new')]).toEqual([0, null]);

  const cases = [
    { mode: 'direct', label: '能量守恒', edit: undefined, wantText: defaultDraft, excerpt: true },
    { mode: 'replace', label: '能量守恒', edit: '先不出题，只讲受力分析', wantText: '先不出题，只讲受力分析', excerpt: true },
    { mode: 'clear', label: '能量守恒', edit: '', wantText: null, excerpt: true },
    { mode: 'multi-user', label: '能量守恒', edit: '追问一\n\n追问二', wantText: '追问一\n\n追问二', excerpt: true },
    { mode: 'empty-excerpt', label: '空白摘录', edit: '仅看易错前提', wantText: '仅看易错前提', excerpt: false },
  ] as const;
  for (const [i, c] of cases.entries()) {
    await view.rerender(<Harness sessionKey={i + 1} />);
    await clickElement(askBtn(c.label));
    if (c.edit !== undefined) await setInputValue(input(), c.edit);
    await submit();
    const payload = String(sent.at(-1)?.question ?? '');
    if (c.mode !== 'direct') expect(payload).not.toContain(defaultDraft);
    if (c.wantText) expect(payload).toContain(c.wantText);
    if (c.excerpt) expect([payload.includes(P1), payload.includes(P2)]).toEqual([true, true]);
    assertBubble(view.container, c.wantText, c.excerpt);
    const before = sent.length;
    const snapshots: readonly Session[] = [
      { id: `f-${i}`, caseId: 'companion', status: 'failed', failureKind: 'evidence', currentTurnId: 't1',
        pendingAnswer: payload, interruptedReply: '失效片段不应展示', turns: [] },
      { id: `r-${i}`, caseId: 'companion', status: 'ready', currentTurnId: 't1',
        turns: [{ ...turn, answer: payload, action: 'reply_unavailable', message: '旧回复已隐藏' }] },
    ];
    for (const initial of snapshots) {
      await using v = scoped(await mountComponent(
        <CompanionCorePane mode="page" active={false} settings={settings} initial={initial} />,
      ));
      assertBubble(v.container, c.wantText, c.excerpt);
      expect(v.container.textContent).not.toContain('失效片段不应展示');
    }
    expect(sent).toHaveLength(before);
  }
  const citeB = () => ({ title: '普通引用B', text: '正文B', seq: ++seq });
  for (const [k, switchToB, wantB] of [
    [50, () => clickElement(view.container.querySelector('.desk-lens-toolbar-actions button')!), '今天'],
    [51, () => view.rerender(<Harness sessionKey={51} x={citeB()} />), '正文B'],
  ] as const) {
    await view.rerender(<Harness sessionKey={k} />);
    await clickElement(askBtn('能量守恒'));
    await switchToB();
    expect([input().value, localStorage.getItem('mangekyo:draft:drawer:new')]).toEqual(['', null]);
    await submit();
    const q = String(sent.at(-1)?.question ?? '');
    expect([q.includes(wantB), q.includes(defaultDraft), q.includes('能量守恒')]).toEqual([true, false, false]);
  }
  await view.rerender(<Harness sessionKey={52} />);
  await clickElement(askBtn('能量守恒'));
  await setInputValue(input(), '我改过的追问');
  await view.rerender(<Harness sessionKey={52} x={citeB()} />);
  expect(input().value).toBe('我改过的追问');

  localStorage.setItem('mangekyo:draft:drawer:new', '未发送旧草稿');
  await view.rerender(<Harness sessionKey={99} />);
  await clickElement(askBtn('能量守恒'));
  expect(input().value).toBe('未发送旧草稿');
  const pickPurpose = async (p: 'turn_only' | 'save_only') => {
    await clickElement(view.container.querySelector('.purpose-capsule-trigger')!);
    const btn = [...view.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find(b => b.textContent?.includes(purposeCapsuleLabel(p)))!;
    await clickElement(btn);
  };
  await pickPurpose('turn_only');
  expect(chip()).toBeNull();
  await pickPurpose('save_only');
  await submit();
  expect(String(sent.at(-1)?.question)).toContain('未发送旧草稿');
  expect(String(sent.at(-1)?.question)).not.toContain(defaultDraft);

  await using ord = scoped(await mountComponent(
    <CompanionLensSlot open route="/materials" pageLabel="材料" {...LENS}
      pendingCitation={{ title: '普通例题', text: MULTI, seq: 1 }} />,
  ));
  const ordInput = ord.container.querySelector<HTMLTextAreaElement>('textarea')!;
  expect([ordInput.value, ord.container.querySelector('.companion-quote-chip')?.textContent?.includes(P2)])
    .toEqual(['', true]);
  await setInputValue(ordInput, '普通追问');
  await clickElement(ord.container.querySelector('[aria-label="移除引用"]')!);
  expect([ord.container.querySelector('.companion-quote-chip'), ordInput.value]).toEqual([null, '普通追问']);
});

it.each([
  { viewport: 'desktop', desktop: true, workTitle: undefined },
  { viewport: 'desktop', desktop: true, workTitle: 'Script-B' },
  { viewport: 'mobile', desktop: false, workTitle: undefined },
  { viewport: 'mobile', desktop: false, workTitle: 'Script-B' },
])('MAN-492 $viewport (题名=$workTitle) 好奇心首轮移除引用保护未发补充并严守仅本轮隔离', async ({ desktop, workTitle }) => {
  vi.stubGlobal('matchMedia', vi.fn((q: string) => ({
    matches: desktop && q.includes('min-width'), media: q, onchange: null, dispatchEvent: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
  })));
  mockStream();
  const fetchLog: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal('fetch', vi.fn(async (req: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
    fetchLog.push({ url, ...(init ? { init } : {}) });
    if (url.endsWith('/api/lifecycle')) return json({ watermark: '0', tombstones: [] });
    if (url.endsWith('/api/intake')) {
      const fullText = await ((init?.body as FormData).get('file') as File).text();
      return json({ id: MATERIAL, title: '仅本轮提问', purposePreset: 'turn_only', fullText }, 201);
    }
    if (url.endsWith('/api/sessions')) {
      const q = (JSON.parse(String(init?.body ?? '{}')) as { question?: string }).question;
      return json({ id: 's-492', caseId: 'companion', status: 'ready', currentTurnId: 't1', turnOnly: true,
        turns: [{ ...turn, answer: q, message: '收到仅本轮。' }] });
    }
    return json({ id: RECORD_ID, rev: 3, title: '隐私记录甲', kind: 'page', teaching: true });
  }));
  localStorage.setItem('mangekyo:draft:drawer:new', '普通侧栏既有草稿');
  const noop = vi.fn();
  const lens = (open: boolean, route = `/materials/records/${RECORD_ID}`) => (
    <UnifiedDeskLens open={open} slot="companion" onSlotChange={noop} onClose={noop} route={route} pageLabel="记录"
      settings={settings} chats={CHATS} onNavigate={noop} onOpenSettings={noop}
      onNavigateOriginal={noop} onReturnNavigate={noop} onAskFromBacktrace={noop} />
  );
  await using view = scoped(await mountComponent(lens(true)));
  const input = () => view.container.querySelector<HTMLTextAreaElement>('.companion-drawer-composer textarea')!;
  const removeBtn = () => view.container.querySelector<HTMLButtonElement>('[aria-label="移除引用"]')!;

  await act(() => exploreCuriosity({ topic: '合成灵感甲', excerpt: '细节乙' }, workTitle));
  await setInputValue(input(), '   ');
  await clickElement(removeBtn());
  expect([view.container.querySelector('.companion-quote-chip'), input().value]).toEqual([null, '普通侧栏既有草稿']);
  expect(fetchLog.some(c => c.init?.method === 'POST')).toBe(false);

  await act(() => exploreCuriosity({ topic: '合成灵感甲', excerpt: '细节乙' }, workTitle));
  await setInputValue(input(), '私密补充492');
  await clickElement(removeBtn());
  expect([
    view.container.querySelector('.companion-quote-chip'), input().value,
    view.container.querySelector('form')?.getAttribute('data-purpose-mode'),
    view.container.querySelector('.drawer-focus-dot--bound'), localStorage.getItem('mangekyo:draft:drawer:new'),
  ]).toEqual([null, '私密补充492', 'turn_only', null, '普通侧栏既有草稿']);
  expect(view.container.textContent).not.toMatch(/合成灵感甲|细节乙|Script-B|隐私记录甲|聚焦：/);
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain('私密补充492');
  expect(fetchLog.some(c => c.init?.method === 'POST')).toBe(false);

  await act(async () => view.container.querySelector('form')!.requestSubmit());
  await flushMicrotasks(8);
  const fd = fetchLog.find(c => c.url.endsWith('/api/intake'))!.init!.body as FormData;
  expect([fd.get('purposePreset'), await (fd.get('file') as File).text()]).toEqual(['turn_only', '私密补充492']);
  const post = JSON.parse(String(fetchLog.find(c => c.url.endsWith('/api/sessions'))!.init!.body));
  expect([post.question, post.mcpGrants, post.attachment?.exploration, post.currentObject])
    .toEqual(['私密补充492', [], undefined, undefined]);
  expect(JSON.stringify(post)).not.toMatch(/合成灵感甲|细节乙|Script-B|隐私记录甲/);
  expect(localStorage.getItem('mangekyo:draft:drawer:new')).toBe('普通侧栏既有草稿');

  for (const [topic, draft, leave] of [
    ['灵感丙', '关闭即清空492', async () => { await view.rerender(lens(false)); await view.rerender(lens(true)); }],
    ['灵感丁', '放弃即清空492', () => clickElement(view.container.querySelector('.field-help button')!)],
    ['灵感戊', '换页即清空492', () => view.rerender(lens(true, '/today'))],
  ] as const) {
    await act(() => exploreCuriosity({ topic, excerpt: '细节' }, workTitle));
    await setInputValue(input(), draft);
    await clickElement(removeBtn());
    expect(input().value).toBe(draft);
    await leave();
    expect(view.container.textContent).not.toMatch(new RegExp(`${draft}|${topic}`));
    expect(input().value).toBe('普通侧栏既有草稿');
  }
  localStorage.removeItem('mangekyo:draft:drawer:new');
  const triggers = [
    () => window.dispatchEvent(new Event(transport.AUTH_REQUIRED_EVENT)),
    () => window.dispatchEvent(new Event(transport.AUTH_RESTORED_EVENT)),
    () => {
      localStorage.setItem('mangekyo:lifecycle-watermark', '2');
      window.dispatchEvent(new Event('mangekyo:lifecycle-watermark'));
    },
    notifyAccessChange,
  ];
  for (const fire of triggers) {
    await act(() => exploreCuriosity({ topic: '灵感己', excerpt: '细节' }, workTitle));
    await setInputValue(input(), '清零492');
    await clickElement(removeBtn());
    deskEvents.setPendingCompanionDraft({ title: '待清', draft: '清零492' });
    await act(async () => fire());
    const send = view.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect([input().value, send.disabled, deskEvents.consumePendingCompanionDraft(),
      view.container.textContent?.includes('清零492')]).toEqual(['', true, null, false]);
  }
  await view.unmount();
  for (const fire of triggers) {
    deskEvents.setPendingCompanionDraft({ title: '未挂载', draft: '待清' });
    fire();
    expect(deskEvents.consumePendingCompanionDraft()).toBeNull();
  }
});
