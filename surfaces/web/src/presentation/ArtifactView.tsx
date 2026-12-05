import { useEffect, useMemo, useRef, useState } from 'react';
import {
  artifactNodes,
  compileArtifact,
  operationLocks,
  type Answer,
  type ArtifactAction,
  type ArtifactIntentV1,
  type ArtifactMount,
  type ArtifactVisualMode,
  type HostStateV1,
  type Interaction,
  type InteractiveArtifact,
  type InteractiveNodeV2,
  type MangekyoBridge,
  type PivotActionsNodeV2,
  type ViewNode,
} from '../../../shared/presentation/index.ts';
import { requestId } from '../api.ts';
import { SceneFigure, CurveFigure, type Reading } from './graphics.tsx';
import type { editorDrafts } from './editor-draft.ts';
import { Asset, Audition, type ResolveAsset } from './media.tsx';
import { ShadowLoop } from './ShadowLoop.tsx';
import {
  CalcBindingStrip,
  extractCalcBindingsFromUnknown,
  type CalcArtifactBinding,
  type CalcBindingsFreezeVerification,
} from './CalcBindingBadge.tsx';
import {
  AnnotatedTextNodeV2Renderer,
  ChecklistNodeV2Renderer,
  CompareTableNodeV2Renderer,
  GraphNodeV2Renderer,
  PivotActionsNodeV2Renderer,
  PlotNodeV2Renderer,
  PredictGateBar,
  TimelineNodeV2Renderer,
} from './NativeKit.tsx';
import { MicroCanvasFrame } from './MicroCanvasFrame.tsx';
import { useVisualMode } from './visual-mode.ts';
import './artifact.css';

export interface ArtifactViewProps {
  drafts?: typeof editorDrafts | undefined;
  unavailable?: Record<string, string> | undefined;
  saved?: Pick<ArtifactAction, 'answers' | 'trace'>[] | undefined;
  view: unknown;
  mount: ArtifactMount | null;
  hostState?: HostStateV1 | undefined;
  onAction: (request: ArtifactIntentV1) => void;
  onRangeChange?: ((id: string, index: number) => void) | undefined;
  hideTitle?: boolean | undefined;
  resolveAsset?: ResolveAsset;
  /** 作品所属会话；示范音字节按会话从效果账本读取。 */
  sessionId?: string | undefined;
  calcBindings?: readonly CalcArtifactBinding[] | undefined;
  calcVerification?: CalcBindingsFreezeVerification | undefined;
  visualMode?: ArtifactVisualMode | undefined;
  bridgeState?: Readonly<Record<string, unknown>> | undefined;
  onBridgeStateChange?: ((patch: Readonly<Record<string, unknown>>) => void) | undefined;
  onBridgeSubmit?: ((capturePayload: Readonly<Record<string, unknown>>) => void) | undefined;
  onPivotAction?: ((action: PivotActionsNodeV2['actions'][number]) => void) | undefined;
  calcSnapshots?: Readonly<Record<string, unknown>> | undefined;
  readOnly?: boolean | undefined;
}

function fallback(input: unknown) {
  if (
    input &&
    typeof input === 'object' &&
    'fallback' in input &&
    typeof input.fallback === 'string'
  ) {
    const text = input.fallback.slice(0, 2048);
    if (text.trim()) return text;
  }
  return '此版本暂时无法显示互动内容。';
}
export function ArtifactView({
  view,
  mount,
  onAction,
  onRangeChange, hideTitle,
  resolveAsset,
  hostState, saved, unavailable, drafts,
  calcBindings, calcVerification,
  sessionId,
  visualMode,
  bridgeState,
  onBridgeStateChange,
  onBridgeSubmit,
  onPivotAction,
  calcSnapshots,
  readOnly,
}: ArtifactViewProps) {
  if (
    !mount ||
    typeof mount.mountId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(mount.mountId) ||
    !Number.isSafeInteger(mount.stateRev) ||
    mount.stateRev < 0
  )
    return <p role="status">此活动当前不可用。</p>;
  return (
    <Revision
      key={mount.mountId}
      drafts={drafts} unavailable={unavailable} saved={saved} view={view}
      mount={mount}
      sessionId={sessionId}
      hostState={hostState}
      onAction={onAction}
      onRangeChange={onRangeChange} hideTitle={hideTitle}
      resolve={resolveAsset}
      calcBindings={calcBindings}
      calcVerification={calcVerification}
      visualMode={visualMode}
      bridgeState={bridgeState}
      onBridgeStateChange={onBridgeStateChange}
      onBridgeSubmit={onBridgeSubmit}
      onPivotAction={onPivotAction}
      calcSnapshots={calcSnapshots}
      readOnly={readOnly}
    />
  );
}

