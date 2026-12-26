import { expect, it } from 'vitest';
import { ERROR_STAGE_META } from '@mangekyo/module-learner/views/mastery';
import { inhibitionCheck } from '@mangekyo/module-learner/views/model-competition-engine';
import {
  faultPatternCheck, formatInhibitionAnchor, INHIBITION_ANCHOR_MAX_CHARS, projectFaultPatterns,
  type FaultMistakeCrystalSource,
} from './fault-pattern.ts';

const hint = ERROR_STAGE_META.expression.hint;
it.each([
  ['受力平衡', 'sign', '先核对单位和正负号', '先核对单位和正负号'],
  ['规范作答', 'stage:expression', hint, hint.replace(/。$/, '')],
  ['函数最值', 'dom', '第 3 题答案是 42，选 B；先核对定义域和正负号', '先核对定义域和正负号'],
  ['方程求解', 'ans', '本题结论一定是 99，直接代回原式选 C 即可', undefined],
] as const)('MAN-431 %s 的十秒核对保留完整片段并屏蔽答案', (title, patternKey, rule, expected) => {
  const crystal: FaultMistakeCrystalSource = {
    id: 'm1', conceptId: 'c1', patternKey, rule,
    backtraces: [{ attemptId: 'att-1', itemId: 'q-1', verdict: 'incorrect' }],
  };
  const [pattern] = projectFaultPatterns({ conceptTitles: { c1: title }, mistakeCrystals: [crystal] });
  const { anchor } = pattern!;
  expect(anchor.tenSecondCheck.length).toBeGreaterThan(0);
  if (expected) expect(anchor.tenSecondCheck).toBe(expected);
  expect([...anchor.formatted].length).toBeLessThanOrEqual(INHIBITION_ANCHOR_MAX_CHARS);
  expect(Object.values(anchor).join('\n')).not.toMatch(/42|99|选 [BC]|第 3 题|[[\]→…]/);
});

it('MAN-431 过长提示只取完整子句，无法切分时不强行截断', () => {
  const overlongChecked = faultPatternCheck(
    '先核对题干已知条件与单位、正负号、定义域、值域、分母、变量、端点与顺序是否一致',
  );
  expect(overlongChecked).toBeTruthy();
  expect([...overlongChecked!].length).toBeLessThanOrEqual(26);
  expect(inhibitionCheck(overlongChecked!)).toBe(overlongChecked);
  expect(overlongChecked).not.toContain('…');

  expect(faultPatternCheck('先核对题干已知条件和受力方向、参考系、加速度是否与所求一致'))
    .toBe('先核对题干已知条件和受力方向、参考系');
  expect(faultPatternCheck('先核对题干已知条件受力方向参考系加速度速度是否与所求一致'))
    .toBeUndefined();

  const formatted = formatInhibitionAnchor({
    lureCue: '二次函数 · 闭区间最值与含参分类讨论综合专题深度复习',
    holdOldIntuition: '先别直接套旧结论；也不要省略题目里的区间边界和隐含前提条件',
    tenSecondCheck: '这是一句没有任何标点符号而且超过二十六个字上限无法按完整句意拆分的文本',
  });
  expect(formatted.lureCue).toBe('二次函数');
  expect(formatted.holdOldIntuition).toBe('先别直接套旧结论');
  expect(formatted.tenSecondCheck).not.toContain('…');
  expect([...formatted.formatted].length).toBeLessThanOrEqual(INHIBITION_ANCHOR_MAX_CHARS);
  expect(formatted.formatted).not.toMatch(/[[\]→…]/);
});
