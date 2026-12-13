import { useState, type ReactNode } from 'react';
import { MKX_LAYOUT_TAGS, parseMkxPreset, parseMkxSyms, type MkxElement } from '@mangekyo/presentation-runtime/mkx';
import MathText from '../../math-text.tsx';
import { sanitizeSymKey } from '../page-doc-state.ts';
import { brush, format, numeric, raw, shown, text, type NodeProps, type Scene, type Values } from './bindings.ts';
import { MkxSimFrame } from './MkxSimFrame.tsx';
import { MkxStage } from './MkxStage.tsx';

function annotate(key: string, tex: string) {
  return sanitizeSymKey(key) === key ? `\\htmlData{sym=${key}}{${tex}}` : tex;
}

function formula({ attrs }: MkxElement, vars: Values) {
  const symbols = Object.entries(parseMkxSyms(raw(attrs.syms)) ?? {})
    .map(([key, tex]) => [key, tex.replace(/\\\\(?=[A-Za-z])/g, '\\')] as const)
    .filter(([, tex]) => tex.length)
    .sort((a, b) => b[1].length - a[1].length);
  // Scan once so a short symbol never rewrites another symbol's generated markup or TeX command.
  const source = raw(attrs.expr).replace(/\\\\(?=[A-Za-z])/g, '\\').replace(/[\r\n]+/g, ' ');
  let result = '';
  let i = 0;
  while (i < source.length) {
    const tail = source.slice(i);
    const macro = /^\\sym\s*\{([^{}]*)\}\s*\{/.exec(tail);
    if (macro) {
      const start = i + macro[0].length;
      let depth = 1;
      i = start;
      while (i < source.length && depth) {
        if (source[i] === '\\') i++;
        else if (source[i] === '{') depth++;
        else if (source[i] === '}') depth--;
        i++;
      }
      result += annotate(macro[1]!, source.slice(start, depth ? i : i - 1));
      continue;
    }
    const dynamic = /^\{\{([^{}]+)\}\}/.exec(tail) ??
      (/[=+\-*/]/.test(source[i - 1] ?? '') ? /^\{([^{}]+)\}/.exec(tail) : null);
    const value = dynamic && numeric(dynamic[1], vars, NaN);
    if (dynamic && value !== null && Number.isFinite(value)) {
      result += format(value);
      i += dynamic[0].length;
      continue;
    }
    const symbol = symbols.find(([, body]) => tail.startsWith(body) &&
      !(/^\\[A-Za-z]+$/.test(body) && /[A-Za-z]/.test(tail[body.length] ?? '')));
    if (symbol) {
      result += annotate(symbol[0], symbol[1]);
      i += symbol[1].length;
      continue;
    }
    const token = /^\\(?:[A-Za-z]+|.)/.exec(tail)?.[0] ?? source[i]!;
    result += token;
    i += token.length;
  }
  // Keep the entire expression within a single math span, even with malicious delimiters.
  return result.replace(/\$/g, '\\textdollar{}').replace(/\\([()[\]])/g, '$1').replace(/[\r\n]/g, ' ');
}

function children(node: MkxElement, scene: Scene) {
  return node.children.map((n, i) => {
    if (n.kind === 'element') return <MkxLayout key={i} node={n} scene={scene} />;
    if (n.kind === 'expr') return text(n, scene.vars);
    return n.text.trim() ? n.text : null;
  });
}

function Navigation({ node, scene }: NodeProps) {
  const { vars } = scene;
  const step = node.tag === 'Stepper';
  const options = node.children.filter((n): n is MkxElement =>
    n.kind === 'element' && n.tag === (step ? 'Step' : 'Tab') && shown(n, vars));
  const bind = raw(node.attrs.bind);
  const [picked, pick] = useState<string>();
  const values = options.map((n, i) => text(n.attrs.value, vars) || String(i));
  const selected = bind in vars ? String(vars[bind]) : picked ?? text(node.attrs.active, vars);
  const index = Math.max(0, values.indexOf(selected));
  function select(i: number) {
    pick(values[i]);
    if (bind) scene.update({ [bind]: Number(values[i]) });
  }
  return <>
    <div className="mkx-choices" role="group" aria-label={step ? '步骤' : '切换视图'}>
      {options.map((n, i) => {
        const events = brush(n, scene);
        return (
          <button type="button" key={i} {...events} onKeyDown={undefined} aria-pressed={i === index}
            onClick={e => {
              events.onClick?.(e);
              select(i);
            }}>
            {step && <b>{i + 1}</b>}{text(n.attrs.label ?? n.attrs.title, vars) || (step ? '' : values[i])}
          </button>
        );
      })}
    </div>
    {options[index] && <MkxLayout key={index} node={options[index]} scene={scene} />}
    {step && <div className="mkx-choices">
      <button type="button" disabled={!index} onClick={() => select(index - 1)}>上一步</button>
      <button type="button" disabled={index >= options.length - 1} onClick={() => select(index + 1)}>下一步</button>
    </div>}
  </>;
}

function Prediction({ node, scene }: NodeProps) {
  const [open, setOpen] = useState(false);
  return <>
    <strong>{text(node.attrs.prompt, scene.vars) || '先想一想，会发生什么？'}</strong>
    {open ? <div>{text(node.attrs.reveal, scene.vars)}{children(node, scene)}</div> :
      <div className="mkx-choices">
        <button type="button" onClick={() => setOpen(true)}>揭示</button>
        <button type="button" onClick={() => setOpen(true)}>跳过</button>
      </div>}
  </>;
}

function preset(input: string, vars: Values) {
  const patch: Values = Object.create(null);
  for (const [key, expr] of Object.entries(parseMkxPreset(input) ?? {})) {
    patch[key] = numeric(expr, vars, NaN);
  }
  return patch;
}

function Control({ node, scene }: NodeProps) {
  const { tag, attrs: a } = node;
  const { vars, update } = scene;
  const bind = raw(a.bind);
  const label = text(a.label ?? a.title, vars) || bind;
  const value = vars[bind] ?? numeric(a.value ?? a.checked, vars);
  if (tag === 'Preset') {
    const patch = preset(raw(a.set ?? a.values), vars);
    return <button type="button" onClick={() => update(patch)}>
      {label || children(node, scene)}
    </button>;
  }
  if (tag === 'Toggle') {
    return <label><input type="checkbox" checked={!!value} onChange={e => update({ [bind]: Number(e.target.checked) })} />
      {label}</label>;
  }
  return <label>
    <span>{label}</span><output>{format(value)} {text(a.unit, vars)}</output>
    <input type="range" min={numeric(a.min, vars)} max={numeric(a.max, vars, 100)} step={numeric(a.step, vars, 1)}
      value={value} onChange={e => update({ [bind]: Number(e.target.value) })} />
  </label>;
}

function body({ node, scene }: NodeProps): ReactNode {
  const { tag, attrs: a } = node;
  const { vars } = scene;
  switch (tag) {
    case 'Tabs':
    case 'Stepper': return <Navigation node={node} scene={scene} />;
    case 'PredictGate': return <Prediction node={node} scene={scene} />;
    case 'Toggle':
    case 'Slider':
    case 'Preset': return <Control node={node} scene={scene} />;
    case 'Formula': {
      const expr = formula(node, vars);
      const markdown = a.display === undefined || numeric(a.display, vars) ? `$$\n${expr}\n$$` : `$${expr}$`;
      return <MathText text={markdown} symScopeId={scene.scopeId} />;
    }
    case 'Metric': {
      const value = text(a.value, vars);
      const digits = Math.max(0, Math.min(10, numeric(a.precision, vars)));
      const display = a.precision && Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : value;
      return <>
        <span>{text(a.label ?? a.title, vars)}</span>
        <strong>{display || children(node, scene)} <small>{text(a.unit, vars)}</small></strong>
        {a.delta && <small>{text(a.delta, vars)}</small>}
      </>;
    }
    case 'Fold': return <details open={!!numeric(a.open, vars)}>
      <summary>{text(a.summary ?? a.title ?? a.label, vars) || '展开说明'}</summary>{children(node, scene)}
    </details>;
    case 'Compare': return <>
      {a.before && <div>{text(a.before, vars)}</div>}
      {a.after && <div>{text(a.after, vars)}</div>}
      {children(node, scene)}
    </>;
    case 'Timeline': return children(node, scene).map((child, i) => child && <div key={i}>{child}</div>);
    default: return <>
      {['Card', 'Callout'].includes(tag) && <>
        {(a.title || a.label) && <strong>{text(a.icon, vars)} {text(a.title ?? a.label, vars)}</strong>}
        {a.subtitle && <small>{text(a.subtitle, vars)}</small>}
      </>}
      {children(node, scene)}
    </>;
  }
}

export function MkxLayout({ node, scene }: NodeProps) {
  const { tag, attrs: a } = node;
  if (!shown(node, scene.vars)) return null;
  if (tag === 'Sim') return <MkxSimFrame node={node} scene={scene} />;
  if (tag === 'Stage') return <MkxStage node={node} scene={scene} />;
  if (!MKX_LAYOUT_TAGS.includes(tag)) return null;
  return (
    <div {...brush(node, scene)} className={`mkx-node mkx-${tag}`}
      data-tone={raw(a.tone)} data-surface={raw(a.surface)} data-ratio={raw(a.ratio)}
      data-gap={raw(a.gap)} data-pad={raw(a.pad)} data-align={raw(a.align)}
      data-columns={tag === 'Grid' ? numeric(a.columns ?? a.cols, scene.vars, 2) : undefined}>
      {body({ node, scene })}
    </div>
  );
}
