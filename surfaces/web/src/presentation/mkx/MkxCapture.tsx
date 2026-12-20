import {
  useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode,
} from 'react';
import type { MkxElement } from '@mangekyo/contracts/presentation';
import { mapDollarMath } from '@mangekyo/presentation-runtime/mkx';
import MathText, { renderMathRuns } from '../../math-text.tsx';
import { isRecord, readStringList } from '../../shared/safe-values.ts';
import { raw, sliderSettings, text, type NodeProps, type Values } from './bindings.ts';
import { caption, type Binding } from './capture.ts';

type Props = NodeProps & {
  target: Binding;
  plain: (item: MkxElement) => string;
  render: (item: MkxElement) => ReactNode;
};
type Item = { id: string; side: string; body: ReactNode; text: string };
type ListProps = { items: Item[]; target: Binding; node: MkxElement };

export function navigate(event: KeyboardEvent<HTMLElement>, select = false) {
  const { key, target, currentTarget } = event;
  if (!(target instanceof HTMLButtonElement) || target.disabled || event.defaultPrevented || event.altKey) return;
  if (key === 'Enter' || key === ' ') {
    event.preventDefault();
    target.click();
    return;
  }
  const step = ['ArrowDown', 'ArrowRight'].includes(key) ? 1 : ['ArrowUp', 'ArrowLeft'].includes(key) ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  const buttons = [...currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  const next = buttons[(buttons.indexOf(target) + step + buttons.length) % buttons.length];
  next?.focus();
  if (select) next?.click();
}

function Choices({ items, node, target }: ListProps) {
  const min = Number(raw(node.attrs.minSelect) || 0);
  const max = Number(raw(node.attrs.maxSelect) || items.length);
  const single = max === 1;
  const ids = readStringList(target.data.ids);
  function choose(id: string) {
    const exact = min >= max;
    if (!single && !exact && (ids.includes(id) ? ids.length <= min : ids.length >= max)) return;
    const next = single
      ? [id]
      : ids.includes(id)
        ? ids.filter(x => x !== id)
        : ids.length >= max
          ? [...ids.slice(1), id]
          : [...ids, id];
    target.structured({ kind: 'selection', ids: next });
  }
  return <div className="mkx-options" role={single ? 'radiogroup' : 'group'} aria-label={target.label}
    data-layout={raw(node.attrs.layout)} onKeyDown={e => navigate(e, single)}>
    {items.map(({ id, body }, i) => {
      const active = ids.includes(id);
      return <button type="button" key={id} disabled={target.disabled} onClick={() => choose(id)}
        {...(single ? { role: 'radio', 'aria-checked': active, tabIndex: active || (!ids.length && !i) ? 0 : -1 }
          : { 'aria-pressed': active })}>{body}</button>;
    })}
    {!single && <small role="status">已选 {ids.length} 项，{min ? '至少 ' + min + ' 项，' : ''}最多 {max} 项</small>}
  </div>;
}

type OrderDrag = {
  pointerId: number;
  id: string;
  from: number;
  startX: number;
  startY: number;
  active: boolean;
  over: number | null;
};

function findDropIndex(list: HTMLOListElement | null, clientX: number, clientY: number): number | null {
  if (!list) return null;
  const rows = [...list.children].filter((el): el is HTMLLIElement => el instanceof HTMLLIElement);
  if (!rows.length) return null;
  const rects = rows.map(row => row.getBoundingClientRect());
  if (rects.every(r => r.height <= 0 && r.width <= 0)) return null;
  const left = Math.min(...rects.map(r => r.left)) - 48;
  const right = Math.max(...rects.map(r => r.right)) + 48;
  const top = Math.min(...rects.map(r => r.top)) - 32;
  const bottom = Math.max(...rects.map(r => r.bottom)) + 32;
  if (clientX < left || clientX > right || clientY < top || clientY > bottom) return null;
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]!;
    if (clientY >= r.top && clientY <= r.bottom) return i;
    const dist = Math.abs(clientY - (r.top + r.height / 2));
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best;
}

