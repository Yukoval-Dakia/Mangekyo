// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { MkxSlot } from '@mangekyo/contracts/presentation';
import {
  clickElement, mountComponent, pressKey, scoped, setInputValue,
} from '../../__tests__/dom-harness.ts';
import { PageDocStateProvider } from '../page-doc-state.ts';
import type { MkxAnswer } from './capture.ts';
import { MkxBlock } from './MkxBlock.tsx';

afterEach(() => vi.restoreAllMocks());

type PromptProps = {
  source: string;
  fallback: string;
  slots: readonly MkxSlot[];
  initial?: Record<string, MkxAnswer>;
  readOnly?: boolean;
  visualMode?: 'rich' | 'simple';
  onChange?: (next: Record<string, MkxAnswer>) => void;
};
function ControlledPrompt(p: PromptProps) {
  const [values, setValues] = useState<Record<string, MkxAnswer>>(p.initial ?? {});
  return (
    <MkxBlock
      mode="prompt" source={p.source} fallback={p.fallback} declaredSlots={p.slots}
      visualMode={p.visualMode} readOnly={p.readOnly ?? false} slotValues={values}
      onSlotChange={(slotId, _path, value) => {
        setValues(prev => {
          const next = { ...prev, [slotId]: value };
          p.onChange?.(next);
          return next;
        });
      }}
    />
  );
}

const structuredSlots = (slotId: string): readonly MkxSlot[] => [
  { slotId, schemaVersion: '1', fields: [{ path: '', kind: 'structured' }] },
];
const mountPrompt = (source: string, fallback: string, slotId: string, extra: Partial<PromptProps> = {}) =>
  mountComponent(<ControlledPrompt source={source} fallback={fallback} slots={structuredSlots(slotId)} {...extra} />);

function mockRowRects(list: HTMLOListElement) {
  [...list.querySelectorAll('li')].forEach((row, i) => {
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({
      x: 10, y: i * 56, left: 10, right: 350, top: i * 56, bottom: i * 56 + 48,
      width: 340, height: 48, toJSON: () => ({}),
    } as DOMRect);
  });
}

async function dispatchPointer(target: Element, type: string, init: Partial<PointerEventInit>) {
  await act(async () => {
    const Ctor = globalThis.PointerEvent ?? MouseEvent;
    target.dispatchEvent(new Ctor(type, {
      bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, ...init,
    }));
  });
}

async function dragStep(
  target: Element, from: [number, number], to: [number, number],
  opts: Partial<PointerEventInit> = {}, end: 'pointerup' | 'pointercancel' = 'pointerup',
) {
  await dispatchPointer(target, 'pointerdown', { pointerType: 'mouse', clientX: from[0], clientY: from[1], ...opts });
  await dispatchPointer(target, 'pointermove', { pointerType: 'mouse', clientX: to[0], clientY: to[1], ...opts });
  await dispatchPointer(target, end, { pointerType: 'mouse', clientX: to[0], clientY: to[1], ...opts });
}

