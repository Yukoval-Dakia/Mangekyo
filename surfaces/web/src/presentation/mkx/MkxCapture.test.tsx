// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, pressKey, setInputValue, type MountedHarness } from '../../__tests__/dom-harness.ts';
import { connectSim } from '../../__tests__/sim-harness.ts';
import type { StructuredBankAnswerRow } from '../../shared/safe-values.ts';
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

it.each([false, true])('MAN-323 keeps addresses and item IDs out of labels and bodies (textOnly=%s)', async textOnly => {
  await show('<InputSlot inputKind="numeric" bindSlot="a" bindPath="/size" unit="m"/>' +
    stage('<DrawLayer bindSlot="b" tools="vector"/>') +
    '<ChoiceGroup bindSlot="c"><Choice value="opt_1"/><Choice value="opt_2" label="乙"/></ChoiceGroup>' +
    '<OrderList bindSlot="ord"><OrderItem value="step_1">  甲  </OrderItem><OrderItem value="step_2"/></OrderList>' +
    '<MatchBoard bindSlot="m"><MatchItem id="node_a" side="left"><Stack>左项</Stack></MatchItem>' +
    '<MatchItem id="node_b" side="right"/></MatchBoard>', { textOnly });
  expect(find('input[aria-label="作答"]').closest('label')?.textContent).toBe('作答 m');
  expect(find('legend').textContent).toMatch(/^作图区 · 已记录 0 \/ /);
  expect(find('[aria-label="选项"] button').textContent).toBe('第 1 项');
  expect(button('乙')).toBeTruthy();
  expect(find('[aria-label="排序"] [aria-label="上移 甲"]')).toBeTruthy();
  expect(find('[aria-label="下移 第 2 项"]')).toBeTruthy();
  await clickElement(button('左项'));
  await clickElement(find('[aria-label="配对"] button:not([aria-pressed])'));
  expect(button('撤销').getAttribute('aria-label')).toBe('撤销 左项');
  expect(last().value.pairs).toEqual([['node_a', 'node_b']]);
  const labels = [...mounted.container.querySelectorAll('[aria-label]')].map(el => el.getAttribute('aria-label'));
  for (const value of [mounted.container.textContent, ...labels]) {
    expect(value).not.toMatch(/a\/size|opt_|step_|node_|\b(?:a|b|c|ord)\b/);
  }
  expect(labels).not.toContain('m');
});

it('MAN-323 prefers author captions and extracts nested formulas without symbol IDs', async () => {
  await show('<State name="r" initial={3}/><Slider bindSlot="s" bind="r" label="  " title="半径 {r}"/>' +
    '<OrderList bindSlot="o" label="步骤"><OrderItem value="step_1"><Stack>电荷 <Formula expr="q" syms={{ charge: "q" }}/>' +
    '</Stack></OrderItem></OrderList>');
  expect(find('.mkx-Slider label > span').textContent).toBe('半径 3');
  expect(find('[aria-label="步骤"] [aria-label="下移 电荷 q"]')).toBeTruthy();
  expect(find('.mkx-order .katex')).toBeTruthy();
});

