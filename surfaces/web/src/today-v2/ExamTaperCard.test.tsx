// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped } from '../__tests__/dom-harness.ts';
import { AUTH_REQUIRED_EVENT } from '../api';
import { latestKey, notifyAccessChange } from '../deletion-watermark';
import { ExamTaperCard, type ExamTaperCardData } from './ExamTaperCard';
import type { PocketCheatSheetData } from './today-types';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });

const makeSheet = (version = 'PK3-VER-001', generatedDate = '2027-01-03'): PocketCheatSheetData => ({
  version,
  timeZone: 'Asia/Tokyo',
  generatedDate,
  title: '一页三折口袋急救卡',
  totalItems: 3,
  panels: [
    {
      panelIndex: 1, heading: '第一折',
      items: [
        { id: 'c1', code: 'PK-01', title: '楞次定律', tag: '错因结晶', detail: '看磁通变化' },
        { id: 'c2', code: 'PK-02', title: '法拉第定律', tag: '错因结晶', detail: '区分变化率' },
      ],
    },
    {
      panelIndex: 2, heading: '第二折',
      items: [{ id: 'c4', code: 'PK-04', title: '安培力方向', tag: '薄弱概念', detail: '左手定则' }],
    },
    { panelIndex: 3, heading: '第三折', items: [] },
  ],
});

const cardData: ExamTaperCardData = {
  stage: 'steady', date: '2027-01-03', title: '物理期中',
  stableTopics: [], pocketTopics: ['楞次定律'], reviews: [],
  pocketNotes: [{ id: 'n1', title: '楞次定律', detail: '看磁通变化', tag: '错因结晶' }],
};

const fetchLog: { url: string; init?: RequestInit | undefined }[] = [];
let reply: (url: string, init: RequestInit | undefined) => Response | Promise<Response> = () => json({}, 503);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  fetchLog.length = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    fetchLog.push({ url, init });
    return reply(url, init);
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const reconcilePosts = () => fetchLog
  .filter(c => c.url.endsWith('/today/pocket-cheatsheet/reconcile') && c.init?.method === 'POST')
  .map(c => JSON.parse(String(c.init?.body)) as {
    requestId: string; deletionWatermark: string; version: string; generatedDate: string;
    marks: { code: string; topic: string; mark: string }[];
  });

const chip = (root: ParentNode, code: string, kind: 'checked' | 'flagged') => {
  const group = [...root.querySelectorAll('[role=group]')].find(g => g.getAttribute('aria-label')?.startsWith(code))!;
  return group.querySelectorAll<HTMLButtonElement>('button')[kind === 'checked' ? 0 : 1]!;
};
const saveButton = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLButtonElement>('.tv2-cheatsheet-preview .tv2-focus-actions button')][0]!;

