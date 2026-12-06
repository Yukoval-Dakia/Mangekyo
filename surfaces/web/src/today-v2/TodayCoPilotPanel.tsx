import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { api, formatLearnerError, requestId } from '../api';
import { bindDeletionWatermark, observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { Banner, Button, Chip, Disclosure, SurfaceCard } from '../ui';
import { TodayCommuteAudio, TtsStatusLine, type TtsNotice } from './TodayCommuteAudio';
import type {
  StoredRule,
  TodayHomeworkTriageResponse,
  TodayHomeworkTriageState,
  TodayPreClassHook,
  TodaySchoolStorm,
  TodayStormResponse,
} from './today-types';

export interface TodayCoPilotPanelProps {
  day: string;
  timeZone: string;
  offline: boolean;
  preClassHook?: TodayPreClassHook | null;
  homeworkTriage?: TodayHomeworkTriageState;
  schoolStorm?: TodaySchoolStorm | null;
  stormRule?: StoredRule | undefined;
  onRetractStorm?: (rule: StoredRule) => void;
  onPlanChanged: () => void;
  onCompanionHandoff: (title: string, text: string, topic?: string) => void;
}

export function TodayCoPilotPanel(props: TodayCoPilotPanelProps) {
  const generation = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark);
  return <CoPilotPanel key={`${props.timeZone}:${generation}`} {...props} generation={generation} />;
}

