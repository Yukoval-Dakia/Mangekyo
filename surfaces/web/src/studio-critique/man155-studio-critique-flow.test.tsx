// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, pressKey, setInputValue } from '../__tests__/dom-harness.ts';
import { consumePendingCompanionBacktrace } from '../shell/desk-lens-events';
import { dismissUndoToast, UndoToastHost } from '../ui/UndoToast';
import { StudioCritiqueSurface } from './StudioCritiqueSurface.tsx';

const id = 'man155';
const body = '实验存在误差。';
const brief = {
  id, title: '为什么实验总有误差？', stage: 'brief', brief: { goal: '分析误差' }, spine: null,
  drafts: [], summaryMarkdown: '实验报告', allowedNextLayers: ['macro'],
};
const locked = { ...brief, stage: 'spine', spine: { thesisOrGoal: '误差' } };
const draft = { version: 0, body, annotations: [] };
const submitted = { ...locked, stage: 'draft', drafts: [draft] };
const note = { id: 'a1', layer: 'macro', quote: body, observation: '缺少误差来源。', promptQuestion: '主因是什么？' };

function reviewed(layer: string, observation: string, allowedNextLayers: string[]) {
  return {
    ...submitted,
    drafts: [{ ...draft, annotations: [{ ...note, layer, observation }] }],
    allowedNextLayers,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('MAN-155 新建作品后先锁主干，再在同一稿逐层请求红笔批注，学情只传陪伴选择', async () => {
  const steps = [
    { op: 'create', project: brief },
    { op: 'lock_spine', project: locked },
    { op: 'draft', project: submitted },
    { op: 'critique', layer: 'macro', project: reviewed('macro', note.observation, ['macro', 'meso']) },
    { op: 'critique', layer: 'meso', project: reviewed('meso', '段落之间缺少过渡。', ['macro', 'meso', 'micro']) },
    { op: 'critique', layer: 'micro', project: reviewed('MICRO', '用词还可更准确。', ['macro', 'meso', 'micro']) },
  ];
  const posts: Record<string, unknown>[] = [];
  const statuses: number[] = [];
  const readiness: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/api/learner/autonomy-readiness')) {
      readiness.push(url);
      return Response.json({
        decision: { calmLabel: '自动' }, craftFirst: { prompt: '先试一试', escapeActionLabel: '查看引导' },
        selfCheckLens: [], soloFlight: { durationMinutes: 5, exitActionLabel: '结束' },
      });
    }
    if (url !== '/api/studio-critique/projects') return Response.json({});
    if (init?.method !== 'POST') {
      return Response.json({ projects: [{ ...locked, id: 'older', title: '旧作品' }] });
    }
    const action = JSON.parse(String(init.body)) as Record<string, unknown>;
    const step = steps[posts.length];
    posts.push(action);
    const valid = step && action.op === step.op && action.layer === step.layer && (action.op === 'create' || action.id === id);
    const status = valid ? 201 : 400;
    statuses.push(status);
    return Response.json(valid ? { project: step.project } : { error: '操作顺序不符' }, { status });
  });

  const view = await mountComponent(createElement(StudioCritiqueSurface));
  const button = (label: string) => [...view.container.querySelectorAll('button')].find(el => el.textContent === label);
  const press = (label: string) => clickElement(button(label)!);
  try {
    expect(view.container.textContent).toContain('红笔批注（每轮最多 3 处）');
    expect(view.container.textContent).toContain('按「结构 → 段落 → 字句」挑出最值得先改的 3 处。');
    await press('新建作品');
    await setInputValue(view.container.querySelector('input')!, brief.title);
    await clickElement(button('确认创建')!);
    expect(view.container.querySelector('[aria-checked=true]')?.textContent).toContain(brief.title);
    await press('和同伴聊聊开题思路');
    expect(consumePendingCompanionBacktrace()).toMatchObject({ title: brief.title, summary: '作品目标：分析误差' });
    expect(posts).toHaveLength(1);
    const field = view.container.querySelector('textarea')!;
    expect(field.getAttribute('aria-label')).toBe('作品主干');
    await setInputValue(field, '误差\n现象\n  ');
    expect(button('确认并锁定主干')?.disabled).toBe(true);
    expect(view.container.textContent).toContain('至少两个结构要点');
    expect(button('提交新稿')).toBeUndefined();
    await setInputValue(field, '误差\n现象\n原因');
    expect(button('确认并锁定主干')?.disabled).toBe(false);
    await press('确认并锁定主干');
    expect(posts[1]).toEqual({ op: 'lock_spine', id, thesis: '误差', structureNodes: ['现象', '原因'] });
    expect(field.value).toBe('');
    expect(button('提交新稿')?.disabled).toBe(true);
    expect(button('请求结构批注')).toBeUndefined();
    await setInputValue(field, body);
    await press('提交新稿');
    expect(posts[2]).toEqual({ op: 'draft', id, body });
    await press('请求结构批注');
    const panel = view.container.querySelector('aside')!;
    expect(panel.querySelector('blockquote')?.textContent).toBe(body);
    expect(panel.textContent).toContain(note.observation);
    expect(panel.textContent).toContain(note.promptQuestion);
    await press('请求段落批注');
    expect(panel.textContent).toContain('段落之间缺少过渡。');
    await press('请求字句批注');
    expect(panel.textContent).toContain('用词还可更准确。');
    expect(panel.textContent).not.toContain('请求');
    expect(statuses).toEqual(steps.map(() => 201));

    await press('独立演练');
    await press('切回全托陪伴');
    expect(readiness).toEqual([
      '/api/learner/autonomy-readiness?override=auto',
      '/api/learner/autonomy-readiness?override=full_support',
    ]);
  } finally {
    await view.unmount();
  }
});

