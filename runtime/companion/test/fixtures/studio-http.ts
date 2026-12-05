import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { serve } from '../../http.ts';
import { handleIntakeRequest } from '../../../host-core/intake.ts';
import { openLibrary } from '../../../classroom-workbook/library.ts';
import { openPractice } from '../../../classroom-workbook/practice.ts';
import { loadStudioTestModule, loadStudioTestModules } from '../modules.ts';

export async function startMockServer(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    await handler(req, res, Buffer.concat(chunks).toString('utf8'));
  });
  const port = await listenLoopback(server);
  return { port, origin: `http://127.0.0.1:${port}`, server, close: () => closeServer(server) };
}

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
  const libraryHost = library ?? openLibrary(db, ...await loadStudioTestModules('capture', 'content', 'plan', 'learner'));
  const practiceHost = practice ?? openPractice(db, await loadStudioTestModule('activity'));
  const server = serve(db, (sessions ?? {}) as StudioArgs[1], libraryHost, practiceHost, student as StudioArgs[4], port);
  await listenLoopback(server, port);
  const origin = `http://127.0.0.1:${port}`;
  return { origin, close: () => closeServer(server) };
}

export const jsonBody = (input: unknown) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
export function studioJsonApi<Body>(origin: string, { strict = false } = {}) {
  return async (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const request = payload === undefined ? { method, headers } :
      { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) };
    const response = await fetch(origin + path, request);
    return {
      status: response.status,
      watermark: response.headers.get('x-deletion-watermark'),
      body: await (strict ? response.json() : response.json().catch(() => null)) as Body,
    };
  };
}

export const intakePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC', 'base64');

export function uploadForm(fields: Record<string, string | null | undefined>, files: readonly {
  field?: string; filename: string; content: string | Uint8Array<ArrayBuffer>; mediaType: string;
}[]) {
  const form = new FormData();
  for (const [field, value] of Object.entries(fields)) if (value != null) form.set(field, value);
  for (const { field = 'file', filename, content, mediaType } of files) {
    form.append(field, new Blob([content], { type: mediaType }), filename);
  }
  return form;
}
