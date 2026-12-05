import { useMemo, useState } from 'react';
import type {
  AnnotatedTextNodeV2,
  CompareTableNodeV2,
  ChecklistNodeV2,
  GraphNodeV2,
  MangekyoBridge,
  PivotActionsNodeV2,
  PlotNodeV2,
  PredictGateSpec,
  SemanticTone,
  TimelineNodeV2,
} from '../../../shared/presentation/index.ts';
import MathText from '../math-text.tsx';
import { evaluateMathExpr } from './math-expr.ts';

const TONE_COLOR: Readonly<Record<SemanticTone, string>> = {
  primary: 'var(--primary, #1B6342)',
  accent: 'var(--tertiary, #875313)',
  warn: 'var(--tertiary, #875313)',
  positive: 'var(--pulse, #1F7A4D)',
  negative: 'var(--error, #B3261E)',
  muted: 'var(--outline, #757E77)',
};

function toneColor(tone?: SemanticTone): string {
  return tone ? TONE_COLOR[tone] : TONE_COLOR.primary;
}

function snapToDetent(value: number, min: number, max: number, detents?: readonly number[]): { value: number; snapped: boolean } {
  if (!detents?.length) return { value, snapped: false };
  const threshold = (max - min) * 0.025;
  for (const d of detents) {
    if (Math.abs(value - d) <= threshold) return { value: d, snapped: true };
  }
  return { value, snapped: false };
}

export function PredictGateBar({
  gate,
  unlocked,
  onUnlock,
  onSkip,
}: {
  readonly gate: PredictGateSpec;
  readonly unlocked: boolean;
  readonly onUnlock: (guess: string) => void;
  readonly onSkip: () => void;
}) {
  const [guess, setGuess] = useState('');
  if (unlocked) return null;
  return (
    <div className="av-predict-gate" role="region" aria-label="预测思考提示">
      <div className="av-predict-head">
        <span className="av-tone-chip av-tone-accent">先猜再看</span>
        <p>{gate.prompt}</p>
      </div>
      <div className="av-predict-controls">
        <input
          type="text"
          value={guess}
          maxLength={240}
          placeholder="写一句直觉猜测（选填）"
          aria-label="你的预测"
          onChange={(e) => setGuess(e.target.value)}
        />
        <button
          type="button"
          className="tonal-button"
          onClick={() => onUnlock(guess.trim() || '已完成直觉预测')}
        >
          验证猜想
        </button>
        <button type="button" className="text-button" onClick={onSkip}>
          跳过，直接看规律
        </button>
      </div>
    </div>
  );
}

