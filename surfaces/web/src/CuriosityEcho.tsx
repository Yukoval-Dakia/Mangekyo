import { useEffect, useRef, useState } from 'react';
import { api, ApiError, AUTH_REQUIRED_EVENT, formatLearnerError, requestId } from './api';
import { subscribeDeletionWatermark } from './deletion-watermark';
import { openDeskLens } from './shell/desk-lens-events';
import { DialogHost } from './ui/DialogHost';
import { Button } from './ui/Button';
import './curiosity.css';

export type Echo = {
  sourceKind: 'open_question' | 'legacy_note';
  purpose: readonly ['curiosity'];
  noteId: string;
  rev?: number;
  topic: string;
  excerpt?: string;
  prompt: string;
};

export type PendingCuriositySave = {
  readonly requestId: string;
  readonly question: string;
  readonly notes?: string | undefined;
};

export type CuriositySaveErrorKind = 'uncertain' | 'rejected' | 'auth';
export type ClassifiedCuriosityError = {
  readonly kind: CuriositySaveErrorKind;
  readonly message: string;
  readonly rotateRequestId: boolean;
};

const questions = '/me/open-questions';
const questionLimit = 240;
const notesLimit = 1200;
type Draft = { question: string; notes: string };

function curiositySlotKey(scope: string): string {
  let hash = 2166136261;
  for (let i = 0; i < scope.length; i++) hash = Math.imul(hash ^ scope.charCodeAt(i), 16777619);
  return `mangekyo:pending-curiosity:${(hash >>> 0).toString(36)}`;
}

export function readPendingCuriosity(storageKey: string): PendingCuriositySave | null {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingCuriositySave> | null;
    if (!parsed || typeof parsed.requestId !== 'string' || !parsed.requestId.trim() ||
        typeof parsed.question !== 'string') return null;
    return {
      requestId: parsed.requestId,
      question: parsed.question,
      ...(typeof parsed.notes === 'string' && parsed.notes ? { notes: parsed.notes } : {}),
    };
  } catch { return null; }
}

export function writePendingCuriosity(storageKey: string, value: PendingCuriositySave | null): void {
  try {
    if (value === null) sessionStorage.removeItem(storageKey);
    else sessionStorage.setItem(storageKey, JSON.stringify(value));
  } catch { /* storage disabled */ }
}

export function sameCuriosityPayload(
  pending: PendingCuriositySave | null | undefined,
  payload: { readonly question: string; readonly notes?: string | undefined },
): boolean {
  return !!pending && pending.question === payload.question && (pending.notes ?? '') === (payload.notes ?? '');
}

export function classifyCuriositySaveError(error: unknown): ClassifiedCuriosityError {
  if (!(error instanceof ApiError)) {
    return {
      kind: 'uncertain',
      rotateRequestId: false,
      message: '未收到灵感保存回执，暂时无法确认是否已存入。输入已保留，可重试确认，不会重复保存。',
    };
  }
  if (error.status === 401 || error.status === 403) {
    return {
      kind: 'auth',
      rotateRequestId: false,
      message: '需要确认访问权限后才能保存这条灵感，输入已保留。',
    };
  }
  if (error.status === 0 || error.status === 408 || error.status >= 500) {
    return {
      kind: 'uncertain',
      rotateRequestId: false,
      message: error.status === 503
        ? '保存灵感时服务暂时不可用，暂时无法确认是否已存入。输入已保留，可重试确认，不会重复保存。'
        : '保存灵感时服务响应异常，暂时无法确认是否已存入。输入已保留，可重试确认，不会重复保存。',
    };
  }
  if (error.status === 409 && error.code === 'duplicate_request_conflict') {
    return {
      kind: 'rejected',
      rotateRequestId: true,
      message: '这次灵感内容与之前的提交不一致，未覆盖原记录。输入已保留，请核对后重新保存。',
    };
  }
  if (error.status === 409 && error.code === 'open_question_already_archived') {
    return {
      kind: 'rejected',
      rotateRequestId: true,
      message: '上次对应的这条灵感已经归档，不会重新打开。若想另存新灵感，请重新保存。',
    };
  }
  return {
    kind: 'rejected',
    rotateRequestId: error.status !== 429,
    message: `这条灵感未能保存：${formatLearnerError(error, '请检查输入后重试。')}输入已保留。`,
  };
}

function splitQuestion(content: string): Draft {
  const end = content.slice(0, questionLimit).isWellFormed() ? questionLimit : questionLimit - 1;
  return { question: content.slice(0, end).trimEnd(), notes: content.slice(end).trimStart() };
}

function reviewDraft(content: string): Draft {
  const last = content.lastIndexOf('\n');
  if (last < 0) return splitQuestion(content);
  return { question: content.slice(last + 1).trim(), notes: content.slice(0, last).trimEnd() };
}

