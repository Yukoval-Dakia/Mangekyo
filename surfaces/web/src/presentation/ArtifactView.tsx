import { useEffect, useMemo, useRef, useState } from 'react';
import {
  interpolateReactiveText, isRecord, type Answer, type ArtifactAction, type ArtifactVisualMode,
  type Interaction, type InteractiveArtifact, type InteractiveNodeV2, type MangekyoBridge,
  type ViewNode,
} from '@mangekyo/presentation-runtime';
import {
  artifactNodes, compileArtifact, operationLocks,
  type ArtifactIntentV1, type ArtifactMount, type HostStateV1,
} from '../../../shared/presentation/index.ts';
import { requestId } from '../api.ts';
import MathText from '../math-text.tsx';
import { CalcBindingStrip, type CalcArtifactBinding, type CalcBindingsFreezeVerification } from './CalcBindingBadge.tsx';
import type { editorDrafts } from './editor-draft.ts';
import { CurveFigure, SceneFigure, type Reading } from './graphics.tsx';
import { Asset, Audition, type ResolveAsset } from './media.tsx';
import { pageDocState, PageDocStateProvider, usePageDocScope } from './page-doc-state.ts';
import { isPresetActive } from './native-kit-layout.ts';
import {
  AnnotatedTextNodeV2Renderer, ChecklistNodeV2Renderer, CompareTableNodeV2Renderer, GraphNodeV2Renderer,
  PivotActionsNodeV2Renderer, PlotNodeV2Renderer, PredictGateBar, TimelineNodeV2Renderer,
} from './NativeKit.tsx';
import { ShadowLoop } from './ShadowLoop.tsx';
import { resolveEffectiveVisualMode, useVisualMode } from './visual-mode.ts';
import './artifact.css';

export interface ArtifactViewProps {
  drafts?: typeof editorDrafts | undefined; unavailable?: Record<string, string> | undefined;
  saved?: Pick<ArtifactAction, 'answers' | 'trace'>[] | undefined; view: unknown; mount: ArtifactMount | null;
  hostState?: HostStateV1 | undefined; onAction: (request: ArtifactIntentV1) => void;
  onRangeChange?: ((id: string, index: number) => void) | undefined; hideTitle?: boolean | undefined;
  resolveAsset?: ResolveAsset; sessionId?: string | undefined;
  calcBindings?: readonly CalcArtifactBinding[] | undefined; calcVerification?: CalcBindingsFreezeVerification | undefined;
  visualMode?: ArtifactVisualMode | undefined; bridgeState?: Readonly<Record<string, unknown>> | undefined;
  calcSnapshots?: Readonly<Record<string, unknown>> | undefined; readOnly?: boolean | undefined;
  docScopeId?: string | undefined;
}

type MountedProps = Omit<ArtifactViewProps, 'mount'> & { mount: ArtifactMount };
type Control = Extract<ViewNode, { kind: 'range' | 'selection' | 'note' }>;

const fallbackText = (input: unknown) =>
  (isRecord(input) && typeof input.fallback === 'string' ? input.fallback.slice(0, 2048).trim() : '') || '此版本暂时无法显示互动内容。';

const initialAnswer = (n: Control): Answer =>
  n.kind === 'selection' ? { kind: 'selection', ids: [...n.selected] }
    : n.kind === 'range' ? { kind: 'quantity', value: n.values[n.initial]!, unit: n.unit } : { kind: 'text', text: '' };

function formatSavedAnswer(n: ViewNode | InteractiveNodeV2, a: Answer): string {
  if (a.kind === 'quantity') return `${a.value} ${a.unit}`;
  if (a.kind === 'text') return a.text;
  return n.kind === 'selection' ? n.items.filter(it => a.ids.includes(it.id)).map(it => `${it.label} (${it.id})`).join('、') : '';
}

const ignoreHistoryEdit = () => {};
const readStringArray = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];