function Order({ items, target }: ListProps) {
  const saved = readStringList(target.data.ids, true);
  const byId = new Map(items.map(item => [item.id, item]));
  const ids = [...new Set([...saved, ...byId.keys()])].filter(id => byId.has(id));
  const listRef = useRef<HTMLOListElement | null>(null);
  const dragRef = useRef<OrderDrag | null>(null);
  const suppressClick = useRef<string | null>(null);
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocus = useRef<string | null>(null);
  const [dragging, setDragging] = useState<{ from: number; over: number | null } | null>(null);
  const orderKey = ids.join('\0');
  useLayoutEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    pendingFocus.current = null;
    itemRefs.current.get(id)?.focus();
  }, [orderKey]);
  function moveTo(from: number, to: number) {
    if (target.disabled || from < 0 || from >= ids.length || to < 0 || to >= ids.length) return;
    const next = [...ids];
    next.splice(to, 0, ...next.splice(from, 1));
    target.structured({ kind: 'order', ids: next });
  }
  function move(index: number, delta: number, keepFocusId?: string) {
    suppressClick.current = null;
    const to = index + delta;
    if (target.disabled || to < 0 || to >= ids.length) return;
    if (keepFocusId) pendingFocus.current = keepFocusId;
    moveTo(index, to);
  }
  function releaseCapture(el: HTMLButtonElement, pointerId: number) {
    try {
      if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture?.(pointerId);
    } catch { /* synthetic pointer */ }
  }
  function startDrag(e: PointerEvent<HTMLButtonElement>, index: number, id: string) {
    if (target.disabled || !e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const prev = dragRef.current;
    const prevEl = prev ? itemRefs.current.get(prev.id) : undefined;
    dragRef.current = {
      pointerId: e.pointerId, id, from: index, startX: e.clientX, startY: e.clientY, active: false, over: index,
    };
    suppressClick.current = null;
    setDragging(null);
    if (prev && prevEl && (prevEl !== e.currentTarget || prev.pointerId !== e.pointerId)) {
      releaseCapture(prevEl, prev.pointerId);
    }
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ }
  }
  function moveDrag(e: PointerEvent<HTMLButtonElement>) {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    if (target.disabled) { cancelDrag(e); return; }
    if (!state.active) {
      if (Math.hypot(e.clientX - state.startX, e.clientY - state.startY) < 6) return;
      state.active = true;
    }
    const over = findDropIndex(listRef.current, e.clientX, e.clientY);
    state.over = over;
    setDragging(prev => prev?.from === state.from && prev.over === over ? prev : { from: state.from, over });
  }
  function endDrag(e: PointerEvent<HTMLButtonElement>) {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(null);
    releaseCapture(e.currentTarget, e.pointerId);
    if (!state.active) return;
    suppressClick.current = state.id;
    const drop = findDropIndex(listRef.current, e.clientX, e.clientY);
    if (drop !== null && drop !== state.from) moveTo(state.from, drop);
  }
  function cancelDrag(e: PointerEvent<HTMLButtonElement>, id?: string) {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId || (id !== undefined && state.id !== id)) return;
    dragRef.current = null;
    setDragging(null);
    releaseCapture(e.currentTarget, e.pointerId);
    if (state.active) suppressClick.current = state.id;
  }
  function blurDrag(e: FocusEvent<HTMLButtonElement>, id: string) {
    const state = dragRef.current;
    if (!state || state.id !== id) return;
    dragRef.current = null;
    setDragging(null);
    releaseCapture(e.currentTarget, state.pointerId);
    if (state.active) suppressClick.current = state.id;
  }
  return <div className="mkx-node" role="group" aria-label={target.label} onKeyDown={navigate}>
    <small>可点按 ↑ / ↓ 按钮、拖动条目或用方向键调整顺序；点按条目、按空格或回车确认当前顺序。</small>
    <ol ref={listRef} aria-live="polite" className="mkx-order">
      {ids.map((id, i) => {
        const { body, text } = byId.get(id)!;
        const isDragging = dragging?.from === i;
        const isTarget = dragging !== null && dragging.over === i && dragging.from !== i;
        return <li key={id} data-dragging={isDragging ? 'true' : undefined}
          data-drop-target={isTarget ? 'true' : undefined}>
          <button type="button" className="mkx-order-item" disabled={target.disabled}
            ref={el => { if (el) itemRefs.current.set(id, el); else itemRefs.current.delete(id); }}
            onPointerDown={e => startDrag(e, i, id)} onPointerMove={moveDrag} onPointerUp={endDrag}
            onPointerCancel={e => cancelDrag(e, id)} onLostPointerCapture={e => cancelDrag(e, id)}
            onBlur={e => blurDrag(e, id)}
            onClick={() => {
              if (suppressClick.current !== null) {
                const suppressed = suppressClick.current === id;
                suppressClick.current = null;
                if (suppressed) return;
              }
              move(i, 0);
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') { suppressClick.current = null; return; }
              if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
              e.preventDefault();
              move(i, e.key === 'ArrowUp' ? -1 : 1, id);
            }}>
            <span className="mkx-order-index">{i + 1}.</span>{' '}
            <span className="mkx-order-body">{body}</span>
          </button>
          <span className="mkx-order-controls">
            <button type="button" disabled={target.disabled || !i} aria-label={'上移 ' + text}
              onClick={() => move(i, -1)}>↑</button>
            <button type="button" disabled={target.disabled || i === ids.length - 1}
              aria-label={'下移 ' + text} onClick={() => move(i, 1)}>↓</button>
          </span>
        </li>;
      })}
    </ol>
    <small role="status">{saved.length ? '顺序已记录' : '尚未确认顺序'}</small>
  </div>;
}