const fits = ({ question, notes }: Draft) => question.length > 0 && question.length <= questionLimit &&
  notes.length <= notesLimit && question.isWellFormed() && notes.isWellFormed();

type SaveProps = {
  text: string; subject?: '选段' | '我的提问'; onReviewChange?: (open: boolean) => void;
  candidate?: string | undefined;
};

export function SaveCuriosity({ text, ...options }: SaveProps) {
  const content = text.trim().replace(/\r\n?/g, '\n');
  return content ? <SaveQuestion key={content} text={content} {...options} /> : null;
}

function SaveQuestion({ text: content, subject = '选段', onReviewChange, candidate }: SaveProps) {
  const slotKey = curiositySlotKey(`${subject}\0${content}`);
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [errorInfo, setErrorInfo] = useState<{ kind: CuriositySaveErrorKind; message: string } | null>(null);
  const [draft, setDraft] = useState<Draft>();
  const [notesOpen, setNotesOpen] = useState(false);
  const pendingRef = useRef<PendingCuriositySave | null>(readPendingCuriosity(slotKey));
  const savingRef = useRef(false);
  const attemptRef = useRef(0);
  const parts = splitQuestion(candidate ?? content);
  const needsReview = candidate !== undefined || content.length > questionLimit + notesLimit || !fits(parts);
  const saving = state === 'saving';
  const success = needsReview ? '已收藏核对后的内容' : `${subject}已放进好奇心抽屉`;
  const ready = draft && { question: draft.question.trim(), notes: draft.notes.trim() };

  function clearPending() {
    pendingRef.current = null;
    writePendingCuriosity(slotKey, null);
  }

  useEffect(() => {
    const reset = () => {
      attemptRef.current++;
      clearPending();
      setErrorInfo(null);
      setState(prev => prev === 'saving' ? 'idle' : prev);
    };
    const unsubscribe = subscribeDeletionWatermark(reset, true);
    window.addEventListener(AUTH_REQUIRED_EVENT, reset);
    return () => {
      unsubscribe();
      window.removeEventListener(AUTH_REQUIRED_EVENT, reset);
    };
  }, [slotKey]);

  function finish(next: 'idle' | 'saved') {
    attemptRef.current++;
    clearPending();
    setErrorInfo(null);
    setState(next);
    setNotesOpen(false);
    setDraft(undefined);
    if (draft) onReviewChange?.(false);
  }

  function updateDraft(next: Draft) {
    attemptRef.current++;
    const normalized = { question: next.question.trim(), notes: next.notes.trim() };
    if (!sameCuriosityPayload(pendingRef.current, normalized)) clearPending();
    if (normalized.notes) setNotesOpen(true);
    setErrorInfo(null);
    setState(prev => prev === 'error' ? 'idle' : prev);
    setDraft(next);
  }

  async function save({ question, notes }: Draft) {
    if (savingRef.current) return;
    const payload = { question, ...(notes ? { notes } : {}) };
    const existing = sameCuriosityPayload(pendingRef.current, payload)
      ? pendingRef.current
      : sameCuriosityPayload(readPendingCuriosity(slotKey), payload)
        ? readPendingCuriosity(slotKey)
        : null;
    const pending: PendingCuriositySave = existing ?? { requestId: requestId(), ...payload };
    pendingRef.current = pending;
    writePendingCuriosity(slotKey, pending);
    const attempt = ++attemptRef.current;
    savingRef.current = true;
    setErrorInfo(null);
    setState('saving');
    try {
      await api(questions, {
        method: 'POST',
        body: {
          action: 'add', question, ...(notes && { notes }), purpose: 'curiosity', requestId: pending.requestId,
        },
      });
      if (readPendingCuriosity(slotKey)?.requestId === pending.requestId) writePendingCuriosity(slotKey, null);
      if (pendingRef.current?.requestId === pending.requestId) pendingRef.current = null;
      if (attempt !== attemptRef.current) return;
      finish('saved');
    } catch (error) {
      if (attempt !== attemptRef.current) return;
      const classified = classifyCuriositySaveError(error);
      if (classified.rotateRequestId && pendingRef.current?.requestId === pending.requestId) clearPending();
      setErrorInfo({ kind: classified.kind, message: classified.message });
      setState('error');
    } finally {
      savingRef.current = false;
    }
  }

  function start() {
    if (!needsReview) return void save(parts);
    const initial = candidate !== undefined ? parts : reviewDraft(content);
    onReviewChange?.(true);
    setErrorInfo(null);
    setState('idle');
    setNotesOpen(Boolean(initial.notes.trim()));
    setDraft(initial);
  }

  const showNotes = Boolean(draft && (notesOpen || draft.notes.trim()));

  const triggerLabel = state === 'saved'
    ? success
    : saving
      ? '正在保存…'
      : state === 'error' && !draft
        ? (errorInfo?.kind === 'uncertain' ? '重试确认保存' : '重新保存')
        : `把${subject}放进好奇心抽屉`;

  return <>
    <Button type="button" variant="text" size="sm" disabled={state === 'saved' || saving || !!draft} onClick={start}>
      {triggerLabel}
    </Button>
    {!draft && state === 'error' && errorInfo && <small role="alert">{errorInfo.message}</small>}
    {draft && ready && <div onKeyDown={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()}>
      <DialogHost open onClose={() => finish('idle')} dismissible={!saving} className="curiosity-review" title="核对要收藏的内容"
        footer={<>
          {!fits(ready) && <p role="status">请填写问题，并将两栏都调整到容量以内。</p>}
          {state === 'error' && errorInfo && <p role="alert">{errorInfo.message}</p>}
          <div className="dialog-actions">
            <Button type="button" variant="text" disabled={saving} onClick={() => finish('idle')}>取消</Button>
            <Button type="button" disabled={saving || !fits(ready)} onClick={() => void save(ready)}>
              {saving ? '正在保存…' : state === 'error' && errorInfo?.kind === 'uncertain' ? '重试确认' : '确认保存'}
            </Button>
          </div>
        </>}>
        {candidate !== undefined
          ? <p>请核对自己的提问。若开头的引用也是你写的，可选「重置为原文」后编辑。保存的内容会独立保留。</p>
          : <p>请精炼成一句想记住的问题，超出部分可按需留作补充。原文不变。</p>}
        <label className="field">问题 · {ready.question.length} / {questionLimit}
          <textarea
            rows={1}
            className="curiosity-question-input"
            value={draft.question}
            disabled={saving}
            aria-invalid={!ready.question || ready.question.length > questionLimit}
            onChange={e => updateDraft({ ...draft, question: e.target.value })}
          />
        </label>
        {showNotes ? (
          <div className="curiosity-notes-section">
            <div className="curiosity-notes-head">
              <span className="curiosity-notes-label">
                补充背景或摘录（选填） · {ready.notes.length} / {notesLimit}
              </span>
              {!draft.notes.trim() && (
                <Button
                  type="button"
                  variant="text"
                  size="sm"
                  disabled={saving}
                  aria-expanded={true}
                  onClick={() => setNotesOpen(false)}
                >
                  收起
                </Button>
              )}
            </div>
            <label className="field">
              <textarea
                rows={4}
                aria-label="补充背景或摘录（选填）"
                value={draft.notes}
                disabled={saving}
                aria-invalid={ready.notes.length > notesLimit}
                onChange={e => updateDraft({ ...draft, notes: e.target.value })}
              />
            </label>
          </div>
        ) : (
          <div className="curiosity-notes-bar">
            <Button
              type="button"
              variant="text"
              size="sm"
              className="curiosity-notes-toggle"
              disabled={saving}
              aria-expanded={false}
              onClick={() => setNotesOpen(true)}
            >
              补充背景或摘录（选填）
            </Button>
          </div>
        )}
        <div className="dialog-actions">
          <Button
            type="button"
            variant="text"
            disabled={saving}
            onClick={() => {
              const reset = candidate !== undefined ? splitQuestion(content) : reviewDraft(content);
              setNotesOpen(Boolean(reset.notes.trim()));
              updateDraft(reset);
            }}
          >
            重置为原文
          </Button>
          {draft.notes && (
            <Button
              type="button"
              variant="tonal"
              disabled={saving}
              onClick={() => {
                setNotesOpen(false);
                updateDraft({ ...draft, notes: '' });
              }}
            >
              清空补充
            </Button>
          )}
        </div>
      </DialogHost>
    </div>}
  </>;
}

