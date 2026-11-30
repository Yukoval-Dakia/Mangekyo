import type { AuthoringWitnessInput } from '@mangekyo/module-content/facts/textbook-authoring';
import {
  commandId,
  createAuthorizedFactReader,
  factId,
  isFactNotFound,
  readLatestCompletedEffect,
  stableId,
  type CommandHandler,
  type DbTransaction,
  type FactId,
  type FactSnapshot,
  type Json,
  type LearnerId,
  type ReadContext,
  type ReadTransaction,
  type SlotRef,
  type Tick,
} from '@mangekyo/kernel';
import {
  buildMaintenanceContext,
  extractMaintenanceInputFromFlow,
  planMaintenanceActions,
  type MaintenanceContext,
  type MaintenanceConceptUse,
  type MaintenanceProposal,
} from './maintenance-policy.ts';
import { MAX_MAINTENANCE_BUDGET_RATIO } from './living-mine-radar.ts';
import { runLivingMineMaintenanceAddons, scanForegroundActive, scanStickyFactIds } from './living-mine-host.ts';
import { researchPurpose } from './research.ts';

export const MAINTENANCE_LABEL = 'knowledge-maintenance-v1';
export const MAINTENANCE_CALL_LABEL = 'knowledge-maintenance-call-v1';

export const skipMaintenance = (reason: string) => ({
  ran: false as const,
  reason,
  proposedEdges: 0,
  prepNoteId: null,
  proposedTextbookUpdates: 0,
  authoredQuestions: 0,
  gardenedQuestionMeta: 0,
  compressedEmergencyCards: 0,
  reinterpretedAttempts: 0,
});

export type PricedMaintenanceOutcome =
  | { outcome: 'ok'; value: Json }
  | { outcome: 'refunded'; code: string; message: string }
  | { outcome: 'failed'; code: string; message: string };

