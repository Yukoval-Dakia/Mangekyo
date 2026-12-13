import { expect } from 'vitest';
import { acknowledgeStartedWork, listWorkRows, relayPending, type Db } from '@mangekyo/kernel/host-api';
import { studioLearner } from '../../../core/identity.ts';
import { paperVisionDeriver } from '../../../core/intake-vision.ts';

export async function queuedVision(db: Db, sourceId: string) {
  const route = { deriver: paperVisionDeriver };
  const ids: string[] = [];
  await relayPending(db, async (_, executionRef) => { ids.push(executionRef); }, route);
  expect(ids).toHaveLength(1);
  const ref = await acknowledgeStartedWork(db, ids[0]!, route);
  const [work] = await db.snapshot({ learner: studioLearner }, tx =>
    listWorkRows(tx, { slotKey: sourceId, states: ['ready'], outboxState: 'routed_delivered' }));
  expect(ref?.workId).toBe(work?.id);
  if (!ref) throw new Error('投递回执未关联任务');
  return ref;
}
