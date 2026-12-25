import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../api';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { schoolReliefNote } from '../shared/school-relief';
import { BiweeklyLetter } from './BiweeklyLetter';
import { subscribeTakeawayChanges } from '../shared/takeaway-changes';
import { Banner, Button, Chip, Disclosure, SurfaceCard } from '../ui';
import { TodayCommuteAudio, TtsStatusLine, type TtsNotice } from './TodayCommuteAudio';
import type { SchoolRuleRef, StoredRule, TodayHomeworkTriageState, TodayPreClassHook, TodaySchoolStorm } from './today-types';

export interface TodayPaperPageRouteView {
  readonly materialId: string;
  readonly triageId?: string;
  readonly title: string;
  readonly pageNumber: number;
  readonly mustDoItems: readonly string[];
  readonly skippedItems: readonly string[];
  readonly summary: string;
}

export interface TodaySchoolPulseView {
  readonly jump?: { state: 'suspended_by_jump'; fromLabel: string; toLabel: string; undo_token: string };
  readonly activeChapterId?: string | null;
  readonly nextChapterId?: string | null;
  readonly relievedChapters: readonly { readonly chapterId: string; readonly label: string; readonly hitsLast5d?: number }[];
  readonly paperPageRoutes?: readonly TodayPaperPageRouteView[];
}

export interface TodayCoPilotPanelProps {
  day: string;
  timeZone: string;
  offline: boolean;
  preClassHook?: TodayPreClassHook | null;
  examQuiet?: boolean | undefined;
  homeworkTriage?: TodayHomeworkTriageState;
  schoolStorm?: TodaySchoolStorm | null;
  schoolRules?: readonly StoredRule[];
  locked?: boolean;
  schoolPulse?: TodaySchoolPulseView | null;
  paperPageRoutes?: readonly TodayPaperPageRouteView[];
  onRetractSchoolRule?: (rule: StoredRule) => void;
  onPlanChanged?: () => void;
  onNavigate?: (href: string) => void;
  onCompanionHandoff: (title: string, text: string, topic?: string) => void;
}

export function TodayCoPilotPanel(props: TodayCoPilotPanelProps) {
  const generation = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark, observedDeletionWatermark);
  return <CoPilotPanel key={`${props.timeZone}:${props.day}:${props.examQuiet}:${generation}`} {...props} generation={generation} />;
}

