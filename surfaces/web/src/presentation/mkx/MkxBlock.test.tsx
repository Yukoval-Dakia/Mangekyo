// @vitest-environment happy-dom
import { act } from 'react';
import { connectSim } from '../../__tests__/sim-harness.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, pressKey, setInputValue, type MountedHarness } from '../../__tests__/dom-harness.ts';
import MathText from '../../math-text.tsx';
import { createPageDocStateStore, PageDocStateProvider } from '../page-doc-state.ts';
import { MkxBlock } from './MkxBlock.tsx';

let mounted: MountedHarness;
const find = (selector: string) => mounted.container.querySelector<HTMLElement>(selector)!;
const contents = () => mounted.container.textContent;
const state = '<State name="x" initial={10}/><State name="y" initial={20}/>';
const derived = '<Derive name="F" expr={k*2}/><Derive name="k" expr={x+1}/>';
const prose = '<Sym id="F">力</Sym> <SymVal id="F" fallback="待定" />';
const formula = String.raw`<Formula expr="F_N=\sym{F}{F_{n}}={{F}}" syms={{ F: "F_N" }} />`;

afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function diagram(source: string) {
  const store = createPageDocStateStore();
  mounted = await mountComponent(
    <PageDocStateProvider scopeId="lesson" store={store}>
      <MathText text={prose} />
      <MkxBlock source={state + derived + source} />
    </PageDocStateProvider>,
  );
  return store;
}

async function pointer(el: Element, type: string, x: number, y: number, pointerId = 1) {
  await act(async () => {
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, clientX: x, clientY: y, pointerType: 'pen' }));
  });
}

function stage(body: string) {
  return `<Stage viewBox="0 0 100 100">${body}</Stage>`;
}

function dragHandle() {
  // 100 × 100 drawing centered in a 300 × 200 viewport. Content origin is (60, 20).
  vi.spyOn(find('svg'), 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 300, 200));
  const handle = find('.mkx-Drag');
  // Exercise the rect fallback unless a test supplies real stage and group matrices.
  Object.assign(handle, { getScreenCTM: () => null });
  Object.defineProperty(handle, 'setPointerCapture', { configurable: true, value: vi.fn() });
  return handle;
}

describe('MAN-256 原生 mkx', () => {
  it('brushes prose, live values, both KaTeX spellings, layout and SVG in the same scope without transport', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const store = await diagram(formula + '<Metric sym="F" value={F}/>' + stage('<Arrow sym="F" x2={F}/>'));
    const marks = [...mounted.container.querySelectorAll('[data-sym="F"]')];
    expect(find('[data-sym-value]').textContent).toBe('22');
    expect(mounted.container.querySelectorAll('.katex [data-sym="F"]')).toHaveLength(2);
    expect(marks).toHaveLength(6);
    await pointer(marks[0]!, 'pointerover', 0, 0);
    expect(marks.every(el => el.hasAttribute('data-sym-active'))).toBe(true);
    await pointer(marks[0]!, 'pointerout', 0, 0);
    expect(marks.every(el => !el.hasAttribute('data-sym-active'))).toBe(true);
    await clickElement(find('.katex [data-sym]'));
    expect(find('line').getAttribute('data-sym-active')).toBe('true');
    await act(async () => store.setActiveSym('lesson', null));
    await act(async () => find('line').dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
    expect(marks[0]!.getAttribute('data-sym-active')).toBe('true');
    await act(async () => store.setSymValue('lesson', 'x', 6));
    expect(find('line').getAttribute('x2')).toBe('14');
    expect(find('.mkx-Metric').textContent).toContain('14');
    expect(find('.katex-html').textContent).toContain('14');
    expect(find('[data-sym-value]').textContent).toBe('14');
    expect(store.getSnapshot('other').values).toEqual({});
    expect(fetch).not.toHaveBeenCalled();
    expect(find('iframe')).toBeNull();
  });

  it('maps letterboxed pointers, captures only the active pen, snaps, clamps, and supports keyboard adjustment', async () => {
    const store = await diagram(stage(
      '<Drag state="x" sym="F" axis="x" bounds={[5,85]} snap={[25,50]}><Circle cx={x} cy={y} r={8}/></Drag>' +
      '<Label x={x}>合力 {F}</Label>',
    ));
    const drag = dragHandle();
    await pointer(drag, 'pointerdown', 108, 40);
    expect(drag.setPointerCapture).toHaveBeenCalledWith(1);
    expect(drag.getAttribute('data-snapped')).toBe('true');
    expect(find('circle').getAttribute('cx')).toBe('25');
    expect(find('[data-sym-value]').textContent).toBe('52');
    expect(find('text').textContent).toBe('合力 52');
    await pointer(drag, 'pointermove', 300, 40, 2);
    expect(store.getSnapshot('lesson').values.x).toBe(25);
    await pointer(drag, 'pointermove', 300, 40);
    expect(store.getSnapshot('lesson').values.x).toBe(85);
    await pointer(drag, 'pointerup', 300, 40);
    await pointer(drag, 'pointermove', 110, 40);
    await pressKey(drag, 'ArrowLeft');
    expect(store.getSnapshot('lesson').values.x).toBeCloseTo(84.2);
  });

  it('links inline prose math and prevents annotations inside examples', async () => {
    const tex = String.raw`$\sym{Fn}{F_{N}}$`;
    mounted = await mountComponent(<MathText text={tex + ' 和 `' + tex + '`'} />);
    expect(find('.katex [data-sym]').dataset.sym).toBe('Fn');
    expect(find('code').textContent).toBe(tex);
  });

  it('preserves a streaming stage across prefixes, truncates incomplete geometry and never exposes Sim code', async () => {
    const first = '<Stage viewBox="0 0 320 180">';
    mounted = await mountComponent(<MkxBlock source={first} streaming />);
    const svg = find('svg');
    expect(svg.getAttribute('style')).toContain('320 / 180');
    await mounted.rerender(<MkxBlock source={first + '<Path d="M0 0L8 4L5'} streaming />);
    expect(find('svg')).toBe(svg);
    expect(find('path[data-path]').getAttribute('d')).toBe('M0 0L8 4');
    expect(contents()).not.toContain('Path');
    const sim = '<Sim>function onDraw(){ secret(); }';
    for (const source of [sim, sim + '</Sim>']) {
      await mounted.rerender(<MkxBlock source={source} streaming fallback="轨迹" />);
      expect(contents()).toContain('轨迹');
      expect(contents()).not.toContain('secret');
      expect(!!find('iframe')).toBe(source.endsWith('</Sim>'));
    }
  });

  it('uses the summary for simple, unrenderable, unsafe or non-skippable documents', async () => {
    mounted = await mountComponent(<MkxBlock source={formula} visualMode="simple" fallback="力的大小" />);
    expect(contents()).toBe('力的大小');
    for (const source of ['', '<Sta', '<State name="x"/>', '<script/>', '<PredictGate>答案</PredictGate>',
      '<Stage><Line stroke="url(//bad)"/></Stage>', '<Stage><Line stroke="var(--primary)"/></Stage>', '<Slider/>'.repeat(4)]) {
      await mounted.rerender(<MkxBlock source={source} streaming fallback="图示" />);
      expect(contents()).toBe('图示');
    }
  });

  it('retains the formula body while rejecting invalid annotations and arbitrary HTML', async () => {
    mounted = await mountComponent(<>
      <MathText text={'普通 <img src="bad"/> <Sym id="prototype">非法</Sym>'} />
      <MkxBlock source={String.raw`<Formula expr="\sym{bad key}{xyz}"/><Formula expr="\htmlData{evil=1}{x}"/>`} />
    </>);
    expect(find('.katex-html').textContent).toContain('xyz');
    expect(find('[data-sym], [data-evil], img, script')).toBeNull();
  });

  it('hides conclusions until skip or reveal and never submits', async () => {
    const source = '<PredictGate skippable prompt="预测方向" reveal="向左"><Card>解释</Card></PredictGate>';
    mounted = await mountComponent(<MkxBlock source={source} />);
    expect(contents()).not.toMatch(/向左|解释/);
    expect(find('form, [type=submit]')).toBeNull();
    await clickElement(find('button:last-child'));
    expect(contents()).toContain('向左解释');
  });
});

