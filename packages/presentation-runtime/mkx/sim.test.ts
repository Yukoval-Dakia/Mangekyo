import { describe, expect, it } from 'vitest';
import { MKX_MAX_BYTES, MKX_SYM_KEY_RE, SIM_SHELL, simBindings, simPatch, validateMkxSource } from './index.ts';

describe('MAN-258 Sim boundaries', () => {
  it('rejects ambient capabilities, DOM sinks and aliases while accepting plain physics', () => {
    for (const code of [
      'fetch(url)', 'const f=fetch', 'localStorage', 'sessionStorage', 'indexedDB', 'WebSocket', 'eval(code)',
      'new Function(code)', 'Function', 'window.top', 'parent', 'self', 'globalThis', 'document', 'document.write(x)',
      'el.innerHTML=x', 'el.outerHTML=x', 'el.insertAdjacentHTML(x)', 'createElement', 'querySelector', 'shadowRoot',
      'ctx.canvas', 'postMessage', 'navigator', 'location', 'import("x")', 'foo.constructor', String.raw`\u0066etch`,
    ]) {
      expect(validateMkxSource('<Sim>' + code + '</Sim>').ok, code).toBe(false);
    }
    expect(validateMkxSource('<Sim>function onStep(dt,s){ if (s.x < 0) s.v *= -1; }</Sim>').ok).toBe(true);
    const prefix = '<Sim>//</Sim>';
    const full = '<Sim>//' + 'a'.repeat(MKX_MAX_BYTES - prefix.length);
    expect(validateMkxSource(full + '</Sim>').ok).toBe(true);
    expect(validateMkxSource(full + '力</Sim>').ok).toBe(false);
  });

  it('rejects malformed bind lists, including nested arrays and prototype names', () => {
    for (const invalid of ['["x",1]', '[["x"]]', '["constructor"]', '["__proto__"]', '["prototype"]', 'x']) {
      expect(validateMkxSource('<Sim bind={' + invalid + '}>x</Sim>').ok).toBe(false);
    }
    expect(simBindings({ kind: 'expr', expr: '["x","y"]' })).toEqual(['x', 'y']);
  });

  it('keeps own finite primitives, including false, and treats an empty bind as deny-all', () => {
    const input = Object.assign(Object.create({ inherited: true }), {
      x: 0, y: false, note: '感应电流', object: {}, fn: () => 1, list: [], nil: null,
      a: NaN, b: Infinity, c: -Infinity, constructor: 1, prototype: 2,
    });
    Object.defineProperty(input, '__proto__', { value: 1, enumerable: true });
    expect(simPatch(input)).toEqual({ x: 0, y: false, note: '感应电流' });
    expect(simPatch(input, ['y'])).toEqual({ y: false });
    expect(simPatch(input, [])).toEqual({});
    expect(simPatch(['x'])).toEqual({});
    expect(SIM_SHELL).toContain(String(MKX_SYM_KEY_RE));
  });
});
