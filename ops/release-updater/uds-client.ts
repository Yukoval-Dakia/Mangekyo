import { createConnection } from 'node:net';

export type UdsResponse = ({ ok: true } & Record<string, unknown>) | { ok: false; code: string; message: string };

export function udsRequest(socket: string, payload: unknown, timeoutMs = 8000): Promise<UdsResponse> {
  return new Promise(resolve => {
    const socket_ = createConnection(socket);
    let buffer = '';
    let settled = false;
    const finish = (response: UdsResponse) => {
      if (settled) return;
      settled = true;
      socket_.destroy();
      resolve(response);
    };
    const timer = setTimeout(() => finish({ ok: false, code: 'updater_timeout', message: '本机更新协调器未及时回应。' }), timeoutMs);
    socket_.on('connect', () => socket_.write(JSON.stringify(payload) + '\n'));
    socket_.on('data', chunk => {
      buffer += chunk.toString();
      const line = buffer.indexOf('\n');
      if (line < 0) return;
      clearTimeout(timer);
      try { finish(JSON.parse(buffer.slice(0, line)) as UdsResponse); }
      catch { finish({ ok: false, code: 'updater_protocol', message: '本机更新协调器返回了无法解析的结果。' }); }
    });
    socket_.on('error', error => {
      clearTimeout(timer);
      const code = (error as NodeJS.ErrnoException).code;
      finish({ ok: false, code: 'updater_unavailable', message: code === 'ECONNREFUSED' || code === 'ENOENT' ? '本机更新协调器未运行。' : `本机更新协调器连接失败（${code}）。` });
    });
    socket_.on('close', () => { clearTimeout(timer); finish({ ok: false, code: 'updater_unavailable', message: '本机更新协调器连接已关闭。' }); });
  });
}
