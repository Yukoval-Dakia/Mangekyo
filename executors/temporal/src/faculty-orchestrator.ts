import { isOpaqueUlid } from './ref.ts';

export const facultyOrchestratorWorkflowType = 'facultyOrchestrator';
export const facultyWakeSignal = 'wakeFacultyOrchestrator';
export const facultyDispatchSignal = 'dispatchFacultyChild';
export const FACULTY_CHILD_JOB_KIND = 'faculty_child';

/**
 * Wake classification hint carried alongside the wake reference. Event-driven wakes
 * (standing directive match, connector delta) classify the cruise as a fast beat;
 * cadence timers pass 'medium' or 'slow' explicitly. Absent hint means a plain
 * medium cruise, which keeps the host free of Temporal-side knowledge.
 */
export type FacultyWakeHint = {
  readonly beat?: 'fast' | 'medium' | 'slow';
  readonly eventKind?: string;
  readonly directiveIds?: readonly string[];
  readonly source?: 'event' | 'timer' | 'manual';
};

export type FacultyPendingWake = { readonly ref: string; readonly hint?: FacultyWakeHint };

export interface FacultyOrchestratorRequest {
  orchestratorRef: string;
  wakeRef?: string;
  wakeHint?: FacultyWakeHint;
  lastSlowWeek?: number;
  cruiseAtMs?: number;
  pendingWakes?: readonly FacultyPendingWake[];
}

export type FacultyCruiseDecision =
  | { status: 'advanced'; readonly spawnedChildren?: number }
  | { status: 'waiting'; recheckAtMs?: number; readonly weeklyAuditDeferred?: true }
  | { status: 'disabled' };

export function isFacultyOrchestratorRef(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function isFacultyWakeHint(value: unknown): value is FacultyWakeHint {
  if (typeof value !== 'object' || value === null) return false;
  const hint = value as Record<string, unknown>;
  if (hint.beat !== undefined && hint.beat !== 'fast' && hint.beat !== 'medium' && hint.beat !== 'slow') return false;
  if (hint.eventKind !== undefined && (typeof hint.eventKind !== 'string' || hint.eventKind.length > 120)) return false;
  return hint.directiveIds === undefined || Array.isArray(hint.directiveIds) && hint.directiveIds.every(isOpaqueUlid);
}

export function isFacultyOrchestratorRequest(request: FacultyOrchestratorRequest): boolean {
  return isFacultyOrchestratorRef(request?.orchestratorRef)
    && (request.wakeRef === undefined || isOpaqueUlid(request.wakeRef))
    && (request.cruiseAtMs === undefined || Number.isSafeInteger(request.cruiseAtMs) && request.cruiseAtMs > 0)
    && (request.lastSlowWeek === undefined || Number.isSafeInteger(request.lastSlowWeek))
    && (request.pendingWakes === undefined || Array.isArray(request.pendingWakes) &&
      request.pendingWakes.every(wake => wake && isOpaqueUlid(wake.ref) && (wake.hint === undefined || isFacultyWakeHint(wake.hint))))
    && (request.wakeHint === undefined || isFacultyWakeHint(request.wakeHint));
}

export function facultyOrchestratorWorkflowId(orchestratorRef: string): string {
  return `faculty-orchestrator:${orchestratorRef}`;
}

export function facultyOrchestratorRequest(
  orchestratorRef: string, wakeRef?: string, wakeHint?: FacultyWakeHint, lastSlowWeek?: number,
): FacultyOrchestratorRequest {
  return {
    orchestratorRef,
    ...(wakeRef === undefined ? {} : { wakeRef }),
    ...(wakeHint === undefined ? {} : { wakeHint }),
    ...(lastSlowWeek === undefined ? {} : { lastSlowWeek }),
  };
}
