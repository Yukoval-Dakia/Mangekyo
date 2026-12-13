import { describe, expect, it } from 'vitest';
import { type MkxSegment, splitMkxSegments } from './index.ts';

function block(source: string, streaming = true): Extract<MkxSegment, { kind: 'mkx' }> {
  const part = splitMkxSegments(source, { streaming }).find(segment => segment.kind === 'mkx');
  if (!part) throw new Error('expected mkx block');
  return part;
}

describe('splitMkxSegments', () => {
  it('interleaves Markdown with validated JSX, header metadata and expressions', () => {
    const source = '先读 a < b。\n\n```mkx id="demo-1" title="示意图" fallback="点的位置随 x 改变。"\n'
      + '<Stack tone="primary"><Stage viewBox="0 0 100 80"><Circle cx={clamp(x, 0, 100)} cy="5" r={3} /></Stage>'
      + '<Metric>当前位置 {x > 0 ? x : 0}</Metric></Stack>\n```\n\n继续读。';
    const parts = splitMkxSegments(source);
    expect(parts.map(part => part.kind)).toEqual(['markdown', 'mkx', 'markdown']);
    expect(parts[0]).toEqual({ kind: 'markdown', markdown: '先读 a < b。\n\n' });
    expect(parts[2]).toEqual({ kind: 'markdown', markdown: '\n继续读。' });
    expect(parts[1]).toMatchObject({
      kind: 'mkx', id: 'demo-1', title: '示意图', fallback: '点的位置随 x 改变。', closed: true, error: null,
      document: { children: [{ name: 'Stack', attributes: { tone: 'primary' }, closed: true, children: [
        { name: 'Stage', children: [{ name: 'Circle', attributes: { cx: { source: 'clamp(x, 0, 100)' } } }] },
        { name: 'Metric', children: [{ kind: 'text', value: '当前位置 ' }, { kind: 'expression', source: 'x > 0 ? x : 0' }] },
      ] }] },
    });
  });

  it.each(['<Met', '<Metric val', '<Metric value="不完整', '<Metric value={x > 0 ? 1', '</Sta', '{min(x,'])(
    'keeps complete nodes and omits the incomplete tail %s',
    tail => {
      const part = block('```mkx fallback="图解摘要"\n<Stack><Metric value="3" />' + tail);
      expect(part).toMatchObject({
        fallback: '图解摘要', closed: false, error: null,
        document: { children: [{ name: 'Stack', closed: false, children: [{ name: 'Metric', attributes: { value: '3' } }] }] },
      });
      expect(JSON.stringify(part)).not.toContain('不完整');
    },
  );

  it('never promotes an unfinished mkx opener or body to Markdown', () => {
    const prose = 'Handoff\n\n';
    const fence = '```mkx fallback="图解"\n<Stage viewBox="0 0 10 10"><Path d="M0 0 L1 2" /></Stage>\n```';
    for (let length = 1; length <= fence.length; length++) {
      const parts = splitMkxSegments(prose + fence.slice(0, length), { streaming: true });
      expect(parts.filter(part => part.kind === 'markdown')).toEqual([{ kind: 'markdown', markdown: prose }]);
    }
  });

  it('does not pass through invalid completed syntax or unfinished blocks outside streaming mode', () => {
    expect(block('```mkx\n<Stack><Card /></Stack>', false)).toMatchObject({ document: null, error: 'incomplete-block' });
    expect(block('```mkx\n<Stack><Card />\n```')).toMatchObject({ closed: true, document: null, error: 'invalid-syntax' });
    expect(block('```mkx\n<Stack a="1" a="2" />\n```')).toMatchObject({ document: null, error: 'invalid-syntax' });
    expect(block('```mkx\n<Stack></Card>\n```')).toMatchObject({ document: null, error: 'invalid-syntax' });
  });

  it('keeps only whole path segments in a streaming quoted attribute', () => {
    const part = block('```mkx\n<Stage><Path d="M0 0 L10 20 L30 4e-');
    expect(part.document?.children).toMatchObject([{ name: 'Stage', children: [{ attributes: { d: 'M0 0 L10 20' } }] }]);
    const closedTag = block('```mkx\n<Stage><Path d="M0 0 L10 20 L30 4e-" /></Stage>');
    expect(closedTag.document?.children).toMatchObject([{ name: 'Stage', children: [{ attributes: { d: 'M0 0 L10 20' } }] }]);
    expect(block('```mkx\n<Stage><Path d="M0 0 L10 20 L30 4e-" /></Stage>\n```').error).toBe('invalid-path');
  });

  it('preserves opaque ordinary fences and identifies mkx within a quote', () => {
    const code = '````md\n```mkx\n<Stack />\n```\n````\n';
    const quote = '> ```mkx\n> <Stack />\n> ```\n';
    expect(splitMkxSegments(code + quote)).toMatchObject([
      { kind: 'markdown', markdown: code },
      { kind: 'mkx', closed: true, error: null, document: { children: [{ name: 'Stack' }] } },
    ]);
  });

  it('enforces the complete fence byte budget without truncating markup into Markdown', () => {
    const prefix = '```mkx fallback="小结"\n<Card>';
    const suffix = '</Card>\n```';
    const overhead = new TextEncoder().encode(prefix + suffix).length;
    const max = prefix + 'a'.repeat(16_384 - overhead) + suffix;
    expect(block(max).error).toBeNull();
    expect(block(max.replace('aaaa', '汉汉')).error).toBe('block-too-large');
    expect(block(prefix + '汉'.repeat(6000))).toMatchObject({ fallback: '小结', document: null, error: 'block-too-large' });
  });
});
