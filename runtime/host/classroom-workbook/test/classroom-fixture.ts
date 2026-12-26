import type { Db, FactId } from '@mangekyo/kernel/host-api';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { openClassrooms } from '../classroom.ts';

export const explain = (id: string, markdown: string, title = id) => ({ id, kind: 'explanation', title, markdown });
export const holdFact = (id: FactId, target: string) => ({
  kind: 'create' as const, id, factType: 'companion.memoryHold', purpose: ['storage'], data: { target, held: true },
});

export async function classroomFixture(db: Db) {
  const [activity, content] = await loadStudioTestModules('activity', 'content');
  const hooks = createStudioCommandHooks();
  return {
    db, activity, content, hooks,
    rooms: openClassrooms(db, activity, hooks), textbook: openTextbook(db, content, hooks),
    write: factWriter(db, { learner: studioLearner, purpose: 'storage' }),
  };
}

export function withClassroom(
  run: (env: Awaited<ReturnType<typeof classroomFixture>>) => Promise<void>, postgres = true,
) {
  return withLearnerDatabase(studioLearner, async db => run(await classroomFixture(db)), {
    postgres,
  });
}
