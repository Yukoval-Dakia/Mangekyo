// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from './__tests__/dom-harness';
import type { Session, Settings } from './api';
import { ClassroomRoom } from './classroom';
import { CuriosityEcho, SaveCuriosity, type Echo } from './CuriosityEcho';
import { SelectionAskBar } from './ui/DeepWorkKit';
import { CompanionCorePane, UnifiedDeskLens } from './shell/DeskLens';
import { clearPendingCompanionBacktrace, consumePendingCompanionBacktrace } from './shell/desk-lens-events';
import { StudioCritiqueSurface } from './studio-critique/StudioCritiqueSurface';
import { TextbookWorkspace } from './textbook/TextbookWorkspace';

const echo: Echo = {
  sourceKind: 'open_question', purpose: ['curiosity'], noteId: 'old', topic: '为什么复数乘法能旋转向量？',
  prompt: '旧日回声 · 21 天前你随手记过「为什么复数乘法能旋转向量？」\n今天这一节，或许能拼上当时缺的那一块。', rev: 4,
};
const title = '向量旋转';
const button = (el: Element, label: string) => [...el.querySelectorAll('button')].find(b => b.textContent === label)!;
const questions = '/api/me/open-questions';
const save = '先放进好奇心抽屉';
const book = <TextbookWorkspace pages={[{ id: 'book', title }]} />;
const text = '为什么角度会相加？';
const page = {
  id: 'book', title, rev: 1, kind: 'textbook', purpose: ['storage'], curiosityEcho: echo,
  blocks: [{ id: 'section', parentId: null, body: { kind: 'text', text } }],
};
const lesson = {
  id: 'room', rev: 1, topic: title, sessionId: 'session', minutes: 20, status: 'archived', steps: [],
  handout: { version: 2, rev: 1, blocks: [{ id: 'block', title, kind: 'explanation', markdown: '讲义', status: 'presented' }] },
  curiosityEcho: echo,
};

