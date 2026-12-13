// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { ClassroomHandoutPane } from '../ClassroomHandoutPane.tsx';
import { InterleavedTurnBody } from '../shell/CompanionThreadParts.tsx';
import { mathOptions } from '../presentation/math-options.ts';
import { hydrateCanvasMarkupMath, renderCanvasMath } from '../presentation/MicroCanvasFrame.tsx';
import { createPageDocStateStore, PageDocStateProvider } from '../presentation/page-doc-state.ts';
import { BodyView } from './blocks.tsx';
import type { Page } from './contract.ts';
import { tocEntryText } from './outline.ts';
import { ReadingTocRail } from './ReadingOrbitRail.tsx';
import { TextbookWorkspace } from './TextbookWorkspace.tsx';

function makeInclineArtifact(id = 'incline_lab') {
  return {
    version: 2,
    id,
    revision: 'r1',
    title: '斜面受力互动图解',
    fallback: '回退说明',
    sections: [
      {
        id: `${id}_sec`,
        title: '交互验证',
        layout: 'stack',
        nodes: [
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

async function connectCanvas(iframe: HTMLIFrameElement) {
  const posted: { type: string; nonce?: string; state?: Record<string, unknown> }[] = [];
  const source = { postMessage: (msg: typeof posted[number]) => posted.push(msg) } as unknown as Window;
  Object.defineProperty(iframe, 'contentWindow', { value: source, configurable: true });

  async function send(data: Record<string, unknown>) {
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data, origin: 'null', source }));
    });
    await flushMicrotasks();
  }

  await send({ type: 'mangekyo:shell-ready' });
  const nonce = posted.find(msg => msg.type === 'mangekyo:mount')?.nonce;
  expect(nonce).toBeTruthy();
  await send({ type: 'mangekyo:ready', nonce });
  return { posted, drag: (patch: Record<string, unknown>) => send({ type: 'mangekyo:setState', nonce, patch }) };
}

