import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, formatLearnerError, remember } from '../api';
import { observedDeletionWatermark, recordNewSubmission, synchronizeDeletion } from '../deletion-watermark';
import { Icon } from '../icons';
import { readGuardedValue, subscribeQueueChanged } from '../offline/client-store';
import {
  beginBookmarkSave, briefingKey, cacheBriefing, cancelBookmarkSave, expiredKey, hasExpiredRequest, removeBookmark, saveBookmark,
} from '../offline/commute-bookmarks';
import type { OutboxReplayEvent } from '../offline/offline-outbox';
import { cloudAudioPlayer, offlineCommuteExpiry, saveOfflineCommute } from '../shared/cloud-tts';
import {
  bookmarkQueueId, commuteBookmarksKey, commuteClips, confirmsBookmark, withoutPersonalReveal,
  type CommuteBookmark, type CommuteBookmarkRequest, type CommuteClip, type CommuteMode,
} from '../shared/commute-audio';
import { setPendingCompanionDraft } from '../shell/desk-lens-events';
import { Banner, Button, Chip, Disclosure, SurfaceCard } from '../ui';
import { CommuteBookmarks } from './CommuteBookmarks';
import type { CommuteAudioBriefing, PocketCheatSheetData } from './today-types';

const MODE_KEY = 'mangekyo:commute-mode';
const SPEED_KEY = 'mangekyo:commute-speed';
const COMMUTE_SPEEDS = [1, 1.25, 1.5] as const;
type CommuteSpeed = (typeof COMMUTE_SPEEDS)[number];
type Position = { index: number; reading: boolean } | null;
type BookmarkToast = { text: string; tone?: 'sage' | 'danger'; href?: string; queued?: string };
const playingIndex = (position: Position) => position && !position.reading ? position.index : null;
export type TtsNotice = { text: string; unconfigured: boolean };
export type CommuteBookmarkReceipt = {
  readonly status: 'saved' | 'queued'; readonly title: string; readonly localChanged: boolean; readonly noteId?: string;
};

const silently = (fn: () => void) => { try { fn(); } catch { /* ignore */ } };

function bookmarkTarget(data: CommuteAudioBriefing, index: number | null, zone: string, generation: string) {
  if (index === null || !Number.isInteger(index)) return;
  const segment = data.segments[index];
  if (!segment) return;
  const request = data.bookmarks?.[segment.segmentId];
  if (!request || request.commute.segmentId !== segment.segmentId || request.commute.timeZone !== zone ||
      request.deletionWatermark !== generation || !request.requestId || !request.commute.basis ||
      !Number.isFinite(Date.parse(request.commute.at))) return;
  return { segment, request };
}

export async function persistCommuteBookmark(
  segment: CommuteAudioBriefing['segments'][number],
  request: CommuteBookmarkRequest | undefined,
  offline: boolean,
  allowQueue = true,
): Promise<CommuteBookmarkReceipt> {
  if (!request || request.commute.segmentId !== segment.segmentId) throw new Error('请联网重新打开这期串讲。');
  const online = !offline && navigator.onLine;
  // 另一设备可能刚执行过删除。先向服务端确认新代次，绝不把旧引用改绑到新水位。
  if (request.deletionWatermark !== observedDeletionWatermark()) {
    if (online) await synchronizeDeletion();
    if (request.deletionWatermark !== observedDeletionWatermark()) throw new Error('请联网重新打开这期串讲。');
  }
  const title = `通勤书签 · ${segment.title}`.slice(0, 200);
  const id = recordNewSubmission(request.requestId);
  const savedAt = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const item = { title: segment.title, spokenText: segment.spokenText, savedAt };
  const token = online ? await beginBookmarkSave(request) : undefined;
  if (token) {
    try {
      const saved = await api('/organizer/notes', { method: 'POST', body: request });
      if (!confirmsBookmark(saved, id)) throw new Error('书签保存结果待核对。');
      const localChanged = await saveBookmark(request, { ...item, persisted: 'saved' }, token).catch(() => false);
      return { status: 'saved', title, noteId: saved.id, localChanged };
    } catch (error) {
      if (error instanceof ApiError || observedDeletionWatermark() !== request.deletionWatermark) {
        await cancelBookmarkSave(request, token, error instanceof ApiError && error.status === 410).catch(() => {});
        throw error;
      }
    }
  }
  if (!allowQueue) {
    if (token) await cancelBookmarkSave(request, token, false).catch(() => {});
    throw new Error('暂时无法核对本机串讲，请联网后重试。');
  }
  const localChanged = await saveBookmark(request, { ...item, persisted: 'queued' }, token);
  return { status: 'queued', title, localChanged };
}

