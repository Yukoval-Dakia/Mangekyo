import {
  newUlid, recordCompletedEffect,
  type Db, type DbTransaction, type ExternalSourceCheck, type Json, type LoadedModule, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { manageStandingDirectiveCommand } from '@mangekyo/module-companion/views/standing-directive';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { clientRequest, openStudioEndpointHost, requestError } from '../core/endpoint-kit.ts';
import { loadedCommandSchema, stableId, ulidExact } from '../core/identity.ts';
import { directiveDecisionKey, readSessionHistory } from '../knowledge/session-history.ts';
import { undoDirective } from '../core/decisions.ts';

export function openDirectiveActions(db: Db, companion: LoadedModule) {
  const host = openStudioEndpointHost(db);
  const hooks = createStudioCommandHooks();
  const send = async (tx: DbTransaction, requestId: string, input: unknown) => {
    let parsed: Json;
    try {
      parsed = loadedCommandSchema(companion, manageStandingDirectiveCommand).schema.parse(input) as Json;
    } catch (error) {
      throw requestError(400, error instanceof Error ? error.message : '长期嘱托格式无效。');
    }
    const receipt = await host.boundHandler([companion], hooks, tx)({
      actor: 'learner', purpose: 'storage', type: manageStandingDirectiveCommand, requestId, input: parsed,
    });
    return { ...receipt, undo_token: receipt.commandId };
  };

  return async (input: Record<string, unknown>, watermark: string) => {
    const { action, sessionId, turnId, draftId, undo_token: token } = input;
    const requestId = clientRequest(input.requestId);
    if (action === 'undo') return undoDirective(db, token, watermark, hooks);
    if (action === 'pause' || action === 'resume' || action === 'cancel' || action === 'revise')
      return host.writeAtWatermark(watermark, tx => send(tx, requestId, input));
    if ((action !== 'create' && action !== 'dismiss') || typeof sessionId !== 'string' || !ulidExact.test(sessionId) ||
        typeof turnId !== 'string' || !ulidExact.test(turnId) || typeof draftId !== 'string' || !ulidExact.test(draftId))
      throw requestError(400, '请在同伴回复中确认嘱托。');

    const currentDraft = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
      const timeline = await readSessionHistory(tx, sessionId, check);
      const turn = timeline.find(row => row.id === turnId && row.derivationId === draftId);
      const draft = turn?.feedback?.standingDirectiveDraft;
      if (!draft || turn.submission.caseId !== 'companion' || turn.submission.classroom || turn.submission.turnOnly ||
          timeline[0]?.submission.turnOnly || timeline[0]?.submission.attachment?.mode === 'prepare')
        throw requestError(409, '这条嘱托草案已失效。');
      return draft;
    };
    return host.offlineGuarded(
      () => action,
      async (tx, check) => { await currentDraft(tx, check); },
      async (tx, check) => {
        const { text, match } = await currentDraft(tx, check);
        // Temporal 只接受合法的 ULID，确认幂等性由回复版本与决定回执保证。
        const receipt = action === 'create'
          ? await send(tx, stableId('confirm-directive', draftId), { action, id: newUlid(), text, match })
          : { status: 'dismissed' };
        await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
          ...directiveDecisionKey(turnId, draftId), input: { draftId }, result: { action },
        }));
        return receipt;
      },
    )(input, watermark);
  };
}
