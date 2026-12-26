import { fileURLToPath } from 'node:url';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { schedule_agent_job } from '../research/schedule-agent-job.ts';
import type { Db, DeclarationSurface, DurableJobManager } from '@mangekyo/kernel/host-api';
import {
  createClassroomWorkbookRoutePack,
  faultPatternRoutePack,
  registerBlindDropRoutes,
  type openCapturePapers,
  type openLibrary,
  type openPracticeAdmission,
  type openTakeaway,
  type openWorkbook,
} from '../classroom-workbook/index.ts';
import type { CarePause } from '../core/care-pause.ts';
import { connectorOAuthCallbackPaths, createDefaultConnectorRegistry } from '../core/connectors.ts';
import {
  compilePattern,
  createStudioRouteKit,
  isRequestError,
  readJsonBody,
  requestError,
  sendJson,
  type RoutePack,
} from '../core/endpoint-kit.ts';
import type { ExternalSourceHost } from '../core/external-source-host.ts';
import { createLocalSpaHttpServer, type SpaServerOptions } from '../core/http-kit.ts';
import { ulidPattern } from '../core/identity.ts';
import { handleIntakeRequest, type openIntake } from '../core/intake.ts';
import { onboardingInterviewRoutePack, type openOnboarding } from '../core/onboarding.ts';
import { createExportRoutePack } from '../research/study-folio.ts';
import { createHostCoreRoutePack } from '../core/routes.ts';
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
import { decideActivityProposal } from './activity-management.ts';
import type { openMemoryManagement } from './memory-management.ts';
import { createCompanionRoutePack } from './routes.ts';
import type { openStudio } from './sessions.ts';
import { decideTakeawayProposal } from './takeaway-tools.ts';
import type { openWorkspaceAccess } from './workspace-access.ts';

export { compilePattern, readJsonBody, sendJson, ulidPattern };

const studioWebDistRoot = process.env.MANGEKYO_RELEASE_DIR
  ? fileURLToPath(new URL('surfaces/web/dist/', `file://${process.env.MANGEKYO_RELEASE_DIR.replace(/\/+$/, '')}/`))
  : fileURLToPath(new URL('../../../surfaces/web/dist/', import.meta.url));
const studioSpaPages = new Set([
  '/',
  '/today',
  '/onboarding',
  '/papers',
  '/papers/new',
  '/papers/issued',
  '/workbook',
  '/plan',
  '/notes',
  '/review',
  '/intake',
  '/materials',
  '/materials/workspace',
  '/textbooks',
  '/textbooks/page',
  '/companion',
  '/me',
  '/classroom',
  '/inbox',
  '/me/memory',
  '/classroom/first45',
  '/classroom/session',
  '/memorize',
  '/memorize/session',
]);
const studioSpaPageRegex = new RegExp(`^/(?:(?:classroom|papers)/${ulidPattern}(?:/print)?|materials/(?:saved|records)/${ulidPattern})$`);

type StudioHttpOptions = Pick<SpaServerOptions, 'port' | 'allowedHostsEnv' | 'oauthCallbackPath' | 'oauthCallbackPaths'
  | 'customErrorResponse' | 'beforeRoutes'> &
  Partial<Pick<SpaServerOptions, 'webDistRoot' | 'spaPages' | 'spaPageRegex' | 'isExpectedRequestError'>>;

