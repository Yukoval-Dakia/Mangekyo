import type { Db } from '@mangekyo/kernel/host-api';
import { acknowledgeStartedWork, relayPending, type WorkDeliveryLane } from '../../../../../kernel/src/work/index.ts';
import { teach } from '../../teach.ts';

export async function runTeachingWorker(db: Db, lane: WorkDeliveryLane, completed?: Parameters<typeof teach>[4]) {
  let dispatched = 0;
  await relayPending(db, async (_, intent) => {
    const ref = await acknowledgeStartedWork(db, intent, lane);
    if (!ref) throw new Error('Missing teaching work');
    dispatched++;
    await teach(db, ref, undefined, [], completed);
  }, lane);
  return dispatched;
}
