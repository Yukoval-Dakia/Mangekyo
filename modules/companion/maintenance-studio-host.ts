import type { AuthoringWitnessInput } from '@mangekyo/module-content/facts/textbook-authoring';
import {
  commandId,
  createAuthorizedFactReader,
  factId,
  isFactNotFound,
  readLatestCompletedEffect,
  stableId,
  type CommandHandler,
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
  chooseTextbookMaintenanceTarget,
  DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS,
  DEFAULT_MAINTENANCE_MIN_INTERVAL_MS,
  extractMaintenanceInputFromFlow,
  planMaintenanceActions,
  type MaintenanceContext,
  type MaintenanceConceptUse,
  type MaintenanceProposal, type TextbookLearningGoal, type TextbookMaintenanceTarget,
} from '@mangekyo/module-plan/facts/maintenance-policy';
import { runLivingMineMaintenanceAddons, scanForegroundActive, scanStickyFactIds } from './living-mine-host.ts';
import { type ResearchPace } from './research.ts';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/facts/record-flow';

export const MAINTENANCE_LABEL = 'knowledge-maintenance-v1';
export const MAINTENANCE_CALL_LABEL = 'knowledge-maintenance-call-v1';

export const skipMaintenance = (reason: string) => ({
  ran: false as const,
  reason,
  proposedEdges: 0,
  prepNoteId: null,
  proposedTextbookUpdates: 0,
  authoredTextbookPages: 0,
  authoredQuestions: 0,
  gardenedQuestionMeta: 0,
  compressedEmergencyCards: 0,
  reinterpretedAttempts: 0,
});

export type MaintenanceModelOutcome =
  | { outcome: 'ok'; value: Json }
  | { outcome: 'unavailable'; code: string; message: string }
  | { outcome: 'failed'; code: string; message: string };