describe('MAN-315 容器数学排版', () => {
  it('renders intact TeX and updates adjacent expressions in both text and attributes', async () => {
    const source = '<State name="v" initial={3}/><Callout title="公式 $\\sqrt{2gH}$，速度 {v}">' +
      '取 $L_1=1\\,\\text{m}$、$CO_3^{2-}$，当前速度 {v} m/s，$$\\frac{a}{b}$$</Callout><Slider bind="v"/>';
    mounted = await mountComponent(<MkxBlock source={source} />);
    const tex = () => [...mounted.container.querySelectorAll('.katex annotation')].map(n => n.textContent);
    const expected = ['\\sqrt{2gH}', 'L_1=1\\,\\text{m}', 'CO_3^{2-}', '\\frac{a}{b}'];
    expect(tex()).toEqual(expected);
    expect(find('.mkx-Callout .katex-display .mfrac')).toBeTruthy();
    expect(contents()).not.toMatch(/\$|—/);
    expect(contents()).toContain('当前速度 3 m/s');
    await setInputValue(find('input') as HTMLInputElement, '12');
    expect(find('.mkx-Callout strong').textContent).toContain('速度 12');
    expect(contents()).toContain('当前速度 12 m/s');
    expect(tex()).toEqual(expected);
  });

  it('keeps notes, ink, marks, math and linked symbols in the same inline run', async () => {
    const store = await diagram('<Callout>$q$ :mark[$B L_1 I$]{kind=key} :ink[$x^{2}$]{tone=warn}' +
      ':note[$\\text{m}$] <Sym id="x">$x$</Sym> <SymVal id="x" unit="$\\text{m}$"/></Callout>');
    const run = find('.mkx-Callout > span');
    expect(run.querySelectorAll('.katex')).toHaveLength(6);
    expect(run.querySelector('p')).toBeNull();
    expect(run.textContent).not.toMatch(/\$|—/);
    for (const selector of ['mark', '.mk-ink', '.mk-note', '.mk-sym-value']) {
      expect(run.querySelector(selector + ' .katex')).toBeTruthy();
    }
    await clickElement(find('.mk-note-toggle'));
    expect(find('.mk-note').getAttribute('data-open')).toBe('true');
    await clickElement(find('.mkx-Callout .mk-sym .katex'));
    expect(store.getSnapshot('lesson').activeSym).toBe('x');
    expect(find('.mkx-Callout .mk-sym-value').getAttribute('data-sym-active')).toBe('true');
  });

  it('reveals only requested math and keeps prices, escapes and adjacent Markdown literal', async () => {
    const source = '<PredictGate skippable prompt="若 $L_1=1\\,\\text{m}$" reveal="$$\\frac{a}{b}$$">' +
      '花费 $5 和 $10，\\$20 **普通文字**</PredictGate>';
    mounted = await mountComponent(<MkxBlock source={source} />);
    expect(find('.mkx-PredictGate strong .katex annotation').textContent).toBe('L_1=1\\,\\text{m}');
    expect(find('.katex-display')).toBeNull();
    await clickElement(find('.mkx-PredictGate button'));
    expect(find('.katex-display')).toBeTruthy();
    expect(contents()).toContain('花费 $5 和 $10，$20 **普通文字**');
    await mounted.rerender(
      <MkxBlock source='<State name="v" initial={7}/><Card title="花费 $5, 速度 {v}, 预算 $10">花费 $5, 当前 {v}, 预算 $10</Card>' />,
    );
    expect(find('.katex')).toBeNull();
    expect(contents()).toContain('花费 $5, 速度 7, 预算 $10');
    expect(contents()).toContain('花费 $5, 当前 7, 预算 $10');
  });
});

