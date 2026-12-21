import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  SymRoleTone, InlineNode, MkxOptions, MkxElement, MkxNode, MkxMetadata, ArtifactVisualMode,
} from '@mangekyo/contracts/presentation';
import {
  hasInline, isMkxRoot, isSymRoleTone, mapDollarMath, mkxSummary, resolveMkxValues,
  stripMkxToFallback, parseInline, parseMkx, validateMkxDocument,
} from '@mangekyo/presentation-runtime/mkx';
import { isRecord } from '../../shared/safe-values.ts';
import { PageDocStateProvider, sanitizeSymKey, usePageDocScope, usePageDocState, type SymValue } from '../page-doc-state.ts';
import { numeric, planScene, raw, type Scene, type Values } from './bindings.ts';
import { renderMathRuns } from '../../math-text.tsx';
import { renderMkxChildren, visibleStemText } from './MkxLayout.tsx';
import { binding, toggleState, type CaptureProps } from './capture.ts';
import { constrainSliders } from './MkxStage.tsx';
import { dragBindings } from './MkxDrag.tsx';
import { useClocks, type Clocks } from './clock.tsx';
import { usePresetTransition } from './transition.ts';
import './mkx.css';

export interface MkxBlockProps extends CaptureProps, MkxMetadata {
  textOnly?: boolean;
  source: string;
  streaming?: boolean | undefined;
  scopeId?: string | undefined;
  visualMode?: ArtifactVisualMode | undefined;
}

