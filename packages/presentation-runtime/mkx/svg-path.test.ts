import { describe, expect, it } from 'vitest';
import { sanitizeStreamingSvgPath as sanitize } from './index.ts';

const streaming = { streaming: true };
const start = 'M0 0';

describe('SVG path parameter boundaries', () => {
  for (const [command, args] of Object.entries({
    M: '1 2', L: '3 4', T: '5 6', H: '7', V: '8', C: '1 2 3 4 5 6', S: '1 2 3 4', Q: '1 2 3 4', A: '5 5 45 0 1 4 6',
  })) {
    it('commits only full ' + command + ' and ' + command.toLowerCase() + ' groups', () => {
      for (const letter of [command, command.toLowerCase()]) {
        const path = start + letter + args;
        expect(sanitize(path + 'Z')).toBe(path + 'Z');
        expect(sanitize(path + 'z', streaming)).toBe(path + 'z');
        for (let i = 0; i < args.length; i++) {
          const prefix = start + letter + args.slice(0, i);
          expect(sanitize(prefix, streaming)).toBe(start);
          expect(sanitize(prefix)).toBe('');
        }
      }
    });
  }

  it('handles implicit repeats, adjacent signed coordinates, exponents, arcs and commas', () => {
    const path = 'm.5-2.4e-3 1,2L10+2 3 4A10 5 30 0110 20';
    expect(sanitize(path)).toBe(path);
    expect(sanitize(path + ' 8 9 10', streaming)).toBe(path);
    expect(sanitize('M1 2L3 4,5', streaming)).toBe('M1 2L3 4');
    expect(sanitize('M1 2L3 4,5 6', streaming)).toBe('M1 2L3 4,5 6');
  });

  it.each(['L1 -', 'L1 .', 'L1 3.', 'L1 3e', 'L1 3E-', 'L1 3e+', 'L1 3e999', 'H+', 'V-', 'C1,2,,3', 'A3 4 5 2 1 1 3'])(
    'drops incomplete or invalid coordinate group %s', tail => {
      expect(sanitize(start + tail, streaming)).toBe(start);
    },
  );

  it.each(['L1 2', 'M0', 'Z', 'M1 2X3 4', 'M1 2,', 'M1 2Z3 4', 'M1 2A-4 5 0 1 0 1 2', 'M1 2L3 4e-', 'M1 2, L3 4'])(
    'rejects invalid final paths %s', path => {
      expect(sanitize(path)).toBe('');
    },
  );
});
