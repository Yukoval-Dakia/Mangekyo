import { studioTestCommands } from '../../../runtime/host/companion/test/modules.ts';
import { id, seed } from './profile.mjs';

// One independent writer per learner, with no unbounded queue if foreground holds the lock.
export function background(db, modules, mode, recompute, hooks) {
  const { send, sendAs } = studioTestCommands(db, modules, seed + '-load', 'storage', { hooks });
  const counts = { completed: 0, busy: 0, failures: 0 };
  let pending;
  const task = async () => {
    const n = counts.completed;
    if (mode === 'race') {
      await send('content.setQuestionTeaching', 'toggle' + n, {
        id: id('q', 2), expectedRev: n + 1, allowed: n % 2 === 0,
      });
      await recompute();
    } else {
      await sendAs('activity.saveWorkspaceEntry', 'save' + n, {
        id: id('background'), ...(n ? { expectedRev: n } : {}), purpose: 'storage', basis: [],
        entry: { kind: 'page', title: 'P0', body: String(n), tags: [], links: [] },
      }, 'companion');
    }
    counts.completed++;
  };
  function schedule() {
    if (pending) {
      counts.busy++;
      return;
    }
    pending = task().catch(error => {
      counts.failures++;
      if (process.env.P0_DEBUG === 'synthetic') console.error(error);
    }).finally(() => { pending = undefined; });
  }
  const timer = setInterval(schedule, 1000);
  schedule();
  return async () => {
    clearInterval(timer);
    await pending;
    return counts;
  };
}