it('MAN-155 未提供可用层级时，只对尚无批注的草稿提供结构批注', async () => {
  const projects = [
    { ...submitted, allowedNextLayers: undefined },
    { ...reviewed('macro', note.observation, []), id: 'reviewed', title: '已批注' },
  ];
  vi.stubGlobal('fetch', async () => Response.json({ projects }));
  const view = await mountComponent(createElement(StudioCritiqueSurface));
  try {
    expect(view.container.textContent).toContain('请求结构批注');
    expect(view.container.querySelector('select')).toBeNull();
    const reviewedProject = view.container.querySelectorAll('[role=radio]')[1]!;
    expect(reviewedProject.textContent).toContain('已批注');
    await clickElement(reviewedProject);
    expect(reviewedProject.getAttribute('aria-checked')).toBe('true');
    expect(view.container.textContent).toContain(note.observation);
    expect(view.container.textContent).not.toContain('请求结构批注');
  } finally {
    await view.unmount();
  }
});

it('MAN-155 写入新作品后，晚到的旧列表快照不会覆盖已确认的新作品', async () => {
  let resolveAutonomy!: (res: Response) => void;
  const autonomyPending = new Promise<Response>(resolve => { resolveAutonomy = resolve; });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/api/learner/autonomy-readiness')) return autonomyPending;
    if (url === '/api/studio-critique/projects' && init?.method === 'POST') {
      return Response.json({ project: brief }, { status: 201 });
    }
    if (url === '/api/studio-critique/projects') {
      return Response.json({ projects: [{ ...locked, id: 'older', title: '旧作品' }] });
    }
    return Response.json({});
  });
  const view = await mountComponent(createElement(StudioCritiqueSurface));
  const button = (label: string) => [...view.container.querySelectorAll('button')].find(el => el.textContent === label);
  try {
    await clickElement(button('新建作品')!);
    await setInputValue(view.container.querySelector('input')!, brief.title);
    await clickElement(button('确认创建')!);
    expect(view.container.querySelector('[aria-checked=true]')?.textContent).toContain(brief.title);
    resolveAutonomy(Response.json({
      decision: { calmLabel: '自动' }, craftFirst: { prompt: '先试一试', escapeActionLabel: '查看引导' },
      selfCheckLens: [], soloFlight: { durationMinutes: 5, exitActionLabel: '结束' },
    }));
    await flushMicrotasks(8);
    const projects = [...view.container.querySelectorAll('[role=radio]')];
    expect(projects.map(p => p.textContent)).toEqual(['旧作品（已定主干）', brief.title + '（开题简报）']);
    expect(projects[1]?.getAttribute('aria-checked')).toBe('true');
    await clickElement(button('独立演练')!);
    expect(view.container.textContent).toContain('自动');
  } finally {
    await view.unmount();
  }
});

it.each(['essay', 'research', 'project', 'code', undefined])('MAN-339 按体裁 %s 显示读者视角，保留原有请求和选中状态', async kind => {
  const project = { ...brief, kind };
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== '/api/studio-critique/projects') return Response.json({});
    if (init?.method !== 'POST') return Response.json({ projects: [project] });
    const action = JSON.parse(String(init.body));
    posts.push(action);
    return Response.json({ project: { ...project, activeLens: action.lens } }, { status: 201 });
  });
  const view = await mountComponent(createElement(StudioCritiqueSurface));
  const label = kind === 'code' ? '半年后维护者' : '半年后的自己';
  const button = () => [...view.container.querySelectorAll('button')].find(el => el.textContent === label);
  try {
    expect(view.container.textContent).toContain('审稿人');
    expect(view.container.textContent).toContain('外行读者');
    expect(view.container.textContent).not.toContain(kind === 'code' ? '半年后的自己' : '半年后维护者');
    expect(button()?.getAttribute('aria-pressed')).toBe('false');
    await clickElement(button()!);
    expect(posts).toEqual([{ op: 'lens', id, lens: 'future_maintainer' }]);
    expect(button()?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.textContent).toContain('已切换读者视角');
  } finally {
    await view.unmount();
  }
});

