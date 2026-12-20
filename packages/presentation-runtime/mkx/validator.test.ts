import { describe, expect, it } from 'vitest';
import { isMkxRoot, MKX_MAX_BYTES, parseMkx, parseMkxSyms, validateMkxDocument, validateMkxSource } from './index.ts';

const valid = (source: string) => validateMkxSource(source).ok;
const expectAll = (sources: readonly string[], expected: boolean) => {
  for (const source of sources) expect(valid(source), source).toBe(expected);
};

describe('mkx vocabulary and pedagogy', () => {
  it('versions complete, partial and erroneous trees and rejects unknown versions', () => {
    const source = '<Card>正文</Card>';
    for (const doc of [parseMkx(source), parseMkx('<Card>', { streaming: true }), parseMkx('</Card>')])
      expect(doc).toMatchObject({ protocol: 'mkx', version: 1 });
    const doc = JSON.parse(JSON.stringify(parseMkx(source)));
    expect([
      validateMkxDocument(doc, source).ok, validateMkxDocument({ ...doc, version: 2 }, source).ok,
      validateMkxDocument({ ...doc, protocol: 'other' }, source).ok,
    ]).toEqual([true, false, false]);
  });

  it.each(['Sym', 'SymVal'])('MAN-305 requires safe literal keys and names rejected %s attributes', tag => {
    expect(valid(`<${tag}/>`)).toBe(false);
    for (const key of ['id', 'sym'])
      for (const value of ['""', '"bad key"', '"__proto__"', '"prototype"', '"constructor"', '{x}', '"https:evil"'])
        expect(validateMkxSource(`<${tag}${key === 'id' ? '' : ' id="L2"'} ${key}=${value}/>`))
          .toEqual({ ok: false, error: `Invalid mkx attribute value: <${tag} ${key}>` });
    expectAll(['href="#mk-local"', 'src="https://evil"', 'xlink:href="#mk-local"', 'style="x"', 'onClick="x"']
      .map(attr => `<${tag} id="L2" ${attr}/>`), false);
  });

  it('limits drag aliases and numeric preset maps to safe state names and expressions', () => {
    expectAll(['<Drag state="x" target="point"/>', '<Preset set={{ x: 2, "y": x+1 }}/>',
      '<Preset set={{ x: clamp(max(x,1),0,100), y: atan2(x,2) }}/>'], true);
    expectAll([
      '<Drag state="constructor"/>', '<Drag target="x;alert()"/>',
      '<Preset set={{ x: clamp(x,0,100, y: 1 }}/>', '<Preset set={{ __proto__: 1 }}/>', '<Preset values={{ x: malicious() }}/>',
    ], false);
  });

  it('validates symbol keys including Formula maps and inline macros', () => {
    expectAll([
      '<Formula expr="F_N" syms={{ Fn: "F_N", theta: "\\\\theta" }} />',
      '<Formula expr="\\sym{Fn}{F_N}" />', '<Label sym="' + 'a'.repeat(64) + '"/>',
    ], true);
    expect(parseMkxSyms('{"force.x:1": "F_{x}"}')).toEqual({ 'force.x:1': 'F_{x}' });
    expectAll([
      '<Formula expr="\\sym{bad key}{F_N}" />', '<Formula syms={{ a: "x", a: "y" }}/>', '<Formula syms={{ a: dangerous() }}/>',
      ...['', 'bad key', 'test=', '__proto__', 'constructor', 'prototype', 'x'.repeat(65)]
        .flatMap(key => ['<Card sym="' + key + '"/>', '<Formula syms={{ "' + key + '": "x" }}/>']),
    ], false);
  });

  it('counts nested sliders, requires explicit permission to skip and measures UTF-8 bytes', () => {
    const three = '<Slider/>'.repeat(3);
    const exact = '<Card>' + '界'.repeat(5457) + '</Card>';
    expect(new TextEncoder().encode(exact).length).toBe(MKX_MAX_BYTES);
    expectAll([three, exact, ...['skippable', 'skippable="true"', 'skippable={true}'].map(f => `<PredictGate ${f}/>`)], true);
    expectAll([three + '<Card><Slider/></Card>', exact + 'a'], false);
    expect(parseMkx(exact + 'a', { streaming: true }).children).toEqual([]);
  });

  it.each([
    '<PredictGate/>', '<PredictGate skippable="false"/>', '<PredictGate skippable={x}/>',
    '<form/>', '<input/>', '<select/>', '<textarea/>', '<button/>', '<Quiz/>', '<Option/>',
    '<Toggle answer="B"/>', '<Card onSubmit="go"/>', '<Card assessment_contract="x"/>',
    '<Card>assessment_contract</Card>', '<Metric value="@calc_id"/>', '<Slider choices="a,b"/>',
    '<Card tone="red"/>', '<Stack surface="paper"/>', '<Split ratio="4:1"/>', '<Row gap="20px"/>', '<Card pad="xl"/>',
    '<Card style="color:red"/>', '<Card className="x"/>', '<Rect fill="#f00"/>', '<Circle stroke="red"/>',
    '<Line stroke="rgb(1 2 3)"/>', '<Path d="M0 0L1"/>', '<Circle r={x.foo}/>', '<Card>{bad()}</Card>',
    '<Derive expr="constructor"/>', '<Stage viewBox={[malicious()]}/>', '<Card constructor="x"/>', '<script/>',
  ])('rejects %s', source => { expect(valid(source)).toBe(false); });
});

