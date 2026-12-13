import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { textbookRecordPath } from '../math-blocks.ts';
import type { Block, Body } from './contract.ts';

export const REF_ROLES = { work: '我的旧作', question: '关联题目', citation: '资料来源' } as const;
export const relatedLabel = (target: 'work' | 'question') => (target === 'work' ? '相关旧作' : '相关题目');

const MATH_TOKEN_RE = /(\$\$[^$]+\$\$|\$[^$\n]+\$|\\\([^)\n]+\\\)|\\\[[^\]]+\\\])/g;
const STRIP_MD_PREFIX_RE = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/;
const STRIP_PIN_RE = /\[pin:[^\]]+\]\s*/gu;
const STRIP_CALLOUT_RE = /^\[!(?:intuition|example|pitfall|check|step)\]\s*/i;

export function stripSymMarkup(source: string): string {
  const text = stripMkxToFallback(source).replace(textbookRecordPath, '关联材料')
    .replace(/<\/?span\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi, '');
  if (!text.includes('\\htmlData')) return text;
  // Only discard braces belonging to a wrapper. Preserve ordinary TeX groups and escaped delimiters.
  const wrappers: boolean[] = [];
  return text.replace(/\\htmlData\s*\{[^{}]*\}\s*\{|\\[\\{}]|[{}]/g, token => {
    if (token === '}') return wrappers.pop() ? '' : token;
    if (token.startsWith('\\htmlData')) {
      wrappers.push(true);
      return '';
    }
    if (token === '{') wrappers.push(false);
    return token;
  });
}

function truncatePreservingMath(raw: string, maxChars = 44): string {
  let out = '';
  let visible = 0;
  for (const [i, part] of raw.split(MATH_TOKEN_RE).entries()) {
    if (!part) continue;
    if (i % 2 === 1) {
      const est = Math.min(10, Math.max(2, part.length - 2));
      if (visible > 0 && visible + est > maxChars) return `${out.trimEnd()}…`;
      out += part;
      visible += est;
      continue;
    }
    if (visible + part.length > maxChars) return `${(out + part.slice(0, Math.max(0, maxChars - visible))).trimEnd()}…`;
    out += part;
    visible += part.length;
  }
  return out.trim();
}

export function tocEntryText(body: Body): { readonly title: string; readonly isFormula?: true } {
  if (body.kind === 'formula') {
    const latex = stripSymMarkup(body.latex).trim().replace(/^\$+|\$+$/g, '').replace(/\s+/g, ' ');
    return { title: latex || '公式', isFormula: true };
  }
  if (body.kind === 'text') {
    const firstLine = stripSymMarkup(body.text)
      .replace(/<!--[\s\S]*?-->/g, '').replace(STRIP_PIN_RE, '').replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .split(/\r?\n/)
      .map(l => l.replace(STRIP_MD_PREFIX_RE, '').replace(STRIP_CALLOUT_RE, '').replace(/\*\*|__/g, '').trim())
      .find(Boolean) ?? '';
    return { title: truncatePreservingMath(firstLine) || '段落' };
  }
  return { title: truncatePreservingMath(stripSymMarkup(blockTitle(body)).replace(/\s+/g, ' ').trim()) };
}

export function blockTitle(body: Body): string {
  switch (body.kind) {
    case 'mkx': return stripMkxToFallback(body.fallback);
    case 'text': return stripMkxToFallback(body.text);
    case 'formula': return stripMkxToFallback(body.latex);
    case 'table': return body.rows.flat().map(cell => stripMkxToFallback(cell)).join('　');
    case 'image': return stripMkxToFallback(body.alt);
    case 'list': return body.order === 'number' ? '步骤列表' : '要点列表';
    case 'related': return `${relatedLabel(body.target)} · ${body.allOf.map(c => c.id).join('、')}`;
    case 'reference': return REF_ROLES[body.role];
    case 'interaction':
      return typeof body.view.title === 'string' && body.view.title.trim() ? stripMkxToFallback(body.view.title) : '互动实验';
  }
}

export function blockExcerpt(block: Block, tree: ReadonlyMap<string | null, readonly Block[]>, maxChars = 800): string {
  const parts: string[] = [];
  const visit = (item: Block, depth: number) => {
    const kids = tree.get(item.id) ?? [];
    if (item.body.kind !== 'list' || !kids.length) {
      const text = blockTitle(item.body).trim();
      if (text) parts.push(text);
    }
    if (depth < 4) for (const child of kids) visit(child, depth + 1);
  };
  visit(block, 0);
  return parts.join('\n').slice(0, maxChars).trim();
}

export function outline(blocks: readonly Block[]) {
  const children = new Map<string | null, Block[]>();
  for (const block of blocks) {
    const group = children.get(block.parentId);
    if (group) group.push(block);
    else children.set(block.parentId, [block]);
  }
  const flatten = (parent: string | null, depth: number): { block: Block; depth: number }[] =>
    (children.get(parent) ?? []).flatMap(block => [{ block, depth }, ...flatten(block.id, depth + 1)]);
  return { children, entries: flatten(null, 0) };
}
