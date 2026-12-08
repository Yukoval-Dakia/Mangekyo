import { useState, useSyncExternalStore } from 'react';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { Banner, Button, Chip, Disclosure, SurfaceCard } from '../ui';
import { TodayCommuteAudio, TtsStatusLine, type TtsNotice } from './TodayCommuteAudio';
import type { StoredRule, TodayHomeworkTriageState, TodayPreClassHook, TodaySchoolStorm } from './today-types';

export interface TodayCoPilotPanelProps {
  day: string;
  timeZone: string;
  offline: boolean;
  preClassHook?: TodayPreClassHook | null;
  homeworkTriage?: TodayHomeworkTriageState;
  schoolStorm?: TodaySchoolStorm | null;
  stormRule?: StoredRule | undefined;
  onRetractStorm?: (rule: StoredRule) => void;
  onPlanChanged?: () => void;
  onCompanionHandoff: (title: string, text: string, topic?: string) => void;
}

export function TodayCoPilotPanel(props: TodayCoPilotPanelProps) {
  const generation = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark, observedDeletionWatermark);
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
  onCompanionHandoff,
  generation,
}: TodayCoPilotPanelProps & { generation: string }) {
  const [speakingHook, setSpeakingHook] = useState(false);
  const [hookNotice, setHookNotice] = useState<TtsNotice>({ text: '', unconfigured: false });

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

      {activeSchoolwork.length > 0 && (
        <SurfaceCard tone="low" className="tv2-copilot-receipt" aria-label="今日已核销校内作业">
          <div className="tv2-focus-chips">
            {activeSchoolwork.map((sw, i) => (
              <Chip key={`${sw.topic}-${i}`} tone="sage">
                已核销：{sw.topic} · {sw.minutes} 分钟
              </Chip>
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
