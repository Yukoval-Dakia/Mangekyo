import type { MkxAttribute } from './parser.ts';

export const SIM_CHANNEL = 'mangekyo:sim';
export type SimState = Record<string, string | number | boolean>;

export function simBindings(attr: MkxAttribute | undefined): string[] | undefined {
  if (attr === undefined || attr === true) return;
  try {
    const keys: unknown = JSON.parse(typeof attr === 'string' ? attr : attr.expr);
    if (Array.isArray(keys) && keys.every(key => typeof key === 'string' && Object.hasOwn(simPatch({ [key]: 0 }), key))) {
      return keys;
    }
  } catch {
    return;
  }
  return;
}

// Self-contained so the opaque shell can embed exactly the same boundary check.
export function simPatch(value: unknown, bind?: readonly string[]): SimState {
  const result: SimState = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [key, v] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) continue;
    if (bind !== undefined && !bind.includes(key)) continue;
    if (typeof v === 'string') result[key] = v.slice(0, 240);
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) result[key] = v;
  }
  return result;
}
