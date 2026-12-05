import { useEffect, useState } from 'react';
import type { CalcArtifactBindingWire, CalcBindingsFreezeVerificationWire } from '@mangekyo/kernel';
import { isRecord, isUlid } from '../shared/safe-values';
import './artifact.css';

export type CalcArtifactBinding = CalcArtifactBindingWire;
export type CalcBindingsFreezeVerification = CalcBindingsFreezeVerificationWire;
type FreezeEntry = CalcBindingsFreezeVerification['entries'][number];
type FreezeStatus = CalcBindingsFreezeVerification['status'];

const labels: Record<CalcArtifactBinding['mediaKind'], string> = {
  table_json: '计算数据表', series_json: '数值序列', svg_plot: '矢量图像', png_plot: '位图图表',
};

const states = {
  exact: { tone: 'exact', label: '冻结校验一致' },
  drifted_keep_frozen: { tone: 'drifted', label: '已漂移，保留原冻结版本' },
  missing_keep_frozen: { tone: 'missing', label: '来源不可用，保留原冻结出处' },
} as const;

type Preview = {
  name?: string; previewSummary?: string; content?: string;
  table?: readonly (readonly string[])[]; image?: string;
};

function parseSeriesTable(content: string): readonly (readonly string[])[] | null {
  try {
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((row) => isRecord(row))) {
      const keys = Object.keys(parsed[0] as Record<string, unknown>).slice(0, 12);
      if (keys.length === 0) return null;
      return [
        keys,
        ...parsed.slice(0, 48).map((row) => keys.map((key) => String((row as Record<string, unknown>)[key] ?? ''))),
      ];
    }
  } catch {
    return null;
  }
  return null;
}

function CalcArtifactPreview({ binding }: { binding: CalcArtifactBinding }) {
  const [preview, setPreview] = useState<Preview | null>();
  const [zoomed, setZoomed] = useState(false);
  const { artifactId, artifactRev, mediaKind, outputSha256 } = binding;

  useEffect(() => {
    if (!isUlid(artifactId)) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    async function load() {
      try {
        const response = await fetch(`/api/calc-artifacts/${encodeURIComponent(artifactId)}`, {
          signal: controller.signal, cache: 'no-store',
        });
        if (!response.ok || response.headers.get('X-Calc-Output-Sha256') !== outputSha256) throw new Error();
        if (mediaKind === 'png_plot') {
          const image = await response.blob();
          if (!controller.signal.aborted && image.type === 'image/png') {
            objectUrl = URL.createObjectURL(image);
            setPreview({ image: objectUrl });
          } else if (!controller.signal.aborted) setPreview(null);
          return;
        }
        const data: Preview & { id: string; rev: number; mediaKind: string } = await response.json();
        if (controller.signal.aborted) return;
        if (data.id !== artifactId || data.rev !== artifactRev || data.mediaKind !== mediaKind) throw new Error();
        const image = mediaKind === 'svg_plot' && data.content?.trimStart().startsWith('<svg')
          ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data.content)}`
          : undefined;
        setPreview(image ? { ...data, image } : data);
      } catch {
        if (!controller.signal.aborted) setPreview(null);
      }
    }
    void load();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [artifactId, artifactRev, mediaKind, outputSha256]);

  if (!isUlid(artifactId)) return null;
  if (preview === undefined) return <p className="calc-artifact-fallback" role="status">正在读取冻结计算产物…</p>;
  if (!preview) return <p className="calc-artifact-fallback" role="note">暂无法读取冻结预览 <code>{binding.handle}</code>。</p>;
  const caption = preview.previewSummary ?? preview.name ?? labels[mediaKind];
  if (preview.image) return (
    <figure className={`calc-artifact-figure${zoomed ? ' is-zoomed' : ''}`}>
      <button type="button" className="calc-artifact-img-btn" aria-expanded={zoomed}
        aria-label={`${zoomed ? '缩小' : '放大查看'}${caption}`} onClick={() => setZoomed(value => !value)}>
        <img src={preview.image} alt={caption} className="calc-artifact-img" loading="lazy" />
      </button>
      <figcaption className="calc-artifact-caption">{caption} · <code>{binding.handle}</code></figcaption>
    </figure>
  );
  const [head, ...rows] = preview.table ?? parseSeriesTable(preview.content ?? '') ?? [];
  return head ? (
    <div className="calc-artifact-table-wrap" role="region" aria-label={caption}>
      <table className="calc-artifact-table">
        <thead><tr>{head.map((cell, i) => <th key={i} scope="col">{cell}</th>)}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>
  ) : preview.content ? <pre className="calc-artifact-series">{preview.content.slice(0, 4000)}</pre> : null;
}

function DriftNotice({ status, entry }: { status: Exclude<FreezeStatus, 'exact'>; entry?: FreezeEntry }) {
  const state = states[status];
  return (
    <p className={`calc-drift-notice is-${state.tone}`} role="status">
      <strong>{state.label}</strong>
      {entry && <> · <code>{entry.handle}</code> · 冻结 v{entry.frozenRev}
        {entry.currentRev !== undefined && ` · 当前 v${entry.currentRev}`}
        {entry.reason && ` · ${entry.reason}`}
      </>}
    </p>
  );
}

export function CalcBindingStrip({ bindings = [], verification, label = '冻结计算产物引用' }: {
  bindings?: readonly CalcArtifactBinding[] | undefined;
  verification?: CalcBindingsFreezeVerification | undefined;
  label?: string;
}) {
  const drift = verification?.entries.filter(entry => entry.status !== 'exact') ?? [];
  if (!bindings.length && (!verification || verification.status === 'exact')) return null;
  return (
    <div className="calc-binding-strip" role="region" aria-label={label}>
      <div className="calc-binding-row">
        {bindings.map(binding => {
          const status = drift.find(entry => entry.handle === binding.handle
            && entry.artifactId === binding.artifactId && entry.frozenRev === binding.artifactRev)?.status ?? 'exact';
          const state = states[status];
          return (
            <div key={`${binding.handle}:${binding.artifactRev}:${binding.outputSha256}`} className="calc-binding-unit">
              <span className={`calc-binding-badge is-${state.tone}`}
                title={`冻结出处 ${binding.handle} · v${binding.artifactRev} · SHA-256 ${binding.outputSha256}`}>
                <code className="calc-binding-handle">{binding.handle}</code>
                <span className="calc-binding-rev">v{binding.artifactRev}</span>
                <code className="calc-binding-hash">{binding.outputSha256.slice(0, 8)}</code>
                <span className="calc-binding-kind">{labels[binding.mediaKind]}</span>
                {binding.seriesSummary && <span className="calc-binding-series">{binding.seriesSummary.pointCount} 点 {binding.seriesSummary.unit}</span>}
                <span className={`calc-binding-state is-${state.tone}`}>{state.label}</span>
              </span>
              {status !== 'missing_keep_frozen' && <CalcArtifactPreview binding={binding} />}
            </div>
          );
        })}
      </div>
      {drift.map(entry => entry.status !== 'exact' &&
        <DriftNotice key={`${entry.handle}:${entry.artifactId}:${entry.frozenRev}`} status={entry.status} entry={entry} />)}
      {!drift.length && verification && verification.status !== 'exact' && <DriftNotice status={verification.status} />}
    </div>
  );
}