describe('MAN-317 wide Stage and physical drag axes', () => {
  const length = '<State name="L2" initial={1.0}/>';
  const handle = '<Drag bind="L2" axis="x" bounds={[0.5,1.5]}>';
  const circle = '<Circle cx={200 + (L2 - 0.5) * 140} cy={120} r={10}/>';
  const source = length + '<Stack measure="wide"><Stage viewBox="0 0 360 210">' + handle + circle +
    '</Drag></Stage><Compare><Metric value={L2}/><Metric value={1}/></Compare></Stack>';

  it('keeps the grab offset, clamps in metres and lets the keyboard fine-tune the same value', async () => {
    const store = await diagram(source);
    const drag = dragHandle();
    Object.assign(drag, { getScreenCTM: () => new DOMMatrix([2, 0, 0, 2, 60, 20]) });
    const read = () => store.getSnapshot('lesson').values.L2;
    const mouse = async (type: string, x: number) => {
      await act(async () => {
        drag.dispatchEvent(new PointerEvent(type, {
          pointerType: 'mouse', pointerId: 1, bubbles: true, clientX: 60 + 2 * x, clientY: 260,
        }));
      });
    };
    await mouse('pointerdown', 274);
    expect(read()).toBe(1);
    await mouse('pointermove', 309);
    expect(read()).toBeCloseTo(1.25);
    expect(find('circle').getAttribute('cx')).toBe('305');
    expect(find('.mkx-Metric').textContent).toContain('1.25');
    await mouse('pointermove', 239);
    expect(read()).toBeCloseTo(0.75);
    await mouse('pointermove', 100);
    expect(read()).toBe(0.5);
    await mouse('pointermove', 360);
    await mouse('pointerup', 360);
    await pressKey(drag, 'ArrowRight');
    expect(read()).toBe(1.5);
    await pressKey(drag, 'ArrowLeft');
    expect(read()).toBeCloseTo(1.49);
    await pressKey(drag, 'ArrowDown');
    expect(read()).toBeCloseTo(1.48);
    await pressKey(drag, 'ArrowUp');
    expect(read()).toBeCloseTo(1.49);
  });

  it('inverts a decreasing, nonlinear vertical coordinate and ignores constant endpoints', async () => {
    const store = await diagram(length + stage('<Drag bind="L2" axis="y" bounds={[0.5,1.5]}>' +
      '<Line x1={10} y1={90} x2={10} y2={90-32*L2*L2}/></Drag>'));
    const drag = dragHandle();
    await pointer(drag, 'pointerdown', 80, 136);
    await pointer(drag, 'pointermove', 80, 100);
    expect(store.getSnapshot('lesson').values.L2).toBeCloseTo(1.25);
    expect(Number(find('line').getAttribute('y2'))).toBeCloseTo(40);
  });

  it('uses relative displacement for a fixed child and keeps a tiny default axis visible', async () => {
    const store = await diagram(length + stage(handle + '<Circle cx={50} cy={20} r={5}/></Drag>' + handle + '</Drag>'));
    const drag = dragHandle();
    const knob = find('.mkx-Drag:last-child circle');
    expect(knob.getAttribute('cx')).toBe('50');
    await pointer(drag, 'pointerdown', 160, 60);
    await pointer(drag, 'pointermove', 210, 60);
    expect(store.getSnapshot('lesson').values.L2).toBeCloseTo(1.25);
    expect(knob.getAttribute('cx')).toBe('71');
    await pointer(drag, 'pointerup', 210, 60);
    const second = find('.mkx-Drag:last-child');
    Object.assign(second, { getScreenCTM: () => null, setPointerCapture: vi.fn() });
    await pointer(second, 'pointerdown', 202, 120);
    await pointer(second, 'pointermove', 160, 120);
    expect(store.getSnapshot('lesson').values.L2).toBeCloseTo(1);
    expect(knob.getAttribute('cx')).toBe('50');
  });
});

it('MAN-359 closes each finite area against its own reversed baseline and projects parametric samples', async () => {
  await diagram('<SymbolRole sym="F" tone="accent"/>' + stage('<Curve expr={x} to={2} samples={2} fillTo={0} stroke="primary"/>' +
    '<Curve expr={1/x} from={-2} to={2} samples={4} fillTo={0.5*x}/>' +
    '<Axes domainX={[0,2]} domainY={[1,5]} pad={10}>' +
    '<Curve sym="F" xExpr={t} yExpr={1+t*t} from={0} to={2} samples={2} fillTo="axis"/></Axes>' +
    '<Curve xExpr={2*t} yExpr={t*t} from={0} to={2} samples={2} fillTo={0.5*x}/>' +
    '<Group stroke="accent"><Curve expr={x} to={2} samples={2} fillTo="axis" muted/></Group>' +
    '<Curve parametric xExpr={t} yExpr={t} samples={9999}/>'));
  const areas = mounted.container.querySelectorAll('.mkx-curve-area');
  expect(areas[0]?.getAttribute('d')).toBe('M0 0 L1 1 L2 2 L2 0 L1 0 L0 0 Z');
  expect(areas[0]?.getAttribute('fill')).toBe('var(--primary)');
  expect(areas[0]?.nextElementSibling?.getAttribute('fill')).toBe('none');
  expect(areas[1]?.getAttribute('d')).toBe('M-2 -0.5 L-1 -1 L-1 -0.5 L-2 -1 Z M1 1 L2 0.5 L2 1 L1 0.5 Z');
  expect(areas[2]?.getAttribute('d')).toBe('M10 90 L50 70 L90 10 L90 90 L50 90 L10 90 Z');
  expect([areas[2]?.getAttribute('data-sym-tone'), areas[2]?.getAttribute('fill')]).toEqual(['accent', 'currentColor']);
  expect(areas[3]?.getAttribute('d')).toBe('M0 0 L2 1 L4 4 L4 2 L2 1 L0 0 Z');
  expect([areas[4]?.getAttribute('fill'), areas[4]?.getAttribute('data-muted')]).toEqual(['var(--on-info-container)', 'true']);
  expect(find('svg > g > path:last-child').getAttribute('d')?.match(/[ML]/g)).toHaveLength(512);
});

it('MAN-365 limits a math drag by a sibling slider without quantizing the state or formula', async () => {
  const store = await diagram('<State name="t" initial={3.000493407}/><State name="limit" initial={4}/>' +
    stage('<Axes domainX={[0,5]} domainY={[0,12]} pad={10}>' +
      '<Drag bind="t" handle="knob" y={12-3*t} precision={2} unit="s"/></Axes>') +
    '<Stack><Slider bind="t" min={0} max={limit} step={0.1} unit="s"/><Metric value={t}/></Stack>');
  const drag = dragHandle();
  const time = () => store.getSnapshot('lesson').values.t;
  expect(find('output').textContent).toBe('3 s');
  expect(find('.mkx-Metric').textContent).toContain('3.000493407');
  expect(time()).toBe(3.000493407);
  expect(drag.getAttribute('aria-valuemax')).toBe('4');
  await pointer(drag, 'pointerdown', 236, 120);
  expect(time()).toBe(4);
  expect(find('.mkx-drag-core').getAttribute('cx')).toBe('74');
  await pointer(drag, 'pointermove', 181, 120);
  expect(time()).toBe(3.15625);
  expect(find('output').textContent).toBe('3.2 s');
  await act(async () => store.setSymValue('lesson', 'limit', 2));
  await pointer(drag, 'pointermove', 236, 120);
  await pointer(drag, 'pointerup', 236, 120);
  expect(time()).toBe(2);
  await pressKey(drag, 'ArrowRight');
  expect(time()).toBe(2);
  await pressKey(drag, 'Enter');
  expect(time()).toBe(2);
  await setInputValue(find('input[type=range]') as HTMLInputElement, '0');
  expect([time(), find('output').textContent]).toEqual([0, '0 s']);
});

it.each([
  ['-2', '0.1+0.2', -1.234567, '-1.2'],
  ['-0.05', '0.1', 0.1549, '0.15'],
  ['0', '2.5e-7', 0.000001234, '0.00000123'],
  ['-2', '0', -0.003, '0'],
  ['-2', '0.01', -1.005, '-1.01'],
] as const)('MAN-365 formats slider from %s with step %s', async (min, step, value, expected) => {
  await diagram(`<Slider value={${value}} min={${min}} step={${step}} unit="m"/>`);
  expect(find('output').textContent).toBe(expected + ' m');
});

