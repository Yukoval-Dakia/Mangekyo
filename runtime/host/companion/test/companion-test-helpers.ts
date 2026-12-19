import type { Db, DbTransaction, Tick } from '@mangekyo/kernel/host-api';
import { studioLearner } from '../../core/identity.ts';
import { seedStudioFact } from './fixtures/studio-pg.ts';
import type { studioTestCommands } from './modules.ts';

export const hooks = { onFactsChanged: async () => {} };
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
