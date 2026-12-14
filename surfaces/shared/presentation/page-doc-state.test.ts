import { describe, expect, it, vi } from 'vitest';
import {
  createPageDocStateStore,
  extractSymBridgePatch,
  hasSymDirective,
  transformSymSpansToMarkdown,
} from './page-doc-state.ts';

describe('page-doc-state (scoped view-only brushing bus)', () => {
  it('isolates activeSym and values strictly by scopeId with no cross-talk', () => {
    const store = createPageDocStateStore();
    const callsA = vi.fn();
    const callsB = vi.fn();
    const unsubA = store.subscribe('scope-a', callsA);
    const unsubB = store.subscribe('scope-b', callsB);

    store.setActiveSym('scope-a', 'theta');
    store.setSymValue('scope-a', 'regime', '即将滑动');

    expect(store.getSnapshot('scope-a')).toEqual({
      scopeId: 'scope-a',
      symRoles: {},
      activeSym: 'theta',
      values: { regime: '即将滑动' },
    });
    expect(store.getSnapshot('scope-b')).toEqual({
      scopeId: 'scope-b',
      symRoles: {},
      activeSym: null,
      values: {},
    });
    expect(callsA).toHaveBeenCalledTimes(2);
    expect(callsB).toHaveBeenCalledTimes(0);

    // Idempotent updates do not notify listeners
    store.setActiveSym('scope-a', 'theta');
    store.setSymValue('scope-a', 'regime', '即将滑动');
    expect(callsA).toHaveBeenCalledTimes(2);

    store.resetScope('scope-a');
    expect(store.getSnapshot('scope-a')).toEqual({
      scopeId: 'scope-a',
      symRoles: {},
      activeSym: null,
      values: {},
    });
    unsubA();
    unsubB();
  });

  it('sanitizes keys/values and separates __sym* keys from persistent bridge state', () => {
    const store = createPageDocStateStore();
    store.setActiveSym('s1', '__proto__');
    expect(store.getSnapshot('s1').activeSym).toBeNull();

    store.setSymValues('s1', {
      theta: '45°',
      badNan: Number.NaN,
      constructor: 'hack',
      'bad key!': 'nope',
      count: 3,
    });
    expect(store.getSnapshot('s1').values).toEqual({ theta: '45°', count: 3 });

    const extracted = extractSymBridgePatch({
      __symActive: 'F_n',
      __symValues: { regime: '临界', __proto__: 'bad', bad: Number.POSITIVE_INFINITY },
      angle: 45,
    });
    expect(extracted).toEqual({
      hasSymActive: true,
      activeSym: 'F_n',
      symValues: { regime: '临界' },
      restPatch: { angle: 45 },
    });
  });

  it('leaves invalid names, attributes, ordinary comparisons and code unchanged', () => {
    const tag = '<Sym id="ok">x</Sym><SymVal id="ok" fallback="1"/>';
    for (const code of ['`' + tag + '`', '``a` ' + tag + '``', '```ts\n' + tag + '\n```', '~~~\n' + tag, '    ' + tag]) {
      expect(transformSymSpansToMarkdown(code)).toBe(code);
      expect(hasSymDirective(code)).toBe(false);
    }
    for (const key of ['__proto__', 'constructor', 'prototype', ' x', 'x'.repeat(65), 'a b', 'a=']) {
      const bad = tag.replaceAll('ok', key);
      expect(transformSymSpansToMarkdown(bad)).toBe(bad);
      expect(hasSymDirective(bad)).toBe(false);
    }
    const prose = 'a < b，List<T>，<Sym id="x" onclick="bad()">x</Sym>';
    expect(transformSymSpansToMarkdown(prose)).toBe(prose);
  });
});
