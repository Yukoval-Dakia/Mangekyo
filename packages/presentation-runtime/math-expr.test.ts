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
    let called = false;
    const values = Object.defineProperty({}, 'x', { get: () => ((called = true), 2) });
    for (const [expr, scope] of [
      ['1 / 0 > 0', {}], ['x', Object.create({ x: 1 })], ['x', { x: Infinity }], ['x', values],
    ] as [string, Record<string, number>][]) expect(evaluateMathExpr(expr, scope)).toBeNaN();
    expect(called).toBe(false);
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      for (const [expr, scope] of [[name, { [name]: 1 }], ['0 && ' + name, {}], [name + '(1)', {}]] as const) {
        expect(evaluateMathExpr(expr, scope)).toBeNaN();
      }
    }
  });

  it('enforces inclusive length, depth and executed node limits independently', () => {
    const run = (expr: string) => evaluateMathExpr(expr, {}), sum = '1+'.repeat(127) + '1';
    expect([run('2'.padEnd(2048)), run('('.repeat(64) + '1' + ')'.repeat(64)), run('+' + sum), run('1?7:' + sum)])
      .toEqual([2, 1, 128, 7]);
    for (const bad of [
      '2'.padEnd(2049), '('.repeat(65) + '1' + ')'.repeat(65), '1^'.repeat(65) + '1', '!'.repeat(65) + '1', sum + '+1',
    ]) expect(run(bad)).toBeNaN();
  });
});