it('MAN-365 intersects explicit drag bounds and locks only conflicting bindings', async () => {
  const store = await diagram('<State name="z" initial={7}/><Slider bind="x" min={4} max={16} step={0.5}/>' +
    stage('<Drag bind="x" bounds={[8,12]}/><Drag bind="x" bounds={[0,100]}/>' +
      '<Drag bind="z" bounds={[20,30]}/><Drag bind="y"/><Drag bind={["y","x"]}/>') +
    '<Slider bind="z" min={5} max={15}/><Slider bind="x" min={5} max={15}/>');
  const inputs = [...mounted.container.querySelectorAll('input')];
  expect(inputs.map(s => s.disabled ? null : [s.min, s.max])).toEqual([['8', '12'], null, ['8', '12']]);
  const handles = [...mounted.container.querySelectorAll<HTMLElement>('.mkx-Drag')];
  expect(handles.map(h => [h.getAttribute('aria-valuemin'), h.getAttribute('aria-valuemax')])).toEqual([
    ['8', '12'], ['8', '12'], [null, null], ['0', '100'], ['0', '100'],
  ]);
  expect(handles[2]!.getAttribute('aria-disabled')).toBe('true');
  await pressKey(handles[2]!, 'ArrowRight');
  expect(store.getSnapshot('lesson').values.x).toBe(10);
  await setInputValue(inputs[0]!, '16');
  expect(store.getSnapshot('lesson').values.x).toBe(12);
  await pressKey(handles[4]!, 'ArrowDown');
  expect(store.getSnapshot('lesson').values).toMatchObject({ x: 12, y: 20, z: 7 });
});

it.each([['Tabs', 'Tab'], ['Stepper', 'Step']])('MAN-365 follows only the mounted %s controls', async (nav, option) => {
  const branch = (value: string, lo: number, hi: number) => `<${option} value="${value}">` +
    stage(`<Drag bind="x" bounds={[${lo},${hi}]}/>`) + `<Slider bind="y" min={${lo}} max={${hi}}/></${option}>`;
  await diagram('<Slider bind="x" max={10}/>' + stage('<Drag bind="y"/>') +
    `<${nav} active="right">${branch('left', 0, 4)}${branch('right', 5, 10)}</${nav}>`);
  const ranges = () => [...mounted.container.querySelectorAll('input, .mkx-Drag')].map(e =>
    [e.getAttribute('min') ?? e.getAttribute('aria-valuemin'), e.getAttribute('max') ?? e.getAttribute('aria-valuemax')]);
  expect(ranges()).toEqual(Array(4).fill(['5', '10']));
  await clickElement(find('button[aria-pressed="false"]'));
  expect(ranges()).toEqual(Array(4).fill(['0', '4']));
  await clickElement(find('button[aria-pressed="false"]'));
  expect(ranges()).toEqual(Array(4).fill(['5', '10']));
});

it('MAN-365 recomputes bound navigation and excludes controls behind a prediction', async () => {
  const store = await diagram('<State name="n" initial={0}/><Slider bind="x" max={20}/>' +
    '<Tabs bind="n"><Tab>' + stage('<Drag bind="x" bounds={[1,8]}/>') + '</Tab>' +
    '<Tab><PredictGate skippable>' + stage('<Drag bind="x" bounds={[9,14]}/>') + '</PredictGate></Tab></Tabs>');
  const slider = find('input') as HTMLInputElement;
  expect(slider.max).toBe('8');
  await act(async () => store.setSymValue('lesson', 'n', 1));
  expect(slider.max).toBe('20');
  await clickElement(find('.mkx-PredictGate button'));
  expect([slider.min, slider.max]).toEqual(['9', '14']);
  await clickElement(find('button[aria-pressed="false"]'));
  expect(slider.max).toBe('8');
  await clickElement(find('button[aria-pressed="false"]'));
  expect(slider.max).toBe('20');
});

it('MAN-365 preserves the slider step origin inside a narrower interval', async () => {
  const store = await diagram('<Slider bind="x" min={0.05} max={20} step={0.1}/>' +
    stage('<Drag bind="x" bounds={[8,12]}/><Drag bind="x" bounds={[1,2]} visible={0}/>'));
  const input = find('input') as HTMLInputElement;
  expect([input.min, input.max, input.step]).toEqual(['8.05', '12', '0.1']);
  await setInputValue(input, '8.15');
  expect(store.getSnapshot('lesson').values.x).toBe(8.15);
  expect(find('output').textContent?.trim()).toBe('8.15');
});

