import { once } from 'node:events';
import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { DurableJobFailure, LifecycleError } from '@mangekyo/kernel/host-api';
import { commandId, createCommandHandler, factId, type Json, type Revision } from '../../../../kernel/src/index.ts';
import { applyFactWrites } from '../../../../kernel/src/commands/writes.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { knowledgeNameId } from '@mangekyo/module-content/views/knowledge-entity';
import { createKnowledgeRoutePack, type KnowledgeRouteDeps } from '../../knowledge/routes.ts';
import type { StudioRouteKit } from '../context.ts';
import { createStudioRouteKit, isRequestError, requestError } from '../endpoint-kit.ts';
import { createLocalSpaHttpServer, resolveHttpBodyLimit } from '../http-kit.ts';
import { stableId, studioLearner, studioModule } from '../identity.ts';

const host = 'study.example.test';
const origin = 'https://' + host;
const token = 'fixture/session:test';
const auth = { authorization: 'Bearer ' + token };
const jsonType = { 'content-type': 'application/json' };
const session = '/api/auth/session';
const cookiePrefix = 'mangekyo_token' + '=';
const protectedPath = '/api/private';
const authRequired = { error: '需要有效访问令牌。', code: 'auth_required' };
const localOnly = { error: '此入口仅供本机页面使用。' };
const invalidToken = { error: '配对令牌不正确，请核对后重试。', code: 'auth_invalid_token' };
const invalidBody = { error: '请求格式无效。', code: 'invalid_body' };

type TestResponse = { status: number; headers: IncomingHttpHeaders; body: unknown };
type Send = (
  method: string, path: string, headers?: OutgoingHttpHeaders, chunks?: readonly (string | Buffer)[],
) => Promise<TestResponse>;

async function withHttp(
  run: (send: Send) => Promise<void>,
  mount: (kit: StudioRouteKit) => void,
  accessToken = token,
) {
  const kit = createStudioRouteKit([]);
  mount(kit);
  const server = createLocalSpaHttpServer({
    port: 0,
    accessToken,
    allowedHostsEnv: host,
    webDistRoot: fileURLToPath(new URL('./empty-web-fixture/', import.meta.url)),
    spaPages: new Set(),
    spaPageRegex: /^$/,
    oauthCallbackPaths: ['/api/oauth/callback'],
    routes: kit.routes,
    makeError: requestError,
    isExpectedRequestError: error => isRequestError(error) ? error : undefined,
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const send: Send = (method, path, headers = {}, chunks = []) => new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: address.port, path, method, agent: false, headers: { host, ...headers },
      }, res => {
        const parts: Buffer[] = [];
        res.on('data', (part: Buffer) => parts.push(part));
        res.once('error', reject);
        res.once('end', () => {
          const raw = Buffer.concat(parts).toString('utf8');
          try {
            resolve({ status: res.statusCode!, headers: res.headers, body: raw ? JSON.parse(raw) : undefined });
          } catch (error) {
            reject(error);
          }
        });
      });
      req.once('error', reject);
      for (const chunk of chunks) req.write(chunk);
      req.end();
    });
    await run(send);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

function expectHttp(response: TestResponse, status: number, body: unknown) {
  expect({ status: response.status, body: response.body }).toStrictEqual({ status, body });
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
}

