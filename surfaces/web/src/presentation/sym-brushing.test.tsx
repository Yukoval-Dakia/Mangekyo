// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InteractiveArtifactV2 } from '@mangekyo/contracts/presentation';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import MathText from '../math-text.tsx';
import { MkxBlock } from './mkx/MkxBlock.tsx';
import { ArtifactView } from './ArtifactView.tsx';
import { createPageDocStateStore, pageDocState, PageDocStateProvider } from './page-doc-state.ts';

function makeCanvasArtifact(id: string, textBody: string): InteractiveArtifactV2 {
  return {
    version: 2,
    id,
    revision: 'r1',
    title: `图解 ${id}`,
    fallback: '回退说明',
    sections: [
      {
        id: `${id}_sec`,
        title: '交互验证',
        layout: 'stack',
        nodes: [
          { id: `${id}_txt`, kind: 'text', text: textBody },
          {
            id: `${id}_mc`,
            kind: 'micro_canvas',
            label: '斜面受力微画布',
            html: '<svg viewBox="0 0 240 140"><circle data-sym="theta" cx="80" cy="70" r="8"/></svg>',
            fallback: '画布文字版',
          },
        ],
      },
    ],
  };
}

function attachFakeIframe(iframe: HTMLIFrameElement) {
  const posted: unknown[] = [];
  const fakeWin = {
    postMessage: vi.fn((msg: unknown) => {
      posted.push(msg);
    }),
  } as unknown as Window;
  Object.defineProperty(iframe, 'contentWindow', { value: fakeWin, configurable: true });
  return {
    fakeWin,
    posted,
    async handshake() {
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          data: { type: 'mangekyo:shell-ready' },
          origin: 'null',
          source: fakeWin,
        }));
      });
      const mountMsg = posted.find(
        (m): m is { type: string; nonce: string } =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'mangekyo:mount',
      );
      expect(mountMsg?.nonce).toBeTruthy();
      const nonce = mountMsg!.nonce;
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          data: { type: 'mangekyo:ready', nonce },
          origin: 'null',
          source: fakeWin,
        }));
      });
      await flushMicrotasks();
      return nonce;
    },
    async postFromCanvas(payload: Record<string, unknown>) {
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          data: payload,
          origin: 'null',
          source: fakeWin,
        }));
      });
      await flushMicrotasks();
    },
  };
}

