import { api, apiFetch, apiPost, submissionId } from '../api';

export type ShadowRating = 'correct' | 'needs_work';
export type ShadowObservationView = {
  readonly id: string;
  readonly rev: number;
  readonly mountId: string;
  readonly mountRev: number;
  readonly nodeId: string;
  readonly assetId?: string | undefined;
  readonly sentence?: string | undefined;
  readonly note: string;
  readonly selfAssessment?: { readonly rating: ShadowRating };
};

type ObservationList = readonly ShadowObservationView[];

export function fetchShadowObservations(mountId: string): Promise<ObservationList> {
  return api<ObservationList>(`/activities/shadow-observations?mountId=${encodeURIComponent(mountId)}`);
}

export function saveShadowObservation(
  input: { readonly mountId: string; readonly nodeId: string } & ({ readonly note: string } | { readonly rating: ShadowRating }),
): Promise<{ readonly observation: ShadowObservationView | null; readonly difference?: string }> {
  return apiPost<{ observation: ShadowObservationView | null; difference?: string }>('/activities/shadow-observations', {
    requestId: submissionId(),
    ...input,
  });
}

// One resolver identity per session: consumers put it in effect dependencies, and an
// unstable reference would silently stop an in-progress recording on every parent re-render.
const assetResolvers = new Map<string, (assetId: string) => Promise<Blob | null>>();

/** 示范音字节：只从本站效果账本读取；拿不到就当没有，不在前端伪造。 */
export function artifactAssetResolver(sessionId: string) {
  let resolver = assetResolvers.get(sessionId);
  if (!resolver) {
    resolver = async (assetId: string): Promise<Blob | null> => {
      const res = await apiFetch(`/api/artifacts/assets/${encodeURIComponent(assetId)}?session=${encodeURIComponent(sessionId)}`, { emitAuth: false });
      return res.ok ? res.blob() : null;
    };
    assetResolvers.set(sessionId, resolver);
  }
  return resolver;
}

/** 浏览器支持的录音 MIME；没有 MediaRecorder 时返回 null，界面退化为只听示范。 */
export function recordingMimeType(): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((t) => MediaRecorder.isTypeSupported(t)) ?? null;
}

/** 开始录音：再次点按或到达上限时停止，产出只在本页内存里的 Blob；停止后由调用方立即释放麦克风轨道。 */
export function openRecorder(
  stream: MediaStream,
  mimeType: string,
  onStop: (blob: Blob, failed: boolean) => void,
  maxMs = 20_000,
) {
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks: BlobPart[] = [];
  const timer = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, maxMs);
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  let settled = false;
  const settle = (blob: Blob, failed: boolean) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    onStop(blob, failed);
  };
  recorder.onstop = () => settle(new Blob(chunks, { type: recorder.mimeType || mimeType || 'audio/webm' }), false);
  recorder.onerror = () => settle(new Blob(chunks), true);
  recorder.start();
  return { stop: () => { if (recorder.state === 'recording') recorder.stop(); } };
}

export const stopStream = (stream: MediaStream | null) => stream?.getTracks().forEach((t) => t.stop());

/** 用 Web Audio 解码与播放：两路声音共用一个上下文，交替连播不需要两个 <audio> 互相等待。 */
export async function decodeAudio(context: AudioContext, blob: Blob): Promise<AudioBuffer | null> {
  try { return await context.decodeAudioData(await blob.arrayBuffer()); } catch { return null; }
}

export function playBuffer(context: AudioContext, buffer: AudioBuffer, onEnded: () => void): () => void {
  let cancelled = false;
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.onended = onEnded;
  void context.resume()
    .then(() => {
      if (cancelled || context.state === 'closed') return;
      try { source.start(); } catch { if (!cancelled) onEnded(); }
    })
    .catch(() => { if (!cancelled) onEnded(); });
  return () => {
    cancelled = true;
    source.onended = null;
    try { source.stop(); } catch { /* already ended */ }
  };
}