function prepare(source: string, options: MkxOptions) {
  const { streaming = false } = options;
  const doc = parseMkx(source, options);
  const captures: MkxElement[] = [];
  const inline = new Map<MkxNode, InlineNode[]>();
  const count = { marks: 0, notes: 0 };
  const roles: [string, SymRoleTone][] = [];
  const declarations = new Map<string, MkxElement>();
  const sliders = new Map<string, MkxElement>();
  const formulaSymSet = new Set<string>();
  let stageTransition: MkxElement['attrs'][string] | undefined;
  let hasClock = false;
  function visit(nodes: MkxNode[]) {
    for (const n of nodes) {
      if (n.kind === 'text' && hasInline(n.text, streaming)) {
        inline.set(n, parseInline(n.text, { streaming, mkx: true }, count));
      }
      if (n.kind !== 'element') continue;
      if (n.attrs.bindSlot) captures.push(n);
      if (n.tag === 'SymbolRole' && typeof n.attrs.sym === 'string' && isSymRoleTone(n.attrs.tone)) {
        roles.push([n.attrs.sym, n.attrs.tone]);
        if (sanitizeSymKey(n.attrs.sym) === n.attrs.sym) formulaSymSet.add(n.attrs.sym);
      }
      if (n.tag === 'Slider') {
        const bind = raw(n.attrs.bind);
        if (bind && !sliders.has(bind)) sliders.set(bind, n);
      }
      if (n.tag === 'Stage') stageTransition ??= n.attrs.transition;
      if (n.tag === 'State' || n.tag === 'Derive' || n.tag === 'Clock') {
        if (n.tag === 'Clock') hasClock = true;
        const name = raw(n.attrs.name ?? n.attrs.id);
        if (!sanitizeSymKey(name) || declarations.has(name)) doc.errors.push('Invalid state declaration');
        declarations.set(name, n);
        if (n.tag !== 'Clock' && sanitizeSymKey(name) === name) formulaSymSet.add(name);
      }
      // Drop only the annotation on invalid macros. The remaining TeX still passes the full validator.
      if (n.tag === 'Formula' && typeof n.attrs.expr === 'string') {
        n.attrs.expr = n.attrs.expr.replace(/\\sym\s*\{([^{}]*)\}\s*(?=\{)/g, (macro, key) =>
          sanitizeSymKey(key) === key ? macro : '',
        );
      }
      visit(n.children);
    }
  }
  visit(doc.children);
  if (!validateMkxDocument(doc, source, options).ok) return;
  const roots = doc.children.filter(isMkxRoot);
  const measure = roots.some(n => n.attrs.measure === 'wide') ? 'wide' :
    roots.some(n => n.attrs.measure === 'text') ? 'text' : undefined;
  if (!roots.length && !roles.length && !captures.length) return;
  const formulaSyms = [...formulaSymSet];
  return { doc, declarations, sliders, formulaSyms, roles, measure, inline, captures, stageTransition, hasClock };
}

type Model = NonNullable<ReturnType<typeof prepare>>;

function compute(model: Model, values: Readonly<Record<string, SymValue>>, clocks?: Clocks) {
  const { vars, pending } = resolveMkxValues(model.declarations, values, clocks, model.sliders);
  const display: Record<string, SymValue> = { ...vars };
  for (const [name, node] of model.declarations) {
    const value = values[name];
    if (node.tag === 'State' && value !== undefined && typeof value !== 'number') display[name] = value;
  }
  for (const [name, node] of pending) {
    if (node.tag === 'Derive' && values[name] !== undefined) display[name] = '—';
  }
  return { vars, display };
}

interface BodyProps {
  capture: CaptureProps | undefined;
  simple: boolean;
  model: Model;
  scopeId: string;
  streaming: boolean;
  fallback: string;
  heading?: string | undefined;
  accessibleDescription?: string | undefined;
}

function compactStem(value: string) {
  return mapDollarMath(
    value,
    part => part.replace(/\\\$/g, '$'),
    span => {
      const width = span.startsWith('$$') ? 2 : 1;
      return span.slice(width, -width).replace(/\\\\(?=[A-Za-z])/g, '\\');
    },
  ).join('').replace(/\s+/g, '');
}

const EMPTY_VARS: Values = Object.freeze(Object.create(null));

function Body({
  model, scopeId, streaming, fallback, heading, accessibleDescription, capture, simple,
}: BodyProps) {
  const { store, values, symRoles, activeSym, setActiveSym, setSymValues } = usePageDocState(scopeId);
  const baseVars = useMemo(() => (model.hasClock ? compute(model, values).vars : EMPTY_VARS), [model, values]);
  const { clocks, changeClock } = useClocks(model.declarations, baseVars, capture?.readOnly);
  useLayoutEffect(() => store.registerSymRoles(scopeId, model.roles), [store, scopeId, model.roles]);
  const initialVars = useMemo(() => compute(model, {}).vars, [model]);
  const { vars, display } = useMemo(() => {
    if (!capture) return compute(model, values, clocks);
    const controlled = { ...values };
    for (const node of model.captures) {
      const target = binding({ node, scene: { capture, vars: initialVars } });
      if (!target) continue;
      if (node.tag === 'Sim') {
        if (capture.readOnly && target.data.kind === 'sim-snapshot' && isRecord(target.data.inputs)) {
          for (const [key, val] of Object.entries(target.data.inputs)) {
            if (typeof val === 'number' || typeof val === 'boolean') controlled[key] = Number(val);
          }
        }
        continue;
      }
      if (!['Drag', 'Slider', 'Toggle'].includes(node.tag)) continue;
      const [first, second] = node.tag === 'Drag' ? dragBindings(node, initialVars) : [raw(node.attrs.bind)];
      if (!first) continue;
      if (node.tag === 'Toggle') controlled[first] = Number(toggleState(node, target).checked);
      if (node.tag === 'Slider' || node.tag === 'Drag') {
        const x = target.value === '' ? target.data.x : Number(target.value);
        if (typeof x === 'number') controlled[first] = x;
        else delete controlled[first];
        if (second) {
          if (typeof target.data.y === 'number') controlled[second] = target.data.y;
          else delete controlled[second];
        }
      }
    }
    return compute(model, controlled, clocks);
  }, [model, values, capture, clocks, initialVars]);
  const published = useRef<Record<string, SymValue>>({});
  const publishing = useRef(false);
  useLayoutEffect(() => {
    // Don't echo unrelated bus changes or fight another diagram publishing a same-named result.
    const patch: Record<string, SymValue> = Object.create(null);
    for (const [key, value] of Object.entries(display)) {
      if (values[key] === undefined || (value !== published.current[key] && values[key] !== value)) patch[key] = value;
    }
    published.current = display;
    if (!Object.keys(patch).length || publishing.current) return;
    // Two sibling diagrams can accidentally derive each other's inputs. Break synchronous feedback.
    publishing.current = true;
    queueMicrotask(() => { publishing.current = false; });
    setSymValues(patch);
  }, [display, values, setSymValues]);

  const transition = usePresetTransition(patch => {
    const next = { ...store.getSnapshot(scopeId).values, ...patch };
    setSymValues(compute(model, next, clocks).display);
  }, scopeId);

  function update(patch: Values, ms?: number) {
    if (capture?.readOnly) return;
    const next: Values = Object.create(null);
    for (const [name, value] of Object.entries(patch)) {
      if (model.declarations.get(name)?.tag === 'State' && Number.isFinite(value)) next[name] = value;
    }
    transition.apply(vars, next, ms);
  }

  const [choices, setChoices] = useState(() => new Map<string, string>());
  const scene: Scene = {
    repeats: new Map(), branches: new Map(), sliderRanges: new Map(), initialVars,
    clocks, changeClock, stageTransition: numeric(model.stageTransition, vars), cancelTransition: transition.cancel,
    inline: model.inline, formulaSyms: model.formulaSyms, vars, values, symRoles, activeSym, setActiveSym, update,
    scopeId, streaming, fallback, capture, simple,
  };
  const mountedChoices = planScene(model.doc.children, scene, choices, (key, value) => {
    setChoices(previous => new Map(previous).set(key, value));
  });
  // Preserve the local reset semantics of a prediction or nested tab when its parent unmounts.
  useLayoutEffect(() => {
    if (mountedChoices.size !== choices.size) setChoices(mountedChoices);
  }, [choices, mountedChoices]);
  constrainSliders(model.doc.children, scene);
  const visible = !simple && capture
    ? [heading, visibleStemText(model.doc, scene)].filter(Boolean).join(' ')
    : '';
  const target = accessibleDescription ? compactStem(accessibleDescription) : '';
  const covered = !simple && target.length > 0 && compactStem(visible).includes(target);
  const showDescription = Boolean(capture && accessibleDescription && (simple || !covered));
  return <>
    {showDescription && <p className={simple ? 'mkx-fallback' : 'visually-hidden'}>
      {accessibleDescription}
    </p>}
    {model.hasClock && capture?.readOnly && capture.mode === 'prompt' && <small>图示按初始时刻显示。</small>}
    {renderMkxChildren(model.doc, scene)}
  </>;
}

export function MkxBlock(props: MkxBlockProps) {
  const {
    source, id, title, fallback, streaming = false, scopeId, visualMode, mode = 'presentation', declaredSlots,
  } = props;
  const capture = mode === 'assessment' || mode === 'prompt' ? props : undefined;
  const simple = visualMode === 'simple' || !!props.textOnly;
  const scope = usePageDocScope();
  const local = useId();
  const key = scopeId || scope?.scopeId || local;
  const blockIdentity = JSON.stringify([key, id ?? '', mode]);
  const parsedModel = useMemo(
    () => simple && mode === 'presentation'
      ? undefined
      : prepare(source, { streaming, mode, ...(declaredSlots && { declaredSlots }) }),
    [simple, source, streaming, mode, declaredSlots],
  );
  const lastGoodModelRef = useRef<{ identity: string; model: Model } | undefined>(undefined);
  const lastGood = lastGoodModelRef.current?.identity === blockIdentity
    ? lastGoodModelRef.current.model
    : undefined;
  const model = simple && mode === 'presentation'
    ? undefined
    : parsedModel ?? (streaming ? lastGood : undefined);

  const committedRef = useRef({ identity: blockIdentity, source, streaming, epoch: 0 });
  const committed = committedRef.current;
  const identityChanged = committed.identity !== blockIdentity;
  const nonStreamingSwitch = !streaming && !committed.streaming && !identityChanged && committed.source !== source;
  const epoch = identityChanged || nonStreamingSwitch ? committed.epoch + 1 : committed.epoch;

  useLayoutEffect(() => {
    if (parsedModel) {
      lastGoodModelRef.current = { identity: blockIdentity, model: parsedModel };
    } else if (
      !streaming || (simple && mode === 'presentation') || lastGoodModelRef.current?.identity !== blockIdentity
    ) {
      lastGoodModelRef.current = undefined;
    }
    committedRef.current = { identity: blockIdentity, source, streaming, epoch };
  }, [blockIdentity, parsedModel, source, streaming, simple, mode, epoch]);

  const heading = mkxSummary(title);
  // Prompt summaries are already projected from the visible stem. Metadata
  // filtering would drop valid math, and re-parsing could expand folded notes.
  const description = (mode === 'prompt' ? fallback?.trim() : mkxSummary(fallback)) || heading || '（互动图解）';
  if (!model) return <p className="mkx-fallback">{description}</p>;

  const accessibleDescription = capture
    ? (mode === 'prompt' ? description : stripMkxToFallback(description))
    : undefined;
  const bodyKey = JSON.stringify([key, id ?? '', mode, !!capture?.readOnly, epoch]);
  const body = <Body key={bodyKey}
    scopeId={key} model={model} fallback={description} heading={heading}
    accessibleDescription={accessibleDescription} streaming={streaming} capture={capture} simple={simple} />;
  return (
    <article className="mkx" data-capture={capture && mode} data-measure={model.measure} data-mkx-id={id}
      data-sym-scope={key} aria-busy={streaming}>
      {heading && <h3>{renderMathRuns(heading, simple)}</h3>}
      {scope || scopeId ? body : <PageDocStateProvider key={epoch} scopeId={key}>{body}</PageDocStateProvider>}
    </article>
  );
}
