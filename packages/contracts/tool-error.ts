// Unified single ToolError protocol shared across kernel bus, modules, executors, runtime, and surfaces.
// Consolidates the 7 pipeline bus codes and all 13 teaching tool error codes into one canonical 14-code union.
import type { JsonObject } from './primitives.ts';

export const TOOL_ERROR_CODES = [
  'invalid_args',
  'not_found',
  'ambiguous_ref',
  'access_revoked',
  'basis_stale',
  'version_conflict',
  'evidence_not_opened',
  'limit_exceeded',
  'budget_or_limit',
  'partial_success',
  'tool_unavailable',
  'image_unavailable',
  'invalid_memory',
  'execution_failed',
] as const;

export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

export type ToolNext<Args extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> = {
  readonly tool: string;
  readonly args: Args;
  readonly why?: string;
};

export type ToolErrorBase = {
  readonly ok: false;
  readonly message: string;
  readonly field?: string;
  readonly next?: ToolNext;
};

export type ToolError = ToolErrorBase & (
  | { readonly code: 'not_found'; readonly candidates?: readonly string[] }
  | { readonly code: Exclude<ToolErrorCode, 'not_found'>; readonly candidates?: readonly string[] }
);

/** Bus/pipeline specialization guaranteeing a JSON recovery call and candidate list on `not_found`. */
export type GuidedToolError = {
  readonly ok: false;
  readonly message: string;
  readonly field?: string;
  readonly next: ToolNext<JsonObject>;
} & (
  | { readonly code: 'not_found'; readonly candidates: readonly string[] }
  | { readonly code: Exclude<ToolErrorCode, 'not_found'> }
);

const TOOL_ERROR_CODE_SET: ReadonlySet<string> = new Set(TOOL_ERROR_CODES);

export function formatToolErrorMessage(message: string, maxLength = 320): string {
  const clean = message.trim() || '请求未能完成。';
  return [...clean.toWellFormed()].slice(0, maxLength).join('');
}

export function createToolError(
  code: ToolErrorCode,
  message: string,
  options?: {
    readonly field?: string;
    readonly next?: ToolNext;
    readonly candidates?: readonly string[];
    readonly maxMessageLength?: number;
  },
): ToolError {
  const base = {
    ok: false as const,
    message: formatToolErrorMessage(message, options?.maxMessageLength),
    ...(options?.field ? { field: options.field } : {}),
    ...(options?.next ? { next: options.next } : {}),
  };
  if (code === 'not_found') {
    return {
      ...base,
      code,
      ...(options?.candidates ? { candidates: options.candidates.slice(0, 8) } : {}),
    };
  }
  return { ...base, code };
}

export function createGuidedToolError(
  code: ToolErrorCode,
  message: string,
  next: ToolNext<JsonObject>,
  candidates: readonly string[] = [],
  options?: {
    readonly field?: string;
    readonly maxMessageLength?: number;
  },
): GuidedToolError {
  const base = {
    ok: false as const,
    message: formatToolErrorMessage(message, options?.maxMessageLength ?? 60),
    next,
    ...(options?.field ? { field: options.field } : {}),
  };
  return code === 'not_found'
    ? { ...base, code, candidates: candidates.slice(0, 8) }
    : { ...base, code };
}

export function isToolError(value: unknown): value is ToolError {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return record.ok === false
    && typeof record.code === 'string'
    && TOOL_ERROR_CODE_SET.has(record.code)
    && typeof record.message === 'string';
}
