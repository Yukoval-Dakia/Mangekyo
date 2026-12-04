import { startOrWakeCoordinator } from '../../executors/temporal/src/index.ts';
import { commandId, lockLearner, type Db, type ReadTransaction } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { expireResearchAnalysis } from '../../kernel/src/work/effects.ts';
import { acknowledgeStartedWork, cancelWork, failWork, finishWork, readWork } from '../../kernel/src/work/index.ts';
import { cancelResearchTodos, checkTodoTriggers, emitTodo, enqueueWork, recordTodoEvent, saveFactWatermark, todoSlot } from '../../kernel/src/work/todos.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { workbookCorrectionType } from '../../modules/activity/workbook-correction.ts';
import { setWorkbookResearchUse, workbookAttempt, workbookAttemptType, workbookPaperType } from '../../modules/activity/workbook-values.ts';
import { workspaceEntryType } from '../../modules/activity/workspace-values.ts';
import { activityEvidenceTypes, turnEvidenceType } from '../../modules/companion/activity-evidence.ts';
import { createResearchHost } from '../../modules/companion/research-host-support.ts';
import { allowRetentionReview, configureResearch, researchPurpose, researchSettingsType, retentionReviewPermission, retentionReviewPermissionType } from '../../modules/companion/research.ts';
import { extractorProfile } from '../../modules/companion/understanding.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { clientRequest, RequestError } from '../host-core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner } from '../host-core/identity.ts';
import { readMissedPosttest } from './learner-radar.ts';
import { correctionRetestDeriver, eligibleCorrectionRetest, executeCorrectionRetest, registerCorrectionRetest, type CorrectionRetestAuthority } from './research-correction.ts';
import { newResearchWatermark } from './research-foreground.ts';
import { scanForegroundActive } from './research-maintenance.ts';
import {
  activeRetentionReview, initialResearchSettings, readWorksheet, researchReader,
  currentResearchSettings as settings, settingsId, retentionReviewPermissionId, whenAvailable, workbookSource,
} from './research-sources.ts';
import { prepareResearchTriage, researchDecision } from './research-triage-support.ts';
import { discoverUnderstandingTodos, eligibleExtraction, openUnderstandingExtraction, type UnderstandingTransport } from './research-understanding.ts';
import { eligibleBasis, executeWorksheet, modelReviewSpec, worksheetView } from './worksheet.ts';

const scope = { learner: studioLearner };
const wakeSlot = 'companion.researchWake';
const wake = { slotType: wakeSlot, slotKey: settingsId, deriver: 'studio/research-wake-v1' };
const idleRecheckMs = 60_000;

async function updateSettings<T>(action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof Error && /Fact revision conflict|Fact already exists|Command ID already used/.test(error.message)) {
      throw new RequestError(409, '教研设置或原作用途已更新，请重新核对。');
    }
    throw error;
  }
}

const researchHostDeps = {
  scope,
  wake,
  idleRecheckMs,
  eligibleBasis,
  modelReviewSpec,
  worksheetView,
  startOrWakeCoordinator,
  researchSettingsType,
  workbookCorrectionType,
  storagePurpose,
  setWorkbookResearchUse,
  settingsId,
  retentionReviewPermissionType,
  researchPurpose,
  workbookAttempt,
  workbookPaperType,
  workspaceEntryType,
  activityEvidenceTypes,
  turnEvidenceType,
  newResearchWatermark,
  activeRetentionReview,
  researchReader,
  retentionReviewPermissionId,
  readWorksheet,
  whenAvailable,
  extractorProfile,
  eligibleExtraction,
  discoverUnderstandingTodos,
  eligibleCorrectionRetest,
  registerCorrectionRetest,
  correctionRetestDeriver,
  prepareResearchTriage,
  researchDecision,
  checkTodoTriggers,
  emitTodo,
  recordTodoEvent,
  enqueueWork,
  cancelResearchTodos,
  saveFactWatermark,
  settings,
  createStudioCommandHooks,
  workbookAttemptType,
  workbookSource,
  lockLearner,
  clientRequest,
  RequestError,
  scanForegroundActive,
  initialResearchSettings,
  expireResearchAnalysis,
  updateSettings,
  configureResearch,
  commandId,
  stableId,
  readMissedPosttest,
  retentionReviewPermission,
  wakeSlot,
  todoSlot,
  allowRetentionReview,
};

export function openResearch(
  db: Db,
  activity: LoadedModule,
  companion: LoadedModule,
  understandingTransport?: UnderstandingTransport,
  correctionAuthority?: CorrectionRetestAuthority,
  carePause?: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> },
) {
  const host = studioHost(db);
  return createResearchHost(researchHostDeps, {
    snapshot: host.snapshot,
    tx: host.tx,
    readCurrentSettings: () => host.snapshot(settings),
    commands: hooks => host.commandHandler([activity, companion], hooks),
    retentionCommands: (tx, hooks) => host.commandHandler([companion], hooks, tx),
    openExtraction: transport => openUnderstandingExtraction(db, companion, transport),
    readWork: ref => readWork(db, ref),
    acknowledgeStartedWork: id => acknowledgeStartedWork(db, id),
    finishWork: ref => finishWork(db, ref),
    cancelWork: ref => cancelWork(db, ref),
    failWork: ref => failWork(db, ref),
    executeCorrectionRetest: (...args) => executeCorrectionRetest(db, ...args),
    executeWorksheet: (...args) => executeWorksheet(db, companion, ...args),
  }).openResearch(understandingTransport, correctionAuthority, carePause);
}
