import { useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Button } from '../ui';
import { isRecord, parseStructuredBankAnswerRows } from '../shared/safe-values.ts';
import type { TopologyInput } from './types.ts';

type Point = readonly [number, number];
type LineStyle = 'solid' | 'dashed';
type Segment = { readonly from: Point; readonly to: Point; readonly style: LineStyle };
type Component = { readonly id: string; readonly type: string; readonly pins: readonly string[] };
type Wire = { readonly from: readonly [string, string]; readonly to: readonly [string, string] };
type TopologyValue =
  | { readonly kind: 'diagram'; readonly segments: readonly Segment[] }
  | { readonly kind: 'circuit'; readonly components: readonly Component[]; readonly wires: readonly Wire[] };
type EditorProps = {
  readonly input: TopologyInput;
  readonly label: string;
  readonly interaction: unknown;
  readonly answer: string;
  readonly disabled: boolean;
  readonly onChange: (answer: string) => void;
};

const grid = Array.from({ length: 9 }, (_, index) => (index + 1) * 10);
const toGrid = (value: number): number => Math.min(100, Math.max(0, Math.round(value)));
const unit = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 1;
const caption = ([x, y]: Point) => `(${x}, ${y})`;
const samePoint = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1];

function point(value: unknown): Point | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [x, y] = value;
  return unit(x) && unit(y) ? [x, y] : undefined;
}

function diagramSegments(value: unknown): Segment[] {
  if (!isRecord(value) || value.kind !== 'diagram' || !Array.isArray(value.segments)) return [];
  return value.segments.flatMap((row): Segment[] => {
    if (!isRecord(row)) return [];
    const from = point(row.from), to = point(row.to);
    return from && to && (row.style === 'solid' || row.style === 'dashed') ? [{ from, to, style: row.style }] : [];
  });
}

function template(interaction: unknown, input: TopologyInput) {
  if (!isRecord(interaction) || interaction.kind !== 'diagram_overlay' ||
      interaction.slotId !== input.slotId || interaction.path !== input.path) return undefined;
  return interaction;
}

function Template({ overlay }: { readonly overlay: ReturnType<typeof template> }) {
  const lines = Array.isArray(overlay?.lines) ? overlay.lines : [];
  const labels = Array.isArray(overlay?.labels) ? overlay.labels : [];
  return <>
    <path className="wbv2-topology-grid" d={grid.map(n => `M${n} 0V100 M0 ${n}H100`).join(' ')} />
    {lines.map((row, index) => {
      if (!Array.isArray(row) || row.length !== 4) return null;
      const [x, y, endX, endY] = row;
      return unit(x) && unit(y) && unit(endX) && unit(endY) ? <line key={index} className="wbv2-topology-template"
        x1={x * 100} y1={y * 100} x2={endX * 100} y2={endY * 100} /> : null;
    })}
    {labels.map((row, index) => isRecord(row) && unit(row.x) && unit(row.y) && typeof row.text === 'string'
      ? <text key={index} x={row.x * 100} y={row.y * 100} dy="1em"
          textAnchor={row.x > 0.8 ? 'end' : 'start'}>{row.text}</text> : null)}
  </>;
}

