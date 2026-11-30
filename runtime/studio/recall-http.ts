import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { CommandHooks, Db } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { studyKit } from '../../executors/teaching/study-kit.ts';
import { studyTurn } from '../../modules/activity/values.ts';
import { purpose, studioHost, studioLearner } from './identity.ts';
import { createRecallHttpView } from '../../modules/plan/recall-studio-host.ts';
import { openRecall, RecallRequestError } from './recall.ts';
import { displaySigner, parseDisplayBody, readMount, readRequestId, verifyDisplayReceipt } from '../../modules/activity/recall-http-support.ts';

export { recallDisplayToken } from '../../modules/activity/recall-http-support.ts';

export function openRecallHttp(db: Db, activity: LoadedModule, hooks?: CommandHooks) {
  const key = randomBytes(32);
  const sign = displaySigner(studioLearner, key);
  const host = studioHost(db);

  const service = openRecall(db, activity, {
    ...(hooks ? { hooks } : {}),
    async verifyDisplay(receipt: unknown) {
      // Only display() below forwards a receipt to the service. A signed grant
      // binds the app's report to the delivered reveal and its original request.
      return verifyDisplayReceipt(receipt, sign);
    },
  });

  return createRecallHttpView({
    service, studyKit, studyTurn, readMount, readRequestId,
    parseDisplayBody: (body, headers: IncomingHttpHeaders) => parseDisplayBody(body, headers),
    signReveal: grant => sign(grant).toString('hex'),
    makeError: (status, message) => new RecallRequestError(status, message),
    isNotFound: error => error instanceof RecallRequestError && error.status === 404,
    snapshot: run => host.snapshot(tx => run(host.read(tx, purpose))),
  });
}

export type RecallHttp = ReturnType<typeof openRecallHttp>;
