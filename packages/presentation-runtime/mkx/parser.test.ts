import { describe, expect, it } from 'vitest';
import { limitCompanionDiagrams, parseMkx, prepareDiagramRepair, splitMkxSegments, stripMkxToFallback, validateMkxIllustration, type MkxElement } from './index.ts';

const streaming = { streaming: true };
const fence = '```';
const header = fence + 'mkx id="a" title="标题" fallback="斜率随角度变化"';
const body = '<Stack><Label sym="a">斜率 {x > 0 ? x : -x}</Label><Toggle checked /></Stack>';

describe('Markdown fence boundaries', () => {
  it('MAN-569 recovers literal paints, recompiles, and requires writable control state', () => {
    const render = (s: string) => 'α\n' + header + '\n' + s + '\n' + fence + '\nβ', source = '<Stage viewBox="0 0 10 10"><Rect width={8} height={4} fill="liquid" stroke="primary"/></Stage>';
    expect([limitCompanionDiagrams(render(source)), limitCompanionDiagrams(render(source.replace('liquid', 'url(link)'))), validateMkxIllustration('<Slider bind="s"/>').ok, validateMkxIllustration('<State name="s" initial={1}/><Slider bind="s"/>').ok]).toEqual([render(source.replace('liquid', 'accent')), 'α\n斜率随角度变化\nβ', false, true]);
    expect([validateMkxIllustration('').ok, validateMkxIllustration('<State name="x" initial={1}/>').ok, validateMkxIllustration('<Line x1={0} y1={0} x2={1} y2={1}/>').ok, prepareDiagramRepair('```mkx fallback="斜率变化"\n<Line points="0,0 1,2"/>\n```')!.accept('```mkx\n```')]).toEqual([false, false, false, '图解暂时无法显示。斜率变化']);
  });

  it('keeps ordinary Markdown intact and separates consecutive complete and pending blocks', () => {
    const prefix = 'a < b List<T>\n```js\nconst n = 1\n```\n';
    const markdown = prefix + [header, body, fence, fence + 'mkx', '<Card', '``'].join('\n');
    expect([splitMkxSegments(markdown, streaming), stripMkxToFallback(markdown)]).toEqual([
      [
        { kind: 'text', text: prefix },
        { kind: 'mkx', id: 'a', title: '标题', fallback: '斜率随角度变化', source: body + '\n', closed: true },
        { kind: 'text', text: '\n' }, { kind: 'mkx', source: '<Card\n', closed: false },
      ],
      prefix + '斜率随角度变化\n（互动图解）',
    ]);
  });

  it('never exposes code, including at every prefix of the header, body and closing fence', () => {
    const block = [header, body, '<Sim>secret()</Sim>', fence].join('\r\n');
    for (let i = 1; i <= block.length; i++) {
      const prefix = block.slice(0, i);
      expect([
        ['', '标题', '斜率随角度变化', '（互动图解）'].includes(stripMkxToFallback(prefix)),
        splitMkxSegments(prefix, streaming).some(s => s.kind === 'text'),
      ]).toEqual([true, false]);
    }
    const code = ['~~~~', header, body, fence, '~~~~'].join('\n');
    expect([
      stripMkxToFallback('前\r\n' + block + '\r\n后'),
      stripMkxToFallback(fence + 'mkx title="力" fallback="<Sim>secret</Sim>"\n' + body),
      stripMkxToFallback(fence + 'mkx title="未闭合'), stripMkxToFallback(code),
    ]).toEqual(['前\r\n斜率随角度变化\r\n后', '力', '（互动图解）', code]);
  });
});

describe('incremental JSX-like syntax', () => {
  it('keeps the complete prefix and drops partial tokens at every cut', () => {
    for (let i = 0; i <= body.length; i++) {
      const doc = parseMkx(body.slice(0, i), streaming);
      expect([doc.errors, JSON.stringify(doc).includes('<')]).toEqual([[], false]);
    }
    for (const tail of ['<', '</Sta', '<Ca', '<Card title="secret', '<Card title=', '<Card title={x+', '{secret', '<Card/']) {
      const doc = parseMkx('<Stack>已知' + tail, streaming);
      expect([doc.complete, doc.children, JSON.stringify(doc).includes('secret')])
        .toMatchObject([false, [{ closed: false, children: [{ kind: 'text', text: '已知' }] }], false]);
    }
    const raw = 'function onStep(dt,s) { if (s.x < 5) s.x += dt }', source = '<Sim width={320} controls>' + raw;
    const partial = parseMkx(source + '</Si', streaming), sim = parseMkx(source + '</Sim>').children[0] as MkxElement;
    expect([partial.children, JSON.stringify(partial).includes('onStep'), sim.raw, sim.closed])
      .toMatchObject([[{ tag: 'Sim', closed: false, children: [] }], false, raw, true]);
  });

  it('only previews complete path geometry while the attribute or tag is open', () => {
    for (const tail of ['L1 3e-', 'L1 .', 'C1 2', '"', '"/']) {
      const doc = parseMkx('<Path d="M0 0' + tail, streaming);
      expect([doc.children, doc.complete])
        .toMatchObject([[{ tag: 'Path', attrs: { d: 'M0 0' }, closed: false }], false]);
    }
    const math = '取 $L_1=1\\,\\text{m}$、$CO_3^{2-}$、$$\\frac{a}{b}$$、$x < \\sqrt{2gH}$，';
    const label = ':ink[$x<y$ $[0,1)$]{tone=accent} :note[$x^{2}$]';
    const doc = parseMkx('<Callout>' + math + label + ' {v}</Callout>');
    expect([parseMkx('<Path d="M1', streaming).children, doc.errors, doc.children]).toMatchObject([
      [], [], [{ children: [{ kind: 'text', text: math + label + ' ' }, { kind: 'expr', expr: 'v' }] }],
    ]);
  });

  it.each(['<Card>', '<Row></Card>', '<Row a="x" a="y"/>', '<Card label=bad />', '<Stack>'.repeat(65)])(
    'fails closed on malformed final input %s', source => {
      expect(parseMkx(source).errors.length).toBeGreaterThan(0);
    },
  );
});
