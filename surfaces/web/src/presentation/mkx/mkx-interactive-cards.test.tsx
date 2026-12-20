// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { MkxSlot } from '@mangekyo/contracts/presentation';
import {
  clickElement, mountComponent, pressKey, scoped, setInputValue,
} from '../../__tests__/dom-harness.ts';
import type { MkxAnswer } from './capture.ts';
import { MkxBlock } from './MkxBlock.tsx';

afterEach(() => {
  vi.restoreAllMocks();
});

function ControlledPrompt(props: {
  source: string;
  fallback: string;
  slots: readonly MkxSlot[];
  initial?: Record<string, MkxAnswer>;
  readOnly?: boolean;
  visualMode?: 'rich' | 'simple';
  onChange?: (next: Record<string, MkxAnswer>) => void;
}) {
  const [values, setValues] = useState<Record<string, MkxAnswer>>(props.initial ?? {});
  return (
    <MkxBlock
      mode="prompt"
      source={props.source}
      fallback={props.fallback}
      declaredSlots={props.slots}
      visualMode={props.visualMode}
      readOnly={props.readOnly ?? false}
      slotValues={values}
      onSlotChange={(slotId, _path, value) => {
        setValues(prev => {
          const next = { ...prev, [slotId]: value };
          props.onChange?.(next);
          return next;
        });
      }}
    />
  );
}

const structuredSlots = (slotId: string): readonly MkxSlot[] => [
  { slotId, schemaVersion: '1', fields: [{ path: '', kind: 'structured' }] },
];

function mockRowRects(list: HTMLOListElement) {
  const rows = [...list.querySelectorAll('li')];
  rows.forEach((row, index) => {
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({
      x: 10, y: index * 56, left: 10, right: 350,
      top: index * 56, bottom: index * 56 + 48, width: 340, height: 48,
      toJSON: () => ({}),
    } as DOMRect);
  });
}

async function dispatchPointer(
  target: Element,
  type: string,
  init: Partial<PointerEventInit>,
) {
  await act(async () => {
    const EventCtor = globalThis.PointerEvent ?? MouseEvent;
    target.dispatchEvent(new EventCtor(type, {
      bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, ...init,
    }));
  });
}

it('MAN-384 DrawLayer 公开参照点支持非零原点与偏心键盘定位、吸附和撤销，且不按邻近文字猜绑定', async () => {
  let latest: Record<string, MkxAnswer> = {};
  const source = `<Stack>
    <Card>从已知点 A 出发向下画向量。</Card>
    <Stage viewBox="20 10 300 180" origin={[40, 20]}>
      <Rect x={50} y={20} width={60} height={40} />
      <Point x={80} y={40} label="A" />
      <Point id="p_b" x={190} y={110} />
      <Label at="p_b" text="B" />
      <Point x={122} y={78} />
      <Label x={136} y={82} text="O" />
      <DrawLayer bindSlot="vec" tools="vector" snapGrid="10" />
    </Stage>
  </Stack>`;
  await using view = scoped(await mountComponent(
    <ControlledPrompt
      source={source}
      fallback="从已知点 A 出发向下画向量。"
      slots={structuredSlots('vec')}
      onChange={next => { latest = next; }}
    />,
  ));
  expect(view.container.textContent).toContain('(-20, -10)');
  expect(view.container.textContent).toContain('280');
  const refGroup = view.container.querySelector('[role="group"][aria-label="已知参照点"]')!;
  const refButtons = [...refGroup.querySelectorAll('button')];
  expect(refButtons.map(b => b.textContent?.trim())).toEqual([
    'A (80, 40)', 'B (190, 110)', '参照点 3 (122, 78)',
  ]);
  expect(refButtons[2]!.getAttribute('aria-label')).not.toContain('O');

  await clickElement(refButtons[0]!);
  const xInput = view.container.querySelector<HTMLInputElement>('input[aria-label="x 坐标"]')!;
  const yInput = view.container.querySelector<HTMLInputElement>('input[aria-label="y 坐标"]')!;
  expect([xInput.value, yInput.value]).toEqual(['80', '40']);
  await setInputValue(yInput, '104');
  await pressKey(yInput, 'Enter');
  expect(latest.vec).toEqual({
    kind: 'structured',
    value: { kind: 'vectors', vectors: [{ from: [80, 40], to: [80, 100] }] },
  });
  expect(view.container.querySelector('svg line')).toBeTruthy();

  const undo = [...view.container.querySelectorAll('button')].find(b => b.textContent?.trim() === '撤销上一步')!;
  await clickElement(undo);
  expect(latest.vec).toEqual({ kind: 'structured', value: { kind: 'vectors', vectors: [] } });

  // Pointer draw on SVG hit layer produces identical snapped payload.
  const svg = view.container.querySelector('svg.mkx-Stage')!;
  vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, right: 300, top: 0, bottom: 180, width: 300, height: 180, toJSON: () => ({}),
  } as DOMRect);
  const hit = view.container.querySelector<SVGGElement>('.mkx-draw-hit')!;
  vi.spyOn(hit, 'getScreenCTM').mockReturnValue(null as unknown as DOMMatrix);
  await dispatchPointer(hit, 'pointerdown', { clientX: 100, clientY: 50 });
  await dispatchPointer(hit, 'pointerup', { clientX: 100, clientY: 114 });
  expect(latest.vec).toEqual({
    kind: 'structured',
    value: { kind: 'vectors', vectors: [{ from: [80, 40], to: [80, 100] }] },
  });

  // Simple mode keeps reference points and keyboard-only flow without SVG.
  await using simpleView = scoped(await mountComponent(
    <ControlledPrompt
      source={source}
      fallback="从已知点 A 出发向下画向量。"
      slots={structuredSlots('vec')}
      visualMode="simple"
    />,
  ));
  expect(simpleView.container.querySelector('svg')).toBeNull();
  expect(simpleView.container.querySelector('[aria-label="已知参照点"]')?.textContent).toContain('A (80, 40)');
});

