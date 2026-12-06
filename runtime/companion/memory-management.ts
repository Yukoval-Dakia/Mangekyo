import { commandId, factId, isKernelErrorKind, listFactsStatus, readCurrentFactValues, readFactCommandBirth, type Db } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { recordCompletedEffect } from '../../kernel/src/work/index.ts';
import { studyTurn, turnResearchAccess, turnResearchPurpose } from '../../modules/activity/values.ts';
import { setWorkspaceTeachingCommand } from '../../modules/activity/workspace-values.ts';
import { saveBeliefCommand, undoHypothesisCommand } from '../../modules/companion/belief.ts';
import { claimId, ClaimInputError, claimRef, claimType, manageClaimCommand, structuredClaim, undoClaimCommand } from '../../modules/companion/claim.ts';
import { hiddenMemoryPurpose, manageMemoryAssertionCommand, memoryAssertionType } from '../../modules/companion/memory-assertion.ts';
import { setMemoryHoldCommand } from '../../modules/companion/memory-keypoints.ts';
import { listManagedMemory, readHiddenAssertionUndo } from '../../modules/companion/memory-overview.ts';
import { buildManageExtractedInput, isUndoToken, parseRevokeSourceInput } from '../../modules/companion/memory-slice.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { clientRequest, openStudioEndpointHost, RequestError } from '../host-core/endpoint-kit.ts';
import { purpose, stableId, studioLearner, ulidExact } from '../host-core/identity.ts';
import { readOwnStudyTurn } from '../host-core/reading.ts';
import { completeTurnStreamState as completeTurnStream } from '../host-core/stream-kit.ts';
import { hypothesisIsHead, openObjectiveCitations } from '../host-core/studio-reads.ts';
import { openUnderstandingCitations } from '../research/research-understanding.ts';
import { openHypothesisObject } from './hypothesis-object.ts';
import { areMemoryClaimsCurrent, claimUndoToken, managedClaimEvidence, openClaimFact } from './memory-claims.ts';
import { isMemoryConflict, memoryWriteReceipt } from './turn-memory.ts';

