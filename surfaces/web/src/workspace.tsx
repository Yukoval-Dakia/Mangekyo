import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, apiPost, formatLearnerError, remember, remembered, requestId, type Settings } from './api';
import { notifyAccessChange, subscribeMaterialAccess } from './deletion-watermark';
import { EraseOriginal, ErasureProgress, readErasure } from './erasure';
import { Icon } from './icons';
import type { IntakeMetadata } from './intake';
import { SourceOutline } from './materials-v2/SourceOutline';
import { MaterialReadingPosition, ReadingResumeHint, ReadingText, readingScope } from './reading-position';
import { citeToCompanionDrawer } from './shell/AppShell';
import { openDeskLens, setPendingCompanionDraft } from './shell/desk-lens-events';
import { Button, Chip, DialogHost, Disclosure, useLiveResource } from './ui';

const MaterialOriginal = lazy(() => import('./intake').then(m => ({ default: m.MaterialOriginal })));
const VocabCuePanel = lazy(() => import('./materials-v2/VocabCuePanel').then(m => ({ default: m.VocabCuePanel })));
const MathText = lazy(() => import('./math-text'));

export type Material = {
  borrowedSliceCount?: number; lastOpenedAt?: string | null;
  id: string; title: string; text: string; savedAt?: string; learningUse?: boolean;
  kind?: 'voice' | 'url'; revision?: number; blockId?: string;
};
export type Workspace = { materials: Material[]; goal: string | null };
export type ChatLink = { id: string; title: string; caseId: string };
export type Resource<T> = { data: T | undefined; error: boolean; refreshing?: boolean; reload: () => void };

