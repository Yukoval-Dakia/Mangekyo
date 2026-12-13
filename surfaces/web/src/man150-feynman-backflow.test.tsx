// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from './__tests__/dom-harness';
import * as transport from './api';
import { FeynmanClosureActions, QuietFeynmanInvite } from './feynman-ui';
import { CompanionCorePane } from './shell/DeskLens';
import { consumePendingCompanionBacktrace } from './shell/desk-lens-events';
import * as workbook from './workbook-v2/api';
import { DignityPivotBar } from './workbook-v2/DignityPivotBar';

const quote = '只有合外力为零，系统动量才守恒。';
const labels = ['① 说说前提', '② 试个反例', '③ 补充条件', '④ 独立做题'];
const phases = ['paraphrase', 'counterexample', 'boundary_repair', 'independent_check'] as const;
const settings: transport.Settings = {
  activeProviderId: 'p', model: 'test', protocol: 'openai', baseUrl: 'http://localhost', reasoningEffort: 'low',
  hasKey: true, hasExaKey: false, allowSearch: false, mcpServers: [], providers: [],
};
function turn(round: 1 | 2 | 3 | 4, passed = round >= 3): transport.Turn {
  return {
    turnId: 'turn-' + round, answer: round === 1 ? '我来讲给你听「动量守恒」' : quote,
    message: '继续', action: 'companion_reply', reads: [], evidenceIds: [], model: 'test', rationale: '',
    feynman: {
      active: true, round, phase: phases[round - 1]!, blocksSpoiler: true,
      defensePassed: passed, ...(passed && { distilledLearnerQuote: quote }),
    },
  };
}