describe('ExamTaperCard MAN-459 待确认 requestId 复用与隔离边界', () => {
  it('503 丢失回执后改选撤销与调换顺序均复用同一 requestId 和规范载荷，确认后允许新保存，变化与撤权不复用', async () => {
    let sheet = makeSheet('PK3-VER-001', '2027-01-03');
    let postMode: '503' | '400' | 'ok' = '503';
    let watermark = '0';
    reply = (url, init) => {
      if (url.endsWith('/api/lifecycle')) {
        return json({ watermark, tombstones: [] }, 200, { 'X-Deletion-Watermark': watermark });
      }
      if (url.includes('/today/pocket-cheatsheet?')) return json(sheet);
      if (url.endsWith('/today/pocket-cheatsheet/reconcile') && init?.method === 'POST') {
        if (postMode === '503') return json({ error: 'gateway' }, 503);
        if (postMode === '400') return json({ error: '输入有误' }, 400);
        return json({
          stabilizedCount: 1, flaggedCount: 1,
          notesCreated: [{ id: 'note-1', rev: 1, code: 'PK-04', topic: '安培力方向' }],
        }, 200, { 'X-Deletion-Watermark': watermark });
      }
      return json({});
    };

    await using view = scoped(await mountComponent(<ExamTaperCard data={cardData} />));
    const toggleOpen = () => [...view.container.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.getAttribute('aria-expanded') !== null)!;
    await clickElement(toggleOpen());

    // Select PK-04 flagged then PK-01 checked -> 503 receipt lost -> uncertain state & marks preserved.
    await clickElement(chip(view.container, 'PK-04', 'flagged'));
    await clickElement(chip(view.container, 'PK-01', 'checked'));
    await clickElement(saveButton(view.container));
    expect(view.container.querySelector('[data-save-state="uncertain"]')).not.toBeNull();
    expect(chip(view.container, 'PK-04', 'flagged').getAttribute('aria-pressed')).toBe('true');

    // Toggle PK-02 on then off -> restored identical set reuses exact requestId & canonical payload.
    await clickElement(chip(view.container, 'PK-02', 'checked'));
    await clickElement(chip(view.container, 'PK-02', 'checked'));
    await clickElement(saveButton(view.container));

    // Clear and re-select in reversed order (PK-01 then PK-04) -> reuses exact requestId & payload, then succeeds.
    await clickElement([...view.container.querySelectorAll<HTMLButtonElement>('.tv2-cheatsheet-preview button')]
      .find(b => b.textContent?.includes('清空'))!);
    await clickElement(chip(view.container, 'PK-01', 'checked'));
    await clickElement(chip(view.container, 'PK-04', 'flagged'));
    postMode = 'ok';
    await clickElement(saveButton(view.container));
    expect(view.container.querySelector('[data-save-state="saved"]')).not.toBeNull();

    const firstThree = reconcilePosts();
    expect(firstThree).toHaveLength(3);
    expect(firstThree[1]).toEqual(firstThree[0]);
    expect(firstThree[2]).toEqual(firstThree[0]);
    expect(firstThree[0]!.marks.map(m => m.code)).toEqual(['PK-01', 'PK-04']);

    // Deliberate re-save of same set AFTER confirmation must use a fresh requestId.
    await clickElement(chip(view.container, 'PK-01', 'checked'));
    await clickElement(chip(view.container, 'PK-04', 'flagged'));
    await clickElement(saveButton(view.container));
    expect(reconcilePosts()[3]!.requestId).not.toBe(firstThree[0]!.requestId);

    // Genuinely changing set after 503 must NOT reuse old pending requestId.
    postMode = '503';
    await clickElement(chip(view.container, 'PK-04', 'flagged'));
    await clickElement(saveButton(view.container));
    const pendingId = reconcilePosts().at(-1)!.requestId;
    await clickElement(chip(view.container, 'PK-02', 'flagged'));
    await clickElement(saveButton(view.container));
    expect(reconcilePosts().at(-1)!.requestId).not.toBe(pendingId);

    // Pre-write 400 keeps marks checked and distinguishes rejected state.
    postMode = '400';
    await clickElement(saveButton(view.container));
    expect(view.container.querySelector('[data-save-state="rejected"]')).not.toBeNull();
    expect(chip(view.container, 'PK-04', 'flagged').getAttribute('aria-pressed')).toBe('true');

    // Access change / watermark change / new version / auth reset must purge pending cache & never auto-submit.
    const countBeforeEvents = reconcilePosts().length;
    sheet = makeSheet('PK3-VER-002', '2027-01-03');
    watermark = '1';
    localStorage.setItem(latestKey, '1');
    await act(notifyAccessChange);
    await flushMicrotasks(8);
    expect(reconcilePosts()).toHaveLength(countBeforeEvents);
    expect(view.container.querySelector('[data-save-state="expired"]')).not.toBeNull();
    await clickElement(chip(view.container, 'PK-04', 'flagged'));
    postMode = 'ok';
    await clickElement(saveButton(view.container));
    expect(reconcilePosts().at(-1)!.requestId).not.toBe(pendingId);
    expect(reconcilePosts().at(-1)!.deletionWatermark).toBe('1');

    // Auth reset clears card & pending entries without submitting.
    const countBeforeAuth = reconcilePosts().length;
    await act(() => { window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT)); });
    expect(reconcilePosts()).toHaveLength(countBeforeAuth);
    expect(view.container.querySelector('.tv2-cheatsheet-preview')).toBeNull();
  });

  it('S1/S2: 卸载期间撤权与水位事件清空待确认缓存，存储异常时 fail-closed 不复用 requestId', async () => {
    const sheet = makeSheet('PK3-VER-001', '2027-01-03');
    let postMode: '503' | 'ok' = '503';
    reply = (url, init) => {
      if (url.includes('/today/pocket-cheatsheet?')) return json(sheet);
      if (url.endsWith('/today/pocket-cheatsheet/reconcile') && init?.method === 'POST') {
        if (postMode === '503') return json({ error: 'gateway' }, 503);
        return json({
          stabilizedCount: 0, flaggedCount: 1,
          notesCreated: [{ id: 'note-2', rev: 1, code: 'PK-04', topic: '安培力方向' }],
        }, 200, { 'X-Deletion-Watermark': '0' });
      }
      return json({});
    };
    const mountAndSave = async () => {
      const view = await mountComponent(<ExamTaperCard data={cardData} />);
      const toggle = [...view.container.querySelectorAll<HTMLButtonElement>('button')]
        .find(b => b.getAttribute('aria-expanded') !== null)!;
      await clickElement(toggle);
      await clickElement(chip(view.container, 'PK-04', 'flagged'));
      await clickElement(saveButton(view.container));
      return view;
    };

    const v1 = await mountAndSave();
    const id1 = reconcilePosts().at(-1)!.requestId;
    expect(sessionStorage.getItem('mangekyo:pending-pocket-reconcile')).toContain(id1);
    await v1.unmount();
    await act(() => { window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT)); });
    expect(sessionStorage.getItem('mangekyo:pending-pocket-reconcile')).toBeNull();

    const v2 = await mountAndSave();
    const id2 = reconcilePosts().at(-1)!.requestId;
    expect(id2).not.toBe(id1);
    await v2.unmount();
    await act(() => { window.dispatchEvent(new Event(latestKey)); });
    expect(sessionStorage.getItem('mangekyo:pending-pocket-reconcile')).toBeNull();

    await using v3 = scoped(await mountAndSave());
    const id3 = reconcilePosts().at(-1)!.requestId;
    expect(id3).not.toBe(id2);
    const countBeforeError = reconcilePosts().length;
    const getSpy = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    await clickElement(saveButton(v3.container));
    expect(reconcilePosts()).toHaveLength(countBeforeError);
    expect(v3.container.querySelector('[data-save-state="rejected"]')).not.toBeNull();
    expect(sessionStorage.getItem('mangekyo:pending-pocket-reconcile')).toBeNull();
    getSpy.mockRestore();
    postMode = 'ok';
    await clickElement(saveButton(v3.container));
    expect(reconcilePosts().at(-1)!.requestId).not.toBe(id3);
  });
});
