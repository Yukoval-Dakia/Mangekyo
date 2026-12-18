import { expect, it } from 'vitest';
import { expandEvidence, focusEvidence, previewEvidence, searchEvidence, verifyEvidenceQuote } from './evidence-window.ts';

const source = { ref: 'fragment', rev: 2 };

it('distinguishes a same-line search from a continuous quotation in a single field', () => {
  const query = '木箱 🍊', locator = { ...source, query };
  const text = '🍊在木箱里';
  const found = searchEvidence(source, text, locator, 12);
  expect(found.nearby).toBe(true);
  expect(verifyEvidenceQuote(found.window, { ...source, quote: query })).toBeUndefined();
  expect(verifyEvidenceQuote(found.window, { ...source, quote: text })?.start).toBe(0);
  for (const gap of ['\n', '.', ' '.repeat(23)]) {
    const result = searchEvidence(source, '🍊' + gap + '木箱', locator, 4);
    expect(result.window.parts).toEqual([]);
  }
  expect(searchEvidence(source, '🍊\n木箱', locator, 100).window.parts).toEqual([]);
  expect(searchEvidence(source, text + query, locator, 12).nearby).toBe(false);
});

it('counts only newly opened UTF-16 units and never attests an unseen gap', () => {
  const text = 'abcd🦋ghi🧾klmn';
  const original = previewEvidence(source, text, 8);
  expect(verifyEvidenceQuote(original, { ...source, quote: 'cdkl' })).toBeUndefined();
  for (const quote of ['cd🦋', '🧾kl']) {
    const read = expandEvidence(original, text, { ...source, query: quote }, 10);
    expect(read.parts.filter(p => !original.parts.includes(p)).map(p => p.text)).toEqual([quote === 'cd🦋' ? '🦋' : '🧾']);
    expect(verifyEvidenceQuote(read, { ...source, quote })?.start).toBe(text.indexOf(quote));
    expect(verifyEvidenceQuote(read, { ...source, quote: 'cd🦋🧾kl' })).toBeUndefined();
  }
  const locator = { ...source, start: 4 };
  expect(() => expandEvidence(original, 'X' + text.slice(1), locator, 12)).toThrow(RangeError);
  expect(() => expandEvidence(original, text, { ...locator, rev: 1 }, 12)).toThrow(RangeError);
});

it('keeps focus within budget, handles repeated quotes and does not fall back to the full record on a miss', () => {
  const text = 'private'.repeat(60) + '🍊代数🍊代数' + 'unrelated'.repeat(60);
  const read = focusEvidence(source, text, { ...source, query: '🍊代数' }, 12);
  const quote = { ...source, quote: '代数' };
  expect(read.parts).toHaveLength(1);
  expect(read.parts[0]!.text.isWellFormed()).toBe(true);
  expect(read.parts[0]!.text.length).toBeLessThanOrEqual(12);
  expect(verifyEvidenceQuote(read, quote)).toBeUndefined();
  expect(verifyEvidenceQuote(read, { ...quote, start: text.indexOf('代数') })?.text).toBe('代数');
  expect(focusEvidence(source, text, { ...source, query: 'missing' }, 14).parts).toEqual([]);
});
