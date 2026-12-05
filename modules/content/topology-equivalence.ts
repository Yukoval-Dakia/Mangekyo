import { fields, list, record } from './parse.ts';

type Point = readonly [number, number];
type Segment = { readonly from: Point; readonly to: Point; readonly style: 'solid' | 'dashed' };
type CircuitVertex = { readonly kind: string; readonly neighbours: ReadonlyMap<number, string> };
type Topology =
  | { readonly kind: 'diagram'; readonly segments: readonly Segment[] }
  | { readonly kind: 'circuit'; readonly vertices: readonly CircuitVertex[] };

function point(value: unknown): Point {
  const [x, y, ...rest] = list(value);
  if (rest.length || typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y))
    throw new Error('线段端点须为两个有限坐标。');
  return [x, y];
}

function segments(value: unknown): readonly Segment[] {
  const rows = list(value);
  if (rows.length > 128) throw new Error('线段数量超出上限。');
  return rows.map(raw => {
    const line = record(raw);
    fields(line, 'from', 'to', 'style');
    if (line.style !== 'solid' && line.style !== 'dashed') throw new Error('线型须为实线或虚线。');
    const from = point(line.from), to = point(line.to);
    if (from[0] === to[0] && from[1] === to[1]) throw new Error('线段端点须不同。');
    return { from, to, style: line.style };
  });
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 120) throw new Error('电路标识无效。');
  return value;
}

function circuitGraph(rawComponents: unknown, rawWires: unknown): readonly CircuitVertex[] {
  const components = list(rawComponents), wires = list(rawWires);
  if (components.length > 48 || wires.length > 256) throw new Error('电路规模超出上限。');
  const pins: { readonly component: number; readonly name: string }[] = [];
  const byComponent = new Map<string, Map<string, number>>();
  const vertices = components.map((value, component) => {
    const row = record(value);
    fields(row, 'id', 'type', 'pins');
    const id = identifier(row.id), type = identifier(row.type), names = list(row.pins).map(identifier).sort();
    if (byComponent.has(id) || !names.length || names.length > 16 || new Set(names).size !== names.length)
      throw new Error('元件与引脚须有不重复的标识。');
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
  const root = (start: number): number => {
    let i = start;
    while (roots[i] !== i) i = roots[i]!;
    return i;
  };
  for (const raw of wires) {
    const wire = record(raw);
    fields(wire, 'from', 'to');
    roots[root(endpoint(wire.from))] = root(endpoint(wire.to));
  }

  // Model each connected net as a vertex. Each incident edge keeps all pin names
  // that connect that component to the net, including multiple shorted pins.
  const nets = new Map<number, Map<number, string[]>>();
  pins.forEach(({ component, name }, index) => {
    const representative = root(index);
    let net = nets.get(representative);
    if (!net) nets.set(representative, net = new Map());
    const names = net.get(component);
    if (names) names.push(name);
    else net.set(component, [name]);
  });
  for (const net of nets.values()) {
    const vertex = { kind: 'net', neighbours: new Map<number, string>() };
    const index = vertices.length;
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
    return { kind: row.kind, segments: segments(row.segments) };
  }
  if (row.kind === 'circuit') {
    fields(row, 'kind', 'components', 'wires');
    return { kind: row.kind, vertices: circuitGraph(row.components, row.wires) };
  }
  throw new Error('拓扑须为线段图或电路网表。');
}

export function topologyRule(value: unknown) {
  const row = record(value);
  fields(row, 'expected', 'tolerance');
  const expected = parseTopology(row.expected);
  const tolerance = row.tolerance === undefined ? 0 : row.tolerance;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 ||
      (expected.kind === 'circuit' && row.tolerance !== undefined)) throw new Error('线段坐标容差无效。');
  return { expected, tolerance };
}

function diagramsMatch(left: readonly Segment[], right: readonly Segment[], tolerance: number): boolean {
  if (left.length !== right.length) return false;
  const near = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tolerance;
  const candidates = left.map(a => right.flatMap((b, index) =>
    a.style === b.style && ((near(a.from, b.from) && near(a.to, b.to)) ||
      (near(a.from, b.to) && near(a.to, b.from))) ? [index] : []));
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
  const labelOf = (signature: string) => {
    const seen = labels.get(signature);
    if (seen !== undefined) return seen;
    const next = labels.size;
    labels.set(signature, next);
    return next;
  };
  let leftLabels = left.map(vertex => labelOf(vertex.kind)), rightLabels = right.map(vertex => labelOf(vertex.kind));
  // Refine both graphs against the same signature space. Neighbour colours and
  // pin labels must agree as multisets at each distance from a vertex.
  const refine = (graph: readonly CircuitVertex[], previous: readonly number[]) =>
    graph.map((vertex, i) => labelOf(JSON.stringify([previous[i], [...vertex.neighbours].map(([other, pin]) =>
      JSON.stringify([pin, previous[other]])).sort()])));
  let colourCount = labels.size;
  while (true) {
    labels.clear();
    leftLabels = refine(left, leftLabels);
    rightLabels = refine(right, rightLabels);
    if (labels.size === colourCount) break;
    colourCount = labels.size;
  }
  const groups = (colours: readonly number[]) => {
    const byColour = new Map<number, number[]>();
    colours.forEach((colour, i) => {
      const group = byColour.get(colour);
      if (group) group.push(i);
      else byColour.set(colour, [i]);
    });
    return byColour;
  };
  const leftGroups = groups(leftLabels), rightGroups = groups(rightLabels);
  if ([...leftGroups].some(([colour, group]) => group.length !== rightGroups.get(colour)?.length)) return false;
  const candidates = leftLabels.map(colour => rightGroups.get(colour) ?? []);
  const mapped = new Map<number, number>(), used = new Set<number>();
  let attempts = 0;
  const search = (): boolean => {
    if (mapped.size === left.length) return true;
    let from = -1, best: readonly number[] = [], mostMappedNeighbours = -1;
    for (const [i, vertex] of left.entries()) {
      if (mapped.has(i)) continue;
      const frontier = [...vertex.neighbours].filter(([other]) => mapped.has(other));
      const options = (candidates[i] ?? []).filter(to => !used.has(to) && frontier.every(([other, pin]) => {
        const target = mapped.get(other);
        return target !== undefined && right[to]?.neighbours.get(target) === pin;
      }) && [...(right[to]?.neighbours ?? [])].every(([other]) =>
        !used.has(other) || frontier.some(([source]) => mapped.get(source) === other)));
      if (!options.length) return false;
      if (frontier.length > mostMappedNeighbours || (frontier.length === mostMappedNeighbours && options.length < best.length)) {
        from = i;
        best = options;
        mostMappedNeighbours = frontier.length;
      }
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

export function matchesTopology(rule: ReturnType<typeof topologyRule>, answer: unknown): boolean {
  let given: Topology;
  try {
    given = parseTopology(answer);
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
  const { expected, tolerance } = rule;
  if (expected.kind === 'diagram' && given.kind === 'diagram')
    return diagramsMatch(expected.segments, given.segments, tolerance);
  return expected.kind === 'circuit' && given.kind === 'circuit' && circuitsMatch(expected.vertices, given.vertices);
}
