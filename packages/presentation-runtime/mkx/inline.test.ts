import { describe, expect, it } from 'vitest';
import { parseInline, stripMkxToFallback, validateMkxSource } from './index.ts';

const mark = (s: string) => ':mark[' + s + ']{kind=key}';
const ink = ':ink[速度]{tone=accent}';
const note = ':note[忽略空气阻力]';

describe('MAN-310 受限行内语法与位置枚举', () => {
  it('streams prefixes safely, preserves opaque blocks, strips fallbacks, and enforces placement/cardinality', () => {
    for (const directive of [mark('力'), ink, note]) {
      for (let i = 1; i < directive.length; i++) {
        expect(parseInline('已有' + directive.slice(0, i), { streaming: true })).toEqual([{ kind: 'text', text: '已有' }]);
      }
      expect(parseInline(directive, { streaming: true })).toEqual(parseInline(directive));
    }
    const input = [
      '``' + note + '``', '```ts', ink, '```', '~~~', note, '~~~', '    ' + note, '$' + ink + '$',
      '$$\n' + ink + '\n$$', '[' + ink + '](https://example.test/' + note + ')',
      '[[cite:' + note + ']]', '> ' + mark('引文'),
    ].join('\n');
    const source = mark('方向') + ink + note;
    const fence = '```mkx fallback="' + source + '"\n<PredictGate skippable>机密</PredictGate>\n```';
    expect([
      parseInline(input), stripMkxToFallback(input), parseInline(input + '\n' + note).at(-1)?.kind,
      stripMkxToFallback(source), stripMkxToFallback('> [!pitfall] 易混\n> ' + source),
      stripMkxToFallback(fence), stripMkxToFallback('<SymbolRole sym="v" tone="warn"/>' + ink),
      validateMkxSource('<Stack>' + source + ' {x+1}</Stack>').ok,
    ]).toEqual([
      [{ kind: 'text', text: input }], input, 'note', '方向速度（忽略空气阻力）',
      expect.stringContaining('方向速度（忽略空气阻力）'), '方向速度（忽略空气阻力）', '速度', true,
    ]);
    for (const valid of [
      '<Stack measure="wide"/>', '<State name="v"/><Stack measure="text"/>', '<Metric surface="flat" compact/>',
      '<Compare mode="columns"><Stack/> <Stack/></Compare>', '<Compare mode="rows" before="原" after="现"/>',
      '<SymbolRole sym="aB" tone="warn"/>', '<Drag mode="angle"/>',
    ]) expect(validateMkxSource(valid).ok).toBe(true);
    for (const bad of [
      '<Stack><Stack measure="wide"/></Stack>', '<Card measure="wide"/>', '<Stack measure="full"/>',
      '<Stack measure={1}/>', '<Metric compact="true"/>', '<Metric compact={1}/>', '<Card compact/>',
      '<Row mode="rows"/>', '<Drag mode="rows"/>', '<Compare mode="grid" before="一" after="二"/>',
      '<Compare mode="rows"><Stack/></Compare>', '<Compare before="一" after="二"><Stack/></Compare>',
      '<Compare mode="columns"><Stack/><Stack/><Stack/></Compare>', '<Compare mode="rows"><State/><Stack/></Compare>',
      '<Compare mode="rows" before="" after="二"/>',
      ...['', 'sym="a"', 'tone="accent"', 'sym="constructor" tone="accent"', 'sym="a" tone="negative"',
        'sym="a" tone="accent" label="假"', 'sym="a" tone="primary" href="#mk-a"', 'sym={x} tone="primary"',
      ].map(attrs => '<SymbolRole ' + attrs + '/>'),
      '<SymbolRole sym="a" tone="accent"></SymbolRole>', '<SymbolRole sym="a" tone="accent">字</SymbolRole>',
    ]) expect(validateMkxSource(bad).ok).toBe(false);
  });
});
