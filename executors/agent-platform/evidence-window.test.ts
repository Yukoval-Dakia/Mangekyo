import { expect, it } from 'vitest';
import { expandEvidence, focusEvidence, previewEvidence, searchEvidence, verifyEvidenceQuote } from './evidence-window.ts';

const source = { ref: 'fragment', rev: 2 };

it('enforces same-line search, UTF-16 expansion bounds, and budgeted focus without leaking unseen spans', () => {
  const query = '木箱 🍊', locator = { ...source, query }, text = '🍊在木箱里';
  const found = searchEvidence(source, text, locator, 12);
  const emoji = 'abcd🦋ghi🧾klmn', original = previewEvidence(source, emoji, 8);
  const longText = 'private'.repeat(60) + '🍊代数🍊代数' + 'unrelated'.repeat(60);
  const focused = focusEvidence(source, longText, { ...source, query: '🍊代数' }, 12);
  const q = { ...source, quote: '代数' };
  expect([
    found.nearby, verifyEvidenceQuote(found.window, { ...source, quote: query }),
    verifyEvidenceQuote(found.window, { ...source, quote: text })?.start,
    ...['\n', '.', ' '.repeat(23)].map(g => searchEvidence(source, '🍊' + g + '木箱', locator, 4).window.parts),
    searchEvidence(source, '🍊\n木箱', locator, 100).window.parts,
    searchEvidence(source, text + query, locator, 12).nearby,
    verifyEvidenceQuote(original, { ...source, quote: 'cdkl' }),
    focused.parts.length, focused.parts[0]!.text.isWellFormed(), focused.parts[0]!.text.length <= 12,
    verifyEvidenceQuote(focused, q), verifyEvidenceQuote(focused, { ...q, start: longText.indexOf('代数') })?.text,
    focusEvidence(source, longText, { ...source, query: 'missing' }, 14).parts,
  ]).toEqual([
    true, undefined, 0, [], [], [], [], false, undefined, 1, true, true, undefined, '代数', [],
  ]);
  for (const quote of ['cd🦋', '🧾kl']) {
    const read = expandEvidence(original, emoji, { ...source, query: quote }, 10);
    expect([
      read.parts.filter(p => !original.parts.includes(p)).map(p => p.text),
      verifyEvidenceQuote(read, { ...source, quote })?.start,
      verifyEvidenceQuote(read, { ...source, quote: 'cd🦋🧾kl' }),
    ]).toEqual([[quote === 'cd🦋' ? '🦋' : '🧾'], emoji.indexOf(quote), undefined]);
  }
  const startLoc = { ...source, start: 4 };
  expect(() => expandEvidence(original, 'X' + emoji.slice(1), startLoc, 12)).toThrow(RangeError);
  expect(() => expandEvidence(original, emoji, { ...startLoc, rev: 1 }, 12)).toThrow(RangeError);
});