it('MAN-384 DrawLayer 公开参照点支持非零原点与偏心键盘定位、吸附和撤销，且不按邻近文字猜绑定', async () => {
  let latest: Record<string, MkxAnswer> = {};
  const source = `<Stack><Card>从已知点 A 出发向下画向量。</Card>
    <Stage viewBox="20 10 300 180" origin={[40, 20]}>
      <Rect x={50} y={20} width={60} height={40} /><Point x={80} y={40} label="A" />
      <Point id="p_b" x={190} y={110} /><Label at="p_b" text="B" />
      <Point x={122} y={78} /><Label x={136} y={82} text="O" />
      <DrawLayer bindSlot="vec" tools="vector" snapGrid="10" />
    </Stage></Stack>`;
  await using view = scoped(await mountPrompt(source, '从已知点 A 出发向下画向量。', 'vec', {
    onChange: next => { latest = next; },
  }));
  expect(view.container.textContent).toContain('(-20, -10)');
  expect(view.container.textContent).toContain('280');
  const refButtons = [...view.container.querySelectorAll('[role="group"][aria-label="已知参照点"] button')];
  expect(refButtons.map(b => b.textContent?.trim())).toEqual(['A (80, 40)', 'B (190, 110)', '参照点 3 (122, 78)']);
  expect(refButtons[2]!.getAttribute('aria-label')).not.toContain('O');

  await clickElement(refButtons[0]!);
  const xInput = view.container.querySelector<HTMLInputElement>('input[aria-label="x 坐标"]')!;
  const yInput = view.container.querySelector<HTMLInputElement>('input[aria-label="y 坐标"]')!;
  expect([xInput.value, yInput.value]).toEqual(['80', '40']);
  await setInputValue(yInput, '104');
  await pressKey(yInput, 'Enter');
  const expectedVec = { kind: 'structured', value: { kind: 'vectors', vectors: [{ from: [80, 40], to: [80, 100] }] } };
  expect(latest.vec).toEqual(expectedVec);
  expect(view.container.querySelector('svg line')).toBeTruthy();

  await clickElement([...view.container.querySelectorAll('button')].find(b => b.textContent?.trim() === '撤销上一步')!);
  expect(latest.vec).toEqual({ kind: 'structured', value: { kind: 'vectors', vectors: [] } });

  const svg = view.container.querySelector('svg.mkx-Stage')!;
  vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, right: 300, top: 0, bottom: 180, width: 300, height: 180, toJSON: () => ({}),
  } as DOMRect);
  const hit = view.container.querySelector<SVGGElement>('.mkx-draw-hit')!;
  vi.spyOn(hit, 'getScreenCTM').mockReturnValue(null as unknown as DOMMatrix);
  await dispatchPointer(hit, 'pointerdown', { clientX: 100, clientY: 50 });
  await dispatchPointer(hit, 'pointerup', { clientX: 100, clientY: 114 });
  expect(latest.vec).toEqual(expectedVec);

  await using simpleView = scoped(await mountPrompt(source, '从已知点 A 出发向下画向量。', 'vec', { visualMode: 'simple' }));
  expect(simpleView.container.querySelector('svg')).toBeNull();
  expect(simpleView.container.querySelector('[aria-label="已知参照点"]')?.textContent).toContain('A (80, 40)');
});

it('MAN-384 无公开参照或隐藏几何时不枚举坐标，兼容防泄题边界', async () => {
  const hiddenPts = `<Stack><Card>标出木块中心位置。</Card><Stage viewBox="0 0 320 200">
    <Rect x={120} y={80} width={80} height={40} />
    <Point x={160} y={100} visible={0} label="HIDDEN_A" /><Point x={150} y={90} opacity={0} label="HIDDEN_B" />
    <Point x={145} y={85} opacity={1/0} label="HIDDEN_INF" /><Point x={142} y={82} opacity="0%" label="HIDDEN_PCT" />
    <Point x={140} y={80} r={0} label="HIDDEN_C" /><Point x={400} y={300} label="OUT_OF_BOUNDS" />
    <Axes origin={[160, 100]}><Point x={60} y={60} label="AXES_NODOM" /></Axes>
    <Axes domainX={[0, 0]} domainY={[0, 10]}><Point x={0} y={5} label="AXES_ZERO" /></Axes>
    <Drag bind="dx"><Point x={130} y={70} label="DRAG_PT" /></Drag>
    <Repeat var="i" count={2}><Point x={20 + i * 10} y={20} /></Repeat>
    <DrawLayer bindSlot="pt" tools="point" />
  </Stage></Stack>`;
  const hiddenStage = '<Stage viewBox="0 0 320 200" opacity={0}>' +
    '<Point x={80} y={40} label="STAGE_HIDDEN" /><DrawLayer bindSlot="pt" tools="point" /></Stage>';
  for (const [src, fb, pat] of [
    [hiddenPts, '标出木块中心位置。', /HIDDEN_|OUT_OF_BOUNDS|AXES_|DRAG_PT|160,\s*100/],
    [hiddenStage, '隐藏画布。', /STAGE_HIDDEN/],
  ] as const) {
    await using v = scoped(await mountPrompt(src, fb, 'pt'));
    expect(v.container.querySelector('[aria-label="已知参照点"]')).toBeNull();
    expect(v.container.textContent).not.toMatch(pat);
  }
  const invalidAxesLabel = '<Stage viewBox="0 0 320 200"><Point id="vis" x={40} y={50} />' +
    '<Axes origin={[160, 100]}><Label at="vis" text="AXES_LBL_A" /></Axes>' +
    '<Axes domainX={[2, 2]} domainY={[0, 10]}><Label at="vis" text="AXES_LBL_B" /></Axes>' +
    '<DrawLayer bindSlot="pt" tools="point" /></Stage>';
  await using lv = scoped(await mountPrompt(invalidAxesLabel, '无效坐标轴标签。', 'pt'));
  expect([...lv.container.querySelectorAll('[aria-label="已知参照点"] button')].map(b => b.textContent?.trim()))
    .toEqual(['参照点 1 (40, 50)']);
  expect(lv.container.textContent).not.toMatch(/AXES_LBL_/);
});

