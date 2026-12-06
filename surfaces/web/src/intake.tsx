import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, requestId, type Settings } from './api';
import { EraseOriginal } from './erasure';
import { Icon } from './icons';
import { IntakeQuestionCards } from './IntakeQuestionCards';
import MathText from './math-text';
import { scrollToQuote } from './passage-anchor';
import { formatFileSize } from './today-v2/shared';
import { Banner, Disclosure } from './ui';
import { copySourceLink, SelectionAskBar } from './ui/DeepWorkKit';
import { PaperOverlayReview } from './workbook-v2/paper-overlay-review';
import './intake.css';

export type IntakeQuestionCard = {
  readonly draftId: string;
  readonly index: number;
  readonly number: string;
  readonly kind: 'single_choice' | 'multiple_choice' | 'fill_blank' | 'short_answer' | 'calculation' | 'proof' | 'code' | 'other';
  readonly stem: string;
  readonly options: readonly { readonly label: string; readonly text: string }[];
  readonly diagramCropRef?: { readonly page: number };
  readonly diagramDescription?: string;
  readonly studentAnswer: {
    readonly status: 'present' | 'unclear' | 'absent';
    readonly text: string | null;
    readonly note?: string;
    readonly learnerCorrected?: true;
  };
  readonly redPenMark: {
    readonly verdict: 'correct' | 'wrong' | 'partial' | 'none' | 'unclear';
    readonly marks: readonly string[];
    readonly correction: string | null;
    readonly score: string | null;
  };
  readonly sharedMaterial?: { readonly id?: string; readonly title?: string; readonly text: string };
  readonly parts?: readonly {
    readonly partId: string;
    readonly label: string;
    readonly prompt: string;
    readonly studentAnswer?: IntakeQuestionCard['studentAnswer'];
    readonly redInk?: IntakeQuestionCard['redPenMark'];
  }[];
  readonly isRedPenError: boolean;
  readonly historicalGrade?: { readonly verdict: 'correct' | 'incorrect'; readonly basis: 'confirmed-reference' | 'verified-question' };
  readonly referenceRev?: number;
  readonly unclearNotice: string | null;
  readonly conceptTags?: readonly string[];
  readonly pageNumber?: number;
  readonly defaultSelected: boolean;
};

type FileMeta = { readonly name: string; readonly mediaType: string; readonly size: number; readonly sha256: string };
type PageStatus = 'pending' | 'ready' | 'fallback' | 'failed';
type PassageNotice = { quote: string; degraded: boolean; degradationReason?: string; staleRevision?: boolean; latestRev?: number };
type AnnotationItem = {
  annotationId: string;
  ref: string;
  kind: 'highlight' | 'note';
  note?: string;
  quote: string;
  start?: number;
  end?: number;
  occurrenceIndex?: number;
};

export type IntakeMetadata = {
  learnerNote?: string;
  purposePreset?: 'save_only' | 'learning' | 'turn_only';
  revision: number;
  teaching?: boolean;
  id: string;
  title: string;
  text: string;
  characterCount: number;
  truncated: boolean;
  fullText: string | null;
  extraction: {
    status: 'pending' | 'ok' | 'partial' | 'failed' | 'corrected';
    method: 'mineru' | 'pdfkit' | 'vision' | 'vision_llm' | 'vision_fallback' | 'pdfkit+vision' | 'utf8' | 'learner';
    error: string | null;
    warnings: string[];
    pages: number | null;
    truncated: boolean;
    characterCount: number;
    paperProcess?: readonly unknown[];
    stage?: 'queued' | 'extracting' | 'ready' | 'fallback' | 'failed';
    drafts?: { questions: readonly unknown[] };
  };
  questionCards?: readonly IntakeQuestionCard[];
  original: { name: string; mediaType: string; size: number; sha256: string };
  originals?: readonly (FileMeta & { readonly page: number })[];
  pageCount?: number | null;
  pageExtractions?: readonly {
    readonly page: number;
    readonly status: PageStatus;
    readonly method: 'vision_llm' | 'vision_fallback';
    readonly text: string;
    readonly error: string | null;
    readonly warnings: readonly string[];
    readonly questionCount: number;
  }[];
  retryableVisionPages?: readonly number[];
  corrected: boolean;
  backgroundResearch?: 'allowed' | 'private' | 'all';
  requestedExtraction?: 'mineru' | 'vision_llm';
  intakeStatus: 'queued' | 'extracting' | 'ready' | 'fallback' | 'failed';
  canRetryVision: boolean;
};