function setup(withProject = true) {
  const posts: [string, unknown][] = [];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push([url, JSON.parse(String(init.body))]);
    if (url.endsWith('/textbooks/book')) return Response.json(page);
    if (url.endsWith('/classrooms/room')) return Response.json(lesson);
    if (url.endsWith('/textbooks')) return Response.json({ pages: [], legacyNotes: [{ title: '微积分基本定理' }] });
    if (url.endsWith('/studio-critique/projects')) {
      if (!withProject) return Response.json({ projects: [] });
      return Response.json({ projects: [{ title, id: 'p', stage: 'brief', brief: { goal: '几何' }, drafts: [], summaryMarkdown: '简报' }] });
    }
    if (url.includes('/curiosity/wilderness?')) return Response.json({ notes: [{ id: 'old', topic: echo.topic }], echo });
    return Response.json({ proposals: [], notes: [], questions: [], patterns: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  return { posts, fetcher };
}

afterEach(() => {
  clearPendingCompanionBacktrace();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['教材', '结课'])('%s 只展示一条两行回声，话题随同伴打开，归档使用原修订', async surface => {
  const { posts } = setup();
  const view = await mountComponent(surface === '教材' ? book : <ClassroomRoom id="room" />);
  try {
    const root = view.container;
    expect(root.querySelectorAll('.curiosity-echo')).toHaveLength(1);
    const card = root.querySelector('.curiosity-echo')!;
    expect(card.querySelector('span')?.textContent).toBe(echo.prompt);
    expect(card.querySelectorAll('button')).toHaveLength(2);
    expect(card.querySelector('form,input,textarea,dialog,[class*=badge]')).toBeNull();
    expect(card.textContent).not.toMatch(/打卡|DDL|限时|必做/);
    await clickElement(button(card, '借这节聊两句'));
    expect(consumePendingCompanionBacktrace()).toMatchObject({ title, prompt: echo.topic, curiosity: true });
    expect(posts).toEqual([]);
    await clickElement(button(card, '这个问题我想通了'));
    expect(posts).toEqual([[questions, { action: 'archive', id: 'old', expectedRev: 4 }]]);
    expect(root.querySelector('.curiosity-echo')).toBeNull();
  } finally { await view.unmount(); }
});

it('先留着只写冷却，旧摘录不可归档', async () => {
  const { posts } = setup();
  const view = await mountComponent(<CuriosityEcho echo={{ ...echo, sourceKind: 'legacy_note' }} context={title} />);
  try {
    await clickElement(button(view.container, '借这节聊两句'));
    expect(button(view.container, '这个问题我想通了')).toBeUndefined();
    await clickElement(button(view.container, '先留着'));
    expect(posts).toEqual([['/api/curiosity/echo/dismiss', {}]]);
    expect(view.container.textContent).toBe('');
  } finally { await view.unmount(); }
});

it('活教材划选与普通同伴回复都能直接收存问题', async () => {
  const { posts } = setup();
  const view = await mountComponent(book);
  try {
    const node = view.container.querySelector('#tb-section p')!;
    await act(async () => {
      const range = document.createRange();
      range.selectNodeContents(node);
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await clickElement(button(view.container, save));
    expect(posts).toEqual([[questions, { action: 'add', question: text, purpose: 'curiosity' }]]);
    await act(async () => { window.getSelection()?.removeAllRanges(); });
    const initial = {
      id: 'chat', caseId: 'companion', currentTurnId: 'turn', status: 'ready',
      turns: [{
        turnId: 'turn', reads: [], writes: [], rationale: '', action: 'companion_reply', message: '我们看看平面。', answer: echo.topic,
      }],
    } as unknown as Session;
    await view.rerender(<CompanionCorePane mode="page" active={false} settings={undefined} initial={initial} />);
    await clickElement(button(view.container, save));
    expect(posts.at(-1)).toEqual([questions, { action: 'add', question: echo.topic, purpose: 'curiosity' }]);
  } finally { await view.unmount(); }
});

it.each([true, false])('随手灵感传项目或笔记关键词，不重复列出同一问题，项目存在 %s', async withProject => {
  const { fetcher } = setup(withProject);
  const view = await mountComponent(<StudioCritiqueSurface />);
  try {
    const url = fetcher.mock.calls.find(([url]) => url.includes('/curiosity/wilderness'))![0];
    expect(new URL(url, location.href).searchParams.get('keywords')).toBe(withProject ? title + ',几何' : '微积分基本定理');
    await clickElement(button(view.container, '随手灵感'));
    expect(view.container.querySelectorAll('article.sc-note')).toHaveLength(1);
    expect(view.container.querySelector('.curiosity-echo')).not.toBeNull();
    await clickElement(button(view.container, '借这节聊两句'));
    await clickElement(button(view.container, '这个问题我想通了'));
    expect(view.container.querySelector('article.sc-note')).toBeNull();
  } finally { await view.unmount(); }
});

it('统一透镜使用已绑定的仅本轮材料，隔离工具、教学追问与后台理解', async () => {
  const accountRevision = '00000000-0000-4000-8000-000000000001';
  const route = { protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', reasoningEffort: 'low', accountRevision };
  const settings = { ...route, activeProviderId: 'p', providers: [{ ...route, id: 'p', label: '本机', hasKey: true }] } as Settings;
  const posts: Record<string, unknown>[] = [];
  const uploads: FormData[] = [];
  const headers = { 'X-Deletion-Watermark': '0' };
  vi.stubGlobal('EventSource', class { addEventListener() {} removeEventListener() {} close() {} });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/lifecycle')) return Response.json({ watermark: '0', tombstones: [] }, { headers });
    if (url.endsWith('/intake')) {
      const form = init?.body as FormData;
      uploads.push(form);
      return Response.json({
        id: '01ARZ3NDEKTSV4RRFFQ69G5FAW', title: '仅本轮提问', purposePreset: form.get('purposePreset'),
        fullText: await (form.get('file') as File).text(),
      }, { headers });
    }
    if (url.endsWith('/sessions')) posts.push(JSON.parse(String(init?.body)));
    return Response.json({ id: 'chat', caseId: 'companion', status: 'pending', turns: [], privacyProfile: 'turn_only' });
  });
  const noop = () => {};
  const view = await mountComponent(<>
    <CuriosityEcho echo={echo} context={title} />
    <UnifiedDeskLens open slot="companion" onSlotChange={noop} onClose={noop} route="/textbooks/page" pageLabel={title}
      settings={settings} chats={{ data: [], error: false, reload: noop }} onNavigate={noop} onOpenSettings={noop}
      onNavigateOriginal={noop} onReturnNavigate={noop} onAskFromBacktrace={noop} />
  </>);
  try {
    await clickElement(button(view.container, '借这节聊两句'));
    expect(view.container.querySelector('form')?.getAttribute('data-purpose-mode')).toBe('turn_only');
    expect(uploads).toHaveLength(0);
    await clickElement(view.container.querySelector('button[type="submit"]')!);
    await flushMicrotasks(12);
    expect(uploads[0]?.get('purposePreset')).toBe('turn_only');
    expect(posts[0]).toMatchObject({ question: expect.stringContaining(title), mcpGrants: [], attachment: { mode: 'ask' } });
    expect(posts[0]?.question).toContain(echo.topic);
    for (const key of ['currentObject', 'allowBackgroundUnderstanding', 'pacing', 'textbookAsk']) expect(posts[0]).not.toHaveProperty(key);
  } finally { await view.unmount(); }
});

it('活教材划选超过 280 字时放进好奇心抽屉保留完整选段内容', async () => {
  const posts: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/me/open-questions')) posts.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  });
  const longText = '复数乘法旋转'.repeat(100);
  const view = await mountComponent(
    <div data-ask-scope>
      <p id="long-seg">{longText}</p>
      <SelectionAskBar extraAction={text => <SaveCuriosity text={text} />} />
    </div>,
  );
  try {
    const p = view.container.querySelector('#long-seg')!;
    const range = document.createRange();
    range.selectNodeContents(p);
    range.getBoundingClientRect = () => new DOMRect(120, 120, 200, 20);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
      await flushMicrotasks(4);
    });
    await clickElement(button(view.container, save));
    await flushMicrotasks(4);
    expect(posts).toHaveLength(1);
    expect(String(posts[0]?.question)).toHaveLength(240);
    expect(String(posts[0]?.notes)).toHaveLength(longText.length - 240);
  } finally {
    window.getSelection()?.removeAllRanges();
    await view.unmount();
  }
});
