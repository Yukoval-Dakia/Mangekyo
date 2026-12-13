import { describe, expect, it } from 'vitest';
import { stripMkxToFallback } from './index.ts';

describe('stripMkxToFallback', () => {
  it('replaces every complete or unfinished fence while preserving Markdown order and line endings', () => {
    const markdown = '## 开头\r\n\r\n```mkx id="a" fallback="看线条的走势。"\r\n'
      + '<Stage><Path d="M0 0 L10 8" /></Stage>\r\n```\r\n\r\n**正文**\r\n'
      + '```mkx id="b" fallback="对比两个点。"\r\n<Stage><Circle cx={';
    expect(stripMkxToFallback(markdown)).toBe('## 开头\r\n\r\n看线条的走势。\r\n\r\n**正文**\r\n对比两个点。');
  });

  it.each([
    '', ' fallback=""', ' fallback="<Stack>源代码</Stack>"', ' fallback="&lt;Stack&gt;"',
    ' fallback="![](https://example.test/pixel)"', ' fallback="{x + 1}"', ' fallback=bare',
    ' fallback="没有写完', ' fallback="一个" fallback="两个"',
  ])('uses the generic summary for a missing or unusable fallback %s', header => {
    expect(stripMkxToFallback('```mkx' + header + '\n<Stack><Metric value={3')).toBe('此处有一幅交互图解。');
  });

  it('keeps a completed fallback despite later malformed header fields or unsafe body contents', () => {
    const source = '```mkx fallback="图解摘要" title="未闭合\n<script>alert(1)</script>';
    expect(stripMkxToFallback(source)).toBe('图解摘要');
    expect(stripMkxToFallback('```mkx fallback="图解摘要"\n' + '<Stack>'.repeat(3000))).toBe('图解摘要');
  });

  it.each(['`', '``', '```', '```m', '```mk'])('hides an unfinished fence opener %s', opener => {
    expect(stripMkxToFallback('正文\n' + opener)).toBe('正文\n');
  });

  it('leaves non-mkx Markdown and ordinary fenced code byte-for-byte intact', () => {
    const markdown = 'x < y 和 `mkx`。\n\n````markdown\n```mkx\n<Stack />\n```\n````\n';
    expect(stripMkxToFallback(markdown)).toBe(markdown);
    expect(stripMkxToFallback('```js\nconst x = 1;\n```')).toBe('```js\nconst x = 1;\n```');
  });

  it('recognizes nested quote/list fences and ignores more-indented fence-like content', () => {
    const source = '> - ```mkx fallback="图解"\n>   <Stack />\n>   ```\n\n正文\n';
    expect(stripMkxToFallback(source)).toBe('图解\n\n正文\n');
    expect(stripMkxToFallback('```mkx\n    ```\n<Stack>源代码</Stack>\n```\n')).toBe('此处有一幅交互图解。');
  });
});
