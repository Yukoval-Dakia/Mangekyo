// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act } from 'react';
import { ApiError } from '../api';
import { latestKey, subscribeDeletionWatermark, watermarkHeader } from '../deletion-watermark';
import { beginBookmarkSave, cacheBriefing, removeBookmark, saveBookmark } from '../offline/commute-bookmarks';
import { readGuardedValue, writeGuardedValue } from '../offline/client-store';
import { discardQueued, readOutboxSummary, synchronizeQueue } from '../offline-queue';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { persistCommuteBookmark, TodayCommuteAudio } from './TodayCommuteAudio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import { CloudTtsSettings } from '../CloudTtsSettings.tsx';
import ttsSource from '../CloudTtsSettings.tsx?raw';
import { EmptyIcebreaker } from '../onboarding/EmptyIcebreaker.tsx';
import icebreakerSource from '../onboarding/EmptyIcebreaker.tsx?raw';
import { bookmarkQueueId, commuteBookmarksKey, commuteClips, withoutPersonalReveal, type CommuteBookmark } from '../shared/commute-audio';
import * as photo from './pocket-photo';
import { ExamTaperSection } from './ExamTaperToday.tsx';
import { legacyPaperOriginal } from './today-plan';
import { resolveTodayAuthoringTarget, TodaySurface } from './TodaySurface.tsx';
import type { ActiveRoom, TodayCandidate, TodayPlanV2 } from './today-types.ts';

const CONCEPT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA0';
const PAPER_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA1';

it.each([[false, false], [false, true], [true, false], [true, true]])('MAN-378 安静回看：稳固项 %s，口袋卡 %s', async (stable, card) => {
  const stableTopics = stable ? ['相似'] : [];
  const pocketTopics = card ? ['平行'] : [];
  const view = await mountComponent(<ExamTaperSection evening={false} offline={false} plan={{
    examTaper: {
      stage: 'quiet', title: null, date: '2027-01-04', reviews: [], longBreakReentry: stable && card,
      stableTopics: [...stableTopics, ...pocketTopics, '  '], pocketTopics,
      pocketNotes: pocketTopics.map(detail => ({ id: 'p', detail })),
    },
    steadyStateNote: { lines: [stable ? '' : 'summary-s', 'summary-w', 'summary-u'] },
  }} />);
  try {
    const root = view.container;
    expect(root.querySelectorAll('h3')).toHaveLength(Number(stable));
    expect(Array.from(root.querySelectorAll('h3 + ul li'), li => li.textContent)).toEqual(stableTopics);
    expect(root.querySelector('ul:empty, ol:empty')).toBeNull();
    expect(root.textContent?.match(/summary-./g)).toEqual(['summary-u']);
    expect(root.querySelectorAll('section')).toHaveLength(card ? 2 : 1);
    expect(root.querySelectorAll('section:first-child > p')).toHaveLength(stable && !card ? 1 : 2);
    expect(root.querySelectorAll('details li')).toHaveLength(stableTopics.length + pocketTopics.length);
    expect(Array.from(root.querySelectorAll('section > ol li'), li => li.textContent)).toEqual(pocketTopics);
  } finally { await view.unmount(); }
});

const pocketExam = { title: null, date: '2027-01-04', reviews: [], stableTopics: [], pocketTopics: [],
  pocketNotes: [{ id: 'm', tag: '错因结晶' as const, detail: '样例错因' }] };
const pocketPage = (stage: 'quiet' | 'steady') => <ExamTaperSection evening={false} offline={false}
  plan={{ examTaper: { ...pocketExam, stage }, steadyStateNote: { lines: ['summary-s', '', ''] } }} />;
it('MAN-378 仅错因卡可回看，空说明不占行，串讲不补造主题', async () => {
  const view = await mountComponent(pocketPage('quiet'));
  try {
    expect(view.container.querySelector('h3, details, ul')).toBeNull();
    expect(view.container.querySelector('section > ol li')?.textContent).toBe('样例错因');
    await view.rerender(pocketPage('steady'));
    expect(Array.from(view.container.querySelectorAll('ul li'), el => el.textContent)).toEqual(['summary-s']);
  } finally { await view.unmount(); }
});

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
  activeRoom: null as unknown,
  author: vi.fn(),
  issue: vi.fn(),
  transport: vi.fn(),
  runDurableJob: vi.fn(),
}));

vi.mock('../api', async importOriginal => {
  const actual = await importOriginal<typeof import('../api.ts')>();
  return {
    ...actual, authorIqdbQuestions: state.author, issueGraphQuickPaper: state.issue,
    runDurableJob: state.runDurableJob,
    api: (path: string, options: Parameters<typeof actual.api>[1]) =>
      path === '/organizer/notes' ? actual.api(path, options) :
      path.startsWith('/today/commute-audio?') || path.startsWith('/today/open?') ||
        path.startsWith('/today/pocket-cheatsheet?') || path === '/today/pocket-cheatsheet/reconcile' ||
        path === '/today/submit' || path === '/tts/settings'
        ? state.transport(path, options) : Promise.resolve({}),
  };
});
vi.mock('./today-plan', async importOriginal => {
  const actual = await importOriginal<typeof import('./today-plan.ts')>();
  return {
    ...actual,
    useTodayPlan: () => ({
      plan: state.plan, activeRoom: state.activeRoom, error: '', offline: false, cachedSavedAt: null, loading: false, reload: vi.fn(),
    }),
    useMemorizeOverview: () => undefined,
  };
});
vi.mock('./TodayCoPilotPanel', () => ({ TodayCoPilotPanel: () => null }));

function candidate(overrides: Partial<TodayCandidate> = {}): TodayCandidate {
  return {
    kind: 'review', id: 'activity:one', title: '今日候选', minutes: 10, topic: '今日候选主题',
    open: null, reason: '今日安排', ...overrides,
  };
}

