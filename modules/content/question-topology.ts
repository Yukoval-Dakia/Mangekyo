import type { JsonObject } from '@mangekyo/kernel';
import type { AnswerSlot } from './assessment-values.ts';
import { topologyEquivalenceEvaluator } from './question-evaluators.ts';

export type QuestionTopologyInput = {
  readonly slotId: string;
  readonly path: string;
  readonly kind: 'diagram' | 'circuit';
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The exercise type and response address are public. Geometry and wiring in the rule are private. */
export function questionTopologyInputs(criteria: readonly unknown[] | undefined, slots: readonly AnswerSlot[]) {
  const inputs = new Map<string, QuestionTopologyInput>();
  for (const criterion of criteria ?? []) {
    if (!isObject(criterion)) continue;
    const { evaluator, parameters } = criterion;
    if (!isObject(evaluator) || evaluator.id !== topologyEquivalenceEvaluator.id || evaluator.version !== topologyEquivalenceEvaluator.version ||
        !Array.isArray(criterion.inputs) || criterion.inputs.length !== 1 || !isObject(parameters) || !isObject(parameters.expected)) continue;
    const kind = parameters.expected.kind;
    const [address] = criterion.inputs;
    if (!isObject(address) || (kind !== 'diagram' && kind !== 'circuit')) continue;
    const { slotId, path } = address;
    if (typeof slotId !== 'string' || typeof path !== 'string' || !slots.some(slot =>
      slot.slotId === slotId && slot.fields.some(field => field.path === path && field.kind === 'structured'))) continue;
    inputs.set(JSON.stringify([slotId, path, kind]), { slotId, path, kind });
  }
  return [...inputs.values()];
}

const normalized = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1;

export function projectTopologyDiagram(view: JsonObject, inputs: readonly QuestionTopologyInput[]) {
  const [target, ...other] = inputs.filter(input =>
    (view.slotId === undefined || view.slotId === input.slotId) && (view.path === undefined || view.path === input.path));
  if (!target || other.length) return undefined;

  const lines = view.lines ?? [];
  const labels = view.labels ?? [];
  if (!Array.isArray(lines) || lines.length > 300 || !Array.isArray(labels) || labels.length > 100) return undefined;
  const geometry: (readonly [number, number, number, number])[] = [];
  for (const row of lines) {
    if (!Array.isArray(row) || row.length !== 4) return undefined;
    const [x, y, endX, endY] = row;
    if (!normalized(x) || !normalized(y) || !normalized(endX) || !normalized(endY)) return undefined;
    geometry.push([x, y, endX, endY]);
  }
  const textLabels: { x: number; y: number; text: string }[] = [];
  for (const label of labels) {
    if (!isObject(label) || !normalized(label.x) || !normalized(label.y) || typeof label.text !== 'string' ||
        !label.text.trim() || label.text.length > 60 || /[\p{Cc}\u2028\u2029]/u.test(label.text)) return undefined;
    textLabels.push({ x: label.x, y: label.y, text: label.text });
  }
  return { kind: 'diagram_overlay' as const, slotId: target.slotId, path: target.path, lines: geometry, labels: textLabels };
}
