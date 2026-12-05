import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { api, formatLearnerError, remember, requestId } from '../api';
import { bindDeletionWatermark, observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { readGuardedValue, writeGuardedValue } from '../offline/client-store';
import { Icon } from '../icons';
import { cloudAudioPlayer, offlineCommuteExpiry, saveOfflineCommute } from '../shared/cloud-tts';
import { Banner, Button, Chip, Disclosure, SurfaceCard } from '../ui';
import type {
  CommuteAudioBriefing, PocketCheatSheetData, StoredRule,
  TodayHomeworkTriageResponse, TodayHomeworkTriageState, TodayPreClassHook, TodaySchoolStorm, TodayStormResponse,
} from './today-types';

const SPEED_KEY = 'mangekyo:commute-speed';
const COMMUTE_SPEEDS = [1, 1.25, 1.5] as const;
type CommuteSpeed = (typeof COMMUTE_SPEEDS)[number];
const commuteEpisode = (data: CommuteAudioBriefing, timeZone: string) =>
  `${data.version}:${timeZone}:${data.segments[0]?.segmentId ?? ''}`;
type CommuteBookmark = { readonly segmentId: string; readonly title: string; readonly savedAt: string; readonly spokenText: string };

function readCommuteSpeed(): CommuteSpeed {
  try {
    const parsed = Number(localStorage.getItem(SPEED_KEY));
    return COMMUTE_SPEEDS.find((rate) => rate === parsed) ?? 1;
  } catch { return 1; }
}

export interface TodayCoPilotPanelProps {
  day: string; timeZone: string; offline: boolean;
  preClassHook?: TodayPreClassHook | null; homeworkTriage?: TodayHomeworkTriageState;
  schoolStorm?: TodaySchoolStorm | null; stormRule?: StoredRule | undefined;
  onRetractStorm?: (rule: StoredRule) => void; onPlanChanged: () => void;
  onCompanionHandoff: (title: string, text: string, topic?: string) => void;
}

export function TodayCoPilotPanel(props: TodayCoPilotPanelProps) {
  const generation = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark);
  return <CoPilotPanel key={`${props.timeZone}:${generation}`} {...props} generation={generation} />;
}

