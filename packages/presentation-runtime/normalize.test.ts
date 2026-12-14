import { describe, expect, it } from 'vitest';
import {
  MICRO_CANVAS_MAX_BYTES, MICRO_CANVAS_SCRIPT_MAX_BYTES, MICRO_CANVAS_STYLE_MAX_BYTES, type InteractiveArtifactV2,
} from '@mangekyo/contracts/presentation';
import { hasForbiddenCanvasCode, normalizeArtifact, verifyArtifactSecurityAndBindings } from './normalize.ts';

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
        sections: [
          {
            id: 's1',
            title: 'S',
            layout: 'stack',
            nodes: [{ kind: 'text', id: 't1', text: 'x', nested: { assessment_contract: 1 } }],
          },
        ],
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
});

it('rejects oversized canvases, external resources and unbound calculation handles at the artifact boundary', () => {
  const check = (patch: object, count = 1) => {
    const nodes = Array.from({ length: count }, (_, i) => ({
      kind: 'micro_canvas' as const, id: 'canvas' + i, label: '示意图', html: '<div/>', fallback: '图示', ...patch,
    }));
    return verifyArtifactSecurityAndBindings(makeV2({ calcBindings: [], sections: [{ id: 's', title: '示意图', layout: 'stack', nodes }] }));
  };
  expect(check({}).ok).toBe(true);
  expect(check({}, 5)).toMatchObject({ ok: false, error: expect.stringContaining('microCanvasNodes budget') });
  for (const patch of [
    { html: 'a'.repeat(MICRO_CANVAS_MAX_BYTES + 1) },
    { script: 'a'.repeat(MICRO_CANVAS_SCRIPT_MAX_BYTES + 1) },
    { style: 'a'.repeat(MICRO_CANVAS_STYLE_MAX_BYTES + 1) },
    { script: 'fetch("https://example.com")' },
    { style: 'body{background:url(//example.com/x.png)}' },
    { calcHandles: ['@calc_missing'] },
  ]) {
    expect(check(patch).ok, Object.keys(patch).join(', ')).toBe(false);
  }
});
