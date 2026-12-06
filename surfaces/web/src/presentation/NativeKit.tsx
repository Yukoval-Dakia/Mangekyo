import { useMemo, useState, type ReactNode } from 'react';
import type {
  AnnotatedTextNodeV2,
  ChecklistNodeV2,
  CompareTableNodeV2,
  GraphNodeV2,
  MangekyoBridge,
  PivotActionsNodeV2,
  PlotNodeV2,
  PredictGateSpec,
  SemanticTone,
  TimelineNodeV2,
} from '@mangekyo/contracts/presentation';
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
const toneColor = (tone?: SemanticTone) => (tone ? TONE_COLOR[tone] : TONE_COLOR.primary);

function Figure({ cls, label, md, children }: { cls: string; label: string; md?: boolean; children: ReactNode }) {
  return (
    <figure className={`av-figure ${cls}`}>
      <figcaption className={md ? 'av-inline-md' : undefined}>{md ? <MathText text={label} /> : label}</figcaption>
      {children}
    </figure>
  );
}

function snapToDetent(value: number, min: number, max: number, detents?: readonly number[]) {
  const hit = detents?.find(d => Math.abs(value - d) <= (max - min) * 0.025);
  return hit === undefined ? { value, snapped: false } : { value: hit, snapped: true };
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
          onChange={e => setGuess(e.target.value)}
        />
        <button type="button" className="tonal-button" onClick={() => onUnlock(guess.trim() || '已完成直觉预测')}>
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
    return Object.fromEntries(
      sliders.map(s => [s.id, typeof saved[s.id] === 'number' && Number.isFinite(saved[s.id]) ? (saved[s.id] as number) : s.initial]),
    );
  });
  const [snappedIds, setSnappedIds] = useState<Record<string, boolean>>({});

  const commitParams = (patch: Record<string, number>) => {
    setParams(prev => {
      const next = { ...prev, ...patch };
      bridge.setState({ ...patch, [`${node.id}:params`]: next });
      return next;
    });
  };
  const updateParam = (id: string, nextVal: number, snapped: boolean) => {
    commitParams({ [id]: nextVal });
    setSnappedIds(prev => ({ ...prev, [id]: snapped }));
  };

  const [xMin, xMax] = node.axes.xDomain ?? [-5, 5];
  const [yMin, yMax] = node.axes.yDomain ?? [-5, 5];
  const W = 420;
  const H = 220;
  const PAD = 32;
  const sx = (x: number) => PAD + ((x - xMin) / (xMax - xMin || 1)) * (W - PAD * 2);
  const sy = (y: number) => H - PAD - ((y - yMin) / (yMax - yMin || 1)) * (H - PAD * 2);

  const lockedLayers = useMemo(
    () => (gateUnlocked || !node.predictGate ? new Set<string>() : new Set(node.predictGate.lockedLayerIds ?? ['verified'])),
    [gateUnlocked, node.predictGate],
  );

  const curves = useMemo(
    () =>
      node.series.map(s => {
        const pts: [number, number][] = [];
        if (s.data?.length) {
          for (const [x, y] of s.data) if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
        } else if (s.expr) {
          for (let i = 0; i <= 96; i++) {
            const x = xMin + ((xMax - xMin) * i) / 96;
            const y = evaluateMathExpr(s.expr, { ...params, x });
            if (Number.isFinite(y) && Math.abs(y) < 1e5) pts.push([x, y]);
          }
        }
        const d = pts
          .map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'} ${sx(x).toFixed(1)} ${Math.min(H - 6, Math.max(6, sy(y))).toFixed(1)}`)
          .join(' ');
        return { ...s, d, midVal: pts.length ? pts[Math.floor(pts.length / 2)]![1] : Number.NaN };
      }),
    [node.series, params, xMin, xMax, yMin, yMax],
  );

  return (
    <Figure cls="av-plot" label={node.label} md>
      {node.predictGate && <PredictGateBar gate={node.predictGate} unlocked={gateUnlocked} onUnlock={onUnlockGate} onSkip={onSkipGate} />}
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={node.label} className="av-plot-svg">
        {(node.regions ?? []).map(reg => {
          const rx1 = sx(reg.xRange ? reg.xRange[0] : xMin);
          const rx2 = sx(reg.xRange ? reg.xRange[1] : xMax);
          const ry1 = sy(reg.yRange ? reg.yRange[1] : yMax);
          const ry2 = sy(reg.yRange ? reg.yRange[0] : yMin);
          const x = Math.min(rx1, rx2);
          const y = Math.min(ry1, ry2);
          return (
            <g key={reg.id}>
              <rect x={x} y={y} width={Math.abs(rx2 - rx1)} height={Math.abs(ry2 - ry1)} fill={toneColor(reg.tone)} opacity="0.12" />
              {reg.label && (
                <text x={x + 6} y={y + 14} fill={toneColor(reg.tone)}>
                  {reg.label}
                </text>
              )}
            </g>
          );
        })}
        <rect x={PAD} y={PAD} width={W - PAD * 2} height={H - PAD * 2} fill="none" stroke="var(--outline-variant)" />
        {xMin <= 0 && xMax >= 0 && <line x1={sx(0)} y1={PAD} x2={sx(0)} y2={H - PAD} stroke="var(--outline)" strokeDasharray="3 3" />}
        {yMin <= 0 && yMax >= 0 && <line x1={PAD} y1={sy(0)} x2={W - PAD} y2={sy(0)} stroke="var(--outline)" strokeDasharray="3 3" />}
        {curves.map(
          c =>
            !lockedLayers.has(c.id) && (
              <path key={c.id} d={c.d} fill="none" stroke={toneColor(c.tone)} strokeWidth="2.4" strokeLinejoin="round" />
            ),
        )}
        {(node.annotations ?? []).map(ann => (
          <g key={ann.id}>
            <circle cx={sx(ann.x)} cy={sy(ann.y)} r="4" fill={toneColor(ann.tone)} />
            <text x={sx(ann.x) + 7} y={sy(ann.y) - 6} className="av-svg-value" fill={toneColor(ann.tone)}>
              {ann.text}
            </text>
          </g>
        ))}
        <text x={W - PAD} y={H - 8} textAnchor="end">
          {node.axes.xLabel ?? 'x'}
        </text>
        <text x={PAD} y={18}>
          {node.axes.yLabel ?? 'y'}
        </text>
      </svg>
      <div className="av-plot-legend">
        {curves.map(c => (
          <span key={c.id} className="av-legend-item">
            <i style={{ background: toneColor(c.tone) }} />
            <MathText text={c.label} />
            {Number.isFinite(c.midVal) && <small> ({c.midVal.toFixed(2)})</small>}
          </span>
        ))}
      </div>
      {sliders.length > 0 && (
        <div className="av-plot-sliders">
          {sliders.map(s => {
            const val = params[s.id] ?? s.initial;
            const detents = s.detents ?? globalDetents;
            const isSnapped = Boolean(snappedIds[s.id]);
            return (
              <label key={s.id} className="av-range av-range-v2">
                <span>
                  <MathText text={s.label} />
                </span>
                <output className={isSnapped ? 'av-detent-snapped' : ''}>
                  {val.toFixed(2).replace(/\.00$/, '')}
                  {s.unit ? ` ${s.unit}` : ''}
                  {isSnapped ? ' · 临界吸附' : ''}
                </output>
                <input
                  type="range"
                  min={s.min}
                  max={s.max}
                  step={s.step ?? (s.max - s.min) / 100}
                  value={val}
                  onChange={e => {
                    const snapped = snapToDetent(Number(e.target.value), s.min, s.max, detents);
                    updateParam(s.id, snapped.value, snapped.snapped);
                  }}
                />
                {detents && detents.length > 0 && (
                  <div className="av-detents-row">
                    {detents.map(d => (
                      <button key={d} type="button" className="av-detent-chip" onClick={() => updateParam(s.id, d, true)}>
                        吸附 {d}
                        {s.unit ?? ''}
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
          {node.presets.map(p => (
            <button
              key={p.id}
              type="button"
              className="av-preset-chip"
              onClick={() =>
                commitParams(
                  Object.fromEntries(
                    Object.entries(p.values).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1])),
                  ),
                )
              }
            >
              {p.label}
            </button>
          ))}
        </div>
      )}
    </Figure>
  );
}

export function GraphNodeV2Renderer({ node }: { readonly node: GraphNodeV2 }) {
  const positioned = useMemo(() => {
    const indeg = new Map(node.nodes.map(n => [n.id, 0]));
    const out = new Map(node.nodes.map(n => [n.id, [] as string[]]));
    for (const e of node.edges) {
      if (!out.has(e.from) || !indeg.has(e.to)) continue;
      out.get(e.from)!.push(e.to);
      indeg.set(e.to, indeg.get(e.to)! + 1);
    }
    const queue = node.nodes.filter(n => indeg.get(n.id) === 0).map(n => n.id);
    const level = new Map(queue.map(id => [id, 0]));
    for (let head = 0; head < queue.length; head++) {
      const curr = queue[head]!;
      const nextLv = (level.get(curr) ?? 0) + 1;
      for (const next of out.get(curr) ?? []) {
        level.set(next, Math.max(level.get(next) ?? 0, nextLv));
        const deg = indeg.get(next)! - 1;
        indeg.set(next, deg);
        if (deg === 0) queue.push(next);
      }
    }
    const layers = new Map<number, GraphNodeV2['nodes'][number][]>();
    for (const n of node.nodes) {
      const lv = level.get(n.id) ?? 0;
      layers.set(lv, [...(layers.get(lv) ?? []), n]);
    }
    const maxLv = Math.max(0, ...layers.keys());
    const W = Math.max(360, (maxLv + 1) * 165);
    const H = Math.max(140, Math.max(1, ...[...layers.values()].map(a => a.length)) * 74 + 32);
    const coords = new Map<string, { x: number; y: number }>();
    for (const [lv, arr] of layers) {
      const x = maxLv === 0 ? W / 2 : 86 + lv * ((W - 172) / maxLv);
      arr.forEach((item, idx) => coords.set(item.id, { x, y: ((idx + 1) * H) / (arr.length + 1) }));
    }
    return { W, H, coords };
  }, [node.nodes, node.edges]);

  return (
    <Figure cls="av-graph" label={node.label}>
      {node.invariants && node.invariants.length > 0 && (
        <div className="av-invariants">
          {node.invariants.map((inv, idx) => (
            <span key={idx} className="av-tone-chip av-tone-primary">
              {inv}
            </span>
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
              {e.label && (
                <text x={(from.x + to.x) / 2} y={(from.y + to.y) / 2 - 6} textAnchor="middle">
                  {e.label}
                </text>
              )}
            </g>
          );
        })}
        {node.nodes.map(n => {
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
    </Figure>
  );
}

export function AnnotatedTextNodeV2Renderer({ node, bridge }: { readonly node: AnnotatedTextNodeV2; readonly bridge: MangekyoBridge }) {
  const [activeSpan, setActiveSpan] = useState<string | null>(() => node.segments[0]?.spanId ?? null);
  const selected = node.segments.find(s => s.spanId === activeSpan);

  function renderParagraph(text: string, pIdx: number) {
    let pieces: Array<{ key: string; text: string; span?: AnnotatedTextNodeV2['segments'][number] }> = [{ key: `p-${pIdx}-0`, text }];
    for (const seg of node.segments) {
      if (!seg.text) continue;
      pieces = pieces.flatMap(piece => {
        if (piece.span || !piece.text.includes(seg.text!)) return [piece];
        const idx = piece.text.indexOf(seg.text!);
        const out: typeof pieces = [];
        if (idx > 0) out.push({ key: `${piece.key}-pre`, text: piece.text.slice(0, idx) });
        out.push({ key: `${piece.key}-${seg.spanId}`, text: seg.text!, span: seg });
        const tail = piece.text.slice(idx + seg.text!.length);
        if (tail) out.push({ key: `${piece.key}-post`, text: tail });
        return out;
      });
    }
    return (
      <p key={pIdx} className={`av-annotated-p av-format-${node.format}`}>
        {pieces.map(p =>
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
    <Figure cls="av-annotated" label={node.label}>
      <div className="av-annotated-body">{node.paragraphs.map(renderParagraph)}</div>
      {selected?.note && (
        <aside className="av-redpen-callout" role="note">
          <strong>{selected.text ?? selected.spanId}</strong>
          <p>{selected.note}</p>
        </aside>
      )}
    </Figure>
  );
}

export function CompareTableNodeV2Renderer({ node }: { readonly node: CompareTableNodeV2 }) {
  return (
    <Figure cls="av-compare-v2" label={node.label} md>
      <div className="av-table-wrap">
        <table className="av-compare-table">
          <thead>
            <tr>
              <th>维度</th>
              {node.items.map(item => (
                <th key={item.id} style={{ borderBottomColor: toneColor(item.tone) }} className="av-inline-md">
                  <MathText text={item.label} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {node.dimensions.map(dim => (
              <tr key={dim.id}>
                <th className="av-inline-md">
                  <MathText text={dim.label} />
                </th>
                {node.items.map(item => (
                  <td key={item.id} className="av-inline-md">
                    <MathText text={item.cells[dim.id] ?? '—'} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Figure>
  );
}

export function TimelineNodeV2Renderer({ node, bridge }: { readonly node: TimelineNodeV2; readonly bridge: MangekyoBridge }) {
  const [activeId, setActiveId] = useState<string>(node.events[0]?.id ?? '');
  return (
    <Figure cls="av-timeline" label={node.label} md>
      <ol className={`av-tl-list av-tl-${node.orientation ?? 'vertical'}`}>
        {node.events.map(ev => (
          <li key={ev.id} className={activeId === ev.id ? 'av-tl-active' : ''}>
            <button
              type="button"
              onClick={() => {
                setActiveId(ev.id);
                bridge.setState({ [`${node.id}:event`]: ev.id });
              }}
            >
              {ev.marker && (
                <span className="av-tl-marker" style={{ color: toneColor(ev.tone) }}>
                  {ev.marker}
                </span>
              )}
              <strong className="av-inline-md">
                <MathText text={ev.title} />
              </strong>
              {ev.detail && (
                <small className="av-inline-md">
                  <MathText text={ev.detail} />
                </small>
              )}
            </button>
          </li>
        ))}
      </ol>
    </Figure>
  );
}

export function ChecklistNodeV2Renderer({ node, bridge }: { readonly node: ChecklistNodeV2; readonly bridge: MangekyoBridge }) {
  const [checked, setChecked] = useState<Record<string, boolean>>(() => {
    const saved = bridge.getState()[`${node.id}:checked`];
    return Object.fromEntries(
      node.items.map(item => [
        item.id,
        saved && typeof saved === 'object' && Object.hasOwn(saved, item.id)
          ? Boolean((saved as Record<string, unknown>)[item.id])
          : Boolean(item.checked),
      ]),
    );
  });

  const toggle = (id: string) =>
    setChecked(prev => {
      const next = { ...prev, [id]: !prev[id] };
      bridge.setState({ [`${node.id}:checked`]: next });
      return next;
    });

  return (
    <Figure cls="av-checklist" label={node.label} md>
      <ul className="av-chk-list">
        {node.items.map(item => (
          <li key={item.id}>
            <label>
              <input type="checkbox" checked={Boolean(checked[item.id])} onChange={() => toggle(item.id)} />
              <span className="av-inline-md">
                <MathText text={item.title} />
              </span>
            </label>
            {item.detail &&
              (item.collapsible ? (
                <details>
                  <summary>展开要点</summary>
                  <div className="av-inline-md">
                    <MathText text={item.detail} />
                  </div>
                </details>
              ) : (
                <small className="av-inline-md">
                  <MathText text={item.detail} />
                </small>
              ))}
          </li>
        ))}
      </ul>
    </Figure>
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
        {node.actions.map(act => (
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
