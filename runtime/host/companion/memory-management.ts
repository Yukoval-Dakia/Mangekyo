import { propose_revision } from '../core/propose-revision.ts';
import { embedTextLocal } from '@mangekyo/executor-memory-engine/embedding-client';
import { evaluateLinkBeforeCreate } from '@mangekyo/executor-memory-engine/link-before-create';
import type { DeliveredToolRange } from '@mangekyo/teaching/learning-tools';
import { learningToolError } from '@mangekyo/teaching/tool-error';
import type { WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import {
  commandId,
  factId,
  isFactMemoryHeld,
  isFactUnavailable,
  isKernelErrorKind,
  listFactIds,
  listFactsStatus,
  readCurrentFactValues,
  readFactCommandBirth,
  recordCompletedEffect,
  type Db,
  type LoadedModule,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { studyTurn, studyTurnType, turnResearchPurpose } from '@mangekyo/module-activity/views/turn-values';
import { turnResearchAccess } from '@mangekyo/module-activity/views/study-values';
import { tryOr } from '@mangekyo/module-activity/views/validation';
import { setWorkspaceTeachingCommand } from '@mangekyo/module-activity/views/workspace-entry-values';
import {
  beliefReceiptAction,
  beliefToolFailure,
  checkedHypothesis,
  ClaimLookupRequired,
  directiveTarget,
  hypothesisRequest,
  managedUnderstanding,
  memoryReceipt,
  memoryRetrieveQuery,
  pendingMemoryReply,
  quoteFromTurn,
  saveBeliefCommand,
  turnClaimData,
  turnHypothesisData,
  turnMemoryAction,
  undoHypothesisCommand,
  validateDirectiveScope,
} from '@mangekyo/module-companion/views/belief';
import {
  bindSteerRead,
  claimEvidence,
  claimId,
  ClaimConfirmationRequired,
  ClaimInputError,
  claimRef,
  claimText,
  claimType,
  editableTurnDirective,
  manageClaimCommand,
  structuredClaim,
  undoClaimCommand,
} from '@mangekyo/module-companion/views/claim';
import { hiddenMemoryPurpose, manageMemoryAssertionCommand, memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { setMemoryHoldCommand } from '@mangekyo/module-companion/views/memory-keypoints';
import { mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import {
  extractDeliveredClaimRefs,
  isUndoToken,
  mergeDeliveredRanges,
  parseRevokeSourceInput,
} from '@mangekyo/module-companion/views/memory-slice';
import { extractedUnderstanding, type ActivityCitation } from '@mangekyo/module-companion/views/understanding';
import { learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { clientRequest, endpointCommand, openStudioEndpointHost, RequestError } from '../core/endpoint-kit.ts';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { createMemoryHoldChecker } from '../core/memory-holds.ts';
import {
  purpose, stableId, studioHost, studioLearner, studioModule, teachingRead, ulidExact,
} from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import { completeTurnStreamState as completeTurnStream } from '../core/stream-kit.ts';
import { hypothesisIsHead, checkMemoryClaimsCurrent, checkMemoryClaimsCurrentBatch } from '@mangekyo/module-companion/views/memory-claims';
import { openObjectiveCitations } from '@mangekyo/module-companion/views/objective-evidence';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { openHypothesisObject, type OpenedCurrentLearningObject } from '../knowledge/current-learning-object.ts';
import type { MemoryPacket } from '../knowledge/learner-context.ts';
import {
  acceptedSteers, openClaimEvidence, openFactWith, parseStoredClaim, queryCurrentMemoryClaims,
} from '../knowledge/claim-evidence.ts';
import {
  claimUndoToken,
  claimWitness,
  managedClaimEvidence,
  openClaimFact,
  openUnderstandingEvidence,
  readHiddenAssertionUndo,
  turnMemoryKey,
  undoableClaimCommands,
} from '../research/memory-overview.ts';

function buildManageExtractedInput(id: string, input: Record<string, unknown>) {
  if (input.action === 'toggle_sticky') {
    if (typeof input.sticky !== 'boolean') throw new ClaimInputError('锁定状态无效。');
    const { rev, accessEpoch } = claimRef({ id, rev: input.rev, accessEpoch: input.accessEpoch });
    return {
      status: input.sticky ? 'locked' as const : 'unlocked' as const,
      commandInput: { id, action: 'toggle-sticky' as const, rev, accessEpoch, sticky: input.sticky },
    };
  }
  if (input.action !== 'correct' && input.action !== 'forget') throw new ClaimInputError('记忆操作无效。');
  const { rev, accessEpoch } = claimRef({ id, rev: input.rev, accessEpoch: input.accessEpoch });
  return {
    status: input.action === 'forget' ? 'withdrawn' as const : 'corrected' as const,
    commandInput: input.action === 'forget'
      ? { id, action: 'hide-for-undo' as const, rev, accessEpoch }
      : { id, action: 'correct-extracted' as const, rev, accessEpoch, text: claimText(input.text, 600) },
  };
}

export function openMemoryManagement(db: Db, activity: LoadedModule, companion: LoadedModule) {
  const host = openStudioEndpointHost(db);
  const manageAssertion = host.boundHandler(
    [companion],
    createStudioCommandHooks({
      async afterFactsChanged(tx, _tick, changes) {
        for (const { ref, factType } of changes) {
          if (factType === memoryAssertionType && !(await hypothesisIsHead(tx, ref.id))) throw new ClaimInputError('已有后续核验。');
        }
      },
    }),
  );
  const revokeTurn = host.boundHandler(
    [activity],
    createStudioCommandHooks({
      async afterFactsChanged(tx, _tick, changes) {
        for (const change of changes) {
          if (change.factType !== studyTurnType) throw new ClaimInputError('目标不是同伴原话。');
          await completeTurnStream(tx, change.ref.id);
        }
      },
    }),
  );
  const translate = <T>(run: () => Promise<T>) =>
    run().catch(error => {
      if (isMemoryConflict(error) || isKernelErrorKind(error, 'revision_conflict'))
        throw new RequestError(409, '记忆或依据已变化，请刷新后再试。');
      throw error;
    });
  const claimHandler = (check: (tx: ReadTransaction) => Promise<void>) =>
    host.boundHandler([companion], createStudioCommandHooks({ afterFactsChanged: check }));

  return {
    async list(before: string | null) {
      if (before !== null) {
        try {
          claimId(before);
        } catch {
          throw new RequestError(400, '记忆分页位置无效。');
        }
      }
      return host.readGuarded(async (tx, check) => {
        const rows = await queryCurrentMemoryClaims(tx, { learner: true, ...(before ? { before } : {}) });
        const readStorage = createExternalSourceReader(tx, { purpose: 'storage', check, remoteOnly: true });
        const isHeld = createMemoryHoldChecker(tx);
        const items = [];
        for (const { id, tick } of rows.slice(0, 50)) {
          const fact = await openFactWith(readStorage, id);
          if (!fact) continue;
          const claim = parseStoredClaim(fact.value);
          const evidenceState = await managedClaimEvidence(tx, claim, {
            claimId: fact.ref.id, readStorage, isHeld, check,
          });
          items.push({
            ref: claimWitness(fact),
            recordedTick: tick,
            state: claim?.version === 1 && claim.action === 'forget' ? 'forgotten' : 'current',
            claim:
              evidenceState === 'current' || (evidenceState === 'unknown' && claim?.version === 1 && claim.origin === 'learner')
                ? claim
                : null,
            evidenceState,
          });
        }
        const extractedIds = await listFactIds(tx, {
          types: [memoryAssertionType],
          jsonField: ['version', '2'],
          order: 'changed_desc',
          limit: 50,
        });
        const understandings = [];
        let current: ReadonlySet<string> | undefined;
        for (const id of extractedIds) {
          const fact = await openClaimFact(tx, id, 'storage');
          if (!fact) continue;
          const data = extractedUnderstanding(fact.value);
          if (data.belief) {
            current ??= await checkMemoryClaimsCurrentBatch(tx, extractedIds, undefined, undefined, true, memoryAssertionType);
            if (!current.has(id)) continue;
          }
          const evidence = await openUnderstandingEvidence(tx, data, check);
          understandings.push({ ref: claimWitness(fact), ...managedUnderstanding(fact.ref.id, data, evidence?.sources ?? []) });
        }
        return { items, understandings, next: rows.length > 50 ? rows[49]!.id : null };
      });
    },
    async manage(id: string, input: Record<string, unknown>) {
      const request = clientRequest(input.requestId);
      if (input.action === 'hold' || input.action === 'unhold' || input.action === 'mastered_mute') {
        const held = input.action !== 'unhold';
        const key = stableId('memory-hold-command', id, request);
        const receipt = await translate(() => manageAssertion(endpointCommand('storage', setMemoryHoldCommand, key, { target: id, held })));
        if (input.action === 'mastered_mute') {
          await db
            .tx({ learner: studioLearner }, tx =>
              tx.withLearnerWrite(tick =>
                recordCompletedEffect(tx, tick, {
                  ownerKind: 'session',
                  ownerId: `mastered:${id}`,
                  stepKey: `deferred-check:${request}`,
                  label: 'mastered-mute',
                  input: { targetId: id, deferredNaturalPracticeCheck: true },
                  result: { mutedImmediately: true, quizPoppedUp: false, deferredCheck: 'next_natural_practice' },
                }),
              ),
            )
            .catch(() => {});
        }
        return { status: input.action === 'mastered_mute' ? 'mastered_muted' : held ? 'held' : 'unheld', ref: receipt.wrote[0] };
      }
      let entry;
      try {
        const [assertion] = await host.snapshot(tx => listFactsStatus(tx, [claimId(id)], memoryAssertionType));
        if (assertion) {
          const { status, commandInput } = buildManageExtractedInput(id, input);
          const key = stableId('learner-understanding-command', id, request);
          const { receipt } = await translate(() => propose_revision(manageAssertion, {
            actor: 'learner', ...endpointCommand('storage', manageMemoryAssertionCommand, key, commandInput),
          }));
          return status === 'withdrawn'
            ? memoryWriteReceipt({ id, data: { action: 'forget' } }, receipt.wrote[0]!.rev, receipt.commandId)
            : { status, ref: receipt.wrote[0] };
        }
        if (input.action !== 'correct' && input.action !== 'forget') throw new ClaimInputError('记忆操作无效。');
        entry = {
          id: factId(stableId('learner-memory-entry', id, request)),
          data: structuredClaim({
            action: input.action,
            category: 'claim',
            origin: 'learner',
            text: input.text,
            scope: { kind: 'unknown' },
            evidence_refs: [],
            supersedes: claimRef({ id, rev: input.rev, accessEpoch: input.accessEpoch }),
          }),
        };
      } catch (error) {
        if (error instanceof ClaimInputError) throw new RequestError(400, error.message);
        throw error;
      }
      const handle = claimHandler(async tx => {
        if (!(await checkMemoryClaimsCurrent(tx, [id], undefined, entry.id))) throw new ClaimInputError('已出现更新的记忆。');
      });
      const key = stableId('learner-memory-command', id, request);
      const { receipt } = await translate(() => propose_revision(handle, {
        actor: 'learner', ...endpointCommand('storage', manageClaimCommand, key, entry),
      }));
      return memoryWriteReceipt(entry, receipt.wrote[0]!.rev, receipt.commandId);
    },
    async undo(id: string, input: Record<string, unknown>) {
      if (!isUndoToken(input.undo_token)) throw new RequestError(400, '没能确认要撤回的改动，请刷新后重试。');
      const token = input.undo_token;
      const undoCmdId = commandId(stableId('undo-memory-command', token));
      const hidden = await host.snapshot(tx => readHiddenAssertionUndo(tx, id, key => claimUndoToken(key, id) === token));
      if (hidden)
        return translate(() =>
          manageAssertion({ purpose: hiddenMemoryPurpose, type: manageMemoryAssertionCommand, id: undoCmdId, input: hidden }),
        );
      const parsedId = ulidExact.test(id) ? factId(id) : undefined;
      const info =
        parsedId &&
        (await host.snapshot(async tx => {
          const [born, [status]] = await Promise.all([
            readFactCommandBirth(tx, parsedId, { rev: 1 }),
            listFactsStatus(tx, [parsedId], claimType),
          ]);
          const rev1 = born?.data ?? (await readCurrentFactValues(tx, [parsedId]))[0]?.value;
          return { born, isClaim: Boolean(status), rev1 };
        }));
      const rev1 = info?.rev1 && typeof info.rev1 === 'object' ? (info.rev1 as Record<string, unknown>) : undefined;
      if (rev1?.version === 2 && rev1.undo_token === token) {
        const belief = Object.hasOwn(rev1, 'belief');
        const receipt = await translate(() =>
          manageAssertion({
            purpose: 'storage',
            type: belief ? undoHypothesisCommand : manageMemoryAssertionCommand,
            id: undoCmdId,
            input: { id, ...(belief ? {} : { action: 'undo-extracted' }), token },
          }),
        );
        return { status: 'withdrawn', ref: receipt.wrote[0] };
      }
      if (
        !info?.isClaim ||
        !info.born ||
        !undoableClaimCommands.includes(info.born.commandType) ||
        claimUndoToken(info.born.commandId, id) !== token
      ) {
        throw new RequestError(404, '这条记录已无法撤回。');
      }
      const handle = claimHandler(async tx => {
        if (!(await checkMemoryClaimsCurrent(tx, [id], undefined, undefined, true))) throw new ClaimInputError('已有后续变更。');
      });
      const receipt = await translate(() =>
        handle({ purpose: 'storage', id: undoCmdId, type: undoClaimCommand, input: { id, rev: 1, accessEpoch: '0' } }),
      );
      return { status: 'withdrawn', ref: receipt.wrote[0] };
    },
    async revokeSource(id: string, input: Record<string, unknown>) {
      const parsed = parseRevokeSourceInput(input, purpose, turnResearchPurpose);
      if (!parsed.ok) throw new RequestError(400, parsed.message);
      const { expectedRev, use } = parsed;
      const read = () => translate(() => host.snapshot(tx => readOwnStudyTurn(tx, id)));
      const turn = await read();
      if (studyTurn(turn.value).caseId !== 'companion' || turn.purpose.includes('all'))
        throw new RequestError(409, '此原话用途不可单独撤回。');
      if (turn.ref.rev === expectedRev && !turn.purpose.includes(use))
        return { status: 'revoked', ref: turn.ref, backgroundUnderstanding: turnResearchAccess(turn) };
      const research = use === turnResearchPurpose;
      const receipt = await translate(() =>
        revokeTurn({
          purpose: use,
          type: setWorkspaceTeachingCommand,
          id: commandId(stableId(research ? 'revoke-memory-source-research' : 'revoke-memory-source', id, String(expectedRev))),
          input: { id, expectedRev, enabled: false, ...(research && { purpose: use }) },
        }),
      );
      return { status: 'revoked', ref: receipt.wrote[0], backgroundUnderstanding: turnResearchAccess(await read()) };
    },
  };
}

type TurnMemoryEntry = { id: string; data: ReturnType<typeof structuredClaim> };
type TurnAssertionEntry = {
  id: ReturnType<typeof claimId>;
  data: ReturnType<typeof turnHypothesisData>;
  quote: ReturnType<typeof claimEvidence> | null;
};
type Candidate = MemoryPacket['receipt']['basis'][number];
type ManagementReadState = {
  claims: MemoryPacket['bundle']['data']['claims'];
  sent: MemoryPacket['receipt']['sent'];
  ranges: [number, number][];
};
type TurnMemorySnapshot = {
  readonly pending: readonly TurnMemoryEntry[];
  readonly assertions: readonly TurnAssertionEntry[];
  readonly targets: readonly string[];
  readonly hypothesisTargets: readonly string[];
  readonly candidates: readonly Candidate[];
  readonly managementReads?: readonly (ManagementReadState & { readonly step: number })[];
  readonly usedManagement: boolean;
};
const targetRef = (target: Candidate) => claimRef({ id: target.id, rev: target.rev, accessEpoch: target.epoch });

export const memoryWriteReceipt = (
  entry: { id: string; data: Pick<TurnMemoryEntry['data'], 'action'> },
  rev: number,
  command: string,
): WorkspaceWriteReceipt => memoryReceipt(entry.id, rev, entry.data.action, claimUndoToken(command, entry.id));
export const isMemoryConflict = (error: unknown) => error instanceof ClaimInputError || isFactUnavailable(error);

export function openTurnMemory(options: {
  db: Db;
  answer: string;
  turn: string;
  source: { rev: number; accessEpoch: string };
  currentObject?: OpenedCurrentLearningObject;
  retrieve: (query: string | undefined, step: number) => Promise<MemoryPacket>;
  belief?: { opened: (citation: ActivityCitation) => boolean; maySend: WorkspaceSourceRecipient };
  authorize: (tx: ReadTransaction) => Promise<void>;
}) {
  const { db, answer, turn, source, currentObject, authorize } = options;
  const host = studioHost(db, { actor: 'companion' });
  const object = currentObject && { id: currentObject.root.id, basis: currentObject.basis };
  const candidates = new Map<string, Candidate>();
  const pending: TurnMemoryEntry[] = [];
  const assertions: TurnAssertionEntry[] = [];
  const hypothesisTargets = new Set<string>();
  const targets = new Set<string>();
  const managementReads = new Map<number, ManagementReadState>();
  let restoredUsed = false;
  const offerManagement = (step: number, packet: MemoryPacket) => {
    managementReads.set(step, { claims: packet.bundle.data.claims, sent: packet.receipt.sent, ranges: [] });
  };
  function onDelivered({ step, output, start, end }: DeliveredToolRange) {
    const read = managementReads.get(step);
    if (!read || !read.claims?.length) return;
    read.ranges = mergeDeliveredRanges(read.ranges, [start, end]);
    for (const ref of extractDeliveredClaimRefs(read.claims, output, read.ranges, read.sent)) candidates.set(ref.id, ref);
  }
  const runLinkGuard = async (
    text: string,
    factTypes: readonly string[],
    incomingTier: 'explicit' | 'deductive',
    sourceIds: readonly string[],
    generalPreference = false,
  ) => {
    const emb = await embedTextLocal(text, { inputType: 'query', task: 'dedup' }).catch(() => undefined);
    return emb
      ? host
          .snapshot(tx => evaluateLinkBeforeCreate(tx, {
            text, factTypes, incomingTier, incomingSourceIds: sourceIds, embedding: emb, generalPreference,
          }))
          .catch(() => null)
      : null;
  };
  async function turnQuote(value: unknown) {
    const excerpt = claimText(value, 600);
    const steers = answer.includes(excerpt) ? [] : await host.snapshot(async tx => {
      await authorize(tx);
      return acceptedSteers(tx, claimId(turn));
    });
    return claimEvidence({ id: turn, ...source, ...quoteFromTurn(answer, excerpt, steers) });
  }
  async function stageHypothesis(args: Record<string, unknown>, step: number) {
    const { action, text, supersedes, quote_excerpt } = args;
    const belief = options.belief!;
    const refs = hypothesisRequest(args, object?.id, belief.opened);
    const target = action === 'remember' ? undefined : candidates.get(claimId(supersedes));
    if (action !== 'remember' && (target?.type !== memoryAssertionType || hypothesisTargets.has(target.id)))
      throw new ClaimInputError('先检索本轮可变更的实证假设。');
    const incoming = !target && typeof text === 'string' && text.trim();
    const linkGuard = incoming
      ? await runLinkGuard(incoming, [memoryAssertionType, mistakeCrystalType], 'deductive', refs.map(r => r.id))
      : null;
    const quote = action === 'forget' ? await turnQuote(quote_excerpt) : null;
    const previous = await host.snapshot(async tx => {
      await authorize(tx);
      if ((await openObjectiveCitations(tx, refs, purpose, belief.maySend)).length !== refs.length)
        throw new ClaimInputError('原始作答或权限已变更。');
      if (!target) return;
      const fact = await openClaimFact(tx, claimId(target.id));
      if (
        fact?.type !== memoryAssertionType ||
        fact.ref.rev !== target.rev ||
        fact.accessEpoch !== target.epoch ||
        !(await hypothesisIsHead(tx, target.id, turn))
      ) {
        throw new ClaimInputError('假设版本已变更。');
      }
      const data = checkedHypothesis(fact.value, text);
      if (data.scope.kind !== 'object') return data;
      const basis = await openHypothesisObject(tx, data, belief.maySend);
      if (!basis) throw new ClaimInputError('对象假设依据已变化。');
      return { ...data, belief: { ...data.belief!, objectBasis: basis } };
    });
    const id = claimId(stableId('turn-memory-entry', turn, String(step)));
    assertions.push({
      id,
      quote,
      data: turnHypothesisData(args, {
        turn,
        refs,
        ...(object && { object }),
        ...(previous && { previous }),
        supersedes: target ? targetRef(target) : null,
        ...(linkGuard ? { linkGuard } : {}),
        undoToken: claimUndoToken(turnMemoryKey(turn, true), id),
      }),
    });
    if (target) hypothesisTargets.add(target.id);
  }
  function previousDirective(
    args: Record<string, unknown>, target: Candidate | undefined, guard: Awaited<ReturnType<typeof runLinkGuard>>,
  ) {
    // Without an explicit learner/agent-selected target, only exact verbatim dedup (`merge`) may link;
    // conflicting candidates stay separate (`dispute`) and never silently supersede/overwrite an existing claim.
    const linkable = guard?.decision === 'merge';
    const id = target?.id ?? (linkable && guard.targetId);
    if (!id) return;
    const read = host.snapshot(async tx => {
      await authorize(tx);
      const fact = await openClaimFact(tx, claimId(id));
      if (target) {
        if (!fact || fact.ref.rev !== target.rev || fact.accessEpoch !== target.epoch)
          throw new ClaimInputError('目标记忆已变化。');
        return { previous: editableTurnDirective(fact.value, args.kind), supersedes: targetRef(target) };
      }
      if (!fact || fact.type !== claimType || targets.has(fact.ref.id) || !linkable ||
          fact.ref.rev !== guard.targetRev || await isFactMemoryHeld(teachingRead(tx), fact.ref.id)) return;
      if (await managedClaimEvidence(tx, parseStoredClaim(fact.value)) !== 'current') return;
      return tryOr(() => {
        const previous = editableTurnDirective(fact.value, args.kind);
        if (previous.signals !== undefined || args.signals !== undefined) return;
        const { scope } = previous;
        if (
          scope.kind === 'object' && args.scope !== undefined &&
          !(args.scope === 'current_object' && scope.object === object?.id)
        ) return;
        return { previous, supersedes: claimRef(claimWitness(fact)) };
      });
    });
    // Explicit edits must fail on stale evidence. A failed suggested link leaves a new claim unlinked.
    return target ? read : read.catch(() => undefined);
  }
  async function execute(name: string, args: Record<string, unknown>, step: number) {
    try {
      if (name === 'retrieve_memory') {
        const packet = await options.retrieve(memoryRetrieveQuery(args), step);
        offerManagement(step, packet);
        return packet.context;
      }
      const { action, hypothesis } = turnMemoryAction(name, args, true, pending.length + assertions.length);
      if (hypothesis) {
        if (!options.belief) throw new ClaimInputError('本轮未开放实证假设保存。');
        await stageHypothesis(args, step);
        return pendingMemoryReply(action);
      }
      const quote = await turnQuote(args.quote_excerpt);
      const { excerpt } = quote;
      const target = directiveTarget(args, candidates, targets);
      validateDirectiveScope(args.scope, !!object);
      const general = args.kind === 'preference' && args.scope === 'general' &&
        args.valid_until == null && args.signals === undefined;
      const linkGuard = !target && excerpt
        ? await runLinkGuard(excerpt, [claimType, learnerPreferenceType], 'explicit', [turn], general) : null;
      const linked = await previousDirective(args, target, linkGuard);
      if (!target && linked) targets.add(linked.supersedes.id);
      const effectiveLinkGuard = linked && linkGuard
        ? linkGuard
        : !target && (linkGuard?.decision === 'dispute' || linkGuard?.decision === 'supersede_win')
          ? { decision: 'dispute' as const, targetId: linkGuard.targetId }
          : undefined;
      const data = turnClaimData(args, {
        explicit: true,
        now: new Date().toISOString(),
        ...(object && { object }),
        ...(linked && { previous: linked.previous }),
        quote,
        supersedes: linked?.supersedes ?? null,
        ...(effectiveLinkGuard ? { linkGuard: effectiveLinkGuard } : {}),
      });
      pending.push({ id: factId(stableId('turn-memory-entry', turn, String(step))), data });
      if (target) targets.add(target.id);
      return pendingMemoryReply(action);
    } catch (error) {
      if (!(error instanceof ClaimInputError)) throw error;
      if (error instanceof ClaimLookupRequired && options.belief) {
        return JSON.stringify({
          ok: false, code: 'evidence_not_opened', field: 'supersedes', message: error.message,
          next: { tool: 'read_context', args: { intent: 'management' } },
        });
      }
      if (error instanceof ClaimConfirmationRequired) {
        return JSON.stringify({
          ok: false, code: 'access_revoked', field: 'supersedes', message: error.message,
          selfHeal: { code: 'learner_confirmation' },
          next: { tool: 'read_context', args: { intent: 'management' } },
        });
      }
      return JSON.stringify(
        options.belief ? beliefToolFailure(name, error.message) : learningToolError('invalid_memory', undefined, error.message),
      );
    }
  }
  const hasPending = () => pending.length > 0 || assertions.length > 0;
  async function commit(): Promise<WorkspaceWriteReceipt[]> {
    if (!hasPending()) return [];
    const handle = host.boundHandler(
      [await studioModule('companion')],
      createStudioCommandHooks({
        async afterFactsChanged(tx) {
          await authorize(tx);
          if (!(await checkMemoryClaimsCurrent(tx, [...targets], turn))) throw new ClaimInputError('目标记忆已变化。');
          for (const { id, data, quote } of assertions) {
            if (data.belief.supersedes && !(await hypothesisIsHead(tx, data.belief.supersedes.id, undefined, id)))
              throw new ClaimInputError('目标假设已变化。');
            if (!(await openHypothesisObject(tx, data, options.belief!.maySend))) throw new ClaimInputError('对象假设依据已变化。');
            if (quote && !(await openClaimEvidence(tx, quote, quote.excerpt, quote.start))) throw new ClaimInputError('撤回原话不可用。');
            if (
              (await openObjectiveCitations(tx, data.evidence_refs, purpose, options.belief!.maySend)).length !== data.evidence_refs.length
            )
              throw new ClaimInputError('假设证据当前不可用。');
          }
          for (const { data } of pending) {
            const ref = data.evidence_refs[0]!;
            if (!(await openClaimEvidence(tx, ref, ref.excerpt, ref.start))) throw new ClaimInputError('本轮原话不可用。');
            if (data.valid_until && data.valid_until <= new Date().toISOString()) throw new ClaimInputError('记忆已经过期。');
          }
        },
      }),
      undefined,
      {
        bindCommandRead: (tx, _, read) => bindSteerRead(read, async (id, location) =>
          id === turn ? (await acceptedSteers(tx, id, location))[0]?.text : undefined),
      },
    );
    const result = await propose_revision(handle, {
      actor: 'companion', purpose,
      id: commandId(turnMemoryKey(turn, true)),
      type: saveBeliefCommand,
      input: { turn, directives: pending, hypotheses: assertions },
    });
    if (result.autonomy !== 'green') throw new ClaimInputError('这次记忆变更需要先确认。');
    const entries = [...pending, ...assertions.map(({ id, data }) => ({ id, data: { action: beliefReceiptAction(data) } }))];
    return entries.flatMap(entry => {
      const written = result.receipt.wrote.find(ref => ref.id === entry.id);
      return written ? [memoryWriteReceipt(entry, written.rev, result.undo_token)] : [];
    });
  }
  const snapshot = (): TurnMemorySnapshot => ({
    pending: [...pending],
    assertions: [...assertions],
    targets: [...targets],
    hypothesisTargets: [...hypothesisTargets],
    candidates: [...candidates.values()],
    ...(managementReads.size ? {
      managementReads: [...managementReads].map(([step, { claims, sent, ranges }]) => ({
        step, claims, sent, ranges: ranges.map(([s, e]): [number, number] => [s, e]),
      })),
    } : {}),
    usedManagement: restoredUsed || managementReads.size > 0,
  });
  const restore = (saved: unknown) => {
    if (!saved || typeof saved !== 'object') return;
    const state = saved as Partial<TurnMemorySnapshot>;
    if (Array.isArray(state.pending)) pending.splice(0, pending.length, ...state.pending);
    if (Array.isArray(state.assertions)) assertions.splice(0, assertions.length, ...state.assertions);
    if (Array.isArray(state.targets)) {
      targets.clear();
      for (const id of state.targets) if (typeof id === 'string') targets.add(id);
    }
    if (Array.isArray(state.hypothesisTargets)) {
      hypothesisTargets.clear();
      for (const id of state.hypothesisTargets) if (typeof id === 'string') hypothesisTargets.add(id);
    }
    if (Array.isArray(state.candidates)) {
      candidates.clear();
      for (const ref of state.candidates) if (ref && typeof ref.id === 'string') candidates.set(ref.id, ref);
    }
    if (Array.isArray(state.managementReads)) {
      managementReads.clear();
      for (const entry of state.managementReads) {
        if (entry && typeof entry.step === 'number' && Array.isArray(entry.ranges)) {
          const ranges: [number, number][] = [];
          for (const r of entry.ranges as readonly unknown[]) {
            if (Array.isArray(r) && typeof r[0] === 'number' && typeof r[1] === 'number') ranges.push([r[0], r[1]]);
          }
          managementReads.set(entry.step, { claims: entry.claims, sent: entry.sent, ranges });
        }
      }
    }
    restoredUsed = state.usedManagement === true;
  };
  return {
    execute, commit, hasPending, offerManagement, onDelivered, snapshot, restore,
    used: () => hasPending() || restoredUsed || managementReads.size > 0,
  };
}
