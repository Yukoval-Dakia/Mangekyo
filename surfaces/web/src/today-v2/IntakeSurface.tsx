import { memo, useCallback, useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import { api, ApiError, remember, remembered, requestId, submissionId } from '../api';
import { bindDeletionWatermark, latestKey, synchronizeDeletion, verifyGenerationReceipt } from '../deletion-watermark';
import { Icon } from '../icons';
import type { IntakeMetadata } from '../intake';
import { purposeChoices, purposePresets, readStoredPurpose, type IntakePurpose, type TemporaryIntakeReceipt } from '../intake-purpose';
import { enqueue } from '../offline-queue';
import { safeParseJson } from '../shared/safe-values';
import { Banner, Button, Chip, ConnectedGroup, Disclosure, EmptyState, isImeComposing, LoadingIndicator, SegmentedItem, SegmentedList, SurfaceCard } from '../ui';
import { materialPath, type Material, type Workspace } from '../workspace';
import { formatFeedTime, formatFileSize, handleSpaNavigation, isTechnicalIdentifier, MediaPlaceholder } from './shared';
import './today-v2.css';

export type IntakeStatus = 'organizing' | 'indexed' | 'needs-confirm' | 'saved';
export type { IntakePurpose } from '../intake-purpose';

export type IntakeFeedEntry = {
  id: string; title: string; mediaType?: string; thumbnailUrl?: string; pageCount?: number;
  status: IntakeStatus; savedAt?: string; preview?: string; href?: string; sizeBytes?: number;
  purpose?: IntakePurpose; revision?: number; canRetryVision?: boolean; questionCount?: number;
};

export type IntakeSurfaceProps = {
  onNavigate?: (href: string) => void; onMaterialSaved?: () => void; feed?: readonly IntakeFeedEntry[];
  defaultPurpose?: IntakePurpose; onPurposeChange?: (purpose: IntakePurpose) => void; maxHistory?: number;
};

const INTAKE_LIMIT_BYTES = 25 * 1024 * 1024;
const INTAKE_MAX_PAGES = 6;
const INTAKE_MULTI_PAGE_TOTAL_BYTES = 60 * 1024 * 1024;
const MAX_ORGANIZING_POLL_ATTEMPTS = 60;
const ACCEPTED_FILE_TYPES = '.pdf,.png,.jpg,.jpeg,.webp,.heic,.heif,.avif,.tif,.tiff,.txt,.md,.markdown';
const VISION_OCR_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/heic', 'image/heif', 'image/avif', 'image/tiff', 'image/webp']);
const LINK_PATTERN = /^https?:\/\/\S+$/i;
const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|webp|heic|heif|avif|tiff?)$/i;
const PLAIN_MATERIAL_IDS_KEY = 'today-v2:plain-material-ids';

type PendingPage = { readonly id: string; readonly file: File; readonly previewUrl: string };
const isPhotoFile = (file: File) => file.type.startsWith('image/') || IMAGE_EXTENSION_PATTERN.test(file.name);

function statusFromMetadata(metadata: IntakeMetadata): IntakeStatus {
  if (metadata.purposePreset === 'save_only' || metadata.purposePreset === 'turn_only') return 'saved';
  const s = metadata.extraction?.status;
  if (s === 'pending') return 'organizing';
  if (s === 'partial' || s === 'failed') return 'needs-confirm';
  if (metadata.backgroundResearch === 'private') return 'saved';
  return s === 'ok' || s === 'corrected' ? 'indexed' : 'saved';
}