it('MAN-359 drags in math units, shows a transient readout and restores initial state', async () => {
  const store = await diagram(stage('<Axes domainX={[0,10]} domainY={[0,10]} pad={10}>' +
    '<Drag bind="x" handle="knob" readout precision={1} unit="m"/>' +
    '<Drag bind="x" axis="y" handle="rail" readout="false"/></Axes>'));
  const drag = dragHandle();
  const x = () => store.getSnapshot('lesson').values.x;
  expect(find('.mkx-drag-rail[y1="90"][y2="10"]')).toBeTruthy();
  await pointer(drag, 'pointerdown', 240, 120);
  await pointer(drag, 'pointermove', 140, 120);
  expect(x()).toBe(3.75);
  expect(find('[data-dragging] .mkx-drag-readout').textContent).toBe('3.8 m');
  await pointer(drag, 'pointerup', 140, 120);
  expect(find('.mkx-drag-readout')).toBeNull();
  await act(async () => { drag.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  expect(x()).toBe(10);
  await pressKey(drag, 'ArrowLeft');
  expect(x()).toBeCloseTo(9.9);
  await pressKey(drag, 'Enter');
  expect(x()).toBe(10);
});

it('MAN-359 follows a directly bound point with a ring and resets both axes', async () => {
  const store = await diagram(stage('<Axes domainX={[0,40]} domainY={[0,40]} pad={10}>' +
    '<Drag bind={["x","y"]} handle="ring"><Circle cx={x} cy={y} r={3}/></Drag></Axes>' +
    '<Drag bind="x" axis="x" bounds={[0,100]} handle="knob"><Line x1={x} y1={20} x2={x} y2={80}/></Drag>'));
  const drag = dragHandle();
  const hit = find('[data-handle="ring"] .mkx-drag-hit');
  const lineKnob = find('[data-handle="knob"] .mkx-drag-core');
  expect([lineKnob.getAttribute('cx'), lineKnob.getAttribute('cy')]).toEqual(['10', '50']);
  expect(hit.getAttribute('stroke-width')).toBe('46');
  await pointer(drag, 'pointerdown', 120, 120);
  await pointer(drag, 'pointermove', 160, 40);
  expect(hit.getAttribute('cy')).toBe('10');
  expect(find('.mkx-drag-readout').textContent).toBe('(20, 40)');
  await pointer(drag, 'pointerup', 160, 40);
  await pressKey(drag, 'Enter');
  expect(store.getSnapshot('lesson').values).toMatchObject({ x: 10, y: 20 });
});

it('MAN-310 maintains a static role on prose, math and shapes across focus, conflict and removal', async () => {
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
  mounted = await mountComponent(page());
  const find = (s: string) => mounted.container.querySelector<HTMLElement>(s)!;
  const colored = () => mounted.container.querySelectorAll('[data-sym="v"][data-sym-tone="accent"]');
  expect(colored()).toHaveLength(8);
  expect(find('circle').hasAttribute('data-sym-tone')).toBe(false);
  expect(find('circle').getAttribute('stroke')).toBe('var(--tertiary)');
  expect(find('line').getAttribute('stroke')).toBe('currentColor');
  expect(find('svg text').getAttribute('fill')).toBe('currentColor');
  expect(find('.katex .mrel').closest('[data-sym-tone]')).toBeNull();
  await act(async () => find('.katex [data-sym]').focus());
  expect(mounted.container.querySelectorAll('[data-sym-active="true"]')).toHaveLength(9);
  expect(colored()).toHaveLength(8);
  await act(async () => find('.katex [data-sym]').blur());
  await clickElement(find('line'));
  expect(find('.mk-sym').dataset.symActive).toBe('true');
  await mounted.rerender(page(true));
  expect(colored()).toHaveLength(0);
  expect(store.getSnapshot('a').symRoles).toEqual({});
  await mounted.rerender(page());
  expect(colored()).toHaveLength(8);
});

it('MAN-355 projects samples and upright geometry and inverts vertical pointer and keyboard input', async () => {
  const store = await diagram('<State name="v" initial={0}/>' + stage(
    '<Axes domainX={[0,10]} domainY={[-2,2]} pad={10} grid>' +
    '<Curve expr={x/5-1} samples={2}/><Circle cx={5} cy={2} r={4}/><Arrow x1={0} y1={-2} x2={10} y2={2}/>' +
    '<Label x={5} y={-2}>低</Label><Repeat var="i" from={0} to={10} step={5}><Point x={i} y={1}/></Repeat>' +
    '<Rect x={5} y={1} width={-5} height={-2}/><Polygon points={[[0,0],[5,1],[10,0]]}/>' +
    '<Ellipse cx={5} cy={1} rx={4} ry={3}/><Arc cx={5} cy={0} r={8} start={0} end={90}/>' +
    '<Drag bind="v" axis="y"><Point x={5} y={v}/></Drag></Axes><Axes origin={[7,8]} xMin={1} xMax={17}/>',
  ));
  expect(find('path[d="M10 70 L50 50 L90 30"]')).toBeTruthy();
  expect(find('circle[cx="50"][cy="10"][r="4"]')).toBeTruthy();
  expect(find('line[x1="10"][y1="90"][x2="90"][y2="10"][marker-end]')).toBeTruthy();
  expect(find('text[x="50"][y="90"]').textContent).toBe('低');
  expect(find('g[transform*="scale"]')).toBeNull();
  expect(find('rect[x="10"][y="30"][width="40"][height="40"]')).toBeTruthy();
  expect(find('polygon').getAttribute('points')).toBe('10 50 50 30 90 50');
  expect(find('ellipse[cx="50"][cy="30"][rx="4"][ry="3"]')).toBeTruthy();
  expect(find('path[d="M58 50A8 8 0 0 0 50 42"]')).toBeTruthy();
  expect(find('line[x1="1"][x2="17"][y1="8"]')).toBeTruthy();
  expect(mounted.container.querySelectorAll('circle[cy="30"]')).toHaveLength(3);
  const drag = dragHandle();
  await pointer(drag, 'pointerdown', 160, 120);
  await pointer(drag, 'pointermove', 160, 80);
  expect(store.getSnapshot('lesson').values.v).toBe(1);
  await pressKey(drag, 'ArrowUp');
  expect(store.getSnapshot('lesson').values.v).toBeCloseTo(1.04);
});

it('MAN-355 gives repeated layouts and stages isolated variables and one shared node budget', async () => {
  const store = await diagram('<Row><Repeat var="x" over={[1,2,"y"]}><Metric value={x}/></Repeat></Row>' +
    '<Repeat var="i" from={0} to={5} step={0}><Card>不可见</Card></Repeat>' +
    stage('<Repeat var="i" count={999}><Point x={i}/></Repeat>') +
    '<Grid><Repeat var="i" count={64}><Repeat var="j" count={64}><Metric value={i+j}/></Repeat></Repeat></Grid>');
  expect(find('.mkx-Row').textContent?.replace(/\s/g, '')).toBe('1220');
  expect(store.getSnapshot('lesson').values).toMatchObject({ x: 10, y: 20 });
  expect(store.getSnapshot('lesson').values.i).toBeUndefined();
  expect(find('.mkx-Card')).toBeNull();
  expect(mounted.container.querySelectorAll('circle')).toHaveLength(64);
  const count = mounted.container.querySelectorAll('.mkx-Metric, circle').length;
  expect(count).toBeGreaterThan(240);
  expect(count).toBeLessThanOrEqual(256);
});

it('MAN-355 synchronizes a wide 60 fps Sim with a marked slider and metric hierarchy', async () => {
  await diagram('<Stack measure="wide"><Slider bind="x" min={0} max={10} ticks={[0,5,5,10]}/>' +
    '<Metric emphasis="primary" value={x}/><Metric emphasis="secondary" value={missing}/>' +
    '<Sim width={480} height={240} fps={60} controls bind={["x","y"]}>' +
    'function onReset(s){s.t=0} function onStep(dt,s){s.t+=dt} function onDraw(c,s){c.fillRect(s.x,s.y,s.t,1)}</Sim></Stack>');
  expect(find('.mkx-ticks').textContent).toBe('0510');
  expect(find('[data-emphasis="secondary"]').textContent).toContain('—');
  const frame = find('.mkx[data-measure="wide"] iframe') as HTMLIFrameElement;
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  const { raw, frames, running, sent } = await connectSim(frame);
  const root = document.documentElement;
  const previous = root.dataset.theme;
  try {
    await act(async () => { root.dataset.theme = 'dark'; });
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ action: 'theme', theme: expect.objectContaining({ mode: 'dark' }) }), '*');
  } finally {
    if (previous === undefined) delete root.dataset.theme;
    else root.dataset.theme = previous;
  }
  await setInputValue(find('input') as HTMLInputElement, '5');
  await frames(1, 1);
  expect(raw.fillRect).toHaveBeenLastCalledWith(5, 20, 1 / 60, 1);
  expect(find('[data-emphasis="primary"]').textContent).toContain('5');
  await clickElement(find('.mkx-Sim button'));
  expect(running()).toBe(false);
  await clickElement(find('.mkx-Sim button:last-child'));
  expect(raw.fillRect).toHaveBeenLastCalledWith(5, 20, 0, 1);
  await clickElement(find('.mkx-Sim button'));
  expect(running()).toBe(true);
  await frames(10, 51);
  expect(running()).toBe(false);
  expect(contents()).toContain('已自动暂停');
});

