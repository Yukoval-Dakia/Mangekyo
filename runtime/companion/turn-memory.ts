import { embedTextLocal } from '../../executors/memory-engine/embedding-client.ts';
import { evaluateLinkBeforeCreate } from '../../executors/memory-engine/link-before-create.ts';
import type { DeliveredToolRange } from '../../executors/teaching/learning-tools.ts';
import { learningToolError } from '../../executors/teaching/tool-error.ts';
import type { WorkspaceWriteReceipt } from '../../executors/teaching/workspace-tools.ts';
import { commandId, factId, isFactUnavailable, type Db, type ReadTransaction } from '../../kernel/src/host-api.ts';
import {
  beliefInput, beliefReceiptAction, beliefToolFailure, checkedHypothesis, directiveTarget,
  hypothesisRequest, memoryReceipt, memoryRetrieveQuery, pendingMemoryReply, quoteFromTurn,
  saveBeliefCommand, turnClaimData, turnHypothesisData, turnMemoryAction, validateDirectiveScope,
} from '../../modules/companion/belief.ts';
import {
  claimEvidence, claimId, ClaimInputError, claimRef, editableTurnDirective, structuredClaim,
} from '../../modules/companion/claim.ts';
import { memoryAssertionType } from '../../modules/companion/memory-assertion.ts';
import { extractDeliveredClaimRefs, mergeDeliveredRanges } from '../../modules/companion/memory-slice.ts';
import type { ActivityCitation } from '../../modules/companion/understanding.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { purpose, stableId, studioHost, studioLearner, studioModule } from '../host-core/identity.ts';
import { hypothesisIsHead, openObjectiveCitations } from '../host-core/studio-reads.ts';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import type { OpenedCurrentLearningObject } from './current-learning-object.ts';
import { openHypothesisObject } from './hypothesis-object.ts';
import { areMemoryClaimsCurrent, claimUndoToken, openClaimEvidence, openClaimFact, turnMemoryKey } from './memory-claims.ts';
import { readMemoryGateway } from './memory-gateway.ts';

type Packet = NonNullable<Awaited<ReturnType<typeof readMemoryGateway>>>;
type Entry = { id: string; data: ReturnType<typeof structuredClaim> };
type AssertionEntry = ReturnType<typeof beliefInput>['assertions'][number];
const targetRef = (target: Packet['receipt']['basis'][number] | undefined) => target ? claimRef({ id: target.id, rev: target.rev, accessEpoch: target.epoch }) : null;

export function memoryWriteReceipt(entry: { id: string; data: Pick<Entry['data'], 'action'> }, rev: number, command: string): WorkspaceWriteReceipt {
  return memoryReceipt(entry.id, rev, entry.data.action, claimUndoToken(command, entry.id));
}
export function isMemoryConflict(error: unknown) { return error instanceof ClaimInputError || isFactUnavailable(error); }

