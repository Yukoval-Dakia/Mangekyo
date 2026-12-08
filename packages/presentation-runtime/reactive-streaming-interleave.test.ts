import { describe, expect, it } from 'vitest';
import type { InterleavedArtifactRef } from '@mangekyo/contracts/presentation';
import { splitInterleavedTurn, stripArtifactAnchors } from './interleave.ts';
import { interpolateReactiveText } from './reactive.ts';
import { extractStreamingArtifactPreview } from './streaming.ts';

describe('interpolateReactiveText', () => {
  it('interpolates numbers, fixed precisions, booleans, strings, objects, and nullish boundaries', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const out = interpolateReactiveText(
      'a={{a}}, b={{b}}, z={{z}}, f={{f:.3f}}, neg={{neg:.2f}}, nan={{nan}}, ok={{ok}}, no={{no}}, s={{s}}, n={{n}}, u={{u}}, obj={{obj}}, cyc={{cyc}}',
      {
        a: 3.0,
        b: 2.5,
        z: -0.0001,
        f: 1.23456,
        neg: -0.0001,
        nan: Number.NaN,
        ok: true,
        no: false,
        s: '锐角',
        n: null,
        u: undefined,
        obj: { k: 1 },
        cyc: circular,
      },
    );
    expect(out).toBe('a=3, b=2.5, z=0, f=1.235, neg=0.00, nan=—, ok=是, no=否, s=锐角, n=—, u=—, obj={"k":1}, cyc=—');
  });

  it('preserves LaTeX braces, missing keys, prototype keys, and non-record inputs', () => {
    expect(interpolateReactiveText('', { a: 1 })).toBe('');
    expect(interpolateReactiveText('plain text', { a: 1 })).toBe('plain text');
    expect(interpolateReactiveText('{{a}}', null as unknown as Record<string, unknown>)).toBe('{{a}}');
    expect(interpolateReactiveText('$\\frac{{a}}{{b}}$ {{missing}} {{toString}} {{x}}', { x: 4 })).toBe(
      '$\\frac{{a}}{{b}}$ {{missing}} {{toString}} 4',
    );
  });
});

