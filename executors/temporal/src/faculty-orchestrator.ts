import { isOpaqueUlid, isUuidV4 } from './ref.ts';

export const facultyOrchestratorWorkflowType = 'facultyOrchestrator';
export const facultyWakeSignal = 'wakeFacultyOrchestrator';
export const facultyDispatchSignal = 'dispatchFacultyChild';
export const FACULTY_CHILD_JOB_KIND = 'faculty_child';

/** Closed event-kind allowlist preventing arbitrary free text from entering Temporal workflow history. */
export const FACULTY_WAKE_EVENT_KINDS = [
  'connector.delta',
  'workbook.attempt',
  'on_attempt_assessed',
  'intake.authorized',
  'cognition.rebuttal',
  'directive.changed',
  'memory.assertion',
  'classroom.updated',
] as const;
export type FacultyWakeEventKind = (typeof FACULTY_WAKE_EVENT_KINDS)[number];

const WAKE_HINT_KEYS = new Set(['beat', 'eventKind', 'directiveIds', 'source']);
const WAKE_BEATS = new Set(['fast', 'medium', 'slow']);
const WAKE_SOURCES = new Set(['event', 'timer', 'manual']);

export function isFacultyWakeEventKind(value: unknown): value is FacultyWakeEventKind {
  return typeof value === 'string' && (FACULTY_WAKE_EVENT_KINDS as readonly string[]).includes(value);
}

export type FacultyWakeHint = {
  readonly beat?: 'fast' | 'medium' | 'slow';
  readonly eventKind?: FacultyWakeEventKind;
  readonly directiveIds?: readonly string[];
  readonly source?: 'event' | 'timer' | 'manual' | 'worklist';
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

export const isFacultyOrchestratorRef = isUuidV4;

export function isFacultyWakeHint(value: unknown): value is FacultyWakeHint {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const hint = value as Record<string, unknown>;
  if (hint.source === 'worklist') return Object.keys(hint).length === 1;
  if (!Object.keys(hint).every(key => WAKE_HINT_KEYS.has(key))) return false;
  if (hint.beat !== undefined && (typeof hint.beat !== 'string' || !WAKE_BEATS.has(hint.beat))) return false;
  if (hint.source !== undefined && (typeof hint.source !== 'string' || !WAKE_SOURCES.has(hint.source))) return false;
  if (hint.eventKind !== undefined && !isFacultyWakeEventKind(hint.eventKind)) return false;
  return hint.directiveIds === undefined || (
    Array.isArray(hint.directiveIds) && hint.directiveIds.length <= 32 && hint.directiveIds.every(isOpaqueUlid)
  );
}

export function isFacultyOrchestratorRequest(request: FacultyOrchestratorRequest): boolean {
  return isFacultyOrchestratorRef(request?.orchestratorRef)
    && (request.wakeRef === undefined || isOpaqueUlid(request.wakeRef))
    && (request.cruiseAtMs === undefined || (Number.isSafeInteger(request.cruiseAtMs) && request.cruiseAtMs > 0))
    && (request.lastSlowWeek === undefined || Number.isSafeInteger(request.lastSlowWeek))
    && (request.pendingWakes === undefined || (
      Array.isArray(request.pendingWakes)
      && request.pendingWakes.every(wake =>
        wake && isOpaqueUlid(wake.ref) && (wake.hint === undefined || isFacultyWakeHint(wake.hint)),
      )
    ))
    && (request.wakeHint === undefined || isFacultyWakeHint(request.wakeHint));
}

export const facultyOrchestratorWorkflowId = (orchestratorRef: string): string =>
  `faculty-orchestrator:${orchestratorRef}`;

export function facultyOrchestratorRequest(
  orchestratorRef: string,
  wakeRef?: string,
  wakeHint?: FacultyWakeHint,
  lastSlowWeek?: number,
  cruiseAtMs?: number,
): FacultyOrchestratorRequest {
  return {
    orchestratorRef,
    ...(wakeRef === undefined ? {} : { wakeRef }),
    ...(wakeHint === undefined ? {} : { wakeHint }),
    ...(lastSlowWeek === undefined ? {} : { lastSlowWeek }),
    ...(cruiseAtMs === undefined ? {} : { cruiseAtMs }),
  };
}

export function planFacultyCruiseStep(
  orchestratorRef: string,
  pendingWakes: FacultyPendingWake[],
  lastSlowWeek: number,
  week: number,
  nowMs: number,
  directDurableJobs: boolean,
): { readonly request: FacultyOrchestratorRequest; readonly slowDue: boolean; readonly ranSlow: boolean } {
  const wake = pendingWakes.shift();
  const slowDue = lastSlowWeek < week && !wake?.hint;
  const wakeHint = slowDue ? ({ beat: 'slow', source: 'timer' } as const) : wake?.hint;
  const cruiseAtMs = directDurableJobs ? Math.floor(nowMs / 300_000) * 300_000 : undefined;
  return {
    request: facultyOrchestratorRequest(orchestratorRef, wake?.ref, wakeHint, undefined, cruiseAtMs),
    slowDue,
    ranSlow: slowDue || wakeHint?.beat === 'slow',
  };
}
