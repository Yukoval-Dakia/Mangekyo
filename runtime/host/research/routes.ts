import type { Db, DurableJobManager } from '../../../kernel/src/host-api.ts';
import type { RoutePack } from '../core/context.ts';
import { studioLearner } from '../core/identity.ts';
import { openFacultyDraftShelf } from './faculty-artifacts.ts';
import type { openPlaybookEffectiveness, openStandingMandates } from './faculty-orchestrator.ts';
import type { openKnowledgeMaintenance } from './research-maintenance.ts';
import type { openResearch } from './research.ts';
import { retentionComparisonWork, type openRetention, type openRetentionComparison } from './retention.ts';
import { listSatisfiedShadowComparisonKeys, readShadowCalibrationPkFromKeys } from './shadow-pk.ts';
import type { openSovereigntyService } from './sovereignty.ts';
import type { openTransparency } from './transparency.ts';

export type ResearchRouteDeps = {
  readonly db: Db; readonly research: ReturnType<typeof openResearch>; readonly retention: ReturnType<typeof openRetention>;
  readonly retentionComparison: ReturnType<typeof openRetentionComparison>; readonly transparency: ReturnType<typeof openTransparency>;
  readonly maintenance?: ReturnType<typeof openKnowledgeMaintenance>; readonly playbooks?: ReturnType<typeof openPlaybookEffectiveness>;
  readonly mandates?: ReturnType<typeof openStandingMandates>; readonly sovereignty?: ReturnType<typeof openSovereigntyService>;
  readonly jobs?: DurableJobManager; readonly includeExamForecast?: boolean;
};

export function sovereigntyRoutePack(sovereignty: ReturnType<typeof openSovereigntyService>): RoutePack {
  return ({ get, post }) => {
    post('/api/sovereignty/season-molt', input => sovereignty.runSeasonMolt(input));
    get('/api/sovereignty/capsule', (_p, url) => {
      const seasonLabel = url.searchParams.get('seasonLabel') ?? undefined;
      return sovereignty.exportMindCapsule(seasonLabel ? { seasonLabel } : {});
    });
    post('/api/sovereignty/capsule/verify-replay', input => sovereignty.verifyCapsuleReplay(input));
    post('/api/sovereignty/model-test-drive', input => sovereignty.runDualModelTestDrive(input));
    post('/api/sovereignty/cognition-shadow', input => sovereignty.runCognitionShadowReplay(input));
  };
}

export function createResearchRoutePack(deps: ResearchRouteDeps): RoutePack {
  const { db, research, retention, retentionComparison, transparency, maintenance, jobs } = deps;
  return kit => {
    const { json, get, post, put, pendingStatus, getOne, putOne, postOne } = kit;
    get('/api/ai/activity', () => transparency.aiActivity());
    get('/api/knowledge/graph', (_p, url) => transparency.knowledgeGraph(url.searchParams));
    get('/api/memory/overview', () => transparency.memoryOverview());
    if (deps.includeExamForecast !== false) get('/api/plan/exam-forecast', () => transparency.examForecast());
    get('/api/research/settings', () => research.read());
    put('/api/research/settings', input => research.configure(input));
    if (deps.playbooks) {
      get('/api/research/playbooks/effectiveness', () => deps.playbooks!.read());
      kit.offline('/api/research/playbooks/govern', deps.playbooks.write);
    }
    if (deps.sovereignty) sovereigntyRoutePack(deps.sovereignty)(kit);
    if (deps.mandates) {
      const drafts = openFacultyDraftShelf(db, jobs);
      get('/api/research/faculty-drafts', () => drafts.list());
      getOne('/api/research/faculty-drafts/:ulid', id => drafts.read(id));
      postOne('/api/research/faculty-drafts/:ulid/retry', (id, input) => drafts.retry(id, input), pendingStatus);
      get('/api/research/standing-directives', () => deps.mandates!.read());
      kit.offline('/api/research/standing-directives', deps.mandates.write);
    }
    if (maintenance) {
      json('POST', '/api/research/maintenance/run', (_p, url) => {
        const force = !url.searchParams.has('automatic');
        return jobs ? jobs.runAndWait('research_maintenance', { force }) : maintenance.run({ force });
      });
    }
    get('/api/papers/:ulid/attempts/:ulid/research-permission', ([p, a]) => research.permission(p!, a!));
    put('/api/papers/:ulid/attempts/:ulid/research-permission', (input, [p, a]) => research.allow(p!, a!, input));
    get('/api/papers/:ulid/attempts/:ulid/research', ([p, a]) => research.worksheet(p!, a!));
    get('/api/papers/:ulid/attempts/:ulid/research/:ulid/source', ([p, a, id]) => research.source(p!, a!, id!));
    get('/api/retention/posttests', (_p, url) => retention.listPosttests(url.searchParams.get('forecastKey')));
    post('/api/retention/papers', input => retention.savePosttestPaper(input), 201);
    postOne('/api/retention/:ulid/posttest', (id, input) => retention.startPosttest(id, input));
    post('/api/retention/:ulid/posttest/:ulid/submission', (input, [id, postId]) => retention.submitPosttest(id!, postId!, input));
    postOne('/api/papers/:ulid/retention', (id, input) => retention.freeze(id, input), pendingStatus);
    getOne('/api/retention/:ulid/research', id => research.retentionReview(id));
    putOne('/api/retention/:ulid/research', (id, input) => research.allowRetentionReview(id, input));
    get('/api/retention/comparisons', async () =>
      readShadowCalibrationPkFromKeys(
        await db.snapshot({ learner: studioLearner }, tx => listSatisfiedShadowComparisonKeys(tx, retentionComparisonWork)),
        key => retentionComparison.get(key),
      ));
    post('/api/retention/comparisons', input => retentionComparison.start(input), pendingStatus);
    getOne('/api/retention/comparisons/:ulid', id => retentionComparison.get(id));
    getOne('/api/retention/:ulid', id => retention.get(id));
    post('/api/retention/:ulid/(reconcile|followup)', (input, [id, action]) =>
      action === 'followup' ? retention.scheduleFollowup(id!, input) : retention.reconcile(id!, input), pendingStatus);
  };
}