function entryFromMetadata(metadata: IntakeMetadata, fallback: { savedAt?: string | undefined; localPreviewUrl?: string | undefined } = {}): IntakeFeedEntry {
  const mediaType = metadata.original?.mediaType;
  const isImage = typeof mediaType === 'string' && mediaType.startsWith('image/');
  const previewText = typeof metadata.text === 'string' && metadata.text.trim().length > 0 && !isTechnicalIdentifier(metadata.text) ? metadata.text.trim() : undefined;
  const sizeBytes = metadata.original?.size;
  const thumbnailUrl = isImage ? fallback.localPreviewUrl ?? `/api/materials/${encodeURIComponent(metadata.id)}/original` : undefined;
  const purpose: IntakePurpose = metadata.purposePreset ?? (metadata.backgroundResearch === 'private' ? 'save_only' : 'learning');
  const questionCount = metadata.questionCards?.length ?? metadata.extraction?.drafts?.questions.length ?? 0;
  const pageCount = typeof metadata.pageCount === 'number' && metadata.pageCount > 1 ? metadata.pageCount : metadata.originals && metadata.originals.length > 1 ? metadata.originals.length : undefined;
  return {
    id: metadata.id, title: metadata.title || metadata.original?.name || '未命名材料', status: statusFromMetadata(metadata),
    href: materialPath(metadata.id), purpose, revision: metadata.revision, canRetryVision: metadata.canRetryVision === true, questionCount,
    ...(pageCount ? { pageCount } : {}), ...(mediaType ? { mediaType } : {}), ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(fallback.savedAt ? { savedAt: fallback.savedAt } : {}), ...(previewText ? { preview: previewText } : {}),
    ...(typeof sizeBytes === 'number' && sizeBytes > 0 ? { sizeBytes } : {}),
  };
}

function feedFromWorkspace(materials: readonly Material[]): IntakeFeedEntry[] {
  return materials.map((material) => {
    const trimmedTitle = material.title?.trim() || '未命名材料';
    const trimmedText = material.text?.trim() || '';
    const isLink = LINK_PATTERN.test(trimmedTitle) || LINK_PATTERN.test(trimmedText);
    const safePreview = trimmedText && trimmedText !== trimmedTitle && !isTechnicalIdentifier(trimmedText) ? trimmedText : undefined;
    return {
      id: material.id, title: trimmedTitle, mediaType: isLink ? 'text/uri-list' : 'text/plain',
      status: 'saved', purpose: 'save_only', href: materialPath(material.id), ...(safePreview ? { preview: safePreview } : {}),
    };
  });
}

function mediaKindLabel(mediaType: string | undefined, isLink: boolean): string {
  if (isLink) return '公开链接';
  if (!mediaType) return '材料';
  if (mediaType === 'application/pdf') return 'PDF';
  if (mediaType.startsWith('image/')) return '图片';
  if (mediaType === 'text/markdown') return 'Markdown';
  return mediaType.startsWith('text/') ? '文字' : '文件';
}

function renderStatusChip(status: IntakeStatus) {
  if (status === 'organizing') return <Chip tone="info">整理中</Chip>;
  if (status === 'indexed') return <Chip tone="sage">已入库</Chip>;
  if (status === 'needs-confirm') return <Chip tone="amber">需核对</Chip>;
  return <Chip>仅保存</Chip>;
}

