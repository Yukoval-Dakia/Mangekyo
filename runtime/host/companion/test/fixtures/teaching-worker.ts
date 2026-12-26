import type { Db } from '@mangekyo/kernel/host-api';
import {
  acknowledgeStartedWork, relayPending, type WorkDeliveryLane, type WorkRef,
} from '../../../../../kernel/src/work/index.ts';
import { teach } from '../../teach.ts';

export function relayStarted(
  db: Db, lane: WorkDeliveryLane, run: (ref: WorkRef, intent: string) => Promise<unknown>,
  missing: 'skip' | 'fail' = 'skip',
) {
  return relayPending(db, async (_, intent) => {
    const ref = await acknowledgeStartedWork(db, intent, lane);
    if (ref) await run(ref, intent);
    else if (missing === 'fail') throw new Error('Missing teaching work');
  }, lane);
}

export async function runTeachingWorker(db: Db, lane: WorkDeliveryLane, completed?: Parameters<typeof teach>[4]) {
  let dispatched = 0;
  await relayStarted(db, lane, async ref => {
    dispatched++;
    await teach(db, ref, undefined, [], completed);
  }, 'fail');
  return dispatched;
}
