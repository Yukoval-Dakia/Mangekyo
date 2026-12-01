import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomFillSync } from 'node:crypto';
import { homedir, platform, tmpdir } from 'node:os';
import { dirname, basename, join, resolve } from 'node:path';

export function resolveIntakeDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.MANGEKYO_INTAKE_DATA_DIR?.trim();
  const home = homedir();
  const base = override ? resolve(override)
    : platform() === 'darwin' ? resolve(home, 'Library/Application Support/Mangekyō')
    : platform() === 'win32' ? resolve(env.LOCALAPPDATA || home, 'Mangekyō')
    : resolve(env.XDG_DATA_HOME || resolve(home, '.local/share'), 'mangekyo');
  return join(base, 'intake');
}

type OriginalMetadata = {name: string; mediaType: string; size: number; sha256: string};
export type OriginalWitness = {sha256: string; size?: number; name?: string; mediaType?: string};
export type MultiPageOriginalEntry = { readonly bytes: Buffer; readonly original: OriginalMetadata };

export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const noEntry = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const defaultMaxStoredPages = 16;

function pageFileNames(page: number, maximumPages = defaultMaxStoredPages): { readonly data: string; readonly meta: string } {
  if (!Number.isSafeInteger(page) || page < 1 || page > maximumPages) {
    throw new Error('原件页码无效。');
  }
  return page === 1
    ? { data: 'original', meta: 'meta.json' }
    : { data: `page-${page}`, meta: `meta-${page}.json` };
}

const ephemeralKeyFile = 'ephemeral-key';
const shreddingKeyFile = 'ephemeral-key.shredding';
const maximumEphemeralMs = 24 * 60 * 60 * 1000;
const envelopeSize = 8 + 32;
const gcmOverhead = 12 + 16;

function seal(bytes: Buffer, key: Buffer, name: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(name));
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function unseal(bytes: Buffer, key: Buffer, name: string) {
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(bytes.subarray(12, gcmOverhead));
  return Buffer.concat([decipher.update(bytes.subarray(gcmOverhead)), decipher.final()]);
}

async function openKey(directory: string, flags: number, name = ephemeralKeyFile) {
  return open(join(directory, name), flags | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (!noEntry(error)) throw error; });
}

async function shredDirectory(directory: string) {
  const movedKey = join(directory, shreddingKeyFile);
  await rename(join(directory, ephemeralKeyFile), movedKey).catch(error => { if (!noEntry(error)) throw error; });
  const key = await openKey(directory, constants.O_WRONLY, shreddingKeyFile);
  if (key) {
    try {
      if (!(await key.stat()).isFile()) throw new Error('临时密钥格式无效。');
      await key.writeFile(Buffer.alloc(envelopeSize));
      await key.sync();
    } finally { await key.close(); }
    await rm(movedKey, {force: true});
  }
  for (const entry of await readdir(directory)) {
    if (/^(?:original|meta\.json|page-\d+|meta-\d+\.json)$/.test(entry))
      await rm(join(directory, entry), {force: true});
  }
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

/** The directory name is consumed at creation and never reused. Only its owner marker survives shredding. */
export async function stageEphemeralOriginal<T>(
  directory: string, entries: readonly MultiPageOriginalEntry[], owner: string, expiresAtMs: number, use: () => Promise<T>, maximumPages = defaultMaxStoredPages,
) {
  const now = Date.now();
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= now || expiresAtMs - now > maximumEphemeralMs)
    throw new Error('临时原件的留存期限须在 24 小时内。');
  if (!entries.length || entries.length > maximumPages) throw new Error('原件页数无效。');
  await mkdir(dirname(directory), {recursive: true, mode: 0o700});
  await mkdir(directory, {mode: 0o700});
  const envelope = Buffer.alloc(envelopeSize);
  envelope.writeBigInt64BE(BigInt(expiresAtMs));
  randomFillSync(envelope, 8);
  const key = envelope.subarray(8);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (const [index, entry] of entries.entries()) {
      const {data, meta} = pageFileNames(index + 1, maximumPages);
      await writeFile(join(directory, data), seal(entry.bytes, key, data), {mode: 0o600});
      await writeFile(join(directory, meta), seal(Buffer.from(JSON.stringify(entry.original)), key, meta), {mode: 0o600});
    }
    await writeFile(join(directory, ephemeralKeyFile), envelope, {flag: 'wx', mode: 0o600});
    await writeFile(join(directory, 'store-id'), owner, {mode: 0o600});
    envelope.fill(0);
    timer = setTimeout(() => void shredDirectory(directory).catch(() => {}), Math.max(0, expiresAtMs - Date.now()));
    timer.unref();
    return await use();
  } finally {
    clearTimeout(timer);
    envelope.fill(0);
    await shredDirectory(directory);
  }
}

