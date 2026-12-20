import { describe, expect, it } from 'vitest';
import { ERROR_STAGE_META } from '@mangekyo/module-learner/views/mastery';
import { inhibitionCheck } from '@mangekyo/module-learner/views/model-competition-engine';
import {
  faultPatternCheck, formatInhibitionAnchor, INHIBITION_ANCHOR_MAX_CHARS, projectFaultPatterns,
  type FaultMistakeCrystalSource,
} from './fault-pattern.ts';

const crystal = (id: string, conceptId: string, patternKey: string, rule: string): FaultMistakeCrystalSource => ({
  id, conceptId, patternKey, rule, backtraces: [{ attemptId: 'att-1', itemId: 'q-1', verdict: 'incorrect' }],
});

describe('MAN-431 fault-pattern anchor projection & complete segment selection', () => {
  it('handles short, stage-hint, multi-clause, overlong and unusable rules without truncation or spoilers', () => {
    const shortRule = projectFaultPatterns({
      conceptTitles: { c1: '受力平衡' },
      mistakeCrystals: [crystal('m1', 'c1', 'sign', '先核对单位和正负号')],
    })[0]!;
    expect(shortRule.anchor.tenSecondCheck).toBe('先核对单位和正负号');
    expect([...shortRule.anchor.formatted].length).toBeLessThanOrEqual(INHIBITION_ANCHOR_MAX_CHARS);
    expect(shortRule.anchor.formatted).not.toMatch(/[[\]→…]/);

    const stageHint = projectFaultPatterns({
      conceptTitles: { c2: '规范作答' },
      mistakeCrystals: [crystal('m2', 'c2', 'stage:expression', ERROR_STAGE_META.expression.hint)],
    })[0]!;
    expect(stageHint.anchor.tenSecondCheck).toBe(ERROR_STAGE_META.expression.hint.replace(/。$/, ''));
    expect(stageHint.anchor.formatted).not.toMatch(/[[\]→…]/);

    const spoilerMixed = projectFaultPatterns({
      conceptTitles: { c3: '函数最值' },
      mistakeCrystals: [crystal('m3', 'c3', 'dom', '第 3 题答案是 42，选 B；先核对定义域和正负号')],
    })[0]!;
    expect(spoilerMixed.anchor.tenSecondCheck).toBe('先核对定义域和正负号');
    const mixedText = Object.values(spoilerMixed.anchor).join('\n');
    expect(mixedText).not.toMatch(/42|选 B|第 3 题|[[\]→…]/);

    const spoilerOnly = projectFaultPatterns({
      conceptTitles: { c4: '方程求解' },
      mistakeCrystals: [crystal('m4', 'c4', 'ans', '本题结论一定是 99，直接代回原式选 C 即可')],
    })[0]!;
    const onlyText = Object.values(spoilerOnly.anchor).join('\n');
    expect(onlyText).not.toMatch(/99|选 C|[[\]→…]/);
    expect(spoilerOnly.anchor.tenSecondCheck.length).toBeGreaterThan(0);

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
});
