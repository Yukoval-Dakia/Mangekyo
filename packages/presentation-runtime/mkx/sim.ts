import { MKX_SYM_KEY_RE, type MkxAttribute } from './parser.ts';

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

// Self-contained flat helper (no nested functions/closures) so tsx keepNames never injects __name into SIM_SHELL.
export function filterSimPatch(value: unknown, bind: readonly string[] | undefined, keyPattern: RegExp): SimState {
  const result: SimState = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [key, v] of Object.entries(value)) {
    if (!keyPattern.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) continue;
    if (bind !== undefined && !bind.includes(key)) continue;
    if (typeof v === 'string') result[key] = v.slice(0, 240);
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) result[key] = v;
  }
  return result;
}

export function simPatch(value: unknown, bind?: readonly string[]): SimState {
  return filterSimPatch(value, bind, MKX_SYM_KEY_RE);
}
