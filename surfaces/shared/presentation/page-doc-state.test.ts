import { describe, expect, it, vi } from 'vitest';
import {
  createPageDocStateStore,
  extractSymBridgePatch,
  hasSymDirective,
  parseSymHref,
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
      activeSym: 'theta',
      values: { regime: '即将滑动' },
    });
    expect(store.getSnapshot('scope-b')).toEqual({
      scopeId: 'scope-b',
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

  it('lifts allowlisted data-sym spans to internal markdown links while leaving code & plain prose untouched', () => {
    expect(hasSymDirective('普通陈述性段落，没有任何符号绑定。')).toBe(false);
    expect(hasSymDirective('当 <span data-sym="theta">θ</span> 增大时')).toBe(true);
    expect(hasSymDirective('$F = \\htmlData{sym=m}{m} a$')).toBe(true);

    const transformed = transformSymSpansToMarkdown(
      '看 <span data-sym="theta">倾角 $\\theta$</span>，当前 <span data-sym="regime" data-sym-value="regime">静止</span>，代码 `<span data-sym="ignored">x</span>`。',
    );
    expect(transformed).toContain('[倾角 $\\theta$](#mk-sym-theta)');
    expect(transformed).toContain('[静止](#mk-sym-both-regime~regime)');
    expect(transformed).toContain('`<span data-sym="ignored">x</span>`');

    expect(parseSymHref('#mk-sym-theta')).toEqual({ symKey: 'theta' });
    expect(parseSymHref('#mk-sym-val-regime')).toEqual({ valKey: 'regime' });
    expect(parseSymHref('#mk-sym-both-regime~regime')).toEqual({ symKey: 'regime', valKey: 'regime' });
    expect(parseSymHref('#mk-sym-__proto__')).toBeNull();
  });
});
