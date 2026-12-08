import { factId, type FactId } from '@mangekyo/kernel';

export const cognitiveRebuttalType = 'learner.cognitiveRebuttal';
export const declareCognitiveRebuttalCommand = 'learner.declareCognitiveRebuttal';
export const cognitiveRebuttalStoragePurpose = 'storage';
export const COGNITIVE_REBUTTAL_KINDS = ['lucky_guess', 'execution_slip', 'feel_shaky', 'feel_solid_verify'] as const;
export type CognitiveRebuttalKind = (typeof COGNITIVE_REBUTTAL_KINDS)[number];
export type CognitiveRebuttal = {
  readonly kind: CognitiveRebuttalKind; readonly conceptId: string;
  readonly targetSubmissionId?: string; readonly note?: string; readonly declaredAt: string;
};
export type CognitiveRebuttalRecord = { readonly id: string; readonly rev: number; readonly data: CognitiveRebuttal };

const VALID_KINDS = new Set<string>(COGNITIVE_REBUTTAL_KINDS);
const asObj = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected cognitive rebuttal object');
  return value as Record<string, unknown>;
};
const bounded = (value: unknown, label: string, maxLen: number): string => {
  if (typeof value !== 'string') throw new Error(`Expected ${label}`);
  const t = value.trim();
  if (!t || t.length > maxLen) throw new Error(`Invalid ${label}`);
  return t;
};

export function cognitiveRebuttal(value: unknown): CognitiveRebuttal {
  const input = asObj(value);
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

export function cognitiveRebuttalDeclareInput(value: unknown): {
  readonly id: FactId; readonly data: CognitiveRebuttal; readonly teach: boolean; readonly research: boolean;
} {
  const input = asObj(value);
  const teach = input.teach === true;
  const research = input.research === undefined ? teach : input.research === true;
  return { id: factId(bounded(input.id, 'id', 64)), data: cognitiveRebuttal(input.data), teach, research };
}
