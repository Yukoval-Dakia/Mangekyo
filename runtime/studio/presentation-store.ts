import type { ClassroomEvidence } from '../../modules/activity/classroom.ts';
import { assertClassroomAction } from './classroom.ts';
import { learningToolError } from '../../executors/teaching/tool-error.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { commandId, readEffectReceipt, type Db, type Json, type Manifest, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { artifactAudioEffectLabel, audioAssetIds } from '../../modules/activity/shadow-observation.ts';
import { createNotionReader, NotionReadUnconfirmed, notionReadScope, teachingResultAuthority, type CheckNotionRead } from './notion.ts';
import { assessmentRelease } from '../../modules/activity/assessment-values.ts';
import { artifactMount } from '../../modules/content/artifact.ts';
import { CalcArtifactSpoilerError } from '../../modules/content/calc-artifact-binding.ts';
import {
  calcBindingsNeeded, CalcBindingUnavailableError, freezeCalcBindingsForMount,
  readExistingMountCalcBindings, verifyStoredCalcBindings,
} from '../../modules/content/calc-binding-host.ts';
import { studyTurn } from '../../modules/activity/values.ts';
import { createPresentationStudioHost } from '../../modules/plan/presentation-studio-host.ts';
import { savedArtifactCheckpoints, validateArtifact, type ArtifactAction, type ArtifactIntentV1 } from '../../surfaces/shared/presentation/index.ts';
import { artifactIntentCommandId, handleArtifactIntent, projectArtifactMountState, projectArtifactSubmission } from '../../surfaces/shared/presentation/artifact-intent.ts';
import { artifactAssessmentPolicy, qualifyArtifactAssessment, readArtifactAssessment, type ReadArtifactAssessmentWitness } from './artifact-assessment.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { registerFormalAssessment } from './formal-assessment.ts';
import { workspaceGrantChecker } from './harness.ts';
import { purpose, slotType, stableId, studioHost, studioLearner, studioModule, ulidExact } from './identity.ts';
import { clientRequest, readTeachingTurn, RequestError } from './sessions.ts';
import { notifySession } from './stream.ts';
export { mountPermissionFields } from '../../modules/activity/artifact-action.ts';