function Matches({ items, target, node }: ListProps) {
  const [picked, pick] = useState<string>();
  const group = node.attrs.mode === 'group';
  const { pairs, groups } = target.data;
  const byId = new Map(items.map(item => [item.id, item]));
  const links = new Map<string, string>();
  if (group && isRecord(groups)) {
    for (const [bucket, members] of Object.entries(groups)) for (const id of readStringList(members)) links.set(id, bucket);
  } else if (Array.isArray(pairs)) {
    for (const pair of pairs) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') links.set(pair[0], pair[1]);
    }
  }
  function save() {
    pick(undefined);
    if (!group) return target.structured({ kind: 'pairs', pairs: [...links] });
    const buckets: Record<string, string[]> = Object.create(null);
    for (const [id, bucket] of links) (buckets[bucket] ??= []).push(id);
    target.structured({ kind: 'groups', groups: buckets });
  }
  function connect(id: string) {
    if (!picked) return;
    if (!group) for (const [left, right] of links) if (right === id) links.delete(left);
    links.set(picked, id);
    save();
  }
  return <div role="group" className="mkx-node" aria-label={target.label} onKeyDown={navigate}>
    <small>{group ? '先选择项目，再选择分组。' : '先选择左项，再选择右项。'}</small>
    <div className="mkx-choices">
      {items.filter(item => group ? item.side !== 'bucket' : item.side === 'left').map(({ id, body }) =>
        <button key={id} type="button" aria-pressed={picked === id} disabled={target.disabled}
          onClick={() => pick(id === picked ? undefined : id)}>{body}</button>)}
    </div>
    <div className="mkx-choices">
      {items.filter(item => item.side === (group ? 'bucket' : 'right')).map(({ id, body }) =>
        <button key={id} type="button" disabled={target.disabled || !picked} onClick={() => connect(id)}>{body}</button>)}
    </div>
    <div aria-live="polite">
      {[...links].map(([from, to], i) => <div className="mkx-choices" key={from}>
        {byId.get(from)?.body} → {byId.get(to)?.body}
        <button type="button" disabled={target.disabled} aria-label={'撤销 ' + (byId.get(from)?.text ?? ordinal(i))}
          onClick={() => { links.delete(from); save(); }}>撤销</button>
      </div>)}
    </div>
  </div>;
}

function validSliderValue(value: number, min: number, max: number, step: number) {
  if (!Number.isFinite(value) || value < min || value > max) return false;
  const steps = Math.round((value - min) / step);
  return Math.abs(value - (min + steps * step)) <= 1e-9 * Math.max(1, Math.abs(min), Math.abs(max), step);
}