export type MaintenanceStudioPorts<Provider, Snap, Candidate, SelectedGap> = {
  readonly learner: LearnerId;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly tx: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  readonly handle: (req: { actor: 'companion'; purpose: string; type: string; id: ReturnType<typeof commandId>; input: Json }) => Promise<{ state: string }>;
  readonly makeRunKey: (currentDate: string, nowMs: number) => string;
  readonly makeError: (status: number, message: string, code?: string) => Error;
  readonly resolveProvider: (force: boolean) => Promise<{ provider: Provider; maySend: (fact: FactSnapshot) => boolean } | { skipReason: string }>;
  readonly isZeroCost: (provider: Provider) => boolean;
  readonly activeProviderId: (provider: Provider) => string;
  readonly carePaused: (tx: ReadTransaction, nowMs: number) => Promise<boolean>;
  readonly retentionDays?: number;
  readonly currentResearchSettings: (tx: ReadTransaction) => Promise<{
    enabled: boolean;
    revision: number;
    scoutBudget?: { route: string; maxPerCallMicros: number; limitMicros: number; maxRetentionDays: number; expiresAtMs: number } | null;
  } | null>;
  readonly backgroundGate: (tx: ReadTransaction, fact: FactSnapshot) => Promise<boolean>;
  readonly loadFlow: (
    tx: ReadTransaction,
    opts: { purpose: string; maySend: (fact: FactSnapshot) => boolean; include?: (tx: ReadTransaction, fact: FactSnapshot) => Promise<boolean> },
  ) => Promise<{ snap: Snap; snapshots: ReadonlyMap<string, FactSnapshot> }>;
  readonly extractFlowInput: (
    snap: Snap,
    meta: { currentDate: string; nowMs: number; lastRunAtMs: number | null; lastRunTick: string | null; accessEpochs: Map<string, string> },
  ) => Parameters<typeof buildMaintenanceContext>[0];
  readonly collectGardenCandidates: (
    tx: ReadTransaction,
    snapshots: ReadonlyMap<string, FactSnapshot>,
    teachingIds: Set<string>,
    readPurpose: string,
    teachingRead: ReturnType<typeof createAuthorizedFactReader>,
    force: boolean,
  ) => Promise<Candidate[]>;
  readonly selectForGardening: (candidates: Candidate[], force: boolean) => readonly SelectedGap[];
  readonly runPricedEffect: (params: {
    runKey: string;
    step: string;
    input: Json;
    slots: number;
    force: boolean;
    readPurpose: string;
    snapshots: ReadonlyMap<string, FactSnapshot>;
    maySend: (fact: FactSnapshot) => boolean;
    charge: {
      route: string;
      maxPerCallMicros: number;
      limitMicros: number;
      maintenanceLimitMicros: number;
      settingsRevision: number;
    } | null;
    nowMs: () => number;
    invokeModel: (providerEffectId: string) => Promise<Json>;
  }) => Promise<PricedMaintenanceOutcome | undefined>;
  readonly invokeAgent: (context: MaintenanceContext, provider: Provider, effectId: string) => Promise<{
    proposal: MaintenanceProposal;
    usage: { model: string; reportedModel?: string; inputTokens?: number; outputTokens?: number; durationMs: number };
  }>;
  readonly verifyQuestion: (draft: { title: string; prompt: string; answer: string }, provider: Provider, effectId: string) => Promise<{ status: string } & Record<string, unknown>>;
  readonly buildTextbookRevisionProposal: (
    snapshots: ReadonlyMap<string, FactSnapshot>,
    update: ReturnType<typeof planMaintenanceActions>['textbookUpdates'][number],
  ) => Promise<{ type: string; key: string; input: Json } | undefined>;
  readonly buildAuthoredQuestionCmds: (
    snapshots: ReadonlyMap<string, FactSnapshot>,
    draft: ReturnType<typeof planMaintenanceActions>['questionDrafts'][number],
    verification: Record<string, unknown>,
    force: boolean,
  ) => Promise<readonly { key: string; type: string; input: Json }[]>;
  readonly runGardenStep: (
    selected: SelectedGap,
    snapshots: ReadonlyMap<string, FactSnapshot>,
    provider: Provider,
    pricedCall: (step: string, input: Json, invoke: (effectId: string) => Promise<Json>, slots?: number) => Promise<PricedMaintenanceOutcome | undefined>,
    readPurpose: string,
  ) => Promise<{ proposed: boolean; inputTokens: number; outputTokens: number; durationMs: number }>;
  readonly compressCard: Parameters<typeof runLivingMineMaintenanceAddons>[0]['compress'];
  readonly reinterpretAttempts: Parameters<typeof runLivingMineMaintenanceAddons>[0]['reinterpret'];
  readonly buildTextbookCommands: Parameters<typeof runLivingMineMaintenanceAddons>[0]['buildCommands'];
  readonly authoringWitnesses: (snapshots: ReadonlyMap<string, FactSnapshot>, ids: Iterable<string>) => AuthoringWitnessInput[];
  readonly recordCompleted: (tx: DbTransaction, tick: Tick, record: {
    ownerKind: 'session';
    ownerId: string;
    stepKey: string;
    label: string;
    providerEffectId: string;
    input: Json;
    result: Json;
  }) => Promise<void>;
  readonly executeHandler?: CommandHandler;
};