// 即使段名和声音相同，新依据也不能复用旧授权下载的音频。
const commuteEpisode = (data: CommuteAudioBriefing, timeZone: string) =>
  [data.version, timeZone, ...data.segments.map(({ segmentId }) => {
    const request = data.bookmarks?.[segmentId];
    return request ? bookmarkQueueId(request) : segmentId;
  })].join(':');
const fetchCommuteAudio = (timeZone: string, signal: AbortSignal) =>
  api<CommuteAudioBriefing>(`/today/commute-audio?timeZone=${encodeURIComponent(timeZone)}`, { signal, cache: 'no-store' });

function readCommuteMode(): CommuteMode {
  try {
    return localStorage.getItem(MODE_KEY) === 'listen' ? 'listen' : 'recall';
  } catch {
    return 'recall';
  }
}

function readCommuteSpeed(): CommuteSpeed {
  let saved: number | null = null;
  silently(() => { saved = Number(localStorage.getItem(SPEED_KEY)); });
  return COMMUTE_SPEEDS.find(r => r === saved) ?? 1;
}

export function TtsStatusLine({ notice }: { notice: TtsNotice }) {
  if (!notice.text) return null;
  return (
    <p role="status" className="tv2-muted">
      {notice.text}
      {notice.unconfigured && <a href="/settings" className="tv2-inline-link">前往设置配置云端语音</a>}
    </p>
  );
}