const orderIds = (a: MkxAnswer | undefined): string[] =>
  a?.kind === 'structured' && Array.isArray(a.value.ids)
    ? a.value.ids.filter((id): id is string => typeof id === 'string') : [];

it('MAN-395 排序卡支持按钮、键盘与桌面/触屏拖动，失败手势不伪造重排，只读不可改且序号不拆行', async () => {
  let latest: Record<string, MkxAnswer> = {};
  const onChange = vi.fn((next: Record<string, MkxAnswer>) => { latest = next; });
  const items = Array.from({ length: 10 }, (_, i) => `<OrderItem value="s${i + 1}">步骤 ${i + 1}</OrderItem>`).join('');
  const source = `<Stack><Card>按先后排好十个步骤。</Card><OrderList bindSlot="ord">${items}</OrderList></Stack>`;
  await using view = scoped(await mountPrompt(source, '按先后排好十个步骤。', 'ord', { onChange }));
  const list = view.container.querySelector<HTMLOListElement>('ol.mkx-order')!;
  expect([...list.querySelectorAll('.mkx-order-index')][9]?.textContent).toBe('10.');
  expect(list.querySelectorAll('.mkx-order-controls')).toHaveLength(10);

  mockRowRects(list);
  const thirdBtn = () => list.querySelector<HTMLButtonElement>('li:nth-child(3) .mkx-order-item')!;
  const pendingBtn = thirdBtn();
  await dispatchPointer(pendingBtn, 'pointerdown', { pointerType: 'mouse', pointerId: 9, clientX: 80, clientY: 136 });
  expect(pendingBtn.hasPointerCapture(9)).toBe(true);
  await dispatchPointer(pendingBtn, 'pointercancel', { pointerType: 'mouse', pointerId: 9, clientX: 80, clientY: 136 });
  expect(pendingBtn.hasPointerCapture(9)).toBe(false);
  await dispatchPointer(pendingBtn, 'pointermove', { pointerType: 'mouse', pointerId: 9, clientX: 80, clientY: 20 });
  await dispatchPointer(pendingBtn, 'pointerup', { pointerType: 'mouse', pointerId: 9, clientX: 80, clientY: 20 });
  expect(onChange).not.toHaveBeenCalled();

  await dragStep(pendingBtn, [80, 136], [500, -80], { pointerId: 10 });
  expect(pendingBtn.hasPointerCapture(10)).toBe(false);
  await clickElement(pendingBtn);
  expect(onChange).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain('尚未确认顺序');

  await pressKey(list.querySelector<HTMLButtonElement>('li:first-child .mkx-order-item')!, ' ');
  expect(orderIds(latest.ord).slice(0, 3)).toEqual(['s1', 's2', 's3']);

  const btn = (label: string) => list.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  await clickElement(btn('上移 步骤 3'));
  await clickElement(btn('上移 步骤 3'));
  expect(orderIds(latest.ord).slice(0, 4)).toEqual(['s3', 's1', 's2', 's4']);
  expect([btn('上移 步骤 3').disabled, btn('下移 步骤 10').disabled]).toEqual([true, true]);

  const firstItem = list.querySelector<HTMLButtonElement>('li:first-child .mkx-order-item')!;
  firstItem.focus();
  await pressKey(firstItem, 'ArrowUp');
  expect(orderIds(latest.ord).slice(0, 3)).toEqual(['s3', 's1', 's2']);
  await pressKey(firstItem, 'ArrowDown');
  expect(orderIds(latest.ord).slice(0, 3)).toEqual(['s1', 's3', 's2']);
  expect(document.activeElement?.textContent).toContain('步骤 3');

  mockRowRects(list);
  await dragStep(thirdBtn(), [80, 136], [80, 20]);
  expect(orderIds(latest.ord).slice(0, 3)).toEqual(['s2', 's1', 's3']);
  mockRowRects(list);
  await dragStep(thirdBtn(), [80, 136], [80, 20], { pointerType: 'touch', pointerId: 2 });
  expect(orderIds(latest.ord).slice(0, 3)).toEqual(['s3', 's2', 's1']);

  const beforeFailed = orderIds(latest.ord);
  mockRowRects(list);
  await dragStep(thirdBtn(), [80, 136], [500, -80], { pointerId: 3 });
  await dragStep(thirdBtn(), [80, 136], [80, 20], { pointerType: 'touch', pointerId: 4 }, 'pointercancel');
  expect(orderIds(latest.ord)).toEqual(beforeFailed);

  await view.rerender(
    <ControlledPrompt
      source={source} fallback="按先后排好十个步骤。" slots={structuredSlots('ord')}
      initial={latest} readOnly onChange={next => { latest = next; }}
    />,
  );
  expect([...view.container.querySelectorAll('ol.mkx-order button')].every(b => (b as HTMLButtonElement).disabled))
    .toBe(true);
});

