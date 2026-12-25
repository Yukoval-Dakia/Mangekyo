import { scheduleMaintenance } from './event-hooks.ts';
import { deliverBiweeklyLetter, keepHypothesis } from './biweekly-continuity.ts';
import { isExternalSourceUnconfirmed, type Db, type DurableJobManager } from '@mangekyo/kernel/host-api';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import type { RoutePack } from '../core/context.ts';
import { readJsonBody, RequestError, sendJson } from '../core/endpoint-kit.ts';
import { clientRequest, studioLearner } from '../core/identity.ts';
import { openFacultyDraftShelf } from './faculty-artifacts.ts';
import type { openPlaybookEffectiveness, openStandingMandates } from './faculty-orchestrator.ts';
import { openLongHorizonSandbox } from './long-horizon-sandbox.ts';
import { openSurfaceReconciliation } from './offering-reconciliation.ts';
import type { openKnowledgeMaintenance } from './research-maintenance.ts';
import type { openResearch } from './research.ts';
import { retentionComparisonWork, type openRetention, type openRetentionComparison } from './retention.ts';
import { listSatisfiedShadowComparisonKeys, readShadowCalibrationPkFromKeys } from './shadow-pk.ts';
import type { openTransparency } from './transparency.ts';

export type ResearchRouteDeps = {
  readonly db: Db; readonly research: ReturnType<typeof openResearch>; readonly retention: ReturnType<typeof openRetention>;
  readonly retentionComparison: ReturnType<typeof openRetentionComparison>; readonly transparency: ReturnType<typeof openTransparency>;
  readonly maintenance?: ReturnType<typeof openKnowledgeMaintenance>; readonly playbooks?: ReturnType<typeof openPlaybookEffectiveness>;
  readonly mandates?: ReturnType<typeof openStandingMandates>;
  readonly jobs?: DurableJobManager;
  readonly pythonHost?: PythonDeriverHost;
};

export function parseBootstrapRetry(value: unknown, conflicting: boolean) {
  if ((value !== undefined && typeof value !== 'boolean') || (value === true && conflicting))
    throw new RequestError(400, '请单独选择重新起草。', 'invalid_field');
  return value === true;
}

export function createResearchRoutePack(deps: ResearchRouteDeps): RoutePack {
  const { db, research, retention, retentionComparison, transparency, maintenance, jobs } = deps;
  return kit => {
    const { get, post, put, pendingStatus, getOne, putOne, postOne } = kit;
    get('/api/ai/activity', () => transparency.aiActivity());
    get('/api/knowledge/graph', (_p, url) => transparency.knowledgeGraph(url.searchParams).catch(error => {
      if (isExternalSourceUnconfirmed(error)) throw new RequestError(503, '暂时无法核对外部来源，请稍后重试。');
      throw error;
    }));
    get('/api/memory/overview', (_p, url) => transparency.memoryOverview(url.searchParams));
    post('/api/memory/continuity', input => deliverBiweeklyLetter(db, transparency.memoryOverview, input.timeZone));
    post('/api/memory/continuity/undo', input => keepHypothesis(db, input.undo_token));
    get('/api/research/settings', () => research.read());
    put('/api/research/settings', input => research.configure(input));
    get('/api/research/overnight-digest', () => transparency.overnightDigest());
    get('/api/research/silent-receipts', () => transparency.silentActionReceipts());
    post('/api/research/overnight-digest/undo', input => transparency.undoOvernight(input));
    const surfaceReconciliation = openSurfaceReconciliation(db);
    get('/api/metrics/surface-reconciliation', (_p, url) => surfaceReconciliation.read(url.searchParams));
    const longHorizonSandbox = openLongHorizonSandbox(db, deps.pythonHost ? { pythonHost: deps.pythonHost } : {});
    get('/api/metrics/long-horizon-sandbox', (_p, url) => longHorizonSandbox.readQuery(url.searchParams));
    post('/api/metrics/long-horizon-sandbox/confirm', input =>
      longHorizonSandbox.confirmAlignmentFromHttp(input));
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
      kit.raw('POST', '/api/research/maintenance/run', async (req, res, _params, url) => {
        const automatic = url.searchParams.has('automatic');
        const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'] !== undefined;
        const input = hasBody ? await readJsonBody(req) : {};
        const requestId = input.requestId === undefined ? undefined : clientRequest(input.requestId);
        const retryBootstrap = parseBootstrapRetry(input.retryBootstrap, automatic || input.force === true);
        const options = {
          force: !automatic && !retryBootstrap, ...(retryBootstrap && { retryBootstrap }), ...(requestId ? { requestId } : {}),
        };
        if (jobs) sendJson(res, 202, { job: await scheduleMaintenance(db, jobs, { kind: 'explicit', options }) });
        else sendJson(res, 200, await maintenance.run(options));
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
