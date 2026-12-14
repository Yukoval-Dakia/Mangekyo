// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, pressKey, setInputValue, type MountedHarness } from '../../__tests__/dom-harness.ts';
import { connectSim } from '../../__tests__/sim-harness.ts';
import type { StructuredBankAnswerRow } from '../../shared/safe-values.ts';
import { Interaction, InteractionReceipts } from './Interaction';
import { interactionCheck } from './interaction-completeness';
import { MkxBlock, type MkxBlockProps } from './MkxBlock.tsx';

let mounted: MountedHarness;
const report = vi.fn();
const find = <T extends HTMLElement = HTMLElement,>(selector: string) => mounted.container.querySelector<T>(selector)!;
const button = (name: string) => [...mounted.container.querySelectorAll('button')].find(b => b.textContent === name)!;
const last = () => report.mock.lastCall?.[2];
const input = (selector: string, value: string) => setInputValue(find<HTMLInputElement>(selector), value);
const choice = '<ChoiceGroup bindSlot="s" maxSelect="1"><Choice value="a">甲</Choice><Choice value="b">乙</Choice></ChoiceGroup>';
const stage = (body: string) => '<Stage viewBox="0 0 100 100">' + body + '</Stage>';
const draw = (tools: string) => stage('<DrawLayer bindSlot="s" tools="' + tools + '" snapGrid="5" maxItems="3"/>');

function Controlled(props: MkxBlockProps) {
  const [rows, setRows] = useState<StructuredBankAnswerRow[]>([]);
  return <MkxBlock mode="assessment" fallback="题面描述" slotValues={rows} {...props} onSlotChange={(slotId, path, value) => {
    report(slotId, path, value);
    setRows(prev => [...prev.filter(row => row.slotId !== slotId || row.path !== path), { slotId, path, value }]);
  }} />;
}

async function show(source: string, props: Partial<MkxBlockProps> = {}) {
  mounted = await mountComponent(<Controlled source={source} {...props} />);
}

afterEach(async () => {
  await mounted?.unmount();
  vi.restoreAllMocks();
  report.mockReset();
});

it('isolates presentation, invalid pointers, undeclared fields, wrong kinds and reserved tags', async () => {
  mounted = await mountComponent(<MkxBlock source={choice} onSlotChange={report} />);
  expect(find('button')).toBeNull();
  for (const source of [choice, '<Slider bindSlot="s" bindPath="/~2"/>', '<Slider bindSlot="other"/>',
    '<PredictGate skippable/>', '<Submit/>', '<Slider bindSlot="s" label="expected"/>']) {
    await mounted.rerender(<Controlled source={source} declaredSlots={[{ slotId: 's', fields: [{ kind: 'numeric', path: '' }] }]} />);
    expect(find('.mkx-fallback').textContent).toBe('题面描述');
  }
  expect(report).not.toHaveBeenCalled();
});

it.each(['assessment', 'prompt'] as const)('MAN-323 hides single-letter bindings in %s mode', async mode => {
  await show('<State name="r" initial={1}/><Slider bind="r" bindSlot="s"/>' +
    '<Toggle bind="r" bindSlot="t"/>' + stage('<Drag axis="x" bind="r" bindSlot="s"/>'), {
    mode, declaredSlots: [
      { slotId: 's', fields: [{ kind: 'numeric', path: '' }] },
      { slotId: 't', fields: [{ kind: 'text', path: '' }] },
    ],
  });
  expect(find('.mkx-Slider label > span').textContent).toBe('数值调节');
  expect(find('.mkx-Toggle label').textContent).toBe('开关选项');
  expect(find('.mkx-Drag').getAttribute('aria-label')).toBe('拖动调节');
});

it('uses controlled radio navigation in prompt mode and locks the recorded selection', async () => {
  await show(choice, { mode: 'prompt' });
  await pressKey(button('甲'), 'ArrowRight');
  expect(button('乙').getAttribute('aria-checked')).toBe('true');
  await pressKey(button('甲'), ' ');
  expect(report).toHaveBeenLastCalledWith('s', '', { kind: 'structured', value: { kind: 'selection', ids: ['a'] } });
  await mounted.rerender(<Controlled source={choice} readOnly />);
  expect(button('甲').getAttribute('aria-checked')).toBe('true');
  await clickElement(button('乙'));
  expect(report).toHaveBeenCalledTimes(2);
});

