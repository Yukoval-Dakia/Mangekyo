import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, formatLearnerError } from '../api.ts';
import { errorStageLabel } from '../learning-labels.ts';
import MathText from '../math-text.tsx';
import { Button } from '../ui';
import { runOptimisticUndoAction } from '../ui/UndoToast';
import { confirmOwnWordsDisplay, isNotFound, loadTakeawayReview, openOwnWords, requestId, saveTakeaway, undoTakeaway } from './api.ts';
import type { L0Source, OpenedHintState, OwnWordsConceptWitness, SavedTakeawayState, TakeawayReview, WorkbookV2Expected } from './types.ts';

const MAX_TAKEAWAY = 60;

function formatDaysAgo(iso?: string, referenceIso?: string): string | null {
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(parsed)) return null;
  const ref = referenceIso ? Date.parse(referenceIso) : Number.NaN;
  const days = Math.max(0, Math.round(((Number.isFinite(ref) ? ref : Date.now()) - parsed) / 86_400_000));
  return days === 0 ? '今天' : `${days} 天前`;
}

export function formatExpectedValue(expected: string | WorkbookV2Expected | null | undefined): string | null {
  if (!expected) return null;
  if (typeof expected === 'string') return expected.trim() || null;
  if (expected.kind === 'numeric') return expected.unit ? `${expected.value} ${expected.unit}` : String(expected.value);
  if (expected.kind === 'exact') return expected.values.length ? expected.values.join(' / ') : null;
  return expected.rubric.trim() || null;
}

function isElementVisible(el: HTMLElement | null): boolean {
  if (!el || document.visibilityState !== 'visible' || !el.isConnected || !el.getClientRects().length) return false;
  const { width, height } = el.getBoundingClientRect();
  if (width <= 0 || height <= 0) return false;
  const style = getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity) > 0;
}

export function OwnWordsHint({ paperId, paperRev, itemId, source, submitted, initialOpened, onOpenedChange }: {
  paperId: string; paperRev?: number | undefined; itemId: string; source?: L0Source | undefined;
  submitted: boolean; initialOpened?: OpenedHintState | null | undefined;
  onOpenedChange?: ((next: OpenedHintState) => void) | undefined;
}) {
  const [state, setState] = useState<
    { phase: 'idle' | 'opening' | 'unsupported' } | ({ phase: 'shown' } & OpenedHintState) | { phase: 'error'; message: string }
  >(() => (initialOpened ? { phase: 'shown', ...initialOpened } : { phase: 'idle' }));
  const textRef = useRef<HTMLDivElement | null>(null);
  const submittedRef = useRef(submitted);
  submittedRef.current = submitted;
  const displaySentRef = useRef<string | null>(initialOpened?.reported ? initialOpened.displayRef : null);
  const sourcePayload = source && paperRev !== undefined ? { paperRev, itemId, ...source } : null;

  const open = useCallback(() => {
    if (!sourcePayload || submittedRef.current || (state.phase !== 'idle' && state.phase !== 'error')) return;
    setState({ phase: 'opening' });
    openOwnWords(paperId, sourcePayload)
      .then(result => {
        if (submittedRef.current) return;
        const opened: OpenedHintState = { text: result.text, displayRef: result.displayRef, reported: false };
        setState({ phase: 'shown', ...opened });
        onOpenedChange?.(opened);
      })
      .catch(caught => {
        if (submittedRef.current) return;
        setState(isNotFound(caught) ? { phase: 'unsupported' } : { phase: 'error', message: formatLearnerError(caught, '暂时无法获取提示') });
      });
  }, [paperId, sourcePayload, state.phase, onOpenedChange]);

  useEffect(() => {
    if (state.phase !== 'shown' || state.reported || submitted || !sourcePayload || displaySentRef.current === state.displayRef) return;
    let cancelled = false;
    let frame1 = 0;
    let frame2 = 0;
    const schedule = () => {
      if (cancelled || submittedRef.current || displaySentRef.current === state.displayRef) return;
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
      frame1 = requestAnimationFrame(() => {
        frame2 = requestAnimationFrame(() => {
          if (cancelled || submittedRef.current || displaySentRef.current === state.displayRef || !isElementVisible(textRef.current)) return;
          displaySentRef.current = state.displayRef;
          confirmOwnWordsDisplay(paperId, { ...sourcePayload, displayRef: state.displayRef }).then(() => {
            onOpenedChange?.({ text: state.text, displayRef: state.displayRef, reported: true });
            if (!cancelled) setState(cur => (cur.phase === 'shown' ? { ...cur, reported: true } : cur));
          }, () => { displaySentRef.current = null; });
        });
      });
    };
    const onVis = () => { if (document.visibilityState === 'visible') schedule(); };
    if (document.visibilityState === 'visible') schedule();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVis);
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
    };
  }, [state, submitted, paperId, sourcePayload, onOpenedChange]);

  if (!source || paperRev === undefined || submitted) return null;
  return (
    <div className="wbv2-ownwords">
      <div className={`wbv2-l0${state.phase === 'idle' ? ' is-idle' : ''}`}>
        {state.phase === 'idle' && (
          <div className="wbv2-quiet-row">
            <span className="wbv2-quiet-label">上次作答留有自用方向（默认隐藏）</span>
            <Button variant="text" size="sm" onClick={open}>查看方向</Button>
          </div>
        )}
        {state.phase === 'opening' && <p className="wbv2-quiet-label">正在读取自留方向…</p>}
        {state.phase === 'unsupported' && <p className="wbv2-quiet-label">当前暂未启用这项提示，不影响作答。</p>}
        {state.phase === 'error' && (
          <div className="wbv2-quiet-row">
            <span className="wbv2-quiet-label">{state.message}</span>
            <Button variant="text" size="sm" onClick={open}>重试</Button>
          </div>
        )}
        {state.phase === 'shown' && (
          <>
            <p className="wbv2-l0-kicker">你之前留下的方向</p>
            <div className="hint-text" ref={textRef}><MathText text={state.text} /></div>
            <p className="src">来自上次作答的自留口诀</p>
          </>
        )}
      </div>
    </div>
  );
}

