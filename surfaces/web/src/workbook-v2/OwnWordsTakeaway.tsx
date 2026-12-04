import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, formatLearnerError } from '../api.ts';
import MathText from '../math-text.tsx';
import { runOptimisticUndoAction } from '../ui/UndoToast';
import {
  confirmOwnWordsDisplay,
  isNotFound,
  loadTakeawayReview,
  openOwnWords,
  requestId,
  saveTakeaway,
  undoTakeaway,
} from './api.ts';
import type {
  L0Source,
  OpenedHintState,
  OwnWordsConceptWitness,
  SavedTakeawayState,
  TakeawayReview,
  WorkbookV2Expected,
} from './types.ts';

const MAX_TAKEAWAY = 60;

const ERROR_STAGE_LABELS: Record<string, string> = {
  reading: '审题读条件',
  modeling: '列式与建模',
  strategy: '思路与方法选择',
  execution: '计算与推演过程',
  expression: '表达与作答规范',
};

function formatErrorStage(stage: string): string {
  return ERROR_STAGE_LABELS[stage] ?? '关键推演步骤';
}

function formatDaysAgo(iso?: string, referenceIso?: string): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const referenceParsed = referenceIso ? Date.parse(referenceIso) : Number.NaN;
  const baseTime = Number.isFinite(referenceParsed) ? referenceParsed : Date.now();
  const days = Math.max(0, Math.round((baseTime - parsed) / 86_400_000));
  return days === 0 ? '今天' : `${days} 天前`;
}

export function formatExpectedValue(expected: string | WorkbookV2Expected | null | undefined): string | null {
  if (!expected) return null;
  if (typeof expected === 'string') return expected.trim() || null;
  if (expected.kind === 'numeric') {
    return expected.unit ? `${expected.value} ${expected.unit}` : String(expected.value);
  }
  if (expected.kind === 'exact') {
    return expected.values.length ? expected.values.join(' / ') : null;
  }
  return expected.rubric.trim() || null;
}

function isElementVisible(element: HTMLElement | null): boolean {
  if (!element || document.visibilityState !== 'visible') return false;
  if (!element.isConnected || element.getClientRects().length === 0) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const computed = getComputedStyle(element);
  return computed.display !== 'none' && computed.visibility !== 'hidden' && parseFloat(computed.opacity) > 0;
}

function isIndependentHelpLevel(helpLevel: TakeawayReview['helpLevel']): boolean {
  return helpLevel === 'independent' || helpLevel === 0;
}

