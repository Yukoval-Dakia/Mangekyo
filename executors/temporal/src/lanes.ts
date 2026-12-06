// Pure ES2024 Temporal 3-lane contract (zero node:* imports; safe for workflow bundling).
import { validateTaskQueue } from './ref.ts';

export const TEMPORAL_LANES = ['interactive-fast', 'user-async', 'bg-staff-speculative'] as const;
export type TemporalLane = (typeof TEMPORAL_LANES)[number];
export type TemporalLaneName = `lane:${TemporalLane}`;

/** Safety margin kept between inner multi-turn agent timeout and outer Temporal activity timeout. */
export const ACTIVITY_TURN_SAFETY_MARGIN_MS = 60_000;
/** Default stall window without activity progress before heartbeating stops so heartbeatTimeout fires. */
export const DEFAULT_HEARTBEAT_STALL_TIMEOUT_MS = 240_000;

export type TemporalLanePolicy = {
  readonly lane: TemporalLane;
  readonly logicalName: TemporalLaneName;
  readonly queueSuffix: string;
  readonly startToCloseTimeout: '20 minutes' | '30 minutes';
  readonly startToCloseTimeoutMs: number;
  readonly turnTimeoutBudgetMs: number;
  readonly heartbeatTimeout: '10 seconds' | '15 seconds';
  readonly heartbeatTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatStallTimeoutMs: number;
  readonly retryInitialInterval: '1 second' | '2 seconds';
  readonly retryMaximumInterval: '1 minute' | '2 minutes';
  readonly maxAttempts: number;
  readonly maxConcurrentActivities: number;
  readonly preemptible: boolean;
  readonly checkpointResume: boolean;
};

function makePolicy(
  lane: TemporalLane,
  minutes: 20 | 30,
  heartbeatSeconds: 10 | 15,
  heartbeatIntervalMs: number,
  retryInitialInterval: '1 second' | '2 seconds',
  retryMaximumInterval: '1 minute' | '2 minutes',
  maxAttempts: number,
  maxConcurrentActivities: number,
  preemptible: boolean,
  checkpointResume: boolean,
): TemporalLanePolicy {
  const startToCloseTimeoutMs = minutes * 60_000;
  return {
    lane,
    logicalName: `lane:${lane}`,
    queueSuffix: `lane-${lane}`,
    startToCloseTimeout: `${minutes} minutes`,
    startToCloseTimeoutMs,
    turnTimeoutBudgetMs: startToCloseTimeoutMs - 2 * ACTIVITY_TURN_SAFETY_MARGIN_MS,
    heartbeatTimeout: `${heartbeatSeconds} seconds`,
    heartbeatTimeoutMs: heartbeatSeconds * 1_000,
    heartbeatIntervalMs,
    heartbeatStallTimeoutMs: DEFAULT_HEARTBEAT_STALL_TIMEOUT_MS,
    retryInitialInterval,
    retryMaximumInterval,
    maxAttempts,
    maxConcurrentActivities,
    preemptible,
    checkpointResume,
  };
}

export const TEMPORAL_LANE_POLICIES: Readonly<Record<TemporalLane, TemporalLanePolicy>> = {
  'interactive-fast': makePolicy('interactive-fast', 20, 10, 3_000, '1 second', '1 minute', 4, 8, false, false),
  'user-async': makePolicy('user-async', 30, 15, 5_000, '1 second', '1 minute', 5, 4, false, true),
  'bg-staff-speculative': makePolicy('bg-staff-speculative', 30, 15, 5_000, '2 seconds', '2 minutes', 3, 2, true, true),
};

const budgetOf = (policy: TemporalLanePolicy) => ({
  startToCloseTimeoutMs: policy.startToCloseTimeoutMs,
  maxTurnTimeoutMs: policy.startToCloseTimeoutMs - ACTIVITY_TURN_SAFETY_MARGIN_MS,
  defaultTurnTimeoutMs: policy.turnTimeoutBudgetMs,
  heartbeatTimeoutMs: policy.heartbeatTimeoutMs,
  heartbeatStallTimeoutMs: policy.heartbeatStallTimeoutMs,
});

export const TEMPORAL_WORK_TIMEOUT_BUDGETS = {
  'interactive-fast': budgetOf(TEMPORAL_LANE_POLICIES['interactive-fast']),
  'user-async': budgetOf(TEMPORAL_LANE_POLICIES['user-async']),
  'bg-staff-speculative': budgetOf(TEMPORAL_LANE_POLICIES['bg-staff-speculative']),
} as const;