it('enforces min and max selection without blocking keyboard navigation', async () => {
  await show(choice.replace('maxSelect="1"', 'minSelect="1" maxSelect="2"')
    .replace('</ChoiceGroup>', '<Choice value="c">丙</Choice></ChoiceGroup>'));
  for (const label of ['甲', '甲', '乙', '丙']) await pressKey(button(label), 'Enter');
  expect(last().value.ids).toEqual(['a', 'b']);
  await clickElement(button('甲'));
  expect(last().value.ids).toEqual(['b']);
});

it('allows editing an exact-count multi-select ChoiceGroup instead of deadlocking', async () => {
  await show(choice.replace('maxSelect="1"', 'minSelect="2" maxSelect="2"')
    .replace('</ChoiceGroup>', '<Choice value="c">丙</Choice></ChoiceGroup>'));
  await clickElement(button('甲'));
  await clickElement(button('乙'));
  expect(last().value.ids).toEqual(['a', 'b']);
  await clickElement(button('甲'));
  expect(last().value.ids).toEqual(['b']);
  await clickElement(button('丙'));
  expect(last().value.ids).toEqual(['b', 'c']);
  await clickElement(button('甲'));
  expect(last().value.ids).toEqual(['c', 'a']);
});

it('previews expressions through MathText and keeps code, numeric units and escaped paths distinct', async () => {
  await show('<InputSlot inputKind="expr" bindSlot="e"/><InputSlot inputKind="code" bindSlot="code"/>' +
    '<InputSlot inputKind="numeric" bindSlot="n" bindPath="/a~1b/~0" unit="cm"/>');
  await input('input[type=text][aria-label="作答"]', 'x^2');
  expect(find('.katex')).toBeTruthy();
  expect(last()).toEqual({ kind: 'text', value: 'x^2' });
  await input('textarea', 'a\nb');
  expect(last().value).toBe('a\nb');
  await input('input[type=number]', '-1.25');
  expect(report).toHaveBeenLastCalledWith('n', '/a~1b/~0', { kind: 'numeric', value: -1.25, unit: 'cm' });
});

it('records unchanged order explicitly and reorders by keys and buttons', async () => {
  await show('<OrderList bindSlot="s"><OrderItem value="a">甲</OrderItem><OrderItem value="b">乙</OrderItem></OrderList>');
  await pressKey(button('1. 甲'), 'Enter');
  expect(last().value).toEqual({ kind: 'order', ids: ['a', 'b'] });
  await pressKey(button('1. 甲'), 'ArrowDown');
  expect(last().value.ids).toEqual(['b', 'a']);
  await clickElement(find('[aria-label="上移 甲"]'));
  expect(last().value.ids).toEqual(['a', 'b']);
});

it.each(['pair', 'group'])('records and undoes %s associations with native buttons', async mode => {
  const side = mode === 'pair' ? 'right' : 'bucket';
  await show('<MatchBoard mode="' + mode + '" bindSlot="s"><MatchItem id="a" side="left"/>' +
    '<MatchItem id="b" side="' + side + '"/></MatchBoard>');
  const left = button('第 1 项');
  const right = button('第 2 项');
  await pressKey(left, ' ');
  await pressKey(left, 'ArrowRight');
  expect(document.activeElement).toBe(right);
  await pressKey(right, 'Enter');
  expect(button('撤销').getAttribute('aria-label')).toBe('撤销 第 1 项');
  expect(last().value).toEqual(mode === 'pair' ? { kind: 'pairs', pairs: [['a', 'b']] } : { kind: 'groups', groups: { b: ['a'] } });
  await clickElement(button('撤销'));
  expect(last().value).toEqual(mode === 'pair' ? { kind: 'pairs', pairs: [] } : { kind: 'groups', groups: {} });
});