function buildInitialDocState(view: InteractiveArtifact, externalState?: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  if (view.version === 2) {
    if (view.presets?.[0]?.values) Object.assign(base, view.presets[0].values);
    for (const sec of view.sections) {
      for (const n of sec.nodes) {
        if (n.kind === 'plot') {
          if (n.presets?.[0]?.values) Object.assign(base, n.presets[0].values);
          if (n.sliders) for (const s of n.sliders) base[s.id] = s.initial;
        } else if (n.kind === 'micro_canvas' && n.initialState) Object.assign(base, n.initialState);
      }
    }
  }
  return externalState ? { ...base, ...externalState } : base;
}

function restoreSavedTrace(saved?: Pick<ArtifactAction, 'answers' | 'trace'>[]): ArtifactAction['trace'] {
  let steps: Interaction[] = [];
  let omitted = 0;
  for (const entry of saved ?? []) {
    steps = [...steps.filter(s => !Object.hasOwn(entry.answers, s.nodeId)), ...entry.trace.steps];
    omitted = Math.max(omitted, entry.trace.omitted, steps.length - 128);
    steps = steps.slice(-128);
  }
  return { omitted, steps };
}

export function ArtifactView(props: ArtifactViewProps) {
  const { mount } = props;
  if (
    !mount || typeof mount.mountId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(mount.mountId) ||
    !Number.isSafeInteger(mount.stateRev) || mount.stateRev < 0
  ) return <p role="status">此活动当前不可用。</p>;
  return <Revision key={mount.mountId} {...props} mount={mount} />;
}

function Revision(props: MountedProps) {
  const { view, mount, hideTitle, calcBindings, calcVerification, visualMode } = props;
  const globalVisualMode = useVisualMode(visualMode);
  const [expandedInSimple, setExpandedInSimple] = useState(false);
  const result = useMemo(() => compileArtifact(view), [view]);
  // A malformed refresh of this revision must not unmount its local draft.
  const [previous, setPrevious] = useState<InteractiveArtifact | null>(null);
  useEffect(() => { if (result.ok) setPrevious(result.view); }, [result]);

  const definition = result.ok ? result.view : previous;
  if (!definition) {
    return (
      <section className="av-sheet" aria-label="活动文字版">
        <h2>活动文字版</h2>
        <p>{fallbackText(view)}</p>
        {(calcBindings?.length || calcVerification) && <CalcBindingStrip bindings={calcBindings} verification={calcVerification} />}
      </section>
    );
  }
  const effectiveMode = resolveEffectiveVisualMode(
    visualMode, definition.version === 2 ? definition.visualMode : undefined, globalVisualMode,
  );
  const hasComplexVisual = definition.version === 2 &&
    definition.sections.some(s => s.nodes.some(n => n.kind === 'micro_canvas' || n.kind === 'plot' || n.kind === 'graph'));
  if (effectiveMode === 'simple' && hasComplexVisual && !expandedInSimple) {
    return (
      <section className="av-sheet av-simple-card" aria-label={definition.title}>
        {!hideTitle && <h2>{definition.title}</h2>}
        <p className="av-simple-summary">{(definition.version === 2 && definition.simpleSummary) || definition.fallback}</p>
        <div className="av-simple-actions">
          <span className="av-tone-chip av-tone-muted">简洁纯文模式</span>
          <button type="button" className="tonal-button" onClick={() => setExpandedInSimple(true)}>展开交互图解</button>
        </div>
      </section>
    );
  }
  return (
    <Editor
      key={JSON.stringify([definition.id, definition.revision, mount.stateRev])} {...props}
      view={definition} alternative={result.ok ? undefined : definition.fallback}
    />
  );
}