export function OwnWordsTakeawayEditor({
  paperId, attemptId, attemptRev, itemId, concept, submitted, initialSaved, onSavedChange,
}: {
  paperId: string; attemptId: string; attemptRev?: number | undefined; itemId: string;
  concept?: OwnWordsConceptWitness | string | undefined; submitted: boolean;
  initialSaved?: SavedTakeawayState | null | undefined;
  onSavedChange?: ((next: SavedTakeawayState | null) => void) | undefined;
}) {
  const [text, setText] = useState(initialSaved?.text ?? '');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<SavedTakeawayState | null>(initialSaved ?? null);
  const [error, setError] = useState('');
  const [statusNotice, setStatusNotice] = useState('');
  const [unsupported, setUnsupported] = useState(false);
  const [review, setReview] = useState<TakeawayReview | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);

  useEffect(() => {
    if (!submitted) return;
    const controller = new AbortController();
    loadTakeawayReview(paperId, attemptId, itemId, controller.signal)
      .then(result => { if (!controller.signal.aborted) setReview(result); })
      .catch(caught => { if (!controller.signal.aborted && !isNotFound(caught) && !(caught instanceof ApiError && caught.status === 403)) return; });
    return () => controller.abort();
  }, [submitted, paperId, attemptId, itemId]);

  const trimmed = text.trim();
  const remaining = MAX_TAKEAWAY - trimmed.length;
  const canSave = attemptRev !== undefined && trimmed.length > 0 && remaining >= 0 && !trimmed.includes('\u0000') && !busy && !saved;

  const markUndone = useCallback(() => {
    setSaved(null);
    setStatusNotice('已撤回这条口诀，可重新编辑或留空。');
    onSavedChange?.(null);
  }, [onSavedChange]);

  const save = useCallback(() => {
    if (!canSave || attemptRev === undefined) return;
    setBusy(true);
    setError('');
    setStatusNotice('');
    void runOptimisticUndoAction({
      pendingMessage: '正在保存这条口诀…',
      successMessage: '已保存口诀，可撤回（⌘Z）。',
      undoLabel: '撤回',
      applyOptimistic: () => setSaved({ id: 'optimistic', undoToken: '', text: trimmed }),
      rollback: () => setSaved(null),
      errorMessage: caught => {
        if (isNotFound(caught)) {
          setUnsupported(true);
          return '当前暂不支持保存口诀。';
        }
        const msg = formatLearnerError(caught, '保存失败，请重试。');
        setError(msg);
        return msg;
      },
      execute: async () => {
        const receipt = await saveTakeaway(paperId, attemptId, {
          requestId: requestId(), attemptRev, itemId, text: trimmed, ...(concept ? { concept } : {}),
        });
        const nextSaved: SavedTakeawayState = { id: receipt.id, undoToken: receipt.undo_token, text: trimmed };
        setSaved(nextSaved);
        onSavedChange?.(nextSaved);
        return receipt;
      },
      getUndoToken: receipt => receipt.undo_token,
      onUndo: async undoToken => {
        if (!undoToken) return;
        await undoTakeaway(paperId, undoToken);
        markUndone();
      },
    }).finally(() => setBusy(false));
  }, [canSave, paperId, attemptId, attemptRev, itemId, trimmed, concept, onSavedChange, markUndone]);

  const undo = useCallback(() => {
    if (!saved) return;
    setBusy(true);
    setError('');
    undoTakeaway(paperId, saved.undoToken)
      .then(markUndone)
      .catch(caught => {
        if (isNotFound(caught)) markUndone();
        else setError(formatLearnerError(caught, '撤回失败，请重试。'));
      })
      .finally(() => setBusy(false));
  }, [saved, paperId, markUndone]);

  if (!submitted) return null;
  const reviewText = review?.text?.trim() || null;
  const daysLabel = formatDaysAgo(review?.takeawaySavedAt, review?.submittedAt);
  const hasPriorTakeaway = reviewText !== null || review?.takeawayRev !== undefined || Boolean(review?.takeawaySavedAt);
  const pureIndependentHit = Boolean(review && hasPriorTakeaway && review.result === 'correct' && (review.helpLevel === 'independent' || review.helpLevel === 0));
  const stageText = review?.errorStage?.trim() ? errorStageLabel(review.errorStage.trim()) ?? '关键推演步骤' : null;
  const lostWithErrorStage = Boolean(review && reviewText && (review.result === 'incorrect' || review.result === 'partial') && review.helpLevel !== 'unknown' && stageText);
  const formattedExpected = formatExpectedValue(review?.expected);

  return (
    <div className="wbv2-takeaway">
      {pureIndependentHit && (
        <div className="wbv2-hit-quiet" role="status">
          <em>命中你{daysLabel ? ` ${daysLabel}` : '之前'}留的口诀{reviewText ? '：' : ''}</em>
          {reviewText && <span>「{reviewText}」</span>}
        </div>
      )}
      {lostWithErrorStage && reviewText && stageText && (
        <div className="wbv2-compare-grid" aria-label="旧口诀与本次错步对照">
          <section className="wbv2-compare-col">
            <h5>你之前留的口诀{daysLabel ? `（${daysLabel}）` : ''}</h5>
            <div className="wbv2-compare-body"><MathText text={reviewText} /></div>
          </section>
          <section className="wbv2-compare-col is-diverge">
            <h5>本次错步分叉 · {stageText}</h5>
            <div className="wbv2-compare-body">
              {review?.explanation ? <MathText text={review.explanation} /> : formattedExpected ? <MathText text={`参考答案：${formattedExpected}`} /> : (
                <p>本题在「{stageText}」环节出现分叉，可结合旧口诀补一句更贴近错步的提醒。</p>
              )}
            </div>
          </section>
        </div>
      )}
      {attemptRev !== undefined && (!saved && !editorOpen && !hasPriorTakeaway ? (
        <Button variant="outlined" size="sm" onClick={() => setEditorOpen(true)}>+ 给下次留一句提醒</Button>
      ) : (
        <>
          <h4>给自己留句口诀（选填，≤{MAX_TAKEAWAY} 字）</h4>
          {unsupported ? <p className="hit">当前后端暂不支持口诀保存，不影响本次复盘。</p> : (
            <>
              <textarea value={saved ? saved.text : text} maxLength={MAX_TAKEAWAY * 2} disabled={busy || !!saved} aria-label="自留口诀"
                placeholder="下次看到这类题，先想到的一句话…" onChange={e => { setText(e.currentTarget.value); if (statusNotice) setStatusNotice(''); }} />
              <div className="row">
                <span className={`count${remaining < 0 ? ' is-over' : ''}`}>
                  {saved ? '已保存' : remaining >= 0 ? `还可写 ${remaining} 字` : `已超出 ${-remaining} 字`}
                </span>
                {!saved && <Button variant="tonal" size="sm" disabled={!canSave} onClick={save}>{busy ? '保存中…' : '留一句'}</Button>}
              </div>
              {saved && (
                <div className="undo-bar">
                  <span>已帮你记住，下次做同类题可能用到。</span>
                  <button type="button" onClick={undo} disabled={busy}>撤回</button>
                </div>
              )}
              {statusNotice && !saved && <p className="hit">{statusNotice}</p>}
              {error && <p className="wbv2-error">{error}</p>}
            </>
          )}
        </>
      ))}
    </div>
  );
}