function mockPolicy(care = false, phase = 'steady') {
  return vi.spyOn(transport, 'api').mockImplementation(async path => {
    if (path === '/care/support') return { pause: { active: care } };
    if (path === '/strategic/alignment') return { campaignArc: { phase } };
    throw new Error(path);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  consumePendingCompanionBacktrace();
});

it.each(['page', 'lens'] as const)('MAN-150 %s 从 SSE 和会话回读更新四格，只在最新已通过的回复收口', async mode => {
  const events = Object.assign(new EventTarget(), { close: vi.fn() });
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(events as unknown as EventSource);
  const session: transport.Session = { id: 's1', caseId: 'companion', currentTurnId: 'initial', status: 'ready', turns: [] };
  const read = mockPolicy();
  const view = await mountComponent(<><DignityPivotBar context="workbook" itemId="i" title="动量守恒" />
    <CompanionCorePane mode={mode} settings={settings} initial={session} /></>);
  try {
    const pivot = view.container.querySelector('.wbv2-pivot-bar')!;
    await clickElement([...pivot.querySelectorAll('button')].find(b => b.textContent === '我来教同伴')!);
    expect(consumePendingCompanionBacktrace()?.prompt).toContain('我给你讲一遍');
    expect(view.container.querySelector('.wbv2-feynman-steps')).toBeNull();
    let turns: transport.Turn[] = [];
    for (const round of [1, 2, 3, 4] as const) {
      const current = turn(round);
      turns = [...turns, current];
      const next = { ...session, currentTurnId: current.turnId, turns };
      read.mockResolvedValueOnce(next);
      await act(async () => {
        events.dispatchEvent(new MessageEvent('complete', {
          data: JSON.stringify({ session: next, message: current.message, feynman: current.feynman }),
        }));
      });
      const ribbons = [...view.container.querySelectorAll('.wbv2-feynman-steps')];
      expect(ribbons).toHaveLength(mode === 'page' ? 1 : 2);
      for (const ribbon of ribbons) {
        expect([...ribbon.children].map(c => c.textContent)).toEqual(labels);
        expect(ribbon.querySelector('[aria-current="step"]')?.textContent).toBe(labels[round - 1]);
        expect(ribbon.querySelectorAll('[data-status="done"]')).toHaveLength(round - 1);
      }
      const footers = view.container.querySelectorAll('article .wbv2-feynman-closure');
      expect(footers).toHaveLength(round >= 3 ? 1 : 0);
    }
  } finally { await view.unmount(); }
});

it.each([[true, 'steady'], [false, 'pre_exam_48h']] as const)('MAN-150 静默保护 %s / %s', async (care, phase) => {
  mockPolicy(care, phase);
  const view = await mountComponent(<>
    <DignityPivotBar context="workbook" itemId="q" title="动量" />
    <QuietFeynmanInvite source="correction" title="动量" />
    <QuietFeynmanInvite source="textbook" title="动量" />
  </>);
  try {
    expect(view.container.textContent).not.toContain('我来教同伴');
    expect(view.container.querySelector('[data-feynman-invite]')).toBeNull();
  } finally { await view.unmount(); }
});

it('MAN-150 仅用学习者原话提议，独立单题走练习入口，讲解不写掌握度', async () => {
  const send = vi.fn();
  const read = mockPolicy();
  const post = vi.spyOn(transport, 'apiPost').mockResolvedValue({ proposalId: 'review' });
  const practice = vi.spyOn(transport, 'issueGraphQuickPaper').mockResolvedValue({
    kind: 'paper', questionCount: 1, title: '独立验真', paperId: 'p1', href: '/papers/p1',
  });
  const navigate = vi.spyOn(history, 'pushState').mockImplementation(() => {});
  const view = await mountComponent(<QuietFeynmanInvite source="textbook" title="动量守恒" />);
  try {
    await clickElement(view.container.querySelector('button')!);
    expect(consumePendingCompanionBacktrace()?.prompt).toContain('我给你讲一遍「动量守恒」');
    await view.rerender(<FeynmanClosureActions turns={[turn(3, false)]} onCheck={send} />);
    expect(view.container.textContent).toBe('');
    await view.rerender(<FeynmanClosureActions turns={[turn(1), turn(2), turn(3)]} onCheck={send} />);
    expect(view.container.querySelector('form, select, dialog')).toBeNull();
    expect(view.container.textContent).not.toMatch(/评分|掌握度\s*\+/);
    const buttons = [...view.container.querySelectorAll('button')];
    expect(buttons.map(b => b.textContent)).toEqual(['独立试一道同类题', '把这句原话钉进活教材']);
    const page = { id: 'p', rev: 5, title: '动量守恒', linkedConcepts: [{ id: 'c', title: '动量守恒', blockId: 'b' }] };
    read.mockImplementation(async path => path === '/textbooks?shelf=1' ? { pages: [page] } : page);
    await clickElement(buttons[1]!);
    expect(post).toHaveBeenCalledExactlyOnceWith('/textbooks/p/thought-pin', {
      requestId: 'turn-3', blockId: 'b', quote, expectedRev: 5,
    });
    expect(view.container.querySelector('a')?.textContent).toContain('审阅');
    await clickElement(buttons[0]!);
    expect(practice).toHaveBeenCalledExactlyOnceWith('c', { count: 1, durationMinutes: 3 });
    expect(navigate).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    read.mockResolvedValue({ pages: [] });
    await clickElement(buttons[0]!);
    expect(send).toHaveBeenCalledWith(expect.stringContaining('不附答案、解法或提示'));
    expect(post).toHaveBeenCalledTimes(1);
  } finally { await view.unmount(); }
});

it('MAN-150 订正进入的独立验真按原题取一题，变式池空才交给同伴防剧透出题', async () => {
  const send = vi.fn();
  const anchor = { kind: 'question' as const, paperId: 'original', itemId: 'item' };
  const practice = vi.spyOn(workbook, 'triggerNearMissVerify').mockResolvedValueOnce({
    source: 'variant_pool', questionId: 'fresh', paperId: 'variant', paperHref: '/papers/variant',
  }).mockResolvedValueOnce({
    source: 'pool_empty', fallback: { action: 'author_mistake_variant', scheduledFollowupHours: 24 },
  });
  const navigate = vi.spyOn(history, 'pushState').mockImplementation(() => {});
  const view = await mountComponent(<FeynmanClosureActions anchor={anchor} turns={[turn(3)]} onCheck={send} />);
  try {
    const button = view.container.querySelector('button')!;
    await clickElement(button);
    expect(practice).toHaveBeenCalledWith('original', 'item', { requestId: expect.any(String) });
    expect(navigate.mock.calls[0]?.[2]).toBe('/papers/variant');
    expect(send).not.toHaveBeenCalled();
    await clickElement(button);
    expect(send).toHaveBeenCalledWith(expect.stringContaining('不附答案、解法或提示'));
  } finally { await view.unmount(); }
});

it('单回合内经 ask_learner 完成费曼修正（无 round=1 历史）仍保留教材锚点与收尾入口', async () => {
  const events = Object.assign(new EventTarget(), { close: vi.fn() });
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(events as unknown as EventSource);
  const read = mockPolicy();
  const post = vi.spyOn(transport, 'apiPost').mockResolvedValue({ proposalId: 'pin-1' });
  const seed = '我给你讲一遍「动量守恒」的思路，请先复述，再追问我一个隐藏前提。';
  const singleTurn: transport.Turn = {
    ...turn(3, true), turnId: 'turn-single', answer: seed,
  };
  const session: transport.Session = { id: 's-single', caseId: 'companion', currentTurnId: 'turn-single', status: 'ready', turns: [singleTurn] };
  const page = { id: 'page-anchor', rev: 7, title: '动量守恒', blocks: [] };
  read.mockImplementation(async path => {
    if (path === '/care/support') return { pause: { active: false } };
    if (path === '/strategic/alignment') return { campaignArc: { phase: 'steady' } };
    if (path === '/textbooks/page-anchor') return page;
    throw new Error(path);
  });
  const view = await mountComponent(
    <CompanionCorePane mode="lens" settings={settings} initial={session} activeFocus={{
      label: '动量守恒',
      teaching: { prompt: seed, teachingAnchor: { kind: 'page', pageId: 'page-anchor', blockId: 'blk-1', rev: 7 } },
    }} />,
  );
  try {
    const pinButton = [...view.container.querySelectorAll('article .wbv2-feynman-closure button')]
      .find(b => b.textContent === '把这句原话钉进活教材');
    expect(pinButton).toBeTruthy();
    await clickElement(pinButton!);
    expect(post).toHaveBeenCalledExactlyOnceWith('/textbooks/page-anchor/thought-pin', {
      requestId: 'turn-single', blockId: 'blk-1', quote, expectedRev: 7,
    });
  } finally { await view.unmount(); }
});