export function PlotNodeV2Renderer({
  node,
  bridge,
  globalDetents,
  gateUnlocked,
  onUnlockGate,
  onSkipGate,
}: {
  readonly node: PlotNodeV2;
  readonly bridge: MangekyoBridge;
  readonly globalDetents?: readonly number[] | undefined;
  readonly gateUnlocked: boolean;
  readonly onUnlockGate: (guess: string) => void;
  readonly onSkipGate: () => void;
}) {
  const sliders = node.sliders ?? [];
  const [params, setParams] = useState<Record<string, number>>(() => {
    const saved = bridge.getState();
    const init: Record<string, number> = {};
    for (const s of sliders) {
      const prev = saved[s.id];
      init[s.id] = typeof prev === 'number' && Number.isFinite(prev) ? prev : s.initial;
    }
    return init;
  });
  const [snappedIds, setSnappedIds] = useState<Record<string, boolean>>({});

  const updateParam = (id: string, nextVal: number, snapped: boolean) => {
    setParams((prev) => {
      const next = { ...prev, [id]: nextVal };
      bridge.setState({ [id]: nextVal, [`${node.id}:params`]: next });
      return next;
    });
    setSnappedIds((prev) => ({ ...prev, [id]: snapped }));
  };

  const applyPreset = (values: Readonly<Record<string, number | string | boolean>>) => {
    setParams((prev) => {
      const next = { ...prev };
      for (const [k, v] of Object.entries(values)) {
        if (typeof v === 'number' && Number.isFinite(v)) next[k] = v;
      }
      bridge.setState({ ...next, [`${node.id}:params`]: next });
      return next;
    });
  };

  const [xMin, xMax] = node.axes.xDomain ?? [-5, 5];
  const [yMin, yMax] = node.axes.yDomain ?? [-5, 5];
  const W = 420;
  const H = 220;
  const PAD = 32;
  const sx = (x: number) => PAD + ((x - xMin) / (xMax - xMin || 1)) * (W - PAD * 2);
  const sy = (y: number) => H - PAD - ((y - yMin) / (yMax - yMin || 1)) * (H - PAD * 2);

  const lockedLayers = useMemo(() => {
    if (gateUnlocked || !node.predictGate) return new Set<string>();
    return new Set(node.predictGate.lockedLayerIds ?? ['verified']);
  }, [gateUnlocked, node.predictGate]);

  const curves = useMemo(() => {
    const SAMPLES = 96;
    return node.series.map((s) => {
      const pts: [number, number][] = [];
      if (s.data?.length) {
        for (const [x, y] of s.data) {
          if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
        }
      } else if (s.expr) {
        for (let i = 0; i <= SAMPLES; i++) {
          const x = xMin + ((xMax - xMin) * i) / SAMPLES;
          const y = evaluateMathExpr(s.expr, { ...params, x });
          if (Number.isFinite(y) && Math.abs(y) < 1e5) pts.push([x, y]);
        }
      }
      const d = pts
        .map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'} ${sx(x).toFixed(1)} ${Math.min(H - 6, Math.max(6, sy(y))).toFixed(1)}`)
        .join(' ');
      const midVal = pts.length ? pts[Math.floor(pts.length / 2)]![1] : Number.NaN;
      return { ...s, d, midVal };
    });
  }, [node.series, params, xMin, xMax, yMin, yMax]);

  const showZeroX = xMin <= 0 && xMax >= 0;
  const showZeroY = yMin <= 0 && yMax >= 0;

  return (
    <figure className="av-figure av-plot">
      <figcaption>
        <MathText text={node.label} />
      </figcaption>
      {node.predictGate && (
        <PredictGateBar
          gate={node.predictGate}
          unlocked={gateUnlocked}
          onUnlock={onUnlockGate}
          onSkip={onSkipGate}
        />
      )}
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={node.label} className="av-plot-svg">
        {(node.regions ?? []).map((reg) => {
          const rx1 = sx(reg.xRange ? reg.xRange[0] : xMin);
          const rx2 = sx(reg.xRange ? reg.xRange[1] : xMax);
          const ry1 = sy(reg.yRange ? reg.yRange[1] : yMax);
          const ry2 = sy(reg.yRange ? reg.yRange[0] : yMin);
          return (
            <g key={reg.id}>
              <rect
                x={Math.min(rx1, rx2)}
                y={Math.min(ry1, ry2)}
                width={Math.abs(rx2 - rx1)}
                height={Math.abs(ry2 - ry1)}
                fill={toneColor(reg.tone)}
                opacity="0.12"
              />
              {reg.label && (
                <text x={Math.min(rx1, rx2) + 6} y={Math.min(ry1, ry2) + 14} fill={toneColor(reg.tone)}>
                  {reg.label}
                </text>
              )}
            </g>
          );
        })}
        <rect x={PAD} y={PAD} width={W - PAD * 2} height={H - PAD * 2} fill="none" stroke="var(--outline-variant)" />
        {showZeroX && (
          <line x1={sx(0)} y1={PAD} x2={sx(0)} y2={H - PAD} stroke="var(--outline)" strokeDasharray="3 3" />
        )}
        {showZeroY && (
          <line x1={PAD} y1={sy(0)} x2={W - PAD} y2={sy(0)} stroke="var(--outline)" strokeDasharray="3 3" />
        )}
        {curves.map((c) => {
          if (lockedLayers.has(c.id)) return null;
          return (
            <path
              key={c.id}
              d={c.d}
              fill="none"
              stroke={toneColor(c.tone)}
              strokeWidth="2.4"
              strokeLinejoin="round"
            />
          );
        })}
        {(node.annotations ?? []).map((ann) => (
          <g key={ann.id}>
            <circle cx={sx(ann.x)} cy={sy(ann.y)} r="4" fill={toneColor(ann.tone)} />
            <text x={sx(ann.x) + 7} y={sy(ann.y) - 6} className="av-svg-value" fill={toneColor(ann.tone)}>
              {ann.text}
            </text>
          </g>
        ))}
        <text x={W - PAD} y={H - 8} textAnchor="end">{node.axes.xLabel ?? 'x'}</text>
        <text x={PAD} y={18}>{node.axes.yLabel ?? 'y'}</text>
      </svg>

      <div className="av-plot-legend">
        {curves.map((c) => (
          <span key={c.id} className="av-legend-item">
            <i style={{ background: toneColor(c.tone) }} />
            <MathText text={c.label} />
            {Number.isFinite(c.midVal) && <small> ({c.midVal.toFixed(2)})</small>}
          </span>
        ))}
      </div>

      {sliders.length > 0 && (
        <div className="av-plot-sliders">
          {sliders.map((s) => {
            const val = params[s.id] ?? s.initial;
            const detents = s.detents ?? globalDetents;
            const isSnapped = Boolean(snappedIds[s.id]);
            return (
              <label key={s.id} className="av-range av-range-v2">
                <span><MathText text={s.label} /></span>
                <output className={isSnapped ? 'av-detent-snapped' : ''}>
                  {val.toFixed(2).replace(/\.00$/, '')}{s.unit ? ` ${s.unit}` : ''}
                  {isSnapped ? ' · 临界吸附' : ''}
                </output>
                <input
                  type="range"
                  min={s.min}
                  max={s.max}
                  step={s.step ?? (s.max - s.min) / 100}
                  value={val}
                  onChange={(e) => {
                    const snapped = snapToDetent(Number(e.target.value), s.min, s.max, detents);
                    updateParam(s.id, snapped.value, snapped.snapped);
                  }}
                />
                {detents && detents.length > 0 && (
                  <div className="av-detents-row">
                    {detents.map((d) => (
                      <button
                        key={d}
                        type="button"
                        className="av-detent-chip"
                        onClick={() => updateParam(s.id, d, true)}
                      >
                        吸附 {d}{s.unit ?? ''}
                      </button>
                    ))}
                  </div>
                )}
              </label>
            );
          })}
        </div>
      )}

      {node.presets && node.presets.length > 0 && (
        <div className="av-presets" aria-label="预设情境">
          {node.presets.map((p) => (
            <button
              key={p.id}
              type="button"
              className="av-preset-chip"
              onClick={() => applyPreset(p.values)}
            >
              {p.label}
            </button>
          ))}
        </div>
      )}
    </figure>
  );
}

