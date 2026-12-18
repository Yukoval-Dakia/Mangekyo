// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { latestKey, subscribeDeletionWatermark, watermarkHeader } from '../deletion-watermark';
import { readOutboxSummary, synchronizeQueue } from '../offline-queue';
import { persistCommuteBookmark } from './TodayCommuteAudio';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped } from '../__tests__/dom-harness.ts';
import { beginBookmarkSave, cacheBriefing, removeBookmark, saveBookmark } from '../offline/commute-bookmarks';
import { readGuardedValue } from '../offline/client-store';
import { commuteBookmarksKey, commuteClips, withoutPersonalReveal, type CommuteBookmark }
  from '../shared/commute-audio';
import { TodaySurface } from './TodaySurface.tsx';
import type { TodayCandidate, TodayPlanV2 } from './today-types.ts';

const CONCEPT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA0';
const PAPER_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA1';

it('MAN-350 通勤口诀只留在本页揭晓，云端朗读和离线副本只取判据', () => {
  const segment = {
    segmentId: 's', spokenText: '串讲',
    retrievalCue: { promptText: '想一想', pauseSec: 4, revealText: '判据。私人口诀', narrationText: '判据。' },
  };
  expect(commuteClips(segment, 'recall')[1]?.spokenText).toBe('判据。');
  expect(JSON.stringify([commuteClips(segment, 'listen'), withoutPersonalReveal(segment)])).not.toContain('私人口诀');
  expect(segment.retrievalCue.revealText).toContain('私人口诀');
});

const state = vi.hoisted(() => ({
  plan: null as unknown,
  author: vi.fn(),
}));

vi.mock('../api', async importOriginal => {
  const actual = await importOriginal<typeof import('../api.ts')>();
  return {
    ...actual, authorIqdbQuestions: state.author,
    api: (path: string, options: Parameters<typeof actual.api>[1]) =>
      path === '/organizer/notes' ? actual.api(path, options) : Promise.resolve({}),
  };
});
vi.mock('./today-plan', async importOriginal => {
  const actual = await importOriginal<typeof import('./today-plan.ts')>();
  return {
    ...actual,
    useTodayPlan: () => ({
      plan: state.plan, activeRoom: null, error: '', offline: false,
      cachedSavedAt: null, loading: false, reload: vi.fn(),
    }),
    useMemorizeOverview: () => undefined,
  };
});
vi.mock('./TodayCoPilotPanel', () => ({ TodayCoPilotPanel: () => null }));

const concept: TodayCandidate = {
  kind: 'review', id: `concept:${CONCEPT_ID}`, title: '楞次定律', minutes: 10,
  topic: '楞次定律与电磁感应', reason: '今日安排', open: { kind: 'activity', id: CONCEPT_ID, rev: 1 },
};
const plan: TodayPlanV2 = {
  day: '2026-12-09', openedAt: '2026-12-09T00:00:00Z', overview: null,
  goal: { id: 'goal', rev: 1, text: '期末电磁学目标', status: 'active' },
  protectedItems: [], items: [], rules: [], alternatives: [], resting: false, paused: false,
  totalMinutes: 0, budgetMinutes: 0, budgetBasis: '', actions: [], manualItems: [], reentryPlan: null,
};

afterEach(() => {
  state.author.mockReset();
  state.plan = null;
  window.history.replaceState(null, '', '/today');
});

it('MAN-103 生成练习携带真实概念锚点并打开签发的试卷', async () => {
  state.plan = { ...plan, alternatives: [concept] };
  state.author.mockResolvedValue({ questions: [], paperId: PAPER_ID, paperHref: `/papers/${PAPER_ID}` });
  const onNavigate = vi.fn();
  await using view = scoped(await mountComponent(<TodaySurface onNavigate={onNavigate} />));
  const buttons = [...view.container.querySelectorAll('button')];
  await clickElement(buttons.find(button => button.textContent?.includes('生成一份练习'))!);
  expect(state.author).toHaveBeenCalledTimes(1);
  expect(state.author.mock.calls[0]?.[0]).toMatchObject({
    requestId: expect.any(String), mode: 'concept_gap', conceptId: CONCEPT_ID,
    topic: concept.topic, count: 2, issuePaper: true,
  });
  expect(onNavigate).toHaveBeenCalledWith(`/papers/${PAPER_ID}?from=%2Ftoday`);
});

