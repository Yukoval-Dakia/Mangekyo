// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { api } from '../api.ts';
import { dismissUndoToast, UndoToastHost } from '../ui/UndoToast.tsx';
import { ExamPacingMirrorCard, PacingOpeningReminder } from './ExamPacingMirror.tsx';
import type { WorkbookV2Attempt } from './types.ts';

vi.mock('../api.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../api.ts')>(), requestId: () => 'request-1', api: vi.fn(),
}));

const attempt: WorkbookV2Attempt = { id: 'a1', rev: 1, requestId: 'attempt-1', submittedAt: '2026-12-05T09:00:00Z' };
const anchor = { attemptId: attempt.id, attemptRev: 1 };
const positive = { ...anchor, position: 7, summaryLabel: '及时跳过难题，为后段稳拿分留出了时间。' };
const bottleneck = { ...anchor, position: 4, summaryLabel: '超时挤压了末段检查窗口。' };
const tradeoff = { slowerAttemptId: 'a1', fasterAttemptId: 'a2', summaryLabel: '多用的时间没有带来相应的得分。' };
const ready = {
  status: 'ready', positiveStrategyExamples: [positive], bottleneckItems: [bottleneck], crossAttemptTradeoffs: [tradeoff],
};
const reminder = { paperId: 'p1', id: 'r1', rev: 1, attemptId: 'a1', line: '上次第 7 题及时跳过难题，为后段稳拿分留出了时间。' };
const path = '/papers/p1/exam-pacing-reminder';
const review = '/papers/exam-pacing?paperId=p1';
const opening = '/papers/exam-pacing?paperId=p2&view=opening';
const permission = '/papers/p1/attempts/a1/research-permission';
const card = <ExamPacingMirrorCard paperId="p1" attempt={attempt} />;
const start = <PacingOpeningReminder paperId="p2" />;
const writes = () => vi.mocked(api).mock.calls.filter(([, options]) => options?.method);
let responses: Record<string, unknown>;

