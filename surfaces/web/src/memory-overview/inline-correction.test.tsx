// @vitest-environment happy-dom
import type { ReactElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, type MountedHarness } from '../__tests__/dom-harness';
import { ConceptDetailPanel } from '../knowledge-graph/ConceptDetailPanel';
import type { KnowledgeGraphNode } from '../knowledge-graph/types';
import { QuestionBankTab } from '../materials-v2/QuestionBankTab';
import { Mistakes } from '../review';
import { CoverConceptStrip } from '../textbook/TextbookWorkspace';
import { BlockPulseMarks, TextbookPulse } from '../textbook/TextbookPulse';
import type { PulseRows } from '../textbook/pulse-projection';
import { TodaySurface } from '../today-v2/TodaySurface';
import { dismissUndoToast, UndoToastHost } from '../ui/UndoToast';
import { FocusedQuestionCard } from '../workbook-v2/FocusedQuestionCard';

const conceptId = '01J00000000000000000000001';
const receipt = '01J00000000000000000000002';
const targetSubmissionId = 'attempt#q1';
const endpoint = '/api/memory/rebuttals';
const quick = `/api/knowledge/graph/${conceptId}/quick-paper`;
const node: KnowledgeGraphNode = {
  id: conceptId, title: '动量守恒', kind: 'concept', rev: 1, discipline: '物理',
  mastery: { status: 'fragile', independentCount: 2, retrievability: 0.4, basisRefs: [] },
  textbooks: [], questions: [], sources: [], mistakes: [],
};
const first = {
  kind: 'review', title: '动量守恒', id: `concept:${conceptId}@1`, minutes: 5,
  open: { kind: 'activity', id: conceptId, rev: 1 }, topic: '物理', reason: '最近答错过',
};
const next = { ...first, title: '复习电场', id: 'activity:next', open: { kind: 'activity', id: 'next', rev: 1 } };
const verify = '我最近已经会了，出一道独立题验一下';
const swap = '这块我稳了，先换掉';
let view: MountedHarness;
const posts: { path: string; body: Record<string, unknown> }[] = [];

async function mount(element: ReactElement, options: {
  empty?: boolean; failQuickOnce?: boolean; noNext?: boolean; rejectUndo?: boolean; rejectWrite?: boolean;
  scheduledNext?: boolean; belief?: 'prior_belief' | 'unknown';
} = {}) {
  let quickAttempts = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0]!;
    if (init?.method === 'POST') posts.push({ path, body: JSON.parse(String(init.body)) });
    if (path === endpoint) return options.rejectWrite ? new Response(null, { status: 409 })
      : Response.json({ status: 'recorded', ref: { id: receipt, rev: 1 }, undo_token: 'one-time' });
    if (path === `${endpoint}/${receipt}/undo`) return options.rejectUndo ? new Response(null, { status: 409 })
      : Response.json({ status: 'undone' });
    if (path === quick) {
      quickAttempts += 1;
      if (options.failQuickOnce && quickAttempts === 1) return new Response(null, { status: 503 });
      return Response.json(options.empty ? { kind: 'empty' } : { kind: 'paper', paperId: 'verify', questionCount: 1 });
    }
    if (path === '/api/memory/overview') return Response.json({
      beliefState: { [conceptId]: options.belief ?? 'observed' },
      memoryNetwork: { threads: [{ conceptId, title: node.title, attempts: options.belief ? [] : [{ verdict: 'incorrect' }] }] },
    });
    if (path === '/api/review') return Response.json([{
      paperId: 'p', questionId: 'q1', attemptId: 'attempt', conceptIds: [conceptId],
      prompt: '动量守恒吗？', answer: '是', expected: '否', title: '原卷',
    }]);
    if (path === '/api/today') return Response.json({
      day: '2026-12-14', openedAt: new Date().toISOString(), overview: null, goal: null, protectedItems: [],
      items: (options.scheduledNext ? [first, next] : [first]).map(candidate => ({ candidate, why: [], actions: [] })),
      rules: [], alternatives: options.noNext ? [] : [next],
      resting: false, totalMinutes: 5, budgetMinutes: 15, actions: [],
    });
    return Response.json({ items: [], personal: [], decks: [], attempts: [], misconceptions: [], discussions: [] });
  });
  view = await mountComponent(<>{element}<UndoToastHost /></>);
}