describe('extractStreamingArtifactPreview', () => {
  it('recovers incomplete JSON strings, escapes, dangling tokens, and returns placeholder sections', () => {
    const titleOnly = extractStreamingArtifactPreview('{"view":{"version":2,"title":"导数几何意义","simpleSummary":"切线斜率逼近');
    expect(titleOnly?.title).toBe('导数几何意义');
    expect(titleOnly?.streamingState).toBe('streaming');
    expect(titleOnly?.sections[0]?.id).toBe('streaming-init');

    const unicodeCut = extractStreamingArtifactPreview('{"view":{"title":"极限恢复\\u4e');
    expect(unicodeCut?.title).toBe('极限恢复');

    const trailingBackslash = extractStreamingArtifactPreview('{"view":{"title":"反斜杠截断\\');
    expect(trailingBackslash?.title).toBe('反斜杠截断');

    const danglingKey = extractStreamingArtifactPreview('{"view":{"title":"尾键截断","simpleSummary":');
    expect(danglingKey?.title).toBe('尾键截断');

    const incompleteBool = extractStreamingArtifactPreview('{"view":{"title":"布尔截断","predictGate":{"prompt":"猜一猜","skippable":tr');
    expect(incompleteBool?.predictGate?.prompt).toBe('猜一猜');
    expect(incompleteBool?.predictGate?.skippable).toBe(true);

    // Bare root object without `view` wrapper
    const bare = extractStreamingArtifactPreview('{"title":"直接视图","sectionLayout":"tabs","visualMode":"rich","detents":[0,1,2]}');
    expect(bare?.title).toBe('直接视图');
    expect(bare?.sectionLayout).toBe('tabs');
    expect(bare?.visualMode).toBe('rich');
    expect(bare?.detents).toEqual([0, 1, 2]);
  });

  it('sanitizes all v2 node kinds, trims incomplete HTML tail, omits streaming script, and blocks unsafe payloads', () => {
    const full = extractStreamingArtifactPreview(
      JSON.stringify({
        view: {
          version: 2,
          id: 'stream-full',
          revision: 'r2',
          title: '多组件流式预览',
          presets: [{ id: 'p1', label: '默认', values: { k: 1 } }],
          sections: [
            {
              id: 's1',
              title: '节1',
              summary: '摘要',
              badge: '新',
              layout: 'columns',
              nodes: [
                { kind: 'text', id: 'n-text', text: '正文' },
                { kind: 'steps', id: 'n-steps', items: ['一步', '二步'] },
                {
                  kind: 'plot',
                  id: 'n-plot',
                  label: '曲线',
                  axes: { xLabel: 'x' },
                  series: [{ id: 'sr1', label: 'y=x', expr: 'x' }],
                  sliders: [{ id: 'sl1', label: 'k', min: 0, max: 5, initial: 1 }],
                },
                {
                  kind: 'topology',
                  id: 'n-graph',
                  label: '图',
                  layout: 'tree',
                  nodes: [
                    { id: 'gn1', label: '根' },
                    { id: 'gn2', label: '坏坐标', x: 10, y: 20 },
                  ],
                  edges: [{ from: 'gn1', to: 'gn2' }],
                },
                {
                  kind: 'compare',
                  id: 'n-cmp',
                  label: '对比',
                  dimensions: [{ id: 'd1', label: '维度' }],
                  items: [{ id: 'i1', label: '甲', cells: { d1: '强' } }],
                },
                { kind: 'timeline', id: 'n-tl', label: '轴', events: [{ id: 'e1', title: '起点' }] },
                { kind: 'checklist', id: 'n-chk', label: '清单', items: [{ id: 'c1', title: '检查' }] },
                { kind: 'linkedText', id: 'n-ann', label: '标注', format: 'math', paragraphs: ['段落'], segments: [{ spanId: 'sp1' }] },
                {
                  kind: 'pivot_actions',
                  id: 'n-piv',
                  actions: [{ id: 'pa1', label: '切换', actionKind: 'switch_dimension', payload: { dim: 'x' } }],
                },
                {
                  kind: 'micro_canvas',
                  id: 'n-mc',
                  label: '微画布',
                  html: '<div class="mk-card"><span>ok</span><div class="unclosed',
                  script: 'console.log("deferred until complete")',
                },
              ],
            },
          ],
        },
      }),
    );
    expect(full?.id).toBe('stream-full');
    const nodes = full?.sections[0]?.nodes ?? [];
    expect(nodes.map(n => n.kind)).toEqual([
      'text', 'steps', 'plot', 'graph', 'compare', 'timeline', 'checklist', 'annotatedText', 'pivot_actions', 'micro_canvas',
    ]);
    const graphNode = nodes[3];
    expect(graphNode && graphNode.kind === 'graph' ? graphNode.nodes.map(n => n.id) : []).toEqual(['gn1']);
    const mcNode = nodes[9];
    expect(mcNode && mcNode.kind === 'micro_canvas' ? mcNode.html : '').toBe('<div class="mk-card"><span>ok</span>');
    expect(mcNode && mcNode.kind === 'micro_canvas' ? mcNode.script : 'present').toBeUndefined();
  });

  it('rejects empty, non-JSON, assessment_contract, forbidden micro_canvas code, and malformed bracket inputs', () => {
    expect(extractStreamingArtifactPreview('')).toBeUndefined();
    expect(extractStreamingArtifactPreview('plain text')).toBeUndefined();
    expect(extractStreamingArtifactPreview('{"view":{"title":"坏","assessment_contract":{"a":1}}}')).toBeUndefined();
    expect(extractStreamingArtifactPreview('{"view":{"title":"坏"]}')).toBeUndefined();
    expect(extractStreamingArtifactPreview('{"'.repeat(70))).toBeUndefined();
    const xssCanvas = extractStreamingArtifactPreview(
      JSON.stringify({
        view: {
          title: '有标题但画布不安全',
          sections: [
            {
              id: 's1',
              nodes: [{ kind: 'micro_canvas', id: 'mc1', label: '坏画布', html: '<img src="https://evil.test/x.png">' }],
            },
          ],
        },
      }),
    );
    // Unsafe micro_canvas is stripped, leaving streaming placeholder instead of leaking unsafe canvas
    expect(xssCanvas?.sections[0]?.id).toBe('streaming-init');
  });
});