export function exploreCuriosity({ topic, excerpt }: Pick<Echo, 'topic' | 'excerpt'>, context?: string) {
  const question = [topic, excerpt].filter(Boolean).join('\n');
  openDeskLens('companion', {
    curiosity: true, title: '好奇心抽屉',
    prompt: context ? `【好奇心抽屉 · ${context}】\n${question}` : question,
  });
}

export function CuriosityEcho({
  echo, context, onArchive, onDismiss, onDismissState, dismissState, onRefresh,
}: {
  echo: Echo;
  context: string | { projectTitle?: string };
  onArchive?: (id: string, reason?: 'archived' | 'already_archived') => void;
  onDismiss?: (noteId: string, token?: number) => void;
  onDismissState?: (phase: 'saving' | 'error', noteId: string, token?: number) => number | void;
  dismissState?: 'saving' | 'error' | undefined;
  onRefresh?: () => void;
}) {
  const [exploring, setExploring] = useState(false);
  const [includeTitle, setIncludeTitle] = useState(false);
  const projectTitle = typeof context === 'string' ? undefined : context.projectTitle;
  const [state, setState] = useState<'visible' | 'saving' | 'hidden' | 'conflict' | 'unavailable' | 'error'>(
    () => dismissState ?? 'visible',
  );
  const archiveReqRef = useRef<string | undefined>(undefined);
  const busyRef = useRef(false);

  useEffect(() => {
    archiveReqRef.current = undefined;
    setIncludeTitle(false);
    setState(prev => (prev === 'conflict' || prev === 'unavailable' || prev === 'error') ? 'visible' : prev);
  }, [echo.noteId, echo.rev]);

  useEffect(() => {
    setIncludeTitle(false);
  }, [projectTitle]);

  useEffect(() => {
    if (dismissState === 'saving') setState(prev => prev === 'hidden' ? prev : 'saving');
    else if (dismissState === 'error') setState(prev => (prev === 'visible' || prev === 'saving') ? 'error' : prev);
    else setState(prev => prev === 'saving' ? 'visible' : prev);
  }, [dismissState]);

  if (state === 'hidden' || echo.purpose?.length !== 1 || echo.purpose[0] !== 'curiosity') return null;
  const stale = state === 'conflict' || state === 'unavailable';
  const canArchive = exploring && !stale && echo.sourceKind === 'open_question' && echo.rev !== undefined;

  async function hide(archive: boolean) {
    if (busyRef.current || state === 'saving' || dismissState === 'saving') return;
    busyRef.current = true;
    setState('saving');
    const rawToken = archive ? undefined : onDismissState?.('saving', echo.noteId);
    const dismissToken = typeof rawToken === 'number' ? rawToken : undefined;
    try {
      if (archive) {
        const reqId = (archiveReqRef.current ??= requestId());
        await api(questions, {
          method: 'POST',
          body: { action: 'archive', id: echo.noteId, expectedRev: echo.rev, requestId: reqId },
        });
        archiveReqRef.current = undefined;
        onArchive?.(echo.noteId, 'archived');
      } else {
        await api('/curiosity/echo/dismiss', { method: 'POST', body: {} });
        onDismiss?.(echo.noteId, dismissToken);
      }
      setState('hidden');
    } catch (error) {
      if (!archive) {
        onDismissState?.('error', echo.noteId, dismissToken);
        setState('error');
        return;
      }
      if (error instanceof ApiError && error.status === 409 && error.code === 'open_question_already_archived') {
        archiveReqRef.current = undefined;
        onArchive?.(echo.noteId, 'already_archived');
        setState('hidden');
        return;
      }
      if (error instanceof ApiError && error.status === 409 && error.code === 'revision_conflict') {
        archiveReqRef.current = undefined;
        setState('conflict');
        return;
      }
      if (error instanceof ApiError &&
          (error.status === 404 || error.status === 410 || error.code === 'open_question_unavailable')) {
        archiveReqRef.current = undefined;
        setState('unavailable');
        return;
      }
      setState('error');
    } finally {
      busyRef.current = false;
    }
  }

  return (
    <aside className="curiosity-echo" aria-label="旧日回声">
      <span title={echo.topic}>{echo.prompt}
        {projectTitle && <label>
          <input type="checkbox" checked={includeTitle} onChange={e => setIncludeTitle(e.currentTarget.checked)} />
          仅本轮带上作品题名《{projectTitle}》
        </label>}
      </span>
      <div>
        <Button type="button" variant="text" size="sm" disabled={state === 'saving'} onClick={() => {
          exploreCuriosity(echo, typeof context === 'string' ? context : includeTitle ? projectTitle : undefined);
          setIncludeTitle(false);
          setExploring(true);
        }}>{typeof context === 'string' ? '借这节聊两句' : '和同伴聊两句'}</Button>
        <Button type="button" variant="text" size="sm" disabled={state === 'saving'} onClick={() => void hide(false)}>先留着</Button>
      </div>
      {canArchive && (
        <footer>
          <Button type="button" variant="text" size="sm" disabled={state === 'saving'}
            onClick={() => void hide(true)}>这个问题我想通了</Button>
        </footer>
      )}
      {state === 'conflict' && (
        <footer>
          <small role="alert">这条灵感在别处有更新，请先核对最新内容，再决定是否收起。</small>
          {onRefresh && (
            <Button type="button" variant="text" size="sm" onClick={onRefresh}>刷新核对</Button>
          )}
        </footer>
      )}
      {state === 'unavailable' && (
        <footer>
          <small role="alert">这条灵感已移除或当前不可用，请刷新核对。</small>
          {onRefresh && (
            <Button type="button" variant="text" size="sm" onClick={onRefresh}>刷新列表</Button>
          )}
        </footer>
      )}
      {state === 'error' && <small role="alert">服务暂时异常，尚未确认是否收好，请稍后重试。</small>}
    </aside>
  );
}
