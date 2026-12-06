import { factId, isJson, type JsonObject } from '@mangekyo/kernel';
import { isPositiveRevision, optionalRecord } from './validation.ts';

export function artifactActionRecord(input: unknown) {
  const row = isJson(input) ? optionalRecord(input) as JsonObject | undefined : undefined;
  const action = optionalRecord(row?.action);
  if (!row || !action || !('intent' in action) || typeof row.mountId !== 'string' || typeof row.sessionId !== 'string' ||
      typeof row.turnId !== 'string' || typeof row.requestId !== 'string' || !isPositiveRevision(row.stateRev)) {
    throw new Error('作品操作记录无效。');
  }
  return {
    ...row, mountId: factId(row.mountId), turnId: factId(row.turnId), sessionId: factId(row.sessionId),
    ...(row.submission === undefined ? {} : { submission: row.submission }),
  };
}

export const mountPermissionFields = (unconfirmed: readonly string[], known: ReadonlySet<string>) =>
  unconfirmed.length ? { mountPermissionsPartial: true as const, unconfirmedMountIds: unconfirmed.filter(id => known.has(id)) } : {};