export function openTurnMemory(options: {
  db: Db;
  answer: string;
  turn: string;
  source: { rev: number; accessEpoch: string };
  currentObject?: OpenedCurrentLearningObject;
  retrieve: (query: string | undefined, step: number) => Promise<Packet>;
  belief?: { opened: (citation: ActivityCitation) => boolean; maySend: WorkspaceSourceRecipient };
  authorize: (tx: ReadTransaction) => Promise<void>;
}) {
  const { db, answer, turn, source, currentObject } = options;
  const host = studioHost(db, { actor: 'companion' });
  const candidates = new Map<string, Packet['receipt']['basis'][number]>();
  const pending: Entry[] = [];
  const assertions: AssertionEntry[] = [];
  const hypothesisTargets = new Set<string>();
  const targets = new Set<string>();
  const managementReads = new Map<number, { packet: Packet; ranges: [number, number][] }>();
  let opened = false;
  const offerManagement = (step: number, packet: Packet) => {
    opened = true;
    managementReads.set(step, { packet, ranges: [] });
  };
  function onDelivered({ step, output, start, end }: DeliveredToolRange) {
    const read = managementReads.get(step), claims = read?.packet.bundle.data.claims;
    if (!read || !claims?.length) return;
    read.ranges = mergeDeliveredRanges(read.ranges, [start, end]);
    for (const ref of extractDeliveredClaimRefs(claims, output, read.ranges, read.packet.receipt.sent)) candidates.set(ref.id, ref);
  }
  const runLinkGuard = async (text: string, factTypes: readonly string[], incomingTier: 'explicit' | 'deductive', sourceIds: readonly string[]) => {
    const emb = await embedTextLocal(text, { inputType: 'query', task: 'dedup' }).catch(() => undefined);
    if (!emb) return null;
    return host.snapshot(tx => evaluateLinkBeforeCreate(tx, {
      text, factTypes, incomingTier, incomingSourceIds: sourceIds, embedding: emb,
    })).catch(() => null);
  };
  const reinforceSources = async (factIdToReinforce: string, sourceIds: readonly string[]) => {
    if (!sourceIds.length) return;
    await db.tx({ learner: studioLearner }, tx => tx.query(
      `UPDATE retrieval_index SET source_ids = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(source_ids,'{}'::text[]) || $3::text[]) AS x)), last_used_at = now()
       WHERE learner_id=$1 AND fact_id=$2`,
      [tx.learner, factIdToReinforce, [...sourceIds]],
    )).catch(() => undefined);
  };
  async function stageHypothesis(args: Record<string, unknown>, step: number) {
    const { action, text, supersedes, quote_excerpt } = args, belief = options.belief!;
    const refs = hypothesisRequest(args, currentObject?.root.id, belief.opened);
    const target = action === 'remember' ? undefined : candidates.get(claimId(supersedes));
    if (action !== 'remember' && (target?.type !== memoryAssertionType || hypothesisTargets.has(target.id))) {
      throw new ClaimInputError('先检索本轮可变更的实证假设。');
    }
    const linkGuard = !target && typeof text === 'string' && text.trim()
      ? await runLinkGuard(text.trim(), [memoryAssertionType, 'companion.mistakeCrystal'], 'deductive', refs.map(r => r.id))
      : null;
    if (linkGuard?.decision === 'merge' && linkGuard.targetId) {
      await reinforceSources(linkGuard.targetId, linkGuard.mergedSourceIds ?? refs.map(r => r.id));
      return;
    }
    const quote = action === 'forget' ? claimEvidence({ id: turn, ...source, ...quoteFromTurn(answer, quote_excerpt) }) : null;
    const previous = await host.snapshot(async tx => {
      await options.authorize(tx);
      if ((await openObjectiveCitations(tx, refs, purpose, belief.maySend)).length !== refs.length) throw new ClaimInputError('原始作答或权限已变更。');
      if (!target) return;
      const fact = await openClaimFact(tx, claimId(target.id));
      if (fact?.type !== memoryAssertionType || fact.ref.rev !== target.rev || fact.accessEpoch !== target.epoch || !await hypothesisIsHead(tx, target.id, turn)) {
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
      let target = directiveTarget(args, candidates, targets);
      validateDirectiveScope(args.scope, !!currentObject);
      const linkGuard = !target && excerpt
        ? await runLinkGuard(excerpt, ['companion.claim', 'learner.preference'], 'explicit', [turn])
        : null;
      if (linkGuard?.decision === 'merge' && linkGuard.targetId) {
        await reinforceSources(linkGuard.targetId, linkGuard.mergedSourceIds ?? [turn]);
        return pendingMemoryReply('remember');
      }
      let previous = target ? await host.snapshot(async tx => {
        await options.authorize(tx);
        const fact = await openClaimFact(tx, claimId(target!.id));
        if (!fact || fact.ref.rev !== target!.rev || fact.accessEpoch !== target!.epoch) throw new ClaimInputError('目标记忆已变化。');
        return editableTurnDirective(fact.value, args.kind);
      }) : undefined;
      let autoSupersedes: ReturnType<typeof claimRef> | null = null;
      if (!target && linkGuard?.decision === 'supersede_win' && linkGuard.targetId) {
        const resolved = await host.snapshot(async tx => {
          await options.authorize(tx);
          const fact = await openClaimFact(tx, claimId(linkGuard.targetId!));
          if (!fact || fact.type !== 'companion.claim' || targets.has(fact.ref.id)) return null;
          try {
            return { previous: editableTurnDirective(fact.value, args.kind), ref: claimRef({ id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch }) };
          } catch { return null; }
        }).catch(() => null);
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
      return JSON.stringify(options.belief ? beliefToolFailure(name, error.message) : learningToolError('invalid_memory', undefined, error.message));
    }
  }
  async function commit(): Promise<WorkspaceWriteReceipt[]> {
    if (!pending.length && !assertions.length) return [];
    const handle = host.boundHandler([await studioModule('companion')], createStudioCommandHooks({
      async afterFactsChanged(tx) {
        await options.authorize(tx);
        if (!await areMemoryClaimsCurrent(tx, [...targets], turn)) throw new ClaimInputError('目标记忆已变化。');
        for (const { id, data, quote } of assertions) {
          if (data.belief.supersedes && !await hypothesisIsHead(tx, data.belief.supersedes.id, undefined, id)) throw new ClaimInputError('目标假设已变化。');
          if (!await openHypothesisObject(tx, data, options.belief!.maySend)) throw new ClaimInputError('对象假设依据已变化。');
          if (quote && !await openClaimEvidence(tx, quote, quote.excerpt, quote.start)) throw new ClaimInputError('撤回原话不可用。');
          if ((await openObjectiveCitations(tx, data.evidence_refs, purpose, options.belief!.maySend)).length !== data.evidence_refs.length) {
            throw new ClaimInputError('假设证据当前不可用。');
          }
        }
        for (const { data } of pending) {
          const ref = data.evidence_refs[0]!;
          if (!await openClaimEvidence(tx, ref, ref.excerpt, ref.start)) throw new ClaimInputError('本轮原话不可用。');
          if (data.valid_until && data.valid_until <= new Date().toISOString()) throw new ClaimInputError('记忆已经过期。');
        }
      },
    }));
    const receipt = await handle({
      purpose, id: commandId(turnMemoryKey(turn, true)), type: saveBeliefCommand, input: { turn, directives: pending, hypotheses: assertions },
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
