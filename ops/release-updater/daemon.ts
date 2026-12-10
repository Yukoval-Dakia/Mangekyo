import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildAssetsBridge } from './assets-bridge.ts';
import { activateConfig, renderCaddyfile, stagePendingConfig } from './caddy.ts';
import { compareVersions, fetchVersion, isCommitSha, isReleaseId, probeAuthHeaders, ReleaseError, rollbackCompatibility, verifyRelease, type ReleaseManifest } from './manifest.ts';
import { pidAlive, readSlotPid, slotEnv, terminatePid, waitHealthy, type SlotAdapter, type SlotProcess } from './slot-manager.ts';
import {
  acquireLock, caddyfileFor, LockBusy, otherSlot, publicRegistry, readRegistry, readUpdateState, releaseDirFor,
  socketPath, withLock, writeRegistry, writeUpdateState, type Registry, type Rejection, type SlotId, type UpdateState,
} from './state.ts';
import type { TemporalControl, TemporalHandoff } from './temporal.ts';
import { listenUds, type UdsHandler } from './uds-server.ts';

export type DaemonConfig = {
  store: string; origin: string; caddyAdmin: string; adapter: SlotAdapter; temporal: TemporalControl | null;
  retireDelayMs?: number | undefined; drainTimeoutMs?: number | undefined; healthTimeoutMs?: number | undefined;
  /** Rehearsal only: when this file exists, the switch is interrupted right after the Caddy reload (before the probe). */
  faultFile?: string | undefined;
};
export type Target = { releaseId: string; commitSha: string; releaseDir: string; manifest: ReleaseManifest; dist: string; slot: SlotId; port: number; maxSchemaVersion: number | null };
type Available = NonNullable<UpdateState['available']>;
export type RollbackInfo = { targetReleaseId: string | null; version: string | null; maxSchemaVersion: number | null; source: 'registry' | 'manifest' | 'kernel' | null };
const RESTING: readonly string[] = ['idle', 'ready_to_reload', 'rolled_back', 'failed'];
const caddyTarget = (target: Target) => ({ commitSha: target.commitSha, releaseId: target.releaseId, releaseDir: target.releaseDir, port: target.port, indexHtmlSha256: target.manifest.artifacts.indexHtmlSha256 });
const publicTarget = (manifest: ReleaseManifest): Available => ({ releaseId: manifest.releaseId, version: manifest.version, title: manifest.title, highlights: manifest.highlights });

/** Only a registered, well-formed releaseId may become a path or a Caddyfile token; the manifest must agree with the registry. */
export async function resolveRegisteredTarget(store: string, registry: Registry, releaseId: string): Promise<Target> {
  if (!isReleaseId(releaseId)) throw new ReleaseError('invalid_request', '版本标识无效。');
  const registered = registry.releases[releaseId];
  if (!registered || !isCommitSha(registered.commitSha)) throw new ReleaseError('release_not_registered', `未登记的版本：${releaseId}`);
  const releaseDir = releaseDirFor(store, registered.commitSha);
  const verification = await verifyRelease(releaseDir);
  if (!verification.ok) throw new ReleaseError('release_unverified', `发行包未通过完整性核验（${verification.reason}）：${verification.detail}`);
  if (verification.manifest.releaseId !== registered.releaseId || verification.manifest.commitSha !== registered.commitSha)
    throw new ReleaseError('release_unverified', `发行包与登记信息不一致：${releaseId}`);
  const slot = otherSlot(registry.activeSlot);
  return { releaseId: verification.manifest.releaseId, commitSha: verification.manifest.commitSha, releaseDir, manifest: verification.manifest, dist: verification.dist, slot, port: registry.slots[slot].webPort,
    maxSchemaVersion: verification.maxSchemaVersion };
}