function Editor(props: Omit<MountedProps, 'view' | 'visualMode'> & { view: InteractiveArtifact; alternative: string | undefined }) {
  const {
    mount, hostState, view, onAction, onRangeChange, hideTitle, resolveAsset: resolve, alternative,
    saved, unavailable, drafts, calcBindings, calcVerification, sessionId, bridgeState,
    calcSnapshots, readOnly, docScopeId,
  } = props;
  const inheritedScope = usePageDocScope();
  const symScopeId = docScopeId ?? inheritedScope?.scopeId ?? mount.mountId;
  const symStore = inheritedScope?.store ?? pageDocState;

  const locks = operationLocks(view, mount, hostState);
  for (const [id, reason] of Object.entries(unavailable ?? {})) locks.set(id, reason);

  const nodes = artifactNodes(view);
  const byId = new Map(nodes.map(n => [n.id, n]));
  const equivalents = new Set(nodes.filter(n => n.kind === 'stepControl').map(n => n.target));
  const stepTargets = new Map(
    nodes.flatMap(n => (n.kind === 'scene' ? n.objects.filter(o => o.kind === 'stepTarget').map(o => [o.id, o] as const) : [])),
  );

  const docState = useMemo(() => buildInitialDocState(view, bridgeState), [view, bridgeState]);
  const [selectedTab, selectTab] = useState<string>();
  const gateUnlocked = Boolean(docState.prediction || Object.keys(docState).some(k => k.endsWith(':prediction')));
  // SVG handlers can still fire inside a disabled fieldset. Historical state is never a write target.
  const bridge = useMemo<MangekyoBridge>(() => ({
    getState: () => ({ ...docState }),
    setState: ignoreHistoryEdit,
    submit: ignoreHistoryEdit,
  }), [docState]);

  const hiddenLayers = useMemo(() => new Set(readStringArray(docState.__hiddenLayers)), [docState.__hiddenLayers]);
  const highlightedIds = useMemo(() => new Set(readStringArray(docState.__highlightIds)), [docState.__highlightIds]);

  const effectiveCalcSnapshots = useMemo(
    () => ({ ...(view.version === 2 ? (view.calcSnapshots ?? {}) : {}), ...(calcSnapshots ?? {}) }),
    [view, calcSnapshots],
  );

  const draft = drafts?.get(mount);
  const [answers, setAnswers] = useState<Record<string, Answer>>(() =>
    draft?.answers ?? Object.assign(
      Object.fromEntries(
        nodes.filter((n): n is Control => n.kind === 'range' || n.kind === 'selection' || n.kind === 'note')
          .map(n => [n.id, initialAnswer(n)]),
      ),
      ...(saved ?? []).map(e => e.answers),
    ),
  );
  const latestAnswers = useRef(answers);
  const [restoredTrace] = useState(() => restoreSavedTrace(saved));
  const trace = useRef<ArtifactAction['trace']>(draft?.trace ?? restoredTrace);
  const pending = useRef(draft?.pending ?? new Map<string, Interaction>());
  const selected = (id: string) => (answers[id]?.kind === 'selection' ? answers[id].ids : []);

  function read(id: string): Reading {
    const range = byId.get(id) as Extract<ViewNode, { kind: 'range' }>;
    const a = answers[id];
    return { range, index: a?.kind === 'quantity' ? range.values.indexOf(a.value) : range.initial };
  }
  function record(step: Interaction) {
    if (trace.current.steps.length === 128) {
      trace.current.steps.shift();
      trace.current.omitted += 1;
    }
    trace.current.steps.push(step);
  }
  function update(id: string, value: Answer) {
    if (view.version === 2 || readOnly) return;
    const next = { ...latestAnswers.current, [id]: value };
    latestAnswers.current = next;
    drafts?.set(mount, { answers: next, trace: trace.current, pending: pending.current });
    setAnswers(next);
  }
  function settle(id: string) {
    const step = pending.current.get(id);
    if (!step) return;
    record(step);
    pending.current.delete(id);
  }
  function move(id: string, index: number, objectId?: string) {
    if (view.version === 2 || readOnly || locks.has(id)) return;
    const { range, index: currentIdx } = read(id);
    const value = range.values[Math.min(index, range.values.length - 1)]!;
    if (value === range.values[currentIdx]) return;
    const step = { kind: 'adjust' as const, nodeId: id, value, unit: range.unit };
    if (objectId) record({ ...step, objectId });
    else pending.current.set(id, step);
    update(id, { kind: 'quantity', value, unit: range.unit });
    onRangeChange?.(id, index);
  }
  function dispatch(action: Extract<ViewNode, { kind: 'action' }>) {
    if (view.version === 2 || readOnly || locks.has(action.id)) return;
    for (const id of pending.current.keys()) settle(id);
    const allowed = new Set(action.inputs);
    onAction({
      version: 1, requestId: requestId(), mountId: mount.mountId, baseStateRev: mount.stateRev,
      action: {
        version: 1, artifactId: view.id, revision: view.revision, nodeId: action.id, intent: action.intent,
        trace: { omitted: trace.current.omitted, steps: structuredClone(trace.current.steps.filter(s => allowed.has(s.nodeId))) },
        answers: structuredClone(Object.fromEntries(action.inputs.map(id => [id, answers[id]!]))),
      },
    });
  }

  function renderNode(n: ViewNode | InteractiveNodeV2, hideSingleLabel = false) {
    switch (n.kind) {
      case 'plot':
        return (
          <PlotNodeV2Renderer
            node={n} bridge={bridge} docState={docState} calcSnapshots={effectiveCalcSnapshots}
            hiddenLayers={hiddenLayers}
            globalDetents={view.version === 2 ? view.detents : undefined}
            globalLockedLayerIds={view.version === 2 ? view.predictGate?.lockedLayerIds : undefined}
            gateUnlocked={gateUnlocked} onSkipGate={ignoreHistoryEdit} onUnlockGate={ignoreHistoryEdit}
          />
        );
      case 'graph':
        return (
          <GraphNodeV2Renderer
            node={n} docState={docState} bridge={bridge} highlightedIds={highlightedIds}
          />
        );
      case 'annotatedText':
        return (
          <AnnotatedTextNodeV2Renderer
            node={n} bridge={bridge} docState={docState} highlightedIds={highlightedIds}
          />
        );
      case 'timeline':
        return <TimelineNodeV2Renderer node={n} bridge={bridge} docState={docState} />;
      case 'checklist':
        return <ChecklistNodeV2Renderer node={n} bridge={bridge} docState={docState} />;
      case 'pivot_actions':
        return <PivotActionsNodeV2Renderer node={n} docState={docState} hiddenLayers={hiddenLayers} />;
      case 'micro_canvas':
        return (
          <figure className="av-canvas-fallback">
            {!hideSingleLabel && <figcaption>{n.label}</figcaption>}
            <p>{n.fallback || view.fallback}</p>
          </figure>
        );
      case 'text':
        return <div className="av-text-node formatted-reply"><MathText text={interpolateReactiveText(n.text, docState)} /></div>;
      case 'steps':
        return <ol className="av-steps">{n.items.map((s, i) => <li key={i}>{s}</li>)}</ol>;
      case 'scene':
        return (
          <SceneFigure node={n} read={read} locks={locks} equivalents={equivalents}
            advance={(id, oid) => move(id, read(id).index + 1, oid)} />
        );
      case 'stepControl': {
        const obj = stepTargets.get(n.target)!;
        const { range, index } = read(obj.source);
        return (
          <button type="button" className="tonal-button" disabled={locks.has(range.id) || index + 1 >= range.values.length}
            onClick={() => move(range.id, index + 1, obj.id)}>{n.label}</button>
        );
      }
      case 'curve':
        return <CurveFigure node={n} reading={read(n.source)} />;
      case 'compare': {
        if ('dimensions' in n) return <CompareTableNodeV2Renderer node={n} docState={docState} highlightedIds={highlightedIds} />;
        const { index, range } = read(n.source);
        const locked = locks.has(n.id);
        return (
          <div className="av-compare" data-locked={locked ? 'true' : 'false'}>
            <div className="av-compare-head">{range.label}: {range.values[index]} {range.unit}</div>
            {locked ? (
              <p className="av-compare-lock">先完成预测，再查看「{n.learnerCurve.label}」与「{n.verifiedCurve.label}」是否分叉。</p>
            ) : (
              <dl className="av-compare-grid">
                <div><dt>{n.learnerCurve.label}</dt><dd>{n.learnerCurve.values[index]} {n.unit}</dd></div>
                <div><dt>{n.verifiedCurve.label}</dt><dd>{n.verifiedCurve.values[index]} {n.unit}</dd></div>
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
            <output>{n.values[index]} {n.unit}</output>
            <input
              type="range" disabled={locks.has(n.id)} min="0" max={n.values.length - 1} value={index}
              aria-valuetext={`${n.values[index]} ${n.unit}`} onChange={e => move(n.id, Number(e.target.value))}
              onPointerUp={() => settle(n.id)} onKeyUp={() => settle(n.id)} onBlur={() => settle(n.id)}
            />
          </label>
        );
      }
      case 'note': {
        const a = answers[n.id];
        return (
          <label>
            {n.label}
            <textarea rows={2} maxLength={4096} value={a?.kind === 'text' ? a.text : ''}
              onChange={e => update(n.id, { kind: 'text', text: e.target.value })} />
          </label>
        );
      }
      case 'selection': {
        const ids = selected(n.id);
        return (
          <fieldset>
            <legend>{n.label}</legend>
            <div className={`av-${n.layout}`}>
              {n.items.map((item, i) => {
                const on = ids.includes(item.id);
                return (
                  <button
                    key={item.id} type="button" data-object={item.id} aria-pressed={on}
                    aria-label={n.layout === 'passage' ? `第 ${i + 1} 字「${item.label}」后停顿` : `${n.label}第 ${i + 1} 格`}
                    onClick={() => {
                      record({ kind: 'toggle', nodeId: n.id, objectId: item.id, selected: !on });
                      const nextIds = n.items.filter(it => (it.id === item.id ? !on : ids.includes(it.id))).map(it => it.id);
                      update(n.id, { kind: 'selection', ids: nextIds });
                    }}
                  >
                    {item.label}{n.layout === 'passage' && <span aria-hidden="true">{on ? '／' : '·'}</span>}
                  </button>
                );
              })}
              {n.tail}
            </div>
            <output>
              {n.layout === 'passage'
                ? n.items.map(it => it.label + (ids.includes(it.id) ? '／' : '')).join('') + n.tail
                : `落点　${n.items.filter(it => ids.includes(it.id)).map(it => it.label).join('、') || '休止'}`}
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
            bpm={n.bpm} label={n.label}
            lanes={n.lanes.map(id =>
              (byId.get(id) as Extract<ViewNode, { kind: 'selection' }>).items.map(it => selected(id).includes(it.id)),
            )}
          />
        );
      case 'asset':
        return view.version === 1 && n.media === 'audio' && sessionId ? (
          <div className="av-audio">
            <ShadowLoop sessionId={sessionId} mountId={mount.mountId} nodeId={n.id} assetId={n.assetId} label={n.label} resolve={resolve} />
          </div>
        ) : <Asset id={n.assetId} label={n.label} media={n.media} resolve={resolve} />;
      case 'shadow':
        if (view.version === 2) return <p>{n.label}</p>;
        return (
          <div className="av-audio">
            <ShadowLoop sessionId={sessionId} mountId={mount.mountId} nodeId={n.id} label={n.label} lang={n.lang} />
          </div>
        );
      case 'action':
        return <button type="button" disabled={locks.has(n.id)} className="primary-button" onClick={() => dispatch(n)}>{n.label}</button>;
    }
  }

  if (alternative !== undefined) {
    return (
      <section className="av-sheet" aria-label="活动文字版">
        <h2>{view.title}</h2>
        <p>{alternative}</p>
        <h3>当前作答</h3>
        {nodes.map(n =>
          answers[n.id] && 'label' in n ? <p key={n.id}>{n.label} · {formatSavedAnswer(n, answers[n.id]!) || '未填写'}</p> : null,
        )}
        <p>互动内容暂不可用，恢复后可继续编辑。</p>
      </section>
    );
  }

  const sectionLayout = view.version === 2 ? (view.sectionLayout ?? 'stack') : 'stack';
  const isTabbed = sectionLayout === 'tabs' && view.sections.length > 1;
  const tab = selectedTab ?? docState.__activeTab;
  const activeTabId = isTabbed && view.sections.some(s => s.id === tab) ? tab : view.sections[0]?.id;
  const visibleSections = isTabbed ? view.sections.filter(s => s.id === activeTabId) : view.sections;

  const sheet = (
    <article
      className="av-sheet"
      data-version={view.version}
      data-section-layout={sectionLayout}
      data-sym-scope={symScopeId}
    >
      {!hideTitle && <h2><MathText text={view.title} /></h2>}
      {view.version === 2 && <small>历史图解 · 只读</small>}
      {view.version === 2 && view.presets && view.presets.length > 0 && (
        <div className="av-doc-presets" role="group" aria-label="场景预设">
          {view.presets.map(preset => (
            <button disabled key={preset.id} type="button" className="av-preset-chip" data-tone={preset.tone}
              aria-pressed={isPresetActive(preset, docState)}>{preset.label}</button>
          ))}
        </div>
      )}
      {view.version === 2 && view.predictGate && (
        <fieldset disabled>
          <PredictGateBar gate={view.predictGate} unlocked={gateUnlocked}
            onUnlock={ignoreHistoryEdit} onSkip={ignoreHistoryEdit} />
        </fieldset>
      )}
      {isTabbed && (
        <div className="av-section-tabs" role="tablist" aria-label="视角切换">
          {view.sections.map((s, idx) => (
            <button
              key={s.id} type="button" role="tab" className="av-section-tab" aria-selected={s.id === activeTabId}
              onClick={() => selectTab(s.id)}
              onKeyDown={e => {
                if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
                e.preventDefault();
                selectTab(view.sections[(idx + (e.key === 'ArrowRight' ? 1 : -1) + view.sections.length) % view.sections.length]!.id);
              }}
            >
              <span>{s.title}</span>
              {'badge' in s && s.badge && <span className="av-section-badge">{s.badge}</span>}
            </button>
          ))}
        </div>
      )}
      <div className={sectionLayout === 'split' && view.sections.length > 1 ? 'av-sections-split' : undefined}>
        {visibleSections.map(s => {
          const omitHeading =
            isTabbed || (view.sections.length === 1 && !hideTitle && s.title.trim() === view.title.trim());
          const summary = 'summary' in s ? s.summary : undefined;
          const badge = 'badge' in s ? s.badge : undefined;
          return (
            <section key={s.id} role={isTabbed ? 'tabpanel' : undefined} className={omitHeading ? 'av-section-headless' : undefined}>
              {!omitHeading && (
                <div className="av-section-head">
                  <h3>{s.title}</h3>
                  {badge && <span className="av-section-badge">{badge}</span>}
                </div>
              )}
              {summary && <p className="av-section-summary"><MathText text={summary} /></p>}
              <fieldset disabled={view.version === 2 || readOnly} className={`av-nodes av-${s.layout}`}>
                {s.nodes.map(n => {
                  const hideLabel =
                    (s.nodes.length === 1 && 'label' in n && typeof n.label === 'string' &&
                      (n.label.trim() === s.title.trim() || (!hideTitle && n.label.trim() === view.title.trim())));
                  return (
                    <div key={n.id} data-node={n.id}>
                      {renderNode(n, hideLabel)}
                      {locks.has(n.id) && <small>{locks.get(n.id)}</small>}
                    </div>
                  );
                })}
              </fieldset>
            </section>
          );
        })}
      </div>
      {(calcBindings?.length || calcVerification) && <CalcBindingStrip bindings={calcBindings} verification={calcVerification} />}
    </article>
  );
  if (inheritedScope?.scopeId === symScopeId) return sheet;
  return <PageDocStateProvider scopeId={symScopeId} store={symStore}>{sheet}</PageDocStateProvider>;
}