describe('resource and Sim guardrails', () => {
  it.each(['src', 'href', 'xlink:href'])('restricts %s to local references', key => {
    expectAll(['#mk-arrow', 'var(--mk-ink)'].map(v => `<Group ${key}="${v}"/>`), true);
    expectAll([
      `<Group ${key}={x}/>`,
      ...['#other', '/logo', '//evil', 'javascript:x', 'data:image/svg+xml,x', 'https://evil', 'var(--x, red)']
        .map(v => `<Group ${key}="${v}"/>`),
    ], false);
  });

  it('checks the entire paint value and denies URL tricks in other attributes', () => {
    expectAll([
      '<Rect fill="url(#mk-gradient)" stroke="var(--mk-ink)"/>', '<Line markerEnd="url(var(--arrow))"/>',
      ...['url(#x)', 'URL( //evil )', 'url(#mk-x) url(data:x)', 'url(https://evil)', 'url( javascript:x )']
        .flatMap(v => [`<Path stroke="${v}"/>`, `<Label text="${v}"/>`]),
    ], false);
  });

  it('reserves an opaque Sim body and checks limits without running the script', () => {
    expect(valid('<Sim width="320" height={180} fps={60} controls bind={["x"]}>function onDraw(ctx){}</Sim>')).toBe(true);
    expect(validateMkxSource('<Sim>fetch(', { streaming: true }).ok).toBe(true);
    expectAll([
      '<Sim width="-1"/>', '<Sim fps={1000}/>', '<Sim>fetch("/data")</Sim>', '<Sim>window.top</Sim>',
      '<Sim>' + 'a'.repeat(MKX_MAX_BYTES) + '</Sim>', '<Sim>fetch(',
    ], false);
  });
});

it('MAN-359 accepts complete curves and literal handles and rejects partial or unsafe forms', () => {
  expectAll([
    ...['expr={x} fillTo="axis"', 'expr={x} fillTo={0}', 'expr={x} fillTo={0.5*x} fillOpacity={a}',
      'parametric xExpr={cos(t)} yExpr={sin(t)}', 'xExpr={t} yExpr={t*t}'].map(a => `<Curve ${a}/>`),
    ...['ring', 'knob', 'rail'].map(h => `<Drag handle="${h}" readout precision={2} unit="m"/>`),
  ], true);
  expectAll([
    ...['', 'xExpr={t}', 'expr={x} yExpr={t}', 'parametric expr={x}', 'expr={x} fillTo="x+"',
      'xExpr="bad(" yExpr={t}', 'expr={x} fillOpacity="bad("', 'parametric="yes" xExpr={t} yExpr={t}'].map(a => `<Curve ${a}/>`),
    ...['handle={ring}', 'handle="dial"', 'readout="yes"', 'precision="1+"', 'unit="https://evil"'].map(a => `<Drag ${a}/>`),
  ], false);
});

it('MAN-355 validates finite lists, role tokens and the whole Repeat subtree before expansion', () => {
  const repeat = (body: string) => '<Repeat var="i" count={3}><Group>' + body + '</Group></Repeat>';
  expect(valid('<Stage><Axes domainX={[0,10]} domainY={[-2,2]} grid pad={[30,20]} xTicks={5} yTicks={[-2,0,2]}>'
    + repeat('<Point x={i} y={2}/>') + '</Axes></Stage><Slider ticks={[0,5,10]} marks={5}/>'
    + '<Metric emphasis="primary"/><Metric emphasis="secondary"/>')).toBe(true);
  expectAll([
    ...['"__proto__"', '"prototype"', '"constructor"', '"e"', '"E"', '"pi"', '"PI"', '"sample-index"', '"1"', '{x}']
      .map(name => `<Repeat var=${name} count={1}/>`),
    ...['<State/>', '<Derive/>', '<Sim/>', '<Slider/>', '<SymbolRole sym="k" tone="warn"/>',
      repeat(repeat('<Point/>')), '<Point fill="#fff"/>', '<Metric emphasis={primary}/>', '<Slider ticks={["__proto__"]}/>']
      .map(repeat),
  ], false);
  for (const attr of ['bindSlot="s"', 'bindPath="/x"'])
    expect(validateMkxSource(repeat(`<Drag ${attr}/>`), { mode: 'assessment' }))
      .toMatchObject({ ok: false, error: 'Forbidden inside Repeat: <Drag>' });
  expect([
    validateMkxSource('<Metric emphasis="large"/>'),
    isMkxRoot(parseMkx('<Repeat var="i" count={3}><Metric value={i}/></Repeat>').children[0]!),
    isMkxRoot(parseMkx('<Repeat var="i" count={3}><Point x={i} y={0}/></Repeat>').children[0]!),
  ]).toMatchObject([{ error: expect.stringContaining('primary | secondary') }, true, false]);
});

it('rejects assessment clocks, nested controls, reserved names and injected anchor expressions', () => {
  const clock = '<Clock name="t" min={0} max={10} speed={1} loop controls/>';
  expect(validateMkxSource(clock, { mode: 'assessment' }).ok).toBe(false);
  expectAll([
    ...['__proto__', 'prototype', 'constructor', 'pi', 'E'].map(n => `<Clock name="${n}"/>`),
    `<Repeat var="i" count={1}>${clock}</Repeat>`, '<Metric muted={fetch()}/>',
    '<Arrow bend={bad()}/>', '<Label t={bad()}/>', '<Label offset={bad()}/>',
    ...['at', 'on', 'from', 'to'].flatMap(key => {
      const tag = ['at', 'on'].includes(key) ? 'Label' : 'Arrow';
      return ['"https://bad"', '"#__proto__"', '"__proto__"', '"#javascript:bad"', '{id}'].map(v => `<${tag} ${key}=${v}/>`);
    }),
  ], false);
});
