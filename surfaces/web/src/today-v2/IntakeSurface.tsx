import { useEffect, useState, lazy, Suspense, useSyncExternalStore } from 'react';
import { api } from '../api';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { Icon } from '../icons';
import type { IntakeMetadata } from '../intake';
import {
  Banner, Button, CalmEmptyCard, Chip, DurableJobProgressBar, LoadingIndicator,
  SegmentedItem, SegmentedList, SurfaceCard, type UnifiedCaptureResult,
} from '../ui';

// 与 AppShell 共享同一个 Vite 懒加载 chunk，避免静态引入把交入表单打进主包。
const UnifiedCaptureSheet = lazy(() => import('../ui/UnifiedCaptureSheet').then(m => ({ default: m.UnifiedCaptureSheet })));
import { materialPath, type Resource, type Workspace } from '../workspace';
import { formatFeedTime, formatFileSize, handleSpaNavigation, isTechnicalIdentifier, MediaPlaceholder } from './shared';
import './today-v2.css';

export type IntakeStatus = 'organizing' | 'indexed' | 'needs-confirm' | 'saved';
export type { IntakePurpose } from '../intake-purpose';

export type IntakeSurfaceProps = { onNavigate: (href: string) => void; library: Resource<Workspace> };
type IntakeFeedEntry = { id: string; title: string; preview?: string | undefined; savedAt?: string | undefined;
  mediaType?: string | undefined; status?: IntakeStatus | undefined; questionCount?: number | undefined;
  sizeBytes?: number | undefined; pageCount?: number | null | undefined; purpose?: string | undefined;
  canRetryVision?: boolean | undefined;
};

function statusFromMetadata(metadata: IntakeMetadata): IntakeStatus {
  if (metadata.purposePreset === 'save_only' || metadata.purposePreset === 'turn_only') return 'saved';
  const s = metadata.extraction?.status;
  if (s === 'pending') return 'organizing';
  if (s === 'partial' || s === 'failed') return 'needs-confirm';
  if (metadata.backgroundResearch === 'private') return 'saved';
  return s === 'ok' || s === 'corrected' ? 'indexed' : 'saved';
}

const purposeLabels = { save_only: '仅保存', learning: '学习使用', turn_only: '仅本轮' } as const;

function mediaKindLabel(mediaType: string | undefined) {
  if (!mediaType) return undefined;
  if (mediaType === 'text/uri-list') return '公开链接';
  if (mediaType === 'application/pdf') return 'PDF';
  if (mediaType.startsWith('image/')) return '图片';
  return mediaType === 'text/markdown' ? 'Markdown' : mediaType.startsWith('text/') ? '文字' : '文件';
}

function renderStatusChip(status: IntakeStatus) {
  if (status === 'organizing') return <Chip tone="info">整理中</Chip>;
  if (status === 'indexed') return <Chip tone="sage">已入库</Chip>;
  if (status === 'needs-confirm') return <Chip tone="amber">需核对</Chip>;
  return <Chip>已保存</Chip>;
}

function FeedRow({ entry, onNavigate }: { entry: IntakeFeedEntry; onNavigate: IntakeSurfaceProps['onNavigate'] }) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const thumbSrc = !thumbFailed && entry.mediaType?.startsWith('image/')
    ? `/api/materials/${encodeURIComponent(entry.id)}/original` : undefined;
  const baseHref = materialPath(entry.id);
  const href = entry.questionCount ? `${baseHref}#intake-question-cards` : baseHref;
  const metaParts = [
    formatFeedTime(entry.savedAt), mediaKindLabel(entry.mediaType), formatFileSize(entry.sizeBytes), entry.purpose,
    entry.pageCount && entry.pageCount > 1 ? `共 ${entry.pageCount} 页` : undefined,
    entry.questionCount ? `已识别 ${entry.questionCount} 题` : undefined,
  ].filter(Boolean);
  const cleanPreview = entry.preview && !isTechnicalIdentifier(entry.preview) ? entry.preview.slice(0, 100) : '';

  return (
    <SegmentedItem className="tv2-intake-row">
      <a className="tv2-intake-link" href={href} onClick={(e) => handleSpaNavigation(e, href, onNavigate)}>
        <span className={'tv2-thumb' + (thumbSrc ? ' tv2-thumb--photo' : '')} aria-hidden="true">
          {thumbSrc ? <img src={thumbSrc} alt="" loading="lazy" decoding="async" width={52} height={52} onError={() => setThumbFailed(true)} />
            : <MediaPlaceholder {...(entry.mediaType ? { mediaType: entry.mediaType } : {})} isLink={entry.mediaType === 'text/uri-list'} />}
        </span>
        <span className="tv2-intake-copy">
          <strong>{entry.title}</strong>
          {metaParts.length > 0 && <small className="tv2-intake-meta">{metaParts.join(' · ')}</small>}
          {cleanPreview && <span className="tv2-intake-preview">{cleanPreview}</span>}
        </span>
        <span className="tv2-intake-end">
          {entry.status && renderStatusChip(entry.status)}
          <span className="tv2-intake-chevron" aria-hidden="true"><Icon name="chevron" /></span>
        </span>
      </a>
      {entry.canRetryVision && (
        <div className="tv2-intake-extra">
          <Button variant="tonal" size="sm" href={baseHref} onNavigate={onNavigate}>查看原件并重试识别</Button>
        </div>
      )}
    </SegmentedItem>
  );
}

