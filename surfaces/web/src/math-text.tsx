import { hasInline, mapDollarMath } from '@mangekyo/presentation-runtime/mkx';
import { Inline, inlineMarkdown } from './presentation/mkx/Inline.tsx';
import {
  memo, useId, useMemo, useRef, type AnchorHTMLAttributes, type HTMLAttributes, type KeyboardEvent,
  type MouseEvent, type PointerEvent, type ReactNode,
} from 'react';
import Markdown, { defaultUrlTransform, type Components, type ExtraProps, type Options } from 'react-markdown';
import math from 'remark-math';
import renderMath from 'rehype-katex';
import { mathOptions } from './presentation/math-options.ts';
import { transformCitationsToMarkdown, type IndexedCitation } from './shell/inline-citations';
import { openReferenceWorkslot } from './shell/AppShell';
import {
  hasSymDirective, MK_SYM_BOTH_PREFIX, MK_SYM_PREFIX, MK_SYM_VAL_PREFIX, parseSymHref,
  sanitizeSymKey, transformSymSpansToMarkdown, usePageDocState,
} from './presentation/page-doc-state.ts';
import { cleanHumanText, handleSpaNavigation } from './today-v2/shared';
import { navigateSpa } from './shared/safe-navigation';
import {
  foldTexEscapes, normalizeMathDelimiters, normalizeMathLineBreaks, parseMarkdownTable, remendStreamingMarkdown, splitMarkdownBlocks,
} from './math-blocks';

export { parseMarkdownTable, remendStreamingMarkdown, splitMarkdownBlocks };

const MK_CITE_PREFIX = '#mk-cite-';
const REMARK_PLUGINS: NonNullable<Options['remarkPlugins']> = [math];

function isMathCode(node: MarkdownChild | undefined, className: string) {
  if (node?.type !== 'element' || node.tagName !== 'code') return false;
  const classes = node.properties.className;
  return Array.isArray(classes) && classes.includes(className);
}

function prepareMath(node: MarkdownElement) {
  if (node.tagName === 'p') {
    // CSS :only-child ignores the text surrounding an inline equation.
    const content = node.children.filter(child => child.type !== 'text' || child.value.trim() !== '');
    if (content.length === 1 && isMathCode(content[0], 'math-inline')) {
      node.properties.dataStandaloneMath = 'true';
    }
  }
  // Both remark-math and fenced math blocks emit <code class="language-math">.
  if (isMathCode(node, 'language-math')) {
    for (const child of node.children) {
      if (child.type === 'text') child.value = normalizeMathLineBreaks(child.value);
    }
    return;
  }
  for (const child of node.children) if (child.type === 'element') prepareMath(child);
}

