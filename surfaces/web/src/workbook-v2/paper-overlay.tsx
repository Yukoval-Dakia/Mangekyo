import { useEffect, useRef, useState, type CSSProperties, type ImgHTMLAttributes } from 'react';
import { apiFetch, sanitizeLearnerText } from '../api';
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
    }[];
    readonly processSignals?: readonly ('hesitation_hotspot' | 'erase_rework')[];
  };
};

export const INK_LAYER_OPTIONS: readonly { readonly mode: InkLayerMode; readonly label: string }[] = [
  { mode: 'clean', label: '原卷底图' },
  { mode: 'ink', label: '黑笔首做' },
  { mode: 'red', label: '红笔订正' },
  { mode: 'overlay', label: '红黑叠层' },
  { mode: 'hotspots', label: '过程热区' },
];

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
  readonly page: PaperOverlayPage; readonly image: (stepId?: string) => string;
  readonly selectReading: (id: string, choice: Choice) => void;
  readonly busy: boolean; readonly diagnose?: (() => void) | undefined;
}) {
  const [audit, setAudit] = useState(false);
  const [shownStep, setShownStep] = useState<string>();
  const [layerMode, setLayerMode] = useState<InkLayerMode>('overlay');
  const [inkOpacity, setInkOpacity] = useState(1);
  const [slotIndex, setSlotIndex] = useState(0);
  const [selectedHotspotKey, setSelectedHotspotKey] = useState<string | null>(null);
  const { steps, grader_audit, clarification } = page.assessment;
  const slots = page.slots ?? [], hotspots = page.strokeHotspots ?? [];
  const activeSlot = slots[Math.min(slotIndex, Math.max(0, slots.length - 1))];
  const stackLayers = activeSlot ? resolveInkLayerStack(activeSlot, layerMode, inkOpacity) : [];
  const slotMarkers = activeSlot ? projectHotspotMarkers(hotspots, activeSlot) : [];
  const selectedMarker = slotMarkers.find(m => m.key === selectedHotspotKey) ?? null;
  const pageMarkers = projectHotspotMarkers(hotspots, 'page');
  const showLayerBar = slots.length > 0 || hotspots.length > 0;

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
      {showLayerBar && (
        <div style={{ display: 'grid', gap: 8 }}>
          <div role="group" aria-label="四层墨水回看切换条" style={barStyle}>
            {INK_LAYER_OPTIONS.map(opt => (
              <button key={opt.mode} type="button" aria-pressed={layerMode === opt.mode} style={pillStyle(layerMode === opt.mode)}
                onClick={() => setLayerMode(opt.mode)}>{opt.label}</button>
            ))}
            {layerMode !== 'clean' && (
              <label style={{
                display: 'inline-flex', alignItems: 'center', gap: 6, marginInlineStart: 'auto', fontSize: 'var(--type-meta, 0.8rem)',
              }}>
                墨水透明度
                <input type="range" min={20} max={100} value={Math.round(inkOpacity * 100)} aria-label="墨水透明度"
                  onChange={e => setInkOpacity(Number(e.currentTarget.value) / 100)} />
              </label>
            )}
          </div>
          {slots.length > 1 && (
            <div role="group" aria-label="题位切换" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {slots.map((slot, i) => (
                <button key={`${slot.itemId}:${slot.slotId}:${i}`} type="button" aria-pressed={slotIndex === i}
                  style={pillStyle(slotIndex === i)} onClick={() => setSlotIndex(i)}>第 {slot.number} 题</button>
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
                  style={{ ...markerStyle(m.kind, layerMode === 'hotspots' || selectedHotspotKey === m.key),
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
      )}
      <button type="button" className="tonal-button" aria-pressed={audit} onClick={() => setAudit(value => !value)}>
        {audit ? '切回作答步骤' : '切到 18 秒阅卷视角'}
      </button>
      <div className="paper-process-photo" data-grader-view={audit || undefined} style={{ aspectRatio: `${page.width} / ${page.height}` }}>
        <PaperImage src={image()} alt={`第 ${page.page} 页作答原图`} loading="lazy" />
        {audit
          ? grader_audit.map(anchor => <span key={`${anchor.index}.${anchor.kind}.${anchor.step}`}
              className="paper-process-anchor" style={position(anchor.evidenceCropRef, page.width, page.height)} />)
          : steps.filter(step => step.track === 'student_work' || step.track === 'execution').map(step =>
              <span key={step.id} className="paper-process-step" style={position(step.evidenceCropRef, page.width, page.height)} />)}
        {!audit && pageMarkers.map(m => (
          <span key={`page:${m.key}`} title={m.title} data-hotspot-kind={m.kind}
            style={{ ...markerStyle(m.kind, layerMode === 'hotspots'), left: m.left, top: m.top }}>{m.label}</span>
        ))}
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
      {!audit && clarification.map(item => (
        <div key={item.id} className="paper-process-choice">
          {item.state === 'optional' ? (
            <>
              <p>这一处你写的是哪一种？</p>
              <PaperImage className="paper-process-crop" src={image(item.id)} alt="两种读法对应的原图区域" loading="lazy" />
              <div className="study-actions">
                <button type="button" className="tonal-button" disabled={busy}
                  onClick={() => selectReading(item.id, 'first')}>{item.alternatives[0]}</button>
                <button type="button" className="tonal-button" disabled={busy}
                  onClick={() => selectReading(item.id, 'second')}>{item.alternatives[1]}</button>
                <button type="button" className="text-button" disabled={busy}
                  onClick={() => selectReading(item.id, 'insufficient-evidence')}>先跳过</button>
              </div>
            </>
          ) : (
            <p>{item.state === 'insufficient-evidence' ? '已跳过，证据不足。'
              : `已记录读法「${item.alternatives[item.state === 'first' ? 0 : 1]}」。`}</p>
          )}
        </div>
      ))}
    </article>
  );
}
