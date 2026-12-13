// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, setInputValue } from './__tests__/dom-harness.ts';
import { ClassroomRoom } from './classroom.tsx';
import { ClassroomStart } from './classroom-start.tsx';
import { TodaySurface } from './today-v2/TodaySurface.tsx';
import { dismissUndoToast, UndoToastHost } from './ui/UndoToast.tsx';

const apiMock = vi.hoisted(() => vi.fn());
const rememberedStore = vi.hoisted(() => new Map<string, string>());

vi.mock('./api', async importOriginal => {
  const actual = await importOriginal<typeof import('./api')>();
  return {
    ...actual,
    api: apiMock,
    requestId: () => 'req-man149',
    submissionId: () => 'sub-man149',
    remember: (key: string, value: string) => {
      rememberedStore.set(key, value);
    },
    remembered: (key: string) => rememberedStore.get(key) ?? null,
  };
});

vi.mock('./ClassroomCopilotPane', () => ({ ClassroomCopilotPane: () => null }));
vi.mock('./today-v2/ExamTaperToday', () => ({ ExamTaperSection: () => null }));
vi.mock('./today-v2/TodayCoPilotPanel', () => ({ TodayCoPilotPanel: () => null }));

const MOCK_SETTINGS = {
  providers: [{
    id: 'acc-1',
    protocol: 'openai',
    baseUrl: 'https://api.example.com',
    model: 'gpt-test',
    reasoningEffort: 'medium',
  }],
  routes: { companion: 'acc-1' },
  activeProviderId: 'acc-1',
} as never;

const MOCK_TEMPLATES = [
  {
    templateId: 'predict_counterexample_check',
    version: 1,
    name: '预测-反例-独立检验',
    goal: '直觉优先',
    disciplineTags: ['stem'],
    observationRequirements: [],
    steps: [],
    author: 'co_created' as const,
  },
  {
    templateId: 'worked_faded_independent',
    version: 2,
    name: '样例-渐隐-独立完成',
    goal: '边练边讲',
    disciplineTags: ['stem'],
    observationRequirements: [],
    steps: [],
    author: 'co_created' as const,
  },
  {
    templateId: 'teach_companion_transfer',
    version: 1,
    name: '费曼教导-独立迁移检验',
    goal: '重难点速过',
    disciplineTags: ['general'],
    observationRequirements: [],
    steps: [],
    author: 'co_created' as const,
  },
];

afterEach(() => {
  apiMock.mockReset();
  rememberedStore.clear();
  dismissUndoToast();
  history.replaceState(null, '', '/');
});

it('MAN-252 keeps the pending first lesson preview out of the interactive handout', async () => {
  apiMock.mockImplementation(async (path: string) => path === '/classrooms/room' ? {
    id: 'room', rev: 1, topic: '惯性', sessionId: 'session', minutes: 3, status: 'active', steps: [],
    generation: 'pending', isDay1FirstLesson: true,
    handout: { version: 2, rev: 1, blocks: [{ id: 'a', title: '预览', kind: 'explanation', markdown: '占位', status: 'presented' }] },
  } : { running: [], recentTools: [] });
  const view = await mountComponent(<ClassroomRoom id="room" />);
  expect(view.container.querySelector('.classroom-progress')).not.toBeNull();
  expect(view.container.textContent).not.toContain('占位');
  expect(view.container.textContent).not.toContain('打印讲义');
  await view.unmount();
});

it('MAN-292 有进行中的课堂时，仍能从顶栏临时约课', async () => {
  apiMock.mockImplementation(async (path: string) => {
    if (path === '/classrooms?status=active') return { items: [{ id: 'room', topic: '惯性' }] };
    if (path === '/review') return [];
    return { items: [], templates: MOCK_TEMPLATES };
  });
  const view = await mountComponent(<ClassroomStart settings={MOCK_SETTINGS} />);
  try {
    await flushMicrotasks(8);
    expect(view.container.querySelector('.classroom-ready-card')?.textContent).toContain('惯性');
    const buttons = [...view.container.querySelectorAll('button')].filter(b => b.textContent?.includes('临时约课'));
    expect(buttons).toHaveLength(1);
    await clickElement(buttons[0]!);
    expect(view.container.querySelector('textarea[aria-label="这节课想学什么"]')).not.toBeNull();
  } finally {
    await view.unmount();
  }
});

