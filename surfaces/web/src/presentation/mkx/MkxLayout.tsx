import { Fragment, type ReactNode } from 'react';
import type { MkxDocument, MkxElement, MkxNode } from '@mangekyo/contracts/presentation';
import {
  metricDisplay, MKX_LAYOUT_TAGS, parseMkxPreset, parseMkxSyms, projectMkxFormula, stripInline,
} from '@mangekyo/presentation-runtime/mkx';
import { Inline, InlineNotesOnly } from './Inline.tsx';
import MathText, { renderMathRuns } from '../../math-text.tsx';
import { sanitizeSymKey } from '../page-doc-state.ts';
import {
  brush, content, format, numeric, raw, shown, sliderSettings, text, tickValues, type NodeProps, type Scene, type Values,
} from './bindings.ts';
import { binding, caption, toggleState } from './capture.ts';
import { CaptureInput, MkxCapture } from './MkxCapture.tsx';
import { MkxSimFrame } from './MkxSimFrame.tsx';
import { MkxStage } from './MkxStage.tsx';
import { ClockControls } from './clock.tsx';

function annotate(key: string, tex: string) {
  return sanitizeSymKey(key) === key ? `\\htmlData{sym=${key}}{${tex}}` : tex;
}

const GREEK_SYMS = new Set([
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa',
  'lambda', 'mu', 'nu', 'xi', 'pi', 'rho', 'sigma', 'tau', 'upsilon', 'phi', 'chi', 'psi', 'omega',
  'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Upsilon', 'Phi', 'Psi', 'Omega',
]);

function inferFormulaSyms(expr: string, keys: readonly string[]): Record<string, string> {
  const map: Record<string, string> = Object.create(null);
  for (const key of keys) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(map, key)) continue;
    const subMatch = /^([A-Za-z])_?(\d+)$/.exec(key);
    if (GREEK_SYMS.has(key) && new RegExp(`\\\\${key}(?![A-Za-z])`).test(expr)) {
      map[key] = '\\' + key;
    } else if (subMatch) {
      const sub = `${subMatch[1]}_${subMatch[2]}`;
      const braced = `${subMatch[1]}_{${subMatch[2]}}`;
      const bare = new RegExp(`(?<![A-Za-z_\\\\])${key}(?![A-Za-z0-9_])`);
      const subRe = new RegExp(`(?<![A-Za-z_\\\\])${sub}(?![A-Za-z0-9_])`);
      map[key] = bare.test(expr) ? key : expr.includes(braced) ? braced : subRe.test(expr) ? sub : key;
    } else {
      map[key] = key;
    }
  }
  return map;
}

function formula({ attrs }: MkxElement, vars: Values, plain = false, autoSyms: readonly string[] = []) {
  const source = raw(attrs.expr);
  const syms = attrs.syms !== undefined
    ? parseMkxSyms(raw(attrs.syms)) ?? {}
    : inferFormulaSyms(source, autoSyms);
  const result = projectMkxFormula(source, syms, expr => {
    const value = numeric(expr, vars, NaN);
    return Number.isFinite(value) ? format(value) : undefined;
  }, plain ? undefined : annotate);
  // Keep the entire expression within a single math span, even with malicious delimiters.
  return result.replace(/\$/g, '\\textdollar{}').replace(/\\([()[\]])/g, '$1').replace(/[\r\n]/g, ' ');
}

function inlineSymbol(node: MkxElement, scene: Scene) {
  const { attrs, tag } = node;
  const key = sanitizeSymKey(attrs.id);
  if (!key) return null;
  const isValue = tag === 'SymVal';
  const value = isValue && Object.hasOwn(scene.values, key) ? scene.values[key] : undefined;
  let label = content(node.children, scene.vars);
  if (typeof value === 'number') {
    const digits = Math.max(0, Math.min(10, numeric(attrs.precision, scene.vars)));
    label = attrs.precision === undefined ? format(value) : value.toFixed(digits);
  } else if (value !== undefined) label = String(value);
  else if (isValue) label = text(attrs.fallback, scene.vars) || label;
  const unit = text(attrs.unit, scene.vars);
  return (
    <span {...brush(node, scene, key)} role="button" className={isValue ? 'mk-sym mk-sym-value' : 'mk-sym'}
      data-sym-value={isValue ? key : undefined} data-tone={raw(attrs.tone)}>
      {renderMathRuns(label)}{unit && renderMathRuns(' ' + unit)}
    </span>
  );
}