export function OwnWordsHint({
  paperId,
  paperRev,
  itemId,
  source,
  submitted,
  initialOpened,
  onOpenedChange,
}: {
  paperId: string;
  paperRev?: number | undefined;
  itemId: string;
  source?: L0Source | undefined;
  submitted: boolean;
  initialOpened?: OpenedHintState | null | undefined;
  onOpenedChange?: ((next: OpenedHintState) => void) | undefined;
}) {
  const [state, setState] = useState<
    | { phase: 'idle' }
    | { phase: 'opening' }
    | { phase: 'shown'; text: string; displayRef: string; reported: boolean }
    | { phase: 'error'; message: string }
    | { phase: 'unsupported' }
  >(() =>
    initialOpened
      ? { phase: 'shown', text: initialOpened.text, displayRef: initialOpened.displayRef, reported: initialOpened.reported }
      : { phase: 'idle' },
  );
  const textRef = useRef<HTMLDivElement | null>(null);
  const submittedRef = useRef(submitted);
  submittedRef.current = submitted;
  const displaySentRef = useRef<string | null>(initialOpened?.reported ? initialOpened.displayRef : null);
  const activeKeyRef = useRef(`${paperId}:${itemId}`);
  activeKeyRef.current = `${paperId}:${itemId}`;

  useEffect(() => {
    setState(
      initialOpened
        ? { phase: 'shown', text: initialOpened.text, displayRef: initialOpened.displayRef, reported: initialOpened.reported }
        : { phase: 'idle' },
    );
    displaySentRef.current = initialOpened?.reported ? initialOpened.displayRef : null;
  }, [paperId, itemId, initialOpened]);

  const open = useCallback(() => {
    if (!source || paperRev === undefined || submittedRef.current || (state.phase !== 'idle' && state.phase !== 'error')) return;
    const requestKey = `${paperId}:${itemId}`;
    setState({ phase: 'opening' });
    const payload = {
      paperRev,
      itemId,
      sourcePaperId: source.sourcePaperId,
      sourceAttempt: source.sourceAttempt,
      sourceItemId: source.sourceItemId,
      ...(source.issuance !== undefined ? { issuance: source.issuance } : {}),
    };
    openOwnWords(paperId, payload)
      .then((result) => {
        if (submittedRef.current || activeKeyRef.current !== requestKey) return;
        const opened: OpenedHintState = { text: result.text, displayRef: result.displayRef, reported: false };
        setState({ phase: 'shown', ...opened });
        onOpenedChange?.(opened);
      })
      .catch((error: unknown) => {
        if (submittedRef.current || activeKeyRef.current !== requestKey) return;
        if (isNotFound(error)) {
          setState({ phase: 'unsupported' });
          return;
        }
        setState({ phase: 'error', message: error instanceof Error ? error.message : '暂时无法获取提示' });
      });
  }, [paperId, paperRev, itemId, source, state.phase, onOpenedChange]);

  useEffect(() => {
    if (
      state.phase !== 'shown' ||
      state.reported ||
      submitted ||
      submittedRef.current ||
      !source ||
      paperRev === undefined ||
      displaySentRef.current === state.displayRef
    ) {
      return;
    }
    let cancelled = false;
    let firstFrame = 0;
    let secondFrame = 0;
    const scheduleConfirm = () => {
      if (cancelled || submittedRef.current || displaySentRef.current === state.displayRef) return;
      if (firstFrame) cancelAnimationFrame(firstFrame);
      if (secondFrame) cancelAnimationFrame(secondFrame);
      firstFrame = requestAnimationFrame(() => {
        secondFrame = requestAnimationFrame(() => {
          if (cancelled || submittedRef.current || displaySentRef.current === state.displayRef) return;
          if (!isElementVisible(textRef.current)) return;
          displaySentRef.current = state.displayRef;
          const payload = {
            paperRev,
            itemId,
            displayRef: state.displayRef,
            sourcePaperId: source.sourcePaperId,
            sourceAttempt: source.sourceAttempt,
            sourceItemId: source.sourceItemId,
            ...(source.issuance !== undefined ? { issuance: source.issuance } : {}),
          };
          confirmOwnWordsDisplay(paperId, payload)
            .then(() => {
              const reportedState: OpenedHintState = { text: state.text, displayRef: state.displayRef, reported: true };
              onOpenedChange?.(reportedState);
              if (!cancelled) setState((current) => (current.phase === 'shown' ? { ...current, reported: true } : current));
            })
            .catch(() => {
              displaySentRef.current = null;
            });
        });
      });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') scheduleConfirm();
    };
    if (document.visibilityState === 'visible') scheduleConfirm();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (firstFrame) cancelAnimationFrame(firstFrame);
      if (secondFrame) cancelAnimationFrame(secondFrame);
    };
  }, [state, submitted, paperId, paperRev, itemId, source, onOpenedChange]);

  if (!source || paperRev === undefined || submitted) return null;

  return (
    <div className="wbv2-ownwords">
      <div className={`wbv2-l0${state.phase === 'idle' ? ' is-idle' : ''}`}>
        {state.phase === 'idle' && (
          <div className="wbv2-quiet-row">
            <span className="wbv2-quiet-label">上次作答留有自用方向（默认隐藏）</span>
            <button type="button" className="m3-btn m3-btn--text m3-btn--sm" onClick={open}>
              查看方向
            </button>
          </div>
        )}
        {state.phase === 'opening' && <p className="wbv2-quiet-label">正在读取自留方向…</p>}
        {state.phase === 'unsupported' && <p className="wbv2-quiet-label">当前暂未启用这项提示，不影响作答。</p>}
        {state.phase === 'error' && (
          <div className="wbv2-quiet-row">
            <span className="wbv2-quiet-label">{state.message}</span>
            <button type="button" className="m3-btn m3-btn--text m3-btn--sm" onClick={open}>
              重试
            </button>
          </div>
        )}
        {state.phase === 'shown' && (
          <>
            <p className="wbv2-l0-kicker">你之前留下的方向</p>
            <div className="hint-text" ref={textRef}>
              <MathText text={state.text} />
            </div>
            <p className="src">来自上次作答的自留口诀</p>
          </>
        )}
      </div>
    </div>
  );
}

