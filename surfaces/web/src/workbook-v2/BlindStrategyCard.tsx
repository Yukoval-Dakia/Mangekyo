import { useState } from 'react';
import { api, ApiError, submissionId } from '../api';
import { bindDeletionWatermark } from '../deletion-watermark';
import MathText from '../math-text';
import { Button, Chip } from '../ui';

export type StrategyPrompt = { prompt: string; choices: string[]; index: number; total: number };
type Contrast = { strategy: string; term: string; change: string };
type Result = {
  feedback: { correct: true; chapterTitle: string; reason: string } |
    { correct: false; similarity: string; current: Contrast; neighbor: Contrast };
  next: StrategyPrompt | null;
};
export type BlindStrategyProps = {
  hideChapterCue: true;
  initial: StrategyPrompt;
  activity: { id: string; rev: number; timeZone: string; lastOpenedAt: string; mode: string; duration?: string };
  onExit: () => void;
};

function Discriminator({ label, item }: { label: string; item: Contrast }) {
  return (
    <div>
      <strong>{label} · {item.strategy}</strong>
      <p>决胜判别词 <mark>{item.term}</mark></p>
      <MathText text={item.change} />
    </div>
  );
}

export function BlindStrategyCard({ initial, activity, onExit }: BlindStrategyProps) {
  const [question, setQuestion] = useState(initial);
  const [picked, setPicked] = useState<number | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const feedback = result?.feedback;
  async function choose(choice: number) {
    if (picked !== null) return;
    setPicked(choice);
    const requestId = submissionId();
    try {
      setResult(await api<Result>('/today/submit', {
        method: 'POST',
        body: {
          ...activity, requestId, kind: 'strategy_selection', index: question.index, choice,
          consent: 'teaching', deletionWatermark: bindDeletionWatermark(requestId),
        },
      }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '还不能确认作答是否保存成功，请回「今天」查看。');
    }
  }
  function next() {
    if (!result?.next) return;
    setQuestion(result.next);
    setResult(null);
    setPicked(null);
    setDraft('');
  }
  return (
    <article className="wbv2-card wbv2-blind" aria-label="盲选起手式">
      <header className="wbv2-qhead">
        <Chip tone="sage">盲选起手式 · 第 {question.index + 1} / {question.total} 题</Chip>
        <Button size="sm" variant="text" onClick={onExit}>返回今天</Button>
      </header>
      {error ? <p role="alert">{error}</p> : (
        <>
          <div className="wbv2-prompt"><MathText text={question.prompt} /></div>
          <p>先不急着算到底，这题第一步你会怎么做？</p>
          {!feedback && (
            <details>
              <summary>先用一句话打个草稿</summary>
              <textarea aria-label="第一步草稿" rows={2} maxLength={200} value={draft}
                onChange={event => setDraft(event.currentTarget.value)} />
            </details>
          )}
          <div className="wbv2-choices" role="group" aria-label="选择起手式">
            {question.choices.map((choice, i) => (
              <button key={choice} type="button" className="wbv2-choice" data-selected={picked === i || undefined}
                disabled={picked !== null} onClick={() => void choose(i)}>
                <span className="wbv2-choice-key">{String.fromCharCode(65 + i)}</span>
                <span className="wbv2-choice-text"><MathText text={choice} /></span>
              </button>
            ))}
          </div>
          {picked === null && <small>点选后保存这次练习，用于教学。草稿只留在本页。</small>}
          {picked !== null && !feedback && <p role="status">正在核对这一步…</p>}
          {feedback?.correct && (
            <section role="status" aria-label="揭晓">
              <p><strong>选对了 · </strong>{feedback.chapterTitle}</p>
              <p>{feedback.reason}</p>
            </section>
          )}
          {feedback && !feedback.correct && (
            <section role="status" aria-label="并排对比">
              <p>表面相似处 · {feedback.similarity}</p>
              <div className="wbv2-blind-pair">
                <Discriminator label="本题" item={feedback.current} />
                <Discriminator label="易混题" item={feedback.neighbor} />
              </div>
            </section>
          )}
          {result && <Button variant="filled" onClick={result.next ? next : onExit}>
            {result.next ? '下一题' : '完成，返回今天'}
          </Button>}
        </>
      )}
    </article>
  );
}
