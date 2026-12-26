import { once } from 'node:events';
import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { StudioRouteKit } from '../context.ts';
import { createStudioRouteKit, isRequestError, requestError } from '../endpoint-kit.ts';
import { createLocalSpaHttpServer } from '../http-kit.ts';

export const host = 'study.example.test';
export const origin = 'https://' + host;
export const token = 'fixture/session:test';
export const auth = { authorization: 'Bearer ' + token };
export const jsonType = { 'content-type': 'application/json' };
export const session = '/api/auth/session';
export const cookiePrefix = 'mangekyo_token' + '=';
export const protectedPath = '/api/private';
export const authRequired = { error: '需要有效访问令牌。', code: 'auth_required' };
export const localOnly = { error: '此入口仅供本机页面使用。' };
export const invalidToken = { error: '配对令牌不正确，请核对后重试。', code: 'auth_invalid_token' };
export const invalidBody = { error: '请求格式无效。', code: 'invalid_body' };

export type TestResponse = { status: number; headers: IncomingHttpHeaders; body: unknown };
export type Send = (
  method: string, path: string, headers?: OutgoingHttpHeaders, chunks?: readonly (string | Buffer)[],
) => Promise<TestResponse>;

export async function withHttp(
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
            const body = headers.accept === 'text/event-stream' ? raw : raw ? JSON.parse(raw) : undefined;
            resolve({ status: res.statusCode!, headers: res.headers, body });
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