it('MAN-117 暂停期间收起学习安排和摸底邀请，保留帮助入口', async () => {
  state.plan = { ...plan, paused: true, totalMinutes: 45, items: [{ candidate: concept, why: [], actions: [] }] };
  await using view = scoped(await mountComponent(<TodaySurface />));
  expect(view.container.textContent).toContain('需要帮助');
  expect(view.container.textContent).not.toMatch(/楞次定律|分钟|摸底|加练|倒计时|欠账/);
});

it('MAN-389/390/411/412 书签去重，旧依据不覆盖新保存，水位推进后旧代次不发出', async () => {
  const segment = { segmentId: 'third', title: 'third', spokenText: '串讲' };
  const request = {
    requestId: 'commute_' + 'A'.repeat(26), deletionWatermark: '2',
    commute: { segmentId: 'third', timeZone: 'UTC', at: new Date().toISOString(), basis: CONCEPT_ID },
  };
  let watermark = '2';
  const saves: unknown[] = [];
  const fetcher = async (path: string, init: RequestInit) => {
    const headers = { [watermarkHeader]: watermark };
    if (path === '/api/lifecycle') return Response.json({ watermark, tombstones: [] }, { headers });
    expect(path).toBe('/api/organizer/notes');
    const body = JSON.parse(String(init.body));
    saves.push(body);
    if (body.commute.basis === 'expired') return Response.json({}, { status: 410, headers });
    return Response.json({ requestId: body.requestId, id: CONCEPT_ID, rev: 1 }, { headers });
  };
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('fetch', fetcher);
  localStorage.setItem(latestKey, watermark);
  const offline = () => persistCommuteBookmark(segment, request, true);
  try {
    const cached = () => readGuardedValue<CommuteBookmark[]>(commuteBookmarksKey('UTC', '2'), '2');
    const audio = { version: 'commute-audio@2', segments: [segment], bookmarks: { third: request }, mediaSession: {} };
    const cache = () => cacheBriefing('UTC', '2', audio, new AbortController().signal);
    expect((await cache()).status).toBe('accepted');
    await offline();
    const [item] = (await cached())!;
    const pending = await beginBookmarkSave(request);
    await removeBookmark('UTC', '2', item!);
    expect(await saveBookmark(request, { ...item!, persisted: 'saved' }, pending)).toBe(false);
    const freshSave = await beginBookmarkSave(request);
    const old = { ...request, commute: { ...request.commute, basis: 'expired' } };
    await expect(persistCommuteBookmark(segment, old, false)).rejects.toMatchObject({ status: 410 });
    expect(await saveBookmark(request, { ...item!, persisted: 'saved' }, freshSave)).toBe(true);
    expect(await cached()).toMatchObject([{ persisted: 'saved' }]);
    expect((await cache()).status).toBe('accepted');
    await Promise.all([offline(), offline()]);
    expect(await readOutboxSummary()).toMatchObject({ total: 1, notes: 1 });
    watermark = '3';
    expect(await synchronizeQueue()).toMatchObject({ sent: 0, removed: 1 });
    await expect(offline()).rejects.toThrow();
    const fresh = { ...request, requestId: 'commute_' + 'B'.repeat(26), deletionWatermark: '4' };
    watermark = '4';
    expect(saves).toEqual([old]);
    expect((await cache()).status).toBe('stale');
    await expect(persistCommuteBookmark(segment, fresh, true)).rejects.toThrow();
    const changed = vi.fn(), unsubscribe = subscribeDeletionWatermark(changed);
    try {
      await expect(persistCommuteBookmark(segment, fresh, false)).resolves.toMatchObject({ status: 'saved' });
      expect(changed).toHaveBeenCalledTimes(1);
    } finally { unsubscribe(); }
    expect(saves.at(-1)).toEqual(fresh);
    expect(localStorage.getItem(latestKey)).toBe('4');
    await expect(persistCommuteBookmark(segment, request, false)).rejects.toThrow();
    expect(saves).toEqual([old, fresh]);
  } finally {
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
