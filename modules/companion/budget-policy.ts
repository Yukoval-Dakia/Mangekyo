export type BudgetTrack = 'active' | 'background';
export type BudgetMetering = 'metered' | 'unmetered';
export type EffectLedgerState = 'started' | 'done' | 'unknown';
export type BudgetDenyReason = 'background_budget_unconfigured' | 'parent_cap_exceeded' | 'track_cap_exceeded' | 'subtask_cap_exceeded' | 'invalid_amount';
export type DualTrackBudgetConfig = { readonly activeLimitUsdMicros?: number | null; readonly backgroundLimitUsdMicros?: number | null; readonly unmeteredRoutes?: readonly string[] };
export type DualTrackBudgetPolicy = { readonly activeLimitUsdMicros: number | null; readonly backgroundLimitUsdMicros: number; readonly unmeteredRoutes: readonly string[] };
export type BudgetEffectEntry = { readonly track: BudgetTrack; readonly state: EffectLedgerState; readonly reservedUsdMicros: number; readonly actualUsdMicros?: number | null; readonly route?: string | null; readonly metering?: BudgetMetering; readonly rootTaskId?: string | null };
export type TrackBudgetUsage = { readonly track: BudgetTrack; readonly limitUsdMicros: number | null; readonly settledUsdMicros: number; readonly heldUsdMicros: number; readonly unknownUsdMicros: number; readonly unknownEffectCount: number; readonly occupiedUsdMicros: number; readonly remainingUsdMicros: number | null };
export type SubtaskBudgetRequest = { readonly id: string; readonly reserveUsdMicros: number; readonly route?: string | null; readonly metering?: BudgetMetering; readonly subtaskLimitUsdMicros?: number | null };
export type SubtaskBudgetDecision = { readonly id: string; readonly allowed: boolean; readonly metering: BudgetMetering; readonly reservedUsdMicros: number; readonly reason?: BudgetDenyReason };
export type SubtaskReservationInput = { readonly policy: DualTrackBudgetPolicy; readonly track: BudgetTrack; readonly effects: readonly BudgetEffectEntry[]; readonly requests: readonly SubtaskBudgetRequest[]; readonly parentLimitUsdMicros?: number | null; readonly rootTaskId?: string | null };
export type SubtaskReservationResult = { readonly track: BudgetTrack; readonly usage: TrackBudgetUsage; readonly decisions: readonly SubtaskBudgetDecision[]; readonly totalReservedUsdMicros: number; readonly remainingTrackUsdMicros: number | null; readonly remainingParentUsdMicros: number | null };

export const DEFAULT_BACKGROUND_BUDGET_USD_MICROS = 0;
const LOCAL_ROUTE = /^(?:local|deterministic|builtin|offline|unmetered)(?:$|[/:])/;
const isMicros = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const toMicros = (v: number | null | undefined, fallback = 0): number => (isMicros(v) ? v : fallback);

export const normalizeBudgetPolicy = (config?: DualTrackBudgetConfig): DualTrackBudgetPolicy => ({
  activeLimitUsdMicros: config?.activeLimitUsdMicros == null ? null : toMicros(config.activeLimitUsdMicros, 0),
  backgroundLimitUsdMicros: toMicros(config?.backgroundLimitUsdMicros, DEFAULT_BACKGROUND_BUDGET_USD_MICROS),
  unmeteredRoutes: (config?.unmeteredRoutes ?? []).map(r => r.trim().toLowerCase()).filter(Boolean),
});

export function classifyBudgetRoute(route: string | null | undefined, unmeteredRoutes: readonly string[] = []): BudgetMetering {
  const norm = typeof route === 'string' ? route.trim().toLowerCase() : '';
  return norm && (LOCAL_ROUTE.test(norm) || unmeteredRoutes.some(r => r.trim().toLowerCase() === norm)) ? 'unmetered' : 'metered';
}

export function summarizeTrackBudget(policy: DualTrackBudgetPolicy, track: BudgetTrack, effects: readonly BudgetEffectEntry[]): TrackBudgetUsage {
  let settled = 0, held = 0, unknown = 0, unknownCount = 0;
  for (const e of effects) {
    if (e.track !== track || (e.metering ?? classifyBudgetRoute(e.route, policy.unmeteredRoutes)) === 'unmetered') continue;
    const reserved = toMicros(e.reservedUsdMicros, 0);
    if (e.state === 'done' && isMicros(e.actualUsdMicros)) settled += e.actualUsdMicros;
    else { held += reserved; if (e.state !== 'started') { unknown += reserved; unknownCount += 1; } }
  }
  const limit = track === 'background' ? policy.backgroundLimitUsdMicros : policy.activeLimitUsdMicros;
  return { track, limitUsdMicros: limit, settledUsdMicros: settled, heldUsdMicros: held, unknownUsdMicros: unknown,
    unknownEffectCount: unknownCount, occupiedUsdMicros: settled + held, remainingUsdMicros: limit === null ? null : Math.max(0, limit - settled - held) };
}

export function reserveSubtaskBudgets(input: SubtaskReservationInput): SubtaskReservationResult {
  const usage = summarizeTrackBudget(input.policy, input.track, input.effects);
  const parentOccupied = summarizeTrackBudget(input.policy, input.track, input.rootTaskId == null ? input.effects : input.effects.filter(e => e.rootTaskId === input.rootTaskId)).occupiedUsdMicros;
  let trackAvail = usage.remainingUsdMicros, totalReserved = 0;
  let parentAvail = input.parentLimitUsdMicros == null ? null : Math.max(0, toMicros(input.parentLimitUsdMicros, 0) - parentOccupied);
  const decisions: SubtaskBudgetDecision[] = [];
  for (const req of input.requests) {
    const metering = req.metering ?? classifyBudgetRoute(req.route, input.policy.unmeteredRoutes);
    const deny = (reason: BudgetDenyReason) => decisions.push({ id: req.id, allowed: false, metering, reservedUsdMicros: 0, reason });
    if (metering === 'unmetered') { decisions.push({ id: req.id, allowed: true, metering, reservedUsdMicros: 0 }); continue; }
    if (!isMicros(req.reserveUsdMicros)) { deny('invalid_amount'); continue; }
    if (input.track === 'background' && input.policy.backgroundLimitUsdMicros === 0) { deny('background_budget_unconfigured'); continue; }
    if (req.subtaskLimitUsdMicros != null && req.reserveUsdMicros > toMicros(req.subtaskLimitUsdMicros, 0)) { deny('subtask_cap_exceeded'); continue; }
    if (parentAvail !== null && req.reserveUsdMicros > parentAvail) { deny('parent_cap_exceeded'); continue; }
    if (trackAvail !== null && req.reserveUsdMicros > trackAvail) { deny('track_cap_exceeded'); continue; }
    if (parentAvail !== null) parentAvail -= req.reserveUsdMicros;
    if (trackAvail !== null) trackAvail -= req.reserveUsdMicros;
    totalReserved += req.reserveUsdMicros;
    decisions.push({ id: req.id, allowed: true, metering, reservedUsdMicros: req.reserveUsdMicros });
  }
  return { track: input.track, usage, decisions, totalReservedUsdMicros: totalReserved, remainingTrackUsdMicros: trackAvail, remainingParentUsdMicros: parentAvail };
}