export async function runKnowledgeMaintenanceHost<Provider, Snap, Candidate, SelectedGap>(
  ports: MaintenanceStudioPorts<Provider, Snap, Candidate, SelectedGap>,
  options: { force?: boolean; now: () => Date },
) {
  const force = options.force === true;
  const nowMs = options.now().getTime();
  const readPurpose = force ? 'teaching' : researchPurpose;
  const currentDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
  }).format(new Date(nowMs));

  const resolved = await ports.resolveProvider(force);
  if ('skipReason' in resolved) return skipMaintenance(resolved.skipReason);
  const { provider, maySend } = resolved;

  const prepared = await ports.snapshot(async tx => {
    if (await ports.carePaused(tx, nowMs)) return skipMaintenance('care_paused');
    if (!force && await scanForegroundActive(tx)) return skipMaintenance('yielded_to_foreground');
    const settings = force ? null : await ports.currentResearchSettings(tx);
    if (!force && !settings?.enabled) return skipMaintenance('research_disabled');
    const budget = settings?.scoutBudget;
    const zeroCost = ports.isZeroCost(provider);
    if (!force && !zeroCost && budget && (ports.retentionDays === undefined || ports.retentionDays > budget.maxRetentionDays)) {
      return skipMaintenance('retention_not_authorized');
    }
    const maintenanceLimit = !force && !zeroCost && budget && budget.maxPerCallMicros > 0 && budget.expiresAtMs > nowMs
      ? BigInt(budget.limitMicros) / BigInt(Math.round(1 / MAX_MAINTENANCE_BUDGET_RATIO))
      : null;
    const paidBudget = maintenanceLimit !== null && budget && maintenanceLimit >= BigInt(budget.maxPerCallMicros)
      ? {
          route: budget.route,
          maxPerCallMicros: budget.maxPerCallMicros,
          limitMicros: budget.limitMicros,
          maintenanceLimitMicros: Number(maintenanceLimit),
          settingsRevision: settings!.revision,
        }
      : null;
    const include = force ? undefined : (txInner: ReadTransaction, fact: FactSnapshot) => ports.backgroundGate(txInner, fact);
    const [{ snap, snapshots }, stickyIds] = await Promise.all([
      ports.loadFlow(tx, { purpose: readPurpose, maySend, ...(include ? { include } : {}) }),
      scanStickyFactIds(tx),
    ]);
    const conceptUses = new Map<string, MaintenanceConceptUse>();
    const accessEpochs = new Map<string, string>();
    const teachingIds = new Set<string>();
    for (const [id, s] of snapshots) {
      conceptUses.set(id, { id, rev: s.ref.rev, accessEpoch: s.accessEpoch });
      accessEpochs.set(id, s.accessEpoch);
      if (s.purpose.includes('teaching') || s.purpose.includes('all')) teachingIds.add(id);
    }
    const last = await readLatestCompletedEffect(tx, MAINTENANCE_LABEL);
    const lastRes = last?.result as { ranAtMs?: number } | undefined;
    const context = buildMaintenanceContext(
      ports.extractFlowInput(snap, {
        currentDate,
        nowMs,
        lastRunAtMs: lastRes?.ranAtMs ?? null,
        lastRunTick: last?.endedTick ?? null,
        accessEpochs,
      }),
      force ? { minIntervalMs: 0, idleCooldownMs: 0, force: true } : {},
    );
    if (!context) return skipMaintenance('no_maintenance_needed');
    const teachingRead = createAuthorizedFactReader(tx, readPurpose, maySend);
    const gardenCandidates = await ports.collectGardenCandidates(tx, snapshots, teachingIds, readPurpose, teachingRead, force);
    return { ran: true as const, context, conceptUses, paidBudget, teachingIds, snapshots, stickyIds, gardenCandidates };
  });

  if (prepared.ran === false) return prepared;
  const { context, conceptUses, paidBudget, teachingIds, snapshots, stickyIds, gardenCandidates } = prepared;
  const charge = !force && !ports.isZeroCost(provider) ? paidBudget : null;
  if (!force && !ports.isZeroCost(provider) && !charge) return skipMaintenance('paid_budget_required');
  if (charge && charge.route !== ports.activeProviderId(provider)) return skipMaintenance('budget_route_mismatch');

  const gardenUsage = { inputTokens: 0, outputTokens: 0, durationMs: 0 };
  const runKey = ports.makeRunKey(currentDate, nowMs);
  const pricedCall = (step: string, input: Json, invokeModel: (providerEffectId: string) => Promise<Json>, slots = 1) =>
    ports.runPricedEffect({
      runKey,
      step,
      input,
      slots,
      force,
      readPurpose,
      snapshots,
      maySend,
      charge,
      nowMs: () => options.now().getTime(),
      invokeModel,
    });

  const agentEffect = await pricedCall(
    'agent',
    { trigger: context.trigger, force, currentDate },
    effectId => ports.invokeAgent(context, provider, effectId) as Promise<Json>,
  );
  if (!agentEffect) return skipMaintenance(charge ? 'paid_budget_required' : 'effect_outcome_unknown');
  if (agentEffect.outcome !== 'ok') {
    if (!force) return skipMaintenance(agentEffect.code);
    const unavail = agentEffect.outcome === 'refunded';
    throw ports.makeError(unavail ? 503 : 502, agentEffect.message, unavail ? 'model_unavailable' : agentEffect.code);
  }

  const result = agentEffect.value as Awaited<ReturnType<typeof ports.invokeAgent>>;
  const plan = planMaintenanceActions(result.proposal, context, {
    conceptUses,
    pageUses: conceptUses,
    purpose: force ? 'teaching' : 'storage',
  });

  let proposedEdges = 0;
  let prepNoteId: string | null = null;
  let proposedTextbookUpdates = 0;
  let authoredQuestions = 0;
  let gardenedQuestionMeta = 0;

  for (const edge of plan.edgeProposals) {
    const edgePurpose = force || (teachingIds.has(edge.fromId) && teachingIds.has(edge.toId) && edge.payload.edge.sourceUses.every(u => teachingIds.has(u.id)))
      ? 'teaching'
      : 'storage';
    try {
      const saved = await ports.handle({
        actor: 'companion',
        purpose: readPurpose,
        type: edge.commandType,
        id: commandId(stableId('knowledge-maintenance', edge.dedupKey)),
        input: { id: factId(stableId('knowledge-maintenance-edge', edge.dedupKey)), ...edge.payload, purpose: edgePurpose },
      });
      if (saved.state === 'proposed') proposedEdges += 1;
    } catch { /* ignore individual edge conflict */ }
  }

  if (plan.prepNote) {
    const candidatePrepId = factId(stableId('knowledge-maintenance-prep', plan.prepNote.dedupKey));
    const prepPurpose = force || plan.prepNote.basis.every(u => teachingIds.has(u.id)) ? 'teaching' : 'storage';
    try {
      const saved = await ports.handle({
        actor: 'companion',
        purpose: readPurpose,
        type: 'activity.saveWorkspaceEntry',
        id: commandId(stableId('knowledge-maintenance-prep-cmd', plan.prepNote.dedupKey)),
        input: {
          id: candidatePrepId,
          purpose: prepPurpose,
          entry: {
            kind: 'page',
            title: plan.prepNote.title,
            body: `${plan.prepNote.summary}\n\n${plan.prepNote.actionSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`.trim(),
            tags: ['maintenance', 'prep-note'],
            links: [],
          },
          basis: plan.prepNote.basis.map(u => ({ id: u.id, rev: u.rev, epoch: u.accessEpoch })),
        },
      });
      if (saved.state === 'done') prepNoteId = candidatePrepId;
    } catch { /* ignore duplicate prep note */ }
  }

  for (const update of plan.textbookUpdates) {
    try {
      const prop = await ports.buildTextbookRevisionProposal(snapshots, update);
      if (!prop) continue;
      const tbRes = await ports.handle({
        actor: 'companion',
        purpose: readPurpose,
        type: prop.type,
        id: commandId(stableId('knowledge-maintenance-tb', prop.key)),
        input: prop.input,
      });
      if (tbRes.state === 'proposed') proposedTextbookUpdates += 1;
    } catch { /* ignore textbook conflict */ }
  }

  for (const draft of plan.questionDrafts) {
    const qPurpose = force ? 'teaching' : readPurpose;
    if (!ports.authoringWitnesses(snapshots, [draft.conceptId]).length) continue;
    const verificationEffect = await pricedCall(
      `verify:${draft.dedupKey}`,
      { draft: draft.dedupKey, slots: 2 },
      effectId => ports.verifyQuestion({ title: draft.prompt.slice(0, 80), prompt: draft.prompt, answer: draft.answer }, provider, effectId) as Promise<Json>,
      2,
    );
    if (verificationEffect?.outcome !== 'ok') continue;
    const verification = verificationEffect.value as { status: string } & Record<string, unknown>;
    if (verification.status !== 'verified') continue;
    try {
      const commands = await ports.buildAuthoredQuestionCmds(snapshots, draft, verification, force);
      for (const cmd of commands) {
        const res = await ports.handle({
          actor: 'companion',
          purpose: cmd.type === 'content.saveQuestion' ? readPurpose : qPurpose,
          id: commandId(stableId('knowledge-maintenance-q', draft.dedupKey, cmd.key)),
          type: cmd.type,
          input: cmd.input,
        });
        if (cmd.type === 'content.saveQuestion' && res.state === 'done') authoredQuestions += 1;
      }
    } catch { /* ignore single authored question failure */ }
  }

  const addons = await runLivingMineMaintenanceAddons({
    snapshots,
    stickyIds,
    purpose: readPurpose,
    teachingIds,
    nowMs,
    witnesses: ids => ports.authoringWitnesses(snapshots, ids),
    pricedCall: pricedCall as never,
    executeCommand: (key, type, input) => ports.handle({ actor: 'companion', purpose: readPurpose, type, id: commandId(key), input }),
    compress: ports.compressCard,
    compressionPurpose: force ? 'teaching' : 'storage',
    reinterpret: ports.reinterpretAttempts,
    buildCommands: ports.buildTextbookCommands,
  });

  for (const selected of ports.selectForGardening(gardenCandidates, force)) {
    try {
      const stepOut = await ports.runGardenStep(selected, snapshots, provider, pricedCall, readPurpose);
      gardenUsage.inputTokens += stepOut.inputTokens;
      gardenUsage.outputTokens += stepOut.outputTokens;
      gardenUsage.durationMs += stepOut.durationMs;
      if (stepOut.proposed) gardenedQuestionMeta += 1;
    } catch { /* ignore single meta gardening failure */ }
  }

  const { model, reportedModel, inputTokens, outputTokens, durationMs } = result.usage;
  await ports.tx(tx =>
    tx.withLearnerWrite(tick =>
      ports.recordCompleted(tx, tick, {
        ownerKind: 'session',
        ownerId: `maintenance:${runKey}`,
        stepKey: MAINTENANCE_LABEL,
        label: MAINTENANCE_LABEL,
        providerEffectId: `maintenance:${runKey}`,
        input: { trigger: context.trigger, force, currentDate },
        result: {
          model,
          ...(reportedModel ? { reportedModel } : {}),
          ...(gardenUsage.inputTokens ? { inputTokens: (inputTokens ?? 0) + gardenUsage.inputTokens } : inputTokens !== undefined ? { inputTokens } : {}),
          ...(gardenUsage.outputTokens ? { outputTokens: (outputTokens ?? 0) + gardenUsage.outputTokens } : outputTokens !== undefined ? { outputTokens } : {}),
          durationMs: durationMs + gardenUsage.durationMs,
          route: 'knowledge-maintenance',
          ranAtMs: nowMs,
          proposedEdges,
          prepNoteId,
          proposedTextbookUpdates,
          authoredQuestions,
          gardenedQuestionMeta,
          compressedEmergencyCards: addons.compressedEmergencyCards,
          reinterpretedAttempts: addons.reinterpretedAttempts,
          liveOverlayProposals: addons.liveOverlayProposals,
          rationale: plan.rationale,
        } as Json,
      }),
    ),
  );

  return {
    ran: true as const,
    reason: context.trigger,
    rationale: plan.rationale,
    proposedEdges,
    prepNoteId,
    proposedTextbookUpdates,
    authoredQuestions,
    gardenedQuestionMeta,
    compressedEmergencyCards: addons.compressedEmergencyCards,
    reinterpretedAttempts: addons.reinterpretedAttempts,
  };
}

