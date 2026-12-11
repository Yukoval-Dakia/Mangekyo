// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountComponent } from '../__tests__/dom-harness.ts';
import { TodaySurface } from './TodaySurface.tsx';
import type { TodayCandidate } from './today-types.ts';

vi.mock('./TodayCoPilotPanel', () => ({ TodayCoPilotPanel: () => null }));

const review: TodayCandidate = {
  kind: 'review', id: 'old-gap', title: '旧题回看', topic: '电磁感应', minutes: 3, reason: '已有订正',
  open: { kind: 'activity', id: '01ARZ3NDEKTSV4RRFFQ69G5FA0', rev: 1 },
};
const taper = {
  stage: 'steady', date: '2026-12-13', title: '物理期末', stableTopics: [], pocketTopics: ['电磁感应'],
  reviews: [{ title: review.title, open: review.open }],
};

function serveToday(examTaper = taper as typeof taper | null, anxious = true) {
  const fetchMock = vi.fn(async (url: string) => {
    const pathname = url.split('?')[0];
    if (pathname === '/api/today/exam-taper') return Response.json({ taper: examTaper, anxious });
    if (pathname === '/api/memorize/overview') return Response.json({ personal: [], decks: [] });
    if (pathname !== '/api/today') return Response.json({ items: [] });
    return Response.json({
      day: '2026-12-11', openedAt: new Date().toISOString(), overview: null, goal: null,
      examTaper, anxious, protectedItems: [], items: [{ candidate: review, why: [], actions: [] }],
      rules: [], alternatives: [], resting: false, totalMinutes: 3, budgetMinutes: 15, actions: [],
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return () => fetchMock.mock.calls.map(([url]) => url.split('?')[0]).filter(url => url?.startsWith('/api/today'));
}

describe('考前区段随今天安排加载', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('首屏从一个今天请求显示旧题、口袋卡和卸载笺', async () => {
    const reads = serveToday();
    const view = await mountComponent(<TodaySurface />);
    try {
      const heading = [...view.container.querySelectorAll('h2')].find(el => el.textContent === '考前稳态收敛');
      const section = heading?.closest('section');
      expect(section?.textContent).toContain('物理期末');
      expect(section?.querySelector('a')?.getAttribute('href')).toContain(review.open!.id);
      expect(view.container.textContent).toContain('考前口袋防雷卡');
      expect(view.container.textContent).toContain('电磁感应');
      expect(view.container.textContent).toContain('3 分钟杂念卸载笺');
      expect(reads()).toEqual(['/api/today']);
    } finally {
      await view.unmount();
    }
  });

  it('跨本地午夜仍刷新一次今天安排', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date(2026, 11, 11, 23, 59, 30));
    const reads = serveToday({ ...taper, stage: 'exam_day' });
    const view = await mountComponent(<TodaySurface />);
    try {
      expect(view.container.textContent).toContain('考试日 · 平静锚点');
      expect(view.container.textContent).not.toContain('3 分钟杂念卸载笺');
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(reads()).toEqual(['/api/today', '/api/today']);
    } finally {
      await view.unmount();
    }
  });
});