describe('MAN-95 GenUI 3.7 three-way data-sym brushing & scrubbing', () => {
  afterEach(() => {
    pageDocState.resetScope('scope-physics');
    pageDocState.resetScope('scope-left');
    pageDocState.resetScope('scope-right');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('syncs prose <-> KaTeX formula <-> micro_canvas bidirectionally with zero network or domain writes', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const onAction = vi.fn();
    const onBridgeStateChange = vi.fn();
    const onBridgeSubmit = vi.fn();
    const store = createPageDocStateStore();

    const artifact = makeCanvasArtifact(
      'incline',
      '当 <span data-sym="theta">斜面倾角</span> 增大，当前判据为 <span data-sym="regime" data-sym-value="regime">静止</span>。',
    );

    const mounted = await mountComponent(
      createElement(
        PageDocStateProvider,
        { scopeId: 'scope-physics', store },
        createElement(
          'div',
          { id: 'lesson-page' },
          createElement(
            'div',
            { id: 'prose-block' },
            createElement(MathText, {
              text: '观察 <span data-sym="theta">倾角 θ</span>，结论：<span data-sym="regime" data-sym-value="regime">默认静止</span>。',
            }),
          ),
          createElement(
            'div',
            { id: 'formula-block' },
            createElement(MathText, {
              text: '$f_s = \\mu \\htmlData{sym=theta}{\\cos\\theta} mg$',
            }),
          ),
          createElement(ArtifactView, {
            view: artifact,
            mount: { mountId: 'm_incline', stateRev: 0 },
            onAction,
            onBridgeStateChange,
            onBridgeSubmit,
          }),
        ),
      ),
    );

    const iframe = mounted.container.querySelector('iframe.av-mc-frame') as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    const bridge = attachFakeIframe(iframe!);
    const nonce = await bridge.handshake();

    const proseSym = mounted.container.querySelector('#prose-block [data-sym="theta"]') as HTMLElement | null;
    const formulaSym = mounted.container.querySelector('#formula-block [data-sym="theta"]') as HTMLElement | null;
    const artifactSym = mounted.container.querySelector('article [data-sym="theta"]') as HTMLElement | null;
    const proseVal = mounted.container.querySelector('#prose-block [data-sym-value="regime"]') as HTMLElement | null;
    const artifactVal = mounted.container.querySelector('article [data-sym-value="regime"]') as HTMLElement | null;

    expect(proseSym).not.toBeNull();
    expect(formulaSym).not.toBeNull();
    expect(artifactSym).not.toBeNull();
    expect(proseVal?.textContent).toBe('默认静止');
    expect(artifactVal?.textContent).toBe('静止');

    // 1) Prose hover -> highlights formula + artifact text + posts mangekyo:state to micro_canvas
    await act(async () => {
      proseSym!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    });
    expect(proseSym!.getAttribute('data-sym-active')).toBe('true');
    expect(formulaSym!.getAttribute('data-sym-active')).toBe('true');
    expect(artifactSym!.getAttribute('data-sym-active')).toBe('true');
    expect(bridge.posted).toContainEqual({
      nonce,
      type: 'mangekyo:state',
      state: { __symActive: 'theta', __symValues: {} },
    });

    // Pointer leave clears highlight across all three surfaces
    await act(async () => {
      proseSym!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
    });
    expect(proseSym!.getAttribute('data-sym-active')).toBeNull();
    expect(formulaSym!.getAttribute('data-sym-active')).toBeNull();
    expect(bridge.posted[bridge.posted.length - 1]).toEqual({
      nonce,
      type: 'mangekyo:state',
      state: { __symActive: null, __symValues: {} },
    });

    // 2) Formula tap/click -> highlights prose + artifact + notifies canvas
    await clickElement(formulaSym!);
    expect(proseSym!.getAttribute('data-sym-active')).toBe('true');
    expect(formulaSym!.getAttribute('data-sym-active')).toBe('true');
    expect(bridge.posted[bridge.posted.length - 1]).toEqual({
      nonce,
      type: 'mangekyo:state',
      state: { __symActive: 'theta', __symValues: {} },
    });

    // 3) Canvas drag / highlightSym + syncSymValue -> highlights prose/formula & updates qualitative readout in place (echo-free)
    const countBeforeCanvasMsg = bridge.posted.length;
    await bridge.postFromCanvas({
      nonce,
      type: 'mangekyo:setState',
      patch: {
        __symActive: 'regime',
        __symValues: { regime: '即将滑动（临界角 45°）' },
      },
    });
    expect(proseVal!.textContent).toBe('即将滑动（临界角 45°）');
    expect(artifactVal!.textContent).toBe('即将滑动（临界角 45°）');
    expect(proseVal!.getAttribute('data-sym-active')).toBe('true');
    expect(proseSym!.getAttribute('data-sym-active')).toBeNull();
    // Echo suppression: originating iframe does not receive its own sym update back
    expect(bridge.posted.length).toBe(countBeforeCanvasMsg);

    // Zero network / PG / domain-fact / bridge persistence writes
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onAction).not.toHaveBeenCalled();
    expect(onBridgeStateChange).not.toHaveBeenCalled();
    expect(onBridgeSubmit).not.toHaveBeenCalled();

    await mounted.unmount();
  });

  it('strictly isolates multiple scope instances with zero cross-talk', async () => {
    const store = createPageDocStateStore();
    const viewA = makeCanvasArtifact(
      'left_art',
      '<span data-sym="theta">左图 θ</span> · <span data-sym-value="regime">左初值</span>',
    );
    const viewB = makeCanvasArtifact(
      'right_art',
      '<span data-sym="theta">右图 θ</span> · <span data-sym-value="regime">右初值</span>',
    );

    const mounted = await mountComponent(
      createElement(
        'div',
        null,
        createElement(
          PageDocStateProvider,
          { scopeId: 'scope-left', store },
          createElement(ArtifactView, {
            view: viewA,
            mount: { mountId: 'm_left', stateRev: 0 },
            onAction: () => {},
          }),
        ),
        createElement(
          PageDocStateProvider,
          { scopeId: 'scope-right', store },
          createElement(ArtifactView, {
            view: viewB,
            mount: { mountId: 'm_right', stateRev: 0 },
            onAction: () => {},
          }),
        ),
      ),
    );

    const iframes = mounted.container.querySelectorAll('iframe.av-mc-frame');
    expect(iframes).toHaveLength(2);
    const leftBridge = attachFakeIframe(iframes[0] as HTMLIFrameElement);
    const rightBridge = attachFakeIframe(iframes[1] as HTMLIFrameElement);
    const leftNonce = await leftBridge.handshake();
    await rightBridge.handshake();
    const rightCountBefore = rightBridge.posted.length;

    // Trigger canvas brushing in left scope
    await leftBridge.postFromCanvas({
      nonce: leftNonce,
      type: 'mangekyo:setState',
      patch: { __symActive: 'theta', __symValues: { regime: '左图已滑动' } },
    });

    const leftSheet = mounted.container.querySelector('[data-sym-scope="scope-left"]')!;
    const rightSheet = mounted.container.querySelector('[data-sym-scope="scope-right"]')!;

    expect(leftSheet.querySelector('[data-sym="theta"]')?.getAttribute('data-sym-active')).toBe('true');
    expect(leftSheet.querySelector('[data-sym-value="regime"]')?.textContent).toBe('左图已滑动');

    // Right scope must remain completely unaffected
    expect(rightSheet.querySelector('[data-sym="theta"]')?.getAttribute('data-sym-active')).toBeNull();
    expect(rightSheet.querySelector('[data-sym-value="regime"]')?.textContent).toBe('右初值');
    expect(rightBridge.posted.length).toBe(rightCountBefore);

    await mounted.unmount();
  });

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
