import { Dictation } from './classroom-voice';
import { useDraftWatermark } from './draft-watermark';
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ErasureProgress, readErasure } from './erasure';
import { latestKey } from './deletion-watermark';
import { enqueue } from './offline-queue';
import { api, deletedSubmission, remember, remembered, requestId, submissionId, type Settings } from './api';
import { Icon } from './icons';

const MaterialOriginal = lazy(() => import('./intake').then((m) => ({ default: m.MaterialOriginal })));
const VocabCuePanel = lazy(() => import('./materials-v2/VocabCuePanel').then((m) => ({ default: m.VocabCuePanel })));
const MathText = lazy(() => import('./math-text'));

export type Material = { id: string; title: string; text: string; learningUse?: boolean };
export type Workspace = { materials: Material[]; goal: string | null };
export type ChatLink = { id: string; title: string; caseId: string };
export type Resource<T> = { data: T | undefined; error: boolean; reload: () => void };

export function useResource<T>(path: string | null): Resource<T> & {replace: (value: T) => void} {
  const [data, setData] = useState<T>();
  const [error, setError] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (path === null) {
      setData(undefined);
      setError(false);
      return;
    }
    const controller = new AbortController();
    setError(false);
    api<T>(path, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [path, version]);
  useEffect(() => {
    if (path !== '/workspace') return;
    const refresh = () => {setData(undefined);setVersion(n => n + 1);};
    const stored = (e:StorageEvent) => {if (e.key === latestKey) refresh();};
    window.addEventListener(latestKey,refresh);
    window.addEventListener('storage',stored);
    return () => {window.removeEventListener(latestKey,refresh);window.removeEventListener('storage',stored);};
  },[path]);
  return { data: path === null ? undefined : data, error: path !== null && error, reload: () => setVersion((n) => n + 1),
    replace(value) { if (path === null) return; setData(value); setError(false); setVersion(n => n + 1); } };
}

export function ReadState({ resource }: { resource: Resource<unknown> }) {
  if (resource.error)
    return (
      <p role="alert">
        暂时无法读取。{' '}
        <button className="text-button" onClick={resource.reload}>
          重试
        </button>
      </p>
    );
  return !resource.data ? (
    <p role="status" className="muted">
      正在读取…
    </p>
  ) : null;
}

export function PageTitle({ title, children, meta }: { title: string; children?: ReactNode; meta?: string }) {
  return (
    <header className="section-heading">
      <div>
        {meta && <p className="heading-meta">{meta}</p>}
        <h1>{title}</h1>
      </div>
      {children}
    </header>
  );
}

export function ListLink({
  href,
  title,
  detail,
  icon,
}: {
  href: string;
  title: string;
  detail: string;
  icon: 'book' | 'practice' | 'chat' | 'document' | 'history' | 'today';
}) {
  return (
    <a className="list-link" href={href}>
      <span className={'list-symbol symbol-' + icon}>
        <Icon name={icon} />
      </span>
      <span className="list-copy">
        <strong>{title}</strong>
        <small>{detail}</small>
      </span>
      <Icon name="chevron" />
    </a>
  );
}

export const materialPath = (id: string) => '/materials/saved/' + encodeURIComponent(id);
export const chatPath = (id: string) => '/companion?session=' + encodeURIComponent(id);

export function SavedMaterial({
  library,
  id,
  settings,
  onNavigate,
}: {
  library: Resource<Workspace>;
  id: string;
  settings?: Settings | undefined;
  onNavigate?: (href: string) => void;
}) {
  const [erasure,setErasure] = useState(() => readErasure(id));
  const [start,setStart] = useState(false);
  const [plainTextMaterial, setPlainTextMaterial] = useState(false);
  const [questionCardReading, setQuestionCardReading] = useState<{ id: string; count: number } | null>(null);
  const [pendingRefresh, setPendingRefresh] = useState<{ id: string; staleData: Workspace } | null>(null);
  const m = library.data?.materials.find((x) => x.id === id);
  const needsRefresh = Boolean(!erasure && library.data && !m && !library.error && pendingRefresh?.id !== id);
  const refreshing =
    needsRefresh ||
    (pendingRefresh?.id === id && library.data === pendingRefresh.staleData && !library.error);
  useEffect(() => {
    setPlainTextMaterial(false);
    const restore = () => setErasure(readErasure(id));
    window.addEventListener('storage',restore);
    return () => window.removeEventListener('storage',restore);
  },[id]);
  useEffect(() => {
    if (!needsRefresh || !library.data) return;
    setPendingRefresh({ id, staleData: library.data });
    library.reload();
  }, [id, library, needsRefresh]);
  if (erasure) return <ErasureProgress id={id} initial={erasure} start={start} onReset={() => {setStart(false);setErasure(null);library.reload();}}/>;
  const questionCardCount = questionCardReading?.id === id ? questionCardReading.count : 0;
  function jumpToQuestionCards(event: React.MouseEvent<HTMLAnchorElement>) {
    const target = document.getElementById('intake-question-cards');
    if (!target) return;
    event.preventDefault();
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    target.scrollIntoView({behavior: reduceMotion ? 'auto' : 'smooth', block: 'start'});
  }
  return (
    <>
      <a className="back-link" href="/materials">
        ‹ 返回材料
      </a>
      <ReadState resource={library} />
      {m ? (
        <article className="reading-paper">
          <PageTitle title={m.title} meta={m.learningUse ? '个人材料 · 学习使用' : '个人材料 · 仅保存'}>
            {questionCardCount > 0 && (
              <a className="intake-cards-jump" href="#intake-question-cards" onClick={jumpToQuestionCards}>
                直达 {questionCardCount} 道逐题核对卡 ↓
              </a>
            )}
          </PageTitle>
          <div className="study-actions material-actions">
            <a className="primary-button" href={'/companion?mode=prepare&material='+m.id}>让同伴备课</a>
            <a className="tonal-button" href={'/companion?material='+m.id}>带原文提问</a>
            <a href={'/notes?material='+m.id}>写笔记</a>
            <a href={'/papers/new?material='+m.id}>自己编卷</a>
          </div>
          <Suspense fallback={<p role="status" className="muted">正在读取…</p>}>
            <MaterialOriginal
              id={m.id}
              previewText={m.text}
              changed={library.reload}
              erase={() => {setStart(true);setErasure(readErasure(id));}}
              settings={settings}
              onNavigate={onNavigate}
              questionCardsFirst
              onPlainTextChange={setPlainTextMaterial}
              onQuestionCardCountChange={(materialId, count) => setQuestionCardReading({id: materialId, count})}
            />
          </Suspense>
          {plainTextMaterial && (
            <Suspense fallback={<section className="reading-plain-text formatted-reply" aria-label="材料正文"><p>{m.text}</p></section>}>
              <VocabCuePanel materialId={m.id} text={m.text} onNavigate={onNavigate}
                fallback={<section className="reading-plain-text formatted-reply" aria-label="材料正文"><Suspense fallback={<p>{m.text}</p>}><MathText text={m.text} /></Suspense></section>} />
            </Suspense>
          )}
        </article>
      ) : (
        refreshing ? (
          <p role="status" className="muted">正在读取…</p>
        ) : (
          library.data && <h1>未找到这份材料</h1>
        )
      )}
    </>
  );
}