type OriginalFileOptions = {
  decode: (value: unknown) => OriginalMetadata;
  maximumSize: number;
  unavailable: () => Error;
  conflict: () => Error;
  ephemeral?: boolean;
  maximumPages?: number;
};

export function openOriginalFiles({decode, maximumSize, unavailable, conflict, ephemeral, maximumPages = defaultMaxStoredPages}: OriginalFileOptions) {
  async function ownerAt(directory: string) {
    const stat = await lstat(directory).catch(error => { if (!noEntry(error)) throw error; });
    if (!stat) return undefined;
    if (!stat.isDirectory()) throw conflict();
    const file = await open(join(directory,'store-id'),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(error => { if (!noEntry(error)) throw error; });
    if (!file) return null;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 128) throw conflict();
      const marker = await file.readFile('utf8');
      if (!/^[0-9A-HJKMNP-TV-Z]{26}:[0-9A-HJKMNP-TV-Z]{26}$/.test(marker)) throw conflict();
      return marker;
    } finally { await file.close(); }
  }

  async function eraseContents(directory: string) {
    await rm(join(directory,'original'),{force:true});
    await rm(join(directory,'meta.json'),{force:true});
    const entries = await readdir(directory).catch(error => {
      if (noEntry(error)) return [] as string[];
      throw error;
    });
    for (const entry of entries) {
      if (/^(?:page-\d+|meta-\d+\.json)$/.test(entry)) {
        await rm(join(directory, entry), { force: true });
      }
    }
    const handle = await open(directory,'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }

  async function verifiedPage(directory: string, expected: OriginalWitness, page: number, key?: Buffer) {
    const names = pageFileNames(page, maximumPages);
    const meta = await readFile(join(directory,names.meta)).catch(error => {
      if (noEntry(error)) throw unavailable();
      throw error;
    });
    const stored = decode(JSON.parse((key ? unseal(meta, key, names.meta) : meta).toString('utf8')));
    if (stored.sha256 !== expected.sha256 || (expected.size !== undefined && stored.size !== expected.size) ||
        (expected.name !== undefined && stored.name !== expected.name) ||
        (expected.mediaType !== undefined && stored.mediaType !== expected.mediaType)) throw conflict();
    const file = await open(join(directory,names.data),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(error => { if (noEntry(error)) throw unavailable(); throw error; });
    try {
      const stat = await file.stat();
      const overhead = key ? gcmOverhead : 0;
      if (!stat.isFile() || stored.size > maximumSize || stat.size !== stored.size + overhead) throw conflict();
      const data = Buffer.alloc(stat.size);
      if ((await file.read(data,0,data.length,0)).bytesRead !== data.length) throw conflict();
      const bytes = key ? unseal(data, key, names.data) : data;
      if (digest(bytes) !== expected.sha256) throw conflict();
      return bytes;
    } finally { await file.close(); }
  }

  async function verifiedBytes(directory: string, expected: OriginalWitness, page = 1) {
    if (!ephemeral) return verifiedPage(directory, expected, page);
    const file = await openKey(directory, constants.O_RDONLY);
    if (!file) throw unavailable();
    const envelope = Buffer.alloc(envelopeSize);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== envelopeSize || (stat.mode & 0o077) !== 0 ||
          (await file.read(envelope, 0, envelopeSize, 0)).bytesRead !== envelopeSize) throw conflict();
      const expiresAtMs = Number(envelope.readBigInt64BE());
      async function checkExpiry() {
        if (Date.now() >= expiresAtMs) {
          await shredDirectory(directory);
          throw unavailable();
        }
        const live = await lstat(join(directory, ephemeralKeyFile)).catch(error => { if (!noEntry(error)) throw error; });
        if (!live) throw unavailable();
      }
      await checkExpiry();
      const bytes = await verifiedPage(directory, expected, page, envelope.subarray(8));
      await checkExpiry();
      return bytes;
    } finally {
      envelope.fill(0);
      await file.close();
    }
  }

  return {ownerAt, eraseContents, verifiedBytes};
}

