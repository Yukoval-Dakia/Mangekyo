import type { Json } from '../declarations/types.ts';

export type CanonicalJsonOptions = { readonly omitUndefined?: boolean };

function canonicalize(value: unknown, ancestors: readonly object[], omitUndefined: boolean): Json {
  if (value === undefined && omitUndefined) return null;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('JSON input must not contain non-finite numbers');
    return value;
  }
  if (typeof value !== 'object') throw new Error('JSON input must not contain undefined or unsupported values');
  if (ancestors.includes(value)) throw new Error('JSON input must not contain cycles');
  const nested = [...ancestors, value];
  if (Array.isArray(value)) {
    const items: Json[] = [];
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.hasOwn(value, i)) throw new Error('JSON input must not contain sparse arrays');
      items.push(canonicalize(value[i], nested, omitUndefined));
    }
    return items;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new Error('JSON input must contain only plain objects and arrays');
  const entries = Object.entries(value)
    .filter(([, item]) => !omitUndefined || item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]): readonly [string, Json] => [key, canonicalize(item, nested, omitUndefined)]);
  return Object.fromEntries(entries);
}

export const canonicalizeJson = (value: Json, options?: CanonicalJsonOptions): Json =>
  canonicalize(value, [], options?.omitUndefined ?? false);
export const canonicalJsonString = (value: unknown, options?: CanonicalJsonOptions): string =>
  JSON.stringify(canonicalize(value, [], options?.omitUndefined ?? false));
