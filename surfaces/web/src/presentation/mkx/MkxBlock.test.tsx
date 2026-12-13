// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MICRO_CANVAS_KIT_CSS } from '@mangekyo/presentation-runtime/micro-canvas-kit';
import { clickElement, mountComponent, pressKey, setInputValue, type MountedHarness } from '../../__tests__/dom-harness.ts';
import MathText from '../../math-text.tsx';
import { createPageDocStateStore, PageDocStateProvider } from '../page-doc-state.ts';
import { MkxBlock } from './MkxBlock.tsx';

const styles = readFileSync(import.meta.dirname + '/mkx.css', 'utf8');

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

it('MAN-318 gives unlabelled single-letter demo sliders a readable fallback', async () => {
  await diagram('<Slider bind="x"/><Slider bind="y" title="高度"/><Slider bind="k" label="劲度系数"/>');
  const labels = mounted.container.querySelectorAll('.mkx-Slider label > span');
  expect(Array.from(labels, el => el.textContent)).toEqual(['参数 x', '高度', '劲度系数']);
});

describe('MAN-305 图解行内符号', () => {
  it('keeps top-level separators and fallback values in one inline run', async () => {
    mounted = await mountComponent(<MkxBlock source='<Sym id="L2">L₂</Sym> / <SymVal id="L2" fallback="1.0"/>' />);
    expect(find('.mkx > span').textContent).toBe('L₂ / 1.0');
    expect(find('.mkx-node')).toBeNull();
  });

  it('links prose, formula, inline symbols and SVG across drag, slider and external updates', async () => {
    const store = createPageDocStateStore();
    const inline = '<Sym id="L2">L₂</Sym> / <SymVal id="L2" fallback="1.0" />';
    const source = [
      '<State name="x" initial={10}/><Derive name="L2" expr={x/10}/>',
      `<Callout>${inline}</Callout><Slider bind="x"/>`,
      '<Formula expr="L_2={{L2}}" syms={{L2:"L_2"}}/>',
      stage('<Drag bind="x" axis="x"><Circle sym="L2" cx={x} r={5}/></Drag>'),
    ].join('');
    mounted = await mountComponent(
      <PageDocStateProvider scopeId="lesson" store={store}>
        <MathText text={inline} />
        <MkxBlock source={source} />
      </PageDocStateProvider>,
    );
    const label = find('.mkx-Callout span.mk-sym');
    const value = find('.mkx-Callout span.mk-sym-value[data-sym-value="L2"]');
    expect(label.parentElement).toBe(value.parentElement);
    expect(label.parentElement?.tagName).toBe('SPAN');
    expect(label.parentElement?.textContent).toBe('L₂ / 1');
    const marks = [...mounted.container.querySelectorAll('[data-sym="L2"]')];
    expect(marks).toHaveLength(6);
    const active = () => marks.every(el => el.hasAttribute('data-sym-active'));
    await pointer(label, 'pointerover', 0, 0);
    expect(active()).toBe(true);
    await pointer(label, 'pointerout', 0, 0);
    expect(store.getSnapshot('lesson').activeSym).toBeNull();
    await act(async () => value.focus());
    expect(active()).toBe(true);
    await pressKey(value, 'Enter');
    expect(store.getSnapshot('lesson').activeSym).toBeNull();
    await pressKey(label, ' ');
    expect(active()).toBe(true);
    for (const el of [label, find('p .mk-sym'), find('.katex [data-sym]'), find('circle')]) {
      await act(async () => store.setActiveSym('lesson', null));
      await clickElement(el);
      expect(active()).toBe(true);
    }
    await pointer(dragHandle(), 'pointerdown', 110, 40);
    expect(value.textContent).toBe('2.5');
    await setInputValue(find('input') as HTMLInputElement, '12');
    expect(value.textContent).toBe('1.2');
    await act(async () => store.setSymValue('lesson', 'x', 30));
    expect(value.textContent).toBe('3');
    expect(find('p [data-sym-value]').textContent).toBe('3');
    expect(find('.katex-html').textContent).toContain('3');
    expect(find('circle').getAttribute('cx')).toBe('30');
    expect(store.getSnapshot('other').activeSym).toBeNull();
  });

  it.each(['Card', 'Step', 'Fold'])('keeps mixed %s prose inline and formats only numbers', async tag => {
    const source = `<${tag}>杆长 <Sym id="L2">L₂</Sym> 为 <SymVal id="L2" precision={2} unit="m" fallback="1.0"/>。` +
      `<Slider/><SymVal id="status">待定</SymVal></${tag}>`;
    const store = await diagram(source);
    const run = find('.mkx .mk-sym').parentElement!;
    expect(run.textContent).toBe('杆长 L₂ 为 1.0 m。');
    expect(run.nextElementSibling?.classList.contains('mkx-Slider')).toBe(true);
    const status = find('[data-sym-value="status"]');
    expect(status.textContent).toBe('待定');
    await act(async () => store.setSymValues('lesson', { L2: 0, status: false }));
    expect(run.textContent).toBe('杆长 L₂ 为 0.00 m。');
    expect(status.textContent).toBe('false');
    await act(async () => store.setSymValues('lesson', { L2: 1.236, status: '稳定' }));
    expect(run.textContent).toBe('杆长 L₂ 为 1.24 m。');
    expect(status.textContent).toBe('稳定');
  });
});