describe('MAN-154 KaTeX \\htmlData whitelist, page-level data-sym brushing & outline sanitization', () => {
  afterEach(() => {
    location.hash = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('allows only allowlisted data-sym/data-sym-value \\htmlData and rejects unsafe KaTeX commands', () => {
    expect(mathOptions.trust({ command: '\\htmlData', attributes: { 'data-sym': 'theta' } })).toBe(true);
    expect(mathOptions.trust({ command: '\\htmlData', attributes: { 'data-sym': 'theta', 'data-sym-value': 'regime' } })).toBe(true);
    expect(mathOptions.trust({ command: '\\href', attributes: { href: 'javascript:alert(1)' } })).toBe(false);
    expect(mathOptions.trust({ command: '\\htmlData', attributes: { onclick: 'alert(1)' } })).toBe(false);
    expect(mathOptions.trust({ command: '\\htmlData', attributes: { 'data-sym': '<script>' } })).toBe(false);
    expect(mathOptions.trust({ command: '\\htmlData', attributes: { 'data-sym': '__proto__' } })).toBe(false);
    expect(mathOptions.trust({ command: '\\htmlData', attributes: {} })).toBe(false);
  });

  it('renders \\htmlData cleanly without red errors in formula block, ReadingTocRail, and MicroCanvasFrame', async () => {
    const formulaTex = 'f_s = \\mu \\htmlData{sym=theta}{\\cos\\theta} mg';

    const canvasHtml = hydrateCanvasMarkupMath(`<span data-tex="${formulaTex}"></span>`);
    expect(canvasHtml).toContain('data-sym="theta"');
    expect(canvasHtml).not.toContain('#cc0000');
    expect(canvasHtml).not.toContain('\\htmlData</mtext>');
    expect(canvasHtml).toContain('cos');

    // Unsafe command inside renderCanvasMath must still be rejected by KaTeX whitelist (no executable href attribute, red error token)
    const unsafeCanvasHtml = renderCanvasMath('\\href{javascript:alert(1)}{click}', false);
    expect(unsafeCanvasHtml).not.toContain('href=');
    expect(unsafeCanvasHtml).toContain('#cc0000');
    const unsafeClass = renderCanvasMath('\\htmlClass{malicious}{x}');
    expect(unsafeClass).not.toContain('class="malicious"');
    expect(unsafeClass).toContain('#cc0000');

    const mounted = await mountComponent(
      createElement(
        'div',
        null,
        createElement(BodyView, { body: { kind: 'formula', latex: formulaTex } }),
        createElement(ReadingTocRail, {
          items: [{ id: 'tb-f1', title: formulaTex, isFormula: true }],
          fontSize: 'md',
          narrow: false,
          onFontSize: () => {},
          onNarrowChange: () => {},
        }),
      ),
    );

    const formulaEl = mounted.container.querySelector('.tb-formula') as HTMLElement | null;
    const tocFormulaEl = mounted.container.querySelector('.ro-toc-title') as HTMLElement | null;
    expect(formulaEl).not.toBeNull();
    expect(tocFormulaEl).not.toBeNull();
    expect(formulaEl!.innerHTML).not.toContain('#cc0000');
    expect(formulaEl!.innerHTML).toContain('data-sym="theta"');
    expect(tocFormulaEl!.innerHTML).not.toContain('#cc0000');
    expect(tocFormulaEl!.innerHTML).toContain('data-sym="theta"');

    await mounted.unmount();
  });

  it('syncs micro_canvas handle brushing across sibling prose and independent formula blocks in TextbookWorkspace', async () => {
    const page: Page = {
      id: 'pg-incline',
      rev: 1,
      title: '斜面静摩擦力',
      purpose: ['storage', 'teaching'],
      accessEpoch: 'ep-1',
      blocks: [
        {
          id: 'b-prose',
          parentId: null,
          body: {
            kind: 'text',
            text: '当 <span data-sym="theta">斜面倾角 θ</span> 增大时，状态为 <span data-sym="regime" data-sym-value="regime">默认静止</span>。',
          },
        },
        {
          id: 'b-formula',
          parentId: null,
          body: {
            kind: 'formula',
            latex: 'f_s = \\mu \\htmlData{sym=theta}{\\cos\\theta} mg',
          },
        },
        {
          id: 'b-lab',
          parentId: null,
          body: {
            kind: 'interaction',
            view: makeInclineArtifact('incline_tb'),
          },
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/textbooks/pg-incline/proposals')) {
        return Response.json({ proposals: [] });
      }
      if (url.includes('/api/textbooks/pg-incline')) {
        return Response.json({ ...page, kind: 'textbook' });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      disconnect() {}
    });

    location.hash = '#textbook=pg-incline';
    const mounted = await mountComponent(
      createElement(TextbookWorkspace, { pages: [{ id: 'pg-incline', title: '斜面静摩擦力' }] }),
    );
    await flushMicrotasks();

    const iframe = mounted.container.querySelector('iframe.av-mc-frame') as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    const bridge = await connectCanvas(iframe!);

    const proseSym = mounted.container.querySelector('article[data-block-id="b-prose"] [data-sym="theta"]') as HTMLElement | null;
    const proseVal = mounted.container.querySelector('article[data-block-id="b-prose"] [data-sym-value="regime"]') as HTMLElement | null;
    const formulaSym = mounted.container.querySelector('article[data-block-id="b-formula"] [data-sym="theta"]') as HTMLElement | null;
    expect(proseSym).not.toBeNull();
    expect(proseVal?.textContent).toBe('默认静止');
    expect(formulaSym).not.toBeNull();

    // Dragging handle in micro_canvas highlights sibling prose + independent formula block & updates live value
    const callsBeforeBrush = fetchMock.mock.calls.length;
    await bridge.drag({ __symActive: 'theta', __symValues: { regime: '开始滑动' } });
    expect(proseSym!.getAttribute('data-sym-active')).toBe('true');
    expect(formulaSym!.getAttribute('data-sym-active')).toBe('true');
    expect(proseVal!.textContent).toBe('开始滑动');
    expect(fetchMock.mock.calls.length).toBe(callsBeforeBrush);
    expect(sessionStorage.getItem('mangekyo:tb-bridge:pg-incline:b-lab')).toBeNull();

    // Clicking independent formula symbol toggles activeSym off across sibling prose + posts to canvas
    await clickElement(formulaSym!);
    expect(proseSym!.getAttribute('data-sym-active')).toBeNull();
    expect(formulaSym!.getAttribute('data-sym-active')).toBeNull();
    const stateMsgs = bridge.posted.filter(msg => msg.type === 'mangekyo:state');
    expect(stateMsgs.at(-1)?.state?.__symActive).toBeNull();
    await clickElement(proseSym!);
    expect(formulaSym!.getAttribute('data-sym-active')).toBe('true');
    expect(bridge.posted.at(-1)).toMatchObject({ type: 'mangekyo:state', state: { __symActive: 'theta' } });

    await mounted.unmount();
  });

  it('isolates identical symbols in adjacent pages even when their store is shared', async () => {
    const store = createPageDocStateStore();
    const formula = { kind: 'formula', latex: '\\htmlData{sym=theta}{\\theta}' } as const;
    const mounted = await mountComponent(
      <>
        <PageDocStateProvider scopeId="textbook:a" store={store}><BodyView body={formula} /></PageDocStateProvider>
        <PageDocStateProvider scopeId="textbook:b" store={store}><BodyView body={formula} /></PageDocStateProvider>
      </>,
    );
    const [left, right] = mounted.container.querySelectorAll('[data-sym="theta"]');
    await clickElement(left!);
    expect(left!.getAttribute('data-sym-active')).toBe('true');
    expect(right!.getAttribute('data-sym-active')).toBeNull();
    await mounted.unmount();
  });

  it('shares symbols within a handout or companion reply, isolating instances and session changes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ patterns: [] })));
    const text = '<span data-sym="theta">倾角</span>';
    const math = '$\\htmlData{sym=theta}{\\cos\\theta}$';
    const lesson = (sessionId: string) => (
      <>
        <ClassroomHandoutPane
          room={{
            id: 'incline', rev: 1, topic: '斜面', minutes: 20, status: 'active', sessionId, steps: [], activeStepId: null,
            handout: {
              version: 2, rev: 1,
              blocks: [text, math].map((markdown, index) => ({
                id: String(index), kind: 'explanation', title: '斜面', markdown, status: 'presented',
              })),
            },
          }}
          focusedBlockId={null} onFocusBlock={vi.fn()} onRoomUpdated={vi.fn()} archiving={false} onArchive={async () => true}
        />
        <InterleavedTurnBody sessionId={sessionId} message={text + math} mounts={[]} live={false} />
        <InterleavedTurnBody sessionId={sessionId} message={text + math} mounts={[]} live={false} />
      </>
    );
    const mounted = await mountComponent(lesson('first'));
    const symbols = mounted.container.querySelectorAll('[data-sym="theta"]');
    expect(symbols).toHaveLength(6);
    await clickElement(symbols[0]!);
    expect(symbols[1]!.getAttribute('data-sym-active')).toBe('true');
    expect(symbols[2]!.getAttribute('data-sym-active')).toBeNull();
    await clickElement(symbols[2]!);
    expect(symbols[3]!.getAttribute('data-sym-active')).toBe('true');
    expect(symbols[4]!.getAttribute('data-sym-active')).toBeNull();
    await mounted.rerender(lesson('second'));
    expect(mounted.container.querySelectorAll('[data-sym-active]')).toHaveLength(0);
    await mounted.unmount();
  });

  it('strips <span data-sym> and unwraps \\htmlData in outline tocEntryText without truncated tags', () => {
    const longProse = tocEntryText({
      kind: 'text',
      text: '观察当斜面上放置木块并且逐渐增大 <span data-sym="theta">斜面倾角 θ</span> 时静摩擦力如何变化',
    });
    expect(longProse.title).not.toContain('<span');
    expect(longProse.title).not.toContain('</spa');
    expect(longProse.title).not.toContain('data-sym');
    expect(longProse.title).toContain('斜面倾角 θ');

    const formulaEntry = tocEntryText({
      kind: 'formula',
      latex: 'f_s = \\mu \\htmlData{sym=theta}{\\frac{\\cos\\theta}{1}} mg',
    });
    expect(formulaEntry.isFormula).toBe(true);
    expect(formulaEntry.title).not.toContain('\\htmlData');
    expect(formulaEntry.title).toContain('\\frac{\\cos\\theta}{1}');

    const nested = '<SPAN title="a > b" DATA-SYM = "x">角<span data-sym-value=theta>θ</span></SPAN>';
    const latex = '\\htmlData{sym=x}{\\cos{\\htmlData{sym=theta}{\\theta}}}';
    expect(tocEntryText({ kind: 'text', text: nested }).title).toBe('角θ');
    expect(tocEntryText({ kind: 'formula', latex }).title).toBe('\\cos{\\theta}');
  });
});

it.each(['L2', 'B_0', 'v_1', 'q'])('MAN-317 preserves %s through hover, focus, click and SVG capture', async key => {
  const text = `<Sym id="${key}">$L_2$</Sym> <SymVal id="${key}" fallback="1"/>`;
  const source = `<State name="${key}" initial={1}/><Stack>${text}<Stage viewBox="0 0 360 210">` +
    `<Drag bind="${key}" axis="x" bounds={[0.5,1.5]}><Circle sym="${key}" cx={200+(${key}-0.5)*140} cy={120} r={10}/>` +
    '</Drag></Stage></Stack>';
  const mounted = await mountComponent(<PageDocStateProvider scopeId="textbook:rods:live">
    <BodyView body={{ kind: 'text', text }} />
    <BodyView body={{ kind: 'mkx', source, title: '杆长', fallback: '等长' }} />
  </PageDocStateProvider>);
  try {
    const root = mounted.container;
    const active = () => root.querySelectorAll(`[data-sym="${key}"][data-sym-active="true"]`).length;
    const dispatch = async (el: Element, type: string) => {
      await act(async () => {
        el.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'mouse', bubbles: true }));
      });
    };
    const circle = root.querySelector('circle')!;
    const capture = vi.fn();
    Object.assign(circle, { setPointerCapture: capture });
    for (const selector of ['.tb-text .katex-html', '.tb-text .mk-sym-value', '.mkx .katex-html', '.mkx .mk-sym-value', 'circle']) {
      const el = root.querySelector(selector)!;
      await dispatch(el, 'pointerover');
      expect(active()).toBe(5);
      await dispatch(el, 'pointerdown');
      await act(async () => el.closest<HTMLElement>('[data-sym]')!.focus());
      await dispatch(el, 'pointerup');
      await clickElement(el);
      expect(active()).toBe(5);
      await dispatch(el, 'pointerout');
      expect(active()).toBe(0);
    }
    expect(capture).toHaveBeenCalledWith(7);
  } finally {
    await mounted.unmount();
  }
});