export function createDaemon(config: DaemonConfig) {
  const { store } = config;
  const processes = new Map<string, SlotProcess>();
  const retireDelayMs = config.retireDelayMs ?? 10_000, drainTimeoutMs = config.drainTimeoutMs ?? 120_000, healthTimeoutMs = config.healthTimeoutMs ?? 60_000;
  const hosts = new URL(config.origin).host;
  const resolveTarget = (registry: Registry, releaseId: string) => resolveRegisteredTarget(store, registry, releaseId);
  /** The rollback target never changes underneath a release, so its schema bound is resolved once per release. */
  const rollbackBounds = new Map<string, RollbackInfo>();
  async function rollbackInfo(registry: Registry): Promise<RollbackInfo> {
    const none: RollbackInfo = { targetReleaseId: null, version: null, maxSchemaVersion: null, source: null };
    const previous = registry.previousReleaseId ? registry.releases[registry.previousReleaseId] : undefined;
    if (!previous) return none;
    const cached = rollbackBounds.get(previous.releaseId);
    if (cached) return cached;
    let info: RollbackInfo = none;
    if (typeof previous.maxSchemaVersion === 'number') info = { targetReleaseId: previous.releaseId, version: previous.version, maxSchemaVersion: previous.maxSchemaVersion, source: 'registry' };
    else {
      const verification = await verifyRelease(releaseDirFor(store, previous.commitSha));
      if (verification.ok) info = { targetReleaseId: previous.releaseId, version: previous.version, maxSchemaVersion: verification.maxSchemaVersion,
        source: verification.maxSchemaVersion === null ? null : verification.manifest.maxSchemaVersion !== undefined ? 'manifest' : 'kernel' };
    }
    rollbackBounds.set(previous.releaseId, info);
    return info;
  }

  function newestVerified(registry: Registry) {
    const active = registry.activeReleaseId ? registry.releases[registry.activeReleaseId] : undefined;
    return Object.values(registry.releases)
      .filter(release => release.releaseId !== registry.activeReleaseId && release.verification.status === 'verified')
      .filter(release => !active || compareVersions(release.version, active.version) > 0)
      .sort((a, b) => compareVersions(b.version, a.version) || b.builtAt.localeCompare(a.builtAt))[0] ?? null;
  }

  async function check() {
    await writeUpdateState(store, { status: 'checking', step: 'checking', rejected: null, available: null });
    const registry = await readRegistry(store);
    let rejected: Rejection | null = null, available: Available | null = null;
    const newest = newestVerified(registry);
    if (newest) {
      try { available = publicTarget((await resolveTarget(registry, newest.releaseId)).manifest); }
      catch (error) {
        rejected = { releaseId: newest.releaseId, reason: error instanceof ReleaseError ? error.code : 'release_unverified', detail: error instanceof Error ? error.message : String(error) };
      }
    }
    const state = await writeUpdateState(store, { status: 'idle', step: null, available, rejected, currentReleaseId: registry.activeReleaseId });
    return { state, available, rejected };
  }

  async function startSlot(target: Target) {
    const started: SlotProcess[] = [];
    // A worker that still holds pinned workflows may outlive its slot; keep track of it instead of losing its pid.
    const before = await readRegistry(store);
    const lingering = [...(before.slots[target.slot].lingering ?? [])];
    const occupant = before.slots[target.slot].releaseId;
    for (const role of ['web', 'worker'] as const) {
      const pid = await readSlotPid(store, target.slot, role);
      if (pid > 0 && pidAlive(pid)) lingering.push({ pid, buildId: role === 'worker' ? await oldBuildId(occupant ? before.releases[occupant] : undefined) : null });
    }
    await writeRegistry(store, { ...before, slots: { ...before.slots, [target.slot]: { ...before.slots[target.slot], lingering } } });
    for (const role of ['web', 'worker'] as const) {
      const env = slotEnv({ role, port: target.port, manifest: target.manifest, releaseDir: target.releaseDir, store, hosts });
      try {
        const process_ = await config.adapter.start({ slot: target.slot, role, releaseDir: target.releaseDir, manifest: target.manifest, env, port: target.port });
        processes.set(`${target.slot}-${role}`, process_);
        started.push(process_);
      } catch (error) {
        await Promise.all(started.map(item => config.adapter.stop(item)));
        throw error;
      }
    }
    const registry = await readRegistry(store);
    await writeRegistry(store, { ...registry, slots: { ...registry.slots, [target.slot]: { ...registry.slots[target.slot], releaseId: target.releaseId, webPort: target.port, state: 'starting' } } });
    return started;
  }

  async function stopSlot(slot: SlotId, roles: readonly ('web' | 'worker')[] = ['web', 'worker']) {
    const labels = (await readRegistry(store)).slots[slot].labels ?? {};
    for (const role of roles) {
      const key = `${slot}-${role}`;
      await config.adapter.stop(processes.get(key) ?? { slot, role, pid: null, label: labels[role] });
      processes.delete(key);
    }
  }

  async function oldBuildId(activeRelease: Registry['releases'][string] | undefined) {
    if (!activeRelease) return null;
    const verification = await verifyRelease(releaseDirFor(store, activeRelease.commitSha));
    return verification.ok ? verification.manifest.temporalBuildId : activeRelease.temporalBuildId ?? null;
  }

  /** Drain: wait 10s, stop the old web, then retire the old worker only once nothing is pinned to its build. */
  let draining = false;
  /** Retire: wait the drain delay, stop the old web, then retire the old worker only once nothing is pinned to its build. */
  async function retireOld(slot: SlotId, buildId: string | null) {
    await delay(retireDelayMs);
    await drainSlot(slot, buildId);
  }
  async function drainSlot(slot: SlotId, buildId: string | null) {
    if (draining) return;
    draining = true;
    try {
      const mine = (await readRegistry(store)).slots[slot];
      // Only the processes this retirement captured may be stopped; a newer pipeline re-staging the same slot owns its own.
      const handles = { web: processes.get(`${slot}-web`), worker: processes.get(`${slot}-worker`) };
      const stopCaptured = async (role: 'web' | 'worker') => {
        await config.adapter.stop(handles[role] ?? { slot, role, pid: null, label: mine.labels?.[role] });
        if (handles[role] && processes.get(`${slot}-${role}`) === handles[role]) processes.delete(`${slot}-${role}`);
      };
      // a newer pipeline may already be re-staging this slot; never stop or empty a slot that is no longer the one we retired
      const stillMine = async () => { const now = (await readRegistry(store)).slots[slot]; return now.releaseId === mine.releaseId && now.state !== 'active' && now.state !== 'starting'; };
      if (!(await stillMine())) { await writeUpdateState(store, { retirePending: null }); return; }
      const current = await readRegistry(store);
      const survivors: { pid: number; buildId: string | null }[] = [];
      for (const entry of current.slots[slot].lingering ?? []) {
        const drained = !config.temporal || !entry.buildId || await config.temporal.pinnedCount(entry.buildId) === 0;
        if (drained) await terminatePid(entry.pid); else survivors.push(entry);
      }
      await writeRegistry(store, { ...current, slots: { ...current.slots, [slot]: { ...current.slots[slot], lingering: survivors } } });
      await stopCaptured('web');
      const deadline = Date.now() + drainTimeoutMs;
      while (config.temporal && buildId && await config.temporal.pinnedCount(buildId) > 0 && Date.now() < deadline) await delay(2000);
      if (config.temporal && buildId && await config.temporal.pinnedCount(buildId) > 0) {
        if (!(await stillMine())) { await writeUpdateState(store, { retirePending: null }); return; }
        const pending = await readRegistry(store);
        await writeRegistry(store, { ...pending, slots: { ...pending.slots, [slot]: { ...pending.slots[slot], state: 'retiring' } } });
        return; // retirePending stays set; the next status/check resumes this drain
      }
      if (!(await stillMine())) { await writeUpdateState(store, { retirePending: null }); return; }
      await stopCaptured('worker');
      const latest = await readRegistry(store);
      await writeRegistry(store, { ...latest, slots: { ...latest.slots, [slot]: { releaseId: null, webPort: latest.slots[slot].webPort, state: 'empty', lingering: latest.slots[slot].lingering } } });
      await writeUpdateState(store, { retirePending: null });
    } finally { draining = false; }
  }
  /** A drain that gave up on pinned work is resumed by the next status/check poll (never blocks the reply). */
  async function resumeDrain() {
    const state = await readUpdateState(store);
    if (!state.retirePending || draining) return;
    const registry = await readRegistry(store), slot = state.retirePending.slot, occupant = registry.slots[slot].releaseId;
    if (registry.slots[slot].state !== 'retiring' || !occupant || occupant === registry.activeReleaseId) { await writeUpdateState(store, { retirePending: null }); return; }
    await drainSlot(slot, occupant ? await oldBuildId(registry.releases[occupant]) : null);
  }

  async function pipeline(target: Target, direction: 'apply' | 'rollback') {
    const snapshot = await readRegistry(store);
    let previousTemporal: Record<string, string> = {};
    let temporalSwitched = false, caddySwitched = false, activeVersion: Awaited<ReturnType<typeof fetchVersion>> = null, started: SlotProcess[] = [];
    const previousConfig = await fs.readFile(caddyfileFor(store), 'utf8').catch(() => null);
    const activeRelease = snapshot.activeReleaseId ? snapshot.releases[snapshot.activeReleaseId] : undefined;
    const activeSlot = snapshot.slots[snapshot.activeSlot];
    try {
      await writeUpdateState(store, { status: 'staging', step: 'staging', targetReleaseId: target.releaseId, currentReleaseId: snapshot.activeReleaseId, lastError: null, gates: null });
      const activeDist = activeRelease ? path.join(releaseDirFor(store, activeRelease.commitSha), 'surfaces/web/dist') : null;
      const bridge = await buildAssetsBridge({ store, targetReleaseId: target.releaseId, targetDist: target.dist, activeDist });
      started = await startSlot(target);
      await writeUpdateState(store, { status: 'verifying', step: 'verifying', gates: { bridge } });
      const version = await waitHealthy(target.port, target.manifest, healthTimeoutMs);
      activeVersion = await fetchVersion(activeSlot.webPort);
      const schema = activeVersion?.schemaVersion ?? version.schemaVersion;
      if (schema === null || schema < target.manifest.minSchemaVersion)
        throw new ReleaseError('schema_incompatible', `数据库 schema ${schema ?? '未知'} 低于新版要求 ${target.manifest.minSchemaVersion}。`);
      let handoff: TemporalHandoff = [];
      if (config.temporal) {
        const registered = await config.temporal.registered(target.manifest.temporalBuildId);
        if (!registered.ok) throw new ReleaseError('temporal_not_registered', `新版 Worker 尚未注册队列：${registered.missing.join(', ')}`);
        // Only a forward switch may move a pinned coordinator onto the target build, and only after its own bundle replayed the live history.
        if (direction === 'apply') handoff = await config.temporal.handOff(path.join(target.releaseDir, 'executors/temporal/src/workflows.ts'));
        previousTemporal = await config.temporal.current();
      }
      const pending = await stagePendingConfig(store, await renderCaddyfile({
        store, origin: config.origin, admin: config.caddyAdmin, target,
        active: activeRelease ? { commitSha: activeRelease.commitSha, releaseId: activeRelease.releaseId, port: activeSlot.webPort } : null,
      }));
      await writeUpdateState(store, { status: 'switching', step: 'switching', gates: { bridge, schema, temporal: previousTemporal, handoff } });
      if (config.temporal) {
        await config.temporal.setCurrent(target.manifest.temporalBuildId, previousTemporal);
        temporalSwitched = true;
        await writeUpdateState(store, { temporalSwitched: true });
      }
      await activateConfig(store, pending, config.caddyAdmin, caddyTarget(target), config.origin, () => {
        caddySwitched = true;
        if (config.faultFile && existsSync(config.faultFile)) throw new ReleaseError('rehearsal_fault', '演练注入：切换后探针前中断。');
      });
      // slot details (lingering workers, labels) come from the registry as staged, not from the pre-pipeline snapshot
      const staged = await readRegistry(store);
      const pendingRetire = (await readUpdateState(store)).retirePending;
      if (pendingRetire?.slot === target.slot) await writeUpdateState(store, { retirePending: null });
      await writeRegistry(store, {
        ...snapshot, activeSlot: target.slot, activeReleaseId: target.releaseId, previousReleaseId: snapshot.activeReleaseId,
        slots: {
          ...snapshot.slots, ...staged.slots,
          [target.slot]: { ...staged.slots[target.slot], releaseId: target.releaseId, webPort: target.port, state: 'active' },
          [snapshot.activeSlot]: { ...staged.slots[snapshot.activeSlot], state: 'retiring' },
        },
      });
      await writeUpdateState(store, {
        status: direction === 'rollback' ? 'rolled_back' : 'ready_to_reload', step: null, currentReleaseId: target.releaseId, targetReleaseId: null,
        caddySwitched: true, available: null, rejected: null,
        retirePending: { slot: snapshot.activeSlot, releaseId: staged.slots[snapshot.activeSlot].releaseId ?? snapshot.activeReleaseId ?? '' },
        gates: { bridge, schema, temporal: previousTemporal, handoff, probe: { commitSha: target.commitSha, releaseId: target.releaseId } },
      });
      void retireOld(snapshot.activeSlot, await oldBuildId(activeRelease)).catch(() => undefined);
      return target;
    } catch (error) {
      const code = error instanceof ReleaseError ? error.code : 'update_failed';
      const message = error instanceof Error ? error.message : String(error);
      let recoveryError: unknown = null;
      try {
        if (temporalSwitched) await config.temporal?.setCurrent(previousTemporal, previousTemporal);
      } catch (restoreError) { recoveryError = restoreError; }
      if (caddySwitched && previousConfig) {
        // The restore is probed against the release we are going back to (its own index.html bytes when it
        // predates /api/system/version), and never overwrites the rollback backup written by the forward switch.
        const restoreProbe = { commitSha: activeRelease?.commitSha ?? target.commitSha, releaseId: activeVersion?.releaseId ?? null };
        const restoreTarget = activeRelease ? { ...caddyTarget(target), commitSha: activeRelease.commitSha, releaseId: activeRelease.releaseId, releaseDir: releaseDirFor(store, activeRelease.commitSha), port: activeSlot.webPort, indexHtmlSha256: await activeIndexSha256(activeRelease) } : caddyTarget(target);
        try { await activateConfig(store, await stagePendingConfig(store, previousConfig), config.caddyAdmin, restoreTarget, config.origin, () => undefined, restoreProbe, false); }
        catch (restoreError) { recoveryError ??= restoreError; }
      }
      // Whatever the restore did, exactly the processes this pipeline staged must be torn down (never an older
      // worker parked on the same slot for pinned work) and the registry must return to its snapshot.
      try {
        for (const handle of started) {
          await config.adapter.stop(handle);
          if (processes.get(`${handle.slot}-${handle.role}`) === handle) processes.delete(`${handle.slot}-${handle.role}`);
        }
      } catch (stopError) { recoveryError ??= stopError; }
      try {
        // restore the pre-pipeline registry, but keep every lingering worker recorded while the pipeline ran
        const now = await readRegistry(store);
        const merge = (key: 'a' | 'b') => {
          const all = [...(snapshot.slots[key].lingering ?? []), ...(now.slots[key].lingering ?? [])];
          return { ...snapshot.slots[key], lingering: all.filter((entry, index) => all.findIndex(other => other.pid === entry.pid) === index) };
        };
        await writeRegistry(store, { ...snapshot, slots: { a: merge('a'), b: merge('b') } });
      } catch (registryError) { recoveryError ??= registryError; }
      await writeUpdateState(store, {
        status: recoveryError ? 'failed' : temporalSwitched || caddySwitched ? 'rolled_back' : 'failed', step: null, targetReleaseId: null,
        lastError: { code, message: recoveryError ? `${message}；回退亦失败：${String(recoveryError)}` : message }, caddySwitched: false, temporalSwitched: false,
      });
      console.error(JSON.stringify({
        op: 'pipeline_failed', direction, code, message, targetReleaseId: target.releaseId,
        recovered: !recoveryError && (temporalSwitched || caddySwitched),
        recoveryError: recoveryError ? String(recoveryError) : null,
      }));
      throw error;
    }
  }

  async function activeIndexSha256(activeRelease: Registry['releases'][string]) {
    const verification = await verifyRelease(releaseDirFor(store, activeRelease.commitSha));
    return verification.ok ? verification.manifest.artifacts.indexHtmlSha256 : undefined;
  }

  /** Verifies the target synchronously so an unverified package is refused with 422 before anything starts. */
  async function begin(op: 'apply' | 'rollback', request: Record<string, unknown>) {
    const { requestId } = request;
    const releaseId = op === 'apply' ? request.releaseId : request.targetReleaseId;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(requestId)) throw new ReleaseError('invalid_request', 'requestId 无效。');
    if (releaseId !== undefined && !isReleaseId(releaseId)) throw new ReleaseError('invalid_request', '版本标识无效。');
    const state = await readUpdateState(store);
    const registry = await readRegistry(store);
    const wanted = releaseId ?? (op === 'rollback' ? registry.previousReleaseId : state.available?.releaseId);
    if (state.lastRequest?.id === requestId) {
      const sameTarget = wanted ? state.lastRequest.releaseId === wanted : releaseId === undefined;
      if (state.lastRequest.op !== op || !sameTarget) {
        throw new ReleaseError('invalid_request', 'requestId 与既有请求的操作或目标版本不一致。');
      }
      return { ok: true, accepted: true, idempotent: true, state };
    }
    if (!RESTING.includes(state.status)) throw new LockBusy();
    if (!wanted) throw new ReleaseError('invalid_request', op === 'rollback' ? '没有可回退的上一版本。' : '没有可用的更新。');
    const release = await acquireLock(store);
    try {
      await writeUpdateState(store, {
        status: 'checking', step: 'checking', direction: op, targetReleaseId: wanted, currentReleaseId: registry.activeReleaseId,
        lastRequest: { id: requestId, op, releaseId: wanted, at: new Date().toISOString() }, lastError: null, rejected: null, caddySwitched: false, temporalSwitched: false,
      });
      const target = await resolveTarget(registry, wanted);
      const activeRelease = registry.activeReleaseId ? registry.releases[registry.activeReleaseId] : undefined;
      if (op === 'apply' && activeRelease && compareVersions(target.manifest.version, activeRelease.version) <= 0)
        throw new ReleaseError('not_an_upgrade', `${target.releaseId} 不比当前版本新。`);
      if (op === 'rollback') {
        // Refused before any slot starts: a build that cannot read the current schema would only crash-loop on launch.
        const currentSchema = (await fetchVersion(registry.slots[registry.activeSlot].webPort))?.schemaVersion ?? null;
        const guard = rollbackCompatibility({ releaseId: target.releaseId, version: target.manifest.version, maxSchemaVersion: target.maxSchemaVersion }, currentSchema);
        if (!guard.compatible) throw new ReleaseError(guard.code, guard.message);
      }
      void pipeline(target, op).catch(() => undefined).finally(() => release());
      return { ok: true, accepted: true, state: await readUpdateState(store) };
    } catch (error) {
      await writeUpdateState(store, {
        status: 'failed', step: null, targetReleaseId: null,
        lastError: { code: error instanceof ReleaseError ? error.code : 'update_failed', message: error instanceof Error ? error.message : String(error) },
      }).catch(() => undefined);
      await release();
      throw error;
    }
  }

  const servedVersion = () => fetch(config.origin + '/api/system/version', { signal: AbortSignal.timeout(4000), headers: probeAuthHeaders() })
    .then(r => r.json() as Promise<{ releaseId?: string }>);
  const handler: UdsHandler = async request => {
    switch (request.op) {
      case 'status': {
        void resumeDrain().catch(() => undefined);
        const registry = await readRegistry(store);
        return { ok: true, authority: 'host-daemon', state: await readUpdateState(store), registry: publicRegistry(registry), rollback: await rollbackInfo(registry) };
      }
      case 'check': void resumeDrain().catch(() => undefined); return withLock(store, async () => {
        const registry = await readRegistry(store);
        return { ok: true, authority: 'host-daemon', ...(await check()), registry: publicRegistry(registry), rollback: await rollbackInfo(registry) };
      });
      case 'apply': return begin('apply', request);
      case 'rollback': return begin('rollback', request);
      default: throw new ReleaseError('invalid_request', '未知操作。');
    }
  };
  /** A daemon restarted mid-switch keeps the registry snapshot; the live probe decides which side survived. */
  const recover = async () => {
    const state = await readUpdateState(store);
    if (RESTING.includes(state.status)) { void resumeDrain().catch(() => undefined); return; }
    const registry = await readRegistry(store);
    const active = registry.activeReleaseId ? registry.releases[registry.activeReleaseId] : undefined;
    const targetId = state.targetReleaseId;
    const targetSlot = otherSlot(registry.activeSlot);
    const served = await servedVersion().catch(() => null);
    if (targetId && served?.releaseId === targetId) {
      let shouldRetireOld = false;
      if (registry.activeReleaseId !== targetId && registry.releases[targetId]) {
        await writeRegistry(store, {
          ...registry,
          activeSlot: targetSlot,
          activeReleaseId: targetId,
          previousReleaseId: registry.activeReleaseId,
          slots: {
            ...registry.slots,
            [targetSlot]: { ...registry.slots[targetSlot], releaseId: targetId, state: 'active' },
            [registry.activeSlot]: { ...registry.slots[registry.activeSlot], state: 'retiring' },
          },
        });
        shouldRetireOld = true;
      }
      await writeUpdateState(store, {
        status: 'ready_to_reload', step: null, currentReleaseId: targetId, targetReleaseId: null,
        caddySwitched: true, available: null, rejected: null,
        ...(shouldRetireOld ? { retirePending: { slot: registry.activeSlot, releaseId: registry.slots[registry.activeSlot].releaseId ?? active?.releaseId ?? '' } } : {}),
        lastError: state.lastError ?? { code: 'interrupted', message: '更新协调器在切换完成前重启；已核对当前入口为新版并补齐登记。' },
      });
      if (shouldRetireOld) void retireOld(registry.activeSlot, await oldBuildId(active)).catch(() => undefined);
      return;
    }
    if (active && served?.releaseId === active.releaseId) {
      let rollbackErr: unknown = null;
      if (state.temporalSwitched && config.temporal) {
        const prev = state.gates?.temporal;
        const restore = prev && typeof prev === 'object' && !Array.isArray(prev)
          ? prev as Record<string, string> : await oldBuildId(active);
        if (restore) {
          try { await config.temporal.setCurrent(restore, typeof restore === 'string' ? {} : restore); }
          catch (err) { rollbackErr = err; }
        }
      }
      if (registry.slots[targetSlot].releaseId === targetId || registry.slots[targetSlot].state === 'starting') {
        try {
          await stopSlot(targetSlot);
          const latest = await readRegistry(store);
          await writeRegistry(store, {
            ...latest,
            slots: { ...latest.slots, [targetSlot]: { ...latest.slots[targetSlot], releaseId: null, state: 'empty' } },
          });
        } catch (err) { rollbackErr ??= err; }
      }
      await writeUpdateState(store, {
        status: rollbackErr ? 'failed' : 'rolled_back', step: null, targetReleaseId: null,
        caddySwitched: false, temporalSwitched: false,
        lastError: state.lastError ?? {
          code: 'interrupted',
          message: rollbackErr
            ? `更新协调器重启后回退失败：${String(rollbackErr)}`
            : '更新协调器在切换完成前重启；已核对入口仍为旧版并清理孤儿槽位。',
        },
      });
      return;
    }
    await writeUpdateState(store, {
      status: 'failed', step: null, targetReleaseId: null, caddySwitched: false,
      lastError: state.lastError ?? {
        code: 'interrupted',
        message: `更新协调器重启后无法确认线上版本（当前：${served?.releaseId ?? '不可达'}）。`,
      },
    });
  };
  return { handler, recover, listen: () => listenUds(socketPath(store), handler) };
}

export async function runDaemon(config: DaemonConfig) {
  await fs.mkdir(path.join(config.store, 'logs'), { recursive: true });
  const daemon = createDaemon(config);
  await daemon.recover();
  const server = await daemon.listen();
  const stop = async () => {
    await new Promise<void>(done => server.close(() => done()));
    await fs.rm(socketPath(config.store), { force: true });
    process.exit(0);
  };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  console.log(JSON.stringify({ op: 'listening', socket: socketPath(config.store), pid: process.pid }));
}
