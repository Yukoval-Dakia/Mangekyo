import type { DurableJobManager } from '../../kernel/src/host-api.ts';
import type { RoutePack } from '../host-core/context.ts';
import { RequestError, requestError, sendJson, submittedWatermark } from '../host-core/endpoint-kit.ts';
import { studioLearner } from '../host-core/identity.ts';
import type { openIqdb } from './iqdb.ts';
import type { openStudioNotion } from './notion.ts';
import type { openOrganizer } from './organizer.ts';
import type { openTextbook } from './textbook.ts';
import type { openRelationReview } from './workspace-relation.ts';

export interface KnowledgeRouteDeps {
  readonly iqdb: ReturnType<typeof openIqdb>;
  readonly notion: ReturnType<typeof openStudioNotion>;
  readonly textbook: ReturnType<typeof openTextbook>;
  readonly relationReview: ReturnType<typeof openRelationReview>;
  readonly organizer: ReturnType<typeof openOrganizer>;
  readonly jobs?: DurableJobManager;
  readonly maintenanceShelf?: (empty: boolean) => Promise<Record<string, unknown>>;
}

export function createKnowledgeRoutePack(deps: KnowledgeRouteDeps): RoutePack {
  const { iqdb, notion, textbook, relationReview, organizer, jobs, maintenanceShelf } = deps;
  const tb = (id: string) => ({ learner: studioLearner, id });
  const notionCookie = (value: string, age: number, secure: boolean) =>
    `notion_oauth=${value}; Path=/api/notion/oauth/callback; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
  const parseRev = (url: URL) => {
    const rev = url.searchParams.has('rev') ? Number(url.searchParams.get('rev')) : undefined;
    if (rev !== undefined && (!Number.isInteger(rev) || rev < 1 || rev > 2147483647)) throw new RequestError(400, '教材版本无效。');
    return rev;
  };

  return kit => {
    const { raw, get, post, offline, getOne, putOne, postOne } = kit;
    get('/api/iqdb/questions', () => iqdb.questions());
    post('/api/iqdb/author', input => (jobs ? jobs.runAndWait('iqdb_author', input) : iqdb.author(input)), 201);
    putOne('/api/iqdb/questions/:ulid/teaching', (id, input) => iqdb.setTeaching(id, input));
    offline('/api/iqdb/proposals', (input, wm) => iqdb.proposals(input, wm), 201);
    offline('/api/iqdb/papers', (input, wm) => iqdb.papers(input, wm), 201);

    get('/api/notion/settings', (_p, url) => notion.settings(url.host));
    post('/api/notion/oauth/config', async (input, _p, req) => notion.saveRestConfig(input, req.headers.host));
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
      res.writeHead(302, {
        Location: loc, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'Set-Cookie': notionCookie('', 0, !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(url.host)),
      }).end();
    });
    offline('/api/notion/selections/(grant|revoke|sync)', (input, _wm, [action]) => notion.mutate(action!, input));
    offline('/api/notion/sources/:ulid/(purpose|retract)', (input, _wm, [id, action]) => notion.mutate(action!, input, id!));
    raw('GET', '/api/notion/sources/:ulid', (_req, res, [id], url) => notion.read(id!, url.searchParams.get('view'), d => sendJson(res, 200, d)));
    offline('/api/notion/mcp/verify', input => notion.verifyPage(input));

    getOne('/api/workspace/relations/proposals/:ulid', id => relationReview.proposal(id));
    postOne('/api/workspace/relations/proposals/:ulid', (id, { decision }) => {
      if (decision === 'accept') return relationReview.accept(id);
      if (decision === 'reject') return relationReview.reject(id);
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
    get('/api/textbooks/:ulid', ([id], url) => textbook.get({ ...tb(id!), rev: parseRev(url) }));
    postOne('/api/textbooks/:ulid', (id, { requestId, clientEditSeq, expectedRev, edits }) =>
      textbook.revise({ ...tb(id), requestId, expectedRev, clientEditSeq, edits }));

    get('/api/today', (_p, url) => organizer.today(url.searchParams));
    get('/api/today/open', (_p, url) => organizer.open(url.searchParams));
    post('/api/today/(rules|goal)', async (input, [k], _req, res) => {
      const wm = input.deletionWatermark !== undefined ? submittedWatermark(input) : undefined;
      const result = await organizer[k === 'rules' ? 'rule' : 'goal'](input, wm);
      if (wm !== undefined) res.setHeader('X-Deletion-Watermark', wm);
      return result;
    });
    offline('/api/today/submit', (input, wm) => organizer.submit(input, wm));
    get('/api/organizer/index', async () => {
      const { tasks, notes } = await organizer.snapshot(false);
      return { tasks, notes: notes.map(({ id, title }) => ({ id, title })) };
    });
    get('/api/organizer', (_p, url) => organizer.snapshot(true, url.searchParams.get('visualNoteId')));
    post('/api/organizer/(tasks|notes)', (input, [k]) => organizer[k === 'tasks' ? 'task' : 'note'](input));
  };
}