export function EditDialog({
  kind,
  currentGoal,
  close,
  saved,
}: {
  kind: 'material' | 'goal';
  currentGoal: string;
  close: () => void;
  saved: (id?: string) => void;
}) {
  const isMaterial = kind === 'material';
  const watermark = useDraftWatermark(isMaterial);
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(() => (isMaterial ? (remembered('capture-title') ?? '') : ''));
  const [text, setText] = useState(() => (isMaterial ? (remembered('capture-text') ?? '') : currentGoal));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const intentKey = 'pending-save:' + kind;
  const pendingIntent = useRef<string | null>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || (isMaterial && !watermark.ready)) return;
    const payload = isMaterial ? { title, text } : { text };
    const data = JSON.stringify(payload);
    let id: string | undefined;
    try {
      const saved = JSON.parse(pendingIntent.current ?? remembered(intentKey) ?? 'null');
      if (saved?.data === data && typeof saved.id === 'string') id = saved.id;
    } catch {
      /* Recover a partially written browser draft. */
    }
    id ??= isMaterial ? submissionId() : requestId();
    const intent = JSON.stringify({ data, id });
    pendingIntent.current = intent;
    remember(intentKey, intent);
    setBusy(true);
    setError('');
    try {
      if (isMaterial && !navigator.onLine) {
        await enqueue({kind:'material',id,title,text});
        remember(intentKey,null);
        remember('capture-title',null);
        remember('capture-text',null);
        close();
        return;
      }
      const result = await api<{ id?: string }>(isMaterial ? '/materials' : '/goal', {
        method: 'POST',
        body: { ...payload, requestId: id },
      });
      if (remembered(intentKey) === intent) remember(intentKey, null);
      if (isMaterial && remembered('capture-title') === title && remembered('capture-text') === text) {
        remember('capture-title', null);
        remember('capture-text', null);
      }
      saved(isMaterial ? result.id : undefined);
    } catch (failure) {
      if (isMaterial && deletedSubmission(failure)) {
        pendingIntent.current = null;
        remember(intentKey,null);
        remember('capture-title',null);
        remember('capture-text',null);
        setTitle('');setText('');
        setError('删除状态已变化，旧提交已清除。需要时请重新交入。');
      } else setError('保存失败，文字还在。请再试一次。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={ref}
      className="settings-dialog entry-dialog"
      aria-labelledby="edit-title"
      onClose={close}
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
    >
      <div className="dialog-heading">
        <h2 id="edit-title">{isMaterial ? '交入文字材料' : '当前学习目标'}</h2>
        <button className="icon-button" type="button" aria-label="关闭" disabled={busy} onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      <form onSubmit={(e) => void submit(e)}>
        {isMaterial && (
          <label className="field">
            <span>标题</span>
            <input
              autoFocus
              disabled={busy}
              required
              maxLength={240}
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                remember('capture-title', e.target.value);
              }}
            />
          </label>
        )}
        <label className="field">
          <span>{isMaterial ? '原文或自己的问题' : '我希望弄懂'}</span>
          <textarea
            autoFocus={!isMaterial}
            disabled={busy}
            required={isMaterial}
            maxLength={4000}
            rows={5}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (isMaterial) remember('capture-text', e.target.value);
            }}
          />
        </label>
        {isMaterial && !busy && watermark.ready && <Dictation append={spoken => {
          const next = (text + spoken).slice(0, 4000);
          setText(next);
          remember('capture-text', next);
        }} />}
        {isMaterial && watermark.notice}
        {isMaterial && <p className="field-help">仅保存到我的材料。也可以<a href="/intake">导入文件或照片</a>。</p>}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" disabled={busy} className="text-button" onClick={close}>
            取消
          </button>
          <button
            className="primary-button"
            disabled={busy || (isMaterial && (!watermark.ready || !title.trim() || !text.trim()))}
          >
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
