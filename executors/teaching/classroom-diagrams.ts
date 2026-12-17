import {
  formatMkxMetric, mapDollarMath, mkxSummary, parseMkx, projectMkxFormula, rewriteMkxFences, stripInline,
  type MkxAttribute, type MkxNode,
} from '@mangekyo/presentation-runtime/mkx';
import { compileAssessmentMathExpr } from '@mangekyo/presentation-runtime/math-expr';
import { formulaProjection } from './classroom-markup.ts';

type HasClaim = (text: string) => boolean;

// No scene variables are supplied. The bounded math parser rejects
// references before evaluation, including those in an untaken branch.
function constant(expression: string) {
  try {
    return compileAssessmentMathExpr(expression, [])({});
  } catch {
    return undefined;
  }
}

function alwaysHidden(value: MkxAttribute | undefined) {
  if (value === undefined || value === true) return false;
  const expression = (typeof value === 'string' ? value : value.expr).trim();
  return expression === 'false' || constant(expression) === 0;
}

// Dynamic slots can supply a count or a clock time. Use a numeric
// placeholder only in the check, never in the diagram sent to the learner.
function numberSlot(expression: string) {
  const value = constant(expression);
  return value !== undefined && Number.isFinite(value) ? String(Number(value.toPrecision(10))) : '1';
}

function displayed(value: MkxAttribute | undefined): string {
  if (typeof value === 'object') return numberSlot(value.expr);
  if (typeof value !== 'string') return '';
  if (!value.includes('{')) return value;
  const interpolate = (part: string) => part.replace(/\{([^{}]+)\}/gu, (_, expr) => numberSlot(expr));
  return value.includes('$') ? mapDollarMath(value, interpolate, span => span).join('') : interpolate(value);
}

function metricValue(attrs: Record<string, MkxAttribute>) {
  const value = displayed(attrs.value);
  if (!(attrs.compact || attrs.precision) || value.includes('$')) return value;
  const precision = typeof attrs.precision === 'object' ? attrs.precision.expr : String(attrs.precision ?? '');
  const number = typeof attrs.value === 'object' ? constant(attrs.value.expr) ?? 1 : value.trim() ? Number(value) : NaN;
  return formatMkxMetric(number, constant(precision) ?? 2);
}

