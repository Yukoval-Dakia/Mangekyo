// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, pressKey, setInputValue } from '../__tests__/dom-harness.ts';
import * as clientStore from '../offline/client-store.ts';
import { ExamTaperSection } from './ExamTaperToday.tsx';
import { TodaySurface } from './TodaySurface.tsx';
import type { TodayCandidate } from './today-types.ts';

vi.mock('./TodayCoPilotPanel', () => ({ TodayCoPilotPanel: () => null }));

const review: TodayCandidate = {
  kind: 'review', id: 'old-gap', title: '旧题回看', topic: '电磁感应', minutes: 3, reason: '已有订正',
  open: { kind: 'activity', id: '01ARZ3NDEKTSV4RRFFQ69G5FA0', rev: 1 },
};
const taper = {
  stage: 'steady', date: '2026-12-13', title: '物理期末', stableTopics: [], pocketTopics: ['电磁感应'],
  pocketNotes: [{ id: 'topic', detail: '再看看电磁感应。' }],
  reviews: [{ title: review.title, open: review.open }],
};
const todayPlan = {
  day: '2026-12-11', overview: null, goal: null, protectedItems: [],
  items: [{ candidate: review, why: [], actions: [] }], rules: [], alternatives: [],
  resting: false, totalMinutes: 3, budgetMinutes: 15, actions: [],
};

function serveToday(examTaper = taper as typeof taper | null, anxious = true, unreachable = () => false) {
  const fetchMock = vi.fn(async (url: string) => {
    const pathname = url.split('?')[0];
    if (pathname === '/api/today/exam-taper') return Response.json({ taper: examTaper, anxious });
    if (pathname === '/api/memorize/overview') return Response.json({ personal: [], decks: [] });
    if (pathname !== '/api/today') return Response.json({ items: [] });
    if (unreachable()) throw new TypeError('Failed to fetch');
    return Response.json({ ...todayPlan, openedAt: new Date().toISOString(), examTaper, anxious });
  });
  vi.stubGlobal('fetch', fetchMock);
  return () => fetchMock.mock.calls.map(([url]) => url.split('?')[0]).filter(url => url?.startsWith('/api/today'));
}

