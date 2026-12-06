import { createHash } from 'node:crypto';
import { createAuthorizedFactReader, type Db, type FactSnapshot, type Json, type ReadTransaction, type Tick } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { runEffect } from '../../kernel/src/work/effects.ts';
import { cancelWork, failWork, finishWork, readReadyWork, type WorkRef } from '../../kernel/src/work/index.ts';
import { readActiveTodos } from '../../kernel/src/work/todo-reads.ts';
import { completeTodo, endDispatchedTodo, readTodo, type TodoSpec } from '../../kernel/src/work/todos.ts';
import { readActivitySubmissionBirth } from '../../modules/activity/learning-attempt-read.ts';
import { posttestSubmissionType } from '../../modules/activity/retention-posttest.ts';
import { studyTurn, turnAllowsBackgroundUnderstanding } from '../../modules/activity/values.ts';
import { workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { turnEvidenceType } from '../../modules/companion/activity-evidence.ts';
import { claimType } from '../../modules/companion/claim.ts';
import { memoryAssertionType } from '../../modules/companion/memory-assertion.ts';
import {
  discoverUnderstandingTodos as discoverSupport, eligibleExtraction as eligibleSupport,
  openUnderstandingCitations as citationsSupport, readRadarTodo as radarSupport, type ResearchHostDeps,
} from '../../modules/companion/research-host-support.ts';
import { createUnderstandingExtractionExecutor, publishUnderstandingCommand } from '../../modules/companion/research-triage-engine.ts';
import { researchPurpose } from '../../modules/companion/research.ts';
import type { ActivityCitation } from '../../modules/companion/understanding.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { requireService, type StudioCrossDomainServices } from '../host-core/context.ts';
import { workspaceGrantChecker } from '../host-core/harness.ts';
import { claimUndoToken, modelRecipientKey, purpose, slotType, studioHost, studioLearner } from '../host-core/identity.ts';
import { textSlice } from '../host-core/reading.ts';
import { resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { undoTextbookCommand } from '../knowledge/workspace-textbook.ts';
import { companionTeachingMethods, completedCompanionTurns } from './research-foreground.ts';
import { purposeAllows } from './research-shared.ts';
import { currentResearchSettings, researchReader, whenAvailable } from './research-sources.ts';

export type UnderstandingTransport = {
  route: string; cost: 0; maySend?: WorkspaceSourceRecipient;
  sample(request: { instructions: string; input: string; providerEffectId: string }): Promise<string>;
};

const mayResearch: WorkspaceSourceRecipient = fact =>
  fact.type === turnEvidenceType ? turnAllowsBackgroundUnderstanding(fact) : purposeAllows(fact.purpose, researchPurpose);

export const backgroundExtractionRecipient: WorkspaceSourceRecipient = fact =>
  fact.purpose.includes(researchPurpose) &&
  (fact.type === workbookAttemptType || (fact.type === turnEvidenceType && turnAllowsBackgroundUnderstanding(fact)));

const makeHostDeps = (services?: StudioCrossDomainServices): ResearchHostDeps => ({
  mayResearch, claimType, memoryAssertionType, whenAvailable, createAuthorizedFactReader,
  digest: (v: string) => createHash('sha256').update(v).digest('hex'),
  studyTurn, turnAllowsBackgroundUnderstanding, workbookAttemptType, posttestSubmissionType, readActivitySubmissionBirth,
  readActiveTodos: readActiveTodos as unknown as ResearchHostDeps['readActiveTodos'], resolveSource,
  openWorkbookQuestionSources: (tx: ReadTransaction, sub: FactSnapshot, access: Record<string, unknown>, itemId?: string) =>
    requireService(services, 'openWorkbookQuestionSources')(tx, sub, access, itemId),
  undoTextbookCommand, textSlice, researchReader, currentResearchSettings, workspaceGrantChecker, modelRecipientKey,
  teachingPurpose: purpose, teachingSlotType: slotType, companionTeachingMethods, completedCompanionTurns,
}) as unknown as ResearchHostDeps;

let cachedDeps: ResearchHostDeps | undefined;
const defaultDeps = () => (cachedDeps ??= makeHostDeps());

export function openUnderstandingCitations(tx: ReadTransaction, refs: readonly ActivityCitation[], activePurpose?: string, maySend?: WorkspaceSourceRecipient) {
  return citationsSupport(defaultDeps(), tx, refs, activePurpose, maySend);
}
export function discoverUnderstandingTodos(tx: ReadTransaction, reviewed: Tick, settingsRevision: number, now: number, recipient?: WorkspaceSourceRecipient, budgetCap = 0) {
  return discoverSupport(defaultDeps(), tx, reviewed, settingsRevision, now, recipient, budgetCap);
}
export function eligibleExtraction(tx: ReadTransaction, spec: TodoSpec, recipient?: WorkspaceSourceRecipient, budgetCap = 0, callerPurpose = researchPurpose) {
  return eligibleSupport(defaultDeps(), tx, spec as Parameters<typeof eligibleSupport>[2], recipient, budgetCap, callerPurpose);
}
export function readRadarTodo(tx: ReadTransaction, maySend: WorkspaceSourceRecipient, id?: string) {
  return radarSupport(defaultDeps(), tx, maySend, id);
}

export function openUnderstandingExtraction(
  db: Db, companion: LoadedModule, transport: UnderstandingTransport | undefined, services?: StudioCrossDomainServices,
) {
  if (!transport) return undefined;
  if (!transport.route.trim() || transport.cost !== 0 || typeof transport.sample !== 'function') {
    throw new Error('个性化抽取只接受已授权的零成本模型传输。');
  }
  const host = studioHost(db);
  const scope = { learner: studioLearner };
  return createUnderstandingExtractionExecutor<WorkRef>({
    learner: studioLearner, understandingHostDeps: services ? makeHostDeps(services) : defaultDeps(),
    ...(transport.maySend ? { maySend: transport.maySend } : {}),
    route: transport.route, claimUndoToken, snapshot: host.snapshot,
    readTodo: (tx, id) => readTodo(tx, id), readReadyWork: (tx, ref) => readReadyWork(tx, ref),
    cancelWork: (ref, todoId) => cancelWork(db, ref, tx => endDispatchedTodo(tx, todoId, 'cancelled')),
    failWork: (ref, todoId) => failWork(db, ref, tx => endDispatchedTodo(tx, todoId, 'failed')),
    finishWork: ref => finishWork(db, ref),
    completeTodoInTx: (tx, tick, ref, todo, resId) => completeTodo(tx, tick, ref, todo as Parameters<typeof completeTodo>[3], resId),
    invokeModel: async ({ todoId, instructions, input, basisDigest, matches, readOutput }) => runEffect(
      db,
      { ...scope, ownerKind: 'derivation', ownerId: todoId, stepKey: 'extraction-v1', label: 'model:' + transport.route, input: { instructions, input, ...(basisDigest ? { basis: basisDigest } : {}) } },
      (effId, checkDispatch) => host.startLockedEffect(async tx => {
        await checkDispatch(tx);
        await matches(tx);
        const response = transport.sample({ instructions, input, providerEffectId: effId });
        void response.catch(() => {});
        return response;
      }, async response => readOutput(await response)),
      matches,
    ),
    publishCommand: ({ command, entries, afterFactsChanged, bindCommandRead }) =>
      host.boundHandler([companion], createStudioCommandHooks({ afterFactsChanged }), undefined, { bindCommandRead })({
        ...scope, id: command, type: publishUnderstandingCommand, actor: 'companion', purpose: researchPurpose, input: { entries: entries as unknown as Json },
      }),
  });
}
