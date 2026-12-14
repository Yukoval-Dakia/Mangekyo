import {
  isRecord, listEffectRows, readDurableJobRequest, stableId, type Db, type DurableJobHandler, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { resolveAuthorizedProvider } from '../core/endpoint-kit.ts';
import { studioHost, studioLearner } from '../core/identity.ts';
import { type openTextbook, parseTextbookGenerateRequest } from './textbook.ts';

// Older workers and synchronous calls used a request-scoped effect, sometimes scoped to a workspace grant too.
async function previousEffect(tx: ReadTransaction, requestId: string) {
  const read = async (id: string) => (await listEffectRows(tx, {
    ownerKind: 'session', ownerId: stableId('studio-endpoint-effects'), stepKey: `textbook-generate:${id}`, limit: 1,
  }))[0];
  const direct = await read(requestId);
  if (direct) return direct;
  const route = await resolveAuthorizedProvider({ task: 'authoring', background: true });
  return route && read(stableId(requestId, route.provider.activeProviderId, route.workspaceRevision));
}

export function textbookGenerateHandler(db: Db, textbook: Pick<ReturnType<typeof openTextbook>, 'generate'>): DurableJobHandler {
  return {
    lane: 'user-async',
    prepare: async input => {
      const base = parseTextbookGenerateRequest(input).requestId;
      return studioHost(db).snapshot(async tx => {
        let requestId = base;
        let jobScoped = true;
        // All submitters follow the same chain. The kernel's unique key coalesces concurrent retries.
        for (;;) {
          const job = await readDurableJobRequest(tx, 'textbook_generate', requestId);
          if (job?.status === 'running' || job?.status === 'done') break;
          if (job) {
            requestId = stableId('textbook-retry', requestId, job.id);
            continue;
          }
          if (requestId === base) {
            const effect = await previousEffect(tx, base);
            if (effect && (effect.state !== 'done' || (isRecord(effect.result) && effect.result.failed))) {
              requestId = stableId('textbook-retry-effect', base);
              continue;
            }
            jobScoped = !effect;
          }
          break;
        }
        return { requestId, input: { ...input, requestId, jobScoped } };
      });
    },
    // Jobs queued before deployment keep their original effect key, even after a worker restart.
    run: ctx => textbook.generate(
      { ...ctx.input, requestId: ctx.requestId, learner: studioLearner },
      ctx.signal, stage => ctx.setStage(stage), ctx.input.jobScoped === true ? ctx.id : undefined,
    ),
  };
}
