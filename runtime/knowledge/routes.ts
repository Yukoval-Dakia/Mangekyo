import type { Db, DurableJobManager } from '../../kernel/src/host-api.ts';
import type { PacketTriageInput } from '../../modules/content/packet-triage.ts';
import type { RoutePack } from '../host-core/context.ts';
import { RequestError, sendJson, submittedWatermark } from '../host-core/endpoint-kit.ts';
import { studioLearner } from '../host-core/identity.ts';
import { listErasureRequests } from '../host-core/intake-lifecycle.ts';
import { createBusSurfaceRoutePack } from './bus-surface.ts';
import type { openIqdb } from './iqdb.ts';
import { previewLearnerContext } from './learner-context.ts';
import type { openOrganizer } from './organizer.ts';
import { openPacketTriageService } from './packet-triage.ts';
import { readQuestionImage, readWorkbookQuestionImage } from './question-image.ts';
import { createStrategicAlignmentRoutePack, openStrategicAlignment } from './strategic-alignment.ts';
import { createStudioCritiqueRoutePack } from './studio-critique-routes.ts';
import type { openTextbook } from './textbook.ts';
import { createTtsRoutePack } from './tts-route.ts';
import type { openRelationReview } from './workspace-relation.ts';

export interface KnowledgeRouteDeps {
  readonly db?: Db; readonly iqdb: ReturnType<typeof openIqdb>; readonly textbook: ReturnType<typeof openTextbook>;
  readonly relationReview: ReturnType<typeof openRelationReview>; readonly organizer: ReturnType<typeof openOrganizer>;
  readonly packetTriage?: ReturnType<typeof openPacketTriageService>; readonly jobs?: DurableJobManager;
  readonly maintenanceShelf?: (empty: boolean) => Promise<Record<string, unknown>>;
}

const optWatermark = (input: Record<string, unknown>) => (input.deletionWatermark !== undefined ? submittedWatermark(input) : undefined);
const parseRev = (url: URL) => {
  if (!url.searchParams.has('rev')) return undefined;
  const rev = Number(url.searchParams.get('rev'));
  if (!Number.isInteger(rev) || rev < 1 || rev > 2147483647) throw new RequestError(400, '教材版本无效。');
  return rev;
};

