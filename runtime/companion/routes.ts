import type { Db } from '../../kernel/src/host-api.ts';
import { endpointRequestId, RequestError, sendJson, type RoutePack } from '../host-core/endpoint-kit.ts';
import { ulidExact } from '../host-core/identity.ts';
import type { openMemoryManagement } from './memory-management.ts';
import { openMemoryNetwork } from './memory-network.ts';
import type { openMemory } from './memory.ts';
import { recallDisplayToken, type RecallHttp } from './recall.ts';
import { caseId, cases, getSession, recentConversations, type openStudio } from './sessions.ts';
import { serveSessionEvents } from './stream.ts';
import type { openWorkspaceAccess } from './workspace-access.ts';

function knownMountIds(query: URLSearchParams) {
  const ids = query.getAll('knownMountIds');
  if (ids.length > 64 || ids.some(id => !ulidExact.test(id))) throw new RequestError(400, '作品已见标识无效或过多。');
  return new Set(ids);
}

export type CompanionRouteDeps = {
  readonly db: Db;
  readonly studio: Awaited<ReturnType<typeof openStudio>>;
  readonly workspace: ReturnType<typeof openWorkspaceAccess>;
  readonly memory: ReturnType<typeof openMemory>;
  readonly memoryManagement: ReturnType<typeof openMemoryManagement>;
  readonly recall: RecallHttp;
};

export function createCompanionRoutePack(deps: CompanionRouteDeps): RoutePack {
  const { db, studio, workspace, memory, memoryManagement, recall } = deps;
  return kit => {
    const { raw, get, post, getOne, putOne, postOne } = kit;

    get('/api/workspace/access', (_p, url) => workspace.list(url.searchParams));
    getOne('/api/workspace/records/:ulid/flow', id => workspace.flow(id));
    get('/api/workspace/access/providers', () => workspace.providers());
    get('/api/workspace/access/records/:ulid', ([id], url) => workspace.record(id!, url.searchParams));
    putOne('/api/workspace/access/records/:ulid', (id, input) => workspace.setTeaching(id, input));
    postOne('/api/workspace/observations/:ulid/undo', (id, input) => workspace.undoObservation(id, input));
    putOne('/api/workspace/access/providers/:slug', (id, input) => workspace.setProvider(id, input));

    get('/api/memory/claims', (_p, url) => memoryManagement.list(url.searchParams.get('before')));
    postOne('/api/memory/claims/sources/:ulid/revoke', (id, input) => memoryManagement.revokeSource(id, input));
    postOne('/api/memory/claims/:ulid', (id, input) => memoryManagement.manage(id, input));
    postOne('/api/memory/claims/:ulid/undo', (id, input) => memoryManagement.undo(id, input));

    const memoryNetwork = openMemoryNetwork(db);
    post('/api/memory/preferences', input => memoryNetwork.mutatePreference('declare', input));
    postOne('/api/memory/preferences/:ulid', (id, input) => memoryNetwork.mutatePreference(
      input.action === 'retract' ? 'retract' : input.action === 'purposes' ? 'purposes' : 'revise',
      { ...input, id },
    ));
    get('/api/memory', () => memory.read());
    post('/api/memory', input => memory.save(input));
    get('/api/cases', () => ({ cases }));
    get('/api/conversations', () => recentConversations(db));

    const turnTail = (i: Record<string, unknown>) =>
      [endpointRequestId(i), i.mcpGrants, i.route, i.currentObject, i.allowBackgroundUnderstanding] as const;
    post('/api/sessions', i => studio.start(
      caseId(i.caseId), turnTail(i)[0], i.question, i.attachment,
      i.mcpGrants, i.route, i.currentObject, i.allowBackgroundUnderstanding,
    ), 202);
    raw('GET', '/api/sessions/:ulid/events', (_req, res, [id], url) =>
      serveSessionEvents(
        db, id!, url.searchParams.get('watchMounts') === '1', res, recall.project, knownMountIds(url.searchParams),
        { includeMounts: url.searchParams.get('includeMounts') === '1' },
      ));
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
    raw('POST', '/api/sessions/:ulid/cancel', async (_req, res, [id]) => sendJson(res, 200, await studio.cancel(id!)));
  };
}
