import { getOrInit, pushMapValue } from './content-guard.ts';
import { fields, list, record } from './parse.ts';

type Point = readonly [number, number];
type Segment = { readonly from: Point; readonly to: Point; readonly style: 'solid' | 'dashed' };
type CircuitVertex = { readonly kind: string; readonly neighbours: ReadonlyMap<number, string> };
type Topology =
  | { readonly kind: 'diagram'; readonly segments: readonly Segment[] }
  | { readonly kind: 'circuit'; readonly vertices: readonly CircuitVertex[] };

function point(value: unknown): Point {
  const [x, y, ...rest] = list(value);
  if (rest.length || typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) throw new Error('线段端点须为两个有限坐标。');
  return [x, y];
}

function segments(value: unknown): readonly Segment[] {
  const rows = list(value);
  if (rows.length > 128) throw new RangeError('线段数量超出上限。');
  return rows.map(raw => {
    const line = record(raw);
    fields(line, 'from', 'to', 'style');
    if (line.style !== 'solid' && line.style !== 'dashed') throw new Error('线型须为实线或虚线。');
    const [from, to] = [point(line.from), point(line.to)];
    if (from[0] === to[0] && from[1] === to[1]) throw new Error('线段端点须不同。');
    return { from, to, style: line.style };
  });
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 120) throw new Error('电路标识无效。');
  return value;
}

function circuitGraph(rawComponents: unknown, rawWires: unknown): readonly CircuitVertex[] {
  const [components, wires] = [list(rawComponents), list(rawWires)];
  if (components.length > 48 || components.length + wires.length > 128) throw new RangeError('电路规模超出上限。');
  const [pins, byComponent] = [[] as { readonly component: number; readonly name: string }[], new Map<string, Map<string, number>>()];
  const vertices = components.map((value, component) => {
    const row = record(value);
    fields(row, 'id', 'type', 'pins');
    const [id, type, names] = [identifier(row.id), identifier(row.type), list(row.pins).map(identifier).sort()];
    if (byComponent.has(id) || !names.length || names.length > 16 || new Set(names).size !== names.length) throw new Error('元件与引脚须有不重复的标识。');
    const byName = new Map<string, number>();
    byComponent.set(id, byName);
    for (const name of names) {
      byName.set(name, pins.length);
      pins.push({ component, name });
    }
    return { kind: JSON.stringify([type, names]), neighbours: new Map<number, string>() };
  });
  const endpoint = (raw: unknown) => {
    const pair = list(raw);
    if (pair.length !== 2) throw new Error('导线端点须包含元件与引脚。');
    const index = byComponent.get(identifier(pair[0]))?.get(identifier(pair[1]));
    if (index === undefined) throw new Error('导线端点引用了未定义的引脚。');
    return index;
  };
  const roots = pins.map((_, i) => i);
  const root = (i: number): number => (roots[i] === i ? i : root(roots[i]!));
  for (const raw of wires) {
    const wire = record(raw);
    fields(wire, 'from', 'to');
    roots[root(endpoint(wire.from))] = root(endpoint(wire.to));
  }
  const nets = new Map<number, Map<number, string[]>>();
  pins.forEach(({ component, name }, index) => pushMapValue(getOrInit(nets, root(index), () => new Map()), component, name));
  for (const net of nets.values()) {
    const [vertex, index] = [{ kind: 'net', neighbours: new Map<number, string>() }, vertices.length];
    for (const [component, names] of net) {
      const label = JSON.stringify(names);
      vertex.neighbours.set(component, label);
      vertices[component]!.neighbours.set(index, label);
    }
    vertices.push(vertex);
  }
  return vertices;
}

function parseTopology(value: unknown): Topology {
  const row = record(value);
  if (row.kind === 'diagram') {
    fields(row, 'kind', 'segments');
    return { kind: 'diagram', segments: segments(row.segments) };
  }
  if (row.kind === 'circuit') {
    fields(row, 'kind', 'components', 'wires');
    return { kind: 'circuit', vertices: circuitGraph(row.components, row.wires) };
  }
  throw new Error('拓扑须为线段图或电路网表。');
}