function plan(
  overrides: Omit<Partial<TodayPlanV2>, 'reentryPlan'> & { reentryPlan?: TodayPlanV2['reentryPlan'] | undefined } = {},
): TodayPlanV2 {
  const base: TodayPlanV2 = {
    day: '2026-12-09', openedAt: '2026-12-09T00:00:00Z', overview: null,
    goal: { id: 'goal', rev: 1, text: '期末电磁学目标', status: 'active' },
    protectedItems: [], items: [], rules: [], alternatives: [], resting: false, paused: false,
    totalMinutes: 0, budgetMinutes: 0, budgetBasis: '', actions: [], manualItems: [], reentryPlan: null,
  };
  return Object.assign(base, overrides);
}

function conceptCandidate(): TodayCandidate {
  return candidate({
    id: `concept:${CONCEPT_ID}`,
    title: '楞次定律',
    topic: '楞次定律与电磁感应',
    open: { kind: 'activity', id: CONCEPT_ID, rev: 1 },
  });
}

async function mountPlan() {
  const onNavigate = vi.fn();
  const view = await mountComponent(<TodaySurface onNavigate={onNavigate} />);
  const click = async (selector: 'a' | 'button', text: string) => {
    const target = Array.from(view.container.querySelectorAll(selector)).find(item => item.textContent?.includes(text));
    expect(target).toBeDefined();
    await clickElement(target!);
  };
  return { view, onNavigate, click };
}

function mountMaterial(overrides: Partial<TodayCandidate>) {
  const item = candidate({ id: 'material:m1@1', ...overrides });
  state.plan = plan({ items: [{ candidate: item, why: [], actions: [] }], reentryPlan: undefined });
  return mountPlan();
}

