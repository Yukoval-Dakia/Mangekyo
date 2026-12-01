import { factId, stableId, type FactId, type Revision } from '@mangekyo/kernel';
import { unknownFieldsParser } from './validation.ts';

/**
 * 跟读观察：学习者听完一段示范音、录过一遍后，本人写下的具体调整。
 * 引用固定到作品挂载的某个版本与其中一个音频块；录音本身只留在浏览器内存，不进入事实。
 * 示范原句不冗余进事实：展示时从仍可读的挂载版本实时提取，材料撤权或永久删除后不落盘残留。
 */
export const shadowObservationType = 'activity.shadowObservation';
export const saveShadowObservationCommand = 'activity.saveShadowObservation';
export const shadowObservationPurpose = 'teaching';
/** 作品挂载事实（命令是 `content.mountArtifact`，事实类型带 -ed）。 */
export const mountedArtifactType = 'content.mountedArtifact';
export const artifactAudioEffectLabel = 'artifact-audio';
export const assetIdPattern = /^[a-z][a-z0-9_-]{0,63}$/;

const noteLimit = 240;
const ulid = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export type ShadowObservation = {
  readonly mountId: string;
  readonly mountRev: Revision;
  readonly nodeId: string;
  readonly note: string;
};

export type ShadowObservationInput = {
  readonly mountId: string;
  /** 省略时按当前版本固定。 */
  readonly mountRev?: Revision;
  readonly nodeId: string;
  readonly note: string;
};

// The host-level idempotency key and offline deletion watermark ride along but never enter the fact.
const inputKeys = ['mountId', 'mountRev', 'nodeId', 'note', 'requestId', 'deletionWatermark'] as const;

export const shadowObservationFactId = (mountId: string, nodeId: string): FactId => factId(stableId('shadow-observation', mountId, nodeId));

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('跟读观察格式无效。');
  return input as Record<string, unknown>;
}

const rejectUnknownFields = unknownFieldsParser(() => new Error('跟读观察携带多余字段。'));

function idText(input: unknown, label: string): string {
  if (typeof input !== 'string' || !input.isWellFormed() || !input.trim() || input.length > 64 || input.includes('\0')) throw new Error(`${label}无效。`);
  return input.trim();
}

export function note(input: unknown): string {
  if (typeof input !== 'string' || !input.isWellFormed() || input.includes('\0')) throw new Error('观察文字无效。');
  const value = input.trim();
  if (value.length > noteLimit) throw new Error(`观察最多 ${noteLimit} 字。`);
  return value;
}

export function shadowObservation(input: unknown): ShadowObservation {
  const value = record(input);
  const mountRev = value.mountRev;
  if (typeof mountRev !== 'number' || !Number.isSafeInteger(mountRev) || mountRev < 1) throw new Error('作品版本无效。');
  if (!ulid.test(idText(value.mountId, '作品挂载标识'))) throw new Error('作品挂载标识无效。');
  return {
    mountId: value.mountId as string,
    mountRev: mountRev as Revision,
    nodeId: idText(value.nodeId, '音频块标识'),
    note: note(value.note),
  };
}

export function shadowObservationInput(input: unknown): ShadowObservationInput {
  const value = record(input);
  rejectUnknownFields(value, inputKeys);
  const mountRev = value.mountRev === undefined ? undefined : value.mountRev;
  if (mountRev !== undefined && (typeof mountRev !== 'number' || !Number.isSafeInteger(mountRev) || mountRev < 1)) throw new Error('作品版本无效。');
  return {
    mountId: idText(value.mountId, '作品挂载标识'),
    ...(mountRev === undefined ? {} : { mountRev: mountRev as Revision }),
    nodeId: idText(value.nodeId, '音频块标识'),
    note: note(value.note),
  };
}

/** 在挂载的作品视图里找到某个音频块；接受 media 为 audio 的 asset 节点与文字锚定的 shadow 节点。 */
export function findAudioAsset(view: unknown, nodeId: string): { readonly assetId?: string; readonly label: string } | undefined {
  const stack: unknown[] = [view];
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) { stack.push(...current); continue; }
    const node = current as Record<string, unknown>;
    if (node.kind === 'asset' && node.id === nodeId) {
      if (node.media !== 'audio' || typeof node.assetId !== 'string' || typeof node.label !== 'string') return undefined;
      return { assetId: node.assetId, label: node.label };
    }
    if (node.kind === 'shadow' && node.id === nodeId) {
      if (typeof node.label !== 'string') return undefined;
      return { label: node.label };
    }
    stack.push(...Object.values(node));
  }
  return undefined;
}

export type ShadowObservationView = ShadowObservation & {
  readonly id: string;
  readonly rev: number;
  /** 读取时从挂载版本实时提取；音频块已不在挂载里时省略。 */
  readonly sentence?: string;
  readonly assetId?: string;
};

/** 示范音字节在效果账本里的回执形状；由示范音生成方写入，这里只读取。 */
export type ArtifactAudio = { readonly mediaType: 'audio/wav' | 'audio/mpeg' | 'audio/ogg'; readonly data: string };

export function artifactAudioResult(input: unknown): ArtifactAudio | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const value = input as Record<string, unknown>;
  if ((value.mediaType !== 'audio/wav' && value.mediaType !== 'audio/mpeg' && value.mediaType !== 'audio/ogg') ||
      typeof value.data !== 'string' || !value.data || value.data.length > 5_600_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.data)) return undefined;
  return { mediaType: value.mediaType, data: value.data };
}

/** 作品视图里全部音频块的资产标识，供示范音读取方核对引用。 */
export function audioAssetIds(view: unknown): Set<string> {
  const ids = new Set<string>(), stack: unknown[] = [view];
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) { stack.push(...current); continue; }
    const node = current as Record<string, unknown>;
    if (node.kind === 'asset' && node.media === 'audio' && typeof node.assetId === 'string') ids.add(node.assetId);
    stack.push(...Object.values(node));
  }
  return ids;
}
