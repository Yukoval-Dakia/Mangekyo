import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, SurfaceCard } from '../ui';
import { handleSpaNavigation } from './shared';
import { formatDayLabel } from './today-types';
import './exam-taper.css';

export type ExamTaperCardData = {
  readonly stage: 'steady' | 'quiet' | 'exam_day';
  readonly date: string;
  readonly title: string | null;
  readonly stableTopics: readonly string[];
  readonly pocketTopics: readonly string[];
  readonly reviews: readonly { readonly title: string; readonly href: string }[];
};

const reminders = [
  '出门前确认准考证、证件、文具与到场时间。',
  '开考先扫一遍题量，给检查留出几分钟。',
  '遇到卡题先做标记，完成手边能拿稳的题再回看。',
];
const stages = { steady: '考前稳态收敛', quiet: '考前安静回看', exam_day: '考试日 · 平静锚点' };

export function ExamTaperCard({ data, onNavigate }: {
  readonly data: ExamTaperCardData;
  readonly onNavigate?: ((href: string) => void) | undefined;
}) {
  const [speaking, setSpeaking] = useState(false);
  const [audioUnavailable, setAudioUnavailable] = useState(false);
  const playing = useRef<SpeechSynthesisUtterance | null>(null);
  const stopTimer = useRef<number | undefined>(undefined);
  const notes = [
    ...data.pocketTopics.map(topic => `回想上次「${topic}」失分的那一步，写下你已经会用的检查动作。`),
    '读完题先圈条件和单位。',
    '作图先检查坐标、方向与标号。',
    '留一点时间核对答题位置和结果。',
  ].slice(0, 3);
  const recap = [
    ...data.stableTopics.map(topic => `用自己的话回想一个你已经掌握的要点：${topic}。`),
    ...notes,
  ];
  useEffect(() => () => {
    window.clearTimeout(stopTimer.current);
    if (playing.current) {
      playing.current.onend = null;
      playing.current.onerror = null;
      window.speechSynthesis.cancel();
      playing.current = null;
    }
  }, []);

  function stop() {
    window.clearTimeout(stopTimer.current);
    if (playing.current) {
      playing.current.onend = null;
      playing.current.onerror = null;
      playing.current = null;
      window.speechSynthesis.cancel();
    }
    setSpeaking(false);
  }

  function speak() {
    if (speaking) return stop();
    const synthesis = window.speechSynthesis;
    const voice = synthesis?.getVoices().find(candidate => candidate.localService && /^zh(?:-|_)/i.test(candidate.lang));
    if (!voice) return setAudioUnavailable(true);
    setAudioUnavailable(false);
    const speech = new SpeechSynthesisUtterance(recap.join(' '));
    speech.voice = voice;
    speech.rate = 0.8;
    speech.onend = stop;
    speech.onerror = () => { stop(); setAudioUnavailable(true); };
    playing.current = speech;
    setSpeaking(true);
    synthesis.speak(speech);
    stopTimer.current = window.setTimeout(stop, 5 * 60_000);
  }

  return (
    <>
      <SurfaceCard as="section" tone="low" className="tv2-focus">
        <h2>{stages[data.stage]}</h2>
        <p className="tv2-focus-why">{formatDayLabel(data.date)}{data.title && ` · ${data.title}`}</p>
        {data.stage === 'exam_day' ? <ol>{reminders.map(text => <li key={text}>{text}</li>)}</ol> : null}
        {data.stage === 'steady' ? (
          data.reviews.length ? <ul>{data.reviews.map(review =>
            <li key={review.href}><a className="tv2-inline-link" href={review.href} onClick={event => handleSpaNavigation(event, review.href, onNavigate)}>{review.title}</a></li>,
          )}</ul> : <p className="tv2-focus-why">今天没有需要优先回看的旧漏。</p>
        ) : null}
        {data.stage === 'quiet' ? (
          <>
            <h3>已经掌握的内容</h3>
            {data.stableTopics.length ? <ul>{data.stableTopics.map(topic => <li key={topic}>{topic}</li>)}</ul>
              : <p className="tv2-focus-why">可以只回看下面这张卡。</p>}
            <details><summary>5 分钟口语串讲</summary>
              <p className="tv2-focus-why">听完后用自己的话复述要点，整段留约 5 分钟。</p>
              <ol>{recap.map(text => <li key={text}>{text}</li>)}</ol>
              <Button variant="tonal" onClick={speak}>{speaking ? '停止朗读' : '本机朗读'}</Button>
              {audioUnavailable && <p role="status">本机暂时没有可用的中文语音，可以自行轻声串讲。</p>}
            </details>
          </>
        ) : null}
      </SurfaceCard>
      {data.stage !== 'exam_day' && <>
        <SurfaceCard as="section" tone="lowest" className="tv2-focus">
          <h2>考前口袋防雷卡</h2>
          <ol>{notes.map(text => <li key={text}>{text}</li>)}</ol>
          <div className="tv2-focus-actions"><Button variant="tonal" onClick={() => window.print()}>打印 A4</Button></div>
        </SurfaceCard>
        {typeof document !== 'undefined' && createPortal(
          <section className="exam-taper-print"><h1>考前口袋防雷卡</h1>
            <ol>{notes.map(text => <li key={text}>{text}</li>)}</ol></section>,
          document.body,
        )}
      </>}
    </>
  );
}