function Revision({
  view,
  mount,
  hostState,
  onAction,
  onRangeChange, hideTitle,
  resolve, saved, unavailable, drafts,
  calcBindings, calcVerification,
  sessionId,
  visualMode,
  bridgeState,
  onBridgeStateChange,
  onBridgeSubmit,
  onPivotAction,
  calcSnapshots,
  readOnly,
}: {
  drafts: ArtifactViewProps["drafts"];
  saved: ArtifactViewProps["saved"];
  unavailable: ArtifactViewProps["unavailable"];
  view: unknown;
  mount: ArtifactMount;
  hostState: HostStateV1 | undefined;
  onAction: ArtifactViewProps['onAction'];
  onRangeChange: ArtifactViewProps['onRangeChange'];
  hideTitle: ArtifactViewProps['hideTitle'];
  resolve: ResolveAsset | undefined;
  calcBindings: ArtifactViewProps['calcBindings'];
  calcVerification: ArtifactViewProps['calcVerification'];
  sessionId: string | undefined;
  visualMode: ArtifactViewProps['visualMode'];
  bridgeState: ArtifactViewProps['bridgeState'];
  onBridgeStateChange: ArtifactViewProps['onBridgeStateChange'];
  onBridgeSubmit: ArtifactViewProps['onBridgeSubmit'];
  onPivotAction: ArtifactViewProps['onPivotAction'];
  calcSnapshots: ArtifactViewProps['calcSnapshots'];
  readOnly: ArtifactViewProps['readOnly'];
}) {
  const globalVisualMode = useVisualMode(visualMode);
  const [expandedInSimple, setExpandedInSimple] = useState(false);
  const result = useMemo(() => compileArtifact(view), [view]);
  const extractedCalc = useMemo(() => extractCalcBindingsFromUnknown(view), [view]);
  const effectiveCalcBindings = calcBindings ?? extractedCalc?.bindings;
  const effectiveCalcVerification = calcVerification ?? extractedCalc?.verification;
  // A malformed refresh of this revision must not unmount its local draft.
  const [previous, setPrevious] = useState<InteractiveArtifact | null>(null);
  useEffect(() => {
    if (result.ok) setPrevious(result.view);
  }, [result]);
  const definition = result.ok ? result.view : previous;
  if (!definition)
    return (
      <section className="av-sheet" aria-label="活动文字版">
        <h2>活动文字版</h2>
        <p>{fallback(view)}</p>
        {(effectiveCalcBindings?.length || effectiveCalcVerification) && (
          <CalcBindingStrip bindings={effectiveCalcBindings} verification={effectiveCalcVerification} />
        )}
      </section>
    );
  const effectiveMode = visualMode ?? (definition.version === 2 ? definition.visualMode : undefined) ?? globalVisualMode;
  const hasComplexVisual = definition.version === 2 && definition.sections.some((sec) =>
    sec.nodes.some((n) => n.kind === 'micro_canvas' || n.kind === 'plot' || n.kind === 'graph'),
  );
  if (effectiveMode === 'simple' && hasComplexVisual && !expandedInSimple) {
    return (
      <section className="av-sheet av-simple-card" aria-label={definition.title}>
        {!hideTitle && <h2>{definition.title}</h2>}
        <p className="av-simple-summary">
          {(definition.version === 2 && definition.simpleSummary) ? definition.simpleSummary : definition.fallback}
        </p>
        <div className="av-simple-actions">
          <span className="av-tone-chip av-tone-muted">简洁纯文模式</span>
          <button type="button" className="tonal-button" onClick={() => setExpandedInSimple(true)}>
            展开交互图解
          </button>
        </div>
      </section>
    );
  }
  return (
    <Editor
      key={JSON.stringify([definition.id, definition.revision, mount.stateRev])}
      mount={mount}
      sessionId={sessionId}
      hostState={hostState}
      drafts={drafts} unavailable={unavailable} saved={saved} view={definition}
      onAction={onAction}
      onRangeChange={onRangeChange} hideTitle={hideTitle}
      resolve={resolve}
      alternative={result.ok ? undefined : definition.fallback}
      calcBindings={effectiveCalcBindings}
      calcVerification={effectiveCalcVerification}
      bridgeState={bridgeState}
      onBridgeStateChange={onBridgeStateChange}
      onBridgeSubmit={onBridgeSubmit}
      onPivotAction={onPivotAction}
      calcSnapshots={calcSnapshots}
      readOnly={readOnly}
    />
  );
}