it('MAN-395 旧条目 lostpointercapture 不取消新条目拖拽且不覆盖 suppressClick', async () => {
  let latest: Record<string, MkxAnswer> = {};
  const source = '<OrderList bindSlot="ord"><OrderItem value="s1">步骤 1</OrderItem>' +
    '<OrderItem value="s2">步骤 2</OrderItem><OrderItem value="s3">步骤 3</OrderItem></OrderList>';
  await using view = scoped(await mountPrompt(source, '排序', 'ord', { onChange: next => { latest = next; } }));
  const list = view.container.querySelector<HTMLOListElement>('ol.mkx-order')!;
  mockRowRects(list);
  const firstBtn = list.querySelector<HTMLButtonElement>('li:nth-child(1) .mkx-order-item')!;
  const thirdBtn = list.querySelector<HTMLButtonElement>('li:nth-child(3) .mkx-order-item')!;

  const origRelease = firstBtn.releasePointerCapture.bind(firstBtn);
  const releaseSpy = vi.spyOn(firstBtn, 'releasePointerCapture').mockImplementation(pid => {
    origRelease(pid);
    firstBtn.dispatchEvent(new (globalThis.PointerEvent ?? MouseEvent)('lostpointercapture', {
      bubbles: true, pointerId: pid,
    }));
  });
  for (const [el, t, y] of [
    [firstBtn, 'pointerdown', 20], [firstBtn, 'pointermove', 90],
    [thirdBtn, 'pointerdown', 136], [thirdBtn, 'pointerup', 136],
  ] as const) await dispatchPointer(el, t, { pointerType: 'mouse', pointerId: 5, clientX: 80, clientY: y });
  expect(releaseSpy).toHaveBeenCalledWith(5);
  await clickElement(firstBtn);
  expect(orderIds(latest.ord)).toEqual(['s1', 's2', 's3']);

  for (const [el, t, y] of [
    [firstBtn, 'pointerdown', 20], [firstBtn, 'pointermove', 90], [thirdBtn, 'pointerdown', 136],
    [firstBtn, 'lostpointercapture', 0], [thirdBtn, 'pointermove', 20], [thirdBtn, 'pointerup', 20],
  ] as const) await dispatchPointer(el, t, { pointerType: 'mouse', pointerId: 6, clientX: 80, clientY: y });
  expect(orderIds(latest.ord)).toEqual(['s3', 's1', 's2']);
});