function CoPilotPanel({
  day,
  timeZone,
  offline,
  preClassHook,
  examQuiet,
  homeworkTriage,
  schoolStorm,
  schoolRules,
  locked,
  schoolPulse,
  paperPageRoutes,
  onRetractSchoolRule,
  onPlanChanged,
  onNavigate,
  onCompanionHandoff,
  generation,
}: TodayCoPilotPanelProps & { generation: string }) {
  const [speakingHook, setSpeakingHook] = useState(false);
  const [takeawayVersion, invalidateTakeaways] = useState(0);
  useEffect(() => subscribeTakeawayChanges(() => invalidateTakeaways(n => n + 1)), []);
  const [hookNotice, setHookNotice] = useState<TtsNotice>({ text: '', unconfigured: false });
  const [fetchedPulse, setFetchedPulse] = useState<{
    schoolPulse?: TodaySchoolPulseView | null;
    paperPageRoutes?: readonly TodayPaperPageRouteView[];
  } | null>(null);

  useEffect(() => {
    if (examQuiet || offline || schoolPulse !== undefined || paperPageRoutes !== undefined) return;
    const ac = new AbortController();
    void api<{ schoolPulse?: TodaySchoolPulseView | null; paperPageRoutes?: readonly TodayPaperPageRouteView[] }>(
      `/strategic/alignment?timeZone=${encodeURIComponent(timeZone)}`,
      { signal: ac.signal, cache: 'no-store' },
    )
      .then(res => {
        if (!ac.signal.aborted && res) setFetchedPulse(res);
      })
      .catch(() => {});
    return () => ac.abort();
  }, [examQuiet, offline, schoolPulse, paperPageRoutes, timeZone]);

  const hookPlaying = useRef(false);
  useEffect(() => () => { if (hookPlaying.current) cloudAudioPlayer.stop(); }, []);
  function setHookPlaying(active: boolean) {
    hookPlaying.current = active;
    setSpeakingHook(active);
  }

  function speakPreClassHook() {
    if (!preClassHook) return;
    if (speakingHook) {
      cloudAudioPlayer.stop();
      setHookPlaying(false);
      return;
    }
    setHookPlaying(true);
    setHookNotice({ text: '正在准备云端语音…', unconfigured: false });
    void cloudAudioPlayer
      .play([preClassHook.headline, ...preClassHook.bullets.map(b => b.text)].join('。'), {
        cacheScope: `pre-class:${timeZone}:${day}`,
        onEnded: () => setHookPlaying(false),
      })
      .then(result => {
        if (result.ok) {
          setHookNotice({ text: result.fromCache ? '云端人声 · 已缓存离线可播' : '云端人声', unconfigured: false });
        } else {
          setHookPlaying(false);
          setHookNotice({ text: result.message, unconfigured: result.reason === 'unconfigured' });
        }
      });
  }

  const retract = (ref: Partial<SchoolRuleRef>, kind: 'schoolwork' | 'storm', label: string) => {
    const rule = schoolRules?.find(r => r.id === ref.id && r.rev === ref.rev && r.data.kind === kind);
    return rule && onRetractSchoolRule ? (
      <Button variant="text" size="sm" disabled={locked} onClick={() => onRetractSchoolRule(rule)}>{label}</Button>
    ) : undefined;
  };
  const activeSchoolwork = homeworkTriage?.activeSchoolwork ?? [];
  const activePulse = schoolPulse ?? fetchedPulse?.schoolPulse ?? null;
  const [restoring, setRestoring] = useState(false);
  const [restored, setRestored] = useState('');
  const [problem, setProblem] = useState(false);
  const jump = !offline && activePulse?.jump;
  const restore = async (undo_token: string) => {
    setRestoring(true);
    setProblem(false);
    try {
      await api('/strategic/school-pulse/undo', { method: 'POST', body: { undo_token, timeZone } });
      setRestored(undo_token);
      onPlanChanged?.();
    } catch {
      setProblem(true);
    } finally {
      setRestoring(false);
    }
  };
  const reliefNote = schoolReliefNote(activePulse?.relievedChapters ?? []);
  const activeRoutes = examQuiet ? [] : paperPageRoutes ?? activePulse?.paperPageRoutes ?? fetchedPulse?.paperPageRoutes ?? [];
  const firstRouteHref = activeRoutes[0]?.triageId
    ? `/materials?tab=papers&triage=${encodeURIComponent(activeRoutes[0].triageId)}`
    : null;
  return (
    <section className="tv2-copilot" aria-label="校园共驾与离屏资料">
      {jump && jump.undo_token !== restored && (
        <p className="tv2-muted">
          新卷到了「{jump.toLabel}」，暂缓「{jump.fromLabel}」的额外练习。
          <Button variant="text" size="sm" disabled={locked || restoring}
            onClick={() => void restore(jump.undo_token)}>恢复原安排</Button>
          {problem && <span role="alert">未能恢复，请刷新后再试。</span>}
        </p>
      )}
      {(reliefNote || activeRoutes.length > 0) && (
        <SurfaceCard tone="low" className="tv2-copilot-receipt" aria-label="今日练习调整与纸质划题路线">
          {reliefNote && (
            <div className="tv2-focus-chips">
              <Chip tone="sage">{reliefNote}</Chip>
            </div>
          )}
          {activeRoutes.length > 0 && (
            <p className="tv2-muted">
              纸质页码划题路线：{activeRoutes.slice(0, 3).map(r => r.summary).join('；')}
              {firstRouteHref && (
                onNavigate ? (
                  <Button variant="text" size="sm" onClick={() => onNavigate(firstRouteHref)}>
                    查看划题单
                  </Button>
                ) : (
                  <>
                    {' '}
                    <a href={firstRouteHref} className="tv2-inline-link">查看划题单</a>
                  </>
                )
              )}
            </p>
          )}
        </SurfaceCard>
      )}
      {schoolStorm && (
        <Banner
          tone="sage"
          action={retract(schoolStorm, 'storm', '解除保护')}
        >
          <strong>{schoolStorm.severity === 'missed_class' ? '缺课补位保护生效中' : '校内作业过载保护生效中'}</strong>
          {' · '}
          {schoolStorm.note}（至 {schoolStorm.until}，课外加餐已清零）
        </Banner>
      )}

      {activeSchoolwork.length > 0 && (
        <SurfaceCard tone="low" className="tv2-copilot-receipt" aria-label="今日已记录的校内作业">
          <div className="tv2-focus-chips">
            {activeSchoolwork.map((sw, i) => (
              <span key={sw.id ?? `${sw.topic}-${i}`}>
                <Chip tone="sage">已记录：{sw.topic} · {sw.minutes} 分钟</Chip>
                {retract(sw, 'schoolwork', '撤回作业记录')}
              </span>
            ))}
          </div>
          <p className="tv2-muted">
            有校内作业或突发情况，直接和同伴说一声即可自动调整今日安排。
            <Button
              variant="text"
              size="sm"
              onClick={() =>
                onCompanionHandoff(
                  '校园共驾 · 今日安排调整',
                  '我想和你说一下今晚的校内作业或突发情况，帮我顺手调整今天的安排。',
                )
              }
            >
              和同伴说一声
            </Button>
          </p>
        </SurfaceCard>
      )}

      {!examQuiet && preClassHook && (
        <Disclosure
          variant="card"
          summary={
            <span className="tv2-copilot-summary">
              <Chip tone="sage">课前 90 秒抓手</Chip>
              <span>{preClassHook.topic}</span>
            </span>
          }
        >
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
              <Button variant="tonal" size="sm" onClick={speakPreClassHook}>
                {speakingHook ? '停止朗读' : '朗读这 90 秒抓手'}
              </Button>
            </div>
            <TtsStatusLine notice={hookNotice} />
          </div>
        </Disclosure>
      )}

      {!examQuiet && (
        <TodayCommuteAudio
          key={takeawayVersion}
          timeZone={timeZone}
          offline={offline}
          generation={generation}
          onCompanionHandoff={onCompanionHandoff}
          onStartSpeaking={() => setHookPlaying(false)}
        />
      )}
      {!offline && !examQuiet && <BiweeklyLetter timeZone={timeZone} />}
    </section>
  );
}
