import { createConnection, createServer, type Server } from 'node:net';
import { promises as fs } from 'node:fs';
import { ReleaseError } from './manifest.ts';

export type UdsHandler = (request: Record<string, unknown>) => Promise<Record<string, unknown>>;
const MAX_LINE = 64 * 1024;

const reachable = (socket: string) => new Promise<boolean>(done => {
  const probe = createConnection(socket);
  probe.once('connect', () => { probe.destroy(); done(true); });
  probe.once('error', () => done(false));
});

/** Same-UID Unix socket (0600). One request per line; several requests may share a connection. */
export async function listenUds(socket: string, handler: UdsHandler): Promise<Server> {
  if (await reachable(socket)) throw new ReleaseError('daemon_running', '另一个更新协调器正在运行。');
  await fs.rm(socket, { force: true });
  const server = createServer(connection => {
    let buffer = '';
    connection.setEncoding('utf8');
    const reply = async (request: Record<string, unknown>) => {
      const response = await handler(request).catch(error => ({
        ok: false, code: error instanceof ReleaseError ? error.code : 'updater_internal',
        message: error instanceof Error ? error.message : String(error),
      }));
      connection.write(JSON.stringify(response) + '\n');
    };
    connection.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) {
        connection.write(JSON.stringify({ ok: false, code: 'invalid_request', message: '请求过大。' }) + '\n');
        connection.end();
        return;
      }
      let end = buffer.indexOf('\n');
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let request: Record<string, unknown>;
        try { request = JSON.parse(line) as Record<string, unknown>; void reply(request); }
        catch { connection.write(JSON.stringify({ ok: false, code: 'invalid_request', message: '无法解析的请求。' }) + '\n'); }
        end = buffer.indexOf('\n');
      }
    });
  });
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(socket, () => done()); });
  await fs.chmod(socket, 0o600);
  return server;
}