const FeedRow = memo(function FeedRow({ entry, onNavigate, onRetryVision, retrying, retryError }: {
  entry: IntakeFeedEntry; onNavigate?: ((href: string) => void) | undefined;
  onRetryVision: (entry: IntakeFeedEntry) => void; retrying: boolean; retryError?: string | undefined;
}) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const isLink = entry.mediaType === 'text/uri-list' || LINK_PATTERN.test(entry.title.trim()) || (typeof entry.preview === 'string' && LINK_PATTERN.test(entry.preview.trim()));
  const thumbSrc = !thumbFailed && entry.thumbnailUrl ? entry.thumbnailUrl
    : !thumbFailed && entry.mediaType?.startsWith('image/') && entry.id.length > 0 ? `/api/materials/${encodeURIComponent(entry.id)}/original` : undefined;
  const baseHref = entry.href ?? materialPath(entry.id);
  const href = entry.questionCount && entry.questionCount > 0 ? `${baseHref}#intake-question-cards` : baseHref;
  const metaParts = [
    formatFeedTime(entry.savedAt), mediaKindLabel(entry.mediaType, isLink), formatFileSize(entry.sizeBytes),
    entry.pageCount ? `共 ${entry.pageCount} 页` : undefined, entry.questionCount && entry.questionCount > 0 ? `已识别 ${entry.questionCount} 题` : undefined,
  ].filter(Boolean);
  const cleanPreview = entry.preview && !isTechnicalIdentifier(entry.preview) ? entry.preview.slice(0, 100) : '';

  return (
    <SegmentedItem className="tv2-intake-row">
      <a className="tv2-intake-link" href={href} onClick={(e) => handleSpaNavigation(e, href, onNavigate)}>
        <span className={'tv2-thumb' + (thumbSrc ? ' tv2-thumb--photo' : '')} aria-hidden="true">
          {thumbSrc ? <img src={thumbSrc} alt="" loading="lazy" decoding="async" width={52} height={52} onError={() => setThumbFailed(true)} />
            : <MediaPlaceholder {...(entry.mediaType ? { mediaType: entry.mediaType } : {})} isLink={isLink} />}
        </span>
        <span className="tv2-intake-copy">
          <strong>{entry.title}</strong>
          {metaParts.length > 0 && <small className="tv2-intake-meta">{metaParts.join(' · ')}</small>}
          {cleanPreview && <small className="tv2-intake-preview">{cleanPreview}</small>}
        </span>
        <span className="tv2-intake-end">
          {renderStatusChip(entry.status)}
          <span className="tv2-intake-chevron" aria-hidden="true"><Icon name="chevron" /></span>
        </span>
      </a>
      {entry.canRetryVision && (
        <div className="tv2-intake-extra">
          <Button variant="tonal" size="sm" loading={retrying} onClick={() => onRetryVision(entry)}>
            {retrying ? '正在重新识别…' : '重新用视觉模型识别'}
          </Button>
        </div>
      )}
      {retryError && <p className="tv2-error" role="alert">{retryError}</p>}
    </SegmentedItem>
  );
});

function readPlainMaterialIds(): Set<string> {
  const raw = safeParseJson<unknown>(remembered(PLAIN_MATERIAL_IDS_KEY));
  return Array.isArray(raw) ? new Set(raw.filter((i): i is string => typeof i === 'string')) : new Set();
}
function markPlainMaterialId(id: string) {
  const current = readPlainMaterialIds();
  if (!current.has(id)) remember(PLAIN_MATERIAL_IDS_KEY, JSON.stringify([id, ...current].slice(0, 120)));
}

async function fetchMaterialEntry(id: string, signal: AbortSignal, markPlainOn404 = false): Promise<IntakeFeedEntry | null> {
  try {
    const response = await fetch(`/api/materials/${encodeURIComponent(id)}`, { signal });
    if (response.status === 404 && markPlainOn404) { markPlainMaterialId(id); return null; }
    if (!response.ok) return null;
    const metadata = (await response.json()) as IntakeMetadata;
    return metadata?.id && metadata.original ? entryFromMetadata(metadata) : null;
  } catch { return null; }
}

function mergeEntriesById(base: readonly IntakeFeedEntry[], updates: readonly (IntakeFeedEntry | null)[], preserveExisting: boolean): IntakeFeedEntry[] {
  const byId = new Map<string, IntakeFeedEntry>();
  for (const item of updates) if (item) byId.set(item.id, item);
  if (byId.size === 0) return [...base];
  return base.map((item) => { const e = byId.get(item.id); return !e ? item : preserveExisting ? { ...item, ...e } : e; });
}