it('MAN-355 includes decimal endpoints, drops unsafe ranges and bounds dense scales', async () => {
  await diagram('<Row><Repeat var="i" from={0} to={0.3} step={0.1}><Metric value={i}/></Repeat></Row>' +
    '<Repeat var="i" from={0} to={1} step={-1}><Card/></Repeat><Repeat var="i" from={0} to={1} step={1/0}><Card/></Repeat>' +
    '<Slider marks={500}/>' + stage('<Axes domainX={[0,0]} domainY={[0,1]}><Point/></Axes>' +
      '<Axes domainX={[0,1]} domainY={[-1,1]} xTicks={999} yTicks={999} grid={false}/>'));
  expect(mounted.container.querySelectorAll('.mkx-Metric')).toHaveLength(4);
  expect(find('.mkx-Card, circle')).toBeNull();
  expect(mounted.container.querySelectorAll('.mkx-ticks > span')).toHaveLength(12);
  expect(mounted.container.querySelectorAll('.mkx-axes line')).toHaveLength(66);
  const store = await diagram('<Stack visible={0}><Repeat var="i" count={64}><Card><Metric/><Metric/><Metric/></Card></Repeat></Stack>' +
    '<Repeat var="x" over={[1,2]}><Metric label="局部" value={x}/><SymVal id="x"/></Repeat>');
  expect(mounted.container.querySelectorAll('.mkx-Metric')).toHaveLength(2);
  expect([...mounted.container.querySelectorAll('[data-sym="x"]')].map(el => el.textContent)).toEqual(['1', '2']);
  expect(store.getSnapshot('lesson').values.x).toBe(10);
  await diagram('<Stage viewBox="0 0 100 100"><Axes pad={10} domainX={[0,10]} domainY={[0,4]}>' +
    '<Group rotate={90}><Point x={1} y={0}/></Group></Axes></Stage>');
  expect(Number(find('circle').getAttribute('cx'))).toBeCloseTo(10);
  expect(Number(find('circle').getAttribute('cy'))).toBeCloseTo(70);
  await diagram('<Stage viewBox="0 0 100 100"><Axes pad={10} domainX={[-5,5]} domainY={[-5,5]}>' +
    '<Group rotate={90}><Arc cx={0} cy={0} r={10} start={0} end={90}/><Path d="M60 50L70 50"/></Group></Axes></Stage>');
  const paths = mounted.container.querySelectorAll('svg > g path');
  expect(paths[0]?.getAttribute('d')).toMatch(/^M50 40A10 10 0 0 0 40 50$/);
  expect(paths[1]?.getAttribute('transform')).toMatch(/^matrix\(/);
});

function frames() {
  let now = 0;
  let id = 0;
  const queue = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { queue.set(++id, fn); return id; });
  vi.stubGlobal('cancelAnimationFrame', (key: number) => queue.delete(key));
  const step = (ms: number) => act(async () => {
    now += ms;
    for (const [key, fn] of [...queue]) if (queue.delete(key)) fn(now);
  });
  return { queue, step };
}

it('MAN-358 shares read-only clock values, suspends hidden frames and follows focus across SVG and layout', async () => {
  const { queue, step } = frames();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const store = await diagram('<Clock name="t" min={0} max={2} speed={10} controls autoplay/>' +
    '<Derive name="z" expr={t*2}/><SymVal id="z"/><Preset set={{t:99}}/><Metric muted={z < 2}/>' +
    stage('<Point x={z} sym="z" highlight={z == 2}/>'));
  expect(find('.mkx-Metric[data-muted="true"]')).toBeTruthy();
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(queue.size).toBe(0);
  await step(5000);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  await step(100);
  await clickElement(find('.mkx-Preset button'));
  expect(store.getSnapshot('lesson').values).toMatchObject({ t: 1, z: 2 });
  expect(find('[data-sym-value="z"]').textContent).toBe('2');
  expect(find('circle[data-highlight="true"][cx="2"]')).toBeTruthy();
  expect(find('[data-muted]')).toBeNull();
  const play = find('.mkx-Clock button');
  await clickElement(play);
  expect(queue.size).toBe(0);
  await clickElement(play);
  await step(100);
  expect(queue.size).toBe(0);
  expect(store.getSnapshot('lesson').values.t).toBe(2);
  await clickElement(find('.mkx-Clock button + button'));
  expect(store.getSnapshot('lesson').values.t).toBe(0);
  await clickElement(play);
  await mounted.unmount();
  expect(queue.size).toBe(0);
});

it('MAN-358 inherits stage easing, interrupts on input and honors reduced motion without disabling play', async () => {
  const { queue, step } = frames();
  const store = await diagram('<Clock name="t" max={0.075} loop controls autoplay/><Derive name="sum" expr={x+t}/>' +
    '<Stage transition={400}/><Preset set={{x:30}}/><Slider bind="x"/>' +
    '<Preset transition={0} set={{x:5}}/>');
  const preset = find('.mkx-Preset button');
  await clickElement(preset);
  await step(200);
  const { x, F, t, sum } = store.getSnapshot('lesson').values;
  expect(t).toBeCloseTo(0.025);
  expect(sum).toBeCloseTo(Number(x) + 0.025);
  expect(x).toBeGreaterThan(20);
  expect(x).toBeLessThan(30);
  expect(F).toBe((Number(x) + 1) * 2);
  await setInputValue(find('.mkx-Clock input') as HTMLInputElement, '0.05');
  expect(store.getSnapshot('lesson').values.t).toBeCloseTo(0.05);
  await setInputValue(find('.mkx-Slider input') as HTMLInputElement, '12');
  expect(queue.size).toBe(0);
  await clickElement(preset);
  await step(400);
  expect(store.getSnapshot('lesson').values.x).toBe(30);
  await clickElement(find('.mkx-Preset:last-child button'));
  expect(store.getSnapshot('lesson').values.x).toBe(5);
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  await clickElement(preset);
  expect(store.getSnapshot('lesson').values.x).toBe(30);
  await mounted.rerender(<MkxBlock source='<Clock name="t" from={0} duration={0.08} loop="pingpong" autoplay controls/>' />);
  expect(queue.size).toBe(0);
  await clickElement(find('.mkx-Clock button'));
  await step(100);
  expect((find('input') as HTMLInputElement).valueAsNumber).toBeCloseTo(0.75);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  await mounted.rerender(<MkxBlock source={'<State name="limit" initial={2}/><Derive name="cap" expr={limit*2}/>' +
    '<State name="spd" initial={5}/><Clock name="t" max={cap} speed={spd} autoplay controls/><Slider bind="limit" max={4}/>'} />);
  expect((find('.mkx-Clock button') as HTMLButtonElement).disabled).toBe(false);
  await step(100);
  expect((find('.mkx-Clock input') as HTMLInputElement).valueAsNumber).toBeCloseTo(0.5);
  await setInputValue(find('.mkx-Slider input') as HTMLInputElement, '0.2');
  expect((find('.mkx-Clock input') as HTMLInputElement).max).toBe('0.4');
  expect((find('.mkx-Clock input') as HTMLInputElement).valueAsNumber).toBeCloseTo(0.4);
});

