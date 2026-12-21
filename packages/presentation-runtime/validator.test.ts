import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { artifactLimits, type MkxElement } from '@mangekyo/contracts/presentation';
import {
  parseMkx, projectMkxFormula, resolveMkxValues, sliderSettings, splitMkxSegments,
  validateMkxIllustration, validateMkxSource,
} from './mkx/index.ts';
import { checkBudget } from './validator.ts';

describe('checkBudget', () => {
  it('enforces nesting, nodes, objects, points, assets, textUnits, and values limits', () => {
    expect(checkBudget({ ok: true })).toBeUndefined();

    // Nesting > 24
    let deep: unknown = 'leaf';
    for (let i = 0; i < 26; i++) deep = { next: deep };
    expect(checkBudget(deep)).toContain('nesting budget');

    // Nodes budget
    expect(checkBudget({ nodes: Array.from({ length: artifactLimits.nodes + 1 }, () => 1) })).toContain('nodes budget');

    // Objects budget
    expect(checkBudget({ objects: Array.from({ length: artifactLimits.objects + 1 }, () => 1) })).toContain('objects budget');

    // Points via curve.values and compare curves
    expect(checkBudget({ kind: 'curve', values: Array.from({ length: artifactLimits.points + 1 }, () => 0) })).toContain('points budget');
    expect(
      checkBudget({
        kind: 'compare',
        learnerCurve: { values: Array.from({ length: 2050 }, () => 0) },
        verifiedCurve: { values: Array.from({ length: 2050 }, () => 1) },
      }),
    ).toContain('points budget');

    // Assets budget (>4)
    expect(
      checkBudget(Array.from({ length: artifactLimits.assets + 1 }, () => ({ kind: 'asset' }))),
    ).toContain('assets budget');

    // Text units budget
    expect(checkBudget('x'.repeat(artifactLimits.textUnits + 1))).toContain('textUnits budget');

    // Values budget
    expect(checkBudget(Array.from({ length: artifactLimits.values + 1 }, () => 0))).toContain('values budget');
  });
});

describe('mkx intelligent-ui defaults and streaming', () => {
  it('tolerates streaming Compare and partial attrs while keeping non-streaming strict', () => {
    for (const prefix of [
      '<Compare>',
      '<Compare><Card>左栏</Card>',
      '<Compare><Card>左栏</Card><Card>右',
      '<Stack><Line x1={0} y1={0} x2={10} y2={10} stroke="primary" stroke',
      '<Stage><Path d="M0 0 L10 10" st',
      '<Stack><Card>值 {2*v',
    ]) {
      expect(validateMkxSource(prefix, { streaming: true }).ok, prefix).toBe(true);
    }
    expect(validateMkxSource('<Compare><Card>左栏</Card></Compare>', { streaming: true }).ok).toBe(false);
    const three = '<Compare><Card>1</Card><Card>2</Card><Card>3</Card>';
    expect(validateMkxSource(three, { streaming: true }).ok).toBe(false);
    expect(validateMkxSource('<Compare><Card>左栏</Card>').ok).toBe(false);
    expect(validateMkxSource('<Line x1={0} y1={0} x2={1} y2={1} stroke="primary" stroke="accent"/>').ok).toBe(false);
  });

  it('supports zero-boilerplate defaults while enforcing PredictGate and assessment safety', () => {
    const minimal = [
      '<State name="v"/>',
      '<Derive name="s" expr={3*v}/>',
      '<Stack>',
      '  <Slider bind="v"/>',
      '  <Formula expr="s = 3v = {{s}}"/>',
      '  <PredictGate prompt="先猜一下">结论</PredictGate>',
      '  <Stage><Axes><Curve expr="x*x"/></Axes></Stage>',
      '</Stack>',
    ].join('\n');
    expect(validateMkxSource(minimal).ok).toBe(true);
    expect(validateMkxIllustration(minimal).ok).toBe(true);

    expect(validateMkxSource('<PredictGate skippable={false}>x</PredictGate>').ok).toBe(false);
    expect(validateMkxSource('<PredictGate skippable="false">x</PredictGate>').ok).toBe(false);
    expect(validateMkxSource('<PredictGate>x</PredictGate>', { mode: 'assessment' }).ok).toBe(false);
    expect(validateMkxSource('<PredictGate>x</PredictGate>', { mode: 'prompt' }).ok).toBe(false);

    const doc = parseMkx('<State name="a"/><State name="b"/><Slider bind="a"/><Slider bind="b" min={2} max={8}/>');
    const elems = doc.children.filter((n): n is MkxElement => n.kind === 'element');
    const decls = new Map(elems.filter(n => n.tag === 'State').map(n => [String(n.attrs.name), n]));
    const sliders = new Map(elems.filter(n => n.tag === 'Slider').map(n => [String(n.attrs.bind), n]));
    expect(sliderSettings(sliders.get('a')!, {})).toMatchObject({ min: 0, max: 10, step: 1 });
    const unitSlider = parseMkx('<Slider bind="p" min={0} max={1}/>').children[0]!;
    if (unitSlider.kind === 'element') {
      expect(sliderSettings(unitSlider, {})).toMatchObject({ min: 0, max: 1, step: 0.1 });
    }
    expect(resolveMkxValues(decls, {}, undefined, sliders).vars).toEqual({ a: 0, b: 2 });
  });

  it('validates every mkx fenced example in companion guidance.md', () => {
    const guidePath = new URL('../../executors/teaching/skills-md/companion/references/guidance.md', import.meta.url);
    const blocks = splitMkxSegments(readFileSync(guidePath, 'utf8')).filter(s => s.kind === 'mkx');
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block.closed).toBe(true);
      expect(validateMkxIllustration(block.source).ok).toBe(true);
    }
  });

  it('skips opaque TeX commands with nested braces and checks symbol boundaries in projectMkxFormula', () => {
    const ann = (k: string, t: string) => `<${k}:${t}>`;
    const run = (expr: string, syms: Record<string, string>) => projectMkxFormula(expr, syms, () => undefined, ann);

    expect(run('\\begin{cases} a & x > 0 \\\\ 0 & x \\le 0 \\end{cases}', { a: 'a', e: 'e', s: 's' }))
      .toBe('\\begin{cases} <a:a> & x > 0 \\\\ 0 & x \\le 0 \\end{cases}');
    expect(run('v = 3\\,\\mathrm{m/s}', { m: 'm', s: 's', v: 'v' })).toBe('<v:v> = 3\\,\\mathrm{m/s}');
    expect(run('v_1 + v_{10} + v_10', { v1: 'v_1' })).toBe('<v1:v_1> + v_{10} + v_10');
    expect(run('\\text{a {b} c} + a', { a: 'a', b: 'b' })).toBe('\\text{a {b} c} + <a:a>');
    expect(run('3v + vel + v_1 + r\\omega + \\cos\\theta', { v: 'v', omega: '\\omega', theta: '\\theta' }))
      .toBe('3<v:v> + vel + v_1 + r<omega:\\omega> + \\cos<theta:\\theta>');
    expect(run('\\textcolor{red}{a} + \\htmlData{sym=a}{a}', { a: 'a', r: 'r', e: 'e', d: 'd' }))
      .toBe('\\textcolor{red}{<a:a>} + \\htmlData{sym=a}{a}');
  });
});
