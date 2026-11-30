import { commandId, factId, learnerId, type FactSnapshot } from '../../../../kernel/src/declarations/index.ts';
import { createBusScope } from '../../../../kernel/src/bus.ts';
import { createCommandHandler } from '../../../../kernel/src/commands/handle.ts';
import type { CommandRequest } from '../../../../kernel/src/commands/contracts.ts';
import type { Json } from '../../../../kernel/src/declarations/types.ts';
import { noteModule } from '../../../../kernel/test/commands/fixture.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
export const ref = (n: number) => factId(String(n).padStart(26, '0'));
export const command = (n: number) => commandId(ref(n));
export const following = (id: ReturnType<typeof ref>) => ({ id, mode: 'following' as const });

export async function withGoldenBus(run: (context: {
  bus: ReturnType<typeof goldenBus>['bus'];
  write: ReturnType<typeof goldenBus>['write'];
}) => Promise<void>) {
  await withLearnerDatabase(learner, db => run(goldenBus(db)), { postgres: false });
}

function goldenBus(database: Parameters<typeof createCommandHandler>[0]) {
  const handle = createCommandHandler(database, {
    modules: [noteModule(['storage', 'teaching'])],
    hooks: { onFactsChanged: async () => {} },
  });
  const bus = createBusScope({ db: database, learner }, {
    actor: 'companion', purpose: 'teaching', defaultPreset: 'full',
    presets: new Map([['full', (fact: FactSnapshot): Json => fact.value]]),
    maySend: fact => fact.ref.id !== ref(3),
  }, handle);
  const write = (n: number, type: string, input: CommandRequest['input']) =>
    handle({ learner, id: command(n), type, input, actor: 'learner', purpose: 'storage' });
  return { bus, write };
}
