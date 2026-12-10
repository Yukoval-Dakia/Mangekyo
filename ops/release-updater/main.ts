import path from 'node:path';
import { defaultReleaseStore, ReleaseError } from './manifest.ts';
import { runDaemon } from './daemon.ts';
import { launchdAdapter, processAdapter } from './slot-manager.ts';
import { openTemporalControl } from './temporal.ts';
import { runContainerSupervisor } from './container-supervisor.ts';

// One update authority per deployment: never let two writers race for the same release store.
const configured = process.env.MANGEKYO_UPDATE_AUTHORITY?.trim();
const authority = configured || (process.env.MANGEKYO_CONTAINER_SUPERVISOR === '1' ? 'container-supervisor' : 'host-daemon');
if (authority !== 'container-supervisor' && authority !== 'host-daemon') {
  throw new ReleaseError('invalid_request', 'MANGEKYO_UPDATE_AUTHORITY 必须是 container-supervisor 或 host-daemon。');
}

if (authority === 'container-supervisor') {
  await runContainerSupervisor();
} else {
  const store = defaultReleaseStore();
  const origin = process.env.MANGEKYO_PUBLIC_ORIGIN || 'http://127.0.0.1:4317';
  const caddyAdmin = process.env.MANGEKYO_CADDY_ADMIN || '127.0.0.1:4332';
  const adapter = process.env.MANGEKYO_UPDATER_SLOT_ADAPTER === 'process' ? processAdapter(store) : launchdAdapter(store);
  if (process.env.MANGEKYO_UPDATER_SLOT_ADAPTER === 'process' && process.env.MANGEKYO_UPDATER_REHEARSAL !== '1')
    throw new ReleaseError('rehearsal_only', '受控进程槽位适配器仅限隔离演练（MANGEKYO_UPDATER_REHEARSAL=1）。');
  const temporalAddress = process.env.TEMPORAL_ADDRESS, prefix = process.env.MANGEKYO_TEMPORAL_DEPLOYMENT_PREFIX;
  const temporal = temporalAddress && prefix ? await openTemporalControl(temporalAddress, prefix, process.env.TEMPORAL_NAMESPACE || 'default') : null;
  const optionalMs = (name: string) => { const value = Number(process.env[name]); return Number.isFinite(value) && value > 0 ? value : undefined; };
  await runDaemon({ store, origin, caddyAdmin, adapter, temporal,
    retireDelayMs: optionalMs('MANGEKYO_UPDATER_RETIRE_DELAY_MS'), drainTimeoutMs: optionalMs('MANGEKYO_UPDATER_DRAIN_TIMEOUT_MS'), healthTimeoutMs: optionalMs('MANGEKYO_UPDATER_HEALTH_TIMEOUT_MS'),
    faultFile: process.env.MANGEKYO_UPDATER_REHEARSAL === '1' ? path.join(store, 'fault-after-switch') : undefined });
}
