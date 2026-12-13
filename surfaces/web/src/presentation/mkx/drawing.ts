import { isRecord } from '../../shared/safe-values.ts';
import { numeric, raw, type NodeProps } from './bindings.ts';

export type Point = [number, number];
type Pin = [string, string];
type Edge = { from: Point; to: Point; style: 'solid' | 'dashed' };
type Terminal = { point: Point; pin: Pin; type: string };
export type Tool = 'point' | 'vector' | 'segment' | 'dashed' | 'wire' | 'polygon';
export const labels = { point: '点', vector: '矢量', segment: '线段', dashed: '虚线', wire: '连线', polygon: '多边形' };

export const family = (tool: Tool) => {
  if (tool === 'wire') return 'circuit';
  if (tool === 'vector') return 'vectors';
  return tool === 'point' ? 'points' : 'diagram';
};

function point(value: unknown): Point | undefined {
  if (Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)) return [value[0], value[1]];
  if (isRecord(value) && typeof value.x === 'number' && typeof value.y === 'number') return [value.x, value.y];
  return;
}

// A labelled Stage circle can identify a terminal as id="part.pin" label="type".
// Unlabelled drawings use one single-pin node per distinct coordinate.
export function terminals({ node, scene }: NodeProps): Terminal[] {
  return node.children.flatMap((child): Terminal[] => {
    if (child.kind !== 'element' || child.tag !== 'Circle') return [];
    const { id, label, cx, cy } = child.attrs;
    const match = /^(.{1,120})\.([^.]{1,120})$/.exec(raw(id));
    if (!match) return [];
    const point: Point = [numeric(cx, scene.vars), numeric(cy, scene.vars)];
    return [{ point, pin: [match[1]!, match[2]!], type: raw(label) || 'node' }];
  });
}

function location(value: unknown, ports: Terminal[]) {
  if (!Array.isArray(value)) return;
  const found = ports.find(({ pin }) => pin[0] === value[0] && pin[1] === value[1]);
  if (found) return found.point;
  if (typeof value[0] === 'string' && value[1] === 'p') return point(value[0].split(',').map(Number));
  return;
}

export function readDrawing(data: Record<string, unknown>, ports: Terminal[]) {
  const points = Array.isArray(data.points) ? data.points.flatMap(p => {
    const xy = point(p);
    return xy ? [xy] : [];
  }) : [];
  const rows = data.segments ?? data.vectors ?? data.wires;
  const edges = Array.isArray(rows) ? rows.flatMap((line): Edge[] => {
    if (!isRecord(line)) return [];
    const end = (p: unknown) => data.kind === 'circuit' ? location(p, ports) : point(p);
    const from = end(line.from);
    const to = end(line.to);
    return from && to ? [{ from, to, style: line.style === 'dashed' ? 'dashed' : 'solid' }] : [];
  }) : [];
  return { edges, points };
}

export function circuit(edges: Edge[], ports: Terminal[]) {
  const components = new Map<string, { id: string; type: string; pins: string[] }>();
  function register([id, name]: Pin, type: string) {
    const entry = components.get(id) ?? { id, type, pins: [] as string[] };
    if (!entry.pins.includes(name)) entry.pins.push(name);
    components.set(id, entry);
  }
  for (const port of ports) register(port.pin, port.type);
  function endpoint(p: Point): Pin {
    const match = ports.find(port => String(port.point) === String(p));
    if (match) return match.pin;
    const pin: Pin = [String(p), 'p'];
    register(pin, 'node');
    return pin;
  }
  const wires = edges.map(edge => ({ from: endpoint(edge.from), to: endpoint(edge.to) }));
  if (components.size > 48 || components.size + wires.length > 128 || [...components.values()].some(c => c.pins.length > 16)) return;
  return { kind: 'circuit', components: [...components.values()], wires };
}