export function createKnowledgeRoutePack(deps: KnowledgeRouteDeps): RoutePack {
  const { iqdb, textbook, relationReview, organizer, jobs, maintenanceShelf } = deps;
  const packetTriage = deps.packetTriage ?? openPacketTriageService(deps.db ? { db: deps.db } : {});
  const tb = (id: string) => ({ learner: studioLearner, id });
  const requireTriage = <T>(value: T | null) => {
    if (!value) throw new RequestError(404, '未找到大包划题记录。');
    return value;
  };

  return kit => {
    const { get, post, offline, getOne, putOne, postOne } = kit;
    createTtsRoutePack()(kit);

    get('/api/iqdb/questions', () => iqdb.questions());
    post('/api/iqdb/author', input => (jobs ? jobs.runAndWait('iqdb_author', input) : iqdb.author(input)), 201);
    putOne('/api/iqdb/questions/:ulid/teaching', (id, input) => iqdb.setTeaching(id, input));
    offline('/api/iqdb/proposals', (input, wm) => iqdb.proposals(input, wm), 201);
    offline('/api/iqdb/papers', (input, wm) => iqdb.papers(input, wm), 201);

    getOne('/api/workspace/relations/proposals/:ulid', id => relationReview.proposal(id));
    postOne('/api/workspace/relations/proposals/:ulid', (id, { decision }) => {
      if (decision === 'accept' || decision === 'reject') return relationReview[decision](id);
      throw new RequestError(400, '请选择采纳或拒绝此提议。');
    });
    postOne('/api/workspace/relations/:ulid/undo', (id, input) => relationReview.undo(id, input));

    get('/api/textbooks', async (_p, url) => {
      const detailed = url.searchParams.has('shelf');
      const shelf = await textbook.list({ learner: studioLearner, shelf: detailed });
      return detailed ? { ...shelf, ...(await maintenanceShelf?.(shelf.pages.length === 0)) } : shelf;
    });
    post('/api/textbooks/generate', input => (jobs ? jobs.runAndWait('textbook_generate', input) : textbook.generate({ ...input, learner: studioLearner })), 201);
    post('/api/textbooks', ({ requestId, clientEditSeq, page }) => textbook.create({ learner: studioLearner, requestId, clientEditSeq, page }), 201);
    offline('/api/textbooks/:ulid/pulse/questions', (input, _wm, [id]) => textbook.claim(tb(id!), input));
    getOne('/api/textbooks/:ulid/proposals', id => textbook.proposals(tb(id)));
    get('/api/textbooks/:ulid/proposals/:ulid', ([id, proposalId]) => textbook.proposal(tb(id!), proposalId!));
    post('/api/textbooks/:ulid/proposals/:ulid', ({ blockIds }, [id, proposalId]) => textbook.proposal(tb(id!), proposalId!, { blockIds }));
    postOne('/api/textbooks/:ulid/undo', (id, { undo_token }) => textbook.undo(tb(id), undo_token));
    get('/api/textbooks/:ulid/minefield', ([id], url) => textbook.minefield({ ...tb(id!), rev: parseRev(url) }));
    get('/api/textbooks/:ulid', ([id], url) => textbook.get({ ...tb(id!), rev: parseRev(url), ...(url.searchParams.get('expandAll') === '1' ? { expandAll: true } : {}) }));
    postOne('/api/textbooks/:ulid', (id, { requestId, clientEditSeq, expectedRev, edits }) => textbook.revise({ ...tb(id), requestId, expectedRev, clientEditSeq, edits }));

    get('/api/today', (_p, url) => organizer.today(url.searchParams));
    get('/api/today/exam-taper', async (_p, url) => {
      const { policy, anxious } = await organizer.examTaper(url.searchParams);
      if (!policy) return { taper: null, anxious };
      if (policy.stage === 'exam_day') return { taper: { stage: policy.stage, date: policy.date, title: policy.title ?? null, stableTopics: [], pocketTopics: [], reviews: [] }, anxious };
      const { examTaper, items, protectedItems } = await organizer.today(url.searchParams);
      return {
        taper: examTaper ? { ...examTaper, reviews: [...protectedItems, ...items.map(i => i.candidate)].flatMap(c => (c.open && c.state !== 'completed' ? [{ title: c.title, open: c.open }] : [])) } : null,
        anxious,
      };
    });
    get('/api/today/open', (_p, url) => organizer.open(url.searchParams));
    post('/api/today/(rules|goal)', async (input, [k], _req, res) => {
      const wm = optWatermark(input);
      const result = await organizer[k === 'rules' ? 'rule' : 'goal'](input, wm);
      if (wm !== undefined) res.setHeader('X-Deletion-Watermark', wm);
      return result;
    });
    offline('/api/today/submit', (input, wm) => organizer.submit(input, wm));
    kit.raw('GET', '/api/today/pocket-cheatsheet', async (_req, res, _p, url) => {
      const result = await organizer.pocketCheatsheet(url.searchParams);
      if (result.html !== undefined) res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(result.html);
      else sendJson(res, 200, result.data);
    });
    get('/api/today/commute-audio', (_p, url) => organizer.commuteAudio(url.searchParams));
    post('/api/today/homework-triage', input => organizer.homeworkTriage(input, optWatermark(input)));
    post('/api/today/storm', input => organizer.storm(input, optWatermark(input)));
    get('/api/organizer/index', async () => {
      const { tasks, notes } = await organizer.snapshot(false);
      return { tasks, notes: notes.map(({ id, title }) => ({ id, title })) };
    });
    get('/api/organizer', (_p, url) => organizer.snapshot(true, url.searchParams.get('visualNoteId')));
    post('/api/organizer/(tasks|notes)', (input, [k]) => organizer[k === 'tasks' ? 'task' : 'note'](input));

    post('/api/materials/packet-triage', input => packetTriage.triagePacket(input as unknown as PacketTriageInput), 201);
    getOne('/api/materials/packet-triage/:ulid', async id => requireTriage(await packetTriage.getPacketTriage(id)));
    postOne('/api/materials/packet-triage/:ulid/restore', async (id, input) =>
      requireTriage(await packetTriage.restorePacketItem(id, { itemId: String(input.itemId ?? ''), decision: input.decision === 'skip' ? 'skip' : 'keep' })));

    if (!deps.db) return;
    const db = deps.db;
    createStrategicAlignmentRoutePack(openStrategicAlignment(db))(kit);
    createStudioCritiqueRoutePack({ db })(kit);
    createBusSurfaceRoutePack(db)(kit);
    get('/api/me/context-preview', (_p, { searchParams: sp }) => {
      const p = sp.get('privacyProfile');
      const query = sp.get('query') ?? undefined;
      return previewLearnerContext(db, sp.get('surface'), { privacyProfile: p === 'turn_only' || p === 'ephemeral_24h' ? p : 'standard', ...(query ? { query } : {}) });
    });
    get('/api/erasure/requests', () => listErasureRequests(db));
    kit.raw('GET', '/api/iqdb/questions/:ulid/image', async (_req, res, [id], url) => {
      const [rev, blockId, itemId] = [parseRev(url), url.searchParams.get('blockId'), url.searchParams.get('itemId')];
      if (!id || !rev || Boolean(blockId) === Boolean(itemId)) throw new RequestError(400, '题图需要固定版本与题位或块标识。');
      const send = (png: Buffer) => res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).end(png);
      if (!(await (itemId ? readWorkbookQuestionImage(db, id, rev, itemId, send) : readQuestionImage(db, id, rev, blockId ?? '', send)).catch(() => undefined))) {
        throw new RequestError(404, '题图暂不可读。');
      }
    });
  };
}
