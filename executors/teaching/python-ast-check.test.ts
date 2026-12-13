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
});