it('MAN-397 富模式可见题干等价时不重复暴露隐藏段落，保留图形标签、控件语义与不完整/精简/失败回退', async () => {
  const stem = '下图中突触前膜在左侧，突触后膜在右侧。神经递质向哪侧传递？';
  const richSource = `<Stack><Card>${stem}</Card><Formula expr="2^3" /><Formula visible={0} expr="8" />
    <Stage viewBox="0 0 240 80"><Label x={20} y={40} text="突触前膜" /><Label x={160} y={40} text="突触后膜" /></Stage>
    <ChoiceGroup bindSlot="dir" maxSelect="1" label="传递方向">
      <Choice value="a">由左向右</Choice><Choice value="b">由右向左</Choice>
    </ChoiceGroup></Stack>`;
  const fallbackWithFormula = `${stem} $2^3$`;
  const countMatches = (el: Element, needle: string) => el.textContent!.split(needle).length - 1;

  for (const readOnly of [false, true]) {
    await using view = scoped(await mountPrompt(richSource, fallbackWithFormula, 'dir', { readOnly }));
    expect([view.container.querySelector('.visually-hidden'), countMatches(view.container, stem)]).toEqual([null, 1]);
    expect(view.container.textContent).toContain('突触前膜');
    expect(view.container.textContent).not.toContain('8');
    const group = view.container.querySelector('[role="radiogroup"][aria-label="传递方向"]')!;
    expect(group.closest('[aria-hidden="true"]')).toBeNull();
    const radios = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios).toHaveLength(2);
    if (!readOnly) {
      await clickElement(radios[0]!);
      expect(radios[0]!.getAttribute('aria-checked')).toBe('true');
    }
  }

  await using simpleView = scoped(await mountPrompt(richSource, fallbackWithFormula, 'dir', { visualMode: 'simple' }));
  expect(simpleView.container.querySelector('.mkx-fallback')?.textContent).toBe(fallbackWithFormula);
  expect(countMatches(simpleView.container, stem)).toBe(1);

  await using extraView = scoped(await mountPrompt(richSource, `${stem} 图中突触间隙宽度为 20 nm。`, 'dir'));
  expect(extraView.container.querySelector('.visually-hidden')?.textContent).toContain('20 nm');

  const bare =
    '<ChoiceGroup bindSlot="dir" maxSelect="1">' +
    '<Choice value="a">左</Choice><Choice value="b">右</Choice></ChoiceGroup>';
  await using bareView = scoped(await mountPrompt(bare, '请选择移动方向。', 'dir'));
  expect(bareView.container.querySelector('.visually-hidden')?.textContent).toBe('请选择移动方向。');

  await using brokenView = scoped(await mountComponent(
    <MkxBlock mode="prompt" source="<Stack><Card>未闭合" fallback="解析失败回退题干" />,
  ));
  expect(brokenView.container.querySelector('.mkx-fallback')?.textContent).toBe('解析失败回退题干');
});

