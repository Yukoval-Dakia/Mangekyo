import { describe, expect, it } from 'vitest';
import { isMkxRoot, MKX_MAX_BYTES, parseMkx, parseMkxSyms, validateMkxDocument, validateMkxSource } from './index.ts';

const valid = (source: string) => validateMkxSource(source).ok;

describe('mkx vocabulary and pedagogy', () => {
  it('versions complete, partial and erroneous trees and rejects unknown versions', () => {
    const source = '<Card>正文</Card>';
    for (const doc of [parseMkx(source), parseMkx('<Card>', { streaming: true }), parseMkx('</Card>')]) {
      expect(doc).toMatchObject({ protocol: 'mkx', version: 1 });
    }
    const doc = JSON.parse(JSON.stringify(parseMkx(source)));
    expect(validateMkxDocument(doc, source).ok).toBe(true);
    expect(validateMkxDocument({ ...doc, version: 2 }, source).ok).toBe(false);
    expect(validateMkxDocument({ ...doc, protocol: 'other' }, source).ok).toBe(false);
  });

  it.each(['Sym', 'SymVal'])('MAN-305 requires safe literal keys and names rejected %s attributes', tag => {
    expect(valid(`<${tag}/>`)).toBe(false);
    for (const key of ['id', 'sym']) {
      for (const value of ['""', '"bad key"', '"__proto__"', '"prototype"', '"constructor"', '{x}', '"https:evil"']) {
        const id = key === 'id' ? '' : ' id="L2"';
        expect(validateMkxSource(`<${tag}${id} ${key}=${value}/>`)).toEqual({
          ok: false, error: `Invalid mkx attribute value: <${tag} ${key}>`,
        });
      }
    }
    for (const attr of ['href="#mk-local"', 'src="https://evil"', 'xlink:href="#mk-local"', 'style="x"', 'onClick="x"']) {
      expect(valid(`<${tag} id="L2" ${attr}/>`)).toBe(false);
    }
  });

  it('limits drag aliases and numeric preset maps to safe state names and expressions', () => {
    expect(valid('<Drag state="x" target="point"/>')).toBe(true);
    expect(valid('<Drag state="constructor"/>')).toBe(false);
    expect(valid('<Drag target="x;alert()"/>')).toBe(false);
    expect(valid('<Preset set={{ x: 2, "y": x+1 }}/>')).toBe(true);
    expect(valid('<Preset set={{ x: clamp(max(x,1),0,100), y: atan2(x,2) }}/>')).toBe(true);
    expect(valid('<Preset set={{ x: clamp(x,0,100, y: 1 }}/>')).toBe(false);
    expect(valid('<Preset set={{ __proto__: 1 }}/>')).toBe(false);
    expect(valid('<Preset values={{ x: malicious() }}/>')).toBe(false);
  });

  it('validates symbol keys including Formula maps and inline macros', () => {
    expect(valid('<Formula expr="F_N" syms={{ Fn: "F_N", theta: "\\\\theta" }} />')).toBe(true);
    expect(parseMkxSyms('{"force.x:1": "F_{x}"}')).toEqual({ 'force.x:1': 'F_{x}' });
    expect(valid('<Formula expr="\\sym{Fn}{F_N}" />')).toBe(true);
    expect(valid('<Formula expr="\\sym{bad key}{F_N}" />')).toBe(false);
    for (const key of ['', 'bad key', 'test=', '__proto__', 'constructor', 'prototype', 'x'.repeat(65)]) {
      expect(valid('<Card sym="' + key + '"/>')).toBe(false);
      expect(valid('<Formula syms={{ "' + key + '": "x" }}/>')).toBe(false);
    }
    expect(valid('<Formula syms={{ a: "x", a: "y" }}/>')).toBe(false);
    expect(valid('<Formula syms={{ a: dangerous() }}/>')).toBe(false);
    expect(valid('<Label sym="' + 'a'.repeat(64) + '"/>')).toBe(true);
  });

  it('counts nested sliders, requires explicit permission to skip and measures UTF-8 bytes', () => {
    const three = '<Slider/>'.repeat(3);
    expect(valid(three)).toBe(true);
    expect(valid(three + '<Card><Slider/></Card>')).toBe(false);
    for (const flag of ['skippable', 'skippable="true"', 'skippable={true}']) {
      expect(valid('<PredictGate ' + flag + '/>')).toBe(true);
    }
    const exact = '<Card>' + '界'.repeat(5457) + '</Card>';
    expect(new TextEncoder().encode(exact).length).toBe(MKX_MAX_BYTES);
    expect(valid(exact)).toBe(true);
    expect(valid(exact + 'a')).toBe(false);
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
  ])('rejects %s', source => {
    expect(valid(source)).toBe(false);
  });
});

