import { commandId, factId, type Db, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { pauseCare, resumeCare, readCarePause, type CarePauseStatus } from '@mangekyo/module-companion/views/care-pause';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { createStudioCommandHooks } from './command-hooks.ts';
import { stableId, storageRead, studioHost, studioLearner } from './identity.ts';

const gateId = factId(stableId('care-pause', studioLearner));

export const readCarePauseStatus = (tx: ReadTransaction, now = Date.now()): Promise<CarePauseStatus> =>
  readCarePause(storageRead(tx), factId(stableId('care-pause', tx.learner)), now);

export function openCarePause(db: Db, companion: LoadedModule) {
  const host = studioHost(db);
  const handle = host.boundHandler([companion], createStudioCommandHooks());
  const status = readCarePauseStatus;
  const read = () => host.snapshot(status);
  const run = (type: string, input: Record<string, unknown>, ...idParts: string[]) =>
    handle({ type, purpose: 'storage', input: { id: gateId, ...input }, id: commandId(stableId(...idParts)) });
  return {
    gateId, status, read,
    paused: async (tx: ReadTransaction, now = Date.now()) => (await status(tx, now)).active,
    async pause(requestKey: string, now = Date.now()) {
      const current = await read();
      if (current.active) return current;
      await run(pauseCare, { revision: current.revision, now: new Date(now).toISOString() }, 'pause-care', gateId, requestKey);
      return read();
    },
    async resume() {
      const current = await read();
      if (!current.revision || !current.active) return current;
      await run(resumeCare, { revision: current.revision }, 'resume-care', gateId, String(current.revision), String(Date.now()));
      return read();
    },
  };
}

export type CarePause = ReturnType<typeof openCarePause>;
