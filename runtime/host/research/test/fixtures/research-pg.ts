import { vi } from 'vitest';
import {
  createPropagationHooks, derivationId, listEffectRows, openDurableJobs, recordCompletedEffect, storeSettledValue,
  type Db, type DurableJobHandler, type ManifestInput,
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

export function priceFacultyModel(
  { activeProviderId, model }: { activeProviderId: string; model: string }, inputPerMillion = 1, outputPerMillion = 2,
) {
  vi.stubEnv('MANGEKYO_FACULTY_MODEL_RATES', JSON.stringify({
    [activeProviderId]: { model, inputPerMillion, outputPerMillion },
  }));
}

export const assistantResponse = (
  message: { content: string | null; tool_calls?: unknown[] }, finish_reason: 'stop' | 'length' | 'tool_calls',
  usage = { prompt_tokens: 40, completion_tokens: 20 },
) => Response.json({ choices: [{ finish_reason, message: { role: 'assistant', ...message } }], usage });

export const assistantJson = (content: unknown, usage?: Parameters<typeof assistantResponse>[2]) =>
  assistantResponse({ content: JSON.stringify(content) }, 'stop', usage);

export const effects = (db: Db, label: string, state?: 'done') =>
  studioHost(db).snapshot(tx => listEffectRows(tx, { label, ...(state && { state }) }));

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

export const maintenanceUsage = { model: 'fixture-model', durationMs: 1 };

const maintenanceProposal = (rationale: string) =>
  ({ shouldAct: true, rationale, suggestedEdges: [], suggestedSummaryUpdates: [] });

export function prepNoteProposal(id: FactId, rationale: string) {
  const suggestedPrepNote = { title: '备课', focusConceptIds: [id], summary: '复习', actionSteps: ['画图'] };
  return { ...maintenanceProposal(rationale), suggestedPrepNote };
}

export function verifiedExercise(
  conceptId: FactId, prompt: string, answer: string, rationale: string, proposalReason = '',
) {
  const question = {
    conceptId, prompt, answer, explanation: '相加', rationale,
    completeness: { answerable: true, requiresDiagram: false, referents: [] },
  };
  const verifyQuestion = vi.fn(async () => ({
    status: 'verified' as const, method: 'dual_solve' as const, solverAnswers: [answer, answer], pythonChecked: false,
  }));
  const proposal = { ...maintenanceProposal(proposalReason), suggestedQuestions: [question] };
  const agent = vi.fn(async () => ({ proposal, usage: maintenanceUsage }));
  return { agent, verifyQuestion };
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

export type SlotFactInput = Extract<ManifestInput, { kind: 'fact' }> & { mode: 'following'; rev: Revision };
type SettledSlot = Pick<Parameters<typeof storeSettledValue>[2], 'slotType' | 'key' | 'deriver'> & {
  idSeed: readonly string[];
  purpose: string;
  value: JsonObject;
  scope?: JsonObject;
};

export function publishSettledSlot(
  tx: DbTransaction, tick: Tick, opts: SettledSlot & { inputs: readonly SlotFactInput[] },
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
  tx: DbTransaction, tick: Tick, ids: readonly FactId[], slot: SettledSlot,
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
