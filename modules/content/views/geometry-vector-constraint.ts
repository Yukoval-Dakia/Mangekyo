import type { AnswerSlot, AssessmentAnswerValue, AssessmentCriterion } from './assessment.ts';
import { boundedList, criterionEvaluator, nonNegative, requireInputKinds, scored, structured } from './composable-grading.ts';
import { choice, fields, finiteNumber, intInRange, record } from './parse.ts';

export const geometryVectorConstraintEvaluator = { id: 'geometry-vector-constraint', version: '1' } as const;

const maximumObjects = 128;
type Point = { x: number; y: number };
type Segment = { from: Point; to: Point };
const coordinate = (value: unknown) => {
  const number = finiteNumber(value, '坐标');
  if (Math.abs(number) > 1e100) throw new Error('坐标超出验算范围。');
  return number;
};
function point(raw: unknown): Point {
  if (Array.isArray(raw) && raw.length === 2) return { x: coordinate(raw[0]), y: coordinate(raw[1]) };
  const { x, y } = record(raw);
  return { x: coordinate(x), y: coordinate(y) };
}
function segment(raw: unknown): Segment {
  const { from, to } = record(raw);
  return { from: point(from), to: point(to) };
}
const subtract = (a: Point, b: Point) => ({ x: a.x - b.x, y: a.y - b.y });
const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y;
const cross = (a: Point, b: Point) => a.x * b.y - a.y * b.x;
const length = ({ x, y }: Point) => Math.hypot(x, y);
const distance = (a: Point, b: Point) => length(subtract(a, b));
const direction = ({ from, to }: Segment) => subtract(to, from);
function unit(v: Point): Point {
  const size = length(v);
  if (!size) throw new Error('方向向量不能为零。');
  return { x: v.x / size, y: v.y / size };
}
const angle = (a: Point, b: Point) => Math.atan2(Math.abs(cross(a, b)), dot(a, b)) * 180 / Math.PI;
function lineDistance(p: Point, line: Segment, finite: boolean) {
  const axis = unit(direction(line));
  const relative = subtract(p, line.from);
  if (!finite) return Math.abs(cross(relative, axis));
  const along = dot(relative, axis);
  if (along < 0) return length(relative);
  if (along > distance(line.from, line.to)) return distance(p, line.to);
  return Math.abs(cross(relative, axis));
}
function inPolygon(p: Point, vertices: readonly Point[], tolerance: number) {
  let inside = false;
  for (const [i, from] of vertices.entries()) {
    const to = vertices[(i + 1) % vertices.length]!;
    if (lineDistance(p, { from, to }, true) <= tolerance) return true;
    if ((from.y > p.y) !== (to.y > p.y) && p.x < from.x + (to.x - from.x) * (p.y - from.y) / (to.y - from.y)) {
      inside = !inside;
    }
  }
  return inside;
}

function readDiagram(answers: readonly AssessmentAnswerValue[]) {
  const points: Point[] = [];
  const segments: Segment[] = [];
  for (const answer of answers) {
    const payload = structured(answer);
    if (!payload) throw new Error('图形作答须为对象。');
    const { kind } = payload;
    const entries = kind === 'point' ? [payload] : kind === 'points' ? payload.points : kind === 'vectors' ? payload.vectors
      : kind === 'diagram' ? payload.segments : undefined;
    if (!Array.isArray(entries) || entries.length + points.length + segments.length > maximumObjects) {
      throw new Error('图形类型无效或超出对象预算。');
    }
    if (kind === 'point' || kind === 'points') points.push(...entries.map(point));
    else segments.push(...entries.map(segment));
  }
  return { points, segments };
}

type Diagram = ReturnType<typeof readDiagram>;
const index = (value: unknown) => intInRange(value, 0, maximumObjects - 1, '图形索引');
function angleTolerance(value: unknown) {
  const tolerance = nonNegative(value, '角度容差');
  if (tolerance > 180) throw new Error('角度容差不能超过 180 度。');
  return tolerance;
}