describe('stripArtifactAnchors & splitInterleavedTurn', () => {
  const demo1: InterleavedArtifactRef = { key: 'demo-1', matchIds: ['qc-demo', 'demo-1'] };
  const demo2: InterleavedArtifactRef = { key: 'demo-2', matchIds: ['shift-demo'] };
  const practice: InterleavedArtifactRef = { key: 'prac-1', matchIds: ['prac-1'], isPractice: true };

  it('strips explicit and unnamed anchors cleanly', () => {
    expect(stripArtifactAnchors('前文\n\n[[artifact:qc-demo]]\n\n\n后文 [[ARTIFACT]]')).toBe('前文\n\n后文');
    expect(splitInterleavedTurn('仅正文 [[artifact:ghost]]', [])).toEqual([{ kind: 'text', text: '仅正文' }]);
    expect(splitInterleavedTurn('[[artifact:only]]', [])).toEqual([]);
    expect(splitInterleavedTurn('   ', [demo1])).toEqual([{ kind: 'artifact', key: 'demo-1' }]);
  });

  it('places explicit anchors by exact matchIds, fallback order, and appends unplaced items', () => {
    const segs = splitInterleavedTurn(
      '第一段\n\n[[artifact:shift-demo]]\n\n第二段\n\n[[artifact]]\n\n尾声',
      [demo1, demo2, practice],
    );
    expect(segs).toEqual([
      { kind: 'text', text: '第一段' },
      { kind: 'artifact', key: 'demo-2' },
      { kind: 'text', text: '第二段' },
      { kind: 'artifact', key: 'demo-1' },
      { kind: 'text', text: '尾声' },
      { kind: 'artifact', key: 'prac-1' },
    ]);
  });

  it('trims trailing partial anchor only in streaming mode', () => {
    expect(splitInterleavedTurn('正在讲到 [[art', [], { streaming: true })).toEqual([{ kind: 'text', text: '正在讲到' }]);
    expect(splitInterleavedTurn('正在讲到 [[artifact:qc', [], { streaming: true })).toEqual([{ kind: 'text', text: '正在讲到' }]);
    expect(splitInterleavedTurn('保留普通标记 [[note', [], { streaming: true })).toEqual([{ kind: 'text', text: '保留普通标记 [[note' }]);
  });

  it('auto-interleaves multiple demos across markdown, math, and code blocks while keeping practices last', () => {
    const msg = [
      '# 平衡移动',
      '',
      '先看浓度商的定义：',
      '',
      '$$',
      'Q_c = \\frac{[B]^b}{[A]^a}',
      '$$',
      '',
      '```ts',
      'const qc = 1;',
      '',
      'const kc = 2;',
      '```',
      '',
      '## 扰动分析',
      '',
      '增大反应物浓度时系统向正反应移动。',
      '',
      '最后再做一道自测巩固。',
    ].join('\n');

    const segs = splitInterleavedTurn(msg, [demo1, demo2, practice]);
    const artifactOrder = segs.filter(s => s.kind === 'artifact').map(s => s.key);
    expect(artifactOrder).toEqual(['demo-1', 'demo-2', 'prac-1']);
    // Code fence with blank line inside must stay intact in one text block
    expect(segs.some(s => s.kind === 'text' && s.text.includes('const qc = 1;\n\nconst kc = 2;'))).toBe(true);
    // Practice artifact must remain at the very end
    expect(segs[segs.length - 1]).toEqual({ kind: 'artifact', key: 'prac-1' });
  });

  it('keeps single-block lead text intact before trailing artifacts', () => {
    const segs = splitInterleavedTurn('只有一段导语', [demo1, practice]);
    expect(segs).toEqual([
      { kind: 'text', text: '只有一段导语' },
      { kind: 'artifact', key: 'demo-1' },
      { kind: 'artifact', key: 'prac-1' },
    ]);
  });
});