function CoPilotPanel({
  day,
  timeZone,
  offline,
  preClassHook,
  homeworkTriage,
  schoolStorm,
  stormRule,
  onRetractStorm,
  onPlanChanged,
  onCompanionHandoff,
  generation,
}: TodayCoPilotPanelProps & { generation: string }) {
  const [hw, setHw] = useState({
    topic: '',
    minutes: '30',
    stuck: '',
    busy: false,
    error: '',
    result: null as TodayHomeworkTriageResponse | null,
  });
  const [storm, setStorm] = useState({ input: '', busy: false, error: '', result: null as TodayStormResponse | null });
  const [speakingHook, setSpeakingHook] = useState(false);
  const [hookNotice, setHookNotice] = useState<TtsNotice>({ text: '', unconfigured: false });

  function postToday<T>(path: string, body: Record<string, unknown>) {
    const id = requestId();
    return api<T>(path, {
      method: 'POST',
      body: { ...body, date: day, timeZone, requestId: id, deletionWatermark: bindDeletionWatermark(id) },
    });
  }

  async function submitHomeworkTriage(e: FormEvent) {
    e.preventDefault();
    const topic = hw.topic.trim();
    if (hw.busy || !topic) return;
    setHw(prev => ({ ...prev, busy: true, error: '' }));
    try {
      const minutes = Math.max(5, Math.min(240, Number(hw.minutes) || 30));
      const res = await postToday<TodayHomeworkTriageResponse>('/today/homework-triage', {
        topic,
        minutes,
        ...(hw.stuck.trim() ? { stuckPrompt: hw.stuck.trim() } : {}),
      });
      setHw(prev => ({ ...prev, topic: '', stuck: '', result: res }));
      onPlanChanged();
    } catch (err) {
      setHw(prev => ({ ...prev, error: formatLearnerError(err, '校内作业核销暂时没提交成功，请稍后再试。') }));
    } finally {
      setHw(prev => ({ ...prev, busy: false }));
    }
  }

  async function submitStorm(e: FormEvent) {
    e.preventDefault();
    const sentence = storm.input.trim();
    if (storm.busy || !sentence) return;
    setStorm(prev => ({ ...prev, busy: true, error: '' }));
    try {
      const res = await postToday<TodayStormResponse>('/today/storm', { sentence });
      setStorm(prev => ({ ...prev, input: '', result: res }));
      onPlanChanged();
    } catch (err) {
      setStorm(prev => ({ ...prev, error: formatLearnerError(err, '突发保护暂时没生效，请稍后再试。') }));
    } finally {
      setStorm(prev => ({ ...prev, busy: false }));
    }
  }

  function speakPreClassHook() {
    if (!preClassHook) return;
    if (speakingHook) {
      cloudAudioPlayer.stop();
      setSpeakingHook(false);
      return;
    }
    setSpeakingHook(true);
    setHookNotice({ text: '正在准备云端语音…', unconfigured: false });
    void cloudAudioPlayer
      .play([preClassHook.headline, ...preClassHook.bullets.map(b => b.text)].join('。'), {
        cacheScope: `pre-class:${timeZone}:${day}`,
        onEnded: () => setSpeakingHook(false),
      })
      .then(result => {
        if (result.ok) {
          setHookNotice({ text: result.fromCache ? '云端人声 · 已缓存离线可播' : '云端人声', unconfigured: false });
        } else {
          setSpeakingHook(false);
          setHookNotice({ text: result.message, unconfigured: result.reason === 'unconfigured' });
        }
      });
  }

  const activeSchoolwork = homeworkTriage?.activeSchoolwork ?? [];
  return (
    <section className="tv2-copilot" aria-label="校园共驾与离屏资料">
      {schoolStorm && (
        <Banner
          tone="sage"
          action={
            stormRule && onRetractStorm ? (
              <Button variant="text" size="sm" onClick={() => onRetractStorm(stormRule)}>
                解除保护
              </Button>
            ) : undefined
          }
        >
          <strong>{schoolStorm.severity === 'missed_class' ? '缺课补位保护生效中' : '校内作业过载保护生效中'}</strong>
          {' · '}
          {schoolStorm.note}（至 {schoolStorm.until}，课外加餐已清零）
        </Banner>
      )}

      {preClassHook && (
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
              {activeSchoolwork.map((sw, i) => (
                <Chip key={`${sw.topic}-${i}`} tone="sage">
                  已核销：{sw.topic} · {sw.minutes} 分钟
                </Chip>
              ))}
            </div>
          )}
          <form className="tv2-copilot-form" onSubmit={e => void submitHomeworkTriage(e)}>
            <strong className="tv2-copilot-label">校内作业核销 + 防剧透 1 句卡点启动</strong>
            <div className="tv2-copilot-row">
              <input
                className="tv2-input"
                type="text"
                value={hw.topic}
                disabled={hw.busy || offline}
                placeholder="今晚校内作业主题（如：导数单调性大卷）"
                aria-label="校内作业主题"
                onChange={e => setHw(p => ({ ...p, topic: e.target.value }))}
              />
              <input
                className="tv2-input tv2-input--short"
                type="number"
                min={5}
                max={240}
                value={hw.minutes}
                disabled={hw.busy || offline}
                aria-label="预计分钟数"
                onChange={e => setHw(p => ({ ...p, minutes: e.target.value }))}
              />
            </div>
            <input
              className="tv2-input"
              type="text"
              value={hw.stuck}
              disabled={hw.busy || offline}
              placeholder="可选：哪一步卡住了？（只给 1 句启动思路，绝不剧透答案）"
              aria-label="作业卡点描述"
              onChange={e => setHw(p => ({ ...p, stuck: e.target.value }))}
            />
            <div className="tv2-copilot-actions">
              <Button variant="tonal" size="sm" type="submit" loading={hw.busy} disabled={offline || !hw.topic.trim()}>
                {hw.busy ? '正在核销…' : '核销校内作业'}
              </Button>
            </div>
          </form>
          {hw.error && <Banner tone="danger">{hw.error}</Banner>}
          {hw.result && (
            <SurfaceCard tone="low" className="tv2-copilot-receipt">
              <p>{hw.result.writeOffSummary}</p>
              <p className="tv2-unstuck-line">
                <Chip tone="amber">防剧透提示</Chip> {hw.result.unstuckTrigger.sentence}
              </p>
              <div className="tv2-copilot-actions">
                <Button
                  variant="text"
                  size="sm"
                  onClick={() =>
                    onCompanionHandoff(
                      `校内作业防剧透点拨 · ${hw.result!.topic}`,
                      hw.result!.unstuckTrigger.companionPrompt,
                      hw.result!.topic,
                    )
                  }
                >
                  让同伴继续防剧透点拨
                </Button>
              </div>
            </SurfaceCard>
          )}
          {!schoolStorm && (
            <form className="tv2-copilot-form" onSubmit={e => void submitStorm(e)}>
              <strong className="tv2-copilot-label">一句话报备作业过载 / 缺课</strong>
              <div className="tv2-copilot-row">
                <input
                  className="tv2-input"
                  type="text"
                  value={storm.input}
                  disabled={storm.busy || offline}
                  placeholder="例如：今天三科月考卷子太多 / 昨天发烧缺课两天"
                  aria-label="一句话报备突发情况"
                  onChange={e => setStorm(p => ({ ...p, input: e.target.value }))}
                />
                <Button variant="tonal" size="sm" type="submit" loading={storm.busy} disabled={offline || !storm.input.trim()}>
                  {storm.busy ? '开启中…' : '开启保护'}
                </Button>
              </div>
            </form>
          )}
          {storm.error && <Banner tone="danger">{storm.error}</Banner>}
          {storm.result && <Banner tone="sage">{storm.result.summary}</Banner>}
        </div>
      </Disclosure>

      <TodayCommuteAudio
        timeZone={timeZone}
        offline={offline}
        generation={generation}
        onCompanionHandoff={onCompanionHandoff}
        onStartSpeaking={() => setSpeakingHook(false)}
      />
    </section>
  );
}
