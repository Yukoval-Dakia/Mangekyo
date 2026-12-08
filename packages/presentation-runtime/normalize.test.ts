import { describe, expect, it } from 'vitest';
import {
  MICRO_CANVAS_MAX_BYTES,
  MICRO_CANVAS_SCRIPT_MAX_BYTES,
  MICRO_CANVAS_STYLE_MAX_BYTES,
  type InteractiveArtifactV2,
} from '@mangekyo/contracts/presentation';
import {
  hasForbiddenCanvasCode,
  normalizeArtifact,
  verifyArtifactSecurityAndBindings,
} from './normalize.ts';

function makeV2(overrides: Partial<InteractiveArtifactV2> = {}): InteractiveArtifactV2 {
  return {
    version: 2,
    id: 'art-v2',
    revision: 'r1',
    title: '二次函数图像探索',
    fallback: '调节参数 a, b, c 观察抛物线开口与顶点变化',
    sections: [
      {
        id: 'sec-1',
        title: '核心图解',
        layout: 'stack',
        nodes: [{ kind: 'text', id: 't1', text: '开口方向由 a 决定' }],
      },
    ],
    ...overrides,
  };
}

describe('hasForbiddenCanvasCode security guard', () => {
  it('allows standard W3C SVG, XLink, and MathML namespaces', () => {
    expect(hasForbiddenCanvasCode('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"></svg>')).toBe(false);
    expect(hasForbiddenCanvasCode('<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>')).toBe(false);
  });

  it('blocks external URLs, protocol-relative URLs, script src, network, storage, parent escape, and dynamic code', () => {
    const blockedPayloads = [
      '<img src="https://evil.example/a.png">',
      '<a href="http://evil.example">link</a>',
      '<svg xmlns="http://www.w3.org/2000/svg/evil"></svg>',
      'const u = "//cdn.evil.example/x.js";',
      '<img src=//cdn.evil.example/x.png>',
      'background: url(//cdn.evil.example/bg.png);',
      '<script src="foo.js"></script>',
      'fetch("/api/secret")',
      'new XMLHttpRequest()',
      'new WebSocket("ws://x")',
      'new EventSource("/api/events")',
      'navigator.sendBeacon("/leak")',
      'document.cookie',
      'window.top.location',
      'self.parent.postMessage',
      'globalThis.parent',
      'localStorage.getItem("k")',
      'sessionStorage.setItem("k", "v")',
      'indexedDB.open("db")',
      'eval("1+1")',
      'import("./mod.js")',
      'new Function("return 1")',
      'Function("return 1")()',
    ];
    for (const payload of blockedPayloads) {
      expect(hasForbiddenCanvasCode(payload), payload).toBe(true);
    }
  });
});

describe('normalizeArtifact', () => {
  it('rejects non-objects, server-only assessment_contract, invalid versions, and malformed sections/nodes', () => {
    expect(normalizeArtifact(null).ok).toBe(false);
    expect(normalizeArtifact('str').ok).toBe(false);
    expect(normalizeArtifact({ ...makeV2(), assessment_contract: { rubric: 'secret' } }).ok).toBe(false);
    expect(
      normalizeArtifact({
        ...makeV2(),
        sections: [{ id: 's1', title: 'S', layout: 'stack', nodes: [{ kind: 'text', id: 't1', text: 'x', nested: { assessment_contract: 1 } }] }],
      }).ok,
    ).toBe(false);
    expect(normalizeArtifact({ ...makeV2(), version: 3 }).ok).toBe(false);
    expect(normalizeArtifact({ version: 2, id: '', title: 'x', sections: [] }).ok).toBe(false);
    expect(normalizeArtifact({ version: 2, id: 'a', title: 'T', sections: [{ id: '', nodes: [] }] }).ok).toBe(false);
    expect(
      normalizeArtifact({ version: 2, id: 'a', title: 'T', sections: [{ id: 's1', nodes: [{ id: 'n1' }] }] }).ok,
    ).toBe(false);
    expect(
      normalizeArtifact({ version: 2, id: 'a', title: 'T', sections: [{ id: 's1', nodes: [{ id: 'n1', kind: 'unknown_widget' }] }] }).ok,
    ).toBe(false);
  });

  it('normalizes legacy aliases, fills defaults, strips unknown top-level keys, and clamps metadata', () => {
    const res = normalizeArtifact({
      id: 'norm-1',
      title: '演示标题',
      simpleSummary: '一句话摘要',
      unknownExtra: 123,
      sectionLayout: 'grid-invalid',
      sections: [
        {
          id: 's1',
          summary: `  ${'摘'.repeat(300)}  `,
          badge: `  ${'标'.repeat(50)}  `,
          layout: 'columns',
          nodes: [
            { id: 'g1', kind: 'topology', label: '关系', layout: 'dag', nodes: [], edges: [] },
            { id: 'a1', kind: 'linkedText', label: '文本', format: 'prose', paragraphs: ['p'], segments: [] },
            { id: 'mc1', kind: 'micro_canvas', label: '画布', html: '<div>ok</div>' },
          ],
        },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.view.version).toBe(2);
    if (res.view.version !== 2) return;
    expect(res.view.revision).toBe('r1');
    expect(res.view.fallback).toBe('一句话摘要');
    expect(res.view.sectionLayout).toBeUndefined();
    expect(res.view.sections[0]!.title).toBe('s1');
    expect(res.view.sections[0]!.layout).toBe('columns');
    expect(res.view.sections[0]!.summary?.length).toBe(240);
    expect(res.view.sections[0]!.badge?.length).toBe(32);
    expect(res.view.sections[0]!.nodes.map(n => n.kind)).toEqual(['graph', 'annotatedText', 'micro_canvas']);
    const mc = res.view.sections[0]!.nodes[2];
    expect(mc && mc.kind === 'micro_canvas' ? mc.fallback : '').toBe('一句话摘要');
    expect(res.warnings.some(w => w.includes('stripped unknown top-level key'))).toBe(true);
    expect(res.warnings.some(w => w.includes('topology -> graph'))).toBe(true);
    expect(res.warnings.some(w => w.includes('linkedText -> annotatedText'))).toBe(true);
    expect(res.warnings.some(w => w.includes('normalized invalid sectionLayout'))).toBe(true);
  });

  it('delegates version 1 artifacts to strict v1 validator', () => {
    const v1 = normalizeArtifact({
      version: 1,
      id: 'v1-ok',
      revision: 'r1',
      title: 'T',
      fallback: 'F',
      sections: [{ id: 's1', title: 'S', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: 'hi' }] }],
    });
    expect(v1.ok).toBe(true);
    expect(normalizeArtifact({ version: 1, id: 'bad' }).ok).toBe(false);
  });
});