function CoPilotPanel({
  day, timeZone, offline, preClassHook, homeworkTriage, schoolStorm, stormRule, onRetractStorm, onPlanChanged, onCompanionHandoff, generation,
}: TodayCoPilotPanelProps & { generation: string }) {
  const [hwTopic, setHwTopic] = useState('');
  const [hwMinutes, setHwMinutes] = useState('30');
  const [hwStuck, setHwStuck] = useState('');
  const [hwBusy, setHwBusy] = useState(false);
  const [hwResult, setHwResult] = useState<TodayHomeworkTriageResponse | null>(null);
  const [hwError, setHwError] = useState('');
  const [stormInput, setStormInput] = useState('');
  const [stormBusy, setStormBusy] = useState(false);
  const [stormResult, setStormResult] = useState<TodayStormResponse | null>(null);
  const [stormError, setStormError] = useState('');
  const [sheetLoading, setSheetLoading] = useState(false);
  const [sheetData, setSheetData] = useState<PocketCheatSheetData | null>(null);
  const [sheetError, setSheetError] = useState('');
  const [audioLoading, setAudioLoading] = useState(false);
  const [briefing, setBriefing] = useState<CommuteAudioBriefing | null>(null);
  const [savingOffline, setSavingOffline] = useState(false);
  const [savedUntil, setSavedUntil] = useState(0);
  const [saveError, setSaveError] = useState('');
  const saveAbort = useRef<AbortController | null>(null);
  const playSequence = useRef(0);
  const [audioError, setAudioError] = useState('');
  const [playingIdx, setPlayingIdx] = useState<number | null>(null);
  const [paused, setPaused] = useState(false);
  const [speechRate, setSpeechRate] = useState<CommuteSpeed>(() => readCommuteSpeed());
  const [bookmarks, setBookmarks] = useState<CommuteBookmark[]>([]);
  const [bookmarkToast, setBookmarkToast] = useState('');
  const [speakingHook, setSpeakingHook] = useState(false);
  const [hookStatus, setHookStatus] = useState('');
  const [hookUnconfigured, setHookUnconfigured] = useState(false);
  const [ttsStatus, setTtsStatus] = useState('');
  const [ttsUnconfigured, setTtsUnconfigured] = useState(false);

  const bookmarksKey = `commute-bookmarks:${timeZone}:${generation}`;
  const briefingKey = `commute-briefing:${timeZone}:${generation}`;
  const loadAbort = useRef<AbortController | null>(null);
  const briefingRef = useRef<CommuteAudioBriefing | null>(null);
  const playingIdxRef = useRef<number | null>(null);
  const speechRateRef = useRef<CommuteSpeed>(speechRate);
  briefingRef.current = briefing;
  playingIdxRef.current = playingIdx;
  speechRateRef.current = speechRate;

  useEffect(() => {
    let active = true;
    remember('commute-bookmarks', null);
    remember('commute-briefing-cache', null);
    void readGuardedValue<CommuteBookmark[]>(bookmarksKey, generation).then(items => {
      if (active && observedDeletionWatermark() === generation && items) setBookmarks(items);
    }).catch(() => {});
    return () => { active = false; };
  }, [bookmarksKey, generation]);

  function updateBookmarks(items: CommuteBookmark[]) {
    if (observedDeletionWatermark() !== generation) return;
    setBookmarks(items);
    void writeGuardedValue(bookmarksKey, items, generation).catch(() => {});
  }

  const stopSpeech = useCallback(() => {
    playSequence.current += 1;
    cloudAudioPlayer.stop();
    setPlayingIdx(null);
    setPaused(false);
    setSpeakingHook(false);
  }, []);

  function bookmarkCurrentSegment(explicitIndex?: number) {
    const current = briefingRef.current;
    if (!current || current.segments.length === 0) return;
    const segment = current.segments[explicitIndex ?? playingIdxRef.current ?? 0] ?? current.segments[0];
    if (!segment) return;
    const savedAt = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    const { segmentId, title, spokenText } = segment;
    updateBookmarks([{ segmentId, title, savedAt, spokenText }, ...bookmarks.filter(b => b.segmentId !== segmentId)].slice(0, 12));
    setBookmarkToast(`已记下「${segment.title}」，回桌前可继续展开。`);
  }

  const speakSegment = useCallback((data: CommuteAudioBriefing, index: number, rateOverride?: CommuteSpeed) => {
    if (observedDeletionWatermark() !== generation) return;
    if (index < 0 || index >= data.segments.length) { stopSpeech(); return; }
    const seg = data.segments[index]!;
    const rate = rateOverride ?? speechRateRef.current;
    const sequence = ++playSequence.current;
    setSpeakingHook(false);
    setPlayingIdx(index);
    setPaused(false);
    setTtsStatus('正在准备云端语音…');
    void cloudAudioPlayer.play(seg.spokenText, {
      rate, commute: { episode: commuteEpisode(data, timeZone), segmentId: seg.segmentId, timeZone },
      onEnded: completed => {
        if (playSequence.current !== sequence) return;
        if (completed) speakSegment(data, index + 1);
        else { setPlayingIdx(null); setPaused(false); setTtsStatus('语音已停止，可阅读本段文字。'); }
      },
    }).then(result => {
      if (playSequence.current !== sequence) return;
      if (result.ok) {
        setTtsUnconfigured(false);
        setTtsStatus(result.fromCache ? '云端人声 · 已缓存离线可播' : '云端人声');
      } else if (result.reason !== 'aborted') {
        setPlayingIdx(null);
        setTtsUnconfigured(result.reason === 'unconfigured');
        setTtsStatus(result.message);
      }
    });
  }, [generation, stopSpeech, timeZone]);

  const selectSpeechRate = useCallback((nextRate: CommuteSpeed) => {
    setSpeechRate(nextRate);
    speechRateRef.current = nextRate;
    try { localStorage.setItem(SPEED_KEY, String(nextRate)); } catch { /* ignore quota */ }
    if (briefingRef.current && playingIdxRef.current !== null) cloudAudioPlayer.setRate(nextRate);
  }, []);

  const askCompanionAboutBookmark = useCallback((b: CommuteBookmark) => {
    const excerpt = b.spokenText.slice(0, 220);
    const prompt = excerpt ? `通勤听讲时记下了「${b.title}」，请帮我展开讲清关键转折并给一个小例题：\n\n${excerpt}` : `通勤听讲时记下了「${b.title}」，请帮我展开讲清它的关键前提与易错点。`;
    onCompanionHandoff(`通勤标记 · ${b.title}`, prompt, b.title);
  }, [onCompanionHandoff]);

  useEffect(() => {
    if (!briefing || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    if (typeof MediaMetadata !== 'undefined') {
      ms.metadata = new MediaMetadata({
        title: briefing.mediaSession.title, artist: briefing.mediaSession.artist, album: briefing.mediaSession.album,
      });
    }
    const setSafe = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { ms.setActionHandler(action, handler); } catch { /* unsupported action */ }
    };
    setSafe('play', () => {
      if (playingIdxRef.current !== null && paused) { cloudAudioPlayer.resume(); setPaused(false); }
      else speakSegment(briefing, playingIdxRef.current ?? 0);
    });
    setSafe('pause', () => {
      if (playingIdxRef.current !== null) { cloudAudioPlayer.pause(); setPaused(true); }
    });
    setSafe('nexttrack', () => {
      bookmarkCurrentSegment();
      const nextIdx = (playingIdxRef.current ?? 0) + 1;
      if (nextIdx < briefing.segments.length) speakSegment(briefing, nextIdx);
    });
    setSafe('seekforward', () => bookmarkCurrentSegment());
    setSafe('previoustrack', () => speakSegment(briefing, Math.max(0, (playingIdxRef.current ?? 0) - 1)));
    return () => {
      ms.metadata = null;
      setSafe('play', null);
      setSafe('pause', null);
      setSafe('nexttrack', null);
      setSafe('seekforward', null);
      setSafe('previoustrack', null);
    };
  }, [briefing, bookmarkCurrentSegment, paused, speakSegment]);

  useEffect(() => () => { loadAbort.current?.abort(); saveAbort.current?.abort(); stopSpeech(); }, [stopSpeech]);
  useEffect(() => {
    if (!briefing) return;
    let active = true;
    void offlineCommuteExpiry(commuteEpisode(briefing, timeZone), generation).then(expiry => { if (active) setSavedUntil(expiry); });
    return () => { active = false; };
  }, [briefing, timeZone, generation, offline]);

  useEffect(() => {
    if (!savedUntil) return;
    const timer = setTimeout(() => setSavedUntil(0), Math.max(0, savedUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [savedUntil]);

  async function saveCommute() {
    if (!briefing || briefing.version !== 'commute-audio@2' || saveAbort.current || offline) return;
    const controller = saveAbort.current = new AbortController();
    setSavingOffline(true);
    setSaveError('');
    try {
      const fresh = await api<CommuteAudioBriefing>(`/today/commute-audio?timeZone=${encodeURIComponent(timeZone)}`,
        { signal: controller.signal, cache: 'no-store' });
      if (fresh.version !== 'commute-audio@2') throw new Error('当前串讲版本无法离线保存。');
      await writeGuardedValue(briefingKey, fresh, generation);
      if (JSON.stringify(fresh.segments) !== JSON.stringify(briefing.segments)) {
        stopSpeech();
        setBriefing(fresh);
        throw new Error('已更新通勤串讲，请重新选择离线保存。');
      }
      const episode = commuteEpisode(briefing, timeZone);
      await saveOfflineCommute(episode, timeZone, briefing.segments, generation, controller.signal);
      const expiry = await offlineCommuteExpiry(episode, generation);
      if (!controller.signal.aborted && observedDeletionWatermark() === generation) setSavedUntil(expiry);
    } catch (error) {
      if (!controller.signal.aborted) setSaveError(formatLearnerError(error, '本集语音暂时无法离线保存。'));
    } finally {
      if (saveAbort.current === controller) saveAbort.current = null;
      if (!controller.signal.aborted) setSavingOffline(false);
    }
  }

  async function submitHomeworkTriage(e: FormEvent) {
    e.preventDefault();
    const topic = hwTopic.trim();
    if (hwBusy || !topic) return;
    setHwBusy(true);
    setHwError('');
    const id = requestId();
    const minutes = Math.max(5, Math.min(240, Number(hwMinutes) || 30));
    try {
      const res = await api<TodayHomeworkTriageResponse>('/today/homework-triage', {
        method: 'POST',
        body: {
          topic, minutes, ...(hwStuck.trim() ? { stuckPrompt: hwStuck.trim() } : {}),
          date: day, timeZone, requestId: id, deletionWatermark: bindDeletionWatermark(id),
        },
      });
      setHwResult(res);
      setHwTopic('');
      setHwStuck('');
      onPlanChanged();
    } catch (err) { setHwError(formatLearnerError(err, '校内作业核销暂时没提交成功，请稍后再试。')); }
    finally { setHwBusy(false); }
  }

  async function submitStorm(e: FormEvent) {
    e.preventDefault();
    const sentence = stormInput.trim();
    if (stormBusy || !sentence) return;
    setStormBusy(true);
    setStormError('');
    const id = requestId();
    try {
      const res = await api<TodayStormResponse>('/today/storm', {
        method: 'POST',
        body: { sentence, date: day, timeZone, requestId: id, deletionWatermark: bindDeletionWatermark(id) },
      });
      setStormResult(res);
      setStormInput('');
      onPlanChanged();
    } catch (err) { setStormError(formatLearnerError(err, '突发保护暂时没生效，请稍后再试。')); }
    finally { setStormBusy(false); }
  }

  async function loadPocketCheatsheet() {
    if (sheetLoading) return;
    setSheetLoading(true);
    setSheetError('');
    try {
      setSheetData(await api<PocketCheatSheetData>(`/today/pocket-cheatsheet?timeZone=${encodeURIComponent(timeZone)}`));
    } catch (err) { setSheetError(formatLearnerError(err, '口袋折叠卡暂时没生成出来，请稍后再试。')); }
    finally { setSheetLoading(false); }
  }

  function openPrintableCheatsheet() {
    const win = window.open(`/api/today/pocket-cheatsheet?format=html&timeZone=${encodeURIComponent(timeZone)}`, '_blank');
    win?.addEventListener('load', () => { try { win.print(); } catch { /* ignore */ } }, { once: true });
  }

  async function loadAndPlayCommuteAudio() {
    if (audioLoading) return;
    if (!briefing) cloudAudioPlayer.prepare();
    if (briefing) {
      if (playingIdx !== null && !paused) { cloudAudioPlayer.pause(); setPaused(true); }
      else if (playingIdx !== null && paused) { cloudAudioPlayer.resume(); setPaused(false); }
      else speakSegment(briefing, 0);
      return;
    }
    const controller = new AbortController();
    loadAbort.current = controller;
    setAudioLoading(true);
    setAudioError('');
    const current = () => !controller.signal.aborted && observedDeletionWatermark() === generation;
    try {
      const data = offline ? null : await api<CommuteAudioBriefing>(
        `/today/commute-audio?timeZone=${encodeURIComponent(timeZone)}`, { signal: controller.signal, cache: 'no-store' },
      ).catch(() => null);
      if (!current()) return;
      const cached = data ?? await readGuardedValue<CommuteAudioBriefing>(briefingKey, generation).catch(() => null);
      if (!current()) return;
      if (!cached) {
        setAudioError('通勤串讲暂时无法读取，连网后点一次即可缓存。');
        return;
      }
      if (data) void writeGuardedValue(briefingKey, data, generation).catch(() => {});
      setBriefing(cached);
      speakSegment(cached, 0);
    } finally {
      if (current()) setAudioLoading(false);
    }
  }

  function speakPreClassHook() {
    if (!preClassHook) return;
    if (speakingHook) { stopSpeech(); return; }
    playSequence.current += 1;
    setPlayingIdx(null);
    setSpeakingHook(true);
    setHookStatus('正在准备云端语音…');
    void cloudAudioPlayer.play([preClassHook.headline, ...preClassHook.bullets.map((b) => b.text)].join('。'), {
      cacheScope: `pre-class:${timeZone}:${day}`, onEnded: () => setSpeakingHook(false),
    }).then(result => {
      if (result.ok) setHookStatus(result.fromCache ? '云端人声 · 已缓存离线可播' : '云端人声');
      else {
        setSpeakingHook(false);
        setHookUnconfigured(result.reason === 'unconfigured');
        setHookStatus(result.message);
      }
    });
  }

  const activeSchoolwork = homeworkTriage?.activeSchoolwork ?? [];

  return (
    <section className="tv2-copilot" aria-label="校园共驾与离屏资料">
      {schoolStorm && (
        <Banner
          tone="sage"
          action={stormRule && onRetractStorm ? <Button variant="text" size="sm" onClick={() => onRetractStorm(stormRule)}>解除保护</Button> : undefined}
        >
          <strong>{schoolStorm.severity === 'missed_class' ? '缺课补位保护生效中' : '校内作业过载保护生效中'}</strong>
          {' · '}{schoolStorm.note}（至 {schoolStorm.until}，课外加餐已清零）
        </Banner>
      )}

      {preClassHook && (
        <Disclosure variant="card" summary={<span className="tv2-copilot-summary"><Chip tone="sage">课前 90 秒抓手</Chip><span>{preClassHook.topic}</span></span>}>
          <div className="tv2-copilot-body">
            <p className="tv2-muted">{preClassHook.headline}</p>
            <ul className="tv2-hook-list">
              {preClassHook.bullets.map((b, idx) => (
                <li key={idx} data-kind={b.kind}>
                  <Chip tone={b.kind === 'trap' ? 'amber' : 'sage'}>{b.kind === 'trap' ? '易错坑' : '转折点'}</Chip>
                  <span>{b.text}</span>
                </li>
              ))}
            </ul>
            <div className="tv2-copilot-actions">
              <Button variant="tonal" size="sm" onClick={speakPreClassHook}>{speakingHook ? '停止朗读' : '朗读这 90 秒抓手'}</Button>
            </div>
            {hookStatus && <p role="status" className="tv2-muted">{hookStatus}{hookUnconfigured && <a href="/settings" className="tv2-inline-link">前往设置配置云端语音</a>}</p>}
          </div>
        </Disclosure>
      )}

      <Disclosure
        variant="card"
        summary={
          <span className="tv2-copilot-summary">
            <span>校园共驾 · 作业核销与突发减压</span>
            {activeSchoolwork.length > 0 && <Chip tone="sage">已核销 {activeSchoolwork.length} 项</Chip>}
          </span>
        }
      >
        <div className="tv2-copilot-body">
          {activeSchoolwork.length > 0 && (
            <div className="tv2-focus-chips" aria-label="今日已核销校内作业">
              {activeSchoolwork.map((sw, i) => <Chip key={`${sw.topic}-${i}`} tone="sage">已核销：{sw.topic} · {sw.minutes} 分钟</Chip>)}
            </div>
          )}
          <form className="tv2-copilot-form" onSubmit={(e) => void submitHomeworkTriage(e)}>
            <strong className="tv2-copilot-label">校内作业核销 + 防剧透 1 句卡点启动</strong>
            <div className="tv2-copilot-row">
              <input className="tv2-input" type="text" value={hwTopic} disabled={hwBusy || offline} placeholder="今晚校内作业主题（如：导数单调性大卷）" aria-label="校内作业主题" onChange={(e) => setHwTopic(e.target.value)} />
              <input className="tv2-input tv2-input--short" type="number" min={5} max={240} value={hwMinutes} disabled={hwBusy || offline} aria-label="预计分钟数" onChange={(e) => setHwMinutes(e.target.value)} />
            </div>
            <input className="tv2-input" type="text" value={hwStuck} disabled={hwBusy || offline} placeholder="可选：哪一步卡住了？（只给 1 句启动思路，绝不剧透答案）" aria-label="作业卡点描述" onChange={(e) => setHwStuck(e.target.value)} />
            <div className="tv2-copilot-actions">
              <Button variant="tonal" size="sm" type="submit" loading={hwBusy} disabled={offline || !hwTopic.trim()}>{hwBusy ? '正在核销…' : '核销校内作业'}</Button>
            </div>
          </form>
          {hwError && <Banner tone="danger">{hwError}</Banner>}
          {hwResult && (
            <SurfaceCard tone="low" className="tv2-copilot-receipt">
              <p>{hwResult.writeOffSummary}</p>
              <p className="tv2-unstuck-line"><Chip tone="amber">防剧透提示</Chip> {hwResult.unstuckTrigger.sentence}</p>
              <div className="tv2-copilot-actions">
                <Button variant="text" size="sm" onClick={() => onCompanionHandoff(`校内作业防剧透点拨 · ${hwResult.topic}`, hwResult.unstuckTrigger.companionPrompt, hwResult.topic)}>
                  让同伴继续防剧透点拨
                </Button>
              </div>
            </SurfaceCard>
          )}
          {!schoolStorm && (
            <form className="tv2-copilot-form" onSubmit={(e) => void submitStorm(e)}>
              <strong className="tv2-copilot-label">一句话报备作业过载 / 缺课</strong>
              <div className="tv2-copilot-row">
                <input className="tv2-input" type="text" value={stormInput} disabled={stormBusy || offline} placeholder="例如：今天三科月考卷子太多 / 昨天发烧缺课两天" aria-label="一句话报备突发情况" onChange={(e) => setStormInput(e.target.value)} />
                <Button variant="tonal" size="sm" type="submit" loading={stormBusy} disabled={offline || !stormInput.trim()}>{stormBusy ? '开启中…' : '开启保护'}</Button>
              </div>
            </form>
          )}
          {stormError && <Banner tone="danger">{stormError}</Banner>}
          {stormResult && <Banner tone="sage">{stormResult.summary}</Banner>}
        </div>
      </Disclosure>

      <Disclosure variant="card" summary={<span className="tv2-copilot-summary"><span>离屏带走 · 口袋折叠卡与 5 分钟通勤音频</span><Chip>只听不考</Chip></span>}>
        <div className="tv2-copilot-body">
          <div className="tv2-copilot-actions">
            <Button variant="tonal" size="sm" loading={sheetLoading} disabled={offline} onClick={() => void loadPocketCheatsheet()}>{sheetLoading ? '正在整理…' : '预览 A4 三折口袋卡'}</Button>
            <Button variant="outlined" size="sm" disabled={offline} icon={<Icon name="document" />} onClick={openPrintableCheatsheet}>打印 / 导出 1 页 A4 PDF</Button>
            <Button variant="filled" size="sm" loading={audioLoading} onClick={() => void loadAndPlayCommuteAudio()}>
              {audioLoading ? '准备音频中…' : playingIdx !== null && !paused ? '暂停通勤串讲' : playingIdx !== null && paused ? '继续通勤串讲' : offline ? '听已缓存通勤串讲' : '听 5 分钟通勤串讲'}
            </Button>
          </div>
          {sheetError && <Banner tone="danger">{sheetError}</Banner>}
          {sheetData && (
            <div className="tv2-cheatsheet-preview" aria-label="口袋折叠卡预览">
              <div className="tv2-section-head">
                <strong>{sheetData.title}</strong>
                <span className="tv2-muted">共 {sheetData.totalItems} 条 · 3 栏三折</span>
              </div>
              <div className="tv2-cheatsheet-grid">
                {sheetData.panels.map((panel) => (
                  <div key={panel.panelIndex} className="tv2-cheatsheet-col">
                    <strong>{panel.heading}</strong>
                    <ul>
                      {panel.items.slice(0, 4).map((item) => (
                        <li key={item.id}><span>{item.title}</span><small className="tv2-muted">{item.detail}</small></li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </div>
          )}
          {ttsStatus && <p role="status" className="tv2-muted">{ttsStatus}{ttsUnconfigured && <a href="/settings" className="tv2-inline-link">前往设置配置云端语音</a>}</p>}
          {audioError && <Banner tone="danger">{audioError}</Banner>}
          {briefing && (
            <SurfaceCard tone="low" className="tv2-commute-player" aria-label="通勤音频串讲播放器">
              <div className="tv2-section-head">
                <strong>{briefing.mediaSession.title}</strong>
                <span className="tv2-muted">{playingIdx !== null ? `第 ${playingIdx + 1} / ${briefing.segments.length} 段 · ` : ''}约 {Math.max(1, Math.round(briefing.totalEstimatedSec / 60))} 分钟 · 零公式口语{playingIdx === null && ttsStatus && ' · 静音文字模式'}</span>
              </div>
              <div className="tv2-copilot-actions">
                {playingIdx !== null && (
                  <>
                    <Button variant="tonal" size="sm" onClick={() => speakSegment(briefing, Math.max(0, playingIdx - 1))} disabled={playingIdx <= 0}>上一段</Button>
                    <Button variant="tonal" size="sm" onClick={() => speakSegment(briefing, Math.min(briefing.segments.length - 1, playingIdx + 1))} disabled={playingIdx >= briefing.segments.length - 1}>下一段</Button>
                    <Button variant="text" size="sm" onClick={stopSpeech}>停止</Button>
                  </>
                )}
                <div className="tv2-focus-chips" role="group" aria-label="播报语速">
                  {COMMUTE_SPEEDS.map((rate) => (
                    <Button key={rate} variant={speechRate === rate ? 'filled' : 'outlined'} size="sm" aria-pressed={speechRate === rate} onClick={() => selectSpeechRate(rate)}>{rate === 1.25 ? '1.25x' : `${rate.toFixed(1)}x`}</Button>
                  ))}
                </div>
                <Button variant="tonal" size="sm" onClick={() => bookmarkCurrentSegment()}>{briefing.mediaSession.bookmarkActionLabel}（耳机下一曲也可盲按）</Button>
                {briefing.version === 'commute-audio@2' && <Button variant="outlined" size="sm" onClick={() => void saveCommute()}
                  disabled={offline || savingOffline}>{savingOffline ? '正在保存本集语音…' : '离线保存本集语音'}</Button>}
              </div>
              {savedUntil > Date.now() && <p className="tv2-muted" role="status">本集语音已可离线收听，有效期为保存后 24 小时。</p>}
              {saveError && <Banner tone="danger">{saveError}</Banner>}
              {bookmarkToast && <Banner tone="sage">{bookmarkToast}</Banner>}
              <ol className="tv2-commute-segments">
                {briefing.segments.map((seg, idx) => (
                  <li key={seg.segmentId} className={playingIdx === idx ? 'is-active' : undefined}>
                    <div className="tv2-commute-seg-head">
                      <button type="button" className="tv2-inline-link" onClick={() => speakSegment(briefing, idx)}>{idx + 1}. {seg.title}</button>
                      <button type="button" className="tv2-inline-link" onClick={() => bookmarkCurrentSegment(idx)}>记一下</button>
                    </div>
                    <p className="tv2-muted">{seg.spokenText}</p>
                  </li>
                ))}
              </ol>
            </SurfaceCard>
          )}
          {bookmarks.length > 0 && (
            <div className="tv2-copilot-form" aria-label="回桌前问同伴队列">
              <strong className="tv2-copilot-label">回桌前问同伴（{bookmarks.length}）</strong>
              <div className="tv2-focus-chips">
                {bookmarks.slice(0, 6).map((b) => (
                  <span key={b.segmentId} className="tv2-copilot-actions">
                    <Button variant="tonal" size="sm" onClick={() => askCompanionAboutBookmark(b)}>问同伴 · {b.title}（{b.savedAt}）</Button>
                    <Button variant="text" size="sm" aria-label={`移除标记 ${b.title}`} onClick={() => updateBookmarks(bookmarks.filter(item => item.segmentId !== b.segmentId))}>×</Button>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </Disclosure>
    </section>
  );
}
