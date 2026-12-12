import { embedTextLocal } from '@mangekyo/executor-memory-engine/embedding-client';
import { evaluateLinkBeforeCreate } from '@mangekyo/executor-memory-engine/link-before-create';
import type { DeliveredToolRange } from '@mangekyo/teaching/learning-tools';
import { learningToolError } from '@mangekyo/teaching/tool-error';
import type { WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import {
  commandId,
  factId,
  isFactUnavailable,
  isKernelErrorKind,
  listFactIds,
  listFactsStatus,
  readCurrentFactValues,
  readFactCommandBirth,
  type Db,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { studyTurn, turnResearchPurpose } from '@mangekyo/module-activity/views/turn-values';
import { turnResearchAccess } from '@mangekyo/module-activity/views/study-values';
import { setWorkspaceTeachingCommand } from '@mangekyo/module-activity/views/workspace-entry-values';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { recordCompletedEffect } from '@mangekyo/kernel/host-api';
import {
  beliefInput,
  beliefReceiptAction,
  beliefToolFailure,
  checkedHypothesis,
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
  claimEvidence,
  claimId,
  ClaimInputError,
  claimRef,
  claimType,
  editableTurnDirective,
  manageClaimCommand,
  structuredClaim,
  undoClaimCommand,
} from '@mangekyo/module-companion/views/claim';
import { hiddenMemoryPurpose, manageMemoryAssertionCommand, memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { setMemoryHoldCommand } from '@mangekyo/module-companion/views/memory-keypoints';
import {
  buildManageExtractedInput,
  extractDeliveredClaimRefs,
  isUndoToken,
  mergeDeliveredRanges,
  parseRevokeSourceInput,
} from '@mangekyo/module-companion/views/memory-slice';
import { extractedUnderstanding, type ActivityCitation } from '@mangekyo/module-companion/views/understanding';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { clientRequest, openStudioEndpointHost, RequestError } from '../core/endpoint-kit.ts';
import { purpose, stableId, studioHost, studioLearner, studioModule, ulidExact } from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import { completeTurnStreamState as completeTurnStream } from '../core/stream-kit.ts';
import { hypothesisIsHead, checkMemoryClaimsCurrent } from '@mangekyo/module-companion/views/memory-claims';
import { openObjectiveCitations } from '@mangekyo/module-companion/views/objective-evidence';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { openUnderstandingCitations } from '../knowledge/understanding-read.ts';
import { openHypothesisObject, type OpenedCurrentLearningObject } from '../knowledge/current-learning-object.ts';
import { readMemoryGateway } from './memory-gateway.ts';
import { openClaimEvidence, parseStoredClaim } from '../knowledge/claim-evidence.ts';
import {
  claimUndoToken,
  claimWitness,
  managedClaimEvidence,
  openClaimFact,
  queryCurrentMemoryClaims,
  readHiddenAssertionUndo,
  turnMemoryKey,
} from '../research/memory-overview.ts';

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
          if (change.factType !== 'activity.studyTurn') throw new ClaimInputError('目标不是同伴原话。');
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
  const claimHandler = (check: (tx: Parameters<typeof checkMemoryClaimsCurrent>[0]) => Promise<void>) =>
    host.boundHandler([companion], createStudioCommandHooks({ afterFactsChanged: async tx => check(tx) }));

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
        const items = [];
        for (const { id, tick } of rows.slice(0, 50)) {
          const fact = await openClaimFact(tx, id, 'storage');
          if (!fact) continue;
          const claim = parseStoredClaim(fact.value);
          const evidenceState = await managedClaimEvidence(tx, claim);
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
        for (const id of extractedIds) {
          const fact = await openClaimFact(tx, id, 'storage');
          if (!fact) continue;
          const data = extractedUnderstanding(fact.value);
          if (data.belief && !(await checkMemoryClaimsCurrent(tx, [id], undefined, undefined, true, memoryAssertionType))) continue;
          const sources = data.belief
            ? (await openHypothesisObject(tx, data, () => true, check))
              ? await openObjectiveCitations(tx, data.evidence_refs, purpose, () => true)
              : []
            : await openUnderstandingCitations(tx, data.evidence_refs, 'storage');
          understandings.push({ ref: claimWitness(fact), ...managedUnderstanding(fact.ref.id, data, sources) });
        }
        return { items, understandings, next: rows.length > 50 ? rows[49]!.id : null };
      });
    },
    async manage(id: string, input: Record<string, unknown>) {
      const request = clientRequest(input.requestId);
      if (input.action === 'hold' || input.action === 'unhold' || input.action === 'mastered_mute') {
        const held = input.action !== 'unhold';
        const receipt = await translate(() =>
          manageAssertion({
            purpose: 'storage',
            type: setMemoryHoldCommand,
            id: commandId(stableId('memory-hold-command', id, request)),
            input: { target: id, held },
          }),
        );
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
          const receipt = await translate(() =>
            manageAssertion({
              purpose: 'storage',
              type: manageMemoryAssertionCommand,
              id: commandId(stableId('learner-understanding-command', id, request)),
              input: commandInput,
            }),
          );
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
      const receipt = await translate(() =>
        handle({
          purpose: 'storage',
          id: commandId(stableId('learner-memory-command', id, request)),
          type: manageClaimCommand,
          input: entry,
        }),
      );
      return memoryWriteReceipt(entry, receipt.wrote[0]!.rev, receipt.commandId);
    },
    async undo(id: string, input: Record<string, unknown>) {
      if (!isUndoToken(input.undo_token)) throw new RequestError(400, '撤回凭据无效。');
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
        ![manageClaimCommand, saveBeliefCommand].includes(info.born.commandType) ||
        claimUndoToken(info.born.commandId, id) !== token
      ) {
        throw new RequestError(404, '找不到该条目对应的可撤回凭据。');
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

type TurnMemoryPacket = NonNullable<Awaited<ReturnType<typeof readMemoryGateway>>>;
type TurnMemoryEntry = { id: string; data: ReturnType<typeof structuredClaim> };
type TurnAssertionEntry = ReturnType<typeof beliefInput>['assertions'][number];
const targetRef = (target: TurnMemoryPacket['receipt']['basis'][number] | undefined) =>
  target ? claimRef({ id: target.id, rev: target.rev, accessEpoch: target.epoch }) : null;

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
  retrieve: (query: string | undefined, step: number) => Promise<TurnMemoryPacket>;
  belief?: { opened: (citation: ActivityCitation) => boolean; maySend: WorkspaceSourceRecipient };
  authorize: (tx: ReadTransaction) => Promise<void>;
}) {
  const { db, answer, turn, source, currentObject } = options;
  const host = studioHost(db, { actor: 'companion' });
  const candidates = new Map<string, TurnMemoryPacket['receipt']['basis'][number]>();
  const pending: TurnMemoryEntry[] = [];
  const assertions: TurnAssertionEntry[] = [];
  const hypothesisTargets = new Set<string>();
  const targets = new Set<string>();
  const managementReads = new Map<number, { packet: TurnMemoryPacket; ranges: [number, number][] }>();
  let opened = false;
  const offerManagement = (step: number, packet: TurnMemoryPacket) => {
    opened = true;
    managementReads.set(step, { packet, ranges: [] });
  };
  function onDelivered({ step, output, start, end }: DeliveredToolRange) {
    const read = managementReads.get(step);
    const claims = read?.packet.bundle.data.claims;
    if (!read || !claims?.length) return;
    read.ranges = mergeDeliveredRanges(read.ranges, [start, end]);
    for (const ref of extractDeliveredClaimRefs(claims, output, read.ranges, read.packet.receipt.sent)) candidates.set(ref.id, ref);
  }
  const runLinkGuard = async (
    text: string,
    factTypes: readonly string[],
    incomingTier: 'explicit' | 'deductive',
    sourceIds: readonly string[],
  ) => {
    const emb = await embedTextLocal(text, { inputType: 'query', task: 'dedup' }).catch(() => undefined);
    return emb
      ? host
          .snapshot(tx => evaluateLinkBeforeCreate(tx, { text, factTypes, incomingTier, incomingSourceIds: sourceIds, embedding: emb }))
          .catch(() => null)
      : null;
  };
  async function stageHypothesis(args: Record<string, unknown>, step: number) {
    const { action, text, supersedes, quote_excerpt } = args;
    const belief = options.belief!;
    const refs = hypothesisRequest(args, currentObject?.root.id, belief.opened);
    const target = action === 'remember' ? undefined : candidates.get(claimId(supersedes));
    if (action !== 'remember' && (target?.type !== memoryAssertionType || hypothesisTargets.has(target.id)))
      throw new ClaimInputError('先检索本轮可变更的实证假设。');
    const linkGuard =
      !target && typeof text === 'string' && text.trim()
        ? await runLinkGuard(
            text.trim(),
            [memoryAssertionType, 'companion.mistakeCrystal'],
            'deductive',
            refs.map(r => r.id),
          )
        : null;
    const quote = action === 'forget' ? claimEvidence({ id: turn, ...source, ...quoteFromTurn(answer, quote_excerpt) }) : null;
    const previous = await host.snapshot(async tx => {
      await options.authorize(tx);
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
        ...(currentObject && { object: { id: currentObject.root.id, basis: currentObject.basis } }),
        ...(previous && { previous }),
        supersedes: targetRef(target),
        ...(linkGuard ? { linkGuard } : {}),
        undoToken: claimUndoToken(turnMemoryKey(turn, true), id),
      }),
    });
    if (target) hypothesisTargets.add(target.id);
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
      const { excerpt, start } = quoteFromTurn(answer, args.quote_excerpt);
      const target = directiveTarget(args, candidates, targets);
      validateDirectiveScope(args.scope, !!currentObject);
      const linkGuard =
        !target && excerpt ? await runLinkGuard(excerpt, ['companion.claim', 'learner.preference'], 'explicit', [turn]) : null;
      let previous = target
        ? await host.snapshot(async tx => {
            await options.authorize(tx);
            const fact = await openClaimFact(tx, claimId(target.id));
            if (!fact || fact.ref.rev !== target.rev || fact.accessEpoch !== target.epoch) throw new ClaimInputError('目标记忆已变化。');
            return editableTurnDirective(fact.value, args.kind);
          })
        : undefined;
      let autoSupersedes: ReturnType<typeof claimRef> | null = null;
      if (!target && (linkGuard?.decision === 'supersede_win' || linkGuard?.decision === 'merge') && linkGuard.targetId) {
        const resolved = await host
          .snapshot(async tx => {
            await options.authorize(tx);
            const fact = await openClaimFact(tx, claimId(linkGuard.targetId!));
            if (!fact || fact.type !== 'companion.claim' || targets.has(fact.ref.id)) return null;
            try {
              const candidate = editableTurnDirective(fact.value, args.kind);
              if (
                linkGuard.decision === 'merge' &&
                candidate.scope.kind === 'object' &&
                args.scope !== undefined &&
                !(args.scope === 'current_object' && candidate.scope.object === currentObject?.root.id)
              )
                return null;
              return { previous: candidate, ref: claimRef({ id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch }) };
            } catch {
              return null;
            }
          })
          .catch(() => null);
        if (resolved) {
          previous = resolved.previous;
          autoSupersedes = resolved.ref;
          targets.add(resolved.ref.id);
        }
      }
      const data = turnClaimData(args, {
        explicit: true,
        now: new Date().toISOString(),
        ...(currentObject && { object: { id: currentObject.root.id, basis: currentObject.basis } }),
        ...(previous && { previous }),
        quote: { id: turn, ...source, excerpt, start },
        supersedes: autoSupersedes ?? targetRef(target),
        ...(linkGuard ? { linkGuard } : {}),
      });
      pending.push({ id: factId(stableId('turn-memory-entry', turn, String(step))), data });
      if (target) targets.add(target.id);
      return pendingMemoryReply(action);
    } catch (error) {
      if (!(error instanceof ClaimInputError)) throw error;
      return JSON.stringify(
        options.belief ? beliefToolFailure(name, error.message) : learningToolError('invalid_memory', undefined, error.message),
      );
    }
  }
  async function commit(): Promise<WorkspaceWriteReceipt[]> {
    if (!pending.length && !assertions.length) return [];
    const handle = host.boundHandler(
      [await studioModule('companion')],
      createStudioCommandHooks({
        async afterFactsChanged(tx) {
          await options.authorize(tx);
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
    );
    const receipt = await handle({
      purpose,
      id: commandId(turnMemoryKey(turn, true)),
      type: saveBeliefCommand,
      input: { turn, directives: pending, hypotheses: assertions },
    });
    const entries = [...pending, ...assertions.map(({ id, data }) => ({ id, data: { action: beliefReceiptAction(data) } }))];
    return entries.flatMap(entry => {
      const written = receipt.wrote.find(ref => ref.id === entry.id);
      return written ? [memoryWriteReceipt(entry, written.rev, receipt.commandId)] : [];
    });
  }
  const hasPending = () => pending.length > 0 || assertions.length > 0;
  return { execute, commit, hasPending, offerManagement, onDelivered, used: () => hasPending() || opened };
}