describe('MAN-256 原生 mkx', () => {
  it('MAN-277 renders default Stage labels in theme ink and respects explicit paint', async () => {
    await diagram(stage('<Label text="O"/><Label text="A" fill="primary"/><Label text="B" tone="warn"/>'));
    const labels = mounted.container.querySelectorAll('svg text');
    expect([...labels].map(label => label.getAttribute('fill'))).toEqual([
      'var(--on-surface, currentColor)', 'var(--primary)', 'var(--tertiary)',
    ]);
  });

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

  it.each([
    ['axis="y" target="y" bounds={[0,60]}', 180, 180, 10, 60],
    ['axis="xy" bind={["x","y"]} bounds={[0,0,80,75]} snap={[[40,50]]}', 138, 122, 40, 50],
    ['mode="angle" bind="x" cx={50} cy={50} bounds={[0,360]}', 160, 200, 90, 20],
  ] as const)('supports %s', async (attrs, x, y, expectedX, expectedY) => {
    const store = await diagram(stage(`<Drag ${attrs}/>`));
    await pointer(dragHandle(), 'pointerdown', x, y);
    expect(store.getSnapshot('lesson').values).toMatchObject({ x: expectedX, y: expectedY });
  });

  it.each(['x', 'xy'])('uses local defaults for %s under a centred origin and scaled group', async axis => {
    const binding = axis === 'x' ? '"x"' : '{["x","y"]}';
    const frame = (scale: number) => <MkxBlock source={state +
      '<Stage viewBox="0 0 100 100" origin={[50,50]}>' +
      `<Group scale={${scale}}><Drag axis="${axis}" bind=${binding}/></Group></Stage>`} />;
    mounted = await mountComponent(frame(1));
    const drag = dragHandle();
    Object.assign(find('svg'), { getScreenCTM: () => new DOMMatrix([2, 0, 0, 2, 60, 20]) });
    Object.assign(drag, { getScreenCTM: () => new DOMMatrix([4, 0, 0, 4, 160, 120]) });
    await mounted.rerender(frame(2));
    expect(drag.getAttribute('aria-valuemin')).toBe('-25');
    expect(drag.getAttribute('aria-valuemax')).toBe('25');
    await pointer(drag, 'pointerdown', 80, 60);
    expect(drag.getAttribute('aria-valuenow')).toBe('-20');
    expect(find('circle').getAttribute('cy')).toBe(axis === 'x' ? '0' : '-15');
    await pointer(drag, 'pointermove', 10, 0);
    expect(drag.getAttribute('aria-valuenow')).toBe('-25');
  });

  it('projects onto an SVG path and writes progress or advances with the keyboard', async () => {
    const store = await diagram(stage('<Path id="rail" d="M0 0L100 0"/><Drag mode="onPath" path="#rail" bind="x"/>'));
    const drag = dragHandle();
    Object.assign(find('[data-path]'), { getTotalLength: () => 100, getPointAtLength: (x: number) => ({ x, y: 0 }) });
    await pointer(drag, 'pointerdown', 110, 180);
    expect(store.getSnapshot('lesson').values.x).toBeCloseTo(0.25);
    await pressKey(drag, 'ArrowRight');
    expect(store.getSnapshot('lesson').values.x).toBeCloseTo(0.26);
  });

  it('reprojects a growing path between transformed groups while streaming', async () => {
    const frame = (d: string) => <MkxBlock streaming source={[
      '<State name="t" initial={0.5}/><Stage viewBox="0 0 100 100">',
      '<Group translate={[35,0]}><Path id="rail" d="' + d + '"/></Group>',
      '<Group translate={[10,0]}><Drag mode="onPath" path="#rail" bind="t"/></Group>',
    ].join('')} />;
    mounted = await mountComponent(frame('M0 0L40 0'));
    const drag = dragHandle();
    const rail = find('[data-path]');
    Object.assign(rail, {
      getTotalLength: () => rail.getAttribute('d')?.endsWith('80 0') ? 80 : 40,
      getPointAtLength: (x: number) => ({ x, y: 0 }),
      getScreenCTM: () => new DOMMatrix([2, 0, 0, 2, 70, 0]),
    });
    Object.assign(drag, { getScreenCTM: () => new DOMMatrix([2, 0, 0, 2, 20, 0]) });
    await mounted.rerender(frame('M0 0L40 0 '));
    expect(find('circle').getAttribute('cx')).toBe('45');
    await mounted.rerender(frame('M0 0L40 0L80 0'));
    expect(find('circle').getAttribute('cx')).toBe('65');
    await pointer(drag, 'pointerdown', 110, 20);
    expect(drag.getAttribute('aria-valuenow')).toBe('0.25');
  });

  it('keeps function argument commas inside string and object preset assignments', async () => {
    const store = await diagram('<Preset set="x=clamp(x,0,5); y=max(2,x)" label="限幅"/>' +
      '<Preset set={{x: max(x, min(7,8)), y: 2}} label="恢复"/>');
    const buttons = mounted.container.querySelectorAll('button');
    await clickElement(buttons[0]!);
    expect(store.getSnapshot('lesson').values).toMatchObject({ x: 5, y: 10 });
    await clickElement(buttons[1]!);
    expect(store.getSnapshot('lesson').values).toMatchObject({ x: 7, y: 2 });
  });

  it('clears stale numerical output on a singularity and stops cross-diagram feedback', async () => {
    const store = await diagram('<Derive name="q" expr={1/x}/><Metric value={q}/>');
    expect(store.getSnapshot('lesson').values.q).toBe(0.1);
    await act(async () => store.setSymValue('lesson', 'x', 0));
    expect(store.getSnapshot('lesson').values.q).toBe('—');
    expect(find('.mkx-Metric').textContent).toContain('—');
    await mounted.rerender(<PageDocStateProvider scopeId="cycle">
      <MkxBlock source='<State name="a"/><Derive name="b" expr={a+1}/><Metric value={b}/>' />
      <MkxBlock source='<State name="b"/><Derive name="a" expr={b+1}/><Metric value={a}/>' />
    </PageDocStateProvider>);
    expect(mounted.container.querySelectorAll('.mkx-Metric')).toHaveLength(2);
  });

  it('draws tokenized SVG shapes, axes and discontinuous curves without arbitrary SVG attributes', async () => {
    const group = [
      '<Group translate={[1,2]} rotate={x}><Rect width={x} height={y} rx={2} fill="accent"/>',
      '<Ellipse cx={x} cy={y} rx={3} ry={4}/><Polygon points={[[0,0],[10,10],[0,20]]}/>',
      '<Arc cx={20} cy={30} r={8} start={0} end={270}/><Line x1={x} y2={y} stroke="primary"/>',
      '<Axes origin={[0,50]} xStep={10} xLabel="时间"/><Curve expr={1/x} from={-1} to={1} samples={4}/>',
      '<Label sym="F" text="F={F}" anchor="middle"/></Group>',
    ].join('');
    await diagram(stage(group) + stage('<Arrow x2={30} y2={40}/>'));
    expect(find('rect').getAttribute('width')).toBe('10');
    expect(find('line[x1="10"]').getAttribute('stroke')).toBe('var(--primary)');
    expect(find('rect').getAttribute('fill')).toMatch(/^var\(--/);
    expect(find('ellipse').getAttribute('cy')).toBe('20');
    expect(find('polygon').getAttribute('points')).toBe('0 0 10 10 0 20');
    expect(find('[transform]').getAttribute('transform')).toBe('translate(1 2) rotate(10)');
    expect(find('text[data-sym]').textContent).toBe('F=22');
    const paths = mounted.container.querySelectorAll('g path');
    expect(paths[0]!.getAttribute('d')).toContain('A8 8 0 1 1');
    expect(paths[1]!.getAttribute('d')?.match(/M/g)).toHaveLength(2);
    expect(find('line[marker-end]').getAttribute('marker-end')).toMatch(/^url\(#mk-arrow-/);
    const markers = mounted.container.querySelectorAll('marker');
    expect(markers[0]!.id).not.toBe(markers[1]!.id);
  });

  it('keeps state within its scope and preserves controls when streaming appends content', async () => {
    const source = state + '<Slider bind="x"/><Grid><Callout>{x}</Callout><Fold summary="说明">细节</Fold></Grid>';
    const page = (extra: string) => <>
      <MkxBlock source={source + extra} streaming />
      <MkxBlock source={source} />
    </>;
    mounted = await mountComponent(page(''));
    await setInputValue(find('input') as HTMLInputElement, '12');
    await mounted.rerender(page('<Timeline><Card>起点</Card><Card>终点</Card></Timeline>'));
    const values = mounted.container.querySelectorAll('.mkx-Callout');
    expect([...values].map(el => el.textContent)).toEqual(['12', '10']);
    expect(find('summary').textContent).toBe('说明');
    expect(find('.mkx-Timeline').textContent).toBe('起点终点');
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

  it('updates bound controls, selects steps and tabs, and keeps columns narrow at 390px', async () => {
    const store = await diagram([
      '<Split ratio="3:2"><Card title="参数"><Row><Toggle bind="y"/><Preset set="x=4" label="初态"/></Row>',
      '<Slider bind="x" label="位置"/></Card><Stack><Tabs><Tab label="甲">第一项</Tab><Tab label="乙">第二项</Tab></Tabs>',
      '<Stepper><Step>第一步</Step><Step><Compare before="左" after="右"/></Step></Stepper></Stack></Split>',
    ].join(''));
    await setInputValue(find('input[type=range]') as HTMLInputElement, '18');
    expect(find('[data-sym-value]').textContent).toBe('38');
    await clickElement(find('.mkx-Preset button'));
    expect(store.getSnapshot('lesson').values.x).toBe(4);
    await clickElement(find('.mkx-Toggle input'));
    expect(store.getSnapshot('lesson').values.y).toBe(0);
    await clickElement(find('.mkx-Tabs button:nth-child(2)'));
    expect(contents()).toContain('第二项');
    await clickElement(find('.mkx-Stepper button:last-child'));
    expect(contents()).toContain('左右');
    expect(find('.mkx-Split').dataset.ratio).toBe('3:2');
    expect(styles).toMatch(/@media \(max-width: 560px\)[^{]*\{[^}]*\.mkx-Split[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  });

  it('MAN-277 preserves stylesheet-inherited group stroke and fill in MICRO_CANVAS_KIT_CSS', async () => {
    mounted = await mountComponent(<style id="kit-css">{MICRO_CANVAS_KIT_CSS}</style>);
    const rules = Array.from((find('#kit-css') as HTMLStyleElement).sheet?.cssRules ?? [])
      .filter((r): r is CSSStyleRule => 'selectorText' in r);
    const paintRules = rules
      .filter(r => r.style.getPropertyValue('fill') || r.style.getPropertyValue('stroke'))
      .map(r => [r.selectorText, r.style.getPropertyValue('fill'), r.style.getPropertyValue('stroke')]);
    expect(paintRules).toEqual([
      [':where(svg:not([fill]))', 'currentColor', ''],
      [':where(svg svg:not([fill]))', 'inherit', ''],
      [':where(svg text:not([fill]), svg tspan:not([fill]))', 'inherit', ''],
      [':where(svg mask:not([fill]))', 'initial', ''],
    ]);
  });
});

it('MAN-310 keeps a wide stack bounded, renders controlled text and aligns finite compact readings', async () => {
  await diagram([
    '<Stack measure="wide">:mark[守恒]{kind=key} <Sym id="x">位置</Sym> :mark[前]{kind=condition}',
    ':mark[后]{kind=trap} :ink[参照系]{tone=accent} :note[忽略阻力] {x}',
    '<Compare mode="rows" before="原" after="现"/>',
    '<Compare mode="columns"><Sym id="a">静止</Sym><Sym id="b">运动</Sym></Compare>',
    ...['value={-0.003}', 'value={0}', 'value={1.2}', 'value="NaN"', 'value={1/0}', 'value=""', ''].map(
      value => '<Metric surface="flat" compact precision={2} ' + value + '/>',
    ),
    '</Stack>',
  ].join('\n'));
  expect(find('article[data-measure="wide"] > .mkx-Stack[data-measure="wide"]')).toBeTruthy();
  expect(find('[data-mode="rows"]').children).toHaveLength(2);
  expect(find('[data-mode="columns"]').children).toHaveLength(2);
  expect(find('mark[data-hl-kind="key"]').textContent).toBe('守恒');
  expect(find('mark[data-hl-kind="condition"]').textContent).toBe('前');
  expect(find('strong').textContent).toBe('后');
  expect(find('.mk-ink[data-ink-tone="accent"]').textContent).toBe('参照系');
  expect(find('.mk-note-toggle').getAttribute('aria-expanded')).toBe('false');
  const metrics = mounted.container.querySelectorAll('.mkx-Metric[data-compact="true"][data-surface="flat"] strong');
  expect(Array.from(metrics, el => el.textContent?.trim())).toEqual(['0.00', '0.00', '1.20', '—', '—', '—', '—']);
  expect(styles).toMatch(/\.mkx-Compare\[data-mode="rows"\].*minmax\(0, 1fr\)/);
  expect(styles).toContain('@container diagram (max-width: 560px)');
});

it('MAN-310 streams only complete annotations and preserves the preceding sentence', async () => {
  mounted = await mountComponent(<MkxBlock source="<Stack>已知 :mark[半截]{kind=" streaming />);
  expect(contents()).toBe('已知 ');
  await mounted.rerender(<MkxBlock source="<Stack>已知 :mark[完整]{kind=trap}</Stack>" />);
  expect(find('mark').textContent).toBe('完整');
});

it('MAN-310 preserves nested element text inside Preset buttons without nesting interactive spans', async () => {
  await diagram(
    '<State name="v" initial={2}/><Stack>' +
    '<Preset set={{v:0}}><Sym id="v">速度归零</Sym>（当前 <SymVal id="v" fallback="2" unit="m/s"/>）</Preset>' +
    '</Stack>',
  );
  const button = find('.mkx-Preset button');
  expect(button.textContent).toBe('速度归零（当前 2 m/s）');
  expect(button.querySelector('[role="button"]')).toBeNull();
  await clickElement(button);
  expect(button.textContent).toBe('速度归零（当前 0 m/s）');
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

  it('centres and caps the drawing while retaining its intrinsic ratio and narrow-screen limit', async () => {
    await diagram(source);
    const svg = find('[data-measure="wide"] > svg.mkx-Stage');
    expect(svg.getAttribute('preserveAspectRatio')).toBe('xMidYMid meet');
    expect(svg.style.aspectRatio).toBe('360 / 210');
    expect(svg.nextElementSibling?.classList.contains('mkx-Compare')).toBe(true);
    expect(styles).toMatch(/\.mkx-Stage\s*\{[^}]*max-width: 100%/);
    const sizing = styles.match(/\.mkx-Stage\s*\{[^}]*max-height:[^}]+\}/)?.[0];
    for (const rule of ['display: block', 'width: auto', 'height: auto', 'max-height: clamp(240px, 46vh, 420px)', 'margin-inline: auto']) {
      expect(sizing).toContain(rule);
    }
  });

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