function pointCheck(rule: Record<string, unknown>, polygonBudget: { count: number }) {
  const i = index(rule.index);
  const tolerance = nonNegative(rule.tolerance ?? 0, '距离容差');
  if (rule.kind === 'point-distance') {
    fields(rule, 'kind', 'index', 'target', 'tolerance');
    const target = point(rule.target);
    return ({ points }: Diagram) => !!points[i] && distance(points[i], target) <= tolerance;
  }
  if (rule.kind === 'on-line') {
    fields(rule, 'kind', 'index', 'line', 'segment', 'tolerance');
    const line = segment(rule.line);
    unit(direction(line));
    if (rule.segment !== undefined && typeof rule.segment !== 'boolean') throw new Error('线段模式无效。');
    return ({ points }: Diagram) => !!points[i] && lineDistance(points[i], line, rule.segment === true) <= tolerance;
  }
  fields(rule, 'kind', 'index', 'vertices', 'tolerance');
  const vertices = boundedList(rule.vertices, maximumObjects, '多边形顶点').map(point);
  polygonBudget.count += vertices.length;
  const duplicateEdge = vertices.some((p, j) => distance(p, vertices[(j + 1) % vertices.length]!) === 0);
  if (polygonBudget.count > maximumObjects || vertices.length < 3 || duplicateEdge) throw new Error('多边形无效或超出预算。');
  return ({ points }: Diagram) => !!points[i] && inPolygon(points[i], vertices, tolerance);
}

function vectorCheck(rule: Record<string, unknown>) {
  fields(rule, 'kind', 'index', 'target', 'originTolerance', 'angleToleranceDeg', 'lengthRatio', 'relation');
  const target = segment(rule.target);
  const axis = unit(direction(target));
  const i = index(rule.index);
  const originTolerance = nonNegative(rule.originTolerance ?? 0, '起点容差');
  const tolerance = angleTolerance(rule.angleToleranceDeg ?? 0);
  const relation = choice(rule.relation ?? 'directed', ['directed', 'parallel', 'perpendicular'] as const, '向量方向');
  const ratio = rule.lengthRatio === undefined ? undefined : record(rule.lengthRatio);
  const min = ratio ? nonNegative(ratio.min, '模长比下界') : 0;
  const max = ratio ? nonNegative(ratio.max, '模长比上界') : Infinity;
  if (min > max) throw new Error('模长比范围无效。');
  return ({ segments }: Diagram) => {
    const actual = segments[i];
    if (!actual || distance(actual.from, target.from) > originTolerance) return false;
    const vector = direction(actual);
    const size = length(vector);
    if (!size) return false;
    const degrees = angle(unit(vector), axis);
    const deviation = relation === 'parallel' ? Math.min(degrees, 180 - degrees)
      : relation === 'perpendicular' ? Math.abs(degrees - 90) : degrees;
    const lengthRatio = size / length(direction(target));
    return deviation <= tolerance && lengthRatio >= min && lengthRatio <= max;
  };
}

function reflectionCheck(rule: Record<string, unknown>) {
  fields(rule, 'kind', 'incoming', 'outgoing', 'surface', 'pointTolerance', 'angleToleranceDeg');
  const incoming = index(rule.incoming);
  const outgoing = index(rule.outgoing);
  if (incoming === outgoing) throw new Error('光路须有两条不同射线。');
  const surface = segment(rule.surface);
  const axis = unit(direction(surface));
  const normal = { x: -axis.y, y: axis.x };
  const originTolerance = nonNegative(rule.pointTolerance ?? 0, '反射点容差');
  const tolerance = angleTolerance(rule.angleToleranceDeg ?? 0);
  return ({ segments }: Diagram) => {
    const [a, b] = [segments[incoming], segments[outgoing]];
    if (!a || !b || distance(a.to, b.from) > originTolerance || lineDistance(a.to, surface, true) > originTolerance) return false;
    if (!length(direction(a)) || !length(direction(b))) return false;
    const incident = unit(direction(a));
    const reflected = unit(direction(b));
    const normalComponent = dot(incident, normal);
    const expected = { x: incident.x - 2 * normalComponent * normal.x, y: incident.y - 2 * normalComponent * normal.y };
    return normalComponent * dot(reflected, normal) < 0 && angle(expected, reflected) <= tolerance;
  };
}

function readRule(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  requireInputKinds(criterion, slots, criterion.inputs.map(() => 'structured'));
  const params = record(criterion.parameters);
  fields(params, 'constraints', 'diagnosticRules');
  const polygonBudget = { count: 0 };
  const checks = boundedList(params.constraints, maximumObjects, '几何约束').map(entry => {
    const rule = record(entry);
    switch (rule.kind) {
      case 'point-distance': case 'on-line': case 'in-polygon': return pointCheck(rule, polygonBudget);
      case 'vector': return vectorCheck(rule);
      case 'reflection': return reflectionCheck(rule);
      default: throw new Error('未知几何约束。');
    }
  });
  return (answers: readonly AssessmentAnswerValue[]) => {
    const diagram = readDiagram(answers);
    return scored(checks.filter(check => check(diagram)).length / checks.length);
  };
}

export const { validate: validateGeometryVectorConstraint, evaluate: evaluateGeometryVectorConstraint } =
  criterionEvaluator(geometryVectorConstraintEvaluator, readRule);
