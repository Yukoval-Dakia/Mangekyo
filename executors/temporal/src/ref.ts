const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

export const isOpaqueUlid = (value: unknown): value is string => typeof value === 'string' && ULID_PATTERN.test(value);
export const isUuidV4 = (value: unknown): value is string => typeof value === 'string' && UUID_V4_PATTERN.test(value);
export const isValidTemporalIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && IDENTIFIER_PATTERN.test(value);

export function validateExecutionRef(value: string): void {
  if (!isOpaqueUlid(value)) throw new TypeError('Invalid Temporal execution reference');
}

export function validateTaskQueue(taskQueue: string, message = 'Invalid Temporal task queue'): void {
  if (!isValidTemporalIdentifier(taskQueue)) throw new TypeError(message);
}
