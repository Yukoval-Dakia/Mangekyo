import { describe, expect, it } from 'vitest';
import { limitCompanionDiagrams, parseMkx, splitMkxSegments, stripMkxToFallback, stripPendingSymTail, type MkxElement } from './index.ts';

const streaming = { streaming: true };
const fence = '```';
const header = fence + 'mkx id="a" title="标题" fallback="斜率随角度变化"';
const body = '<Stack><Label sym="a">斜率 {x > 0 ? x : -x}</Label><Toggle checked /></Stack>';

describe('Markdown fence boundaries', () => {
  it('keeps ordinary Markdown intact and separates consecutive complete and pending blocks', () => {
    const prefix = 'a < b List<T>\n```js\nconst n = 1\n```\n';
    const markdown = prefix + [header, body, fence, fence + 'mkx', '<Card', '``'].join('\n');
    expect(splitMkxSegments(markdown, streaming)).toEqual([
      { kind: 'text', text: prefix },
      { kind: 'mkx', id: 'a', title: '标题', fallback: '斜率随角度变化', source: body + '\n', closed: true },
      { kind: 'text', text: '\n' },
      { kind: 'mkx', source: '<Card\n', closed: false },
    ]);
    expect(stripMkxToFallback(markdown)).toBe(prefix + '斜率随角度变化\n（互动图解）');
  });

  it('never exposes code, including at every prefix of the header, body and closing fence', () => {
    const block = [header, body, '<Sim>secret()</Sim>', fence].join('\r\n');
    for (let i = 1; i <= block.length; i++) {
      const prefix = block.slice(0, i);
      expect(['', '标题', '斜率随角度变化', '（互动图解）']).toContain(stripMkxToFallback(prefix));
      expect(splitMkxSegments(prefix, streaming).some(s => s.kind === 'text')).toBe(false);
    }
    expect(stripMkxToFallback('前\r\n' + block + '\r\n后')).toBe('前\r\n斜率随角度变化\r\n后');
  });

  it('preserves accepted fences verbatim and summarizes invalid or excess blocks on finalization', () => {
    const block = [header, '<Card>图</Card>', fence].join('\r\n');
    const lead = [block, '中间', block, ''].join('\n');
    expect(limitCompanionDiagrams(lead + block + '\n后')).toBe(lead + '斜率随角度变化\n后');
    for (const invalid of ['<Slider bind="v"/>'.repeat(4), '好'.repeat(5600), '<Card>@calc_1</Card>']) {
      expect(limitCompanionDiagrams([header, invalid, fence].join('\n'))).toBe('斜率随角度变化');
    }
    expect(limitCompanionDiagrams(header + '\n<Stage')).toBe('斜率随角度变化');
  });

  it('holds only incomplete symbol directives outside code', () => {
    for (const text of ['a < b', 'x < 0', 'List<T>', '`<Sym`', 'a < b\n```xml\n<Sym id="x"']) {
      expect(stripPendingSymTail(text)).toBe(text);
    }
    const label = '<Sym id="v">速度</Sym>';
    expect(stripPendingSymTail(label)).toBe(label);
    for (let i = 1; i < label.length; i++) expect(stripPendingSymTail('前' + label.slice(0, i))).toBe('前');
  });

  it('falls back to title or a safe placeholder and respects other code fences', () => {
    expect(stripMkxToFallback(fence + 'mkx title="力" fallback="<Sim>secret</Sim>"\n' + body)).toBe('力');
    expect(stripMkxToFallback(fence + 'mkx title="未闭合')).toBe('（互动图解）');
    const code = ['~~~~', header, body, fence, '~~~~'].join('\n');
    expect(stripMkxToFallback(code)).toBe(code);
  });
});

