import { describe, expect, it } from 'vitest';
import {
  answersEquivalent, compareMathematicalAnswers, numericAnswerValue, runIsolatedPythonCheck,
} from './python-ast-check.ts';

describe('runIsolatedPythonCheck', () => {
  it('runs bounded arithmetic checks and rejects hostile expressions', async () => {
    await expect(runIsolatedPythonCheck('1 + 2 == 3')).resolves.toMatchObject({ ran: true, passed: true });
    await expect(runIsolatedPythonCheck('2 ** 3 == 9')).resolves.toMatchObject({ ran: true, passed: false });
    await expect(runIsolatedPythonCheck('__import__("os").system("id")')).resolves.toMatchObject({ ran: false });
    await expect(runIsolatedPythonCheck(`1${'+'.repeat(2_000)}1`)).resolves.toMatchObject({
      ran: false, detail: 'Python 验算表达式过长。',
    });
  });

  it('honours abort signals before spawning', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runIsolatedPythonCheck('1 == 1', controller.signal)).resolves.toMatchObject({
      ran: false, detail: 'Python 验算已取消。',
    });
  });
});

describe('compareMathematicalAnswers', () => {
  it('leaves non-finite math evaluator outcomes unknown instead of flagging a conflict', () => {
    expect(compareMathematicalAnswers('2(1+sqrt(2))', '2(1+sqrt(2))')).toBeNull();
    expect(answersEquivalent('2(1+sqrt(2))', '2(1+sqrt(2))')).toBe(true);
    expect(compareMathematicalAnswers('2(1+sqrt(2)) m', '2(1+sqrt(2)) m')).toBeNull();
  });

  it('preserves Unicode superscript exponents before NFKC normalization', () => {
    expect(compareMathematicalAnswers('2²', '4')).toBe(true);
    expect(compareMathematicalAnswers('2²', '22')).toBe(false);
    expect(compareMathematicalAnswers('10⁻³', '0.001')).toBe(true);
    expect(compareMathematicalAnswers('10⁻³', '7')).toBe(false);
    expect(compareMathematicalAnswers('3 × 10⁻³', '0.003')).toBe(true);
    expect(compareMathematicalAnswers('10 m/s²', '10 m·s⁻²')).toBe(true);
    expect(numericAnswerValue('2²')).toBeNull();
    expect(numericAnswerValue('10⁻³')).toBeCloseTo(0.001, 12);
  });

  it('keeps quantity subjects distinct unless labels match or share a physical alias', () => {
    expect(compareMathematicalAnswers('x=1', 'y=1')).toBeNull();
    expect(answersEquivalent('x=1', 'y=1')).toBe(false);
    expect(compareMathematicalAnswers('动能为 2 J', '势能为 2 J')).toBeNull();
    expect(compareMathematicalAnswers('动能为 2 J', '功为 2 J')).toBeNull();
    expect(compareMathematicalAnswers('x=1', '1')).toBeNull();
    expect(compareMathematicalAnswers('x=1', 'x=1.0')).toBe(true);
    expect(compareMathematicalAnswers('x=1', 'x=2')).toBe(false);
    expect(compareMathematicalAnswers('功为 2 kJ', 'W=2000 J')).toBe(true);
    expect(compareMathematicalAnswers('压强为 3 kPa', 'p=3000 Pa')).toBe(true);
  });

  it('defers unary-sign powers with leading decimals, scientific notation, or nested groups', () => {
    expect(compareMathematicalAnswers('-.5^2', '0.25')).toBeNull();
    expect(compareMathematicalAnswers('-.5^2', '-0.25')).toBeNull();
    expect(compareMathematicalAnswers('-2e3^2', '4000000')).toBeNull();
    expect(compareMathematicalAnswers('-((1+1))^2', '4')).toBeNull();
    expect(compareMathematicalAnswers('-sqrt(2+sqrt(2))^2', '3.41421356')).toBeNull();
    expect(compareMathematicalAnswers('2^-2^3', '0.015625')).toBeNull();
    expect(compareMathematicalAnswers('(-0.5)^2', '0.25')).toBe(true);
    expect(compareMathematicalAnswers('1 - 2^2', '-3')).toBe(true);
    expect(compareMathematicalAnswers('2^-2', '0.25')).toBe(true);
  });

  it('preserves LaTeX fraction grouping under exponentiation and division', () => {
    expect(compareMathematicalAnswers('\\frac{2}{3}^2', '4/9')).toBe(true);
    expect(compareMathematicalAnswers('\\frac{2}{3}^2', '2/9')).toBe(false);
    expect(compareMathematicalAnswers('2 / \\frac{2}{3}', '3')).toBe(true);
    expect(compareMathematicalAnswers('2 / \\frac{2}{3}', '1/3')).toBe(false);
    expect(compareMathematicalAnswers('-\\frac{2}{3}^2', '4/9')).toBeNull();
    expect(compareMathematicalAnswers('{\\frac{1}{2}, 2}', '{2, 0.5}')).toBe(true);
    expect(compareMathematicalAnswers('[\\frac{1}{3}, 2)', '[1/3, 2)')).toBe(true);
    expect(answersEquivalent('\\frac{x}{2}', 'x/2')).toBe(true);
  });

  it('does not misclassify coordinate pairs as invalid intervals while still catching malformed intervals', () => {
    expect(compareMathematicalAnswers('(0,0)', '(0,0)')).toBeNull();
    expect(compareMathematicalAnswers('(2,1)', '(2,1)')).toBeNull();
    expect(answersEquivalent('(0,0)', '(0,0)')).toBe(true);
    expect(answersEquivalent('(2,1)', '(2,1)')).toBe(true);
    expect(compareMathematicalAnswers('(1,2)', '(2,1)')).toBeNull();
    expect(compareMathematicalAnswers('[0,1]', '[1,0]')).toBe(false);
    expect(compareMathematicalAnswers('(-∞,0)', '[-∞,0)')).toBe(false);
    expect(compareMathematicalAnswers('(1,2)', 'Interval(2,1)')).toBe(false);
  });

  it('defers cross-scale Celsius and Kelvin comparisons to semantic review instead of flagging conflict', () => {
    expect(compareMathematicalAnswers('0 °C', '273.15 K')).toBeNull();
    expect(compareMathematicalAnswers('10 °C', '10 K')).toBeNull();
    expect(compareMathematicalAnswers('20 °C', '20 ℃')).toBe(true);
    expect(compareMathematicalAnswers('20 °C', '25 °C')).toBe(false);
    expect(compareMathematicalAnswers('20 °C', '20 m')).toBe(false);
  });
});