it('MAN-323 preserves graphical choices and limits only the accessible action text', async () => {
  const title = '从第一步开始，仔细比较两种方法的计算结果，再写下结论。';
  await show('<ChoiceGroup bindSlot="c"><Choice value="opt_1">' + stage('<Circle r="3"/>') + '</Choice></ChoiceGroup>' +
    '<OrderList bindSlot="o"><OrderItem value="step_1" label="' + title + '"/></OrderList>');
  expect(find('.mkx-options button circle')).toBeTruthy();
  expect(find('.mkx-options button').textContent).toBe('第 1 项');
  expect(find('.mkx-order button').textContent).toContain(title);
  expect(find('.mkx-order [aria-label]').getAttribute('aria-label')).toBe('上移 ' + title.slice(0, 24));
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

it('records sim-published bound inputs in snapshot even without matching State declarations', async () => {
  const source = '<Sim bindSlot="s" bind={["k"]} captureKeys={["x"]}>' +
    'function onReset(s, sim){sim.setState({k:4});s.x=0} function onStep(dt,s){s.x++} function onDraw(){}</Sim>';
  await show(source);
  const { frames } = await connectSim(find<HTMLIFrameElement>('iframe'));
  await frames(1, 1);
  await clickElement(button('记录当前状态'));
  expect(last().value).toEqual({ kind: 'sim-snapshot', inputs: { k: 4 }, state: { x: 1 }, elapsedSec: 1 / 60 });
});

it('clamps Drag coordinate inputs in textOnly mode to declared bounds', async () => {
  const source = stage(
    '<Drag axis="x" bounds={[0,10]} bindSlot="sx"/>' +
    '<Drag bounds={[10,20,50,80]} bindSlot="pt"/>',
  );
  await show(source, { textOnly: true });
  const inputs = [...mounted.container.querySelectorAll<HTMLInputElement>('input[type=number]')];
  expect([inputs[0]!.min, inputs[0]!.max]).toEqual(['0', '10']);
  expect([inputs[1]!.min, inputs[1]!.max, inputs[2]!.min, inputs[2]!.max]).toEqual(['10', '50', '20', '80']);
  await setInputValue(inputs[0]!, '100');
  expect(last()).toEqual({ kind: 'numeric', value: 10, unit: null });
  await setInputValue(inputs[1]!, '999');
  expect(last().value).toEqual({ kind: 'point', x: 50, y: 20 });
  await setInputValue(inputs[2]!, '120');
  expect(last().value).toEqual({ kind: 'point', x: 50, y: 80 });
});

it('falls back to viewport clamping when snapGrid has no grid points inside Stage viewBox', async () => {
  await show('<Stage viewBox="1 1 2 2"><DrawLayer bindSlot="s" tools="point" snapGrid="5"/></Stage>');
  await input('[aria-label="x 坐标"]', '2.5');
  await input('[aria-label="y 坐标"]', '9');
  await clickElement(button('添加点'));
  expect(last().value).toEqual({ kind: 'points', points: [[2.5, 3]] });
});

it('constrains onPath 2D Drag in textOnly mode to path progress and respects Group transforms', async () => {
  const source = stage(
    '<Path id="diag" d="M0 0L100 100"/>' +
    '<Group translate={[20,10]}><Path id="shifted" d="M0 0L50 0"/></Group>' +
    '<Drag mode="onPath" path="#diag" bindSlot="p1"/>' +
    '<Drag mode="onPath" path="M0 10L100 10" bounds={[20,0,80,100]} bindSlot="p2"/>' +
    '<Drag mode="onPath" path="#shifted" bindSlot="p3"/>',
  );
  await show(source, { textOnly: true });
  expect(find('svg')).toBeNull();
  const inputs = [...mounted.container.querySelectorAll<HTMLInputElement>('input[type=number]')];
  expect(inputs).toHaveLength(3);
  expect([inputs[0]!.min, inputs[0]!.max]).toEqual(['0', '1']);
  await setInputValue(inputs[0]!, '0.5');
  expect(last().value).toEqual({ kind: 'point', x: 50, y: 50 });
  await setInputValue(inputs[1]!, '0');
  expect(last().value).toEqual({ kind: 'point', x: 20, y: 10 });
  await setInputValue(inputs[1]!, '1');
  expect(last().value).toEqual({ kind: 'point', x: 80, y: 10 });
  await setInputValue(inputs[2]!, '0');
  expect(last().value).toEqual({ kind: 'point', x: 20, y: 10 });
  await setInputValue(inputs[2]!, '1');
  expect(last().value).toEqual({ kind: 'point', x: 70, y: 10 });
});

it('projects keyboard Enter confirmation onto the declared path for 2D onPath Drag', async () => {
  await show(stage('<Drag mode="onPath" path="M10 20L90 20" bindSlot="s"/>'));
  await pressKey(find('.mkx-Drag'), 'Enter');
  expect(last().value).toEqual({ kind: 'point', x: 10, y: 20 });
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

it('translates custom Drag children without State to recorded slot coordinates and in readOnly playback', async () => {
  const source = stage(
    '<Drag bindSlot="pt"><Circle cx="10" cy="10" r="8"/></Drag>' +
    '<Drag bindSlot="sx" axis="x" bounds={[0,100]}><Circle cx="10" cy="20" r="6"/></Drag>' +
    '<Drag bindSlot="ang" mode="angle" cx={50} cy={50} bounds={[0,360]}><Line x1="50" y1="50" x2="80" y2="50"/></Drag>',
  );
  await show(source);
  const handles = () => mounted.container.querySelectorAll('.mkx-Drag');
  await pressKey(handles()[0]!, 'ArrowRight');
  await pressKey(handles()[0]!, 'ArrowDown');
  expect(last().value).toEqual({ kind: 'point', x: 11, y: 11 });
  expect(handles()[0]!.querySelector('g[transform]')?.getAttribute('transform')).toBe('translate(1 1)');
  await pressKey(handles()[1]!, 'ArrowRight');
  expect(last()).toEqual({ kind: 'numeric', value: 11, unit: null });
  expect(handles()[1]!.querySelector('g[transform]')?.getAttribute('transform')).toBe('translate(1 0)');
  await mounted.rerender(<MkxBlock mode="assessment" readOnly source={source} onSlotChange={report} slotValues={{
    pt: { kind: 'structured', value: { kind: 'point', x: 45, y: 30 } },
    sx: { kind: 'numeric', value: 60, unit: null },
    ang: { kind: 'numeric', value: 90, unit: null },
  }} />);
  expect(handles()[0]!.querySelector('g[transform]')?.getAttribute('transform')).toBe('translate(35 20)');
  expect(handles()[1]!.querySelector('g[transform]')?.getAttribute('transform')).toBe('translate(50 0)');
  expect(handles()[2]!.querySelector('g[transform]')?.getAttribute('transform')).toBe('rotate(90 50 50)');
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

it('MAN-317 keeps unbound numeric slots in absolute SVG coordinates even with a short range', async () => {
  await show(stage('<Drag axis="x" bounds={[0,10]} bindSlot="sx"/>'));
  const drag = find('.mkx-Drag');
  Object.assign(drag, { getScreenCTM: () => new DOMMatrix([2, 0, 0, 2, 60, 20]), setPointerCapture: vi.fn() });
  await act(async () => {
    drag.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, clientX: 74, clientY: 120 }));
  });
  expect(last()).toEqual({ kind: 'numeric', value: 7, unit: null });
  expect(find('circle[r="8"]').getAttribute('cx')).toBe('7');
});

it('MAN-317 positions the assessment hit area on the mapped child and records physical units', async () => {
  const source = '<State name="L2" initial={1}/>' + stage(
    '<Drag axis="x" bind="L2" bounds={[0.5,1.5]} bindSlot="sx"><Circle cx={50*L2} cy={20} r={5}/></Drag>',
  );
  await show(source);
  const hit = find('circle[stroke="transparent"]');
  expect(hit.getAttribute('cx')).toBe('50');
  const drag = find('.mkx-Drag');
  Object.assign(drag, { getScreenCTM: () => new DOMMatrix(), setPointerCapture: vi.fn() });
  await act(async () => {
    hit.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, clientX: 52 }));
  });
  expect(last()).toEqual({ kind: 'numeric', value: 1, unit: null });
  expect(hit.getAttribute('cx')).toBe('50');
  await act(async () => {
    drag.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: 62 }));
  });
  expect(last()).toEqual({ kind: 'numeric', value: 1.2, unit: null });
  expect(hit.getAttribute('cx')).toBe('60');
  expect(find('circle[r="5"]').getAttribute('cx')).toBe('60');
});