it('binds numeric, text, selection, point and angular controls, including handles without State', async () => {
  const source = '<State name="k" initial={3}/><Slider bind="k" unit="s" bindSlot="n"/><Metric value={k*2}/>' +
    '<Toggle bindSlot="t"/><Toggle bindSlot="s" id="option"/>' +
    stage('<Drag bindSlot="xy"/><Drag axis="x" bindSlot="n"/><Drag mode="angle" bindSlot="angle"/>');
  const props = { declaredSlots: ['n', 'angle', 't', 's', 'xy'].map((slotId, i) => ({
    slotId, fields: [{ path: '', kind: (['numeric', 'numeric', 'text', 'structured', 'structured'] as const)[i]! }],
  })) };
  await show(source, props);
  await input('input[type=range]', '5');
  expect(last()).toEqual({ kind: 'numeric', value: 5, unit: 's' });
  expect(find('.mkx-Metric').textContent).toContain('10');
  const toggles = mounted.container.querySelectorAll('input[type=checkbox]');
  await clickElement(toggles[0]!);
  expect(last()).toEqual({ kind: 'text', value: 'true' });
  await clickElement(toggles[1]!);
  expect(last().value).toEqual({ kind: 'selection', ids: ['option'] });
  const handles = mounted.container.querySelectorAll('.mkx-Drag');
  await pressKey(handles[0]!, 'ArrowDown');
  expect(last().value).toEqual({ kind: 'point', x: 0, y: 1 });
  await pressKey(handles[1]!, 'ArrowRight');
  expect(last()).toEqual({ kind: 'numeric', value: 6, unit: null });
  await pressKey(handles[2]!, 'ArrowLeft');
  expect(last().value).toBe(-1);
  await mounted.rerender(<Controlled source={source} {...props} readOnly />);
  expect(find('.mkx-Drag').getAttribute('aria-disabled')).toBe('true');
  await pressKey(find('.mkx-Drag'), 'ArrowUp');
  await input('input[type=range]', '10');
  expect(report).toHaveBeenCalledTimes(6);
});

it('MAN-333 点击和方向键切换作图层后，两个图层各自保留坐标', async () => {
  await show(stage('<DrawLayer bindSlot="a" tools="point" label="起点"/><DrawLayer bindSlot="b" tools="point" label="终点"/>'));
  const tabs = find('[role="tablist"][aria-label="作图层"]').querySelectorAll('button[role="tab"]');
  expect(tabs).toHaveLength(2);
  const first = tabs[0]!;
  const second = tabs[1]!;
  expect(first.getAttribute('aria-selected')).toBe('true');
  await input('[aria-label="x 坐标"]', '12');
  await clickElement(button('添加点'));
  await clickElement(second);
  expect(second.getAttribute('aria-selected')).toBe('true');
  expect(first.getAttribute('aria-selected')).toBe('false');
  expect(find('svg circle')).toBeNull();
  await input('[aria-label="x 坐标"]', '37');
  await clickElement(button('添加点'));
  await pressKey(second, 'ArrowLeft');
  expect(document.activeElement).toBe(first);
  expect(first.getAttribute('aria-selected')).toBe('true');
  expect(find('svg circle').getAttribute('cx')).toBe('12');
  await pressKey(first, 'ArrowRight');
  expect(find('svg circle').getAttribute('cx')).toBe('37');
  expect(report).toHaveBeenCalledTimes(2);
});

it('MAN-333 切层保留未闭合的多边形，只有当前图层绘制画布', async () => {
  await show(stage('<DrawLayer bindSlot="a" tools="point|polygon"/><DrawLayer bindSlot="b" tools="point"/>'));
  await clickElement(button('多边形'));
  await clickElement(button('添加顶点'));
  const tab = () => find('[role="tab"][aria-selected="true"]');
  await pressKey(tab(), 'ArrowRight');
  expect(find('svg circle')).toBeNull();
  await pressKey(tab(), 'ArrowLeft');
  expect(mounted.container.querySelectorAll('svg.mkx-Stage')).toHaveLength(1);
  expect(find('svg circle')).not.toBeNull();
  expect(button('多边形').getAttribute('aria-pressed')).toBe('true');
  expect(report).not.toHaveBeenCalled();
});

