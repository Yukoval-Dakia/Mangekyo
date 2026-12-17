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
      const visible = typeof attrs.visible === 'object' ? attrs.visible.expr : attrs.visible;
      if (typeof visible === 'string' && /^(?:false|[+-]?(?:0+\.?0*|\.0+))$/u.test(visible.trim())) continue;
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
      for (const [name, value] of Object.entries(attrs)) {
        if (card && name === 'icon' && !showsIcon) continue;
        if (claims(value)) return true;
      }
      // Follow a heading through layout wrappers into the first visible
      // block. Never join separate sibling blocks into one assertion.
      const inherited = run.trim() ? [''] : headings;
      run = '';
      headings = [''];
      // A Metric shows either its value or its children before the unit.
      let parts: string[] = [], tail = '';
      if (card) {
        parts = [showsIcon ? literal(attrs.icon) : '', title, literal(attrs.subtitle)];
      } else if (tag === 'PredictGate') {
        parts = [literal(attrs.prompt), literal(attrs.reveal)];
      } else if (tag === 'Compare') {
        parts = [literal(attrs.after) || literal(attrs.before)];
      } else if (tag === 'Fold') {
        parts = [literal(attrs.summary ?? attrs.title ?? attrs.label)];
      } else if (tag === 'Metric') {
        const label = literal(attrs.label ?? attrs.title);
        parts = [label];
        tail = literal(attrs.unit) + literal(attrs.delta);
        // A numeric binding always renders a value (or a dash), never
        // its fallback children. Check the unit with a count placeholder.
        const value = literal(attrs.value) || (typeof attrs.value === 'object' ? '1' : '');
        if (value || attrs.compact || attrs.precision) {
          // Compact and fixed-precision metrics may display a decimal
          // count. Its formatting must not split the surrounding prose.
          if (value.trim() && Number(value) === 0) continue;
          const count = Number.isFinite(Number(value)) && value.trim() ? '1' : value || '—';
          if (inherited.some(prefix => claims(prefix + label + count + tail))) return true;
          continue;
        }
      }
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