type StagedOriginal = {staged: string; path: string; paths: readonly string[]; identity: BigIntStats};

export async function stageOriginals<T>(
  root: string,
  entries: readonly MultiPageOriginalEntry[],
  owner: string,
  use: (staged: StagedOriginal) => Promise<T>,
  maximumPages = defaultMaxStoredPages,
) {
  if (!entries.length || entries.length > maximumPages) throw new Error('原件页数无效。');
  await mkdir(root,{recursive:true,mode:0o700});
  const temporary = await mkdtemp(join(root,'.incoming-'));
  const staged = join(temporary,'object');
  const paths: string[] = [];
  try {
    await mkdir(staged,{mode:0o700});
    const identity = await lstat(staged,{bigint:true});
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      const names = pageFileNames(index + 1, maximumPages);
      const dataPath = join(staged, names.data);
      await writeFile(dataPath, entry.bytes, { mode: 0o600 });
      await writeFile(join(staged, names.meta), JSON.stringify(entry.original), { mode: 0o600 });
      paths.push(dataPath);
    }
    await writeFile(join(staged,'store-id'),owner,{mode:0o600});
    return await use({staged, path: paths[0]!, paths, identity});
  } finally {
    await rm(temporary,{recursive:true,force:true});
  }
}

export async function stageOriginal<T>(root: string, bytes: Buffer, original: OriginalMetadata, owner: string,
  use: (staged: StagedOriginal) => Promise<T>) {
  return stageOriginals(root, [{ bytes, original }], owner, use);
}

const ephemeralSweeps = new Set<string>();
function scheduleEphemeralSweep(root: string) {
  if (ephemeralSweeps.has(root)) return;
  ephemeralSweeps.add(root);
  async function sweep() {
    const directories = await readdir(root, {withFileTypes: true}).catch(() => []);
    for (const entry of directories) {
      if (!entry.isDirectory() || !/^[0-9A-HJKMNP-TV-Z]{26}\.[0-9A-HJKMNP-TV-Z]{26}$/.test(entry.name)) continue;
      const directory = join(root, entry.name);
      const file = await openKey(directory, constants.O_RDONLY).catch(() => undefined);
      if (!file) {
        const moved = await lstat(join(directory, shreddingKeyFile)).catch(() => undefined);
        const age = await lstat(directory).then(stat => Date.now() - stat.mtimeMs).catch(() => 0);
        if (moved || age >= maximumEphemeralMs) await shredDirectory(directory).catch(() => {});
        continue;
      }
      try {
        const expiry = Buffer.alloc(8);
        const {bytesRead} = await file.read(expiry, 0, expiry.length, 0);
        if (bytesRead === expiry.length && BigInt(Date.now()) >= expiry.readBigInt64BE()) await shredDirectory(directory);
      } catch { /* Retry on the next sweep. Reads still enforce the expiry. */ }
      finally { await file.close(); }
    }
  }
  void sweep();
  setInterval(() => void sweep(), 60_000).unref();
}

type OriginalLocations = { owner: string; scoped: string; legacy: string };

