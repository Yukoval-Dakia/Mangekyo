import { mkxSummary, parseMkx, rewriteMkxFences, stripInline, type MkxNode } from '@mangekyo/presentation-runtime/mkx';

type HasClaim = (text: string) => boolean;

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
  const pending = [{ children: nodes, compare: false }];
  while (pending.length) {
    const { children, compare } = pending.pop()!;
    let run = '';
    for (const node of children) {
      if (node.kind === 'text') {
        run += node.text;
        continue;
      }
      if (node.kind === 'expr' || node.tag === 'SymbolRole') continue;
      const { attrs, tag } = node;
      // Ignore only a statically hidden subtree. A learner can reveal
      // data-dependent branches, so their text still needs checking.
      const visible = typeof attrs.visible === 'object' ? attrs.visible.expr : attrs.visible;
      if (typeof visible === 'string' && /^(?:false|[+-]?(?:0+\.?0*|\.0+))$/u.test(visible.trim())) continue;
      if (!compare && (tag === 'Sym' || tag === 'SymVal')) {
        const label = node.children.map(child => child.kind === 'text' ? child.text : '').join('');
        run += tag === 'SymVal' && typeof attrs.fallback === 'string' && attrs.fallback ? attrs.fallback : label;
        if (typeof attrs.unit === 'string') run += ' ' + attrs.unit;
        continue;
      }
      if (claims(run) || Object.values(attrs).some(claims)) return true;
      run = '';
      pending.push({ children: node.children, compare: tag === 'Compare' });
    }
    if (claims(run)) return true;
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