export function CaptureInput({ node, target, vars, simple, limits }: {
  node: MkxElement; target: Binding; vars: Values; simple: boolean; limits?: [number, number] | undefined;
}) {
  const { inputKind, unit, placeholder } = node.attrs;
  const isSlider = node.tag === 'Slider';
  const number = inputKind === 'numeric' || isSlider;
  const unitText = text(unit, vars);
  const { label } = target;
  const { min: lo, max: hi, step, empty } = isSlider ? sliderSettings(node, vars, limits) : {};
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = isSlider && !target.disabled && !empty && draft !== null;
  const common = {
    value: invalid ? draft : target.value,
    disabled: target.disabled || empty,
    placeholder: raw(placeholder),
    'aria-label': label,
  };
  const changeText = (value: string) => target.change({ kind: 'text', value });
  return <div className="mkx-node">
    <label>{renderMathRuns(label, simple)} {renderMathRuns(unitText, simple)}
      {inputKind === 'code'
        ? <textarea {...common} spellCheck={false} rows={5} onChange={e => changeText(e.currentTarget.value)} />
        : number
          ? <input {...common} inputMode="decimal" type="number" min={lo} max={hi} step={step ?? 'any'}
            aria-invalid={invalid || undefined} onChange={e => {
              const { valueAsNumber, value } = e.currentTarget;
              if (empty) return;
              if (isSlider) {
                if (value === '') {
                  setDraft(null);
                  target.change({ kind: 'numeric', value: '', unit: unitText || null });
                  return;
                }
                if (!validSliderValue(valueAsNumber, lo!, hi!, step!)) {
                  setDraft(value);
                  return;
                }
                setDraft(null);
                target.change({ kind: 'numeric', value: valueAsNumber, unit: unitText || null });
                return;
              }
              // Keep significant zeroes and exponents for criteria that check written precision.
              const parsed = String(valueAsNumber) === value ? valueAsNumber : value;
              target.change({ kind: 'numeric', value: Number.isFinite(valueAsNumber) ? parsed : '', unit: unitText || null });
            }} />
          : <input {...common} type="text" onChange={e => changeText(e.currentTarget.value)} />}
    </label>
    {invalid && <small role="status">请输入 {lo} 到 {hi} 之间、步长为 {step} 的数值。</small>}
    {inputKind === 'expr' && !simple && target.value && <div className="mkx-Formula" aria-live="polite">
      <MathText text={'$' + target.value.replace(/\$/g, '\\textdollar{}') + '$'} />
    </div>}
  </div>;
}

function ordinal(index: number) {
  return `第 ${index + 1} 项`;
}

function itemText(value: string) {
  const clean = mapDollarMath(value, part => part, span => span.replace(/^\$+|\$+$/g, ''))
    .join('').replace(/\\(?:text|mathrm)\{([^{}]*)\}/g, '$1').replace(/\s+/g, ' ').trim();
  return [...clean].slice(0, 24).join('');
}

export function MkxCapture({ node, scene, target, plain, render }: Props) {
  if (node.tag === 'InputSlot') return <CaptureInput node={node} target={target} vars={scene.vars} simple={!!scene.simple} />;
  const items: Item[] = [];
  for (const item of node.children) {
    if (item.kind !== 'element') continue;
    const id = raw(item.attrs.value ?? item.attrs.id);
    const content = plain(item).trim();
    const fallback = ordinal(items.length);
    const label = scene.capture?.choiceLabels?.get(id) ?? (content || caption(item, scene.vars) || fallback);
    const body = scene.simple ? label : <>
      {render(item)}
      {!content && renderMathRuns(label)}
    </>;
    items.push({ id, body, side: raw(item.attrs.side), text: itemText(label) || fallback });
  }
  const props = { items, node, target };
  if (node.tag === 'ChoiceGroup') return <Choices {...props} />;
  if (node.tag === 'OrderList') return <Order {...props} />;
  return <Matches {...props} />;
}
