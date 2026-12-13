import { describe, expect, it } from 'vitest';
import { trimIncompleteSvgPath } from './index.ts';

describe('trimIncompleteSvgPath', () => {
  it.each([
    'M10', 'L1', 'H-', 'v+', 'C1 2 3 4 5', 'S1 2 3', 'Q1 2 3', 't1', 'A10 5 0 1 1 40',
    'L1 .', 'L1 -.', 'L1 2.', 'L1 2e', 'L1 2E-', 'L1 2e+', 'L1 2e999', 'A10 5 0 2 1 4 8', 'L',
  ])('drops a dangling %s', tail => expect(trimIncompleteSvgPath('M0 0 ' + tail)).toBe('M0 0'));

  it.each([
    ['M0,0 L2,4,50', 'M0,0 L2,4'],
    ['M0 0 2 4 50', 'M0 0 2 4'],
    ['M0 0H2-3 V4Z l1', 'M0 0H2-3 V4Z'],
    ['M.5.6a5 5 0 0110 20z c1 2', 'M.5.6a5 5 0 0110 20z'],
    ['m0 0 q1 2 3 4 t5 6 s1 2 3 4 v1 h-1 z', 'm0 0 q1 2 3 4 t5 6 s1 2 3 4 v1 h-1 z'],
    ['M1e-3 -2E+4 C1 2 3 4 5 6 H8', 'M1e-3 -2E+4 C1 2 3 4 5 6 H8'],
    ['L1 2', ''],
  ])('keeps complete SVG segments from %s', (path, expected) => {
    expect(trimIncompleteSvgPath(path)).toBe(expected);
  });

  it('waits for the delimiter of a complete-looking number when the quote is still open', () => {
    expect(trimIncompleteSvgPath('M0 0 L1 2', { openNumber: true })).toBe('M0 0');
    expect(trimIncompleteSvgPath('M0 0 L1 2 ', { openNumber: true })).toBe('M0 0 L1 2');
  });
});