export function isTemporalLane(value: unknown): value is TemporalLane {
  return typeof value === 'string' && (TEMPORAL_LANES as readonly string[]).includes(value);
}

export function lanePolicy(lane: TemporalLane): TemporalLanePolicy {
  return TEMPORAL_LANE_POLICIES[lane];
}

/** Clamp an agent turn timeout strictly below `startToCloseTimeoutMs - ACTIVITY_TURN_SAFETY_MARGIN_MS`. */
export function laneTurnTimeoutBudgetMs(lane: TemporalLane, requestedMs?: number): number {
  const budget = TEMPORAL_WORK_TIMEOUT_BUDGETS[lane];
  if (requestedMs === undefined || !Number.isFinite(requestedMs)) return budget.defaultTurnTimeoutMs;
  return Math.max(1_000, Math.min(Math.floor(requestedMs), budget.maxTurnTimeoutMs - 1));
}

export function laneTaskQueue(baseQueue: string, lane: TemporalLane): string {
  validateTaskQueue(baseQueue);
  const queue = `${baseQueue}-${TEMPORAL_LANE_POLICIES[lane].queueSuffix}`;
  validateTaskQueue(queue, 'Invalid Temporal lane task queue');
  return queue;
}

export const PREEMPTED_REASON = 'preempted_by_interactive_fast';

export interface LanePreemptionController {
  beginInteractive(): () => void;
  isInteractiveActive(): boolean;
  activeInteractiveCount(): number;
  registerPreemptible(parentSignal?: AbortSignal): { readonly signal: AbortSignal; dispose(): void };
}

/** Cooperative preemption: interactive-fast turns abort registered bg-staff-speculative signals (< 1ms). */
export function createLanePreemptionController(): LanePreemptionController {
  let interactiveCount = 0;
  const preemptibles = new Set<AbortController>();
  return {
    beginInteractive() {
      interactiveCount += 1;
      for (const controller of [...preemptibles]) {
        if (!controller.signal.aborted) controller.abort(new Error(PREEMPTED_REASON));
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        interactiveCount = Math.max(0, interactiveCount - 1);
      };
    },
    isInteractiveActive: () => interactiveCount > 0,
    activeInteractiveCount: () => interactiveCount,
    registerPreemptible(parentSignal?: AbortSignal) {
      const controller = new AbortController();
      const onParentAbort = () => {
        if (!controller.signal.aborted) controller.abort(parentSignal?.reason ?? new Error('parent_aborted'));
      };
      if (parentSignal?.aborted) onParentAbort();
      else if (interactiveCount > 0) controller.abort(new Error(PREEMPTED_REASON));
      else {
        preemptibles.add(controller);
        parentSignal?.addEventListener('abort', onParentAbort, { once: true });
      }
      return {
        signal: controller.signal,
        dispose() {
          preemptibles.delete(controller);
          parentSignal?.removeEventListener('abort', onParentAbort);
        },
      };
    },
  };
}

const INTERACTIVE_SLOTS = new Set(['activity.teachingFeedback', 'activity.studyTurn', 'adversarial_activity']);
const INTERACTIVE_DERIVERS = new Set(['teaching-confirmed-v1', 'learning-tools-v1']);
const USER_ASYNC_SLOTS = new Set([
  'onboarding', 'textbook_generate', 'iqdb_author', 'capture.cloudIntake', 'capture.visionIntake',
  'activity.workbookAssessment', 'activity.artifactAssessment', 'content.questionVerification',
]);
const USER_ASYNC_DERIVERS = new Set(['ocr-v1', 'vision-ocr-v1', 'external-block-v1']);

export function routeSlotToLane(slotType: string, deriver?: string): TemporalLane {
  if (INTERACTIVE_SLOTS.has(slotType) || (deriver && INTERACTIVE_DERIVERS.has(deriver))) return 'interactive-fast';
  if (
    USER_ASYNC_SLOTS.has(slotType) ||
    (deriver && USER_ASYNC_DERIVERS.has(deriver)) ||
    slotType.includes('Intake') ||
    slotType.includes('Assessment') ||
    slotType.includes('Verification')
  ) {
    return 'user-async';
  }
  return 'bg-staff-speculative';
}
