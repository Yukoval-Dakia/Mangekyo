import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { BoardAnchors, BoardNotes, type BoardAnchor } from './textbook/BoardNotes';
import { saveOriginalAnswer } from './original-answer';
import { ApiError, api, apiFetch, requestId, type Settings } from './api';
import { notifyAccessChange, subscribeMaterialAccess } from './deletion-watermark';
import { EraseOriginal } from './erasure';
import { Icon } from './icons';
import { IntakeLearningConsent, type UnsealChoice } from './IntakeLearningConsent';
import { IntakeQuestionCards } from './IntakeQuestionCards';
import MathText from './math-text';
import { scrollToQuote } from './passage-anchor';
import { ReadingText, readingScope, useReadingResume } from './reading-position';
import { friendlyServiceHost, modelDisplayName } from './settings-draft';
import { navigateHref } from './shared/safe-navigation';
import { formatFileSize } from './today-v2/shared';
import { Banner, Disclosure } from './ui';
import { copySourceLink, SelectionAskBar } from './ui/DeepWorkKit';
import type { CaptureReceiptData } from './ui/CaptureReceipt';
import { PaperOverlayReview } from './workbook-v2/paper-overlay-review';
import './intake.css';

type StudentAns = Readonly<{ status: 'present' | 'unclear' | 'absent'; text: string | null; note?: string; learnerCorrected?: true }>;
type RedPen = Readonly<{
  verdict: 'correct' | 'wrong' | 'partial' | 'none' | 'unclear'; marks: readonly string[]; correction: string | null; score: string | null;
}>;
export type IntakeQuestionCard = Readonly<{
  draftId: string; index: number; number: string; stem: string; isRedPenError: boolean;
  kind: 'single_choice' | 'multiple_choice' | 'fill_blank' | 'short_answer' | 'calculation' | 'proof' | 'code' | 'other';
  options: readonly Readonly<{ label: string; text: string }>[]; diagramCropRef?: { readonly page: number }; diagramDescription?: string;
  studentAnswer: StudentAns; redPenMark: RedPen; sharedMaterial?: Readonly<{ id?: string; title?: string; text: string }>;
  parts?: readonly Readonly<{ partId: string; label: string; prompt: string; studentAnswer?: StudentAns; redInk?: RedPen }>[];
  historicalGrade?: Readonly<{ verdict: 'correct' | 'incorrect'; basis: 'confirmed-reference' | 'verified-question' }>;
  referenceRev?: number; unclearNotice: string | null; conceptTags?: readonly string[]; pageNumber?: number; defaultSelected: boolean;
}>;
type FileMeta = Readonly<{ name: string; mediaType: string; size: number; sha256: string }>;
type PageStatus = 'pending' | 'ready' | 'fallback' | 'failed';
type PageChipStatus = PageStatus | 'retained';
type PassageNotice = { quote: string; degraded: boolean; degradationReason?: string; staleRevision?: boolean; latestRev?: number };
type AnnotationItem = {
  annotationId: string; ref: string; kind: 'highlight' | 'note'; note?: string;
  factRev?: number; teaching?: boolean;
  quote: string; start?: number; end?: number; occurrenceIndex?: number;
};
type SchoolPhotoScene = 'blackboard' | 'homework_sheet' | 'syllabus_toc' | 'exam_paper';
type SchoolPulseMeta = Readonly<{
  schoolScene?: SchoolPhotoScene; chapterId?: string; chapterTitle?: string;
  chapterSequence?: readonly { readonly id: string; readonly title: string }[];
  paperPageRoute?: readonly { readonly pageNumber: number; readonly items: readonly string[]; readonly note?: string }[];
}>;
type SchoolPulseDrafts = SchoolPulseMeta & { questions: readonly unknown[] };
export type IntakeMetadata = {
  examReturn?: true;
  materialRev?: number; needsVision?: boolean;
  kind?: 'voice' | 'url'; blocks?: readonly { id: string; text: string }[]; hasAudio?: boolean;
  captureReceipt?: CaptureReceiptData;
  learnerNote?: string; purposePreset?: 'save_only' | 'learning' | 'turn_only'; revision: number; teaching?: boolean;
  id: string; title: string; text: string; characterCount: number; truncated: boolean; fullText: string | null;
  extraction: SchoolPulseMeta & {
    artifactKind?: 'exam_sheet' | 'board_or_notes'; spatialAnchors?: readonly BoardAnchor[];
    status: 'pending' | 'ok' | 'partial' | 'failed' | 'corrected'; error: string | null; warnings: string[];
    method: 'mineru' | 'pdfkit' | 'vision' | 'vision_llm' | 'vision_fallback' | 'pdfkit+vision' | 'utf8' | 'learner';
    pages: number | null; truncated: boolean; characterCount: number; paperProcess?: readonly unknown[];
    stage?: 'queued' | 'extracting' | 'ready' | 'fallback' | 'failed'; drafts?: SchoolPulseDrafts;
  };
  drafts?: SchoolPulseDrafts; questionCards?: readonly IntakeQuestionCard[]; original: FileMeta;
  originals?: readonly (FileMeta & { readonly page: number })[]; pageCount?: number | null;
  pageExtractions?: readonly Readonly<{
    page: number; status: PageStatus; method: 'vision_llm' | 'vision_fallback';
    text: string; error: string | null; warnings: readonly string[]; questionCount: number;
  }>[];
  retryableVisionPages?: readonly number[]; corrected: boolean; backgroundResearch?: 'allowed' | 'private' | 'all';
  requestedExtraction?: 'mineru' | 'vision_llm';
  intakeStatus: 'queued' | 'extracting' | 'ready' | 'fallback' | 'failed'; canRetryVision: boolean;
};

