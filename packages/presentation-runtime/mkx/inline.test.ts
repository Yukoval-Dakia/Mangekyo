import { describe, expect, it } from 'vitest';
import { parseInline, stripMkxToFallback, validateMkxSource } from './index.ts';

const mark = (s: string) => ':mark[' + s + ']{kind=key}';
const ink = ':ink[速度]{tone=accent}';
const note = ':note[忽略空气阻力]';

describe('MAN-310 受限行内语法', () => {
  it('counts Unicode code points and valid marks per paragraph independently of note numbering', () => {
    const short = '𠮷'.repeat(14);
    const input = mark(short + '甲') + mark(short) + mark('乙') + mark('丙') + note + '\n\n' + mark('丁') + ink + note;
    expect(parseInline(input)).toMatchObject([
      { kind: 'strong' }, { kind: 'mark', highlight: 'key', text: short }, { kind: 'mark' }, { kind: 'strong', text: '丙' },
      { kind: 'note', number: 1 }, { kind: 'text' }, { kind: 'mark' }, { kind: 'ink', tone: 'accent' }, { kind: 'note', number: 2 },
    ]);
  });

  it.each([mark('力'), ink, note])('streams every prefix without exposing an incomplete tail of %s', directive => {
    for (let i = 1; i < directive.length; i++) {
      expect(parseInline('已有' + directive.slice(0, i), { streaming: true })).toEqual([{ kind: 'text', text: '已有' }]);
    }
    expect(parseInline(directive, { streaming: true })).toEqual(parseInline(directive));
  });

  it.each([
    ':mark[陷阱]{kind=dark}', ':ink[速度]{tone=positive}', mark(ink), ':ink[' + mark('甲') + ']{tone=warn}',
    ':note[' + note + ']', ':note[边界]{href="https://invalid"}', ':note[<img>]', ':note[' + '字'.repeat(121) + ']',
    ':note[半截', ':mark[半截]', ':note[上\n下]',
  ])('never expands invalid or nested %s', s => {
    expect(parseInline(s).map(n => n.text).join('')).toBe(s);
    expect(parseInline(s).every(n => ['literal', 'text'].includes(n.kind))).toBe(true);
    expect(stripMkxToFallback(s)).not.toMatch(/:(?:mark|ink|note)\[/);
  });

  it('keeps fenced examples, code spans, math, links and citations opaque', () => {
    const input = [
      '``' + note + '``', '```ts', ink, '```', '~~~', note, '~~~', '    ' + note, '$' + ink + '$', '$$\n' + ink + '\n$$',
      '[' + ink + '](https://example.test/' + note + ')', '[[cite:' + note + ']]', '> ' + mark('引文'),
    ].join('\n');
    expect(parseInline(input)).toEqual([{ kind: 'text', text: input }]);
    expect(stripMkxToFallback(input)).toBe(input);
    expect(parseInline(input + '\n' + note).at(-1)?.kind).toBe('note');
  });

  it('strips wrappers in plain-only text, callouts, summaries and diagram fallbacks', () => {
    const source = mark('方向') + ink + note;
    expect(stripMkxToFallback(source)).toBe('方向速度（忽略空气阻力）');
    expect(stripMkxToFallback('> [!pitfall] 易混\n> ' + source)).toContain('方向速度（忽略空气阻力）');
    const fence = '```mkx fallback="' + source + '"\n<PredictGate skippable>机密</PredictGate>\n```';
    expect(stripMkxToFallback(fence)).toBe('方向速度（忽略空气阻力）');
    expect(stripMkxToFallback('<SymbolRole sym="v" tone="warn"/>' + ink)).toBe('速度');
    expect(validateMkxSource('<Stack>' + source + ' {x+1}</Stack>').ok).toBe(true);
  });
});

describe('MAN-310 位置、枚举与基数', () => {
  it.each([
    '<Stack measure="wide"/>', '<State name="v"/><Stack measure="text"/>', '<Metric surface="flat" compact/>',
    '<Compare mode="columns"><Stack/> <Stack/></Compare>', '<Compare mode="rows" before="原" after="现"/>',
    '<SymbolRole sym="aB" tone="warn"/>', '<Drag mode="angle"/>',
  ])('accepts %s', source => expect(validateMkxSource(source).ok).toBe(true));

  it.each([
    '<Stack><Stack measure="wide"/></Stack>', '<Card measure="wide"/>', '<Stack measure="full"/>', '<Stack measure={1}/>',
    '<Metric compact="true"/>', '<Metric compact={1}/>', '<Card compact/>', '<Row mode="rows"/>', '<Drag mode="rows"/>',
    '<Compare mode="grid" before="一" after="二"/>', '<Compare mode="rows"><Stack/></Compare>',
    '<Compare before="一" after="二"><Stack/></Compare>', '<Compare mode="columns"><Stack/><Stack/><Stack/></Compare>',
    '<Compare mode="rows"><State/><Stack/></Compare>', '<Compare mode="rows" before="" after="二"/>',
    ...['', 'sym="a"', 'tone="accent"', 'sym="constructor" tone="accent"', 'sym="a" tone="negative"',
      'sym="a" tone="accent" label="假"', 'sym="a" tone="primary" href="#mk-a"', 'sym={x} tone="primary"',
    ].map(attrs => '<SymbolRole ' + attrs + '/>'),
    '<SymbolRole sym="a" tone="accent"></SymbolRole>', '<SymbolRole sym="a" tone="accent">字</SymbolRole>',
  ])('rejects %s', source => expect(validateMkxSource(source).ok).toBe(false));
});

it('MAN-315 leaves brackets and directive-like syntax inside math opaque', () => {
  const expression = '$\\text{:note[内]}$';
  const unit = '$\\text{m}$';
  const interval = '$x\\in[0,1)$';
  const display = '$$\\frac{a}{b}$$';
  const source = expression + mark(unit) + ':ink[' + interval + ']{tone=accent}:note[' + display + ']';
  expect(parseInline(source, { mkx: true })).toEqual([
    { kind: 'text', text: expression }, { kind: 'mark', highlight: 'key', text: unit },
    { kind: 'ink', tone: 'accent', text: interval }, { kind: 'note', number: 1, text: display },
  ]);
  expect(stripMkxToFallback(source)).toBe(expression + unit + interval + '（' + display + '）');
  expect(parseInline('花费 $5 和 $10 ' + mark('金额')).at(-1)?.kind).toBe('mark');
});