export function OwnWordsTakeawayEditor({
  paperId,
  attemptId,
  attemptRev,
  itemId,
  concept,
  submitted,
  initialSaved,
  onSavedChange,
}: {
  paperId: string;
  attemptId: string;
  attemptRev?: number | undefined;
  itemId: string;
  concept?: OwnWordsConceptWitness | string | undefined;
  submitted: boolean;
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
  const activeKeyRef = useRef(`${paperId}:${attemptId}:${itemId}`);
  activeKeyRef.current = `${paperId}:${attemptId}:${itemId}`;

  useEffect(() => {
    setText(initialSaved?.text ?? '');
    setSaved(initialSaved ?? null);
    setBusy(false);
    setError('');
    setStatusNotice('');
    setUnsupported(false);
    setReview(null);
  }, [paperId, attemptId, itemId, initialSaved]);

  useEffect(() => {
    if (!submitted) return;
    const controller = new AbortController();
    loadTakeawayReview(paperId, attemptId, itemId, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setReview(result);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        if (isNotFound(caught) || (caught instanceof ApiError && caught.status === 403)) return;
      });
    return () => controller.abort();
  }, [submitted, paperId, attemptId, itemId]);

  const trimmed = text.trim();
  const hasNullChar = trimmed.includes('\u0000');
  const length = trimmed.length;
  const remaining = MAX_TAKEAWAY - length;
  const canSave = attemptRev !== undefined && length > 0 && remaining >= 0 && !hasNullChar && !busy && !saved;

  const save = useCallback(() => {
    if (!canSave || attemptRev === undefined) return;
    const requestKey = `${paperId}:${attemptId}:${itemId}`;
    setBusy(true);
    setError('');
    setStatusNotice('');
    void runOptimisticUndoAction({
      pendingMessage: '正在保存这条口诀…',
      successMessage: '已保存口诀，可撤回（⌘Z）。',
      undoLabel: '撤回',
      applyOptimistic: () => {
        setSaved({ id: 'optimistic', undoToken: '', text: trimmed });
      },
      rollback: () => {
        if (activeKeyRef.current === requestKey) setSaved(null);
      },
      errorMessage: caught => {
        if (activeKeyRef.current === requestKey) {
          if (isNotFound(caught)) {
            setUnsupported(true);
            return '当前暂不支持保存口诀。';
          }
          const msg = formatLearnerError(caught, '保存失败，请重试。');
          setError(msg);
          return msg;
        }
        return '保存失败，请重试。';
      },
      execute: async () => {
        const receipt = await saveTakeaway(paperId, attemptId, {
          requestId: requestId(),
          attemptRev,
          itemId,
          text: trimmed,
          ...(concept ? { concept } : {}),
        });
        if (activeKeyRef.current === requestKey) {
          const nextSaved: SavedTakeawayState = { id: receipt.id, undoToken: receipt.undo_token, text: trimmed };
          setSaved(nextSaved);
          onSavedChange?.(nextSaved);
        }
        return receipt;
      },
      getUndoToken: receipt => receipt.undo_token,
      onUndo: async undoToken => {
        if (!undoToken) return;
        await undoTakeaway(paperId, undoToken);
        if (activeKeyRef.current === requestKey) {
          setSaved(null);
          setStatusNotice('已撤回这条口诀，可重新编辑或留空。');
          onSavedChange?.(null);
        }
      },
    }).finally(() => {
      if (activeKeyRef.current === requestKey) setBusy(false);
    });
  }, [canSave, paperId, attemptId, attemptRev, itemId, trimmed, concept, onSavedChange]);

  const undo = useCallback(() => {
    if (!saved) return;
    const requestKey = `${paperId}:${attemptId}:${itemId}`;
    setBusy(true);
    setError('');
    undoTakeaway(paperId, saved.undoToken)
      .then(() => {
        if (activeKeyRef.current !== requestKey) return;
        setSaved(null);
        setStatusNotice('已撤回这条口诀，可重新编辑或留空。');
        onSavedChange?.(null);
      })
      .catch((caught: unknown) => {
        if (activeKeyRef.current !== requestKey) return;
        if (isNotFound(caught)) {
          setSaved(null);
          setStatusNotice('已撤回这条口诀，可重新编辑或留空。');
          onSavedChange?.(null);
          return;
        }
        setError(caught instanceof Error ? caught.message : '撤回失败，请重试。');
      })
      .finally(() => {
        if (activeKeyRef.current === requestKey) setBusy(false);
      });
  }, [saved, paperId, attemptId, itemId, onSavedChange]);

  if (!submitted) return null;

  const reviewText = review?.text?.trim() ? review.text.trim() : null;
  const daysLabel = formatDaysAgo(review?.takeawaySavedAt, review?.submittedAt);
  const hasPriorTakeaway =
    reviewText !== null || review?.takeawayRev !== undefined || Boolean(review?.takeawaySavedAt);
  const pureIndependentHit =
    review !== null &&
    hasPriorTakeaway &&
    review.result === 'correct' &&
    isIndependentHelpLevel(review.helpLevel);
  const realErrorStage =
    typeof review?.errorStage === 'string' && review.errorStage.trim() !== '' ? review.errorStage.trim() : null;
  const lostWithErrorStage =
    review !== null &&
    reviewText !== null &&
    (review.result === 'incorrect' || review.result === 'partial') &&
    review.helpLevel !== 'unknown' &&
    realErrorStage !== null;
  const formattedExpected = formatExpectedValue(review?.expected);

  return (
    <div className="wbv2-takeaway">
      {pureIndependentHit && (
        <div className="wbv2-hit-quiet" role="status">
          <em>命中你{daysLabel ? ` ${daysLabel}` : '之前'}留的口诀{reviewText ? '：' : ''}</em>
          {reviewText && <span>「{reviewText}」</span>}
        </div>
      )}
      {lostWithErrorStage && (
        <div className="wbv2-compare-grid" aria-label="旧口诀与本次错步对照">
          <section className="wbv2-compare-col">
            <h5>你之前留的口诀{daysLabel ? `（${daysLabel}）` : ''}</h5>
            <div className="wbv2-compare-body">
              <MathText text={reviewText} />
            </div>
          </section>
          <section className="wbv2-compare-col is-diverge">
            <h5>本次错步分叉 · {formatErrorStage(realErrorStage)}</h5>
            <div className="wbv2-compare-body">
              {review.explanation ? (
                <MathText text={review.explanation} />
              ) : formattedExpected ? (
                <MathText text={`参考答案：${formattedExpected}`} />
              ) : (
                <p>本题在「{formatErrorStage(realErrorStage)}」环节出现分叉，可结合旧口诀补一句更贴近错步的提醒。</p>
              )}
            </div>
          </section>
        </div>
      )}
      {attemptRev !== undefined && !saved && !editorOpen && !hasPriorTakeaway && (
        <button type="button" className="wbv2-l0-btn wbv2-takeaway-open" onClick={() => setEditorOpen(true)}>
          + 给下次留一句提醒
        </button>
      )}
      {attemptRev !== undefined && (saved || editorOpen || hasPriorTakeaway) && (
        <>
          <h4>给自己留句口诀（选填，≤{MAX_TAKEAWAY} 字）</h4>
          {unsupported ? (
            <p className="hit">当前后端暂不支持口诀保存，不影响本次复盘。</p>
          ) : (
            <>
              <textarea
                value={saved ? saved.text : text}
                maxLength={MAX_TAKEAWAY * 2}
                placeholder="下次看到这类题，先想到的一句话…"
                disabled={busy || !!saved}
                onChange={(event) => {
                  setText(event.currentTarget.value);
                  if (statusNotice) setStatusNotice('');
                }}
                aria-label="自留口诀"
              />
              <div className="row">
                <span className={`count${remaining < 0 ? ' is-over' : ''}`}>
                  {saved ? '已保存' : remaining >= 0 ? `还可写 ${remaining} 字` : `已超出 ${-remaining} 字`}
                </span>
                {!saved && (
                  <button type="button" className="wbv2-l0-btn" disabled={!canSave} onClick={save}>
                    {busy ? '保存中…' : '留一句'}
                  </button>
                )}
              </div>
              {saved && (
                <div className="undo-bar">
                  <span>已帮你记住，下次做同类题可能用到。</span>
                  <button type="button" onClick={undo} disabled={busy}>
                    撤回
                  </button>
                </div>
              )}
              {statusNotice && !saved && <p className="hit">{statusNotice}</p>}
              {error && <p className="wbv2-error">{error}</p>}
            </>
          )}
        </>
      )}
    </div>
  );
}
