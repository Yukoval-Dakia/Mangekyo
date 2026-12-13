import { useEffect, useRef, useState, type CSSProperties, type ImgHTMLAttributes } from 'react';
import { apiFetch, sanitizeLearnerText } from '../api';
import { openDeskLens, type ScratchAskMimeType } from '../shell/desk-lens-events.ts';
import { ProcessTraceAnchorPill } from '../ui/ProcessTraceAnchorPill';
import './paper-overlay.css';

type Crop = { readonly bbox: readonly [number, number, number, number] };
type Choice = 'first' | 'second' | 'insufficient-evidence';
export type InkLayerMode = 'clean' | 'ink' | 'red' | 'overlay' | 'hotspots';
export type PaperInkSlot = {
  readonly itemId: string; readonly slotId: string; readonly number: string;
  readonly index?: number; readonly slotKind?: 'answer' | 'diagram_overlay';
  readonly bbox?: readonly [number, number, number, number];
  readonly cleanRef?: string; readonly inkMaskRef: string;
  readonly redInkRef: string; readonly compositeOverlayRef?: string;
};
export type PaperInkPass = { readonly kind: 'black' | 'red'; readonly sha256: string; readonly recordedAt?: string };
export type PaperStrokeHotspot = {
  readonly slotId: string; readonly itemId?: string; readonly kind: 'pause' | 'erase';
  readonly durationMs: number; readonly x: number; readonly y: number; readonly count: number;
  readonly bbox?: readonly [number, number, number, number];
};
export type PaperOverlayPage = {
  readonly traceSource?: { id: string; rev: number; runId: string; issuanceId: string };
  readonly sourceId: string; readonly page: number; readonly width: number; readonly height: number;
  readonly state: 'ready' | 'blurred'; readonly canDiagnosePdf?: boolean; readonly feedback: string | null;
  readonly slots?: readonly PaperInkSlot[]; readonly passes?: readonly PaperInkPass[];
  readonly strokeHotspots?: readonly PaperStrokeHotspot[];
  readonly assessment: {
    readonly steps: readonly {
      readonly id: string; readonly question: number; readonly text: string;
      readonly track: string; readonly evidenceCropRef: Crop; readonly conceptual_cause?: string;
    }[];
    readonly grader_audit: readonly {
      readonly index: number; readonly kind: string; readonly step: number;
      readonly patch: string; readonly evidenceCropRef: Crop;
    }[];
    readonly clarification: readonly {
      readonly id: string; readonly alternatives: readonly [string, string]; readonly state: 'optional' | Choice;
      readonly evidenceCropRef: Crop; readonly changesConclusion: boolean; readonly downstreamResolves: boolean;
    }[];
    readonly redCorrectionAlignment?: readonly {
      readonly stepId: string; readonly status: 'fixed_step' | 'answer_only' | 'unverified'; readonly note: string;
    }[];
    readonly processSignals?: readonly ('hesitation_hotspot' | 'erase_rework')[];
  };
};
type OverlayStep = PaperOverlayPage['assessment']['steps'][number];

export const INK_LAYER_OPTIONS: readonly { readonly mode: InkLayerMode; readonly label: string }[] = [
  { mode: 'clean', label: '原卷底图' },
  { mode: 'ink', label: '黑笔首做' },
  { mode: 'red', label: '红笔订正' },
  { mode: 'overlay', label: '红黑叠层' },
  { mode: 'hotspots', label: '过程热区' },
];
const REVIEW_INK_OPTIONS = [
  { mode: 'ink', label: '看首做原迹' },
  { mode: 'overlay', label: '叠看红笔订正' },
] as const;

export type InkStackLayer = {
  readonly key: string; readonly src: string; readonly alt: string;
  readonly opacity: number; readonly blendMode?: 'multiply';
};
export type ProjectedHotspotMarker = {
  readonly index: number;
  readonly key: string; readonly kind: 'pause' | 'erase';
  readonly label: string; readonly left: string; readonly top: string; readonly title: string;
};

