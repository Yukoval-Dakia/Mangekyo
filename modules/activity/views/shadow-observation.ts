import { optionalRecord } from './validation.ts';
import type { ShadowObservation } from './shadow-observation-values.ts';

export type ShadowObservationView = ShadowObservation & {
  readonly id: string; readonly rev: number; readonly sentence?: string; readonly assetId?: string;
};
export type ArtifactAudio = { readonly mediaType: 'audio/wav' | 'audio/mpeg' | 'audio/ogg'; readonly data: string };

function walkNodes(view: unknown, visit: (node: Record<string, unknown>) => boolean | void): void {
  const stack: unknown[] = [view];
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) stack.push(...current);
    else if (visit(current as Record<string, unknown>) === true) return;
    else stack.push(...Object.values(current));
  }
}

export function findAudioAsset(view: unknown, nodeId: string): { readonly assetId?: string; readonly label: string } | undefined {
  let found: { readonly assetId?: string; readonly label: string } | undefined;
  walkNodes(view, node => {
    if (node.id !== nodeId || (node.kind !== 'asset' && node.kind !== 'shadow')) return false;
    if (node.kind === 'asset' && node.media === 'audio' && typeof node.assetId === 'string' && typeof node.label === 'string') {
      found = { assetId: node.assetId, label: node.label };
    } else if (node.kind === 'shadow' && typeof node.label === 'string') {
      found = { label: node.label };
    }
    return true;
  });
  return found;
}

export function artifactAudioResult(input: unknown): ArtifactAudio | undefined {
  const value = optionalRecord(input);
  if (!value || (value.mediaType !== 'audio/wav' && value.mediaType !== 'audio/mpeg' && value.mediaType !== 'audio/ogg') ||
      typeof value.data !== 'string' || !value.data || value.data.length > 5_600_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.data)) {
    return undefined;
  }
  return { mediaType: value.mediaType, data: value.data };
}

export function audioAssetIds(view: unknown): Set<string> {
  const ids = new Set<string>();
  walkNodes(view, node => {
    if (node.kind === 'asset' && node.media === 'audio' && typeof node.assetId === 'string') ids.add(node.assetId);
  });
  return ids;
}