// Check the same summaries used for headings, simple mode and speech.
// A diagram is data: never run the prose rewriter on its source or
// expressions. If visible body text claims delivery, use a plain fallback.
function diagramClaim(nodes: MkxNode[], hasClaim: HasClaim) {
  function claims(value: unknown) {
    if (typeof value !== 'string' || !/\p{Script=Han}/u.test(value)) return false;
    const text = stripInline(value, true).trim();
    return hasClaim(text);
  }

  // Match renderMkxChildren: text and inline symbols form one run, while
  // block siblings (including the sides of Compare) have separate scopes.
  const pending = [{ children: nodes, compare: false, headings: [''], suffix: '' }];
  while (pending.length) {
    const scope = pending.pop()!;
    const { children, compare, suffix } = scope;
    let headings = scope.headings;
    let run = '';
    const last = suffix ? children.findLast(child => child.kind === 'text' ? child.text.trim()
      : child.kind !== 'element' || (child.tag !== 'SymbolRole' && !alwaysHidden(child.attrs.visible))) : undefined;
    for (const node of children) {
      if (node.kind !== 'element') {
        run += node.kind === 'text' ? node.text : displayed(node);
        continue;
      }
      if (node.tag === 'SymbolRole') continue;
      const { attrs, tag } = node;
      // Ignore only a statically hidden subtree. A learner can reveal
      // data-dependent branches, so their text still needs checking.
      if (alwaysHidden(attrs.visible)) continue;
      // A formula can be the quantity between a verb and its unit.
      // Compare children still occupy independent sides.
      if (tag === 'Formula' && !compare) {
        if (typeof attrs.expr === 'string') {
          const formula = formulaProjection(projectMkxFormula(attrs.expr, {}, numberSlot));
          if (claims(formula)) return true;
          run += formula;
        }
        continue;
      }
      if (tag === 'Sym' || tag === 'SymVal') {
        const label = node.children.map(child => child.kind === 'text' ? child.text : child.kind === 'expr' ? displayed(child) : '').join('');
        const value = tag === 'SymVal' ? displayed(attrs.fallback) || label : label;
        const unit = displayed(attrs.unit);
        const symbol = value + (unit ? ' ' + unit : '');
        if (compare) {
          // A symbol occupies its own side, not a continuation of its neighbour.
          if (claims(value) || claims(unit) || claims(run)) return true;
          const side = symbol + (node === last ? suffix : '');
          if (headings.some(prefix => claims(prefix + side))) return true;
          headings = [''];
          run = '';
        } else run += symbol;
        continue;
      }
      const card = tag === 'Card' || tag === 'Callout';
      // The renderer gates the icon on attribute presence, even when
      // evaluating the title itself would require a live binding.
      const showsIcon = attrs.title || attrs.label;
      const title = displayed(attrs.title ?? attrs.label);
      if (headings.some(prefix => claims(prefix + run))) return true;
      // Follow a heading through layout wrappers into the first visible
      // block. Never join separate sibling blocks into one assertion.
      const inherited = run.trim() ? [''] : headings;
      run = '';
      headings = [''];
      // A Metric shows either its value or its children before the unit.
      let parts: string[] = [], tail = node === last ? suffix : '';
      // Only project rendered fields. Common attributes such as id and
      // title on a layout container do not contribute any displayed text.
      if (card) {
        parts = [showsIcon ? displayed(attrs.icon) : '', title, displayed(attrs.subtitle)];
      } else if (tag === 'PredictGate') {
        parts = [displayed(attrs.prompt), displayed(attrs.reveal)];
      } else if (tag === 'Compare') {
        if (claims(displayed(attrs.before))) return true;
        parts = [displayed(attrs.after) || displayed(attrs.before)];
      } else if (tag === 'Fold') {
        parts = [displayed(attrs.summary ?? attrs.title ?? attrs.label)];
      } else if (tag === 'Tab' || tag === 'Step') {
        parts = [displayed(attrs.label ?? attrs.title) || (tag === 'Tab' ? displayed(attrs.value) : '')];
      } else if (tag === 'Slider' || tag === 'Toggle' || tag === 'Preset' || tag === 'Drag') {
        parts = [displayed(attrs.label).trim() || displayed(attrs.title).trim() || displayed(attrs.bind)];
        const unit = displayed(attrs.unit);
        if (claims(unit)) return true;
        if (tag === 'Slider') {
          // A movable slider can display a nonzero value even if it
          // starts at zero. Only a fixed zero range rules that out.
          const min = displayed(attrs.min) || '0';
          const max = displayed(attrs.max) || '100';
          const fixedZero = Number(min) === 0 && Number(max) === 0 && !Number(displayed(attrs.value));
          parts.push(fixedZero ? '0' : '1', unit);
        }
      } else if (tag === 'Formula') {
        if (typeof attrs.expr === 'string') parts = [formulaProjection(projectMkxFormula(attrs.expr, {}, numberSlot))];
      } else if (tag === 'Sim') {
        if (claims(displayed(attrs.title ?? attrs.label))) return true;
        continue;
      } else if (tag === 'Clock') {
        if (claims(displayed(attrs.name))) return true;
        continue;
      } else if (tag === 'Label' && attrs.text) {
        if (claims(displayed(attrs.text))) return true;
        continue;
      } else if (tag === 'Metric') {
        const label = displayed(attrs.label ?? attrs.title);
        const unit = displayed(attrs.unit);
        const delta = displayed(attrs.delta);
        if ([label, unit, delta].some(claims)) return true;
        parts = [label];
        tail = unit + delta + tail;
        // A numeric binding always renders a value (or a dash), never
        // its fallback children. Check the unit with a count placeholder.
        const value = metricValue(attrs);
        if (value) {
          if (claims(value)) return true;
          // Compact and fixed-precision metrics may display a decimal
          // count. Its formatting must not split the surrounding prose.
          const numeric = value.trim() && Number.isFinite(Number(value));
          const count = numeric ? (Number(value) === 0 ? '0' : '1') : value || '—';
          if (inherited.some(prefix => claims(prefix + label + count + tail))) return true;
          continue;
        }
      }
      if (tag === 'Axes' && (claims(displayed(attrs.xLabel)) || claims(displayed(attrs.yLabel)))) return true;
      if (tag === 'Stage' && claims(displayed(attrs.label ?? attrs.title))) return true;
      // Check each possible start of the displayed sentence. A parent
      // heading must not obscure a claim beginning at the reveal or title.
      let starts = inherited;
      for (const part of parts) {
        if (!part) continue;
        starts = starts.map(prefix => prefix + part);
        if (starts.some(claims)) return true;
        starts.push('');
      }
      if (tag === 'Formula') {
        if (starts.some(prefix => claims(prefix + tail))) return true;
      } else {
        pending.push({ children: node.children, compare: tag === 'Compare', headings: starts, suffix: tail });
      }
    }
    if (headings.some(prefix => claims(prefix + run + suffix))) return true;
  }
  return false;
}

export function checkClassroomDiagrams(message: string, hasClaim: HasClaim, correction: string) {
  if (!message.includes('```') || !/mkx/iu.test(message)) return message;
  return rewriteMkxFences(message, (block, raw) => {
    if (!block.closed) return;
    if (diagramClaim(parseMkx(block.source).children, hasClaim)) return correction;
    const fields = { id: block.id, title: block.title, fallback: block.fallback };
    let changed = false;
    for (const key of ['title', 'fallback'] as const) {
      const summary = mkxSummary(fields[key]);
      if (summary && hasClaim(summary)) {
        fields[key] = correction;
        changed = true;
      }
    }
    if (!changed) return;
    // Preserve the original fence length, line endings and diagram ID.
    const header = Object.entries(fields).flatMap(([key, value]) =>
      value === undefined ? [] : [key + '="' + value.replace(/["\\]/gu, '\\$&') + '"']).join(' ');
    return raw.replace(/^(\s*`{3,}\s*mkx)[^\r\n]*/iu, (_, opening) => opening + ' ' + header);
  });
}