export function createHostCoreHttp(options: StudioHttpOptions & { readonly routePacks: readonly RoutePack[] }) {
  const kit = createStudioRouteKit([]);
  for (const pack of options.routePacks) pack(kit);
  return createLocalSpaHttpServer({
    port: options.port,
    routes: kit.routes,
    makeError: requestError,
    allowedHostsEnv: options.allowedHostsEnv ?? process.env.MANGEKYO_ALLOWED_HOSTS,
    webDistRoot: options.webDistRoot ?? studioWebDistRoot,
    spaPages: options.spaPages ?? studioSpaPages,
    spaPageRegex: options.spaPageRegex ?? studioSpaPageRegex,
    oauthCallbackPaths: options.oauthCallbackPaths ?? connectorOAuthCallbackPaths(createDefaultConnectorRegistry()),
    oauthCallbackPattern: /^\/api\/connectors\/[a-z0-9_-]+\/oauth\/callback$/,
    ...(options.oauthCallbackPath ? { oauthCallbackPath: options.oauthCallbackPath } : {}),
    ...(options.customErrorResponse ? { customErrorResponse: options.customErrorResponse } : {}),
    ...(options.beforeRoutes ? { beforeRoutes: options.beforeRoutes } : {}),
    isExpectedRequestError: error => isRequestError(error) ? error : options.isExpectedRequestError?.(error),
  });
}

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
  student: StudioDeps,
  port: number,
) {
  const {
    externalSources,
    textbook,
    relationReview,
    workbook,
    takeaways,
    organizer,
    memoryManagement,
    capturePapers,
    workspace,
    research,
    retention,
    retentionComparison,
    iqdb,
    carePause,
    jobs,
    onboarding,
    maintenance,
    playbooks,
    mandates,
    declarationSurface,
    practiceAdmission,
    pythonHost,
  } = student;
  const opt = <K extends string, V>(k: K, v: V | undefined) => (v ? { [k]: v } : {}) as { [P in K]?: V };
  const routePacks: RoutePack[] = [
    createExportRoutePack(db),
    createHostCoreRoutePack({
      db,
      carePause,
      includeSpeech: true,
      includeStudyMethod: true,
      ...(externalSources ? { externalSourceHost: externalSources, connectors: externalSources.registry } : {}),
      ...opt('declarationSurface', declarationSurface),
      ...opt('jobs', jobs),
      ...opt('onboarding', onboarding),
    }),
    ...(onboarding ? [onboardingInterviewRoutePack(onboarding)] : []),
    createKnowledgeRoutePack({
      db,
      ...opt('pythonHost', pythonHost),
      iqdb,
      textbook,
      relationReview,
      organizer,
      ...opt('jobs', jobs),
      companionProposal: (proposalId, action, commandType, body) =>
        commandType === 'activity.saveOwnWordsTakeaway' || commandType === 'learner.markStudyText'
          ? decideTakeawayProposal(db, proposalId, action)
          : decideActivityProposal(db, proposalId, action, body),
      ...(jobs ? { scheduleTextbook: input => schedule_agent_job.enqueue(jobs, 'textbook_generate', input) } : {}),
      ...(maintenance ? { maintenanceShelf: empty => maintenance.shelf(empty) } : {}),
    }),
    createResearchRoutePack({
      db,
      research,
      retention,
      retentionComparison,
      transparency: student.transparency ?? openTransparency(db, undefined, undefined, {
        ...(carePause ? { carePaused: carePause.paused } : {}),
      }),
      ...opt('maintenance', maintenance),
      ...opt('playbooks', playbooks),
      ...opt('mandates', mandates),
      ...opt('jobs', jobs),
      ...opt('pythonHost', pythonHost),
    }),
    kit => registerBlindDropRoutes(kit, student.intake, db),
    faultPatternRoutePack(db),
    createClassroomWorkbookRoutePack({
      db,
      classrooms: studio.classrooms,
      library,
      workbook,
      takeaways,
      capturePapers,
      textbook,
      ...opt('jobs', jobs),
      ...opt('practiceAdmission', practiceAdmission),
      ...opt('pythonHost', pythonHost),
    }),
    createCompanionRoutePack({ db, studio, workspace, memoryManagement, paperRead: capturePapers?.learnerRead }),
    ...(student.routePacks ?? []),
  ];
  return createHostCoreHttp({
    port,
    routePacks,
    ...(externalSources ? { oauthCallbackPaths: connectorOAuthCallbackPaths(externalSources.registry) } : {}),
    customErrorResponse: error => (error instanceof TextbookConflictError ? { status: 409, body: error.toJSON() } : undefined),
    beforeRoutes: (req, res, path, method) => handleIntakeRequest(student.intake, req, res, path, method, capturePapers, workbook),
  });
}
