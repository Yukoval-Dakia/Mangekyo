import { vi } from 'vitest';
import type { DbTransaction } from '@mangekyo/kernel/host-api';
import * as identity from '../../core/identity.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { conceptId, fixture } from '../../classroom-workbook/test/workbook-evidence.ts';
import { hooks } from './companion-test-helpers.ts';

export const paused = () => new Promise<void>(resolve => setTimeout(resolve, 500));

type HostOverrides = { readonly lockDurations: number[] };

export function instrumentStudioHost(overrides: HostOverrides) {
  const original = identity.studioHost;
  let active = false;
  let beforeLock: (() => Promise<void>) | undefined;
  let beforeLockRepeat = false;
  let onLock: ((tx: DbTransaction) => void) | undefined;
  const spy = vi.spyOn(identity, 'studioHost').mockImplementation((db, options) => {
    const host = original(db, options);
    if (!active) return host;
    return {
      ...host,
      lockedTx: async <T>(run: (tx: DbTransaction) => Promise<T>) => {
        const inject = beforeLock;
        if (inject) {
          if (!beforeLockRepeat) beforeLock = undefined;
          await inject();
        }
        return host.lockedTx(async tx => {
          const started = performance.now();
          const hook = onLock;
          if (hook) {
            onLock = undefined;
            hook(tx);
          }
          try {
            return await run(tx);
          } finally {
            overrides.lockDurations.push(performance.now() - started);
          }
        });
      },
    };
  });
  return {
    start() { active = true; },
    stop() { active = false; },
    armBeforeLock(run: () => Promise<void>, repeat = false) {
      beforeLock = run;
      beforeLockRepeat = repeat;
    },
    armOnLock(run: (tx: DbTransaction) => void) { onLock = run; },
    spy,
  };
}

export async function commute(db: Parameters<typeof fixture>[0]) {
  const base = await fixture(db);
  let at = base.now;
  const organizer = openOrganizer(db, base.activity, base.plan, hooks, undefined, undefined, () => at);
  await base.firstAnswer();
  const params = new URLSearchParams({ timeZone: base.timeZone });
  const bookmark = async () => {
    const { bookmarks, segments } = await organizer.commuteAudio(params);
    const segment = segments.find(item => item.conceptId === conceptId);
    return bookmarks[(segment ?? segments[0]!).segmentId]!;
  };
  const advanceDay = () => { at = new Date(Date.parse(at) + 86_400_000).toISOString(); };
  return { base, organizer, bookmark, advanceDay };
}