function SegmentEditor({ props, value, save }: {
  readonly props: EditorProps;
  readonly value: unknown;
  readonly save: (value: TopologyValue | null) => void;
}) {
  const { label, interaction, input, disabled } = props;
  const segments = diagramSegments(value);
  const [style, setStyle] = useState<LineStyle>('solid');
  const [start, setStart] = useState<Point>();
  const [cursor, setCursor] = useState<Point>();
  const [editing, setEditing] = useState<number>();
  const locked = disabled || (editing === undefined && segments.length >= 128);

  function pick(next: Point) {
    if (locked) return;
    setCursor(next);
    if (!start) { setStart(next); return; }
    if (samePoint(start, next)) return;
    const segment = { from: start, to: next, style };
    save({ kind: 'diagram', segments: editing === undefined ? [...segments, segment]
      : segments.map((line, index) => index === editing ? segment : line) });
    setStart(undefined);
    setEditing(undefined);
  }

  function click(event: MouseEvent<SVGSVGElement>) {
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    pick([toGrid((event.clientX - left) / width * 100) / 100, toGrid((event.clientY - top) / height * 100) / 100]);
  }

  function keydown(event: KeyboardEvent<SVGSVGElement>) {
    if (event.key === 'Escape') { setStart(undefined); setEditing(undefined); return; }
    if (locked) return;
    const [x, y] = cursor ?? [0.5, 0.5];
    const step = event.shiftKey ? 10 : 1;
    const offsets: Record<string, Point> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0],
      ArrowUp: [0, -step], ArrowDown: [0, step] };
    const offset = Object.hasOwn(offsets, event.key) ? offsets[event.key] : undefined;
    if (offset) {
      event.preventDefault();
      setCursor([toGrid(x * 100 + offset[0]) / 100, toGrid(y * 100 + offset[1]) / 100]);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      pick([x, y]);
    }
  }

  function remove(index: number) {
    const remaining = segments.filter((_, position) => position !== index);
    save(remaining.length ? { kind: 'diagram', segments: remaining } : null);
    setEditing(undefined);
    setStart(undefined);
  }

  return <div className="wbv2-topology" role="group" aria-label={label}>
    <div className="wbv2-topology-tools">
      {(['solid', 'dashed'] as const).map(kind => <Button key={kind} variant={style === kind ? 'tonal' : 'outlined'}
        aria-pressed={style === kind} disabled={disabled} onClick={() => setStyle(kind)}>
        {kind === 'solid' ? '实线' : '虚线'}
      </Button>)}
      {(start || editing !== undefined) && <Button variant="text" disabled={disabled} onClick={() => {
        setStart(undefined); setEditing(undefined);
      }}>取消选点</Button>}
    </div>
    <svg className="wbv2-topology-canvas" viewBox="0 0 100 100" preserveAspectRatio="none"
      role={disabled ? 'img' : 'application'} aria-label="线段作答网格" tabIndex={locked ? undefined : 0}
      onClick={click} onKeyDown={keydown} onFocus={() => setCursor(current => current ?? [0.5, 0.5])}>
      <Template overlay={template(interaction, input)} />
      {segments.map((line, index) => <line key={index} className="wbv2-topology-answer" data-dashed={line.style === 'dashed'}
        data-editing={editing === index} x1={line.from[0] * 100} y1={line.from[1] * 100} x2={line.to[0] * 100} y2={line.to[1] * 100} />)}
      {start && <circle className="wbv2-topology-point" cx={start[0] * 100} cy={start[1] * 100} r="1.1" />}
      {cursor && !disabled && <circle className="wbv2-topology-cursor" cx={cursor[0] * 100} cy={cursor[1] * 100} r="1.4" />}
    </svg>
    {!disabled && <p className="wbv2-board-note" role="status">
      {locked ? '已达到 128 条线段。可编辑或删除已画线段。' : start
        ? `已选起点 ${caption(start)}，请选择终点。` : editing !== undefined
          ? `正在编辑第 ${editing + 1} 条线段，请选择起点。`
          : '依次选择起点和终点。键盘可用方向键移动、回车选点。'}
    </p>}
    {segments.length > 0 && <ol className="wbv2-topology-segments">
      {segments.map((line, index) => <li key={index}>
        <span>{caption(line.from)} → {caption(line.to)} · {line.style === 'solid' ? '实线' : '虚线'}</span>
        {!disabled && <div className="wbv2-topology-tools">
          <Button variant="text" aria-label={`编辑线段 ${index + 1}`} onClick={() => {
            setEditing(index); setStyle(line.style); setStart(undefined);
          }}>编辑</Button>
          <Button variant="text" aria-label={`删除线段 ${index + 1}`} onClick={() => remove(index)}>删除</Button>
        </div>}
      </li>)}
    </ol>}
  </div>;
}