export function TodayCommuteAudio({
  timeZone, offline, generation, onCompanionHandoff, onStartSpeaking,
}: {
  timeZone: string; offline: boolean; generation: string;
  onCompanionHandoff: (title: string, text: string, topic?: string) => void; onStartSpeaking?: () => void;
}) {
  const [sheet, setSheet] = useState({ loading: false, error: '', data: null as PocketCheatSheetData | null });
  const [audio, setAudio] = useState({ loading: false, error: '', savingOffline: false, saveError: '', savedUntil: 0 });
  const [briefing, setBriefing] = useState<CommuteAudioBriefing | null>(null);
  const [position, setPosition] = useState<Position>(null);
  const playingIdx = playingIndex(position);
  const [paused, setPaused] = useState(false);
  const [mode, setMode] = useState<CommuteMode>(readCommuteMode);
  const [prompting, setPrompting] = useState(false);
  const [speechRate, setSpeechRate] = useState<CommuteSpeed>(readCommuteSpeed);
  const [bookmarks, setBookmarks] = useState<CommuteBookmark[]>([]);
  const controls = useRef<HTMLDivElement>(null);
  const [bookmarkToast, setBookmarkToast] = useState<BookmarkToast | null>(null);
  const [ttsNotice, setTtsNotice] = useState<TtsNotice>({ text: '', unconfigured: false });

  const bookmarksKey = commuteBookmarksKey(timeZone, generation);
  const [expired, setExpired] = useState(false);
  const denied = useRef(new Set<string>());
  const deniedKey = expiredKey(timeZone, generation);
  const loadAbort = useRef<AbortController | null>(null);
  const saveAbort = useRef<AbortController | null>(null);
  const download = useRef<AbortController | null>(null);
  const playSequence = useRef(0);
  const pauseSequence = useRef(0);
  const liveRef = useRef({ briefing, position, paused, speechRate, mode, bookmarks });
  liveRef.current = { briefing, position, paused, speechRate, mode, bookmarks };

  const moveTo = useCallback((next: Position) => {
    liveRef.current.position = next;
    setPosition(next);
  }, []);

  const patchAudio = (patch: Partial<typeof audio>) => setAudio(prev => ({ ...prev, ...patch }));
  const notifyTts = (text: string, unconfigured = false) => setTtsNotice({ text, unconfigured });
  const stopSpeech = useCallback(() => {
    playSequence.current += 1;
    moveTo(null);
    cloudAudioPlayer.stop();
    notifyTts('');
    setPrompting(false);
    setPaused(false);
  }, [moveTo]);

  const invalidate = useCallback((ids: readonly string[]) => {
    for (const id of ids) denied.current.add(id);
    if (liveRef.current.bookmarks.some(item => item.queueId && ids.includes(item.queueId))) {
      setBookmarks(items => items.filter(item => !item.queueId || !ids.includes(item.queueId)));
    }
    const current = liveRef.current.briefing;
    if (!current || !hasExpiredRequest(current, ids)) return;
    liveRef.current.briefing = null;
    if (playingIndex(liveRef.current.position) !== null) stopSpeech();
    else {
      moveTo(null);
      notifyTts('');
    }
    // 只有已经开始的语音下载绑定当前节目。仍在取回或核验的简报按自己的依据裁决。
    download.current?.abort();
    download.current = null;
    setBriefing(null);
    setExpired(true);
    setBookmarkToast(null);
    patchAudio({ loading: false, savingOffline: false, saveError: '', savedUntil: 0, error: '' });
  }, [moveTo, stopSpeech]);

  // 失效通知可能晚于读取。加载与离线预取都按事务读到的依据复核当前播放器。
  async function acceptBriefing(data: CommuteAudioBriefing | null, signal: AbortSignal, fromCache = false) {
    const copy = fromCache || !data ? data : { ...data, segments: data.segments.map(withoutPersonalReveal) };
    const result = copy && !hasExpiredRequest(copy, [...denied.current])
      ? await cacheBriefing(timeZone, generation, copy, signal, fromCache)
      : null;
    const ids = result?.denied ?? await readGuardedValue<string[]>(deniedKey, generation) ?? [];
    if (signal.aborted || observedDeletionWatermark() !== generation) return false;
    const allowed = !!data && result?.status === 'accepted' &&
      !hasExpiredRequest(data, [...denied.current, ...ids]);
    invalidate(ids);
    if (result?.status === 'stale') throw new Error('串讲已有更新，请重新获取。');
    return allowed;
  }

  // 媒体键、自动续段和离线复播都可能发生在跨页通知到达之前。
  const checkPlayback = useCallback(async (data: CommuteAudioBriefing, sequence: number) => {
    const current = () => liveRef.current.briefing === data && playSequence.current === sequence;
    try {
      const ids = await readGuardedValue<string[]>(deniedKey, generation);
      if (!current()) return false;
      if (observedDeletionWatermark() !== generation) {
        stopSpeech();
        return false;
      }
      if (ids) invalidate(ids);
      return current();
    } catch {
      if (current()) {
        stopSpeech();
        notifyTts('暂时无法核对串讲，请重试。');
      }
      return false;
    }
  }, [deniedKey, generation, invalidate, stopSpeech]);

  const setPlaybackPaused = useCallback(async (nextPaused: boolean) => {
    const data = liveRef.current.briefing;
    if (!data || playingIndex(liveRef.current.position) === null) return;
    // 暂停立即生效，较早的继续请求即使通过异步复核也不能覆盖后续操作。
    const action = ++pauseSequence.current;
    liveRef.current.paused = nextPaused;
    setPaused(nextPaused);
    if (nextPaused) cloudAudioPlayer.pause();
    if (!await checkPlayback(data, playSequence.current)) return;
    if (!nextPaused && action === pauseSequence.current && playingIndex(liveRef.current.position) !== null) cloudAudioPlayer.resume();
  }, [checkPlayback]);

  useEffect(() => {
    let revision = 0;
    remember('commute-bookmarks', null);
    remember('commute-briefing-cache', null);
    const refresh = () => {
      const expected = ++revision;
      const current = () => revision === expected && observedDeletionWatermark() === generation;
      void readGuardedValue<string[]>(deniedKey, generation).then(async ids => {
        if (!ids?.length || !current()) return;
        invalidate(ids);
        if (liveRef.current.briefing) return;
        // 刷新后恢复失效入口，但不能让旧拒绝记录遮住另一页已取得的新节目。
        const cached = await readGuardedValue<CommuteAudioBriefing>(briefingKey(timeZone, generation), generation);
        if (current() && !liveRef.current.briefing) setExpired(!cached || hasExpiredRequest(cached, [...denied.current]));
      }).catch(() => {});
      void readGuardedValue<CommuteBookmark[]>(bookmarksKey, generation).then(items => {
        if (current()) setBookmarks((items ?? []).filter(item => !item.queueId || !denied.current.has(item.queueId)));
      }).catch(() => {});
    };
    const unsubscribe = subscribeQueueChanged(detail => {
      refresh();
      const event = detail as OutboxReplayEvent | null;
      if (event?.commandKind !== 'commute-bookmark' || (event.timeZone && event.timeZone !== timeZone)) return;
      if (event.result === 'expired') return invalidate([event.queueId]);
      if (observedDeletionWatermark() !== generation) return;
      const pending = liveRef.current.bookmarks.some(b => b.queueId === event.queueId && b.persisted === 'queued');
      setBookmarkToast(prev => {
        if (prev ? prev.queued !== event.queueId : !pending) return prev;
        if (event.result === 'saved') return { tone: 'sage', text: '通勤书签已同步。', href: '/notes' };
        if (event.result === 'rejected') return { tone: 'danger', text: '书签同步失败，请重新打开串讲后再试。' };
        return { text: '已取消同步这段串讲。' };
      });
    });
    window.addEventListener('pageshow', refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    refresh();
    return () => {
      revision++;
      unsubscribe();
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [bookmarksKey, deniedKey, generation, invalidate, timeZone]);

  const bookmarkSegment = useCallback(
    async (data: CommuteAudioBriefing, index: number | null) => {
      const current = () => liveRef.current.briefing === data && observedDeletionWatermark() === generation;
      if (!current()) return;
      const target = bookmarkTarget(data, index, timeZone, generation);
      if (!target) return;
      const { segment, request } = target;
      setBookmarkToast({ text: `正在保存「${segment.title}」…` });
      try {
        // 下一曲会立即切段，按触发时的目标保存。另一页可能已撤下同一期的其他段。
        // 本机库不可读时只走在线授权复核，不能把未核对的请求转入离线队列。
        const ids = await readGuardedValue<string[]>(deniedKey, generation).catch(() => undefined);
        if (!current()) return;
        if (Array.isArray(ids)) invalidate(ids);
        if (!current()) return;
        const receipt = await persistCommuteBookmark(segment, request, offline, ids === null || Array.isArray(ids));
        if (!current()) return;
        setBookmarkToast(receipt.status === 'saved' ? {
          tone: 'sage', text: `已保存「${receipt.title}」。`,
          href: receipt.noteId ? '/notes?id=' + encodeURIComponent(receipt.noteId) : '/notes',
        } : { queued: bookmarkQueueId(request), text: `「${receipt.title}」已在本机排队，联网后同步到个人笔记。` });
      } catch (error) {
        if (observedDeletionWatermark() !== generation) return;
        if (error instanceof ApiError && error.status === 410) return invalidate([bookmarkQueueId(request)]);
        if (current()) setBookmarkToast({
          tone: 'danger', text: `未能保存「${segment.title}」。${formatLearnerError(error, '请重试。')}`,
        });
      }
    },
    [deniedKey, generation, invalidate, offline, timeZone],
  );

  const speakSegment = useCallback(
    (data: CommuteAudioBriefing, index: number, selected = false) => {
      if (liveRef.current.briefing !== data) return;
      if (observedDeletionWatermark() !== generation) return stopSpeech();
      const segment = data.segments[index];
      if (!segment) return stopSpeech();
      const [first, reveal] = commuteClips(segment, liveRef.current.mode);
      const playClip = async (clip: CommuteClip, answer?: CommuteClip) => {
        const sequence = ++playSequence.current;
        // 复核期间也要接收暂停和停止，尤其是耳机刚发出播放指令时。
        moveTo({ index, reading: false });
        liveRef.current.paused = false;
        setPaused(false);
        const current = () => sequence === playSequence.current && liveRef.current.briefing === data &&
          observedDeletionWatermark() === generation;
        if (!await checkPlayback(data, sequence) || !current()) return;
        if (clip === first) onStartSpeaking?.();
        let ended = false;
        setPrompting(Boolean(answer));
        notifyTts('正在准备云端语音…');
        // 自动尝试播放开场不等于选择开场。用户点选后即使语音不可用也保留阅读位置。
        const readInstead = () => moveTo(selected ? { index, reading: true } : null);
        const interrupted = () => {
          readInstead();
          setPrompting(false);
          setPaused(false);
          notifyTts('语音已停止，可阅读本段文字。');
        };
        void cloudAudioPlayer.play(clip.spokenText, {
          rate: liveRef.current.speechRate,
          commute: { episode: commuteEpisode(data, timeZone), segmentId: clip.segmentId, timeZone },
          onEnded: completed => {
            if (!current() || ended) return;
            ended = true;
            if (!completed) return interrupted();
            if (!answer || !segment.retrievalCue) return speakSegment(data, index + 1);
            const seconds = segment.retrievalCue.pauseSec;
            notifyTts(`留 ${seconds} 秒在脑中顺一遍…`);
            cloudAudioPlayer.waitForSilence(seconds * 1000, finished => {
              if (!current()) return;
              if (finished) playClip(answer);
              else interrupted();
            });
          },
        }).then(result => {
          if (!current()) return;
          if (result.ok) {
            if (!ended) notifyTts(result.fromCache ? '云端人声 · 已缓存离线可播' : '云端人声');
          } else if (answer && result.reason === 'offline') {
            // An older download may contain only the original uninterrupted narration.
            playClip(segment);
          } else if (result.reason !== 'aborted') {
            stopSpeech();
            readInstead();
            notifyTts(result.message, result.reason === 'unconfigured');
          }
        }).catch(() => {
          if (!current()) return;
          stopSpeech();
          readInstead();
          notifyTts('语音已停止，可阅读本段文字。');
        });
        if (liveRef.current.paused) cloudAudioPlayer.pause();
      };
      playClip(first, reveal);
    },
    [checkPlayback, generation, moveTo, onStartSpeaking, stopSpeech, timeZone],
  );

  useEffect(() => {
    if (!briefing || playingIdx === null) return;
    const timer = window.setInterval(() => void checkPlayback(briefing, playSequence.current), 2000);
    return () => window.clearInterval(timer);
  }, [briefing, playingIdx, checkPlayback]);

  useEffect(() => {
    if (!briefing || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    if (typeof MediaMetadata !== 'undefined') ms.metadata = new MediaMetadata(briefing.mediaSession);
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => {
        const selected = liveRef.current.position;
        if (!selected || selected.reading) speakSegment(briefing, selected?.index ?? 0, !!selected);
        else if (liveRef.current.paused) setPlaybackPaused(false);
      }],
      ['pause', () => setPlaybackPaused(true)],
      ['nexttrack', () => {
        const index = liveRef.current.position?.index ?? null;
        void bookmarkSegment(briefing, index);
        if (index !== null) speakSegment(briefing, index + 1, true);
      }],
      ['seekforward', () => bookmarkSegment(briefing, liveRef.current.position?.index ?? null)],
      ['previoustrack', () => speakSegment(briefing, Math.max(0, (liveRef.current.position?.index ?? 0) - 1), true)],
    ];
    for (const [action, handler] of handlers) silently(() => ms.setActionHandler(action, details => {
      if (liveRef.current.briefing === briefing) handler(details);
    }));
    return () => {
      ms.metadata = null;
      for (const [action] of handlers) silently(() => ms.setActionHandler(action, null));
    };
  }, [briefing, bookmarkSegment, setPlaybackPaused, speakSegment]);

  useEffect(() => () => {
    liveRef.current.briefing = null;
    setBriefing(null);
    setBookmarkToast(null);
    loadAbort.current?.abort();
    saveAbort.current?.abort();
    stopSpeech();
  }, [generation, timeZone, stopSpeech]);

  useEffect(() => {
    if (!briefing) return;
    let active = true;
    void offlineCommuteExpiry(commuteEpisode(briefing, timeZone), generation, mode).then(expiry => {
      if (active && liveRef.current.briefing === briefing) patchAudio({ savedUntil: expiry });
    });
    return () => { active = false; };
  }, [briefing, timeZone, generation, offline, mode]);

  useEffect(() => {
    if (!audio.savedUntil) return;
    const timer = setTimeout(() => patchAudio({ savedUntil: 0 }), Math.max(0, audio.savedUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [audio.savedUntil]);

  async function loadPocketCheatsheet() {
    if (sheet.loading) return;
    setSheet(prev => ({ ...prev, loading: true, error: '' }));
    try {
      const data = await api<PocketCheatSheetData>(`/today/pocket-cheatsheet?timeZone=${encodeURIComponent(timeZone)}`);
      setSheet({ loading: false, error: '', data });
    } catch (err) {
      setSheet(prev => ({ ...prev, loading: false, error: formatLearnerError(err, '口袋折叠卡暂时没生成出来，请稍后再试。') }));
    }
  }

  async function saveCommute() {
    if (!briefing || briefing.version !== 'commute-audio@2' || loadAbort.current || saveAbort.current || offline) return;
    const controller = (saveAbort.current = new AbortController());
    patchAudio({ savingOffline: true, saveError: '' });
    try {
      const fresh = await fetchCommuteAudio(timeZone, controller.signal);
      if (fresh.version !== 'commute-audio@2') throw new Error('当前串讲版本无法离线保存。');
      if (controller.signal.aborted || observedDeletionWatermark() !== generation) return;
      if (!await acceptBriefing(fresh, controller.signal) || hasExpiredRequest(fresh, [...denied.current])) {
        throw new Error('这期串讲已失效，请重新获取。');
      }
      if (controller.signal.aborted || observedDeletionWatermark() !== generation) return;
      if (commuteEpisode(fresh, timeZone) !== commuteEpisode(briefing, timeZone) ||
          JSON.stringify(fresh.segments) !== JSON.stringify(briefing.segments)) {
        stopSpeech();
        liveRef.current.briefing = fresh;
        setBriefing(fresh);
        setExpired(false);
        setBookmarkToast(null);
        throw new Error('已更新通勤串讲，请重新选择离线保存。');
      }
      const episode = commuteEpisode(briefing, timeZone);
      download.current = controller;
      await saveOfflineCommute(episode, timeZone, briefing.segments, generation, controller.signal, mode);
      const expiry = await offlineCommuteExpiry(episode, generation, liveRef.current.mode);
      if (!controller.signal.aborted && observedDeletionWatermark() === generation) patchAudio({ savedUntil: expiry });
    } catch (error) {
      if (!controller.signal.aborted) patchAudio({ saveError: formatLearnerError(error, '本集语音暂时无法离线保存。') });
    } finally {
      if (download.current === controller) download.current = null;
      if (saveAbort.current === controller) saveAbort.current = null;
      if (!controller.signal.aborted) patchAudio({ savingOffline: false });
    }
  }

  async function loadCommute(source: 'button' | 'reconnect') {
    // 失效通知保留在途的新节目。只有用户明确重新获取时才接替挂起的请求。
    if (source === 'reconnect' && (loadAbort.current || saveAbort.current)) return;
    if (loadAbort.current && !expired) return;
    if (briefing && playingIdx !== null) return setPlaybackPaused(!liveRef.current.paused);
    loadAbort.current?.abort();
    const play = source === 'button' && !expired;
    if (play) cloudAudioPlayer.prepare();
    saveAbort.current?.abort();
    saveAbort.current = null;
    const controller = (loadAbort.current = new AbortController());
    patchAudio({ loading: true, error: '', savingOffline: false, saveError: '' });
    const isCurrent = () => !controller.signal.aborted && observedDeletionWatermark() === generation;
    try {
      const data = offline ? null : await fetchCommuteAudio(timeZone, controller.signal).catch(() => null);
      if (!isCurrent()) return;
      const cached = data ?? await readGuardedValue<CommuteAudioBriefing>(briefingKey(timeZone, generation), generation);
      if (!isCurrent()) return;
      const allowed = await acceptBriefing(cached, controller.signal, !data);
      if (!isCurrent()) return;
      if (!cached) {
        if (!liveRef.current.briefing && denied.current.size) setExpired(true);
        patchAudio({ error: '通勤串讲暂时无法读取，请联网后重新获取。' });
        return;
      }
      if (!allowed || hasExpiredRequest(cached, [...denied.current])) {
        if (!liveRef.current.briefing) setExpired(true);
        return;
      }
      if (playingIndex(liveRef.current.position) !== null) stopSpeech();
      else moveTo(null);
      liveRef.current.briefing = cached;
      setBriefing(cached);
      setBookmarkToast(null);
      notifyTts('');
      setExpired(false);
      if (play) speakSegment(cached, 0);
    } catch (error) {
      if (isCurrent()) patchAudio({ error: formatLearnerError(error, '暂时无法核对串讲，请重新获取。') });
    } finally {
      if (loadAbort.current === controller) loadAbort.current = null;
      if (isCurrent()) patchAudio({ loading: false });
    }
  }

  const wasOffline = useRef(offline);
  useEffect(() => {
    const reconnect = () => {
      if (expired && !offline && !liveRef.current.briefing) void loadCommute('reconnect');
    };
    if (wasOffline.current && !offline) reconnect();
    wasOffline.current = offline;
    window.addEventListener('online', reconnect);
    return () => window.removeEventListener('online', reconnect);
  }, [expired, offline, timeZone, generation]);

  const toggleMode = () => {
    const next = mode === 'recall' ? 'listen' : 'recall';
    liveRef.current.mode = next;
    setMode(next);
    silently(() => localStorage.setItem(MODE_KEY, next));
    if (!briefing || playingIdx === null || !briefing.segments[playingIdx]?.retrievalCue) return;
    stopSpeech();
    if (!paused) speakSegment(briefing, playingIdx);
  };

  const selectSpeechRate = (nextRate: CommuteSpeed) => {
    setSpeechRate(nextRate);
    liveRef.current.speechRate = nextRate;
    silently(() => localStorage.setItem(SPEED_KEY, String(nextRate)));
    if (liveRef.current.briefing && playingIndex(liveRef.current.position) !== null) cloudAudioPlayer.setRate(nextRate);
  };

  const openPrintSheet = () => {
    const win = window.open(`/api/today/pocket-cheatsheet?format=html&timeZone=${encodeURIComponent(timeZone)}`, '_blank');
    win?.addEventListener('load', () => silently(() => win.print()), { once: true });
  };

  const handoffBookmark = (b: CommuteBookmark) => {
    const topic = b.title.trim();
    const title = `通勤标记 · ${topic}`;
    const excerpt = b.spokenText.trim().slice(0, 800);
    const draft = excerpt
      ? `通勤听讲时记下了「${topic}」，请帮我展开讲清关键转折并给一个小例题。`
      : `通勤听讲时记下了「${topic}」，请帮我展开讲清它的关键前提与易错点。`;
    setPendingCompanionDraft({ title, topic, draft });
    onCompanionHandoff(title, excerpt, topic);
  };

  const selectedIdx = position?.index ?? null;
  const target = briefing && bookmarkTarget(briefing, selectedIdx, timeZone, generation);
  const duration = briefing ? `约 ${Math.max(1, Math.round(briefing.totalEstimatedSec / 60))} 分钟` : '';
  const playLabel = audio.loading ? '准备音频中…'
    : expired ? '重新获取通勤串讲'
    : playingIdx !== null ? (paused ? '继续通勤串讲' : '暂停通勤串讲')
      : offline ? '听已缓存通勤串讲' : `听通勤串讲${duration ? ' · ' + duration : ''}`;

  return (
    <Disclosure
      variant="card"
      summary={
        <span className="tv2-copilot-summary">
          <span>离屏带走 · 口袋折叠卡与通勤音频{duration && `（${duration}）`}</span>
          <Chip>只听不考</Chip>
        </span>
      }
    >
      <div className="tv2-copilot-body">
        <div ref={controls} className="tv2-copilot-actions">
          <Button variant="tonal" size="sm" loading={sheet.loading} disabled={offline} onClick={() => void loadPocketCheatsheet()}>
            {sheet.loading ? '正在整理…' : '预览 A4 三折口袋卡'}
          </Button>
          <Button variant="outlined" size="sm" disabled={offline} icon={<Icon name="document" />} onClick={openPrintSheet}>
            打印 / 导出 1 页 A4 PDF
          </Button>
          <Button data-commute-play variant="filled" size="sm" loading={audio.loading} onClick={() => void loadCommute('button')}>
            {playLabel}
          </Button>
        </div>
        {sheet.error && <Banner tone="danger">{sheet.error}</Banner>}
        {sheet.data && (
          <div className="tv2-cheatsheet-preview" aria-label="口袋折叠卡预览">
            <div className="tv2-section-head">
              <strong>{sheet.data.title}</strong>
              <span className="tv2-muted">共 {sheet.data.totalItems} 条 · 3 栏三折</span>
            </div>
            <div className="tv2-cheatsheet-grid">
              {sheet.data.panels.map(panel => (
                <div key={panel.panelIndex} className="tv2-cheatsheet-col">
                  <strong>{panel.heading}</strong>
                  {panel.items.length ? <ul>
                    {panel.items.slice(0, 4).map(item => (
                      <li key={item.id}>
                        <span>{item.tag} · {item.title}</span>
                        <small className="tv2-muted">{item.detail}</small>
                      </li>
                    ))}
                  </ul> : <p className="tv2-muted">这一折暂无待提醒项。</p>}
                </div>
              ))}
            </div>
          </div>
        )}
        <TtsStatusLine notice={ttsNotice} />
        {expired && <Banner tone="danger">这期串讲的依据已失效，联网后可重新获取。</Banner>}
        {audio.error && <Banner tone="danger">{audio.error}</Banner>}
        {briefing && (
          <SurfaceCard tone="low" className="tv2-commute-player" aria-label="通勤音频串讲播放器">
            <div className="tv2-section-head">
              <strong>{briefing.mediaSession.title}</strong>
              <span className="tv2-muted">
                {playingIdx !== null ? `第 ${playingIdx + 1} / ${briefing.segments.length} 段 · ` : ''}
                {duration} · 零公式口语
                {playingIdx === null && ttsNotice.text && ' · 静音文字模式'}
              </span>
            </div>
            <div className="tv2-copilot-actions">
              {playingIdx !== null && (
                <>
                  <Button
                    variant="tonal" size="sm" disabled={playingIdx <= 0}
                    onClick={() => speakSegment(briefing, Math.max(0, playingIdx - 1), true)}
                  >上一段</Button>
                  <Button
                    variant="tonal" size="sm" disabled={playingIdx >= briefing.segments.length - 1}
                    onClick={() => speakSegment(briefing, Math.min(briefing.segments.length - 1, playingIdx + 1), true)}
                  >下一段</Button>
                  <Button variant="text" size="sm" onClick={stopSpeech}>停止</Button>
                </>
              )}
              <div className="tv2-focus-chips" role="group" aria-label="播报语速">
                {COMMUTE_SPEEDS.map(rate => (
                  <Button
                    key={rate} variant={speechRate === rate ? 'filled' : 'outlined'} size="sm"
                    aria-pressed={speechRate === rate} onClick={() => selectSpeechRate(rate)}
                  >{rate === 1.25 ? '1.25x' : `${rate.toFixed(1)}x`}</Button>
                ))}
              </div>
              <Button variant="outlined" size="sm" aria-pressed={mode === 'recall'} onClick={toggleMode}>
                {mode === 'recall' ? '边听边想（停 4 秒）' : '纯静听'}
              </Button>
              <Button data-commute-bookmark variant="tonal" size="sm" disabled={!target} onClick={() => {
                if (selectedIdx === liveRef.current.position?.index) void bookmarkSegment(briefing, selectedIdx);
              }}>
                {briefing.mediaSession.bookmarkActionLabel}（耳机下一曲也可盲按）
              </Button>
              {briefing.version === 'commute-audio@2' && (
                <Button variant="outlined" size="sm" onClick={() => void saveCommute()} disabled={offline || audio.loading || audio.savingOffline}>
                  {audio.savingOffline ? '正在保存本集语音…' : '离线保存本集语音'}
                </Button>
              )}
            </div>
            <p className="tv2-muted" role="status">
              {selectedIdx === null ? '请先点选下方段落，再记下这里。'
                : target ? `已选第 ${selectedIdx + 1} 段 · ${target.segment.title}`
                : '本段暂时无法保存，请重新获取串讲。'}
            </p>
            {audio.savedUntil > Date.now() && (
              <p className="tv2-muted" role="status">本集语音已可离线收听，有效期为保存后 24 小时。</p>
            )}
            {audio.saveError && <Banner tone="danger">{audio.saveError}</Banner>}
            {bookmarkToast && (
              <Banner tone={bookmarkToast.tone}>
                {bookmarkToast.text}
                {bookmarkToast.href && <a className="tv2-inline-link" href={bookmarkToast.href}>查看个人笔记</a>}
              </Banner>
            )}
            <ol className="tv2-commute-segments">
              {briefing.segments.map((seg, idx) => (
                <li key={seg.segmentId} className={selectedIdx === idx ? 'is-active' : undefined}>
                  <div className="tv2-commute-seg-head">
                    <button type="button" className="tv2-inline-link" aria-current={selectedIdx === idx ? 'true' : undefined}
                      onClick={() => speakSegment(briefing, idx, true)}>
                      {idx + 1}. {seg.title}
                    </button>
                    <button type="button" className="tv2-inline-link" disabled={!bookmarkTarget(briefing, idx, timeZone, generation)}
                      onClick={() => void bookmarkSegment(briefing, idx)}>记一下</button>
                  </div>
                  <p className="tv2-muted">
                    {playingIdx === idx && mode === 'recall' && seg.retrievalCue
                      ? (prompting ? seg.retrievalCue.promptText : seg.retrievalCue.revealText)
                      : seg.spokenText}
                  </p>
                </li>
              ))}
            </ol>
          </SurfaceCard>
        )}
        <CommuteBookmarks
          items={bookmarks} onAsk={handoffBookmark}
          onRemove={item => void removeBookmark(timeZone, generation, item).then(() => {
            setBookmarkToast(prev => prev?.queued && prev.queued === item.queueId ? null : prev);
          }).catch(() => {
            setBookmarkToast({ tone: 'danger', text: '未能移除标记，请重试。' });
          })}
          focusPlayer={() => {
            const play = controls.current?.querySelector<HTMLButtonElement>('[data-commute-play]');
            if (play && !play.disabled) return play.focus();
            const triggerId = controls.current?.closest('[role="region"]')?.getAttribute('aria-labelledby');
            if (triggerId) document.getElementById(triggerId)?.focus();
          }}
        />
      </div>
    </Disclosure>
  );
}
