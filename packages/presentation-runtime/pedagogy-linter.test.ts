import { describe, expect, it } from 'vitest';
import type { InteractiveArtifactV2, MicroCanvasNodeV2 } from '@mangekyo/contracts/presentation';
import { lintArtifactPedagogy, lintTextbookBlocksPedagogy } from './pedagogy-linter.ts';

const makeCanvasArtifact = (
  nodePatch: Partial<MicroCanvasNodeV2>, extra: Partial<InteractiveArtifactV2> = {},
): InteractiveArtifactV2 => ({
  version: 2, id: 'art-test', revision: 'r1', title: '演示图解', fallback: '核心结论',
  sections: [{
    id: 'sec-1', title: '主图', layout: 'stack',
    nodes: [{
      kind: 'micro_canvas', id: 'mc-1', label: '交互画布', fallback: '核心结论',
      markup: '<svg viewBox="0 0 200 100"><circle cx="50" cy="50" r="10" fill="var(--primary)" /></svg>',
      ...nodePatch,
    }],
  }],
  ...extra,
});

describe('ArtifactPedagogyLinter (MAN-96)', () => {
  it('auto-downgrades static prose and static table micro_canvas to NativeKit blocks', () => {
    const proseRes = lintArtifactPedagogy(makeCanvasArtifact({
      markup: '<div class="box"><p>能量守恒意味着孤立系统总能量不变。</p><p>仅适用于无外力做功情形。</p></div>',
    }));
    expect(proseRes.ok).toBe(true);
    expect(proseRes.findings.some(f => f.code === 'STATIC_MICRO_CANVAS_DOWNGRADED' && f.severity === 'warning')).toBe(true);
    const proseNode = proseRes.view.sections[0]!.nodes[0]!;
    expect(proseNode).toMatchObject({ kind: 'annotatedText', paragraphs: [expect.anything(), expect.anything()] });

    const tableRes = lintArtifactPedagogy(makeCanvasArtifact({
      markup: '<div class="mk-table-wrap"><table><tr><th>方法</th><th>条件</th><th>优点</th></tr>'
        + '<tr><td>代入法</td><td>系数为1</td><td>直观</td></tr></table></div>',
    }));
    expect(tableRes.ok).toBe(true);
    expect(tableRes.view.sections[0]!.nodes[0]).toMatchObject({
      kind: 'compare', dimensions: [{ label: '条件' }, { label: '优点' }], items: [{ label: '代入法' }],
    });
  });

  it('prevents capture from bypassing the textbook demo boundary and rejects malformed drafts', () => {
    const view = makeCanvasArtifact({ markup: '<input type=text>' }, { capture: { slots: [{ id: 'x', kind: 'text', label: 'x' }] } });
    expect(lintArtifactPedagogy(view).ok).toBe(true);
    const gate = lintTextbookBlocksPedagogy([
      { id: 'x', body: { kind: 'interaction', view } }, { id: 'y', body: { kind: 'interaction', view: { version: 2 } } },
    ]);
    expect(gate.errors).toHaveLength(2);
  });
});
