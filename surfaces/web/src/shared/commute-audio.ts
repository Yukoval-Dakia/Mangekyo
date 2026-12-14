import { isRecord, isUlid } from './safe-values';

export type CommuteBookmarkRequest = {
  readonly requestId: string;
  readonly deletionWatermark: string;
  readonly commute: { readonly segmentId: string; readonly timeZone: string; readonly at: string; readonly basis: string };
};

export type CommuteBookmark = {
  readonly segmentId: string; readonly title: string; readonly savedAt: string;
  readonly queueId?: string; readonly spokenText: string; readonly persisted?: 'saved' | 'queued' | undefined;
};
export type BookmarkResult = 'saved' | 'expired' | 'rejected' | 'discarded';
export const commuteBookmarksKey = (timeZone: string, generation: string) => `commute-bookmarks:${timeZone}:${generation}`;

export function settleBookmarks(items: CommuteBookmark[], queueId: string, result: BookmarkResult): CommuteBookmark[] {
  const pending = (b: CommuteBookmark) => b.queueId === queueId && b.persisted === 'queued';
  if (!items.some(pending)) return items;
  return result === 'saved'
    ? items.map(b => pending(b) ? { ...b, persisted: 'saved' } : b)
    : items.filter(b => !pending(b));
}

// 同段共用服务端命令，但旧的授权或内容依据不能占用新版的本地队列位置。
export const bookmarkQueueId = (request: CommuteBookmarkRequest) => request.requestId + ':' + request.commute.basis;

export function confirmsBookmark(receipt: unknown, requestId: string): receipt is { id: string } {
  return isRecord(receipt) && receipt.requestId === requestId && isUlid(receipt.id) && receipt.rev === 1;
}

export type CommuteClip = {
  readonly segmentId: string;
  readonly spokenText: string;
};

export type CommuteSegment = CommuteClip & {
  readonly retrievalCue?: {
    readonly promptText: string;
    readonly pauseSec: number;
    readonly revealText: string;
    readonly narrationText?: string;
  };
};

export type CommuteMode = 'recall' | 'listen';

// 带口诀的揭晓只在本次页面内显示，云端语音和离线副本只保留原判据。
export function withoutPersonalReveal<T extends CommuteSegment>(segment: T): T {
  const cue = segment.retrievalCue;
  if (cue?.narrationText === undefined) return segment;
  return { ...segment, retrievalCue: { ...cue, revealText: cue.narrationText } };
}

export function commuteClips(segment: CommuteSegment, mode: CommuteMode): [CommuteClip] | [CommuteClip, CommuteClip] {
  const { segmentId, spokenText, retrievalCue } = withoutPersonalReveal(segment);
  if (mode === 'listen' || !retrievalCue) return [{ segmentId, spokenText }];
  return [
    { segmentId: `${segmentId}:prompt`, spokenText: retrievalCue.promptText },
    { segmentId: `${segmentId}:reveal`, spokenText: retrievalCue.revealText },
  ];
}