export function renderMkxChildren(node: MkxElement | MkxDocument, scene: Scene) {
  // Keep each sentence in a single grid item, with block siblings in their own tracks.
  const result: ReactNode[] = [];
  let run: ReactNode[] = [];
  function flush() {
    // At document level only symbol-bearing runs are part of the diagram.
    if (run.some(child => typeof child !== 'string' || ('tag' in node && child.trim()))) {
      result.push(<span key={`text-${result.length}`}>{run}</span>);
    }
    run = [];
  }
  node.children.forEach((n, i) => {
    if (n.kind === 'element' && n.tag === 'SymbolRole') return;
    const parts = scene.inline.get(n);
    if (parts && !scene.simple) {
      parts.forEach((part, j) => run.push(<Inline key={i + '-' + j} node={part} renderText={renderMathRuns} />));
    } else if (n.kind !== 'element') {
      const value = n.kind === 'expr' ? text(n, scene.vars) : n.text;
      run.push(!scene.simple && value.includes('$') ? <MathText key={i} text={value} mathOnly /> : value);
    } else if ((n.tag === 'Sym' || n.tag === 'SymVal') && !('tag' in node && node.tag === 'Compare')) {
      run.push(<MkxLayout key={i} node={n} scene={scene} />);
    } else {
      flush();
      result.push(<MkxLayout key={i} node={n} scene={scene} />);
    }
  });
  flush();
  return result;
}

