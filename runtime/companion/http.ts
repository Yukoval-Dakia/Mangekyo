import { registerAllStudioServices } from './register-services.ts';
import type { PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type { Db, DeclarationSurface, DurableJobManager } from '../../kernel/src/host-api.ts';
import {
  createClassroomWorkbookRoutePack,
  registerBlindDropRoutes,
  type openCapturePapers,
  type openLibrary,
  type openPractice,
  type openPracticeAdmission,
  type openTakeaway,
  type openWorkbook,
} from '../classroom-workbook/index.ts';
import type { CarePause } from '../host-core/care-pause.ts';
import type { RoutePack } from '../host-core/endpoint-kit.ts';
import type { ExternalSourceHost } from '../host-core/external-source-host.ts';
import { compilePattern, createHostCoreHttp, readJsonBody, sendJson, ulidPattern } from '../host-core/http.ts';
import { handleIntakeRequest, type openIntake } from '../host-core/intake.ts';
import type { openOnboarding } from '../host-core/onboarding.ts';
import { createHostCoreRoutePack } from '../host-core/routes.ts';
import {
  createKnowledgeRoutePack,
  TextbookConflictError,
  type openIqdb,
  type openOrganizer,
  type openRelationReview,
  type openTextbook,
} from '../knowledge/index.ts';
import {
  createResearchRoutePack,
  openTransparency,
  type openKnowledgeMaintenance,
  type openPlaybookEffectiveness,
  type openResearch,
  type openRetention,
  type openRetentionComparison,
  type openStandingMandates,
} from '../research/index.ts';
import type { openMemoryManagement } from './memory-management.ts';
import { RecallRequestError, type RecallHttp } from './recall.ts';
import { createCompanionRoutePack } from './routes.ts';
import type { openStudio } from './sessions.ts';
import type { openWorkspaceAccess } from './workspace-access.ts';

export { compilePattern, readJsonBody, sendJson, ulidPattern };

export type StudioDeps = {
  externalSources?: ExternalSourceHost;
  textbook: ReturnType<typeof openTextbook>;
  relationReview: ReturnType<typeof openRelationReview>;
  workbook: ReturnType<typeof openWorkbook>;
  takeaways: ReturnType<typeof openTakeaway>;
  practiceAdmission?: ReturnType<typeof openPracticeAdmission>;
  organizer: ReturnType<typeof openOrganizer>;
  memoryManagement: ReturnType<typeof openMemoryManagement>;
  intake: ReturnType<typeof openIntake>;
  capturePapers: ReturnType<typeof openCapturePapers>;
  workspace: ReturnType<typeof openWorkspaceAccess>;
  research: ReturnType<typeof openResearch>;
  recall: RecallHttp;
  retention: ReturnType<typeof openRetention>;
  retentionComparison: ReturnType<typeof openRetentionComparison>;
  iqdb: ReturnType<typeof openIqdb>;
  transparency?: ReturnType<typeof openTransparency>;
  carePause: CarePause;
  onboarding?: ReturnType<typeof openOnboarding>;
  maintenance?: ReturnType<typeof openKnowledgeMaintenance>;
  playbooks?: ReturnType<typeof openPlaybookEffectiveness>;
  mandates?: ReturnType<typeof openStandingMandates>;
  pythonHost?: PythonDeriverHost;
  declarationSurface?: DeclarationSurface;
  routePacks?: readonly RoutePack[];
  jobs?: DurableJobManager;
};

export function serve(
  db: Db,
  studio: Awaited<ReturnType<typeof openStudio>>,
  library: ReturnType<typeof openLibrary>,
  practice: ReturnType<typeof openPractice>,
  student: StudioDeps,
  port: number,
) {
  const transparency = student.transparency ?? openTransparency(db);
  const {
    externalSources, textbook, relationReview, workbook, takeaways, organizer, memoryManagement,
    capturePapers, workspace, research, recall, retention, retentionComparison, iqdb, carePause,
  } = student;

  const routePacks: RoutePack[] = [
    createHostCoreRoutePack({
      db,
      carePause,
      ...(externalSources ? { externalSourceHost: externalSources, connectors: externalSources.registry } : {}),
      ...(student.declarationSurface ? { declarationSurface: student.declarationSurface } : {}),
      ...(student.jobs ? { jobs: student.jobs } : {}),
      ...(student.onboarding ? { onboarding: student.onboarding } : {}),
      includeSpeech: true,
    }),
    createKnowledgeRoutePack({
      db,
      iqdb,
      textbook,
      relationReview,
      organizer,
      ...(student.jobs ? { jobs: student.jobs } : {}),
      ...(student.maintenance ? { maintenanceShelf: empty => student.maintenance!.shelf(empty) } : {}),
    }),
    createResearchRoutePack({
      db,
      research,
      retention,
      retentionComparison,
      transparency,
      ...(student.maintenance ? { maintenance: student.maintenance } : {}),
      ...(student.playbooks ? { playbooks: student.playbooks } : {}),
      ...(student.mandates ? { mandates: student.mandates } : {}),
      ...(student.jobs ? { jobs: student.jobs } : {}),
    }),
    kit => registerBlindDropRoutes(kit, student.intake, db),
    createClassroomWorkbookRoutePack({
      db,
      classrooms: studio.classrooms,
      library,
      practice,
      workbook,
      takeaways,
      capturePapers,
      textbook,
      ...(student.jobs ? { jobs: student.jobs } : {}),
      ...(student.practiceAdmission ? { practiceAdmission: student.practiceAdmission } : {}),
      ...(student.pythonHost ? { pythonHost: student.pythonHost } : {}),
    }),
    createCompanionRoutePack({
      db,
      studio,
      workspace,
      memoryManagement,
      recall,
    }),
    ...(student.routePacks ?? []),
  ];

  return createHostCoreHttp({
    port,
    routePacks,
    registerServices: registerAllStudioServices,
    customErrorResponse: error =>
      error instanceof TextbookConflictError ? { status: 409, body: error.toJSON() } : undefined,
    isExpectedRequestError: error =>
      error instanceof RecallRequestError ? { status: error.status, message: error.message } : undefined,
    beforeRoutes: (req, res, path, method) =>
      handleIntakeRequest(student.intake, req, res, path, method, student.capturePapers, student.workbook),
  });
}

export const createStudioHttp = serve;
