import type { ToolCallTelemetry } from '@mangekyo/contracts/agent-harness';
import { AgentError } from './sanitize-kit.ts';
import type { AgentRunOptions, AgentRunResult, AgentTurnState } from './agent-runner.ts';
import type { createRecoveryGuard, ToolExecutionOutput, ToolSuspension } from './tool-registry.ts';

type AgentTurn = { readonly agentId: string; readonly turnId: string };
export type AgentCheckpoint = AgentTurn & { readonly sessionId: string; readonly id: string };
export type AgentCheckpointBeginResult =
  | void
  | { readonly kind: 'suspended'; readonly id: string; readonly payload: unknown; readonly queued?: ToolExecutionOutput }
  | { readonly kind: 'resumed'; readonly payload: unknown }
  | { readonly kind: 'completed'; readonly result: unknown };
export type AgentCheckpointTakeResult =
  | undefined
  | { readonly kind: 'resumed'; readonly pending: unknown }
  | { readonly kind: 'completed'; readonly result: unknown };
export type AgentCheckpointStore = {
  readonly sessionId: string;
  /** A retry returns the prior suspension, claimed answer, or completed result. */
  begin(turn: AgentTurn): Promise<AgentCheckpointBeginResult>;
  save(ref: AgentCheckpoint, payload: unknown): Promise<void>;
  take(ref: AgentCheckpoint, result: ToolExecutionOutput): Promise<AgentCheckpointTakeResult>;
  abandon(turnId: string): Promise<boolean>;
  finish(turn: AgentTurn, result: unknown): Promise<void>;
};

export type SuspendableOptions = AgentRunOptions & {
  readonly checkpointStore: AgentCheckpointStore;
  readonly maxSuspensions?: number;
};

export type AgentOutcome<T> =
  | { kind: 'done'; result: AgentRunResult<T> }
  | { kind: 'suspended'; interaction: ToolSuspension['interaction']; checkpoint: AgentCheckpoint };

export type PendingTurn = {
  state: AgentTurnState;
  suspendedAt: number;
  remaining: number;
  position: number;
  activated?: string[];
  remainingBudget: number;
  tool_call_id: string;
  roundSkills: string[];
  telemetry: ToolCallTelemetry[];
  request: ToolSuspension;
  recovery?: ReturnType<ReturnType<typeof createRecoveryGuard>['snapshot']>;
  turn: unknown;
};

export type Resume = { pending: PendingTurn; result: ToolExecutionOutput };

export class SuspendCall {
  constructor(readonly request: ToolSuspension, readonly position: number) {}
}

export function suspensionLimit(options: AgentRunOptions | SuspendableOptions) {
  if (!('checkpointStore' in options)) return 0;
  const max = options.maxSuspensions ?? 2;
  if (!Number.isSafeInteger(max) || max < 0) throw new AgentError('invalid_input', 'Invalid suspension limit');
  return max;
}

export const abandonAgent = (store: AgentCheckpointStore, turnId: string) => store.abandon(turnId);
