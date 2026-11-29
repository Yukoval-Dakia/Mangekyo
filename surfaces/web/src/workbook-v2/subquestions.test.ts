import { describe, expect, it } from 'vitest';
import {
  parseStructuredSubQuestions,
  parseSubQuestionAnswers,
  serializeSubQuestionAnswers,
} from './subquestions.ts';

describe('workbook-v2 structured sub-questions', () => {
  it('splits multi-part physics prompts with LaTeX into stem and numbered parts', () => {
    const prompt =
      '一个电子以 $v = 2.0 \\times 10^6\\text{ m/s}$ 的速度垂直射入磁感应强度 $B = 0.50\\text{ T}$ 的匀强磁场，电子质量 $m = 9.1 \\times 10^{-31}\\text{ kg}$，电荷量大小 $e = 1.6 \\times 10^{-19}\\text{ C}$，不计重力。(1) 求电子做圆周运动的半径 $r$ 与周期 $T$（结果保留两位有效数字）；(2) 电子在磁场中运动时速度大小是否改变？请说明理由；(3) 若把入射速度增大为 $2v$，周期 $T$ 如何变化？';
    const parsed = parseStructuredSubQuestions(prompt);
    expect(parsed).not.toBeNull();
    expect(parsed!.stem).toContain('不计重力。');
    expect(parsed!.parts).toHaveLength(3);
    expect(parsed!.parts[0]!.label).toBe('(1)');
    expect(parsed!.parts[0]!.prompt).toBe('求电子做圆周运动的半径 $r$ 与周期 $T$（结果保留两位有效数字）');
    expect(parsed!.parts[1]!.prompt).toBe('电子在磁场中运动时速度大小是否改变？请说明理由');
    expect(parsed!.parts[2]!.prompt).toBe('若把入射速度增大为 $2v$，周期 $T$ 如何变化？');
  });

  it('ignores math function calls like $f(1) + f(2)$ and figure references like 图(1)', () => {
    expect(parseStructuredSubQuestions('已知函数 $f(1) = 2$ 且 $f(2) = 5$，求 $f(3)$ 的值。')).toBeNull();
    expect(parseStructuredSubQuestions('如图(1)和图(2)所示，求电路总电阻。')).toBeNull();
  });

  it('round-trips structured answers and preserves unstructured legacy text safely', () => {
    const serialized = serializeSubQuestionAnswers(['r = 2.3e-5 m', '', '周期不变']);
    expect(serialized).toBe('(1) r = 2.3e-5 m\n(3) 周期不变');
    const parsed = parseSubQuestionAnswers(serialized, 3);
    expect(parsed).toEqual({ values: ['r = 2.3e-5 m', '', '周期不变'], structured: true });
    expect(parseSubQuestionAnswers('我直接写了一整段解答', 3).structured).toBe(false);
    expect(parseSubQuestionAnswers('', 3)).toEqual({ values: ['', '', ''], structured: true });
  });
});