it('supports stylus coordinates, snapping, limits, undo, clear and keyboard polygon closure', async () => {
  await show(draw('point|polygon'));
  vi.spyOn(find('svg'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 100));
  const hit = find('.mkx-draw-hit');
  Object.assign(hit, { getScreenCTM: () => null });
  await act(async () => {
    hit.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'pen', bubbles: true, clientX: 61, clientY: 21 }));
  });
  expect(last().value).toEqual({ kind: 'points', points: [[10, 20]] });
  await clickElement(button('撤销上一步'));
  await clickElement(button('多边形'));
  await clickElement(button('添加顶点'));
  await input('[aria-label="x 坐标"]', '40');
  await pressKey(find('[aria-label="x 坐标"]'), 'Enter');
  await input('[aria-label="y 坐标"]', '48');
  await clickElement(button('添加顶点'));
  await clickElement(button('闭合多边形'));
  expect(last().value.segments[2]).toEqual({ from: [40, 50], to: [10, 20], style: 'solid' });
  expect(button('添加顶点').disabled).toBe(true);
  await clickElement(button('清空'));
  expect(last().value.segments).toEqual([]);
});

it('connects labelled terminals as component and pin addresses', async () => {
  await show(stage('<Circle id="a.1" label="A" cx="10" cy="20"/><Circle id="b.2" label="B" cx="30" cy="40"/>' +
    '<DrawLayer bindSlot="s" tools="wire"/>'));
  await clickElement(button('A · 端子 1'));
  await clickElement(button('B · 端子 2'));
  expect(last().value).toEqual({
    kind: 'circuit', components: [{ id: 'a', type: 'A', pins: ['1'] }, { id: 'b', type: 'B', pins: ['2'] }],
    wires: [{ from: ['a', '1'], to: ['b', '2'] }],
  });
});

it('keeps only the requested scalar and bounded array state in an explicit sandbox snapshot', async () => {
  const source = '<State name="k" initial={4}/><Sim bindSlot="s" bind={["k"]} captureKeys={["x","values"]}>' +
    'function onReset(s){s.x=0;s.values=[1,2];s.privateValue=3} function onStep(dt,s){s.x++} function onDraw(){}</Sim>';
  await show(source);
  expect(find('iframe').title).toBe('仿真实验');
  const { frames } = await connectSim(find<HTMLIFrameElement>('iframe'));
  await frames(1, 1);
  expect(report).not.toHaveBeenCalled();
  await clickElement(button('记录当前状态'));
  expect(last().value).toEqual({ kind: 'sim-snapshot', inputs: { k: 4 }, state: { x: 1, values: [1, 2] }, elapsedSec: 1 / 60 });
  await mounted.rerender(<Controlled source={source} readOnly />);
  expect(find('iframe')).toBeNull();
  expect(button('记录当前状态').disabled).toBe(true);
});

it('draws a dashed segment in one continuous touch and stops accepting changes when locked', async () => {
  const source = draw('segment|dashed');
  await show(source);
  await pressKey(button('线段'), 'ArrowRight');
  await pressKey(button('虚线'), ' ');
  vi.spyOn(find('svg'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100));
  const hit = find('.mkx-draw-hit');
  Object.assign(hit, { getScreenCTM: () => null, setPointerCapture: vi.fn() });
  const touch = async (type: string, x: number) => act(async () => {
    hit.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 3, pointerType: 'touch', clientX: x, clientY: 20 }));
  });
  await touch('pointerdown', 11);
  await touch('pointerup', 31);
  expect(last().value).toEqual({ kind: 'diagram', segments: [{ from: [10, 20], to: [30, 20], style: 'dashed' }] });
  await mounted.rerender(<Controlled source={source} readOnly />);
  expect(find('.mkx-draw-hit')).toBeNull();
  expect(find('line').getAttribute('stroke-dasharray')).toBe('5 4');
  await clickElement(button('清空'));
  expect(report).toHaveBeenCalledTimes(1);
});

