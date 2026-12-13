import type { AssessmentAnswerValue } from './assessment.ts';

const encoder = new TextEncoder();
const slotBytes = 8 * 1024;
const itemBytes = 16 * 1024;

export function boundedDiagnosticRules(value: unknown): readonly unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) throw new Error('每条标准最多支持 8 条错因规则。');
  return value;
}

/** Count canonical JSON bytes without recursively walking an unbounded submitted tree. */
export function fitsAssessmentAnswerBudget(answers: readonly { slotId: string; value: AssessmentAnswerValue }[]): boolean {
  const slots = new Map<string, number>();
  let total = 0;
  for (const { slotId, value } of answers) {
    let remaining = Math.min(slotBytes - (slots.get(slotId) ?? 0), itemBytes - total);
    const start = remaining;
    const ancestors = new Set<object>();
    const pending: ({ value: unknown; depth: number } | { exit: object })[] = [{ value, depth: 0 }];
    while (pending.length && remaining >= 0) {
      const entry = pending.pop()!;
      if ('exit' in entry) {
        ancestors.delete(entry.exit);
        continue;
      }
      const { value: current, depth } = entry;
      if (depth > 256) return false;
      if (current && typeof current === 'object') {
        if (ancestors.has(current)) throw new Error('JSON 值不能循环引用。');
        ancestors.add(current);
        pending.push({ exit: current });
      }
      if (typeof current === 'string') {
        if (current.length > remaining) return false;
        remaining -= encoder.encode(JSON.stringify(current)).length;
      } else if (current === null || typeof current === 'number' || typeof current === 'boolean') {
        remaining -= String(current).length;
      } else if (Array.isArray(current)) {
        remaining -= 2 + Math.max(0, current.length - 1);
        if (current.length > remaining) return false;
        for (const child of current) pending.push({ value: child, depth: depth + 1 });
      } else if (current && typeof current === 'object') {
        remaining -= 2;
        let first = true;
        for (const key in current) {
          if (!Object.hasOwn(current, key)) continue;
          if (key.length > remaining) return false;
          remaining -= encoder.encode(JSON.stringify(key)).length + (first ? 1 : 2);
          first = false;
          if (remaining <= 0) return false;
          pending.push({ value: (current as Record<string, unknown>)[key], depth: depth + 1 });
        }
      } else remaining -= 4;
    }
    if (remaining < 0 || pending.length) return false;
    total += start - remaining;
    slots.set(slotId, (slots.get(slotId) ?? 0) + start - remaining);
  }
  return true;
}
