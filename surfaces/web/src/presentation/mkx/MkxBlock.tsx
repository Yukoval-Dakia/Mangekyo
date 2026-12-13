import { useId, useLayoutEffect, useMemo, useRef } from 'react';
import type { ArtifactVisualMode } from '@mangekyo/presentation-runtime';
import {
  hasInline, isMkxRoot, isSymRoleTone, type SymRoleTone, type InlineNode,
  mkxSummary, stripMkxToFallback, type MkxOptions, parseInline, parseMkx, validateMkxDocument, type MkxElement, type MkxNode,
} from '@mangekyo/presentation-runtime/mkx';
import { isRecord } from '../../shared/safe-values.ts';
import { PageDocStateProvider, sanitizeSymKey, usePageDocScope, usePageDocState, type SymValue } from '../page-doc-state.ts';
import { numeric, raw, type Scene, type Values } from './bindings.ts';
import { renderMathRuns } from '../../math-text.tsx';
import { renderMkxChildren } from './MkxLayout.tsx';
import { binding, toggleState, type CaptureProps } from './capture.ts';
import { dragBindings } from './MkxDrag.tsx';
import './mkx.css';

export interface MkxBlockProps extends CaptureProps {
  mode?: MkxOptions['mode'];
  textOnly?: boolean;
  source: string;
  id?: string | undefined;
  title?: string | undefined;
  fallback?: string | undefined;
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
  function visit(nodes: MkxNode[]) {
    for (const n of nodes) {
      if (n.kind === 'text' && hasInline(n.text, streaming)) {
        inline.set(n, parseInline(n.text, { streaming, mkx: true }, count));
      }
      if (n.kind !== 'element') continue;
      if (n.attrs.bindSlot) captures.push(n);
      if (n.tag === 'SymbolRole' && typeof n.attrs.sym === 'string' && isSymRoleTone(n.attrs.tone)) {
        roles.push([n.attrs.sym, n.attrs.tone]);
      }
      if (n.tag === 'State' || n.tag === 'Derive') {
        const name = raw(n.attrs.name ?? n.attrs.id);
        if (!sanitizeSymKey(name) || declarations.has(name)) doc.errors.push('Invalid state declaration');
        declarations.set(name, n);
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
  return roots.length || roles.length || captures.length ? { doc, declarations, roles, measure, inline, captures } : undefined;
}

type Model = NonNullable<ReturnType<typeof prepare>>;

function compute(model: Model, values: Readonly<Record<string, SymValue>>) {
  const vars: Values = Object.create(null);
  const pending = new Map(model.declarations);
  // Resolve forward references too. A cycle or undefined expression cannot keep the loop alive.
  while (pending.size) {
    const previous = pending.size;
    for (const [name, { tag, attrs }] of pending) {
      const current = tag === 'State' ? values[name] : undefined;
      const expr = tag === 'State' ? attrs.initial ?? attrs.value ?? '0' : attrs.expr ?? attrs.value;
      const value = typeof current === 'number' || typeof current === 'boolean' ? Number(current) : numeric(expr, vars, NaN);
      if (!Number.isFinite(value)) continue;
      vars[name] = value;
      pending.delete(name);
    }
    if (pending.size === previous) break;
  }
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
}

function Body({ model, scopeId, streaming, fallback, capture, simple }: BodyProps) {
  const { store, values, symRoles, activeSym, setActiveSym, setSymValues } = usePageDocState(scopeId);
  useLayoutEffect(() => store.registerSymRoles(scopeId, model.roles), [store, scopeId, model.roles]);
  const { vars, display } = useMemo(() => {
    if (!capture) return compute(model, values);
    const controlled = { ...values };
    const initial = compute(model, {}).vars;
    for (const node of model.captures) {
      const target = binding({ node, scene: { capture, vars: initial } });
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
      const [first, second] = node.tag === 'Drag' ? dragBindings(node, initial) : [raw(node.attrs.bind)];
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
    return compute(model, controlled);
  }, [model, values, capture]);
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

  function update(patch: Values) {
    if (capture?.readOnly) return;
    const next = { ...values };
    for (const [name, value] of Object.entries(patch)) {
      if (model.declarations.get(name)?.tag === 'State' && Number.isFinite(value)) next[name] = value;
    }
    setSymValues(compute(model, next).display);
  }

  const scene: Scene = {
    inline: model.inline, vars, values, symRoles, activeSym, setActiveSym, update, scopeId, streaming, fallback, capture, simple,
  };
  return renderMkxChildren(model.doc, scene);
}

export function MkxBlock(props: MkxBlockProps) {
  const { source, id, title, fallback, streaming = false, scopeId, visualMode, mode = 'presentation', declaredSlots } = props;
  const capture = mode === 'assessment' || mode === 'prompt' ? props : undefined;
  const simple = visualMode === 'simple' || !!props.textOnly;
  const scope = usePageDocScope();
  const local = useId();
  const key = scopeId || scope?.scopeId || local;
  const model = useMemo(() => simple && mode === 'presentation' ? undefined :
    prepare(source, { streaming, mode, ...(declaredSlots && { declaredSlots }) }), [simple, source, streaming, mode, declaredSlots]);
  const heading = mkxSummary(title);
  const description = mkxSummary(fallback) || heading || '（互动图解）';
  if (!model) return <p className="mkx-fallback">{description}</p>;

  const body = <Body key={capture ? JSON.stringify([key, source, !!capture.readOnly]) : key}
    scopeId={key} model={model} fallback={description}
    streaming={streaming} capture={capture} simple={simple} />;
  return (
    <article className="mkx" data-capture={capture && mode} data-measure={model.measure} data-mkx-id={id}
      data-sym-scope={key} aria-busy={streaming}>
      {heading && <h3>{renderMathRuns(heading, simple)}</h3>}
      {capture && <p className={simple ? 'mkx-fallback' : 'visually-hidden'}>{stripMkxToFallback(description)}</p>}
      {scope || scopeId ? body : <PageDocStateProvider scopeId={key}>{body}</PageDocStateProvider>}
    </article>
  );
}