it('MAN-155 作品写入按序串行提交，防止乱序响应回退已保存的新稿', async () => {
  let resolveDraft!: (res: Response) => void;
  const draftPending = new Promise<Response>(resolve => { resolveDraft = resolve; });
  const ops: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/studio-critique/projects' && init?.method === 'POST') {
      const action = JSON.parse(String(init.body)) as { op: string; lens?: string };
      ops.push(action.op);
      if (action.op === 'draft') return draftPending;
      return Response.json({ project: { ...submitted, activeLens: action.lens ?? 'reviewer' } }, { status: 201 });
    }
    if (url === '/api/studio-critique/projects') return Response.json({ projects: [locked] });
    return Response.json({});
  });
  const view = await mountComponent(createElement(StudioCritiqueSurface));
  const button = (label: string) => [...view.container.querySelectorAll('button')].find(el => el.textContent === label);
  try {
    await setInputValue(view.container.querySelector('textarea')!, body);
    await clickElement(button('提交新稿')!);
    await clickElement(button('审稿人')!);
    expect(ops).toEqual(['draft']);
    resolveDraft(Response.json({ project: submitted }, { status: 201 }));
    await flushMicrotasks(12);
    expect(ops).toEqual(['draft', 'lens']);
    expect(view.container.textContent).toContain('请求结构批注');
  } finally {
    await view.unmount();
  }
});

it('MAN-161 可以取消起笔，空标题与输入法选字都不会建作品，回车仅提交修整后的标题', async () => {
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', async (_: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json({});
    posts.push(JSON.parse(String(init.body)));
    return Response.json({ project: brief });
  });
  const view = await mountComponent(createElement(StudioCritiqueSurface));
  const press = (label: string) => clickElement([...view.container.querySelectorAll('button')].find(el => el.textContent === label)!);
  try {
    await press('新建作品');
    await press('取消');
    expect(view.container.querySelector('input')).toBeNull();
    await press('新建作品');
    const input = view.container.querySelector('input')!;
    await setInputValue(input, '   ');
    await pressKey(input, 'Enter');
    expect(view.container.querySelector('button[disabled]')?.textContent).toContain('确认创建');
    await setInputValue(input, '  ' + brief.title + '  ');
    await pressKey(input, 'Enter', { isComposing: true });
    await act(async () => { input.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    await pressKey(input, 'Enter');
    expect(posts).toEqual([]);
    await act(async () => { input.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await pressKey(input, 'Enter');
    expect(posts).toEqual([expect.objectContaining({ op: 'create', title: brief.title })]);
    expect(view.container.querySelector('input')).toBeNull();
  } finally {
    await view.unmount();
  }
});

it('MAN-302 提交前核对作品版本，撤回后重新展示主干', async () => {
  const calls: string[] = [];
  let undone = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') calls.push(url);
    if (url === '/api/commands/saved/undo') {
      undone = true;
      return Response.json({ status: 'undone' });
    }
    if (url !== '/api/studio-critique/projects') return Response.json({});
    if (init?.method !== 'POST') return Response.json({ projects: [{ ...locked, rev: undone ? 4 : 2 }] });
    expect(JSON.parse(String(init.body))).toMatchObject({ op: 'draft', expectedRev: 2 });
    return Response.json({ project: { ...submitted, rev: 3 }, undo_token: 'saved' }, { status: 201 });
  });
  const view = await mountComponent(createElement('div', null, createElement(StudioCritiqueSurface), createElement(UndoToastHost)));
  const button = (label: string) => [...view.container.querySelectorAll('button')].find(el => el.textContent === label);
  try {
    await setInputValue(view.container.querySelector('textarea')!, body);
    await clickElement(button('提交新稿')!);
    expect(button('请求结构批注')).toBeDefined();
    await clickElement(button('撤回')!);
    expect(calls).toEqual(['/api/studio-critique/projects', '/api/commands/saved/undo']);
    expect(button('请求结构批注')).toBeUndefined();
  } finally {
    await view.unmount();
    dismissUndoToast();
  }
});