const INTAKE_LIMIT = 25 * 1024 * 1024;
const MAX_POLL_ATTEMPTS = 60;
const STATUS_LABELS = { pending: '等待识别', ok: '已抽取文字', partial: '部分抽取', corrected: '已手动更正', failed: '抽取失败' };
const PAGE_CHIP_TONE: Record<PageStatus, string> = { pending: 'neutral', ready: 'sage', fallback: 'amber', failed: 'danger' };

const typeLabel = (t: string) =>
  t === 'application/pdf' ? 'PDF' : t.startsWith('image/') ? '照片' : t === 'text/markdown' ? 'Markdown' : '文本';
const extractionStatusLabel = (m: IntakeMetadata) =>
  m.purposePreset === 'save_only' && m.extraction.method === 'learner' && m.extraction.status === 'failed'
    ? '原件已保存'
    : m.extraction.status !== 'pending'
      ? STATUS_LABELS[m.extraction.status]
      : m.requestedExtraction === 'mineru'
        ? '等待 MinerU 识别'
        : '等待视觉模型识别';
const pageStatusLabel = (s: PageStatus, n?: number) =>
  s === 'pending'
    ? '识别中'
    : s === 'ready'
      ? `已识别${typeof n === 'number' && n > 0 ? ` · ${n} 题` : ''}`
      : s === 'fallback'
        ? '基础回退'
        : '识别失败';

type OriginalProps = {
  id: string;
  receipt?: IntakeMetadata;
  previewText?: string;
  changed?: () => void;
  erase?: () => void;
  settings?: Settings | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  questionCardsFirst?: boolean | undefined;
  onPlainTextChange?: ((isPlain: boolean) => void) | undefined;
  onQuestionCardCountChange?: ((materialId: string, count: number) => void) | undefined;
};

export function MaterialOriginal(props: OriginalProps) {
  return <OriginalDetails key={props.id} {...props} />;
}

