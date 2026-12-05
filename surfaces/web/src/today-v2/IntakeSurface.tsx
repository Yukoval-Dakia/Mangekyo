import { memo, useCallback, useEffect, useState, lazy, Suspense } from 'react';
import { api, ApiError, remember, remembered, requestId } from '../api';
import { latestKey } from '../deletion-watermark';
import { Icon } from '../icons';
import type { IntakeMetadata } from '../intake';
import type { IntakePurpose } from '../intake-purpose';
import { safeParseJson } from '../shared/safe-values';
import {
  Banner, Button, CalmEmptyCard, Chip, DurableJobProgressBar, LoadingIndicator,
  SegmentedItem, SegmentedList, SurfaceCard, type UnifiedCaptureResult,
} from '../ui';

// 与 AppShell 共享同一个 Vite 懒加载 chunk，避免静态引入把交入表单打进主包。
const UnifiedCaptureSheet = lazy(() => import('../ui/UnifiedCaptureSheet').then(m => ({ default: m.UnifiedCaptureSheet })));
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

const MAX_ORGANIZING_POLL_ATTEMPTS = 60;
const LINK_PATTERN = /^https?:\/\/\S+$/i;
const PLAIN_MATERIAL_IDS_KEY = 'today-v2:plain-material-ids';

function statusFromMetadata(metadata: IntakeMetadata): IntakeStatus {
  if (metadata.purposePreset === 'save_only' || metadata.purposePreset === 'turn_only') return 'saved';
  const s = metadata.extraction?.status;
  if (s === 'pending') return 'organizing';
  if (s === 'partial' || s === 'failed') return 'needs-confirm';
  if (metadata.backgroundResearch === 'private') return 'saved';
  return s === 'ok' || s === 'corrected' ? 'indexed' : 'saved';
}