export function openOwnedOriginalFiles(root: string, options: OriginalFileOptions & {
  locations(id: string): Promise<OriginalLocations>;
  ephemeralRoot?: string;
  unavailableOwner(error: unknown): boolean;
  whenUncommitted(id: string, undo: () => Promise<void>): Promise<void>;
}) {
  const { unavailable, conflict, locations, unavailableOwner, whenUncommitted } = options;
  const maximumPages = options.maximumPages ?? defaultMaxStoredPages;
  const { ownerAt, eraseContents, verifiedBytes } = openOriginalFiles({ ...options, ephemeral: false });
  const ephemeralFiles = openOriginalFiles({ ...options, ephemeral: true });
  // Keep temporary keys and ciphertext outside the retained-original backup directory.
  const ephemeralRoot = options.ephemeralRoot ?? join(tmpdir(), 'mangekyo-intake-ephemeral', digest(Buffer.from(resolve(root))));
  const temporaryLocation = (scoped: string) => join(ephemeralRoot, basename(scoped));
  if (options.ephemeral) scheduleEphemeralSweep(ephemeralRoot);

  // Only a positive legacy marker permits adoption or disposal of a second, old copy.
  async function hasLegacyOwner(directory: string, owner: string) {
    try { return await ownerAt(directory) === owner; }
    catch (error) {
      if (unavailableOwner(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return false;
      throw error;
    }
  }

  async function readPage(id: string, page: number, expected: OriginalWitness) {
    if (!Number.isSafeInteger(page) || page < 1 || page > maximumPages) throw unavailable();
    const {owner,scoped,legacy} = await locations(id);
    const marked = await ownerAt(scoped);
    if (marked === owner) return verifiedBytes(scoped, expected, page);
    if (marked !== undefined) throw conflict();
    if (page !== 1) throw unavailable();
    const old = await ownerAt(legacy);
    // Pre-marker originals remain readable only against the authorized database digest.
    if (old === undefined || (old !== null && old !== owner)) throw unavailable();
    return verifiedBytes(legacy, expected, 1);
  }

  async function read(id: string, expected: OriginalWitness) {
    return readPage(id, 1, expected);
  }

  async function erase(id: string) {
    if (options.ephemeral && await shredEphemeral(id)) {
      const { scoped, legacy } = await locations(id);
      if (await ownerAt(scoped) === undefined && await ownerAt(legacy) === undefined) return;
    }
    const {owner,scoped,legacy} = await locations(id);
    const marked = await ownerAt(scoped);
    if (marked === undefined) {
      if (await ownerAt(legacy) !== owner) throw conflict();
      return eraseContents(legacy);
    }
    if (marked !== owner) throw conflict();
    await eraseContents(scoped);
    if (await hasLegacyOwner(legacy,owner)) await eraseContents(legacy);
  }

  async function withOriginals<T>(
    id: string,
    entries: readonly MultiPageOriginalEntry[],
    save: (stagedPaths: readonly string[], install: () => Promise<void>) => Promise<T>,
  ) {
    const {owner,scoped,legacy} = await locations(id);
    return stageOriginals(root, entries, owner, async ({staged, paths, identity}) => {
      let installed: BigIntStats | undefined;
      try {
        return await save(paths, async () => {
          // Every publisher of this store-qualified name holds this database's learner lock.
          const marked = await ownerAt(scoped);
          if (marked === undefined) {
            if (entries.length === 1 && await hasLegacyOwner(legacy, owner)) {
              await verifiedBytes(legacy, entries[0]!.original, 1);
              return;
            }
            await rename(staged, scoped);
            installed = identity;
          } else {
            if (marked !== owner) throw conflict();
            for (let index = 0; index < entries.length; index += 1) {
              await verifiedBytes(scoped, entries[index]!.original, index + 1);
            }
          }
        });
      } catch (error) {
        const published = installed;
        if (published) await whenUncommitted(id, async () => {
          if (await ownerAt(scoped) !== owner) return;
          const current = await lstat(scoped, { bigint: true });
          if (current.dev === published.dev && current.ino === published.ino) await rename(scoped, staged);
        }).catch(() => undefined);
        throw error;
      }
    }, maximumPages);
  }

  async function withOriginal<T>(id: string, bytes: Buffer, original: OriginalMetadata,
    save: (staged: string, install: () => Promise<void>) => Promise<T>) {
    return withOriginals(id, [{ bytes, original }], (paths, install) => save(paths[0]!, install));
  }

  async function appendOriginals<T>(
    id: string,
    startPage: number,
    entries: readonly MultiPageOriginalEntry[],
    save: (stagedPaths: readonly string[], install: () => Promise<void>) => Promise<T>,
    appendOptions?: { readonly whenUncommitted?: (undo: () => Promise<void>) => Promise<void> },
  ) {
    if (!Number.isSafeInteger(startPage) || startPage < 2 || !entries.length || startPage + entries.length - 1 > maximumPages) {
      throw conflict();
    }
    const { owner, scoped, legacy } = await locations(id);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temporary = await mkdtemp(join(root, '.append-'));
    const stagedFiles: {
      readonly page: number;
      readonly dataPath: string;
      readonly metaPath: string;
      readonly dataIdentity: BigIntStats;
      readonly metaIdentity: BigIntStats;
      readonly original: OriginalMetadata;
    }[] = [];
    const installedTargets: { readonly target: string; readonly identity: BigIntStats }[] = [];
    let installCompleted = false;

    const unlinkIfSameFile = async (target: string, expected: BigIntStats) => {
      const current = await lstat(target, { bigint: true }).catch(error => {
        if (noEntry(error)) return undefined;
        throw error;
      });
      if (current && current.dev === expected.dev && current.ino === expected.ino) {
        await rm(target, { force: true });
      }
    };

    const cleanupInstalled = async () => {
      if (await ownerAt(scoped) !== owner) return;
      for (const item of [...installedTargets].reverse()) {
        await unlinkIfSameFile(item.target, item.identity).catch(() => undefined);
      }
    };

    try {
      for (let index = 0; index < entries.length; index += 1) {
        const page = startPage + index;
        const names = pageFileNames(page, maximumPages);
        const dataPath = join(temporary, names.data);
        const metaPath = join(temporary, names.meta);
        await writeFile(dataPath, entries[index]!.bytes, { mode: 0o600 });
        await writeFile(metaPath, JSON.stringify(entries[index]!.original), { mode: 0o600 });
        const [dataIdentity, metaIdentity] = await Promise.all([
          lstat(dataPath, { bigint: true }),
          lstat(metaPath, { bigint: true }),
        ]);
        stagedFiles.push({ page, dataPath, metaPath, dataIdentity, metaIdentity, original: entries[index]!.original });
      }
      return await save(stagedFiles.map(file => file.dataPath), async () => {
        let marked = await ownerAt(scoped);
        if (marked === undefined && await hasLegacyOwner(legacy, owner)) {
          await rename(legacy, scoped);
          marked = await ownerAt(scoped);
        }
        if (marked !== owner) throw conflict();
        try {
          for (const file of stagedFiles) {
            const names = pageFileNames(file.page, maximumPages);
            const dataTarget = join(scoped, names.data);
            const metaTarget = join(scoped, names.meta);
            const existing = await lstat(metaTarget).catch(error => { if (!noEntry(error)) throw error; });
            if (existing) {
              await verifiedBytes(scoped, file.original, file.page);
              continue;
            }
            await rename(file.dataPath, dataTarget);
            installedTargets.push({ target: dataTarget, identity: file.dataIdentity });
            await rename(file.metaPath, metaTarget);
            installedTargets.push({ target: metaTarget, identity: file.metaIdentity });
          }
          installCompleted = true;
        } catch (installError) {
          await cleanupInstalled().catch(() => undefined);
          installedTargets.length = 0;
          throw installError;
        }
      });
    } catch (error) {
      if (installCompleted && installedTargets.length > 0 && appendOptions?.whenUncommitted) {
        await appendOptions.whenUncommitted(cleanupInstalled).catch(() => undefined);
      }
      throw error;
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  async function shredEphemeral(id: string) {
    const {owner, scoped} = await locations(id);
    const directory = temporaryLocation(scoped);
    const marked = await ownerAt(directory);
    if (marked === undefined) return false;
    if (marked !== owner) throw conflict();
    await shredDirectory(directory);
    return true;
  }

  async function withEphemeralOriginals<T>(
    id: string, entries: readonly MultiPageOriginalEntry[], expiresAtMs: number,
    use: (readPage: (page: number, expected: OriginalWitness) => Promise<Buffer>) => Promise<T>, signal?: AbortSignal,
  ) {
    if (!options.ephemeral) throw unavailable();
    signal?.throwIfAborted();
    const {owner, scoped} = await locations(id);
    const directory = temporaryLocation(scoped);
    try {
      return await stageEphemeralOriginal(directory, entries, owner, expiresAtMs, async () => {
        signal?.throwIfAborted();
        let cancelled: Promise<void> | undefined;
        const cancel = () => { cancelled = shredDirectory(directory).catch(() => {}); };
        signal?.addEventListener('abort', cancel, {once: true});
        try {
          return await use((page, expected) => ephemeralFiles.verifiedBytes(directory, expected, page));
        } finally {
          signal?.removeEventListener('abort', cancel);
          await cancelled;
        }
      }, maximumPages);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw conflict();
      throw error;
    }
  }

  return {read, readPage, erase, withOriginal, withOriginals, appendOriginals, withEphemeralOriginals, shredEphemeral};

}