export type MaintenanceStudioPorts<Provider, Snap, Candidate, SelectedGap> = {
  readonly learner: LearnerId;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly handle: (req: { actor: 'companion'; purpose: string; type: string; id: ReturnType<typeof commandId>; input: Json }) => Promise<{ state: string }>;
  readonly makeRunKey: (currentDate: string, nowMs: number) => string;
  readonly makeError: (status: number, message: string, code?: string) => Error;
  readonly resolveProvider: (force: boolean) => Promise<{ provider: Provider; maySend: (fact: FactSnapshot) => boolean } | { skipReason: string }>;
  readonly carePaused: (tx: ReadTransaction, nowMs: number) => Promise<boolean>;
  readonly currentResearchSettings: (tx: ReadTransaction) => Promise<{ enabled: boolean; revision: number; pace: ResearchPace; retentionDays: number } | null>;
  readonly shelfEmpty: (tx: ReadTransaction) => Promise<boolean>;
  readonly currentGoal: (tx: ReadTransaction) => Promise<TextbookLearningGoal | undefined>;
  readonly backgroundGate: (tx: ReadTransaction, fact: FactSnapshot, maySend: (fact: FactSnapshot) => boolean, force: boolean) => Promise<boolean>;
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
  readonly runModelEffect: (params: {
    runKey: string;
    step: string;
    input: Json;
    force: boolean;
    settingsRevision: number;
    readPurpose: string;
    snapshots: ReadonlyMap<string, FactSnapshot>;
    maySend: (fact: FactSnapshot) => boolean;
    nowMs: () => number;
    invokeModel: (providerEffectId: string) => Promise<Json>;
  }) => Promise<MaintenanceModelOutcome | undefined>;
  readonly invokeAgent: (context: MaintenanceContext, provider: Provider, effectId: string) => Promise<{
    proposal: MaintenanceProposal;
    usage: { model: string; reportedModel?: string; inputTokens?: number; outputTokens?: number; durationMs: number };
  }>;
  readonly verifyQuestion: (draft: { title: string; prompt: string; answer: string }, provider: Provider, effectId: string) => Promise<{ status: string } & Record<string, unknown>>;
  readonly authorTextbookPage: (
    creation: ReturnType<typeof planMaintenanceActions>['textbookCreations'][number],
    provider: Provider,
    effectId: string,
    snap: Snap,
  ) => Promise<{ draft: Json; witnesses: readonly string[] } | undefined>;
  readonly buildTextbookCreationCommands: (opts: {
    creation: ReturnType<typeof planMaintenanceActions>['textbookCreations'][number];
    draft: Json;
    purpose: 'storage' | 'teaching';
    witnesses: readonly string[];
    snapshots: ReadonlyMap<string, FactSnapshot>;
  }) => Promise<readonly { key: string; type: string; input: Json }[]>;
  readonly publishTextbookCreation: (
    target: TextbookMaintenanceTarget, key: string, commands: readonly { key: string; type: string; input: Json }[],
    snapshots: ReadonlyMap<string, FactSnapshot>, nowMs: number,
  ) => Promise<boolean>;
  readonly updateTextbook: (
    snapshots: ReadonlyMap<string, FactSnapshot>, update: ReturnType<typeof planMaintenanceActions>['textbookUpdates'][number],
    target?: TextbookMaintenanceTarget,
  ) => Promise<'done' | 'proposed' | undefined>;
  readonly onTextbookStart: (target: TextbookMaintenanceTarget) => void;
  readonly onTextbookEnd: () => void;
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
    modelCall: (step: string, input: Json, invoke: (effectId: string) => Promise<Json>) => Promise<MaintenanceModelOutcome | undefined>,
    readPurpose: string,
  ) => Promise<{ proposed: boolean; inputTokens: number; outputTokens: number; durationMs: number }>;
  readonly compressCard: Parameters<typeof runLivingMineMaintenanceAddons>[0]['compress'];
  readonly reinterpretAttempts: Parameters<typeof runLivingMineMaintenanceAddons>[0]['reinterpret'];
  readonly buildTextbookCommands: Parameters<typeof runLivingMineMaintenanceAddons>[0]['buildCommands'];
  readonly authoringWitnesses: (snapshots: ReadonlyMap<string, FactSnapshot>, ids: Iterable<string>) => AuthoringWitnessInput[];
  readonly recordCompleted: (record: {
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

export async function runKnowledgeMaintenanceHost<Provider, Snap extends FlowGraphSnapshot, Candidate, SelectedGap>(
  ports: MaintenanceStudioPorts<Provider, Snap, Candidate, SelectedGap>,
  options: { force?: boolean; now: () => Date },
) {
  const force = options.force === true;
  const nowMs = options.now().getTime();
  const readPurpose = 'teaching';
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
    if (settings?.enabled === false) return skipMaintenance('research_disabled');
    const include = (txInner: ReadTransaction, fact: FactSnapshot) => ports.backgroundGate(txInner, fact, maySend, force);
    const [{ snap, snapshots }, stickyIds] = await Promise.all([
      ports.loadFlow(tx, { purpose: readPurpose, maySend, include }),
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
    const flow = ports.extractFlowInput(snap, {
        currentDate,
        nowMs,
        lastRunAtMs: lastRes?.ranAtMs ?? null,
      lastRunTick: last?.endedTick ?? null,
        accessEpochs,
    });
    const textbookTarget = force ? undefined : chooseTextbookMaintenanceTarget(snap, flow, await ports.shelfEmpty(tx), await ports.currentGoal(tx));
    const pace = settings?.pace ?? 'standard';
    const context = buildMaintenanceContext({ ...flow, ...(textbookTarget ? { textbookTarget } : {}) },
      force ? { minIntervalMs: 0, idleCooldownMs: 0, force: true } : {
        minIntervalMs: DEFAULT_MAINTENANCE_MIN_INTERVAL_MS * (pace === 'gentle' ? 2 : 1),
        idleCooldownMs: DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS * (pace === 'gentle' ? 2 : pace === 'active' ? 1 / 2 : 1),
      });
    if (!context) return skipMaintenance('no_maintenance_needed');
    const teachingRead = createAuthorizedFactReader(tx, readPurpose, maySend);
    const gardenCandidates = await ports.collectGardenCandidates(tx, snapshots, teachingIds, readPurpose, teachingRead, force);
    return { ran: true as const, context, conceptUses, teachingIds, snapshots, stickyIds, gardenCandidates, snap,
      settingsRevision: settings?.revision ?? 0 };
  });

  if (prepared.ran === false) return prepared;
  const { context, conceptUses, teachingIds, snapshots, stickyIds, gardenCandidates, snap, settingsRevision } = prepared;
  const gardenUsage = { inputTokens: 0, outputTokens: 0, durationMs: 0 };
  const runKey = ports.makeRunKey(currentDate, nowMs);
  const modelCall = (step: string, input: Json, invokeModel: (providerEffectId: string) => Promise<Json>) =>
    ports.runModelEffect({
      runKey,
      step,
      input,
      force,
      settingsRevision,
      readPurpose,
      snapshots,
      maySend,
      nowMs: () => options.now().getTime(),
      invokeModel,
    });

  if (context.textbookTarget) ports.onTextbookStart(context.textbookTarget);
  const agentEffect = await modelCall(
    'agent',
    { trigger: context.trigger, force, currentDate },
    effectId => ports.invokeAgent(context, provider, effectId) as Promise<Json>,
  );
  if (!agentEffect) return skipMaintenance('effect_outcome_unknown');
  if (agentEffect.outcome !== 'ok') {
    if (!force) return skipMaintenance(agentEffect.code);
    const unavail = agentEffect.outcome === 'unavailable';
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
  let authoredTextbookPages = 0;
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
    if (!force && context.textbookTarget?.pageId !== update.pageId) continue;
    const state = await ports.updateTextbook(snapshots, update, context.textbookTarget).catch(() => undefined);
    if (state) proposedTextbookUpdates += 1;
  }

  const creation = plan.textbookCreations[0];
  if (creation) {
    const authorEffect = await modelCall(
      `author-textbook:${creation.dedupKey}`,
      { creation: creation.dedupKey, title: creation.title, conceptIds: creation.conceptIds, startedAtMs: nowMs },
      effectId => ports.authorTextbookPage(creation, provider, effectId, snap) as Promise<Json>,
    );
    if (authorEffect?.outcome === 'ok') {
      const authored = authorEffect.value as { draft: Json; witnesses: readonly string[] };
      const teachingBasis = authored.witnesses.length > 0 && authored.witnesses.every(id => teachingIds.has(id));
      try {
        const commands = await ports.buildTextbookCreationCommands({
          creation, draft: authored.draft, purpose: force || teachingBasis ? 'teaching' : 'storage',
          witnesses: authored.witnesses, snapshots,
        });
        if (await ports.publishTextbookCreation(creation.target, creation.dedupKey, commands, snapshots, options.now().getTime())) authoredTextbookPages += 1;
      } catch { /* The source or chapter may have changed before publication. */ }
    }
  }
  ports.onTextbookEnd();

  for (const draft of plan.questionDrafts) {
    const qPurpose = force ? 'teaching' : readPurpose;
    if (!ports.authoringWitnesses(snapshots, [draft.conceptId]).length) continue;
    const verificationEffect = await modelCall(
      `verify:${draft.dedupKey}`,
      { draft: draft.dedupKey },
      effectId => ports.verifyQuestion({ title: draft.prompt.slice(0, 80), prompt: draft.prompt, answer: draft.answer }, provider, effectId) as Promise<Json>,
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

  const addons = authoredTextbookPages || proposedTextbookUpdates || context.textbookTarget ?
    { compressedEmergencyCards: 0, reinterpretedAttempts: 0, liveOverlayProposals: 0 } : await runLivingMineMaintenanceAddons({
    snapshots,
    stickyIds,
    purpose: readPurpose,
    teachingIds,
    nowMs,
    witnesses: ids => ports.authoringWitnesses(snapshots, ids),
    modelCall: modelCall as never,
    executeCommand: (key, type, input) => ports.handle({ actor: 'companion', purpose: readPurpose, type, id: commandId(key), input }),
    compress: ports.compressCard,
    compressionPurpose: force ? 'teaching' : 'storage',
    reinterpret: ports.reinterpretAttempts,
    buildCommands: ports.buildTextbookCommands,
  });

  for (const selected of ports.selectForGardening(gardenCandidates, force)) {
    try {
      const stepOut = await ports.runGardenStep(selected, snapshots, provider, modelCall, readPurpose);
      gardenUsage.inputTokens += stepOut.inputTokens;
      gardenUsage.outputTokens += stepOut.outputTokens;
      gardenUsage.durationMs += stepOut.durationMs;
      if (stepOut.proposed) gardenedQuestionMeta += 1;
    } catch { /* ignore single meta gardening failure */ }
  }

  const { model, reportedModel, inputTokens, outputTokens, durationMs } = result.usage;
  await ports.recordCompleted({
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
      authoredTextbookPages,
      authoredQuestions,
      gardenedQuestionMeta,
      compressedEmergencyCards: addons.compressedEmergencyCards,
      reinterpretedAttempts: addons.reinterpretedAttempts,
      liveOverlayProposals: addons.liveOverlayProposals,
    } as Json,
  });

  return {
    ran: true as const,
    reason: context.trigger,
    rationale: plan.rationale,
    proposedEdges,
    prepNoteId,
    proposedTextbookUpdates,
    authoredTextbookPages,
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
