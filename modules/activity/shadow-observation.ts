import { factId, stableId, type FactId, type Revision } from '@mangekyo/kernel';
import { isPositiveRevision, isStorable, isUlid, optionalRecord, recordParser, textValue, unknownFieldsParser } from './validation.ts';

export const shadowObservationType = 'activity.shadowObservation';
export const saveShadowObservationCommand = 'activity.saveShadowObservation';
export const shadowObservationPurpose = 'teaching';
export const mountedArtifactType = 'content.mountedArtifact';
export const artifactAudioEffectLabel = 'artifact-audio';
export const assetIdPattern = /^[a-z][a-z0-9_-]{0,63}$/;

export type ShadowObservation = { readonly mountId: string; readonly mountRev: Revision; readonly nodeId: string; readonly note: string };
export type ShadowObservationInput = Omit<ShadowObservation, 'mountRev'> & { readonly mountRev?: Revision };
export type ShadowObservationView = ShadowObservation & {
  readonly id: string; readonly rev: number; readonly sentence?: string; readonly assetId?: string;
};
export type ArtifactAudio = { readonly mediaType: 'audio/wav' | 'audio/mpeg' | 'audio/ogg'; readonly data: string };

const inputKeys = ['mountId', 'mountRev', 'nodeId', 'note', 'requestId', 'deletionWatermark'] as const;
const record = recordParser(() => new Error('跟读观察格式无效。'));
const rejectUnknownFields = unknownFieldsParser(() => new Error('跟读观察携带多余字段。'));
const idText = (input: unknown, label: string): string => {
  if (typeof input !== 'string' || !isStorable(input) || !input.trim() || input.length > 64) throw new Error(`${label}无效。`);
  return input.trim();
};

export const shadowObservationFactId = (mountId: string, nodeId: string): FactId =>
  factId(stableId('shadow-observation', mountId, nodeId));

export const note = (input: unknown): string =>
  textValue(input, reason => new Error(reason === 'length' ? '观察最多 240 字。' : '观察文字无效。'),
    { limit: 240, requireNonempty: false, preserveWhitespace: false, storageBeforeLength: true });

export function shadowObservation(input: unknown): ShadowObservation {
  const { mountId, mountRev, nodeId, note: rawNote } = record(input);
  if (!isPositiveRevision(mountRev)) throw new Error('作品版本无效。');
  if (!isUlid(idText(mountId, '作品挂载标识'))) throw new Error('作品挂载标识无效。');
  return { mountId: mountId as string, mountRev, nodeId: idText(nodeId, '音频块标识'), note: note(rawNote) };
}

export function shadowObservationInput(input: unknown): ShadowObservationInput {
  const value = record(input);
  rejectUnknownFields(value, inputKeys);
  if (value.mountRev !== undefined && !isPositiveRevision(value.mountRev)) throw new Error('作品版本无效。');
  return {
    mountId: idText(value.mountId, '作品挂载标识'), ...(value.mountRev === undefined ? {} : { mountRev: value.mountRev }),
    nodeId: idText(value.nodeId, '音频块标识'), note: note(value.note),
  };
}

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
