import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { artifactLimits, type MkxElement } from '@mangekyo/contracts/presentation';
import {
  parseMkx, projectMkxFormula, resolveMkxValues, sliderSettings, splitMkxSegments,
  validateMkxIllustration, validateMkxSource,
} from './mkx/index.ts';
import { checkBudget } from './validator.ts';

describe('checkBudget', () => {
  const { nodes, objects, points, assets, textUnits, values } = artifactLimits;
  const samples = (n: number) => Array<number>(n).fill(0);
  const nested = (n: number) => samples(n).reduce<unknown>(next => ({ next }), 'leaf');
  it('accepts a plain object', () => expect(checkBudget({ ok: true })).toBeUndefined());
  it.each([
    ['nesting', 24, nested],
    ['nodes', nodes, (n: number) => ({ nodes: samples(n) })],
    ['objects', objects, (n: number) => ({ objects: samples(n) })],
    ['points', points, (n: number) => ({ kind: 'curve', values: samples(n) })],
    ['points', points, (n: number) => ({
      kind: 'compare',
      learnerCurve: { values: samples(Math.floor(n / 2)) },
      verifiedCurve: { values: samples(Math.ceil(n / 2)) },
    })],
    ['assets', assets, (n: number) => Array.from({ length: n }, () => ({ kind: 'asset' }))],
    ['textUnits', textUnits, (n: number) => 'x'.repeat(n)],
    ['values', values, (n: number) => samples(n - 1)], // The root array is charged too.
  ] as const)('accepts exactly the %s budget and rejects one more (#%#)', (key, limit, build) => {
    expect(checkBudget(build(limit))).toBeUndefined();
    expect(checkBudget(build(limit + 1))).toContain(key + ' budget');
  });
});

describe('mkx intelligent-ui defaults and streaming', () => {
  it.each([
    '<Compare>',
    '<Compare><Card>左栏</Card>',
    '<Compare><Card>左栏</Card><Card>右',
    '<Stack><Line x1={0} y1={0} x2={10} y2={10} stroke="primary" stroke',
    '<Stage><Path d="M0 0 L10 10" st',
    '<Stack><Card>值 {2*v',
  ])('tolerates incomplete streaming markup %s', prefix => {
    expect(validateMkxSource(prefix, { streaming: true }).ok).toBe(true);
  });

  it.each([
    ['<Compare><Card>左栏</Card></Compare>', { streaming: true }],
    ['<Compare><Card>1</Card><Card>2</Card><Card>3</Card>', { streaming: true }],
    ['<Compare><Card>左栏</Card>', {}],
    ['<Line x1={0} y1={0} x2={1} y2={1} stroke="primary" stroke="accent"/>', {}],
    ['<PredictGate skippable={false}>x</PredictGate>', {}],
    ['<PredictGate skippable="false">x</PredictGate>', {}],
    ['<PredictGate>x</PredictGate>', { mode: 'assessment' }],
    ['<PredictGate>x</PredictGate>', { mode: 'prompt' }],
  ] as const)('rejects %s with options %j', (source, options) => {
    expect(validateMkxSource(source, options).ok).toBe(false);
  });

  it('resolves default values and slider steps in illustrations', () => {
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

    const doc = parseMkx('<State name="a"/><State name="b"/><Slider bind="a"/><Slider bind="b" min={2} max={8}/>'
      + '<Slider bind="p" min={0} max={1}/>');
    const elems = doc.children.filter((n): n is MkxElement => n.kind === 'element');
    const decls = new Map(elems.filter(n => n.tag === 'State').map(n => [String(n.attrs.name), n]));
    const sliders = new Map(elems.filter(n => n.tag === 'Slider').map(n => [String(n.attrs.bind), n]));
    expect(sliderSettings(sliders.get('a')!, {})).toMatchObject({ min: 0, max: 10, step: 1 });
    expect(sliderSettings(sliders.get('p')!, {})).toMatchObject({ min: 0, max: 1, step: 0.1 });
    expect(resolveMkxValues(decls, {}, undefined, sliders).vars).toEqual({ a: 0, b: 2 });
  });

  it('validates every mkx fenced example in companion guidance.md', () => {
    const guidePath = new URL('../../executors/teaching/skills-md/companion/references/guidance.md', import.meta.url);
    const blocks = splitMkxSegments(readFileSync(guidePath, 'utf8')).filter(s => s.kind === 'mkx');
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block.closed, block.source).toBe(true);
      expect(validateMkxIllustration(block.source).ok, block.source).toBe(true);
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
