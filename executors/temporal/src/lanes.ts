// Pure ES2024 Temporal 3-lane contract (zero node:* imports; safe for workflow bundling).

export const TEMPORAL_LANES = ['interactive-fast', 'user-async', 'bg-staff-speculative'] as const;

export type TemporalLane = (typeof TEMPORAL_LANES)[number];
export type TemporalLaneName = `lane:${TemporalLane}`;

export type TemporalLanePolicy = {
  readonly lane: TemporalLane;
  readonly logicalName: TemporalLaneName;
  readonly queueSuffix: string;
  readonly startToCloseTimeout: '20 minutes' | '30 minutes';
  readonly heartbeatTimeout: '10 seconds' | '15 seconds';
  readonly heartbeatIntervalMs: number;
  readonly maxAttempts: number;
  readonly maxConcurrentActivities: number;
  readonly preemptible: boolean;
  readonly checkpointResume: boolean;
};

export const TEMPORAL_LANE_POLICIES: Readonly<Record<TemporalLane, TemporalLanePolicy>> = {
  'interactive-fast': {
    lane: 'interactive-fast',
    logicalName: 'lane:interactive-fast',
    queueSuffix: 'lane-interactive-fast',
    startToCloseTimeout: '20 minutes',
    heartbeatTimeout: '10 seconds',
    heartbeatIntervalMs: 3_000,
    maxAttempts: 4,
    maxConcurrentActivities: 8,
    preemptible: false,
    checkpointResume: false,
  },
  'user-async': {
    lane: 'user-async',
    logicalName: 'lane:user-async',
    queueSuffix: 'lane-user-async',
    startToCloseTimeout: '30 minutes',
    heartbeatTimeout: '15 seconds',
    heartbeatIntervalMs: 5_000,
    maxAttempts: 5,
    maxConcurrentActivities: 4,
    preemptible: false,
    checkpointResume: true,
  },
  'bg-staff-speculative': {
    lane: 'bg-staff-speculative',
    logicalName: 'lane:bg-staff-speculative',
    queueSuffix: 'lane-bg-staff-speculative',
    startToCloseTimeout: '30 minutes',
    heartbeatTimeout: '15 seconds',
    heartbeatIntervalMs: 5_000,
    maxAttempts: 3,
    maxConcurrentActivities: 2,
    preemptible: true,
    checkpointResume: true,
  },
};

const TASK_QUEUE_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

export function isTemporalLane(value: unknown): value is TemporalLane {
  return typeof value === 'string' && (TEMPORAL_LANES as readonly string[]).includes(value);
}

export function lanePolicy(lane: TemporalLane): TemporalLanePolicy {
  return TEMPORAL_LANE_POLICIES[lane];
}

export function laneTaskQueue(baseQueue: string, lane: TemporalLane): string {
  if (!TASK_QUEUE_PATTERN.test(baseQueue)) throw new TypeError('Invalid Temporal task queue');
  const queue = `${baseQueue}-${TEMPORAL_LANE_POLICIES[lane].queueSuffix}`;
  if (!TASK_QUEUE_PATTERN.test(queue)) throw new TypeError('Invalid Temporal lane task queue');
  return queue;
}

export const PREEMPTED_REASON = 'preempted_by_interactive_fast';

export interface LanePreemptionController {
  beginInteractive(): () => void;
  isInteractiveActive(): boolean;
  activeInteractiveCount(): number;
  registerPreemptible(parentSignal?: AbortSignal): { readonly signal: AbortSignal; dispose(): void };
}

/**
 * Cooperative preemption controller: when an interactive-fast turn starts,
 * every registered bg-staff-speculative activity signal aborts immediately (< 1ms).
 */
export function createLanePreemptionController(): LanePreemptionController {
  let interactiveCount = 0;
  const preemptibles = new Set<AbortController>();

  return {
    beginInteractive() {
      interactiveCount += 1;
      for (const controller of [...preemptibles]) {
        if (!controller.signal.aborted) {
          controller.abort(new Error(PREEMPTED_REASON));
        }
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
        if (!controller.signal.aborted) {
          controller.abort(parentSignal?.reason ?? new Error('parent_aborted'));
        }
      };
      if (parentSignal?.aborted) {
        onParentAbort();
      } else if (interactiveCount > 0) {
        controller.abort(new Error(PREEMPTED_REASON));
      } else {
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

const INTERACTIVE_SLOTS = new Set([
  'activity.teachingFeedback',
  'activity.studyTurn',
  'adversarial_activity',
]);

const INTERACTIVE_DERIVERS = new Set([
  'teaching-confirmed-v1',
  'learning-tools-v1',
]);

const USER_ASYNC_SLOTS = new Set([
  'onboarding',
  'textbook_generate',
  'iqdb_author',
  'capture.cloudIntake',
  'capture.visionIntake',
  'activity.workbookAssessment',
  'activity.artifactAssessment',
  'content.questionVerification',
]);

const USER_ASYNC_DERIVERS = new Set([
  'ocr-v1',
  'vision-ocr-v1',
  'external-block-v1',
]);

export function routeSlotToLane(slotType: string, deriver?: string): TemporalLane {
  if (INTERACTIVE_SLOTS.has(slotType) || (deriver && INTERACTIVE_DERIVERS.has(deriver))) {
    return 'interactive-fast';
  }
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
