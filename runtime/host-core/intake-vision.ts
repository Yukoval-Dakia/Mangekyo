import type { studioHost } from './identity.ts';
import {
  isWeakVisionModel, readVisionLlmConfigFromEnv, visionOcrEffectRecords, type VisionLlmConfig, type VisionOcrCallTelemetry,
} from '@mangekyo/executor-document-extraction/vision-ocr';
import type { CrossModuleWrites } from '../../kernel/src/commands/contracts.ts';
import type { CommandHooks, Db, DbTransaction, ReadTransaction, Tick } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { deletionWatermark } from '../../kernel/src/lifecycle.ts';
import { recordCompletedEffect, type WorkRef } from '../../kernel/src/work/index.ts';
import { completeVisionIntakeCommand, type IntakeExtraction } from '../../modules/capture/intake-values.ts';
import { visionIntakeDeriver, visionIntakeRoute, visionIntakeSlot } from '../../modules/capture/vision-paper-ocr.ts';
import { completeIntakeWorkCommand, enqueueIntakeWork, readPendingIntakeWork, sameIntakeWorkSnapshot, StoppedIntakeWork } from './intake-lifecycle.ts';
import { loadSettings } from './settings.ts';

export { visionIntakeRoute, visionIntakeSlot, type VisionOcrCallTelemetry };

export async function resolveVisionIntakeTarget(): Promise<{ config: VisionLlmConfig; route: string } | null> {
  const fromEnv = readVisionLlmConfigFromEnv();
  if (fromEnv) return { config: fromEnv, route: 'env' };
  for (const task of ['vision', 'preparation', 'companion'] as const) {
    const s = await loadSettings(task).catch(() => null);
    const explicitVision = s?.capabilities?.source === 'manual' || s?.capabilities?.source === 'endpoint';
    if (
      s?.baseUrl && s.model &&
      !(explicitVision && s.capabilities?.supportsVision === false) &&
      ((explicitVision && s.capabilities?.supportsVision === true) || !isWeakVisionModel(s.model))
    ) {
      return {
        config: {
          baseUrl: s.baseUrl,
          ...(s.apiKey && { apiKey: s.apiKey }),
          ...(s.protocol && { protocol: s.protocol }),
          model: s.model,
          ...(explicitVision && s.capabilities && { capabilities: s.capabilities }),
        },
        route: task,
      };
    }
  }
  return null;
}

export const resolveVisionIntakeConfig = async (): Promise<VisionLlmConfig | null> => (await resolveVisionIntakeTarget())?.config ?? null;
export const enqueueVisionIntake = (tx: DbTransaction, tick: Tick, intakeId: string) =>
  enqueueIntakeWork(tx, tick, visionIntakeSlot, visionIntakeDeriver, intakeId);
export async function readPendingVisionIntake(tx: ReadTransaction, ref: WorkRef) {
  const source = await readPendingIntakeWork(tx, ref, visionIntakeSlot, visionIntakeDeriver, 'vision_llm');
  return source && { ...source, watermark: await deletionWatermark(tx) };
}
export type VisionIntakeInput = NonNullable<Awaited<ReturnType<typeof readPendingVisionIntake>>>;

export async function authorizeVisionIntake(tx: ReadTransaction, ref: WorkRef, frozen: VisionIntakeInput) {
  const current = await readPendingVisionIntake(tx, ref);
  if (current?.watermark !== frozen.watermark || !sameIntakeWorkSnapshot(current, frozen, true))
    throw new StoppedIntakeWork();
}

export const completeVisionIntake = (
  db: Db, runtime: { modules: LoadedModule[]; crossModuleWrites: CrossModuleWrites }, hooks: CommandHooks,
  ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction, telemetry?: readonly VisionOcrCallTelemetry[],
) => completeIntakeWorkCommand(db, runtime, hooks, ref, input, extraction, {
  slotType: visionIntakeSlot, commandType: completeVisionIntakeCommand, stableTag: 'intake-vision-result',
  authorize: tx => authorizeVisionIntake(tx, ref, input),
  afterChanged: async (tx, tick) => {
    for (const record of visionOcrEffectRecords(input.material.ref.id, input.document.ref.rev, ref, telemetry ?? []))
      await recordCompletedEffect(tx, tick, record);
  },
});

export function guardedVisionFetch(
  host: Pick<ReturnType<typeof studioHost>, 'startLockedEffect'>,
  authorize: (tx: ReadTransaction) => Promise<void>, signal: AbortSignal,
  stopped: AbortController, send: typeof fetch = fetch,
): typeof fetch {
  return (input, init) => host.startLockedEffect(async tx => {
    try { await authorize(tx); }
    catch (error) {
      stopped.abort(error);
      throw error;
    }
    signal.throwIfAborted();
    init?.signal?.throwIfAborted();
    const started = send(input, init);
    void started.catch(() => undefined);
    return { started };
  }, ({ started }) => started);
}
