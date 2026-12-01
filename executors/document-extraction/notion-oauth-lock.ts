import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const vanished = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const ticketPattern = /^write\.lock\.([1-9]\d*)\.[a-f0-9-]+$/;

function processGone(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

function inspect(folder: string, name: string) {
  try {
    const path = join(folder, name);
    const owner = ticketPattern.exec(name)?.[1];
    const ticket = readFileSync(path, 'utf8');
    const stale = owner ? processGone(Number(owner)) : Date.now() - statSync(path).mtimeMs >= 120_000;
    if (stale) { unlinkSync(path); return undefined; }
    return { name, ticket: /^\d{1,30}$/.test(ticket) ? BigInt(ticket) : 0n };
  } catch (error) {
    if (vanished(error)) return undefined;
    throw error;
  }
}

function tickets(folder: string) {
  return readdirSync(folder).filter(name => name === 'write.lock' || ticketPattern.test(name))
    .flatMap(name => { const ticket = inspect(folder, name); return ticket ? [ticket] : []; });
}

export async function withNotionOAuthLock<T>(folder: string, timedOut: () => Error, run: () => Promise<T>) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const name = `write.lock.${process.pid}.${randomUUID()}`;
  const path = join(folder, name), draft = `${path}.next`;
  const deadline = Date.now() + 20_000;
  writeFileSync(path, '0', { flag: 'wx', mode: 0o600 });
  try {
    const number = 1n + tickets(folder).reduce((max, other) => other.ticket > max ? other.ticket : max, 0n);
    writeFileSync(draft, String(number), { flag: 'wx', mode: 0o600 });
    renameSync(draft, path);
    while (tickets(folder).some(other => other.name !== name && (other.ticket === 0n ||
      other.ticket < number || other.ticket === number && other.name < name))) {
      if (Date.now() >= deadline) throw timedOut();
      await delay(25);
    }
    return await run();
  } finally {
    for (const file of [draft, path]) {
      try { unlinkSync(file); } catch (error) { if (!vanished(error)) throw error; }
    }
  }
}