it('MAN-384 无公开参照或隐藏几何时不枚举坐标，兼容防泄题边界', async () => {
  const source = `<Stack>
    <Card>标出木块中心位置。</Card>
    <Stage viewBox="0 0 320 200">
      <Rect x={120} y={80} width={80} height={40} />
      <Point x={160} y={100} visible={0} label="HIDDEN_A" />
      <Point x={150} y={90} opacity={0} label="HIDDEN_B" />
      <Point x={145} y={85} opacity={1/0} label="HIDDEN_INF" />
      <Point x={142} y={82} opacity="0%" label="HIDDEN_PCT" />
      <Point x={140} y={80} r={0} label="HIDDEN_C" />
      <Point x={400} y={300} label="OUT_OF_BOUNDS" />
      <Axes><Point x={60} y={60} label="AXES_NODOM" /></Axes>
      <Axes domainX={[0, 0]} domainY={[0, 10]}><Point x={0} y={5} label="AXES_ZERO" /></Axes>
      <Drag bind="dx"><Point x={130} y={70} label="DRAG_PT" /></Drag>
      <Repeat var="i" count={2}><Point x={20 + i * 10} y={20} /></Repeat>
      <DrawLayer bindSlot="pt" tools="point" />
    </Stage>
  </Stack>`;
  await using view = scoped(await mountComponent(
    <ControlledPrompt source={source} fallback="标出木块中心位置。" slots={structuredSlots('pt')} />,
  ));
  expect(view.container.querySelector('[aria-label="已知参照点"]')).toBeNull();
  expect(view.container.textContent).not.toMatch(/HIDDEN_|OUT_OF_BOUNDS|AXES_|DRAG_PT|160,\s*100/);

  const hiddenStage = `<Stage viewBox="0 0 320 200" opacity={0}>
    <Point x={80} y={40} label="STAGE_HIDDEN" />
    <DrawLayer bindSlot="pt" tools="point" />
  </Stage>`;
  await using hiddenView = scoped(await mountComponent(
    <ControlledPrompt source={hiddenStage} fallback="隐藏画布。" slots={structuredSlots('pt')} />,
  ));
  expect(hiddenView.container.querySelector('[aria-label="已知参照点"]')).toBeNull();
  expect(hiddenView.container.textContent).not.toContain('STAGE_HIDDEN');

  const invalidAxesLabel = `<Stage viewBox="0 0 320 200">
    <Point id="vis" x={40} y={50} />
    <Axes><Label at="vis" text="AXES_LBL_A" /></Axes>
    <Axes domainX={[2, 2]} domainY={[0, 10]}><Label at="vis" text="AXES_LBL_B" /></Axes>
    <DrawLayer bindSlot="pt" tools="point" />
  </Stage>`;
  await using labelView = scoped(await mountComponent(
    <ControlledPrompt source={invalidAxesLabel} fallback="无效坐标轴标签。" slots={structuredSlots('pt')} />,
  ));
  const buttons = [...labelView.container.querySelectorAll('[aria-label="已知参照点"] button')];
  expect(buttons.map(b => b.textContent?.trim())).toEqual(['参照点 1 (40, 50)']);
  expect(labelView.container.textContent).not.toMatch(/AXES_LBL_/);
});