describe('MAN-149 interactive DOM: zero-form classroom launch & 1-click lighter task replacement with UndoToast', () => {
  it('renders 2 pill groups (rhythm intent + snapped duration) with zero <select> or checkbox forms and launches cleanly', async () => {
    const postBodies: unknown[] = [];
    apiMock.mockImplementation(async (path: string, init?: { method?: string; body?: unknown }) => {
      if (path === '/study-method-templates') {
        return { templates: MOCK_TEMPLATES, recommendedTemplateId: 'predict_counterexample_check' };
      }
      if (path.startsWith('/classrooms?')) return { items: [] };
      if (path.startsWith('/today?')) return { assumedMinutes: 12, totalMinutes: 12, items: [] };
      if (path === '/review') return [];
      if (path === '/classrooms' && init?.method === 'POST') {
        postBodies.push(init.body);
        return { id: 'room-man149', topic: '牛顿第二定律受力分析' };
      }
      return {};
    });

    const onNavigate = vi.fn();
    const mounted = await mountComponent(<ClassroomStart settings={MOCK_SETTINGS} onNavigate={onNavigate} />);
    await flushMicrotasks(8);

    expect(mounted.container.textContent).toContain('教研团还在等你交入第一份学习资料');
    const openButtons = [...mounted.container.querySelectorAll('button')].filter(b => b.textContent?.includes('临时约课'));
    expect(openButtons).toHaveLength(1);
    await clickElement(openButtons[0]!);
    await flushMicrotasks(4);

    // Zero <select> and zero engineering checkboxes inside the custom launch modal
    expect(mounted.container.querySelectorAll('select')).toHaveLength(0);
    expect(mounted.container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);

    // Default duration snapped to 10分 from Today's 12-minute budget
    const tenMinPill = Array.from(mounted.container.querySelectorAll('[role="radio"]')).find(el => el.textContent?.trim() === '10分');
    expect(tenMinPill?.getAttribute('aria-checked')).toBe('true');

    // Switch rhythm intent to 边练边讲 and duration to 35分
    const practicePill = Array.from(mounted.container.querySelectorAll('[role="radio"]')).find(el => el.textContent?.trim() === '边练边讲');
    const longPill = Array.from(mounted.container.querySelectorAll('[role="radio"]')).find(el => el.textContent?.trim() === '35分');
    expect(practicePill).toBeTruthy();
    expect(longPill).toBeTruthy();
    await clickElement(practicePill!);
    await clickElement(longPill!);

    const textarea = mounted.container.querySelector('textarea');
    expect(textarea).toBeTruthy();
    await setInputValue(textarea!, '牛顿第二定律受力分析');

    const submitBtn = Array.from(mounted.container.querySelectorAll('button[type="submit"]'))[0];
    expect(submitBtn).toBeTruthy();
    await clickElement(submitBtn!);
    await flushMicrotasks(6);

    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      topic: '牛顿第二定律受力分析',
      minutes: 35,
      studyMethodTemplateId: 'worked_faded_independent',
      studyMethodTemplateVersion: 2,
    });
    expect(onNavigate).toHaveBeenCalledWith('/classroom/room-man149');
    await mounted.unmount();
  });

  it('replaces a Today task with the lightest alternative in 1 click and retracts via UndoToast', async () => {
    history.replaceState(null, '', '/today?adjust=1');
    const rulePayloads: unknown[] = [];
    apiMock.mockImplementation(async (path: string, init?: { method?: string; body?: unknown }) => {
      if (path.startsWith('/today?')) {
        return {
          day: '2026-12-09',
          timeZone: 'Asia/Shanghai',
          totalMinutes: 25,
          assumedMinutes: 25,
          budgetBasis: '约 25 分钟',
          resting: false,
          paused: false,
          protectedItems: [],
          items: [
            {
              candidate: {
                kind: 'exam',
                id: 'heavy-1',
                title: '波动光学综合大题',
                minutes: 25,
                topic: '物理',
                open: { kind: 'activity', id: 'PAPER-1', rev: 1 },
                reason: '主线训练',
              },
              why: ['主线训练'],
              actions: ['defer', 'replace'],
              isProtected: false,
            },
          ],
          manualItems: [],
          alternatives: [
            {
              kind: 'review',
              id: 'alt-20',
              title: '干涉条纹进阶 20 分钟',
              minutes: 20,
              topic: '物理',
              open: { kind: 'activity', id: 'PAPER-2', rev: 1 },
              reason: '中等负荷',
            },
            {
              kind: 'review',
              id: 'light-5',
              title: '5 分钟轻测',
              minutes: 5,
              topic: '物理',
              open: { kind: 'pack', id: 'pack/light', rev: 1 },
              reason: '低负荷切换',
            },
          ],
          rules: [],
          actions: ['rest'],
        };
      }
      if (path.startsWith('/classrooms?')) return { items: [] };
      if (path.startsWith('/memorize/')) return { personal: [], decks: [] };
      if (path === '/today/rules' && init?.method === 'POST') {
        rulePayloads.push(init.body);
        return { id: 'rule-replace-1', rev: 1 };
      }
      return {};
    });

    const mounted = await mountComponent(
      <>
        <TodaySurface mode="any" />
        <UndoToastHost />
      </>,
    );
    await flushMicrotasks(10);

    // Zero date inputs and zero <select> elements in TodayArrangementPanel
    expect(mounted.container.querySelectorAll('input[type="date"]')).toHaveLength(0);
    expect(mounted.container.querySelectorAll('select')).toHaveLength(0);

    const lighterBtn = Array.from(mounted.container.querySelectorAll('button')).find(b => b.textContent?.trim() === '换个轻点的');
    expect(lighterBtn).toBeTruthy();
    await clickElement(lighterBtn!);
    await flushMicrotasks(8);

    expect(rulePayloads).toHaveLength(1);
    expect(rulePayloads[0]).toMatchObject({
      expectedRev: null,
      data: { kind: 'replace', activityId: 'heavy-1', replacementId: 'light-5', date: '2026-12-09' },
    });
    expect(mounted.container.textContent).toContain('已换为更轻的「5 分钟轻测」');

    const undoBtn = Array.from(mounted.container.querySelectorAll('button')).find(b => b.textContent?.trim() === '撤回替换');
    expect(undoBtn).toBeTruthy();
    await clickElement(undoBtn!);
    await flushMicrotasks(8);

    expect(rulePayloads).toHaveLength(2);
    expect(rulePayloads[1]).toMatchObject({
      id: 'rule-replace-1',
      expectedRev: 1,
      data: null,
    });
    await mounted.unmount();
  });
});

