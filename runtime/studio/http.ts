import { fileURLToPath } from 'node:url';
import type { PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { offlineCrisisSupportCard } from '../../executors/teaching/crisis-support.ts';
import { browseMcpTools } from '../../executors/teaching/mcp-client.ts';
import { discoverProviderModels } from '../../executors/teaching/model-discovery.ts';
import { exportLearnerArchive } from '../../kernel/src/export-archive.ts';
import { createLocalSpaHttpServer } from '../../kernel/src/http-kit.ts';
import type { Db, DeclarationSurface, DurableJobManager } from '../../kernel/src/host-api.ts';
import { mountDurableJobRoutes } from '../../kernel/src/host-api.ts';
import type { ClassroomOperation } from '../../modules/activity/classroom.ts';
import { parseWorkbookAttachmentMultipart, workbookAttachmentErrorStatus, workbookAttachmentFileLimit } from '../../modules/activity/workbook-attachments.ts';
import { ridingReview } from '../../modules/activity/workbook-views.ts';
import { listSatisfiedShadowComparisonKeys, readShadowCalibrationPkFromKeys } from '../../modules/learner/shadow-pk-host.ts';
import type { openCapturePapers } from './capture-papers.ts';
import type { CarePause } from './care-pause.ts';
import { factId as classroomFactId } from './classroom.ts';
import { compilePattern, createStudioRouteKit, endpointRequestId, isRequestError, readJsonBody, requestError, runAbortable, sendJson, type RoutePack } from './endpoint-kit.ts';
import { issueGraphQuickPaperResponse } from './graph-quick-paper.ts';
import { studioLearner, ulidExact, ulidPattern } from './identity.ts';
import { handleIntakeRequest, readBody, type openIntake } from './intake.ts';
import type { openIqdb } from './iqdb.ts';
import type { openLibrary } from './library.ts';
import type { openMemory } from './memory.ts';
import type { openMemoryManagement } from './memory-management.ts';
import { openMemoryNetwork } from './memory-network.ts';
import type { openStudioNotion } from './notion.ts';
import type { openOnboarding } from './onboarding.ts';
import type { openOrganizer } from './organizer.ts';
import type { openPractice } from './practice.ts';
import { actOnArtifact } from './presentation-store.ts';
import { recallDisplayToken, type RecallHttp } from './recall-http.ts';
import { RecallRequestError } from './recall.ts';
import type { openKnowledgeMaintenance } from './research-maintenance.ts';
import type { openResearch } from './research.ts';
import { retentionComparisonWork, type openRetentionComparison } from './retention-comparison.ts';
import type { openRetention } from './retention.ts';
import type { openPracticeAdmission } from './sealed-practice.ts';
import { cases, caseId, getSession, recentConversations, RequestError, type openStudio } from './sessions.ts';
import { freezeProviderAccount, loadSettings, publicSettings, saveLearnerSettings } from './settings.ts';
import { serveSessionEvents } from './stream.ts';
import { openTakeaway } from './takeaway.ts';
import { TextbookConflictError, type openTextbook } from './textbook.ts';
import { openTransparency } from './transparency.ts';
import { readWorkbookDisplayAccess } from './workbook-display-access.ts';
import type { openWorkbook } from './workbook.ts';
import type { openWorkspaceAccess } from './workspace-access.ts';
import type { openRelationReview } from './workspace-relation.ts';
export { compilePattern, readJsonBody, sendJson, ulidPattern };
function knownMountIds(query: URLSearchParams) {
  const ids = query.getAll('knownMountIds');
  if (ids.length > 64 || ids.some(id => !ulidExact.test(id))) throw new RequestError(400, '作品已见标识无效或过多。');
  return new Set(ids);
}
const root = fileURLToPath(new URL('../../surfaces/web/dist/', import.meta.url));
const pages = new Set([
  '/', '/today', '/onboarding', '/papers', '/papers/new', '/papers/issued', '/workbook', '/plan', '/notes', '/review', '/intake', '/materials',
  '/materials/workspace', '/textbooks', '/textbooks/page', '/materials/riding', '/practice/riding', '/companion', '/me', '/classroom', '/inbox',
  '/me/memory',
  '/classroom/first45', '/classroom/session', '/memorize', '/memorize/session',
]);
const appPageRegex = new RegExp(`^/(?:(?:classroom|papers)/${ulidPattern}(?:/print)?|materials/(?:saved|records)/${ulidPattern})$`);
type StudioDeps = {
  notion: ReturnType<typeof openStudioNotion>; textbook: ReturnType<typeof openTextbook>;
  relationReview: ReturnType<typeof openRelationReview>; workbook: ReturnType<typeof openWorkbook>;
  takeaways: ReturnType<typeof openTakeaway>; practiceAdmission?: ReturnType<typeof openPracticeAdmission>;
  organizer: ReturnType<typeof openOrganizer>; memory: ReturnType<typeof openMemory>;
  memoryManagement: ReturnType<typeof openMemoryManagement>; intake: ReturnType<typeof openIntake>;
  capturePapers: ReturnType<typeof openCapturePapers>; workspace: ReturnType<typeof openWorkspaceAccess>;
  research: ReturnType<typeof openResearch>; recall: RecallHttp; retention: ReturnType<typeof openRetention>;
  retentionComparison: ReturnType<typeof openRetentionComparison>; iqdb: ReturnType<typeof openIqdb>;
  transparency?: ReturnType<typeof openTransparency>; carePause: CarePause;
  onboarding?: ReturnType<typeof openOnboarding>; maintenance?: ReturnType<typeof openKnowledgeMaintenance>;
  pythonHost?: PythonDeriverHost; declarationSurface?: DeclarationSurface;
  routePacks?: readonly RoutePack[]; jobs?: DurableJobManager;
};
export function serve(
  db: Db, studio: Awaited<ReturnType<typeof openStudio>>, library: ReturnType<typeof openLibrary>,
  practice: ReturnType<typeof openPractice>, student: StudioDeps, port: number,
) {
  const transparency = student.transparency ?? openTransparency(db);
  const kit = createStudioRouteKit([]);
  const { routes, raw, json, get, post, put, offline, pendingStatus, getOne, putOne, postOne, abortablePost } = kit;
  const requireAdmission = () => { if (!student.practiceAdmission) throw new RequestError(404, '这个入口不存在。'); return student.practiceAdmission; };
  const tb = (id: string) => ({ learner: studioLearner, id });
  const { notion, textbook, relationReview, workbook, takeaways, organizer, memory, memoryManagement,
    capturePapers, workspace, research, recall, retention, retentionComparison, iqdb, carePause } = student;
  if (student.declarationSurface) get('/api/kernel/surface', () => student.declarationSurface!.catalog());
  if (student.jobs) mountDurableJobRoutes(kit, student.jobs);
  get('/api/iqdb/questions', () => iqdb.questions());
  post('/api/iqdb/author', input => student.jobs ? student.jobs.runAndWait('iqdb_author', input) : iqdb.author(input), 201);
  putOne('/api/iqdb/questions/:ulid/teaching', (id, input) => iqdb.setTeaching(id, input));
  const ob = student.onboarding;
  if (ob) {
    get('/api/onboarding/status', () => ob.status());
    post('/api/onboarding/propose', input => student.jobs ? student.jobs.runAndWait('onboarding', input) : ob.propose(input));
    raw('POST', '/api/onboarding/propose/stream', async (req, res) => ob.proposeStream(await readJsonBody(req), req, res));
    post('/api/onboarding/apply', input => ob.apply(input));
  }
  get('/api/ai/activity', () => transparency.aiActivity()); get('/api/knowledge/graph', (_p, url) => transparency.knowledgeGraph(url.searchParams));
  raw('POST', '/api/knowledge/graph/:seg/quick-paper', async (req, res, [id]) => {
    const r = await issueGraphQuickPaperResponse(db, workbook, id!, await readJsonBody(req), student.pythonHost);
    sendJson(res, r.status, r.body);
  });
  get('/api/memory/overview', () => transparency.memoryOverview()); get('/api/care/support', async () => ({ card: offlineCrisisSupportCard, pause: await carePause.read() }));
  const resumePause = async () => ({ pause: await carePause.resume() });
  post('/api/care/pause', input => carePause.pause(endpointRequestId(input)));
  json('POST', '/api/care/pause/resume', resumePause);
  json('DELETE', '/api/care/pause', resumePause);
  offline('/api/iqdb/proposals', (input, wm) => iqdb.proposals(input, wm), 201); offline('/api/iqdb/papers', (input, wm) => iqdb.papers(input, wm), 201);
  get('/api/notion/settings', (_p, url) => notion.settings(url.host));
  post('/api/notion/oauth/config', async (input, _p, req) => notion.saveRestConfig(input, req.headers.host));
  const notionCookie = (value: string, age: number, secure: boolean) =>
    `notion_oauth=${value}; Path=/api/notion/oauth/callback; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
  post('/api/notion/oauth/start', async (input, _p, req, res) => {
    if (input.connection === undefined || input.connection === 'rest') return notion.startOAuth(req.headers.host);
    if (input.connection !== 'mcp') throw requestError(400, '请选择 Notion 连接方式。');
    const binder = crypto.randomUUID();
    const started = await notion.startOAuth(req.headers.host, binder);
    res.setHeader('Set-Cookie', notionCookie(binder, 600, started.redirectUri.startsWith('https:')));
    return { authorizeUrl: started.authorizeUrl };
  });
  post('/api/notion/oauth/disconnect', async input => {
    if (input.confirmed !== true) throw requestError(400, '请确认断开 Notion 连接。');
    if (input.connection === 'rest') return notion.disconnectRest();
    if (input.connection === 'mcp') return notion.disconnectOAuth();
    throw requestError(400, '请选择 Notion 连接方式。');
  });
  raw('GET', '/api/notion/oauth/callback', async (req, res, _p, url) => {
    const binder = /(?:^|;\s*)notion_oauth=([a-f0-9-]+)(?:;|$)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
    const out = await notion.completeOAuth(url.searchParams, binder, req.headers.host)
      .catch(() => ({ ok: false as const, reason: '未能完成 Notion 授权，请重试。' }));
    const loc = out.ok
      ? `/me?section=privacy&notion=${url.searchParams.get('state')?.startsWith('mcp-') ? 'connected' : 'rest-connected'}`
      : `/me?section=privacy&notion=error&reason=${encodeURIComponent(out.reason)}`;
    res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Set-Cookie': notionCookie('', 0, !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(url.host)) }).end();
  });
  offline('/api/notion/selections/(grant|revoke|sync)', (input, _wm, [action]) => notion.mutate(action!, input));
  offline('/api/notion/sources/:ulid/(purpose|retract)', (input, _wm, [id, action]) => notion.mutate(action!, input, id!));
  raw('GET', '/api/notion/sources/:ulid', (_req, res, [id], url) => notion.read(id!, url.searchParams.get('view'), d => sendJson(res, 200, d)));
  offline('/api/notion/mcp/verify', input => notion.verifyPage(input));
  get('/api/workspace/access', (_p, url) => workspace.list(url.searchParams)); getOne('/api/workspace/records/:ulid/flow', id => workspace.flow(id));
  get('/api/workspace/access/providers', () => workspace.providers()); get('/api/workspace/access/records/:ulid', ([id], url) => workspace.record(id!, url.searchParams));
  putOne('/api/workspace/access/records/:ulid', (id, input) => workspace.setTeaching(id, input)); postOne('/api/workspace/observations/:ulid/undo', (id, input) => workspace.undoObservation(id, input));
  getOne('/api/workspace/relations/proposals/:ulid', id => relationReview.proposal(id));
  postOne('/api/workspace/relations/proposals/:ulid', (id, { decision }) => decision === 'accept'
    ? relationReview.accept(id) : decision === 'reject' ? relationReview.reject(id) : (() => { throw new RequestError(400, '请选择采纳或拒绝此提议。'); })());
  postOne('/api/workspace/relations/:ulid/undo', (id, input) => relationReview.undo(id, input));
  putOne('/api/workspace/access/providers/:slug', (id, input) => workspace.setProvider(id, input));
  get('/api/research/settings', () => research.read()); put('/api/research/settings', input => research.configure(input));
  if (student.maintenance) json('POST', '/api/research/maintenance/run', (_p, url) => {
    const force = !url.searchParams.has('automatic');
    return student.jobs ? student.jobs.runAndWait('research_maintenance', { force }) : student.maintenance!.run({ force });
  });
  get('/api/papers/:ulid/attempts/:ulid/research-permission', ([paperId, attemptId]) => research.permission(paperId!, attemptId!));
  put('/api/papers/:ulid/attempts/:ulid/research-permission', (input, [paperId, attemptId]) => research.allow(paperId!, attemptId!, input));
  get('/api/papers/:ulid/attempts/:ulid/research', ([paperId, attemptId]) => research.worksheet(paperId!, attemptId!));
  get('/api/papers/:ulid/attempts/:ulid/research/:ulid/source', ([paperId, attemptId, id]) => research.source(paperId!, attemptId!, id!));
  get('/api/textbooks', async (_p, url) => {
    const detailed = url.searchParams.has('shelf'), shelf = await textbook.list({ learner: studioLearner, shelf: detailed });
    return detailed ? { ...shelf, ...await student.maintenance?.shelf(shelf.pages.length === 0) } : shelf;
  });
  post('/api/textbooks/generate', input => student.jobs ? student.jobs.runAndWait('textbook_generate', input) : textbook.generate({ ...input, learner: studioLearner }), 201);
  post('/api/textbooks', ({ requestId, clientEditSeq, page }) => textbook.create({ learner: studioLearner, requestId, clientEditSeq, page }), 201);
  offline('/api/textbooks/:ulid/pulse/questions', (input, _wm, [id]) => textbook.claim(tb(id!), input));
  getOne('/api/textbooks/:ulid/proposals', id => textbook.proposals(tb(id))); get('/api/textbooks/:ulid/proposals/:ulid', ([id, proposalId]) => textbook.proposal(tb(id!), proposalId!));
  post('/api/textbooks/:ulid/proposals/:ulid', ({ blockIds }, [id, proposalId]) => textbook.proposal(tb(id!), proposalId!, { blockIds }));
  postOne('/api/textbooks/:ulid/undo', (id, { undo_token }) => textbook.undo(tb(id), undo_token));
  const parseRev = (url: URL) => {
    const rev = url.searchParams.has('rev') ? Number(url.searchParams.get('rev')) : undefined;
    if (rev !== undefined && (!Number.isInteger(rev) || rev < 1 || rev > 2147483647)) throw new RequestError(400, '教材版本无效。');
    return rev;
  };
  get('/api/textbooks/:ulid/minefield', ([id], url) => textbook.minefield({ ...tb(id!), rev: parseRev(url) }));
  get('/api/textbooks/:ulid', ([id], url) => textbook.get({ ...tb(id!), rev: parseRev(url) }));
  postOne('/api/textbooks/:ulid', (id, { requestId, clientEditSeq, expectedRev, edits }) =>
    textbook.revise({ ...tb(id), requestId, expectedRev, clientEditSeq, edits }));
  get('/api/capture/papers', () => capturePapers.list());
  post('/api/capture/papers/(issue|collect|reprint|displayed)', (input, [op]) =>
    capturePapers[op as 'issue' | 'collect' | 'reprint' | 'displayed'](input));
  get('/api/papers', () => workbook.list()); post('/api/papers', input => workbook.save(input), 201);
  offline('/api/papers/sealed-practice', (input, wm) => requireAdmission().admit(input, wm), 201);
  getOne('/api/papers/sealed-practice/:ulid/teaching', id => requireAdmission().getTeaching(id)); putOne('/api/papers/sealed-practice/:ulid/teaching', (id, input) => requireAdmission().teaching(id, input));
  get('/api/papers/:ulid/attempts/:ulid/answer-displays', ([p, a], url) =>
    readWorkbookDisplayAccess(db, p!, a!, url.searchParams.get('after')));
  get('/api/retention/posttests', (_p, url) => retention.listPosttests(url.searchParams.get('forecastKey'))); post('/api/retention/papers', input => retention.savePosttestPaper(input), 201);
  postOne('/api/retention/:ulid/posttest', (id, input) => retention.startPosttest(id, input));
  post('/api/retention/:ulid/posttest/:ulid/submission', (input, [id, posttestId]) => retention.submitPosttest(id!, posttestId!, input));
  postOne('/api/papers/:ulid/retention', (id, input) => retention.freeze(id, input), pendingStatus);
  getOne('/api/retention/:ulid/research', id => research.retentionReview(id));
  putOne('/api/retention/:ulid/research', (id, input) => research.allowRetentionReview(id, input));
  raw('GET', '/api/data/export', async (_req, res) => {
    const archive = await db.snapshot({ learner: studioLearner }, tx => exportLearnerArchive(tx, { learnerId: studioLearner }));
    res.setHeader('Content-Disposition', `attachment; filename="mangekyo-export-${archive.exportedAt.slice(0, 10)}.json"`);
    res.setHeader('X-Deletion-Watermark', archive.deletionWatermark);
    sendJson(res, 200, archive);
  });
  get('/api/retention/comparisons', async () => {
    const keys = await db.snapshot({ learner: studioLearner }, tx => listSatisfiedShadowComparisonKeys(tx, retentionComparisonWork));
    return readShadowCalibrationPkFromKeys(keys, key => retentionComparison.get(key));
  });
  post('/api/retention/comparisons', input => retentionComparison.start(input), pendingStatus);
  getOne('/api/retention/comparisons/:ulid', id => retentionComparison.get(id)); getOne('/api/retention/:ulid', id => retention.get(id));
  post('/api/retention/:ulid/(reconcile|followup)', (input, [id, action]) =>
    action === 'followup' ? retention.scheduleFollowup(id!, input) : retention.reconcile(id!, input), pendingStatus);
  post('/api/papers/:ulid/attempts/:ulid/assessments', (input, [p, a]) => workbook.assess(p!, a!, input));
  offline('/api/papers/:ulid/attempts/:ulid/corrections', (input, wm, [p, a]) => workbook.correct(p!, a!, input, wm));
  offline('/api/papers/:ulid(?:/attempts/:ulid)?/takeaways(?:/(open|display|undo))?', (input, _wm, [p, a, action]) =>
    takeaways.mutate(p!, a, (action ?? 'save') as 'save' | 'open' | 'display' | 'undo', input));
  get('/api/papers/:ulid/attempts/:ulid/takeaways/:item', ([paperId, attemptId, itemId]) => takeaways.read(paperId!, attemptId!, itemId!));
  get('/api/papers/:ulid(?:/(print|pre-submit-pitfalls))?', ([id, op]) =>
    op === 'print' ? workbook.sheet(id!) : op ? workbook.preSubmitPitfalls(id!) : workbook.get(id!));
  offline('/api/papers/:ulid/attempts', (input, _wm, [id]) => workbook.submit(id!, input));
  raw('POST', '/api/papers/:ulid/attachments', async (req, res, [id]) => {
    const rawWatermark = typeof req.headers['x-deletion-watermark'] === 'string' ? req.headers['x-deletion-watermark'] : undefined;
    const upload = await parseWorkbookAttachmentMultipart(
      await readBody(req, workbookAttachmentFileLimit + 256 * 1024), req.headers['content-type'], rawWatermark,
    ).catch(e => { const s = workbookAttachmentErrorStatus(e); if (s) throw new RequestError(s, (e as Error).message); throw e; });
    const { receipt, watermark } = await workbook.uploadAttachment(id!, { ...upload, bytes: Buffer.from(upload.bytes) });
    res.setHeader('X-Deletion-Watermark', watermark);
    sendJson(res, 201, receipt);
  });
  raw('GET', '/api/papers/:ulid/reading-context', (_req, res, [id], url) => runAbortable(res, s => workbook.readingLabels(id!, url.searchParams, s)));
  abortablePost('/api/papers/:ulid/reading-context', (input, signal, [id]) => workbook.readingContext(id!, input, signal));
  postOne('/api/papers/:ulid/presentation', (id, input) => workbook.recordPresentation(id, input));
  get('/api/review', async () => [...await workbook.review(), ...ridingReview(await practice.read())]);
  get('/api/today', (_p, url) => organizer.today(url.searchParams)); get('/api/today/open', (_p, url) => organizer.open(url.searchParams));
  post('/api/today/(rules|goal)', (input, [k]) => organizer[k === 'rules' ? 'rule' : 'goal'](input));
  offline('/api/today/submit', (input, wm) => organizer.submit(input, wm));
  get('/api/organizer/index', async () => {
    const { tasks, notes } = await organizer.snapshot(false);
    return { tasks, notes: notes.map(({ id, title }) => ({ id, title })) };
  });
  get('/api/organizer', (_p, url) => organizer.snapshot(true, url.searchParams.get('visualNoteId')));
  post('/api/organizer/(tasks|notes)', (input, [k]) => organizer[k === 'tasks' ? 'task' : 'note'](input));
  get('/api/memory/claims', (_p, url) => memoryManagement.list(url.searchParams.get('before')));
  postOne('/api/memory/claims/sources/:ulid/revoke', (id, input) => memoryManagement.revokeSource(id, input));
  postOne('/api/memory/claims/:ulid', (id, input) => memoryManagement.manage(id, input));
  postOne('/api/memory/claims/:ulid/undo', (id, input) => memoryManagement.undo(id, input));
  const memoryNetwork = openMemoryNetwork(db);
  post('/api/memory/preferences', input => memoryNetwork.mutatePreference('declare', input));
  postOne('/api/memory/preferences/:ulid', (id, input) => memoryNetwork.mutatePreference(
    input.action === 'retract' ? 'retract' : 'revise', { ...input, id }));
  get('/api/memory', () => memory.read());
  post('/api/memory', input => memory.save(input));
  get('/api/cases', () => ({ cases }));
  get('/api/workspace', () => library.snapshot());
  get('/api/conversations', () => recentConversations(db));
  get('/api/materials/:ulid/reading', ([id]) => library.reading(id!));
  get('/api/materials/vocab-cues', (_p, url) => library.vocabCue.list((url.searchParams.get('ids') ?? '').split(',').filter(Boolean)));
  get('/api/materials/:ulid/vocab-cue', ([id]) => library.vocabCue.read(id!));
  offline('/api/materials/:ulid/vocab-cue', (input, wm, [id]) => library.vocabCue.mark({ ...input, materialId: id, deletionWatermark: wm }), 201);
  offline('/api/materials', ({ requestId, title, text }, wm) => library.capture({ requestId, title, text }, wm), 201);
  post('/api/goal', ({ requestId, text }) => library.setGoal({ requestId, text }));
  get('/api/practice/riding', () => practice.read());
  offline('/api/practice/riding', input => practice.submit(input));
  get('/api/settings', async () => publicSettings((await db.tx({ learner: studioLearner }, tx => freezeProviderAccount(tx))).settings));
  post('/api/settings/models', async input => {
    if (typeof input.baseUrl !== 'string' || !input.baseUrl.trim()) throw new RequestError(400, '请先填写模型接口地址。');
    const baseUrl = input.baseUrl.trim();
    const protocol = input.protocol === 'anthropic' ? 'anthropic' : 'openai';
    const rawKey = typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : undefined;
    const saved = !rawKey
      ? (await loadSettings().catch(() => undefined))?.providers.find(
        p => p.protocol === protocol && p.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '') &&
          (
            (typeof input.vendorId === 'string' && p.vendorId === input.vendorId) ||
            (typeof input.id === 'string' && p.id === input.id) ||
            Boolean(p.apiKey)
          ),
      )
      : undefined;
    const apiKey = rawKey ?? saved?.apiKey;
    try {
      return await discoverProviderModels({ baseUrl, protocol, ...(apiKey ? { apiKey } : {}) });
    } catch (error) {
      throw new RequestError(422, error instanceof Error ? error.message : '无法读取模型列表。');
    }
  });
  post('/api/settings/mcp-tools', async input => {
    if (typeof input.id !== 'string' || typeof input.url !== 'string' || (input.token !== undefined && typeof input.token !== 'string'))
      throw new RequestError(400, 'MCP 地址或凭据无效。');
    const saved = (await loadSettings()).mcpServers.find(item => item.id === input.id && item.url === input.url);
    const token = input.token === undefined ? saved?.token : input.token;
    try { return await browseMcpTools({ id: input.id, url: input.url, allowedTools: [], ...(token ? { token } : {}) }); }
    catch { throw new RequestError(422, '无法读取 MCP 工具。请核对 Streamable HTTP 地址和访问令牌。'); }
  });
  put('/api/settings', input => saveLearnerSettings(db, input)
    .catch(error => { throw new RequestError(400, error instanceof Error ? error.message : '设置无效。'); }));
  get('/api/classrooms', (_p, url) => {
    if (url.searchParams.get('status') === 'active') return studio.classrooms.listActive();
    throw new RequestError(404, '这个入口不存在。');
  });
  post('/api/classrooms', input => studio.classrooms.start(input), 202);
  getOne('/api/classrooms/:ulid', id => studio.classrooms.get(classroomFactId(id)));
  getOne('/api/classrooms/:ulid/print', id => studio.classrooms.print(classroomFactId(id)));
  post('/api/classrooms/:ulid/(adjust|advance|skip|finish|archive)', (input, [id, op]) =>
    studio.classrooms.mutate(classroomFactId(id!), op as ClassroomOperation, input));
  const turnTail = (i: Record<string, unknown>) =>
    [endpointRequestId(i), i.mcpGrants, i.route, i.currentObject, i.allowBackgroundUnderstanding] as const;
  post('/api/sessions', i => studio.start(caseId(i.caseId), turnTail(i)[0], i.question, i.attachment,
    i.mcpGrants, i.route, i.currentObject, i.allowBackgroundUnderstanding), 202);
  postOne('/api/sessions/:ulid/artifact-actions', (id, input) => actOnArtifact(db, id, input));
  raw('GET', '/api/sessions/:ulid/events', (_req, res, [id], url) =>
    serveSessionEvents(db, id!, url.searchParams.get('watchMounts') === '1', res, recall.project, knownMountIds(url.searchParams)));
  get('/api/sessions/:ulid/recall/state', ([id], url) => recall.readState(id!, url.searchParams));
  post('/api/sessions/:ulid/recall/reveal', async (input, [id], _req, res) => {
    const { data, token } = await recall.reveal(id!, input);
    res.setHeader(recallDisplayToken, token);
    return data;
  });
  post('/api/sessions/:ulid/recall/display', (input, [id], req) => recall.display(id!, input, req.headers));
  postOne('/api/sessions/:ulid/recall/submit', (id, input) => recall.submit(id, input));
  get('/api/sessions/:ulid', ([id], url) => getSession(db, id!, recall.project, knownMountIds(url.searchParams)));
  postOne('/api/sessions/:ulid/answers', (id, i) => studio.answer(id, i.parentId, i.answer, ...turnTail(i)), 202);
  for (const pack of student.routePacks ?? []) pack(kit);
  return createLocalSpaHttpServer({
    port,
    allowedHostsEnv: process.env.MANGEKYO_ALLOWED_HOSTS,
    webDistRoot: root,
    spaPages: pages,
    spaPageRegex: appPageRegex,
    oauthCallbackPath: '/api/notion/oauth/callback',
    routes,
    makeError: requestError,
    customErrorResponse: error => error instanceof TextbookConflictError ? { status: 409, body: error.toJSON() } : undefined,
    isExpectedRequestError: error =>
      (isRequestError(error) ? { status: error.status, message: error.message, ...(error.responseCode && { responseCode: error.responseCode }) } : undefined) ??
      (error instanceof RecallRequestError ? { status: error.status, message: error.message } : undefined),
    async beforeRoutes(req, res, path, method) {
      return handleIntakeRequest(student.intake, req, res, path, method, student.capturePapers, student.workbook);
    },
  });
}
