import { COGNITIVE_REBUTTAL_KINDS, type CognitiveRebuttal, type CognitiveRebuttalKind } from '../../views/cognitive-rebuttal-values.ts';

const VALID_KINDS = new Set<string>(COGNITIVE_REBUTTAL_KINDS);
export const rebuttalRecord = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected cognitive rebuttal object');
  return value as Record<string, unknown>;
};
export const bounded = (value: unknown, label: string, maxLen: number): string => {
  if (typeof value !== 'string') throw new Error(`Expected ${label}`);
  const t = value.trim();
  if (!t || t.length > maxLen) throw new Error(`Invalid ${label}`);
  return t;
};

export function cognitiveRebuttal(value: unknown): CognitiveRebuttal {
  const input = rebuttalRecord(value);
  if (typeof input.kind !== 'string' || !VALID_KINDS.has(input.kind)) throw new Error('Expected valid cognitive rebuttal kind');
  const conceptId = bounded(input.conceptId, 'conceptId', 128);
  const declaredAt = bounded(input.declaredAt, 'declaredAt', 64);
  if (!Number.isFinite(Date.parse(declaredAt))) throw new Error('Invalid declaredAt timestamp');
  const opt = (raw: unknown, label: string, max: number) =>
    raw === undefined || raw === null || raw === '' ? undefined : bounded(raw, label, max);
  const targetSubmissionId = opt(input.targetSubmissionId, 'targetSubmissionId', 128);
  const note = opt(input.note, 'note', 280);
  return {
    kind: input.kind as CognitiveRebuttalKind, conceptId, declaredAt,
    ...(targetSubmissionId ? { targetSubmissionId } : {}),
    ...(note ? { note } : {}),
  };
}