it.each(['ready', 'pending'])('MAN-270 opens a complete %s handout even without step metadata', async generation => {
  const prompt = '如果合力为零，冰球的速度会变吗？';
  apiMock.mockImplementation(async (path: string) => path === '/classrooms/room' ? {
    id: 'room', rev: 1, topic: '惯性', sessionId: 'session', minutes: 3, status: 'active', steps: [],
    generation, isDay1FirstLesson: true, activeStepId: null,
    handout: { version: 2, rev: 1, blocks: [
      { id: 'a', title: '冰球', kind: 'explanation', markdown: '光滑冰面上的冰球保持速度。', status: 'presented' },
      { id: 'b', title: '检验', kind: 'question', questionRef: { source: 'inline', id: 'q', rev: 1 },
        snapshot: { prompt, kind: 'rubric' }, status: 'unpresented' },
    ] },
  } : { running: [], recentTools: [], patterns: [], turns: [] });
  const view = await mountComponent(<ClassroomRoom id="room" />);
  try {
    expect(view.container.querySelector('.classroom-progress')).toBeNull();
    expect(view.container.querySelector('.classroom-handout-pane')?.textContent).toContain(prompt);
    expect(view.container.querySelector('.classroom-question-input textarea')).not.toBeNull();
  } finally {
    await view.unmount();
  }
});

