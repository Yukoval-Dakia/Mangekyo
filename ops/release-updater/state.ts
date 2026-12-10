import { promises as fs } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, isCommitSha, readJson, ReleaseError } from './manifest.ts';

export type SlotId = 'a' | 'b';
export const otherSlot = (slot: SlotId): SlotId => (slot === 'a' ? 'b' : 'a');
export type SlotState = {
  releaseId: string | null; webPort: number; state: 'empty' | 'starting' | 'active' | 'retiring' | 'retired';
  labels?: { web?: string | undefined; worker?: string | undefined } | undefined;
  lingering?: { pid: number; buildId: string | null }[] | undefined;
};
export type RegisteredRelease = {
  releaseId: string; commitSha: string; version: string; channel: string; builtAt: string; title: string; temporalBuildId?: string | undefined;
  /** Highest kernel schema the build can start on; absent on releases registered before this field existed. */
  maxSchemaVersion?: number | null | undefined;
  managementMode: 'managed' | 'readonly'; manifestPath: string | null;
  verification: { status: string; verifiedAt: string | null; gates?: unknown };
};
export type Registry = {
  schemaVersion: 1; activeSlot: SlotId; activeReleaseId: string | null; previousReleaseId: string | null;
  slots: Record<SlotId, SlotState>; releases: Record<string, RegisteredRelease>;
  /** Commit baked into the container image that seeded this store; a different image means a source rebuild is authoritative. */
  bootstrapCommitSha?: string | undefined;
};
export const UPDATE_STATUSES = ['idle', 'checking', 'staging', 'verifying', 'switching', 'ready_to_reload', 'rolled_back', 'failed'] as const;
export type UpdateStatus = typeof UPDATE_STATUSES[number];
export type Rejection = { releaseId: string; reason: string; detail?: string };
export type UpdateState = {
  schemaVersion: 1; status: UpdateStatus; updatedAt: string; direction: 'apply' | 'rollback' | null;
  currentReleaseId: string | null; targetReleaseId: string | null; step: string | null;
  available: { releaseId: string; version: string; title: string; highlights: string[] } | null; rejected: Rejection | null;
  lastRequest: { id: string; op: string; releaseId: string | null; at: string } | null;
  lastError: { code: string; message: string } | null; caddySwitched: boolean; temporalSwitched: boolean;
  retirePending: { slot: SlotId; releaseId: string } | null; gates: Record<string, unknown> | null;
  history: { at: string; status: UpdateStatus; releaseId: string | null }[];
};

export const emptyState = (): UpdateState => ({
  schemaVersion: 1, status: 'idle', updatedAt: new Date().toISOString(), direction: null, currentReleaseId: null, targetReleaseId: null, step: null,
  available: null, rejected: null, lastRequest: null, lastError: null, caddySwitched: false, temporalSwitched: false, retirePending: null, gates: null, history: [],
});
export const emptyRegistry = (): Registry => ({
  schemaVersion: 1, activeSlot: 'b', activeReleaseId: null, previousReleaseId: null,
  slots: { a: { releaseId: null, webPort: 4336, state: 'empty' }, b: { releaseId: null, webPort: 4337, state: 'empty' } }, releases: {},
});

export const releaseDirFor = (store: string, commitSha: string) => path.join(store, 'releases', commitSha);
export const socketPath = (store: string) => path.join(store, 'updater.sock');
export const caddyfileFor = (store: string) => path.join(store, 'Caddyfile');
export const publicRegistry = (registry: Registry) => ({
  activeSlot: registry.activeSlot, activeReleaseId: registry.activeReleaseId, previousReleaseId: registry.previousReleaseId,
  bootstrapCommitSha: registry.bootstrapCommitSha ?? null,
  releases: Object.values(registry.releases).sort((x, y) => y.builtAt.localeCompare(x.builtAt)).map(({ releaseId, version, commitSha, builtAt, managementMode, title, temporalBuildId, maxSchemaVersion }) =>
    ({ releaseId, version, commitSha, builtAt, managementMode, title, temporalBuildId: temporalBuildId ?? null, maxSchemaVersion: maxSchemaVersion ?? null })),
});

const quarantinedRegistries = new Set<string>();
async function quarantineRegistry(store: string, file: string, reason: string): Promise<string | null> {
  if (quarantinedRegistries.has(file)) return null;
  quarantinedRegistries.add(file);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantine = `${file}.corrupt-${stamp}`;
  let moved: string | null = quarantine;
  try {
    await fs.rename(file, quarantine);
  } catch {
    moved = null;
  }
  console.error(JSON.stringify({ op: 'registry_corrupt', file, quarantine: moved, reason }));
  await writeUpdateState(store, {
    lastError: {
      code: 'registry_corrupt',
      message: `版本登记表损坏，已隔离为 ${moved ?? file}，当前按空登记表继续；请从备份恢复或重新登记版本。（${reason}）`,
    },
  }).catch(() => undefined);
  return moved;
}

