import { createServer, type Server } from 'node:http';
import { serve } from '../../http.ts';
import { handleIntakeRequest } from '../../intake.ts';

export function listenLoopback(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject).listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') reject(new Error('Missing listening address'));
      else resolve(address.port);
    });
  });
}

export const closeServer = (server: Server) => new Promise<void>((resolve, reject) =>
  server.close(error => error ? reject(error) : resolve()));

export async function freePort() {
  const probe = createServer();
  const port = await listenLoopback(probe);
  await closeServer(probe);
  return port;
}

export function testIntakeServer(
  intake: () => Parameters<typeof handleIntakeRequest>[0], workbook?: Parameters<typeof handleIntakeRequest>[6],
) {
  return createServer((req, res) => void handleIntakeRequest(
    intake(), req, res, new URL(req.url!, 'http://127.0.0.1').pathname, req.method, undefined, workbook,
  ));
}

type StudioArgs = Parameters<typeof serve>;
export async function startStudioHttp(db: StudioArgs[0], student: Partial<StudioArgs[4]>, {
  sessions, library, practice,
}: { sessions?: Partial<StudioArgs[1]>; library?: StudioArgs[2]; practice?: StudioArgs[3] } = {}) {
  const port = await freePort();
  const server = serve(db, (sessions ?? {}) as StudioArgs[1], library ?? {} as never, practice ?? {} as never, student as StudioArgs[4], port);
  await listenLoopback(server, port);
  const origin = `http://127.0.0.1:${port}`;
  return { origin, close: () => closeServer(server) };
}

export const jsonBody = (input: unknown) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });

export function studioJsonApi<Body>(origin: string) {
  return async (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const request = payload === undefined ? { method, headers } :
      { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) };
    const response = await fetch(origin + path, request);
    return {
      status: response.status,
      watermark: response.headers.get('x-deletion-watermark'),
      body: await response.json().catch(() => null) as Body,
    };
  };
}
