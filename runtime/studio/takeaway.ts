import { createHmac, randomBytes } from 'node:crypto';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { factId, isFactUnavailable, type CommandHooks, type Db, type Json, type ReadTransaction } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { takeawayDisplay, takeawayFeedback, takeawayOpen, takeawaySave, takeawayUndo } from '../../modules/activity/takeaway-host.ts';
import { purpose, stableId, studioHost } from './identity.ts';
import { RequestError } from './sessions.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { requestError as reject } from './endpoint-kit.ts';

export function openTakeaway(db: Db, activity: LoadedModule, hooks: CommandHooks = createStudioCommandHooks()) {
  const key = randomBytes(32);
  const sign = (scope: unknown) => createHmac('sha256', key).update(canonicalJsonString(scope)).digest('base64url');
  const host = studioHost(db);
  const deps = (tx: ReadTransaction, handle: Parameters<typeof takeawaySave>[0]['handle']) => ({
    scope: tx, read: host.read(tx, storagePurpose), handle, reject, sign, stable: stableId,
    unavailable: isFactUnavailable,
  });
  const asRequest = async <T>(run: () => Promise<T>) => {
    try { return await run(); }
    catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(400, error instanceof Error ? error.message : '请求无效。');
    }
  };
  const mutate = (paperId: string, attemptId: string | undefined, op: 'save' | 'open' | 'display' | 'undo', input: unknown) =>
    asRequest(() => host.lockedTx<unknown>(tx => {
      const handle = host.boundHandler([activity], hooks, tx);
      const bound = deps(tx, request => handle({ ...request, input: request.input as Json }));
      if (op === 'save') {
        if (!attemptId) throw reject(400, '口诀需要绑定正式作答。');
        return takeawaySave(bound, factId(paperId), factId(attemptId), input);
      }
      return op === 'undo' ? takeawayUndo(bound, input)
        : op === 'open' ? takeawayOpen(bound, factId(paperId), input)
        : takeawayDisplay(bound, factId(paperId), input);
    }));
  const read = (paperId: string, attemptId: string, itemId: string) => asRequest(() => host.snapshot(tx =>
    takeawayFeedback(deps(tx, () => Promise.reject(new Error('feedback is read-only'))),
      factId(paperId), factId(attemptId), itemId, host.read(tx, purpose))));
  return { mutate, read };
}
