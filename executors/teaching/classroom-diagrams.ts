import { mkxSummary, parseMkx, rewriteMkxFences, stripInline, type MkxAttribute, type MkxNode } from '@mangekyo/presentation-runtime/mkx';
import { compileAssessmentMathExpr } from '@mangekyo/presentation-runtime/math-expr';

type HasClaim = (text: string) => boolean;

// Project literal text and numeric constants without evaluating bindings.
function literal(value: MkxAttribute | undefined): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && /^\s*[+-]?(?:\d+\.?\d*|\.\d+)\s*$/u.test(value.expr)) return String(Number(value.expr));
  return '';
}

// Use the renderer's bounded numeric language. An empty variable list
// rejects every binding (including those in an untaken branch) before
// evaluation. Unknown visibility must keep the subtree in scope.
function alwaysHidden(value: MkxAttribute | undefined) {
  if (value === undefined || value === true) return false;
  const expression = (typeof value === 'string' ? value : value.expr).trim();
  if (expression === 'false') return true;
  if (expression === 'true') return false;
  try {
    return compileAssessmentMathExpr(expression, [])({}) === 0;
  } catch {
    return false;
  }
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
    for (const node of children) {
      if (node.kind !== 'element') {
        run += node.kind === 'text' ? node.text : literal(node);
        continue;
      }
      if (node.tag === 'SymbolRole') continue;
      const { attrs, tag } = node;
      // Ignore only a statically hidden subtree. A learner can reveal
      // data-dependent branches, so their text still needs checking.
      if (alwaysHidden(attrs.visible)) continue;
      if (!compare && (tag === 'Sym' || tag === 'SymVal')) {
        const label = node.children.map(child => child.kind === 'text' ? child.text : child.kind === 'expr' ? literal(child) : '').join('');
        run += tag === 'SymVal' && typeof attrs.fallback === 'string' && attrs.fallback ? attrs.fallback : label;
        if (typeof attrs.unit === 'string') run += ' ' + attrs.unit;
        continue;
      }
      const card = tag === 'Card' || tag === 'Callout';
      // The renderer gates the icon on attribute presence, even when
      // evaluating the title itself would require a live binding.
      const showsIcon = attrs.title || attrs.label;
      const title = literal(attrs.title ?? attrs.label);
      if (headings.some(prefix => claims(prefix + run))) return true;
      // Follow a heading through layout wrappers into the first visible
      // block. Never join separate sibling blocks into one assertion.
      const inherited = run.trim() ? [''] : headings;
      run = '';
      headings = [''];
      // A Metric shows either its value or its children before the unit.
      let parts: string[] = [], tail = '';
      // Only project rendered fields. Common attributes such as id and
      // title on a layout container do not contribute any displayed text.
      if (card) {
        parts = [showsIcon ? literal(attrs.icon) : '', title, literal(attrs.subtitle)];
      } else if (tag === 'PredictGate') {
        parts = [literal(attrs.prompt), literal(attrs.reveal)];
      } else if (tag === 'Compare') {
        if (claims(attrs.before)) return true;
        parts = [literal(attrs.after) || literal(attrs.before)];
      } else if (tag === 'Fold') {
        parts = [literal(attrs.summary ?? attrs.title ?? attrs.label)];
      } else if (tag === 'Tab' || tag === 'Step') {
        parts = [literal(attrs.label ?? attrs.title) || (tag === 'Tab' ? literal(attrs.value) : '')];
      } else if (tag === 'Slider' || tag === 'Toggle' || tag === 'Preset' || tag === 'Drag') {
        parts = [literal(attrs.label) || literal(attrs.title) || literal(attrs.bind)];
        if (claims(attrs.unit)) return true;
      } else if (tag === 'Formula') {
        if (claims(attrs.expr)) return true;
        continue;
      } else if (tag === 'Sim') {
        if (claims(attrs.title ?? attrs.label)) return true;
        continue;
      } else if (tag === 'Clock') {
        if (claims(attrs.name)) return true;
        continue;
      } else if (tag === 'Label' && attrs.text) {
        if (claims(attrs.text)) return true;
        continue;
      } else if (tag === 'Metric') {
        const label = literal(attrs.label ?? attrs.title);
        if ([label, attrs.unit, attrs.delta].some(claims)) return true;
        parts = [label];
        tail = literal(attrs.unit) + literal(attrs.delta);
        // A numeric binding always renders a value (or a dash), never
        // its fallback children. Check the unit with a count placeholder.
        const value = literal(attrs.value) || (typeof attrs.value === 'object' ? '1' : '');
        if (value || attrs.compact || attrs.precision) {
          if (claims(value)) return true;
          // Compact and fixed-precision metrics may display a decimal
          // count. Its formatting must not split the surrounding prose.
          if (value.trim() && Number(value) === 0) continue;
          const count = Number.isFinite(Number(value)) && value.trim() ? '1' : value || '—';
          if (inherited.some(prefix => claims(prefix + label + count + tail))) return true;
          continue;
        }
      }
      if (tag === 'Axes' && (claims(attrs.xLabel) || claims(attrs.yLabel))) return true;
      if (tag === 'Stage' && claims(attrs.label ?? attrs.title)) return true;
      // Check each possible start of the displayed sentence. A parent
      // heading must not obscure a claim beginning at the reveal or title.
      let starts = inherited;
      for (const part of parts) {
        if (!part) continue;
        starts = starts.map(prefix => prefix + part);
        if (starts.some(claims)) return true;
        starts.push('');
      }
      pending.push({ children: node.children, compare: tag === 'Compare', headings: starts, suffix: tail });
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
