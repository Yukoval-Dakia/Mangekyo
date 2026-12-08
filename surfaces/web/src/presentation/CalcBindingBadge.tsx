import { useEffect, useState } from 'react';
import type { CalcArtifactBindingWire, CalcBindingsFreezeVerificationWire } from '@mangekyo/contracts';
import { apiFetch } from '../api';
import { isRecord, isUlid } from '../shared/safe-values';
import './artifact.css';

export type CalcArtifactBinding = CalcArtifactBindingWire;
export type CalcBindingsFreezeVerification = CalcBindingsFreezeVerificationWire;
type FreezeEntry = CalcBindingsFreezeVerification['entries'][number];
type FreezeStatus = CalcBindingsFreezeVerification['status'];

const MEDIA_LABELS: Record<CalcArtifactBinding['mediaKind'], string> = {
  table_json: '计算数据表', series_json: '数值序列', svg_plot: '矢量图像', png_plot: '位图图表',
};
const FREEZE_STATES = {
  exact: { tone: 'exact', label: '冻结校验一致' },
  drifted_keep_frozen: { tone: 'drifted', label: '已漂移，保留原冻结版本' },
  missing_keep_frozen: { tone: 'missing', label: '来源不可用，保留原冻结出处' },
} as const;

type Preview = { name?: string; previewSummary?: string; content?: string; table?: readonly (readonly string[])[]; image?: string };

function parseSeriesTable(content: string): readonly (readonly string[])[] | null {
  try {
    const parsed = JSON.parse(content);
    if (!Array.isArray(parsed) || !parsed.length || !parsed.every(isRecord)) return null;
    const keys = Object.keys(parsed[0]!).slice(0, 12);
    return keys.length ? [keys, ...parsed.slice(0, 48).map((row) => keys.map((k) => String(row[k] ?? '')))] : null;
  } catch { return null; }
}

function CalcArtifactPreview({ binding }: { binding: CalcArtifactBinding }) {
  const [preview, setPreview] = useState<Preview | null>();
  const [zoomed, setZoomed] = useState(false);
  const { artifactId, artifactRev, mediaKind, outputSha256 } = binding;

  useEffect(() => {
    if (!isUlid(artifactId)) return;
    const ctrl = new AbortController();
    let objectUrl: string | undefined;
    (async () => {
      try {
        const res = await apiFetch(`/api/calc-artifacts/${encodeURIComponent(artifactId)}`, { signal: ctrl.signal, cache: 'no-store', emitAuth: false });
        if (!res.ok || res.headers.get('X-Calc-Output-Sha256') !== outputSha256) throw new Error();
        if (mediaKind === 'png_plot') {
          const blob = await res.blob();
          if (ctrl.signal.aborted) return;
          if (blob.type !== 'image/png') return setPreview(null);
          objectUrl = URL.createObjectURL(blob);
          setPreview({ image: objectUrl });
          return;
        }
        const data: Preview & { id: string; rev: number; mediaKind: string } = await res.json();
        if (ctrl.signal.aborted) return;
        if (data.id !== artifactId || data.rev !== artifactRev || data.mediaKind !== mediaKind) throw new Error();
        const image = mediaKind === 'svg_plot' && data.content?.trimStart().startsWith('<svg')
          ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data.content)}` : undefined;
        setPreview(image ? { ...data, image } : data);
      } catch { if (!ctrl.signal.aborted) setPreview(null); }
    })();
    return () => { ctrl.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [artifactId, artifactRev, mediaKind, outputSha256]);

  if (!isUlid(artifactId)) return null;
  if (preview === undefined) return <p className="calc-artifact-fallback" role="status">正在读取冻结计算产物…</p>;
  if (!preview) return <p className="calc-artifact-fallback" role="note">暂无法读取冻结预览 <code>{binding.handle}</code>。</p>;
  const caption = preview.previewSummary ?? preview.name ?? MEDIA_LABELS[mediaKind];
  if (preview.image) {
    return (
      <figure className={`calc-artifact-figure${zoomed ? ' is-zoomed' : ''}`}>
        <button type="button" className="calc-artifact-img-btn" aria-expanded={zoomed} aria-label={`${zoomed ? '缩小' : '放大查看'}${caption}`} onClick={() => setZoomed((v) => !v)}>
          <img src={preview.image} alt={caption} className="calc-artifact-img" loading="lazy" />
        </button>
        <figcaption className="calc-artifact-caption">{caption} · <code>{binding.handle}</code></figcaption>
      </figure>
    );
  }
  const [head, ...rows] = preview.table ?? parseSeriesTable(preview.content ?? '') ?? [];
  return head ? (
    <div className="calc-artifact-table-wrap" role="region" aria-label={caption}>
      <table className="calc-artifact-table">
        <thead><tr>{head.map((c, i) => <th key={i} scope="col">{c}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  ) : preview.content ? <pre className="calc-artifact-series">{preview.content.slice(0, 4000)}</pre> : null;
}

function DriftNotice({ status, entry }: { status: Exclude<FreezeStatus, 'exact'>; entry?: FreezeEntry }) {
  const state = FREEZE_STATES[status];
  return (
    <p className={`calc-drift-notice is-${state.tone}`} role="status">
      <strong>{state.label}</strong>
      {entry && <> · <code>{entry.handle}</code> · 冻结 v{entry.frozenRev}{entry.currentRev !== undefined && ` · 当前 v${entry.currentRev}`}{entry.reason && ` · ${entry.reason}`}</>}
    </p>
  );
}

export function CalcBindingStrip({ bindings = [], verification, label = '冻结计算产物引用' }: {
  bindings?: readonly CalcArtifactBinding[] | undefined;
  verification?: CalcBindingsFreezeVerification | undefined;
  label?: string;
}) {
  const drift = verification?.entries.filter((e) => e.status !== 'exact') ?? [];
  if (!bindings.length && (!verification || verification.status === 'exact')) return null;
  return (
    <div className="calc-binding-strip" role="region" aria-label={label}>
      <div className="calc-binding-row">
        {bindings.map((b) => {
          const status = drift.find((e) => e.handle === b.handle && e.artifactId === b.artifactId && e.frozenRev === b.artifactRev)?.status ?? 'exact';
          const state = FREEZE_STATES[status];
          return (
            <div key={`${b.handle}:${b.artifactRev}:${b.outputSha256}`} className="calc-binding-unit">
              <span className={`calc-binding-badge is-${state.tone}`} title={`冻结出处 ${b.handle} · v${b.artifactRev} · SHA-256 ${b.outputSha256}`}>
                <code className="calc-binding-handle">{b.handle}</code>
                <span className="calc-binding-rev">v{b.artifactRev}</span>
                <code className="calc-binding-hash">{b.outputSha256.slice(0, 8)}</code>
                <span className="calc-binding-kind">{MEDIA_LABELS[b.mediaKind]}</span>
                {b.seriesSummary && <span className="calc-binding-series">{b.seriesSummary.pointCount} 点 {b.seriesSummary.unit}</span>}
                <span className={`calc-binding-state is-${state.tone}`}>{state.label}</span>
              </span>
              {status !== 'missing_keep_frozen' && <CalcArtifactPreview binding={b} />}
            </div>
          );
        })}
      </div>
      {drift.map((e) => e.status !== 'exact' && <DriftNotice key={`${e.handle}:${e.artifactId}:${e.frozenRev}`} status={e.status} entry={e} />)}
      {!drift.length && verification && verification.status !== 'exact' && <DriftNotice status={verification.status} />}
    </div>
  );
}