const makeCalcBinding = (handle: string, outputSha256: string) => ({
  handle,
  artifactId: 'calc-art-1',
  artifactRev: 1,
  outputSha256,
  producer: 'python_calculation_sandbox' as const,
  mediaKind: 'table_json' as const,
  frozenAtIso: '2026-12-09T00:00:00.000Z',
});

describe('verifyArtifactSecurityAndBindings', () => {
  it('accepts valid v2 artifacts with @calc bindings and safe micro_canvas', () => {
    const sha = 'a'.repeat(64);
    const valid = makeV2({
      predictGate: { prompt: '先猜想趋势', skippable: true },
      calcBindings: [makeCalcBinding('@calc_slope_1', sha)],
      sections: [
        {
          id: 's1',
          title: '互动实验',
          layout: 'stack',
          nodes: [
            {
              kind: 'graph',
              id: 'g1',
              label: '因果图',
              layout: 'dag',
              nodes: [{ id: 'gn1', label: '条件' }, { id: 'gn2', label: '结论' }],
              edges: [{ from: 'gn1', to: 'gn2' }],
            },
            {
              kind: 'micro_canvas',
              id: 'mc1',
              label: '实时画布',
              svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>',
              style: '.mk-card { padding: 12px; }',
              script: 'window.MangekyoCanvas.hydrateAuto();',
              calcHandles: ['@calc_slope_1'],
              fallback: '交互实验回退文本',
            },
          ],
        },
      ],
    });
    expect(verifyArtifactSecurityAndBindings(valid)).toEqual({ ok: true });
  });

  it('rejects assessment_contract, non-skippable predictGate, duplicate IDs, and hardcoded graph x/y', () => {
    expect(
      verifyArtifactSecurityAndBindings({ ...makeV2(), assessment_contract: {} } as unknown as InteractiveArtifactV2).ok,
    ).toBe(false);

    expect(
      verifyArtifactSecurityAndBindings(
        makeV2({ predictGate: { prompt: 'lock', skippable: false as unknown as true } }),
      ).ok,
    ).toBe(false);

    expect(
      verifyArtifactSecurityAndBindings(
        makeV2({
          sections: [
            {
              id: 's1',
              title: 'S',
              layout: 'stack',
              nodes: [
                {
                  kind: 'plot',
                  id: 'p1',
                  label: 'P',
                  predictGate: { prompt: 'lock', skippable: false as unknown as true },
                  axes: {},
                  series: [{ id: 'sr1', label: 'y=x', expr: 'x' }],
                },
              ],
            },
          ],
        }),
      ).ok,
    ).toBe(false);

    expect(
      verifyArtifactSecurityAndBindings(
        makeV2({
          sections: [
            {
              id: 'dup',
              title: 'S',
              layout: 'stack',
              nodes: [{ kind: 'text', id: 'dup', text: 'x' }],
            },
          ],
        }),
      ).ok,
    ).toBe(false);

    expect(
      verifyArtifactSecurityAndBindings(
        makeV2({
          sections: [
            {
              id: 's1',
              title: 'S',
              layout: 'stack',
              nodes: [
                {
                  kind: 'graph',
                  id: 'g1',
                  label: 'G',
                  layout: 'dag',
                  nodes: [{ id: 'gn1', label: 'A', x: 10, y: 20 } as unknown as { id: string; label: string }],
                  edges: [],
                },
              ],
            },
          ],
        }),
      ).ok,
    ).toBe(false);
  });

  it('enforces micro_canvas count/byte budgets, XSS/CSP blocking, and @calc handle binding checks', () => {
    // >4 micro_canvas nodes
    const fiveCanvases = makeV2({
      sections: [
        {
          id: 's1',
          title: 'S',
          layout: 'stack',
          nodes: Array.from({ length: 5 }, (_, i) => ({
            kind: 'micro_canvas' as const,
            id: `mc${i}`,
            label: `C${i}`,
            html: '<div>ok</div>',
            fallback: 'fb',
          })),
        },
      ],
    });
    const countRes = verifyArtifactSecurityAndBindings(fiveCanvases);
    expect(countRes.ok).toBe(false);
    if (!countRes.ok) expect(countRes.error).toContain('microCanvasNodes budget');

    // Byte limits: markup, script, style
    const bigMarkup = makeV2({
      sections: [{ id: 's1', title: 'S', layout: 'stack', nodes: [{ kind: 'micro_canvas', id: 'mc', label: 'L', html: 'a'.repeat(MICRO_CANVAS_MAX_BYTES + 1), fallback: 'f' }] }],
    });
    expect(verifyArtifactSecurityAndBindings(bigMarkup).ok).toBe(false);

    const bigScript = makeV2({
      sections: [{ id: 's1', title: 'S', layout: 'stack', nodes: [{ kind: 'micro_canvas', id: 'mc', label: 'L', html: '<div/>', script: 'a'.repeat(MICRO_CANVAS_SCRIPT_MAX_BYTES + 1), fallback: 'f' }] }],
    });
    expect(verifyArtifactSecurityAndBindings(bigScript).ok).toBe(false);

    const bigStyle = makeV2({
      sections: [{ id: 's1', title: 'S', layout: 'stack', nodes: [{ kind: 'micro_canvas', id: 'mc', label: 'L', html: '<div/>', style: 'a'.repeat(MICRO_CANVAS_STYLE_MAX_BYTES + 1), fallback: 'f' }] }],
    });
    expect(verifyArtifactSecurityAndBindings(bigStyle).ok).toBe(false);

    // XSS / forbidden code in html, script, and style
    const badScript = makeV2({
      sections: [{ id: 's1', title: 'S', layout: 'stack', nodes: [{ kind: 'micro_canvas', id: 'mc', label: 'L', html: '<div/>', script: 'fetch("https://evil.com")', fallback: 'f' }] }],
    });
    expect(verifyArtifactSecurityAndBindings(badScript).ok).toBe(false);

    const badStyle = makeV2({
      sections: [{ id: 's1', title: 'S', layout: 'stack', nodes: [{ kind: 'micro_canvas', id: 'mc', label: 'L', html: '<div/>', style: 'body{background:url(//evil.com/x.png)}', fallback: 'f' }] }],
    });
    expect(verifyArtifactSecurityAndBindings(badStyle).ok).toBe(false);

    // Invalid calcBindings & unbound calcHandles
    const badBindingHash = makeV2({
      calcBindings: [makeCalcBinding('@calc_ok', 'not-a-sha256')],
    });
    expect(verifyArtifactSecurityAndBindings(badBindingHash).ok).toBe(false);

    const invalidHandleFormat = makeV2({
      sections: [{ id: 's1', title: 'S', layout: 'stack', nodes: [{ kind: 'micro_canvas', id: 'mc', label: 'L', html: '<div/>', calcHandles: ['bad_handle'], fallback: 'f' }] }],
    });
    expect(verifyArtifactSecurityAndBindings(invalidHandleFormat).ok).toBe(false);

    const unboundHandle = makeV2({
      calcBindings: [makeCalcBinding('@calc_a', 'b'.repeat(64))],
      sections: [{ id: 's1', title: 'S', layout: 'stack', nodes: [{ kind: 'micro_canvas', id: 'mc', label: 'L', html: '<div/>', calcHandles: ['@calc_missing'], fallback: 'f' }] }],
    });
    const unboundRes = verifyArtifactSecurityAndBindings(unboundHandle);
    expect(unboundRes.ok).toBe(false);
    if (!unboundRes.ok) expect(unboundRes.error).toContain('unbound @calc handle');
  });
});