export function useResource<T>(path: string | null): Resource<T> & { replace: (value: T) => void } {
  const res = useLiveResource<T>({
    path, enabled: path !== null, watchDeletionWatermark: path === '/workspace' || path === '/organizer', keepStaleOnError: false,
  });
  const reload = useCallback(() => res.reload(false, false), [res.reload]);
  return { data: res.data, error: Boolean(res.error), refreshing: res.refreshing, reload, replace: res.replace };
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

export function PageTitle({ title, children, meta }: { title: ReactNode; children?: ReactNode; meta?: string }) {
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
      <span className={`list-symbol symbol-${icon}`}>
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

export const materialPath = (id: string, blockId?: string) =>
  '/materials/saved/' + encodeURIComponent(id) + (blockId ? '#' + encodeURIComponent(blockId) : '');
export const chatPath = (id: string) => '/companion?session=' + encodeURIComponent(id);

type SavedLinkProps = {
  material: Material; verified: boolean; onChanged: () => void; onErase: () => void;
};

function SavedLinkOriginal(props: SavedLinkProps) {
  const [confirmedRev, setConfirmedRev] = useState<number>();
  const { revision, learningUse } = props.material;
  // Only the acknowledgement survives the shelf update. Never carry web content across grants.
  return <SavedLinkVersion key={`${revision}:${learningUse}`} {...props} onUpgrade={setConfirmedRev}
    confirmed={Boolean(learningUse && confirmedRev !== undefined && confirmedRev === revision)} />;
}

function SavedLinkVersion({
  material, verified, onChanged, onErase, confirmed, onUpgrade,
}: SavedLinkProps & { confirmed: boolean; onUpgrade: (revision: number) => void }) {
  const reading = useResource<IntakeMetadata>(material.learningUse ? null : `/materials/${encodeURIComponent(material.id)}`);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const current = reading.data;
  const learningUse = material.learningUse;
  const revision = current?.revision ?? material.revision;
  const canUpgrade = !learningUse && revision !== undefined
    && current?.captureReceipt?.state === 'saved_only' && current.captureReceipt.canUpgradeToLearning;
  const isTurnOnly = !learningUse && current?.purposePreset === 'turn_only';
  async function enableLearning() {
    if (busy || revision === undefined) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const next = await apiPost<IntakeMetadata>(
        `/materials/${encodeURIComponent(material.id)}/enable-learning`, { expectedRev: revision },
      );
      if (next.id !== material.id || (!next.teaching && next.purposePreset !== 'learning')) {
        throw new Error('暂时无法确认学习用途。');
      }
      onUpgrade(next.revision);
      notifyAccessChange();
    } catch (failure) {
      setError(formatLearnerError(failure, '暂时没能更改用途，请稍后再试。'));
      reading.reload();
      onChanged();
    } finally {
      setBusy(false);
    }
  }
  async function readLink() {
    setBusy(true);
    setError('');
    try {
      const reply = await api<{ result?: { status: string; text?: string } }>(
        `/materials/${encodeURIComponent(material.id)}/public-link`,
        { method: 'POST', body: { intent: 'read-link', requestId: requestId(), purpose: 'teaching' } },
      );
      setMessage(reply.result?.status === 'readable' && reply.result.text || '未能读取网页正文，可以复制原文交入。');
    } catch {
      setError('暂时无法读取网页，请检查链接和用途后再试。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="公开链接">
      <p className="reading-plain-text">{material.text}</p>
      {!verified ? null : learningUse ? (
        <button className="tonal-button" disabled={busy} onClick={() => void readLink()}>
          {busy ? '正在读取…' : '读取链接'}
        </button>
      ) : (
        <>
          <p>{isTurnOnly ? '仅本轮对话可用，未读取网页。' : '仅保存地址，未读取网页。'}</p>
          {canUpgrade && (
            <button className="tonal-button" disabled={busy} onClick={() => void enableLearning()}>
              {busy ? '正在切换…' : '改为学习使用'}
            </button>
          )}
        </>
      )}
      {verified && (message || confirmed) && <p role="status" className="reading-plain-text">
        {message || '已改为学习使用，现在可以按需读取链接。'}
      </p>}
      {error && <p role="alert" className="error-text">{error}</p>}
      {revision && <EraseOriginal id={material.id} revision={revision} onConfirmed={onErase} />}
    </section>
  );
}

function SavedVoiceOriginal({ id, onErase }: { id: string; onErase: () => void }) {
  const reading = useResource<IntakeMetadata>(`/materials/${encodeURIComponent(id)}`);
  const metadata = reading.data;
  const hash = typeof location === 'undefined' ? '' : location.hash.slice(1);
  useEffect(() => {
    const block = metadata?.blocks?.find(({ id }) => encodeURIComponent(id) === hash);
    if (block) document.getElementById(block.id)?.scrollIntoView?.({ block: 'center' });
  }, [metadata, hash]);
  return (
    <section aria-label="口述原文">
      <ReadState resource={reading} />
      {metadata?.blocks?.map(block => (
        <div key={block.id} id={block.id} className="reading-plain-text formatted-reply">
          <ReadingText text={block.text} scope={readingScope(`${id}-${block.id}`)}
            render={text => <Suspense fallback={<p>{text}</p>}><MathText text={text} /></Suspense>} />
        </div>
      ))}
      {metadata?.hasAudio && (
        <a className="tonal-button" href={`/api/materials/${encodeURIComponent(id)}/original`} download>下载录音</a>
      )}
      {metadata && <EraseOriginal id={id} revision={metadata.revision} onConfirmed={onErase} />}
    </section>
  );
}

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
  const [erasure, setErasure] = useState(() => readErasure(id));
  const [start, setStart] = useState(false);
  const [verifiedId, setVerifiedId] = useState<string | null>(null);
  const [plainTextMaterial, setPlainTextMaterial] = useState(false);
  const [questionCardReading, setQuestionCardReading] = useState<{ id: string; count: number } | null>(null);
  const [pendingRefresh, setPendingRefresh] = useState<{ id: string; staleData: Workspace } | null>(null);
  const m = library.data?.materials.find(x => x.id === id);
  // Links and voice sources do not mount MaterialOriginal, so refresh their shelf entry here.
  useLayoutEffect(() => {
    if (!m?.kind) return;
    const unsubscribe = subscribeMaterialAccess(library.reload);
    library.reload();
    return unsubscribe;
  }, [id, m?.kind, library.reload]);
  const cutParams = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
  const cutBar = cutParams?.get('cutQuote')
    ? { label: `${cutParams.get('cutPages') ?? '原文'} · 约 ${cutParams.get('cutMinutes') ?? '9'} 分钟`, reason: cutParams.get('cutReason') ?? '', quote: cutParams.get('cutQuote') ?? '' } : null;
  const needsRefresh = Boolean(!erasure && library.data && !m && !library.error && pendingRefresh?.id !== id);
  const refreshing = needsRefresh || (pendingRefresh?.id === id && library.data === pendingRefresh.staleData && !library.error);

  useEffect(() => {
    setPlainTextMaterial(false);
    const restore = () => setErasure(readErasure(id));
    window.addEventListener('storage', restore);
    return () => window.removeEventListener('storage', restore);
  }, [id]);

  useEffect(() => {
    if (!needsRefresh || !library.data) return;
    setPendingRefresh({ id, staleData: library.data });
    library.reload();
  }, [id, library, needsRefresh]);

  const questionCardCount = questionCardReading?.id === id ? questionCardReading.count : 0;
  useEffect(() => {
    if (questionCardCount && location.hash === '#intake-question-cards') {
      document.getElementById('intake-question-cards')?.scrollIntoView?.({ block: 'start' });
    }
  }, [questionCardCount, id]);

  if (erasure)
    return (
      <ErasureProgress
        id={id}
        initial={erasure}
        start={start}
        onReset={() => {
          setStart(false);
          setErasure(null);
          library.reload();
        }}
      />
    );

  const sourceLabel = m?.kind === 'voice' ? '口述原件' : m?.kind === 'url' ? '公开链接' : '个人材料';
  const verified = !library.error && !library.refreshing && (Boolean(m?.kind) || verifiedId === id);
  const learningUse = verified && m?.learningUse;
  const purposeLabel = !verified ? '用途待核实' : learningUse ? '学习使用' : '仅保存';
  const beginErasure = () => {
    setStart(true);
    setErasure(readErasure(id));
  };
  const plainBody = m && (
    <section className="reading-plain-text formatted-reply" aria-label="材料正文">
      <ReadingText text={m.text} scope={readingScope(m.id)}
        render={text => <Suspense fallback={<p>{text}</p>}><MathText text={text} /></Suspense>} />
    </section>
  );
  function jumpToQuestionCards(event: React.MouseEvent<HTMLAnchorElement>) {
    const target = document.getElementById('intake-question-cards');
    if (!target) return;
    event.preventDefault();
    target.scrollIntoView({
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      block: 'start',
    });
  }

  return (
    <>
      <a className="back-link" href="/materials">
        ‹ 返回材料
      </a>
      <ReadState resource={library} />
      {((!m && library.error) || (m?.kind && !verified)) && <a href="/me?section=privacy">管理授权</a>}
      {m ? (
        <MaterialReadingPosition key={m.id} sourceId={m.id} onSaved={library.reload}>
          <PageTitle title={m.title} meta={`${sourceLabel} · ${purposeLabel}`}>
            {questionCardCount > 0 && (
              <a className="intake-cards-jump" href="#intake-question-cards" onClick={jumpToQuestionCards}>
                直达 {questionCardCount} 道逐题核对卡 ↓
              </a>
            )}
          </PageTitle>
          <ReadingResumeHint />
          {learningUse && !m.kind && <SourceOutline id={m.id} />}
          {cutBar && learningUse && (
            <section className="m3-card intake-details" aria-label="本次咬合切口">
              <p><strong>本次咬合切口</strong> · 只切今天用得上的一小段，读完就收口。</p>
              <a className="text-button" href={`#:~:text=${encodeURIComponent(cutBar.quote.slice(0, 40))}`}>{cutBar.label} ↓ 直跳原文页段</a>
              <p className="field-help">{cutBar.reason}</p>
              <p style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{cutBar.quote}</p>
              <div className="study-actions"><a className="tonal-button" href={`/companion?mode=prepare&material=${m.id}`}>这口消化了 → 顺手补进活教材（黄灯确认）</a><a href="/materials">先放回书架</a></div>
            </section>
          )}
          {(!m.kind || (m.kind === 'voice' && learningUse)) && <div className="study-actions material-actions">
            {learningUse && <>
            <a className="primary-button" href={`/companion?mode=prepare&material=${m.id}`}>
              让同伴备课
            </a>
            <a className="tonal-button" href={`/companion?material=${m.id}`}>
              带原文提问
            </a>
            </>}
            {m.kind !== 'voice' && <>
              <a href={`/notes?material=${m.id}`}>写笔记</a>
              <a href={`/papers/new?material=${m.id}`}>自己编卷</a>
            </>}
          </div>}
          {m.kind === 'url' ? <SavedLinkOriginal key={id} material={m}
            verified={verified} onChanged={library.reload} onErase={beginErasure} />
            : m.kind === 'voice' ? <SavedVoiceOriginal key={`${id}:${m.revision}`} id={id} onErase={beginErasure} /> : <Suspense
            fallback={
              <p role="status" className="muted">
                正在读取…
              </p>
            }
          >
            <MaterialOriginal
              id={m.id}
              previewText={m.text}
              changed={library.reload}
              libraryUse={m.learningUse}
              libraryState={library.error ? 'failed' : library.refreshing ? 'checking' : 'ready'}
              onVerified={setVerifiedId}
              settings={settings}
              onNavigate={onNavigate}
              questionCardsFirst
              erase={beginErasure}
              onPlainTextChange={setPlainTextMaterial}
              onQuestionCardCountChange={(materialId, count) => setQuestionCardReading({ id: materialId, count })}
            />
          </Suspense>}
          {!m.kind && plainTextMaterial && (
            <Suspense fallback={plainBody}>
              <VocabCuePanel
                materialId={m.id}
                text={m.text}
                onNavigate={onNavigate}
                fallback={plainBody}
              />
            </Suspense>
          )}
        </MaterialReadingPosition>
      ) : refreshing ? (
        <p role="status" className="muted">
          正在读取…
        </p>
      ) : library.data ? (
        <h1>未找到这份材料</h1>
      ) : null}
    </>
  );
}

const GOAL_INTENT_CHIPS = [
  {
    label: '延长备考周期',
    draft: '我想把当前学习目标的备考周期适当拉长，请结合我最近的进度帮我重新拆解重点并确认落库。',
  },
  {
    label: '切换冲刺/平稳节奏',
    draft: '我想在冲刺和平稳节奏之间切换当前学习目标，请和我聊两句确认合适节奏后再更新目标。',
  },
  {
    label: '增加薄弱科比重',
    draft: '我想提高薄弱科与易错知识点的比重，请结合我的学情帮我调整当前学习目标并确认落库。',
  },
  {
    label: '聚焦本周核心突破点',
    draft: '我想把目标收窄到本周最值得先拿下的 1–2 个核心突破点，请帮我一起收口确认。',
  },
] as const;

export function EditDialog({
  currentGoal,
  close,
  saved,
}: {
  currentGoal: string;
  close: () => void;
  saved: () => void;
}) {
  const [text, setText] = useState(currentGoal);
  const [manualOpen, setManualOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pendingIntent = useRef<string | null>(null);

  function handoffGoalToCopilot(customDraft?: string) {
    const current = currentGoal.trim();
    const title = '调整学习目标';
    const topic = '当前学习目标';
    const contextText = current ? `当前目标：${current}` : '当前尚未设定学习目标';
    const draftBody = customDraft ?? (current
      ? `我想调整当前学习目标（目前是「${current.slice(0, 80)}」），请和我聊两句确认新方向后再更新落库。`
      : '我想设定一个清晰的近期学习目标，请和我聊两句帮我一起拟定并确认落库。');
    setPendingCompanionDraft({ title, topic, draft: draftBody });
    citeToCompanionDrawer({ title, topic, text: contextText });
    openDeskLens('companion');
    close();
  }

  async function submitGoal(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const intentKey = 'pending-save:goal';
    const data = JSON.stringify({ text });
    let id: string | undefined;
    try {
      const prev = JSON.parse(pendingIntent.current ?? remembered(intentKey) ?? 'null');
      if (prev?.data === data && typeof prev.id === 'string') id = prev.id;
    } catch {
      /* ignore malformed draft */
    }
    id ??= requestId();
    const intent = JSON.stringify({ data, id });
    pendingIntent.current = intent;
    remember(intentKey, intent);
    setBusy(true);
    setError('');
    try {
      await api('/goal', { method: 'POST', body: { text, requestId: id } });
      if (remembered(intentKey) === intent) remember(intentKey, null);
      saved();
    } catch {
      setError('保存失败，文字还在。请再试一次。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <DialogHost
      open
      variant="modal"
      dismissible={!busy}
      onClose={close}
      title="调整学习目标"
      className="settings-dialog entry-dialog"
      footer={
        <div className="dialog-actions">
          <button type="button" disabled={busy} className="text-button" onClick={close}>
            取消
          </button>
          {manualOpen && (
            <button className="primary-button" type="submit" form="goal-edit-form" disabled={busy}>
              {busy ? '保存中…' : '保存'}
            </button>
          )}
        </div>
      }
    >
      <div className="goal-dialog-intents" style={{ display: 'grid', gap: 12, marginBottom: 14 }}>
        {currentGoal.trim() && (
          <p className="field-help">当前目标：{currentGoal.trim()}</p>
        )}
        <p className="field-help">选一个调整方向，或直接让 Copilot 结合学情和你确认后落库。</p>
        <div className="study-actions" role="group" aria-label="快捷目标调整意图">
          {GOAL_INTENT_CHIPS.map(chip => (
            <Chip key={chip.label} onClick={() => handoffGoalToCopilot(chip.draft)}>
              {chip.label}
            </Chip>
          ))}
        </div>
        <div className="study-actions">
          <Button
            type="button"
            variant="filled"
            size="sm"
            disabled={busy}
            onClick={() => handoffGoalToCopilot()}
          >
            让 Copilot 帮我一起调目标
          </Button>
        </div>
      </div>
      <Disclosure
        variant="inline"
        open={manualOpen}
        onOpenChange={setManualOpen}
        summary="手动改写文字"
      >
        <form id="goal-edit-form" onSubmit={e => void submitGoal(e)}>
          <label className="field">
            <span>我希望弄懂</span>
            <textarea
              disabled={busy}
              maxLength={4000}
              rows={5}
              value={text}
              onChange={e => setText(e.target.value)}
            />
          </label>
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
        </form>
      </Disclosure>
    </DialogHost>
  );
}
