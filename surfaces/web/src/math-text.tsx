import { memo, useMemo, type AnchorHTMLAttributes, type MouseEvent } from 'react';
import Markdown, { defaultUrlTransform, type Components, type ExtraProps, type Options } from 'react-markdown';
import math from 'remark-math';
import renderMath from 'rehype-katex';
import 'katex/dist/katex.min.css';
import { transformCitationsToMarkdown, type IndexedCitation } from './shell/inline-citations';
import { handleSpaNavigation } from './today-v2/shared';
import { parseMarkdownTable, remendStreamingMarkdown, splitMarkdownBlocks } from './math-blocks';

export { parseMarkdownTable, remendStreamingMarkdown, splitMarkdownBlocks };

const MK_CITE_PREFIX = '#mk-cite-';
const REMARK_PLUGINS: NonNullable<Options['remarkPlugins']> = [math];
const REHYPE_PLUGINS: NonNullable<Options['rehypePlugins']> = [[renderMath, { trust: false, throwOnError: false }]];
const RICH_TEXT_RE = /[$\\`*_~[\]<>#|\n]|^\s*(?:[-+•]|\d+\.)\s|https?:\/\//;

function urlTransform(url: string): string {
  if (url.startsWith(MK_CITE_PREFIX)) return url;
  return defaultUrlTransform(url);
}

function preprocessMathText(text: string, citations?: ReadonlyMap<string, IndexedCitation>): string {
  // Chat providers use both TeX and Markdown math delimiters. Leave code examples alone.
  return transformCitationsToMarkdown(text, citations)
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\\\[([\s\S]*?)\\\]/g, (_, value: string) => '\n\n$$\n' + value + '\n$$\n\n')
            .replace(/\\\(([^\n]*?)\\\)/g, (_, value: string) => '$' + value + '$'),
    )
    .join('');
}

const INLINE_CELL_COMPONENTS: Components = {
  p: ({ children }) => <>{children}</>,
};

/**
 * Frozen block renderer: completed blocks stay memoized during streaming,
 * avoiding O(N^2) per-frame markdown/KaTeX reparsing.
 */
const MathBlock = memo(function MathBlock({
  block,
  components,
}: {
  readonly block: string;
  readonly components?: Components | undefined;
}) {
  const table = parseMarkdownTable(block);
  if (table) {
    const cellComponents = components ? { ...components, ...INLINE_CELL_COMPONENTS } : INLINE_CELL_COMPONENTS;
    return (
      <div className="md-table-wrap">
        <table className="md-table">
          <thead>
            <tr>
              {table.headers.map((cell, ci) => (
                <th key={ci} style={table.alignments[ci] !== 'left' ? { textAlign: table.alignments[ci] } : undefined}>
                  <Markdown skipHtml remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} urlTransform={urlTransform} components={cellComponents}>
                    {cell}
                  </Markdown>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, ri) => (
              <tr key={ri}>
                {table.headers.map((_, ci) => (
                  <td key={ci} style={table.alignments[ci] !== 'left' ? { textAlign: table.alignments[ci] } : undefined}>
                    <Markdown skipHtml remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} urlTransform={urlTransform} components={cellComponents}>
                      {row[ci] ?? ''}
                    </Markdown>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <Markdown
      skipHtml
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      urlTransform={urlTransform}
      {...(components ? { components } : {})}
    >
      {block}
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
    const left = node.position?.start.offset, right = node.position?.end.offset;
    if (left === undefined || right === undefined || right <= from || left >= to) return [node];
    if (node.type === 'text') {
      // Markdown escapes and entities can decode to fewer characters than their source.
      if (source.slice(left, right) !== node.value) return [mark([node])];
      const a = Math.max(0, from - left), b = Math.min(node.value.length, to - left);
      const part = (value: string): MarkdownChild => ({ type: 'text', value });
      return [part(node.value.slice(0, a)), mark([part(node.value.slice(a, b))]), part(node.value.slice(b))];
    }
    if (node.type === 'element') {
      if (node.tagName === 'code') return [mark([node])];
      node.children = node.children.flatMap(highlight);
    }
    return [node];
  }
  const plugins: NonNullable<Options['rehypePlugins']> = [() => tree => {
    for (const node of tree.children) if (node.type === 'element') node.children = node.children.flatMap(highlight);
  }, ...REHYPE_PLUGINS];
  return <Markdown skipHtml remarkPlugins={REMARK_PLUGINS} rehypePlugins={plugins} urlTransform={urlTransform}>{source}</Markdown>;
}

const MathText = memo(function MathText({
  text,
  streaming = false,
  citations,
  onNavigate,
}: {
  text: string;
  streaming?: boolean;
  citations?: ReadonlyMap<string, IndexedCitation> | undefined;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const plainFastPath = (!citations || citations.size === 0) && !RICH_TEXT_RE.test(text);
  const blocks = useMemo(() => {
    if (plainFastPath) return [] as string[];
    const prepared = preprocessMathText(streaming ? remendStreamingMarkdown(text) : text, citations);
    return splitMarkdownBlocks(prepared);
  }, [plainFastPath, text, streaming, citations]);

  const components = useMemo<Components | undefined>(() => {
    if (!citations?.size) return undefined;
    return {
      a(props: AnchorHTMLAttributes<HTMLAnchorElement>) {
        const href = typeof props.href === 'string' ? props.href : '';
        if (href.startsWith(MK_CITE_PREFIX)) {
          const id = href.slice(MK_CITE_PREFIX.length);
          const entry = citations.get(id);
          if (!entry) return null;
          const title = `${entry.badge} · ${entry.label}`;
          const ariaLabel = `参考来源 ${entry.index}：${title}`;
          if (entry.href) {
            return (
              <a
                className="mk-cite-badge"
                href={entry.href}
                title={title}
                aria-label={ariaLabel}
                onClick={(event: MouseEvent<HTMLAnchorElement>) => handleSpaNavigation(event, entry.href!, onNavigate)}
              >
                {entry.index}
              </a>
            );
          }
          return (
            <span className="mk-cite-badge mk-cite-badge--static" title={title} aria-label={ariaLabel}>
              {entry.index}
            </span>
          );
        }
        return <a {...props} />;
      },
    };
  }, [citations, onNavigate]);

  if (plainFastPath) return text ? <p>{text}</p> : null;

  return (
    <>
      {blocks.map((block, index) => (
        <MathBlock key={index} block={block} components={components} />
      ))}
    </>
  );
});

export default MathText;