const rail = '光滑水平导轨间距 L=0.5 m';
const resistance = '导轨一端接电阻 R=0.4 Ω';
const stem = rail + '，' + resistance;
it.each([
  { question: { title: '磁场中导体棒的运动' }, prompt: stem, expected: '磁场中导体棒的运动' },
  { question: {}, prompt: stem, expected: rail },
  { question: {}, prompt: rail + ' ' + resistance, expected: rail + ' ' + resistance },
  { question: {}, prompt: '已知 f(x, y) = 1,000.5 × (x + y)，求其最大值。', expected: '已知 f(x, y) = 1,000.5 × (x + y)' },
  { question: {}, prompt: resistance + '。' + rail + '，求电流。', expected: resistance },
])('MAN-270 uses a readable title and preserves quantities in $expected', async ({ question, prompt, expected }) => {
  const posts: unknown[] = [];
  apiMock.mockImplementation(async (path: string, init?: { body?: unknown }) => {
    if (path === '/review') return [{ title: '物理期末卷', question, prompt }];
    if (path === '/classrooms') {
      posts.push(init?.body);
      return { id: 'room', topic: expected };
    }
    return { items: [], templates: [] };
  });
  const view = await mountComponent(<ClassroomStart settings={MOCK_SETTINGS} onNavigate={vi.fn()} />);
  try {
    await flushMicrotasks(8);
    const card = view.container.querySelector('.classroom-course-card')!;
    expect(card.querySelector('h3')?.textContent).toBe(expected);
    expect(card.textContent).not.toContain('物理期末卷');
    const launch = [...card.querySelectorAll('button')].find(b => b.textContent === '直接上课')!;
    await clickElement(launch);
    expect(posts).toEqual([expect.objectContaining({ topic: expected, ...(expected === prompt ? {} : { rationale: prompt }) })]);
  } finally {
    await view.unmount();
  }
});

it('MAN-270 allows unconfigured direct start only for the first classroom and blocks follow-up rooms', async () => {
  const emptySettings = { providers: [], routes: {}, activeProviderId: '' } as never;
  const mockFor = (history: readonly Record<string, unknown>[]) => apiMock.mockImplementation(async (path: string) => {
    if (path === '/review') return [{ title: '物理期末卷', question: { title: '磁场中导体棒的运动' }, prompt: stem }];
    if (path === '/classrooms?limit=20') return { items: history };
    return { items: [], templates: [] };
  });
  mockFor([]);
  const first = await mountComponent(<ClassroomStart settings={emptySettings} onNavigate={vi.fn()} />);
  try {
    await flushMicrotasks(8);
    const btn = [...first.container.querySelectorAll('button')].find(b => b.textContent === '直接上课') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(first.container.textContent).toContain('首课可以先做自查');
  } finally {
    await first.unmount();
  }
  mockFor([{ id: 'old-room', topic: '旧课', status: 'finished' }]);
  const followUp = await mountComponent(<ClassroomStart settings={emptySettings} onNavigate={vi.fn()} />);
  try {
    await flushMicrotasks(8);
    const btn = [...followUp.container.querySelectorAll('button')].find(b => b.textContent === '直接上课') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(followUp.container.textContent).toContain('请先在设置中配置可用模型');
  } finally {
    await followUp.unmount();
  }
});