describe('HTTP authentication and browser request guards', () => {
  it('pairs with the exact token, honors bearer precedence, and clears the secure browser session cookie', () => {
    const called = vi.fn(() => ({ private: true }));
    return withHttp(async send => {
      const encoded = encodeURIComponent(token);
      const cookie = 'mangekyo_token=' + encoded;
      expectHttp(await send('GET', session), 200, { authenticated: false, required: true });
      expectHttp(await send('GET', protectedPath), 401, authRequired);
      expectHttp(await send('GET', protectedPath, { cookie: 'decoy_' + cookie }), 401, authRequired);
      expectHttp(await send('GET', protectedPath, { cookie: cookie + 'x' }), 401, authRequired);
      expectHttp(await send('GET', protectedPath, { cookie, authorization: 'Bearer wrong' }), 401, authRequired);
      expect(called).not.toHaveBeenCalled();

      for (const candidate of [34, '', token + 'x', token.toUpperCase()]) {
        const denied = await send('POST', session, { ...jsonType, origin }, [JSON.stringify({ token: candidate })]);
        expectHttp(denied, 401, invalidToken);
        expect(denied.headers['set-cookie']).toBeUndefined();
      }
      const paired = await send('POST', session, { ...jsonType, origin }, [JSON.stringify({ token: '  ' + token + '  ' })]);
      expectHttp(paired, 200, { authenticated: true, required: true });
      expect(paired.headers['set-cookie']).toStrictEqual([cookie + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure']);
      expectHttp(await send('GET', session, { cookie: 'other=1; ' + cookie }), 200, { authenticated: true, required: true });
      expectHttp(await send('GET', protectedPath, { cookie }), 200, { private: true });
      expectHttp(await send('GET', protectedPath, { authorization: 'bEaReR ' + token }), 200, { private: true });
      expect(called).toHaveBeenCalledTimes(2);

      const cleared = await send('DELETE', session, { cookie, origin });
      expectHttp(cleared, 200, { authenticated: false, required: true });
      expect(cleared.headers['set-cookie']).toStrictEqual([
        'mangekyo_token=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure',
      ]);
      expectHttp(await send('GET', session, { cookie: 'mangekyo_token=' }), 200, { authenticated: false, required: true });
      expectHttp(await send('PUT', session, jsonType, ['{}']), 405, { error: '这个入口只接受指定操作。' });
    }, kit => kit.get(protectedPath, called));
  });

  it('keeps pairing optional in tokenless mode without issuing a cookie', () =>
    withHttp(async send => {
      expectHttp(await send('GET', session), 200, { authenticated: true, required: false });
      const response = await send('POST', session, jsonType, ['{}']);
      expectHttp(response, 200, { authenticated: true, required: false });
      expect(response.headers['set-cookie']).toBeUndefined();
      expectHttp(await send('POST', session, jsonType, ['null']), 400, invalidBody);
      const logout = await send('DELETE', session);
      expectHttp(logout, 200, { authenticated: false, required: false });
      expect(logout.headers['set-cookie']?.[0]).toContain('Max-Age=0');
      expectHttp(await send('GET', protectedPath), 200, { open: true });
    }, kit => kit.get(protectedPath, () => ({ open: true })), ''));

  it('rejects a mismatched host, untrusted origins and preflights, and cross-site fetch metadata before dispatch', async () => {
    const called = vi.fn(() => ({ private: true }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await withHttp(async send => {
        const denied = [
          await send('GET', protectedPath, { ...auth, host: host + '.invalid' }),
          await send('GET', protectedPath, { ...auth, origin: origin + '.invalid' }),
          await send('GET', protectedPath, { ...auth, origin: 'null' }),
          await send('GET', protectedPath, { ...auth, origin, 'sec-fetch-site': 'same-site' }),
          await send('OPTIONS', protectedPath, { origin: 'https://elsewhere.invalid', 'access-control-request-method': 'GET' }),
          await send('DELETE', session, { origin: 'https://elsewhere.invalid' }),
          await send('POST', session, { ...jsonType, origin: 'https://elsewhere.invalid' }, [JSON.stringify({ token })]),
        ];
        for (const response of denied) {
          expectHttp(response, 403, localOnly);
          expect(response.headers['access-control-allow-origin']).toBeUndefined();
          expect(response.headers['access-control-allow-credentials']).toBeUndefined();
          expect(response.headers['set-cookie']).toBeUndefined();
        }
        expect(called).not.toHaveBeenCalled();
        const accepted = await send('GET', protectedPath, { ...auth, origin, 'sec-fetch-site': 'same-origin' });
        expectHttp(accepted, 200, { private: true });
        expect(accepted.headers['access-control-allow-origin']).toBeUndefined();
        expect(accepted.headers['x-content-type-options']).toBe('nosniff');
        expect(accepted.headers['referrer-policy']).toBe('no-referrer');
        expect(called).toHaveBeenCalledTimes(1);
      }, kit => kit.get(protectedPath, called));
    } finally {
      warn.mockRestore();
    }
  });

  it('limits unauthenticated cross-site navigation to the registered OAuth callback', async () => {
    const callback = vi.fn(() => ({ arrived: true }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await withHttp(async send => {
        const navigate = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
        expectHttp(await send('GET', '/api/oauth/callback?state=fixture', navigate), 200, { arrived: true });
        expectHttp(await send('GET', '/api/oauth/callback/other'), 401, authRequired);
        expectHttp(await send('GET', '/api/oauth/callback', { ...navigate, 'sec-fetch-mode': 'cors' }), 403, localOnly);
        expectHttp(await send('GET', protectedPath, navigate), 403, localOnly);
        expect(callback).toHaveBeenCalledTimes(1);
      }, kit => kit.get('/api/oauth/callback', callback));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('body limits and client-safe errors', () => {
  it('requires a JSON object and rejects invalid or oversized bodies without invoking the route', () => {
    const handler = vi.fn(async (input: Record<string, unknown>) => input);
    const json = { ...auth, ...jsonType };
    return withHttp(async send => {
      for (const raw of ['[1]', 'null', 'true', '"string"', '{"value":', '{ }{ }', '']) {
        expectHttp(await send('POST', protectedPath, json, [raw]), 400, invalidBody);
      }
      expectHttp(await send('POST', protectedPath, { ...auth, 'content-type': 'text/plain' }, ['{}']), 415, {
        error: '暂不支持这种提交格式，请刷新后重试。',
      });
      const limit = 1024 * 1024;
      const exact = '{"note":"' + 'a'.repeat(limit - 14) + '界"}';
      expect(Buffer.byteLength(exact)).toBe(limit);
      const oversized = exact.replace('界', '界a');
      // A client waiting for the rejection without uploading must also get a response.
      expectHttp(await send('POST', protectedPath, { ...json, 'content-length': limit + 1 }), 413, {
        error: '请求内容过长。',
      });
      expectHttp(await send('POST', protectedPath, { ...json, 'content-length': limit + 1 }, [oversized]), 413, {
        error: '请求内容过长。',
      });
      expectHttp(await send('POST', protectedPath, { ...json, 'transfer-encoding': 'chunked' }, [
        oversized.slice(0, limit / 2), oversized.slice(limit / 2),
      ]), 413, { error: '请求内容过长。' });
      expect(handler).not.toHaveBeenCalled();

      const bytes = Buffer.from(exact);
      expectHttp(await send('POST', protectedPath, { ...auth, 'content-type': 'Application/JSON; charset=utf-8' }, [
        bytes.subarray(0, limit - 4), bytes.subarray(limit - 4),
      ]), 200, { note: 'a'.repeat(limit - 14) + '界' });
      expect(handler).toHaveBeenCalledTimes(1);
    }, kit => kit.post(protectedPath, handler));
  });

  it('applies the separate 4 KiB pairing cap before checking credentials', () =>
    withHttp(async send => {
      const initial = JSON.stringify({ token, padding: '' });
      const exact = JSON.stringify({ token, padding: 'a'.repeat(4096 - Buffer.byteLength(initial)) });
      expect(Buffer.byteLength(exact)).toBe(4096);
      expectHttp(await send('POST', session, jsonType, [exact]), 200, { authenticated: true, required: true });
      const denied = await send('POST', session, jsonType, [exact, ' ']);
      expectHttp(denied, 413, { error: '请求内容过长。' });
      expect(denied.headers['set-cookie']).toBeUndefined();
    }, () => {}));

  it('raises the upload limit only for memorize binary media and preserves larger caller limits', () => {
    const limit = 1024;
    const cap = 64 * 1024 * 1024;
    for (const [url, contentType, configured, expected] of [
      ['/api/memorize/upload?q=1', ' Application/ZIP ; charset=utf-8', limit, cap],
      ['/api/memorize/anything', 'application/x-zip-compressed', cap + 1, cap + 1],
      ['/api/memorize', 'application/zip', limit, limit],
      ['/api/not-memorize/upload', 'application/octet-stream', limit, limit],
      ['/api/memorize/upload', 'application/zip+json', limit, limit],
      ['/api/memorize/upload', 'application/json', limit, limit],
    ] as const) {
      expect(resolveHttpBodyLimit({ url, headers: { 'content-type': contentType } } as Parameters<typeof resolveHttpBodyLimit>[0],
        configured)).toBe(expected);
    }
  });

  it('sanitizes unexpected failures in both the wire response and the log while preserving known recovery fields', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withHttp(async send => {
        expectHttp(await send('GET', '/api/unexpected', auth), 500, { error: '这次操作没能完成，请稍后重试。' });
        expectHttp(await send('GET', '/api/expected', auth), 503, {
          error: '配置不可用', code: 'model_unavailable', next: 'settings',
        });
        expectHttp(await send('GET', '/api/stale', auth), 409, {
          error: '删除水位变化', code: 'deletion_watermark_stale',
        });
        expectHttp(await send('GET', '/api/durable', auth), 409, {
          error: '请重新打开来源', code: 'basis_stale', next: 'open', stage: 'read',
        });
        expect(log.mock.calls).toStrictEqual([['studio request failed', 'Error']]);
      }, kit => {
        kit.get('/api/unexpected', () => {
          throw Object.assign(new Error('/private/fixture.json with private model input'), { status: 418, responseCode: 'private' });
        });
        kit.get('/api/expected', () => {
          throw requestError(503, '配置不可用', 'model_unavailable');
        });
        kit.get('/api/stale', () => {
          throw new LifecycleError(409, '删除水位变化', 'deletion_watermark_stale');
        });
        kit.get('/api/durable', () => {
          throw new DurableJobFailure({ status: 409, message: '请重新打开来源', code: 'basis_stale', next: 'open', stage: 'read' });
        });
      });
    } finally {
      log.mockRestore();
    }
  });
});

describe('mounted proposal approval invariants', () => {
  it('requires an authenticated request, writes the stored draft once, and rechecks the source on approval', { timeout: 25_000 }, () =>
    withLearnerDatabase(studioLearner, async db => {
      const learner = studioLearner;
      const source = factId(stableId('adversarial-proposal-source'));
      const sourceBody = { title: 'Wave notes', text: 'Amplitude observations' };
      await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
        await tx.insert('facts', {
          learner_id: learner, id: source, type: 'content.material', current_rev: 1,
          purpose: ['storage', 'teaching'], created_tick: tick, changed_tick: tick,
        });
        await tx.insert('fact_revs', {
          learner_id: learner, fact_id: source, rev: 1, data: JSON.stringify(sourceBody), purpose: ['storage', 'teaching'],
          sticky: false, kind: 'value', author: 'learner', command_id: source, tick,
        });
      }));

      const type = 'content.createKnowledgeEntity';
      const handle = createCommandHandler(db, {
        modules: [await studioModule('content')], hooks: { onFactsChanged: async () => {} },
      });
      async function propose(name: string) {
        const id = factId(stableId('adversarial-proposal-target', name));
        const proposalId = commandId(stableId('adversarial-proposal-command', name));
        const input: Json = {
          id, entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
          purpose: 'storage',
          resolution: {
            decision: 'no-match', reason: 'New concept', candidates: [], sourceUses: [{ id: source, rev: 1, accessEpoch: '0' }],
          },
        };
        expect(await handle({ learner, id: proposalId, type, purpose: 'storage', actor: 'companion', input }))
          .toStrictEqual({ commandId: proposalId, state: 'proposed', wrote: [], proposals: [proposalId] });
        return { id, proposalId, name };
      }

      const prepared = await propose('amplitude');
      const toReject = await propose('wavelength');
      const stale = await propose('frequency');
      const path = (proposalId: string, action: 'accept' | 'reject' = 'accept') => '/api/proposals/' + proposalId + '/' + action;
      const json = { ...jsonType, ...auth };
      const proposals = () => db.query<{ command_id: string; state: string }>(
        'SELECT command_id, state FROM proposals WHERE learner_id=$1 ORDER BY command_id', [learner],
      ).then(result => Object.fromEntries(result.rows.map(row => [row.command_id, row.state])));
      const targets = [prepared.id, toReject.id, stale.id];
      const writes = () => db.query(
        'SELECT fact_id, rev, data->>\'title\' AS title, author FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[])',
        [learner, targets],
      ).then(result => result.rows);

      await withHttp(async send => {
        expectHttp(await send('POST', path(prepared.proposalId), jsonType, ['{}']), 401, authRequired);
        expectHttp(await send('POST', path(prepared.proposalId), json, ['[]']), 400, invalidBody);
        expectHttp(await send('POST', path('bad-id'), json, ['{}']), 400, {
          error: '提议标识无效。', code: 'invalid_request', field: 'proposalId',
        });
        expectHttp(await send('POST', path(stableId('unknown-proposal')), json, ['{}']), 404, {
          error: '找不到该提议。', code: 'proposal_not_found',
        });
        expect(await writes()).toStrictEqual([]);
        expect(await proposals()).toStrictEqual({
          [prepared.proposalId]: 'pending', [toReject.proposalId]: 'pending', [stale.proposalId]: 'pending',
        });

        const approvedBody = {
          status: 'confirmed', proposalId: prepared.proposalId, commandType: type,
          commandId: stableId('proposal-decision', 'accept', prepared.proposalId),
          wrote: [{ learner, id: prepared.id, rev: 1 }, { learner, id: await knowledgeNameId('concept', prepared.name), rev: 1 }],
        };
        expectHttp(await send('POST', path(prepared.proposalId), json, [JSON.stringify({
          id: toReject.id, entity: { canonicalName: 'Unrelated name' },
        })]), 200, approvedBody);
        expectHttp(await send('POST', path(prepared.proposalId), json, ['{}']), 200, approvedBody);
        expectHttp(await send('POST', path(prepared.proposalId, 'reject'), json, ['{}']), 409, {
          error: '提议已被处理。', code: 'proposal_decided',
        });
        expectHttp(await send('POST', path(toReject.proposalId, 'reject'), json, ['{}']), 200, {
          status: 'rejected', proposalId: toReject.proposalId, commandType: type,
          commandId: stableId('proposal-decision', 'reject', toReject.proposalId), wrote: [],
        });
        expectHttp(await send('POST', path(toReject.proposalId), json, ['{}']), 409, {
          error: '提议已被处理。', code: 'proposal_decided',
        });

        await db.tx({ learner }, tx => tx.withLearnerWrite(tick => applyFactWrites(tx, tick, [{
          kind: 'restore', id: source, expectedRev: 1 as Revision, data: sourceBody, purpose: ['teaching'], sticky: false,
        }], {
          actor: 'learner', purpose: 'storage', commandId: commandId(stableId('adversarial-revoke-storage')),
        }, type => ({ type, schema: { parse: (value: unknown) => value } }))));
        expectHttp(await send('POST', path(stale.proposalId), json, ['{}']), 409, {
          error: '提议目标或依据已不可用。', code: 'proposal_unavailable',
        });
        expect(await writes()).toStrictEqual([{ fact_id: prepared.id, rev: 1, title: prepared.name, author: 'learner' }]);
        expect(await proposals()).toStrictEqual({
          [prepared.proposalId]: 'confirmed', [toReject.proposalId]: 'rejected', [stale.proposalId]: 'pending',
        });
        const staleDecision = stableId('proposal-decision', 'accept', stale.proposalId);
        expect((await db.query('SELECT id FROM commands WHERE learner_id=$1 AND id=$2', [learner, staleDecision])).rows)
          .toStrictEqual([]);
      }, createKnowledgeRoutePack({
        db, iqdb: {}, textbook: {}, relationReview: {}, organizer: {},
      } as KnowledgeRouteDeps));
    }, { postgres: false }));
});