const clamp01 = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
const clampAlpha = (v: number) => Math.round(Math.min(1, Math.max(0.15, Number.isFinite(v) ? v : 1)) * 100) / 100;

export function resolveInkLayerStack(slot: PaperInkSlot, mode: InkLayerMode, opacity = 1): readonly InkStackLayer[] {
  const alpha = clampAlpha(opacity);
  const clean = slot.cleanRef
    ? [{ key: 'clean', src: slot.cleanRef, alt: `${slot.number} 题原卷底图`, opacity: mode === 'clean' ? 1 : 0.3 }]
    : [];
  const inkLayer = (op: number): InkStackLayer =>
    ({ key: 'ink', src: slot.inkMaskRef, alt: `${slot.number} 题黑笔首做`, opacity: op, blendMode: 'multiply' });
  const redLayer = (op: number): InkStackLayer =>
    ({ key: 'red', src: slot.redInkRef, alt: `${slot.number} 题红笔订正`, opacity: op, blendMode: 'multiply' });
  if (mode === 'clean') return clean.length ? clean : [{ key: 'ink', src: slot.inkMaskRef, alt: `${slot.number} 题黑笔首做`, opacity: 1 }];
  if (mode === 'ink') return [...clean, inkLayer(alpha)];
  if (mode === 'red') return [...clean, redLayer(alpha)];
  if (mode === 'overlay') {
    return slot.compositeOverlayRef
      ? [...clean, { key: 'overlay', src: slot.compositeOverlayRef, alt: `${slot.number} 题红黑叠层`, opacity: alpha, blendMode: 'multiply' }]
      : [...clean, inkLayer(alpha), redLayer(alpha)];
  }
  const soft = Math.round(Math.min(1, alpha * 0.85) * 100) / 100;
  return [...clean, inkLayer(soft), redLayer(soft)];
}

export function projectHotspotMarkers(
  hotspots: readonly PaperStrokeHotspot[],
  target: { readonly slotId: string; readonly itemId?: string } | 'page' = 'page',
): readonly ProjectedHotspotMarker[] {
  const list = target === 'page' ? hotspots
    : hotspots.filter(h => h.slotId === target.slotId && (!target.itemId || !h.itemId || h.itemId === target.itemId));
  return list.map((h, i) => {
    const px = target === 'page' && h.bbox ? h.bbox[0] + (h.bbox[2] - h.bbox[0]) * clamp01(h.x) : clamp01(h.x);
    const py = target === 'page' && h.bbox ? h.bbox[1] + (h.bbox[3] - h.bbox[1]) * clamp01(h.y) : clamp01(h.y);
    const sec = (h.durationMs / 1000).toFixed(1).replace(/\.0$/, '');
    const label = h.kind === 'pause' ? `停顿 ${sec}s` : `擦除 ${h.count} 次`;
    const title = h.kind === 'pause'
      ? `题位 ${sanitizeLearnerText(h.slotId)}：局部停顿 ${sec} 秒（共 ${h.count} 次）`
      : `题位 ${sanitizeLearnerText(h.slotId)}：局部擦除 ${h.count} 次（累计 ${sec} 秒）`;
    return {
      index: hotspots.indexOf(h), key: `${h.itemId ?? ''}:${h.slotId}:${h.kind}:${i}`, kind: h.kind, label,
      left: `${Math.round(clamp01(px) * 1000) / 10}%`, top: `${Math.round(clamp01(py) * 1000) / 10}%`, title,
    };
  });
}

function position({ bbox: [left, top, right, bottom] }: Crop, width: number, height: number) {
  return {
    left: `${(left * 100) / width}%`, top: `${(top * 100) / height}%`,
    width: `${((right - left) * 100) / width}%`, height: `${((bottom - top) * 100) / height}%`,
  };
}

function beside({ bbox: [left, top, , bottom] }: Crop, width: number, height: number): CSSProperties {
  const offset = (left * 100) / width;
  const vertical = top + bottom < height ? { top: `${bottom * 100 / height}%` } : { bottom: `${100 - top * 100 / height}%` };
  return { left: `${offset}%`, transform: `translateX(-${offset}%)`, ...vertical };
}

