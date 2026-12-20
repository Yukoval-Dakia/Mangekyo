import type { Db, DbTransaction, Tick } from '@mangekyo/kernel/host-api';
import { studioLearner } from '../../core/identity.ts';
import { openLearningTools } from '../learning-tools.ts';
import { openWorkspaceTools } from '../workspace-agent.ts';
import { seedStudioFact } from './fixtures/studio-pg.ts';
import type { studioTestCommands } from './modules.ts';

export const hooks = { onFactsChanged: async () => {} };
export const maySendAll = () => true;
export const authorizeAll = async () => {};

export function openLearningTestTools(
  db: Db, turn: string, extra?: Partial<Parameters<typeof openLearningTools>[0]>,
) {
  const authorize = extra?.authorize ?? authorizeAll;
  const track = extra?.track ?? (() => {});
  const maySend = extra?.maySend ?? maySendAll;
  const workspace = extra?.workspace ?? openWorkspaceTools({ db, turn, prior: [], authorize, track, maySend });
  return openLearningTools({
    db, turn, workspace, manageBeliefs: false, maySend, authorize,
    authorizeRemote: async () => true, track, trackRetention() {}, readContext: async () => undefined,
    ...extra,
  });
}

export async function execLearningTool(
  tools: ReturnType<typeof openLearningTools>,
  name: Parameters<ReturnType<typeof openLearningTools>['execute']>[0],
  args: Record<string, unknown>,
  step: number,
) {
  const res = await tools.execute(name, args, {
    step, handles: {}, receiveImage: () => {}, priorRead: Promise.resolve(),
  });
  return res as { ok: boolean; data?: Record<string, unknown>; code?: string; field?: string };
}
export const numericQ = {
  id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null, explanation: null,
};
export const yesterday = () => new Date(Date.now() - 86_400_000).toISOString();
export const localTzParams = () => new URLSearchParams({
  timeZone: new Date().getUTCHours() >= 12 ? 'America/Los_Angeles' : 'Asia/Tokyo',
});

export type Send = ReturnType<typeof studioTestCommands>['send'];

export function savePaper(
  send: Send, id: string, title: string, questions: object[], savedAt = new Date().toISOString(), key = 'paper',
) {
  return send('activity.saveWorkbookPaper', key, { id, data: { title, materialId: null, savedAt, questions } });
}

export function submitAttempt(
  send: Send, paperId: string, id: string, requestId: string,
  answers: Record<string, string>, submittedAt = new Date().toISOString(),
) {
  return send('activity.submitWorkbookAttempt', 'attempt', { id, data: { paperId, requestId, submittedAt, answers } });
}

export function seedStudio(
  db: Db,
  run: (
    seed: (id: string, type: string, data: unknown, purpose?: string[]) => Promise<void>,
    tx: DbTransaction, tick: Tick,
  ) => Promise<void> | void,
) {
  return db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await run((id, type, data, purpose) => seedStudioFact(tx, tick, id, type, data, purpose), tx, tick);
  }));
}
