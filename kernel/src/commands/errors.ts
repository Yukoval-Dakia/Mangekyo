import { FactNotFoundError, matchesMarkedError } from '../declarations/read-errors.ts';
import { FactReadDeniedError } from './reads.ts';

export type KernelErrorKind =
  | 'not_found' | 'denied' | 'duplicate_command' | 'revision_conflict' | 'already_exists'
  | 'retracted' | 'purpose_write_denied' | 'protected_draft' | 'unowned_fact_type' | 'proposal_not_found'
  | 'proposal_decided' | 'unknown_command' | 'command_not_found' | 'command_already_undone' | 'command_not_undoable'
  | 'unknown';
export type KernelError = Readonly<{ kind: KernelErrorKind; reason?: string; cause: unknown }>;
export type KernelErrorHandlers<T> = Partial<Record<KernelErrorKind, (e: KernelError) => T>> &
  Readonly<{ otherwise: (e: KernelError) => T }>;
export type OptionalKernelErrorHandlers<T> = Partial<Record<KernelErrorKind, (e: KernelError) => T>> &
  Readonly<{ otherwise?: (e: KernelError) => T }>;

const stringRules: readonly (readonly [RegExp, KernelErrorKind])[] = [
  [/^Command ID already used with a different command identity$/, 'duplicate_command'],
  [/^Fact revision conflict(?:$|:)/, 'revision_conflict'], [/^Fact update conflict$/, 'revision_conflict'],
  [/^Fact already exists:/, 'already_exists'], [/^Fact type is not registry-owned:/, 'unowned_fact_type'],
  [/^Fact is retracted:/, 'retracted'], [/^Fact purpose does not allow this write:/, 'purpose_write_denied'],
  [/^Fact does not exist:/, 'not_found'], [/^Proposal not found$/, 'proposal_not_found'],
  [/^Proposal already decided$/, 'proposal_decided'], [/^Unknown command:/, 'unknown_command'],
  [/^Command not found:/, 'command_not_found'], [/^Command already undone:/, 'command_already_undone'],
  [/^(?:Cannot undo an undo command:|Command is not undoable)/, 'command_not_undoable'],
];
const protectedDraftMarker = Symbol.for('@mangekyo/kernel.command-error.protected-draft.v1');
export class ProtectedDraftError extends Error {
  readonly [protectedDraftMarker] = true;
  static override [Symbol.hasInstance](value: unknown): boolean {
    return super[Symbol.hasInstance](value)
      || matchesMarkedError(this, ProtectedDraftError, protectedDraftMarker, value);
  }
}

const commandErrorMarker = Symbol.for('@mangekyo/kernel.command-error.v1');
export class KernelCommandError extends Error {
  readonly kind: KernelErrorKind;
  readonly [commandErrorMarker] = true;
  constructor(kind: KernelErrorKind, message: string) {
    super(message);
    this.name = 'KernelCommandError';
    this.kind = kind;
  }
  static override [Symbol.hasInstance](value: unknown): boolean {
    return super[Symbol.hasInstance](value)
      || matchesMarkedError(this, KernelCommandError, commandErrorMarker, value);
  }
}

/** Classify only explicitly typed kernel errors, never matching free-form exception messages. */
export function classifyTypedKernelError(cause: unknown): KernelError {
  if (cause instanceof KernelCommandError) return { kind: cause.kind, cause };
  if (cause instanceof ProtectedDraftError) return { kind: 'protected_draft', cause };
  if (cause instanceof FactNotFoundError) return { kind: 'not_found', cause };
  if (cause instanceof FactReadDeniedError) return { kind: 'denied', reason: cause.reason, cause };
  return { kind: 'unknown', cause };
}

export function classifyKernelError(cause: unknown): KernelError {
  const typed = classifyTypedKernelError(cause);
  if (typed.kind !== 'unknown') return typed;
  if (cause instanceof Error) {
    for (const [pattern, kind] of stringRules) {
      if (pattern.test(cause.message)) return { kind, cause };
    }
  }
  return typed;
}
export const isKernelErrorKind = (cause: unknown, kind: KernelErrorKind) => classifyKernelError(cause).kind === kind;
export const isFactNotFound = (cause: unknown): cause is FactNotFoundError => cause instanceof FactNotFoundError;
export const isFactReadDenied = (cause: unknown): cause is FactReadDeniedError => cause instanceof FactReadDeniedError;
export const isFactWitnessMismatch = (cause: unknown): boolean =>
  isFactReadDenied(cause) && cause.reason === 'changed' && cause.detail === 'witness_mismatch';
// A changed witness invalidates the entire read, even if previous items were accessible.
export const isFactUnavailable = (cause: unknown): boolean =>
  isFactNotFound(cause) || (isFactReadDenied(cause) && cause.reason !== 'changed');
export const matchKernelError = <T>(cause: unknown, handlers: KernelErrorHandlers<T>): T => {
  const classified = classifyKernelError(cause);
  return (handlers[classified.kind] ?? handlers.otherwise)(classified);
};
export const mapKernelError = <T>(error: unknown, handlers: OptionalKernelErrorHandlers<T>): T => {
  const classified = classifyKernelError(error), handler = handlers[classified.kind];
  if (handler) return handler(classified);
  if (!handlers.otherwise) throw error;
  const mapped = handlers.otherwise(classified);
  if (mapped === error) throw error;
  return mapped;
};
export const readAvailable = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
  try { return await read(); } catch (error) {
    if (isFactUnavailable(error)) return undefined;
    throw error;
  }
};
