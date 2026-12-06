import { commandId, factId, type Db, type ReadTransaction } from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { pauseCare, resumeCare, readCarePause, type CarePauseStatus } from '../../../modules/companion/care-pause.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { stableId, storageRead, studioHost, studioLearner } from './identity.ts';

const gateId = factId(stableId('care-pause', studioLearner));

export function openCarePause(db: Db, companion: LoadedModule) {
  const host = studioHost(db);
  const handle = host.boundHandler([companion], createStudioCommandHooks());
  const status = (tx: ReadTransaction, now = Date.now()): Promise<CarePauseStatus> => readCarePause(storageRead(tx), gateId, now);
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