function makePresentationEngine(db: Db, readWitness?: ReadArtifactAssessmentWitness) {
  const host = studioHost(db);
  const freezeBindings = async (tx: ReadTransaction, view: unknown, raw: unknown, check?: CheckNotionRead) => {
    try {
      return await freezeCalcBindingsForMount(createNotionReader(tx, { purpose, ...(check ? { check } : {}), remoteOnly: true }), view as never, raw);
    } catch (error) {
      if (error instanceof CalcArtifactSpoilerError || error instanceof CalcBindingUnavailableError || error instanceof NotionReadUnconfirmed) throw error;
      throw new CalcBindingUnavailableError(error instanceof Error ? error.message : '验算工件绑定校验失败。');
    }
  };
  return createPresentationStudioHost<
    Extract<ReturnType<typeof validateArtifact>, { ok: true }>['view'],
    ArtifactAction, ArtifactIntentV1, ReturnType<typeof assessmentRelease>, CheckNotionRead,
    Extract<ReturnType<typeof projectArtifactMountState>['projected'], { ok: true }>['snapshot'] & {
      mountId: string; stateRev: number; predicting: boolean; prediction: { id: string; rev?: number; answer: unknown } | null;
      assessment?: Awaited<ReturnType<typeof readArtifactAssessment>>;
      calcVerification?: NonNullable<Awaited<ReturnType<typeof verifyStoredCalcBindings>>>["verification"];
    }
  >({
    purpose, slotType, ulidExact, canonicalJson: canonicalJsonString,
    makeError: (s, m) => new RequestError(s, m),
    toolError: (field, msg) => learningToolError('invalid_args', field, msg),
    isSpoilerOrUnavailableError: (e): e is Error => e instanceof CalcArtifactSpoilerError || e instanceof CalcBindingUnavailableError,
    isNotionUnconfirmed: e => e instanceof NotionReadUnconfirmed,
    parseClientRequest: clientRequest,
    validateArtifact: validateArtifact as never,
    qualifyAssessment: (ref, view, prompt, sb) => qualifyArtifactAssessment(ref, view, prompt, sb, readWitness),
    calcBindingsNeeded: (view, raw) => calcBindingsNeeded(view as never, raw),
    readExistingCalcBindings: (tx, id, view, raw) => readExistingMountCalcBindings(tx, id, view as never, raw),
    freezeCalcBindings: freezeBindings,
    verifyStoredCalcBindings: (tx, check, stored) => verifyStoredCalcBindings(createNotionReader(tx, { purpose, check, remoteOnly: true }), stored as never),
    parseArtifactMount: v => artifactMount(v) as never,
    readTeachingTurn, parseTurn: v => studyTurn(v) as never,
    checkTurnAuthority: async (tx, turnId, sub, man, check) =>
      (await teachingResultAuthority(tx, turnId, sub as never, man, workspaceGrantChecker(tx), check)).state,
    parseAssessmentRelease: assessmentRelease,
    projectMountState: projectArtifactMountState as never,
    grantedAssets: async (tx, sessionId, view) => (await Promise.all([...audioAssetIds(view)].map(async assetId =>
      (await readEffectReceipt(tx, { ownerKind: 'session', ownerId: sessionId, stepKey: assetId, label: artifactAudioEffectLabel })) ? assetId : null))).filter((id): id is string => id !== null),
    readArtifactAssessment,
    savedCheckpoints: h => savedArtifactCheckpoints(h as never),
    artifactIntentCommandId,
    projectSubmission: (mId, view, id, act, rel) => projectArtifactSubmission(mId, view, id, act, rel),
    handleArtifactIntent: handleArtifactIntent as never,
    readScope: (readOnly, fn) => notionReadScope(db, studioLearner, { readOnly }).read(fn),
    checkForTx: tx => notionReadScope(db, studioLearner).check(tx),
    executeMountCommand: async (id, data, afterFactsChanged) =>
      host.boundHandler([await studioModule('content')], createStudioCommandHooks({ afterFactsChanged }))(
        { actor: 'companion', purpose, type: 'content.mountArtifact', id: commandId(stableId('mount-command', id)), input: { id, data } as Json }),
    executeActionCommand: async (key, id, data, afterFactsChanged) =>
      host.boundHandler([await studioModule('activity')], createStudioCommandHooks({ afterFactsChanged }))(
        { actor: 'learner', purpose, type: 'activity.recordArtifactAction', id: key, input: { id, data } as Json }),
    assertClassroomAction,
    registerFormalAssessment: async (tx, tick, source, submitted) => { await registerFormalAssessment(tx, tick, artifactAssessmentPolicy, source, submitted); },
    notifySession,
  });
}

const dummyDb = {} as Db;
export const mountArtifact = (db: Db, turnId: string, step: number, args: Record<string, unknown>, authorize: (tx: ReadTransaction) => Promise<Manifest>, readWitness?: ReadArtifactAssessmentWitness) => makePresentationEngine(db, readWitness).mountArtifact(turnId, step, args, authorize);
export const turnArtifacts = (tx: ReadTransaction, session: string, turn: string, check: CheckNotionRead) =>
  makePresentationEngine(dummyDb).turnArtifacts(tx, session, turn, check);
export const classroomMountEvidence = (tx: ReadTransaction, session: string, turn: string, check: CheckNotionRead) =>
  makePresentationEngine(dummyDb).classroomMountEvidence(tx, session, turn, check);
export const readClassroomMountEvidence = (tx: ReadTransaction, session: string, turn: string, evidence: ClassroomEvidence, check: CheckNotionRead) =>
  makePresentationEngine(dummyDb).readClassroomMountEvidence(tx, session, turn, evidence, check);
export const actOnArtifact = (db: Db, session: string, raw: Record<string, unknown>) =>
  makePresentationEngine(db).actOnArtifact(session, raw);