export function IntakeSurface({ onNavigate, onMaterialSaved, feed, defaultPurpose, onPurposeChange, maxHistory = 20 }: IntakeSurfaceProps) {
  const [text, setText] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [purposeOverride, setPurposeOverride] = useState<IntakePurpose | null>(null);
  const [materials, setMaterials] = useState<IntakeFeedEntry[] | null>(feed ? feed.slice(0, maxHistory) : null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryErrors, setRetryErrors] = useState<Readonly<Record<string, string>>>({});
  const [pendingPages, setPendingPages] = useState<readonly PendingPage[]>([]);
  const [temporaryText, setTemporaryText] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const temporaryRequest = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);
  const pendingPagesRef = useRef<readonly PendingPage[]>([]);
  pendingPagesRef.current = pendingPages;

  const savedPurpose = defaultPurpose ?? readStoredPurpose();
  const purpose = purposeOverride ?? savedPurpose;

  useEffect(() => () => {
    temporaryRequest.current?.abort();
    for (const page of pendingPagesRef.current) URL.revokeObjectURL(page.previewUrl);
  }, []);

  useEffect(() => {
    if (feed) return;
    const refresh = () => setReloadTick((c) => c + 1);
    const onStorage = (e: StorageEvent) => { if (e.key === latestKey) refresh(); };
    window.addEventListener(latestKey, refresh); window.addEventListener('storage', onStorage);
    return () => { window.removeEventListener(latestKey, refresh); window.removeEventListener('storage', onStorage); };
  }, [feed]);

  useEffect(() => {
    if (feed) { setMaterials(feed.slice(0, maxHistory)); return; }
    const controller = new AbortController();
    void api<Workspace>('/workspace', { signal: controller.signal })
      .then(async (workspace) => {
        if (controller.signal.aborted) return;
        const displayEntries = feedFromWorkspace(workspace?.materials ?? []).slice(0, maxHistory);
        setMaterials(displayEntries);
        const plainIds = readPlainMaterialIds();
        const rawById = new Map((workspace?.materials ?? []).map((i) => [i.id, i]));
        const candidates = displayEntries.slice(0, 12).filter((entry) => {
          if (entry.mediaType === 'text/uri-list' || plainIds.has(entry.id)) return false;
          const raw = rawById.get(entry.id), t = raw?.title?.trim() ?? '', x = raw?.text?.trim() ?? '';
          return !(t.length > 0 && t === x && !/\.[a-z0-9]{2,5}$/i.test(t));
        });
        if (candidates.length === 0) return;
        const enriched = await Promise.all(candidates.map((e) => fetchMaterialEntry(e.id, controller.signal, true)));
        if (!controller.signal.aborted) setMaterials((cur) => mergeEntriesById(cur ?? displayEntries, enriched, true));
      })
      .catch(() => { if (!controller.signal.aborted) setMaterials([]); });
    return () => controller.abort();
  }, [feed, maxHistory, reloadTick]);

  const organizingIdsKey = !feed && materials ? materials.filter((e) => e.status === 'organizing').map((e) => e.id).join(',') : '';
  useEffect(() => {
    if (!organizingIdsKey) return;
    const ids = organizingIdsKey.split(',').filter(Boolean);
    const controller = new AbortController();
    let attempts = 0;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      if (++attempts > MAX_ORGANIZING_POLL_ATTEMPTS) { window.clearInterval(timer); return; }
      void Promise.all(ids.map((id) => fetchMaterialEntry(id, controller.signal))).then((updated) => {
        if (!controller.signal.aborted) setMaterials((cur) => (cur ? mergeEntriesById(cur, updated, false) : cur));
      });
    }, 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [organizingIdsKey]);

  function updatePurpose(next: IntakePurpose) {
    if (next === purpose) return;
    setPurposeOverride(next === savedPurpose ? null : next);
    onPurposeChange?.(next); setNotice(''); setTemporaryText(null);
  }

  async function postIntakeForm(request: string, extraction: 'local' | 'vision_llm', attachFiles: (form: FormData) => void): Promise<IntakeFeedEntry | null> {
    const controller = purpose === 'ephemeral_24h' ? new AbortController() : undefined;
    temporaryRequest.current = controller ?? null;
    const watermark = bindDeletionWatermark(request);
    await synchronizeDeletion();
    const form = new FormData();
    form.set('extraction', extraction); form.set('purposePreset', purpose);
    form.set('requestId', request); form.set('deletionWatermark', watermark); form.set('title', '');
    attachFiles(form);
    const response = await fetch('/api/intake', { method: 'POST', body: form, ...(controller ? { signal: controller.signal } : {}) });
    verifyGenerationReceipt(response, watermark);
    if (!response.ok) {
      const failure = await response.json().catch(() => null);
      if (response.status === 410 || failure?.code === 'deletion_watermark_stale') throw new ApiError(response.status, '删除状态已变化，请重新选择文件再交入。', failure?.code);
      throw new ApiError(response.status, typeof failure?.error === 'string' ? failure.error : '交入未确认，请再试一次。', typeof failure?.code === 'string' ? failure.code : undefined);
    }
    const metadata = (await response.json()) as IntakeMetadata | TemporaryIntakeReceipt;
    if (metadata.purposePreset === 'ephemeral_24h') {
      if (!metadata.shredded) throw new Error('临时销毁尚未确认。');
      setPurposeOverride(null); setTemporaryText(metadata.text); setNotice('临时原件已销毁。');
      return null;
    }
    if (!metadata.id) throw new Error('交入回执不完整。');
    setPurposeOverride(null);
    const nextEntry = entryFromMetadata(metadata, { savedAt: '刚刚' });
    setMaterials((cur) => [nextEntry, ...(cur ?? []).filter((item) => item.id !== nextEntry.id)].slice(0, maxHistory));
    onMaterialSaved?.();
    return nextEntry;
  }

  async function submitFile(file: File) {
    if (busy) return;
    if (file.size === 0) return setError('这个文件是空的，请换一份。');
    if (file.size > INTAKE_LIMIT_BYTES) return setError('文件超过 25 MB，请换一份。');
    setBusy(true); setError(''); setNotice(''); setTemporaryText(null);
    const request = submissionId();
    try {
      if (!navigator.onLine) {
        if (purpose !== 'save_only') throw new Error('当前用途需要联网，请连接后重新交入。');
        await enqueue({ kind: 'file', id: request, title: '', file });
        setPurposeOverride(null); setNotice(`「${file.name}」已离线排队，连网后按仅保存交入。`);
        return;
      }
      const structured = VISION_OCR_MEDIA_TYPES.has(file.type) || file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
      const nextEntry = await postIntakeForm(request, purpose === 'learning' && structured ? 'vision_llm' : 'local', (f) => f.set('file', file));
      if (!nextEntry) return;
      const suffix = nextEntry.status === 'organizing' ? '正在后台整理中。' : nextEntry.status === 'saved' ? '已收进私人目录。' : '已收进材料库。';
      setNotice(`「${nextEntry.title}」已交入，${suffix}`);
    } catch (failure) { setError(failure instanceof Error && failure.message ? failure.message : '交入结果尚未确认，请核对下方历史或重试。'); }
    finally { setBusy(false); }
  }

  async function submitText() {
    const trimmed = text.trim();
    if (busy || !trimmed) return;
    if (trimmed.length > 4000) return setError('一句话材料最多 4000 字，请精简或改用文件交入。');
    setBusy(true); setError(''); setNotice(''); setTemporaryText(null);
    const title = LINK_PATTERN.test(trimmed) ? trimmed.slice(0, 240) : trimmed.slice(0, 60);
    const request = submissionId();
    try {
      const original = new File([trimmed], '交入文本.txt', { type: 'text/plain' });
      if (!navigator.onLine) {
        if (purpose !== 'save_only') throw new Error('当前用途需要联网，请连接后重新交入。');
        await enqueue({ kind: 'file', id: request, title, file: original });
        setPurposeOverride(null); setText(''); setNotice('已离线排队，连网后按仅保存交入。');
        return;
      }
      const entry = await postIntakeForm(request, 'local', (f) => { f.set('title', title); f.set('file', original); });
      setText('');
      if (entry) setNotice(`「${entry.title}」已按所选用途交入。`);
    } catch (failure) { setError(failure instanceof Error && failure.message ? failure.message : '没有记下，文字还在，请再试一次。'); }
    finally { setBusy(false); }
  }

  const retryVision = useCallback(async (entry: IntakeFeedEntry) => {
    setRetryingId((cur) => (cur !== null ? cur : entry.id));
    setRetryErrors((cur) => ({ ...cur, [entry.id]: '' }));
    try {
      const revision = entry.revision ?? (await api<IntakeMetadata>(`/materials/${encodeURIComponent(entry.id)}`)).revision;
      const metadata = await api<IntakeMetadata>(`/materials/${encodeURIComponent(entry.id)}/retry-vision`, { method: 'POST', body: { requestId: requestId(), expectedRev: revision } });
      const updated = entryFromMetadata(metadata, { savedAt: entry.savedAt, localPreviewUrl: entry.thumbnailUrl });
      setMaterials((cur) => cur?.map((i) => (i.id === entry.id ? { ...i, ...updated } : i)) ?? cur);
      setNotice(`「${updated.title}」已重新进入视觉识别队列。`);
    } catch (failure) {
      const message = failure instanceof ApiError && failure.status === 409 ? '这份材料已更新或当前状态不能重识别，正在回到最新状态。' : '视觉重识别暂时没有排队，请稍后重试。';
      setRetryErrors((cur) => ({ ...cur, [entry.id]: message }));
      if (failure instanceof ApiError && failure.status === 409) {
        try {
          const metadata = await api<IntakeMetadata>(`/materials/${encodeURIComponent(entry.id)}`);
          const updated = entryFromMetadata(metadata, { savedAt: entry.savedAt, localPreviewUrl: entry.thumbnailUrl });
          setMaterials((cur) => cur?.map((i) => (i.id === entry.id ? { ...i, ...updated } : i)) ?? cur);
        } catch { /* keep inline message */ }
      }
    } finally { setRetryingId(null); }
  }, []);

  function addPendingPages(files: readonly File[]) {
    setError(''); setNotice('');
    const images = files.filter(isPhotoFile);
    const usable = images.filter((i) => i.size > 0 && i.size <= INTAKE_LIMIT_BYTES);
    const space = INTAKE_MAX_PAGES - pendingPagesRef.current.length;
    if (files.length > images.length) setError(`已忽略 ${files.length - images.length} 份非图片文件；多页合并仅支持照片，PDF 或文本请单独交入。`);
    else if (usable.length < images.length) setError('单张照片需在 25 MB 以内，已先收下合规的照片。');
    if (usable.length === 0) return;
    if (space <= 0) return setError(`一份试卷最多合并 ${INTAKE_MAX_PAGES} 页照片。`);
    if (usable.length > space) setError(`最多再补 ${space} 页，已先收前 ${space} 张；其余照片请另开一份。`);
    const nextPages = usable.slice(0, space).map((file) => ({ id: `${file.name}-${file.lastModified}-${Math.random().toString(36).slice(2, 7)}`, file, previewUrl: URL.createObjectURL(file) }));
    setPendingPages((cur) => [...cur, ...nextPages]);
  }

  function movePendingPage(index: number, offset: -1 | 1) {
    setPendingPages((cur) => {
      const target = index + offset;
      if (index < 0 || target < 0 || index >= cur.length || target >= cur.length) return cur;
      const next = cur.slice(); const [item] = next.splice(index, 1); next.splice(target, 0, item!);
      return next;
    });
  }
  function removePendingPage(index: number) {
    const target = pendingPagesRef.current[index];
    if (target) URL.revokeObjectURL(target.previewUrl);
    setPendingPages((cur) => cur.filter((_, pos) => pos !== index));
  }
  function clearPendingPages() {
    for (const page of pendingPagesRef.current) URL.revokeObjectURL(page.previewUrl);
    setPendingPages([]);
  }

  async function submitPendingPages() {
    if (busy || pendingPages.length === 0) return;
    const files = pendingPages.map((i) => i.file);
    if (files.some((i) => !isPhotoFile(i))) return setError('多页合并仅支持照片。');
    if (files.length > INTAKE_MAX_PAGES) return setError(`一份试卷最多合并 ${INTAKE_MAX_PAGES} 页照片。`);
    if (files.reduce((s, i) => s + i.size, 0) > INTAKE_MULTI_PAGE_TOTAL_BYTES) return setError('多页合并总大小超过 60 MB，请先压缩或分批交入。');
    setBusy(true); setError(''); setNotice(''); setTemporaryText(null);
    try {
      if (!navigator.onLine) return setError('多页合并需要联网，请在连接后重试。');
      const nextEntry = await postIntakeForm(submissionId(), purpose === 'learning' ? 'vision_llm' : 'local', (f) => { for (const file of files) f.append('files', file); });
      clearPendingPages();
      if (!nextEntry) return;
      setNotice(nextEntry.status === 'organizing' ? `「${nextEntry.title}」共 ${files.length} 页已交入，正在后台逐页识别。` : `「${nextEntry.title}」共 ${files.length} 页已收进材料库。`);
    } catch (failure) { setError(failure instanceof Error && failure.message ? failure.message : '交入结果尚未确认，请核对下方历史或重试。'); }
    finally { setBusy(false); }
  }

  function handleDroppedFiles(files: readonly File[]) {
    if (files.length === 0) return;
    const images = files.filter(isPhotoFile);
    if (images.length === 0 && files.length === 1) return void submitFile(files[0]!);
    if (images.length > 0) return addPendingPages(files);
    setError('一次多份材料时，仅照片可合并为一卷；PDF 或文本请单独交入。');
  }

  const trimmedText = text.trim();
  const hasText = trimmedText.length > 0;

  return (
    <section className="tv2" aria-label="交入">
      <header className="tv2-bar">
        <div className="tv2-bar-title">
          <h1>交入</h1>
          <span className="tv2-muted">不用选学科，拍卷、PDF、链接或一句话直接放进来</span>
        </div>
      </header>

      <SurfaceCard
        as="div" tone="lowest" className={'tv2-drop' + (dragOver ? ' tv2-drop--over' : '')}
        onDragEnter={(e: DragEvent<HTMLElement>) => { e.preventDefault(); dragDepthRef.current += 1; setDragOver(true); }}
        onDragOver={(e: DragEvent<HTMLElement>) => e.preventDefault()}
        onDragLeave={(e: DragEvent<HTMLElement>) => { e.preventDefault(); dragDepthRef.current = Math.max(0, dragDepthRef.current - 1); if (dragDepthRef.current === 0) setDragOver(false); }}
        onDrop={(e: DragEvent<HTMLElement>) => { e.preventDefault(); dragDepthRef.current = 0; setDragOver(false); handleDroppedFiles(Array.from(e.dataTransfer?.files ?? [])); }}
        aria-label="交入投递区"
      >
        <textarea
          value={text} disabled={busy} rows={3} aria-label="交入内容"
          placeholder="拍卷选图、传 PDF、粘贴公开链接或随手写一句话 — 支持拖拽文件与 ⌘V 粘贴截图"
          onChange={(e) => { setText(e.target.value); setError(''); }}
          onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => { const f = Array.from(e.clipboardData?.files ?? []); if (f.length > 0) { e.preventDefault(); handleDroppedFiles(f); } }}
          onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => { if (!isImeComposing(e) && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && text.trim()) { e.preventDefault(); void submitText(); } }}
        />

        <div className="tv2-drop-foot">
          <input ref={fileInputRef} type="file" accept={ACCEPTED_FILE_TYPES} multiple hidden onChange={(e: ChangeEvent<HTMLInputElement>) => { const f = Array.from(e.target.files ?? []); e.target.value = ''; handleDroppedFiles(f); }} />
          <Button variant={hasText ? 'tonal' : 'filled'} icon={<Icon name="plus" />} disabled={busy} onClick={() => fileInputRef.current?.click()}>拍卷 / 选图 / 传 PDF</Button>
          {hasText && <Button variant="filled" loading={busy} onClick={() => void submitText()}>{busy ? '正在保存…' : LINK_PATTERN.test(trimmedText) ? '保存链接' : '记下这句话'}</Button>}
          <span className="tv2-drop-formats">照片、PDF、链接或文字 · 单份 ≤ 25 MB</span>
        </div>

        {pendingPages.length > 0 && (
          <div className="tv2-pages" aria-label="多页试卷待交入队列">
            <div className="tv2-pages-head">
              <strong>{pendingPages.length === 1 ? '已选 1 张照片' : `多页试卷 · 共 ${pendingPages.length} 页`}</strong>
              <span className="tv2-muted">可继续加页或调整页序，最多 {INTAKE_MAX_PAGES} 页</span>
            </div>
            <ul className="tv2-pages-list">
              {pendingPages.map((item, index) => (
                <li key={item.id} className="tv2-pages-item">
                  <span className="tv2-pages-thumb" aria-hidden="true"><img src={item.previewUrl} alt="" decoding="async" /></span>
                  <span className="tv2-pages-copy">
                    <strong>P{index + 1} · {item.file.name}</strong>
                    <small className="tv2-muted">{formatFileSize(item.file.size) ?? `${item.file.size} B`}</small>
                  </span>
                  <span className="tv2-pages-tools">
                    <button type="button" disabled={busy || index === 0} aria-label={`上移第 ${index + 1} 页`} onClick={() => movePendingPage(index, -1)}>↑</button>
                    <button type="button" disabled={busy || index === pendingPages.length - 1} aria-label={`下移第 ${index + 1} 页`} onClick={() => movePendingPage(index, 1)}>↓</button>
                    <button type="button" disabled={busy} aria-label={`移除第 ${index + 1} 页`} onClick={() => removePendingPage(index)}>×</button>
                  </span>
                </li>
              ))}
            </ul>
            <div className="tv2-pages-foot">
              {pendingPages.length < INTAKE_MAX_PAGES && <Button variant="tonal" size="sm" disabled={busy} onClick={() => fileInputRef.current?.click()}>+ 继续加页（{pendingPages.length}/{INTAKE_MAX_PAGES}）</Button>}
              <Button variant="filled" loading={busy} onClick={() => void submitPendingPages()}>
                {busy ? '正在交入…' : pendingPages.length === 1 ? '交入这张照片' : `合并交入这 ${pendingPages.length} 页试卷`}
              </Button>
              <Button variant="text" size="sm" disabled={busy} onClick={clearPendingPages}>清空</Button>
            </div>
          </div>
        )}

        <Disclosure variant="card" summary={<span className="tv2-purpose-summary"><Icon name="lock" /><span>本次用途：<strong>{purposePresets[purpose].label}</strong></span></span>}>
          <div className="tv2-purpose-body">
            <ConnectedGroup size="sm" options={purposeChoices.map((c) => ({ value: c, label: purposePresets[c].label }))} value={purpose} onChange={(n) => !busy && updatePurpose(n)} ariaLabel="切换本次用途" />
            <p className="tv2-muted">{purposePresets[purpose].privacy}</p>
          </div>
        </Disclosure>

        {busy && purpose === 'ephemeral_24h' && <Button variant="outlined" size="sm" onClick={() => temporaryRequest.current?.abort()}>取消临时交入</Button>}
        {error && <Banner tone="danger">{error}</Banner>}
        {notice && <Banner tone="sage">{notice}</Banner>}
        {temporaryText !== null && (
          <Disclosure defaultOpen variant="card" summary="本次临时识别结果">
            <p style={{ whiteSpace: 'pre-wrap' }}>{temporaryText || '本机没有识别出文字。'}</p>
            <Button variant="text" size="sm" onClick={() => setTemporaryText(null)}>清除屏幕上的结果</Button>
          </Disclosure>
        )}
      </SurfaceCard>

      <section className="tv2-section" aria-label="交入历史">
        <div className="tv2-section-head">
          <h2>最近交入</h2>
          {materials !== null && materials.length > 0 && <span className="tv2-muted">{materials.length} 份</span>}
        </div>
        {materials === null ? <LoadingIndicator label="正在读取交入历史…" />
          : materials.length === 0 ? <EmptyState compact title="还没有交入记录" description="第一份照片、PDF、链接或一句话放进来后会出现在这里。" />
            : (
              <SegmentedList ariaLabel="最近交入列表">
                {materials.map((entry) => (
                  <FeedRow key={entry.id} entry={entry} onNavigate={onNavigate} onRetryVision={(item) => void retryVision(item)} retrying={retryingId === entry.id} retryError={retryErrors[entry.id] || undefined} />
                ))}
              </SegmentedList>
            )}
      </section>
    </section>
  );
}

export default IntakeSurface;