function entryFromMetadata(
  metadata: IntakeMetadata,
  fallback: { savedAt?: string | undefined; localPreviewUrl?: string | undefined } = {},
): IntakeFeedEntry {
  const mediaType = metadata.original?.mediaType;
  const isImage = typeof mediaType === 'string' && mediaType.startsWith('image/');
  const previewText = typeof metadata.text === 'string' && metadata.text.trim().length > 0 && !isTechnicalIdentifier(metadata.text)
    ? metadata.text.trim()
    : undefined;
  const sizeBytes = metadata.original?.size;
  const thumbnailUrl = isImage ? fallback.localPreviewUrl ?? `/api/materials/${encodeURIComponent(metadata.id)}/original` : undefined;
  const purpose: IntakePurpose = metadata.purposePreset ?? (metadata.backgroundResearch === 'private' ? 'save_only' : 'learning');
  const questionCount = metadata.questionCards?.length ?? metadata.extraction?.drafts?.questions.length ?? 0;
  const pageCount = typeof metadata.pageCount === 'number' && metadata.pageCount > 1
    ? metadata.pageCount
    : metadata.originals && metadata.originals.length > 1
      ? metadata.originals.length
      : undefined;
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
  const isLink = entry.mediaType === 'text/uri-list' || LINK_PATTERN.test(entry.title.trim()) ||
    (typeof entry.preview === 'string' && LINK_PATTERN.test(entry.preview.trim()));
  const thumbSrc = !thumbFailed && entry.thumbnailUrl ? entry.thumbnailUrl
    : !thumbFailed && entry.mediaType?.startsWith('image/') && entry.id.length > 0 ? `/api/materials/${encodeURIComponent(entry.id)}/original` : undefined;
  const baseHref = entry.href ?? materialPath(entry.id);
  const href = entry.questionCount && entry.questionCount > 0 ? `${baseHref}#intake-question-cards` : baseHref;
  const metaParts = [
    formatFeedTime(entry.savedAt), mediaKindLabel(entry.mediaType, isLink), formatFileSize(entry.sizeBytes),
    entry.pageCount ? `共 ${entry.pageCount} 页` : undefined,
    entry.questionCount && entry.questionCount > 0 ? `已识别 ${entry.questionCount} 题` : undefined,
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
          {cleanPreview && <span className="tv2-intake-preview">{cleanPreview}</span>}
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
  return base.map((item) => {
    const e = byId.get(item.id);
    return !e ? item : preserveExisting ? { ...item, ...e } : e;
  });
}

export function IntakeSurface({ onNavigate, onMaterialSaved, feed, defaultPurpose, onPurposeChange, maxHistory = 20 }: IntakeSurfaceProps) {
  const [reloadTick, setReloadTick] = useState(0);
  const [materials, setMaterials] = useState<IntakeFeedEntry[] | null>(feed ? feed.slice(0, maxHistory) : null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryErrors, setRetryErrors] = useState<Readonly<Record<string, string>>>({});
  const [retryNotice, setRetryNotice] = useState('');

  useEffect(() => {
    if (feed) return;
    const refresh = () => setReloadTick((c) => c + 1);
    const onStorage = (e: StorageEvent) => { if (e.key === latestKey) refresh(); };
    window.addEventListener(latestKey, refresh);
    window.addEventListener('storage', onStorage);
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
          const raw = rawById.get(entry.id);
          const t = raw?.title?.trim() ?? '';
          const x = raw?.text?.trim() ?? '';
          return !(t.length > 0 && t === x && !/\.[a-z0-9]{2,5}$/i.test(t));
        });
        if (candidates.length === 0) return;
        const enriched = await Promise.all(candidates.map((e) => fetchMaterialEntry(e.id, controller.signal, true)));
        if (!controller.signal.aborted) setMaterials((cur) => mergeEntriesById(cur ?? displayEntries, enriched, true));
      })
      .catch(() => { if (!controller.signal.aborted) setMaterials([]); });
    return () => controller.abort();
  }, [feed, maxHistory, reloadTick]);

  const organizingEntries = !feed && materials ? materials.filter((e) => e.status === 'organizing') : [];
  const organizingIdsKey = organizingEntries.map((e) => e.id).join(',');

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

  const handleCaptured = useCallback((result: UnifiedCaptureResult) => {
    setRetryNotice('');
    if (result.metadata) {
      const nextEntry = entryFromMetadata(result.metadata, { savedAt: '刚刚' });
      setMaterials((cur) => [nextEntry, ...(cur ?? []).filter((item) => item.id !== nextEntry.id)].slice(0, maxHistory));
    } else if (!result.temporary && !result.offlineQueued) {
      setReloadTick((c) => c + 1);
    }
    onMaterialSaved?.();
  }, [maxHistory, onMaterialSaved]);

  const retryVision = useCallback(async (entry: IntakeFeedEntry) => {
    setRetryingId((cur) => (cur !== null ? cur : entry.id));
    setRetryErrors((cur) => ({ ...cur, [entry.id]: '' }));
    try {
      const revision = entry.revision ?? (await api<IntakeMetadata>(`/materials/${encodeURIComponent(entry.id)}`)).revision;
      const metadata = await api<IntakeMetadata>(`/materials/${encodeURIComponent(entry.id)}/retry-vision`, {
        method: 'POST', body: { requestId: requestId(), expectedRev: revision },
      });
      const updated = entryFromMetadata(metadata, { savedAt: entry.savedAt, localPreviewUrl: entry.thumbnailUrl });
      setMaterials((cur) => cur?.map((i) => (i.id === entry.id ? { ...i, ...updated } : i)) ?? cur);
      setRetryNotice(`「${updated.title}」已重新进入视觉识别队列。`);
    } catch (failure) {
      const message = failure instanceof ApiError && failure.status === 409
        ? '这份材料已更新或当前状态不能重识别，正在回到最新状态。'
        : '视觉重识别暂时没有排队，请稍后重试。';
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

  return (
    <section className="tv2" aria-label="交入">
      <header className="tv2-bar">
        <div className="tv2-bar-title">
          <h1>交入</h1>
          <span className="tv2-muted">不用选学科，课后 60 秒口述、拍卷、PDF 或封存考卷直接放进来</span>
        </div>
      </header>
      <SurfaceCard as="div" tone="lowest" className="tv2-intake-sheet-host" aria-label="交入投递区">
        <Suspense fallback={<LoadingIndicator label="正在打开交入表单…" />}>
          <UnifiedCaptureSheet
            embedded draftKey="draft:intake:text" onSaved={handleCaptured}
            {...(defaultPurpose ? { defaultPurpose } : {})}
            {...(onPurposeChange ? { onPurposeChange } : {})}
            {...(onNavigate ? { onNavigate } : {})}
          />
        </Suspense>
      </SurfaceCard>
      {organizingEntries.length > 0 && (
        <DurableJobProgressBar
          job={{ status: 'running', stage: 'writing', error: null }}
          stageLabels={{ writing: `后台正在整理 ${organizingEntries.length} 份材料与试卷…` }}
          backgroundHint="可以切回「今天」或关闭页面，识别完成后会自动更新状态"
        />
      )}
      {retryNotice && <Banner tone="sage">{retryNotice}</Banner>}
      <section className="tv2-section" aria-label="交入历史">
        <div className="tv2-section-head">
          <h2>最近交入</h2>
          {materials !== null && materials.length > 0 && <span className="tv2-muted">{materials.length} 份</span>}
        </div>
        {materials === null ? <LoadingIndicator label="正在读取交入历史…" />
          : materials.length === 0 ? <CalmEmptyCard compact title="还没有交入记录" description="课后 60 秒语音、黑板照片、PDF、链接或考后封存盒放进来后会出现在这里。" />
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
