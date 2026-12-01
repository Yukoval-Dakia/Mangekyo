import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completeNotionOAuthCallback, startNotionOAuth } from './notion-oauth.ts';

export async function mockNotion(page: (id: string) => unknown = () => null, separateIssuer = false) {
  const state = { refreshes: 0, exchanges: 0, calls: 0, reject: false, revoked: false, truncated: false,
    legacy: false, registration: 0, omitExpiry: false, omitRefresh: false, error: '' };
  const folder = await mkdtemp(join(tmpdir(), 'mangekyo-notion-fixture-'));
  let origin = '', authOrigin = '', issuer = '', challenge = '', redirect = '';
  const handler: RequestListener = async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    const form = new URLSearchParams(raw);
    const send = (body: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)); };
    switch (req.url) {
      case '/meta': return send({ resource: `${origin}/mcp`, authorization_servers: [issuer] });
      case '/.well-known/oauth-authorization-server/tenant':
      case '/.well-known/oauth-authorization-server': return send({
        issuer, authorization_endpoint: `${authOrigin}/authorize`, token_endpoint: `${authOrigin}/token`,
        registration_endpoint: `${authOrigin}/register`, revocation_endpoint: `${authOrigin}/revoke`,
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true,
      });
      case '/register': state.registration++; return send({ client_id: 'fixture-client' }, 201);
      case '/revoke': state.revoked = form.has('token'); return send({});
      case '/token': {
        const refresh = form.get('grant_type') === 'refresh_token';
        if (refresh) state.refreshes++; else state.exchanges++;
        const bound = form.get('resource') === `${origin}/mcp` && form.get('client_id') === 'fixture-client';
        const pkce = form.get('redirect_uri') === redirect && form.get('code') === 'one-time' &&
          createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === challenge;
        const refreshOk = !state.reject && form.get('refresh_token') === `fixture-refresh-${state.refreshes - 1}`;
        if (!bound || (refresh ? !refreshOk : !pkce)) return send({ error: 'invalid_grant' }, 400);
        return send({ token_type: 'Bearer', access_token: `fixture-access-${state.refreshes}`,
          ...(state.omitRefresh ? {} : { refresh_token: `fixture-refresh-${state.refreshes}` }),
          ...(state.omitExpiry ? {} : { expires_in: 3600 }), workspace_name: 'Study Vault', workspace_id: 'workspace-1' });
      }
      case '/mcp': {
        if (!req.headers.authorization) {
          res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/meta"` }).end();
          return;
        }
        if (req.method === 'DELETE') { res.writeHead(204).end(); return; }
        const rpc = JSON.parse(raw);
        const version = req.headers['mcp-protocol-version'];
        if (state.legacy && version === '2026-07-28') return send({ jsonrpc: '2.0', id: rpc.id,
          error: { code: -32022, data: { supported: ['2025-06-18'] } } }, 400);
        if (state.legacy && rpc.method === 'initialize') {
          res.setHeader('Mcp-Session-Id', 'fixture-session');
          return send({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', capabilities: {} } });
        }
        if (state.legacy ? version !== '2025-06-18' || req.headers['mcp-session-id'] !== 'fixture-session' :
          version !== '2026-07-28' || req.headers['mcp-method'] !== 'tools/call' || req.headers['mcp-name'] !== 'notion-fetch') return send({}, 400);
        if (rpc.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
        if (rpc.params.name !== 'notion-fetch') return send({}, 400);
        state.calls++;
        const result = page(rpc.params.arguments.id);
        if (state.error) return send({ jsonrpc: '2.0', id: rpc.id, result: { isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: { code: state.error } }) }] } });
        const payload = result && typeof result === 'object' && state.truncated ? { ...result, unknown_block_ids: [rpc.params.arguments.id], truncated: true } : result;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${JSON.stringify({
          jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
        })}\n\n`);
        return;
      }
      default: return send({}, 404);
    }
  };
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  origin = `http://127.0.0.1:${address.port}`;
  const auth = separateIssuer ? createServer(handler) : server;
  if (separateIssuer) { auth.listen(0, '127.0.0.1'); await once(auth, 'listening'); }
  const authAddress = auth.address();
  if (!authAddress || typeof authAddress === 'string') throw new Error('Missing OAuth fixture address');
  authOrigin = `http://127.0.0.1:${authAddress.port}`;
  issuer = `${authOrigin}${separateIssuer ? '/tenant' : ''}`;
  const previous = [process.env.MANGEKYO_NOTION_MCP_TEST_ORIGIN, process.env.MANGEKYO_NOTION_TEST_DIR];
  Object.assign(process.env, { MANGEKYO_NOTION_MCP_TEST_ORIGIN: `${origin}/mcp`, MANGEKYO_NOTION_TEST_DIR: folder });
  return { state, folder, endpoint: `${origin}/mcp`, async begin() {
    const host = `127.0.0.1:${address.port}`;
    const start = await startNotionOAuth(host, 'browser-fixture');
    const params = new URL(start.authorizeUrl).searchParams;
    challenge = params.get('code_challenge') ?? '';
    redirect = start.redirectUri;
    return { params, finish: (binder = 'browser-fixture', responseIssuer = issuer) => completeNotionOAuthCallback(new URLSearchParams({
      state: params.get('state') ?? '', code: 'one-time', iss: responseIssuer,
    }), binder, host, async () => {}) };
  }, async close() {
    const keys = ['MANGEKYO_NOTION_MCP_TEST_ORIGIN', 'MANGEKYO_NOTION_TEST_DIR'];
    keys.forEach((key, index) => { const value = previous[index]; if (value === undefined) delete process.env[key]; else process.env[key] = value; });
    await server[Symbol.asyncDispose]();
    if (auth !== server) await auth[Symbol.asyncDispose]();
    await rm(folder, { recursive: true, force: true });
  } };
}