it('offers text-only controls without SVG, formula preview or sandbox source and keeps slider bounds', async () => {
  const source = '<Stack><Slider bindSlot="v" min="0" max="10" step="1" unit="m"/>' +
    '<InputSlot inputKind="numeric" bindSlot="num" unit="m"/><InputSlot inputKind="expr" bindSlot="e"/>' +
    stage('<Drag bindSlot="pt"/>') + '<Sim bindSlot="s" captureKeys={["n"]}>function onDraw(){}</Sim></Stack>';
  await show(source, { textOnly: true });
  expect(find('svg, iframe, .katex')).toBeNull();
  expect(mounted.container.textContent).not.toContain('onDraw');
  expect(find('legend').textContent).toBe('仿真实验 · 仿真状态');
  expect(find('.mkx-choices label').textContent).toBe('拖动调节 x');
  const sliderInput = find<HTMLInputElement>('[aria-label="数值调节"]');
  expect([sliderInput.min, sliderInput.max, sliderInput.step]).toEqual(['0', '10', '1']);
  await input('[aria-label="数值调节"]', '0');
  expect(last()).toEqual({ kind: 'numeric', value: 0, unit: 'm' });
  await input('[aria-label="数值调节"]', '11');
  expect(sliderInput.getAttribute('aria-invalid')).toBe('true');
  expect(last()).toEqual({ kind: 'numeric', value: 0, unit: 'm' });
  await input('[aria-label="数值调节"]', '0.5');
  expect(sliderInput.getAttribute('aria-invalid')).toBe('true');
  expect(last()).toEqual({ kind: 'numeric', value: 0, unit: 'm' });
  await input('[aria-label="数值调节"]', '6');
  expect(sliderInput.getAttribute('aria-invalid')).toBeNull();
  expect(last()).toEqual({ kind: 'numeric', value: 6, unit: 'm' });
  await input('input[type=number][aria-label="作答"]', '1.20');
  expect(last()).toEqual({ kind: 'numeric', value: '1.20', unit: 'm' });
  await input('input[type=text][aria-label="作答"]', 'x^2');
  expect(find('.katex')).toBeNull();
  await input('.mkx-choices label:first-child input', '2');
  await input('.mkx-choices label:last-child input', '4');
  expect(last().value).toEqual({ kind: 'point', x: 2, y: 4 });
  await input('fieldset label:last-of-type input', '[3,4]');
  await clickElement(button('记录当前状态'));
  expect(last().value.state).toEqual({ n: [3, 4] });
});

it('treats root slot maps as controlled and never edits a locked list or pair', async () => {
  const source = '<OrderList bindSlot="s"><OrderItem value="a"/><OrderItem value="b"/></OrderList>' +
    '<MatchBoard bindSlot="p" mode="pair"><MatchItem side="left" id="x"/><MatchItem side="right" id="y"/></MatchBoard>';
  mounted = await mountComponent(<MkxBlock mode="assessment" readOnly source={source} onSlotChange={report} slotValues={{
    s: { kind: 'structured', value: { kind: 'order', ids: ['b', 'a'] } },
    p: { kind: 'structured', value: { kind: 'pairs', pairs: [['x', 'y']] } },
  }} />);
  expect(button('1. 第 2 项').disabled).toBe(true);
  await pressKey(button('1. 第 2 项'), 'ArrowDown');
  await clickElement(button('撤销'));
  expect(report).not.toHaveBeenCalled();
});

it('MAN-315 renders capture math without changing IDs or adding KaTeX in simple modes', async () => {
  const source = '<ChoiceGroup bindSlot="s" maxSelect="1"><Choice value="a">$CO_3^{2-}$</Choice></ChoiceGroup>' +
    '<OrderList bindSlot="o"><OrderItem value="b" label="$\\text{m}$"/></OrderList>' +
    '<MatchBoard mode="pair" bindSlot="p"><MatchItem id="c" side="left">$q$</MatchItem>' +
    '<MatchItem id="d" side="right">$BL_1I$</MatchItem></MatchBoard>';
  await show(source);
  expect(mounted.container.querySelectorAll('button .katex')).toHaveLength(4);
  expect(find('[aria-label="上移 m"]')).toBeTruthy();
  await clickElement(find('[aria-label="配对"] button'));
  await clickElement(find('[aria-label="配对"] .mkx-choices:nth-of-type(2) button'));
  expect(button('撤销').getAttribute('aria-label')).toBe('撤销 q');
  expect(find('button p')).toBeNull();
  await clickElement(find('[role="radio"] .katex'));
  expect(last().value).toEqual({ kind: 'selection', ids: ['a'] });
  for (const props of [{ textOnly: true }, { visualMode: 'simple' as const }]) {
    await mounted.rerender(<Controlled source={source} {...props} />);
    expect(find('.katex')).toBeNull();
    expect(find('[role="radio"]').textContent).toBe('$CO_3^{2-}$');
  }
});