describe('MAN-160 整卷配速镜像与跨场策略迁移', () => {
  beforeEach(() => {
    responses = {
      '/today': { campaignState: { phase: 'steady', daysSinceExam: null }, postExamAutopsy: { state: 'none' } },
      [review]: ready, [opening]: { activeReminder: reminder }, [permission]: { allowed: true, revision: 1 },
      [path]: { ...reminder, undo_token: 'command-1' }, [path + '/undo']: { status: 'undone' },
    };
    vi.mocked(api).mockImplementation(async url => {
      const value = responses[url.startsWith('/today?timeZone=') ? '/today' : url];
      if (!value) throw new Error('暂时不可用');
      return value;
    });
  });
  afterEach(() => {
    dismissUndoToast();
    vi.clearAllMocks();
  });

  it('只展示所选考次，先肯定再提示一处瓶颈，最多三行且没有问卷和图表', async () => {
    responses[review] = {
      ...ready,
      positiveStrategyExamples: [{ ...positive, attemptId: 'a2', summaryLabel: '另一场' }, positive],
      bottleneckItems: [{ ...bottleneck, attemptRev: 2, summaryLabel: '其他版本' }, bottleneck, bottleneck],
    };
    const view = await mountComponent(card);
    const lines = [...view.container.querySelectorAll('p')].map(p => p.textContent);
    expect(lines).toEqual(['第 7 题' + positive.summaryLabel, '第 4 题' + bottleneck.summaryLabel]);
    expect(view.container.querySelectorAll('button')).toHaveLength(1);
    expect(view.container.querySelector('button')?.textContent).toBe('下次开整卷前用这句提醒我');
    expect(view.container.querySelector('form,input,textarea,select,canvas,svg,table,[role="slider"]')).toBeNull();
    expect(view.container.textContent).not.toMatch(/分钟|秒|排名|百分位/);
    expect(writes()).toHaveLength(0);
    await view.unmount();
  });

  it.each([[true, bottleneck.summaryLabel], [false, tradeoff.summaryLabel]] as const)(
    '只剩瓶颈或取舍时如实呈现，不把失误当正向经验保存 %s', async (hasItem, expected) => {
      responses[review] = { ...ready, positiveStrategyExamples: [], bottleneckItems: hasItem ? [bottleneck] : [] };
      const view = await mountComponent(card);
      expect(view.container.textContent).toContain(expected);
      expect(view.container.querySelector('button')).toBeNull();
      await view.unmount();
    },
  );

  it.each([
    { ...ready, status: 'unknown', activeReminder: reminder },
    { status: 'ready', positiveStrategyExamples: [], bottleneckItems: [], crossAttemptTradeoffs: [] },
    null,
  ])('证据不足、空结果或读取失败时静默 %#', async data => {
    responses[review] = data;
    const view = await mountComponent(card);
    expect(view.container.childElementCount).toBe(0);
    expect(writes()).toHaveLength(0);
    await view.unmount();
  });

  it.each([
    { campaignState: { phase: 'decompress', daysSinceExam: 1 }, postExamAutopsy: { state: 'none' } },
    { campaignState: { phase: 'steady', daysSinceExam: 1 } },
    { examTaper: { stage: 'quiet' } }, { paused: true }, null,
  ])('解压首日、考前安静期、关怀暂停或今天不可读时两处都静默 %#', async today => {
    responses['/today'] = today;
    const view = await mountComponent(<>{card}{start}</>);
    expect(view.container.childElementCount).toBe(0);
    expect(vi.mocked(api).mock.calls.every(([url]) => url.startsWith('/today?timeZone='))).toBe(true);
    await view.unmount();
  });

  it('解压首日结束可自然复盘，返卷的 48h 窗口独立', async () => {
    responses['/today'] = { campaignState: { phase: 'decompress', daysSinceExam: 2 }, postExamAutopsy: { state: 'window' } };
    const view = await mountComponent(card);
    expect(view.container.textContent).toContain(positive.summaryLabel);
    await view.unmount();
  });

  it('本卷没有预计用时，采用已核验的回访得分，其他卷的提醒不阻止保存', async () => {
    responses[review] = {
      ...ready, positiveStrategyExamples: [], activeReminder: { ...reminder, paperId: 'p2' },
    };
    const submitted: WorkbookV2Attempt = { ...attempt, examTimeValue: {
      method_version: 'plan/exam-pacing@2', kind: 'observed', paper: { id: 'p1', rev: 1 }, attempt_ref: { id: 'a1', rev: 1 },
      total_duration_ms: 1000, summary: '回访得分',
      items: [{ item_id: 'q1', position: 1, effective_duration_ms: 1000, state: 'recovered-skip' }],
    } };
    const view = await mountComponent(<ExamPacingMirrorCard paperId="p1" attempt={submitted} />);
    expect(view.container.textContent).toContain('第 1 题先跳过，回头再做时拿到了分。');
    expect(view.container.querySelector('.wbv2-pacing-carry')).not.toBeNull();
    await view.unmount();
  });

  it.each([
    { ...attempt, formalAssessment: { state: 'queued' } },
    { ...attempt, feedback: [{ questionId: 'q1', result: 'pending' }] },
  ])('批改未完成不发请求 %#', async pending => {
    const view = await mountComponent(<ExamPacingMirrorCard paperId="p1" attempt={pending} />);
    expect(view.container.childElementCount).toBe(0);
    expect(api).not.toHaveBeenCalled();
    await view.unmount();
  });

  it('已有教研授权时一键带走，只提交所选作答，撤回后恢复胶囊', async () => {
    const view = await mountComponent(<>{card}<UndoToastHost /></>);
    await clickElement(view.container.querySelector('.wbv2-pacing-carry')!);
    expect(writes()).toEqual([[path, { method: 'POST', body: { requestId: 'request-1', ...anchor, allowResearch: false } }]]);
    expect(view.container.querySelector('.wbv2-pacing-saved')).not.toBeNull();
    expect(view.container.querySelectorAll('.wbv2-pacing-lines p')).toHaveLength(3);
    await clickElement(view.container.querySelector('.m3-toast-undo')!);
    expect(writes()[1]).toEqual([path + '/undo', { method: 'POST', body: { undo_token: 'command-1' } }]);
    expect(view.container.querySelector('.wbv2-pacing-carry')).not.toBeNull();
    await view.unmount();
  });

  it('仅保存的作答必须另行明确确认，不自动 PUT 扩权', async () => {
    responses[permission] = { allowed: false, revision: 1 };
    const view = await mountComponent(card);
    await clickElement(view.container.querySelector('button')!);
    expect(writes()).toHaveLength(0);
    expect(view.container.textContent).toContain('一并撤销本次授权');
    expect(view.container.querySelector('button')?.textContent).toBe('允许这次作答用于后台教研并保存');
    await clickElement(view.container.querySelector('button')!);
    expect(writes()).toEqual([[path, { method: 'POST', body: { requestId: 'request-1', ...anchor, allowResearch: true } }]]);
    await view.unmount();
  });

  it('保存失败不误报成功，保留重试入口', async () => {
    responses[path] = null;
    const view = await mountComponent(card);
    await clickElement(view.container.querySelector('button')!);
    expect(view.container.querySelector('.wbv2-pacing-saved')).toBeNull();
    expect(view.container.querySelector('.wbv2-pacing-carry')).not.toBeNull();
    await view.unmount();
  });

  it('本卷已有提醒不重复保存，下一张新卷只读一行提示', async () => {
    responses[review] = { ...ready, activeReminder: reminder };
    const view = await mountComponent(card);
    expect(view.container.querySelector('button')).toBeNull();
    await view.rerender(start);
    expect(view.container.querySelector('[role="note"]')?.textContent).toBe(reminder.line);
    expect(view.container.querySelector('[role="dialog"],button,form')).toBeNull();
    expect(api).toHaveBeenCalledWith(opening, expect.objectContaining({ cache: 'no-store' }));
    await view.unmount();
  });

  it.each([{ activeReminder: null }, { status: 'unknown', activeReminder: reminder }])('没有可用经验时卷首不留占位 %#', async data => {
    responses[opening] = data;
    const view = await mountComponent(start);
    expect(view.container.childElementCount).toBe(0);
    await view.unmount();
  });
});