export function IntakeSurface({ onNavigate, library }: IntakeSurfaceProps) {
  const generation = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark);
  const [capture, setCapture] = useState<{ generation: string; metadata: IntakeMetadata }>();
  const receipt = capture?.generation === generation ? capture.metadata : undefined;
  const organizingId = receipt && statusFromMetadata(receipt) === 'organizing' ? receipt.id : undefined;
  useEffect(() => {
    if (!organizingId) return;
    const path = `/materials/${encodeURIComponent(organizingId)}`;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll(attempts: number) {
      if (!document.hidden) {
        const next = await api<IntakeMetadata>(path, {
          signal: controller.signal, cache: 'no-store',
        }).catch(() => null);
        if (controller.signal.aborted || observedDeletionWatermark() !== generation) return;
        if (next && next.id === organizingId) {
          setCapture({ generation, metadata: next });
          if (statusFromMetadata(next) !== 'organizing') return;
        }
      }
      if (attempts > 1) timer = setTimeout(() => void poll(attempts - 1), 5000);
    }
    timer = setTimeout(() => void poll(60), 5000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [generation, organizingId]);

  const materials: IntakeFeedEntry[] = (library.data?.materials ?? []).slice(0, 20).map(material => ({
    id: material.id, title: material.title, savedAt: material.savedAt,
    preview: material.text === material.title ? undefined : material.text,
  }));
  if (receipt) {
    const prior = materials.find(item => item.id === receipt.id);
    const entry = {
      id: receipt.id, title: receipt.title, preview: receipt.text, savedAt: prior?.savedAt,
      mediaType: receipt.original.mediaType, questionCount: receipt.questionCards?.length,
      status: statusFromMetadata(receipt), sizeBytes: receipt.original.size, pageCount: receipt.pageCount,
      purpose: receipt.purposePreset ? purposeLabels[receipt.purposePreset] : undefined,
      canRetryVision: receipt.canRetryVision,
    };
    materials.splice(0, materials.length, entry, ...materials.filter(item => item.id !== receipt.id).slice(0, 19));
  }

  function captured(result: UnifiedCaptureResult) {
    if (observedDeletionWatermark() !== generation) return;
    if (result.metadata) setCapture({ generation, metadata: result.metadata });
    if (!result.temporary && !result.offlineQueued) library.reload();
  }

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
          <UnifiedCaptureSheet embedded draftKey="draft:intake:text" onSaved={captured} onNavigate={onNavigate} />
        </Suspense>
      </SurfaceCard>
      {organizingId && (
        <DurableJobProgressBar
          job={{ status: 'running', stage: 'writing', error: null }}
          stageLabels={{ writing: '后台正在整理刚交入的材料…' }}
          backgroundHint="可以稍后打开原件查看识别结果"
        />
      )}
      <section className="tv2-section" aria-label="交入历史">
        <div className="tv2-section-head">
          <h2>最近交入</h2>
          {materials.length > 0 && <span className="tv2-muted">{materials.length} 份</span>}
        </div>
        {library.error ? <Banner tone="amber" action={<Button variant="text" onClick={library.reload}>重试</Button>}>暂时无法读取交入历史。</Banner>
          : !library.data && !materials.length ? <LoadingIndicator label="正在读取交入历史…" />
          : materials.length === 0 ? <CalmEmptyCard compact title="还没有交入记录" description="课后 60 秒语音、黑板照片、PDF、链接或考后封存盒放进来后会出现在这里。" />
            : (
              <SegmentedList ariaLabel="最近交入列表">
                {materials.map((entry) => (
                  <FeedRow key={entry.id} entry={entry} onNavigate={onNavigate} />
                ))}
              </SegmentedList>
            )}
      </section>
    </section>
  );
}

export default IntakeSurface;