function circuitDraft(value: unknown) {
  if (!isRecord(value) || value.kind !== 'circuit') return { components: '', wires: '' };
  const components = Array.isArray(value.components) ? value.components.flatMap(row =>
    isRecord(row) && typeof row.id === 'string' && typeof row.type === 'string' && Array.isArray(row.pins)
      ? [[row.id, row.type, ...row.pins].join(' ')] : []).join('\n') : '';
  const wires = Array.isArray(value.wires) ? value.wires.flatMap(row =>
    isRecord(row) && Array.isArray(row.from) && Array.isArray(row.to)
      ? [[...row.from, ...row.to].join(' ')] : []).join('\n') : '';
  return { components, wires };
}

function circuitValue(draft: ReturnType<typeof circuitDraft>): TopologyValue | null | string {
  const rows = (text: string) => text.trim().split(/\r?\n/).filter(row => row.trim()).map(row => row.trim().split(/\s+/));
  const components: Component[] = [], wires: Wire[] = [];
  const pinsByComponent = new Map<string, readonly string[]>();
  for (const [id, type, ...pins] of rows(draft.components)) {
    if (!id || !type || !pins.length || pins.length > 16 || new Set(pins).size !== pins.length || pinsByComponent.has(id) ||
        [id, type, ...pins].some(token => token.length > 120)) return '检查元件标识、类型和引脚。每个元件和它的引脚须有唯一标识。';
    components.push({ id, type, pins });
    pinsByComponent.set(id, pins);
  }
  for (const [a, pinA, b, pinB, ...rest] of rows(draft.wires)) {
    if (!a || !pinA || !b || !pinB || rest.length || !pinsByComponent.get(a)?.includes(pinA) ||
        !pinsByComponent.get(b)?.includes(pinB)) return '每条连线须填写两个已定义的元件和引脚。';
    wires.push({ from: [a, pinA], to: [b, pinB] });
  }
  if (components.length > 48 || wires.length > 256) return '最多可填写 48 个元件和 256 条连线。';
  return components.length ? { kind: 'circuit', components, wires } : null;
}

function CircuitEditor({ value, disabled, save }: {
  readonly value: unknown;
  readonly disabled: boolean;
  readonly save: (value: TopologyValue | null) => void;
}) {
  const [draft, setDraft] = useState(() => circuitDraft(value));
  const parsed = circuitValue(draft);
  return <div className="wbv2-topology">
    {(['components', 'wires'] as const).map(key => <label key={key} className="wbv2-bank-slot-label">
      <span>{key === 'components' ? '元件（每行：标识 类型 引脚…）' : '连线（每行：起点元件 引脚 终点元件 引脚）'}</span>
      <textarea rows={3} value={draft[key]} disabled={disabled} spellCheck={false}
        placeholder={key === 'components' ? 'R1 电阻 a b' : 'R1 a R2 b'} onChange={event => {
          const next = { ...draft, [key]: event.currentTarget.value };
          setDraft(next);
          const answer = circuitValue(next);
          save(typeof answer === 'string' ? null : answer);
        }} />
    </label>)}
    {typeof parsed === 'string' && <p className="wbv2-board-note" role="status">{parsed}</p>}
  </div>;
}

export function TopologyAnswerEditor(props: EditorProps) {
  const { input, answer, onChange, disabled } = props;
  const rows = parseStructuredBankAnswerRows(answer, true) ?? [];
  const target = (row: { readonly slotId: string; readonly path: string }) => row.slotId === input.slotId && row.path === input.path;
  const row = rows.find(target);
  const value = row?.value.kind === 'structured' ? row.value.value : undefined;
  function save(next: TopologyValue | null) {
    const kept = rows.filter(row => !target(row));
    if (next) kept.push({ slotId: input.slotId, path: input.path, value: { kind: 'structured', value: next } });
    onChange(kept.length ? JSON.stringify(kept) : '');
  }
  return input.kind === 'diagram' ? <SegmentEditor props={props} value={value} save={save} />
    : <div className="wbv2-topology" role="group" aria-label={props.label}>
      {template(props.interaction, input) && <svg className="wbv2-topology-canvas" viewBox="0 0 100 100"
        preserveAspectRatio="none" role="img" aria-label="电路接线底图">
        <Template overlay={template(props.interaction, input)} />
      </svg>}
      <CircuitEditor value={value} disabled={disabled} save={save} />
    </div>;
}