it('MAN-355 keeps the same math bounds in simple keyboard inputs', async () => {
  await show('<State name="t" initial={2}/>' + stage('<Axes domainX={[0,5]} domainY={[-2,2]}>' +
    '<Drag axis="x" bind="t" bindSlot="s" bounds={[1,5]}/></Axes>') +
    '<Stack><Slider bind="t" min={0} max={4} step={0.5} bindSlot="s"/></Stack>', { visualMode: 'simple' });
  const linked = find<HTMLInputElement>('.mkx-choices input');
  expect([linked.min, linked.max, linked.step]).toEqual(['1', '4', 'any']);
  await input('.mkx-choices input', '3.000493407');
  expect(last()).toMatchObject({ kind: 'numeric', value: 3.000493407 });
  await input('.mkx-choices input', '4.9');
  expect(last()).toMatchObject({ kind: 'numeric', value: 4 });
  await show(stage('<Axes domainX={[0,10]} domainY={[-2,2]}><Group><Drag axis="y" bindSlot="s"/></Group></Axes>'),
    { visualMode: 'simple' });
  const control = find<HTMLInputElement>('input[type=number]');
  expect([control.min, control.max]).toEqual(['-2', '2']);
  await input('input', '3');
  expect(last()).toMatchObject({ kind: 'numeric', value: 2 });
  await show(stage('<Axes pad={10} domainX={[0,10]} domainY={[0,4]}><Drag mode="angle" bindSlot="s" cx={0} cy={0}>' +
    '<Line x1={0} y1={0} x2={1} y2={0}/></Drag></Axes>'),
  { slotValues: [{ slotId: 's', path: '', value: { kind: 'numeric', value: 90, unit: null } }] });
  const arm = find('[role="slider"] line');
  expect([Number(arm.getAttribute('x2')), Number(arm.getAttribute('y2'))]).toEqual([10, 70]);
  await show(stage('<Axes pad={10} domainX={[0,10]} domainY={[0,4]}>' +
    '<Group rotate={90}><Path id="p" d="M10 90L18 90"/></Group><Drag mode="onPath" path="#p" bindSlot="s"/></Axes>'),
  { visualMode: 'simple' });
  await input('input', '1');
  expect(last().value.x).toBeCloseTo(0);
  expect(last().value.y).toBeCloseTo(1);
  await show(stage('<Circle id="a" cx={10} cy={20} r={5}/>' +
    '<Drag bindSlot="s"><Circle id="knob" cx={10} cy={10} r={5}/></Drag>' +
    '<Arrow from="a" to="knob"/><Label at="knob" side="right" offset={4}>滑块</Label>'),
  { slotValues: [{ slotId: 's', path: '', value: { kind: 'structured', value: { kind: 'point', x: 50, y: 20 } } }] });
  const link = find('svg > g > line');
  expect([Number(link.getAttribute('x2')), Number(link.getAttribute('y2'))]).toEqual([45, 20]);
  expect(Number(find('svg > g > text').getAttribute('x'))).toBeGreaterThan(50);
  await show(stage('<Axes pad={10} domainX={[0,10]} domainY={[0,4]}><Point id="ext" x={5} y={2} r={0}/>' +
    '<Drag mode="angle" bindSlot="s" cx={0} cy={0}><Line id="arm" x1={0} y1={0} x2={1} y2={0}/>' +
    '<Arrow from="ext" to="arm"/></Drag><Label on="arm" offset={0}>臂</Label></Axes>'),
  { slotValues: [{ slotId: 's', path: '', value: { kind: 'numeric', value: 90, unit: null } }] });
  const outerLink = find('[role="slider"] line:last-of-type');
  expect([Number(outerLink.getAttribute('x1')), Number(outerLink.getAttribute('y1'))]).toEqual([50, 50]);
  expect([Number(outerLink.getAttribute('x2')), Number(outerLink.getAttribute('y2'))]).toEqual([10, 80]);
  expect(Number(find('.mkx-Stage text[data-halo="on"]').getAttribute('y'))).toBeCloseTo(84.725, 1);
});