afterEach(async () => {
  await view?.unmount();
  dismissUndoToast();
  vi.unstubAllGlobals();
  posts.length = 0;
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

function noSurvey() {
  expect(document.querySelector('input[type="range"], dialog[open], [role="dialog"]:not([hidden]), form')).toBeNull();
}

async function click(label: string) {
  const button = [...view.container.querySelectorAll('button')].find(el => el.textContent === label);
  expect(button, label).toBeDefined();
  await clickElement(button!);
  noSurvey();
}

function recorded(kind: string, targeted = false) {
  expect(posts[0]).toEqual({ path: endpoint, body: {
    requestId: expect.any(String), conceptId, kind, ...(targeted ? { targetSubmissionId } : {}),
  } });
}

async function undo() {
  await click('撤回');
  expect(posts.at(-1)).toEqual({ path: `${endpoint}/${receipt}/undo`, body: { undo_token: 'one-time' } });
}

const question = { id: 'q1', kind: 'exact' as const, selfCheck: false, prompt: '动量守恒吗？' };
it.each([
  ['correct', '其实是蒙的 / 还不太稳', 'lucky_guess', '答对了'],
  ['incorrect', '那次只是手滑', 'execution_slip', '有偏差'],
])('判题后可直接更正并撤回，保留原判 %s', async (result, label, kind, verdict) => {
  const refresh = vi.fn();
  await mount(<FocusedQuestionCard paperId="p" index={0} total={1} question={{ ...question, conceptIds: [conceptId] }}
    answer="" onAnswer={vi.fn()} submitted attemptId="attempt" feedback={{ result, questionId: 'q1' }} onCorrection={refresh} />);
  await click(label);
  recorded(kind, true);
  expect(view.container.textContent).toContain(verdict);
  expect(refresh).toHaveBeenCalledOnce();
  await undo();
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(view.container.textContent).toContain(label);
});

it('没有概念时不把题号当成概念', async () => {
  await mount(<FocusedQuestionCard paperId="p" index={0} total={1} question={question}
    answer="" onAnswer={vi.fn()} submitted attemptId="attempt" feedback={{ result: 'correct', questionId: 'q1' }} />);
  expect(view.container.textContent).not.toContain('其实是蒙的');
});

it('错题回看绑定原作答，手滑不抹掉原答案', async () => {
  await mount(<Mistakes />);
  await click('那次只是手滑');
  recorded('execution_slip', true);
  expect(view.container.textContent).toContain('上次回答');
  await undo();
});

it('题库错题标签沿用这次作答的题号和概念', async () => {
  await mount(<QuestionBankTab />);
  await click('只看错题 (1)');
  await click('那次只是手滑');
  recorded('execution_slip', true);
  await undo();
});

it('概念页的错题标签保留作答定位', async () => {
  const linked = { ...node, mistakes: [{ id: 'p#q1', title: '错题', paperId: 'p', targetSubmissionId }] };
  await mount(<ConceptDetailPanel node={linked} nodes={[linked]} edges={[]} pending={[]} showTitle onSelectNode={vi.fn()} />);
  await click('那次只是手滑');
  recorded('execution_slip', true);
  await undo();
});

const concept = (navigate = vi.fn()) => (
  <ConceptDetailPanel node={node} nodes={[node]} edges={[]} pending={[]} showTitle onSelectNode={vi.fn()} onNavigate={navigate} />
);
const pulse: PulseRows = new Map([['b', [{ conceptId, state: 'fragile' }]]]);
const textbook = (
  <TextbookPulse initial={pulse} read={async () => pulse}><BlockPulseMarks blockId="b" /></TextbookPulse>
);

const cover = (
  <CoverConceptStrip page={{ id: 'book', rev: 1, title: '力学', blocks: [] }} editable={false} pickerAnchor={undefined}
    concepts={[{ id: conceptId, title: node.title, masteryState: 'fragile', edgeId: 'edge', edgeRev: 1 }]}
    blockLabel={id => id} onOpenPicker={vi.fn()} onConceptsChange={vi.fn()} />
);

it.each(['概念页', '教材', '教材封面'])('%s 展开两行依据，能说还不稳，也能拉起一道检验题', async place => {
  const navigate = vi.fn();
  const graph = place === '概念页';
  const badge = graph ? '薄弱 · 独立作答 2 次' : place === '教材' ? '近错待固' : node.title;
  await mount(graph ? concept(navigate) : place === '教材' ? textbook : cover);
  expect(view.container.textContent).not.toContain(verify);
  await click(badge);
  const evidence = view.container.querySelector('[aria-label="这次判断的依据"]')!;
  expect(evidence.children[0]?.textContent).toContain('答错');
  expect(evidence.children[1]?.textContent).toContain('有独立作答');
  expect(evidence.querySelectorAll('button')).toHaveLength(2);
  await click('其实还没真稳');
  recorded('feel_shaky');
  expect(posts).toHaveLength(1);
  await undo();
  posts.length = 0;
  await click(verify);
  recorded('feel_solid_verify');
  expect(posts[1]).toEqual({ path: quick, body: { requestId: expect.any(String), count: 1 } });
  if (graph) expect(navigate).toHaveBeenCalledWith('/papers/verify');
  else expect(location.pathname).toBe('/papers/verify');
  expect(view.container.textContent).toContain(badge);
  await undo();
});

it.each([['prior_belief', '由相关题推估'], ['unknown', '尚待实测']] as const)('教材也能如实说明 %s', async (belief, label) => {
  await mount(textbook, { belief });
  await click('近错待固');
  expect(view.container.querySelector('.mastery-evidence')?.textContent).toContain(label);
});

it('无独立题时说明情况，仍能撤回', async () => {
  const navigate = vi.fn();
  await mount(concept(navigate), { empty: true });
  await click('薄弱 · 独立作答 2 次');
  await click(verify);
  expect(navigate).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain('暂时没有合适的独立题');
  await undo();
});

it('出题失败后保留原位重试入口，且重试时不重复写入纠偏', async () => {
  const navigate = vi.fn();
  await mount(concept(navigate), { failQuickOnce: true });
  await click('薄弱 · 独立作答 2 次');
  await click(verify);
  expect(navigate).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain('暂时没能出题，稍后再试');
  expect(posts.map(p => p.path)).toEqual([endpoint, quick]);
  await click(verify);
  expect(posts.map(p => p.path)).toEqual([endpoint, quick, quick]);
  expect(navigate).toHaveBeenCalledWith('/papers/verify');
  await undo();
});

it.each([false, true])('今天按候选换卡，撤回后恢复原卡，候选为空 %s', async noNext => {
  await mount(<TodaySurface />, { noNext });
  const reason = view.container.querySelector('.tv2-focus-why > .tv2-why-row');
  expect(reason?.textContent).toBe(`${first.reason} ${swap}`);
  expect(reason?.querySelector('button')?.textContent).toBe(swap);
  await click(swap);
  recorded('feel_solid_verify');
  const focus = () => view.container.querySelector('[aria-label="今日主焦点"] h2')?.textContent;
  if (noNext) expect(view.container.textContent).toContain('暂时没有下一项推荐');
  else expect(focus()).toBe(next.title);
  expect(view.container.textContent).not.toContain(swap);
  await undo();
  expect(focus()).toBe(first.title);
});

it('有后续安排时优先换入下一项，撤回后顺序不变', async () => {
  await mount(<TodaySurface />, { scheduledNext: true });
  const order = () => [...view.container.querySelectorAll('.tv2-focus h2, .tv2-ready-copy strong')].map(el => el.textContent);
  expect(order()).toEqual([first.title, next.title]);
  await click(swap);
  expect(order()).toEqual([next.title]);
  await undo();
  expect(order()).toEqual([first.title, next.title]);
});

it('换卡写入失败保留原卡', async () => {
  await mount(<TodaySurface />, { rejectWrite: true });
  await click(swap);
  expect(view.container.textContent).toContain(swap);
  expect(view.container.querySelector('.m3-toast-undo')).toBeNull();
});

it('撤回失败时不假装恢复', async () => {
  await mount(<TodaySurface />, { rejectUndo: true });
  await click(swap);
  await undo();
  expect(view.container.querySelector('[aria-label="今日主焦点"] h2')?.textContent).toBe(next.title);
});
