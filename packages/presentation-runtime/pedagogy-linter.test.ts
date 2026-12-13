import { describe, expect, it } from 'vitest';
import type { InteractiveArtifactV2, MicroCanvasNodeV2 } from '@mangekyo/contracts/presentation';
import { lintArtifactPedagogy, lintTextbookBlocksPedagogy } from './pedagogy-linter.ts';

function makeCanvasArtifact(nodePatch: Partial<MicroCanvasNodeV2>, extra: Partial<InteractiveArtifactV2> = {}): InteractiveArtifactV2 {
  return {
    version: 2,
    id: 'art-test',
    revision: 'r1',
    title: '演示图解',
    fallback: '核心结论',
    sections: [
      {
        id: 'sec-1',
        title: '主图',
        layout: 'stack',
        nodes: [
          {
            kind: 'micro_canvas',
            id: 'mc-1',
            label: '交互画布',
            fallback: '核心结论',
            markup: '<svg viewBox="0 0 200 100"><circle cx="50" cy="50" r="10" fill="var(--primary)" /></svg>',
            ...nodePatch,
          },
        ],
      },
    ],
    ...extra,
  };
}

describe('ArtifactPedagogyLinter (MAN-96)', () => {
  it('blocks micro_canvas with >3 independent form/slider controls and allows <=3', () => {
    const fourSliders = makeCanvasArtifact({
      markup: [
        '<input type="range" id="a" />',
        '<input type="range" id="b" />',
        '<input type="range" id="c" />',
        '<input type="range" id="d" />',
      ].join(''),
      script: 'window.MangekyoBridge.setState({ a: 1 });',
    });
    const blocked = lintArtifactPedagogy(fourSliders);
    expect(blocked.ok).toBe(false);
    expect(!blocked.ok && blocked.selfHeal.code).toBe('EXCESSIVE_CANVAS_CONTROLS');

    const threeSliders = makeCanvasArtifact({
      markup: '<input type="range" id="a" /><input type="range" id="b" /><input type="range" id="c" /><input type="hidden" id="h" />',
      script: 'window.MangekyoBridge.setState({ a: 1 });',
    });
    expect(lintArtifactPedagogy(threeSliders).ok).toBe(true);
  });

  it('auto-downgrades static prose and static table micro_canvas to NativeKit blocks', () => {
    const staticProse = makeCanvasArtifact({
      markup: '<div class="box"><p>能量守恒意味着孤立系统总能量不变。</p><p>仅适用于无外力做功情形。</p></div>',
    });
    const proseRes = lintArtifactPedagogy(staticProse);
    expect(proseRes.ok).toBe(true);
    expect(proseRes.findings.some(f => f.code === 'STATIC_MICRO_CANVAS_DOWNGRADED' && f.severity === 'warning')).toBe(true);
    const proseNode = proseRes.view.sections[0]!.nodes[0]!;
    expect(proseNode.kind).toBe('annotatedText');
    if (proseNode.kind === 'annotatedText') {
      expect(proseNode.paragraphs).toHaveLength(2);
    }

    const staticTable = makeCanvasArtifact({
      markup: '<div class="mk-table-wrap"><table><tr><th>方法</th><th>条件</th><th>优点</th></tr>'
        + '<tr><td>代入法</td><td>系数为1</td><td>直观</td></tr></table></div>',
    });
    const tableRes = lintArtifactPedagogy(staticTable);
    expect(tableRes.ok).toBe(true);
    const tableNode = tableRes.view.sections[0]!.nodes[0]!;
    expect(tableNode.kind).toBe('compare');
    if (tableNode.kind === 'compare') {
      expect(tableNode.dimensions.map(d => d.label)).toEqual(['条件', '优点']);
      expect(tableNode.items[0]!.label).toBe('代入法');
    }
  });

  it('blocks quiz/fill-in-the-blank forms smuggled inside demo micro_canvas', () => {
    const radioLeak = makeCanvasArtifact({
      markup: '<label><input type="radio" name="q1" value="A" /> A. 增大</label>'
        + '<label><input type="radio" name="q1" value="B" /> B. 减小</label>',
      script: 'window.MangekyoBridge.setState({ ans: "A" });',
    });
    const blocked = lintArtifactPedagogy(radioLeak, { role: 'demo' });
    expect(blocked.ok).toBe(false);
    expect(!blocked.ok && blocked.selfHeal.code).toBe('DEMO_ASSESSMENT_LEAK');

    for (const markup of ['<input type=radio/>', '<input type=checkbox>', '<textarea></textarea>']) {
      expect(lintArtifactPedagogy(makeCanvasArtifact({ markup })).ok).toBe(false);
    }
    expect(lintArtifactPedagogy(makeCanvasArtifact({ script: 'window.MangekyoBridge.submit({x:1})' })).ok).toBe(false);
    const fillBlankLeak = makeCanvasArtifact({
      markup: '<div>请填入正确答案：<input type="text" id="ans" /><button>提交答案</button></div>',
      script: 'window.MangekyoBridge.setState({ ans: "" });',
    });
    expect(lintArtifactPedagogy(fillBlankLeak, { role: 'demo' }).ok).toBe(false);
    expect(lintArtifactPedagogy(fillBlankLeak, { role: 'practice' }).ok).toBe(true);
  });

  it('blocks SVG coordinates overflowing viewBox and auto-rewrites hardcoded black/white colors to M3E tokens', () => {
    const outOfBounds = makeCanvasArtifact({
      markup: '<svg viewBox="0 0 200 100"><circle cx="260" cy="50" r="8" /></svg>',
    });
    const oobRes = lintArtifactPedagogy(outOfBounds);
    expect(oobRes.ok).toBe(false);
    expect(!oobRes.ok && oobRes.selfHeal.code).toBe('SVG_VIEWBOX_OUT_OF_BOUNDS');

    const deadColors = makeCanvasArtifact({
      markup: '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="80" height="40" fill="#ffffff" stroke="#000" /></svg>',
      style: '.label { color: black; background: #fff; }',
    });
    const colorRes = lintArtifactPedagogy(deadColors);
    expect(colorRes.ok).toBe(true);
    expect(colorRes.findings.some(f => f.code === 'HARDCODED_DEAD_COLOR' && f.severity === 'warning')).toBe(true);
    const fixed = colorRes.view.sections[0]!.nodes[0] as MicroCanvasNodeV2;
    expect(fixed.markup).toContain('var(--surface)');
    expect(fixed.markup).toContain('var(--on-surface)');
    expect(fixed.style).toContain('var(--on-surface)');
    expect(fixed.style).toContain('var(--surface)');
  });

  it('preserves all paragraphs and references while leaving reactive and streaming canvases alone', () => {
    const markup = '<p>A &amp; B</p>'.repeat(15);
    const view = makeCanvasArtifact({ markup, initialState: { unused: true } });
    const repaired = lintArtifactPedagogy(view).view;
    expect(repaired.sections[0]!.nodes[0]).toMatchObject({ kind: 'annotatedText', paragraphs: Array(15).fill('A & B') });
    expect(lintArtifactPedagogy({ ...view, streamingState: 'streaming' }).view.sections).toBe(view.sections);
    for (const linked of ['data-sym="x"', 'data-mk-tabs="t"', 'data-tex="x"']) {
      const reactive = makeCanvasArtifact({ markup: `<span ${linked}>x</span>` });
      expect(lintArtifactPedagogy(reactive).view).toBe(reactive);
    }
    const gate = lintTextbookBlocksPedagogy([{ id: 'b', body: { kind: 'interaction', view, bridgeState: { a: 1 } } }]);
    expect(gate.blocks[0]?.body).toMatchObject({ bridgeState: { a: 1 }, view: { sections: repaired.sections } });
    expect(view.sections[0]!.nodes[0]!.kind).toBe('micro_canvas');

    const decoded = lintArtifactPedagogy(makeCanvasArtifact({ markup: '<p>&#945; &le; 1 &amp; &#x3B2; &ge; 0</p>' }));
    expect(decoded.view.sections[0]!.nodes[0]).toMatchObject({ kind: 'annotatedText', paragraphs: ['α ≤ 1 & β ≥ 0'] });
    for (const lossy of [
      '<p>x<sup>2</sup></p>', '<p>H<sub>2</sub>O</p>', '<p>A &unknownEntity; B</p>',
      '<style>.hidden{display:none}</style><p>题目</p><p class="hidden">答案</p>',
      '<p>题目</p><p style="visibility:hidden">答案</p>',
      '<p>题目</p><p hidden>答案</p>',
      '<pre><code>if x:\n    print(x)\nprint("done")</code></pre>',
      '<p><a href="#detail">详细推导</a></p><div id="detail">步骤</div>',
      '<ol start="3"><li>加热</li><li>冷却</li></ol>',
      '<p style="text-transform:uppercase">m</p>',
      '<p dir="rtl">12-34</p>',
      '<p>模板占位符 {{x}} 保持字面显示</p>',
    ]) {
      const preserved = makeCanvasArtifact({ markup: lossy });
      expect(lintArtifactPedagogy(preserved).view.sections[0]!.nodes[0]!.kind).toBe('micro_canvas');
    }
    const styledHidden = makeCanvasArtifact({ markup: '<p>题目</p><p class="ans">答案</p>', style: '.ans{display:none}' });
    expect(lintArtifactPedagogy(styledHidden).view.sections[0]!.nodes[0]!.kind).toBe('micro_canvas');
    const generatedCss = makeCanvasArtifact({ markup: '<p class="neg">5</p>', style: '.neg::before { content: "−"; }' });
    expect(lintArtifactPedagogy(generatedCss).view.sections[0]!.nodes[0]!.kind).toBe('micro_canvas');
    const transformedCase = makeCanvasArtifact({ markup: '<p class="unit">m</p>', style: '.unit { text-transform: uppercase; }' });
    expect(lintArtifactPedagogy(transformedCase).view.sections[0]!.nodes[0]!.kind).toBe('micro_canvas');
    const sectioned = lintArtifactPedagogy(makeCanvasArtifact({ markup: '<section>12</section><section>34</section>' }));
    expect(sectioned.view.sections[0]!.nodes[0]).toMatchObject({ kind: 'annotatedText', paragraphs: ['12', '34'] });
    const mdTable = makeCanvasArtifact({
      markup: '<table><tr><th>式</th><th>值</th></tr><tr><td>x*y*z</td><td>&lt;A&gt;</td></tr></table>',
    });
    expect(lintArtifactPedagogy(mdTable).view.sections[0]!.nodes[0]!.kind).toBe('micro_canvas');
  });

  it('checks primitive extents, negative origins and nested local viewBoxes', () => {
    const box = (shapes: string) => makeCanvasArtifact({ markup: `<svg viewBox="-10 -10 20 20">${shapes}</svg>` });
    for (const shape of ['<circle cx="9" r="2"/>', '<rect x="-9" width="20"/>', '<polyline points="1,2 3,11"/>']) {
      expect(lintArtifactPedagogy(box(shape))).toMatchObject({ ok: false, selfHeal: { code: 'SVG_VIEWBOX_OUT_OF_BOUNDS' } });
    }
    const inside = box('<svg viewBox="0 0 50 50"><text x="40" y="40">#fff</text></svg><line x1="-10" y2="10"/>');
    expect(lintArtifactPedagogy(inside).view).toBe(inside);
    const defsSymbol = makeCanvasArtifact({
      markup: '<svg viewBox="0 0 20 20"><defs><symbol id="s" viewBox="0 0 200 200">'
        + '<circle cx="100" cy="100" r="50" fill="var(--primary)"/></symbol></defs>'
        + '<use href="#s" width="10" height="10"/></svg>',
    });
    expect(lintArtifactPedagogy(defsSymbol).ok).toBe(true);
    const cssTransformed = makeCanvasArtifact({
      markup: '<svg viewBox="0 0 20 20"><g style="transform:translateX(-100px)">'
        + '<circle cx="110" cy="10" r="5" fill="var(--primary)"/></g></svg>',
    });
    expect(lintArtifactPedagogy(cssTransformed).ok).toBe(true);
    const sheetTransformed = makeCanvasArtifact({
      markup: '<svg viewBox="0 0 20 20"><circle class="shift" cx="110" cy="10" r="5" fill="var(--primary)"/></svg>',
      style: '.shift { transform: translateX(-100px); }',
    });
    expect(lintArtifactPedagogy(sheetTransformed).ok).toBe(true);
  });

  it('changes only paint, preserves fragments and CSS fallbacks, and rejects over-budget repairs', () => {
    const markup = '<svg id="fff"><text style="fill:black">#fff</text><use href="#fff" fill="url(#fff)"/></svg>';
    const style = '#fff{background-color:rgb(255, 255, 255);color:var(--ink,#000)}';
    const view = makeCanvasArtifact({ markup, style });
    const lint = lintArtifactPedagogy(view);
    expect(lint.view.sections[0]!.nodes[0]).toMatchObject({
      markup: markup.replace('black', 'var(--on-surface)'), style: style.replace('rgb(255, 255, 255)', 'var(--surface)'),
    });
    expect(lintArtifactPedagogy(lint.view).findings).toEqual([]);
    const fixedHue = makeCanvasArtifact({ markup: '<svg><path stroke="#3559cf" /></svg>' });
    expect(lintArtifactPedagogy(fixedHue)).toMatchObject({ ok: false, selfHeal: { code: 'HARDCODED_DEAD_COLOR' } });
    const luminanceMask = makeCanvasArtifact({
      markup: '<svg viewBox="0 0 40 40"><defs><mask id="m"><rect width="40" height="40" fill="#fff"/>'
        + '<circle cx="20" cy="20" r="8" fill="#000"/></mask></defs>'
        + '<rect width="40" height="40" fill="var(--primary)" mask="url(#m)"/></svg>',
    });
    const maskLint = lintArtifactPedagogy(luminanceMask);
    expect(maskLint.ok).toBe(true);
    expect(maskLint.findings).toEqual([]);
    expect(maskLint.view.sections[0]!.nodes[0]).toEqual(luminanceMask.sections[0]!.nodes[0]);
    const nearBudget = makeCanvasArtifact({ style: 'a{color:#000}'.repeat(1100) });
    expect(lintArtifactPedagogy(nearBudget)).toMatchObject({ ok: false, selfHeal: { code: 'INVALID_CANVAS' } });
  });

  it.each(['#000', '#000000', 'black', 'rgb(0,0,0)', 'rgb(0 0 0)'])('MAN-277 repairs %s while streaming and at rest', ink => {
    const mask = '<mask id="m"><style>.hole{fill:black}</style><rect fill="white"/><circle style="fill:#000"/></mask>';
    const paints = `<text fill="${ink}">O<tspan style="color:${ink};fill:${ink}">平衡位置</tspan></text>` +
      `<path fill="none" stroke="${ink}"/><rect color="${ink}" fill="var(--primary)" stroke="var(--tertiary)"/>` +
      `<style>svg line{stroke:${ink}}</style>`;
    const markup = '<svg>' + mask + paints + '</svg>';
    for (const extra of [{}, { streamingState: 'streaming' as const }]) {
      const lint = lintArtifactPedagogy(makeCanvasArtifact({ markup, style: `text{fill:${ink}!important}` }, extra));
      expect(lint.ok).toBe(true);
      expect(lint.view.sections[0]!.nodes[0]).toMatchObject({
        markup: '<svg>' + mask + paints.replaceAll(ink, 'var(--on-surface)') + '</svg>',
        style: 'text{fill:var(--on-surface)!important}',
      });
      expect(lintArtifactPedagogy(lint.view).findings).toEqual([]);
    }
  });

  it('returns a local repair for a near-black SVG fill', () => {
    const view = makeCanvasArtifact({ markup: '<svg><text><tspan style="fill:#121814">O</tspan></text></svg>' });
    expect(lintArtifactPedagogy(view)).toMatchObject({
      ok: false, selfHeal: { code: 'HARDCODED_DEAD_COLOR', path: 'sections[].nodes[mc-1]', suggestion: expect.stringContaining('主题色') },
    });
  });

  it('prevents capture from bypassing the textbook demo boundary and rejects malformed drafts', () => {
    const capture = { slots: [{ id: 'x', kind: 'text' as const, label: 'x' }] };
    const view = makeCanvasArtifact({ markup: '<input type=text>' }, { capture });
    expect(lintArtifactPedagogy(view).ok).toBe(true);
    const gate = lintTextbookBlocksPedagogy([
      { id: 'x', body: { kind: 'interaction', view } }, { id: 'y', body: { kind: 'interaction', view: { version: 2 } } },
    ]);
    expect(gate.errors).toHaveLength(2);
  });

  it('completes all 4 slop checks in <5ms and gates textbook interaction blocks before blind rehearsal', () => {
    const art = makeCanvasArtifact({
      markup: '<svg viewBox="0 0 240 120"><line x1="10" y1="20" x2="200" y2="90" stroke="#000000" /></svg>',
      script: 'window.MangekyoBridge.setState({ t: 1 });',
    });
    const t0 = performance.now();
    const res = lintArtifactPedagogy(art);
    const elapsedMs = performance.now() - t0;
    expect(res.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(5);

    const badBlockGate = lintTextbookBlocksPedagogy([
      { id: 'b1', body: { kind: 'text', text: '正文' } },
      { id: 'b2', body: { kind: 'interaction', view: makeCanvasArtifact({ markup: '<form><input type="radio" name="q" /></form>' }) } },
    ]);
    expect(badBlockGate.ok).toBe(false);
    expect(badBlockGate.errors[0]).toContain('b2');
  });
});
