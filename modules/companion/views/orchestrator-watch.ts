import watchFact from '../facts/orchestrator-watch.ts';

export const orchestratorWatchType = watchFact.type;
export const orchestratorWatch = watchFact.schema.parse;
export const upsertOrchestratorWatchCommand = 'companion.upsertOrchestratorWatch';
export const resolveOrchestratorWatchCommand = 'companion.resolveOrchestratorWatch';

export type OrchestratorWatch = ReturnType<typeof orchestratorWatch>;
export type OrchestratorWatchTrigger = OrchestratorWatch['trigger'];
export type OrchestratorWatchStatus = OrchestratorWatch['status'];

export function watchWakeAtMs(watch: OrchestratorWatch): number | undefined {
  return watch.status === 'pending' && watch.fireAtMs !== undefined && watch.fireAtMs <= watch.expiresAtMs ? watch.fireAtMs : undefined;
}

export function watchMatchesEvent(watch: OrchestratorWatch, event: { readonly kind: string }, nowMs: number): boolean {
  return watch.status === 'pending' && nowMs < watch.expiresAtMs && watch.trigger.kind === 'on_event_kind' && watch.trigger.eventKinds.includes(event.kind);
}
