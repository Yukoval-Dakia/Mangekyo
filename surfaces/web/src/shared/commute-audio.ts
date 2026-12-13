export type CommuteClip = {
  readonly segmentId: string;
  readonly spokenText: string;
};

export type CommuteSegment = CommuteClip & {
  readonly retrievalCue?: {
    readonly promptText: string;
    readonly pauseSec: number;
    readonly revealText: string;
  };
};

export type CommuteMode = 'recall' | 'listen';

export function commuteClips(segment: CommuteSegment, mode: CommuteMode): [CommuteClip] | [CommuteClip, CommuteClip] {
  const { segmentId, retrievalCue } = segment;
  if (mode === 'listen' || !retrievalCue) return [segment];
  return [
    { segmentId: `${segmentId}:prompt`, spokenText: retrievalCue.promptText },
    { segmentId: `${segmentId}:reveal`, spokenText: retrievalCue.revealText },
  ];
}