export function topologyRule(value: unknown) {
  const row = record(value);
  fields(row, 'expected', 'tolerance', 'diagnosticRules');
  const [expected, tolerance] = [parseTopology(row.expected), row.tolerance === undefined ? 0 : row.tolerance];
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 || (expected.kind === 'circuit' && row.tolerance !== undefined)) {
    throw new Error('线段坐标容差无效。');
  }
  return { expected, tolerance };
}

function diagramsMatch(left: readonly Segment[], right: readonly Segment[], tolerance: number): boolean {
  if (left.length !== right.length) return false;
  const near = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tolerance;
  const candidates = left.map(a => right.flatMap((b, index) =>
    a.style === b.style && ((near(a.from, b.from) && near(a.to, b.to)) || (near(a.from, b.to) && near(a.to, b.from))) ? [index] : []));
  const matches = new Map<number, number>();
  const augment = (entry: number, seen: Set<number>): boolean => (candidates[entry] ?? []).some(candidate => {
    if (seen.has(candidate)) return false;
    seen.add(candidate);
    const prior = matches.get(candidate);
    if (prior !== undefined && !augment(prior, seen)) return false;
    matches.set(candidate, entry);
    return true;
  });
  return candidates.every((_, index) => augment(index, new Set()));
}

function circuitsMatch(left: readonly CircuitVertex[], right: readonly CircuitVertex[]): boolean {
  if (left.length !== right.length) return false;
  const labels = new Map<string, number>();
  const labelOf = (sig: string) => getOrInit(labels, sig, () => labels.size);
  let [leftLabels, rightLabels] = [left.map(v => labelOf(v.kind)), right.map(v => labelOf(v.kind))];
  const refine = (graph: readonly CircuitVertex[], previous: readonly number[]) =>
    graph.map((vertex, i) => labelOf(JSON.stringify([previous[i], [...vertex.neighbours].map(([other, pin]) => JSON.stringify([pin, previous[other]])).sort()])));
  for (let colourCount = labels.size;;) {
    labels.clear();
    [leftLabels, rightLabels] = [refine(left, leftLabels), refine(right, rightLabels)];
    if (labels.size === colourCount) break;
    colourCount = labels.size;
  }
  const groups = (colours: readonly number[]) => {
    const byColour = new Map<number, number[]>();
    colours.forEach((colour, i) => pushMapValue(byColour, colour, i));
    return byColour;
  };
  const [leftGroups, rightGroups] = [groups(leftLabels), groups(rightLabels)];
  if ([...leftGroups].some(([colour, group]) => group.length !== rightGroups.get(colour)?.length)) return false;
  const [candidates, mapped, used] = [leftLabels.map(c => rightGroups.get(c) ?? []), new Map<number, number>(), new Set<number>()];
  let attempts = 0;
  const search = (): boolean => {
    if (mapped.size === left.length) return true;
    let [from, mostMapped, best] = [-1, -1, [] as readonly number[]];
    for (const [i, vertex] of left.entries()) {
      if (mapped.has(i)) continue;
      const frontier = [...vertex.neighbours].filter(([other]) => mapped.has(other));
      const options = (candidates[i] ?? []).filter(to => !used.has(to) &&
        frontier.every(([other, pin]) => right[to]?.neighbours.get(mapped.get(other)!) === pin) &&
        [...(right[to]?.neighbours ?? [])].every(([other]) => !used.has(other) || frontier.some(([source]) => mapped.get(source) === other)));
      if (!options.length) return false;
      if (frontier.length > mostMapped || (frontier.length === mostMapped && options.length < best.length)) [from, best, mostMapped] = [i, options, frontier.length];
    }
    return best.some(to => {
      if (++attempts > 100_000) throw new RangeError('电路拓扑等价搜索超出验算预算。');
      mapped.set(from, to);
      used.add(to);
      if (search()) return true;
      mapped.delete(from);
      used.delete(to);
      return false;
    });
  };
  return search();
}

export function matchesTopology({ expected, tolerance }: ReturnType<typeof topologyRule>, answer: unknown): boolean {
  let given: Topology;
  try {
    given = parseTopology(answer);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    if (error instanceof Error) return false;
    throw error;
  }
  return expected.kind === 'diagram' && given.kind === 'diagram'
    ? diagramsMatch(expected.segments, given.segments, tolerance)
    : expected.kind === 'circuit' && given.kind === 'circuit' && circuitsMatch(expected.vertices, given.vertices);
}
