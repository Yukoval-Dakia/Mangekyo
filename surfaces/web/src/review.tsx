import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, deletedSubmission, submissionId } from './api';
import { AnswerCorrection, submissionTarget } from './memory-overview/InlineCorrection';
import { PageTitle, ReadState } from './workspace';
import { paperPracticePath } from './builtin-packs';
import { RecurringErrorStrip, type ErrorCluster } from './recurring-error-strip';
import { observedDeletionWatermark, subscribeDeletionWatermark } from './deletion-watermark';
import { navigateSpa } from './shared/safe-navigation';
import { useVisibleDocument } from './workbook-presentation';
import { foldTexEscapes } from './iqdb';
import MathText from './math-text';
import { Message } from './message';
import { Chip, Disclosure } from './ui';
import { MonsterShellStripOverlay, PastWorkContrastCard, type ContrastPairView, type ShellStripView,
} from './knowledge-graph/MotifContrastWidgets.tsx';
import './review.css';

export type ReviewEntry = {
  attemptId?: string; conceptIds?: readonly string[];
  paperId: string; title: string; questionId: string; prompt: string;
  recurringErrorCluster?: ErrorCluster;
  shellStrip?: ShellStripView | null; contrastPairs?: readonly ContrastPairView[];
  answer: string; answerKind?: 'photo'; expected: string; explanation: string | null;
  correction?: {
    completed: boolean; verdict?: 'correct' | 'incorrect' | 'partial' | 'pending' | 'self-check';
    correctedAnswer?: string | number; repairedStepIndex?: number;
  };
};

function correctionStatus({ correction }: ReviewEntry) {
  if (!correction) return '未订正';
  const { completed, verdict, repairedStepIndex } = correction;
  if (repairedStepIndex !== undefined) {
    if (completed) return '步骤修复通过';
    return verdict === 'incorrect' || verdict === 'partial' ? '步骤修复未通过' : '步骤修复待判';
  }
  if (!completed) return '订正未通过';
  if (verdict === 'correct') return '订正判对';
  if (verdict === 'pending') return '已订正 · 待判';
  return verdict === 'partial' ? '已订正 · 部分正确' : '已订正';
}

