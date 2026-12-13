import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildDignityPivotPrompt,
  buildFeynmanPhaseSteps,
  DIGNITY_PIVOT_ACTIONS,
  DignityPivotBar,
} from './DignityPivotBar.tsx';

describe('DignityPivotBar', () => {
  it('exposes all 6 calm non-stigmatizing pivot actions and builds safe prompts', () => {
    expect(DIGNITY_PIVOT_ACTIONS.map(a => a.label)).toEqual([
      '换个例子或画张图',
      '只提示这一步',
      '先跳过',
      '看思路，明天再练',
      '我来教同伴',
      '手写草稿',
    ]);
    expect(DIGNITY_PIVOT_ACTIONS.find(a => a.id === 'one_step_scaffold')?.hintLevel).toBe('hint_l1');
    expect(DIGNITY_PIVOT_ACTIONS.find(a => a.id === 'lateral_angle')?.hintLevel).toBe('lateral_intuition');
    expect(DIGNITY_PIVOT_ACTIONS.find(a => a.id === 'stoploss_retest')?.hintLevel).toBe('solution');
    expect(DIGNITY_PIVOT_ACTIONS.find(a => a.id === 'pen_scratch')?.intent).toBe('pen_scratch');

    const lateral = buildDignityPivotPrompt('lateral_angle', { title: '第 1 题', prompt: '求匀速斜率', draft: '我想用图像' });
    expect(lateral).toContain('不剧透');
    expect(lateral).toContain('第 1 题');

    const scaffold = buildDignityPivotPrompt('one_step_scaffold', { title: '第 2 题', prompt: '列受力方程' });
    expect(scaffold).toContain('绝不给出完整解法或答案');

    const stoploss = buildDignityPivotPrompt('stoploss_retest', { title: '第 3 题' });
    expect(stoploss).toContain('约明日复测');
    expect(stoploss).toContain('不计掌握度');

    const feynman = buildDignityPivotPrompt('teach_companion', { title: '牛顿第一定律', draft: '合力为零速度不变' });
    expect(feynman).toContain('我给你讲一遍「牛顿第一定律」');
    expect(feynman).toContain('合力为零速度不变');

    expect(buildDignityPivotPrompt('defer_for_later', { title: '第 4 题' })).toBe('');
    expect(buildDignityPivotPrompt('pen_scratch', { title: '第 4 题' })).toBe('');

    const html = renderToStaticMarkup(createElement(DignityPivotBar, {
      context: 'workbook',
      itemId: 'q1',
      title: '第 1 题',
      prompt: '已知质量 m',
    }));
    for (const label of [
      '换个例子或画张图',
      '只提示这一步',
      '先跳过',
      '看思路，明天再练',
      '手写草稿',
    ]) {
      expect(html).toContain(label);
    }
  });

  it('builds structured 4-round Feynman rebuttal steps across rounds 1 to 4', () => {
    for (const round of [1, 2, 3, 4] as const) {
      const steps = buildFeynmanPhaseSteps(round);
      expect(steps).toHaveLength(4);
      expect(steps.map(s => s.phase)).toEqual(['paraphrase', 'counterexample', 'boundary_repair', 'independent_check']);
      expect(steps.every(s => s.spoilerGuarded)).toBe(true);
      expect(steps.filter(s => s.status === 'done')).toHaveLength(round - 1);
      expect(steps.find(s => s.status === 'current')?.round).toBe(round);
      expect(steps.filter(s => s.status === 'upcoming')).toHaveLength(4 - round);
      expect(steps.map(s => s.label)).toEqual(['① 说说前提', '② 试个反例', '③ 补充条件', '④ 独立做题']);
    }
  });
});