function OriginalDetails({
  id,
  receipt,
  previewText,
  changed,
  erase,
  settings,
  onNavigate,
  questionCardsFirst,
  onPlainTextChange,
  onQuestionCardCountChange,
}: OriginalProps) {
  const [metadata, setMetadata] = useState<IntakeMetadata | null>(receipt ?? null);
  const latest = useRef(receipt);
  const readGen = useRef(0);
  const [refresh, setRefresh] = useState(0);
  const [pollPaused, setPollPaused] = useState(false);
  const [plain, setPlain] = useState(false);
  const [error, setError] = useState('');
  const [correctionOpen, setCorrectionOpen] = useState(false);
  const [correctionText, setCorrectionText] = useState('');
  const [visionRecipient, setVisionRecipient] = useState<string>();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<Partial<Record<string, string>>>({});
  const [activePage, setActivePage] = useState(1);
  const [plainSelection, setPlainSelection] = useState(false);
  const [passageNotice, setPassageNotice] = useState<PassageNotice | null>(null);
  const [passageHidden, setPassageHidden] = useState(false);
  const [annotations, setAnnotations] = useState<readonly AnnotationItem[]>([]);
  const [annotationSeq, setAnnotationSeq] = useState(0);
  const [pageImageFailed, setPageImageFailed] = useState<ReadonlySet<number>>(new Set());
  const [pageAnchorStatus, setPageAnchorStatus] = useState('');
  const fulltextRef = useRef<HTMLDivElement | null>(null);
  const appendInput = useRef<HTMLInputElement>(null);
  const correctionIntent = useRef<{ text: string; revision: number; requestId: string } | null>(null);
  const reportedCards = useRef<string | null>(null);

  const currentIsPending = useEffectEvent(() => metadata?.extraction.status === 'pending');
  const syncPreview = useEffectEvent((text: string) => {
    if (previewText !== text) changed?.();
  });
  useEffect(() => {
    onPlainTextChange?.(plain);
  }, [plain, onPlainTextChange]);

  const canEnableLearning = Boolean(
    metadata && (metadata.purposePreset ?? 'save_only') === 'save_only' && !metadata.teaching && !metadata.title.startsWith('【考后封存】'),
  );
  const isScan = metadata?.original.mediaType === 'application/pdf' || metadata?.original.mediaType.startsWith('image/');

  useEffect(() => {
    if (!canEnableLearning || !isScan || metadata?.fullText?.trim()) return;
    const ac = new AbortController();
    void api<{ visionRecipient?: string }>('/intake/options', { signal: ac.signal }).then(
      o => setVisionRecipient(o.visionRecipient ?? ''),
      () => {
        if (!ac.signal.aborted) setVisionRecipient(undefined);
      },
    );
    return () => ac.abort();
  }, [canEnableLearning, isScan, metadata?.fullText]);

  const refParams = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
  const ownRef = refParams.get('ownRef');
  const refParam = ownRef ?? refParams.get('ref');

  useEffect(() => {
    if (!refParam || !metadata) return;
    let cancelled = false;
    setPassageHidden(false);
    setPassageNotice(null);
    api<{
      hidden: boolean;
      id?: string;
      passage?: PassageNotice & { start?: number; end?: number; occurrenceIndex?: number; page?: number };
    }>(`/bus/${ownRef ? 'own-anchors' : 'resolve'}?ref=${encodeURIComponent(refParam)}`)
      .then(res => {
        if (cancelled) return;
        if (res.hidden || res.id !== metadata.id) {
          setPassageHidden(true);
          return;
        }
        const p = res.passage;
        if (!p) return;
        setPassageNotice({
          quote: p.quote,
          degraded: p.degraded,
          ...(p.degradationReason ? { degradationReason: p.degradationReason } : {}),
          ...(p.staleRevision ? { staleRevision: true } : {}),
          ...(p.latestRev ? { latestRev: p.latestRev } : {}),
        });
        if (p.page) setActivePage(p.page);
        requestAnimationFrame(() => {
          if (fulltextRef.current) scrollToQuote(fulltextRef.current, p);
        });
      })
      .catch(() => {
        if (!cancelled) setPassageNotice(null);
      });
    return () => {
      cancelled = true;
    };
  }, [ownRef, refParam, metadata?.id, metadata?.revision]);

  useEffect(() => {
    if (!metadata?.id) return;
    let cancelled = false;
    api<{ hidden: boolean; items?: AnnotationItem[] }>(`/bus/annotations?sourceId=${encodeURIComponent(metadata.id)}`).then(
      res => {
        if (!cancelled) setAnnotations(res.hidden ? [] : (res.items ?? []));
      },
      () => {
        if (!cancelled) setAnnotations([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [metadata?.id, metadata?.revision, annotationSeq]);

  const initialQuestionCards = metadata?.questionCards ?? [];
  useEffect(() => {
    if (!metadata) return;
    const key = `${metadata.id}:${initialQuestionCards.length}`;
    if (reportedCards.current !== key) {
      reportedCards.current = key;
      onQuestionCardCountChange?.(metadata.id, initialQuestionCards.length);
    }
  }, [metadata, onQuestionCardCountChange, initialQuestionCards.length]);

  useEffect(() => {
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    const gen = readGen.current;
    const stale = () => ac.signal.aborted || gen !== readGen.current;
    setPollPaused(false);
    setError('');
    const schedule = () => {
      if (attempts >= MAX_POLL_ATTEMPTS) {
        setPollPaused(true);
        return;
      }
      attempts += 1;
      timer = setTimeout(() => void read(true), 5000);
    };
    async function read(wasPending: boolean) {
      if (stale()) return;
      try {
        const value = await api<IntakeMetadata>('/materials/' + encodeURIComponent(id), { signal: ac.signal });
        if (stale()) return;
        if (latest.current && latest.current.revision > value.revision) {
          if (latest.current.extraction.status === 'pending') schedule();
          return;
        }
        latest.current = value;
        setMetadata(value);
        setPlain(false);
        setError('');
        if (value.extraction.status === 'pending') schedule();
        else syncPreview(value.text);
      } catch (e) {
        if (stale()) return;
        if (wasPending) {
          setError('暂时无法更新识别状态。');
          schedule();
        } else if (e instanceof ApiError && e.status === 404) setPlain(true);
        else setError('原件信息暂时无法读取。');
      }
    }
    if (refresh > 0 || !receipt) void read(currentIsPending());
    else if (receipt.extraction.status === 'pending') schedule();
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [id, receipt, refresh]);

  const setErr = (key: string, msg: string) => setActionErr(prev => ({ ...prev, [key]: msg }));
  function adoptMetadata(value: IntakeMetadata) {
    if (latest.current && latest.current.revision > value.revision) return;
    readGen.current += 1;
    latest.current = value;
    setMetadata(value);
    setError('');
    setPollPaused(false);
  }

  async function mutate(
    key: string,
    fn: (m: IntakeMetadata) => Promise<IntakeMetadata>,
    opts: {
      fallback: string;
      conflict?: string;
      reload?: boolean;
      notifyChanged?: boolean;
      onSuccess?: (v: IntakeMetadata) => void;
      useApiMessage?: boolean;
    },
  ) {
    if (!metadata || busyAction !== null) return;
    setBusyAction(key);
    setErr(key, '');
    try {
      const value = await fn(metadata);
      adoptMetadata(value);
      if (opts.notifyChanged) changed?.();
      if (opts.reload) setRefresh(n => n + 1);
      opts.onSuccess?.(value);
    } catch (f) {
      const is409 = f instanceof ApiError && f.status === 409;
      if (is409) setRefresh(n => n + 1);
      setErr(key, is409 && opts.conflict ? opts.conflict : opts.useApiMessage && f instanceof ApiError ? f.message : opts.fallback);
    } finally {
      setBusyAction(null);
    }
  }

  const changeResearch = (enabled: boolean) =>
    mutate(
      'research',
      m =>
        api<IntakeMetadata>(`/materials/${encodeURIComponent(id)}/research-permission`, {
          method: 'PUT',
          body: { expectedRev: m.revision, enabled },
        }),
      { conflict: '原件版本已更新。请核对最新状态后重试。', fallback: '后台用途未更新，请重试。' },
    );
  const enableLearning = () =>
    canEnableLearning &&
    mutate(
      'learning',
      m =>
        api<IntakeMetadata>(`/materials/${encodeURIComponent(m.id)}/enable-learning`, {
          method: 'POST',
          body: { expectedRev: m.revision },
        }),
      { reload: true, notifyChanged: true, useApiMessage: true, fallback: '学习用途未能更新，请重试。' },
    );
  const retryVision = (page?: number) =>
    mutate(
      page ? `page:${page}` : 'vision',
      m =>
        api<IntakeMetadata>(`/materials/${encodeURIComponent(m.id)}/retry-vision`, {
          method: 'POST',
          body: { requestId: requestId(), expectedRev: m.revision, ...(page ? { pages: [page] } : {}) },
        }),
      {
        reload: true,
        conflict: '这份材料已更新或当前状态不能重识别，正在为你刷新最新状态。',
        fallback: page ? `第 ${page} 页重识别暂时没有排队，请稍后重试。` : '视觉重识别暂时没有排队，请稍后重试。',
      },
    );

  async function copyPageAnchor(page: number) {
    if (!metadata) return;
    try {
      const { href } = await api<{ href: string }>('/bus/own-anchors', {
        method: 'POST',
        body: { id: metadata.id, rev: metadata.revision, granularity: 'page', page },
      });
      await copySourceLink(href);
      setPageAnchorStatus('已复制该页出处。');
    } catch {
      setPageAnchorStatus('出处暂时无法复制。');
    }
  }

  async function appendPages(files: readonly File[]) {
    if (!metadata || busyAction !== null || !files.length) return;
    const images = files.filter(f => f.type.startsWith('image/') || /\.(?:png|jpe?g|webp|heic|heif|avif|tiff?)$/i.test(f.name));
    if (!images.length) {
      setErr('append', '续拍加页仅支持照片。');
      return;
    }
    const room = 6 - (metadata.pageCount ?? metadata.originals?.length ?? 1);
    if (room <= 0) {
      setErr('append', '这份试卷已满 6 页，无法再加页。');
      return;
    }
    const accepted = images.slice(0, room);
    if (images.length > room) setErr('append', `最多还能加 ${room} 页，已先收前 ${room} 张。`);
    const oversize = accepted.find(f => f.size > INTAKE_LIMIT);
    const usable = accepted.filter(f => f.size <= INTAKE_LIMIT && f.size > 0);
    if (oversize) setErr('append', `「${oversize.name}」超过 25 MB，请先压缩后再加页。`);
    if (!usable.length) return;
    setBusyAction('append');
    setErr('append', '');
    try {
      const form = new FormData();
      form.set('requestId', requestId());
      form.set('expectedRev', String(metadata.revision));
      for (const f of usable) form.append('files', f);
      const res = await fetch(`/api/materials/${encodeURIComponent(metadata.id)}/pages`, { method: 'POST', body: form });
      if (res.status === 404) {
        setErr('append', '这台后端还没有上线续拍加页，请更新后再试。');
        return;
      }
      if (res.status === 409) {
        setErr('append', '原件版本已更新，正在为你刷新最新状态。');
        setRefresh(n => n + 1);
        return;
      }
      if (!res.ok) {
        const f = await res.json().catch(() => null);
        setErr('append', typeof f?.error === 'string' ? f.error : '续拍加页未能完成，请再试一次。');
        return;
      }
      const value = (await res.json()) as IntakeMetadata;
      if (!value?.id) {
        setErr('append', '续拍回执不完整，请刷新查看。');
        return;
      }
      adoptMetadata(value);
      setRefresh(n => n + 1);
    } catch {
      setErr('append', '续拍加页未能完成，请再试一次。');
    } finally {
      setBusyAction(null);
      if (appendInput.current) appendInput.current.value = '';
    }
  }

  function saveCorrection(event: FormEvent) {
    event.preventDefault();
    if (!metadata) return;
    const text = correctionText;
    const prev = correctionIntent.current;
    const req = prev?.text === text && prev.revision === metadata.revision ? prev.requestId : requestId();
    correctionIntent.current = { text, revision: metadata.revision, requestId: req };
    void mutate(
      'correction',
      m =>
        api<IntakeMetadata>(`/materials/${encodeURIComponent(m.id)}/correction`, {
          method: 'POST',
          body: { requestId: req, text, expectedRev: m.revision },
        }),
      {
        notifyChanged: true,
        conflict: '原文已有新版本。请与上方最新文字核对后再保存，你的编辑还在。',
        fallback: '更正没有保存，文字还在，请再试一次。',
        onSuccess: () => {
          correctionIntent.current = null;
          setCorrectionText(text);
          setCorrectionOpen(false);
        },
      },
    );
  }

  if (plain) return null;
  if (!metadata && !error)
    return (
      <p className="muted" role="status">
        正在读取原件…
      </p>
    );
  if (!metadata)
    return (
      <p className="error-text" role="alert">
        {error}{' '}
        <button className="text-button" onClick={() => setRefresh(n => n + 1)}>
          重试
        </button>
      </p>
    );

  const isPhoto = metadata.original.mediaType.startsWith('image/');
  const pageCount = metadata.pageCount ?? metadata.originals?.length ?? (isPhoto ? 1 : null);
  const pageExtractions = metadata.pageExtractions ?? [];
  const retryablePages = new Set(metadata.retryableVisionPages ?? []);
  const currentPage = Math.min(Math.max(1, activePage), pageCount ?? 1);
  const fallbackStatus: PageStatus =
    metadata.intakeStatus === 'failed' || metadata.extraction.status === 'failed'
      ? 'failed'
      : metadata.intakeStatus === 'fallback' || metadata.extraction.method === 'vision_fallback'
        ? 'fallback'
        : metadata.intakeStatus === 'queued' || metadata.intakeStatus === 'extracting' || metadata.extraction.status === 'pending'
          ? 'pending'
          : 'ready';

  const questionCards = (
    <IntakeQuestionCards
      materialId={metadata.id}
      materialTitle={metadata.title}
      materialRev={metadata.revision}
      extractionStatus={metadata.extraction.status}
      initialCards={initialQuestionCards}
      settings={settings}
      onNavigate={onNavigate}
      pageCount={pageCount}
      onSelectPage={setActivePage}
      onCorrectAnswer={async edit => {
        try {
          adoptMetadata(
            await api<IntakeMetadata>(`/materials/${encodeURIComponent(metadata.id)}/correction`, { method: 'POST', body: edit }),
          );
          changed?.();
        } catch (f) {
          if (f instanceof ApiError && f.status === 409) setRefresh(n => n + 1);
          throw f;
        }
      }}
    />
  );

  return (
    <section
      className={`m3-card intake-original${questionCardsFirst ? ' intake-original-cards-first' : ''}${isPhoto && pageCount && pageCount >= 1 ? ' has-photo-pages' : ''}`}
      aria-label="原件与完整抽取"
    >
      {questionCardsFirst ? questionCards : null}
      <header className="intake-original-head">
        <div>
          <h2>原件与完整抽取</h2>
          <p>
            {metadata.original.name} · {typeLabel(metadata.original.mediaType)} ·{' '}
            {formatFileSize(metadata.original.size) ?? `${metadata.original.size} B`}
          </p>
        </div>
        <a className="tonal-button" href={`/api/materials/${encodeURIComponent(metadata.id)}/original`} download={metadata.original.name}>
          <Icon name="document" /> 下载原件
        </a>
      </header>
      {metadata.learnerNote?.trim() && (
        <blockquote className="intake-learner-note">
          <span>交入原话</span>
          <p>{metadata.learnerNote}</p>
        </blockquote>
      )}
      {metadata.extraction.status !== 'pending' && Boolean(metadata.extraction.paperProcess?.length) && (
        <PaperOverlayReview
          key={`${metadata.id}.${metadata.revision}`}
          path={`/materials/${encodeURIComponent(metadata.id)}/paper-process`}
        />
      )}
      {isPhoto && pageCount !== null && pageCount >= 1 && (
        <div className="intake-pages" aria-label="分页原图">
          <div className="intake-pages-strip" role="group" aria-label="切换页面">
            {Array.from({ length: pageCount }, (_, i) => i + 1).map(page => {
              const ex = pageExtractions.find(item => item.page === page);
              const status = ex?.status ?? (pageCount === 1 ? fallbackStatus : 'pending');
              const count = ex?.questionCount ?? (pageCount === 1 ? initialQuestionCards.length : undefined);
              const label = pageCount > 1 ? `第 ${page} 页` : '原图';
              return (
                <button
                  key={page}
                  type="button"
                  className={`intake-page-tab${page === currentPage ? ' is-active' : ''}`}
                  aria-pressed={page === currentPage}
                  aria-label={`${label}（${pageStatusLabel(status, count)}）`}
                  onClick={() => setActivePage(page)}
                >
                  <span className="intake-page-tab-no">{label}</span>
                  <span className="m3-chip" data-tone={PAGE_CHIP_TONE[status]}>
                    {pageStatusLabel(status, count)}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="intake-page-preview">
            {!pageImageFailed.has(currentPage) ? (
              <img
                key={currentPage}
                src={
                  pageCount > 1
                    ? `/api/materials/${encodeURIComponent(metadata.id)}/pages/${currentPage}/original`
                    : `/api/materials/${encodeURIComponent(metadata.id)}/original`
                }
                alt={`试卷第 ${currentPage} 页原图`}
                onError={() => setPageImageFailed(cur => new Set(cur).add(currentPage))}
              />
            ) : (
              <p className="intake-page-fallback">第 {currentPage} 页原图暂时无法预览，可点右上角「下载原件」查看。</p>
            )}
          </div>
          <div className="intake-page-meta">
            {retryablePages.has(currentPage) && (
              <button type="button" className="tonal-button" disabled={busyAction !== null} onClick={() => void retryVision(currentPage)}>
                {busyAction === `page:${currentPage}` ? `正在重试第 ${currentPage} 页…` : `重试第 ${currentPage} 页`}
              </button>
            )}
            {pageCount < 6 && (
              <>
                <input
                  ref={appendInput}
                  type="file"
                  accept=".png,.jpg,.jpeg,.webp,.heic,.heif,.avif,.tif,.tiff"
                  multiple
                  hidden
                  onChange={e => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = '';
                    void appendPages(files);
                  }}
                />
                <button type="button" className="text-button" disabled={busyAction !== null} onClick={() => appendInput.current?.click()}>
                  {busyAction === 'append' ? '正在加页…' : `继续拍卷面或草稿（还可加 ${6 - pageCount} 页）`}
                </button>
              </>
            )}
          </div>
          {actionErr.append && (
            <p className="error-text" role="alert">
              {actionErr.append}
            </p>
          )}
          {actionErr[`page:${currentPage}`] && (
            <p className="error-text" role="alert">
              {actionErr[`page:${currentPage}`]}
            </p>
          )}
        </div>
      )}
      <p className="intake-extraction-status" role="status">
        <span className="m3-chip" data-tone="sage">
          {extractionStatusLabel(metadata)}
        </span>
        {metadata.extraction.status === 'pending' && (
          <span>
            {pollPaused ? '自动更新已暂停。' : '识别结果会在这里更新。'}也可稍后从<a href="/materials">材料列表</a>回来查看。
          </span>
        )}
      </p>
      {canEnableLearning && (
        <div className="intake-retry-vision">
          <button className="tonal-button" type="button" disabled={busyAction !== null} onClick={() => void enableLearning()}>
            {busyAction === 'learning' ? '正在更新…' : '用于学习并识别'}
          </button>
          <p className="field-help">
            {metadata.fullText?.trim() || !isScan
              ? '开放现有文字供教学及获准的后台教研使用。'
              : visionRecipient
                ? `将按学习用途把原件交给 ${visionRecipient} 识别。`
                : visionRecipient === ''
                  ? '当前没有可用的视觉模型，仍可回看原件或手工补充。'
                  : '由当前视觉识别路由处理。'}
          </p>
          {actionErr.learning && (
            <p className="error-text" role="alert">
              {actionErr.learning}
            </p>
          )}
        </div>
      )}
      {isScan && !metadata.fullText?.trim() && (
        <>
          <button type="button" className="text-button" onClick={() => void copyPageAnchor(currentPage)}>
            复制第 {currentPage} 页出处
          </button>
          {pageAnchorStatus && <p role="status">{pageAnchorStatus}</p>}
          {passageNotice?.degraded && <p role="status">已定位到原件第 {currentPage} 页。</p>}
        </>
      )}
      {metadata.canRetryVision && (
        <div className="intake-retry-vision">
          <button className="tonal-button" type="button" disabled={busyAction !== null} onClick={() => void retryVision()}>
            {busyAction === 'vision' ? '正在重新排队…' : '重新用视觉模型识别'}
          </button>
          {actionErr.vision && (
            <p className="error-text" role="alert">
              {actionErr.vision}
            </p>
          )}
        </div>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {(pollPaused || error) && (
        <button className="text-button" onClick={() => setRefresh(n => n + 1)}>
          刷新状态
        </button>
      )}
      {questionCardsFirst ? null : questionCards}
      {metadata.extraction.status === 'failed' && !canEnableLearning && (
        <p className="error-text" role="alert">
          没有自动抽取到文字：{metadata.extraction.error ?? '原因未记录。'} 原件仍然保存，可以在下面手动补充。
        </p>
      )}
      {metadata.extraction.warnings.map(w => (
        <Banner key={w} tone="amber" className="intake-details">
          {w}
        </Banner>
      ))}
      {metadata.extraction.status !== 'pending' && metadata.fullText !== null && (
        <Disclosure
          className="intake-details"
          defaultOpen={metadata.characterCount <= 4000}
          summary={`完整文字 · ${metadata.characterCount} 字`}
        >
          {passageHidden && <Banner tone="amber">这条出处已被撤回或不再可用，原文内容不再可见。</Banner>}
          {passageNotice && !passageHidden && (
            <Banner tone="sage">
              {passageNotice.degraded
                ? `出处定位已降级${passageNotice.degradationReason ? `：${passageNotice.degradationReason}` : '，已跳到最接近的位置。'}`
                : '已定位到引文出处。'}
              {passageNotice.staleRevision
                ? ` 引文锚定在旧版本${passageNotice.latestRev ? `，最新为 v${passageNotice.latestRev}` : ''}。`
                : ''}
            </Banner>
          )}
          <button type="button" className="text-button" aria-pressed={plainSelection} onClick={() => setPlainSelection(v => !v)}>
            {plainSelection ? '显示排版' : '按原文选段'}
          </button>
          <div
            ref={fulltextRef}
            className="intake-fulltext formatted-reply"
            data-ask-scope
            data-source-id={metadata.id}
            data-page-rev={metadata.revision}
          >
            {plainSelection ? <div style={{ whiteSpace: 'pre-wrap' }}>{metadata.fullText}</div> : <MathText text={metadata.fullText} />}
          </div>
          <SelectionAskBar
            pageTitle={metadata.title}
            defaultRev={metadata.revision}
            materialText={metadata.fullText}
            materialPurpose={
              canEnableLearning
                ? 'save_only'
                : metadata.purposePreset === 'turn_only'
                  ? 'turn_only'
                  : metadata.teaching
                    ? 'learning'
                    : 'private'
            }
            onEnableLearning={canEnableLearning && busyAction === null ? () => void enableLearning() : undefined}
            onAnnotate={() => setAnnotationSeq(n => n + 1)}
          />
        </Disclosure>
      )}
      {annotations.length > 0 && (
        <Disclosure className="intake-details" summary={`我的批注与划重点 · ${annotations.length} 条`}>
          <ul className="intake-annotation-list">
            {annotations.map(item => (
              <li key={item.annotationId}>
                <button
                  type="button"
                  className="intake-annotation-jump"
                  onClick={() => {
                    if (fulltextRef.current) scrollToQuote(fulltextRef.current, item);
                  }}
                >
                  <span className="intake-annotation-kind">{item.kind === 'note' ? '批注' : '划重点'}</span>
                  <span className="intake-annotation-quote">{item.quote.length > 60 ? `${item.quote.slice(0, 60)}…` : item.quote}</span>
                </button>
                {item.note && <p className="intake-annotation-note">{item.note}</p>}
                <button
                  type="button"
                  className="text-button intake-annotation-delete"
                  onClick={() =>
                    void api('/bus/annotations', {
                      method: 'POST',
                      body: { ref: item.ref, sourceId: metadata.id, requestId: requestId(), annotationId: item.annotationId, delete: true },
                    })
                      .then(() => setAnnotationSeq(n => n + 1))
                      .catch(() => undefined)
                  }
                >
                  删除
                </button>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {metadata.truncated && <p className="field-help">材料卡片只显示前 4000 字，完整文字和原件都在这里。</p>}
      {metadata.backgroundResearch && (
        <div className="intake-research">
          <label>
            <input
              type="checkbox"
              checked={metadata.backgroundResearch !== 'private'}
              disabled={busyAction !== null || metadata.backgroundResearch === 'all'}
              onChange={e => void changeResearch(e.target.checked)}
            />{' '}
            允许后台使用更正文字
          </label>
          <p className="field-help">
            {metadata.backgroundResearch === 'all' ? '这份原件已设置为全部用途。' : '后台可用你保存的更正文字整理学习观察。'}
          </p>
          {busyAction === 'research' && (
            <p className="field-help" role="status">
              正在更新用途…
            </p>
          )}
          {actionErr.research && (
            <p className="error-text" role="alert">
              {actionErr.research}
            </p>
          )}
        </div>
      )}
      <button
        className="text-button intake-correction-toggle"
        type="button"
        onClick={() => {
          if (!correctionOpen) setCorrectionText(metadata.fullText ?? '');
          setCorrectionOpen(o => !o);
          setErr('correction', '');
        }}
      >
        {metadata.extraction.status === 'corrected' ? '再更正文字' : '手动补充或更正文字'}
      </button>
      {correctionOpen && (
        <form className="intake-correction" onSubmit={saveCorrection}>
          <label className="field">
            <textarea
              value={correctionText}
              disabled={busyAction === 'correction'}
              rows={8}
              onChange={e => setCorrectionText(e.target.value)}
              placeholder={metadata.extraction.status === 'failed' ? '在这里写下或粘贴可用文字。' : '改成你认为准确的文字。'}
            />
          </label>
          {actionErr.correction && (
            <p className="error-text" role="alert">
              {actionErr.correction}
            </p>
          )}
          <div className="dialog-actions">
            <button type="button" className="text-button" disabled={busyAction === 'correction'} onClick={() => setCorrectionOpen(false)}>
              取消
            </button>
            <button className="primary-button" disabled={busyAction !== null || !correctionText.trim()}>
              {busyAction === 'correction' ? '保存中…' : '保存更正'}
            </button>
          </div>
        </form>
      )}
      {erase && (
        <div className="intake-danger-zone">
          <EraseOriginal id={id} revision={metadata.revision} onConfirmed={erase} />
        </div>
      )}
    </section>
  );
}