function useReviewEntries() {
  const visible = useVisibleDocument();
  const generation = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark);
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<ReviewEntry[]>();
  const [error, setError] = useState(false);
  useLayoutEffect(() => {
    setData(undefined);
    setError(false);
    if (!visible) return;
    const controller = new AbortController();
    void api<ReviewEntry[]>('/review', {signal: controller.signal, cache: 'no-store'}).then(entries => {
      if (!controller.signal.aborted && generation === observedDeletionWatermark()) setData(entries);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [visible, generation, revision]);
  return {data, error, reload: () => setRevision(n => n + 1)};
}

function reviewSheetAnswer(item: ReviewEntry) {
  return item.answerKind === 'photo' ? '照片作答（未随附图片）' : item.answer;
}

export function Mistakes({ onNavigate }: { onNavigate?: ((href: string) => void) | undefined }) {
  const items = useReviewEntries();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const intent = useRef({text:'', id:''});
  const [filter, setFilter] = useState('');
  const statuses: string[] = [...new Set(items.data?.map(correctionStatus))];
  const active = statuses.includes(filter) ? filter : '';
  const visible = active ? items.data?.filter(item => correctionStatus(item) === active) : items.data;
  const entries: string[] = [];
  let hasPhotoOnly = false;
  for (const item of visible ?? []) {
    const answerText = reviewSheetAnswer(item);
    const text = '《' + item.title + '》\n题目：' + item.prompt
      + '\n我的作答：' + answerText + '\n参考答案：' + item.expected;
    if ([...entries, text].join('\n\n').length > 3000 || entries.length >= 5) break;
    entries.push(text);
    if (item.answerKind === 'photo') hasPhotoOnly = true;
  }
  async function discuss() {
    if (busy) return;
    const text = entries.join('\n\n');
    const title = '错题复习单 · '+new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric'}).format(new Date());
    if (intent.current.text !== text) intent.current = {text, id:submissionId()};
    setBusy(true);
    try {
      const {id} = await api<{id:string}>('/materials',{method:'POST',body:{requestId:intent.current.id,title,text}});
      navigateSpa('/companion?review=1&material='+id, onNavigate);
    } catch (error) {
      if (deletedSubmission(error)) {
        intent.current = {text:'',id:''};
        items.reload();
        setError('删除状态已变化，请核对当前错题后重新交入。');
      } else setError('复习单暂时未能保存，可以重试。');
      setBusy(false);
    }
  }
  const focusId = typeof location !== 'undefined' ? (new URLSearchParams(location.search).get('focus') ?? '') : '';
  return (
    <>
    <PageTitle title="错题回看"><a className="tonal-button" href="/papers">我的练习</a></PageTitle>
    <ReadState resource={items} />
    {statuses.length > 1 && (
      <label className="field" style={{ gridTemplateColumns: 'auto auto', alignItems: 'center', justifyContent: 'start', marginBlock: 12 }}>
        订正状态
        <select value={active} onChange={event => setFilter(event.target.value)} disabled={busy}>
          <option value="">全部</option>
          {statuses.map(status => <option key={status}>{status}</option>)}
        </select>
      </label>
    )}
    {entries.length > 0 && (
        <section className="goal-panel">
      <h2>这几题可能错在同一步吗？</h2>
      <p>
        将下方前 {entries.length} 题的题面、原答和参考答案保存为复习单。
        {hasPhotoOnly ? '照片作答仅记说明，不随单附带图片。' : ''}
        改答和反思不随单保存。与同伴讨论前需授权学习。
      </p>
      <button className="tonal-button" disabled={busy} onClick={() => void discuss()}>保存复习单，找同伴分析</button>
      {error && <p role="alert">{error}</p>}
    </section>
      )}
    {items.data?.length === 0 && (
        <section className="goal-panel review-empty"><h2>还没有待复习的错题</h2><p>练习中答错的题会收在这里。再答正确后，原作答保留在卷子的历史里。</p><a className="tonal-button" href="/papers">打开练习</a></section>
      )}
    {visible?.map(item => (
      <ReviewCard key={(item.attemptId ?? item.paperId) + ':' + item.questionId} item={item}
        focused={Boolean(focusId && (item.questionId === focusId || item.paperId === focusId))} onNavigate={onNavigate} />))}
  </>
  );
}

function ReviewCard({item, focused, onNavigate,
}: {item: ReviewEntry; focused?: boolean; onNavigate?: ((href: string) => void) | undefined;
}) {
  const {paperId, questionId} = item;
  const cardRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focused) cardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  }, [focused]);
  const reopen = useCallback(async (signal: AbortSignal) => {
    const entries = await api<ReviewEntry[]>('/review', {signal, cache: 'no-store'});
    return entries.find(row => row.paperId === paperId && row.questionId === questionId)?.recurringErrorCluster;
  }, [paperId, questionId],
  );
  return (
    <article ref={cardRef} className={focused ? 'review-item is-focused' : 'review-item'} data-focused={focused || undefined}>
    <small>{item.title}</small>{' '}<Chip>{correctionStatus(item)}</Chip>
    <div role="heading" aria-level={2} style={{ fontSize: '1.15rem', fontWeight: 650, lineHeight: 1.6 }}>
        <MathText text={foldTexEscapes(item.prompt)} />
    </div>
    <MathText text={item.answerKind === 'photo' ? '原答　照片作答' : `原答　${foldTexEscapes(item.answer)}`} />
    {item.correction?.correctedAnswer !== undefined && (
      <Disclosure variant="card" lazy summary={item.correction.repairedStepIndex === undefined
        ? '查看我的改答' : `查看我的改答 · 修复第 ${item.correction.repairedStepIndex + 1} 步`}>
        <MathText text={foldTexEscapes(String(item.correction.correctedAnswer))} />
      </Disclosure>
    )}
    <RecurringErrorStrip initial={item.recurringErrorCluster} reopen={reopen}/>
    {item.conceptIds?.[0] && (
      <AnswerCorrection conceptId={item.conceptIds[0]} targetSubmissionId={submissionTarget(item.attemptId, questionId)} />
    )}
    <MonsterShellStripOverlay strip={item.shellStrip} {...(onNavigate ? { onNavigate } : {})} />
    <PastWorkContrastCard pairs={item.contrastPairs ?? []} />
    <Disclosure variant="card" lazy summary="看参考答案"><MathText text={foldTexEscapes(item.expected)} />{item.explanation && <Message text={item.explanation} />}</Disclosure>
    <a className="text-button" href={paperPracticePath(item.paperId)}>回原卷重做</a>
  </article>
  );
}
