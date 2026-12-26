import {
  createPropagationHooks, derivationId, openDurableJobs, storeSettledValue, type Db, type DurableJobHandler,
  type DbTransaction, type FactId, type JsonObject, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { stableId, storageRead, studioLearner } from '../../../core/identity.ts';
import { mockProviderSettings } from '../../../companion/test/fixtures/studio-config.ts';
import { loadStudioTestModules } from '../../../companion/test/modules.ts';
import { openCarePause } from '../../../core/care-pause.ts';
import { openKnowledgeMaintenance } from '../../research-maintenance.ts';

export async function maintenance(db: Db, extra: Partial<Parameters<typeof openKnowledgeMaintenance>[1]> = {}) {
  const [activity, content, companion] = await loadStudioTestModules('activity', 'content', 'companion');
  return openKnowledgeMaintenance(db, { activity, content, carePause: openCarePause(db, companion),
    loadProvider: async () => mockProviderSettings(), ...extra });
}
export const maintenanceJobs = (db: Db, run: DurableJobHandler['run']) =>
  openDurableJobs(db, {
    learner: studioLearner, handlers: { research_maintenance: { lane: 'bg-staff-speculative', run } },
  });

export const MAINTENANCE_GRANT = ['storage', 'teaching', 'background-research'] as const;

export const BG_GRANT = ['storage', 'background-research'] as const;
export const TEACH_GRANT = ['storage', 'teaching'] as const;
export const STORE_GRANT = ['storage'] as const;

export const tbPage = (title: string, text: string, extra: Record<string, unknown> = {}) => ({
  title, blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text } }], ...extra,
});

export type SlotFactInput = {
  kind: 'fact';
  mode: 'following';
  id: FactId;
  rev: Revision;
  accessEpoch: Tick;
};

export function publishSettledSlot(
  tx: DbTransaction,
  tick: Tick,
  opts: {
    idSeed: readonly string[];
    slotType: string;
    key: string;
    deriver: string;
    purpose: string;
    value: JsonObject;
    inputs: readonly SlotFactInput[];
    scope?: JsonObject;
  },
) {
  return storeSettledValue(tx, tick, {
    kind: 'publish', previous: null, id: derivationId(stableId(...opts.idSeed)),
    slotType: opts.slotType, key: opts.key, deriver: opts.deriver, scope: opts.scope ?? {},
    manifest: {
      version: 1, learner: tx.learner ?? studioLearner, purpose: opts.purpose, gatherTick: tick,
      inputs: [...opts.inputs],
    },
    value: { kind: 'value', value: opts.value },
  }, createPropagationHooks([]));
}

export function readWitnessFacts(tx: ReadTransaction, ids: readonly FactId[]) {
  const read = storageRead(tx);
  return Promise.all(ids.map(id => read.fact(id, { mode: 'following' })));
}

export async function publishWitnessSlot(
  tx: DbTransaction, tick: Tick, ids: readonly FactId[], slot: Omit<Parameters<typeof publishSettledSlot>[2], 'inputs'>,
) {
  const facts = await readWitnessFacts(tx, ids);
  const inputs = facts.map(({ ref, accessEpoch }): SlotFactInput => ({
    kind: 'fact', mode: 'following', id: ref.id, rev: ref.rev, accessEpoch,
  }));
  return publishSettledSlot(tx, tick, { ...slot, inputs });
}

export async function withResearchPython<T>(run: (python: ReturnType<typeof createPythonDeriverHost>) => Promise<T>) {
  const python = createPythonDeriverHost({ maxWorkers: 1 });
  try {
    return await run(python);
  } finally {
    await python.close();
  }
}