function firstDeviation({ steps, grader_audit, redCorrectionAlignment }: PaperOverlayPage['assessment']) {
  const student = steps.filter(s => s.track === 'student_work' || s.track === 'execution');
  const error = student.find(s => s.track === 'execution' || s.conceptual_cause
    || redCorrectionAlignment?.some(item => item.stepId === s.id && item.status !== 'unverified'));
  if (error) return error;
  const audited = grader_audit.map(a => steps.filter(step => step.question === a.index)[a.step]);
  return student.find(s => audited.includes(s));
}

const SUPPORTED_CROP_MIMES: readonly ScratchAskMimeType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'];

function companionPayload(page: PaperOverlayPage, step: OverlayStep) {
  return {
    title: `原卷第 ${page.page} 页 · 第 ${step.question} 题`,
    anchorText: step.text,
    prompt: '请带我核对这一步的思路，不要直接代写完整答案。',
    summary: `原卷上下文：第 ${page.page} 页，第 ${step.question} 题`,
    mistakeSummary: step.conceptual_cause,
  };
}

async function loadStepCropImage(src: string): Promise<{ imageDataUrl: string; mimeType: ScratchAskMimeType } | null> {
  try {
    const res = await apiFetch(src);
    if (!res.ok) return null;
    const blob = await res.blob();
    const rawMime = blob.type.split(';')[0]?.trim().toLowerCase() ?? '';
    const mimeType = SUPPORTED_CROP_MIMES.find(item => item === rawMime);
    if (!mimeType) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return { imageDataUrl: `data:${mimeType};base64,${btoa(binary)}`, mimeType };
  } catch {
    return null;
  }
}

function formatPassTime(iso?: string) {
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed)
    ? new Date(parsed).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '';
}

const barStyle: CSSProperties = {
  display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', padding: '8px 10px',
  borderRadius: 'var(--shape-lg, 16px)', background: 'var(--surface-container-low)', border: '1px solid var(--outline-variant)',
};
const pillStyle = (active: boolean): CSSProperties => ({
  minHeight: 36, padding: '4px 12px', borderRadius: 'var(--shape-full, 999px)', border: '1px solid transparent',
  background: active ? 'var(--secondary-container)' : 'transparent', fontWeight: active ? 640 : 500,
  color: active ? 'var(--on-secondary-container)' : 'var(--on-surface-variant)',
  fontSize: 'var(--type-body-sm, 0.875rem)', cursor: 'pointer',
});
const stackBoxStyle: CSSProperties = {
  position: 'relative', width: '100%', minHeight: 120, borderRadius: 'var(--shape-md, 12px)',
  overflow: 'hidden', background: 'var(--surface-container-lowest, #fff)', border: '1px solid var(--outline-variant)',
};
const markerStyle = (kind: 'pause' | 'erase', emphasized: boolean): CSSProperties => ({
  position: 'absolute', transform: 'translate(-50%, -50%)', pointerEvents: 'none', whiteSpace: 'nowrap',
  padding: '2px 7px', borderRadius: 'var(--shape-full, 999px)', fontSize: '0.72rem', fontWeight: 620,
  opacity: emphasized ? 0.96 : 0.72,
  background: kind === 'pause' ? 'var(--tertiary-container, #fde68a)' : 'var(--error-container, #fecaca)',
  color: kind === 'pause' ? 'var(--on-surface)' : 'var(--error, #b91c1c)',
  border: `1px solid ${kind === 'pause' ? 'var(--tertiary, #b45309)' : 'var(--error, #dc2626)'}`,
});