export async function readRegistry(store: string): Promise<Registry> {
  const file = path.join(store, 'releases.json');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyRegistry();
    console.error(JSON.stringify({ op: 'registry_unreadable', file, message: error instanceof Error ? error.message : String(error) }));
    return emptyRegistry();
  }
  let raw: Partial<Registry> | null = null;
  let problem = '';
  try {
    raw = JSON.parse(text) as Partial<Registry>;
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  if (!raw || raw.schemaVersion !== 1 || !raw.slots?.a || !raw.slots?.b || !raw.releases) {
    // Never let a half-written or truncated registry masquerade as "no releases": keep the evidence, then fail open.
    await quarantineRegistry(store, file, problem || 'registry schema mismatch');
    return emptyRegistry();
  }
  return {
    ...emptyRegistry(), ...raw,
    slots: {
      a: { ...emptyRegistry().slots.a, ...raw.slots.a },
      b: { ...emptyRegistry().slots.b, ...raw.slots.b },
    },
  };
}
/**
 * A container image rebuilt from source is the release authority; a managed bundle update is not.
 * The store records which image seeded it, so a changed image quarantines the managed registry and
 * lets the new image boot as bootstrap, while a plain container restart keeps the managed release.
 */
export async function reconcileImageAuthority(store: string, registry: Registry, imageCommit: string | undefined): Promise<Registry> {
  if (!imageCommit || !isCommitSha(imageCommit)) return registry;
  if (!registry.bootstrapCommitSha) {
    // Older stores predate image identity: adopt it without touching whatever the managed updater owns.
    const adopted = { ...registry, bootstrapCommitSha: imageCommit };
    await writeRegistry(store, adopted);
    return adopted;
  }
  if (registry.bootstrapCommitSha === imageCommit) return registry;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const registryFile = path.join(store, 'releases.json');
  const quarantine = `${registryFile}.image-rebuild-${stamp}`;
  await fs.rename(registryFile, quarantine).catch(() => undefined);
  await fs.rm(path.join(store, 'current'), { force: true });
  console.error(JSON.stringify({ op: 'image_authority_handoff', from: registry.activeReleaseId, imageCommit, quarantine }));
  return emptyRegistry();
}

const stateQueues = new Map<string, Promise<unknown>>();
const registryQueues = new Map<string, Promise<unknown>>();

function enqueuePerStore<T>(queues: Map<string, Promise<unknown>>, store: string, run: () => Promise<T>): Promise<T> {
  const prev = queues.get(store) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(run);
  const tail = next.catch(() => undefined);
  queues.set(store, tail);
  void tail.finally(() => { if (queues.get(store) === tail) queues.delete(store); });
  return next;
}

export const writeRegistry = (store: string, registry: Registry) =>
  enqueuePerStore(registryQueues, store, () => atomicWriteJson(path.join(store, 'releases.json'), registry));

export async function readUpdateState(store: string): Promise<UpdateState> {
  const raw = await readJson(path.join(store, 'update-state.json')).catch(() => null) as Partial<UpdateState> | null;
  return raw && UPDATE_STATUSES.includes(raw.status as UpdateStatus) ? { ...emptyState(), ...raw } : emptyState();
}

export function writeUpdateState(store: string, patch: Partial<UpdateState>): Promise<UpdateState> {
  return enqueuePerStore(stateQueues, store, async () => {
    const previous = await readUpdateState(store);
    const next: UpdateState = { ...previous, ...patch, updatedAt: new Date().toISOString() };
    if (patch.status && patch.status !== previous.status) next.history = [...previous.history.slice(-39), { at: next.updatedAt, status: patch.status, releaseId: next.targetReleaseId }];
    await atomicWriteJson(path.join(store, 'update-state.json'), next);
    return next;
  });
}

export class LockBusy extends ReleaseError {
  constructor() { super('update_in_progress', '另一个更新正在占用本机更新锁。'); }
}

async function tryCreate(lock: string): Promise<boolean> {
  try {
    const handle = await fs.open(lock, 'wx', 0o600);
    try { await handle.writeFile(String(process.pid)); await handle.sync(); } finally { await handle.close(); }
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
}

/** O_CREAT|O_EXCL lock with live-PID check: a dead holder is reclaimed, a live one blocks. */
export async function acquireLock(store: string): Promise<() => Promise<void>> {
  const lock = path.join(store, 'updater.lock');
  if (await tryCreate(lock)) return () => fs.rm(lock, { force: true });
  const pid = Number((await fs.readFile(lock, 'utf8').catch(() => '')).trim());
  let alive = false;
  if (Number.isInteger(pid) && pid > 0) {
    try { process.kill(pid, 0); alive = true; } catch (error) { alive = (error as NodeJS.ErrnoException).code === 'EPERM'; }
  }
  if (alive) throw new LockBusy();
  await fs.rm(lock, { force: true });
  if (!(await tryCreate(lock))) throw new LockBusy();
  return () => fs.rm(lock, { force: true });
}

export async function withLock<T>(store: string, run: () => Promise<T>): Promise<T> {
  const release = await acquireLock(store);
  try { return await run(); } finally { await release(); }
}
