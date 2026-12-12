import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { conceptVisualEnhancementFor } from '../../../../modules/plan/views/concept-visual.ts';
import { enhanceRecordPage } from '../../../../runtime/host/companion/concept-visual.ts';
import { ConceptVisualStage } from './ConceptVisualStage.tsx';

const objectRef = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 3 };
const builtin = title => conceptVisualEnhancementFor({ ...objectRef, title, text: '' });
const derivative = builtin('导数与单调性');
const embedded = artifact => ({ source: 'embedded-artifact', objectRef, artifact });
const stage = (value, object = objectRef) => renderToStaticMarkup(createElement(ConceptVisualStage, {
  enhancement: JSON.parse(JSON.stringify(value)), object,
}));
const v2 = {
  version: 2, id: 'demo', revision: 'r1', title: '旧图解', fallback: '结论',
  sections: [{ id: 'main', title: '原理', layout: 'stack', nodes: [{ id: 'body', kind: 'text', text: '观察图解' }] }],
};
function fromRecord(view, title = '导数与单调性') {
  const blocks = [{ id: 'embedded', parentId: null, body: { kind: 'interaction', view } }];
  const value = { kind: 'concept', title, aliases: [], merged_into: null, blocks };
  return enhanceRecordPage({ ...objectRef, title, text: '' }, { ref: objectRef, type: 'content.asset', value }).conceptVisual;
}

describe('MAN-235 concept visuals across the JSON boundary', () => {
  it.each([
    ['洛伦兹力与圆周运动', '轨道半径 r · 40.0 mm'],
    ['导数与单调性', '极小值点'],
    ['酸碱中和滴定', '滴入 NaOH 体积'],
  ])('renders the current plan template for %s', (title, witness) => {
    const html = stage(builtin(title));
    expect(html).toContain(witness);
    expect(html).toContain('核心公式卡组');
    expect(html).toContain('易错对比');
    expect(html).toContain('查看图解结论');
  });

  it('keeps existing embedded v1 and v2 visuals, bound to the exact record revision', () => {
    for (const artifact of [derivative.artifact, v2]) {
      const message = fromRecord(artifact);
      expect(message).toMatchObject({ source: 'embedded-artifact', objectRef });
      expect(stage(message)).toContain(artifact.title);
      expect(stage(message)).not.toContain('核心公式卡组');
      expect(stage(message, { ...objectRef, rev: 4 })).toBe('');
      expect(stage(message, { ...objectRef, id: '01ARZ3NDEKTSV4RRFFQ69G5FAW' })).toBe('');
    }
  });

  it('uses the existing compiler for shorthand assets and falls back when a host-only view cannot run', () => {
    const shorthand = fromRecord({ title: v2.title, nodes: v2.sections[0].nodes });
    expect(shorthand).toMatchObject({ source: 'embedded-artifact', objectRef, artifact: { version: 2 } });
    expect(stage(shorthand)).toContain('观察图解');
    for (const invalid of [{ ...v2, interaction: { version: 1 } }, { ...v2, calcBindings: {} }, { version: 1 }]) {
      expect(fromRecord(invalid)).toEqual(derivative);
      expect(fromRecord(invalid, '无匹配')).toBeUndefined();
    }
  });

  it('does not trust readouts if a frame introduces an unsupported or unbound drawing', () => {
    const message = structuredClone(derivative);
    const frame = message.response.frames[4];
    frame.readouts = ['错误读数'];
    frame.objects.push({ kind: 'stepTarget', id: 'advance', x: 25, y: 25, label: '继续', source: 'tangent-x' });
    const html = stage(message);
    expect(html).toContain('互动图解暂不可用');
    expect(html).not.toContain('错误读数');
    expect(html).toContain('查看图解结论');
  });

  it.each([
    ['unknown source', { ...derivative, source: 'other' }],
    ['missing template', { ...derivative, template: undefined }],
    ['built-in fields with embedded source', { ...derivative, source: 'embedded-artifact' }],
    ['missing artifact', embedded(undefined)],
    ['malformed artifact', embedded({ version: 1 })],
    ['malformed v2 bindings', embedded({ ...v2, calcBindings: {} })],
    ['host interaction', embedded({ ...v2, interaction: { version: 1 } })],
    ['captured submission', embedded({ ...v2, capture: { slots: [{ id: 'answer', label: '答案', kind: 'text' }] } })],
    ['submit action', embedded({
      ...v2, sections: [{ ...v2.sections[0], nodes: [{ id: 'send', kind: 'action', intent: 'submit', inputs: [], label: '提交' }] }],
    })],
    ['unknown template', { ...derivative, template: 'unknown' }],
    ['wrong template', { ...derivative, template: 'acid-base-titration' }],
    ['foreign v2 artifact', { ...derivative, artifact: v2 }],
    ['duplicate formula', { ...derivative, formulas: [derivative.formulas[0], derivative.formulas[0]] }],
    ['unbound scene', { ...derivative, response: { ...derivative.response, sceneId: 'other' } }],
    ['unknown range', { ...derivative, response: { ...derivative.response, ranges: ['other'] } }],
    ['truncated response', { ...derivative, response: { ...derivative.response, frames: derivative.response.frames.slice(0, 5) } }],
  ])('does not present %s as a concept visual', (_, message) => {
    expect(stage(message)).toBe('');
  });

  it('rejects invalid object references even when both sides agree', () => {
    for (const object of [{ ...objectRef, id: 'bad' }, { ...objectRef, rev: 0 }, { ...objectRef, rev: 1.5 }]) {
      expect(stage({ ...embedded(v2), objectRef: object }, object)).toBe('');
    }
  });
});