const REHYPE_PLUGINS: NonNullable<Options['rehypePlugins']> = [
  () => (tree) => {
    for (const node of tree.children) if (node.type === 'element') prepareMath(node);
  },
  [renderMath, mathOptions],
];
const RICH_TEXT_RE = /[$\\`*_~[\]<>#|\n]|^\s*(?:[-+•]|\d+\.)\s|https?:\/\//;
const INLINE_CELL_COMPONENTS: Components = { p: ({ children }) => <>{children}</> };

const isInternalHref = (url: string) =>
  url.startsWith(MK_CITE_PREFIX) || url.startsWith(MK_SYM_PREFIX) ||
  url.startsWith(MK_SYM_VAL_PREFIX) || url.startsWith(MK_SYM_BOTH_PREFIX);
const urlTransform = (url: string) => (isInternalHref(url) ? url : defaultUrlTransform(url));

function preprocessMathText(text: string, citations?: ReadonlyMap<string, IndexedCitation>, textbook = false): string {
  const markdown = transformSymSpansToMarkdown(transformCitationsToMarkdown(text, citations));
  return normalizeMathDelimiters(markdown, textbook);
}

const MathBlock = memo(function MathBlock({ block, components }: { readonly block: string; readonly components?: Components | undefined }) {
  const table = parseMarkdownTable(block);
  if (table) {
    const cellComponents = components ? { ...components, ...INLINE_CELL_COMPONENTS } : INLINE_CELL_COMPONENTS;
    const renderCell = (content: string) => (
      <Markdown skipHtml remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS}
        urlTransform={urlTransform} components={cellComponents}>
        {content}
      </Markdown>
    );
    return (
      <div className="md-table-wrap">
        <table className="md-table">
          <thead>
            <tr>
              {table.headers.map((cell, ci) => (
                <th key={ci} style={table.alignments[ci] !== 'left' ? { textAlign: table.alignments[ci] } : undefined}>
                  {renderCell(cell)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, ri) => (
              <tr key={ri}>
                {table.headers.map((_, ci) => (
                  <td key={ci} style={table.alignments[ci] !== 'left' ? { textAlign: table.alignments[ci] } : undefined}>
                    {renderCell(row[ci] ?? '')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  // remark-math needs separate delimiter lines for display mode.
  const display = /^\$\$((?:\\.|[^\\$\n])+)\$\$$/.exec(block);
  const quoted = /^> \$\$((?:\\.|[^\\$\n])+)\$\$$/.exec(block);
  const tex = display?.[1] ?? quoted?.[1];
  const source = !tex ? block : quoted ? `> $$\n> ${tex}\n> $$` : `$$\n${tex}\n$$`;
  return (
    <Markdown skipHtml remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS}
      urlTransform={urlTransform} {...(components ? { components } : {})}>
      {source}
    </Markdown>
  );
});

type MarkdownElement = NonNullable<ExtraProps['node']>;
type MarkdownChild = MarkdownElement['children'][number];

export function HighlightedMathText({ text, start, end }: { text: string; start: number; end: number }) {
  const source = preprocessMathText(text);
  const from = preprocessMathText(text.slice(0, start)).length;
  const to = preprocessMathText(text.slice(0, end)).length;
  const mark = (children: MarkdownChild[]): MarkdownElement => ({
    type: 'element', tagName: 'mark', properties: { className: ['iqdb-passage-mark'] }, children,
  });
  function highlight(node: MarkdownChild): MarkdownChild[] {
    const left = node.position?.start.offset;
    const right = node.position?.end.offset;
    if (left === undefined || right === undefined || right <= from || left >= to) return [node];
    if (node.type === 'text') {
      if (source.slice(left, right) !== node.value) return [mark([node])];
      const a = Math.max(0, from - left);
      const b = Math.min(node.value.length, to - left);
      const part = (value: string): MarkdownChild => ({ type: 'text', value });
      return [part(node.value.slice(0, a)), mark([part(node.value.slice(a, b))]), part(node.value.slice(b))];
    }
    if (node.type === 'element') {
      if (node.tagName === 'code') return [mark([node])];
      node.children = node.children.flatMap(highlight);
    }
    return [node];
  }
  const plugins: NonNullable<Options['rehypePlugins']> = [() => (tree) => {
    for (const node of tree.children) if (node.type === 'element') node.children = node.children.flatMap(highlight);
  }, ...REHYPE_PLUGINS];
  return <Markdown skipHtml remarkPlugins={REMARK_PLUGINS} rehypePlugins={plugins} urlTransform={urlTransform}>{source}</Markdown>;
}

type SymSpanProps = HTMLAttributes<HTMLSpanElement> & ExtraProps & {
  'data-sym'?: string | undefined;
  'data-sym-value'?: string | undefined;
};

function SymInline({
  scopeId, symKey, valKey, baseClass, extra, children,
}: {
  readonly scopeId?: string | undefined;
  readonly symKey?: string | undefined;
  readonly valKey?: string | undefined;
  readonly baseClass?: string | undefined;
  readonly extra?: HTMLAttributes<HTMLSpanElement> | undefined;
  readonly children?: ReactNode;
}) {
  const { activeSym, values, symRoles, setActiveSym } = usePageDocState(scopeId);
  const preview = useRef(false);
  symKey ??= valKey;
  const active = Boolean(symKey && activeSym === symKey);
  const liveVal = valKey && Object.hasOwn(values, valKey) ? values[valKey] : undefined;
  const cls = [baseClass, symKey ? 'mk-sym' : '', valKey ? 'mk-sym-value' : '', active ? 'is-sym-active' : '']
    .filter(Boolean).join(' ');
  // A real click follows pointer entry and focus. Confirm that preview before allowing a second click to toggle it off.
  const activate = () => {
    preview.current = true;
    if (symKey) setActiveSym(symKey);
  };
  const clear = () => {
    preview.current = false;
    if (active) setActiveSym(null);
  };
  const interactive = symKey ? {
    role: 'button' as const,
    tabIndex: 0,
    onFocus: activate,
    onBlur: clear,
    onPointerEnter: (e: PointerEvent<HTMLSpanElement>) => { if (e.pointerType !== 'touch') activate(); },
    onPointerLeave: (e: PointerEvent<HTMLSpanElement>) => { if (e.pointerType !== 'touch') clear(); },
    onClick: () => {
      setActiveSym(active && !preview.current ? null : symKey);
      preview.current = false;
    },
    onKeyDown: (e: KeyboardEvent<HTMLSpanElement>) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        preview.current = false;
        setActiveSym(active ? null : symKey);
      }
    },
  } : {};
  return (
    <span
      {...extra}
      {...interactive}
      className={cls || undefined}
      data-sym={symKey}
      data-sym-tone={symKey ? symRoles[symKey] : undefined}
      data-sym-value={valKey}
      data-sym-active={active ? 'true' : undefined}
    >
      {liveVal !== undefined ? String(liveVal) : children}
    </span>
  );
}

interface MathTextProps {
  textbook?: boolean;
  recordTitles?: ReadonlyMap<string, string> | undefined;
  text: string; streaming?: boolean;
  citations?: ReadonlyMap<string, IndexedCitation> | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  symScopeId?: string | undefined;
}

function MarkdownText({ text, streaming = false, citations, onNavigate, symScopeId, textbook, recordTitles }: MathTextProps) {
  const hasSym = useMemo(() => hasSymDirective(text), [text]);
  const hasRecords = textbook && text.includes('/materials/records/');
  const inlineId = useId();
  const inline = useMemo(() => hasInline(text, streaming) ? inlineMarkdown(text, streaming, inlineId) : null,
    [text, streaming, inlineId]);
  const plainFastPath = !inline && !citations?.size && !hasSym && !hasRecords && !RICH_TEXT_RE.test(text);
  const blocks = useMemo(() => {
    if (plainFastPath) return [] as string[];
    const source = inline?.markdown ?? text;
    return splitMarkdownBlocks(preprocessMathText(streaming ? remendStreamingMarkdown(source) : source, citations, textbook));
  }, [plainFastPath, inline, text, streaming, citations, textbook]);

  const components = useMemo<Components | undefined>(() => {
    if (!inline && !citations?.size && !hasSym && !hasRecords) return undefined;
    const out: Components = {
      a(props: AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps) {
        const href = typeof props.href === 'string' ? props.href : '';
        if (hasRecords && href.startsWith('/materials/records/')) {
          const id = href.slice('/materials/records/'.length).split(/[?#]/, 1)[0]!;
          const title = props.children === '查看关联材料' && cleanHumanText(recordTitles?.get(id));
          return <a className="tb-record-link" href={href} title={props.title}
            onClick={e => handleSpaNavigation(e, href, onNavigate ?? navigateSpa)}>
            {title || props.children}
          </a>;
        }
        if (inline && href.startsWith(inline.prefix)) {
          const node = inline.nodes[Number(href.slice(inline.prefix.length))];
          if (node && node.kind !== 'text') return <Inline node={node} renderText={renderMathRuns} />;
        }
        if (hasSym) {
          const parsed = parseSymHref(href);
          if (parsed) {
            return <SymInline scopeId={symScopeId} symKey={parsed.symKey} valKey={parsed.valKey}>{props.children}</SymInline>;
          }
        }
        if (citations?.size && href.startsWith(MK_CITE_PREFIX)) {
          const entry = citations.get(href.slice(MK_CITE_PREFIX.length));
          if (!entry) return null;
          const title = `${entry.badge} · ${entry.label}`;
          const ariaLabel = `参考来源 ${entry.index}：${title}`;
          const recall = entry.recall;
          if (recall) return (
            <button type="button" className="mk-cite-badge mk-cite-badge--recall" title={title} aria-label={ariaLabel}
              onClick={() => openReferenceWorkslot({ recall })}>{entry.index}</button>
          );
          return entry.href ? (
            <a className="mk-cite-badge" href={entry.href} title={title} aria-label={ariaLabel}
              onClick={(e: MouseEvent<HTMLAnchorElement>) => handleSpaNavigation(e, entry.href!, onNavigate)}>
              {entry.index}
            </a>
          ) : (
            <span className="mk-cite-badge mk-cite-badge--static" title={title} aria-label={ariaLabel}>{entry.index}</span>
          );
        }
        const { node: _node, ...rest } = props;
        return <a {...rest} />;
      },
    };
    if (hasSym) {
      out.span = (props: SymSpanProps) => {
        const { node: _node, className, children, 'data-sym': rawSym, 'data-sym-value': rawVal, ...rest } = props;
        const symKey = sanitizeSymKey(rawSym) ?? undefined;
        const valKey = sanitizeSymKey(rawVal) ?? undefined;
        if (!symKey && !valKey) return <span {...rest} className={className}>{children}</span>;
        return <SymInline scopeId={symScopeId} symKey={symKey} valKey={valKey} baseClass={className} extra={rest}>{children}</SymInline>;
      };
    }
    return out;
  }, [citations, inline, onNavigate, hasSym, symScopeId, hasRecords, recordTitles]);

  if (plainFastPath) return text ? <p>{text}</p> : null;
  return <>{blocks.map((block, index) => <MathBlock key={index} block={block} components={components} />)}</>;
}

const staticComponents: Components = {
  a: ({ children }) => <>{children}</>,
  img: ({ alt }) => <>{alt}</>,
};

export function StaticMarkdown({ text }: { text: string }) {
  const blocks = splitMarkdownBlocks(normalizeMathDelimiters(text));
  return <>{blocks.map((block, index) => <MathBlock key={index} block={block} components={staticComponents} />)}</>;
}

// MKX labels are plain text with isolated equations. Never parse the surrounding text as Markdown.
const MathText = memo(function MathText(props: MathTextProps & { mathOnly?: boolean }) {
  if (!props.mathOnly) return <MarkdownText {...props} />;
  return <>{mapDollarMath<ReactNode>(props.text, part => part.replace(/\\\$/g, '$'), (span, at) => {
    const display = span.startsWith('$$');
    const width = display ? 2 : 1;
    const tex = span.slice(width, -width).replace(/\\?\$/g, '\\textdollar{}');
    const block = display ? '$$\n' + tex + '\n$$' : '$' + tex + '$';
    return <MathBlock key={at} block={block} components={INLINE_CELL_COMPONENTS} />;
  })}</>;
});

export function MathLabel({ text }: { text: string }) {
  const normalized = text.includes('\\') ? normalizeMathDelimiters(foldTexEscapes(text)) : text;
  return <MathText text={normalized} mathOnly />;
}

export function renderMathRuns(value: string, simple = false) {
  return !simple && value.includes('$') ? <MathText text={value} mathOnly /> : value;
}

export default MathText;