// 复盘原图与墨水层的私有路径含有记录标识。仅在临近可视区时读取，切换题位后释放。
export function PaperImage({ src, ...props }: ImgHTMLAttributes<HTMLImageElement> & { src: string }) {
  const ref = useRef<HTMLImageElement>(null);
  const privatePath = src.startsWith('/api/') && /[0-9A-HJKMNP-TV-Z]{26}/.test(src);
  useEffect(() => {
    const node = ref.current;
    if (!node || !privatePath) return;
    const controller = new AbortController();
    let url = '';
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void apiFetch(src, { signal: controller.signal }).then(res => res.ok ? res.blob() : null).then(blob => {
        if (!blob?.type.startsWith('image/') || controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        node.src = url;
      }).catch(() => {});
    }, { rootMargin: '400px' });
    observer.observe(node);
    return () => {
      observer.disconnect();
      controller.abort();
      if (url) URL.revokeObjectURL(url);
      if (node.src === url) node.removeAttribute('src');
    };
  }, [src, privatePath]);
  return <img {...props} ref={ref} src={privatePath ? undefined : src} />;
}

export function PaperOverlay({ page, image, selectReading, busy, diagnose }: {
  readonly page: PaperOverlayPage; readonly image: (stepId?: string, firstPass?: boolean) => string;
  readonly selectReading: (id: string, choice: Choice) => void | boolean | Promise<void | boolean>;
  readonly busy: boolean; readonly diagnose?: (() => void) | undefined;
}) {
  const [audit, setAudit] = useState(false);
  const [shownStep, setShownStep] = useState<string>();
  const [layerMode, setLayerMode] = useState<'ink' | 'overlay'>('ink');
  const firstDivergence = firstDeviation(page.assessment);
  const [selectedSlot, setSlot] = useState<number>();
  const [selectedHotspotKey, setSelectedHotspotKey] = useState<string | null>(null);
  const [dismissedReadings, setDismissedReadings] = useState<ReadonlySet<string>>(new Set());
  const pending = useRef(false);
  const askSeq = useRef(0);
  async function askStepCompanion(step: OverlayStep) {
    const seq = ++askSeq.current;
    const backtrace = companionPayload(page, step);
    const cropUrl = image(step.id);
    const loaded = cropUrl && cropUrl !== image() ? await loadStepCropImage(cropUrl) : null;
    if (seq !== askSeq.current) return;
    if (!loaded) {
      openDeskLens('companion', backtrace);
      return;
    }
    const [left, top, right, bottom] = step.evidenceCropRef.bbox;
    const userBubble = [
      backtrace.summary,
      step.text ? `这一步作答：${step.text}` : '',
      step.conceptual_cause ? `易错线索：${step.conceptual_cause}` : '',
      backtrace.prompt,
    ].filter(Boolean).join('\n');
    openDeskLens('companion', {
      backtrace,
      scratchAsk: {
        id: `paper-step:${page.sourceId}:${step.id}:${seq}`,
        imageDataUrl: loaded.imageDataUrl,
        mimeType: loaded.mimeType,
        cropMode: 'lasso',
        strokeCount: 1,
        bounds: { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) },
        context: { route: typeof location === 'undefined' ? '' : location.pathname, title: backtrace.title },
        userBubble,
        persisted: false,
      },
    });
  }
  const { steps, grader_audit, clarification, redCorrectionAlignment } = page.assessment;
  const slots = page.slots ?? [], hotspots = page.strokeHotspots ?? [];
  const slotIndex = selectedSlot ?? Math.max(0, slots.findIndex(slot => slot.index === firstDivergence?.question));
  const activeSlot = slots[slotIndex] ?? slots[0];
  const stackLayers = activeSlot ? resolveInkLayerStack(activeSlot, layerMode) : [];
  const slotMarkers = activeSlot ? projectHotspotMarkers(hotspots, activeSlot) : [];
  const selectedMarker = slotMarkers.find(m => m.key === selectedHotspotKey) ?? null;
  const pageMarkers = projectHotspotMarkers(hotspots, 'page');
  const reading = clarification.find(item => item.state === 'optional' && item.changesConclusion === true
    && item.downstreamResolves === false && !dismissedReadings.has(item.id));
  async function resolveReading(id: string, choice: Choice) {
    if (busy || pending.current || dismissedReadings.has(id)) return;
    pending.current = true;
    setDismissedReadings(current => new Set(current).add(id));
    let saved = false;
    try {
      saved = await selectReading(id, choice) !== false;
    } catch {
      // 复盘区负责展示请求错误，恢复原位选择以便重试。
    } finally {
      pending.current = false;
      if (!saved) setDismissedReadings(current => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }

  if (page.state === 'blurred') return (
    <p>第 {page.page} 页的笔迹暂时看不清。
      <button className="text-button" onClick={() => location.assign(image())}>查看原图</button>
    </p>
  );
  return (
    <article className="paper-process-page">
      <h3>第 {page.page} 页</h3>
      {diagnose && (
        <div>
          <p>确认后会将本页有笔迹的答题区域及独立红笔批注层发给已配置的视觉模型，用于复盘。</p>
          <button type="button" className="tonal-button" disabled={busy} onClick={diagnose}>发送并分析本页</button>
        </div>
      )}
      {page.passes && page.passes.length > 0 && (
        <div role="note" aria-label="墨水轮次记录" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 'var(--type-meta, 0.8rem)' }}>
          {page.passes.map((pass, i) => (
            <span key={`${pass.kind}:${pass.sha256}:${i}`} style={{
              padding: '3px 10px', borderRadius: 'var(--shape-full, 999px)',
              background: pass.kind === 'red' ? 'var(--error-container, #fee2e2)' : 'var(--surface-container)',
              color: pass.kind === 'red' ? 'var(--error, #b91c1c)' : 'var(--on-surface-variant)',
            }}>
              {pass.kind === 'black' ? '黑笔首做' : '红笔订正'}{pass.recordedAt ? ` · ${formatPassTime(pass.recordedAt)}` : ''}
            </span>
          ))}
        </div>
      )}
      <div style={{ display: 'grid', gap: 8 }}>
        <div role="group" aria-label="黑红订正对照" style={barStyle}>
          {REVIEW_INK_OPTIONS.map(opt => (
            <button key={opt.mode} type="button" aria-pressed={layerMode === opt.mode} style={pillStyle(layerMode === opt.mode)}
              onClick={() => setLayerMode(opt.mode)}>{opt.label}</button>
          ))}
        </div>
        {slots.length > 1 && (
          <div role="group" aria-label="题位切换" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {slots.map((slot, i) => (
              <button key={`${slot.itemId}:${slot.slotId}:${i}`} type="button" aria-pressed={slotIndex === i}
                style={pillStyle(slotIndex === i)} onClick={() => setSlot(i)}>第 {slot.number} 题</button>
            ))}
          </div>
        )}
        {activeSlot && stackLayers.length > 0 && (
          <div data-ink-layer-viewer={layerMode} style={stackBoxStyle}>
            {stackLayers.map((layer, idx) => (
              <PaperImage key={layer.key} src={layer.src} alt={layer.alt} loading="lazy" style={{
                display: 'block', width: '100%', height: 'auto', opacity: layer.opacity,
                ...(idx > 0 ? { position: 'absolute', inset: 0, height: '100%', objectFit: 'contain' } : {}),
                ...(layer.blendMode ? { mixBlendMode: layer.blendMode } : {}),
              }} />
            ))}
            {slotMarkers.map(m => (
              <button key={m.key} type="button" title={m.title} data-hotspot-kind={m.kind} aria-pressed={selectedHotspotKey === m.key}
                onClick={() => setSelectedHotspotKey(prev => (prev === m.key ? null : m.key))}
                style={{ ...markerStyle(m.kind, selectedHotspotKey === m.key),
                  pointerEvents: 'auto', cursor: 'pointer', left: m.left, top: m.top }}>
                {m.label}
              </button>
            ))}
          </div>
        )}
        {selectedMarker && activeSlot && (
          <div role="region" aria-label="手写热区避坑锚" style={barStyle}>
            <span>{selectedMarker.title}</span>
            {page.traceSource && <ProcessTraceAnchorPill disabled={busy} trace={{
              ...page.traceSource, kind: 'stroke_hotspot', index: selectedMarker.index,
            }} />}
          </div>
        )}
      </div>
      <button type="button" className="tonal-button" aria-pressed={audit} onClick={() => setAudit(value => !value)}>
        {audit ? '切回作答步骤' : '切到 18 秒阅卷视角'}
      </button>
      <div className="paper-process-photo" data-grader-view={audit || undefined} style={{ aspectRatio: `${page.width} / ${page.height}` }}>
        <PaperImage src={image(undefined, !audit && layerMode === 'ink')} alt={`第 ${page.page} 页作答原图`} />
        {layerMode === 'overlay' && page.passes?.some(pass => pass.kind === 'red') && slots.map(slot =>
          slot.bbox && <PaperImage key={`${slot.itemId}:${slot.slotId}`} alt="" src={slot.redInkRef}
            className="paper-process-red" style={position({ bbox: slot.bbox }, 1, 1)} />)}
        {audit
          ? grader_audit.map(anchor => <span key={`${anchor.index}.${anchor.kind}.${anchor.step}`}
              className="paper-process-anchor" style={position(anchor.evidenceCropRef, page.width, page.height)} />)
          : steps.filter(step => step.track === 'student_work' || step.track === 'execution').map(step =>
              <button key={step.id} type="button" className="paper-process-step" data-step-id={step.id}
                data-first-divergence={firstDivergence?.id === step.id || undefined}
                aria-label={`第 ${step.question} 题步骤：${step.text || '原图待核对'}；问同伴`}
                style={position(step.evidenceCropRef, page.width, page.height)}
                onClick={() => void askStepCompanion(step)} />)}
        {!audit && redCorrectionAlignment?.map(item => {
          const step = steps.find(candidate => candidate.id === item.stepId);
          return step ? <span key={item.stepId} className="paper-process-correction-note"
            data-correction-status={item.status} title={item.note}
            style={beside(step.evidenceCropRef, page.width, page.height)}>{item.note}</span> : null;
        })}
        {!audit && pageMarkers.map(m => (
          <span key={`page:${m.key}`} title={m.title} data-hotspot-kind={m.kind}
            style={{ ...markerStyle(m.kind, false), left: m.left, top: m.top }}>{m.label}</span>
        ))}
        {!audit && reading && (
          <div className="paper-process-clarification" data-clarification-id={reading.id}
            role="group" aria-label="这一处你写的是哪一种？" style={beside(reading.evidenceCropRef, page.width, page.height)}>
            是
            <button type="button" className="tonal-button" disabled={busy}
              onClick={() => resolveReading(reading.id, 'first')}>{reading.alternatives[0]}</button>
            还是
            <button type="button" className="tonal-button" disabled={busy}
              onClick={() => resolveReading(reading.id, 'second')}>{reading.alternatives[1]}</button>
            ？
            <button type="button" className="text-button" disabled={busy}
              onClick={() => resolveReading(reading.id, 'insufficient-evidence')}>保持未知</button>
          </div>
        )}
      </div>
      {audit ? (grader_audit.length
        ? <ul>{grader_audit.map(a => <li key={`${a.index}.${a.kind}.${a.step}`}>第 {a.index} 题 · {a.patch}</li>)}</ul>
        : <p>这页暂无可定位的采分提示。</p>)
        : <ol className="paper-process-transcript">{steps.filter(s => s.track !== 'grader_annotation').map(step => (
            <li key={step.id}>
              <button type="button" className="text-button" aria-expanded={shownStep === step.id}
                onClick={() => setShownStep(cur => (cur === step.id ? undefined : step.id))}>
                第 {step.question} 题 · {step.track === 'unverified_hypothesis' ? '原图待核对' : step.text}
              </button>
              {shownStep === step.id && <PaperImage className="paper-process-crop" src={image(step.id)} alt={`第 ${step.question} 题步骤原图`} />}
              {step.conceptual_cause && <p>{step.conceptual_cause}</p>}
            </li>
          ))}</ol>}
      {!audit && page.feedback && <p>{page.feedback}</p>}
    </article>
  );
}
