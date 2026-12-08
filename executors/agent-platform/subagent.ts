import { randomUUID } from 'node:crypto';
import type { AgentRoundTelemetry, SubagentBudget } from '@mangekyo/contracts/agent-harness';
import { runAgent, type AgentRunOptions, type AgentRunResult, type AgentSpec } from './agent-runner.ts';
import type { UsageAggregator } from './sanitize-kit.ts';
import type { EffectLedgerPort, ToolRegistry } from './tool-registry.ts';

export type SubagentRunOptions = Omit<AgentRunOptions, 'stepMode' | 'resumeState'> & {
  readonly subagentId?: string;
  readonly allowedTools?: readonly string[];
  readonly parentTools?: ToolRegistry;
  readonly budget?: SubagentBudget;
  readonly parentUsage?: UsageAggregator;
  readonly ledgerIndexOffset?: number;
};

export type SubagentResult<TOutput> = AgentRunResult<TOutput> & {
  readonly subagentId: string;
  readonly telemetry: readonly AgentRoundTelemetry[];
};

const childLedger = (parent: EffectLedgerPort, childId: string, offset: number): EffectLedgerPort => ({
  runEffect: (req, invoke) =>
    parent.runEffect({ ...req, index: offset + req.index, provider: `subagent:${childId}:${req.provider}` }, invoke),
});

/** First-class isolated Subagent primitive: isolated context, allowlisted tools, inherited signal/budget & child ledger. */
export async function runSubagent<TInput, TOutput>(
  spec: AgentSpec<TInput, TOutput>,
  input: TInput,
  options: SubagentRunOptions,
): Promise<SubagentResult<TOutput>> {
  const subagentId = options.subagentId ?? `${spec.id}-${randomUUID().slice(0, 8)}`;
  const budget = options.budget;
  const maxRounds = budget?.maxRounds !== undefined ? Math.min(spec.maxRounds ?? budget.maxRounds, budget.maxRounds) : spec.maxRounds;
  const toolCallBudget = budget?.toolCallBudget !== undefined
    ? Math.min(spec.toolCallBudget ?? budget.toolCallBudget, budget.toolCallBudget)
    : spec.toolCallBudget;
  let signal = options.signal;
  if (budget?.timeoutMs !== undefined && budget.timeoutMs > 0) {
    const deadline = AbortSignal.timeout(budget.timeoutMs);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  }
  const scopedSpec: AgentSpec<TInput, TOutput> = {
    ...spec,
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    ...(toolCallBudget !== undefined ? { toolCallBudget } : {}),
    ...(budget?.maxTokens !== undefined ? { maxTokens: budget.maxTokens } : {}),
    ...(options.allowedTools ? {
      tools: async inp => {
        const base = options.parentTools ?? (spec.tools ? await spec.tools(inp) : undefined);
        return base ? base.cloneSubset(options.allowedTools!) : (await spec.tools?.(inp))!;
      },
    } : {}),
  };
  const ledger = options.effectLedger ? childLedger(options.effectLedger, subagentId, options.ledgerIndexOffset ?? 50_000) : undefined;
  const result = await runAgent(scopedSpec, input, {
    ...options, turnId: options.turnId ?? `sub:${subagentId}`,
    requestId: options.requestId ? `${options.requestId}-sub-${subagentId}` : `sub-${subagentId}`,
    ...(signal ? { signal } : {}), ...(budget?.timeoutMs !== undefined ? { turnTimeoutMs: budget.timeoutMs } : {}),
    ...(budget?.maxTokens !== undefined ? { maxTokens: budget.maxTokens } : {}), ...(ledger ? { effectLedger: ledger } : {}),
  });
  options.parentUsage?.addRaw(result.usage);
  return { ...result, subagentId, telemetry: result.state.roundTelemetry ?? [] };
}