function orderIds(answer: MkxAnswer | undefined): string[] {
  if (answer?.kind !== 'structured' || !Array.isArray(answer.value.ids)) return [];
  return answer.value.ids.filter((id): id is string => typeof id === 'string');
}

it('MAN-395 排序卡支持按钮、键盘与桌面/触屏拖动，失败手势不伪造重排，只读不可改且序号不拆行', async () => {
  let latest: Record<string, MkxAnswer> = {};
  const onChange = vi.fn((next: Record<string, MkxAnswer>) => { latest = next; });
  const items = Array.from({ length: 10 }, (_, i) => `<OrderItem value="s${i + 1}">步骤 ${i + 1}</OrderItem>`).join('');
  const source = `<Stack><Card>按先后排好十个步骤。</Card><OrderList bindSlot="ord">${items}</OrderList></Stack>`;
  await using view = scoped(await mountComponent(
    <ControlledPrompt
      source={source}
      fallback="按先后排好十个步骤。"
      slots={structuredSlots('ord')}
      onChange={onChange}
    />,
  ));
  const list = view.container.querySelector<HTMLOListElement>('ol.mkx-order')!;
  const indices = [...list.querySelectorAll('.mkx-order-index')].map(el => el.textContent);
  expect(indices[9]).toBe('10.');
  expect(list.querySelectorAll('.mkx-order-controls')).toHaveLength(10);

  // Pointer capture begins on pointerdown before 6px threshold and cleans up on pointercancel.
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

  // Out-of-bounds drag cancel on unconfirmed list swallows trailing click and never fakes confirmation.
  await dispatchPointer(pendingBtn, 'pointerdown', { pointerType: 'mouse', pointerId: 10, clientX: 80, clientY: 136 });
  await dispatchPointer(pendingBtn, 'pointermove', { pointerType: 'mouse', pointerId: 10, clientX: 500, clientY: -80 });
  await dispatchPointer(pendingBtn, 'pointerup', { pointerType: 'mouse', pointerId: 10, clientX: 500, clientY: -80 });
  expect(pendingBtn.hasPointerCapture(10)).toBe(false);
  await clickElement(pendingBtn);
  expect(onChange).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain('尚未确认顺序');

  // Confirm initial order via keyboard Space.
  const initialBtn = list.querySelector<HTMLButtonElement>('li:first-child .mkx-order-item')!;
  await pressKey(initialBtn, ' ');
  expect(orderIds(latest.ord).slice(0, 3)).toEqual(['s1', 's2', 's3']);

  // Move 3rd item to 1st via ↑ button clicks, check boundary disabled states.
  const up3 = list.querySelector<HTMLButtonElement>('button[aria-label="上移 步骤 3"]')!;
  await clickElement(up3);
  await clickElement(list.querySelector<HTMLButtonElement>('button[aria-label="上移 步骤 3"]')!);
  expect(orderIds(latest.ord).slice(0, 4)).toEqual(['s3', 's1', 's2', 's4']);
  expect(list.querySelector<HTMLButtonElement>('button[aria-label="上移 步骤 3"]')!.disabled).toBe(true);
  expect(list.querySelector<HTMLButtonElement>('button[aria-label="下移 步骤 10"]')!.disabled).toBe(true);

  // Keyboard ArrowUp at top boundary stays in bounds; ArrowDown moves and retains focus.
  const firstItem = list.querySelector<HTMLButtonElement>('li:first-child .mkx-order-item')!;
  firstItem.focus();
  await pressKey(firstItem, 'ArrowUp');
  expect(orderIds(latest.ord).slice(0, 3)).toEqual(['s3', 's1', 's2']);
  await pressKey(firstItem, 'ArrowDown');
  expect(orderIds(latest.ord).slice(0, 3)).toEqual(['s1', 's3', 's2']);
  expect(document.activeElement?.textContent).toContain('步骤 3');

  // Desktop mouse drag and mobile touch drag reorder cleanly; out-of-bounds/cancel do not fake reorder.
  mockRowRects(list);
  await dispatchPointer(thirdBtn(), 'pointerdown', { pointerType: 'mouse', clientX: 80, clientY: 136 });
  await dispatchPointer(thirdBtn(), 'pointermove', { pointerType: 'mouse', clientX: 80, clientY: 20 });
  await dispatchPointer(thirdBtn(), 'pointerup', { pointerType: 'mouse', clientX: 80, clientY: 20 });
  expect(orderIds(latest.ord).slice(0, 3)).toEqual(['s2', 's1', 's3']);

  mockRowRects(list);
  await dispatchPointer(thirdBtn(), 'pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 80, clientY: 136 });
  await dispatchPointer(thirdBtn(), 'pointermove', { pointerType: 'touch', pointerId: 2, clientX: 80, clientY: 20 });
  await dispatchPointer(thirdBtn(), 'pointerup', { pointerType: 'touch', pointerId: 2, clientX: 80, clientY: 20 });
  expect(orderIds(latest.ord).slice(0, 3)).toEqual(['s3', 's2', 's1']);

  const beforeFailed = orderIds(latest.ord);
  mockRowRects(list);
  await dispatchPointer(thirdBtn(), 'pointerdown', { pointerType: 'mouse', pointerId: 3, clientX: 80, clientY: 136 });
  await dispatchPointer(thirdBtn(), 'pointermove', { pointerType: 'mouse', pointerId: 3, clientX: 500, clientY: -80 });
  await dispatchPointer(thirdBtn(), 'pointerup', { pointerType: 'mouse', pointerId: 3, clientX: 500, clientY: -80 });
  await dispatchPointer(thirdBtn(), 'pointerdown', { pointerType: 'touch', pointerId: 4, clientX: 80, clientY: 136 });
  await dispatchPointer(thirdBtn(), 'pointermove', { pointerType: 'touch', pointerId: 4, clientX: 80, clientY: 20 });
  await dispatchPointer(thirdBtn(), 'pointercancel', { pointerType: 'touch', pointerId: 4, clientX: 80, clientY: 20 });
  expect(orderIds(latest.ord)).toEqual(beforeFailed);

  // Read-only receipt cannot be modified.
  await view.rerender(
    <ControlledPrompt
      source={source}
      fallback="按先后排好十个步骤。"
      slots={structuredSlots('ord')}
      initial={latest}
      readOnly
      onChange={next => { latest = next; }}
    />,
  );
  expect([...view.container.querySelectorAll('ol.mkx-order button')].every(b => (b as HTMLButtonElement).disabled))
    .toBe(true);
});

it('MAN-395 旧条目 lostpointercapture 不取消新条目拖拽且不覆盖 suppressClick', async () => {
  let latest: Record<string, MkxAnswer> = {};
  const source = '<OrderList bindSlot="ord">' +
    '<OrderItem value="s1">步骤 1</OrderItem>' +
    '<OrderItem value="s2">步骤 2</OrderItem>' +
    '<OrderItem value="s3">步骤 3</OrderItem>' +
    '</OrderList>';
  await using view = scoped(await mountComponent(
    <ControlledPrompt
      source={source}
      fallback="排序"
      slots={structuredSlots('ord')}
      onChange={next => { latest = next; }}
    />,
  ));
  const list = view.container.querySelector<HTMLOListElement>('ol.mkx-order')!;
  mockRowRects(list);
  const firstBtn = list.querySelector<HTMLButtonElement>('li:nth-child(1) .mkx-order-item')!;
  const thirdBtn = list.querySelector<HTMLButtonElement>('li:nth-child(3) .mkx-order-item')!;

  // Sync lostpointercapture during prev release must not pollute suppressClick.
  const origRelease = firstBtn.releasePointerCapture.bind(firstBtn);
  const releaseSpy = vi.spyOn(firstBtn, 'releasePointerCapture').mockImplementation(pid => {
    origRelease(pid);
    const EventCtor = globalThis.PointerEvent ?? MouseEvent;
    firstBtn.dispatchEvent(new EventCtor('lostpointercapture', { bubbles: true, pointerId: pid }));
  });
  await dispatchPointer(firstBtn, 'pointerdown', { pointerType: 'mouse', pointerId: 5, clientX: 80, clientY: 20 });
  await dispatchPointer(firstBtn, 'pointermove', { pointerType: 'mouse', pointerId: 5, clientX: 80, clientY: 90 });
  await dispatchPointer(thirdBtn, 'pointerdown', { pointerType: 'mouse', pointerId: 5, clientX: 80, clientY: 136 });
  expect(releaseSpy).toHaveBeenCalledWith(5);
  await dispatchPointer(thirdBtn, 'pointerup', { pointerType: 'mouse', pointerId: 5, clientX: 80, clientY: 136 });
  await clickElement(firstBtn);
  expect(orderIds(latest.ord)).toEqual(['s1', 's2', 's3']);

  // Async lostpointercapture on old item with same pointerId must not cancel new item drag.
  await dispatchPointer(firstBtn, 'pointerdown', { pointerType: 'mouse', pointerId: 6, clientX: 80, clientY: 20 });
  await dispatchPointer(firstBtn, 'pointermove', { pointerType: 'mouse', pointerId: 6, clientX: 80, clientY: 90 });
  await dispatchPointer(thirdBtn, 'pointerdown', { pointerType: 'mouse', pointerId: 6, clientX: 80, clientY: 136 });
  await dispatchPointer(firstBtn, 'lostpointercapture', { pointerType: 'mouse', pointerId: 6 });
  await dispatchPointer(thirdBtn, 'pointermove', { pointerType: 'mouse', pointerId: 6, clientX: 80, clientY: 20 });
  await dispatchPointer(thirdBtn, 'pointerup', { pointerType: 'mouse', pointerId: 6, clientX: 80, clientY: 20 });
  expect(orderIds(latest.ord)).toEqual(['s3', 's1', 's2']);
});

it('MAN-397 富模式可见题干等价时不重复暴露隐藏段落，保留图形标签、控件语义与不完整/精简/失败回退', async () => {
  const stem = '下图中突触前膜在左侧，突触后膜在右侧。神经递质向哪侧传递？';
  const richSource = `<Stack>
    <Card>${stem}</Card>
    <Formula expr="2^3" />
    <Formula visible={0} expr="8" />
    <Stage viewBox="0 0 240 80">
      <Label x={20} y={40} text="突触前膜" />
      <Label x={160} y={40} text="突触后膜" />
    </Stage>
    <ChoiceGroup bindSlot="dir" maxSelect="1" label="传递方向">
      <Choice value="a">由左向右</Choice>
      <Choice value="b">由右向左</Choice>
    </ChoiceGroup>
  </Stack>`;
  const fallbackWithFormula = `${stem} $2^3$`;
  const countMatches = (el: Element, needle: string) => el.textContent?.split(needle).length! - 1;

  // Rich pending + readOnly: stem appears once, no duplicate visually-hidden paragraph, controls & labels preserved.
  for (const readOnly of [false, true]) {
    await using view = scoped(await mountComponent(
      <ControlledPrompt
        source={richSource}
        fallback={fallbackWithFormula}
        slots={structuredSlots('dir')}
        readOnly={readOnly}
      />,
    ));
    expect(view.container.querySelector('.visually-hidden')).toBeNull();
    expect(countMatches(view.container, stem)).toBe(1);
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

  // Simple mode: fallback paragraph is rendered once.
  await using simpleView = scoped(await mountComponent(
    <ControlledPrompt
      source={richSource}
      fallback={fallbackWithFormula}
      slots={structuredSlots('dir')}
      visualMode="simple"
    />,
  ));
  expect(simpleView.container.querySelector('.mkx-fallback')?.textContent).toBe(fallbackWithFormula);
  expect(countMatches(simpleView.container, stem)).toBe(1);

  // Rich mode with incomplete visible stem (extra graphical condition in fallback) keeps visually-hidden description.
  await using extraView = scoped(await mountComponent(
    <ControlledPrompt
      source={richSource}
      fallback={`${stem} 图中突触间隙宽度为 20 nm。`}
      slots={structuredSlots('dir')}
    />,
  ));
  expect(extraView.container.querySelector('.visually-hidden')?.textContent).toContain('20 nm');

  // Bare control without visible Card keeps visually-hidden description; parse failure keeps mkx-fallback.
  const bareChoice = '<ChoiceGroup bindSlot="dir" maxSelect="1">' +
    '<Choice value="a">左</Choice><Choice value="b">右</Choice></ChoiceGroup>';
  await using bareView = scoped(await mountComponent(
    <ControlledPrompt
      source={bareChoice}
      fallback="请选择移动方向。"
      slots={structuredSlots('dir')}
    />,
  ));
  expect(bareView.container.querySelector('.visually-hidden')?.textContent).toBe('请选择移动方向。');

  await using brokenView = scoped(await mountComponent(
    <MkxBlock mode="prompt" source="<Stack><Card>未闭合" fallback="解析失败回退题干" />,
  ));
  expect(brokenView.container.querySelector('.mkx-fallback')?.textContent).toBe('解析失败回退题干');
});
