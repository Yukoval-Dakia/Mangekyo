// @vitest-environment happy-dom
import { act } from 'react';
import { parseMkx, sampleMkxMetrics } from '@mangekyo/presentation-runtime/mkx';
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

it('MAN-569 samples match rendered derived values, precision and lattice', async () => {
  const body = '<Stack><Slider bind="x" min={0} max={11} step={0.25}/><Metric value={F/3} precision={2}/></Stack>', parsed = parseMkx(state + derived + body), table = sampleMkxMetrics(parsed, { vary: 'x', at: [0, 8] });
  await diagram(body);
  expect([find('.mkx-Metric strong').textContent?.trim(), table?.baseline[0]?.value, table?.rows?.[1]?.metrics[0]?.value, sampleMkxMetrics(parsed, { vary: 'x', at: [12] })]).toEqual(['7.33', '7.33', '6.00', undefined]);
});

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
  await diagram('<Grid><Repeat var="i" count={64}><Repeat var="j" count={64}><Metric value={i+j}/></Repeat></Repeat></Grid>');
  const nested = mounted.container.querySelectorAll('.mkx-Metric').length;
  expect(nested).toBeGreaterThan(200);
  expect(nested).toBeLessThanOrEqual(256);
  await diagram(stage('<Curve parametric xExpr={t} yExpr={t} samples={9999}/>'));
  expect(find('svg > g > path:last-child').getAttribute('d')?.match(/[ML]/g)).toHaveLength(512);
  await diagram(stage('<Arrow id="loop" from="loop" to="end"/><Arrow x1={10} y1={80} x2={90} y2={80}/><Point id="end" x={80} y={50} r={5}/>'));
  expect(mounted.container.querySelectorAll('line')).toHaveLength(1);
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
