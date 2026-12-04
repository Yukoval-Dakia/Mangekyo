import { openClassrooms } from './classroom.ts';
import { notionReadScope, notionRecipient, teachingResultAuthority, type CheckNotionRead } from './notion.ts';
import {
  projectStaleWorkspaceWrite, revokedReplyWriteReceipts, workspaceWriteNeedsCurrentFact,
  type WorkspaceWriteReceipt, type WorkspaceWriteView,
} from '../../executors/teaching/workspace-tools.ts';
import { projectTeachingFeedback, unavailableReply, type TeachingFeedback } from '../../executors/teaching/session-feedback.ts';
export type { WorkspaceWriteView } from '../../executors/teaching/workspace-tools.ts';
export { unconfirmedReplyMessage, unavailableReplyMessage } from '../../executors/teaching/session-feedback.ts';
import { readRecordedCommand } from '../../kernel/src/commands/handle.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { fenceTeachingCutoverHost, readSubmittedTurnReplay } from '../../kernel/src/studio-session-host.ts';
import { requestWork } from '../../kernel/src/work/index.ts';
import { parseManifest, type Db, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { introductoryStudyCases as cases } from '../../executors/teaching/examples.ts';
export { introductoryStudyCases as cases } from '../../executors/teaching/examples.ts';
import { globalTurnSteeringRegistry } from '@mangekyo/executor-agent-platform';
import { turnTask } from '@mangekyo/executor-llm-transport/routes';
import { publishTurnStreamActivity } from '../../kernel/src/stream-kit.ts';
import type { WorkspaceWitness } from './workspace-agent.ts';
import {
  mcpRevision, requiresAccountConfirmation, resolveMcpGrants, routeMatchesInput,
  sameRoute, workspaceGrantChecker, workspaceRouteRevision,
} from './harness.ts';
import { isStudyCaseId, studyTurn, studyTurnForRouting } from '../../modules/activity/values.ts';
import {
  createSessionReadEngine,
  createTurnSubmissionEngine,
} from '../../modules/companion/sessions-studio-host.ts';
import { intakeFactType, materialType } from '../../modules/capture/intake-values.ts';
import { evaluateCrisisSupport } from '../../executors/teaching/crisis-support.ts';
import { attachmentCurrent, attachmentSources, readMaterialText, readOwnStudyTurn, textSlice } from './reading.ts';
export { readOwnStudyTurn, readTeachingTurn } from './reading.ts';
import type { RecallHttp } from './recall-http.ts';
import { checkProviderAccount, loadSettings, providerAccount } from './settings.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import type { ForegroundDigest } from '../../modules/activity/foreground-digest.ts';
import { areMemoryClaimsCurrent, recoverTurnMemoryReceipts, teachingMemoryBasis } from './memory-claims.ts';
import { currentObjectAlias, readCurrentLearningObject } from './current-learning-object.ts';
import { studioJitCounter, type StudioJitCounter } from './first-turn-jit.ts';
import {
  confirmedTeachingMethod, firstTurn, learningToolsMethod, methodName, modelRecipientId,
  nextTurn, purpose, requestCommand, slotType, studioHost, studioLearner, studioModule, textbookUndoId, ulidExact,
} from './identity.ts';
import { mountPermissionFields, turnArtifacts } from './presentation-store.ts';
import { RequestError } from '../../modules/capture/request.ts';
export { RequestError };
export { clientRequest } from '../../modules/capture/request.ts';

const confirmAccount = () => new RequestError(409, '请重新选择材料或开始新对话，并确认当前模型账户。', 'provider_account_confirmation_required');
export type CaseId = (typeof cases)[number]['id'] | 'companion' | 'riding';
export function caseId(value: unknown): CaseId {
  if (!isStudyCaseId(value)) throw new RequestError(400, '对话类型无效。');
  return value;
}

export type DisplayTurn = TeachingFeedback & {
  writes?: WorkspaceWriteReceipt[];
  workspaceBasis?: (WorkspaceWitness & { readonly title?: string; readonly kind?: string })[];
  learningMemoryDigest?: string; memoryManagement?: true; foregroundDigest?: ForegroundDigest; answer?: string;
};

export async function resolveTurnAuthority(
  tx: ReadTransaction, turnId: string, submission: ReturnType<typeof studyTurn>, manifest: unknown,
  allowed: boolean, grantCurrent: ReturnType<typeof workspaceGrantChecker>, check?: CheckNotionRead, use: 'publish' | 'history' = 'history',
): Promise<'authorized' | 'unconfirmed' | 'withdrawn'> {
  if (!allowed) return 'withdrawn';
  if (!manifest) return 'authorized';
  if (check) return (await teachingResultAuthority(tx, turnId, submission, manifest, grantCurrent, check, undefined, use)).state;
  return (await teachingMemoryBasis(tx, parseManifest(manifest), turnId)) ? 'authorized' : 'withdrawn';
}

const sessionReader = createSessionReadEngine<DisplayTurn, WorkspaceWriteReceipt, WorkspaceWriteView, CheckNotionRead, Awaited<ReturnType<typeof turnArtifacts>>['snapshots'][number]>({
  slotType, learner: studioLearner,
  makeError: (s, m, c) => new RequestError(s, m, c),
  readOwnStudyTurn: (tx, id) => readOwnStudyTurn(tx, id), attachmentCurrent, grantChecker: workspaceGrantChecker,
  resolveTurnAuthority: (tx, turnId, sub, man, allowed, grant, check) => resolveTurnAuthority(tx, turnId, sub, man, allowed, grant, check),
  unavailableReply: (model, unconfirmed) => unavailableReply(model, unconfirmed) as DisplayTurn,
  isCrisisText: text => evaluateCrisisSupport(text) !== undefined,
  needsCurrentFact: workspaceWriteNeedsCurrentFact,
  areMemoryClaimsCurrent: (tx, ids, type) => areMemoryClaimsCurrent(tx, ids, undefined, undefined, false, type),
  isTextbookUndone: async (tx, token) => (await readRecordedCommand(tx, textbookUndoId(token)))?.state === 'done',
  projectStaleWrite: projectStaleWorkspaceWrite,
  revokedReplyWrites: revokedReplyWriteReceipts,
  recoverMemoryReceipts: (tx, ids) => recoverTurnMemoryReceipts(tx, [...ids]),
  turnArtifacts,
  checkNotionFact: async (fact, check) => { await check(fact); },
  projectTeachingFeedback: (val, rec) => projectTeachingFeedback(val, rec as never),
  currentObjectAlias, mountPermissionFields,
});

export const requireSessionTurn = sessionReader.requireSessionTurn;
export const loadHistory = (db: Db, session: string) => studioHost(db).snapshot(tx => sessionReader.history(tx, session));
export const recentConversations = (db: Db) => studioHost(db).snapshot(tx => sessionReader.recentConversations(tx));
export const sessionMountPermissions = (db: Db, session: string) =>
  notionReadScope(db, studioLearner).read(async (tx, check) => {
    const mounts = await sessionReader.readableTurnMounts(tx, session, await sessionReader.history(tx, session, check), check);
    const turns = [...mounts.values()];
    return { authorizedMountIds: turns.flatMap(t => t.snapshots.map(a => a.mountId)), unconfirmed: turns.flatMap(t => t.unconfirmed) };
  });
export const readClassroomSession = (tx: ReadTransaction, session: string, check: CheckNotionRead) =>
  sessionReader.readSessionView(tx, session, check, new Set());
export async function getSession(db: Db, session: string, projectRecall?: RecallHttp['project'], knownMounts: ReadonlySet<string> = new Set()) {
  const notion = notionReadScope(db, studioLearner);
  return notion.read((tx, check) =>
    sessionReader.readSessionView(tx, session, check, knownMounts, projectRecall && ((turn, derivation, kit) => projectRecall(session, turn, derivation, kit as never, notion))),
  );
}

export async function openStudio(db: Db, activity: LoadedModule, { projectRecall, jitCounters = [], enableJit = false }: {
  projectRecall?: RecallHttp['project']; jitCounters?: readonly StudioJitCounter[]; enableJit?: boolean | (() => Promise<boolean>);
} = {}) {
  const host = studioHost(db);
  const hooks = createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      for (const change of changes) {
        if (change.factType !== 'activity.studyTurn' || change.kind !== 'create') continue;
        const { id } = change.ref, submission = studyTurn((await readOwnStudyTurn(tx, id)).value);
        const origin = submission.parentId && submission.accountRevision
          ? studyTurnForRouting(studyTurn((await readOwnStudyTurn(tx, submission.sessionId)).value))
          : submission;
        if (submission.accountRevision) {
          const settings = await checkProviderAccount(tx,
            { providerId: submission.providerId ?? 'default', accountRevision: submission.accountRevision },
            turnTask(submission.caseId, origin.attachment?.mode === 'prepare'));
          if (!settings || !sameRoute(submission, settings) || (submission.workspaceRevision && (await workspaceRouteRevision(settings)) !== submission.workspaceRevision)) {
            throw confirmAccount();
          }
        }
        if (origin.attachment && !(await attachmentCurrent(tx, origin))) throw new RequestError(409, '选段的原件或版本已经变化，请重新打开原文。');
        await tx.insert('slot_state', { learner_id: tx.learner, slot_type: slotType, slot_key: id, scope_keys: '{}', changed_tick: tick });
        const guarded = requiresAccountConfirmation(submission) || requiresAccountConfirmation(origin);
        const deriver = submission.learningToolsVersion ? learningToolsMethod : guarded ? confirmedTeachingMethod : methodName;
        await requestWork(tx, tick, { slotType, slotKey: id, deriver }, guarded ? 'routed_pending' : 'pending');
      }
    },
  });
  const sources = await Promise.all(['capture', 'content'].map(studioModule));
  const handle = host.boundHandler([activity, ...sources], hooks, undefined, { crossModuleWrites: { 'activity.submitTurn': { set_purpose: [materialType, intakeFactType] } } });
  await db.query('INSERT INTO learners(id) VALUES($1) ON CONFLICT DO NOTHING', [studioLearner]);
  await fenceTeachingCutoverHost(host.lockedTx, slotType, confirmAccount().message);
  const steerReqs = new Map<string, { turnId: string; text: string }>();
  const submissionEngine = createTurnSubmissionEngine<CaseId, Awaited<ReturnType<typeof getSession>>, Awaited<ReturnType<typeof loadSettings>>>({
    readSubmittedTurn: id => readSubmittedTurnReplay(db, studioLearner, id), purpose, ulidExact,
    enableJit: typeof enableJit === 'function' ? enableJit : async () => enableJit,
    makeError: (s, m, c) => new RequestError(s, m, c), confirmAccount, parseCaseId: caseId,
    firstTurn, nextTurn, requestCommand, snapshot: host.snapshot, readOwnStudyTurn,
    loadHistory: s => loadHistory(db, s), readMaterialText, textSlice, attachmentSources,
    loadSettingsForTurn: (selected, prep) => loadSettings(turnTask(selected, prep)),
    resolveMcpGrants, workspaceRouteRevision, providerAccount,
    selectJitCounter: settings => studioJitCounter(jitCounters, settings),
    routeMatchesInput, sameRoute,
    openCurrentObject: (tx, cur, settings, wsRev) => readCurrentLearningObject(tx, cur, notionRecipient(modelRecipientId(settings, wsRev))),
    mcpRevision, handleSubmit: handle,
    async steerPendingTurn({ session, turnId, req, text }) {
      const prior = steerReqs.get(req);
      if (prior) {
        if (prior.turnId !== turnId || prior.text !== text) throw new RequestError(409, '同一个提交标识已经用于不同内容。');
        return getSession(db, session, projectRecall);
      }
      steerReqs.set(req, { turnId, text });
      await globalTurnSteeringRegistry.enqueueSteer(turnId, req, text, { allowPreRegister: true });
      await publishTurnStreamActivity(db, session, turnId, { kind: 'steer', delta: text }, studioLearner);
      return getSession(db, session, projectRecall);
    },
    getSession: s => getSession(db, s, projectRecall),
  });
  return { classrooms: openClassrooms(db, activity, hooks), ...submissionEngine };
}
