// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mountComponent } from './__tests__/dom-harness.ts';
import { api } from './api';
import { RhythmPanel, type StrategicAlignmentView } from './me-v2/RhythmPanel';
import { TodayCoPilotPanel } from './today-v2/TodayCoPilotPanel';

vi.mock('./api', async original => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));

it('MAN-312 今天和我只在交来的材料达到减负阈值时提示，纯线上交卷没有减负提示', async () => {
  const alignment = (relievedChapters: StrategicAlignmentView['schoolPulse']['relievedChapters']): StrategicAlignmentView => ({
    campaignArc: {
      phase: 'sync', daysToExam: null, activeDormantScopeIds: [],
      policy: { label: '日常稳步', description: '按日常节奏学习。' },
    },
    capacityLedger: { stopLossOrder: null }, alignmentBrief: null,
    schoolPulse: { relievedChapters, lookaheadPaving: [] },
  });
  const panels = (key: string) => (
    <div key={key}>
      <TodayCoPilotPanel day="2026-12-07" timeZone="Asia/Shanghai" offline={false} examQuiet onCompanionHandoff={() => {}} />
      <RhythmPanel campaignRecommendation={{ recommended: 'steady' }} />
    </div>
  );
  vi.mocked(api).mockResolvedValue(alignment([]));
  const view = await mountComponent(panels('digital'));
  try {
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual([
      expect.stringContaining('/strategic/alignment?'), expect.stringContaining('/strategic/alignment?'),
    ]);
    expect(view.container.textContent).toContain('按日常节奏学习。');
    expect(view.container.textContent).not.toMatch(/根据照片|在学校经常练习|重复练习|减少练习量/);

    vi.mocked(api).mockResolvedValue(alignment([{ chapterId: 'seq', label: '数列' }]));
    await view.rerender(panels('returned-paper'));
    for (const selector of ['.tv2-copilot', '.sd-panel']) {
      const text = view.container.querySelector(selector)?.textContent;
      expect(text).toContain('参考你交来的材料，今天会少安排一些「数列」的重复练习。');
      expect(text).not.toMatch(/根据照片|在学校经常练习/);
    }
  } finally {
    await view.unmount();
  }
});