export function openMemoryManagement(db: Db, activity: LoadedModule, companion: LoadedModule) {
  const host = openStudioEndpointHost(db);
  const manageAssertion = host.boundHandler([companion], createStudioCommandHooks({
    async afterFactsChanged(tx, _tick, changes) {
      for (const { ref, factType } of changes) {
        if (factType === memoryAssertionType && !(await hypothesisIsHead(tx, ref.id))) throw new ClaimInputError('已有后续核验。');
      }
    },
  }));
  const revokeTurn = host.boundHandler([activity], createStudioCommandHooks({
    async afterFactsChanged(tx, _tick, changes) {
      for (const change of changes) {
        if (change.factType !== 'activity.studyTurn') throw new ClaimInputError('目标不是同伴原话。');
        await completeTurnStream(tx, change.ref.id);
      }
    },
  }));
  const translate = <T>(run: () => Promise<T>) => run().catch(error => {
    if (isMemoryConflict(error) || isKernelErrorKind(error, 'revision_conflict')) throw new RequestError(409, '记忆或依据已变化，请刷新后再试。');
    throw error;
  });
  const claimHandler = (check: (tx: Parameters<typeof areMemoryClaimsCurrent>[0]) => Promise<void>) =>
    host.boundHandler([companion], createStudioCommandHooks({ afterFactsChanged: async tx => check(tx) }));

  return {
    async list(before: string | null) {
      if (before !== null) {
        try { claimId(before); } catch { throw new RequestError(400, '记忆分页位置无效。'); }
      }
      return host.readGuarded((tx, check) => listManagedMemory(tx, before, {
        openClaim: id => openClaimFact(tx, id, 'storage'),
        evidenceState: claim => managedClaimEvidence(tx, claim),
        openHypothesisObject: data => openHypothesisObject(tx, data, () => true, check),
        openObjectiveCitations: refs => openObjectiveCitations(tx, refs, purpose, () => true),
        openUnderstandingCitations: refs => openUnderstandingCitations(tx, refs, 'storage'),
      }));
    },
    async manage(id: string, input: Record<string, unknown>) {
      const request = clientRequest(input.requestId);
      if (input.action === 'hold' || input.action === 'unhold' || input.action === 'mastered_mute') {
        const held = input.action !== 'unhold';
        const receipt = await translate(() => manageAssertion({
          purpose: 'storage', type: setMemoryHoldCommand, id: commandId(stableId('memory-hold-command', id, request)), input: { target: id, held },
        }));
        if (input.action === 'mastered_mute') {
          await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
            ownerKind: 'session', ownerId: `mastered:${id}`, stepKey: `deferred-check:${request}`, label: 'mastered-mute',
            input: { targetId: id, deferredNaturalPracticeCheck: true },
            result: { mutedImmediately: true, quizPoppedUp: false, deferredCheck: 'next_natural_practice' },
          }))).catch(() => {});
        }
        return { status: input.action === 'mastered_mute' ? 'mastered_muted' : held ? 'held' : 'unheld', ref: receipt.wrote[0] };
      }
      let entry;
      try {
        const [assertion] = await host.snapshot(tx => listFactsStatus(tx, [claimId(id)], memoryAssertionType));
        if (assertion) {
          const { status, commandInput } = buildManageExtractedInput(id, input);
          const receipt = await translate(() => manageAssertion({
            purpose: 'storage', type: manageMemoryAssertionCommand, id: commandId(stableId('learner-understanding-command', id, request)), input: commandInput,
          }));
          return status === 'withdrawn' ? memoryWriteReceipt({ id, data: { action: 'forget' } }, receipt.wrote[0]!.rev, receipt.commandId) : { status, ref: receipt.wrote[0] };
        }
        if (input.action !== 'correct' && input.action !== 'forget') throw new ClaimInputError('记忆操作无效。');
        entry = {
          id: factId(stableId('learner-memory-entry', id, request)),
          data: structuredClaim({
            action: input.action, category: 'claim', origin: 'learner', text: input.text, scope: { kind: 'unknown' },
            evidence_refs: [], supersedes: claimRef({ id, rev: input.rev, accessEpoch: input.accessEpoch }),
          }),
        };
      } catch (error) {
        if (error instanceof ClaimInputError) throw new RequestError(400, error.message);
        throw error;
      }
      const handle = claimHandler(async tx => { if (!(await areMemoryClaimsCurrent(tx, [id], undefined, entry.id))) throw new ClaimInputError('已出现更新的记忆。'); });
      const receipt = await translate(() => handle({ purpose: 'storage', id: commandId(stableId('learner-memory-command', id, request)), type: manageClaimCommand, input: entry }));
      return memoryWriteReceipt(entry, receipt.wrote[0]!.rev, receipt.commandId);
    },
    async undo(id: string, input: Record<string, unknown>) {
      if (!isUndoToken(input.undo_token)) throw new RequestError(400, '撤回凭据无效。');
      const token = input.undo_token;
      const undoCmdId = commandId(stableId('undo-memory-command', token));
      const hidden = await host.snapshot(tx => readHiddenAssertionUndo(tx, id, key => claimUndoToken(key, id) === token));
      if (hidden) return translate(() => manageAssertion({ purpose: hiddenMemoryPurpose, type: manageMemoryAssertionCommand, id: undoCmdId, input: hidden }));
      const parsedId = ulidExact.test(id) ? factId(id) : undefined;
      const info = parsedId && await host.snapshot(async tx => {
        const [born, [status]] = await Promise.all([readFactCommandBirth(tx, parsedId, { rev: 1 }), listFactsStatus(tx, [parsedId], claimType)]);
        const rev1 = born?.data ?? (await readCurrentFactValues(tx, [parsedId]))[0]?.value;
        return { born, isClaim: Boolean(status), rev1 };
      });
      const rev1 = info?.rev1 && typeof info.rev1 === 'object' ? (info.rev1 as Record<string, unknown>) : undefined;
      if (rev1?.version === 2 && rev1.undo_token === token) {
        const belief = Object.hasOwn(rev1, 'belief');
        const receipt = await translate(() => manageAssertion({
          purpose: 'storage', type: belief ? undoHypothesisCommand : manageMemoryAssertionCommand, id: undoCmdId,
          input: { id, ...(belief ? {} : { action: 'undo-extracted' }), token },
        }));
        return { status: 'withdrawn', ref: receipt.wrote[0] };
      }
      if (!info?.isClaim || !info.born || ![manageClaimCommand, saveBeliefCommand].includes(info.born.commandType) || claimUndoToken(info.born.commandId, id) !== token) {
        throw new RequestError(404, '找不到该条目对应的可撤回凭据。');
      }
      const handle = claimHandler(async tx => { if (!(await areMemoryClaimsCurrent(tx, [id], undefined, undefined, true))) throw new ClaimInputError('已有后续变更。'); });
      const receipt = await translate(() => handle({ purpose: 'storage', id: undoCmdId, type: undoClaimCommand, input: { id, rev: 1, accessEpoch: '0' } }));
      return { status: 'withdrawn', ref: receipt.wrote[0] };
    },
    async revokeSource(id: string, input: Record<string, unknown>) {
      const parsed = parseRevokeSourceInput(input, purpose, turnResearchPurpose);
      if (!parsed.ok) throw new RequestError(400, parsed.message);
      const { expectedRev, use } = parsed;
      const read = () => translate(() => host.snapshot(tx => readOwnStudyTurn(tx, id)));
      const turn = await read();
      if (studyTurn(turn.value).caseId !== 'companion' || turn.purpose.includes('all')) throw new RequestError(409, '此原话用途不可单独撤回。');
      if (turn.ref.rev === expectedRev && !turn.purpose.includes(use)) return { status: 'revoked', ref: turn.ref, backgroundUnderstanding: turnResearchAccess(turn) };
      const research = use === turnResearchPurpose;
      const receipt = await translate(() => revokeTurn({
        purpose: use, type: setWorkspaceTeachingCommand,
        id: commandId(stableId(research ? 'revoke-memory-source-research' : 'revoke-memory-source', id, String(expectedRev))),
        input: { id, expectedRev, enabled: false, ...(research && { purpose: use }) },
      }));
      return { status: 'revoked', ref: receipt.wrote[0], backgroundUnderstanding: turnResearchAccess(await read()) };
    },
  };
}