const INTAKE_LIMIT = 25 * 1024 * 1024;
const MAX_POLL_ATTEMPTS = 60;
const STATUS_LABELS = { pending: '等待识别', ok: '已识别文字', partial: '已识别部分文字', corrected: '已手动更正', failed: '识别失败' };
const SCENE_LABELS: Record<SchoolPhotoScene, string> = {
  blackboard: '课堂板书', homework_sheet: '校内作业单', syllabus_toc: '教材目录 / 进度', exam_paper: '纸质试卷',
};
const PAGE_CHIP_TONE: Record<PageChipStatus, string> = {
  retained: 'neutral', pending: 'neutral', ready: 'sage', fallback: 'amber', failed: 'danger',
};
const APPEND_STATUS_ERRORS: Readonly<Record<number, string>> = {
  401: '当前操作需要确认访问权限。', 404: '这台后端还没有上线续拍加页，请更新后再试。', 409: '原件版本已更新，正在为你刷新最新状态。',
};

const typeLabel = (t: string) =>
  t === 'application/pdf' ? 'PDF' : t.startsWith('image/') ? '照片' : t === 'text/markdown' ? 'Markdown' : '文本';
const isRetainedWithoutExtraction = (m: IntakeMetadata) =>
  m.purposePreset === 'save_only' && m.extraction.method === 'learner' && m.extraction.status === 'failed';
const extractionStatusLabel = (m: IntakeMetadata) =>
  isRetainedWithoutExtraction(m) ? '原件已保存'
    : m.extraction.status !== 'pending' ? STATUS_LABELS[m.extraction.status]
      : m.requestedExtraction === 'mineru' ? '等待 MinerU 识别' : '等待视觉模型识别';
const pageStatusLabel = (s: PageChipStatus, n?: number) =>
  s === 'retained' ? '仅存原图' : s === 'pending' ? '识别中'
    : s === 'ready' ? `已识别${typeof n === 'number' && n > 0 ? ` · ${n} 题` : ''}`
    : s === 'fallback' ? '基础回退' : '识别失败';
const pickPulseMeta = (m: IntakeMetadata): SchoolPulseMeta => {
  const out: Record<string, unknown> = { ...m.drafts, ...m.extraction.drafts };
  for (const k of ['schoolScene', 'chapterTitle', 'chapterSequence', 'paperPageRoute'] as const) {
    if (m.extraction[k] !== undefined) out[k] = m.extraction[k];
  }
  return out as SchoolPulseMeta;
};
const matApi = (mid: string, suffix: string, init?: Parameters<typeof api>[1]) =>
  api<IntakeMetadata>(`/materials/${encodeURIComponent(mid)}${suffix}`, init);
const Err = ({ msg }: { msg?: string | undefined }) => (msg ? <p className="error-text" role="alert">{msg}</p> : null);

function abortable<T>(run: (signal: AbortSignal) => Promise<T>, onOk: (v: T) => void, onErr?: () => void) {
  const ac = new AbortController();
  void run(ac.signal).then(v => { if (!ac.signal.aborted) onOk(v); }, () => { if (!ac.signal.aborted) onErr?.(); });
  return () => ac.abort();
}

function visionLearningHint(recipient?: string) {
  if (recipient === '') return '暂时无法识别图片，你可以查看原件或手动补充文字。';
  const fallback = '会用当前设置的图片识别模型读取原件。';
  if (!recipient) return fallback;
  const [host, route] = recipient.split(' · ');
  if (!host || !route) return `会用${recipient}读取原件。`;
  // 旧版宿主也会把内网地址和模型路径放在这里。
  if (friendlyServiceHost(`https://${host}`) !== host) return fallback;
  const model = modelDisplayName(route) || '图片识别模型';
  return `会把原件发送到 ${host}，由 ${model} 识别。`;
}

function currentPurpose(m: IntakeMetadata) {
  const teaching = m.teaching ? '允许教学' : '未开放教学';
  const research = m.backgroundResearch === 'allowed' || m.backgroundResearch === 'all';
  return teaching + (research ? '，文档允许后台教研' : '，未开放后台教研');
}

type OriginalProps = {
  libraryUse?: boolean | undefined;
  libraryState?: 'checking' | 'failed' | 'ready';
  onVerified?: (id: string | null) => void;
  id: string; receipt?: IntakeMetadata; previewText?: string; changed?: () => void; erase?: () => void;
  settings?: Settings | undefined; onNavigate?: ((href: string) => void) | undefined;
  questionCardsFirst?: boolean | undefined; onPlainTextChange?: ((isPlain: boolean) => void) | undefined;
  onQuestionCardCountChange?: ((materialId: string, count: number) => void) | undefined;
};
export const MaterialOriginal = (props: OriginalProps) => <OriginalDetails key={props.id} {...props} />;

