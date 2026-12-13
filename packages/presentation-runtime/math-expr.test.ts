import { describe, expect, it } from 'vitest';
import { evaluateMathExpr, isValidMathExpr } from './math-expr.ts';

describe('evaluateMathExpr', () => {
  it('preserves Plot arithmetic, precedence, powers, and constants', () => {
    expect(evaluateMathExpr('2 + 3 * 4 - 10 / 2', {})).toBe(9);
    expect(evaluateMathExpr('a * x^2 + pow(3, 2)', { a: 2, x: 3 })).toBe(27);
    expect(evaluateMathExpr('2^3^2', {})).toBe(512);
    expect(evaluateMathExpr('-2^2 + 2^-3', {})).toBe(4.125);
    expect(evaluateMathExpr('SIN(PI / 2) + cos(0) + ln(E) + log(100)', {})).toBeCloseTo(5);
    expect(evaluateMathExpr('sqrt(abs(-4)) + exp(0) + floor(1.9) + ceil(.2)', {})).toBe(5);
    expect(evaluateMathExpr('asin(1) + acos(0) + atan(0) + tan(0)', {})).toBeCloseTo(Math.PI);
  });

  it.each([
    ['1 < 2', 1], ['2 <= 2', 1], ['3 > 4', 0], ['2 >= 3', 0], ['1 + 1 == 2', 1], ['1 != 1', 0],
    ['2 > 1 ? 4 : 1/0', 4], ['0 ? 1/0 : 1 > 2 ? 3 : 4', 4], ['1 ? 0 ? 2 : 3 : 4', 3],
    ['max(0, 0 ? 2 : 3)', 3], ['clamp(7, 0, 5) + lerp(10, 20, .25)', 17.5],
    ['hypot(3, 4) + min(7, 2, 5) + round(1.6) + sign(-5)', 8], ['1e-2 + .75', 0.76],
  ])('evaluates %s', (expr, result) => {
    expect(evaluateMathExpr(expr, {})).toBe(result);
  });

  it('bounds source length, parser recursion, and the number of visited AST nodes', () => {
    const nested = (n: number) => '('.repeat(n) + '1' + ')'.repeat(n);
    const variadic = (n: number) => `max(${Array<string>(n).fill('1').join(',')})`;
    expect(evaluateMathExpr('1'.padEnd(2048), {})).toBe(1);
    expect(evaluateMathExpr('1'.padEnd(2049), {})).toBeNaN();
    expect(evaluateMathExpr(nested(63), {})).toBe(1);
    expect(evaluateMathExpr(nested(64), {})).toBeNaN();
    expect(evaluateMathExpr('-'.repeat(64) + '1', {})).toBeNaN();
    expect(evaluateMathExpr('1^'.repeat(64) + '1', {})).toBeNaN();
    expect(evaluateMathExpr(variadic(255), {})).toBe(1);
    expect(evaluateMathExpr(variadic(256), {})).toBeNaN();
    expect(evaluateMathExpr(`1 ? 2 : ${variadic(256)}`, {})).toBe(2);
  });

  it.each(['__proto__', 'constructor', 'prototype'])('rejects %s access, calls, and injected own properties', name => {
    const vars = { [name]: 1, x: 2 };
    expect(evaluateMathExpr(name, vars)).toBeNaN();
    expect(evaluateMathExpr(`${name}(1)`, vars)).toBeNaN();
    expect(evaluateMathExpr(`1 ? x : ${name}`, vars)).toBeNaN();
    expect(evaluateMathExpr('x', vars)).toBe(2);
  });

  it('copies only own numeric variable data and never calls getters', () => {
    const vars = Object.create({ inherited: 7 }, {
      accessor: { get: () => { throw new Error('getter called'); } },
      own: { value: 9 },
      text: { value: '9' },
    });
    expect(evaluateMathExpr('own', vars)).toBe(9);
    expect(evaluateMathExpr('inherited', vars)).toBeNaN();
    expect(evaluateMathExpr('accessor', vars)).toBeNaN();
    expect(evaluateMathExpr('text', vars)).toBeNaN();
  });

  it.each(['(1 + 2', 'min(1, 2', '1 ? 2', '1 / 0', 'unknown(1)', 'missing != 1', 'x.y', 'a = 2', '1;2'])(
    'returns NaN for %s',
    expr => expect(evaluateMathExpr(expr, {})).toBeNaN(),
  );

  it('validates expression grammar without variable values', () => {
    expect(isValidMathExpr('x <= y ? max(x, y) : z')).toBe(true);
    expect(isValidMathExpr('x ? y :')).toBe(false);
  });
});
