import { mkxSummary, parseMkx, rewriteMkxFences, stripInline, type MkxAttribute, type MkxNode } from '@mangekyo/presentation-runtime/mkx';

type HasClaim = (text: string) => boolean;

// Project literal text and numeric constants without evaluating bindings.
function literal(value: MkxAttribute | undefined): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && /^\s*[+-]?(?:\d+\.?\d*|\.\d+)\s*$/u.test(value.expr)) return String(Number(value.expr));
  return '';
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
  const pending = [{ children: nodes, compare: false, prefix: '', suffix: '' }];
  while (pending.length) {
    const scope = pending.pop()!;
    const { children, compare, suffix } = scope;
    let prefix = scope.prefix;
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
      const visible = typeof attrs.visible === 'object' ? attrs.visible.expr : attrs.visible;
      if (typeof visible === 'string' && /^(?:false|[+-]?(?:0+\.?0*|\.0+))$/u.test(visible.trim())) continue;
      if (!compare && (tag === 'Sym' || tag === 'SymVal')) {
        const label = node.children.map(child => child.kind === 'text' ? child.text : child.kind === 'expr' ? literal(child) : '').join('');
        run += tag === 'SymVal' && typeof attrs.fallback === 'string' && attrs.fallback ? attrs.fallback : label;
        if (typeof attrs.unit === 'string') run += ' ' + attrs.unit;
        continue;
      }
      if (claims(run) || (prefix && claims(prefix + run)) || Object.values(attrs).some(claims)) return true;
      // Layout wrappers do not insert text between a heading and its
      // first visible run. Do not carry it to siblings or Compare sides.
      const inherited = !run.trim() && (tag === 'Stack' || tag === 'Row') ? prefix : '';
      run = '';
      prefix = '';
      // A Metric shows either its value or its children before the unit.
      let heading = inherited, tail = '';
      if (tag === 'Card' || tag === 'Callout') {
        const title = literal(attrs.title ?? attrs.label);
        heading = (title ? literal(attrs.icon) + title : '') + literal(attrs.subtitle);
      } else if (tag === 'PredictGate') {
        heading = literal(attrs.reveal);
      } else if (tag === 'Fold') {
        heading = literal(attrs.summary ?? attrs.title ?? attrs.label);
      } else if (tag === 'Metric') {
        heading = literal(attrs.label ?? attrs.title);
        tail = literal(attrs.unit) + literal(attrs.delta);
        // A numeric binding always renders a value (or a dash), never
        // its fallback children. Check the unit with a count placeholder.
        const value = literal(attrs.value) || (typeof attrs.value === 'object' ? '1' : '');
        if (value) {
          // Compact and fixed-precision metrics may display a decimal
          // count. Its formatting must not split the surrounding prose.
          const count = Number.isFinite(Number(value)) && value.trim() ? '1' : value;
          if (claims(heading + count + tail)) return true;
          continue;
        }
      }
      pending.push({ children: node.children, compare: tag === 'Compare', prefix: heading, suffix: tail });
    }
    if (claims(run) || ((prefix || suffix) && claims(prefix + run + suffix))) return true;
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
