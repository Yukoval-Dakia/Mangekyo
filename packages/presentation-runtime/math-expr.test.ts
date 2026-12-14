import { describe, expect, it } from 'vitest';
import { evaluateMathExpr, isMathExpr } from './math-expr.ts';

describe('bounded PlotNodeV2 / mkx math', () => {
  it.each(['', ' ', 'x.y', 'a=4', '2 3', '1e-', '1+', '(2', '2)', 'sin(1', 'sin(1,2)', 'pow(3)', '1?2', '1 ? 2 : ('])(
    'rejects malformed syntax even on skipped branches: %s', expr => {
      expect(isMathExpr(expr)).toBe(false);
      expect(evaluateMathExpr(expr, {})).toBeNaN();
    },
  );

  it('rejects non-finite intermediate results and reads only own numeric data', () => {
    expect(evaluateMathExpr('1 / 0 > 0', {})).toBeNaN();
    expect(evaluateMathExpr('x', Object.create({ x: 1 }))).toBeNaN();
    expect(evaluateMathExpr('x', { x: Infinity })).toBeNaN();
    let called = false;
    const values = Object.defineProperty({}, 'x', { get() {
      called = true;
      return 2;
    } });
    expect(evaluateMathExpr('x', values)).toBeNaN();
    expect(called).toBe(false);
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      expect(evaluateMathExpr(name, { [name]: 1 })).toBeNaN();
      expect(evaluateMathExpr('0 && ' + name, {})).toBeNaN();
      expect(evaluateMathExpr(name + '(1)', {})).toBeNaN();
    }
  });

  it('enforces inclusive length, depth and executed node limits independently', () => {
    const run = (expr: string) => evaluateMathExpr(expr, {});
    expect(run('2'.padEnd(2048))).toBe(2);
    expect(run('2'.padEnd(2049))).toBeNaN();
    expect(run('('.repeat(64) + '1' + ')'.repeat(64))).toBe(1);
    expect(run('('.repeat(65) + '1' + ')'.repeat(65))).toBeNaN();
    expect(run('1^'.repeat(65) + '1')).toBeNaN();
    expect(run('!'.repeat(65) + '1')).toBeNaN();
    const sum = '1+'.repeat(127) + '1';
    expect(run('+' + sum)).toBe(128);
    expect(run(sum + '+1')).toBeNaN();
    expect(run('1?7:' + sum)).toBe(7);
  });
});
