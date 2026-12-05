import type { Db, DurableJobManager } from '../../kernel/src/host-api.ts';
import type { RoutePack } from '../host-core/context.ts';
import { studioLearner } from '../host-core/identity.ts';
import { openFacultyDraftShelf } from './faculty-artifacts.ts';
import type { openKnowledgeMaintenance } from './research-maintenance.ts';
import type { openPlaybookEffectiveness } from './playbook-effectiveness.ts';
import type { openStandingMandates } from './standing-mandate.ts';
import type { openResearch } from './research.ts';
import { retentionComparisonWork, type openRetentionComparison } from './retention-comparison.ts';
import type { openRetention } from './retention.ts';
import { listSatisfiedShadowComparisonKeys, readShadowCalibrationPkFromKeys } from './shadow-pk.ts';
import type { openTransparency } from './transparency.ts';

export type ResearchRouteDeps = {
  readonly db: Db;
  readonly research: ReturnType<typeof openResearch>;
  readonly retention: ReturnType<typeof openRetention>;
  readonly retentionComparison: ReturnType<typeof openRetentionComparison>;
  readonly transparency: ReturnType<typeof openTransparency>;
  readonly maintenance?: ReturnType<typeof openKnowledgeMaintenance>;
  readonly playbooks?: ReturnType<typeof openPlaybookEffectiveness>;
  readonly mandates?: ReturnType<typeof openStandingMandates>;
  readonly jobs?: DurableJobManager;
  readonly includeExamForecast?: boolean;
};

/**
 * Tier 2 (research) HTTP route pack:
 * - /api/research/* & /api/papers/:ulid/attempts/:ulid/research*
 * - /api/retention/* & /api/papers/:ulid/retention
 * - /api/ai/activity, /api/knowledge/graph (GET), /api/memory/overview
 * - /api/plan/exam-forecast (when includeExamForecast !== false)
 */
export function createResearchRoutePack(deps: ResearchRouteDeps): RoutePack {
  const { db, research, retention, retentionComparison, transparency, maintenance, jobs } = deps;
  return kit => {
    const { json, get, post, put, pendingStatus, getOne, putOne, postOne } = kit;

    get('/api/ai/activity', () => transparency.aiActivity());
    get('/api/knowledge/graph', (_p, url) => transparency.knowledgeGraph(url.searchParams));
    get('/api/memory/overview', () => transparency.memoryOverview());
    if (deps.includeExamForecast !== false) {
      get('/api/plan/exam-forecast', () => transparency.examForecast());
    }

    get('/api/research/settings', () => research.read());
    put('/api/research/settings', input => research.configure(input));
    if (deps.playbooks) {
      get('/api/research/playbooks/effectiveness', () => deps.playbooks!.read());
      kit.offline('/api/research/playbooks/govern', deps.playbooks.write);
    }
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
    get('/api/papers/:ulid/attempts/:ulid/research-permission', ([paperId, attemptId]) =>
      research.permission(paperId!, attemptId!));
    put('/api/papers/:ulid/attempts/:ulid/research-permission', (input, [paperId, attemptId]) =>
      research.allow(paperId!, attemptId!, input));
    get('/api/papers/:ulid/attempts/:ulid/research', ([paperId, attemptId]) =>
      research.worksheet(paperId!, attemptId!));
    get('/api/papers/:ulid/attempts/:ulid/research/:ulid/source', ([paperId, attemptId, id]) =>
      research.source(paperId!, attemptId!, id!));

    get('/api/retention/posttests', (_p, url) => retention.listPosttests(url.searchParams.get('forecastKey')));
    post('/api/retention/papers', input => retention.savePosttestPaper(input), 201);
    postOne('/api/retention/:ulid/posttest', (id, input) => retention.startPosttest(id, input));
    post('/api/retention/:ulid/posttest/:ulid/submission', (input, [id, posttestId]) =>
      retention.submitPosttest(id!, posttestId!, input));
    postOne('/api/papers/:ulid/retention', (id, input) => retention.freeze(id, input), pendingStatus);
    getOne('/api/retention/:ulid/research', id => research.retentionReview(id));
    putOne('/api/retention/:ulid/research', (id, input) => research.allowRetentionReview(id, input));
    get('/api/retention/comparisons', async () => {
      const keys = await db.snapshot({ learner: studioLearner }, tx => listSatisfiedShadowComparisonKeys(tx, retentionComparisonWork));
      return readShadowCalibrationPkFromKeys(keys, key => retentionComparison.get(key));
    });
    post('/api/retention/comparisons', input => retentionComparison.start(input), pendingStatus);
    getOne('/api/retention/comparisons/:ulid', id => retentionComparison.get(id));
    getOne('/api/retention/:ulid', id => retention.get(id));
    post('/api/retention/:ulid/(reconcile|followup)', (input, [id, action]) =>
      action === 'followup' ? retention.scheduleFollowup(id!, input) : retention.reconcile(id!, input), pendingStatus);
  };
}