type Control = Extract<ViewNode, { kind: 'range' | 'selection' | 'note' }>;
function initial(n: Control): Answer {
  if (n.kind === 'selection') return { kind: 'selection', ids: [...n.selected] };
  if (n.kind === 'range') return { kind: 'quantity', value: n.values[n.initial]!, unit: n.unit };
  return { kind: 'text', text: '' };
}

function Editor({
  mount,
  hostState,
  view,
  onAction,
  onRangeChange, hideTitle,
  resolve,
  alternative, saved, unavailable, drafts,
  calcBindings, calcVerification,
  sessionId,
  bridgeState,
  onBridgeStateChange,
  onBridgeSubmit,
  onPivotAction,
  calcSnapshots,
  readOnly,
}: {
  drafts: ArtifactViewProps["drafts"];
  saved: ArtifactViewProps["saved"];
  unavailable: ArtifactViewProps["unavailable"];
  mount: ArtifactMount;
  hostState: HostStateV1 | undefined;
  alternative: string | undefined;
  view: InteractiveArtifact;
  onAction: ArtifactViewProps['onAction'];
  onRangeChange: ArtifactViewProps['onRangeChange'];
  hideTitle: ArtifactViewProps['hideTitle'];
  resolve: ResolveAsset | undefined;
  calcBindings: ArtifactViewProps['calcBindings'];
  calcVerification: ArtifactViewProps['calcVerification'];
  sessionId: string | undefined;
  bridgeState: ArtifactViewProps['bridgeState'];
  onBridgeStateChange: ArtifactViewProps['onBridgeStateChange'];
  onBridgeSubmit: ArtifactViewProps['onBridgeSubmit'];
  onPivotAction: ArtifactViewProps['onPivotAction'];
  calcSnapshots: ArtifactViewProps['calcSnapshots'];
  readOnly: ArtifactViewProps['readOnly'];
}) {
  const locks = operationLocks(view, mount, hostState);
  for (const [id, reason] of Object.entries(unavailable ?? {})) locks.set(id, reason);
  const nodes = artifactNodes(view);
  const bridgeStateRef = useRef<Record<string, unknown>>({ ...(bridgeState ?? {}) });
  useEffect(() => {
    if (bridgeState) bridgeStateRef.current = { ...bridgeStateRef.current, ...bridgeState };
  }, [bridgeState]);
  const [gateUnlocked, setGateUnlocked] = useState(false);
  const bridge = useMemo<MangekyoBridge>(() => ({
    getState: () => ({ ...bridgeStateRef.current }),
    setState: (patch) => {
      bridgeStateRef.current = { ...bridgeStateRef.current, ...patch };
      onBridgeStateChange?.(patch);
    },
    submit: (capturePayload) => {
      if (readOnly) return;
      onBridgeSubmit?.(capturePayload);
    },
  }), [onBridgeStateChange, onBridgeSubmit, readOnly]);
  const effectiveCalcSnapshots = useMemo(
    () => ({ ...(view.version === 2 ? (view.calcSnapshots ?? {}) : {}), ...(calcSnapshots ?? {}) }),
    [view, calcSnapshots],
  );
  const equivalents = new Set(nodes.filter((n) => n.kind === 'stepControl').map((n) => n.target));
  const stepTargets = new Map(
    nodes.flatMap((n) =>
      n.kind === 'scene'
        ? n.objects.filter((o) => o.kind === 'stepTarget').map((o) => [o.id, o] as const)
        : [],
    ),
  );
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const draft = drafts?.get(mount);
  const [answers, setAnswers] = useState<Record<string, Answer>>(() =>
    draft?.answers ?? Object.assign(Object.fromEntries(
      nodes
        .filter((n) => n.kind === 'range' || n.kind === 'selection' || n.kind === 'note')
        .map((n) => [n.id, initial(n)]),
    ), ...(saved ?? []).map(entry => entry.answers)),
  );
  const latestAnswers = useRef(answers);
  const selected = (id: string) => {
    const a = answers[id];
    return a?.kind === 'selection' ? a.ids : [];
  };
  function read(id: string): Reading {
    const range = byId.get(id) as Extract<ViewNode, { kind: 'range' }>;
    const a = answers[id];
    return { range, index: a?.kind === 'quantity' ? range.values.indexOf(a.value) : range.initial };
  }
  const [restoredTrace] = useState(() => {
    // Each receipt contains cumulative edits for its declared inputs.
    let steps: Interaction[] = [];
    let omitted = 0;
    for (const entry of saved ?? []) {
      const retained = steps.filter(step => !Object.hasOwn(entry.answers,step.nodeId));
      steps = [...retained,...entry.trace.steps];
      omitted = Math.max(omitted,entry.trace.omitted,steps.length-128);
      steps = steps.slice(-128);
    }
    return {omitted,steps};
  });
  const trace = useRef<ArtifactAction['trace']>(draft?.trace ?? restoredTrace);
  function record(step: Interaction) {
    if (trace.current.steps.length === 128) {
      trace.current.steps.shift();
      trace.current.omitted++;
    }
    trace.current.steps.push(step);
  }
  const pending = useRef(draft?.pending ?? new Map<string, Interaction>());
  function update(id: string, value: Answer) {
    const next = { ...latestAnswers.current, [id]: value };
    latestAnswers.current = next;
    drafts?.set(mount, { answers: next, trace: trace.current, pending: pending.current });
    setAnswers(next);
  }
  function settle(id: string) {
    const step = pending.current.get(id);
    if (step) {
      record(step);
      pending.current.delete(id);
    }
  }
  function move(id: string, index: number, objectId?: string) {
    if (locks.has(id)) return;
    const { range } = read(id);
    const value = range.values[Math.min(index, range.values.length - 1)]!;
    if (value === range.values[read(id).index]) return;
    const step = { kind: 'adjust' as const, nodeId: id, value, unit: range.unit };
    if (objectId) record({ ...step, objectId });
    else pending.current.set(id, step);
    update(id, { kind: 'quantity', value, unit: range.unit });
    onRangeChange?.(id, index);
  }
  function dispatch(action: Extract<ViewNode, { kind: 'action' }>) {
    if (locks.has(action.id)) return;
    for (const id of pending.current.keys()) settle(id);
    const allowed = new Set(action.inputs);
    const payload = Object.fromEntries(action.inputs.map((id) => [id, answers[id]!]));
    onAction({
      version: 1,
      requestId: requestId(),
      mountId: mount.mountId,
      baseStateRev: mount.stateRev,
      action: {
        version: 1,
        artifactId: view.id,
        revision: view.revision,
        nodeId: action.id,
        intent: action.intent,
        trace: {
          omitted: trace.current.omitted,
          steps: structuredClone(trace.current.steps.filter((step) => allowed.has(step.nodeId))),
        },
        answers: structuredClone(payload),
      },
    });
  }
  function render(n: ViewNode | InteractiveNodeV2) {
    switch (n.kind) {
      case 'plot':
        return (
          <PlotNodeV2Renderer
            node={n}
            bridge={bridge}
            globalDetents={view.version === 2 ? view.detents : undefined}
            gateUnlocked={gateUnlocked}
            onUnlockGate={(guess) => {
              setGateUnlocked(true);
              bridge.setState({ [`${n.id}:prediction`]: guess });
            }}
            onSkipGate={() => setGateUnlocked(true)}
          />
        );
      case 'graph':
        return <GraphNodeV2Renderer node={n} />;
      case 'annotatedText':
        return <AnnotatedTextNodeV2Renderer node={n} bridge={bridge} />;
      case 'timeline':
        return <TimelineNodeV2Renderer node={n} bridge={bridge} />;
      case 'checklist':
        return <ChecklistNodeV2Renderer node={n} bridge={bridge} />;
      case 'pivot_actions':
        return <PivotActionsNodeV2Renderer node={n} onPivotAction={onPivotAction} />;
      case 'micro_canvas':
        return (
          <MicroCanvasFrame
            node={n}
            bridge={bridge}
            calcSnapshots={effectiveCalcSnapshots}
            locked={Boolean(readOnly || locks.has(n.id))}
          />
        );
      case 'text':
        return <p>{n.text}</p>;
      case 'steps':
        return (
          <ol className="av-steps">
            {n.items.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
        );
      case 'scene':
        return (
          <SceneFigure
            node={n}
            read={read}
            locks={locks}
            equivalents={equivalents}
            advance={(id, objectId) => move(id, read(id).index + 1, objectId)}
          />
        );
      case 'stepControl': {
        const object = stepTargets.get(n.target)!;
        const { range, index } = read(object.source);
        return (
          <button
            type="button"
            className="tonal-button"
            disabled={locks.has(range.id) || index + 1 >= range.values.length}
            onClick={() => move(range.id, index + 1, object.id)}
          >
            {n.label}
          </button>
        );
      }
      case 'curve':
        return <CurveFigure node={n} reading={read(n.source)} />;
      case 'compare': {
        if ('dimensions' in n) {
          return <CompareTableNodeV2Renderer node={n} />;
        }
        const { index, range } = read(n.source);
        const locked = locks.has(n.id);
        const lv = n.learnerCurve.values[index];
        const vv = n.verifiedCurve.values[index];
        return (
          <div className="av-compare" data-locked={locked ? 'true' : 'false'}>
            <div className="av-compare-head">{range.label}: {range.values[index]} {range.unit}</div>
            {locked ? (
              <p className="av-compare-lock">先完成预测，再查看「{n.learnerCurve.label}」与「{n.verifiedCurve.label}」是否分叉。</p>
            ) : (
              <dl className="av-compare-grid">
                <div><dt>{n.learnerCurve.label}</dt><dd>{lv} {n.unit}</dd></div>
                <div><dt>{n.verifiedCurve.label}</dt><dd>{vv} {n.unit}</dd></div>
              </dl>
            )}
          </div>
        );
      }
      case 'range': {
        const { index } = read(n.id);
        return (
          <label className="av-range">
            {n.label}
            <output>
              {n.values[index]} {n.unit}
            </output>
            <input
              type="range"
              disabled={locks.has(n.id)}
              min="0"
              max={n.values.length - 1}
              value={index}
              aria-valuetext={n.values[index] + ' ' + n.unit}
              onChange={(e) => move(n.id, Number(e.target.value))}
              onPointerUp={() => settle(n.id)}
              onKeyUp={() => settle(n.id)}
              onBlur={() => settle(n.id)}
            />
          </label>
        );
      }
      case 'note': {
        const a = answers[n.id];
        return (
          <label>
            {n.label}
            <textarea
              rows={2}
              maxLength={4096}
              value={a?.kind === 'text' ? a.text : ''}
              onChange={(e) => update(n.id, { kind: 'text', text: e.target.value })}
            />
          </label>
        );
      }
      case 'selection': {
        const ids = selected(n.id);
        return (
          <fieldset>
            <legend>{n.label}</legend>
            <div className={'av-' + n.layout}>
              {n.items.map((item, i) => {
                const on = ids.includes(item.id);
                const toggle = () => {
                  record({ kind: 'toggle', nodeId: n.id, objectId: item.id, selected: !on });
                  update(n.id, {
                    kind: 'selection',
                    ids: n.items
                      .filter((it) => (it.id === item.id ? !on : ids.includes(it.id)))
                      .map((it) => it.id),
                  });
                };
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-object={item.id}
                    aria-label={
                      n.layout === 'passage'
                        ? `第 ${i + 1} 字「${item.label}」后停顿`
                        : n.label + '第 ' + (i + 1) + ' 格'
                    }
                    aria-pressed={on}
                    onClick={toggle}
                  >
                    {item.label}
                    {n.layout === 'passage' && <span aria-hidden="true">{on ? '／' : '·'}</span>}
                  </button>
                );
              })}
              {n.tail}
            </div>
            <output>
              {n.layout === 'passage'
                ? n.items.map((it) => it.label + (ids.includes(it.id) ? '／' : '')).join('') +
                  n.tail
                : '落点　' +
                  (n.items
                    .filter((it) => ids.includes(it.id))
                    .map((it) => it.label)
                    .join('、') || '休止')}
            </output>
            {ids.length > 0 && !locks.has(n.id) && (
              <button type="button" className="text-button" onClick={() => {
                for (const id of ids) record({ kind: 'toggle', nodeId: n.id, objectId: id, selected: false });
                update(n.id, { kind: 'selection', ids: [] });
              }}>清空重选</button>
            )}
          </fieldset>
        );
      }
      case 'listen':
        return (
          <Audition
            bpm={n.bpm}
            label={n.label}
            lanes={n.lanes.map((id) =>
              (byId.get(id) as Extract<ViewNode, { kind: 'selection' }>).items.map((it) =>
                selected(id).includes(it.id),
              ),
            )}
          />
        );
      case 'asset':
        if (n.media === 'audio' && sessionId) {
          return (
            <div className="av-audio">
              <ShadowLoop sessionId={sessionId} mountId={mount.mountId} nodeId={n.id} assetId={n.assetId} label={n.label} resolve={resolve} />
            </div>
          );
        }
        return <Asset id={n.assetId} label={n.label} media={n.media} resolve={resolve} />;
      case 'shadow':
        return (
          <div className="av-audio">
            <ShadowLoop sessionId={sessionId} mountId={mount.mountId} nodeId={n.id} label={n.label} lang={n.lang} />
          </div>
        );
      case 'action':
        return (
          <button
            type="button"
            disabled={locks.has(n.id)}
            className="primary-button"
            onClick={() => dispatch(n)}
          >
            {n.label}
          </button>
        );
    }
  }
  if (alternative !== undefined)
    return (
      <section className="av-sheet" aria-label="活动文字版">
        <h2>{view.title}</h2>
        <p>{alternative}</p>
        <h3>当前作答</h3>
        {nodes.map((n) => {
          const a = answers[n.id];
          if (!a || !('label' in n)) return null;
          const value =
            a.kind === 'quantity'
              ? a.value + ' ' + a.unit
              : a.kind === 'text'
                ? a.text
                : n.kind === 'selection'
                  ? n.items
                      .filter((item) => a.ids.includes(item.id))
                      .map((i) => i.label + ' (' + i.id + ')')
                      .join('、')
                  : '';
          return (
            <p key={n.id}>
              {n.label} · {value || '未填写'}
            </p>
          );
        })}
        <p>互动内容暂不可用，恢复后可继续编辑。</p>
      </section>
    );
  return (
    <article className="av-sheet" data-version={view.version}>
      {!hideTitle && <h2>{view.title}</h2>}
      {view.version === 2 && view.predictGate && (
        <PredictGateBar
          gate={view.predictGate}
          unlocked={gateUnlocked}
          onUnlock={(guess) => {
            setGateUnlocked(true);
            bridge.setState({ prediction: guess });
          }}
          onSkip={() => setGateUnlocked(true)}
        />
      )}
      {view.sections.map((s) => (
        <section key={s.id}>
          <h3>{s.title}</h3>
          <div className={'av-nodes av-' + s.layout}>
            {s.nodes.map((n) => (
              <div key={n.id} data-node={n.id}>
                {render(n)}
                {locks.has(n.id) && <small>{locks.get(n.id)}</small>}
              </div>
            ))}
          </div>
        </section>
      ))}
      {view.version === 2 && view.streamingState === 'streaming' && (
        <div className="av-streaming-foot" role="status">
          <span className="av-stream-dot" aria-hidden="true" />
          <span>正在渐进生成交互图解…</span>
        </div>
      )}
      {view.version === 2 && view.capture && view.capture.slots.length > 0 && !readOnly && onBridgeSubmit && (
        <div className="av-capture-bar">
          <button
            type="button"
            className="primary-button"
            onClick={() => bridge.submit(bridge.getState())}
          >
            提交当前交互作答
          </button>
        </div>
      )}
      {(calcBindings?.length || calcVerification) && (
        <CalcBindingStrip bindings={calcBindings} verification={calcVerification} />
      )}
    </article>
  );
}
