import { isOpaqueUlid, isUuidV4 } from './ref.ts';

export const coordinatorWorkflowType = 'mangekyoCoordinator';
export const coordinatorWakeSignal = 'wakeCoordinator';

export interface CoordinatorRequest {
  coordinatorRef: string;
  wakeRef?: string;
}

export type CoordinatorDecision =
  | { status: 'advanced' }
  | { status: 'waiting'; recheckAtMs?: number }
  | { status: 'disabled' };

export const isCoordinatorRef = isUuidV4;

export function isCoordinatorRequest(request: CoordinatorRequest): boolean {
  return isCoordinatorRef(request?.coordinatorRef)
    && (request.wakeRef === undefined || isOpaqueUlid(request.wakeRef));
}

export function coordinatorWorkflowId(coordinatorRef: string): string {
  return `coordinator:${coordinatorRef}`;
}

export function coordinatorRequest(coordinatorRef: string, wakeRef?: string): CoordinatorRequest {
  return wakeRef === undefined ? { coordinatorRef } : { coordinatorRef, wakeRef };
}
