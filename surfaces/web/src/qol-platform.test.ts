import { describe, expect, it } from 'vitest';
import { ApiError, describeAuthoringError, formatLearnerError, sanitizeLearnerText } from './api';
import { humanizeAgentStepLabel } from './learning-labels';
import { parseMarkdownTable, remendStreamingMarkdown, splitMarkdownBlocks } from './math-blocks';
import { isImeComposing } from './ui/ime';

describe('MAN-26 QoL platform primitives', () => {
  it('detects IME composition across nativeEvent, synthetic, and Safari keyCode 229', () => {
    expect(isImeComposing({ nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeComposing({ isComposing: true })).toBe(true);
    expect(isImeComposing({ keyCode: 229 })).toBe(true);
    expect(isImeComposing({ nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeComposing(null)).toBe(false);
  });

  it('auto-closes streaming markdown/math delimiters and preserves block stability', () => {
    expect(remendStreamingMarkdown('这是**加粗')).toBe('这是**加粗**');
    expect(remendStreamingMarkdown('重点*斜体')).toBe('重点*斜体*');
    expect(remendStreamingMarkdown('行内`code')).toBe('行内`code`');
    expect(remendStreamingMarkdown('公式 $a^2+b^2')).toBe('公式 $a^2+b^2$');
    expect(remendStreamingMarkdown('$$\n\\frac{1}{2}')).toBe('$$\n\\frac{1}{2}\n$$');
    expect(remendStreamingMarkdown('链接 [教材](https://example.com/a')).toBe('链接 [教材](https://example.com/a)');
    expect(remendStreamingMarkdown('```ts\nconst x = 1')).toBe('```ts\nconst x = 1\n```');
    expect(remendStreamingMarkdown('~~~py\nprint(1)')).toBe('~~~py\nprint(1)\n~~~');
    expect(remendStreamingMarkdown('~~~\n$$x\n**bold\n~~~')).toBe('~~~\n$$x\n**bold\n~~~');
    expect(remendStreamingMarkdown('公式 $a ** b')).toBe('公式 $a ** b$');

    const md = '第一段已完成。\n\n$$\nE = mc^2\n\nF = ma\n$$\n\n```js\nconst a = 1;\n\nreturn a;\n```\n\n最后一段正在输入';
    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toHaveLength(4);
    expect(blocks[0]).toBe('第一段已完成。');
    expect(blocks[1]).toContain('E = mc^2');
    expect(blocks[2]).toContain('const a = 1;');
    expect(splitMarkdownBlocks(md + '更多字').slice(0, 3)).toEqual(blocks.slice(0, 3));
    const tBlocks = splitMarkdownBlocks('### 对照\n| 项 | 表达 |\n| :--- | ---: |\n| 绝对值 | $|x|$ |\n后文');
    expect(tBlocks).toHaveLength(3);
    expect(parseMarkdownTable(tBlocks[1]!)).toEqual({ headers: ['项', '表达'], alignments: ['left', 'right'], rows: [['绝对值', '$|x|$']] });
  });

  it('maps raw network/HTTP/ULID/slug errors into friendly Chinese copy and fixes models deep-link', () => {
    expect(formatLearnerError(new TypeError('Failed to fetch'))).toContain('草稿已保留');
    expect(formatLearnerError(new ApiError(500))).not.toMatch(/HTTP\s*500/i);
    expect(formatLearnerError(new Error('HTTP 500'))).toContain('服务遇到了一点小问题');
    expect(formatLearnerError(new Error('请求失败：HTTP 500'))).toBe('请求失败');
    expect(formatLearnerError(new ApiError(500, '请求失败：HTTP 500'))).toBe('请求失败');
    expect(new ApiError(503, 'model_unavailable', 'model_unavailable').message).not.toContain('model_unavailable');
    expect(formatLearnerError(new ApiError(502, 'HTTP 502'))).toContain('繁忙');
    expect(sanitizeLearnerText('knowledge-maintenance-call-v1 garden:4A117CD74E0D3FCBBF1748DEDC')).not.toMatch(/4A117CD74E0D3FCBBF1748DEDC|knowledge-maintenance-call-v1/);
    expect(humanizeAgentStepLabel('knowledge-maintenance-call-v1')).toBe('正在整理知识库关联');
    expect(humanizeAgentStepLabel('{"raw":"json"}')).toBe('同伴正在处理…');
    expect(describeAuthoringError(new ApiError(503, '', 'model_unavailable')).actionHref).toBe('/me?section=models');
  });
});
