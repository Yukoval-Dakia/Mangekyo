import {
  activeClassroomStep, ClassroomConflict, classroomCommand, classroomFact, classroomMutation,
  classroomPlan, classroomPrompt, classroomRoute, classroomStart, classroomType, recoverClassroomAdjustment,
  seedClassroom, transitionClassroom, type Classroom, type ClassroomOperation,
} from '../../modules/activity/classroom.ts';
import { bindClassroomPreparation } from '../../modules/activity/classroom-command-read.ts';
import { studyTurn } from '../../modules/activity/values.ts';
import { instantiateStudyMethodForClassroom, studyMethodTemplateOwnerId } from '../../modules/companion/study-method-host.ts';
import { assertClassroomActionHost, createClassroomStudioHost } from '../../modules/plan/classroom-studio-host.ts';
import { factId, type CommandHooks, type CommandRuntimeOptions, type Db, type ReadTransaction } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { evaluateCrisisSupport } from '../../executors/teaching/crisis-support.ts';
import { routeMatchesInput, sameRoute, workspaceGrantChecker, workspaceRouteRevision } from './harness.ts';
import { modelRecipientId, parseRequest, purpose, slotType, studioHost, studioLearner, teachingRead } from './identity.ts';
import { NotionReadUnconfirmed, notionReadScope, notionRecipient, notionSendBasis, teachingResultAuthority, type CheckNotionRead } from './notion.ts';
import { classroomMountEvidence } from './presentation-store.ts';
import { readCurrentLearningObject } from './current-learning-object.ts';
import { clientRequest, readClassroomSession, RequestError, type DisplayTurn } from './sessions.ts';
import { freezeProviderAccount, loadSettings, providerAccount } from './settings.ts';

function makeClassroomEngine(db: Db, activity?: LoadedModule, hooks?: CommandHooks) {
  const host = studioHost(db);
  return createClassroomStudioHost<Classroom, ClassroomOperation, ReturnType<typeof studyTurn>, CheckNotionRead>({
    purpose, slotType, classroomType, classroomCommand,
    makeError: (s, m) => new RequestError(s, m),
    isRequestErrorStatus: (e, s) => e instanceof RequestError && (s === -1 || e.status === s),
    isClassroomConflict: (e): e is Error => e instanceof ClassroomConflict,
    isNotionUnconfirmed: e => e instanceof NotionReadUnconfirmed,
    parseClientRequest: clientRequest,
    parseInput: parse => parseRequest(parse, '课堂输入无效。'),
    parseStart: classroomStart as never,
    parseRoute: classroomRoute as never,
    parseMutation: classroomMutation,
    parseClassroomFact: classroomFact,
    parseTurn: studyTurn,
    activeStep: activeClassroomStep as never,
    recoverAdjustment: recoverClassroomAdjustment,
    applyClassroomPlan: (state, steps, derId) => classroomPlan(state, steps as never, derId),
    seedClassroom: (start, sessionId, plan) => seedClassroom(start as never, sessionId, plan as never),
    transitionClassroom, classroomPrompt,
    isCrisisTopic: topic => evaluateCrisisSupport(topic) !== undefined,
    teachingRead, grantChecker: workspaceGrantChecker,
    checkTurnAuthority: async (tx, turnId, turn, manifest, check) =>
      (await teachingResultAuthority(tx, turnId, turn, manifest, workspaceGrantChecker(tx), check)).state,
    extractPlanSteps: val => (val as DisplayTurn).classroomPlan,
    verifyOriginObject: async (tx, origin, check) => {
      const recipient = notionRecipient(modelRecipientId(origin as never, origin.workspaceRevision!));
      const opened = await readCurrentLearningObject(tx, origin.currentObject!, recipient);
      if (!opened || opened.basisDigest !== origin.currentObject!.basisDigest) return false;
      await notionSendBasis(tx, opened.basis, recipient, check);
      return true;
    },
    readClassroomSession,
    classroomMountEvidence,
    instantiateStudyMethod: (tx, tId, ver, key) =>
      instantiateStudyMethodForClassroom(tx, studyMethodTemplateOwnerId, tId, ver, key, new Date().toISOString()),
    prepareStartTurn: async (tx, start, route, sessionId, prompt) => {
      const settings = start.currentObject ? await loadSettings('companion') : (await freezeProviderAccount(tx as never, 'companion')).settings;
      const account = providerAccount(settings);
      if (!routeMatchesInput(route, settings) || (route?.accountRevision !== undefined && route.accountRevision !== account?.accountRevision)) {
        throw new RequestError(409, '模型配置已变更，请重新确认。');
      }
      const workspaceRevision = start.currentObject ? await workspaceRouteRevision(settings) : undefined;
      const recipient = workspaceRevision ? modelRecipientId(settings, workspaceRevision) : undefined;
      if (start.currentObject && (!recipient || !account || route?.accountRevision !== account.accountRevision)) {
        throw new RequestError(403, '请确认模型账户与工作区教学授权。');
      }
      const source = start.currentObject && recipient ? await readCurrentLearningObject(tx, start.currentObject, notionRecipient(recipient)) : undefined;
      if (start.currentObject && !source) throw new RequestError(404, '这次课堂不可读。');
      return studyTurn({
        caseId: 'companion', sessionId, parentId: null, answer: prompt, classroom: { mode: 'start', evidence: [] }, agentVersion: 1,
        ...(workspaceRevision ? { workspaceRevision } : {}),
        ...(source ? { currentObject: { ...(start.currentObject as Record<string, unknown>), basisDigest: source.basisDigest } } : {}),
        ...(account?.accountRevision ? { accountRevision: account.accountRevision, accountConfirmation: 1 } : {}),
        providerId: settings.activeProviderId, protocol: settings.protocol, model: settings.model,
        baseUrl: settings.baseUrl, reasoningEffort: settings.reasoningEffort,
      });
    },
    checkSameCompanionRoute: async origin => sameRoute(origin, await loadSettings('companion')),
    readScope: (readOnly, fn) => notionReadScope(db, studioLearner, { readOnly }).read(fn),
    checkForTx: tx => notionReadScope(db, studioLearner).check(tx),
    bindClassroomPrep: (base, prep) => bindClassroomPreparation(base, prep as never),
    executeClassroomCommand: (bindCommandRead: NonNullable<CommandRuntimeOptions['bindCommandRead']>, req) =>
      host.boundHandler([activity!], hooks!, undefined, { bindCommandRead })(req),
  });
}

export const assertClassroomAction = (tx: ReadTransaction, session: string, turn: string) =>
  assertClassroomActionHost(tx, session, turn, {
    classroomType, teachingRead, parseTurn: studyTurn, parseClassroomFact: classroomFact,
    activeStep: activeClassroomStep as never, makeError: (s, m) => new RequestError(s, m),
  });

export const openClassrooms = (db: Db, activity: LoadedModule, hooks: CommandHooks) =>
  makeClassroomEngine(db, activity, hooks).open();

export { factId };
