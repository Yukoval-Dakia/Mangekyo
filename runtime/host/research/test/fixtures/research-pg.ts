import {
  createPropagationHooks, derivationId, openDurableJobs, recordCompletedEffect, storeSettledValue,
  type Db, type DurableJobHandler,
  type DbTransaction, type FactId, type JsonObject, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  gradeWorkbook, workbookGradingVersion, type WorkbookPaper,
} from '@mangekyo/module-activity/views/workbook-values';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../../core/command-hooks.ts';
import { stableId, storageRead, studioHost, studioLearner } from '../../../core/identity.ts';
import { mockProviderSettings } from '../../../companion/test/fixtures/studio-config.ts';
import { loadStudioTestModules, type studioTestCommands } from '../../../companion/test/modules.ts';
import { openCarePause } from '../../../core/care-pause.ts';
import { registerPreparedOffering, type RegisterPreparedOfferingRequest } from '../../offering-reconciliation.ts';
import { openResearch } from '../../research.ts';
import { openKnowledgeMaintenance } from '../../research-maintenance.ts';

export function gradeNumericAttempt(
  paperId: string, paper: WorkbookPaper, requestId: string, submittedAt: string, answer = '0',
) {
  const answers = Object.fromEntries(paper.questions.map(q => [q.id, answer]));
  return {
    paperId, paper, requestId, submittedAt, gradingVersion: workbookGradingVersion, ...gradeWorkbook(paper, answers),
  };
}

export const researchDatabase = (run: (db: Db) => Promise<void>) =>
  withLearnerDatabase(studioLearner, run, { postgres: Boolean(testDatabaseUrl) });

export async function enablePaidResearch(db: Db, requestId: string, dailyBudgetUsd: number) {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  await openResearch(db, activity, companion).configure({
    requestId, revision: 0, enabled: true, dailyBudgetUsd, confirmPaidResearch: true,
  });
  return companion;
}

export const assistantJson = (content: unknown, usage = { prompt_tokens: 40, completion_tokens: 20 }) =>
  Response.json({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(content) } }], usage,
  });

export async function offeringScenario(db: Db) {
  const host = studioHost(db);
  const hooks = createStudioCommandHooks();
  const mods = await loadStudioTestModules('activity', 'companion', 'content', 'plan');
  async function register(request: RegisterPreparedOfferingRequest) {
    const result = await host.lockedTx(tx => registerPreparedOffering(db, tx, mods, hooks, request));
    if (result.status !== 'registered') throw Error(`${request.requestKey}: ${result.bucket} / ${result.reason}`);
    return result;
  }
  return { host, hooks, mods, register };
}

export async function maintenance(db: Db, extra: Partial<Parameters<typeof openKnowledgeMaintenance>[1]> = {}) {
  const [activity, content, companion] = await loadStudioTestModules('activity', 'content', 'companion');
  return openKnowledgeMaintenance(db, { activity, content, carePause: openCarePause(db, companion),
    loadProvider: async () => mockProviderSettings(), ...extra });
}
export function maintenanceJobs(db: Db, run: DurableJobHandler['run']) {
  const jobs = openDurableJobs(db, {
    learner: studioLearner, handlers: { research_maintenance: { lane: 'bg-staff-speculative', run } },
  });
  return Object.assign(jobs, { [Symbol.dispose]: () => jobs.stop() });
}

export const MAINTENANCE_GRANT = ['storage', 'teaching', 'background-research'] as const;

export const BG_GRANT = ['storage', 'background-research'] as const;
export const TEACH_GRANT = ['storage', 'teaching'] as const;
export const STORE_GRANT = ['storage'] as const;

export const tbPage = (title: string, text: string, extra: Record<string, unknown> = {}) => ({
  title, blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text } }], ...extra,
});

export async function createResearchPage(
  db: Db, send: ReturnType<typeof studioTestCommands>['sendAs'], key: string, id: FactId,
  title: string, body: string, at?: number, actor: 'companion' | 'learner' = 'companion',
) {
  const receipt = await send('content.createTextbookPage', key, {
    id, clientEditSeq: 0, purpose: TEACH_GRANT, page: tbPage(title, body),
  }, actor);
  if (receipt.state !== 'done') throw Error(`${key}: ${receipt.state}`);
  if (at !== undefined) await studioHost(db).tx(tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
    ownerKind: 'session', ownerId: receipt.commandId, stepKey: 'bg-tb',
    label: 'background-textbook-created-v1', input: {}, result: { at },
  })));
  return { id, commandId: receipt.commandId };
}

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
