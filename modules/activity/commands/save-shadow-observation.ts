import { defineCommand, factId, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import {
  findAudioAsset, mountedArtifactType, saveShadowObservationCommand, shadowObservation, shadowObservationFactId,
  shadowObservationInput, shadowObservationPurpose, shadowObservationType,
} from '../shadow-observation.ts';

export default defineCommand({
  type: saveShadowObservationCommand,
  destructive: true,
  requiredPurpose: shadowObservationPurpose,
  schema: { parse: shadowObservationInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const mount = input.mountRev === undefined
      ? await ctx.read.fact(factId(input.mountId), { mode: 'following' })
      : await ctx.read.fact(factId(input.mountId), { mode: 'pinned', rev: input.mountRev });
    if (mount.type !== mountedArtifactType) throw new Error('跟读观察需要已挂载的作品版本。');
    const view = mount.value && typeof mount.value === 'object' && !Array.isArray(mount.value) ? (mount.value as Record<string, unknown>).view : undefined;
    const node = findAudioAsset(view, input.nodeId);
    if (!node) throw new Error('这个作品版本里没有这段示范音。');
    const data = shadowObservation({ ...input, mountRev: mount.ref.rev, assetId: node.assetId, sentence: node.label });
    const id = shadowObservationFactId(input.mountId, input.nodeId);
    const current = await ctx.read.fact(id, { mode: 'following' }).catch(error => {
      if (isFactNotFound(error)) return undefined;
      throw error;
    });
    if (current && current.type !== shadowObservationType) throw new Error('跟读观察类型不符。');
    const previous = current ? shadowObservation(current.value) : undefined;
    if (previous && JSON.stringify(previous) === JSON.stringify(data)) return [];
    return current
      ? [{ kind: 'correct', id, expectedRev: current.ref.rev, data }]
      : [{ kind: 'create', id, factType: shadowObservationType, data, purpose: [shadowObservationPurpose], sticky: true }];
  },
});
