// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped } from '../__tests__/dom-harness.ts';
import { AUTH_REQUIRED_EVENT } from '../api';
import { latestKey, notifyAccessChange } from '../deletion-watermark';
import { ExamTaperCard, type ExamTaperCardData } from './ExamTaperCard';
import type { PocketCheatSheetData } from './today-types';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const makeSheet = (version = 'PK3-VER-001', generatedDate = '2027-01-03'): PocketCheatSheetData => ({
  version, timeZone: 'Asia/Tokyo', generatedDate, title: '一页三折口袋急救卡', totalItems: 3,
  panels: [
    {
      panelIndex: 1, heading: '第一折', items: [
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
  stage: 'steady', date: '2027-01-03', title: '物理期中', stableTopics: [], pocketTopics: ['楞次定律'],
  reviews: [], pocketNotes: [{ id: 'n1', title: '楞次定律', detail: '看磁通变化', tag: '错因结晶' }],
};

type PocketPost = { requestId: string; deletionWatermark: string; marks: { code: string }[] };
const posts: PocketPost[] = [];
let sheet: PocketCheatSheetData;
let postMode: '503' | '400' | 'ok';
let watermark: string;
let withAcknowledgment: boolean;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  posts.length = 0;
  sheet = makeSheet();
  postMode = '503';
  watermark = '0';
  withAcknowledgment = true;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = { 'X-Deletion-Watermark': watermark };
    if (url.endsWith('/api/lifecycle')) return json({ watermark, tombstones: [] }, 200, headers);
    if (url.includes('/today/pocket-cheatsheet?')) return json(sheet);
    if (!url.endsWith('/today/pocket-cheatsheet/reconcile') || init?.method !== 'POST') return json({});
    const body: PocketPost = JSON.parse(String(init.body));
    posts.push(body);
    if (postMode !== 'ok') return json({ error: postMode === '503' ? 'gateway' : '输入有误' }, Number(postMode));
    return json({
      stabilizedCount: withAcknowledgment ? 1 : 0, flaggedCount: 1,
      notesCreated: [{ id: withAcknowledgment ? 'A'.repeat(26) : 'note-2', rev: 1, code: 'PK-04', topic: '安培力方向' }],
      ...(withAcknowledgment && { acknowledgment: { id: 'B'.repeat(26), rev: 1 } }),
    }, 200, headers);
  });
});
afterEach(() => vi.restoreAllMocks());

const chip = (root: ParentNode, code: string, kind: 'checked' | 'flagged') => [...root.querySelectorAll('[role=group]')]
  .find(g => g.getAttribute('aria-label')?.startsWith(code))!
  .querySelectorAll<HTMLButtonElement>('button')[kind === 'checked' ? 0 : 1]!;
const saveButton = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLButtonElement>('.tv2-cheatsheet-preview .tv2-focus-actions button')][0]!;
const clickSeq = async (el: ParentNode, steps: readonly ('save' | 'clear' | [string, 'checked' | 'flagged'])[]) => {
  for (const s of steps) {
    if (s === 'save') {
      await clickElement(saveButton(el));
    } else if (s === 'clear') {
      await clickElement([...el.querySelectorAll<HTMLButtonElement>('.tv2-cheatsheet-preview button')]
        .find(b => b.textContent?.includes('清空'))!);
    } else {
      await clickElement(chip(el, s[0], s[1]));
    }
  }
};
const openCard = async () => {
  const view = await mountComponent(<ExamTaperCard data={cardData} />);
  await clickElement([...view.container.querySelectorAll<HTMLButtonElement>('button')]
    .find(b => b.getAttribute('aria-expanded') !== null)!);
  return view;
};