export function GraphNodeV2Renderer({ node }: { readonly node: GraphNodeV2 }) {
  const positioned = useMemo(() => {
    const indeg = new Map<string, number>();
    const out = new Map<string, string[]>();
    for (const n of node.nodes) {
      indeg.set(n.id, 0);
      out.set(n.id, []);
    }
    for (const e of node.edges) {
      if (out.has(e.from) && indeg.has(e.to)) {
        out.get(e.from)!.push(e.to);
        indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
      }
    }
    const level = new Map<string, number>();
    const queue = node.nodes.filter((n) => (indeg.get(n.id) ?? 0) === 0).map((n) => n.id);
    for (const id of queue) level.set(id, 0);
    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++]!;
      const currLv = level.get(curr) ?? 0;
      for (const next of out.get(curr) ?? []) {
        level.set(next, Math.max(level.get(next) ?? 0, currLv + 1));
        indeg.set(next, (indeg.get(next) ?? 1) - 1);
        if (indeg.get(next) === 0) queue.push(next);
      }
    }
    for (const n of node.nodes) {
      if (!level.has(n.id)) level.set(n.id, 0);
    }
    const layers = new Map<number, typeof node.nodes[number][]>();
    for (const n of node.nodes) {
      const lv = level.get(n.id) ?? 0;
      const arr = layers.get(lv) ?? [];
      arr.push(n);
      layers.set(lv, arr);
    }
    const maxLv = Math.max(0, ...layers.keys());
    const W = Math.max(360, (maxLv + 1) * 165);
    const maxRows = Math.max(1, ...[...layers.values()].map((arr) => arr.length));
    const H = Math.max(140, maxRows * 74 + 32);
    const coords = new Map<string, { x: number; y: number }>();
    for (const [lv, arr] of layers.entries()) {
      const x = 86 + lv * ((W - 172) / Math.max(1, maxLv));
      arr.forEach((item, idx) => {
        const y = ((idx + 1) * H) / (arr.length + 1);
        coords.set(item.id, { x: maxLv === 0 ? W / 2 : x, y });
      });
    }
    return { W, H, coords };
  }, [node.nodes, node.edges]);

  return (
    <figure className="av-figure av-graph">
      <figcaption>{node.label}</figcaption>
      {node.invariants && node.invariants.length > 0 && (
        <div className="av-invariants">
          {node.invariants.map((inv, idx) => (
            <span key={idx} className="av-tone-chip av-tone-primary">{inv}</span>
          ))}
        </div>
      )}
      <svg viewBox={`0 0 ${positioned.W} ${positioned.H}`} role="img" aria-label={node.label}>
        <defs>
          <marker id={`arr-${node.id}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--outline)" />
          </marker>
        </defs>
        {node.edges.map((e, idx) => {
          const from = positioned.coords.get(e.from);
          const to = positioned.coords.get(e.to);
          if (!from || !to) return null;
          const mx = (from.x + to.x) / 2;
          const my = (from.y + to.y) / 2 - 6;
          return (
            <g key={`${e.from}-${e.to}-${idx}`}>
              <line
                x1={from.x + 52}
                y1={from.y}
                x2={to.x - 52}
                y2={to.y}
                stroke={e.polarity === 'negative' ? 'var(--error)' : 'var(--outline)'}
                strokeWidth="1.8"
                markerEnd={e.directed === false ? undefined : `url(#arr-${node.id})`}
              />
              {e.label && <text x={mx} y={my} textAnchor="middle">{e.label}</text>}
            </g>
          );
        })}
        {node.nodes.map((n) => {
          const pt = positioned.coords.get(n.id);
          if (!pt) return null;
          return (
            <g key={n.id} transform={`translate(${pt.x}, ${pt.y})`}>
              <rect
                x="-64"
                y="-20"
                width="128"
                height="40"
                rx="12"
                fill="var(--surface-container-low)"
                stroke={toneColor(n.tone)}
                strokeWidth="2"
              />
              <text x="0" y="4" textAnchor="middle" className="av-svg-value">
                {n.label.length > 14 ? `${n.label.slice(0, 13)}…` : n.label}
              </text>
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

export function AnnotatedTextNodeV2Renderer({
  node,
  bridge,
}: {
  readonly node: AnnotatedTextNodeV2;
  readonly bridge: MangekyoBridge;
}) {
  const [activeSpan, setActiveSpan] = useState<string | null>(() => node.segments[0]?.spanId ?? null);
  const selected = node.segments.find((s) => s.spanId === activeSpan);

  function renderParagraph(text: string, pIdx: number) {
    let pieces: Array<{ key: string; text: string; span?: AnnotatedTextNodeV2['segments'][number] }> = [
      { key: `p-${pIdx}-0`, text },
    ];
    for (const seg of node.segments) {
      if (!seg.text) continue;
      const nextPieces: typeof pieces = [];
      for (const piece of pieces) {
        if (piece.span || !piece.text.includes(seg.text)) {
          nextPieces.push(piece);
          continue;
        }
        const idx = piece.text.indexOf(seg.text);
        if (idx > 0) nextPieces.push({ key: `${piece.key}-pre`, text: piece.text.slice(0, idx) });
        nextPieces.push({ key: `${piece.key}-${seg.spanId}`, text: seg.text, span: seg });
        const tail = piece.text.slice(idx + seg.text.length);
        if (tail) nextPieces.push({ key: `${piece.key}-post`, text: tail });
      }
      pieces = nextPieces;
    }
    return (
      <p key={pIdx} className={`av-annotated-p av-format-${node.format}`}>
        {pieces.map((p) =>
          p.span ? (
            <button
              key={p.key}
              type="button"
              className={`av-annotated-span av-span-${p.span.highlightTone ?? 'warn'}`}
              aria-pressed={activeSpan === p.span.spanId}
              onClick={() => {
                setActiveSpan(p.span!.spanId);
                bridge.setState({ [`${node.id}:span`]: p.span!.spanId });
              }}
            >
              {p.text}
            </button>
          ) : (
            <span key={p.key}>{p.text}</span>
          ),
        )}
      </p>
    );
  }

  return (
    <figure className="av-figure av-annotated">
      <figcaption>{node.label}</figcaption>
      <div className="av-annotated-body">
        {node.paragraphs.map((p, idx) => renderParagraph(p, idx))}
      </div>
      {selected?.note && (
        <aside className="av-redpen-callout" role="note">
          <strong>{selected.text ?? selected.spanId}</strong>
          <p>{selected.note}</p>
        </aside>
      )}
    </figure>
  );
}

export function CompareTableNodeV2Renderer({ node }: { readonly node: CompareTableNodeV2 }) {
  return (
    <figure className="av-figure av-compare-v2">
      <figcaption>{node.label}</figcaption>
      <div className="av-table-wrap">
        <table className="av-compare-table">
          <thead>
            <tr>
              <th>维度</th>
              {node.items.map((item) => (
                <th key={item.id} style={{ borderBottomColor: toneColor(item.tone) }}>{item.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {node.dimensions.map((dim) => (
              <tr key={dim.id}>
                <th>{dim.label}</th>
                {node.items.map((item) => (
                  <td key={item.id}>{item.cells[dim.id] ?? '—'}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

export function TimelineNodeV2Renderer({
  node,
  bridge,
}: {
  readonly node: TimelineNodeV2;
  readonly bridge: MangekyoBridge;
}) {
  const [activeId, setActiveId] = useState<string>(node.events[0]?.id ?? '');
  return (
    <figure className="av-figure av-timeline">
      <figcaption>{node.label}</figcaption>
      <ol className={`av-tl-list av-tl-${node.orientation ?? 'vertical'}`}>
        {node.events.map((ev) => (
          <li key={ev.id} className={activeId === ev.id ? 'av-tl-active' : ''}>
            <button
              type="button"
              onClick={() => {
                setActiveId(ev.id);
                bridge.setState({ [`${node.id}:event`]: ev.id });
              }}
            >
              {ev.marker && <span className="av-tl-marker" style={{ color: toneColor(ev.tone) }}>{ev.marker}</span>}
              <strong>{ev.title}</strong>
              {ev.detail && <small>{ev.detail}</small>}
            </button>
          </li>
        ))}
      </ol>
    </figure>
  );
}

export function ChecklistNodeV2Renderer({
  node,
  bridge,
}: {
  readonly node: ChecklistNodeV2;
  readonly bridge: MangekyoBridge;
}) {
  const [checked, setChecked] = useState<Record<string, boolean>>(() => {
    const saved = bridge.getState()[`${node.id}:checked`];
    const init: Record<string, boolean> = {};
    for (const item of node.items) {
      init[item.id] =
        saved && typeof saved === 'object' && Object.hasOwn(saved, item.id)
          ? Boolean((saved as Record<string, unknown>)[item.id])
          : Boolean(item.checked);
    }
    return init;
  });

  function toggle(id: string) {
    setChecked((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      bridge.setState({ [`${node.id}:checked`]: next });
      return next;
    });
  }

  return (
    <figure className="av-figure av-checklist">
      <figcaption>{node.label}</figcaption>
      <ul className="av-chk-list">
        {node.items.map((item) => (
          <li key={item.id}>
            <label>
              <input type="checkbox" checked={Boolean(checked[item.id])} onChange={() => toggle(item.id)} />
              <span>{item.title}</span>
            </label>
            {item.detail && (
              item.collapsible ? (
                <details><summary>展开要点</summary><p>{item.detail}</p></details>
              ) : (
                <small>{item.detail}</small>
              )
            )}
          </li>
        ))}
      </ul>
    </figure>
  );
}

export function PivotActionsNodeV2Renderer({
  node,
  onPivotAction,
}: {
  readonly node: PivotActionsNodeV2;
  readonly onPivotAction?: ((action: PivotActionsNodeV2['actions'][number]) => void) | undefined;
}) {
  return (
    <div className="av-pivot-actions" role="group" aria-label={node.label ?? '切换视角'}>
      {node.label && <small className="av-pivot-label">{node.label}</small>}
      <div className="av-pivot-row">
        {node.actions.map((act) => (
          <button
            key={act.id}
            type="button"
            className="av-pivot-chip"
            style={{ borderColor: toneColor(act.tone) }}
            onClick={() => onPivotAction?.(act)}
          >
            {act.label}
          </button>
        ))}
      </div>
    </div>
  );
}