// Keyed to the document, material and grants seen when the picker opened.
function AppendPhotos({ label, busy, submit }: {
  label: string; busy: boolean; submit: (files: File[]) => boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<File[]>([]);
  if (pending.length) return <>
    <span role="status">已选 {pending.length} 张照片，尚未上传。请核对用途后确认加页。</span>
    <button type="button" className="text-button" disabled={busy} onClick={() => {
      if (submit(pending)) setPending([]);
    }}>确认加页</button>
    <button type="button" className="text-button" onClick={() => setPending([])}>取消选择</button>
  </>;
  return <>
    <input ref={input} type="file" accept=".png,.jpg,.jpeg,.webp,.heic,.heif,.avif,.tif,.tiff" multiple hidden
      onChange={e => {
        const files = Array.from(e.target.files ?? []);
        e.target.value = '';
        if (files.length && !submit(files)) setPending(files);
      }} />
    <button type="button" className="text-button" disabled={busy} onClick={() => input.current?.click()}>{label}</button>
  </>;
}

function OriginalDetails({
  id, receipt, previewText, changed, erase, settings, onNavigate, libraryUse, libraryState, onVerified,
  questionCardsFirst, onPlainTextChange, onQuestionCardCountChange,
}: OriginalProps) {
  const [metadata, setMetadata] = useState<IntakeMetadata | null>(receipt?.id === id ? receipt : null);
  const [refresh, setRefresh] = useState(0);
  const [checking, setChecking] = useState(!metadata);
  const [conflict, setConflict] = useState(false);
  const [pollPaused, setPollPaused] = useState(false);
  const [plain, setPlain] = useState(false);
  const [error, setError] = useState('');
  const [correctionDraft, setCorrectionDraft] = useState<{ text: string; revision: number } | null>(null);
  const [visionRecipient, setVisionRecipient] = useState<string>();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<Partial<Record<string, string>>>({});
  const [activePage, setActivePage] = useState(1);
  const [plainSelection, setPlainSelection] = useState(false);
  const [passageState, setPassageState] = useState<PassageNotice | 'hidden' | null>(null);
  const [annotations, setAnnotations] = useState<readonly AnnotationItem[]>([]);
  const [annotationSeq, setAnnotationSeq] = useState(0);
  const annotationAccessChanged = () => {
    notifyAccessChange();
    setAnnotationSeq(n => n + 1);
  };
  const [pageImageFailed, setPageImageFailed] = useState<ReadonlySet<number>>(new Set());
  const [pageAnchorStatus, setPageAnchorStatus] = useState('');
  const readingResume = useReadingResume();
  const readingJump = readingResume?.jump;
  const [disclosure, setDisclosure] = useState<{ open: boolean; jump: typeof readingJump }>();

  const latest = useRef(metadata);
  const unavailable = useRef(false);
  const readGen = useRef(0);
  const conflictRef = useRef<HTMLParagraphElement>(null);
  const originalRef = useRef<HTMLAnchorElement>(null);
  const fulltextRef = useRef<HTMLDivElement | null>(null);
  const recheckRequested = useRef(false);
  const correctionIntent = useRef<{ text: string; revision: number; requestId: string } | null>(null);
  const reportedCards = useRef<string | null>(null);
  const currentIsPending = useEffectEvent(() => metadata?.extraction.status === 'pending');
  useEffect(() => { onPlainTextChange?.(plain); }, [plain, onPlainTextChange]);
  const isSealed = Boolean(metadata?.title.startsWith('【考后封存】'));
  const isSaveOnlyLocked = Boolean(metadata && (metadata.purposePreset ?? 'save_only') === 'save_only' && !metadata.teaching);
  const canUnseal = isSaveOnlyLocked && isSealed;
  const canEnableLearning = isSaveOnlyLocked && !isSealed;
  const isScan = metadata?.original.mediaType === 'application/pdf' || metadata?.original.mediaType.startsWith('image/');
  useEffect(() => {
    if (!canEnableLearning || !isScan || metadata?.fullText?.trim()) return;
    return abortable(
      signal => api<{ visionRecipient?: string }>('/intake/options', { signal }),
      o => setVisionRecipient(o.visionRecipient ?? ''),
      () => setVisionRecipient(undefined),
    );
  }, [canEnableLearning, isScan, metadata?.fullText]);
  const refParams = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
  const ownRef = refParams.get('ownRef');
  const refParam = ownRef ?? refParams.get('ref');
  function reload() {
    readGen.current += 1;
    // focus and the picker's change can arrive before React commits the checking state.
    recheckRequested.current = true;
    setChecking(true);
    setRefresh(n => n + 1);
    changed?.();
  }
  const recheck = useEffectEvent(reload);
  useEffect(() => subscribeMaterialAccess(recheck), []);
  const mismatch = metadata && libraryUse !== undefined && libraryUse !== metadata.teaching;
  // The shelf may finish its own read after the detail. Reconcile each version once, even during OCR.
  const requestedSync = useRef<string | null>(null);
  useEffect(() => {
    if (!metadata || checking || error || (libraryState && libraryState !== 'ready')) return;
    const textChanged = metadata.extraction.status !== 'pending' && previewText !== metadata.text;
    if (!mismatch && !textChanged) {
      requestedSync.current = null;
      return;
    }
    const version = `${metadata.revision}:${metadata.materialRev}`;
    if (requestedSync.current === version) return;
    requestedSync.current = version;
    changed?.();
  }, [metadata, checking, error, libraryState, mismatch, previewText, changed]);
  const notice = checking || libraryState === 'checking' ? '正在核实当前用途，暂不能更改用途或加页。'
    : error || mismatch || libraryState === 'failed' ? '暂时无法核实当前用途，请联网后重试。' : '';
  useLayoutEffect(() => {
    onVerified?.(!notice && (metadata || plain) ? id : null);
  }, [notice, metadata, plain, id, onVerified]);
  useEffect(() => {
    if (conflict) conflictRef.current?.focus();
  }, [conflict]);
  const isBusy = busyAction !== null || Boolean(notice);
  useEffect(() => {
    if (!refParam || !metadata) return;
    setPassageState(null);
    return abortable(
      signal => api<{
        hidden: boolean; id?: string;
        passage?: PassageNotice & { start?: number; end?: number; occurrenceIndex?: number; page?: number };
      }>(`/bus/${ownRef ? 'own-anchors' : 'resolve'}?ref=${encodeURIComponent(refParam)}`, { signal }),
      res => {
        if (res.hidden || res.id !== metadata.id) return setPassageState('hidden');
        const p = res.passage;
        if (!p) return;
        setPassageState({
          quote: p.quote, degraded: p.degraded, ...(p.degradationReason ? { degradationReason: p.degradationReason } : {}),
          ...(p.staleRevision ? { staleRevision: true } : {}), ...(p.latestRev ? { latestRev: p.latestRev } : {}),
        });
        if (p.page) setActivePage(p.page);
        requestAnimationFrame(() => { if (fulltextRef.current) scrollToQuote(fulltextRef.current, p); });
      },
      () => setPassageState(null),
    );
  }, [ownRef, refParam, metadata?.id, metadata?.revision]);
  useEffect(() => (
    metadata?.id
      ? abortable(
          signal => api<{ hidden: boolean; items?: AnnotationItem[] }>(
            `/bus/annotations?sourceId=${encodeURIComponent(metadata.id)}`, { signal },
          ),
          res => setAnnotations(res.hidden ? [] : (res.items ?? [])),
          () => setAnnotations([]),
        )
      : undefined
  ), [metadata?.id, metadata?.revision, annotationSeq]);
  const initialQuestionCards = metadata?.questionCards ?? [];
  useEffect(() => {
    if (!metadata && !reportedCards.current) return;
    const key = `${id}:${initialQuestionCards.length}`;
    if (reportedCards.current !== key) {
      reportedCards.current = key;
      onQuestionCardCountChange?.(id, initialQuestionCards.length);
    }
  }, [id, metadata, onQuestionCardCountChange, initialQuestionCards.length]);

  useEffect(() => {
    recheckRequested.current = false;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    const gen = readGen.current;
    const stale = () => ac.signal.aborted || gen !== readGen.current;
    setPollPaused(false);
    setError('');
    if (navigator.onLine === false) {
      setChecking(false);
      setError('当前离线。');
      return;
    }
    const schedule = () => {
      if (attempts >= MAX_POLL_ATTEMPTS) { setPollPaused(true); return; }
      attempts += 1;
      timer = setTimeout(() => void read(true), 5000);
    };
    async function read(wasPending: boolean) {
      if (stale()) return;
      try {
        const value = await api<IntakeMetadata>('/materials/' + encodeURIComponent(id), { signal: ac.signal, cache: 'no-store' });
        if (stale()) return;
        if (!adoptMetadata(value, false)) {
          setError('未能取得原件的最新版本。');
          if (currentIsPending()) schedule();
          return;
        }
        setPlain(false);
        if (value.extraction.status === 'pending') schedule();
      } catch (e) {
        if (stale()) return;
        if (e instanceof ApiError && [401, 403, 404].includes(e.status)) {
          if (!latest.current && e.status === 404) {
            setPlain(true);
            return;
          }
          unavailable.current = true;
          setMetadata(null);
          setAnnotations([]);
          setPassageState(null);
          setPlain(false);
          setError('原件暂时不可用。');
        } else if (wasPending) { setError('暂时无法更新识别状态。'); schedule(); }
        else setError('原件信息暂时无法读取。');
      } finally {
        if (!stale()) setChecking(false);
      }
    }
    if (refresh > 0 || receipt?.id !== id) void read(currentIsPending());
    else if (receipt.extraction.status === 'pending') schedule();
    return () => { clearTimeout(timer); ac.abort(); };
  }, [id, receipt, refresh]);

  const setErr = (key: string, msg: string) => setActionErr(prev => ({ ...prev, [key]: msg }));
  function adoptMetadata(value: IntakeMetadata, bumpGen = true) {
    if (bumpGen && unavailable.current) return false;
    const previous = latest.current;
    if (value.id !== id || !Number.isSafeInteger(value.revision) || value.revision < 1) return false;
    if (value.materialRev !== undefined && (!Number.isSafeInteger(value.materialRev) || value.materialRev < 1)) return false;
    if (previous && (
      previous.revision > value.revision || (previous.materialRev ?? 0) > (value.materialRev ?? 0)
    )) return false;
    if (bumpGen) readGen.current += 1;
    unavailable.current = false;
    latest.current = value;
    setMetadata(value);
    setError('');
    if (bumpGen) {
      setPollPaused(false);
      setChecking(false);
    }
    return true;
  }
  async function mutate(
    key: string, suffix: string, method: 'POST' | 'PUT', bodyOf: (m: IntakeMetadata) => object,
    opts: {
      fallback: string; conflict?: string; reload?: boolean;
      notifyChanged?: boolean; onSuccess?: (v: IntakeMetadata) => void; useApiMessage?: boolean;
    },
  ) {
    if (!metadata || isBusy) return;
    const changesUse = key === 'learning' || key === 'research';
    if (changesUse) setConflict(false);
    setBusyAction(key);
    setErr(key, '');
    try {
      const value = await matApi(metadata.id, suffix, { method, body: bodyOf(metadata) });
      const accepted = adoptMetadata(value);
      // The local invalidation also re-reads both projections, even if a newer revision won the race.
      if (changesUse) notifyAccessChange();
      else if (!accepted) return reload();
      if (opts.notifyChanged) changed?.();
      if (opts.reload) reload();
      opts.onSuccess?.(value);
    } catch (f) {
      const is409 = f instanceof ApiError && f.status === 409;
      if (is409 || changesUse || opts.reload) reload();
      if (is409 && changesUse) {
        setConflict(true);
        return;
      }
      setErr(key, is409 && opts.conflict ? opts.conflict : opts.useApiMessage && f instanceof ApiError ? f.message : opts.fallback);
    } finally { setBusyAction(null); }
  }
  const changeResearch = (enabled: boolean) => mutate(
    'research', '/research-permission', 'PUT', m => ({ expectedRev: m.revision, enabled }),
    { fallback: '后台用途未更新，请重试。' },
  );
  const enableLearning = (unseal?: UnsealChoice) => (unseal ? canUnseal : canEnableLearning) && mutate(
    'learning', '/enable-learning', 'POST', m => ({
      expectedRev: m.revision,
      ...(unseal && { ...unseal, unsealConfirmed: true, teachingConfirmed: true, expectedMaterialRev: m.materialRev }),
    }),
    { useApiMessage: true, fallback: '学习用途未能更新，请重试。' },
  );
  const retryVision = (page?: number, visionConsent?: string) => mutate(
    page ? `page:${page}` : 'vision', '/retry-vision', 'POST',
    m => ({
      requestId: requestId(), expectedRev: m.revision, ...(page && { pages: [page] }),
      ...(visionConsent && { visionConsent, expectedMaterialRev: m.materialRev }),
    }),
    {
      reload: true, useApiMessage: true,
      ...(!visionConsent && { conflict: '这份材料已更新或当前状态不能重识别，正在为你刷新最新状态。' }),
      fallback: page ? `第 ${page} 页重识别暂时没有排队，请稍后重试。` : '视觉重识别暂时没有排队，请稍后重试。',
    },
  );

  async function copyPageAnchor(page: number) {
    if (!metadata) return;
    try {
      const { href } = await api<{ href: string }>('/bus/own-anchors', {
        method: 'POST', body: { id: metadata.id, rev: metadata.revision, granularity: 'page', page },
      });
      await copySourceLink(href);
      setPageAnchorStatus('已复制该页出处。');
    } catch { setPageAnchorStatus('出处暂时无法复制。'); }
  }

  async function appendPages(files: readonly File[]) {
    if (!metadata || isBusy || !files.length) return;
    const images = files.filter(f => f.type.startsWith('image/') || /\.(?:png|jpe?g|webp|heic|heif|avif|tiff?)$/i.test(f.name));
    if (!images.length) return setErr('append', '续拍加页仅支持照片。');
    const room = 6 - (metadata.pageCount ?? metadata.originals?.length ?? 1);
    if (room <= 0) return setErr('append', '这份原件已满 6 页，无法再加页。');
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
      if (isSealed && metadata.materialRev !== undefined) form.set('expectedMaterialRev', String(metadata.materialRev));
      for (const f of usable) form.append('files', f);
      const res = await apiFetch(`/api/materials/${encodeURIComponent(metadata.id)}/pages`, { method: 'POST', body: form });
      if (res.status === 409) reload();
      if (APPEND_STATUS_ERRORS[res.status]) return setErr('append', APPEND_STATUS_ERRORS[res.status]!);
      if (!res.ok) {
        const f = await res.json().catch(() => null);
        return setErr('append', typeof f?.error === 'string' ? f.error : '续拍加页未能完成，请再试一次。');
      }
      const value = (await res.json()) as IntakeMetadata;
      if (!value?.id) return setErr('append', '还不能确认续拍是否成功，请刷新查看。');
      adoptMetadata(value);
      reload();
    } catch { setErr('append', '续拍加页未能完成，请再试一次。'); } finally { setBusyAction(null); }
  }

  function saveCorrection(event: FormEvent) {
    event.preventDefault();
    if (!metadata || !correctionDraft || correctionDraft.revision !== metadata.revision) return;
    const { text, revision } = correctionDraft;
    const prev = correctionIntent.current;
    const req = prev?.text === text && prev.revision === metadata.revision ? prev.requestId : requestId();
    correctionIntent.current = { text, revision: metadata.revision, requestId: req };
    void mutate('correction', '/correction', 'POST', () => ({ requestId: req, text, expectedRev: revision }), {
      notifyChanged: true, conflict: '原文已有新版本。请与上方最新文字核对后再保存，你的编辑还在。',
      fallback: '更正没有保存，文字还在，请再试一次。',
      onSuccess: () => { correctionIntent.current = null; setCorrectionDraft(null); },
    });
  }

  const verification = notice && (
    <div role="status">
      {notice} <a className="text-button" href="/me?section=privacy">管理授权</a>
      <button type="button" className="text-button" onClick={reload}>重新核实</button>
    </div>
  );
  if (plain || !metadata) return verification || null;

  const encodedId = encodeURIComponent(metadata.id);
  const isPhoto = metadata.original.mediaType.startsWith('image/');
  const pageCount = metadata.pageCount ?? metadata.originals?.length ?? (isPhoto ? 1 : null);
  const pageExtractions = metadata.pageExtractions ?? [];
  const retryablePages = new Set(metadata.retryableVisionPages ?? []);
  const currentPage = Math.min(Math.max(1, activePage), pageCount ?? 1);
  const passageNotice = passageState && passageState !== 'hidden' ? passageState : null;
  const retained = isRetainedWithoutExtraction(metadata);
  const fallbackStatus: PageStatus = metadata.intakeStatus === 'failed' || metadata.extraction.status === 'failed' ? 'failed'
    : metadata.intakeStatus === 'fallback' || metadata.extraction.method === 'vision_fallback' ? 'fallback'
      : metadata.intakeStatus === 'queued' || metadata.intakeStatus === 'extracting' || metadata.extraction.status === 'pending'
        ? 'pending' : 'ready';
  const sectionClass = [
    'm3-card intake-original', questionCardsFirst && 'intake-original-cards-first',
    isPhoto && pageCount && pageCount >= 1 && 'has-photo-pages',
  ].filter(Boolean).join(' ');

  const board = metadata.extraction.artifactKind === 'board_or_notes';
  const questionCards = !board && (
    <IntakeQuestionCards
      materialId={metadata.id} materialTitle={metadata.title} materialRev={metadata.revision}
      extractionStatus={metadata.extraction.status} initialCards={initialQuestionCards}
      settings={settings} onNavigate={onNavigate} pageCount={pageCount} onSelectPage={setActivePage}
      onCorrectAnswer={async edit => {
        try {
          adoptMetadata(await saveOriginalAnswer(metadata.id, edit));
          changed?.();
        } catch (f) {
          if (f instanceof ApiError && f.status === 409) reload();
          throw f;
        }
      }}
    />
  );

  const pulseMeta = pickPulseMeta(metadata);
  const hasSchoolPulse = Boolean(
    pulseMeta.schoolScene || pulseMeta.chapterTitle || pulseMeta.chapterSequence?.length || pulseMeta.paperPageRoute?.length,
  );
  const openPaperRouteTriage = async () => {
    const go = (tid: string) => navigateHref(`/materials?tab=papers&triage=${encodeURIComponent(tid)}`, onNavigate);
    const toItem = (
      itemId: string, num: string, stem: string, pageNumber?: number, kcIds?: readonly string[], fault?: boolean,
    ) => ({
      id: itemId, numberLabel: `第${num}题`, stem, ...(pageNumber ? { pageNumber } : {}),
      ...(kcIds?.length ? { kcIds } : {}), ...(fault ? { faultPatternMatched: true } : {}),
    });
    const routeItems = (pulseMeta.paperPageRoute ?? []).flatMap(r => r.items.map(num => {
      const card = initialQuestionCards.find(c => c.number === num);
      const kcIds = card?.conceptTags?.length ? card.conceptTags : pulseMeta.chapterId ? [pulseMeta.chapterId] : undefined;
      return toItem(
        `${metadata.id}:p${r.pageNumber}:q${num}`, num, card?.stem || `${metadata.title} P${r.pageNumber} 第${num}题`,
        r.pageNumber, kcIds, card?.isRedPenError,
      );
    }));
    const items = routeItems.length
      ? routeItems : initialQuestionCards.map(c => toItem(c.draftId, c.number, c.stem, c.pageNumber, c.conceptTags, c.isRedPenError));
    if (!items.length) return go(metadata.id);
    setBusyAction('triage');
    try {
      const res = await api<{ id: string }>('/materials/packet-triage', {
        method: 'POST', body: { packetId: metadata.id, title: metadata.title, items },
      });
      go(res.id);
    } catch { go(metadata.id); } finally { setBusyAction(null); }
  };

  const learningHint = metadata.fullText?.trim() || !isScan
    ? '开放现有文字供教学及获准的后台教研使用。'
    : visionLearningHint(visionRecipient);

  const actionPanel = (
    key: string, busyLabel: string, label: string, onClick: () => void, lead?: string, trail?: string,
  ) => (
    <div className="intake-retry-vision">
      {lead && <p className="field-help">{lead}</p>}
      <button className="tonal-button" type="button" disabled={isBusy} onClick={onClick}>
        {busyAction === key ? busyLabel : label}
      </button>
      {trail && <p className="field-help">{trail}</p>}
      {key !== 'learning' && <Err msg={actionErr[key]} />}
    </div>
  );
  const retryConsent = (page?: number) => (
    <IntakeLearningConsent retry key={`${metadata.id}:${metadata.materialRev}:${metadata.revision}:${page}`}
      material={metadata} busy={isBusy} onRecheck={reload} notice={notice}
      {...(page && { page })} onConfirm={token => void retryVision(page, token)} />
  );
  const { extraction: ex, original: orig } = metadata;
  const fileSizeText = formatFileSize(orig.size) ?? `${orig.size} B`;
  const fromLink = typeof location !== 'undefined' && new URLSearchParams(location.search).has('fulltext');
  const fullTextOpen = (disclosure?.jump === readingJump ? disclosure?.open : undefined) ??
    (Boolean(readingJump) || metadata.characterCount <= 4000 || fromLink);

  return (
    <section className={sectionClass} aria-label="原件与识别文字">
      {verification}
      {conflict && <p ref={conflictRef} tabIndex={-1} className="error-text" role="alert">
        本次用途更改未生效。{!notice && `已核实当前用途为${currentPurpose(metadata)}。`}
      </p>}
      <Err msg={actionErr.learning} />
      {questionCardsFirst ? questionCards : null}
      <header className="intake-original-head">
        <div>
          <h2>{metadata.examReturn ? '返卷原件' : '原件'}与识别文字</h2>
          <p>{orig.name} · {typeLabel(orig.mediaType)} · {fileSizeText}</p>
        </div>
        <a ref={originalRef} className="tonal-button" href={`/api/materials/${encodedId}/original`} download={orig.name}><Icon name="document" /> 下载原件</a>
      </header>
      {metadata.teaching && metadata.purposePreset === 'learning' && board && (
        <section aria-label="课堂原图锚点">
          <h3>课堂板书与笔记</h3>
          <BoardAnchors key={metadata.revision} materialId={metadata.id} anchors={ex.spatialAnchors ?? []} />
          <BoardNotes key={metadata.id} id={metadata.id} mode="material" />
        </section>
      )}
      {metadata.learnerNote?.trim() && (
        <blockquote className="intake-learner-note"><span>交入原话</span><p>{metadata.learnerNote}</p></blockquote>
      )}
      {ex.status !== 'pending' && Boolean(ex.paperProcess?.length) && (
        <PaperOverlayReview key={`${metadata.id}.${metadata.revision}`} path={`/materials/${encodedId}/paper-process`} />
      )}
      {isPhoto && pageCount !== null && pageCount >= 1 && (
        <div className="intake-pages" aria-label="分页原图">
          <div className="intake-pages-strip" role="group" aria-label="切换页面">
            {Array.from({ length: pageCount }, (_, i) => i + 1).map(page => {
              const pex = pageExtractions.find(item => item.page === page);
              const status = retained ? 'retained' : pex?.status ?? (pageCount === 1 ? fallbackStatus : 'pending');
              const count = pex?.questionCount ?? (pageCount === 1 ? initialQuestionCards.length : undefined);
              const label = pageCount > 1 ? `第 ${page} 页` : '原图';
              const statusText = pageStatusLabel(status, count);
              return (
                <button key={page} type="button" className={`intake-page-tab${page === currentPage ? ' is-active' : ''}`}
                  aria-pressed={page === currentPage} aria-label={`${label}（${statusText}）`} onClick={() => setActivePage(page)}>
                  <span className="intake-page-tab-no">{label}</span>
                  <span className="m3-chip" data-tone={PAGE_CHIP_TONE[status]}>{statusText}</span>
                </button>
              );
            })}
          </div>
          <div className="intake-page-preview">
            {!pageImageFailed.has(currentPage) ? (
              <img key={currentPage} alt={`${board ? '笔记' : metadata.examReturn ? '试卷' : '原件'}第 ${currentPage} 页原图`}
                src={pageCount > 1 ? `/api/materials/${encodedId}/pages/${currentPage}/original` : `/api/materials/${encodedId}/original`}
                onError={() => setPageImageFailed(cur => new Set(cur).add(currentPage))} />
            ) : <p className="intake-page-fallback">第 {currentPage} 页原图暂时无法预览，可点右上角「下载原件」查看。</p>}
          </div>
          <div className="intake-page-meta">
            {retryablePages.has(currentPage) && (isSealed ? retryConsent(currentPage) :
              <button type="button" className="tonal-button" disabled={isBusy} onClick={() => void retryVision(currentPage)}>
                {busyAction === `page:${currentPage}` ? `正在重试第 ${currentPage} 页…` : `重试第 ${currentPage} 页`}
              </button>
            )}
            {!canUnseal && pageCount < 6 && <>
              {isSealed && !notice && <p className="field-help">
                新增页沿用当前用途（{currentPurpose(metadata)}），先在本机识别。发送给模型前会请你重新确认。
              </p>}
              <AppendPhotos
                key={JSON.stringify([
                  metadata.revision, metadata.materialRev, metadata.purposePreset, metadata.teaching, metadata.backgroundResearch,
                ])}
                label={busyAction === 'append' ? '正在加页…' : `继续拍${board ? '课堂笔记' : '原件'}（还可加 ${6 - pageCount} 页）`}
                busy={isBusy}
                submit={files => {
                  if (isBusy || recheckRequested.current) return false;
                  void appendPages(files);
                  return true;
                }} />
            </>}
          </div>
          <Err msg={actionErr.append} /><Err msg={actionErr[`page:${currentPage}`]} />
        </div>
      )}
      <p className="intake-extraction-status" role="status">
        <span className="m3-chip" data-tone="sage">{extractionStatusLabel(metadata)}</span>
        {ex.status === 'pending' && (
          <span>{pollPaused ? '自动更新已暂停。' : '识别结果会在这里更新。'}也可稍后从<a href="/materials">材料列表</a>回来查看。</span>
        )}
      </p>
      {!board && hasSchoolPulse && (
        <div className="m3-card intake-details" role="region" aria-label="校内进度感应与纸质页码划题路线">
          <div className="intake-original-head">
            <div>
              <strong>校内进度感应与纸质页码划题路线</strong>
              <p className="field-help">
                {pulseMeta.schoolScene && <span className="m3-chip" data-tone="sage">{SCENE_LABELS[pulseMeta.schoolScene]}</span>}{' '}
                {pulseMeta.chapterTitle && <span className="m3-chip">{pulseMeta.chapterTitle}</span>}
              </p>
            </div>
            {(pulseMeta.paperPageRoute?.length || initialQuestionCards.length > 0) && (
              <button type="button" className="tonal-button" disabled={isBusy} onClick={() => void openPaperRouteTriage()}>
                {busyAction === 'triage' ? '正在生成划题单…' : '打开纸质划题路线'}
              </button>
            )}
          </div>
          {!!pulseMeta.paperPageRoute?.length && (
            <p className="field-help">纸质页码划题：{pulseMeta.paperPageRoute.map(
              r => `P${r.pageNumber} 第 ${r.items.join('、')} 题${r.note ? `（${r.note}）` : ''}`,
            ).join('；')}</p>
          )}
          {!!pulseMeta.chapterSequence?.length && (
            <p className="field-help">已同步目录进度（共 {pulseMeta.chapterSequence.length} 章）：{pulseMeta.chapterSequence
              .slice(0, 4).map(c => c.title).join(' → ')}{pulseMeta.chapterSequence.length > 4 ? ' …' : ''}</p>
          )}
        </div>
      )}
      {canUnseal && (
        <IntakeLearningConsent key={`${metadata.id}:${metadata.materialRev}:${metadata.revision}`}
          material={metadata} busy={isBusy} onRecheck={reload} notice={notice}
          onConfirm={choice => void enableLearning(choice)}
          onView={() => {
            setDisclosure({ open: true, jump: readingJump });
            requestAnimationFrame(() => (fulltextRef.current ?? originalRef.current)?.focus());
          }} />
      )}
      {canEnableLearning && !notice && actionPanel('learning', '正在更新…', '用于学习并识别', () => void enableLearning(), undefined, learningHint)}
      {isScan && !metadata.fullText?.trim() && <>
        <button type="button" className="text-button" onClick={() => void copyPageAnchor(currentPage)}>复制第 {currentPage} 页出处</button>
        {pageAnchorStatus && <p role="status">{pageAnchorStatus}</p>}
        {passageNotice?.degraded && <p role="status">已定位到原件第 {currentPage} 页。</p>}
      </>}
      {metadata.canRetryVision && (isSealed ? <>{retryConsent()}<Err msg={actionErr.vision} /></>
        : actionPanel('vision', '正在重新排队…', '重新用视觉模型识别', () => void retryVision()))}
      <Err msg={error} />
      {pollPaused && !notice && <button className="text-button" onClick={reload}>刷新状态</button>}
      {questionCardsFirst ? null : questionCards}
      {ex.status === 'failed' && !retained && !canEnableLearning && !canUnseal && (
        <p className="error-text" role="alert">没有自动识别出文字：{ex.error ?? '原因未记录。'} 原件仍然保存，可以在下面手动补充。</p>
      )}
      {ex.warnings.map(w => <Banner key={w} tone="amber" className="intake-details">{w}</Banner>)}
      {ex.status !== 'pending' && metadata.fullText !== null && (
        <Disclosure className={readingJump ? 'intake-details reading-resume-open' : 'intake-details'} open={fullTextOpen}
          onOpenChange={open => setDisclosure({ open, jump: readingJump })}
          summary={`完整文字 · ${metadata.characterCount} 字`}>
          {passageState === 'hidden' && <Banner tone="amber">这条出处已被撤回或不再可用，原文内容不再可见。</Banner>}
          {passageNotice && (
            <Banner tone="sage">
              {passageNotice.degraded
                ? `没能找到原文的准确位置${passageNotice.degradationReason ? `：${passageNotice.degradationReason}` : '，已跳到最接近的位置。'}`
                : '已定位到引文出处。'}
              {passageNotice.staleRevision
                ? ` 引文锚定在旧版本${passageNotice.latestRev ? `，最新为 v${passageNotice.latestRev}` : ''}。` : ''}
            </Banner>
          )}
          <button type="button" className="text-button" aria-pressed={plainSelection} onClick={() => setPlainSelection(v => !v)}>
            {plainSelection ? '显示排版' : '按原文选段'}
          </button>
          <div ref={fulltextRef} tabIndex={-1} className="intake-fulltext formatted-reply"
            data-ask-scope data-source-id={metadata.id} data-page-rev={metadata.revision}>
            {readingResume ? (
              <ReadingText text={metadata.fullText} scope={readingScope(id)} plain={plainSelection}
                render={text => <MathText text={text} />} />
            ) : plainSelection
              ? <div style={{ whiteSpace: 'pre-wrap' }}>{metadata.fullText}</div>
              : <MathText text={metadata.fullText} />}
          </div>
          {!notice && <SelectionAskBar
            pageTitle={metadata.title} defaultRev={metadata.revision} materialText={metadata.fullText}
            materialPurpose={canEnableLearning ? 'save_only'
              : metadata.purposePreset === 'turn_only' ? 'turn_only' : metadata.teaching ? 'learning' : 'private'}
            onEnableLearning={canEnableLearning && !isBusy ? () => void enableLearning() : undefined}
            onAnnotate={() => setAnnotationSeq(n => n + 1)}
          />}
        </Disclosure>
      )}
      {annotations.length > 0 && (
        <Disclosure className="intake-details" summary={`我的批注与划重点 · ${annotations.length} 条`}>
          <ul className="intake-annotation-list">
            {annotations.map(item => (
              <li key={item.annotationId}>
                <button type="button" className="intake-annotation-jump"
                  onClick={() => { if (fulltextRef.current) scrollToQuote(fulltextRef.current, item); }}>
                  <span className="intake-annotation-kind">{item.kind === 'note' ? '批注' : '划重点'}</span>
                  <span className="intake-annotation-quote">{item.quote.length > 60 ? `${item.quote.slice(0, 60)}…` : item.quote}</span>
                </button>
                {item.note && <p className="intake-annotation-note">{item.note}</p>}
                {item.kind === 'note' && item.factRev !== undefined && (
                  <button type="button" className="text-button"
                    onClick={() => void api(`/workspace/access/records/${encodeURIComponent(item.annotationId)}`, {
                      method: 'PUT',
                      body: { expectedRev: item.factRev, enabled: !item.teaching },
                    }).then(annotationAccessChanged).catch(() => undefined)}>
                    {item.teaching ? '取消教学回响' : '允许教学回响'}
                  </button>
                )}
                <button type="button" className="text-button intake-annotation-delete"
                  onClick={() => void api('/bus/annotations', {
                    method: 'POST',
                    body: { ref: item.ref, sourceId: metadata.id, requestId: requestId(), annotationId: item.annotationId, delete: true },
                  }).then(annotationAccessChanged).catch(() => undefined)}>删除</button>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {metadata.truncated && <p className="field-help">材料卡片只显示前 4000 字，完整文字和原件都在这里。</p>}
      {!notice && metadata.backgroundResearch && (
        <div className="intake-research">
          <label>
            <input type="checkbox" checked={metadata.backgroundResearch !== 'private'}
              disabled={isBusy || ex.status === 'pending' || metadata.backgroundResearch === 'all'}
              onChange={e => void changeResearch(e.target.checked)} />{' '}允许后台教研使用文档及其中的文字
          </label>
          <p className="field-help">
            {metadata.backgroundResearch === 'all' ? '这份原件已设置为全部用途。' :
              ex.status === 'pending' ? '本轮识别结束后可调整后台教研权限。' :
              metadata.backgroundResearch === 'private' ? '后台教研未开启。' : '教研团可整理文档中的文字。取消勾选即可撤回。'}
          </p>
          {busyAction === 'research' && <p className="field-help" role="status">正在更新用途…</p>}
          <Err msg={actionErr.research} />
        </div>
      )}
      <button className="text-button intake-correction-toggle" type="button" onClick={() => {
        setCorrectionDraft(prev => prev ? null : { text: metadata.fullText ?? '', revision: metadata.revision });
        setErr('correction', '');
      }}>{ex.status === 'corrected' ? '再更正文字' : '手动补充或更正文字'}</button>
      {correctionDraft !== null && (
        <form className="intake-correction" onSubmit={saveCorrection}>
          <label className="field">
            <textarea value={correctionDraft.text} disabled={busyAction === 'correction'} rows={8}
              onChange={e => setCorrectionDraft({ ...correctionDraft, text: e.target.value })}
              placeholder={ex.status === 'failed' ? '在这里写下或粘贴可用文字。' : '改成你认为准确的文字。'} />
          </label>
          {correctionDraft.revision !== metadata.revision ? (
            <div role="alert" className="field-help">
              原件已更新，草稿已保留。请对照最新原文和用途，修改草稿后再保存。
              <button type="button" className="text-button" disabled={isBusy} onClick={() => {
                setCorrectionDraft({ ...correctionDraft, revision: metadata.revision });
                setErr('correction', '');
              }}>已核对，继续编辑</button>
            </div>
          ) : <Err msg={actionErr.correction} />}
          <div className="dialog-actions">
            <button type="button" className="text-button" disabled={busyAction === 'correction'}
              onClick={() => setCorrectionDraft(null)}>取消</button>
            <button className="primary-button"
              disabled={isBusy || correctionDraft.revision !== metadata.revision || !correctionDraft.text.trim()}>
              {busyAction === 'correction' ? '保存中…' : '保存更正'}
            </button>
          </div>
        </form>
      )}
      {erase && <div className="intake-danger-zone"><EraseOriginal id={id} revision={metadata.revision} onConfirmed={erase} /></div>}
    </section>
  );
}
