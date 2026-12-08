// Studio can load the kernel from source while a domain module loads its
// packed declarations. Both constructors must classify the same read failure.
export const matchesMarkedError = (ctor: unknown, target: unknown, marker: symbol, value: unknown): boolean =>
  ctor === target && value instanceof Error && Reflect.get(value, marker) === true;

const missingFact = Symbol.for('@mangekyo/kernel.read-error.fact-not-found.v1');
export class FactNotFoundError extends Error {
  readonly [missingFact] = true;
  static override [Symbol.hasInstance](value: unknown): boolean {
    return super[Symbol.hasInstance](value) || matchesMarkedError(this, FactNotFoundError, missingFact, value);
  }
}
