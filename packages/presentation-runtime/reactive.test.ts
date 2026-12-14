import { describe, expect, it } from 'vitest';
import { interpolateReactiveText } from './reactive.ts';

describe('interpolateReactiveText', () => {
  it('interpolates numbers, fixed precisions, booleans, strings, objects, and nullish boundaries', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const out = interpolateReactiveText(
      'a={{a}}, b={{b}}, z={{z}}, f={{f:.3f}}, neg={{neg:.2f}}, nan={{nan}}, ' +
        'ok={{ok}}, no={{no}}, s={{s}}, n={{n}}, u={{u}}, obj={{obj}}, cyc={{cyc}}',
      {
        a: 3.0,
        b: 2.5,
        z: -0.0001,
        f: 1.23456,
        neg: -0.0001,
        nan: Number.NaN,
        ok: true,
        no: false,
        s: '锐角',
        n: null,
        u: undefined,
        obj: { k: 1 },
        cyc: circular,
      },
    );
    expect(out).toBe('a=3, b=2.5, z=0, f=1.235, neg=0.00, nan=—, ok=是, no=否, s=锐角, n=—, u=—, obj={"k":1}, cyc=—');
  });

  it('preserves LaTeX braces, missing keys, prototype keys, and non-record inputs', () => {
    expect(interpolateReactiveText('', { a: 1 })).toBe('');
    expect(interpolateReactiveText('plain text', { a: 1 })).toBe('plain text');
    expect(interpolateReactiveText('{{a}}', null as unknown as Record<string, unknown>)).toBe('{{a}}');
    expect(interpolateReactiveText('$\\frac{{a}}{{b}}$ {{missing}} {{toString}} {{x}}', { x: 4 })).toBe(
      '$\\frac{{a}}{{b}}$ {{missing}} {{toString}} 4',
    );
  });
});