it('流式增量更新与滑块拖动保留 Fold/Tabs/Slider/Clock 交互态且半截无效快照不闪退 fallback', async () => {
  const prefix = [
    '<State name="v" initial={2}/>',
    '<Clock name="t" from={0} to={10} controls/>',
    '<Stack>',
    '  <Slider bind="v" label="速度" min={1} max={10}/>',
    '  <Tabs><Tab value="a" label="甲"><Fold summary="分支内折叠">细节</Fold></Tab><Tab value="b" label="乙">方案乙</Tab></Tabs>',
    '  <Fold summary="展开推导">隐藏推导</Fold>',
    '  <Compare><Card>左栏</Card>',
  ].join('\n');
  const full = prefix + '\n    <Card>右栏</Card></Compare></Stack>';
  const brokenMid = prefix + '\n    <Card unsupported="1">';

  await using view = scoped(await mountComponent(
    <MkxBlock id="stream-keep" source={prefix} fallback="流式回退" streaming />,
  ));
  const slider = view.container.querySelector<HTMLInputElement>('label input[type="range"]')!;
  const clockRange = view.container.querySelector<HTMLInputElement>('.mkx-Clock input[type="range"]')!;
  const outerDetails = [...view.container.querySelectorAll<HTMLDetailsElement>('.mkx-Fold details')].at(-1)!;
  const tabBtns = () => [...view.container.querySelectorAll<HTMLButtonElement>('.mkx-Tabs button')];
  const innerDetails = view.container.querySelector<HTMLDetailsElement>('.mkx-Tabs .mkx-Fold details')!;

  await setInputValue(slider, '7');
  await setInputValue(clockRange, '4');
  await act(async () => {
    innerDetails.open = true;
    innerDetails.dispatchEvent(new Event('toggle'));
    outerDetails.open = true;
    outerDetails.dispatchEvent(new Event('toggle'));
  });
  await clickElement(tabBtns()[1]!);
  await clickElement(tabBtns()[0]!);
  expect(view.container.querySelector<HTMLDetailsElement>('.mkx-Tabs .mkx-Fold details')?.open).toBe(false);
  await clickElement(tabBtns()[1]!);
  await setInputValue(slider, '8');
  expect([slider.value, clockRange.value, outerDetails.open, tabBtns()[1]!.getAttribute('aria-pressed')]).toEqual([
    '8', '4', true, 'true',
  ]);

  await view.rerender(<MkxBlock id="stream-keep" source={brokenMid} fallback="流式回退" streaming />);
  expect(view.container.querySelector('.mkx-fallback')).toBeNull();
  expect(view.container.querySelector('label input[type="range"]')).toBe(slider);
  expect([slider.value, clockRange.value, outerDetails.open, view.container.textContent?.includes('左栏')]).toEqual([
    '8', '4', true, true,
  ]);

  await view.rerender(<MkxBlock id="stream-keep" source={full} fallback="流式回退" streaming />);
  await view.rerender(<MkxBlock id="stream-keep" source={full} fallback="流式回退" streaming={false} />);
  expect(view.container.querySelector('label input[type="range"]')).toBe(slider);
  expect([slider.value, clockRange.value, outerDetails.open, view.container.textContent?.includes('右栏')]).toEqual([
    '8', '4', true, true,
  ]);

  const other = '<State name="v" initial={3}/><Stack><Slider bind="v" label="新题" min={1} max={10}/>' +
    '<Fold summary="新推导">新内容</Fold></Stack>';
  await view.rerender(<MkxBlock id="stream-keep" source={other} fallback="新回退" streaming={false} />);
  expect(view.container.querySelector<HTMLInputElement>('label input[type="range"]')?.value).toBe('3');
  expect(view.container.querySelector<HTMLDetailsElement>('.mkx-Fold details')?.open).toBe(false);

  await view.rerender(<MkxBlock id="stream-keep" source="<Compare><Card>仅左</Card></Compare>" fallback="终态回退" />);
  expect(view.container.querySelector('.mkx-fallback')?.textContent).toBe('终态回退');
});

