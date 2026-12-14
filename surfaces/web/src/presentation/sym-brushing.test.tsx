// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import MathText from '../math-text.tsx';
import { MkxBlock } from './mkx/MkxBlock.tsx';
import { createPageDocStateStore, PageDocStateProvider } from './page-doc-state.ts';

describe('Symbol brushing', () => {
  it('enforces hard restraint: ordinary declarative prose gets zero sym decoration or interactive markup', async () => {
    const mounted = await mountComponent(
      createElement(
        PageDocStateProvider,
        { scopeId: 'scope-plain' },
        createElement(MathText, { text: '牛顿第二定律说明合外力决定加速度方向，普通段落不应有任何多余装饰。' }),
      ),
    );
    expect(mounted.container.innerHTML).toBe('<p>牛顿第二定律说明合外力决定加速度方向，普通段落不应有任何多余装饰。</p>');
    expect(mounted.container.querySelector('[data-sym]')).toBeNull();
    expect(mounted.container.querySelector('.mk-sym')).toBeNull();
    expect(mounted.container.querySelector('[role="button"]')).toBeNull();
    await mounted.unmount();
  });
});

it('MAN-310 maintains a static role on prose, math and shapes across focus, conflict and removal', async ({ onTestFinished }) => {
  const store = createPageDocStateStore();
  const source = [
    '<SymbolRole sym="v" tone="accent"/><Stack><Sym id="v">物体</Sym><SymVal id="v" fallback="3"/>',
    '<Stage><Arrow sym="v"/><Label sym="v">速度</Label><Circle sym="v" stroke="warn"/></Stage>',
    '<Formula expr="x=\\sym{v}{v}t"/></Stack>',
  ].join('');
  const page = (conflict = false) => <PageDocStateProvider scopeId="a" store={store}>
    <MathText text={'<Sym id="v">速度</Sym> <SymVal id="v" fallback="3"/> $\\sym{v}{v}=3+2$'} />
    <MkxBlock source={source} />
    {conflict && <MkxBlock source={'<SymbolRole sym="v" tone="warn"/><Stack/>'} />}
  </PageDocStateProvider>;
  const view = await mountComponent(page());
  onTestFinished(view.unmount);
  const find = (s: string) => view.container.querySelector<HTMLElement>(s)!;
  const colored = () => view.container.querySelectorAll('[data-sym="v"][data-sym-tone="accent"]');
  expect(colored()).toHaveLength(8);
  expect(find('circle').hasAttribute('data-sym-tone')).toBe(false);
  expect(find('circle').getAttribute('stroke')).toBe('var(--tertiary)');
  expect(find('line').getAttribute('stroke')).toBe('currentColor');
  expect(find('svg text').getAttribute('fill')).toBe('currentColor');
  expect(find('.katex .mrel').closest('[data-sym-tone]')).toBeNull();
  await act(async () => find('.katex [data-sym]').focus());
  expect(view.container.querySelectorAll('[data-sym-active="true"]')).toHaveLength(9);
  expect(colored()).toHaveLength(8);
  await act(async () => find('.katex [data-sym]').blur());
  await clickElement(find('line'));
  expect(find('.mk-sym').dataset.symActive).toBe('true');
  await view.rerender(page(true));
  expect(colored()).toHaveLength(0);
  expect(store.getSnapshot('a').symRoles).toEqual({});
  await view.rerender(page());
  expect(colored()).toHaveLength(8);
});
