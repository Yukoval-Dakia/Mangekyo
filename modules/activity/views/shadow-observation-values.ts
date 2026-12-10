import { factId, stableId, type FactId, type Revision } from '@mangekyo/kernel';
import { isPositiveRevision, isStorable, isUlid, recordParser, textValue, unknownFieldsParser } from './validation.ts';

export const shadowObservationType = 'activity.shadowObservation';
export const saveShadowObservationCommand = 'activity.saveShadowObservation';
export const shadowObservationPurpose = 'teaching';
export const mountedArtifactType = 'content.mountedArtifact';
export const artifactAudioEffectLabel = 'artifact-audio';
export const assetIdPattern = /^[a-z][a-z0-9_-]{0,63}$/;

export type ShadowObservation = { readonly mountId: string; readonly mountRev: Revision; readonly nodeId: string; readonly note: string };
export type ShadowObservationInput = Omit<ShadowObservation, 'mountRev'> & { readonly mountRev?: Revision };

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