describe('resource and Sim guardrails', () => {
  for (const key of ['src', 'href', 'xlink:href']) {
    it('restricts ' + key + ' to local references', () => {
      for (const value of ['#mk-arrow', 'var(--mk-ink)']) {
        expect(valid('<Group ' + key + '="' + value + '"/>')).toBe(true);
      }
      for (const value of ['#other', '/logo', '//evil', 'javascript:x', 'data:image/svg+xml,x', 'https://evil', 'var(--x, red)']) {
        expect(valid('<Group ' + key + '="' + value + '"/>')).toBe(false);
      }
      expect(valid('<Group ' + key + '={x}/>')).toBe(false);
    });
  }

  it('checks the entire paint value and denies URL tricks in other attributes', () => {
    expect(valid('<Rect fill="url(#mk-gradient)" stroke="var(--mk-ink)"/>')).toBe(false);
    expect(valid('<Line markerEnd="url(var(--arrow))"/>')).toBe(false);
    for (const value of ['url(#x)', 'URL( //evil )', 'url(#mk-x) url(data:x)', 'url(https://evil)', 'url( javascript:x )']) {
      expect(valid('<Path stroke="' + value + '"/>')).toBe(false);
      expect(valid('<Label text="' + value + '"/>')).toBe(false);
    }
  });

  it('reserves an opaque Sim body and checks limits without running the script', () => {
    expect(valid('<Sim width="320" height={180} fps={60} controls bind={["x"]}>function onDraw(ctx){}</Sim>')).toBe(true);
    expect(valid('<Sim width="-1"/>')).toBe(false);
    expect(valid('<Sim fps={1000}/>')).toBe(false);
    expect(valid('<Sim>fetch("/data")</Sim>')).toBe(false);
    expect(valid('<Sim>window.top</Sim>')).toBe(false);
    expect(valid('<Sim>' + 'a'.repeat(MKX_MAX_BYTES) + '</Sim>')).toBe(false);
    expect(validateMkxSource('<Sim>fetch(', { streaming: true }).ok).toBe(true);
    expect(valid('<Sim>fetch(')).toBe(false);
  });
});

it('MAN-359 accepts complete curves and literal handles and rejects partial or unsafe forms', () => {
  for (const attrs of ['expr={x} fillTo="axis"', 'expr={x} fillTo={0}', 'expr={x} fillTo={0.5*x} fillOpacity={a}',
    'parametric xExpr={cos(t)} yExpr={sin(t)}', 'xExpr={t} yExpr={t*t}']) {
    expect(valid(`<Curve ${attrs}/>`)).toBe(true);
  }
  for (const attrs of ['', 'xExpr={t}', 'expr={x} yExpr={t}', 'parametric expr={x}', 'expr={x} fillTo="x+"',
    'xExpr="bad(" yExpr={t}', 'expr={x} fillOpacity="bad("', 'parametric="yes" xExpr={t} yExpr={t}']) {
    expect(valid(`<Curve ${attrs}/>`)).toBe(false);
  }
  for (const handle of ['ring', 'knob', 'rail']) {
    expect(valid(`<Drag handle="${handle}" readout precision={2} unit="m"/>`)).toBe(true);
  }
  for (const attr of ['handle={ring}', 'handle="dial"', 'readout="yes"', 'precision="1+"', 'unit="https://evil"']) {
    expect(valid(`<Drag ${attr}/>`)).toBe(false);
  }
});