function question(promptMkx: string, kind: 'text' | 'numeric' | 'structured' = 'structured') {
  return {
    checkId: 'probe', promptMkx, fallback: '试试看', skippable: true,
    slots: [{ slotId: 's', fields: [{ path: '', kind }] }],
  };
}

it('MAN-363 按控件语义检查作答，保留零、显式关闭与有效快照', () => {
  const cases: [string, 'text' | 'numeric' | 'structured', unknown[], unknown[]][] = [
    ...['text', 'expr', 'code'].map(kind => [
      `<InputSlot bindSlot="s" inputKind="${kind}"/>`, 'text', ['  ', {}], ['0'],
    ] as [string, 'text', unknown[], unknown[]]),
    ['<InputSlot bindSlot="s" inputKind="numeric"/>', 'numeric', ['', ' ', 'NaN', Infinity, false], [0, '0', '0.0']],
    ['<Slider bindSlot="s"/>', 'numeric', ['', NaN], [0]],
    [choice, 'structured', [{ kind: 'selection', ids: [] }, { kind: 'selection', ids: ['a', 'b'] }],
      [{ kind: 'selection', ids: ['a'] }]],
    [choice.replace('maxSelect="1"', 'minSelect="2"'), 'structured',
      [{ kind: 'selection', ids: ['a', 'a'] }], [{ kind: 'selection', ids: ['a', 'b'] }]],
    ['<Toggle bindSlot="s"/>', 'text', ['', 'no'], ['true', 'false']],
    ['<Toggle bindSlot="s"/>', 'structured', [{}, { kind: 'selection' }], [{ kind: 'selection', ids: [] }]],
    [stage('<Drag axis="x" bindSlot="s"/>'), 'numeric', ['', Infinity], [0]],
    [stage('<Drag bindSlot="s"/>'), 'structured', [{ kind: 'point', x: 0 }], [{ kind: 'point', x: 0, y: 0 }]],
    ['<OrderList bindSlot="s"><OrderItem value="a"/><OrderItem value="b"/></OrderList>', 'structured',
      [{ kind: 'order', ids: [] }, { kind: 'order', ids: ['a'] }], [{ kind: 'order', ids: ['b', 'a'] }]],
    ['<MatchBoard bindSlot="s"/>', 'structured', [{ kind: 'pairs', pairs: [[], ['a', ' ']] }],
      [{ kind: 'pairs', pairs: [['a', 'b']] }]],
    ['<MatchBoard bindSlot="s" mode="group"/>', 'structured', [{ kind: 'groups', groups: { a: [] } }],
      [{ kind: 'groups', groups: { a: ['b'] } }]],
    ['<Sim bindSlot="s" captureKeys={["x","y"]}>function onDraw(){}</Sim>', 'structured',
      [{ kind: 'sim-snapshot', state: { x: 0 }, elapsedSec: 0 }, { kind: 'sim-snapshot', state: { x: 1, y: [] }, elapsedSec: 0 }],
      [{ kind: 'sim-snapshot', state: { x: 0, y: [false, 1] }, elapsedSec: 0 }]],
    ['<Sim bindSlot="s" bind={["k"]} captureKeys={[]}>function onDraw(){}</Sim>', 'structured',
      [{ kind: 'sim-snapshot' }, { kind: 'sim-snapshot', inputs: {} }, { kind: 'sim-snapshot', inputs: { other: 1 } }],
      [{ kind: 'sim-snapshot', inputs: { k: 0 } }]],
  ];
  for (const [source, kind, invalid, valid] of cases) {
    const check = interactionCheck(question(source, kind));
    const hint = (value: unknown) => check([{ slotId: 's', path: '', value: { kind, value } }]);
    expect(check([]), source).toBeTruthy();
    for (const value of invalid) expect(hint(value), source).toBeTruthy();
    for (const value of valid) expect(hint(value), source).toBeUndefined();
  }
});

