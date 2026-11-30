import { createHash } from 'node:crypto';
import { createAuthorizedFactReader, type Db, type ReadTransaction, type Tick } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { cancelWork, failWork, finishWork, readReadyWork, type WorkRef } from '../../kernel/src/work/index.ts';
import { runEffect } from '../../kernel/src/work/effects.ts';
import { readActiveTodos } from '../../kernel/src/work/todo-reads.ts';
import { completeTodo, endDispatchedTodo, readTodo, type TodoSpec } from '../../kernel/src/work/todos.ts';
import type { WorkerTariff } from '../../executors/teaching/research-worker.ts';
import { readActivitySubmissionBirth } from '../../modules/activity/learning-attempt-read.ts';
import { posttestSubmissionType } from '../../modules/activity/retention-posttest.ts';
import { studyTurn, turnAllowsBackgroundUnderstanding } from '../../modules/activity/values.ts';
import { workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { turnEvidenceType } from '../../modules/companion/activity-evidence.ts';
import { claimType } from '../../modules/companion/claim.ts';
import { memoryAssertionType } from '../../modules/companion/memory-assertion.ts';
import {
  discoverUnderstandingTodos as discoverUnderstandingTodosSupport,
  eligibleExtraction as eligibleExtractionSupport,
  openUnderstandingCitations as openUnderstandingCitationsSupport,
  readRadarTodo as readRadarTodoSupport,
  type ResearchHostDeps,
} from '../../modules/companion/research-host-support.ts';
import { createUnderstandingExtractionExecutor, publishUnderstandingCommand } from '../../modules/companion/research-triage-engine.ts';
import { researchPurpose } from '../../modules/companion/research.ts';
import type { ActivityCitation } from '../../modules/companion/understanding.ts';
import type { WorkerConsent } from '../../modules/companion/worker-consent.ts';
import { workerCall, workerCap } from '../research/worker-dispatch.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { workspaceGrantChecker } from './harness.ts';
import { notionModelRecipient, purpose, slotType, studioHost, studioLearner } from './identity.ts';
import { claimUndoToken } from './memory-claims.ts';
import { textSlice } from './reading.ts';
import { companionTeachingMethods, completedCompanionTurns } from './research-foreground.ts';
import { currentResearchSettings, independentScoutSource, researchReader, whenAvailable } from './research-sources.ts';
import { resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';
import { openWorkbookQuestionSources } from './workbook-diagnosis.ts';
import { undoTextbookCommand } from './workspace-textbook.ts';

export type UnderstandingTransport = {
  route: string; cost: 0; maySend?: WorkspaceSourceRecipient;
  sample(request: { instructions: string; input: string; providerEffectId: string }): Promise<string>;
};

const mayResearch: WorkspaceSourceRecipient = fact =>
  fact.type === turnEvidenceType ? turnAllowsBackgroundUnderstanding(fact) : fact.purpose.includes(researchPurpose) || fact.purpose.includes('all');
export const paidExtractionRecipient: WorkspaceSourceRecipient = fact =>
  fact.purpose.includes(researchPurpose) && (fact.type === workbookAttemptType || (fact.type === turnEvidenceType && turnAllowsBackgroundUnderstanding(fact)));

const understandingHostDeps: ResearchHostDeps = {
  mayResearch, paidExtractionRecipient, claimType, memoryAssertionType, whenAvailable, createAuthorizedFactReader,
  digest: (v: string) => createHash('sha256').update(v).digest('hex'), studyTurn, turnAllowsBackgroundUnderstanding,
  workbookAttemptType, posttestSubmissionType, readActivitySubmissionBirth,
  readActiveTodos: readActiveTodos as unknown as ResearchHostDeps['readActiveTodos'],
  resolveSource, openWorkbookQuestionSources, undoTextbookCommand, textSlice, researchReader, independentScoutSource,
  currentResearchSettings, workspaceGrantChecker, notionModelRecipient, teachingPurpose: purpose, teachingSlotType: slotType,
  companionTeachingMethods, completedCompanionTurns,
} as unknown as ResearchHostDeps;

export const openUnderstandingCitations = (tx: ReadTransaction, refs: readonly ActivityCitation[], activePurpose?: string, maySend?: WorkspaceSourceRecipient) =>
  openUnderstandingCitationsSupport(understandingHostDeps, tx, refs, activePurpose, maySend);
export const discoverUnderstandingTodos = (tx: ReadTransaction, reviewed: Tick, settingsRevision: number, now: number, recipient?: WorkspaceSourceRecipient, budgetCap = 0) =>
  discoverUnderstandingTodosSupport(understandingHostDeps, tx, reviewed, settingsRevision, now, recipient, budgetCap);
export const eligibleExtraction = (tx: ReadTransaction, spec: TodoSpec, recipient?: WorkspaceSourceRecipient, budgetCap = 0, callerPurpose = researchPurpose) =>
  eligibleExtractionSupport(understandingHostDeps, tx, spec as never, recipient, budgetCap, callerPurpose);
export const readRadarTodo = (tx: ReadTransaction, maySend: WorkspaceSourceRecipient, id?: string) =>
  readRadarTodoSupport(understandingHostDeps, tx, maySend, id);

export function openUnderstandingExtraction(
  db: Db, companion: LoadedModule, transport: UnderstandingTransport | undefined,
  paid?: { grant: WorkerConsent; tariff: WorkerTariff; signal: AbortSignal },
) {
  if (!transport && !paid) return undefined;
  if (transport && (!transport.route.trim() || transport.cost !== 0 || typeof transport.sample !== 'function')) {
    throw new Error('个性化抽取只接受已授权的零成本模型传输。');
  }
  const host = studioHost(db), scope = { learner: studioLearner };
  const route = paid?.grant.route ?? transport!.route;
  return createUnderstandingExtractionExecutor<WorkRef>({
    learner: studioLearner, understandingHostDeps,
    ...(paid ? { maySend: paidExtractionRecipient } : transport?.maySend ? { maySend: transport.maySend } : {}),
    budgetCap: paid ? workerCap(paid.grant, paid.tariff) : 0,
    route, isPaid: Boolean(paid), ...(paid ? { paidProfile: paid.grant.profile } : {}),
    claimUndoToken, snapshot: host.snapshot,
    readTodo: (tx, id) => readTodo(tx, id),
    readReadyWork: (tx, ref) => readReadyWork(tx, ref),
    cancelWork: (ref, todoId) => cancelWork(db, ref, tx => endDispatchedTodo(tx, todoId, 'cancelled')),
    failWork: (ref, todoId) => failWork(db, ref, tx => endDispatchedTodo(tx, todoId, 'failed')),
    finishWork: ref => finishWork(db, ref),
    completeTodoInTx: (tx, tick, ref, todo, resId) => completeTodo(tx, tick, ref, todo as never, resId),
    invokeModel: async ({ todoId, sourceId, instructions, input, basisDigest, matches, readOutput }) =>
      paid
        ? { kind: 'done', result: readOutput(await workerCall(db, todoId, sourceId, paid.grant, paid.tariff, matches, paid.signal).call('extract', instructions, input)) }
        : runEffect(db, { ...scope, ownerKind: 'derivation', ownerId: todoId, stepKey: 'extraction-v1', label: 'model:' + route,
            input: { instructions, input, ...(basisDigest ? { basis: basisDigest } : {}) } },
            (_effId, checkDispatch) => host.startLockedEffect(async tx => {
              await checkDispatch(tx);
              await matches(tx);
              const response = transport!.sample({ instructions, input, providerEffectId: _effId });
              void response.catch(() => {});
              return response;
            }, async response => readOutput(await response)), matches),
    publishCommand: ({ command, entries, afterFactsChanged, bindCommandRead }) =>
      host.boundHandler([companion], createStudioCommandHooks({ afterFactsChanged }), undefined, { bindCommandRead })(
        { ...scope, id: command, type: publishUnderstandingCommand, actor: 'companion', purpose: researchPurpose, input: { entries: entries as never } }),
  });
}
