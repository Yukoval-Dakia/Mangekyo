import {
  createCommandReadContext, manifestFactInputs, readAvailable, recordCompletedEffect,
  type CandidateHooks, type DbTransaction, type FactSnapshot, type JsonObject,
  type Manifest, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { carePauseTtlMs } from '@mangekyo/module-companion/views/care-pause';
import { researchPurpose, researchSettings } from '@mangekyo/module-companion/views/research';
import {
  silentCompletionLabels, type SilentBasisRef, type SilentCompletion,
} from '@mangekyo/module-plan/views/silent-action-receipts';
import { readCarePauseStatus } from './care-pause.ts';
import { researchSettingsId, stableId } from './identity.ts';

export const silentFactRef = ({ ref, accessEpoch }: FactSnapshot): SilentBasisRef => ({
  id: ref.id, rev: ref.rev, accessEpoch,
});

export async function readSilentActionGate(tx: ReadTransaction, now: number) {
  const care = await readCarePauseStatus(tx, now);
  const settings = await readAvailable(() =>
    createCommandReadContext(tx, researchPurpose).fact(researchSettingsId, { mode: 'following' }));
  const disabled = settings !== undefined && !researchSettings(settings.value).enabled;
  return {
    paused: care.active || disabled,
    careActive: care.active,
    careStartedAt: care.active && care.expiresAt ? Date.parse(care.expiresAt) - carePauseTtlMs : now,
    disabled,
  };
}

export async function recordSilentCompletion(
  tx: DbTransaction, tick: Tick, kind: SilentCompletion, ownerId: string, key: string,
  basis: readonly SilentBasisRef[], result: JsonObject,
) {
  if (!basis.length) return;
  const completedAtMs = Date.now();
  if ((await readSilentActionGate(tx, completedAtMs)).paused) return;
  const label = silentCompletionLabels[kind];
  await recordCompletedEffect(tx, tick, {
    ownerKind: kind === 'intake' ? 'session' : 'derivation', ownerId, stepKey: label, label,
    input: { key: stableId('silent-action', key), basis: basis.map(ref => ({ ...ref })) },
    result: { ...result, completedAtMs },
  });
}

export function withSilentCompletion(
  hooks: CandidateHooks, kind: Exclude<SilentCompletion, 'intake'>, manifest: Manifest, result: JsonObject,
): CandidateHooks {
  return {
    ...hooks,
    async onSlotChanged(tx, tick, change) {
      await hooks.onSlotChanged(tx, tick, change);
      if (change.kind !== 'effective') return;
      const inputs = await manifestFactInputs(tx, manifest.inputs);
      const basis = inputs.map(({ id, rev, accessEpoch }) => ({ id, rev: rev as Revision, accessEpoch }));
      await recordSilentCompletion(tx, tick, kind, change.id, change.slot.key, basis, result);
    },
  };
}
