import { useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import {
  interpolateReactiveText, type AnnotatedTextNodeV2, type ChecklistNodeV2, type CompareTableNodeV2,
  type GraphNodeV2, type MangekyoBridge, type PivotActionsNodeV2, type PlotNodeV2, type PredictGateSpec,
  type SemanticTone, type TimelineNodeV2,
} from '@mangekyo/presentation-runtime';
import MathText from '../math-text.tsx';
import { evaluateMathExpr } from '../../../shared/presentation/math-expr.ts';
import {
  buildAxisTicks, formatReactiveScalar, formatTick, graphEdgeGeometry, isPresetActive,
  layoutGraph, readSketchPoints, resolveFieldRefPoints, roundScrubValue, scrubStepFor, sliceAnnotatedParagraph,
} from './native-kit-layout.ts';

type StateRec = Readonly<Record<string, unknown>>;
const TONE_COLOR: Readonly<Record<SemanticTone, string>> = {
  primary: 'var(--primary, #1B6342)', accent: 'var(--tertiary, #875313)', warn: 'var(--tertiary, #875313)',
  positive: 'var(--pulse, #1F7A4D)', negative: 'var(--error, #B3261E)', muted: 'var(--outline, #757E77)',
};
const toneColor = (tone?: SemanticTone) => (tone ? TONE_COLOR[tone] : TONE_COLOR.primary);
const LiveMd = ({ text, state }: { text: string; state: StateRec }) => <MathText text={interpolateReactiveText(text, state)} />;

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

export function PredictGateBar({ gate, unlocked, onUnlock, onSkip }: {
  readonly gate: PredictGateSpec; readonly unlocked: boolean;
  readonly onUnlock: (guess: string) => void; readonly onSkip: () => void;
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
        <input type="text" value={guess} maxLength={240} placeholder="写一句直觉猜测（选填）"
          aria-label="你的预测" onChange={e => setGuess(e.target.value)} />
        <button type="button" className="tonal-button" onClick={() => onUnlock(guess.trim() || '已完成直觉预测')}>验证猜想</button>
        <button type="button" className="text-button" onClick={onSkip}>跳过，直接看规律</button>
      </div>
    </div>
  );
}

export function PlotNodeV2Renderer({
  node, bridge, docState, calcSnapshots, hiddenLayers, onToggleLayer,
  globalDetents, globalLockedLayerIds, gateUnlocked, onUnlockGate, onSkipGate,
}: {
  readonly node: PlotNodeV2; readonly bridge: MangekyoBridge; readonly docState?: StateRec | undefined;
  readonly calcSnapshots?: StateRec | undefined; readonly hiddenLayers?: ReadonlySet<string> | undefined;
  readonly onToggleLayer?: ((layerId: string) => void) | undefined; readonly globalDetents?: readonly number[] | undefined;
  readonly globalLockedLayerIds?: readonly string[] | undefined; readonly gateUnlocked: boolean;
  readonly onUnlockGate: (guess: string) => void; readonly onSkipGate: () => void;
}) {
  const sliders = node.sliders ?? [];
  const [localFallback, setLocalFallback] = useState<Record<string, unknown>>({});
  const [localHidden, setLocalHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [snappedIds, setSnappedIds] = useState<Record<string, boolean>>({});
  const [snapAnnouncement, setSnapAnnouncement] = useState('');
  const stateSource: StateRec = docState ?? { ...bridge.getState(), ...localFallback };
  const effectiveHidden = hiddenLayers ?? localHidden;

  const params = useMemo<Record<string, number>>(() => {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(stateSource)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    for (const s of sliders) {
      const raw = stateSource[s.id];
      out[s.id] = typeof raw === 'number' && Number.isFinite(raw) ? raw : s.initial;
    }
    return out;
  }, [stateSource, sliders]);

  const commitState = (patch: Record<string, unknown>) => {
    if (docState === undefined) setLocalFallback(prev => ({ ...prev, ...patch }));
    bridge.setState(patch);
  };
  const updateParam = (id: string, label: string, unit: string | undefined, nextVal: number, snapped: boolean) => {
    commitState({ [id]: nextVal, [`${node.id}:params`]: { ...params, [id]: nextVal } });
    setSnappedIds(prev => ({ ...prev, [id]: snapped }));
    if (snapped) setSnapAnnouncement(`${label} 已吸附至临界值 ${Number(nextVal.toFixed(2))}${unit ? ` ${unit}` : ''}`);
  };
  const toggleLayer = (layerId: string) => {
    if (onToggleLayer) {
      onToggleLayer(layerId);
      return;
    }
    setLocalHidden(prev => {
      const next = new Set(prev);
      if (next.has(layerId)) next.delete(layerId);
      else next.add(layerId);
      return next;
    });
  };

  const [xMin, xMax] = node.axes.xDomain ?? [-5, 5];
  const [yMin, yMax] = node.axes.yDomain ?? [-5, 5];
  const [W, H, PAD_L, PAD_R, PAD_T, PAD_B] = [440, 236, 42, 18, 24, 28];
  const [plotW, plotH] = [W - PAD_L - PAD_R, H - PAD_T - PAD_B];
  const sx = (x: number) => PAD_L + ((x - xMin) / (xMax - xMin || 1)) * plotW;
  const sy = (y: number) => H - PAD_B - ((y - yMin) / (yMax - yMin || 1)) * plotH;

  const lockedLayers = useMemo(() => {
    if (gateUnlocked) return new Set<string>();
    const locked = new Set<string>(globalLockedLayerIds ?? []);
    if (node.predictGate) for (const id of node.predictGate.lockedLayerIds ?? ['verified']) locked.add(id);
    if (node.predictGate || globalLockedLayerIds?.length) {
      for (const layer of node.layers ?? []) if (layer.role === 'verified' || layer.gatedBy) locked.add(layer.id);
    }
    return locked;
  }, [gateUnlocked, node.predictGate, node.layers, globalLockedLayerIds]);

  const xTicks = useMemo(() => buildAxisTicks(xMin, xMax, 5), [xMin, xMax]);
  const yTicks = useMemo(() => buildAxisTicks(yMin, yMax, 5), [yMin, yMax]);

  const curves = useMemo(() => node.series.map(s => {
    const pts: [number, number][] = [];
    const fieldPts = s.fieldRef ? resolveFieldRefPoints(s.fieldRef, s.id, calcSnapshots) : [];
    if (fieldPts.length) pts.push(...fieldPts);
    else if (s.data?.length) {
      for (const [x, y] of s.data) if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
    } else if (s.expr) {
      for (let i = 0; i <= 96; i++) {
        const x = xMin + ((xMax - xMin) * i) / 96;
        const y = evaluateMathExpr(s.expr, { ...params, x });
        if (Number.isFinite(y) && Math.abs(y) < 1e5) pts.push([x, y]);
      }
    }
    const d = pts.map(([x, y], i) => {
      const py = Math.min(H - 6, Math.max(6, sy(y))).toFixed(1);
      return `${i === 0 ? 'M' : 'L'} ${sx(x).toFixed(1)} ${py}`;
    }).join(' ');
    return { ...s, d, midVal: pts.length ? pts[Math.floor(pts.length / 2)]![1] : Number.NaN };
  }), [node.series, calcSnapshots, params, xMin, xMax, yMin, yMax]);

  const sketchKey = `${node.id}:sketch`;
  const sketchEnabled = Boolean(node.predictSketch?.enabled);
  const sketchPoints = useMemo(() => readSketchPoints(stateSource[sketchKey]), [stateSource, sketchKey]);
  const sketchPath = useMemo(
    () => sketchPoints.map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${sx(x).toFixed(1)} ${sy(y).toFixed(1)}`).join(' '),
    [sketchPoints, xMin, xMax, yMin, yMax],
  );

  const handleSvgClick = (event: MouseEvent<SVGSVGElement>) => {
    if (!sketchEnabled || sketchPoints.length >= 6) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const svgX = ((event.clientX - rect.left) / rect.width) * W;
    const svgY = ((event.clientY - rect.top) / rect.height) * H;
    if (svgX < PAD_L || svgX > W - PAD_R || svgY < PAD_T || svgY > H - PAD_B) return;
    const dataX = Number((xMin + ((svgX - PAD_L) / plotW) * (xMax - xMin)).toFixed(3));
    const dataY = Number((yMin + ((H - PAD_B - svgY) / plotH) * (yMax - yMin)).toFixed(3));
    commitState({ [sketchKey]: [...sketchPoints, [dataX, dataY]] });
  };

  return (
    <Figure cls="av-plot" label={interpolateReactiveText(node.label, stateSource)} md>
      {node.predictGate && <PredictGateBar gate={node.predictGate} unlocked={gateUnlocked} onUnlock={onUnlockGate} onSkip={onSkipGate} />}
      {sketchEnabled && (
        <div className="av-sketch-bar" role="region" aria-label="直觉预测手绘">
          <span className="av-sketch-prompt">{node.predictSketch?.prompt ?? '在坐标系内点击 2–6 个点，先画出你的直觉预测曲线'}</span>
          <span className="av-tone-chip av-tone-muted">已标 {sketchPoints.length}/6 点</span>
          {sketchPoints.length > 0 && (
            <button type="button" className="text-button" onClick={() => commitState({ [sketchKey]: [] })}>清除重画</button>
          )}
          {!gateUnlocked && (node.predictGate || globalLockedLayerIds?.length) && sketchPoints.length >= 2 && (
            <button type="button" className="tonal-button" onClick={() => onUnlockGate('已完成坐标系手绘预测')}>用我的手绘解锁对比</button>
          )}
        </div>
      )}
      <div className="av-plot-stage">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={node.label}
          className={sketchEnabled ? 'av-plot-svg is-sketchable' : 'av-plot-svg'}
          onClick={sketchEnabled ? handleSvgClick : undefined}>
          {(node.regions ?? []).map(reg => {
            if (effectiveHidden.has(reg.id) || lockedLayers.has(reg.id)) return null;
            const [rx1, rx2] = [sx(reg.xRange ? reg.xRange[0] : xMin), sx(reg.xRange ? reg.xRange[1] : xMax)];
            const [ry1, ry2] = [sy(reg.yRange ? reg.yRange[1] : yMax), sy(reg.yRange ? reg.yRange[0] : yMin)];
            const [x, y] = [Math.min(rx1, rx2), Math.min(ry1, ry2)];
            return (
              <g key={reg.id}>
                <rect x={x} y={y} width={Math.abs(rx2 - rx1)} height={Math.abs(ry2 - ry1)} fill={toneColor(reg.tone)} opacity="0.12" />
                {reg.label && <text x={x + 6} y={y + 14} fill={toneColor(reg.tone)}>{reg.label}</text>}
              </g>
            );
          })}
          {xTicks.map((tick, idx) => {
            const tx = sx(tick);
            return (
              <g key={`xt-${idx}`}>
                <line x1={tx} y1={PAD_T} x2={tx} y2={H - PAD_B} stroke="var(--outline-variant)" opacity="0.32" strokeDasharray="2 3" />
                <line x1={tx} y1={H - PAD_B} x2={tx} y2={H - PAD_B + 4} stroke="var(--outline)" />
                <text x={tx} y={H - PAD_B + 15} textAnchor="middle" className="av-tick-label">{formatTick(tick)}</text>
              </g>
            );
          })}
          {yTicks.map((tick, idx) => {
            const ty = sy(tick);
            return (
              <g key={`yt-${idx}`}>
                <line x1={PAD_L} y1={ty} x2={W - PAD_R} y2={ty} stroke="var(--outline-variant)" opacity="0.32" strokeDasharray="2 3" />
                <line x1={PAD_L - 4} y1={ty} x2={PAD_L} y2={ty} stroke="var(--outline)" />
                <text x={PAD_L - 7} y={ty + 3.5} textAnchor="end" className="av-tick-label">{formatTick(tick)}</text>
              </g>
            );
          })}
          <rect x={PAD_L} y={PAD_T} width={plotW} height={plotH} fill="none" stroke="var(--outline-variant)" />
          {xMin <= 0 && xMax >= 0 && <line x1={sx(0)} y1={PAD_T} x2={sx(0)} y2={H - PAD_B} stroke="var(--outline)" strokeDasharray="3 3" />}
          {yMin <= 0 && yMax >= 0 && <line x1={PAD_L} y1={sy(0)} x2={W - PAD_R} y2={sy(0)} stroke="var(--outline)" strokeDasharray="3 3" />}
          {curves.map(c => !lockedLayers.has(c.id) && !effectiveHidden.has(c.id) && c.d && (
            <path key={c.id} d={c.d} fill="none" stroke={toneColor(c.tone)} strokeWidth="2.4" strokeLinejoin="round" />
          ))}
          {sketchPoints.length > 0 && (
            <g className="av-sketch-layer">
              {sketchPoints.length >= 2 && (
                <path d={sketchPath} fill="none" stroke="var(--tertiary, #875313)" strokeWidth="2.4"
                  strokeDasharray="6 4" strokeLinejoin="round" />
              )}
              {sketchPoints.map(([px, py], idx) => (
                <circle key={`sk-${idx}`} cx={sx(px)} cy={sy(py)} r="4.5"
                  fill="var(--tertiary, #875313)" stroke="var(--surface)" strokeWidth="1.5" />
              ))}
            </g>
          )}
          {(node.annotations ?? []).map(ann => (
            <g key={ann.id}>
              <circle cx={sx(ann.x)} cy={sy(ann.y)} r="4" fill={toneColor(ann.tone)} />
              <text x={sx(ann.x) + 7} y={sy(ann.y) - 6} className="av-svg-value" fill={toneColor(ann.tone)}>
                {interpolateReactiveText(ann.text, stateSource)}
              </text>
            </g>
          ))}
        </svg>
        <div className="av-plot-axes-overlay" aria-hidden="true">
          <span className="av-axis-label av-axis-y av-inline-md"><MathText text={node.axes.yLabel ?? 'y'} /></span>
          <span className="av-axis-label av-axis-x av-inline-md"><MathText text={node.axes.xLabel ?? 'x'} /></span>
        </div>
      </div>
      {node.layers && node.layers.length > 0 && (
        <div className="av-layer-bar" role="group" aria-label="图层显示控制">
          {node.layers.map(layer => {
            const isLocked = lockedLayers.has(layer.id);
            return (
              <button key={layer.id} type="button" className="av-layer-chip" disabled={isLocked}
                aria-pressed={!isLocked && !effectiveHidden.has(layer.id)} onClick={() => toggleLayer(layer.id)}>
                {isLocked ? `🔒 ${layer.label}` : layer.label}
              </button>
            );
          })}
        </div>
      )}
      <div className="av-plot-legend">
        {curves.map(c => (
          <span key={c.id} className={lockedLayers.has(c.id) || effectiveHidden.has(c.id) ? 'av-legend-item is-muted' : 'av-legend-item'}>
            <i style={{ background: toneColor(c.tone) }} /><MathText text={c.label} />
            {!lockedLayers.has(c.id) && Number.isFinite(c.midVal) && <small> ({c.midVal.toFixed(2)})</small>}
          </span>
        ))}
        {sketchPoints.length >= 2 && (
          <span className="av-legend-item"><i style={{ background: 'var(--tertiary, #875313)' }} /><span>我的直觉手绘</span></span>
        )}
      </div>
      <span className="visually-hidden" aria-live="polite">{snapAnnouncement}</span>
      {sliders.length > 0 && (
        <div className="av-plot-sliders">
          {sliders.map(s => {
            const val = params[s.id] ?? s.initial;
            const detents = s.detents ?? globalDetents;
            const isSnapped = Boolean(snappedIds[s.id]);
            const formattedVal = val.toFixed(2).replace(/\.00$/, '');
            const unitSuffix = s.unit ? ` ${s.unit}` : '';
            return (
              <label key={s.id} className="av-range av-range-v2">
                <span><MathText text={s.label} /></span>
                <output className={isSnapped ? 'av-detent-snapped' : ''}>{formattedVal}{unitSuffix}{isSnapped ? ' · 临界吸附' : ''}</output>
                <input
                  type="range" min={s.min} max={s.max} step={s.step ?? (s.max - s.min) / 100} value={val}
                  aria-valuetext={`${formattedVal}${unitSuffix}${isSnapped ? '，已吸附临界值' : ''}`}
                  onChange={e => {
                    const snapped = snapToDetent(Number(e.target.value), s.min, s.max, detents);
                    updateParam(s.id, s.label, s.unit, snapped.value, snapped.snapped);
                  }}
                />
                {detents && detents.length > 0 && (
                  <div className="av-detents-row">
                    {detents.map(d => (
                      <button key={d} type="button" className="av-detent-chip" onClick={() => updateParam(s.id, s.label, s.unit, d, true)}>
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
        <div className="av-presets" role="group" aria-label="预设情境">
          {node.presets.map(p => (
            <button key={p.id} type="button" className="av-preset-chip"
              aria-pressed={isPresetActive(p, stateSource)} onClick={() => commitState({ ...p.values })}>{p.label}</button>
          ))}
        </div>
      )}
    </Figure>
  );
}

export function GraphNodeV2Renderer({ node, docState, bridge, highlightedIds, onHighlight }: {
  readonly node: GraphNodeV2; readonly docState?: StateRec | undefined; readonly bridge?: MangekyoBridge | undefined;
  readonly highlightedIds?: ReadonlySet<string> | undefined; readonly onHighlight?: ((ids: readonly string[]) => void) | undefined;
}) {
  const positioned = useMemo(() => layoutGraph(node), [node]);
  const activateNode = (item: GraphNodeV2['nodes'][number]) => {
    onHighlight?.([item.id, ...(item.textSpanIds ?? [])]);
    bridge?.setState({ [`${node.id}:node`]: item.id, ...(item.stateChannel ? { [item.stateChannel]: item.id } : {}) });
  };
  return (
    <Figure cls="av-graph" label={node.label}>
      {node.invariants && node.invariants.length > 0 && (
        <div className="av-invariants">
          {node.invariants.map((inv, idx) => <span key={idx} className="av-tone-chip av-tone-primary">{inv}</span>)}
        </div>
      )}
      <div className="av-graph-scroll">
        <svg viewBox={`0 0 ${positioned.W} ${positioned.H}`} role="img" aria-label={node.label} data-layout={node.layout}>
          <defs>
            <marker id={`arr-${node.id}`} viewBox="0 0 10 10" refX="9" refY="5"
              markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--outline)" />
            </marker>
          </defs>
          {node.edges.map((e, idx) => {
            const from = positioned.coords.get(e.from);
            const to = positioned.coords.get(e.to);
            const geom = from && to ? graphEdgeGeometry(from, to) : null;
            if (!geom) return null;
            return (
              <g key={`${e.from}-${e.to}-${idx}`}>
                <line x1={geom.x1} y1={geom.y1} x2={geom.x2} y2={geom.y2} strokeWidth="1.8"
                  stroke={e.polarity === 'negative' ? 'var(--error)' : 'var(--outline)'}
                  markerEnd={e.directed === false ? undefined : `url(#arr-${node.id})`} />
                {e.label && (
                  <text x={geom.lx} y={geom.ly} textAnchor="middle" dominantBaseline="central"
                    paintOrder="stroke" stroke="var(--surface)" strokeWidth="4" strokeLinejoin="round">{e.label}</text>
                )}
              </g>
            );
          })}
          {node.nodes.map(n => {
            const pt = positioned.coords.get(n.id);
            if (!pt) return null;
            const isHighlighted = Boolean(
              highlightedIds?.has(n.id) || n.textSpanIds?.some(s => highlightedIds?.has(s)) ||
              (n.stateChannel && docState?.[n.stateChannel] === n.id),
            );
            return (
              <g key={n.id} transform={`translate(${pt.x}, ${pt.y})`} data-node-id={n.id} role="button" tabIndex={0}
                className={isHighlighted ? 'av-graph-node is-highlighted' : 'av-graph-node'}
                aria-pressed={isHighlighted} aria-label={n.label} onClick={() => activateNode(n)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    activateNode(n);
                  }
                }}>
                <title>{n.label}</title>
                {isHighlighted && (
                  <rect x="-68" y="-24" width="136" height="48" rx="15" fill="none"
                    stroke="var(--primary, #1B6342)" strokeWidth="2.5" className="av-graph-ring" />
                )}
                <rect x="-64" y="-20" width="128" height="40" rx="12" fill="var(--surface-container-low)"
                  stroke={toneColor(n.tone)} strokeWidth={isHighlighted ? '2.5' : '2'} />
                <text x="0" y="4" textAnchor="middle" className="av-svg-value">
                  {n.label.length > 14 ? `${n.label.slice(0, 13)}…` : n.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </Figure>
  );
}

function ScrubParamPill({ span, rawText, value, highlighted, onSelect, onStep }: {
  readonly span: AnnotatedTextNodeV2['segments'][number]; readonly rawText: string; readonly value: number;
  readonly highlighted: boolean; readonly onSelect: () => void; readonly onStep: (nextValue: number) => void;
}) {
  const paramKey = span.scrubParam!;
  const dragRef = useRef<{ startX: number; startVal: number; step: number } | null>(null);
  const step = scrubStepFor(value);
  const numMatch = /^-?\d+(?:\.\d+)?(.*)$/.exec(rawText.trim());
  const display = numMatch ? `${formatReactiveScalar(value)}${numMatch[1]!}` : `${rawText} ${formatReactiveScalar(value)}`;
  const nudge = (delta: number) => {
    onSelect();
    onStep(roundScrubValue(value + delta, step));
  };
  return (
    <span className={highlighted ? 'av-scrub-pill is-highlighted' : 'av-scrub-pill'} data-scrub-param={paramKey} data-span-id={span.spanId}>
      <button type="button" className="av-scrub-step" aria-label={`减小 ${paramKey}`} onClick={() => nudge(-step)}>−</button>
      <span
        className="av-scrub-drag" role="spinbutton" tabIndex={0} aria-label={`调节 ${paramKey}`} aria-valuenow={value}
        title="左右拖动或点击 ± 实时调参" onClick={onSelect}
        onPointerDown={(e: PointerEvent<HTMLSpanElement>) => {
          dragRef.current = { startX: e.clientX, startVal: value, step };
          e.currentTarget.setPointerCapture?.(e.pointerId);
          onSelect();
        }}
        onPointerMove={(e: PointerEvent<HTMLSpanElement>) => {
          const drag = dragRef.current;
          if (!drag) return;
          const next = roundScrubValue(drag.startVal + Math.round((e.clientX - drag.startX) / 8) * drag.step, drag.step);
          if (next !== value) onStep(next);
        }}
        onPointerUp={(e: PointerEvent<HTMLSpanElement>) => {
          if (!dragRef.current) return;
          dragRef.current = null;
          e.currentTarget.releasePointerCapture?.(e.pointerId);
        }}
        onKeyDown={(e: KeyboardEvent<HTMLSpanElement>) => {
          const dir = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
          if (!dir) return;
          e.preventDefault();
          onStep(roundScrubValue(value + dir * step, step));
        }}
      >{display}</span>
      <button type="button" className="av-scrub-step" aria-label={`增大 ${paramKey}`} onClick={() => nudge(step)}>+</button>
    </span>
  );
}

export function AnnotatedTextNodeV2Renderer({ node, bridge, docState, highlightedIds, onHighlight }: {
  readonly node: AnnotatedTextNodeV2; readonly bridge: MangekyoBridge; readonly docState?: StateRec | undefined;
  readonly highlightedIds?: ReadonlySet<string> | undefined; readonly onHighlight?: ((ids: readonly string[]) => void) | undefined;
}) {
  const [activeSpan, setActiveSpan] = useState<string | null>(() => node.segments[0]?.spanId ?? null);
  const stateSource = docState ?? bridge.getState();
  const selected = node.segments.find(s => s.spanId === activeSpan);
  const paragraphOffsets = useMemo(() => {
    const offsets: number[] = [];
    let cursor = 0;
    for (const para of node.paragraphs) {
      offsets.push(cursor);
      cursor += para.length + 1;
    }
    return offsets;
  }, [node.paragraphs]);
  const highlightSpan = (span: AnnotatedTextNodeV2['segments'][number]) =>
    onHighlight?.([span.spanId, ...(span.bindsObjectIds ?? [])]);
  const selectedNote = selected?.note ? interpolateReactiveText(selected.note, stateSource) : '';

  return (
    <Figure cls="av-annotated" label={node.label}>
      <div className="av-annotated-body">
        {node.paragraphs.map((text, pIdx) => (
          <p key={pIdx} className={`av-annotated-p av-format-${node.format}`}>
            {sliceAnnotatedParagraph(text, pIdx, paragraphOffsets[pIdx] ?? 0, node.paragraphs.length, node.segments).map(p => {
              const span = p.span;
              if (!span) {
                const liveText = interpolateReactiveText(p.text, stateSource);
                return node.format === 'math'
                  ? <span key={p.key} className="av-inline-md"><MathText text={liveText} /></span>
                  : <span key={p.key}>{liveText}</span>;
              }
              const isHighlighted = Boolean(highlightedIds?.has(span.spanId) || span.bindsObjectIds?.some(id => highlightedIds?.has(id)));
              if (span.scrubParam) {
                const rawState = stateSource[span.scrubParam];
                const parsed = Number.parseFloat(p.text);
                const numVal = typeof rawState === 'number' && Number.isFinite(rawState) ? rawState : Number.isFinite(parsed) ? parsed : 0;
                return (
                  <ScrubParamPill
                    key={p.key} span={span} rawText={p.text} value={numVal} highlighted={isHighlighted}
                    onSelect={() => {
                      setActiveSpan(span.spanId);
                      highlightSpan(span);
                    }}
                    onStep={nextVal => bridge.setState({ [span.scrubParam!]: nextVal })}
                  />
                );
              }
              const variantVal = span.variantField ? stateSource[span.variantField] : undefined;
              const labelText = variantVal != null ? formatReactiveScalar(variantVal) : interpolateReactiveText(p.text, stateSource);
              const bindHover = span.bindsObjectIds?.length ? () => highlightSpan(span) : undefined;
              return (
                <button
                  key={p.key} type="button" data-span-id={span.spanId} data-variant-field={span.variantField}
                  className={`av-annotated-span av-span-${span.highlightTone ?? 'warn'}${isHighlighted ? ' is-highlighted' : ''}`}
                  aria-pressed={activeSpan === span.spanId} onMouseEnter={bindHover} onFocus={bindHover}
                  onClick={() => {
                    setActiveSpan(span.spanId);
                    highlightSpan(span);
                    bridge.setState({ [`${node.id}:span`]: span.spanId });
                  }}
                >{node.format === 'math' ? <MathText text={labelText} /> : labelText}</button>
              );
            })}
          </p>
        ))}
      </div>
      {selected && selectedNote && (
        <aside className="av-redpen-callout" role="note">
          <strong>{selected.text ?? selected.spanId}</strong>
          {node.format === 'math' ? <div className="av-inline-md"><MathText text={selectedNote} /></div> : <p>{selectedNote}</p>}
        </aside>
      )}
    </Figure>
  );
}

export function CompareTableNodeV2Renderer({ node, docState, highlightedIds }: {
  readonly node: CompareTableNodeV2; readonly docState?: StateRec | undefined; readonly highlightedIds?: ReadonlySet<string> | undefined;
}) {
  const st = docState ?? {};
  const activeDim = typeof st.dimension === 'string' ? st.dimension : undefined;
  const activeItem = typeof st.activeItem === 'string' ? st.activeItem : undefined;
  const isItemActive = (id: string) => activeItem === id || Boolean(highlightedIds?.has(id));
  return (
    <Figure cls="av-compare-v2" label={interpolateReactiveText(node.label, st)} md>
      <div className="av-table-wrap">
        <table className="av-compare-table">
          <thead>
            <tr>
              <th>维度</th>
              {node.items.map(item => (
                <th key={item.id} style={{ borderBottomColor: toneColor(item.tone) }}
                  className={isItemActive(item.id) ? 'av-inline-md is-active' : 'av-inline-md'}>
                  <LiveMd text={item.label} state={st} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {node.dimensions.map(dim => (
              <tr key={dim.id} className={activeDim === dim.id || highlightedIds?.has(dim.id) ? 'is-active' : undefined}>
                <th className="av-inline-md"><LiveMd text={dim.label} state={st} /></th>
                {node.items.map(item => (
                  <td key={item.id} className={isItemActive(item.id) ? 'av-inline-md is-active' : 'av-inline-md'}>
                    <LiveMd text={item.cells[dim.id] ?? '—'} state={st} />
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

export function TimelineNodeV2Renderer({ node, bridge, docState }: {
  readonly node: TimelineNodeV2; readonly bridge: MangekyoBridge; readonly docState?: StateRec | undefined;
}) {
  const [localActiveId, setLocalActiveId] = useState<string>(node.events[0]?.id ?? '');
  const st = docState ?? bridge.getState();
  const stateEvent = st[`${node.id}:event`] ?? st.activeEvent;
  const activeId = typeof stateEvent === 'string' && node.events.some(ev => ev.id === stateEvent) ? stateEvent : localActiveId;
  return (
    <Figure cls="av-timeline" label={interpolateReactiveText(node.label, st)} md>
      <ol className={`av-tl-list av-tl-${node.orientation ?? 'vertical'}`}>
        {node.events.map(ev => {
          const isActive = activeId === ev.id;
          return (
            <li key={ev.id} className={isActive ? 'av-tl-active' : ''}>
              <button type="button" aria-current={isActive ? 'step' : undefined} onClick={() => {
                setLocalActiveId(ev.id);
                bridge.setState({ [`${node.id}:event`]: ev.id });
              }}>
                {ev.marker && <span className="av-tl-marker" style={{ color: toneColor(ev.tone) }}>{ev.marker}</span>}
                <strong className="av-inline-md"><LiveMd text={ev.title} state={st} /></strong>
                {ev.detail && <small className="av-inline-md"><LiveMd text={ev.detail} state={st} /></small>}
              </button>
            </li>
          );
        })}
      </ol>
    </Figure>
  );
}

export function ChecklistNodeV2Renderer({ node, bridge, docState }: {
  readonly node: ChecklistNodeV2; readonly bridge: MangekyoBridge; readonly docState?: StateRec | undefined;
}) {
  const [localChecked, setLocalChecked] = useState<Record<string, boolean>>({});
  const st = docState ?? bridge.getState();
  const savedMap = st[`${node.id}:checked`];
  const savedRec = savedMap && typeof savedMap === 'object' ? (savedMap as Record<string, unknown>) : undefined;
  const checked = useMemo(
    () => Object.fromEntries(node.items.map(item => [
      item.id,
      typeof st[item.id] === 'boolean' ? (st[item.id] as boolean)
        : savedRec && Object.hasOwn(savedRec, item.id) ? Boolean(savedRec[item.id])
        : docState === undefined && Object.hasOwn(localChecked, item.id) ? Boolean(localChecked[item.id])
        : Boolean(item.checked),
    ])),
    [node.items, st, savedRec, docState, localChecked],
  );
  const toggle = (id: string) => {
    const next = { ...checked, [id]: !checked[id] };
    if (docState === undefined) setLocalChecked(next);
    bridge.setState({ [`${node.id}:checked`]: next });
  };
  return (
    <Figure cls="av-checklist" label={interpolateReactiveText(node.label, st)} md>
      <ul className="av-chk-list">
        {node.items.map(item => (
          <li key={item.id}>
            <label>
              <input type="checkbox" checked={Boolean(checked[item.id])} onChange={() => toggle(item.id)} />
              <span className="av-inline-md"><LiveMd text={item.title} state={st} /></span>
            </label>
            {item.detail && (item.collapsible ? (
              <details><summary>展开要点</summary><div className="av-inline-md"><LiveMd text={item.detail} state={st} /></div></details>
            ) : <small className="av-inline-md"><LiveMd text={item.detail} state={st} /></small>)}
          </li>
        ))}
      </ul>
    </Figure>
  );
}

export function PivotActionsNodeV2Renderer({ node, docState, hiddenLayers, onPivotAction }: {
  readonly node: PivotActionsNodeV2; readonly docState?: StateRec | undefined;
  readonly hiddenLayers?: ReadonlySet<string> | undefined;
  readonly onPivotAction?: ((action: PivotActionsNodeV2['actions'][number]) => void) | undefined;
}) {
  return (
    <div className="av-pivot-actions" role="group" aria-label={node.label ?? '切换视角'}>
      {node.label && <small className="av-pivot-label">{node.label}</small>}
      <div className="av-pivot-row">
        {node.actions.map(act => {
          let pressed: boolean | undefined;
          if (act.actionKind === 'toggle_layer') {
            const layerId = typeof act.payload.layerId === 'string' ? act.payload.layerId
              : typeof act.payload.id === 'string' ? act.payload.id : '';
            if (layerId) pressed = !hiddenLayers?.has(layerId);
          } else if (act.actionKind === 'switch_dimension' && docState) {
            pressed = docState.activePivot === act.id ||
              (typeof act.payload.dimension === 'string' && docState.dimension === act.payload.dimension);
          }
          return (
            <button key={act.id} type="button" className="av-pivot-chip" aria-pressed={pressed}
              style={{ borderColor: toneColor(act.tone) }} onClick={() => onPivotAction?.(act)}>{act.label}</button>
          );
        })}
      </div>
    </div>
  );
}
