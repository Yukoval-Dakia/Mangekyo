import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { fetchVersion } from './manifest.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
type Reply = { version?: Record<string, unknown>; health?: { status: number; body?: unknown } };
async function probe(reply: Reply, headers: Record<string, string> = {}) {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/system/version') {
      response.end(JSON.stringify(reply.version ?? { releaseId: '0.18.0+0123456', commitSha: SHA, version: '0.18.0', schemaVersion: 9 }));
      return;
    }
    if (request.url === '/api/system/health') {
      const health = reply.health ?? { status: 200, body: { ok: true, schema: { applied: 12 } } };
      response.statusCode = health.status;
      response.end(health.body === undefined ? '' : JSON.stringify(health.body));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  try {
    return await fetchVersion((server.address() as { port: number }).port, 1000);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
  }
}

it('reads schema and health from the single health contract, with legacy and failing states kept distinct', async () => {
  await expect(probe({})).resolves.toMatchObject({ releaseId: '0.18.0+0123456', health: 'ok', schemaVersion: 12 });
  await expect(probe({ health: { status: 503, body: { ok: false, schema: { applied: 11 }, reason: { code: 'schema_incompatible', message: 'behind' } } } }))
    .resolves.toMatchObject({ health: 'failing', healthCode: 'schema_incompatible', schemaVersion: 11 });
  // A build that predates /api/system/health is still identified and reports its legacy schema field.
  await expect(probe({ health: { status: 404 } })).resolves.toMatchObject({ health: 'legacy', schemaVersion: 9 });
});

it('presents the local access token to probes so token-protected deployments stay observable', async () => {
  const previous = process.env.MANGEKYO_ACCESS_TOKEN;
  process.env.MANGEKYO_ACCESS_TOKEN = 'probe-token';
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization ?? '');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url === '/api/system/version'
      ? { releaseId: '0.18.0+0123456', commitSha: SHA, version: '0.18.0' }
      : { ok: true, schema: { applied: 12 } }));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  try {
    const version = await fetchVersion((server.address() as { port: number }).port, 1000);
    expect(version).toMatchObject({ health: 'ok', schemaVersion: 12 });
    expect(seen).toEqual(['Bearer probe-token', 'Bearer probe-token']);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
    if (previous === undefined) delete process.env.MANGEKYO_ACCESS_TOKEN;
    else process.env.MANGEKYO_ACCESS_TOKEN = previous;
  }
});