describe('MAN-357 Stage geometry', () => {
  const num = (el: Element, key: string) => Number(el.getAttribute(key));
  const all = (selector: string) => Array.from(mounted.container.querySelectorAll(selector));

  it('MAN-365 keeps both moving labels clear of axis units and ticks at opposite corners', async () => {
    const store = await diagram('<State name="t" initial={0}/><Stage viewBox="0 0 480 260">' +
      '<Axes domainX={[0,4]} domainY={[0,12]} pad={42} grid xLabel="s" yLabel="m/s" xTicks={5} yTicks={5}>' +
      '<Repeat var="i" count={5}><Point x={i} y={12-3*i}/></Repeat><Point id="car" x={t} y={12-3*t} r={5}/>' +
      '<Label at="car" side="auto">小车</Label><Label at="car" side="auto">瞬时速度</Label>' +
      '<Label x={2} y={6}>固定</Label></Axes></Stage>');
    for (const t of [0, 4]) {
      await act(async () => store.setSymValue('lesson', 't', t));
      expect(find(`circle[r="5"][cx="${t ? 438 : 42}"][cy="${t ? 218 : 42}"]`)).toBeTruthy();
      expect(find('text[x="240"][y="130"]').textContent).toBe('固定');
      const boxes = all('svg text').map(el => {
        const anchor = el.getAttribute('text-anchor');
        const width = el.textContent!.length * (el.hasAttribute('data-halo') ? 13.5 : 8);
        const left = num(el, 'x') - width * (anchor === 'end' ? 1 : anchor === 'middle' ? 0.5 : 0);
        const top = num(el, 'y') + parseFloat(el.getAttribute('dy') ?? '0') * 13.5 - 13;
        return { left, right: left + width, top, bottom: top + 16.5 };
      });
      expect(boxes).toHaveLength(15);
      for (const [i, a] of boxes.entries()) {
        expect(a.left >= 0 && a.right <= 480 && a.top >= 0 && a.bottom <= 260).toBe(true);
        for (const b of boxes.slice(0, i)) {
          expect(a.left >= b.right || b.left >= a.right || a.top >= b.bottom || b.top >= a.bottom).toBe(true);
        }
      }
    }
  });

  it('MAN-365 reserves transformed tick text only at the displayed stride', async () => {
    await diagram('<Stage viewBox="0 0 240 180"><Group translate={[30,20]} scale={0.75}>' +
      '<Axes domainX={[0,4]} domainY={[0,4]} pad={40} xTicks={5} yTicks={0}/></Group>' +
      '<Label at={[90,146]} textAnchor="middle">甲</Label><Label at={[120,146]} textAnchor="middle">乙</Label></Stage>');
    expect(all('.mkx-axes text').map(t => t.textContent)).toEqual(['0', '2', '4']);
    const [skipped, visible] = all('text[data-halo]');
    expect(num(skipped!, 'x')).toBe(90);
    expect(num(skipped!, 'y')).toBeCloseTo(136.625);
    // Tick 2 is centered at (120, 137) after the group transform.
    expect(Math.abs(num(visible!, 'x') - 120) >= 10 || Math.abs(num(visible!, 'y') - 137) >= 13).toBe(true);
  });

  it('separates overlapping labels, clamps their full boxes and preserves explicit ink', async () => {
    await diagram(stage(
      '<Point id="p1" x={50} y={50}/><Point id="edge" x={99} y={1}/>' +
      '<Label at="p1" side="auto">甲乙</Label><Label at="p1" side="auto" halo="none">丙丁</Label>' +
      '<Label at="edge" side="auto" textAnchor="end" halo={0}>边缘</Label>' +
      '<Label x={1} y={2} halo={false} stroke="warn">固定</Label><Label at="p1" side="top" halo={4}>重叠</Label>',
    ));
    const labels = all('svg text');
    expect(labels.map(el => el.getAttribute('data-halo'))).toEqual(['on', 'off', 'off', 'off', 'on']);
    expect(find('text[x="1"][y="2"]').getAttribute('stroke')).toBe('var(--tertiary)');
    expect(labels[4]!.getAttribute('stroke-width')).toBe('4');
    const boxes: { x: number; y: number }[] = [];
    for (const el of labels.filter((_, i) => i !== 3)) {
      const x = num(el, 'x') - (el.getAttribute('text-anchor') === 'end' ? 27 : 0);
      const y = num(el, 'y') - 13.5 * 0.95;
      expect(x).toBeGreaterThanOrEqual(8);
      expect(x + 27).toBeLessThanOrEqual(92);
      expect(y).toBeGreaterThanOrEqual(8 - 1e-8);
      expect(y + 16.2).toBeLessThanOrEqual(92 + 1e-8);
      for (const b of boxes) expect(Math.abs(b.x - x) >= 27 || Math.abs(b.y - y) >= 16.2).toBe(true);
      boxes.push({ x, y });
    }
  });

  it('clips forward references, follows the quadratic midpoint and skips missing targets', async () => {
    await diagram(stage(
      '<Label on="#ab" textAnchor="middle">弯</Label><Arrow from="#a" to="b" shorten={4}/>' +
      '<Arrow id="ab" from="a" to="b" bend={20}/><Circle id="a" cx={20} cy={40} r={10}/>' +
      '<Rect id="b" x={70} y={30} width={20} height={20}/><Group visible={0}><Point id="hidden"/></Group>' +
      '<Arrow from="hidden" to="b"/><Arrow from="a" to="bad" x1={1} y1={2} x2={11} y2={2} shorten={[2,3]}/>' +
      '<Arrow from="a" to="b" shorten={100}/>',
    ));
    const lines = all('line[marker-end]');
    expect(lines.map(l => [num(l, 'x1'), num(l, 'x2')])).toEqual([[34, 66], [3, 8], [50, 50]]);
    const path = find('path[marker-end]').getAttribute('d')!;
    expect(path).toContain('Q50 60');
    const [x1, y1, cx, cy, x2, y2] = path.match(/[\d.]+/g)!.map(Number);
    const midX = (x1! + 2 * cx! + x2!) / 4;
    const midY = (y1! + 2 * cy! + y2!) / 4;
    expect(num(find('svg text'), 'x')).toBeCloseTo(midX, 0);
    expect(num(find('svg text'), 'y') - 13.5 * 0.35).toBeCloseTo(midY - 8, 1);
  });

  it('projects coordinate pairs, repeated local IDs and sampled curves through the same plane', async () => {
    await diagram('<Stage viewBox="0 0 200 200"><Axes pad={0} domainX={[0,10]} domainY={[0,10]}>' +
      '<Group translate={[1,1]}><Repeat var="i" over={[1,5]}><Point id="a" x={i} y={3} r={5}/>' +
      '<Point id="b" x={i+2} y={3} r={5}/><Arrow from="a" to="b" id="edge"/>' +
      '<Label on="edge" textAnchor="middle">线</Label></Repeat><Label at={[3,6]} textAnchor="middle">点</Label>' +
      '<Curve id="c" expr={1} from={0} to={8}/><Label on="c" t={0.75} textAnchor="middle">曲</Label>' +
      '</Group></Axes></Stage>');
    expect(all('line[marker-end]').map(l => [num(l, 'x1'), num(l, 'x2')])).toEqual([[45, 75], [125, 155]]);
    expect(all('text[data-halo]').map(t => num(t, 'x'))).toEqual([60, 140, 80, 140]);
  });

  it('clamps in viewBox coordinates after origin and group offsets, even for end-aligned ASCII', async () => {
    await diagram('<Stage viewBox="10 -20 100 100" origin={[40,30]}><Group translate={[5,10]}>' +
      '<Label at={[200,300]} side="right" textAnchor="end" halo="false">ABC</Label>' +
      '<Label x={-1} y={0} side="auto" halo stroke="primary">D</Label></Group></Stage>');
    const [edge, explicit] = all('svg text');
    expect(num(edge!, 'x') + 45).toBeCloseTo(102);
    expect(num(edge!, 'y') + 40 + 13.5 * 0.25).toBeCloseTo(72);
    expect(edge!.getAttribute('data-halo')).toBe('off');
    expect(explicit!.getAttribute('stroke')).toBe('var(--primary)');
    expect(explicit!.getAttribute('data-halo')).toBe('on');
  });

  it('does not resolve a hidden sibling against a previous Repeat instance', async () => {
    await diagram(stage('<Repeat var="i" count={2}><Point id="a" x={10} y={20+i*40} visible={i==0}/>' +
      '<Point id="b" x={90} y={20+i*40}/><Arrow from="a" to="b"/></Repeat>'));
    expect(all('line')).toHaveLength(1);
    expect(num(find('line'), 'y1')).toBe(20);
  });

  it('uses the final label boundary and terminates cyclic or incomplete references', async () => {
    await diagram(stage('<Arrow from="label" to="end"/><Label id="label" at={[20,50]} side="right">甲</Label>' +
      '<Point id="end" x={80} y={50} r={5}/><Arrow id="loop" from="loop" to="end"/>' +
      '<Arrow from="not-yet" to="end" x1={3}/><Arrow x1={10} y1={80} x2={90} y2={80} bend={-10} shorten={[2,4]}/>'));
    expect(all('line')).toHaveLength(1);
    expect(num(find('line'), 'x1')).toBeCloseTo(20 + 6 + 13.5);
    expect(num(find('line'), 'x2')).toBeCloseTo(75);
    expect(find('path[marker-end]').getAttribute('d')).toContain('Q50 70');
  });

  it('intersects ellipses, polygons, rounded rects and partial arcs along visible contours', async () => {
    await diagram(stage('<Group transform="translate(20 50) scale(2 1)"><Ellipse id="a" rx={5} ry={3}/></Group>' +
      '<Group transform="translate(80 50) rotate(45)"><Rect id="b" x={-5} y={-5} width={10} height={10}/></Group>' +
      '<Arrow from="a" to="b"/>' +
      '<Rect id="r" x={0} y={0} width={60} height={60} rx={30}/><Point id="p" x={100} y={100} r={0}/><Arrow from="p" to="r"/>' +
      '<Arc id="arc" cx={50} cy={50} r={20} start={0} end={90}/><Point id="q" x={10} y={50} r={0}/><Arrow from="q" to="arc"/>' +
      '<Label on="arc" offset={0}>弧</Label>' +
      '<Line id="diag" x1={0} y1={0} x2={40} y2={40}/><Point id="s" x={40} y={0} r={0}/><Arrow from="s" to="diag"/>' +
      '<Polygon id="l" points="0 0 10 0 10 2 2 2 2 10 0 10"/><Point id="u" x={20} y={20} r={0}/><Arrow from="u" to="l"/>'));
    const [first, rounded, toArc, , toDiag, toConcave] = all('line');
    expect(num(first!, 'x1')).toBeCloseTo(30);
    expect(num(first!, 'x2')).toBeCloseTo(80 - Math.sqrt(50));
    expect(num(rounded!, 'x2')).toBeCloseTo(30 + Math.SQRT1_2 * 30, 2);
    expect(num(rounded!, 'y2')).toBeCloseTo(30 + Math.SQRT1_2 * 30, 2);
    expect([num(toArc!, 'x2'), num(toArc!, 'y2')]).toEqual([50, 70]);
    expect(num(find('svg text'), 'x') + 13.5 / 2).toBeCloseTo(50 + Math.SQRT1_2 * 20, 1);
    expect([num(toDiag!, 'x2'), num(toDiag!, 'y2')]).toEqual([20, 20]);
    expect(Math.min(num(toConcave!, 'x2'), num(toConcave!, 'y2'))).toBe(2);
  });

  it('refreshes arrow-attached and label-attached anchors after collision separation', async () => {
    await diagram(stage('<Label x={26} y={50}>固定</Label><Label id="a" at={[20,50]} side="right">端点</Label>' +
      '<Point id="b" x={90} y={50} r={4}/><Arrow id="e" from="a" to="b"/>' +
      '<Label on="e" offset={0}>线上</Label><Label at="a" side="bottom" offset={2}>跟随</Label>'));
    const [, end, onEdge, follow] = all('svg text');
    const line = find('line');
    expect(Math.abs(num(line, 'y1') - 50)).toBeGreaterThan(5);
    expect(num(onEdge!, 'y') - 13.5 * 0.35).toBeCloseTo((num(line, 'y1') + num(line, 'y2')) / 2, 1);
    expect(num(follow!, 'y') - num(end!, 'y')).toBeCloseTo(13.5 * 1.2 + 2, 1);
  });
});
