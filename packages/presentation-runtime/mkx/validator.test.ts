import { describe, expect, it } from 'vitest';
import {
  MKX_MAX_BYTES, MKX_TAGS, parseMkx, parseMkxSyms, stripMkxToFallback, validateMkxDocument, validateMkxSource,
} from './index.ts';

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

  it('allows the declared vocabulary and semantic tokens', () => {
    for (const tag of MKX_TAGS) {
      if (tag === 'SymbolRole') {
        expect(valid('<SymbolRole sym="v" tone="accent"/>')).toBe(true);
        continue;
      }
      if (tag === 'Compare') {
        expect(valid('<Compare before="旧" after="新"/>')).toBe(true);
        continue;
      }
      const flag = tag === 'PredictGate' ? ' skippable' : ['Sym', 'SymVal'].includes(tag) ? ' id="L2"' : '';
      expect(valid('<' + tag + flag + ' />'), tag).toBe(true);
    }
    const source = [
      '<Split ratio="3:2" surface="stage" pad="lg" gap="sm" tone="positive">',
      '<State name="x" initial={4}/><Derive name="y" expr={x > 0 ? sqrt(x) : 0}/>',
      '<Stage viewBox="0 0 320 200"><Axes origin={[40, 190]} />',
      '<Drag axis="x" bounds={[0,10]} snap={[[1,2],[3,4]]}>',
      '<Circle cx={x} cy={y} r={5} sym="Fn" fill="accent"/><Label>高度 {round(y)}</Label>',
      '</Drag><Path d="M1 2L3 4Z"/></Stage></Split>',
    ].join('');
    expect(validateMkxDocument(parseMkx(source), source).ok).toBe(true);
  });

  it('MAN-305 validates linked symbols in a native diagram and preserves their plain text', () => {
    const inline = '<Sym id="L2">L₂</Sym> / <SymVal id="L2" fallback="1.0" />';
    const source = [
      '<State name="x" initial={10}/><Derive name="L2" expr={x/10}/>',
      '<Stage><Drag bind="x" axis="x"><Circle sym="L2" cx={x}/></Drag></Stage>',
      '<Formula expr="L_2" syms={{L2:"L_2"}}/>',
      `<Callout>${inline}</Callout>`,
      '<SymVal id="L2" precision={2} unit="m" sym="L2">待定</SymVal>',
    ].join('');
    expect(valid(source)).toBe(true);
    expect(stripMkxToFallback(inline)).toBe('L₂ / 1.0');
    expect(stripMkxToFallback('<SymVal id="L2">待定</SymVal>')).toBe('待定');
    const rich = '<SymVal id="L2" precision={2} fallback="1.0" unit="m"/>';
    expect(stripMkxToFallback('杆长 ' + rich + '。')).toBe('杆长 1.0 m。');
    expect(stripMkxToFallback('`' + rich + '`')).toBe('`' + rich + '`');
    expect(validateMkxSource('<Spark/>')).toEqual({ ok: false, error: 'Unsupported mkx element: <Spark>' });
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

  it.each(['#3b82f6', 'blue', 'var(--primary)'])('MAN-325 diagnoses invalid paint %s', value => {
    for (const key of ['stroke', 'fill']) {
      const result = validateMkxSource(`<Stage><Line ${key}="${value}"/></Stage>`);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error).toContain(`Invalid mkx attribute value: <Line ${key}> "${value}"`);
      expect(result.error).toContain('primary | accent | warn | positive | negative | muted | currentColor | none');
      for (const hint of ['#mk-...', 'url(#mk-...)', 'hex', 'CSS', 'var(--...)']) expect(result.error).toContain(hint);
    }
  });

  it('MAN-325 accepts semantic paint and local paint references', () => {
    const colors = ['primary', 'accent', 'warn', 'positive', 'negative', 'muted', 'currentColor', 'none', '#mk-grad', 'url(#mk-grad)'];
    for (const color of colors) {
      expect(valid(`<Line stroke="${color}"/>`)).toBe(true);
    }
  });

  it('MAN-325 distinguishes unknown attributes from invalid enum values', () => {
    expect(validateMkxSource('<Line color="primary"/>')).toEqual({
      ok: false, error: 'Unsupported mkx attribute: <Line color>',
    });
    for (const [key, allowed] of [
      ['tone', 'primary | accent | warn | positive | negative | muted'], ['surface', 'flat | low | card | stage'],
      ['ratio', '1:1 | 3:2 | 2:1 | 1:2'], ['gap', 'xs | sm | md | lg'], ['pad', 'xs | sm | md | lg'],
    ] as const) {
      const result = validateMkxSource(`<Split ${key}="bad"/>`);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining(`attribute value: <Split ${key}> "bad"`) });
      if (!result.ok) expect(result.error).toContain(allowed);
    }
    const role = validateMkxSource('<SymbolRole sym="v" tone="muted"/>');
    expect(role).toMatchObject({ ok: false, error: expect.stringContaining('primary | accent | warn') });
    if (!role.ok) expect(role.error).not.toContain('positive');
  });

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
