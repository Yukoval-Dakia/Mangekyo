import { describe, expect, it } from 'vitest';
import { parseMkxFormulaSymbols, sanitizeSymKey, splitMkxSegments } from './index.ts';

function validate(source: string, closed = true) {
  const block = splitMkxSegments('```mkx fallback="图解摘要"\n' + source + (closed ? '\n```' : ''), { streaming: true })[0];
  if (block?.kind !== 'mkx') throw new Error('expected mkx block');
  return block;
}

describe('mkx validation', () => {
  it('accepts the ADR component names across all three layers', () => {
    const source = `<Stack gap="sm" pad="lg" surface="card" tone="accent">
      <Row /><Split ratio="3:2" /><Grid columns={2} /><Card /><Callout /><Fold open />
      <Tabs><Tab /></Tabs><Stepper><Step /></Stepper><Compare /><Timeline /><Metric />
      <Slider bind="x" min="0" max={10} /><Toggle value={true} /><Preset values={{"x": 2}} />
      <PredictGate prompt="先预测一下" skippable={true} />
      <Sym id="force.x">力</Sym><SymVal id="force.x" fallback="0" />
      <Formula expr="F_N" syms={{ Fn: "F_N", "force:x": "f_x" }} />
      <State name="x" initial={2} /><Derive name="y" expr="x^2" />
      <Stage viewBox="0 0 300 200" origin={[40, 190]}>
        <Group><Line /><Arrow /><Rect /><Circle /><Ellipse /><Path d="M1 1L4 5" /><Polygon points="0,0 1,1 0,1" />
        <Arc /><Label /><Axes /><Curve expr={sin(x)} /><Drag mode="angle" bounds={[0, 10]} snap={[[0, 4], [5, 6]]} /></Group>
      </Stage><Sim width={200} height={180} fps={60} controls={["x"]} bind={["x"]} />
    </Stack>`;
    expect(validate(source)).toMatchObject({ error: null, document: { children: [{ name: 'Stack' }] } });
  });

  it.each([
    '<Path href="https://example.test/x" />',
    '<Path src="//example.test/x" />',
    '<Path xlink:href="javascript:alert(1)" />',
    '<Path xlink:href="java\u0009script:alert(1)" />',
    '<Path href="&#35;mk-other" />',
    '<Path href={x} />',
    '<Path href="#outside-mkx" />',
    '<Path fill="url(https://example.test/icon)" />',
    '<Path fill="url(//example.test/icon)" />',
    '<Path stroke="url(data:image/svg+xml,bad)" />',
    '<Path stroke="url(#mk-safe) url(#outside)" />',
    '<Path stroke="url(#outside)" />',
    String.raw`<Path fill="url('#mk-safe\")" />`,
    '<Path stroke="url(var(--mk-color, #outside))" />',
    '<Path d="M0 0 L2 2 url(//example.test/path)" />',
    '<Circle onClick={x} />',
    '<Circle ONFOCUS="x" />',
    '<Card title="bad https: text" />',
    '<Card title="<script>alert(1)</script>" />',
  ])('rejects unsafe markup %s', source => {
    expect(validate(source)).toMatchObject({ error: 'unsafe-content', document: null });
    expect(validate(source, false)).toMatchObject({ error: 'unsafe-content', document: null });
  });

  it('allows only local fragment and variable references for SVG', () => {
    const source = '<Path href="#mk-local" src="var(--mk-asset)" xlink:href="#mk-local" fill="url(#mk-solid)" '
      + 'stroke="url(\'#mk-other\')" clipPath="url(var(--mk-clip))" />';
    expect(validate(source).error).toBeNull();
  });

  it.each([
    '<a href="#mk-safe">text</a>', '<script>alert(1)</script>', '<iframe />', '<svg><use href="#mk-x" /></svg>',
    '<div style="background:red" />', '<DangerouslySetInnerHTML />', '<CustomComponent />',
  ])('allows no raw HTML or unknown component %s', source => {
    expect(validate(source)).toMatchObject({ error: 'unknown-component', document: null });
  });

  it.each([
    '<Stage viewBox={x} />', '<Card tone="magenta" />', '<Stack gap="4px" />', '<Stack ratio="16:9" />',
    '<Circle fill="#ff0000" />', '<Card style="color:red" />', '<Stage viewBox="0 0 -3 4" />',
    '<Stack __proto__="x" />', '<Stack constructor="x" />', '<Stack prototype="x" />',
  ])('rejects values outside the attribute whitelist in %s', source => {
    expect(validate(source).error).toBe('invalid-attribute');
  });

  it.each([
    '<form><input /><select /></form>', '<button type="submit">选择</button>', '<Choice />',
    '<Card assessment_contract="hidden" />', '<Card>assessment_contract</Card>',
  ])('rejects assessment and disguised submission in %s', source => {
    expect(validate(source)).toMatchObject({ error: 'assessment-forbidden', document: null });
  });

  it('limits Sliders across the tree and requires an explicitly skippable PredictGate', () => {
    expect(validate('<Stack><Slider /><Group><Slider /></Group><Slider /></Stack>').error).toBeNull();
    expect(validate('<Stack><Slider /><Group><Slider /></Group><Slider /><Slider /></Stack>').error).toBe('slider-limit');
    expect(validate('<PredictGate skippable />').error).toBeNull();
    for (const prop of ['', 'skippable={false}', 'skippable="false"', 'skippable={x}']) {
      expect(validate(`<PredictGate ${prop} />`).error).toBe('predict-gate-not-skippable');
    }
    expect(validate('<PredictGate skippable choices={["A","B"]} />').error).toBe('invalid-attribute');
  });

  it.each([
    '<Sym />', '<Sym id="bad key" />', '<SymVal id="__proto__" />', '<SymVal id="prototype" />',
    '<Circle sym="constructor" />', '<Circle sym={x} />', '<Circle sym=" pad " />',
    '<Formula expr="x" syms={{ "bad key": "x" }} />',
    '<Formula expr="x" syms={{ a: "x", a: "y" }} />',
    '<Formula expr="x" syms={{ __proto__: "x" }} />',
  ])('requires safe symbol keys in %s', source => {
    expect(validate(source).error).toBe('invalid-symbol');
  });

  it('uses the same symbol grammar for inline bindings and formula maps', () => {
    expect(sanitizeSymKey(' .abc-1:foo_2 ')).toBe('.abc-1:foo_2');
    expect(sanitizeSymKey('a'.repeat(65))).toBeNull();
    const syms = parseMkxFormulaSymbols(String.raw`{ Fn: "F_N", 'incline:theta': "\\theta" }`);
    expect(syms?.['incline:theta']).toBe(String.raw`\theta`);
    expect(Object.getPrototypeOf(syms)).toBeNull();
  });

  it.each([
    '<Circle cx={window.alert(1)} />',
    '<Circle cx={2 ? 3 : constructor} />',
    '<Derive name="x" expr="a = 1" />',
    '<Stage>{new Function("return 1")}</Stage>',
  ])('rejects non-math expressions in %s', source => {
    expect(validate(source).error).toBe('invalid-expression');
  });

  it('keeps an open Sim opaque and checks its contents only after the closing tag', () => {
    const script = 'function onStep(dt, s) { if (dt < 1) s.x += dt; }';
    const pending = validate('<Sim width={100}>' + script, false);
    expect(pending.document?.children).toMatchObject([{ name: 'Sim', closed: false, children: [] }]);
    expect(JSON.stringify(pending)).not.toContain('function onStep');
    const complete = validate('<Sim width={100}>' + script + '</Sim>');
    expect(complete.document?.children).toMatchObject([{ name: 'Sim', closed: true, script }]);
    expect(validate('<Sim>fetch("https://example.test")</Sim>').error).toBe('unsafe-content');
    expect(validate('<Sim><script>alert(1)</script></Sim>').error).toBe('unsafe-content');
  });
});
