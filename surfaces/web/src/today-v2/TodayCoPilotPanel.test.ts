import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { TodayCoPilotPanel, type TodayCoPilotPanelProps } from './TodayCoPilotPanel';

const baseProps: TodayCoPilotPanelProps = {
  day: '2026-12-07',
  timeZone: 'Asia/Shanghai',
  offline: false,
  onCompanionHandoff: () => {},
};

const renderPanel = (overrides: Partial<TodayCoPilotPanelProps> = {}) =>
  renderToStaticMarkup(createElement(TodayCoPilotPanel, { ...baseProps, ...overrides }));

it('renders zero ERP forms or input controls in idle state and omits empty copilot disclosure', () => {
  const html = renderPanel({ homeworkTriage: { activeSchoolwork: [] }, schoolStorm: null, preClassHook: null });
  expect(html).not.toMatch(/<form\b/i);
  expect(html).not.toMatch(/<input\b/i);
  expect(html).not.toContain('校园共驾 · 作业核销与突发减压');
  expect(html).toContain('离屏带走 · 口袋折叠卡与 5 分钟通勤音频');
});

it('renders active storm protection banner with one-click retract and zero inputs', () => {
  const stormRule = {
    id: '01J00000000000000000000001',
    rev: 1,
    data: { kind: 'storm', date: '2026-12-07', until: '2026-12-08', note: '发烧缺课两天', severity: 'missed_class' as const },
  };
  const html = renderPanel({
    schoolStorm: { kind: 'storm', date: '2026-12-07', until: '2026-12-08', note: '发烧缺课两天', severity: 'missed_class' },
    stormRule,
    onRetractStorm: () => {},
  });
  expect(html).not.toMatch(/<form\b/i);
  expect(html).not.toMatch(/<input\b/i);
  expect(html).toContain('缺课补位保护生效中');
  expect(html).toContain('发烧缺课两天');
  expect(html).toContain('解除保护');
});

it('renders quiet active schoolwork chips, companion handoff prompt, and pre-class hook without forms', () => {
  const html = renderPanel({
    homeworkTriage: { activeSchoolwork: [{ topic: '导数单调性大卷', minutes: 30 }] },
    preClassHook: {
      durationSec: 90,
      topic: '函数极值',
      headline: '听课抓手',
      bullets: [{ kind: 'trap', text: '先检查定义域边界' }],
    },
  });
  expect(html).not.toMatch(/<form\b/i);
  expect(html).not.toMatch(/<input\b/i);
  expect(html).toContain('已核销：导数单调性大卷 · 30 分钟');
  expect(html).toContain('有校内作业或突发情况，直接和同伴说一声即可自动调整今日安排');
  expect(html).toContain('和同伴说一声');
  expect(html).toContain('课前 90 秒抓手');
  expect(html).toContain('函数极值');
});
