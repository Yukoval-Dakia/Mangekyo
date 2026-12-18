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
    await pointer(marks[0]!, 'pointerover', 0, 0);
    expect(marks.every(el => el.hasAttribute('data-sym-active'))).toBe(true);
    await pointer(marks[0]!, 'pointerout', 0, 0);
    expect(marks.every(el => !el.hasAttribute('data-sym-active'))).toBe(true);
    await clickElement(find('.katex [data-sym]'));
    expect(find('line').getAttribute('data-sym-active')).toBe('true');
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

it('MAN-365 intersects explicit drag bounds and locks only conflicting bindings', async () => {
  const store = await diagram('<State name="z" initial={7}/><Slider bind="x" min={4} max={16} step={0.5}/>' +
    stage('<Drag bind="x" bounds={[8,12]}/><Drag bind="x" bounds={[0,100]}/>' +
      '<Drag bind="z" bounds={[20,30]}/><Drag bind="y"/><Drag bind={["y","x"]}/>') +
    '<Slider bind="z" min={5} max={15}/><Slider bind="x" min={5} max={15}/>');
  const inputs = [...mounted.container.querySelectorAll('input')];
  expect(inputs.map(s => s.disabled ? null : [s.min, s.max])).toEqual([['8', '12'], null, ['8', '12']]);
  const handles = [...mounted.container.querySelectorAll<HTMLElement>('.mkx-Drag')];
  expect(handles[2]!.getAttribute('aria-disabled')).toBe('true');
  await pressKey(handles[2]!, 'ArrowRight');
  expect(store.getSnapshot('lesson').values.x).toBe(10);
  await setInputValue(inputs[0]!, '16');
  expect(store.getSnapshot('lesson').values.x).toBe(12);
  await pressKey(handles[4]!, 'ArrowDown');
  expect(store.getSnapshot('lesson').values).toMatchObject({ x: 12, y: 20, z: 7 });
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

it('MAN-355 synchronizes a wide 60 fps Sim with a marked slider and metric hierarchy', async () => {
  await diagram('<Stack measure="wide"><Slider bind="x" min={0} max={10} ticks={[0,5,5,10]}/>' +
    '<Metric emphasis="primary" value={x}/><Metric emphasis="secondary" value={missing}/>' +
    '<Sim width={480} height={240} fps={60} controls bind={["x","y"]}>' +
    'function onReset(s){s.t=0} function onStep(dt,s){s.t+=dt} function onDraw(c,s){c.fillRect(s.x,s.y,s.t,1)}</Sim></Stack>');
  const frame = find('.mkx[data-measure="wide"] iframe') as HTMLIFrameElement;
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  const { raw, frames, running } = await connectSim(frame);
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
});

it('MAN-355 includes decimal endpoints, drops unsafe ranges and bounds dense scales', async () => {
  await diagram('<Row><Repeat var="i" from={0} to={0.3} step={0.1}><Metric value={i}/></Repeat></Row>' +
    '<Repeat var="i" from={0} to={1} step={-1}><Card/></Repeat><Repeat var="i" from={0} to={1} step={1/0}><Card/></Repeat>' +
    '<Slider marks={500}/>' + stage('<Axes domainX={[0,0]} domainY={[0,1]}><Point/></Axes>' +
      '<Axes domainX={[0,1]} domainY={[-1,1]} xTicks={999} yTicks={999} grid={false}/>'));
  expect(mounted.container.querySelectorAll('.mkx-Metric')).toHaveLength(4);
  expect(find('.mkx-Card, circle')).toBeNull();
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