describe('考前区段随今天安排加载', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('首屏从一个今天请求显示旧题、口袋卡和卸载笺', async () => {
    const reads = serveToday();
    const view = await mountComponent(<TodaySurface />);
    try {
      const heading = [...view.container.querySelectorAll('h2')].find(el => el.textContent === '考前轻松复习');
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

  it('MAN-280 考前三天与长假归来重合时，只有一句衔接，留神盘与防雷卡一致且不加任务', async () => {
    const topics = ['动量守恒与碰撞模型', '电磁感应双杆模型'];
    const examTaper = { ...taper, date: '2026-12-14', pocketTopics: topics, reviews: [],
      pocketNotes: topics.map(detail => ({ id: detail, detail })), longBreakReentry: true };
    const steadyStateNote = { lines: ['稳拿盘：慢慢来。', `留神盘：${topics.join('、')}；轻轻留神，不临时加题。`, '不估分。'] };
    vi.stubGlobal('fetch', async (url: string) => url.startsWith('/api/today?')
      ? Response.json({ ...todayPlan, openedAt: new Date().toISOString(), items: [], totalMinutes: 0, examTaper, steadyStateNote })
      : Response.json({ items: [], personal: [], decks: [] }));
    const view = await mountComponent(<TodaySurface />);
    try {
      const root = view.container;
      const section = (name: string) => [...root.querySelectorAll('h2')].find(el => el.textContent === name)!.closest('section')!;
      const top = section('考前轻松复习');
      expect(top.textContent).toContain('欢迎回来，从上次停下的地方慢慢接上就好，不用赶进度。');
      expect(root.textContent?.match(/欢迎回来/g)).toHaveLength(1);
      expect(top.querySelector('a,button')).toBeNull();
      expect(top.textContent).toContain('留神盘：' + topics.join('、'));
      const pocket = section('考前口袋防雷卡');
      for (const topic of topics) expect(pocket.textContent).toContain(topic);
      expect(root.textContent).not.toMatch(/没有需要优先回看|暂无需要特别防雷|摸底题|生成一份练习|翻翻活教材|核销/);
      expect(root.querySelector('[aria-label="回归概览"],[aria-label="今日主焦点"],[aria-label="备好任务"]')).toBeNull();
    } finally { await view.unmount(); }
  });

  it('MAN-280 防雷卡变空时关闭勾选面板，禁止打印和再次打开', async () => {
    const request = vi.fn(async () => Response.json({ panels: [{ items: [
      { id: 'topic', title: '电磁感应', detail: '再看看电磁感应。', code: 'PK-01' },
    ] }] }));
    vi.stubGlobal('fetch', request);
    const section = (pocketTopics: string[]) => (
      <ExamTaperSection
        plan={{ examTaper: { ...taper, stage: 'steady', reviews: [], pocketTopics, pocketNotes: pocketTopics.map(detail => ({ id: detail, detail })) } }}
        evening={false} offline={false}
      />
    );
    const view = await mountComponent(section(['电磁感应']));
    try {
      const root = view.container;
      const button = (label: string) => [...root.querySelectorAll('button')].find(el => el.textContent === label)!;
      const label = '勾选或拍回已看完的防雷卡';
      await clickElement(button(label));
      expect(root.querySelector('[aria-label="勾选防雷卡"]')).not.toBeNull();
      await clickElement(button('[✓] 稳了'));
      expect(root.textContent).toContain('保存勾选（已选 1 项）');
      await view.rerender(section([]));
      expect(root.textContent).toContain('安心休息');
      expect(button('打印 A4 三折口袋卡').disabled).toBe(true);
      expect(button(label).disabled).toBe(true);
      await clickElement(button(label));
      expect(root.querySelector('[aria-label="勾选防雷卡"]')).toBeNull();
      expect(request).toHaveBeenCalledTimes(1);
      expect(root.textContent).not.toMatch(/核销|欢迎回来/);
    } finally { await view.unmount(); }
  });

  it('跨本地午夜仍刷新一次今天安排', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date(2026, 11, 11, 23, 59, 30));
    const reads = serveToday({ ...taper, stage: 'exam_day' });
    const view = await mountComponent(<TodaySurface />);
    try {
      expect(view.container.textContent).toContain('考试日 · 放松一下');
      expect(view.container.textContent).not.toContain('3 分钟杂念卸载笺');
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(reads()).toEqual(['/api/today', '/api/today']);
    } finally {
      await view.unmount();
    }
  });

  it('回退到缓存时保留同页打开的卸载笺，且缓存不能开启新笺', async () => {
    let unreachable = true;
    const reads = serveToday(taper, true, () => unreachable);
    vi.spyOn(clientStore, 'readGuardedValue').mockResolvedValue({
      plan: { ...todayPlan, examTaper: taper, anxious: true },
      savedAt: new Date().toISOString(), deletionWatermark: '0',
    });
    const refresh = () => act(async () => { window.dispatchEvent(new Event('online')); });
    const view = await mountComponent(<TodaySurface />);
    try {
      expect(view.container.querySelector('[data-offline=true]')).not.toBeNull();
      expect(view.container.textContent).not.toContain('3 分钟杂念卸载笺');
      unreachable = false;
      await refresh();
      const open = [...view.container.querySelectorAll('button')].find(button => button.textContent === '写一会儿')!;
      await clickElement(open);
      const draft = view.container.querySelector('textarea')!;
      await setInputValue(draft, '临时草稿');
      unreachable = true;
      await refresh();
      expect(view.container.querySelector('[data-offline=true]')).not.toBeNull();
      expect(view.container.querySelector('textarea')).toBe(draft);
      expect(draft.value).toBe('临时草稿');
      await pressKey(draft, 'Escape');
      expect(draft.value).toBe('');
      expect(view.container.textContent).not.toContain('写一会儿');
      expect(reads()).toEqual(['/api/today', '/api/today', '/api/today']);
    } finally {
      await view.unmount();
    }
  });
});
