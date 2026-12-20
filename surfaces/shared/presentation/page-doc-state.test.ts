import { describe, expect, it, vi } from 'vitest';
import {
  createPageDocStateStore, extractSymBridgePatch, hasSymDirective, transformSymSpansToMarkdown,
} from './page-doc-state.ts';

describe('page-doc-state (scoped view-only brushing bus)', () => {
  it('isolates activeSym and values strictly by scopeId with no cross-talk', () => {
    const store = createPageDocStateStore();
    const [callsA, callsB] = [vi.fn(), vi.fn()];
    const [unsubA, unsubB] = [store.subscribe('scope-a', callsA), store.subscribe('scope-b', callsB)];
    store.setActiveSym('scope-a', 'theta');
    store.setSymValue('scope-a', 'regime', '即将滑动');
    const snap = (scopeId: string, activeSym: string | null = null, values = {}) =>
      ({ scopeId, symRoles: {}, activeSym, values });
    expect(store.getSnapshot('scope-a')).toEqual(snap('scope-a', 'theta', { regime: '即将滑动' }));
    expect(store.getSnapshot('scope-b')).toEqual(snap('scope-b'));
    expect([callsA.mock.calls.length, callsB.mock.calls.length]).toEqual([2, 0]);
    // Idempotent updates do not notify listeners
    store.setActiveSym('scope-a', 'theta');
    store.setSymValue('scope-a', 'regime', '即将滑动');
    expect(callsA).toHaveBeenCalledTimes(2);
    store.resetScope('scope-a');
    expect(store.getSnapshot('scope-a')).toEqual(snap('scope-a'));
    unsubA();
    unsubB();
  });

  it('sanitizes keys/values and separates __sym* keys from persistent bridge state', () => {
    const store = createPageDocStateStore();
    store.setActiveSym('s1', '__proto__');
    expect(store.getSnapshot('s1').activeSym).toBeNull();
    store.setSymValues('s1', {
      theta: '45°', badNan: Number.NaN, constructor: 'hack', 'bad key!': 'nope', count: 3,
    });
    expect(store.getSnapshot('s1').values).toEqual({ theta: '45°', count: 3 });
    expect(extractSymBridgePatch({
      __symActive: 'F_n',
      __symValues: { regime: '临界', __proto__: 'bad', bad: Number.POSITIVE_INFINITY },
      angle: 45,
    })).toEqual({
      hasSymActive: true, activeSym: 'F_n', symValues: { regime: '临界' }, restPatch: { angle: 45 },
    });
  });

  it('leaves invalid names, attributes, ordinary comparisons and code unchanged', () => {
    const tag = '<Sym id="ok">x</Sym><SymVal id="ok" fallback="1"/>';
    const unchanged = [
      '`' + tag + '`', '``a` ' + tag + '``', '```ts\n' + tag + '\n```', '~~~\n' + tag, '    ' + tag,
      ...['__proto__', 'constructor', 'prototype', ' x', 'x'.repeat(65), 'a b', 'a='].map(k => tag.replaceAll('ok', k)),
    ];
    for (const text of unchanged) {
      expect([transformSymSpansToMarkdown(text), hasSymDirective(text)]).toEqual([text, false]);
    }
    const prose = 'a < b，List<T>，<Sym id="x" onclick="bad()">x</Sym>';
    expect(transformSymSpansToMarkdown(prose)).toBe(prose);
  });
});
