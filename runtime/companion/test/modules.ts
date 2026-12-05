import '../register-services.ts';
import { fileURLToPath } from 'node:url';
import { createCommandHandler } from '../../../kernel/src/commands/handle.ts';
import { commandId, type CommandRequest, type Db } from '../../../kernel/src/host-api.ts';
import { loadModuleDirectory, type LoadedModule } from '../../../kernel/src/loader.ts';
import { stableId, studioLearner } from '../../host-core/identity.ts';

const moduleCache = new Map<string, Promise<LoadedModule>>();

export function loadStudioTestModule(name: string) {
  let cached = moduleCache.get(name);
  if (!cached) {
    cached = loadModuleDirectory(fileURLToPath(new URL('../../../modules/' + name, import.meta.url)));
    moduleCache.set(name, cached);
  }
  return cached;
}

export async function loadStudioTestModules<Names extends string[]>(...names: Names) {
  return (await Promise.all(names.map(loadStudioTestModule))) as { [Index in keyof Names]: LoadedModule };
}

export function studioTestCommands(
  db: Db, modules: readonly LoadedModule[], namespace: string | ((key: string) => string), defaultPurpose: string,
  options: Partial<Pick<Parameters<typeof createCommandHandler>[1], 'hooks' | 'crossModuleWrites'>> = {},
) {
  const handle = createCommandHandler(db, { modules, hooks: { async onFactsChanged() {} }, ...options });
  const identity = typeof namespace === 'string' ? (key: string) => stableId(namespace, key) : namespace;
  const sendAs = (type: string, key: string, input: unknown, actor: CommandRequest['actor'] = 'learner', purpose = defaultPurpose) =>
    handle({ learner: studioLearner, actor, purpose, id: commandId(identity(key)), type, input: input as CommandRequest['input'] });
  return {
    handle, sendAs,
    send: (type: string, key: string, input: unknown, purpose = defaultPurpose) => sendAs(type, key, input, 'learner', purpose),
  };
}

export const studioFactEpoch = (db: Db) => (id: string) => db.snapshot({ learner: studioLearner }, async tx => {
  const { rows: [row] } = await tx.query<{ epoch: string }>(
    'SELECT access_epoch::text AS epoch FROM facts WHERE learner_id=$1 AND id=$2', [tx.learner, id]);
  return row!.epoch;
});