function Navigation({ node, scene }: NodeProps) {
  const { vars } = scene;
  const step = node.tag === 'Stepper';
  const bind = raw(node.attrs.bind);
  const branch = scene.branches.get(node);
  if (!branch?.navigation) return null;
  const { options, values, index } = branch.navigation;
  const { pick } = branch;
  function select(i: number) {
    if (bind in vars) scene.update({ [bind]: Number(values[i]) });
    else pick(values[i]!);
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
            {step && <b>{i + 1}</b>}
            {renderMathRuns(text(n.attrs.label ?? n.attrs.title, vars) || (step ? '' : values[i]!))}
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
  const branch = scene.branches.get(node);
  if (!branch) return null;
  const reveal = () => branch.pick('open');
  return <>
    <strong>{renderMathRuns(text(node.attrs.prompt, scene.vars) || '先想一想，会发生什么？')}</strong>
    {branch.revealed ? <div>{renderMathRuns(text(node.attrs.reveal, scene.vars))}{renderMkxChildren(node, scene)}</div> :
      <div className="mkx-choices">
        <button type="button" onClick={reveal}>揭示</button>
        <button type="button" onClick={reveal}>跳过</button>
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

function symValueText(node: MkxElement, scene: Scene): string {
  const { attrs } = node;
  const key = sanitizeSymKey(attrs.id);
  const value = key && Object.hasOwn(scene.values, key) ? scene.values[key] : undefined;
  let label = plainNodes(node.children, scene);
  if (typeof value === 'number') {
    const digits = Math.max(0, Math.min(10, numeric(attrs.precision, scene.vars)));
    label = attrs.precision === undefined ? format(value) : value.toFixed(digits);
  } else if (value !== undefined) label = String(value);
  else label = text(attrs.fallback, scene.vars) || label;
  const unit = text(attrs.unit, scene.vars);
  return unit ? `${label} ${unit}` : label;
}

function plainNodes(nodes: readonly MkxNode[], scene: Scene): string {
  return nodes.map(n => {
    if (n.kind === 'text') return stripInline(n.text);
    if (n.kind === 'expr') return text(n, scene.vars);
    if (n.tag === 'SymbolRole' || !shown(n, scene.vars)) return '';
    if (n.tag === 'SymVal') return symValueText(n, scene);
    if (n.tag === 'Formula') return formula(n, scene.vars, true);
    return plainNodes(n.children, scene) || text(n.attrs.label ?? n.attrs.title, scene.vars);
  }).join('');
}

function sliderReadout(value: number, min: number, step: number) {
  if (!Number.isFinite(value)) return format(value);
  function decimals(n: number) {
    // Discard arithmetic noise (e.g. 0.1 + 0.2) before interpreting a decimal or exponent.
    const [mantissa, exponent = '0'] = String(Number(n.toPrecision(15))).split('e');
    return (mantissa!.split('.')[1]?.length ?? 0) - Number(exponent);
  }
  const digits = Math.max(0, decimals(min), decimals(step));
  // Shift in decimal notation so halfway values such as 1.005 round consistently on either side of zero.
  const [mantissa, exponent] = Math.abs(value).toExponential().split('e');
  const power = Number(exponent) + digits;
  if (power >= 15) return String(Number(value.toPrecision(15)));
  const rounded = Math.round(Number(mantissa + 'e' + power));
  return String(Math.sign(value) * Number(rounded + 'e-' + digits));
}

function Control({ node, scene }: NodeProps) {
  const { tag, attrs: a } = node;
  const { vars, update } = scene;
  const bind = raw(a.bind);
  const target = binding({ node, scene });
  const fallback = tag === 'Toggle' && /^[a-z]$/i.test(bind) ? '开关选项'
    : tag === 'Slider' && /^[a-z]$/i.test(bind) ? `参数 ${bind}`
    : bind || (tag === 'Slider' ? '数值调节' : '');
  const label = target?.label || caption(node, vars) || fallback;
  const disabled = target?.disabled ?? scene.capture?.readOnly;
  const limits = scene.sliderRanges.get(bind);
  if (scene.simple && target && tag === 'Slider') {
    return <CaptureInput target={target} node={node} vars={vars} limits={limits} simple />;
  }
  const value = vars[bind] ?? numeric(a.value ?? a.checked, vars);
  if (tag === 'Preset') {
    const patch = preset(raw(a.set ?? a.values), vars);
    const ms = a.transition === undefined ? scene.stageTransition : numeric(a.transition, vars);
    return <button type="button" disabled={disabled} onClick={() => update(patch, ms)}>
      {renderMathRuns(label || plainNodes(node.children, scene), scene.simple)}
    </button>;
  }
  if (tag === 'Toggle') {
    const toggle = target && toggleState(node, target);
    return <label><input type="checkbox" checked={toggle?.checked ?? !!value} disabled={disabled}
      onPointerDown={scene.cancelTransition}
      onKeyDown={e => {
        if (target && e.key === 'Enter') { e.preventDefault(); e.currentTarget.click(); }
      }}
      onChange={e => {
        if (toggle) toggle.toggle(e.target.checked);
        else update({ [bind]: Number(e.target.checked) });
      }} />
      {renderMathRuns(label ?? '', scene.simple)}</label>;
  }
  const position = target?.value ? Number(target.value) : value;
  const { min, max, step, empty } = sliderSettings(node, vars, limits);
  function setPosition(next: number) {
    if (empty || disabled) return;
    next = Math.max(min, Math.min(max, next));
    if (target) target.change({ kind: 'numeric', value: next, unit: text(a.unit, vars) || null });
    else update({ [bind]: next });
  }
  const ticks = tickValues(a.ticks ?? a.marks, vars, min, max, 12);
  let last = -Infinity;
  return <label>
    <span>{renderMathRuns(label ?? '', scene.simple)}</span>
    <output>{sliderReadout(position, min, step)} {renderMathRuns(text(a.unit, vars), scene.simple)}</output>
    <input type="range" min={min} max={max} step={step}
      value={position} disabled={disabled || empty} onPointerDown={scene.cancelTransition}
      onChange={e => setPosition(Number(e.target.value))}
      onKeyDown={e => {
        if (target && (e.key === ' ' || e.key === 'Enter')) {
          e.preventDefault();
          setPosition(Number(e.currentTarget.value));
        }
      }} />
    {!!ticks.length && <span className="mkx-ticks" aria-hidden="true">
      {ticks.map((v, i) => {
        const percent = 100 * ((v - min) / (max - min));
        const end = 100 * ((ticks.at(-1)! - min) / (max - min));
        const label = percent - last >= 25 && (i === 0 || i === ticks.length - 1 || end - percent >= 25);
        if (label) last = percent;
        return <span key={v} style={{ left: percent + '%' }}>
          {label && <span style={{ transform: 'translateX(-' + percent + '%)' }}>{format(v)}</span>}
        </span>;
      })}
    </span>}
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
      const expr = formula(node, vars, false, scene.formulaSyms);
      const markdown = a.display === undefined || numeric(a.display, vars) ? `$$\n${expr}\n$$` : `$${expr}$`;
      return <MathText text={markdown} symScopeId={scene.scopeId} />;
    }
    case 'Metric': {
      const display = metricDisplay(node, vars);
      return <>
        <span>{renderMathRuns(text(a.label ?? a.title, vars))}</span>
        <strong>
          {display ? renderMathRuns(display) : node.children.length ? renderMkxChildren(node, scene) : '—'}
          {' '}<small>{renderMathRuns(text(a.unit, vars))}</small>
        </strong>
        {a.delta && <small>{renderMathRuns(text(a.delta, vars))}</small>}
      </>;
    }
    case 'Fold': {
      const branch = scene.branches.get(node);
      const open = branch?.open ?? Boolean(numeric(a.open, vars));
      return <details open={open} onToggle={e => {
        const next = e.currentTarget.open;
        if (branch && next !== open) branch.pick(next ? 'open' : 'closed');
      }}>
        <summary>{renderMathRuns(text(a.summary ?? a.title ?? a.label, vars) || '展开说明')}</summary>
        <InlineNotesOnly>{renderMkxChildren(node, scene)}</InlineNotesOnly>
      </details>;
    }
    case 'Compare': return <>
      {a.before && <div>{renderMathRuns(text(a.before, vars))}</div>}
      {a.after && <div>{renderMathRuns(text(a.after, vars))}</div>}
      {renderMkxChildren(node, scene)}
    </>;
    case 'Timeline': return renderMkxChildren(node, scene).map((child, i) => child && <div key={i}>{child}</div>);
    default: return <>
      {['Card', 'Callout'].includes(tag) && <>
        {(a.title || a.label) && <strong>{renderMathRuns(text(a.icon, vars))} {renderMathRuns(text(a.title ?? a.label, vars))}</strong>}
        {a.subtitle && <small>{renderMathRuns(text(a.subtitle, vars))}</small>}
      </>}
      {renderMkxChildren(node, scene)}
    </>;
  }
}

export function MkxLayout({ node, scene }: NodeProps) {
  const { tag, attrs: a } = node;
  if (!scene.simple && !shown(node, scene.vars)) return null;
  const target = binding({ node, scene });
  if (target && ['InputSlot', 'ChoiceGroup', 'OrderList', 'MatchBoard'].includes(tag)) {
    return <MkxCapture node={node} scene={scene} target={target}
      plain={item => plainNodes(item.children, scene)} render={item => renderMkxChildren(item, scene)} />;
  }
  if (tag === 'Repeat') return scene.repeats.get(node)?.map((local, i) =>
    <Fragment key={i}>{renderMkxChildren(node, local)}</Fragment>);
  if (scene.simple && !target && tag !== 'Stage') {
    return <>{node.children.map((child, i) => child.kind === 'element' && <MkxLayout key={i} node={child} scene={scene} />)}</>;
  }
  if (tag === 'Sym' || tag === 'SymVal') return inlineSymbol(node, scene);
  if (tag === 'Clock') return <ClockControls node={node} scene={scene} />;
  if (tag === 'Sim') return <MkxSimFrame node={node} scene={scene} />;
  if (tag === 'Stage') return <MkxStage node={node} scene={scene} />;
  if (!MKX_LAYOUT_TAGS.includes(tag)) return null;
  return (
    <div {...brush(node, scene)} className={`mkx-node mkx-${tag}`}
      data-measure={a.measure} data-mode={a.mode} data-compact={a.compact} data-emphasis={a.emphasis}
      data-tone={raw(a.tone)} data-surface={raw(a.surface)} data-ratio={raw(a.ratio)}
      data-gap={raw(a.gap)} data-pad={raw(a.pad)} data-align={raw(a.align)}
      data-columns={tag === 'Grid' ? numeric(a.columns ?? a.cols, scene.vars, 2) : undefined}>
      {body({ node, scene })}
    </div>
  );
}

// Mirror MkxLayout's rich-mode non-control prose rendering so MkxBlock only
// omits its visually-hidden fallback when the visible stem is already equivalent.
export function visibleStemText(doc: MkxDocument, scene: Scene): string {
  const parts: string[] = [];
  function push(value: string) {
    const trimmed = value.trim();
    if (trimmed) parts.push(trimmed);
  }
  function symText(node: MkxElement, current: Scene) {
    if (!sanitizeSymKey(node.attrs.id)) return '';
    if (node.tag === 'SymVal') return symValueText(node, current);
    const label = plainNodes(node.children, current);
    const unit = text(node.attrs.unit, current.vars);
    return unit ? `${label} ${unit}` : label;
  }
  function walkChildren(parent: MkxElement | MkxDocument, current: Scene) {
    const inElement = 'tag' in parent;
    let runText = '';
    let hasRich = false;
    const flush = () => {
      if (hasRich || (inElement && runText.trim())) push(runText);
      runText = '';
      hasRich = false;
    };
    for (const child of parent.children) {
      if (child.kind === 'element' && child.tag === 'SymbolRole') continue;
      const inline = current.inline.get(child);
      if (inline && !current.simple) {
        hasRich = true;
        runText += inline.filter(part => part.kind !== 'note').map(part => part.text).join('');
      } else if (child.kind !== 'element') {
        const value = child.kind === 'expr' ? text(child, current.vars) : child.text;
        if (!current.simple && value.includes('$')) hasRich = true;
        runText += value;
      } else if ((child.tag === 'Sym' || child.tag === 'SymVal') && !(inElement && parent.tag === 'Compare')) {
        if (shown(child, current.vars)) {
          const sym = symText(child, current);
          if (sym) {
            hasRich = true;
            runText += sym;
          }
        }
      } else {
        flush();
        walkElement(child, current);
      }
    }
    flush();
  }
  function walkElement(node: MkxElement, current: Scene) {
    if (!shown(node, current.vars)) return;
    const { tag, attrs: a } = node;
    const { vars } = current;
    if (binding({ node, scene: current }) &&
        ['InputSlot', 'ChoiceGroup', 'OrderList', 'MatchBoard'].includes(tag)) return;
    if (tag === 'Repeat') {
      for (const local of current.repeats.get(node) ?? []) walkChildren(node, local);
      return;
    }
    if (tag === 'Sym' || tag === 'SymVal') return push(symText(node, current));
    if (['Clock', 'Sim', 'Stage', 'Slider', 'Toggle', 'Preset', 'DrawLayer', 'Drag'].includes(tag)) return;
    if (!MKX_LAYOUT_TAGS.includes(tag)) return;
    if (tag === 'Tabs' || tag === 'Stepper') {
      const branch = current.branches.get(node);
      const active = branch?.navigation?.options[branch.navigation.index];
      if (active) walkElement(active, current);
      return;
    }
    if (tag === 'PredictGate') {
      const branch = current.branches.get(node);
      if (!branch) return;
      push(text(a.prompt, vars) || '先想一想，会发生什么？');
      if (branch.revealed) {
        push(text(a.reveal, vars));
        walkChildren(node, current);
      }
      return;
    }
    if (tag === 'Formula') return push(formula(node, vars, true));
    if (tag === 'Metric') {
      push(text(a.label ?? a.title, vars));
      const display = metricDisplay(node, vars);
      if (display) push(display);
      else if (node.children.length) walkChildren(node, current);
      push(text(a.unit, vars));
      push(text(a.delta, vars));
      return;
    }
    if (tag === 'Fold') {
      push(text(a.summary ?? a.title ?? a.label, vars) || '展开说明');
      const open = current.branches.get(node)?.open ?? Boolean(numeric(a.open, vars));
      if (open) walkChildren(node, current);
      return;
    }
    if (tag === 'Compare') {
      if (a.before) push(text(a.before, vars));
      if (a.after) push(text(a.after, vars));
      walkChildren(node, current);
      return;
    }
    if (tag === 'Card' || tag === 'Callout') {
      if (a.title || a.label) {
        push(text(a.icon, vars));
        push(text(a.title ?? a.label, vars));
      }
      if (a.subtitle) push(text(a.subtitle, vars));
    }
    walkChildren(node, current);
  }
  walkChildren(doc, scene);
  return parts.join(' ');
}