export function extractAttemptItemDurations(snapshots: Iterable<FactSnapshot>, questionId: FactId): number[] {
  const durations: number[] = [];
  for (const attempt of snapshots) {
    if (attempt.type !== 'activity.workbookAttempt') continue;
    const data = attempt.value as Record<string, unknown>;
    const paper = data.paper as Record<string, unknown> | undefined;
    const paperQuestions = Array.isArray(paper?.questions)
      ? paper.questions.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      : [];
    const itemIds = paperQuestions
      .filter(item => item.sourceQuestionRef && (item.sourceQuestionRef as Record<string, unknown>).id === questionId)
      .map(item => item.id)
      .filter((id): id is string => typeof id === 'string');
    const pacing = data.pacing as Record<string, unknown> | undefined;
    const items = Array.isArray(pacing?.items) ? (pacing.items as Record<string, unknown>[]) : [];
    for (const item of items) {
      if (itemIds.includes(String(item.questionId)) && typeof item.effectiveDurationMs === 'number') {
        durations.push(item.effectiveDurationMs);
      }
    }
    if (!items.length && itemIds.length && typeof data.effectiveDurationMs === 'number') {
      durations.push(data.effectiveDurationMs / Math.max(1, paperQuestions.length));
    }
  }
  return durations;
}

export async function shouldSkipNeedsReview(
  readVerification: (slot: SlotRef, opts: { mode: 'following' }) => Promise<{ outcome?: unknown } | undefined>,
  learner: LearnerId,
  slotType: string,
  key: string,
): Promise<boolean> {
  const verification = await readVerification({ learner, type: slotType, key }, { mode: 'following' }).catch(() => undefined);
  const outcome = verification?.outcome as { kind?: string; value?: { status?: string } } | undefined;
  return outcome?.kind === 'value' && outcome.value?.status === 'needs-review';
}

export { isFactNotFound };