it('零属性默认项可直接渲染 PredictGate/State/Slider/Stage/Axes/Formula 且显式 syms 优先', async () => {
  const src = [
    '<State name="v"/><State name="u"/><Derive name="s" expr={3*v}/>',
    '<Stack>',
    '  <Slider bind="v"/><Slider bind="u" min={2} max={8}/>',
    '  <Formula expr="s = 3v = {{s}}"/>',
    '  <PredictGate prompt="先猜变化">揭示结论</PredictGate>',
    '  <Stage><Axes><Curve expr="x*x"/></Axes></Stage>',
    '</Stack>',
  ].join('\n');
  await using view = scoped(await mountComponent(<MkxBlock source={src} fallback="零样板演示" />));
  const [sliderV, sliderU] = [...view.container.querySelectorAll<HTMLInputElement>('input[type="range"]')];
  expect([sliderV?.min, sliderV?.max, sliderV?.step, sliderV?.value]).toEqual(['0', '10', '1', '0']);
  expect(sliderV?.closest('label')?.textContent).toContain('v');
  expect(sliderU?.value).toBe('2');
  expect(view.container.querySelector('.mkx-Formula [data-sym="s"]')).toBeTruthy();
  expect(view.container.querySelector('.mkx-Formula [data-sym="v"]')).toBeTruthy();
  const skip = [...view.container.querySelectorAll('button')].find(b => b.textContent?.trim() === '跳过')!;
  await clickElement(skip);
  expect(view.container.textContent).toContain('揭示结论');
  const svg = view.container.querySelector('svg.mkx-Stage')!;
  expect(svg.getAttribute('viewBox')).toBe('0 0 320 200');
  expect(svg.querySelector('.mkx-axes')).toBeTruthy();
  expect(svg.querySelector('path[d^="M"]')).toBeTruthy();

  const explicit = '<State name="v"/><Derive name="s" expr={3*v}/>' +
    '<Formula expr="s = 3v" syms={{s:"s"}}/>';
  await using expView = scoped(await mountComponent(<MkxBlock source={explicit} fallback="显式联动" />));
  expect(expView.container.querySelector('.mkx-Formula [data-sym="s"]')).toBeTruthy();
  expect(expView.container.querySelector('.mkx-Formula [data-sym="v"]')).toBeNull();
});