it('MAN-355 validates finite lists, role tokens and the whole Repeat subtree before expansion', () => {
  const repeat = (body: string) => '<Repeat var="i" count={3}><Group>' + body + '</Group></Repeat>';
  expect(valid('<Stage><Axes domainX={[0,10]} domainY={[-2,2]} grid pad={[30,20]} xTicks={5} yTicks={[-2,0,2]}>' +
    repeat('<Point x={i} y={2}/>') + '</Axes></Stage><Slider ticks={[0,5,10]} marks={5}/>' +
    '<Metric emphasis="primary"/><Metric emphasis="secondary"/>')).toBe(true);
  for (const name of ['"__proto__"', '"prototype"', '"constructor"', '"e"', '"E"', '"pi"', '"PI"', '"sample-index"', '"1"', '{x}']) {
    expect(valid('<Repeat var=' + name + ' count={1}/>')).toBe(false);
  }
  for (const bad of ['<State/>', '<Derive/>', '<Sim/>', '<Slider/>', '<SymbolRole sym="k" tone="warn"/>',
    repeat(repeat('<Point/>')), '<Point fill="#fff"/>', '<Metric emphasis={primary}/>', '<Slider ticks={["__proto__"]}/>']) {
    expect(valid(repeat(bad))).toBe(false);
  }
  for (const attr of ['bindSlot="s"', 'bindPath="/x"']) {
    expect(validateMkxSource(repeat('<Drag ' + attr + '/>'), { mode: 'assessment' })).toMatchObject({
      ok: false, error: 'Forbidden inside Repeat: <Drag>',
    });
  }
  expect(validateMkxSource('<Metric emphasis="large"/>')).toMatchObject({ error: expect.stringContaining('primary | secondary') });
  expect(isMkxRoot(parseMkx('<Repeat var="i" count={3}><Metric value={i}/></Repeat>').children[0]!)).toBe(true);
  expect(isMkxRoot(parseMkx('<Repeat var="i" count={3}><Point x={i} y={0}/></Repeat>').children[0]!)).toBe(false);
});

it('MAN-362 allows clocks in live prompts but not frozen assessments and validates timing and focus expressions', () => {
  const clock = '<Clock name="t" min={0} max={10} speed={1} loop controls/>';
  expect(valid(clock + '<Clock name="_u" from={0} to={1} duration={4} loop="pingpong" autoplay controls={false}/>')).toBe(true);
  expect(valid('<Stage transition={ms+50} muted><Point highlight={step == 2 && v < 0}/></Stage>')).toBe(true);
  expect(valid('<Preset transition={360} highlight={false} muted="true"/>')).toBe(true);
  const live = clock + '<Stage><Point x={t} y={0}/></Stage><InputSlot bindSlot="s" inputKind="numeric"/>';
  const declaredSlots = [{ slotId: 's', fields: [{ kind: 'numeric', path: '' }] }] as const;
  expect(validateMkxSource(live, { mode: 'prompt', declaredSlots }).ok).toBe(true);
  expect(validateMkxSource(live, { mode: 'assessment', declaredSlots }).ok).toBe(false);
  for (const name of ['pi', 'E', '__proto__', 'prototype', 'constructor', 'a.b', '2t']) {
    expect(valid(`<Clock name="${name}"/>`)).toBe(false);
  }
  for (const source of ['<Clock/>', `<Repeat var="i" count={1}>${clock}</Repeat>`, '<Clock name="t" loop="bounce"/>',
    '<Clock name="t" tone="primary"/>', '<Clock name="t" autoplay={x}/>', '<Preset transition={-1}/>',
    '<Stage transition="fast!"/>', '<Metric muted={fetch()}/>', '<Point highlight="yes"/>']) expect(valid(source)).toBe(false);
});

it('MAN-357 validates local anchors, bounded pairs, literal sides and halo widths', () => {
  expect(valid('<Label at="a" side="auto" offset={6} halo="none"/><Label at={[1,2]} on="e1" halo={0}/>' +
    '<Arrow from="a" to="b" bend={18} shorten={4}/><Label at="#node" halo/><Arrow shorten={[1,2]}/>')).toBe(true);
  expect(validateMkxSource('<Label side="near"/>')).toMatchObject({
    ok: false, error: expect.stringContaining('auto | top | bottom | left | right'),
  });
  for (const key of ['at', 'on', 'from', 'to']) {
    const tag = ['at', 'on'].includes(key) ? 'Label' : 'Arrow';
    for (const value of ['"https://bad"', '"#__proto__"', '"__proto__"', '"#javascript:bad"', '{id}']) {
      expect(valid(`<${tag} ${key}=${value}/>`)).toBe(false);
    }
  }
  for (const attrs of ['Label halo="#fff"', 'Label halo="red"', 'Label at={[1]}', 'Label side={top}',
    'Arrow shorten={[1,2,3]}', 'Arrow bend={bad()}', 'Label t={bad()}', 'Label offset={bad()}']) {
    expect(valid(`<${attrs}/>`)).toBe(false);
  }
});