it('MAN-363 未选足或清空画布后禁止提交，已交的图解和选择可回看，跳过只保留摘要', async () => {
  const prompt = question(choice.replace('maxSelect="1"', 'minSelect="2" maxSelect="2"') +
    draw('point').replace('bindSlot="s"', 'bindSlot="s" bindPath="/plot"'));
  prompt.slots[0]!.fields.push({ path: '/plot', kind: 'structured' });
  mounted = await mountComponent(<Interaction prompt={prompt} onDone={report} />);
  const submit = () => button('提交回答');
  expect(submit().disabled).toBe(true);
  await clickElement(button('甲'));
  expect(find('.mkx-interaction-actions').textContent).toContain('请至少选择 2 项');
  await clickElement(button('乙'));
  expect(submit().disabled).toBe(true);
  await clickElement(button('添加点'));
  expect(submit().disabled).toBe(false);
  await clickElement(button('清空'));
  expect(submit().disabled).toBe(true);
  const answers = [
    { slotId: 's', path: '', value: { kind: 'structured', value: { kind: 'selection', ids: ['a', 'b'] } } },
    { slotId: 's', path: '/plot', value: { kind: 'structured', value: { kind: 'points', points: [[0, 0]] } } },
  ];
  await mounted.rerender(<InteractionReceipts items={[{ state: 'submitted', prompt, answers }]} />);
  expect(find('.mkx')).toBeNull();
  await clickElement(button('回看作答'));
  expect(find('[data-state="submitted"] svg circle')).toBeTruthy();
  expect(button('甲').disabled && button('甲').getAttribute('aria-pressed')).toBe('true');
  expect(submit()).toBeUndefined();
  await mounted.rerender(<InteractionReceipts items={[{ state: 'skipped', prompt }]} />);
  expect(find('[data-state="skipped"]').textContent).toContain(prompt.fallback);
  expect(find('button, .mkx')).toBeNull();
});

it.each(['auto', 'simple'] as const)('MAN-368 %s 朗读与精简题干保留数学表达式', async visualMode => {
  const fallback = '计算 $2^{3}$。求满足 $x<5$ 的整数。';
  const source = `<Stack><Card>${fallback}</Card><InputSlot bindSlot="s" inputKind="text"/></Stack>`;
  await show(source, { mode: 'prompt', visualMode, fallback });
  expect(find('article > p').textContent).toBe(fallback);
});

it.each(['auto', 'simple'] as const)('MAN-368 %s 用公开题干和画布参照独立输入矢量', async visualMode => {
  const fallback = '从图中标记点出发，按所选方向画一支箭头。';
  const source = '<Stack><Card>' + fallback + '</Card>' + stage('<Point x={30} y={50}/><Point visible={0} x={11} y={22}/>' +
    '<Point x={12} y={23} fill="none"/><Point x={13} y={24} stroke="none"/>' +
    '<Point x={14} y={25} fill="none" stroke="primary" strokeWidth={0}/>' +
    '<Point x={15} y={26} fill="none" stroke="primary"/><Point x={16} y={27} fill="accent" stroke="none"/>' +
    '<Point x={17} y={28} opacity={0}/><Point x={18} y={29} fill="URL(#mk-missing)" stroke="none"/>' +
    '<DrawLayer bindSlot="s" tools="vector"/>') + '</Stack>';
  const prompt = { ...question(source), fallback, ...(visualMode === 'simple' && { visualMode }) };
  mounted = await mountComponent(<Interaction prompt={prompt} onDone={report} />);
  expect(find('article > p').textContent).toBe(fallback);
  expect(Boolean(find('svg'))).toBe(visualMode === 'auto');
  const guide = find('fieldset').textContent;
  for (const point of ['(30, 50)', '(15, 26)', '(16, 27)']) expect(guide).toContain(point);
  for (const point of ['(11, 22)', '(12, 23)', '(13, 24)', '(14, 25)', '(17, 28)', '(18, 29)']) {
    expect(guide).not.toContain(point);
  }
  await input('input[aria-label="x 坐标"]', '30');
  await input('input[aria-label="y 坐标"]', '50');
  await clickElement(button('添加起点'));
  await input('input[aria-label="x 坐标"]', '90');
  await clickElement(button('添加终点'));
  expect(find('details').textContent).toContain('30,50 → 90,50');
  expect(button('提交回答').disabled).toBe(false);
});
