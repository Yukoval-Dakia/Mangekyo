import { defineCommand, factId, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import { findAudioAsset } from '../views/shadow-observation.ts';
import {
  mountedArtifactType, saveShadowObservationCommand, shadowObservation, shadowObservationFactId, shadowObservationInput,
  shadowObservationPurpose, shadowObservationType,
} from '../views/shadow-observation-values.ts';
import { openFactOrNull, optionalRecord } from '../views/validation.ts';

export default defineCommand({
  type: saveShadowObservationCommand, destructive: true, requiredPurpose: shadowObservationPurpose,
  schema: { parse: shadowObservationInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const mount = await ctx.read.fact(factId(input.mountId),
      input.mountRev === undefined ? { mode: 'following' } : { mode: 'pinned', rev: input.mountRev });
    if (mount.type !== mountedArtifactType) throw new Error('跟读观察需要已挂载的作品版本。');
    if (!findAudioAsset(optionalRecord(mount.value)?.view, input.nodeId)) throw new Error('这个作品版本里没有这段示范音。');
    const data = shadowObservation({ ...input, mountRev: mount.ref.rev });
    const id = shadowObservationFactId(input.mountId, input.nodeId);
    const current = await openFactOrNull(ctx.read, id, { mode: 'following' }, isFactNotFound);
    if (current && current.type !== shadowObservationType) throw new Error('跟读观察类型不符。');
    if (current && JSON.stringify(shadowObservation(current.value)) === JSON.stringify(data)) return [];
    return current
      ? [{ kind: 'correct', id, expectedRev: current.ref.rev, data }]
      : [{ kind: 'create', id, factType: shadowObservationType, data, purpose: [shadowObservationPurpose], sticky: true }];
  },
});
