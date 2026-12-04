import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const VAULT_VERSION = 0x01;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEADER_BYTES = 1 + IV_BYTES + TAG_BYTES;
const ticketPattern = /^write\.lock\.([1-9]\d*)\.[a-f0-9-]+$/;

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
const isExists = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'EEXIST';

function processGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

function inspectTicket(folder: string, name: string, staleMs: number) {
  try {
    const filePath = join(folder, name);
    const owner = ticketPattern.exec(name)?.[1];
    const ticket = readFileSync(filePath, 'utf8');
    const stale = owner ? processGone(Number(owner)) : Date.now() - statSync(filePath).mtimeMs >= staleMs;
    if (stale) { unlinkSync(filePath); return undefined; }
    return { name, ticket: /^\d{1,30}$/.test(ticket) ? BigInt(ticket) : 0n };
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function listTickets(folder: string, staleMs: number) {
  return readdirSync(folder)
    .filter(name => name === 'write.lock' || ticketPattern.test(name))
    .flatMap(name => { const t = inspectTicket(folder, name, staleMs); return t ? [t] : []; });
}

export async function withVaultLock<T>(
  folder: string,
  timedOut: () => Error,
  run: () => Promise<T>,
  options: { readonly timeoutMs?: number; readonly staleMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const staleMs = options.staleMs ?? 120_000;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const name = `write.lock.${process.pid}.${randomUUID()}`;
  const lockPath = join(folder, name);
  const draft = `${lockPath}.next`;
  const deadline = Date.now() + timeoutMs;
  writeFileSync(lockPath, '0', { flag: 'wx', mode: 0o600 });
  try {
    const number = 1n + listTickets(folder, staleMs).reduce((max, o) => o.ticket > max ? o.ticket : max, 0n);
    writeFileSync(draft, String(number), { flag: 'wx', mode: 0o600 });
    renameSync(draft, lockPath);
    while (listTickets(folder, staleMs).some(o => o.name !== name && (o.ticket === 0n || o.ticket < number || (o.ticket === number && o.name < name)))) {
      if (Date.now() >= deadline) throw timedOut();
      await delay(25);
    }
    return await run();
  } finally {
    for (const file of [draft, lockPath]) {
      try { unlinkSync(file); } catch (error) { if (!isMissing(error)) throw error; }
    }
  }
}

function safeNamespace(namespace: string): string {
  const cleaned = namespace.trim();
  if (!cleaned || cleaned.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(cleaned)) {
    throw new Error(`Invalid vault namespace: ${namespace}`);
  }
  return cleaned.replaceAll(':', '__');
}

function parseEnvMasterKey(raw: string | undefined): Buffer | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim();
  const decoded = /^[0-9a-f]{64}$/i.test(trimmed) ? Buffer.from(trimmed, 'hex') : Buffer.from(trimmed, 'base64');
  if (decoded.byteLength !== KEY_BYTES) throw new Error('MANGEKYO_VAULT_MASTER_KEY must decode to 32 bytes');
  return decoded;
}

export function resolveVaultDir(overrideDir?: string): string {
  if (overrideDir) return overrideDir;
  if (process.env.MANGEKYO_VAULT_DIR?.trim()) return process.env.MANGEKYO_VAULT_DIR.trim();
  if (process.env.MANGEKYO_SETTINGS_FILE?.trim()) return join(dirname(process.env.MANGEKYO_SETTINGS_FILE.trim()), 'vault');
  return join(homedir(), '.config', 'mangekyo', 'vault');
}

export interface CredentialVault {
  readonly dir: string;
  get<T extends Record<string, unknown>>(namespace: string, aadScope?: string): Promise<T | null>;
  getSync<T extends Record<string, unknown>>(namespace: string, aadScope?: string): T | null;
  set<T extends Record<string, unknown>>(namespace: string, value: T, aadScope?: string): Promise<void>;
  setSync<T extends Record<string, unknown>>(namespace: string, value: T, aadScope?: string): void;
  delete(namespace: string): Promise<void>;
  deleteSync(namespace: string): void;
  withLock<T>(namespace: string, run: () => Promise<T>, onTimeout?: () => Error): Promise<T>;
  resolveSecret(namespace: string, field: string, envFallbacks?: readonly string[], aadScope?: string): Promise<string | undefined>;
  resolveSecretSync(namespace: string, field: string, envFallbacks?: readonly string[], aadScope?: string): string | undefined;
}

export function createCredentialVault(options: { readonly dir?: string; readonly masterKey?: Buffer } = {}): CredentialVault {
  const dir = resolveVaultDir(options.dir);
  const keyFile = join(dir, 'master.key');
  const fileFor = (namespace: string) => join(dir, `${safeNamespace(namespace)}.enc`);
  const lockDirFor = (namespace: string) => join(dir, `${safeNamespace(namespace)}.lockdir`);
  const aadFor = (namespace: string, aadScope?: string) => Buffer.from(`mangekyo:vault:v1:${namespace}:${aadScope ?? 'default'}`);

  function loadOrCreateKey(createIfMissing: boolean): Buffer | null {
    if (options.masterKey) return options.masterKey;
    const fromEnv = parseEnvMasterKey(process.env.MANGEKYO_VAULT_MASTER_KEY);
    if (fromEnv) return fromEnv;
    try {
      const key = readFileSync(keyFile);
      if (key.byteLength !== KEY_BYTES) throw new Error('Corrupt vault master key');
      return key;
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (!createIfMissing) return null;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const fresh = randomBytes(KEY_BYTES);
      try {
        writeFileSync(keyFile, fresh, { mode: 0o600, flag: 'wx', flush: true });
        try { chmodSync(keyFile, 0o600); } catch { /* non-POSIX */ }
        return fresh;
      } catch (writeErr) {
        if (isExists(writeErr)) {
          const existing = readFileSync(keyFile);
          if (existing.byteLength !== KEY_BYTES) throw new Error('Corrupt vault master key');
          return existing;
        }
        throw writeErr;
      }
    }
  }

  function getSync<T extends Record<string, unknown>>(namespace: string, aadScope?: string): T | null {
    let sealed: Buffer;
    try { sealed = readFileSync(fileFor(namespace)); }
    catch (error) { if (isMissing(error)) return null; throw error; }
    if (sealed.byteLength < HEADER_BYTES || sealed[0] !== VAULT_VERSION) throw new Error('Invalid vault record format');
    const key = loadOrCreateKey(false);
    if (!key) throw new Error('Vault master key missing');
    const iv = sealed.subarray(1, 1 + IV_BYTES);
    const tag = sealed.subarray(1 + IV_BYTES, HEADER_BYTES);
    const body = sealed.subarray(HEADER_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aadFor(namespace, aadScope));
    decipher.setAuthTag(tag);
    const raw = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid vault payload');
    return parsed as T;
  }

  function setSync<T extends Record<string, unknown>>(namespace: string, value: T, aadScope?: string): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = loadOrCreateKey(true)!;
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aadFor(namespace, aadScope));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    const packet = Buffer.concat([Buffer.from([VAULT_VERSION]), iv, cipher.getAuthTag(), encrypted]);
    const target = fileFor(namespace);
    const temporary = `${target}.${randomBytes(12).toString('base64url')}`;
    try {
      writeFileSync(temporary, packet, { mode: 0o600, flag: 'wx', flush: true });
      try { chmodSync(temporary, 0o600); } catch { /* non-POSIX */ }
      renameSync(temporary, target);
    } finally {
      try { unlinkSync(temporary); } catch (error) { if (!isMissing(error)) throw error; }
    }
  }

  function deleteSync(namespace: string): void {
    try { unlinkSync(fileFor(namespace)); } catch (error) { if (!isMissing(error)) throw error; }
  }

  function resolveSecretSync(namespace: string, field: string, envFallbacks: readonly string[] = [], aadScope?: string): string | undefined {
    try {
      const stored = getSync<Record<string, unknown>>(namespace, aadScope);
      const val = stored?.[field];
      if (typeof val === 'string' && val.trim()) return val.trim();
    } catch { /* fall through to env fallback */ }
    for (const envName of envFallbacks) {
      const value = process.env[envName]?.trim();
      if (value) return value;
    }
    return undefined;
  }

  return {
    dir,
    get: async <T extends Record<string, unknown>>(namespace: string, aadScope?: string) => getSync<T>(namespace, aadScope),
    getSync,
    set: async <T extends Record<string, unknown>>(namespace: string, value: T, aadScope?: string) => { setSync(namespace, value, aadScope); },
    setSync,
    delete: async (namespace: string) => { deleteSync(namespace); },
    deleteSync,
    withLock: <T>(namespace: string, run: () => Promise<T>, onTimeout?: () => Error) =>
      withVaultLock(lockDirFor(namespace), onTimeout ?? (() => new Error(`Vault lock timed out for ${namespace}`)), run),
    resolveSecret: async (namespace, field, envFallbacks, aadScope) => resolveSecretSync(namespace, field, envFallbacks, aadScope),
    resolveSecretSync,
  };
}
