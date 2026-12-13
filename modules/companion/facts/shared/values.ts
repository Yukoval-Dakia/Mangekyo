import type { Json, Revision } from '@mangekyo/kernel';

export function requireObj(value: unknown, errorMessage: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(errorMessage);
  return value as Record<string, unknown>;
}

export function isNonEmptyStr(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isPosInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseRevision(value: unknown, minimum: number, message: string): Revision {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new Error(message);
  return value as Revision;
}

export function optionalRev(value: unknown): Revision | undefined {
  return isPosInt(value) ? (value as Revision) : undefined;
}

export function stringList(value: unknown, max: number, lower = false): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isNonEmptyStr).map(s => (lower ? s.trim().toLowerCase() : s.trim())).slice(0, max);
}

export function toJson<T>(value: T): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}