describe('incremental JSX-like syntax', () => {
  it('preserves typed expressions, strings, booleans and text', () => {
    const doc = parseMkx(body);
    expect(doc.complete).toBe(true);
    expect(doc.children).toMatchObject([{ tag: 'Stack', closed: true, children: [
      { tag: 'Label', attrs: { sym: 'a' }, children: [{ kind: 'text', text: '斜率 ' }, { kind: 'expr', expr: 'x > 0 ? x : -x' }] },
      { tag: 'Toggle', attrs: { checked: true } },
    ] }]);
    expect(parseMkx('<Circle r={x < 2 ? 1 : 2} />').children).toMatchObject([{ attrs: { r: { expr: 'x < 2 ? 1 : 2' } } }]);
  });

  it('keeps the complete prefix and drops partial tokens at every cut', () => {
    for (let i = 0; i <= body.length; i++) {
      const doc = parseMkx(body.slice(0, i), streaming);
      expect(doc.errors).toEqual([]);
      expect(JSON.stringify(doc)).not.toContain('<');
    }
    for (const tail of ['<', '</Sta', '<Ca', '<Card title="secret', '<Card title=', '<Card title={x+', '{secret', '<Card/']) {
      const doc = parseMkx('<Stack>已知' + tail, streaming);
      expect(doc.complete).toBe(false);
      expect(doc.children).toMatchObject([{ closed: false, children: [{ kind: 'text', text: '已知' }] }]);
      expect(JSON.stringify(doc)).not.toContain('secret');
    }
  });

  it('treats Sim as opaque and only publishes raw content after closing', () => {
    const raw = 'function onStep(dt,s) { if (s.x < 5) s.x += dt }';
    const source = '<Sim width={320} controls>' + raw;
    const partial = parseMkx(source + '</Si', streaming);
    expect(partial.children).toMatchObject([{ tag: 'Sim', closed: false, children: [] }]);
    expect(JSON.stringify(partial)).not.toContain('onStep');
    const sim = parseMkx(source + '</Sim>').children[0] as MkxElement;
    expect(sim.raw).toBe(raw);
    expect(sim.closed).toBe(true);
  });

  it('only previews complete path geometry while the attribute or tag is open', () => {
    for (const tail of ['L1 3e-', 'L1 .', 'C1 2', '"', '"/']) {
      const doc = parseMkx('<Path d="M0 0' + tail, streaming);
      expect(doc.children).toMatchObject([{ tag: 'Path', attrs: { d: 'M0 0' }, closed: false }]);
      expect(doc.complete).toBe(false);
    }
    expect(parseMkx('<Path d="M1', streaming).children).toEqual([]);
  });

  it.each(['<Card>', '<Row></Card>', '<Row a="x" a="y"/>', '<Card label=bad />', '<Stack>'.repeat(65)])(
    'fails closed on malformed final input %s', source => {
      expect(parseMkx(source).errors.length).toBeGreaterThan(0);
    },
  );
});

describe('MAN-315 MKX math boundaries', () => {
  it('keeps TeX groups intact alongside live expressions, comparisons and directives', () => {
    const math = '取 $L_1=1\\,\\text{m}$、$CO_3^{2-}$、$$\\frac{a}{b}$$、$x < \\sqrt{2gH}$，';
    const label = ':ink[$x<y$ $[0,1)$]{tone=accent} :note[$x^{2}$]';
    const doc = parseMkx('<Callout>' + math + label + ' {v}</Callout>');
    expect(doc.errors).toEqual([]);
    expect(doc.children).toMatchObject([{ children: [
      { kind: 'text', text: math + label + ' ' }, { kind: 'expr', expr: 'v' },
    ] }]);
  });

  it.each(['$L_1=1\\,\\text{m}$', '$$\\frac{a}\n{b}$$', '$x^{2-}+\\sqrt{2gH}$'])('protects every prefix of %s', math => {
    for (let i = 1; i <= math.length; i++) {
      const prefix = math.slice(0, i);
      const doc = parseMkx('<Stack>{v} ' + prefix, streaming);
      expect(doc.errors).toEqual([]);
      expect(doc.children).toMatchObject([{ children: [{ kind: 'expr', expr: 'v' }, { kind: 'text', text: ' ' + prefix }] }]);
    }
  });

  it('keeps element boundaries between unmatched dollars and math in subsequent attributes', () => {
    const doc = parseMkx('<Stack>$5<SymVal id="v" unit="$\\text{m}$"/></Stack>');
    expect(doc.children).toMatchObject([{ children: [{ kind: 'text', text: '$5' }, { tag: 'SymVal' }] }]);
  });

  it('distinguishes prices from later formulas, including padded TeX and ASCII punctuation', () => {
    const source = '花费 $5 和 $10，{v}，$ \\text{m} $';
    for (const options of [{}, streaming]) {
      expect(parseMkx(source, options).children).toEqual([
        { kind: 'text', text: '花费 $5 和 $10，' }, { kind: 'expr', expr: 'v' }, { kind: 'text', text: '，$ \\text{m} $' },
      ]);
    }
    for (const priced of [
      '花费 $5, 当前 {v}, 预算 $10',
      'Cost $5; current {v}; budget $10',
      '花费 $5, 当前 {v}, 公式 $5, 10$',
    ]) {
      const doc = parseMkx('<Card>' + priced + '</Card>');
      expect(doc.errors).toEqual([]);
      expect(doc.children).toMatchObject([{ children: [
        { kind: 'text', text: priced.slice(0, priced.indexOf('{v}')) },
        { kind: 'expr', expr: 'v' },
        { kind: 'text', text: priced.slice(priced.indexOf('{v}') + 3) },
      ] }]);
    }
  });

  it.each(['花费 $5 和 $10，', '\\$5，', '孤立 $ ', '$未闭合 '])('preserves ordinary interpolation after %s', lead => {
    const doc = parseMkx('<Card>' + lead + '{v}</Card><Card>$q$</Card>');
    expect(doc.complete).toBe(true);
    expect(doc.children).toMatchObject([
      { children: [{ kind: 'text', text: lead }, { kind: 'expr', expr: 'v' }] },
      { children: [{ kind: 'text', text: '$q$' }] },
    ]);
  });
});
