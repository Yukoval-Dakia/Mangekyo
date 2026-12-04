import type { NotionRecipient } from './notion.ts';
import type { Db, Manifest, ReadTransaction } from '../../kernel/src/host-api.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import type { PreparedPythonAttempts } from '../../executors/teaching/skills/companion-skill.ts';
import {
  observationToolInput, parseOpenLearningArgs, presentationTool, validateWorkspaceToolArgs,
  workspaceStoredReceipt, workspaceWriteResult, type ReceiveStudyImage, type WorkspaceWriteReceipt,
} from '../../executors/teaching/workspace-tools.ts';
import { learningToolError } from '../../executors/teaching/tool-error.ts';
import { organizerNoteType } from '../../modules/activity/organizer-values.ts';
import { parseLearningReference, sourceReference, sourceRefV1, type SourceRefV1 } from '../../modules/activity/source-values.ts';
import {
  workspaceAttemptTypes, workspaceEntry, workspaceEntryType, WorkspaceInputError,
  workspaceInput, workspaceProofKey, type WorkspaceWitness,
} from '../../modules/activity/workspace-values.ts';
export { workspaceInput, workspaceProofKey, type WorkspaceWitness };
import { createWorkspaceAgentHost } from '../../modules/companion/workspace-agent-host.ts';
import { presentationCatalog } from '../../surfaces/shared/presentation/index.ts';
import type { ReadArtifactAssessmentWitness } from './artifact-assessment.ts';
import { openObjectiveActivity } from '../../modules/companion/belief-studio-host.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import type { OpenedCurrentLearningObject } from './current-learning-object.ts';
import { purpose, studioHost, studioLearner, studioModule, toWitness, ulidExact } from './identity.ts';
import { cropIntakeImage, planIntakeImage, type IntakeImage } from './intake-image.ts';
import { readLearnerRadar, verifyRetentionBases, type RetentionBasis } from './learner-radar.ts';
import { mountArtifact } from './presentation-store.ts';
import { readPythonAttempts } from './python-attempts.ts';
import { openLearningBatch } from './workspace-open.ts';
import { openWorkspaceQuestion, type DraftWitness } from './workspace-question.ts';
import { workspaceAssessmentBasis, workspaceRead, workspaceSearch, type WorkspaceAssessmentBasis } from './workspace-read.ts';
import { goalType } from '../../modules/plan/goal-values.ts';
import { organizerTaskType } from '../../modules/plan/organizer-task-values.ts';
import { reopenWorkspaceBasis } from './workspace-receipts.ts';
import { openWorkspaceRelation } from './workspace-relation.ts';
import { openWorkspaceTextbook } from './workspace-textbook.ts';

const artifactTool = presentationTool(presentationCatalog.schema, presentationCatalog.bindings);
const toolError = (
  code: string, field: string | undefined, message: string,
  next?: { tool: string; args: Record<string, unknown>; why: string },
) => JSON.stringify(learningToolError(code as Parameters<typeof learningToolError>[0], field, message, next));

type WorkspaceToolsOptions = {
  db: Db; turn: string; narrowSaves?: true; draftBasis?(): DraftWitness[];
  authorize: (tx: ReadTransaction) => Promise<void>; maySend: NotionRecipient;
  track: (input: WorkspaceWitness, checkAtDispatch?: true) => void;
  trackAssessment?: (basis: WorkspaceAssessmentBasis) => void;
  trackRetention?: (basis: RetentionBasis) => void; trackDiagnosis?: () => void;
  beliefTools?: boolean; presentationManifest?: (tx: ReadTransaction) => Promise<Manifest>;
  readArtifactAssessmentWitness?: ReadArtifactAssessmentWitness | undefined;
  prior: WorkspaceWitness[]; learningBasis?(): readonly WorkspaceWitness[];
  pageBasis?: readonly WorkspaceWitness[]; jitBasis?: readonly WorkspaceWitness[];
  currentObject?: OpenedCurrentLearningObject | undefined;
};