describe('MAN-103 Today authoring target', () => {
  afterEach(async () => {
    state.author.mockReset();
    state.issue.mockReset();
    state.transport.mockReset();
    state.plan = null;
    state.activeRoom = null;
    window.history.replaceState(null, '', '/today');
  });

  it('MAN-392 拍回只给出建议，取消后丢弃迟到结果，确认时仅提交保留项', async () => {
    const items = ['PK-01', 'PK-02', 'PK-03'].map(code => ({ code, title: 'A', detail: code }));
    const sheet = { generatedDate: '2027-01-03', timeZone: 'UTC', version: 'A'.repeat(26), panels: [{ items }] };
    state.transport.mockResolvedValue(sheet);
    const { container: root, unmount } = await mountComponent(pocketPage('steady'));
    const expand = () => clickElement(root.querySelector('[aria-expanded]')!);
    const buttons = () => root.querySelectorAll<HTMLButtonElement>('.tv2-photo-actions button');
    const save = () => root.querySelector<HTMLButtonElement>('.tv2-cheatsheet-preview .tv2-focus-actions button')!;
    const pick = () => act(async () => {
      const input = root.querySelector<HTMLInputElement>('input[capture=environment]')!;
      Object.defineProperty(input, 'files', { configurable: true, value: [new File(['a'], 'a.png', { type: 'image/png' })] });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const result: photo.PocketReadings = new Map([['PK-01', 'checked'], ['PK-02', 'conflict'], ['PK-03', 'flagged']]);
    const late = Promise.withResolvers<photo.PocketReadings>();
    const scan = vi.spyOn(photo, 'readPocketPhoto').mockReturnValueOnce(late.promise)
      .mockRejectedValueOnce(new Error()).mockResolvedValueOnce('mismatch').mockResolvedValue(result);
    try {
      await expand();
      await pick();
      await clickElement(buttons()[2]!);
      await act(async () => late.resolve(result));
      expect(buttons()).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        await pick();
        expect(root.querySelector('[role=alert]')).not.toBeNull();
      }
      await pick();
      expect(save().disabled).toBe(true);
      await clickElement(buttons()[2]!);
      expect(root.querySelectorAll('[aria-pressed=true]')).toHaveLength(2);
      await clickElement(root.querySelectorAll('[aria-pressed=true]')[1]!);
      expect(state.transport).toHaveBeenCalledTimes(1);
      await clickElement(save());
      expect(state.transport.mock.lastCall![1].body).toMatchObject({
        version: sheet.version, timeZone: 'UTC', generatedDate: sheet.generatedDate, marks: [{ code: 'PK-01', topic: 'A', mark: 'checked' }],
      });
    } finally { scan.mockRestore(); await unmount(); }
  });

  it('MAN-391 同名纸卡按编号切换和撤销，换卡隔离草稿，保存失败可重试', async () => {
    const sheet = (detail: string) => ({ generatedDate: '2027-01-03', panels: [{ items: [
      { code: 'PK-01', title: 'A', detail }, { code: 'PK-02', title: 'A', detail: 'two' },
    ] }] });
    const { container: root, unmount } = await mountComponent(pocketPage('steady'));
    const expand = () => clickElement(root.querySelector('[aria-expanded]')!);
    const mark = (index: number) => clickElement(root.querySelectorAll('[aria-pressed]')[index]!);
    const pressed = () => [...root.querySelectorAll('[aria-pressed]')].map(el => el.getAttribute('aria-pressed') === 'true');
    const actions = () => root.querySelectorAll<HTMLButtonElement>('.tv2-cheatsheet-preview .tv2-focus-actions button');
    try {
      state.transport.mockResolvedValue(sheet('one'));
      await expand();
      expect([...root.querySelectorAll('ul li p')].map(el => el.textContent)).toEqual(['one', 'two']);
      for (const choice of [0, 1]) await mark(choice);
      expect(pressed()).toEqual([false, true, false, false]);
      await clickElement(actions()[1]!);
      expect(actions()[0]!.disabled).toBe(true);
      await mark(0);
      const late = Promise.withResolvers<unknown>();
      const stale = new ApiError(409, '', 'deletion_watermark_stale');
      let watermark = '1';
      vi.stubGlobal('fetch', async () => Response.json({ watermark, tombstones: [] }, { headers: { [watermarkHeader]: watermark } }));
      state.transport.mockRejectedValueOnce(stale).mockReturnValueOnce(late.promise).mockResolvedValue(sheet('new'));
      await clickElement(actions()[0]!);
      expect(actions()).toHaveLength(0);
      await expand();
      await expand();
      expect(actions()[0]!.disabled).toBe(true);
      expect(root.querySelector('[role=alert]')).not.toBeNull();
      await mark(3);
      await act(async () => late.resolve(sheet('old')));
      expect(pressed()).toEqual([false, false, false, true]);
      for (const choice of [3, 0]) await mark(choice);
      state.transport.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(stale);
      await clickElement(actions()[0]!);
      expect(pressed()).toEqual([true, false, false, false]);
      const body = state.transport.mock.lastCall![1].body;
      expect(body.marks).toEqual([{ code: 'PK-01', topic: 'A', mark: 'checked' }]);
      watermark = '2';
      await clickElement(actions()[0]!);
      expect(state.transport.mock.calls.at(-2)![1].body).toEqual(body);
      state.transport.mockResolvedValueOnce({ stabilizedCount: 1, flaggedCount: 0 });
      await clickElement(actions()[0]!);
      expect(state.transport.mock.lastCall![1].body).toMatchObject({ marks: body.marks, deletionWatermark: watermark });
      expect(state.transport.mock.lastCall![1].body.requestId).not.toBe(body.requestId);
      expect(actions()[0]!.disabled).toBe(true);
    } finally { vi.unstubAllGlobals(); localStorage.removeItem(latestKey); await unmount(); }
  });

  it('MAN-388 纸卡预览在每项保留自己的状态，清空后不残留旧判定', async () => {
    const panel = { panelIndex: 2, heading: '第二折 · 概念回看' };
    const items = [{ id: 'a', tag: '已稳要点', title: '功' }, { id: 'b', tag: '薄弱概念', title: '功率' }];
    const view = await mountComponent(<TodayCommuteAudio timeZone="UTC" generation="1" offline={false} onCompanionHandoff={vi.fn()} />);
    try {
      await clickElement(view.container.querySelector('button[aria-expanded="false"]')!);
      for (const shown of [items, []]) {
        state.transport.mockResolvedValue({ panels: [{ ...panel, items: shown }], totalItems: shown.length });
        await clickElement([...view.container.querySelectorAll('button')].find(el => el.textContent?.includes('预览 A4'))!);
        const preview = view.container.querySelector('[aria-label="口袋折叠卡预览"]')!;
        expect([...preview.querySelectorAll('li')].map(li => li.textContent)).toEqual(shown.map(i => i.tag + ' · ' + i.title));
      }
    } finally { await view.unmount(); }
  });

  it.each([
    [
      '刚才连着 3 题都是一两秒内答的、都没对——先停一下，比再刷两题管用。',
      '下次先在心里过一遍再答',
    ],
    ['后半段每题花的时间是前面的近两倍，错了 2 题——今天到这儿，剩下的明天更快。', undefined],
    ['今天完成了 1 项（正交分解），辛苦啦。', undefined],
  ])('renders the sign-off copy and optional hint as text: %s', async (line1, hintLine) => {
    const line2 = '剩下的 1 项已顺延到明晚，现在合上书就是最好的节奏。';
    state.plan = plan({
      signOffCard: { visible: true, line1, line2, ...(hintLine ? { hintLine } : {}) },
      actions: ['rest'],
    });
    const { view } = await mountPlan();
    const card = view.container.querySelector('[aria-label="今日安心收工"]');
    expect(card?.querySelector('strong')?.textContent).toBe(line1);
    expect(Array.from(card?.querySelectorAll('p') ?? [], p => p.textContent)).toEqual(hintLine ? [line2, hintLine] : [line2]);
    expect(Array.from(card?.querySelectorAll('button') ?? [], button => button.textContent))
      .toEqual(['今天就到这里', '再看一会儿']);
    await view.unmount();
  });

  it('MAN-433 订正入口只定位本次推荐的作答与题位', async () => {
    const pendingCorrection = { itemAttempts: [{ attemptId: 'attempt2', itemId: 'q&2' }] };
    const item = candidate({ open: { kind: 'activity', id: PAPER_ID, rev: 1 }, pendingCorrection });
    state.plan = plan({ items: [{ candidate: item, why: [], actions: [] }] });
    const view = await mountComponent(<TodaySurface />);
    expect(view.container.querySelector('a[href*="attempt=attempt2&item=q%262"]')).toBeTruthy();
    await view.unmount();
  });

  it('MAN-301 盲选第一步从今天交给同伴，不请求专属题面或交答', async () => {
    const item = candidate({
      id: 'strategy:' + CONCEPT_ID, title: '盲选起手式 · 数学', kind: 'probe', minutes: 3, focus: 'strategy_selection',
      open: { kind: 'activity', id: CONCEPT_ID, rev: 1 },
    });
    state.plan = plan({ items: [{ candidate: item, why: [], actions: [] }], totalMinutes: 3, budgetMinutes: 3 });
    const handoff = vi.fn();
    const view = await mountComponent(<TodaySurface mode="one-hand" duration="3min" onCiteToCompanion={handoff} />);
    try {
      await clickElement([...view.container.querySelectorAll('button')].find(el => el.textContent?.includes('盲选第一步'))!);
      expect(handoff).toHaveBeenCalledWith({
        title: item.title, topic: item.topic, text: expect.stringContaining('盲选第一步'),
      });
      expect(state.transport).not.toHaveBeenCalled();
    } finally { await view.unmount(); }
  }, 15_000);

  it.each([true, false])('MAN-124 压缩母题只出一题，普通练习保留原题量（压缩 %s）', async compressed => {
    const compression = { motifConceptId: CONCEPT_ID, coveredPrereqCount: 3, badgeLabel: '省力清盘 · 1 题带过 3 个旧点' };
    const item = { ...conceptCandidate(), linkedQuestionCount: 8, ...(compressed ? { compression } : {}) };
    state.plan = plan({ items: [{ candidate: item, why: [], actions: [] }] });
    state.issue.mockResolvedValue({ kind: 'paper', paperId: PAPER_ID });
    const { view } = await mountPlan();
    const button = [...view.container.querySelectorAll('button')].find(element => element.textContent?.includes('开始练习'));
    await clickElement(button!);
    expect(state.issue).toHaveBeenCalledWith(CONCEPT_ID, { count: compressed ? 1 : 5, requestId: expect.any(String) });
    await view.unmount();
  });

  it('resolves reentry first, then ULID concept candidates, then topic-only fallbacks', () => {
    const reentry = plan({
      reentryPlan: {
        triggered: true, headline: '', reassuranceMessage: '', probeItems: [{ conceptId: CONCEPT_ID, title: '回归概念' }],
        buckets: { likelyStillSolid: [], likelyFaded: [] }, suppressedOverdueCount: 0,
      },
      protectedItems: [conceptCandidate()],
    });
    expect(resolveTodayAuthoringTarget(reentry, null)).toEqual({ conceptId: CONCEPT_ID, topic: '回归概念' });

    const withConcept = plan({ protectedItems: [conceptCandidate()] });
    expect(resolveTodayAuthoringTarget(withConcept, null)).toEqual({
      conceptId: CONCEPT_ID, topic: '楞次定律与电磁感应',
    });

    const room: ActiveRoom = { id: 'room', topic: '课堂：法拉第电磁感应' };
    const topicOnly = plan({
      preClassHook: { durationSec: 90, topic: '预习主题', headline: '', bullets: [] },
      overview: { retained: [], faded: ['遗忘主题'], unknown: ['未测主题'] },
    });
    expect(resolveTodayAuthoringTarget(topicOnly, room)).toEqual({ topic: '课堂：法拉第电磁感应' });
    expect(resolveTodayAuthoringTarget(topicOnly, null)).toEqual({ topic: '预习主题' });
    expect(resolveTodayAuthoringTarget(plan(), null)).toEqual({ topic: '期末电磁学目标' });
  });

  it('MAN-254/379 考后安静恢复只显示本次已确认的归因，撤权后保留原卷入口', async () => {
    const recovery = {
      ...plan(),
      campaign: 'recovery',
      examSchedule: { recent: { date: '2026-12-08', daysSinceExam: 1, title: '期末', scope: ['物理', '化学', '生物'] } },
    };
    state.plan = recovery;
    const view = await mountComponent(<TodaySurface hasModel />);
    try {
      const card = () => view.container.querySelector('[aria-label="考后恢复"]')!;
      expect(card().textContent).toContain('考后安静恢复');
      expect(card().textContent).not.toMatch(/失分|取舍|满分|订正|物理|化学|生物/);
      expect(card().querySelector('a')).toBeNull();
      expect(view.container.textContent).not.toContain('今天暂时没有待办任务');
      expect(view.container.textContent).not.toContain('生成一份练习');
      const originalHref = '/materials/saved/' + PAPER_ID;
      const navigate = vi.fn();
      const photo = { originalHref: '/api/materials/' + CONCEPT_ID + '/original', exposure: 'none' };
      expect(legacyPaperOriginal(photo.originalHref)).toEqual([photo]);
      expect(legacyPaperOriginal(originalHref)).toEqual([]);
      const originals = [{ originalHref, exposure: 'consented' }, photo];
      const correction = { title: '卷', href: '/papers/' + PAPER_ID + '?from=%2Ftoday&attempt=' + CONCEPT_ID + '&item=q1' };
      const postExamAutopsy = { state: 'window', exposure: 'consented', originalHref, originals, correction };
      state.plan = { ...recovery, postExamAutopsy, examLossAttribution: { unexpectedGaps: [{ scopeLabel: '物理' }] } };
      await view.rerender(<TodaySurface hasModel onNavigate={navigate} />);
      expect([...card().querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(originals.map(r => r.originalHref));
      await clickElement(card().querySelector('button')!);
      expect(navigate).toHaveBeenCalledWith(correction.href);
      expect(card().textContent).toContain('值得回看的失分点：物理');
      expect(card().textContent).not.toMatch(/化学|生物/);
      state.plan = { ...recovery, postExamAutopsy, examLossAttribution: { plannedConcessions: [{ scopeLabel: '化学' }] } };
      await view.rerender(<TodaySurface hasModel />);
      expect(card().textContent).toContain('计划内取舍 1 项');
      expect(card().textContent).not.toMatch(/失分|物理|订正/);
      state.plan = { ...recovery, postExamAutopsy };
      await view.rerender(<TodaySurface hasModel />);
      expect(card().querySelector('a')?.getAttribute('href')).toBe(originalHref);
      expect(card().textContent).not.toMatch(/失分|取舍|满分|订正|物理/);
    } finally {
      await view.unmount();
    }
  });

  it('clicking 生成一份练习 without reentry sends the real concept anchor and opens the issued paper', async () => {
    state.plan = plan({ alternatives: [conceptCandidate()], reentryPlan: undefined });
    state.author.mockResolvedValue({ questions: [], paperId: PAPER_ID, paperHref: `/papers/${PAPER_ID}` });
    const { view, onNavigate, click } = await mountPlan();
    await click('button', '生成一份练习');

    expect(state.author).toHaveBeenCalledTimes(1);
    expect(state.author.mock.calls[0]?.[0]).toMatchObject({
      requestId: expect.any(String), mode: 'concept_gap', conceptId: CONCEPT_ID,
      topic: '楞次定律与电磁感应', count: 2, issuePaper: true,
    });
    expect(onNavigate).toHaveBeenCalledWith(`/papers/${PAPER_ID}?from=%2Ftoday`);
    await view.unmount();
  });

  it('从新笔记带着原文去出摸底题', async () => {
    const { view, onNavigate, click } = await mountMaterial({
      kind: 'review', title: '生物实验', open: { kind: 'material', id: 'm1', rev: 1 },
      freshMaterial: { savedAt: new Date().toISOString() },
    });
    await click('a', '出摸底题');
    expect(onNavigate).toHaveBeenCalledWith('/companion?mode=prepare&probe=1&material=m1');
    await view.unmount();
  });

  it('shows a gap-anchored first cut card and deep-links into the real source slice', async () => {
    const materialId = '01ARZ3NDEKTSV4RRFFQ69G5FZZ';
    const href =
      `/materials/saved/${materialId}?cut=m1%3Ap14%3Aready&cutQuote=%E8%99%9A%E4%BD%8D%E7%A7%BB#:~:text=%E8%99%9A%E4%BD%8D%E7%A7%BB`;
    const { view, onNavigate, click } = await mountMaterial({
      title: '《分析力学第 2 章》只先看第 14–15 页（虚位移边界）· 约 9 分钟',
      minutes: 9, topic: '分析力学', open: { kind: 'material', id: materialId, rev: 1 },
      reason: '正好补你「虚位移边界」的薄弱缺口，也接上上次「拉格朗日约束漏符号」的错因。',
      firstCut: { href },
    });
    expect(view.container.textContent).toContain('正好补你「虚位移边界」的薄弱缺口');
    expect(view.container.textContent).toContain('咬合切口 · 直跳原文');
    await click('a', '打开原件');
    expect(onNavigate).toHaveBeenCalledWith(href);
    await view.unmount();
  });

  it('clicking 生成一份练习 with only a goal topic still authors instead of dropping the anchor', async () => {
    state.plan = plan({ reentryPlan: undefined });
    state.author.mockResolvedValue({ questions: [], paperId: PAPER_ID });
    const { view, onNavigate, click } = await mountPlan();
    expect(view.container.textContent).toContain('今天暂时没有待办任务');
    await click('button', '生成一份练习');

    expect(state.author.mock.calls[0]?.[0]).toMatchObject({ mode: 'concept_gap', topic: '期末电磁学目标', issuePaper: true });
    expect(state.author.mock.calls[0]?.[0]).not.toHaveProperty('conceptId');
    expect(onNavigate).toHaveBeenCalledWith(`/papers/${PAPER_ID}?from=%2Ftoday`);
    await view.unmount();
  });
});

it('MAN-117 暂停期间收起学习安排和摸底邀请，保留帮助入口', async () => {
  state.plan = plan({
    paused: true, totalMinutes: 45, items: [{ candidate: candidate(), why: [], actions: [] }],
  });
  const view = await mountComponent(<TodaySurface />);
  try {
    expect(view.container.textContent).toContain('现在可以放心缓一缓');
    expect(view.container.textContent).toContain('需要帮助');
    expect(view.container.textContent).not.toMatch(/今日候选|分钟|摸底|加练|倒计时|欠账/);
  } finally {
    await view.unmount();
    state.plan = null;
  }
});

it('MAN-352 离线建档按本地日历提交考试和休息日，云端语音复用提示面向学习者', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 14, 0, 15));
  state.runDurableJob.mockResolvedValueOnce({ applied: { questionCount: 0 }, expiresAtMs: 0, honestyNote: '' });
  const view = await mountComponent(<EmptyIcebreaker hasModel={false} />);
  const { container } = view;
  try {
    await clickElement(container.querySelector('summary')!);
    expect(icebreakerSource).not.toMatch(/type\s*=\s*["'](?:date|checkbox)["']/);
    expect(container.querySelector('input[type="date"], input[type="checkbox"]')).toBeNull();
    expect(container.querySelector('[aria-pressed="true"]')?.textContent).toBe('暂无考试');
    const buttons = [...container.querySelectorAll('button')];
    await clickElement(buttons.find(button => button.textContent === '约 1 个月后')!);
    await clickElement(container.querySelector('[aria-label="周日"]')!);
    expect(container.querySelector('[aria-label="周日"]')?.getAttribute('aria-pressed')).toBe('true');
    await setInputValue(container.querySelector<HTMLInputElement>('[aria-label="一句话学习目标"]')!, '学好物理');
    await clickElement(buttons.find(button => button.textContent === '开始准备')!);
    expect(state.runDurableJob.mock.calls[0]?.[2]).toMatchObject({
      profileText: '学好物理', quickPrefs: { exams: [{ date: '2027-01-13' }], restWeekdays: [0] },
    });
    const jargon = /OpenAI 兼容(?:模型)?接口|TTS|\/audio\/speech|tts-1/;
    expect(ttsSource).not.toMatch(jargon);
    for (const available of [false, true]) {
      state.transport.mockResolvedValueOnce({ available, resolvedSource: available ? 'inherited' : 'unconfigured' });
      await view.rerender(<CloudTtsSettings key={String(available)} />);
      expect(container.textContent).toContain(available ? '已复用：当前模型服务' : '尚未配置可用云端语音服务');
      expect(container.querySelector('h3')?.textContent).toBe('云端语音朗读');
      expect([...container.querySelectorAll('[role="radiogroup"]')].map(group => group.getAttribute('aria-label')))
        .toEqual(['语音来源', '语音服务类型', '音频格式']);
      expect([...container.querySelectorAll('[role="radio"][aria-checked="true"]:not([tabindex="-1"])')].map(button => button.textContent))
        .toEqual(['当前模型服务（推荐）', '自动识别', 'MP3']);
      expect(container.textContent).not.toMatch(jargon);
    }
  } finally {
    vi.useRealTimers();
    await view.unmount();
  }
});

it('MAN-410 同名标记可展开、按期追问和移除，焦点交给仍可见的操作', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  localStorage.setItem(latestKey, '1');
  const key = commuteBookmarksKey('UTC', '1');
  const segments = ['legacy-a', 'legacy-b', '2026-12-07:w6te46:seg-topic-1', '2026-12-07:w6te46:seg-topic-2'];
  const items = Array.from({ length: 9 }, (_, i) => ({
    segmentId: segments[i] ?? `2026-12-0${i}:abc:seg-intro`,
    title: 'A', spokenText: `excerpt-${i}`, savedAt: '09:20',
  }));
  const ask = vi.fn();
  await writeGuardedValue(key, items, '1');
  const view = await mountComponent(<TodayCommuteAudio timeZone="UTC" generation="1" offline onCompanionHandoff={ask} />);
  try {
    const buttons = (action: string) => [...view.container.querySelectorAll<HTMLButtonElement>(`.tv2-commute-${action}`)];
    await clickElement(view.container.querySelector('button[aria-expanded]')!);
    await vi.waitFor(() => expect(buttons('remove')).toHaveLength(6));
    const toggle = view.container.querySelector('.tv2-commute-bookmarks [aria-expanded]')!;
    await clickElement(toggle);
    expect(new Set(buttons('ask').map(b => b.textContent)).size).toBe(9);
    expect(new Set(buttons('remove').map(b => b.getAttribute('aria-label'))).size).toBe(9);
    const episode = items[7]!.segmentId.split(':')[0]!;
    expect(buttons('ask')[7]!.textContent).toContain(episode);
    expect(buttons('remove')[7]!.getAttribute('aria-label')).toContain(episode);
    expect(buttons('ask')[0]!.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    await clickElement(buttons('ask')[7]!);
    expect(ask).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(items[7]!.spokenText), items[7]!.title);
    await clickElement(buttons('remove')[7]!);
    await vi.waitFor(() => expect(buttons('remove')).toHaveLength(8));
    expect(document.activeElement).toBe(buttons('remove')[7]);
    expect(await readGuardedValue(key, '1')).toEqual(items.filter((_, i) => i !== 7));
    expect(ask).toHaveBeenCalledTimes(1);
    const previous = buttons('ask').slice(1, 4).map(button => button.textContent);
    await clickElement(buttons('remove')[0]!);
    await vi.waitFor(() => expect(buttons('remove')).toHaveLength(7));
    expect(buttons('ask').slice(0, 3).map(button => button.textContent)).toEqual(previous);
    await clickElement(view.container.querySelector('.tv2-commute-bookmarks > button:last-child')!);
    expect(document.activeElement).toBe(toggle);
    expect(buttons('remove')).toHaveLength(6);
  } finally {
    await view.unmount();
    localStorage.removeItem(latestKey);
    vi.unstubAllGlobals();
  }
});

it('MAN-389/390 静音选段、行内保存与离线重放使用相同笔记请求，旧代次不发出', async () => {
  const segments = ['opening', 'second', 'third'].map(segmentId => ({ segmentId, title: segmentId, spokenText: '相同内容' }));
  let issued = Date.now();
  const issue = (basis: string, at = new Date(++issued).toISOString()) => ({
    requestId: 'commute_' + 'A'.repeat(26), deletionWatermark: '2', commute: { segmentId: 'third', timeZone: 'UTC', at, basis },
  });
  const request = issue(CONCEPT_ID);
  let audio = { version: 'commute-audio@2', segments, bookmarks: { third: request }, mediaSession: {} };
  const opening = { ...request, requestId: 'commute_' + 'C'.repeat(26), commute: { ...request.commute, segmentId: 'opening' } };
  const initial = { ...audio, bookmarks: { ...audio.bookmarks, opening } };
  let watermark = '2', status = 200;
  const saves: unknown[] = [];
  const fetcher = async (path: string, init: RequestInit) => {
    const headers = { [watermarkHeader]: watermark };
    if (path === '/api/lifecycle') return Response.json({ watermark, tombstones: [] }, { headers });
    expect(path).toBe('/api/organizer/notes');
    const body = JSON.parse(String(init.body));
    saves.push(body);
    if (saves.length === 1 || status === 0) throw new TypeError('lost response');
    if (body.commute.basis.startsWith('expired')) return Response.json({}, { status: 410, headers });
    return Response.json({ requestId: body.requestId, id: CONCEPT_ID, rev: 1 }, { status, headers });
  };
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('fetch', fetcher);
  localStorage.setItem(latestKey, watermark);
  state.transport.mockResolvedValue(initial);
  const play = vi.spyOn(cloudAudioPlayer, 'play').mockResolvedValue({ ok: true, fromCache: true });
  const stop = vi.spyOn(cloudAudioPlayer, 'stop');
  const renderAudio = (key: string, disconnected = false) => <TodayCommuteAudio key={key} timeZone="UTC" generation="2" offline={disconnected} onCompanionHandoff={vi.fn()} />;
  const view = await mountComponent(renderAudio('initial'));
  const offline = () => persistCommuteBookmark(segments[2]!, request, true);
  try {
    await clickElement(view.container.querySelector('button[aria-expanded]')!);
    const load = () => clickElement(view.container.querySelector('.tv2-copilot-actions button:last-child')!);
    const prefetch = () => clickElement(view.container.querySelector('.tv2-commute-player .tv2-copilot-actions > button:last-child')!);
    const globalMark = () => view.container.querySelector<HTMLButtonElement>('[data-commute-bookmark]')!;
    const muted = { ok: false, reason: 'unconfigured', message: 'silent' } as const;
    play.mockResolvedValueOnce(muted).mockImplementationOnce(async (_, options) => {
      options?.onEnded?.(false);
      return muted;
    });
    await load();
    const mark = () => view.container.querySelector('li:nth-child(3) .tv2-commute-seg-head button:last-child');
    const button = await vi.waitUntil(mark);
    await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
    expect(globalMark().disabled).toBe(true);
    expect(view.container.querySelector('li:nth-child(2) .tv2-commute-seg-head button:last-child:disabled')).toBeTruthy();
    const thirdTitle = button.previousElementSibling!;
    await clickElement(thirdTitle);
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    expect(thirdTitle.getAttribute('aria-current')).toBe('true');
    expect(globalMark().disabled).toBe(false);
    await act(async () => {
      await clickElement(globalMark());
      await vi.waitFor(() => expect(saves).toEqual([request]));
      await clickElement(button);
      await vi.waitFor(() => expect(saves).toHaveLength(2));
    });
    const link = () => view.container.querySelector('a[href^="/notes"]');
    await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/notes?id=' + CONCEPT_ID));
    await clickElement(thirdTitle);
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(3));
    await act(async () => { play.mock.calls.at(-1)![1]?.onEnded?.(true); });
    expect(globalMark().disabled).toBe(true);
    expect(thirdTitle.hasAttribute('aria-current')).toBe(false);
    await Promise.all([offline(), offline()]);
    expect(await readOutboxSummary()).toMatchObject({ total: 1, notes: 1 });
    status = 503;
    expect(await synchronizeQueue()).toMatchObject({ sent: 0 });
    status = 200;
    await act(async () => { expect(await synchronizeQueue()).toMatchObject({ sent: 1 }); });
    await view.rerender(renderAudio('initial', true));
    await act(async () => {
      await clickElement(button);
      await vi.waitFor(async () => expect(await readOutboxSummary()).toMatchObject({ total: 1 }));
    });
    expect(link()).toBeNull();
    await view.rerender(renderAudio('initial'));
    await act(async () => { expect(await synchronizeQueue()).toMatchObject({ sent: 1 }); });
    expect(await readOutboxSummary()).toMatchObject({ total: 0 });
    expect(link()?.getAttribute('href')).toBe('/notes');
    expect(saves).toEqual(Array(5).fill(request));
    const chip = () => view.container.querySelector('.tv2-commute-remove');
    const cached = () => readGuardedValue<CommuteBookmark[]>(commuteBookmarksKey('UTC', '2'), '2');
    await persistCommuteBookmark(segments[2]!, issue('expired'), true);
    await offline();
    expect(await readOutboxSummary()).toMatchObject({ total: 2 });
    await act(async () => { expect(await synchronizeQueue()).toMatchObject({ sent: 1, removed: 1 }); });
    expect(chip()).toBeTruthy();
    expect(await cached()).toMatchObject([{ persisted: 'saved' }]);
    await clickElement(chip()!);
    await vi.waitFor(() => expect(chip()).toBeNull());
    const unavailable = vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new Error('unavailable'); });
    try {
      const count = saves.length;
      await clickElement(button);
      await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/notes?id=' + CONCEPT_ID));
      expect(saves.slice(count)).toEqual([request]);
      expect(chip()).toBeNull();
    } finally { unavailable.mockRestore(); }
    for (const reason of [403, 400, 503]) {
      status = 0;
      await clickElement(button);
      await vi.waitFor(() => expect(chip()).toBeTruthy());
      expect(await cached()).toMatchObject([{ persisted: 'queued' }]);
      status = reason;
      await act(async () => {
        const result = await synchronizeQueue();
        if (reason === 503) await discardQueued(result.blocked!);
        else expect(result).toMatchObject({ sent: 0, failed: 1 });
      });
      await vi.waitFor(() => expect(chip()).toBeNull());
      expect(await cached()).toEqual([]);
    }
    // MAN-411 并发存同名异期段，移除其中一段时不撤销笔记，另一段在线成功后不受旧队列拒绝影响。
    const other = { ...request, requestId: 'commute_' + 'C'.repeat(26), commute: { ...request.commute, segmentId: 'next' } };
    const next = (local: boolean) => persistCommuteBookmark({ ...segments[2]!, segmentId: 'next' }, other, local);
    await act(async () => {
      await Promise.all([offline(), next(true)]);
      const items = (await cached())!;
      expect(items.map(b => b.segmentId).sort()).toEqual(['next', 'third']);
      const pending = await beginBookmarkSave(request), third = items.find(b => b.segmentId === 'third')!;
      await removeBookmark('UTC', '2', third);
      expect(await saveBookmark(request, { ...third, persisted: 'saved' }, pending)).toBe(false);
      status = 200;
      await next(false);
      expect(await readOutboxSummary()).toMatchObject({ total: 2 });
      status = 403;
      expect(await synchronizeQueue()).toMatchObject({ failed: 2 });
      expect(await cached()).toMatchObject([{ segmentId: 'next', persisted: 'saved' }]);
      // 旧页在线被拒或离线入队，均不能取消另一页同段新依据的在途保存。
      for (const order of ['replay-first', 'save-first', 'online']) {
        if (order !== 'replay-first') await removeBookmark('UTC', '2', third);
        const freshSave = await beginBookmarkSave(request);
        const oldSave = persistCommuteBookmark(segments[2]!, issue('expired-' + order), order !== 'online');
        if (order === 'online') await expect(oldSave).rejects.toMatchObject({ status: 410 });
        else await oldSave;
        if (order === 'replay-first') expect(await synchronizeQueue()).toMatchObject({ removed: 1 });
        expect(await saveBookmark(request, { ...third, persisted: 'saved' }, freshSave)).toBe(true);
        if (order === 'save-first') expect(await synchronizeQueue()).toMatchObject({ removed: 1 });
        expect(await cached()).toMatchObject([{ segmentId: 'third', persisted: 'saved' }, { segmentId: 'next' }]);
      }
    });
    // MAN-412 旧依据回执不打断同名新段；水位冲突也不构成节目失效。
    const briefing = () => readGuardedValue('commute-briefing:UTC:2', '2');
    status = 409;
    await expect(persistCommuteBookmark(segments[2]!, request, false)).rejects.toMatchObject({ status: 409 });
    expect(await briefing()).toEqual(initial);
    expect(mark()).toBe(button);
    for (const queued of [false, true]) {
      const old = issue('expired-ui-' + queued);
      const data = { ...audio, bookmarks: { third: old } };
      state.transport.mockResolvedValue(data);
      await act(async () => { play.mock.calls.at(-1)![1]?.onEnded?.(false); });
      const calls = play.mock.calls.length + 1, count = saves.length;
      await load();
      await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(calls));
      expect(await briefing()).toEqual(data);
      const pending = Promise.withResolvers<typeof audio>();
      state.transport.mockReturnValueOnce(pending.promise);
      await prefetch();
      stop.mockClear();
      if (queued) await act(async () => {
        await persistCommuteBookmark(segments[2]!, old, true);
        expect(await synchronizeQueue()).toMatchObject({ removed: 1 });
      });
      else await clickElement(mark()!);
      await vi.waitFor(() => expect(mark()).toBeNull());
      expect(stop).toHaveBeenCalled();
      await act(async () => { play.mock.calls.at(-1)![1]?.onEnded?.(true); });
      expect(play).toHaveBeenCalledTimes(calls);
      expect(await briefing()).toBeNull();
      expect(await cached()).toMatchObject([{ segmentId: 'third', persisted: 'saved' }, { segmentId: 'next' }]);
      for (const local of [true, false]) await expect(persistCommuteBookmark(segments[2]!, old, local)).rejects.toMatchObject({ status: 410 });
      expect(saves).toHaveLength(count + 1);
      expect(await readOutboxSummary()).toMatchObject({ total: 0 });
      expect((await cacheBriefing('UTC', '2', audio, new AbortController().signal)).status).toBe('stale');
      audio = { ...audio, bookmarks: { third: issue(CONCEPT_ID) } };
      pending.resolve(queued ? audio : data); // 旧 410 不得取消在途的新节目。
      if (!queued) {
        await view.rerender(renderAudio('reload'));
        await clickElement(view.container.querySelector('button[aria-expanded]')!);
        state.transport.mockRejectedValueOnce(new TypeError('offline'));
        await load();
        await vi.waitFor(() => expect(view.container.querySelector('[role="alert"]')).toBeTruthy());
        expect(mark()).toBeNull();
        state.transport.mockResolvedValue(audio);
        await act(async () => { window.dispatchEvent(new Event('online')); });
      }
      await vi.waitFor(() => expect(mark()).toBeTruthy());
      expect(await briefing()).toEqual(audio);
      expect(globalMark().disabled).toBe(true);
      expect(view.container.querySelector('.tv2-commute-segments [aria-current]')).toBeNull();
      expect(link()).toBeNull();
    }
    // 更旧、同刻不同依据和时间无效的响应都不能取代缓存或启动播放。
    for (const at of [request.commute.at, audio.bookmarks.third.commute.at, 'invalid']) {
      state.transport.mockResolvedValueOnce({ ...audio, segments: segments.slice(1), bookmarks: { third: issue('late', at) } });
      const calls = play.mock.calls.length;
      await load();
      await vi.waitFor(() => expect(view.container.querySelector('.tv2-copilot-body > [role="alert"]')).toBeTruthy());
      expect(play).toHaveBeenCalledTimes(calls);
      expect(mark()).toBeTruthy();
      expect(await briefing()).toEqual(audio);
    }
    // 通知漏送时，预取保留新依据；新依据也失效后，直接点段不得复播。
    const renewed = issue('renewed');
    state.transport.mockResolvedValueOnce({ ...audio, segments: segments.slice(1), bookmarks: { third: renewed } });
    await writeGuardedValue('commute-expired:UTC:2', [bookmarkQueueId(request)], '2');
    await prefetch();
    const player = () => view.container.querySelector('.tv2-commute-segments');
    await vi.waitFor(() => expect(player()?.children).toHaveLength(2));
    await writeGuardedValue('commute-expired:UTC:2', [request, renewed].map(bookmarkQueueId), '2');
    play.mockClear();
    await clickElement(player()!.querySelector('button')!);
    await vi.waitFor(() => expect(player()).toBeNull());
    expect(play).not.toHaveBeenCalled();
    await next(true);
    watermark = '3';
    expect(await synchronizeQueue()).toMatchObject({ sent: 0, removed: 1 });
    await expect(offline()).rejects.toThrow();
    const fresh = { ...request, requestId: 'commute_' + 'B'.repeat(26), deletionWatermark: '4' };
    watermark = '4';
    status = 200;
    await expect(persistCommuteBookmark(segments[2]!, fresh, true)).rejects.toThrow();
    const changed = vi.fn(), unsubscribe = subscribeDeletionWatermark(changed);
    try {
      await expect(persistCommuteBookmark(segments[2]!, fresh, false)).resolves.toMatchObject({ status: 'saved' });
      expect(changed).toHaveBeenCalledTimes(1);
    } finally { unsubscribe(); }
    expect(saves.at(-1)).toEqual(fresh);
    expect(localStorage.getItem(latestKey)).toBe('4');
    await expect(persistCommuteBookmark(segments[2]!, request, false)).rejects.toThrow();
    expect(saves.at(-1)).toEqual(fresh);
  } finally {
    await view.unmount();
    play.mockRestore();
    stop.mockRestore();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