describe('ExamTaperCard MAN-459 待确认 requestId 复用与隔离边界', () => {
  it('503 丢失回执后改选撤销与调换顺序均复用同一 requestId 和规范载荷，确认后允许新保存，变化与撤权不复用', async () => {
    await using view = scoped(await openCard());
    const el = view.container;
    await clickSeq(el, [['PK-04', 'flagged'], ['PK-01', 'checked'], 'save']);
    expect([
      Boolean(el.querySelector('[data-save-state="uncertain"]')),
      chip(el, 'PK-04', 'flagged').getAttribute('aria-pressed'),
    ]).toEqual([true, 'true']);

    await clickSeq(
      el, [['PK-02', 'checked'], ['PK-02', 'checked'], 'save', 'clear', ['PK-01', 'checked'], ['PK-04', 'flagged']],
    );
    postMode = 'ok';
    await clickSeq(el, ['save']);
    const firstThree = [...posts];
    expect([...el.querySelectorAll('a[href^="/notes?id="]')].map(a => a.getAttribute('href'))).toEqual(
      ['A', 'B'].map(id => '/notes?id=' + id.repeat(26)),
    );
    expect([
      Boolean(el.querySelector('[data-save-state="saved"]')), firstThree.length,
      firstThree[1], firstThree[2], firstThree[0]!.marks.map(m => m.code),
    ]).toEqual([true, 3, firstThree[0], firstThree[0], ['PK-01', 'PK-04']]);

    await clickSeq(el, [['PK-01', 'checked'], ['PK-04', 'flagged'], 'save']);
    expect(posts[3]!.requestId).not.toBe(firstThree[0]!.requestId);

    postMode = '503';
    await clickSeq(el, [['PK-04', 'flagged'], 'save']);
    const pendingId = posts.at(-1)!.requestId;
    await clickSeq(el, [['PK-02', 'flagged'], 'save']);
    expect(posts.at(-1)!.requestId).not.toBe(pendingId);

    postMode = '400';
    await clickSeq(el, ['save']);
    expect([
      Boolean(el.querySelector('[data-save-state="rejected"]')),
      chip(el, 'PK-04', 'flagged').getAttribute('aria-pressed'),
    ]).toEqual([true, 'true']);

    const countBeforeEvents = posts.length;
    sheet = makeSheet('PK3-VER-002');
    watermark = '1';
    localStorage.setItem(latestKey, '1');
    await act(notifyAccessChange);
    await flushMicrotasks(8);
    expect([posts.length, Boolean(el.querySelector('[data-save-state="expired"]'))])
      .toEqual([countBeforeEvents, true]);
    postMode = 'ok';
    await clickSeq(el, [['PK-04', 'flagged'], 'save']);
    const afterRe = posts.at(-1)!;
    expect([afterRe.requestId !== pendingId, afterRe.deletionWatermark]).toEqual([true, '1']);

    const countBeforeAuth = posts.length;
    await act(() => { window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT)); });
    expect([posts.length, el.querySelector('.tv2-cheatsheet-preview')]).toEqual([countBeforeAuth, null]);
  });

  it('S1/S2: 卸载期间撤权与水位事件清空待确认缓存，存储异常时 fail-closed 不复用 requestId', async () => {
    withAcknowledgment = false;
    const mountAndSave = async () => {
      const view = await openCard();
      await clickSeq(view.container, [['PK-04', 'flagged'], 'save']);
      return view;
    };
    const pendingKey = 'mangekyo:pending-pocket-reconcile';

    let previous: string | undefined;
    for (const event of [new CustomEvent(AUTH_REQUIRED_EVENT), new Event(latestKey)]) {
      const view = await mountAndSave();
      const id = posts.at(-1)!.requestId;
      expect(id).not.toBe(previous);
      expect(sessionStorage.getItem(pendingKey)).toContain(id);
      previous = id;
      await view.unmount();
      await act(() => { window.dispatchEvent(event); });
      expect(sessionStorage.getItem(pendingKey)).toBeNull();
    }
    await using v3 = scoped(await mountAndSave());
    const id3 = posts.at(-1)!.requestId;
    const countBeforeError = posts.length;
    expect(id3).not.toBe(previous);
    const getSpy = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    await clickSeq(v3.container, ['save']);
    expect([
      posts.length, Boolean(v3.container.querySelector('[data-save-state="rejected"]')),
      sessionStorage.getItem(pendingKey),
    ]).toEqual([countBeforeError, true, null]);
    getSpy.mockRestore();
    postMode = 'ok';
    await clickSeq(v3.container, ['save']);
    expect(posts.at(-1)!.requestId).not.toBe(id3);
  });
});
