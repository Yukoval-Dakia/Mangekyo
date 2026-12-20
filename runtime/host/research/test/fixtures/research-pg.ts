import {
  createPropagationHooks, derivationId, storeSettledValue,
  type DbTransaction, type FactId, type JsonObject, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { stableId, studioLearner } from '../../../core/identity.ts';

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

export async function withResearchPython<T>(run: (python: ReturnType<typeof createPythonDeriverHost>) => Promise<T>) {
  const python = createPythonDeriverHost({ maxWorkers: 1 });
  try {
    return await run(python);
  } finally {
    await python.close();
  }
}

export function edgePayload(
  kind: string, fromKind: string, fromId: string, toKind: string, toId: string, scope = 's',
) {
  const fromUse = { id: fromId, rev: 1, accessEpoch: '0' };
  const toUse = { id: toId, rev: 1, accessEpoch: '0' };
  return {
    kind, scope, from: { kind: fromKind, sourceUse: fromUse },
    to: { kind: toKind, sourceUse: toUse }, sourceUses: [fromUse, toUse],
  };
}