export function openWorkspaceTools(options: WorkspaceToolsOptions) {
  const { db, turn, maySend, authorize } = options, host = studioHost(db);
  return createWorkspaceAgentHost<
    WorkspaceWriteReceipt, WorkspaceAssessmentBasis, RetentionBasis, IntakeImage, typeof artifactTool, Awaited<ReturnType<ReturnType<typeof openWorkspaceQuestion>>>, SourceRefV1,
    PreparedPythonAttempts, Parameters<ReceiveStudyImage>[0]
  >({
    turn, purpose, ulidExact, organizerNoteType, workspaceEntryType, workspaceAttemptTypes,
    ...(options.narrowSaves ? { narrowSaves: true } : {}),
    ...(options.beliefTools !== undefined ? { beliefTools: options.beliefTools } : {}),
    presentationTool: artifactTool, hasPresentationManifest: Boolean(options.presentationManifest),
    prior: options.prior,
    ...(options.jitBasis ? { jitBasis: options.jitBasis } : {}),
    ...(options.pageBasis ? { pageBasis: options.pageBasis } : {}),
    ...(options.learningBasis ? { learningBasis: options.learningBasis } : {}),
    ...(options.draftBasis ? { draftBasis: options.draftBasis } : {}),
    ...(options.currentObject ? { currentObject: options.currentObject as never } : {}),
    canonicalJson: canonicalJsonString, proofKey: workspaceProofKey, toWitness, toolError,
    makeEvidenceScopeError: msg => new TeachingError('evidence_scope', msg),
    isTeachingError: e => e instanceof TeachingError,
    isWorkspaceInputError: (e): e is Error => e instanceof WorkspaceInputError,
    parseWorkspaceEntry: workspaceEntry, workspaceStoredReceipt, workspaceWriteResult,
    parseOpenLearningArgs: parseOpenLearningArgs as never,
    validateToolArgs: validateWorkspaceToolArgs,
    parseObservationInput: observationToolInput as never,
    parseLearningRef: parseLearningReference as never,
    parseSourceRefV1: sourceRefV1 as never,
    makeAnswerSlotSourceRef: (fact, anchor) => sourceReference(fact, anchor as never),
    openObjectiveActivity: (tx, id) => openObjectiveActivity(tx, id, purpose, maySend) as never,
    planIntakeImage: (tx, ref, crop, access) => planIntakeImage(tx, ref, crop as never, { ...access, maySend }),
    cropIntakeImage: img => cropIntakeImage(db, img),
    openLearningBatch: (tx, parsed, access, openItem) => openLearningBatch(tx, parsed as never, { ...access, maySend } as never, openItem),
    workspaceRead: (tx, args, track, trackAss) => workspaceRead(tx, args, track, maySend, trackAss),
    workspaceSearch: (tx, args, track) => workspaceSearch(tx, args, track, maySend),
    readLearnerRadar: (tx, args, track, trackRet) => readLearnerRadar(tx, args, maySend, track, trackRet),
    readPythonAttempts: (tx, args, access) => readPythonAttempts(tx, args, { ...access, maySend }),
    reopenWorkspaceBasis: (tx, w) => reopenWorkspaceBasis(host, tx, w as WorkspaceWitness[], maySend),
    workspaceAssessmentBasis: (tx, slot) => workspaceAssessmentBasis(tx, slot as never, maySend),
    verifyRetentionBases: (tx, bases) => verifyRetentionBases(tx, bases, maySend),
    learningOverviewTypes: [goalType, organizerTaskType],
    recordLocalRead: (stepKey, label, input, compute) =>
      recordLocalRead(db, { learner: studioLearner, ownerKind: 'session', ownerId: turn, stepKey, label, input: input as never }, compute, authorize),
    snapshot: host.snapshot,
    readPinnedFact: (id, rev) => host.snapshot(tx => host.read(tx, purpose).fact(id, { mode: 'pinned', rev })),
    readPinnedFactOrNull: (id, rev) => host.snapshot(tx => host.readOrNull(tx, purpose, id, { mode: 'pinned', rev })),
    authorize, track: options.track as never,
    ...(options.trackAssessment ? { trackAssessment: options.trackAssessment } : {}),
    ...(options.trackRetention ? { trackRetention: options.trackRetention } : {}),
    ...(options.trackDiagnosis ? { trackDiagnosis: options.trackDiagnosis } : {}),
    mountArtifact: (step, args) => mountArtifact(db, turn, step, args, async tx => { await authorize(tx); return options.presentationManifest!(tx); }, options.readArtifactAssessmentWitness),
    ...(options.draftBasis ? {
      openSaveQuestion: onSaved => openWorkspaceQuestion(db, turn, maySend, authorize, options.draftBasis!, onSaved),
    } : {}),
    openSaveRelation: (opened, modelBasis, saved) => openWorkspaceRelation({ db, turn, opened: opened as never, authorize, maySend, modelBasis: modelBasis as never, saved }),
    openSavePage: (opened, basis, currentPage, saved) => openWorkspaceTextbook({
      db, turn, authorize, maySend, opened: opened as never, basis: basis as never,
      ...(currentPage ? { currentPage: currentPage as WorkspaceWitness } : {}), saved: saved as never,
    }),
    saveWorkspaceCommand: async (key, input) => {
      const handle = host.commandHandler([await studioModule('activity')], createStudioCommandHooks({ afterFactsChanged: tx => authorize(tx) }));
      return handle({ learner: studioLearner, actor: 'companion', purpose, id: key, type: 'activity.saveWorkspaceEntry', input });
    },
  });
}