it('S1/C2/C3 回归：declaredSlots 收紧清缓存、false→true 不串用旧快照、流式后到 Slider 收敛默认值且拖动不回弹', async () => {
  // S1: tightening declaredSlots during streaming clears lastGoodModelRef and falls back immediately
  const slotsAB: readonly MkxSlot[] = [
    { slotId: 'a', schemaVersion: '1', fields: [{ path: '', kind: 'numeric' }] },
    { slotId: 'b', schemaVersion: '1', fields: [{ path: '', kind: 'numeric' }] },
  ];
  const slotsA: readonly MkxSlot[] = [slotsAB[0]!];
  const twoInputs = '<Stack><InputSlot bindSlot="a" inputKind="numeric"/>' +
    '<InputSlot bindSlot="b" inputKind="numeric"/></Stack>';
  await using s1 = scoped(await mountComponent(
    <MkxBlock mode="prompt" id="s1" source={twoInputs} fallback="槽位降级" declaredSlots={slotsAB} streaming />,
  ));
  expect(s1.container.querySelectorAll('input')).toHaveLength(2);
  await s1.rerender(
    <MkxBlock mode="prompt" id="s1" source={twoInputs} fallback="槽位降级"
      declaredSlots={[slotsAB[1]!, slotsAB[0]!]} streaming />,
  );
  expect(s1.container.querySelectorAll('input')).toHaveLength(2);
  await s1.rerender(
    <MkxBlock mode="prompt" id="s1" source={twoInputs} fallback="槽位降级" declaredSlots={slotsA} streaming />,
  );
  expect(s1.container.querySelector('.mkx-fallback')?.textContent).toBe('槽位降级');
  expect(s1.container.querySelectorAll('input')).toHaveLength(0);

  // C2: false -> true reuse with unrelated source clears cached model and resets Body state
  const doneA = '<State name="v" initial={2}/><Stack><Slider bind="v" label="旧速" min={1} max={10}/>' +
    '<Fold summary="旧折">旧内容</Fold></Stack>';
  await using c2 = scoped(await mountComponent(
    <MkxBlock id="c2-reuse" source={doneA} fallback="新流回退" streaming={false} />,
  ));
  await setInputValue(c2.container.querySelector<HTMLInputElement>('input[type="range"]')!, '8');
  const oldDetails = c2.container.querySelector<HTMLDetailsElement>('.mkx-Fold details')!;
  await act(async () => {
    oldDetails.open = true;
    oldDetails.dispatchEvent(new Event('toggle'));
  });
  await c2.rerender(
    <MkxBlock id="c2-reuse" source="<Compare><Card>残缺</Card></Compare>" fallback="新流回退" streaming />,
  );
  expect(c2.container.querySelector('.mkx-fallback')?.textContent).toBe('新流回退');
  expect(c2.container.textContent).not.toContain('旧内容');
  const newB = '<State name="v" initial={3}/><Stack><Slider bind="v" label="新速" min={1} max={10}/>' +
    '<Fold summary="新折">新内容</Fold></Stack>';
  await c2.rerender(<MkxBlock id="c2-reuse" source={newB} fallback="新流回退" streaming />);
  expect(c2.container.querySelector<HTMLInputElement>('input[type="range"]')?.value).toBe('3');
  expect(c2.container.querySelector<HTMLDetailsElement>('.mkx-Fold details')?.open).toBe(false);

  // C3: streaming State before Slider(min=2,max=8) converges to 2, syncs SymVal, and locks after user drag
  const peerSrc = '<Stack><SymVal id="v" fallback="-"/>/<SymVal id="s" fallback="-"/></Stack>';
  const chunk1 = '<State name="v"/><Derive name="s" expr={3*v}/><Stack><Card>当前 {v}</Card>';
  const chunk2 = chunk1 + '<Slider bind="v" min={2} max={8}/></Stack>';
  const chunk3 = chunk1 + '<Slider bind="v" min={2} max={8}/><Card>补充</Card></Stack>';
  const renderPair = (src: string, streaming: boolean) => (
    <PageDocStateProvider scopeId="c3-scope">
      <MkxBlock scopeId="c3-scope" id="c3-main" source={src} fallback="流式状态" streaming={streaming} />
      <MkxBlock scopeId="c3-scope" id="c3-peer" source={peerSrc} fallback="同步" />
    </PageDocStateProvider>
  );
  await using c3 = scoped(await mountComponent(renderPair(chunk1, true)));
  const peerText = () => c3.container.querySelector('[data-mkx-id="c3-peer"]')?.textContent?.trim();
  expect(peerText()).toBe('0/0');

  await c3.rerender(renderPair(chunk2, true));
  const c3Slider = c3.container.querySelector<HTMLInputElement>('input[type="range"]')!;
  expect([c3Slider.value, peerText()]).toEqual(['2', '2/6']);

  await setInputValue(c3Slider, '6');
  expect([c3Slider.value, peerText()]).toEqual(['6', '6/18']);

  await c3.rerender(renderPair(chunk3, false));
  expect([c3.container.querySelector<HTMLInputElement>('input[type="range"]')?.value, peerText()]).toEqual([
    '6', '6/18',
  ]);

  // C3 shared scope: pre-existing sibling value is never clobbered by a streaming implicit-default State
  const holder = '<State name="v" initial={5}/><Stack><Slider bind="v" min={0} max={10}/></Stack>';
  const renderShared = (src: string, streaming: boolean) => (
    <PageDocStateProvider scopeId="c3-shared">
      <MkxBlock scopeId="c3-shared" id="holder" source={holder} fallback="已有" />
      <MkxBlock scopeId="c3-shared" id="late" source={src} fallback="后到" streaming={streaming} />
    </PageDocStateProvider>
  );
  await using shared = scoped(await mountComponent(renderShared(chunk1, true)));
  await shared.rerender(renderShared(chunk2, false));
  const lateSlider = shared.container.querySelector<HTMLInputElement>('[data-mkx-id="late"] input[type="range"]')!;
  expect(lateSlider.value).toBe('5');
});
